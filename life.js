import { APP_APPLICATION_ID, APP_SCHEMA_VERSION, dbService } from './src/db.js';
import { DataImporter } from './src/services/data-importer.js';
import { rollbackImportBatch } from './src/services/data-repository.js';
import { compareArchiveEntryOrder, isSupportedArchiveEntry, MAX_ARCHIVE_ENTRY_BYTES } from './src/utils/archive-filter.js';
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

async function processZipFile(host, zipPath, options = {}) {
    const JSZip = await loadJsZip(host);
    const rawBytes = await host.readBytes(zipPath);
    const zip = await JSZip.loadAsync(rawBytes);

    let totalErrors = 0;
    const entries = Object.values(zip.files)
        .filter(entry => !entry.dir)
        .sort((a, b) => compareArchiveEntryOrder(a.name, b.name));

    for (const entry of entries) {
        if (!isSupportedArchiveEntry(entry.name)) continue;
        const uncompressedSize = entry._data && typeof entry._data.uncompressedSize === 'number'
            ? entry._data.uncompressedSize
            : 0;
        if (uncompressedSize > MAX_ARCHIVE_ENTRY_BYTES) {
            console.warn(`Skipping oversized archive entry (${Math.round(uncompressedSize / (1024 * 1024))} MB > 100 MB): ${entry.name}`);
            continue;
        }
        const entryBytes = await entry.async('uint8array');
        const { filename, text, utf8Bytes } = await decodeImportBytes(entryBytes, entry.name);
        const result = await DataImporter.import(filename, text, { ...options, utf8Bytes });
        console.log(`${entry.name}: ${result.message || 'Processed'}`);
        totalErrors += result.errors || 0;
    }

    return totalErrors;
}

async function processPath(host, inputPath, options = {}, isRootCall = true) {
    const stat = await host.stat(inputPath);
    let totalErrors = 0;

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
            totalErrors += await processPath(host, childPath, options, false);
        }
    } else if (inputPath.toLowerCase().endsWith('.zip')) {
        totalErrors += await processZipFile(host, inputPath, options);
    } else {
        if (!isRootCall && !isSupportedArchiveEntry(baseName(inputPath))) {
            return 0;
        }
        if (stat.size > MAX_ARCHIVE_ENTRY_BYTES) {
            console.warn(`Skipping oversized file (${Math.round(stat.size / (1024 * 1024))} MB > 100 MB): ${inputPath}`);
            return 0;
        }
        totalErrors += await processFile(host, inputPath, options);
    }

    return totalErrors;
}

async function processFile(host, filePath, options = {}) {
    const rawBytes = await host.readBytes(filePath);
    const rawName = baseName(filePath);
    const { filename, text, utf8Bytes } = await decodeImportBytes(rawBytes, rawName);

    const result = await DataImporter.import(filename, text, { ...options, utf8Bytes });
    console.log(result.message || `Processed ${rawName}`);
    return result.errors || 0;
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

async function importCmd(host, dbPath, inputPath, args) {
    if (!(await host.exists(inputPath))) {
        console.error(`Error: Input path does not exist: ${inputPath}`);
        return 1;
    }

    let provider = null;
    let demo = false;
    let skipUnchangedFiles = false;
    let backup = false;

    for (let i = 3; i < args.length; i++) {
        if (args[i] === '--provider') {
            provider = args[i + 1];
            i++;
        } else if (args[i] === '--demo') {
            demo = true;
        } else if (args[i] === '--skip-unchanged') {
            skipUnchangedFiles = true;
        } else if (args[i] === '--backup') {
            backup = true;
        }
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

        const totalErrors = await processPath(host, inputPath, { provider, demo, skipUnchangedFiles }, true);
        dbService.verifyIntegrity();
        await host.writeBytesAtomic(dbPath, dbService.export());
        return totalErrors > 0 ? 1 : 0;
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
        if (command === 'import') {
            if (!args[1] || !args[2]) {
                console.error('Error: Missing database path or input path.');
                printUsage();
                return 1;
            }
            return await importCmd(host, args[1], args[2], args);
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
  node life.js verify <db_path>
  node life.js optimize <db_path>
  node life.js export <db_path> <output_dir> [--format jsonl|csv]
  node life.js rollback <db_path> <batch_id>
  node life.js import <db_path> <file_or_dir_path> [options]

  (Portable across Node.js, Deno, and Bun via WebAssembly SQLite & standard Web APIs.)

Import Options:
  --provider <name>  Force a specific data provider (pge, tesla, sfcu, withings, cronometer, google_timeline, google_calendar, spotify, flume, divelog, twitter)
  --skip-unchanged   Skip files whose SHA-256 already exists in import_batches
  --backup           Copy <db_path> to <db_path>.bak before importing
  --demo             Seed demo accounts and generate 2025 demo notes
`);
}

if (isMainModule(import.meta)) {
    const code = await runCli(getCliArgs());
    applyExitCode(code);
}
