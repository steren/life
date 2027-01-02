import { APP_APPLICATION_ID, APP_SCHEMA_VERSION, dbService } from './src/db.js';
import { computeSha256Hex, DataImporter } from './src/services/data-importer.js';
import { rollbackImportBatch } from './src/services/data-repository.js';
import {
    compareArchiveEntryOrder,
    isArchiveFilename,
    isSupportedArchiveEntry,
    isTarArchiveFilename,
    isZipArchiveFilename,
    MAX_ARCHIVE_ENTRY_BYTES
} from './src/utils/archive-filter.js';
import {
    buildTableMappingConfigForCsv,
    CUSTOM_CSV_TABLES,
    getCustomCsvTableMeta,
    parseColumnMapOverrides,
    resolveTargetTableName
} from './src/utils/custom-csv-mapper.js';
import { decodeImportBytes } from './src/utils/file-decoder.js';
import { extractTarArchive } from './src/utils/tar-archive.js';
import { openZipArchive } from './src/utils/zip-archive.js';
import {
    applyExitCode,
    baseName,
    cliHost,
    getCliArgs,
    isMainModule,
    joinPath
} from './src/utils/cli-host.js';

async function resolveCliEnergyLocation(host, parsed, displayLabel, sessionState, options = {}) {
    const fileLocations = DataImporter.extractParsedEnergyFileLocations(parsed);
    const detectedLocation = fileLocations[0] || '';

    if (sessionState) {
        if (fileLocations.length === 0 && sessionState.promptedLocation) {
            return { ok: true, location: sessionState.promptedLocation };
        }
        if (fileLocations.length === 1 && sessionState.promptedByFileLocation?.has(detectedLocation)) {
            return { ok: true, location: sessionState.promptedByFileLocation.get(detectedLocation) };
        }
    }

    const rememberChoice = (chosen) => {
        if (!sessionState) return;
        sessionState.promptedLocation = chosen;
        if (detectedLocation) {
            if (!sessionState.promptedByFileLocation) {
                sessionState.promptedByFileLocation = new Map();
            }
            sessionState.promptedByFileLocation.set(detectedLocation, chosen);
        }
    };

    const knownLocations = DataImporter.listEnergyLocationsInDb();
    const canPrompt = Boolean(
        !options.useStdin &&
        host &&
        typeof host.isInteractive === 'function' &&
        host.isInteractive() &&
        typeof host.promptLine === 'function'
    );

    if (!canPrompt) {
        if (detectedLocation) {
            console.error(
                `Error: "${displayLabel}" (${parsed.importerName}) location "${detectedLocation}" did not match any existing location. Pass --location "<address or property name>".`
            );
        } else {
            console.error(
                `Error: "${displayLabel}" (${parsed.importerName}) has no embedded location. Pass --location "<address or property name>".`
            );
        }
        if (knownLocations.length > 0) {
            console.error(`  Existing locations in database: ${knownLocations.map(l => `"${l}"`).join(', ')}`);
        }
        return { ok: false };
    }

    if (detectedLocation) {
        console.log(`\nLocation required for "${displayLabel}" (${parsed.importerName}) [file location: "${detectedLocation}"]:`);
    } else {
        console.log(`\nLocation required for "${displayLabel}" (${parsed.importerName}):`);
    }
    if (knownLocations.length > 0) {
        for (let i = 0; i < knownLocations.length; i++) {
            console.log(`  [${i + 1}] ${knownLocations[i]}`);
        }
        const rangeHint = knownLocations.length > 1 ? `1-${knownLocations.length}` : '1';
        const promptLabel = detectedLocation
            ? `Select [${rangeHint}] or type a new location: `
            : `Select [${rangeHint}] (Enter for [1]) or type a new location: `;
        for (let attempt = 0; attempt < 3; attempt++) {
            const ans = await host.promptLine(promptLabel);
            if (ans === null) {
                console.error('Error: Import cancelled (no location provided).');
                return { ok: false };
            }
            const trimmed = DataImporter.normalizeEnergyLocation(ans);
            if (!trimmed) {
                if (!detectedLocation) {
                    const chosen = knownLocations[0];
                    rememberChoice(chosen);
                    return { ok: true, location: chosen };
                }
                console.warn(`  Enter ${rangeHint} to pick an existing location or type a new location name.`);
                continue;
            }
            if (/^\d+$/.test(trimmed)) {
                const idx = Number.parseInt(trimmed, 10) - 1;
                if (idx >= 0 && idx < knownLocations.length) {
                    const chosen = knownLocations[idx];
                    rememberChoice(chosen);
                    return { ok: true, location: chosen };
                }
                console.warn(`  Invalid selection "${trimmed}". Enter ${rangeHint} or type a location name.`);
                continue;
            }
            rememberChoice(trimmed);
            return { ok: true, location: trimmed };
        }
        console.error('Error: No valid location selected.');
        return { ok: false };
    }

    for (let attempt = 0; attempt < 3; attempt++) {
        const ans = await host.promptLine('Enter property address or location name: ');
        if (ans === null) {
            console.error('Error: Import cancelled (no location provided).');
            return { ok: false };
        }
        const trimmed = DataImporter.normalizeEnergyLocation(ans);
        if (trimmed) {
            rememberChoice(trimmed);
            return { ok: true, location: trimmed };
        }
        console.warn('  Location cannot be empty.');
    }

    console.error('Error: Location is required for energy and water imports.');
    return { ok: false };
}

async function importDecodedPayload(host, filename, text, utf8Bytes, options = {}, displayLabel = filename, sessionState = {}) {
    let customMapping = null;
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
            defaultLat: options.lat,
            defaultLng: options.lng,
            columnOverrides: options.columnOverrides
        });
        if (!mappingBuild.ok) {
            console.error(`Error mapping ${displayLabel} to "${options.targetTable}": ${mappingBuild.error}`);
            return { errors: 1, imported: 0 };
        }
        customMapping = mappingBuild.config;
    }

    let effectiveOptions = customMapping
        ? { ...options, customMapping, utf8Bytes }
        : { ...options, utf8Bytes };

    const sha256 = await computeSha256Hex(utf8Bytes || text);
    const skippable = DataImporter.findSkippablePriorBatch(sha256, {
        ...effectiveOptions,
        requireEnergyLocation: true
    });
    if (skippable) {
        const skipMsg = `Skipped unchanged file (${skippable.provider || filename}): ${skippable.rows_processed} rows already imported.`;
        console.log(options.targetTable ? skipMsg : (displayLabel !== filename ? `${displayLabel}: ${skipMsg}` : skipMsg));
        return { errors: 0, imported: 0 };
    }

    const parsed = await DataImporter.parseAndMap(filename, text, {
        ...effectiveOptions,
        precomputedSha256: sha256
    });

    let result;
    if (parsed.abortedResult) {
        result = parsed.abortedResult;
    } else {
        if (DataImporter.parsedNeedsEnergyLocation(parsed, effectiveOptions)) {
            const locChoice = await resolveCliEnergyLocation(host, parsed, displayLabel, sessionState, effectiveOptions);
            if (!locChoice.ok) {
                return { errors: 1, imported: 0 };
            }
            effectiveOptions = {
                ...effectiveOptions,
                location: locChoice.location,
                customMapping: effectiveOptions.customMapping
                    ? { ...effectiveOptions.customMapping, defaultLocation: locChoice.location }
                    : null
            };
        }
        result = await DataImporter.commitParsedImport(filename, parsed, {
            ...effectiveOptions,
            requireEnergyLocation: true
        });
    }

    if (options.targetTable) {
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
        const verb = options.isSingleRowAdd ? 'Added' : 'Imported';
        console.log(
            `${verb} ${result.success} row${result.success === 1 ? '' : 's'} into "${options.targetTable}" (source: "${effectiveOptions.customMapping.source}"${skipNote}${options.isSingleRowAdd ? '' : `, errors: ${result.errors || 0}`}).`
        );
        if (Array.isArray(result.errorDetails) && result.errorDetails.length > 0) {
            for (const detail of result.errorDetails.slice(0, 5)) {
                console.warn(`  Skipped row: ${detail}`);
            }
        }
        if (options.targetTable === 'dives' && !options.demo) {
            const diveItems = parsed?.itemsByTable?.dives || [];
            const missingCoords = diveItems.filter(d => d.lat == null || d.lng == null).length;
            if (missingCoords > 0) {
                console.log(
                    `  Tip: ${missingCoords} dive row${missingCoords === 1 ? ' has' : 's have'} no lat/lng coordinates and will not appear on maps. Look up coordinates and include lat,lng (or pass --lat <deg> --lng <deg>).`
                );
            }
        }
        return { errors: result.errors || 0, imported: result.success || 0 };
    }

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

async function processZipFile(host, zipPath, options = {}, sessionState = {}) {
    const randomAccess = typeof host.openRandomAccess === 'function'
        ? await host.openRandomAccess(zipPath)
        : null;

    let totalErrors = 0;
    let totalImported = 0;
    try {
        const zip = await openZipArchive(randomAccess || await host.readBytes(zipPath));
        const entries = zip.entries
            .filter(entry => !entry.dir)
            .sort((a, b) => compareArchiveEntryOrder(a.name, b.name));

        for (const entry of entries) {
            if (!isSupportedArchiveEntry(entry.name)) continue;
            if (options.targetTable && !/\.(?:csv|tsv|txt)(?:\.gz)?$/i.test(entry.name)) continue;
            if (entry.uncompressedSize > MAX_ARCHIVE_ENTRY_BYTES) {
                console.warn(`Skipping oversized archive entry (${Math.round(entry.uncompressedSize / (1024 * 1024))} MB > 100 MB): ${entry.name}`);
                continue;
            }
            const entryBytes = await entry.extract();
            const { filename, text, utf8Bytes } = await decodeImportBytes(entryBytes, entry.name);
            const outcome = await importDecodedPayload(host, filename, text, utf8Bytes, options, entry.name, sessionState);
            totalErrors += outcome.errors;
            totalImported += outcome.imported;
        }
    } finally {
        if (randomAccess) {
            await randomAccess.close();
        }
    }

    return { errors: totalErrors, imported: totalImported };
}

async function processTarFile(host, tarPath, options = {}, sessionState = {}) {
    const inputSource = typeof host.readStream === 'function'
        ? await host.readStream(tarPath)
        : await host.readBytes(tarPath);

    const { entries } = await extractTarArchive(inputSource, {
        maxEntryBytes: MAX_ARCHIVE_ENTRY_BYTES,
        filterEntry: (entryName) => {
            if (!isSupportedArchiveEntry(entryName)) return false;
            if (options.targetTable && !/\.(?:csv|tsv|txt)(?:\.gz)?$/i.test(entryName)) return false;
            return true;
        },
        onOversizedEntry: (entryName, uncompressedSize) => {
            console.warn(`Skipping oversized archive entry (${Math.round(uncompressedSize / (1024 * 1024))} MB > 100 MB): ${entryName}`);
        }
    });

    entries.sort((a, b) => compareArchiveEntryOrder(a.name, b.name));

    let totalErrors = 0;
    let totalImported = 0;
    for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        entries[i] = null;
        const { filename, text, utf8Bytes } = await decodeImportBytes(entry.bytes, entry.name);
        const outcome = await importDecodedPayload(host, filename, text, utf8Bytes, options, entry.name, sessionState);
        totalErrors += outcome.errors;
        totalImported += outcome.imported;
    }

    return { errors: totalErrors, imported: totalImported };
}

async function processPath(host, inputPath, options = {}, isRootCall = true, sessionState = {}) {
    const stat = await host.stat(inputPath);
    let totalErrors = 0;
    let totalImported = 0;

    if (stat.isDirectory) {
        const files = [...(await host.readDir(inputPath))].sort(compareArchiveEntryOrder);
        for (const file of files) {
            if (file.startsWith('.')) continue;
            const childPath = joinPath(inputPath, file);
            const childStat = await host.stat(childPath);
            const isArchive = isArchiveFilename(file);
            if (!childStat.isDirectory && !isArchive && !isSupportedArchiveEntry(file)) {
                continue;
            }
            if (!childStat.isDirectory && !isArchive && options.targetTable && !/\.(?:csv|tsv|txt)(?:\.gz)?$/i.test(file)) {
                continue;
            }
            const outcome = await processPath(host, childPath, options, false, sessionState);
            totalErrors += outcome.errors;
            totalImported += outcome.imported;
        }
    } else if (isZipArchiveFilename(inputPath)) {
        const outcome = await processZipFile(host, inputPath, options, sessionState);
        totalErrors += outcome.errors;
        totalImported += outcome.imported;
    } else if (isTarArchiveFilename(inputPath)) {
        const outcome = await processTarFile(host, inputPath, options, sessionState);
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
        const outcome = await processFile(host, inputPath, options, sessionState);
        totalErrors += outcome.errors;
        totalImported += outcome.imported;
    }

    return { errors: totalErrors, imported: totalImported };
}

async function processFile(host, filePath, options = {}, sessionState = {}) {
    const rawBytes = await host.readBytes(filePath);
    const rawName = baseName(filePath);
    const { filename, text, utf8Bytes } = await decodeImportBytes(rawBytes, rawName);
    return importDecodedPayload(host, filename, text, utf8Bytes, options, rawName, sessionState);
}

async function processStdin(host, options = {}, sessionState = {}) {
    const rawBytes = await host.readStdinBytes();
    if (!rawBytes || rawBytes.byteLength === 0) {
        console.error('Error: Standard input is empty.');
        return { errors: 1, imported: 0 };
    }
    const syntheticName = `${options.source || options.targetTable || options.provider || 'stdin'}.csv`;
    const { filename, text, utf8Bytes } = await decodeImportBytes(rawBytes, syntheticName);
    return importDecodedPayload(host, filename, text, utf8Bytes, options, 'stdin', sessionState);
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

    const hasLatLng = schemaFields.some(f => f.key === 'lat') && schemaFields.some(f => f.key === 'lng');
    const hasTravelCoords = schemaFields.some(f => f.key === 'start_lat') && schemaFields.some(f => f.key === 'end_lat');
    if (hasLatLng) {
        console.log('\nCoordinates:');
        console.log('  Always look up and supply decimal-degree lat (-90..90) and lng (-180..180) for spots/places');
        console.log('  (via lat,lng columns or --lat <deg> --lng <deg>) so entries appear on maps.');
    } else if (hasTravelCoords) {
        console.log('\nCoordinates:');
        console.log('  Look up and include start_lat,start_lng and end_lat,end_lng when origin/destination are known.');
    }

    const baseSampleKeys = schemaFields
        .filter(f => !f.schemaOnly || f.key === 'amount_cents' || f.key === 'balance_cents')
        .slice(0, 4)
        .map(f => f.key);
    if (hasLatLng) {
        if (!baseSampleKeys.includes('lat')) baseSampleKeys.push('lat');
        if (!baseSampleKeys.includes('lng')) baseSampleKeys.push('lng');
    }
    const sampleCols = baseSampleKeys.join(',');
    const addFlagsExample = baseSampleKeys
        .slice(0, 4)
        .map(k => `--${k.replace(/_/g, '-')} <val>`)
        .concat(hasLatLng && !baseSampleKeys.slice(0, 4).includes('lat') ? ['--lat <deg> --lng <deg>'] : [])
        .join(' ');
    console.log(`\nExamples:\n  node life.js add <db_path> --table ${meta.table} ${addFlagsExample} --backup\n  node life.js import <db_path> - --table ${meta.table} --source agent --backup <<'CSV'\n  ${sampleCols}\n  CSV`);
    return 0;
}

function parseCoordinatePair(rawLat, rawLng) {
    const hasLat = rawLat !== null && rawLat !== undefined && String(rawLat).trim() !== '';
    const hasLng = rawLng !== null && rawLng !== undefined && String(rawLng).trim() !== '';
    if (!hasLat && !hasLng) {
        return { ok: true, lat: null, lng: null };
    }
    if (!hasLat || !hasLng) {
        return { ok: false, error: '--lat and --lng must be provided together.' };
    }
    const lat = Number(String(rawLat).trim());
    const lng = Number(String(rawLng).trim());
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
        return { ok: false, error: `Invalid --lat "${rawLat}". Expected decimal degrees between -90 and 90.` };
    }
    if (!Number.isFinite(lng) || lng < -180 || lng > 180) {
        return { ok: false, error: `Invalid --lng "${rawLng}". Expected decimal degrees between -180 and 180.` };
    }
    return { ok: true, lat, lng };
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
    let rawLat = null;
    let rawLng = null;
    let demo = false;
    let skipUnchangedFiles = false;
    let skipInvalidRows = false;
    let backup = false;
    let useStdin = false;
    let resolveTcoLinks = true;

    const valueFlags = new Set([
        '--provider', '--table', '--source', '--map',
        '--delimiter', '--date-order', '--currency', '--account', '--location',
        '--lat', '--latitude', '--lng', '--lon', '--longitude'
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
        if (flag === '--no-resolve-links') {
            resolveTcoLinks = false;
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
            else if (flag === '--lat' || flag === '--latitude') rawLat = val;
            else if (flag === '--lng' || flag === '--lon' || flag === '--longitude') rawLng = val;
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
        rawLat,
        rawLng,
        demo,
        skipUnchangedFiles,
        skipInvalidRows,
        backup,
        useStdin: useStdin || inputPath === '-',
        resolveTcoLinks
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
        rawLat,
        rawLng,
        demo,
        skipUnchangedFiles,
        skipInvalidRows,
        backup,
        useStdin,
        resolveTcoLinks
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

    const coordCheck = parseCoordinatePair(rawLat, rawLng);
    if (!coordCheck.ok) {
        console.error(`Error: ${coordCheck.error}`);
        return 1;
    }
    if (coordCheck.lat !== null && !targetTable) {
        console.error('Error: --lat and --lng require --table <table_name> (e.g. dives, visits, or location).');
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
            const demoSnapshots = [
                { timestamp: new Date('2025-01-01T12:00:00Z').getTime(), account: 'Savings', balance_cents: 1050000, currency: 'USD', source: 'demo' },
                { timestamp: new Date('2025-12-30T12:00:00Z').getTime(), account: 'Savings', balance_cents: 1200050, currency: 'USD', source: 'demo' },
                { timestamp: new Date('2025-01-01T12:00:00Z').getTime(), account: '401k', balance_cents: 7600000, currency: 'USD', source: 'demo' },
                { timestamp: new Date('2025-12-30T12:00:00Z').getTime(), account: '401k', balance_cents: 8500000, currency: 'USD', source: 'demo' },
                { timestamp: new Date('2025-01-01T12:00:00Z').getTime(), account: 'Crypto Wallet', balance_cents: 240000, currency: 'USD', source: 'demo' },
                { timestamp: new Date('2025-12-30T12:00:00Z').getTime(), account: 'Crypto Wallet', balance_cents: 320000, currency: 'USD', source: 'demo' }
            ];
            dbService.query('BEGIN TRANSACTION');
            for (const snap of demoSnapshots) {
                dbService.query(
                    'INSERT OR REPLACE INTO balances (timestamp, account, balance_cents, currency, source) VALUES (?, ?, ?, ?, ?)',
                    [snap.timestamp, snap.account, snap.balance_cents, snap.currency, snap.source]
                );
            }
            dbService.query('COMMIT');
        }

        const sessionState = { promptedLocation: '', tcoCache: new Map() };
        const importOptions = {
            provider,
            targetTable,
            source,
            delimiter,
            dateOrder,
            currency,
            account,
            location,
            lat: coordCheck.lat,
            lng: coordCheck.lng,
            columnOverrides,
            demo,
            skipUnchangedFiles,
            skipInvalidRows,
            useStdin,
            resolveTcoLinks,
            tcoCache: sessionState.tcoCache,
            onTcoResolved: ({ total, resolved }) => {
                if (resolved > 0) {
                    const detail = resolved === total ? `${resolved}` : `${resolved} of ${total}`;
                    console.log(`  Resolved ${detail} t.co link${resolved === 1 ? '' : 's'}.`);
                }
            }
        };

        const outcome = useStdin
            ? await processStdin(host, importOptions, sessionState)
            : await processPath(host, inputPath, importOptions, true, sessionState);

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

function resolveAddFieldKey(rawFlagName, meta) {
    const norm = String(rawFlagName || '').trim().toLowerCase().replace(/-/g, '_');
    if (!norm) return null;
    if (norm === 'lon' || norm === 'longitude') {
        if (meta.fields.some(f => f.key === 'lng')) return 'lng';
    }
    if (norm === 'latitude') {
        if (meta.fields.some(f => f.key === 'lat')) return 'lat';
    }

    const validFields = meta.fields.filter(f => f.type !== 'extra' && f.key !== 'source');
    const exact = validFields.find(f => f.key.toLowerCase() === norm);
    if (exact) return exact.key;

    const helper = validFields.find(f => f.key.toLowerCase() === `_${norm}`);
    if (helper) return helper.key;

    const aliasMatch = validFields.find(f =>
        (f.aliases || []).some(a => a.toLowerCase().replace(/[\s-]+/g, '_') === norm)
    );
    return aliasMatch ? aliasMatch.key : null;
}

function parseAddCliArgs(rawArgs) {
    const positionals = [];
    let rawTable = null;
    let source = 'manual';
    let rawDateOrder = 'auto';
    let backup = false;
    const rawEntries = [];

    for (let i = 1; i < rawArgs.length; i++) {
        const arg = rawArgs[i];
        if (!arg.startsWith('--')) {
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

        if (flag === '--backup') {
            backup = true;
            continue;
        }

        const val = inlineVal !== null ? inlineVal : rawArgs[++i];
        if (val === undefined || val === '--backup') {
            return { error: `Missing value for ${flag}.` };
        }

        if (flag === '--table') {
            rawTable = val;
        } else if (flag === '--source') {
            source = val;
        } else if (flag === '--date-order') {
            rawDateOrder = val;
        } else if (flag === '--set') {
            const setEq = val.indexOf('=');
            if (setEq <= 0) {
                return { error: `Invalid --set "${val}". Expected "<column>=<value>".` };
            }
            rawEntries.push({
                rawName: val.slice(0, setEq).trim(),
                value: val.slice(setEq + 1)
            });
        } else {
            rawEntries.push({
                rawName: flag.slice(2),
                value: val
            });
        }
    }

    return {
        dbPath: positionals[0] || null,
        extraPositionals: positionals.slice(1),
        rawTable,
        source,
        rawDateOrder,
        backup,
        rawEntries
    };
}

async function addCmd(host, rawArgs) {
    const parsed = parseAddCliArgs(rawArgs);
    if (parsed.error) {
        console.error(`Error: ${parsed.error}`);
        return 1;
    }
    if (parsed.extraPositionals.length > 0) {
        console.error(`Error: Unexpected positional argument "${parsed.extraPositionals[0]}". Pass fields as --<column> <value>.`);
        return 1;
    }
    if (!parsed.dbPath || !parsed.rawTable) {
        console.error('Error: Usage: node life.js add <db_path> --table <table_name> --<column> <value> [...] [--backup]');
        return 1;
    }

    const targetTable = resolveTargetTableName(parsed.rawTable);
    if (!targetTable) {
        const allTables = CUSTOM_CSV_TABLES.map(t => t.table).join(', ');
        console.error(`Error: Unknown target table "${parsed.rawTable}".\nValid tables: ${allTables}`);
        return 1;
    }

    const dateOrder = normalizeCliDateOrder(parsed.rawDateOrder);
    if (!dateOrder) {
        console.error(`Error: Invalid --date-order "${parsed.rawDateOrder}". Expected auto, ymd, mdy, or dmy.`);
        return 1;
    }

    const meta = getCustomCsvTableMeta(targetTable);
    const fieldValues = new Map();
    for (const { rawName, value } of parsed.rawEntries) {
        const key = resolveAddFieldKey(rawName, meta);
        if (!key) {
            const validFlags = meta.fields
                .filter(f => f.type !== 'extra' && f.key !== 'source')
                .map(f => `--${f.key.replace(/^_/, '').replace(/_/g, '-')}`)
                .join(', ');
            console.error(`Error: Unknown field "--${rawName}" for table "${targetTable}".\nValid flags: ${validFlags}`);
            return 1;
        }
        fieldValues.set(key, value);
    }

    if (fieldValues.size === 0) {
        console.error(`Error: Provide at least one column flag for "${targetTable}" (run "node life.js schema ${targetTable}" to inspect columns).`);
        return 1;
    }

    if (fieldValues.has('lat') || fieldValues.has('lng')) {
        const coordCheck = parseCoordinatePair(fieldValues.get('lat'), fieldValues.get('lng'));
        if (!coordCheck.ok) {
            console.error(`Error: ${coordCheck.error}`);
            return 1;
        }
    }

    const keys = [...fieldValues.keys()];
    const headerLine = keys.map(escapeCsvField).join(',');
    const valueLine = keys.map(k => escapeCsvField(fieldValues.get(k))).join(',');
    const csvText = `${headerLine}\n${valueLine}\n`;
    const utf8Bytes = new TextEncoder().encode(csvText);
    const columnOverrides = keys.map(k => ({ csvColumn: k, targetField: k }));

    const dbExists = await host.exists(parsed.dbPath);
    if (parsed.backup && dbExists) {
        const bakPath = `${parsed.dbPath}.bak`;
        await host.copyFile(parsed.dbPath, bakPath);
        console.log(`Created backup at ${bakPath}`);
    }

    const initialBytes = dbExists ? await host.readBytes(parsed.dbPath) : null;
    await dbService.connectBytes(initialBytes);
    try {
        const outcome = await importDecodedPayload(
            host,
            `${parsed.source || targetTable}_add.csv`,
            csvText,
            utf8Bytes,
            {
                targetTable,
                source: parsed.source || 'manual',
                delimiter: ',',
                dateOrder,
                columnOverrides,
                isSingleRowAdd: true,
                useStdin: true
            },
            'add'
        );
        if (outcome.imported === 0 && outcome.errors > 0) {
            return 1;
        }
        dbService.verifyIntegrity();
        await host.writeBytesAtomic(parsed.dbPath, dbService.export());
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
        if (command === 'add') {
            return await addCmd(host, args);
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
  node life.js add <db_path> --table <name> --<column> <value> [...] [--backup]
  node life.js import <db_path> <file_or_dir_or_-> [options]

  (Portable across Node.js, Deno, and Bun via WebAssembly SQLite & standard Web APIs.)

Import Options:
  --table <name>        Import CSV/TSV directly into a target SQLite table (run "node life.js schema" to list all tables)
  --source <slug>       Set provenance source tag for --table imports (defaults to filename slug)
  --map <col=field,...> Override CSV column-to-field mapping for --table (repeatable; use col=ignore to skip a column)
  --delimiter <char>    CSV delimiter for --table: auto (default), ",", ";", or "tab"
  --date-order <order>  Slash-date order for --table: auto (default), ymd, mdy, or dmy
  --currency <code>     Default ISO 4217 currency for finance --table imports (default: auto / USD)
  --account <name>      Target account name for finance transactions / balances imports
  --location <name>     Property/meter location for energy & water imports (prompts interactively when omitted)
  --lat <deg>           Default latitude (-90..90) for spatial --table imports (dives, visits, location)
  --lng <deg>           Default longitude (-180..180, alias --lon) for spatial --table imports
  --stdin               Read CSV/JSON/ICS payload from standard input (same as passing "-" as input path)
  --provider <name>     Force a built-in data provider (pge, tesla, sfcu, amex, sg, withings, cronometer, google_timeline, google_calendar, spotify, flume, twitter)
  --skip-unchanged      Skip files whose SHA-256 already exists in import_batches
  --skip-errors         Import valid rows and skip invalid rows when a file contains row errors
  --no-resolve-links    Skip resolving remaining t.co short links over HTTP during Twitter imports
  --backup              Copy <db_path> to <db_path>.bak before importing
  --demo                Seed demo balances and generate 2025 demo notes
`);
}

if (isMainModule(import.meta)) {
    const code = await runCli(getCliArgs());
    applyExitCode(code);
}
