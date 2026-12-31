import { APP_APPLICATION_ID, APP_SCHEMA_VERSION, dbService } from './src/db.js';
import { DataImporter } from './src/services/data-importer.js';
import { rollbackImportBatch } from './src/services/data-repository.js';
import { compareArchiveEntryOrder, isSupportedArchiveEntry, MAX_ARCHIVE_ENTRY_BYTES } from './src/utils/archive-filter.js';
import {
    buildTableMappingConfigForCsv,
    CUSTOM_CSV_TABLES,
    getCustomCsvTableMeta,
    parseColumnMapOverrides,
    resolveTargetTableName
} from './src/utils/custom-csv-mapper.js';
import { decodeImportBytes } from './src/utils/file-decoder.js';
import {
    applyExitCode,
    baseName,
    cliHost,
    getCliArgs,
    isMainModule,
    joinPath
} from './src/utils/cli-host.js';

let cachedJsZipPromise = null;

async function loadJsZip(host) {
    if (cachedJsZipPromise) return cachedJsZipPromise;
    cachedJsZipPromise = (async () => {
        const jsUrl = new URL('./vendor/jszip.min.js', import.meta.url);
        const jsText = await host.readText(jsUrl);
        const mod = { exports: {} };
        const factory = new Function('module', 'exports', jsText);
        factory(mod, mod.exports);
        return mod.exports?.default || mod.exports;
    })();
    return cachedJsZipPromise;
}

async function importDecodedPayload(filename, text, utf8Bytes, options = {}, displayLabel = filename) {
    if (options.targetTable) {
        const mappingBuild = buildTableMappingConfigForCsv(text, options.targetTable, {
            filename,
            source: options.source,
            overrideSource: Boolean(options.source),
            delimiter: options.delimiter,
            dateOrder: options.dateOrder,
            defaultCurrency: options.currency,
            accountName: options.account,
            defaultLocation: options.location,
            columnOverrides: options.columnOverrides
        });
        if (!mappingBuild.ok) {
            console.error(`Error mapping ${displayLabel} to "${options.targetTable}": ${mappingBuild.error}`);
            return { errors: 1, imported: 0 };
        }

        const result = await DataImporter.import(filename, text, {
            ...options,
            customMapping: mappingBuild.config,
            utf8Bytes
        });
        if (result.skippedUnchanged) {
            console.log(result.message);
            return { errors: 0, imported: 0 };
        }
        if ((result.success || 0) === 0) {
            const errMsg = result.message || 'No valid rows matched the target table schema.';
            console.error(`Error importing ${displayLabel} into "${options.targetTable}": ${errMsg}`);
            if (Array.isArray(result.errorDetails) && result.errorDetails.length > 0) {
                for (const detail of result.errorDetails.slice(0, 5)) {
                    console.error(`  - ${detail}`);
                }
            }
            if (result.reason === 'row_errors_aborted' && (result.validRows || 0) > 0) {
                console.error(`  Tip: Pass --skip-errors to import the ${result.validRows} valid row${result.validRows === 1 ? '' : 's'} and skip invalid rows.`);
            }
            return { errors: Math.max(1, result.errors || 0), imported: 0 };
        }
        const skipNote = result.skippedInvalidRows > 0
            ? `, skipped ${result.skippedInvalidRows} invalid row${result.skippedInvalidRows === 1 ? '' : 's'}`
            : '';
        console.log(
            `Imported ${result.success} row${result.success === 1 ? '' : 's'} into "${options.targetTable}" (source: "${mappingBuild.config.source}"${skipNote}, errors: ${result.errors || 0}).`
        );
        if (Array.isArray(result.errorDetails) && result.errorDetails.length > 0) {
            for (const detail of result.errorDetails.slice(0, 5)) {
                console.warn(`  Skipped row: ${detail}`);
            }
        }
        return { errors: result.errors || 0, imported: result.success || 0 };
    }

    const result = await DataImporter.import(filename, text, { ...options, utf8Bytes });
    console.log(displayLabel !== filename ? `${displayLabel}: ${result.message || 'Processed'}` : (result.message || `Processed ${displayLabel}`));
    if (Array.isArray(result.errorDetails) && result.errorDetails.length > 0) {
        const prefix = result.skippedInvalidRows > 0 ? 'Skipped row' : 'Row error';
        for (const detail of result.errorDetails.slice(0, 5)) {
            console.warn(`  ${prefix}: ${detail}`);
        }
        if (result.reason === 'row_errors_aborted' && (result.validRows || 0) > 0) {
            console.warn(`  Tip: Pass --skip-errors to import the ${result.validRows} valid row${result.validRows === 1 ? '' : 's'} and skip invalid rows.`);
        }
    }
    return { errors: result.errors || 0, imported: result.success || 0 };
}

async function processZipFile(host, zipPath, options = {}) {
    const JSZip = await loadJsZip(host);
    const rawBytes = await host.readBytes(zipPath);
    const zip = await JSZip.loadAsync(rawBytes);

    let totalErrors = 0;
    let totalImported = 0;
    const entries = Object.values(zip.files)
        .filter(entry => !entry.dir)
        .sort((a, b) => compareArchiveEntryOrder(a.name, b.name));

    for (const entry of entries) {
        if (!isSupportedArchiveEntry(entry.name)) continue;
        if (options.targetTable && !/\.(?:csv|tsv|txt)(?:\.gz)?$/i.test(entry.name)) continue;
        const uncompressedSize = entry._data && typeof entry._data.uncompressedSize === 'number'
            ? entry._data.uncompressedSize
            : 0;
        if (uncompressedSize > MAX_ARCHIVE_ENTRY_BYTES) {
            console.warn(`Skipping oversized archive entry (${Math.round(uncompressedSize / (1024 * 1024))} MB > 100 MB): ${entry.name}`);
            continue;
        }
        const entryBytes = await entry.async('uint8array');
        const { filename, text, utf8Bytes } = await decodeImportBytes(entryBytes, entry.name);
        const outcome = await importDecodedPayload(filename, text, utf8Bytes, options, entry.name);
        totalErrors += outcome.errors;
        totalImported += outcome.imported;
    }

    return { errors: totalErrors, imported: totalImported };
}

async function processPath(host, inputPath, options = {}, isRootCall = true) {
    const stat = await host.stat(inputPath);
    let totalErrors = 0;
    let totalImported = 0;

    if (stat.isDirectory) {
        const files = [...(await host.readDir(inputPath))].sort(compareArchiveEntryOrder);
        for (const file of files) {
            if (file.startsWith('.')) continue;
            const childPath = joinPath(inputPath, file);
            const childStat = await host.stat(childPath);
            const isZip = file.toLowerCase().endsWith('.zip');
            if (!childStat.isDirectory && !isZip && !isSupportedArchiveEntry(file)) {
                continue;
            }
            if (!childStat.isDirectory && !isZip && options.targetTable && !/\.(?:csv|tsv|txt)(?:\.gz)?$/i.test(file)) {
                continue;
            }
            const outcome = await processPath(host, childPath, options, false);
            totalErrors += outcome.errors;
            totalImported += outcome.imported;
        }
    } else if (inputPath.toLowerCase().endsWith('.zip')) {
        const outcome = await processZipFile(host, inputPath, options);
        totalErrors += outcome.errors;
        totalImported += outcome.imported;
    } else {
        if (!isRootCall && !isSupportedArchiveEntry(baseName(inputPath))) {
            return { errors: 0, imported: 0 };
        }
        if (stat.size > MAX_ARCHIVE_ENTRY_BYTES) {
            console.warn(`Skipping oversized file (${Math.round(stat.size / (1024 * 1024))} MB > 100 MB): ${inputPath}`);
            return { errors: 0, imported: 0 };
        }
        const outcome = await processFile(host, inputPath, options);
        totalErrors += outcome.errors;
        totalImported += outcome.imported;
    }

    return { errors: totalErrors, imported: totalImported };
}

async function processFile(host, filePath, options = {}) {
    const rawBytes = await host.readBytes(filePath);
    const rawName = baseName(filePath);
    const { filename, text, utf8Bytes } = await decodeImportBytes(rawBytes, rawName);
    return importDecodedPayload(filename, text, utf8Bytes, options, rawName);
}

async function processStdin(host, options = {}) {
    const rawBytes = await host.readStdinBytes();
    if (!rawBytes || rawBytes.byteLength === 0) {
        console.error('Error: Standard input is empty.');
        return { errors: 1, imported: 0 };
    }
    const syntheticName = `${options.source || options.targetTable || options.provider || 'stdin'}.csv`;
    const { filename, text, utf8Bytes } = await decodeImportBytes(rawBytes, syntheticName);
    return importDecodedPayload(filename, text, utf8Bytes, options, 'stdin');
}

async function summary(host, dbPath) {
    if (!(await host.exists(dbPath))) {
        console.error(`Database file does not exist: ${dbPath}`);
        return 1;
    }

    const bytes = await host.readBytes(dbPath);
    await dbService.connectBytes(bytes, { skipSchemaInit: true });
    try {
        const tables = dbService.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'");
        if (tables.length === 0) {
            console.log('No tables found in the database.');
            return 0;
        }

        console.log(`\nDatabase Summary for ${baseName(dbPath)}:`);
        console.log('='.repeat(50));
        console.log(`${'Table Name'.padEnd(30)} | ${'Row Count'.padStart(15)}`);
        console.log('-'.repeat(50));

        let totalRows = 0;
        for (const tableObj of tables) {
            const tableName = tableObj.name;
            const countRow = dbService.query(`SELECT count(*) as count FROM "${tableName}"`);
            const count = countRow.length > 0 ? countRow[0].count : 0;
            totalRows += count;
            console.log(`${tableName.padEnd(30)} | ${String(count).padStart(15)}`);
        }
        console.log('-'.repeat(50));
        console.log(`${'Total'.padEnd(30)} | ${String(totalRows).padStart(15)}`);
        console.log('='.repeat(50));
        return 0;
    } finally {
        dbService.close();
    }
}

async function verifyDb(host, dbPath) {
    if (!(await host.exists(dbPath))) {
        console.error(`Database file does not exist: ${dbPath}`);
        return 1;
    }

    const bytes = await host.readBytes(dbPath);
    await dbService.connectBytes(bytes, { skipSchemaInit: true });
    try {
        dbService.verifyIntegrity({ full: true });
        const appId = dbService.getApplicationId();
        const userVer = dbService.getUserVersion();
        const tables = dbService.getTables();

        let orphanTx = 0;
        if (tables.includes('transactions') && tables.includes('accounts')) {
            const rows = dbService.query(
                'SELECT COUNT(*) AS count FROM transactions WHERE account_id IS NOT NULL AND account_id NOT IN (SELECT id FROM accounts)'
            );
            orphanTx = rows[0]?.count || 0;
        }
        if (orphanTx > 0) {
            throw new Error(`Found ${orphanTx} transactions referencing missing accounts`);
        }

        console.log(`Verification OK: ${baseName(dbPath)}`);
        console.log(`  SQLite integrity_check : ok`);
        console.log(`  Foreign key check      : ok`);
        console.log(`  Application ID         : 0x${appId.toString(16)} (expected 0x${APP_APPLICATION_ID.toString(16)})`);
        console.log(`  Schema user_version    : ${userVer} (app supports up to ${APP_SCHEMA_VERSION})`);
        console.log(`  Tables verified        : ${tables.length}`);
        return 0;
    } finally {
        dbService.close();
    }
}

async function optimizeDb(host, dbPath) {
    if (!(await host.exists(dbPath))) {
        console.error(`Database file does not exist: ${dbPath}`);
        return 1;
    }

    const inputBytes = await host.readBytes(dbPath);
    const beforeSize = inputBytes.byteLength;
    await dbService.connectBytes(inputBytes);
    try {
        dbService.optimize();
        const outputBytes = dbService.export();
        await host.writeBytesAtomic(dbPath, outputBytes);
        const afterSize = outputBytes.byteLength;
        const delta = beforeSize - afterSize;
        console.log(`Optimized ${baseName(dbPath)}: ${beforeSize} -> ${afterSize} bytes (${delta >= 0 ? `reclaimed ${delta}` : `grew ${-delta}`} bytes).`);
        return 0;
    } finally {
        dbService.close();
    }
}

function escapeCsvField(val) {
    if (val === null || val === undefined) return '';
    const str = String(val);
    if (/[",\r\n]/.test(str)) {
        return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
}

async function exportDb(host, dbPath, outputDir, format = 'jsonl') {
    if (!(await host.exists(dbPath))) {
        console.error(`Database file does not exist: ${dbPath}`);
        return 1;
    }
    if (!['jsonl', 'csv'].includes(format)) {
        console.error(`Unsupported export format "${format}". Choose "jsonl" or "csv".`);
        return 1;
    }

    await host.mkdir(outputDir);
    const bytes = await host.readBytes(dbPath);
    await dbService.connectBytes(bytes, { skipSchemaInit: true });
    try {
        const ddlRows = dbService.query(
            "SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name"
        );
        const schemaSql = ddlRows.map(r => `${r.sql};`).join('\n\n') + '\n';
        await host.writeText(joinPath(outputDir, 'schema.sql'), schemaSql);

        const tables = [...dbService.getTables()].sort();
        let exportedRows = 0;

        for (const table of tables) {
            const cols = dbService.query(`PRAGMA table_info("${table}")`).map(c => c.name);
            const rows = dbService.query(`SELECT * FROM "${table}" ORDER BY id ASC`);
            exportedRows += rows.length;

            if (format === 'jsonl') {
                const lines = rows.map(r => JSON.stringify(r)).join('\n');
                await host.writeText(joinPath(outputDir, `${table}.jsonl`), lines ? `${lines}\n` : '');
            } else {
                const header = cols.map(escapeCsvField).join(',');
                const body = rows.map(r => cols.map(c => escapeCsvField(r[c])).join(',')).join('\n');
                await host.writeText(joinPath(outputDir, `${table}.csv`), body ? `${header}\n${body}\n` : `${header}\n`);
            }
        }

        console.log(`Exported ${tables.length} tables (${exportedRows} total rows) + schema.sql to ${outputDir} (${format.toUpperCase()}).`);
        return 0;
    } finally {
        dbService.close();
    }
}

async function rollbackBatchCli(host, dbPath, batchIdRaw) {
    if (!(await host.exists(dbPath))) {
        console.error(`Database file does not exist: ${dbPath}`);
        return 1;
    }
    const batchId = Number.parseInt(batchIdRaw, 10);
    if (Number.isNaN(batchId)) {
        console.error(`Invalid batch ID: "${batchIdRaw}"`);
        return 1;
    }

    const bytes = await host.readBytes(dbPath);
    await dbService.connectBytes(bytes);
    try {
        const res = rollbackImportBatch(batchId);
        await host.writeBytesAtomic(dbPath, dbService.export());
        console.log(`Rolled back import batch #${res.batchId} (${res.filename}): deleted ${res.deletedRows} rows.`);
        return 0;
    } finally {
        dbService.close();
    }
}

function normalizeCliDelimiter(raw) {
    if (raw === undefined || raw === null || raw === '') return 'auto';
    if (raw === '\t') return '\t';
    const v = String(raw).trim().toLowerCase();
    if (v === 'auto') return 'auto';
    if (v === ',' || v === 'comma') return ',';
    if (v === ';' || v === 'semicolon' || v === 'semi') return ';';
    if (v === '\\t' || v === 'tab' || v === 'tsv') return '\t';
    return null;
}

function normalizeCliDateOrder(raw) {
    if (raw === undefined || raw === null || raw === '') return 'auto';
    const v = String(raw).trim().toLowerCase();
    if (v === 'auto') return 'auto';
    if (v === 'ymd' || v === 'iso') return 'ymd';
    if (v === 'mdy' || v === 'us') return 'mdy';
    if (v === 'dmy' || v === 'eu') return 'dmy';
    return null;
}

function schemaCmd(rawTable) {
    if (!rawTable) {
        console.log('\nImportable SQLite Tables (--table <name>):');
        console.log('='.repeat(78));
        console.log(`${'Table'.padEnd(22)} | ${'Time Key'.padEnd(10)} | Description`);
        console.log('-'.repeat(78));
        for (const meta of CUSTOM_CSV_TABLES) {
            const timeKey = meta.timeMode === 'none' ? '(none)' : (meta.timeMode === 'date' ? 'date' : 'timestamp');
            console.log(`${meta.table.padEnd(22)} | ${timeKey.padEnd(10)} | ${meta.label}`);
        }
        console.log('='.repeat(78));
        console.log('Inspect columns & unit helpers for a table: node life.js schema <table_name>');
        return 0;
    }

    const resolved = resolveTargetTableName(rawTable);
    if (!resolved) {
        const allTables = CUSTOM_CSV_TABLES.map(t => t.table).join(', ');
        console.error(`Error: Unknown table "${rawTable}".\nValid tables: ${allTables}`);
        return 1;
    }

    const meta = getCustomCsvTableMeta(resolved);
    const schemaFields = meta.fields.filter(f => !f.key.startsWith('_'));
    const helperFields = meta.fields.filter(f => f.key.startsWith('_') && f.type !== 'extra');

    console.log(`\nTable: ${meta.table} (${meta.label})`);
    if (meta.overflowCol) {
        console.log(`Overflow JSON column: ${meta.overflowCol}`);
    }
    console.log('\nSQLite Schema Columns (use directly as CSV headers):');
    for (const f of schemaFields) {
        const req = f.required ? ' [required]' : '';
        const typeDesc = f.type === 'datetime'
            ? 'datetime (ISO 8601 or Unix ms/s)'
            : (f.type === 'date' ? 'date (YYYY-MM-DD)' : f.type);
        console.log(`  ${f.key.padEnd(28)} ${typeDesc}${req}`);
    }

    if (helperFields.length > 0) {
        console.log('\nUnit-Conversion & Helper Targets (matched by alias or via --map <col>=<target>):');
        for (const f of helperFields) {
            console.log(`  ${f.key.padEnd(28)} ${f.label}`);
        }
    }

    const sampleCols = schemaFields
        .filter(f => !f.schemaOnly || f.key === 'amount_cents' || f.key === 'balance_cents')
        .slice(0, 4)
        .map(f => f.key)
        .join(',');
    console.log(`\nExample:\n  node life.js import <db_path> - --table ${meta.table} --source agent <<'CSV'\n  ${sampleCols}\n  CSV`);
    return 0;
}

function parseImportCliArgs(rawArgs) {
    const positionals = [];
    let provider = null;
    let rawTable = null;
    let source = null;
    const mapSpecs = [];
    let rawDelimiter = 'auto';
    let rawDateOrder = 'auto';
    let currency = '';
    let account = '';
    let location = '';
    let demo = false;
    let skipUnchangedFiles = false;
    let skipInvalidRows = false;
    let backup = false;
    let useStdin = false;

    const valueFlags = new Set([
        '--provider', '--table', '--source', '--map',
        '--delimiter', '--date-order', '--currency', '--account', '--location'
    ]);

    for (let i = 1; i < rawArgs.length; i++) {
        const arg = rawArgs[i];
        if (arg === '-') {
            positionals.push(arg);
            continue;
        }
        if (!arg.startsWith('-')) {
            positionals.push(arg);
            continue;
        }

        let flag = arg;
        let inlineVal = null;
        const eqIdx = arg.indexOf('=');
        if (eqIdx !== -1) {
            flag = arg.slice(0, eqIdx);
            inlineVal = arg.slice(eqIdx + 1);
        }

        if (flag === '--demo') {
            demo = true;
            continue;
        }
        if (flag === '--skip-unchanged') {
            skipUnchangedFiles = true;
            continue;
        }
        if (flag === '--skip-errors') {
            skipInvalidRows = true;
            continue;
        }
        if (flag === '--backup') {
            backup = true;
            continue;
        }
        if (flag === '--stdin') {
            useStdin = true;
            continue;
        }

        if (valueFlags.has(flag)) {
            const val = inlineVal !== null ? inlineVal : rawArgs[++i];
            if (val === undefined) {
                return { error: `Missing value for ${flag}.` };
            }
            if (flag === '--provider') provider = val;
            else if (flag === '--table') rawTable = val;
            else if (flag === '--source') source = val;
            else if (flag === '--map') mapSpecs.push(val);
            else if (flag === '--delimiter') rawDelimiter = val;
            else if (flag === '--date-order') rawDateOrder = val;
            else if (flag === '--currency') currency = val;
            else if (flag === '--account') account = val;
            else if (flag === '--location') location = val;
            continue;
        }

        return { error: `Unknown import option "${arg}".` };
    }

    const dbPath = positionals[0] || null;
    const inputPath = positionals[1] || (useStdin ? '-' : null);

    return {
        dbPath,
        inputPath,
        provider,
        rawTable,
        source,
        mapSpecs,
        rawDelimiter,
        rawDateOrder,
        currency,
        account,
        location,
        demo,
        skipUnchangedFiles,
        skipInvalidRows,
        backup,
        useStdin: useStdin || inputPath === '-'
    };
}

async function importCmd(host, rawArgs) {
    const parsed = parseImportCliArgs(rawArgs);
    if (parsed.error) {
        console.error(`Error: ${parsed.error}`);
        printUsage();
        return 1;
    }

    const {
        dbPath,
        inputPath,
        provider,
        rawTable,
        source,
        mapSpecs,
        rawDelimiter,
        rawDateOrder,
        currency,
        account,
        location,
        demo,
        skipUnchangedFiles,
        skipInvalidRows,
        backup,
        useStdin
    } = parsed;

    if (!dbPath || !inputPath) {
        console.error('Error: Missing database path or input path (pass "-" or --stdin to read from standard input).');
        printUsage();
        return 1;
    }

    if (rawTable && provider) {
        console.error('Error: Cannot combine --table and --provider. Use --table <table> [--source <slug>] for CSV table imports.');
        return 1;
    }

    let targetTable = null;
    if (rawTable) {
        targetTable = resolveTargetTableName(rawTable);
        if (!targetTable) {
            const allTables = CUSTOM_CSV_TABLES.map(t => t.table).join(', ');
            console.error(`Error: Unknown target table "${rawTable}".\nValid tables: ${allTables}`);
            return 1;
        }
    }

    const delimiter = normalizeCliDelimiter(rawDelimiter);
    if (!delimiter) {
        console.error(`Error: Invalid --delimiter "${rawDelimiter}". Expected auto, ",", ";", or "tab".`);
        return 1;
    }

    const dateOrder = normalizeCliDateOrder(rawDateOrder);
    if (!dateOrder) {
        console.error(`Error: Invalid --date-order "${rawDateOrder}". Expected auto, ymd, mdy, or dmy.`);
        return 1;
    }

    let columnOverrides = [];
    if (mapSpecs.length > 0) {
        if (!targetTable) {
            console.error('Error: --map requires --table <table_name>.');
            return 1;
        }
        try {
            columnOverrides = parseColumnMapOverrides(mapSpecs);
        } catch (err) {
            console.error(`Error: ${err.message}`);
            return 1;
        }
    }

    if (!useStdin && !(await host.exists(inputPath))) {
        console.error(`Error: Input path does not exist: ${inputPath}`);
        return 1;
    }

    const dbExists = await host.exists(dbPath);
    if (backup && dbExists) {
        const bakPath = `${dbPath}.bak`;
        await host.copyFile(dbPath, bakPath);
        console.log(`Created backup at ${bakPath}`);
    }

    const initialBytes = dbExists ? await host.readBytes(dbPath) : null;
    await dbService.connectBytes(initialBytes);
    try {
        if (demo) {
            const accounts = [
                { id: 1, name: 'SFCU Checking', account_number: '******3444', type: 'checking', currency: 'USD', balance_cents: 543210, source: 'demo' },
                { id: 2, name: 'Savings', account_number: null, type: 'savings', currency: 'USD', balance_cents: 1200050, source: 'demo' },
                { id: 3, name: '401k', account_number: null, type: 'retirement', currency: 'USD', balance_cents: 8500000, source: 'demo' },
                { id: 4, name: 'Crypto Wallet', account_number: null, type: 'sellable_asset', currency: 'USD', balance_cents: 320000, source: 'demo' }
            ];
            dbService.query('BEGIN TRANSACTION');
            for (const acc of accounts) {
                const existing = dbService.query('SELECT id FROM accounts WHERE id = ?', [acc.id]);
                if (existing.length > 0) {
                    dbService.query(
                        'UPDATE accounts SET name = ?, account_number = ?, type = ?, currency = ?, balance_cents = ?, source = ? WHERE id = ?',
                        [acc.name, acc.account_number, acc.type, acc.currency, acc.balance_cents, acc.source, acc.id]
                    );
                } else {
                    dbService.query(
                        'INSERT INTO accounts (id, name, account_number, type, currency, balance_cents, source) VALUES (?, ?, ?, ?, ?, ?, ?)',
                        [acc.id, acc.name, acc.account_number, acc.type, acc.currency, acc.balance_cents, acc.source]
                    );
                }
            }
            dbService.query('COMMIT');
        }

        const importOptions = {
            provider,
            targetTable,
            source,
            delimiter,
            dateOrder,
            currency,
            account,
            location,
            columnOverrides,
            demo,
            skipUnchangedFiles,
            skipInvalidRows
        };

        const outcome = useStdin
            ? await processStdin(host, importOptions)
            : await processPath(host, inputPath, importOptions, true);

        if (!dbExists && !demo && outcome.imported === 0 && outcome.errors > 0) {
            return 1;
        }

        dbService.verifyIntegrity();
        await host.writeBytesAtomic(dbPath, dbService.export());
        return outcome.errors > 0 ? 1 : 0;
    } finally {
        dbService.close();
    }
}

export async function runCli(args, host = cliHost) {
    if (!args || args.length === 0 || args[0] === '--help' || args[0] === '-h') {
        printUsage();
        return 0;
    }

    const command = args[0];
    try {
        if (command === 'summary') {
            if (!args[1]) {
                console.error('Error: Missing database path.');
                printUsage();
                return 1;
            }
            return await summary(host, args[1]);
        }
        if (command === 'verify') {
            if (!args[1]) {
                console.error('Error: Missing database path.');
                printUsage();
                return 1;
            }
            return await verifyDb(host, args[1]);
        }
        if (command === 'optimize') {
            if (!args[1]) {
                console.error('Error: Missing database path.');
                printUsage();
                return 1;
            }
            return await optimizeDb(host, args[1]);
        }
        if (command === 'export') {
            if (!args[1] || !args[2]) {
                console.error('Error: Missing database path or output directory.');
                printUsage();
                return 1;
            }
            let format = 'jsonl';
            for (let i = 3; i < args.length; i++) {
                if (args[i] === '--format' && args[i + 1]) {
                    format = args[i + 1].toLowerCase();
                    i++;
                }
            }
            return await exportDb(host, args[1], args[2], format);
        }
        if (command === 'rollback') {
            if (!args[1] || !args[2]) {
                console.error('Error: Missing database path or batch ID.');
                printUsage();
                return 1;
            }
            return await rollbackBatchCli(host, args[1], args[2]);
        }
        if (command === 'schema') {
            return schemaCmd(args[1] || null);
        }
        if (command === 'import') {
            return await importCmd(host, args);
        }

        console.error(`Error: Unknown command "${command}"`);
        printUsage();
        return 1;
    } catch (e) {
        console.error(`Command "${command}" failed: ${e.message}`);
        return 1;
    }
}

function printUsage() {
    console.log(`
Usage:
  node life.js summary <db_path>
  node life.js schema [table_name]
  node life.js verify <db_path>
  node life.js optimize <db_path>
  node life.js export <db_path> <output_dir> [--format jsonl|csv]
  node life.js rollback <db_path> <batch_id>
  node life.js import <db_path> <file_or_dir_or_-> [options]

  (Portable across Node.js, Deno, and Bun via WebAssembly SQLite & standard Web APIs.)

Import Options:
  --table <name>        Import CSV/TSV directly into a target SQLite table (run "node life.js schema" to list all 21 tables)
  --source <slug>       Set provenance source tag for --table imports (defaults to filename slug)
  --map <col=field,...> Override CSV column-to-field mapping for --table (repeatable; use col=ignore to skip a column)
  --delimiter <char>    CSV delimiter for --table: auto (default), ",", ";", or "tab"
  --date-order <order>  Slash-date order for --table: auto (default), ymd, mdy, or dmy
  --currency <code>     Default ISO 4217 currency for finance --table imports (default: auto / USD)
  --account <name>      Target account name for finance transactions / account_balances --table imports
  --location <name>     Property/meter location for energy & water imports (defaults to CSV or latest known location)
  --stdin               Read CSV/JSON/ICS payload from standard input (same as passing "-" as input path)
  --provider <name>     Force a built-in data provider (pge, tesla, sfcu, amex, sg, withings, cronometer, google_timeline, google_calendar, spotify, flume, twitter)
  --skip-unchanged      Skip files whose SHA-256 already exists in import_batches
  --skip-errors         Import valid rows and skip invalid rows when a file contains row errors
  --backup              Copy <db_path> to <db_path>.bak before importing
  --demo                Seed demo accounts and generate 2025 demo notes
`);
}

if (isMainModule(import.meta)) {
    const code = await runCli(getCliArgs());
    applyExitCode(code);
}
