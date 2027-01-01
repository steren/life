import { CSVParser } from '../utils/csv-parser.js';
import { dbService } from '../db.js';
import { PgeImporter } from '../importers/energy/pge.js';
import { TeslaImporter } from '../importers/energy/tesla.js';
import { SfcuImporter } from '../importers/finance/sfcu.js';
import { AmexImporter } from '../importers/finance/amex.js';
import { SgImporter } from '../importers/finance/sg.js';
import { WithingsImporter } from '../importers/health/withings.js';
import { CronometerImporter } from '../importers/health/cronometer.js';
import { GoogleTimelineImporter } from '../importers/location/google-timeline.js';
import { FlumeImporter } from '../importers/water/flume.js';
import { SpotifyImporter } from '../importers/music/spotify.js';
import { TwitterImporter } from '../importers/social/twitter.js';
import { GoogleCalendarImporter } from '../importers/calendar/google-calendar.js';
import { mapCustomCsvRows } from '../utils/custom-csv-mapper.js';
import { ICSParser } from '../utils/ics-parser.js';
import { formatLocalDate, parseLocalDate } from '../utils/day-range.js';

const DAILY_UNIQUE_TABLES = ['steps', 'nutrition_daily', 'gas_daily', 'water_daily'];
const ENERGY_LOCATION_TABLES = new Set(['electricity_hourly', 'gas_daily', 'water_daily']);
const MAX_ERROR_DETAILS = 25;
const INSTANT_UNIQUE_TABLES = [
    'location', 'place_visits', 'electricity_hourly',
    'weight', 'height', 'body_temperature', 'sleep', 'heart',
    'activities', 'account_balances'
];
const COMPLEX_KEY_TABLES = [
    'accounts', 'transactions', 'dives', 'nutrition_servings', 'music', 'calendar_events', 'posts'
];

export async function computeSha256Hex(content) {
    if (!globalThis.crypto || !globalThis.crypto.subtle) return null;
    const bytes = content instanceof Uint8Array
        ? content
        : new TextEncoder().encode(content);
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest))
        .map(b => b.toString(16).padStart(2, '0'))
        .join('');
}

/**
 * Returns up to `maxLen` leading characters of `str` after skipping UTF-8 BOM and
 * leading whitespace, without allocating a trimmed copy of multi-megabyte strings.
 */
function peekTrimmedPrefix(str, maxLen = 24) {
    if (!str) return '';
    const len = str.length;
    let idx = 0;
    if (idx < len && str.charCodeAt(idx) === 0xFEFF) idx++;
    while (idx < len && str.charCodeAt(idx) <= 32) idx++;
    return str.slice(idx, idx + maxLen);
}

export class DataImporter {

    static importers = [
        PgeImporter, TeslaImporter, SfcuImporter, AmexImporter, SgImporter, WithingsImporter,
        CronometerImporter, GoogleTimelineImporter, FlumeImporter,
        SpotifyImporter, GoogleCalendarImporter, TwitterImporter
    ];

    static resolveProvider(provider) {
        if (!provider) return null;
        const normalized = provider.trim().toLowerCase();
        const aliases = {
            google_timeline: 'google-timeline',
            'google-calendar': 'google_calendar',
            american_express: 'amex',
            'american-express': 'amex',
            societe_generale: 'sg',
            'societe-generale': 'sg',
            'société_générale': 'sg',
            'société-générale': 'sg'
        };
        const targetSource = aliases[normalized] || normalized;
        return this.importers.find(i => i.source === targetSource) || null;
    }

    /**
     * Pure CPU-only step (safe to run inside a Web Worker or on main thread):
     * computes SHA-256, parses CSV/JSON/ICS, detects importer, maps rows, and runs postProcess.
     */
    static async parseAndMap(filename, content, options = {}) {
        const sha256 = options.precomputedSha256 || await computeSha256Hex(options.utf8Bytes || content);

        if (options.customMapping) {
            let parsedCsv;
            try {
                parsedCsv = CSVParser.parseForMapping(content, {
                    delimiter: options.customMapping.delimiter || 'auto'
                });
            } catch (e) {
                return {
                    abortedResult: {
                        success: 0,
                        skipped: 0,
                        errors: 1,
                        reason: 'parse_error',
                        message: 'Failed to parse CSV: ' + e.message
                    }
                };
            }

            if (!parsedCsv.rows || parsedCsv.rows.length === 0) {
                return {
                    abortedResult: {
                        success: 0,
                        skipped: 0,
                        errors: 0,
                        reason: 'empty',
                        message: 'CSV file has no data rows.'
                    }
                };
            }

            const mapped = mapCustomCsvRows(parsedCsv.rows, options.customMapping);
            if (mapped.items.length === 0) {
                return {
                    abortedResult: {
                        success: 0,
                        validRows: 0,
                        skipped: 0,
                        errors: mapped.errorCount,
                        errorDetails: mapped.errorDetails || [],
                        reason: 'no_items',
                        importerName: 'CustomCsvMapper',
                        importerSource: mapped.source,
                        message: 'No valid rows matched the selected column mapping.'
                    }
                };
            }

            if (mapped.errorCount > 0 && !options.skipInvalidRows) {
                return {
                    abortedResult: {
                        success: 0,
                        validRows: mapped.items.length,
                        skipped: 0,
                        errors: mapped.errorCount,
                        errorDetails: mapped.errorDetails || [],
                        reason: 'row_errors_aborted',
                        importerName: 'CustomCsvMapper',
                        importerSource: mapped.source,
                        message: `Not imported (0 rows written) — ${mapped.errorCount.toLocaleString()} row${mapped.errorCount === 1 ? ' has an error' : 's have errors'} (${mapped.items.length.toLocaleString()} valid row${mapped.items.length === 1 ? '' : 's'} ready).`
                    }
                };
            }

            if (options.demo) {
                for (const item of mapped.items) {
                    applyDemoNotes(mapped.table, item);
                }
            }

            return {
                importerName: 'CustomCsvMapper',
                importerSource: mapped.source,
                sha256,
                itemsByTable: { [mapped.table]: mapped.items },
                errorCount: 0,
                skippedInvalidRows: mapped.errorCount || 0,
                errorDetails: mapped.errorDetails || []
            };
        }

        let rows;
        let jsonData;
        const parseContent = content;
        const prefix = peekTrimmedPrefix(parseContent, 24);
        const lowerName = filename.toLowerCase();
        const isArchiveJs = prefix.startsWith('window.YTD.');
        const hasJsonExt = lowerName.endsWith('.json') || lowerName.endsWith('.geojson');
        const looksLikeJson = prefix.startsWith('{') || prefix.startsWith('[');
        const isIcs = lowerName.endsWith('.ics') || prefix.startsWith('BEGIN:VCALENDAR');
        let isJson = isArchiveJs || hasJsonExt;

        try {
            if (isArchiveJs) {
                const eqIdx = parseContent.indexOf('=');
                const rawJson = parseContent.slice(eqIdx + 1).trim().replace(/;\s*$/, '');
                jsonData = JSON.parse(rawJson);
                isJson = true;
            } else if (isIcs) {
                rows = ICSParser.parse(parseContent);
                isJson = false;
            } else if (hasJsonExt) {
                jsonData = JSON.parse(parseContent);
                isJson = true;
            } else if (looksLikeJson) {
                try {
                    jsonData = JSON.parse(parseContent);
                    isJson = true;
                } catch {
                    const delim = CSVParser.detectDelimiter(parseContent);
                    rows = CSVParser.parse(parseContent, { delimiter: delim });
                    isJson = false;
                }
            } else {
                const delim = CSVParser.detectDelimiter(parseContent);
                rows = CSVParser.parse(parseContent, { delimiter: delim });
                isJson = false;
            }
        } catch (e) {
            return {
                abortedResult: {
                    success: 0,
                    skipped: 0,
                    errors: 1,
                    reason: 'parse_error',
                    message: 'Failed to parse file: ' + e.message
                }
            };
        }

        if ((!isJson && (!rows || rows.length === 0)) || (isJson && !jsonData)) {
            if (!isJson && /^(?:.*[/\\])?note\.csv(?:\.gz)?$/i.test(filename) && /\bmedicines\b/i.test(parseContent)) {
                return {
                    abortedResult: {
                        success: 0,
                        skipped: 1,
                        benignEmpty: true,
                        errors: 0,
                        importerName: 'WithingsImporter',
                        importerSource: 'withings',
                        message: 'No notes recorded in note.csv.'
                    }
                };
            }
            return {
                abortedResult: {
                    success: 0,
                    skipped: 0,
                    errors: 0,
                    reason: 'empty',
                    message: 'File is empty or could not be parsed.'
                }
            };
        }

        const detectContext = { filename, isJson, isIcs, rows };
        let ImporterClass = null;
        if (options.provider) {
            ImporterClass = this.resolveProvider(options.provider);
        } else {
            const target = isJson ? jsonData : rows;
            let bestScore = 0;
            for (const candidate of this.importers) {
                const score = typeof candidate.detectConfidence === 'function'
                    ? candidate.detectConfidence(target, detectContext)
                    : (candidate.detect(target, detectContext) ? 50 : 0);
                if (score > bestScore) {
                    bestScore = score;
                    ImporterClass = candidate;
                }
            }
        }

        if (!ImporterClass) {
            return {
                abortedResult: {
                    success: 0,
                    skipped: 0,
                    errors: 0,
                    reason: 'unknown_format',
                    message: 'Unknown file format.'
                }
            };
        }

        const defaultTable = ImporterClass.getTable();
        const source = ImporterClass.source || options.provider || null;
        let errorCount = 0;
        const errorDetails = [];

        const itemsToProcess = isJson
            ? (ImporterClass.extractItems ? ImporterClass.extractItems(jsonData, detectContext) : (Array.isArray(jsonData) ? jsonData : [jsonData]))
            : rows;

        const processedItems = [];
        for (let rowIdx = 0; rowIdx < itemsToProcess.length; rowIdx++) {
            const row = itemsToProcess[rowIdx];
            try {
                const mapped = ImporterClass.mapRow(row, detectContext);
                if (!mapped) continue;

                let table = defaultTable;
                let data = mapped;

                if (mapped.table && mapped.data) {
                    table = mapped.table;
                    data = mapped.data;
                }

                if (data && typeof data === 'object' && source && !data.source) {
                    data.source = source;
                }

                if (options.demo) {
                    applyDemoNotes(table, data);
                }

                if (table) {
                    processedItems.push({ table, data });
                }
            } catch (err) {
                console.warn('Row mapping error', err);
                errorCount++;
                if (errorDetails.length < MAX_ERROR_DETAILS) {
                    const label = isJson ? `Item ${rowIdx + 1}` : `Row ${rowIdx + 2}`;
                    errorDetails.push(`${label}: ${err && err.message ? err.message : String(err)}`);
                }
            }
        }

        if (processedItems.length === 0) {
            if (errorCount === 0 && typeof ImporterClass.isBenignEmptyStream === 'function' && ImporterClass.isBenignEmptyStream(detectContext)) {
                return {
                    abortedResult: {
                        success: 0,
                        skipped: 1,
                        benignEmpty: true,
                        errors: 0,
                        importerName: ImporterClass.name,
                        importerSource: ImporterClass.source || source || null,
                        message: 'No active measurements recorded in this sensor file.'
                    }
                };
            }
            return {
                abortedResult: {
                    success: 0,
                    skipped: 0,
                    errors: errorCount,
                    errorDetails,
                    reason: 'no_items',
                    importerName: ImporterClass.name,
                    importerSource: ImporterClass.source || source || null,
                    message: `Type: ${ImporterClass.name}. No valid items found.`
                }
            };
        }

        let itemsByTable = {};
        for (const item of processedItems) {
            if (!itemsByTable[item.table]) itemsByTable[item.table] = [];
            itemsByTable[item.table].push(item.data);
        }

        if (ImporterClass.postProcess) {
            itemsByTable = ImporterClass.postProcess(itemsByTable, detectContext);
        }

        const hasRemainingItems = Object.values(itemsByTable).some(list => Array.isArray(list) && list.length > 0);
        if (!hasRemainingItems) {
            if (errorCount === 0 && typeof ImporterClass.isBenignEmptyStream === 'function' && ImporterClass.isBenignEmptyStream(detectContext)) {
                return {
                    abortedResult: {
                        success: 0,
                        skipped: 1,
                        benignEmpty: true,
                        errors: 0,
                        importerName: ImporterClass.name,
                        importerSource: ImporterClass.source || source || null,
                        message: 'No active measurements recorded in this sensor file.'
                    }
                };
            }
            return {
                abortedResult: {
                    success: 0,
                    skipped: 0,
                    errors: errorCount,
                    errorDetails,
                    reason: 'no_items',
                    importerName: ImporterClass.name,
                    importerSource: ImporterClass.source || source || null,
                    message: `Type: ${ImporterClass.name}. No valid items found.`
                }
            };
        }

        for (const items of Object.values(itemsByTable)) {
            for (const item of items) {
                if (item && typeof item === 'object' && item.source === undefined) {
                    item.source = source;
                }
            }
        }

        if (errorCount > 0 && !options.skipInvalidRows) {
            const validRows = Object.entries(itemsByTable).reduce(
                (sum, [tbl, list]) => sum + (tbl.startsWith('_') ? 0 : (Array.isArray(list) ? list.length : 0)),
                0
            );
            return {
                abortedResult: {
                    success: 0,
                    validRows,
                    skipped: 0,
                    errors: errorCount,
                    errorDetails,
                    reason: 'row_errors_aborted',
                    importerName: ImporterClass.name,
                    importerSource: ImporterClass.source || source || null,
                    message: `Not imported (0 rows written) — ${errorCount.toLocaleString()} row${errorCount === 1 ? ' has an error' : 's have errors'} (${validRows.toLocaleString()} valid row${validRows === 1 ? '' : 's'} ready).`
                }
            };
        }

        return {
            importerName: ImporterClass.name,
            importerSource: ImporterClass.source || source || null,
            sha256,
            itemsByTable,
            errorCount: 0,
            skippedInvalidRows: errorCount,
            errorDetails
        };
    }

    static async import(filename, content, options = {}) {
        await dbService.ensureInitialized();

        const sha256 = options.precomputedSha256 || await computeSha256Hex(options.utf8Bytes || content);
        if (options.skipUnchangedFiles && !options.demo && sha256 && dbService.getTables().includes('import_batches')) {
            const prior = dbService.query(
                'SELECT id, provider, rows_processed FROM import_batches WHERE sha256 = ? AND errors_count = 0 LIMIT 1',
                [sha256]
            );
            const expectedSource = options.customMapping
                ? (String(options.customMapping.source || 'custom_csv').trim() || 'custom_csv')
                : (options.provider ? this.resolveProvider(options.provider)?.source : null);
            if (prior.length > 0 && (!expectedSource || prior[0].provider === expectedSource)) {
                return {
                    success: 0,
                    skipped: 1,
                    skippedUnchanged: true,
                    errors: 0,
                    message: `Skipped unchanged file (${prior[0].provider || filename}): ${prior[0].rows_processed} rows already imported.`
                };
            }
        }

        const parsed = await this.parseAndMap(filename, content, { ...options, precomputedSha256: sha256 });
        if (parsed.abortedResult) {
            return parsed.abortedResult;
        }
        return this.commitParsedImport(filename, parsed, options);
    }

    /**
     * Commits pre-parsed / pre-mapped items (either from main thread or Web Worker)
     * into SQLite inside an atomic transaction stamped with an `import_batch_id`.
     */
    static async commitParsedImport(filename, parsed, options = {}) {
        await dbService.ensureInitialized();

        const { importerName, importerSource, sha256, itemsByTable } = parsed;
        let errorCount = parsed.errorCount || 0;
        let skippedInvalidRows = parsed.skippedInvalidRows || 0;
        const errorDetails = Array.isArray(parsed.errorDetails)
            ? parsed.errorDetails.slice(0, MAX_ERROR_DETAILS)
            : [];
        let successCount = 0;
        const skippedCount = 0;

        console.log(`Detected format: ${importerName}`);

        if (options.skipUnchangedFiles && !options.demo && sha256 && dbService.getTables().includes('import_batches')) {
            const prior = dbService.query(
                'SELECT id, provider, rows_processed FROM import_batches WHERE sha256 = ? AND errors_count = 0 LIMIT 1',
                [sha256]
            );
            const expectedSource = options.customMapping
                ? (String(options.customMapping.source || 'custom_csv').trim() || 'custom_csv')
                : (options.provider ? this.resolveProvider(options.provider)?.source : null);
            if (prior.length > 0 && (!expectedSource || prior[0].provider === expectedSource)) {
                return {
                    success: 0,
                    skipped: 1,
                    skippedUnchanged: true,
                    errors: 0,
                    message: `Skipped unchanged file (${prior[0].provider || filename}): ${prior[0].rows_processed} rows already imported.`
                };
            }
        }

        const prevSuppress = dbService.suppressModificationEvents;
        dbService.suppressModificationEvents = true;
        const scope = dbService.createStatementScope();
        dbService.query('BEGIN TRANSACTION');

        let batchId = null;
        try {
            if (dbService.getTables().includes('import_batches')) {
                scope.run(
                    'INSERT INTO import_batches (timestamp, filename, sha256, provider, rows_processed, errors_count, source, note) VALUES (?, ?, ?, ?, 0, 0, ?, NULL)',
                    [Date.now(), filename, sha256 || null, importerSource, importerSource]
                );
                batchId = scope.lastInsertRowId();
            }

            const touchedAccountIds = new Set();
            const accountCache = new Map();
            const hasCompanionTransactions = Boolean(itemsByTable['transactions'] && itemsByTable['transactions'].length > 0);
            if (hasCompanionTransactions) {
                const txItems = itemsByTable['transactions'];
                const snapshotMap = new Map();

                for (const tx of txItems) {
                    const cacheKey = `${tx.account_id ?? ''}|${tx.account_name ?? ''}|${tx.account_number ?? ''}|${(tx.currency || 'USD').toUpperCase()}|${tx.source || ''}`;
                    let accountId = accountCache.get(cacheKey);
                    if (!accountId) {
                        accountId = this.resolveAccountForTransaction(tx, batchId);
                        accountCache.set(cacheKey, accountId);
                    }
                    tx.account_id = accountId;
                    delete tx.account_number;
                    delete tx.account_name;
                    delete tx.account_type;
                    touchedAccountIds.add(accountId);
                }

                const isNewestFirst = this._inferTransactionsNewestFirst(txItems);

                for (const tx of txItems) {
                    const isPending = typeof tx.status === 'string' && /^pending$/i.test(tx.status.trim());
                    if (tx.balance_cents !== null && tx.balance_cents !== undefined && tx.timestamp) {
                        const snapKey = `${tx.account_id}|${tx.timestamp}`;
                        const prior = snapshotMap.get(snapKey);
                        const shouldReplace = !prior
                            || (prior._isPending && !isPending)
                            || (!isNewestFirst && !(!prior._isPending && isPending));
                        if (shouldReplace) {
                            snapshotMap.set(snapKey, {
                                timestamp: tx.timestamp,
                                account_id: tx.account_id,
                                balance_cents: tx.balance_cents,
                                currency: tx.currency || 'USD',
                                import_batch_id: batchId,
                                source: tx.source || importerSource,
                                _isPending: isPending
                            });
                        }
                    }
                }

                if (snapshotMap.size > 0) {
                    if (!itemsByTable['account_balances']) {
                        itemsByTable['account_balances'] = [];
                    }
                    for (const snap of snapshotMap.values()) {
                        delete snap._isPending;
                        itemsByTable['account_balances'].push(snap);
                    }
                }
            }

            if (itemsByTable['account_balances'] && itemsByTable['account_balances'].length > 0) {
                for (const snap of itemsByTable['account_balances']) {
                    if (snap.account_id && touchedAccountIds.has(snap.account_id)) {
                        delete snap.account_number;
                        delete snap.account_name;
                        delete snap.account_type;
                        continue;
                    }
                    const cacheKey = `${snap.account_id ?? ''}|${snap.account_name ?? ''}|${snap.account_number ?? ''}|${(snap.currency || 'USD').toUpperCase()}|${snap.source || ''}`;
                    let accountId = accountCache.get(cacheKey);
                    if (!accountId) {
                        accountId = this.resolveAccountForTransaction(snap, batchId);
                        accountCache.set(cacheKey, accountId);
                    }
                    snap.account_id = accountId;
                    delete snap.account_number;
                    delete snap.account_name;
                    delete snap.account_type;
                    touchedAccountIds.add(snap.account_id);
                }
            }

            const calendarUidCounts = new Map();
            if (itemsByTable['calendar_events']) {
                for (const item of itemsByTable['calendar_events']) {
                    if (item.uid) {
                        calendarUidCounts.set(item.uid, (calendarUidCounts.get(item.uid) || 0) + 1);
                    }
                }
            }

            this._reconcileEnergyLocations(itemsByTable, options, scope);

            const sleepStageRunPayloads = itemsByTable._sleep_stage_runs || null;
            if (sleepStageRunPayloads) {
                delete itemsByTable._sleep_stage_runs;
            }
            const sleepPhysiologyPayloads = itemsByTable._sleep_physiology_streams || null;
            if (sleepPhysiologyPayloads) {
                delete itemsByTable._sleep_physiology_streams;
            }
            const activityEnrichmentPayloads = itemsByTable._activity_enrichments || null;
            if (activityEnrichmentPayloads) {
                delete itemsByTable._activity_enrichments;
            }

            let totalCandidateRows = 0;
            for (const [tbl, list] of Object.entries(itemsByTable)) {
                if (list && (tbl !== 'account_balances' || !hasCompanionTransactions)) {
                    totalCandidateRows += list.length;
                }
            }
            const onRowProgress = typeof options.onRowProgress === 'function' ? options.onRowProgress : null;
            const yieldEveryRows = Number(options.yieldEveryRows) > 0 ? Number(options.yieldEveryRows) : 0;
            let processedRowCounter = 0;

            const matchTracker = new Map();

            for (const [table, items] of Object.entries(itemsByTable)) {
                if (!items || items.length === 0) continue;

                const isDailyUnique = DAILY_UNIQUE_TABLES.includes(table);
                const isInstantUnique = INSTANT_UNIQUE_TABLES.includes(table);
                const isComplex = COMPLEX_KEY_TABLES.includes(table);

                // Maps uniqueKey -> { id, note, source }
                const existingMap = new Map();

                if (isDailyUnique) {
                    let minDate = null;
                    let maxDate = null;
                    for (const item of items) {
                        if (!item.date) continue;
                        if (minDate === null || item.date < minDate) minDate = item.date;
                        if (maxDate === null || item.date > maxDate) maxDate = item.date;
                    }
                    if (minDate === null) continue;
                    const existingRecords = await this.findExistingDailyBatch(table, minDate, maxDate);
                    for (const r of existingRecords) {
                        existingMap.set(this.buildUniqueKey(table, r), { id: r.id, note: r.note ?? null, source: r.source ?? null });
                    }
                } else if (isInstantUnique) {
                    let minTime = Infinity;
                    let maxTime = -Infinity;
                    for (const item of items) {
                        const t = item.timestamp;
                        if (t !== null && t !== undefined) {
                            if (t < minTime) minTime = t;
                            if (t > maxTime) maxTime = t;
                        }
                    }
                    if (minTime === Infinity) continue;
                    const existingRecords = await this.findExistingBatch(table, minTime, maxTime);
                    for (const r of existingRecords) {
                        existingMap.set(this.buildUniqueKey(table, r), {
                            id: r.id,
                            note: r.note ?? null,
                            source: r.source ?? null,
                            extra_json: r.extra_json ?? null,
                            ecg_afib_result: r.ecg_afib_result ?? null
                        });
                    }
                }

                // Batch-prefetch COMPLEX_KEY_TABLES in [minTime, maxTime] so 50k Spotify/Transaction rows
                // resolve in 1 SQL query instead of 50k individual SELECT queries.
                let complexPrefetch = null;
                if (isComplex) {
                    complexPrefetch = this._prefetchComplexBatch(table, items);
                }

                // Pre-detect intra-file duplicate keys so we only read last_insert_rowid() when needed.
                const duplicateKeys = new Set();
                if (!isComplex) {
                    const seenKeys = new Set();
                    for (const item of items) {
                        const uk = this.buildUniqueKey(table, item);
                        if (seenKeys.has(uk)) duplicateKeys.add(uk);
                        else seenKeys.add(uk);
                    }
                } else {
                    const seenComplex = new Set();
                    for (const item of items) {
                        if (this.isStrictUniqueComplexRow(table, item)) {
                            const ck = `${table}|${this.buildKey(table, item)}`;
                            if (seenComplex.has(ck)) duplicateKeys.add(ck);
                            else seenComplex.add(ck);
                        }
                    }
                }

                // For daily-aggregate electricity exports (e.g. Tesla year CSV), check once up front
                // whether utility-metered rows from another source exist in the covered window.
                let hasOtherElectricitySourceInWindow = false;
                if (table === 'electricity_hourly' && items.some(i => i._isDailyAggregate)) {
                    let minTs = Infinity;
                    let maxTs = -Infinity;
                    let incomingSrc = '';
                    for (const i of items) {
                        if (i.timestamp < minTs) minTs = i.timestamp;
                        if (i.timestamp > maxTs) maxTs = i.timestamp;
                        if (!incomingSrc && i.source) incomingSrc = i.source;
                    }
                    if (minTs !== Infinity) {
                        const checkRows = scope.queryAll(
                            "SELECT COUNT(*) AS cnt FROM electricity_hourly WHERE timestamp >= ? AND timestamp <= ? AND IFNULL(source, '') != '' AND IFNULL(source, '') != ?",
                            [minTs - 12 * 3600000, maxTs + 12 * 3600000, incomingSrc]
                        );
                        hasOtherElectricitySourceInWindow = checkRows.length > 0 && Number(checkRows[0].cnt) > 0;
                    }
                }

                for (const data of items) {
                    try {
                        data.import_batch_id = batchId;
                        let existingEntry = null;

                        if (isComplex) {
                            const strictUnique = this.isStrictUniqueComplexRow(table, data);
                            const key = `${table}|${this.buildKey(table, data)}`;
                            let tracker = matchTracker.get(key);
                            if (!tracker) {
                                let entries = complexPrefetch && complexPrefetch.byKey.has(key)
                                    ? complexPrefetch.byKey.get(key)
                                    : null;

                                if (!entries) {
                                    if (complexPrefetch && complexPrefetch.coversAllForRow(data)) {
                                        entries = [];
                                    } else {
                                        entries = this._findExistingAllWithMeta(table, data, scope);
                                    }
                                }

                                if (entries.length === 0 && table === 'calendar_events' && data.uid && calendarUidCounts.get(data.uid) === 1) {
                                    const byUid = scope.queryAll(
                                        "SELECT id, note, source FROM calendar_events WHERE uid = ? AND IFNULL(source, '') = ?",
                                        [data.uid, data.source ?? '']
                                    );
                                    if (byUid.length === 1) {
                                        entries = [{ id: byUid[0].id, note: byUid[0].note ?? null, source: byUid[0].source ?? null }];
                                    }
                                }
                                tracker = { entries, next: 0, strictUnique };
                                matchTracker.set(key, tracker);
                            }

                            if (tracker.strictUnique) {
                                existingEntry = tracker.entries.length > 0 ? tracker.entries[0] : null;
                            } else if (tracker.next < tracker.entries.length) {
                                existingEntry = tracker.entries[tracker.next++];
                            }

                            if (existingEntry) {
                                await this.update(table, existingEntry.id, data, options, existingEntry, scope);
                                if (table !== 'account_balances' || !hasCompanionTransactions) successCount++;
                            } else {
                                const needId = tracker.strictUnique && duplicateKeys.has(key);
                                const newId = await this.insert(table, data, scope, {
                                    needRowId: needId,
                                    checkNearbyOtherElectricity: hasOtherElectricitySourceInWindow
                                });
                                if (needId && newId) {
                                    tracker.entries = [{ id: newId, note: data.note ?? null, source: data.source ?? null }];
                                }
                                if (table !== 'account_balances' || !hasCompanionTransactions) successCount++;
                            }
                        } else {
                            const uniqueKey = this.buildUniqueKey(table, data);
                            existingEntry = existingMap.get(uniqueKey) || null;

                            if (existingEntry) {
                                await this.update(table, existingEntry.id, data, options, existingEntry, scope);
                                if (table !== 'account_balances' || !hasCompanionTransactions) successCount++;
                            } else {
                                const needId = duplicateKeys.has(uniqueKey);
                                const newId = await this.insert(table, data, scope, {
                                    needRowId: needId,
                                    checkNearbyOtherElectricity: hasOtherElectricitySourceInWindow
                                });
                                if (needId && newId) {
                                    existingMap.set(uniqueKey, {
                                        id: newId,
                                        note: data.note ?? null,
                                        source: data.source ?? null,
                                        extra_json: data.extra_json ?? null,
                                        ecg_afib_result: data.ecg_afib_result ?? null
                                    });
                                }
                                if (table !== 'account_balances' || !hasCompanionTransactions) successCount++;
                            }
                        }
                    } catch (err) {
                        console.warn('Row import error', err);
                        errorCount++;
                        if (errorDetails.length < MAX_ERROR_DETAILS) {
                            const dateHint = data.date || (typeof data.timestamp === 'number' && !Number.isNaN(data.timestamp)
                                ? new Date(data.timestamp).toISOString().slice(0, 10)
                                : '');
                            const nameHint = data.description || data.spot || data.title || data.food_name || data.track_name || data.name || '';
                            const ctxParts = [table, dateHint, nameHint ? String(nameHint).slice(0, 36) : ''].filter(Boolean);
                            errorDetails.push(`${ctxParts.join(' · ')}: ${err && err.message ? err.message : String(err)}`);
                        }
                    }

                    if (table !== 'account_balances' || !hasCompanionTransactions) {
                        processedRowCounter++;
                        if (onRowProgress && (processedRowCounter % 5000 === 0 || processedRowCounter === totalCandidateRows)) {
                            onRowProgress(processedRowCounter, totalCandidateRows);
                        }
                        if (yieldEveryRows > 0 && processedRowCounter % yieldEveryRows === 0) {
                            await new Promise(resolve => setTimeout(resolve, 0));
                        }
                    }
                }
            }

            for (const accountId of touchedAccountIds) {
                const latestSnap = scope.queryAll(
                    'SELECT balance_cents, currency FROM account_balances WHERE account_id = ? ORDER BY timestamp DESC, id DESC LIMIT 1',
                    [accountId]
                );
                if (latestSnap.length > 0 && latestSnap[0].balance_cents !== null) {
                    scope.run(
                        'UPDATE accounts SET balance_cents = ?, currency = COALESCE(currency, ?) WHERE id = ?',
                        [latestSnap[0].balance_cents, latestSnap[0].currency || 'USD', accountId]
                    );
                }
            }

            if (itemsByTable['place_visits'] && itemsByTable['place_visits'].length > 0 && dbService.getTables().includes('place_visits')) {
                scope.run(
                    `UPDATE place_visits
                     SET name = COALESCE(NULLIF(name, ''), (
                             SELECT pv2.name FROM place_visits pv2
                             WHERE pv2.place_id = place_visits.place_id AND pv2.name IS NOT NULL AND pv2.name != ''
                             LIMIT 1
                         )),
                         address = COALESCE(NULLIF(address, ''), (
                             SELECT pv2.address FROM place_visits pv2
                             WHERE pv2.place_id = place_visits.place_id AND pv2.address IS NOT NULL AND pv2.address != ''
                             LIMIT 1
                         ))
                     WHERE place_id IS NOT NULL
                       AND (name IS NULL OR name = '' OR address IS NULL OR address = '')
                       AND EXISTS (
                           SELECT 1 FROM place_visits pv3
                           WHERE pv3.place_id = place_visits.place_id
                             AND ((pv3.name IS NOT NULL AND pv3.name != '') OR (pv3.address IS NOT NULL AND pv3.address != ''))
                       )`
                );
            }

            let importedTablesProbe = null;
            let spMinDate = null;
            let spMaxDate = null;
            let aeMinDate = null;
            let aeMaxDate = null;

            if (sleepStageRunPayloads && sleepStageRunPayloads.length > 0 && dbService.getTables().includes('sleep')) {
                const ssCount = this._attachSleepStageRuns(sleepStageRunPayloads, scope);
                successCount += ssCount;
                if (ssCount > 0) {
                    importedTablesProbe = [{ table: 'sleep', count: ssCount }];
                }
            }
            if (sleepPhysiologyPayloads && sleepPhysiologyPayloads.length > 0 && dbService.getTables().includes('sleep')) {
                const { matchedCount, minDate: spMin, maxDate: spMax } = this._attachSleepPhysiologyStreams(sleepPhysiologyPayloads, scope);
                successCount += matchedCount;
                if (matchedCount > 0) {
                    if (!importedTablesProbe) importedTablesProbe = [];
                    importedTablesProbe.push({ table: 'sleep', count: matchedCount });
                    if (spMin) spMinDate = spMin;
                    if (spMax) spMaxDate = spMax;
                }
            }
            if (activityEnrichmentPayloads && activityEnrichmentPayloads.length > 0 && dbService.getTables().includes('activities')) {
                const { matchedCount, minDate: aeMin, maxDate: aeMax } = this._attachActivityEnrichments(activityEnrichmentPayloads, batchId, scope);
                successCount += matchedCount;
                if (matchedCount > 0) {
                    if (!importedTablesProbe) importedTablesProbe = [];
                    importedTablesProbe.push({ table: 'activities', count: matchedCount });
                    if (aeMin) aeMinDate = aeMin;
                    if (aeMax) aeMaxDate = aeMax;
                }
            }

            if (errorCount > 0 && !options.skipInvalidRows) {
                dbService.query('ROLLBACK');
                return {
                    batchId: null,
                    importerName,
                    importerSource,
                    success: 0,
                    validRows: successCount,
                    skipped: 0,
                    errors: errorCount,
                    errorDetails,
                    reason: 'row_errors_aborted',
                    message: `Not imported (0 rows written) — ${errorCount.toLocaleString()} row${errorCount === 1 ? ' has an error' : 's have errors'} (${successCount.toLocaleString()} valid row${successCount === 1 ? '' : 's'} ready).`
                };
            }

            if (errorCount > 0 && options.skipInvalidRows) {
                skippedInvalidRows += errorCount;
                errorCount = 0;
            }

            const importedTables = [];
            let minTs = Infinity;
            let maxTs = -Infinity;
            let minDateStr = null;
            let maxDateStr = null;
            for (const [tbl, list] of Object.entries(itemsByTable)) {
                if (!Array.isArray(list) || list.length === 0 || tbl.startsWith('_')) continue;
                if (tbl === 'account_balances' && hasCompanionTransactions) continue;
                importedTables.push({ table: tbl, count: list.length });
                for (const item of list) {
                    if (!item || typeof item !== 'object') continue;
                    if (typeof item.date === 'string' && item.date.length >= 10) {
                        const dk = item.date.slice(0, 10);
                        if (!minDateStr || dk < minDateStr) minDateStr = dk;
                        if (!maxDateStr || dk > maxDateStr) maxDateStr = dk;
                    } else if (typeof item.timestamp === 'number' && Number.isFinite(item.timestamp)) {
                        if (item.timestamp < minTs) minTs = item.timestamp;
                        if (item.timestamp > maxTs) maxTs = item.timestamp;
                    }
                }
            }
            if (Number.isFinite(minTs)) {
                const dMin = formatLocalDate(minTs);
                const dMax = formatLocalDate(maxTs);
                if (dMin && (!minDateStr || dMin < minDateStr)) minDateStr = dMin;
                if (dMax && (!maxDateStr || dMax > maxDateStr)) maxDateStr = dMax;
            }

            if (Array.isArray(importedTablesProbe)) {
                for (const entry of importedTablesProbe) {
                    if (!importedTables.some(t => t.table === entry.table)) {
                        importedTables.push(entry);
                    }
                }
            }
            for (const d of [spMinDate, aeMinDate]) {
                if (d && (!minDateStr || d < minDateStr)) minDateStr = d;
            }
            for (const d of [spMaxDate, aeMaxDate]) {
                if (d && (!maxDateStr || d > maxDateStr)) maxDateStr = d;
            }

            const accountNames = [];
            const seenAcctNames = new Set();
            for (const accountId of touchedAccountIds) {
                const accRows = scope.queryAll('SELECT name FROM accounts WHERE id = ? LIMIT 1', [accountId]);
                const nm = accRows.length > 0 && accRows[0].name ? String(accRows[0].name).trim() : '';
                if (nm && !seenAcctNames.has(nm)) {
                    seenAcctNames.add(nm);
                    accountNames.push(nm);
                }
            }

            if (batchId !== null) {
                scope.run(
                    'UPDATE import_batches SET rows_processed = ?, errors_count = ? WHERE id = ?',
                    [successCount, errorCount, batchId]
                );
            }

            dbService.query('COMMIT');

            const skipInvalidMsg = skippedInvalidRows > 0
                ? ` (${skippedInvalidRows.toLocaleString()} invalid row${skippedInvalidRows === 1 ? '' : 's'} skipped)`
                : '';

            if (!options.suppressNotify) {
                dbService.notifyModification();
            }

            return {
                batchId,
                importerName,
                importerSource,
                success: successCount,
                skipped: skippedCount,
                skippedInvalidRows,
                errors: errorCount,
                errorDetails,
                importedTables,
                accountNames,
                minDate: minDateStr,
                maxDate: maxDateStr,
                message: `Type: ${importerName}. Processed: ${successCount}.${skipInvalidMsg} Errors: ${errorCount}`
            };
        } catch (e) {
            dbService.query('ROLLBACK');
            console.error('Import transaction failed', e);
            throw e;
        } finally {
            scope.close();
            dbService.suppressModificationEvents = prevSuppress;
        }
    }

    static _inferTransactionsNewestFirst(txItems) {
        if (!txItems || txItems.length < 2) return false;
        const firstTs = txItems[0].timestamp;
        const lastTs = txItems[txItems.length - 1].timestamp;
        if (firstTs !== lastTs) {
            return firstTs > lastTs;
        }
        // Single-day export where all timestamps match: check running balance progression
        for (let i = 0; i < txItems.length - 1; i++) {
            const a = txItems[i];
            const b = txItems[i + 1];
            if (a.account_id !== b.account_id) continue;
            if (a.balance_cents == null || b.balance_cents == null || !a.amount_cents || !b.amount_cents) continue;
            if (a.balance_cents - a.amount_cents === b.balance_cents && a.balance_cents + b.amount_cents !== b.balance_cents) {
                return true;
            }
            if (a.balance_cents + b.amount_cents === b.balance_cents && a.balance_cents - a.amount_cents !== b.balance_cents) {
                return false;
            }
        }
        return false;
    }

    static resolveAccountForTransaction(tx, batchId = null) {
        if (tx.account_id) {
            const existingById = dbService.query('SELECT id FROM accounts WHERE id = ? LIMIT 1', [tx.account_id]);
            if (existingById.length > 0) {
                return existingById[0].id;
            }
        }

        const acctName = tx.account_name ? String(tx.account_name).trim() : '';
        const acctNum = tx.account_number || null;
        const acctType = tx.account_type ? String(tx.account_type).trim() : 'checking';
        const src = tx.source || '';
        const txCurrency = (tx.currency || 'USD').toUpperCase();

        if (acctName && !acctNum) {
            const byName = dbService.query(
                'SELECT id FROM accounts WHERE LOWER(name) = LOWER(?) ORDER BY id ASC LIMIT 1',
                [acctName]
            );
            if (byName.length > 0) {
                return byName[0].id;
            }
            dbService.query(
                'INSERT INTO accounts (name, account_number, type, currency, balance_cents, import_batch_id, source) VALUES (?, NULL, ?, ?, ?, ?, ?)',
                [acctName, acctType, txCurrency, tx.balance_cents ?? 0, batchId, tx.source || null]
            );
            const created = dbService.query('SELECT last_insert_rowid() AS id');
            return created[0].id;
        }

        if (acctNum) {
            const existing = dbService.query(
                `SELECT id FROM accounts WHERE account_number = ? ORDER BY CASE WHEN IFNULL(source, '') = ? THEN 0 ELSE 1 END, id ASC LIMIT 1`,
                [acctNum, src]
            );
            if (existing.length > 0) {
                return existing[0].id;
            }

            const label = acctName || (src ? `${src.toUpperCase()} ${acctNum}` : `Account ${acctNum}`);
            dbService.query(
                'INSERT INTO accounts (name, account_number, type, currency, balance_cents, import_batch_id, source) VALUES (?, ?, ?, ?, ?, ?, ?)',
                [label, acctNum, acctType, txCurrency, tx.balance_cents ?? 0, batchId, tx.source || null]
            );
            const created = dbService.query('SELECT last_insert_rowid() AS id');
            return created[0].id;
        }

        const fallback = dbService.query(
            `SELECT id FROM accounts WHERE UPPER(IFNULL(currency, 'USD')) = ? ORDER BY CASE WHEN IFNULL(source, '') = ? THEN 0 ELSE 1 END, id ASC LIMIT 1`,
            [txCurrency, src]
        );
        if (fallback.length > 0) {
            return fallback[0].id;
        }

        const anyAccounts = dbService.query('SELECT COUNT(*) AS count FROM accounts');
        const defaultName = (anyAccounts[0]?.count > 0 && txCurrency !== 'USD')
            ? `Checking (${txCurrency})`
            : 'Checking';

        dbService.query(
            'INSERT INTO accounts (name, account_number, type, currency, balance_cents, import_batch_id, source) VALUES (?, NULL, ?, ?, ?, ?, ?)',
            [defaultName, acctType, txCurrency, tx.balance_cents ?? 0, batchId, tx.source || null]
        );
        const created = dbService.query('SELECT last_insert_rowid() AS id');
        return created[0].id;
    }

    /**
     * Resolves the latest known location for energy/water imports lacking embedded location metadata
     * (such as Tesla Solar/Powerwall and Flume Water CSV exports).
     *
     * Priority:
     * 1. Most recent non-empty `location` recorded across `electricity_hourly`, `gas_daily`, and `water_daily`
     *    (so Tesla/Flume align with the property's utility meter address and merge cleanly).
     * 2. Most recent `place_visits` address or name (preferring Home visits when present, else latest visit)
     *    or formatted coordinates (`lat, lng`).
     * 3. Most recent `location` GPS coordinates (`lat, lng`).
     */
    static resolveLatestEnergyLocation(scope = null) {
        const execQuery = (sql, params = []) => scope ? scope.queryAll(sql, params) : dbService.query(sql, params);
        const tables = new Set(dbService.getTables());

        let bestEnergyLoc = null;
        let bestEnergyTs = -Infinity;

        if (tables.has('electricity_hourly')) {
            const rows = execQuery(
                "SELECT location, timestamp FROM electricity_hourly WHERE location IS NOT NULL AND TRIM(location) != '' ORDER BY timestamp DESC, id DESC LIMIT 1"
            );
            if (rows.length > 0) {
                const ts = Number(rows[0].timestamp || 0);
                if (ts >= bestEnergyTs) {
                    bestEnergyTs = ts;
                    bestEnergyLoc = String(rows[0].location).trim();
                }
            }
        }

        for (const dailyTbl of ['gas_daily', 'water_daily']) {
            if (!tables.has(dailyTbl)) continue;
            const rows = execQuery(
                `SELECT location, date FROM "${dailyTbl}" WHERE location IS NOT NULL AND TRIM(location) != '' ORDER BY date DESC, id DESC LIMIT 1`
            );
            if (rows.length > 0 && rows[0].date) {
                const d = parseLocalDate(rows[0].date);
                const ts = Number.isNaN(d.getTime()) ? 0 : (d.getTime() + 86399999);
                if (ts > bestEnergyTs) {
                    bestEnergyTs = ts;
                    bestEnergyLoc = String(rows[0].location).trim();
                }
            }
        }

        if (bestEnergyLoc) {
            return bestEnergyLoc;
        }

        if (tables.has('place_visits')) {
            const homeNamed = execQuery(
                `SELECT name, address FROM place_visits
                 WHERE UPPER(IFNULL(semantic_type, '')) LIKE '%HOME%'
                   AND ((address IS NOT NULL AND TRIM(address) != '') OR (name IS NOT NULL AND TRIM(name) != ''))
                 ORDER BY COALESCE(end_timestamp, timestamp) DESC, timestamp DESC, id DESC LIMIT 1`
            );
            if (homeNamed.length > 0) {
                return String(homeNamed[0].address || homeNamed[0].name).trim();
            }

            const latestNamed = execQuery(
                `SELECT name, address FROM place_visits
                 WHERE (address IS NOT NULL AND TRIM(address) != '') OR (name IS NOT NULL AND TRIM(name) != '')
                 ORDER BY COALESCE(end_timestamp, timestamp) DESC, timestamp DESC, id DESC LIMIT 1`
            );
            if (latestNamed.length > 0) {
                return String(latestNamed[0].address || latestNamed[0].name).trim();
            }

            const latestVisitCoords = execQuery(
                `SELECT lat, lng FROM place_visits
                 WHERE lat IS NOT NULL AND lng IS NOT NULL
                 ORDER BY COALESCE(end_timestamp, timestamp) DESC, timestamp DESC, id DESC LIMIT 1`
            );
            if (latestVisitCoords.length > 0) {
                return `${Number(latestVisitCoords[0].lat).toFixed(4)}, ${Number(latestVisitCoords[0].lng).toFixed(4)}`;
            }
        }

        if (tables.has('location')) {
            const latestGps = execQuery(
                'SELECT lat, lng FROM location WHERE lat IS NOT NULL AND lng IS NOT NULL ORDER BY timestamp DESC, id DESC LIMIT 1'
            );
            if (latestGps.length > 0) {
                return `${Number(latestGps[0].lat).toFixed(4)}, ${Number(latestGps[0].lng).toFixed(4)}`;
            }
        }

        return null;
    }

    static _reconcileEnergyLocations(itemsByTable, options = {}, scope = null) {
        const energyEntries = Object.entries(itemsByTable).filter(
            ([tbl, list]) => ENERGY_LOCATION_TABLES.has(tbl) && Array.isArray(list) && list.length > 0
        );
        if (energyEntries.length === 0) return;

        const explicitLoc = options.location
            ? String(options.location).trim().replace(/\s+/g, ' ')
            : '';

        let batchConcreteLoc = explicitLoc || null;
        let hasUnlocatedItems = false;

        for (const [, list] of energyEntries) {
            for (const item of list) {
                if (explicitLoc && (!options.customMapping || !item.location)) {
                    item.location = explicitLoc;
                } else if (item.location) {
                    item.location = String(item.location).trim().replace(/\s+/g, ' ');
                }
                if (item.location) {
                    if (!batchConcreteLoc) batchConcreteLoc = item.location;
                } else {
                    hasUnlocatedItems = true;
                }
            }
        }

        if (hasUnlocatedItems) {
            const fallbackLoc = batchConcreteLoc || this.resolveLatestEnergyLocation(scope);
            if (fallbackLoc) {
                for (const [, list] of energyEntries) {
                    for (const item of list) {
                        if (!item.location) {
                            item.location = fallbackLoc;
                        }
                    }
                }
            }
        }

        // If a concrete utility location arrives after an earlier unlocated import (e.g. Tesla imported
        // into an empty DB before PG&E), backfill the unlocated energy rows so both sources unify.
        if (batchConcreteLoc) {
            const execQuery = (sql, params = []) => scope ? scope.queryAll(sql, params) : dbService.query(sql, params);
            const execRun = (sql, params = []) => scope ? scope.run(sql, params) : dbService.query(sql, params);
            const tables = new Set(dbService.getTables());
            const existingLocs = new Set();

            for (const tbl of ENERGY_LOCATION_TABLES) {
                if (!tables.has(tbl)) continue;
                const rows = execQuery(
                    `SELECT DISTINCT location FROM "${tbl}" WHERE location IS NOT NULL AND TRIM(location) != ''`
                );
                for (const r of rows) existingLocs.add(String(r.location).trim());
            }

            if (existingLocs.size === 0 || (existingLocs.size === 1 && existingLocs.has(batchConcreteLoc))) {
                for (const tbl of ENERGY_LOCATION_TABLES) {
                    if (!tables.has(tbl)) continue;
                    const unlocated = execQuery(
                        `SELECT COUNT(*) AS cnt FROM "${tbl}" WHERE location IS NULL OR TRIM(location) = ''`
                    );
                    if (unlocated.length > 0 && Number(unlocated[0].cnt) > 0) {
                        execRun(
                            `UPDATE OR IGNORE "${tbl}" SET location = ? WHERE location IS NULL OR TRIM(location) = ''`,
                            [batchConcreteLoc]
                        );
                    }
                }
            }
        }
    }

    static _attachSleepStageRuns(payloads, scope) {
        const allRuns = [];
        for (const p of payloads) {
            if (p && Array.isArray(p.runs)) {
                for (const r of p.runs) allRuns.push(r);
            }
        }
        if (allRuns.length === 0) return 0;
        allRuns.sort((a, b) => a[0] - b[0]);

        const starts = allRuns.map(r => r[0]);
        const minTs = allRuns[0][0] * 1000;
        const maxRun = allRuns[allRuns.length - 1];
        const maxTs = (maxRun[0] + maxRun[1]) * 1000;

        const sleepRows = scope.queryAll(
            `SELECT id, timestamp, start_timestamp, duration_hours, light_seconds, deep_seconds, rem_seconds, awake_seconds, extra_json
             FROM sleep
             WHERE timestamp >= ? AND COALESCE(start_timestamp, timestamp - 86400000) <= ?
             ORDER BY timestamp ASC`,
            [minTs, maxTs + 3600000]
        );
        if (sleepRows.length === 0) return 0;

        const lowerBound = (arr, target) => {
            let lo = 0;
            let hi = arr.length;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (arr[mid] < target) lo = mid + 1;
                else hi = mid;
            }
            return lo;
        };

        const computeStageError = (stages, sr) => {
            const sums = [0, 0, 0, 0];
            for (const seg of stages) {
                if (seg[2] >= 0 && seg[2] <= 3) sums[seg[2]] += seg[1];
            }
            return (
                Math.abs(sums[0] - Number(sr.awake_seconds || 0)) +
                Math.abs(sums[1] - Number(sr.light_seconds || 0)) +
                Math.abs(sums[2] - Number(sr.deep_seconds || 0)) +
                Math.abs(sums[3] - Number(sr.rem_seconds || 0))
            );
        };

        let matchedSleeps = 0;

        for (const sr of sleepRows) {
            const endSec = Math.round(Number(sr.timestamp) / 1000);
            const startMs = sr.start_timestamp ?? (sr.timestamp - Math.round(Number(sr.duration_hours || 0) * 3600000));
            const startSec = Math.round(Number(startMs) / 1000);
            const spanSec = endSec - startSec;
            if (!(spanSec > 0)) continue;

            let idx = Math.max(0, lowerBound(starts, startSec) - 1);
            const clipped = [];
            let coveredSec = 0;

            while (idx < allRuns.length && allRuns[idx][0] < endSec) {
                const [st, dur, state] = allRuns[idx];
                if (st + dur > startSec) {
                    const sCl = Math.max(st, startSec);
                    const eCl = Math.min(st + dur, endSec);
                    const off = sCl - startSec;
                    const dCl = eCl - sCl;
                    coveredSec += dCl;
                    const prev = clipped.length > 0 ? clipped[clipped.length - 1] : null;
                    if (prev && prev[2] === state && Math.abs((prev[0] + prev[1]) - off) <= 5) {
                        prev[1] = Math.max(prev[1], (off + dCl) - prev[0]);
                    } else {
                        clipped.push([off, dCl, state]);
                    }
                }
                idx++;
            }

            if (clipped.length === 0 || coveredSec < spanSec * 0.25) {
                continue;
            }

            let extraObj = {};
            if (sr.extra_json) {
                try {
                    const parsed = JSON.parse(sr.extra_json);
                    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                        extraObj = parsed;
                    }
                } catch {
                    extraObj = {};
                }
            }

            if (Array.isArray(extraObj.stages) && extraObj.stages.length > 0) {
                const existingErr = computeStageError(extraObj.stages, sr);
                const candidateErr = computeStageError(clipped, sr);
                if (candidateErr >= existingErr) {
                    matchedSleeps++;
                    continue;
                }
            }

            extraObj.stages = clipped;
            scope.run('UPDATE sleep SET extra_json = ? WHERE id = ?', [JSON.stringify(extraObj), sr.id]);
            matchedSleeps++;
        }

        return matchedSleeps;
    }

    static _attachSleepPhysiologyStreams(payloads, scope) {
        const byKind = new Map();
        let minSec = Infinity;
        let maxSec = -Infinity;

        for (const p of payloads) {
            if (!p || !p.kind || !Array.isArray(p.epochs) || p.epochs.length === 0) continue;
            let list = byKind.get(p.kind);
            if (!list) {
                list = [];
                byKind.set(p.kind, list);
            }
            for (const ep of p.epochs) {
                list.push(ep);
                if (ep[0] < minSec) minSec = ep[0];
                if (ep[0] + ep[1] > maxSec) maxSec = ep[0] + ep[1];
            }
        }
        if (byKind.size === 0 || !Number.isFinite(minSec)) {
            return { matchedCount: 0, minDate: null, maxDate: null };
        }

        const indexedStreams = new Map();
        for (const [kind, list] of byKind.entries()) {
            list.sort((a, b) => a[0] - b[0]);
            indexedStreams.set(kind, {
                epochs: list,
                starts: list.map(e => e[0])
            });
        }

        const sleepRows = scope.queryAll(
            `SELECT id, timestamp, start_timestamp, duration_hours,
                    average_heart_rate_bpm, heart_rate_min_bpm, heart_rate_max_bpm,
                    respiratory_rate_bpm, apnea_hypopnea_index, spo2_percent, hrv_rmssd_ms, extra_json
             FROM sleep
             WHERE timestamp >= ? AND COALESCE(start_timestamp, timestamp - 86400000) <= ?
             ORDER BY timestamp ASC`,
            [minSec * 1000, maxSec * 1000 + 3600000]
        );
        if (sleepRows.length === 0) {
            return { matchedCount: 0, minDate: null, maxDate: null };
        }

        const lowerBound = (arr, target) => {
            let lo = 0;
            let hi = arr.length;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (arr[mid] < target) lo = mid + 1;
                else hi = mid;
            }
            return lo;
        };

        const collectOverlap = (kind, startSec, endSec) => {
            const stream = indexedStreams.get(kind);
            if (!stream) return null;
            const { epochs, starts } = stream;
            let idx = Math.max(0, lowerBound(starts, startSec) - 1);
            let sumWeighted = 0;
            let totalSec = 0;
            let minVal = Infinity;
            let maxVal = -Infinity;
            const segments = [];

            while (idx < epochs.length && epochs[idx][0] < endSec) {
                const [st, dur, val] = epochs[idx];
                if (st + dur > startSec) {
                    const sCl = Math.max(st, startSec);
                    const eCl = Math.min(st + dur, endSec);
                    const dCl = eCl - sCl;
                    if (dCl > 0) {
                        sumWeighted += val * dCl;
                        totalSec += dCl;
                        if (val < minVal) minVal = val;
                        if (val > maxVal) maxVal = val;
                        segments.push([sCl - startSec, dCl, val]);
                    }
                }
                idx++;
            }
            if (totalSec <= 0) return null;
            return {
                mean: sumWeighted / totalSec,
                totalSec,
                minVal,
                maxVal,
                segments
            };
        };

        let matchedCount = 0;
        let minMatchedTs = Infinity;
        let maxMatchedTs = -Infinity;

        for (const sr of sleepRows) {
            const endSec = Math.round(Number(sr.timestamp) / 1000);
            const startMs = sr.start_timestamp ?? (sr.timestamp - Math.round(Number(sr.duration_hours || 0) * 3600000));
            const startSec = Math.round(Number(startMs) / 1000);
            if (!(endSec > startSec)) continue;

            let extraObj = {};
            if (sr.extra_json) {
                try {
                    const parsed = JSON.parse(sr.extra_json);
                    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                        extraObj = parsed;
                    }
                } catch {
                    extraObj = {};
                }
            }

            let changed = false;
            let nextResp = sr.respiratory_rate_bpm;
            let nextAhi = sr.apnea_hypopnea_index;
            let nextSpo2 = sr.spo2_percent;
            let nextHrv = sr.hrv_rmssd_ms;
            let nextAvgHr = sr.average_heart_rate_bpm;
            let nextMinHr = sr.heart_rate_min_bpm;
            let nextMaxHr = sr.heart_rate_max_bpm;

            const resp = collectOverlap('respiratory_rate', startSec, endSec);
            if (resp && resp.totalSec >= 600) {
                nextResp = Math.round(resp.mean * 10) / 10;
                extraObj.respiratory_min_bpm = Math.round(resp.minVal * 10) / 10;
                extraObj.respiratory_max_bpm = Math.round(resp.maxVal * 10) / 10;
                changed = true;
            }

            const ahi = collectOverlap('ahi', startSec, endSec);
            if (ahi && ahi.totalSec >= 1800) {
                nextAhi = Math.round(ahi.mean * 10) / 10;
                changed = true;
            }

            const spo2 = collectOverlap('spo2', startSec, endSec);
            if (spo2 && spo2.totalSec >= 60) {
                nextSpo2 = Math.round(spo2.mean * 10) / 10;
                extraObj.spo2_min_percent = Math.round(spo2.minVal * 10) / 10;
                changed = true;
            }

            const hrv = collectOverlap('hrv_rmssd', startSec, endSec);
            if (hrv && hrv.totalSec >= 300) {
                nextHrv = Math.round(hrv.mean * 10) / 10;
                changed = true;
            }

            const bedHr = collectOverlap('bed_hr', startSec, endSec);
            if (bedHr && bedHr.totalSec >= 600) {
                const BIN_SEC = 300; // 5-minute downsampled overnight HR curve
                const bins = new Map();
                for (const [off, dur, val] of bedHr.segments) {
                    const bIdx = Math.floor(off / BIN_SEC);
                    let b = bins.get(bIdx);
                    if (!b) {
                        b = [0, 0];
                        bins.set(bIdx, b);
                    }
                    b[0] += val * dur;
                    b[1] += dur;
                }
                const hrSeries = Array.from(bins.entries())
                    .sort((a, b) => a[0] - b[0])
                    .map(([bIdx, [s, w]]) => [bIdx * BIN_SEC, Math.round(s / w)]);
                if (hrSeries.length >= 2) {
                    extraObj.hr_series = hrSeries;
                    if (!nextAvgHr) nextAvgHr = Math.round(bedHr.mean);
                    if (!nextMinHr) nextMinHr = Math.round(bedHr.minVal);
                    if (!nextMaxHr) nextMaxHr = Math.round(bedHr.maxVal);
                    changed = true;
                }
            }

            const snoring = collectOverlap('bed_snoring', startSec, endSec);
            if (snoring && snoring.segments.length > 0) {
                const runs = [];
                for (const [off, dur] of snoring.segments) {
                    const prev = runs.length > 0 ? runs[runs.length - 1] : null;
                    if (prev && Math.abs((prev[0] + prev[1]) - off) <= 65) {
                        prev[1] = Math.max(prev[1], (off + dur) - prev[0]);
                    } else {
                        runs.push([Math.round(off), Math.round(dur)]);
                    }
                }
                if (runs.length > 0) {
                    extraObj.snoring_runs = runs;
                    changed = true;
                }
            }

            if (changed) {
                scope.run(
                    `UPDATE sleep
                     SET respiratory_rate_bpm = ?,
                         apnea_hypopnea_index = ?,
                         spo2_percent = ?,
                         hrv_rmssd_ms = ?,
                         average_heart_rate_bpm = ?,
                         heart_rate_min_bpm = ?,
                         heart_rate_max_bpm = ?,
                         extra_json = ?
                     WHERE id = ?`,
                    [
                        nextResp ?? null,
                        nextAhi ?? null,
                        nextSpo2 ?? null,
                        nextHrv ?? null,
                        nextAvgHr ?? null,
                        nextMinHr ?? null,
                        nextMaxHr ?? null,
                        Object.keys(extraObj).length > 0 ? JSON.stringify(extraObj) : null,
                        sr.id
                    ]
                );
                matchedCount++;
                if (sr.timestamp < minMatchedTs) minMatchedTs = sr.timestamp;
                if (sr.timestamp > maxMatchedTs) maxMatchedTs = sr.timestamp;
            }
        }

        return {
            matchedCount,
            minDate: Number.isFinite(minMatchedTs) ? formatLocalDate(minMatchedTs) : null,
            maxDate: Number.isFinite(maxMatchedTs) ? formatLocalDate(maxMatchedTs) : null
        };
    }

    static _attachActivityEnrichments(payloads, batchId, scope) {
        if (!Array.isArray(payloads) || payloads.length === 0) {
            return { matchedCount: 0, minDate: null, maxDate: null };
        }
        let minTs = Infinity;
        let maxTs = -Infinity;
        for (const p of payloads) {
            if (p.timestamp < minTs) minTs = p.timestamp;
            if (p.timestamp > maxTs) maxTs = p.timestamp;
        }
        if (!Number.isFinite(minTs)) {
            return { matchedCount: 0, minDate: null, maxDate: null };
        }

        const WINDOW_PAD_MS = 20 * 60 * 1000; // ±20 min around workout start/end
        const candidates = scope.queryAll(
            `SELECT id, timestamp, end_timestamp, type, vo2_max, training_load
             FROM activities
             WHERE timestamp <= ? AND COALESCE(end_timestamp, timestamp) >= ?
               AND COALESCE(type, '') != 'Daily Aggregate'
             ORDER BY timestamp ASC`,
            [maxTs + WINDOW_PAD_MS, minTs - 14400000]
        );

        let matchedCount = 0;
        let minMatchedTs = Infinity;
        let maxMatchedTs = -Infinity;

        for (const item of payloads) {
            const ts = item.timestamp;
            let best = null;
            let bestScore = Infinity;

            for (const act of candidates) {
                const start = act.timestamp;
                const end = act.end_timestamp && act.end_timestamp > start ? act.end_timestamp : start;
                if (ts < start - WINDOW_PAD_MS || ts > end + WINDOW_PAD_MS) continue;
                const dist = ts >= start && ts <= end
                    ? 0
                    : Math.min(Math.abs(ts - start), Math.abs(ts - end));
                const walkingPenalty = act.type === 'Walking' ? 600000 : 0;
                const score = dist + walkingPenalty;
                if (score < bestScore) {
                    bestScore = score;
                    best = act;
                }
            }

            if (best) {
                const nextVo2 = item.vo2_max !== undefined ? item.vo2_max : best.vo2_max;
                const nextLoad = item.training_load !== undefined ? item.training_load : best.training_load;
                scope.run(
                    'UPDATE activities SET vo2_max = ?, training_load = ? WHERE id = ?',
                    [nextVo2 ?? null, nextLoad ?? null, best.id]
                );
                best.vo2_max = nextVo2;
                best.training_load = nextLoad;
                matchedCount++;
                if (best.timestamp < minMatchedTs) minMatchedTs = best.timestamp;
                if (best.timestamp > maxMatchedTs) maxMatchedTs = best.timestamp;
            } else if (item.vo2_max !== undefined) {
                const endTs = item.training_duration_s ? ts + item.training_duration_s * 1000 : null;
                scope.run(
                    `INSERT INTO activities (timestamp, end_timestamp, type, calories_kcal, distance_meters, steps, elevation_meters, vo2_max, training_load, import_batch_id, source)
                     VALUES (?, ?, 'Fitness Assessment', 0, 0, 0, 0, ?, ?, ?, 'withings')`,
                    [ts, endTs, item.vo2_max ?? null, item.training_load ?? null, batchId]
                );
                matchedCount++;
                if (ts < minMatchedTs) minMatchedTs = ts;
                if (ts > maxMatchedTs) maxMatchedTs = ts;
            }
        }

        return {
            matchedCount,
            minDate: Number.isFinite(minMatchedTs) ? formatLocalDate(minMatchedTs) : null,
            maxDate: Number.isFinite(maxMatchedTs) ? formatLocalDate(maxMatchedTs) : null
        };
    }

    static buildUniqueKey(table, data) {
        const src = data.source ?? '';
        if (table === 'gas_daily' || table === 'water_daily') {
            return `${data.date}|${data.location ?? ''}|${src}`;
        }
        if (DAILY_UNIQUE_TABLES.includes(table)) {
            return `${data.date}|${src}`;
        }
        if (table === 'electricity_hourly') {
            return `${data.timestamp}|${data.location ?? ''}`;
        }
        if (table === 'activities') {
            return `${data.timestamp}|${data.type ?? ''}|${src}`;
        }
        if (table === 'location') {
            return `${data.timestamp}|${data.lat}|${data.lng}|${src}`;
        }
        if (table === 'place_visits') {
            return `${data.timestamp}|${data.end_timestamp ?? -1}|${data.lat}|${data.lng}|${src}`;
        }
        if (table === 'account_balances') {
            return `${data.account_id}|${data.timestamp}`;
        }
        return `${data.timestamp}|${src}`;
    }

    static isStrictUniqueComplexRow(table, data) {
        if (table === 'accounts') return true;
        if (table === 'transactions') return Boolean(data.transaction_id);
        if (table === 'dives') return data.dive_number !== null && data.dive_number !== undefined;
        if (table === 'posts') return Boolean(data.post_id);
        if (table === 'calendar_events') return Boolean(data.uid);
        return false;
    }

    static async findExistingDailyBatch(table, minDate, maxDate) {
        if (table === 'gas_daily' || table === 'water_daily') {
            return dbService.query(
                `SELECT id, date, location, source, note FROM "${table}" WHERE date >= ? AND date <= ?`,
                [minDate, maxDate]
            );
        }
        if (DAILY_UNIQUE_TABLES.includes(table)) {
            return dbService.query(
                `SELECT id, date, source, note FROM "${table}" WHERE date >= ? AND date <= ?`,
                [minDate, maxDate]
            );
        }
        return [];
    }

    static async findExistingBatch(table, minTime, maxTime) {
        if (table === 'electricity_hourly') {
            return dbService.query(
                'SELECT id, timestamp, location, source, note FROM electricity_hourly WHERE timestamp >= ? AND timestamp <= ?',
                [minTime, maxTime]
            );
        }
        if (table === 'activities') {
            return dbService.query(
                'SELECT id, timestamp, type, source, note FROM activities WHERE timestamp >= ? AND timestamp <= ?',
                [minTime, maxTime]
            );
        }
        if (table === 'location') {
            return dbService.query(
                'SELECT id, timestamp, lat, lng, source, note FROM location WHERE timestamp >= ? AND timestamp <= ?',
                [minTime, maxTime]
            );
        }
        if (table === 'place_visits') {
            return dbService.query(
                'SELECT id, timestamp, end_timestamp, lat, lng, source, note FROM place_visits WHERE timestamp >= ? AND timestamp <= ?',
                [minTime, maxTime]
            );
        }
        if (table === 'account_balances') {
            return dbService.query(
                'SELECT id, timestamp, account_id, source, note FROM account_balances WHERE timestamp >= ? AND timestamp <= ?',
                [minTime, maxTime]
            );
        }
        if (table === 'sleep') {
            return dbService.query(
                'SELECT id, timestamp, extra_json, source, note FROM sleep WHERE timestamp >= ? AND timestamp <= ?',
                [minTime, maxTime]
            );
        }
        if (table === 'heart') {
            return dbService.query(
                'SELECT id, timestamp, ecg_afib_result, extra_json, source, note FROM heart WHERE timestamp >= ? AND timestamp <= ?',
                [minTime, maxTime]
            );
        }
        if (table === 'weight' || table === 'body_temperature') {
            return dbService.query(
                `SELECT id, timestamp, extra_json, source, note FROM "${table}" WHERE timestamp >= ? AND timestamp <= ?`,
                [minTime, maxTime]
            );
        }
        if (INSTANT_UNIQUE_TABLES.includes(table)) {
            return dbService.query(
                `SELECT id, timestamp, source, note FROM "${table}" WHERE timestamp >= ? AND timestamp <= ?`,
                [minTime, maxTime]
            );
        }
        return [];
    }

    /**
     * Batch-prefetches existing rows for COMPLEX_KEY_TABLES across `[minTime, maxTime]`
     * in a single SQL query so bulk imports (e.g. 50k Spotify plays or 4k bank transactions)
     * avoid N+1 per-row SELECTs.
     */
    static _prefetchComplexBatch(table, items) {
        if (table === 'accounts') {
            const byKey = new Map();
            const rows = dbService.query('SELECT id, name, account_number, source, note FROM accounts ORDER BY id ASC');
            for (const row of rows) {
                const entry = { id: row.id, note: row.note ?? null, source: row.source ?? null };
                const primaryKey = `accounts|${this.buildKey('accounts', row)}`;
                if (!byKey.has(primaryKey)) byKey.set(primaryKey, []);
                byKey.get(primaryKey).push(entry);
            }
            return {
                byKey,
                coversAllForRow: () => true
            };
        }

        let minTime = Infinity;
        let maxTime = -Infinity;
        for (const item of items) {
            const t = item.timestamp;
            if (t !== null && t !== undefined) {
                if (t < minTime) minTime = t;
                if (t > maxTime) maxTime = t;
            }
        }
        if (minTime === Infinity) return null;

        const totalCountRows = dbService.query(`SELECT COUNT(*) AS cnt FROM "${table}"`);
        const totalInTable = totalCountRows.length > 0 ? Number(totalCountRows[0].cnt || 0) : 0;
        const byKey = new Map();

        if (totalInTable === 0) {
            return {
                byKey,
                coversAllForRow: () => true
            };
        }

        let selectCols = 'id, timestamp, source, note';
        if (table === 'transactions') {
            selectCols = 'id, timestamp, account_id, transaction_id, description, amount_cents, source, note';
        } else if (table === 'nutrition_servings') {
            selectCols = 'id, timestamp, food_name, source, note';
        } else if (table === 'music') {
            selectCols = 'id, timestamp, media_uri, track_name, source, note';
        } else if (table === 'dives') {
            selectCols = 'id, timestamp, dive_number, spot, source, note';
        } else if (table === 'posts') {
            selectCols = 'id, timestamp, post_id, text, source, note';
        } else if (table === 'calendar_events') {
            selectCols = 'id, timestamp, uid, title, source, note';
        }

        const rows = dbService.query(
            `SELECT ${selectCols} FROM "${table}" WHERE timestamp >= ? AND timestamp <= ? ORDER BY id ASC`,
            [minTime, maxTime]
        );

        for (const row of rows) {
            const entry = { id: row.id, note: row.note ?? null, source: row.source ?? null };
            const primaryKey = `${table}|${this.buildKey(table, row)}`;
            if (!byKey.has(primaryKey)) byKey.set(primaryKey, []);
            byKey.get(primaryKey).push(entry);

            // For tables with optional strict IDs (transaction_id, dive_number, post_id, uid),
            // also index the positional fallback key when strict ID is present on the DB row
            // is not needed because buildKey picks strict ID iff present on `data`.
        }

        const entireTableInWindow = rows.length === totalInTable;

        return {
            byKey,
            coversAllForRow: (data) => {
                if (entireTableInWindow) return true;
                // Keys that include `timestamp` (`music`, `nutrition_servings`, `calendar_events` with uid+ts,
                // or non-strict fallback keys) cannot match any row outside [minTime, maxTime].
                if (table === 'music' || table === 'nutrition_servings' || table === 'calendar_events') {
                    return true;
                }
                if (table === 'transactions' && !data.transaction_id) return true;
                if (table === 'dives' && (data.dive_number === null || data.dive_number === undefined)) return true;
                if (table === 'posts' && !data.post_id) return true;
                return false;
            }
        };
    }

    static buildKey(table, data) {
        const src = data.source ?? '';
        if (table === 'accounts') {
            if (data.account_number) {
                return `num|${data.account_number}|${src}`;
            }
            return `name|${String(data.name ?? '').trim().toLowerCase()}|${src}`;
        } else if (table === 'transactions') {
            if (data.transaction_id) {
                return `txid|${data.account_id ?? ''}|${data.transaction_id}|${src}`;
            }
            return `pos|${data.account_id ?? ''}|${data.timestamp}|${data.description ?? ''}|${data.amount_cents}|${src}`;
        } else if (table === 'nutrition_servings') {
            return `${data.timestamp}|${data.food_name ?? ''}|${src}`;
        } else if (table === 'music') {
            return `${data.timestamp}|${data.media_uri ?? ''}|${data.track_name ?? ''}|${src}`;
        } else if (table === 'dives') {
            return (data.dive_number !== null && data.dive_number !== undefined)
                ? `n|${data.dive_number}|${src}`
                : `t|${data.timestamp}|${data.spot ?? ''}|${src}`;
        } else if (table === 'posts') {
            return data.post_id
                ? `p|${data.post_id}|${src}`
                : `t|${data.timestamp}|${data.text ?? ''}|${src}`;
        } else if (table === 'calendar_events') {
            return data.uid
                ? `u|${data.uid}|${data.timestamp}|${src}`
                : `t|${data.timestamp}|${data.title ?? ''}|${src}`;
        }
        return `${data.timestamp}|${src}`;
    }

    static _findExistingAllWithMeta(table, data, scope = null) {
        const execQuery = (sql, params) => scope ? scope.queryAll(sql, params) : dbService.query(sql, params);
        const src = data.source ?? '';
        let result = [];
        if (table === 'accounts') {
            if (data.account_number) {
                result = execQuery(
                    "SELECT id, note, source FROM accounts WHERE account_number = ? AND IFNULL(source, '') = ? ORDER BY id",
                    [data.account_number, src]
                );
            } else {
                result = execQuery(
                    "SELECT id, note, source FROM accounts WHERE account_number IS NULL AND LOWER(name) = LOWER(?) AND IFNULL(source, '') = ? ORDER BY id",
                    [data.name ?? '', src]
                );
            }
        } else if (table === 'transactions') {
            if (data.transaction_id) {
                result = execQuery(
                    "SELECT id, note, source FROM transactions WHERE account_id IS ? AND transaction_id = ? AND IFNULL(source, '') = ? ORDER BY id",
                    [data.account_id ?? null, data.transaction_id, src]
                );
            } else {
                result = execQuery(
                    "SELECT id, note, source FROM transactions WHERE account_id IS ? AND timestamp = ? AND description IS ? AND amount_cents = ? AND IFNULL(source, '') = ? ORDER BY id",
                    [data.account_id ?? null, data.timestamp, data.description ?? null, data.amount_cents, src]
                );
            }
        } else if (table === 'nutrition_servings') {
            result = execQuery(
                "SELECT id, note, source FROM nutrition_servings WHERE timestamp = ? AND food_name IS ? AND IFNULL(source, '') = ? ORDER BY id",
                [data.timestamp, data.food_name ?? null, src]
            );
        } else if (table === 'music') {
            result = execQuery(
                "SELECT id, note, source FROM music WHERE timestamp = ? AND media_uri IS ? AND track_name IS ? AND IFNULL(source, '') = ? ORDER BY id",
                [data.timestamp, data.media_uri ?? null, data.track_name ?? null, src]
            );
        } else if (table === 'dives') {
            if (data.dive_number !== null && data.dive_number !== undefined) {
                result = execQuery(
                    "SELECT id, note, source FROM dives WHERE dive_number = ? AND IFNULL(source, '') = ? ORDER BY id",
                    [data.dive_number, src]
                );
            } else {
                result = execQuery(
                    "SELECT id, note, source FROM dives WHERE timestamp = ? AND spot IS ? AND IFNULL(source, '') = ? ORDER BY id",
                    [data.timestamp, data.spot ?? null, src]
                );
            }
        } else if (table === 'posts') {
            if (data.post_id) {
                result = execQuery(
                    "SELECT id, note, source FROM posts WHERE post_id = ? AND IFNULL(source, '') = ? ORDER BY id",
                    [data.post_id, src]
                );
            } else {
                result = execQuery(
                    "SELECT id, note, source FROM posts WHERE timestamp = ? AND text IS ? AND IFNULL(source, '') = ? ORDER BY id",
                    [data.timestamp, data.text ?? null, src]
                );
            }
        } else if (table === 'calendar_events') {
            if (data.uid) {
                result = execQuery(
                    "SELECT id, note, source FROM calendar_events WHERE uid = ? AND timestamp = ? AND IFNULL(source, '') = ? ORDER BY id",
                    [data.uid, data.timestamp, src]
                );
            } else {
                result = execQuery(
                    "SELECT id, note, source FROM calendar_events WHERE timestamp = ? AND title IS ? AND IFNULL(source, '') = ? ORDER BY id",
                    [data.timestamp, data.title ?? null, src]
                );
            }
        }
        return result.map(r => ({ id: r.id, note: r.note ?? null, source: r.source ?? null }));
    }

    static async findExistingAll(table, data) {
        return this._findExistingAllWithMeta(table, data, null).map(r => r.id);
    }

    static async findExisting(table, data) {
        const src = data.source ?? '';
        if (table === 'gas_daily' || table === 'water_daily') {
            const res = dbService.query(
                `SELECT id FROM "${table}" WHERE date = ? AND IFNULL(location, '') = ? AND IFNULL(source, '') = ?`,
                [data.date, data.location ?? '', src]
            );
            return res.length > 0 ? res[0].id : null;
        }
        if (DAILY_UNIQUE_TABLES.includes(table)) {
            const res = dbService.query(
                `SELECT id FROM "${table}" WHERE date = ? AND IFNULL(source, '') = ?`,
                [data.date, src]
            );
            return res.length > 0 ? res[0].id : null;
        }
        if (table === 'electricity_hourly') {
            const res = dbService.query(
                "SELECT id FROM electricity_hourly WHERE timestamp = ? AND IFNULL(location, '') = ?",
                [data.timestamp, data.location ?? '']
            );
            return res.length > 0 ? res[0].id : null;
        }
        if (table === 'activities') {
            const res = dbService.query(
                "SELECT id FROM activities WHERE timestamp = ? AND IFNULL(type, '') = ? AND IFNULL(source, '') = ?",
                [data.timestamp, data.type ?? '', src]
            );
            return res.length > 0 ? res[0].id : null;
        }
        if (table === 'location') {
            const res = dbService.query(
                "SELECT id FROM location WHERE timestamp = ? AND lat = ? AND lng = ? AND IFNULL(source, '') = ?",
                [data.timestamp, data.lat, data.lng, src]
            );
            return res.length > 0 ? res[0].id : null;
        }
        if (table === 'place_visits') {
            const res = dbService.query(
                "SELECT id FROM place_visits WHERE timestamp = ? AND IFNULL(end_timestamp, -1) = ? AND lat = ? AND lng = ? AND IFNULL(source, '') = ?",
                [data.timestamp, data.end_timestamp ?? -1, data.lat, data.lng, src]
            );
            return res.length > 0 ? res[0].id : null;
        }
        if (table === 'account_balances') {
            const res = dbService.query(
                'SELECT id FROM account_balances WHERE account_id = ? AND timestamp = ?',
                [data.account_id, data.timestamp]
            );
            return res.length > 0 ? res[0].id : null;
        }
        if (table === 'sleep') {
            return dbService.query(
                'SELECT id, timestamp, extra_json, source, note FROM sleep WHERE timestamp >= ? AND timestamp <= ?',
                [minTime, maxTime]
            );
        }
        if (table === 'heart') {
            return dbService.query(
                'SELECT id, timestamp, ecg_afib_result, extra_json, source, note FROM heart WHERE timestamp >= ? AND timestamp <= ?',
                [minTime, maxTime]
            );
        }
        if (table === 'weight' || table === 'body_temperature') {
            return dbService.query(
                `SELECT id, timestamp, extra_json, source, note FROM "${table}" WHERE timestamp >= ? AND timestamp <= ?`,
                [minTime, maxTime]
            );
        }
        if (INSTANT_UNIQUE_TABLES.includes(table)) {
            const res = dbService.query(
                `SELECT id FROM "${table}" WHERE timestamp = ? AND IFNULL(source, '') = ?`,
                [data.timestamp, src]
            );
            return res.length > 0 ? res[0].id : null;
        }
        const ids = await this.findExistingAll(table, data);
        return ids.length > 0 ? ids[0] : null;
    }

    static async update(table, id, data, options = {}, existingMeta = null, scope = null) {
        let existing = existingMeta;
        if (!existing) {
            const existingRows = scope
                ? scope.queryAll(`SELECT note, source FROM "${table}" WHERE id = ?`, [id])
                : dbService.query(`SELECT note, source FROM "${table}" WHERE id = ?`, [id]);
            existing = existingRows.length > 0 ? existingRows[0] : null;
        }

        const payload = { ...data };

        // Preserve original import_batch_id on pre-existing rows so rolling back a later
        // overlapping batch only removes rows newly introduced by that later batch.
        delete payload.import_batch_id;

        if (!options.demo && existing && existing.note !== null && existing.note !== '') {
            delete payload.note;
        }

        // Merge JSON object payloads on sensor tables (`sleep`, `heart`, `weight`, `activities`, `body_temperature`)
        // so attached hypnogram/HR curves, ECG intervals, and segmental composition fields survive across multi-file merges.
        if (
            existing &&
            (table === 'sleep' || table === 'heart' || table === 'weight' || table === 'activities' || table === 'body_temperature')
        ) {
            if (
                table === 'heart' &&
                payload.ecg_afib_result === 'Recorded' &&
                existing.ecg_afib_result &&
                existing.ecg_afib_result !== 'Recorded'
            ) {
                delete payload.ecg_afib_result;
            }

            let priorExtraStr = existing.extra_json;
            if (priorExtraStr === undefined) {
                const rows = scope
                    ? scope.queryAll(`SELECT extra_json FROM "${table}" WHERE id = ?`, [id])
                    : dbService.query(`SELECT extra_json FROM "${table}" WHERE id = ?`, [id]);
                priorExtraStr = rows.length > 0 ? rows[0].extra_json : null;
            }
            if (priorExtraStr && payload.extra_json) {
                try {
                    const priorObj = JSON.parse(priorExtraStr);
                    const nextObj = JSON.parse(payload.extra_json);
                    if (
                        priorObj && typeof priorObj === 'object' && !Array.isArray(priorObj) &&
                        nextObj && typeof nextObj === 'object' && !Array.isArray(nextObj)
                    ) {
                        const merged = { ...priorObj, ...nextObj };
                        if (table === 'sleep') {
                            for (const preserveKey of ['stages', 'hr_series', 'snoring_runs']) {
                                if (Array.isArray(priorObj[preserveKey]) && priorObj[preserveKey].length > 0 && !Array.isArray(nextObj[preserveKey])) {
                                    merged[preserveKey] = priorObj[preserveKey];
                                }
                            }
                        }
                        payload.extra_json = JSON.stringify(merged);
                    }
                } catch {
                    // Keep payload.extra_json untouched if JSON parse fails
                }
            } else if (priorExtraStr && !payload.extra_json) {
                delete payload.extra_json;
            }
        }

        if (table === 'electricity_hourly' && existing && existing.source && payload.source) {
            const existingSources = existing.source.split(',').map(s => s.trim()).filter(Boolean);
            const incomingSources = payload.source.split(',').map(s => s.trim()).filter(Boolean);

            // Prevent a 24-hour daily summary row (e.g. Tesla year export) from overwriting
            // a single hour's utility-metered grid_import_kwh / grid_export_kwh (e.g. PG&E).
            const hasOtherExistingSource = existingSources.some(s => !incomingSources.includes(s));
            if (data._isDailyAggregate && hasOtherExistingSource) {
                delete payload.grid_import_kwh;
                delete payload.grid_export_kwh;
            }

            const combined = new Set([...existingSources, ...incomingSources]);
            payload.source = Array.from(combined).sort().join(',');
        }

        const keys = Object.keys(payload).filter(
            k => k !== 'id' && !k.startsWith('_') && payload[k] !== null && payload[k] !== undefined
        );
        if (keys.length === 0) return;

        const setClause = keys.map(k => `"${k}" = ?`).join(', ');
        const values = keys.map(k => payload[k]);
        values.push(id);

        const sql = `UPDATE "${table}" SET ${setClause} WHERE id = ?`;
        if (scope) {
            scope.run(sql, values);
            if (existing) {
                if (payload.note !== undefined) existing.note = payload.note;
                if (payload.source !== undefined) existing.source = payload.source;
                if (payload.extra_json !== undefined) existing.extra_json = payload.extra_json;
                if (payload.ecg_afib_result !== undefined) existing.ecg_afib_result = payload.ecg_afib_result;
            }
        } else {
            dbService.query(sql, values);
        }
    }

    static async insert(table, data, scope = null, { needRowId = true, checkNearbyOtherElectricity = true } = {}) {
        const execRun = (sql, params) => scope ? scope.run(sql, params) : dbService.query(sql, params);
        const execQuery = (sql, params) => scope ? scope.queryAll(sql, params) : dbService.query(sql, params);
        const batchId = data.import_batch_id ?? null;

        if (table === 'electricity_hourly') {
            let gridImport = data.grid_import_kwh ?? 0;
            let gridExport = data.grid_export_kwh ?? 0;
            if (data._isDailyAggregate && checkNearbyOtherElectricity && (gridImport !== 0 || gridExport !== 0)) {
                const nearbyOther = execQuery(
                    "SELECT COUNT(*) AS cnt FROM electricity_hourly WHERE timestamp >= ? AND timestamp <= ? AND IFNULL(location, '') = ? AND IFNULL(source, '') != '' AND IFNULL(source, '') != ?",
                    [data.timestamp - 12 * 3600000, data.timestamp + 12 * 3600000, data.location ?? '', data.source || '']
                );
                if (nearbyOther.length > 0 && Number(nearbyOther[0].cnt) > 1) {
                    gridImport = 0;
                    gridExport = 0;
                }
            }
            execRun(
                'INSERT INTO electricity_hourly (timestamp, location, grid_import_kwh, grid_export_kwh, solar_kwh, home_consumption_kwh, vehicle_kwh, battery_kwh, cost_usd, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [
                    data.timestamp,
                    data.location || null,
                    gridImport,
                    gridExport,
                    data.solar_kwh ?? 0,
                    data.home_consumption_kwh ?? 0,
                    data.vehicle_kwh ?? 0,
                    data.battery_kwh ?? 0,
                    data.cost_usd ?? 0,
                    batchId,
                    data.source,
                    data.note || null
                ]
            );
        } else if (table === 'gas_daily') {
            execRun(
                'INSERT INTO gas_daily (date, location, usage_therms, cost_usd, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?)',
                [data.date, data.location || null, data.usage_therms ?? 0, data.cost_usd ?? 0, batchId, data.source, data.note || null]
            );
        } else if (table === 'accounts') {
            execRun(
                'INSERT INTO accounts (name, account_number, type, currency, balance_cents, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
                [
                    data.name,
                    data.account_number || null,
                    data.type || 'checking',
                    (data.currency || 'USD').toUpperCase(),
                    data.balance_cents ?? 0,
                    batchId,
                    data.source ?? null,
                    data.note || null
                ]
            );
        } else if (table === 'account_balances') {
            execRun(
                'INSERT INTO account_balances (timestamp, account_id, balance_cents, currency, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?)',
                [data.timestamp, data.account_id, data.balance_cents, data.currency || 'USD', batchId, data.source, data.note || null]
            );
        } else if (table === 'transactions') {
            execRun(
                'INSERT INTO transactions (timestamp, account_id, amount_cents, currency, description, category, status, transaction_id, balance_cents, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [
                    data.timestamp,
                    data.account_id,
                    data.amount_cents,
                    data.currency || 'USD',
                    data.description,
                    data.category || null,
                    data.status || null,
                    data.transaction_id || null,
                    data.balance_cents ?? null,
                    batchId,
                    data.source,
                    data.note || null
                ]
            );
        } else if (table === 'steps') {
            execRun(
                'INSERT INTO steps (date, count, type, distance_meters, calories_kcal, passive_calories_kcal, elevation_meters, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [
                    data.date,
                    data.count ?? null,
                    data.type ?? null,
                    data.distance_meters ?? null,
                    data.calories_kcal ?? null,
                    data.passive_calories_kcal ?? null,
                    data.elevation_meters ?? null,
                    batchId,
                    data.source,
                    data.note || null
                ]
            );
        } else if (table === 'weight') {
            execRun(
                'INSERT INTO weight (timestamp, weight_kg, fat_mass_kg, bone_mass_kg, muscle_mass_kg, hydration_kg, visceral_fat_index, bmr_kcal, metabolic_age_years, fat_free_mass_kg, extracellular_water_kg, intracellular_water_kg, nerve_health_score, extra_json, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [
                    data.timestamp,
                    data.weight_kg ?? null,
                    data.fat_mass_kg ?? null,
                    data.bone_mass_kg ?? null,
                    data.muscle_mass_kg ?? null,
                    data.hydration_kg ?? null,
                    data.visceral_fat_index ?? null,
                    data.bmr_kcal ?? null,
                    data.metabolic_age_years ?? null,
                    data.fat_free_mass_kg ?? null,
                    data.extracellular_water_kg ?? null,
                    data.intracellular_water_kg ?? null,
                    data.nerve_health_score ?? null,
                    data.extra_json || null,
                    batchId,
                    data.source,
                    data.note || null
                ]
            );
        } else if (table === 'height') {
            execRun(
                'INSERT INTO height (timestamp, height_m, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?)',
                [data.timestamp, data.height_m, batchId, data.source, data.note || null]
            );
        } else if (table === 'body_temperature') {
            execRun(
                'INSERT INTO body_temperature (timestamp, temperature_c, temperature_min_c, temperature_max_c, extra_json, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
                [
                    data.timestamp,
                    data.temperature_c ?? null,
                    data.temperature_min_c ?? null,
                    data.temperature_max_c ?? null,
                    data.extra_json || null,
                    batchId,
                    data.source,
                    data.note || null
                ]
            );
        } else if (table === 'sleep') {
            execRun(
                'INSERT INTO sleep (timestamp, start_timestamp, duration_hours, light_seconds, deep_seconds, rem_seconds, awake_seconds, wake_up_seconds, duration_to_sleep_seconds, duration_to_wake_up_seconds, snoring_seconds, snoring_episodes, average_heart_rate_bpm, heart_rate_min_bpm, heart_rate_max_bpm, respiratory_rate_bpm, apnea_hypopnea_index, spo2_percent, hrv_rmssd_ms, tz_offset_minutes, extra_json, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [
                    data.timestamp,
                    data.start_timestamp || null,
                    data.duration_hours,
                    data.light_seconds || 0,
                    data.deep_seconds || 0,
                    data.rem_seconds || 0,
                    data.awake_seconds || 0,
                    data.wake_up_seconds || 0,
                    data.duration_to_sleep_seconds || 0,
                    data.duration_to_wake_up_seconds || 0,
                    data.snoring_seconds || 0,
                    data.snoring_episodes || 0,
                    data.average_heart_rate_bpm || null,
                    data.heart_rate_min_bpm || null,
                    data.heart_rate_max_bpm || null,
                    data.respiratory_rate_bpm ?? null,
                    data.apnea_hypopnea_index ?? null,
                    data.spo2_percent ?? null,
                    data.hrv_rmssd_ms ?? null,
                    data.tz_offset_minutes ?? null,
                    data.extra_json || null,
                    batchId,
                    data.source,
                    data.note || null
                ]
            );
        } else if (table === 'heart') {
            execRun(
                'INSERT INTO heart (timestamp, systolic_mmhg, diastolic_mmhg, heart_rate_bpm, hr_min_bpm, hr_max_bpm, hr_resting_bpm, hrv_rmssd_ms, hrv_sdnn_ms, spo2_percent, pwv_meters_per_second, vascular_age_years, ecg_afib_result, extra_json, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [
                    data.timestamp,
                    data.systolic_mmhg ?? null,
                    data.diastolic_mmhg ?? null,
                    data.heart_rate_bpm || null,
                    data.hr_min_bpm ?? null,
                    data.hr_max_bpm ?? null,
                    data.hr_resting_bpm ?? null,
                    data.hrv_rmssd_ms ?? null,
                    data.hrv_sdnn_ms ?? null,
                    data.spo2_percent ?? null,
                    data.pwv_meters_per_second ?? null,
                    data.vascular_age_years ?? null,
                    data.ecg_afib_result || null,
                    data.extra_json || null,
                    batchId,
                    data.source,
                    data.note || null
                ]
            );
        } else if (table === 'location') {
            execRun(
                'INSERT INTO location (timestamp, lat, lng, altitude_meters, accuracy_meters, activity_type, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [
                    data.timestamp,
                    data.lat,
                    data.lng,
                    data.altitude_meters ?? null,
                    data.accuracy_meters ?? null,
                    data.activity_type || null,
                    batchId,
                    data.source,
                    data.note || null
                ]
            );
        } else if (table === 'place_visits') {
            execRun(
                'INSERT INTO place_visits (timestamp, end_timestamp, lat, lng, place_id, name, address, semantic_type, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [
                    data.timestamp,
                    data.end_timestamp ?? null,
                    data.lat,
                    data.lng,
                    data.place_id || null,
                    data.name || null,
                    data.address || null,
                    data.semantic_type || null,
                    batchId,
                    data.source,
                    data.note || null
                ]
            );
        } else if (table === 'water_daily') {
            execRun(
                'INSERT INTO water_daily (date, location, usage_liters, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?)',
                [data.date, data.location || null, data.usage_liters, batchId, data.source, data.note || null]
            );
        } else if (table === 'nutrition_daily') {
            const keys = Object.keys(data).filter(k => k !== 'date' && k !== 'source' && !k.startsWith('_'));
            const columns = ['date', ...keys, 'source'];
            const placeholders = columns.map(() => '?').join(', ');
            const values = [data.date, ...keys.map(k => data[k]), data.source];

            execRun(
                `INSERT INTO nutrition_daily (${columns.map(c => `"${c}"`).join(', ')}) VALUES (${placeholders})`,
                values
            );
        } else if (table === 'nutrition_servings') {
            const keys = Object.keys(data).filter(k => k !== 'timestamp' && k !== 'source' && !k.startsWith('_'));
            const columns = ['timestamp', ...keys, 'source'];
            const placeholders = columns.map(() => '?').join(', ');
            const values = [data.timestamp, ...keys.map(k => data[k]), data.source];

            execRun(
                `INSERT INTO nutrition_servings (${columns.map(c => `"${c}"`).join(', ')}) VALUES (${placeholders})`,
                values
            );
        } else if (table === 'activities') {
            execRun(
                'INSERT INTO activities (timestamp, end_timestamp, type, calories_kcal, distance_meters, steps, elevation_meters, hr_average_bpm, vo2_max, training_load, tz_offset_minutes, extra_json, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [
                    data.timestamp,
                    data.end_timestamp || null,
                    data.type,
                    data.calories_kcal || 0,
                    data.distance_meters || 0,
                    data.steps || 0,
                    data.elevation_meters || 0,
                    data.hr_average_bpm ?? null,
                    data.vo2_max ?? null,
                    data.training_load ?? null,
                    data.tz_offset_minutes ?? null,
                    data.extra_json || null,
                    batchId,
                    data.source,
                    data.note || null
                ]
            );
        } else if (table === 'music') {
            execRun(
                'INSERT INTO music (timestamp, content_type, track_name, artist_name, album_name, media_uri, duration_ms, platform, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [
                    data.timestamp,
                    data.content_type || 'track',
                    data.track_name,
                    data.artist_name,
                    data.album_name ?? null,
                    data.media_uri || null,
                    data.duration_ms,
                    data.platform || null,
                    batchId,
                    data.source,
                    data.note || null
                ]
            );
        } else if (table === 'posts') {
            execRun(
                'INSERT INTO posts (timestamp, text, post_id, likes, reposts, reply_to, lang, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [
                    data.timestamp,
                    data.text,
                    data.post_id || null,
                    data.likes ?? null,
                    data.reposts ?? null,
                    data.reply_to || null,
                    data.lang || null,
                    batchId,
                    data.source,
                    data.note || null
                ]
            );
        } else if (table === 'calendar_events') {
            execRun(
                'INSERT INTO calendar_events (timestamp, end_timestamp, uid, recurrence_id, title, description, location, all_day, status, rrule, exdates_json, tzid, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [
                    data.timestamp,
                    data.end_timestamp || null,
                    data.uid || null,
                    data.recurrence_id ?? null,
                    data.title,
                    data.description || null,
                    data.location || null,
                    data.all_day || 0,
                    data.status || null,
                    data.rrule || null,
                    data.exdates_json || null,
                    data.tzid || null,
                    batchId,
                    data.source,
                    data.note || null
                ]
            );
        } else if (table === 'dives') {
            execRun(
                'INSERT INTO dives (timestamp, dive_number, spot, city, region, country, lat, lng, max_depth_meters, duration_minutes, bottom_temp_c, surface_temp_c, dive_type, center, divers, total_divers, tz_offset_minutes, extra_json, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [
                    data.timestamp,
                    data.dive_number ?? null,
                    data.spot ?? null,
                    data.city ?? null,
                    data.region ?? null,
                    data.country ?? null,
                    data.lat ?? null,
                    data.lng ?? null,
                    data.max_depth_meters ?? null,
                    data.duration_minutes ?? null,
                    data.bottom_temp_c ?? null,
                    data.surface_temp_c ?? null,
                    data.dive_type ?? null,
                    data.center ?? null,
                    data.divers ?? null,
                    data.total_divers ?? null,
                    data.tz_offset_minutes ?? null,
                    data.extra_json || null,
                    batchId,
                    data.source,
                    data.note || null
                ]
            );
        }

        if (!needRowId) return null;
        if (scope) return scope.lastInsertRowId();
        const inserted = dbService.query('SELECT last_insert_rowid() AS id');
        return inserted.length > 0 ? inserted[0].id : null;
    }
}

function applyDemoNotes(table, data) {
    if (!data) return;
    const date = data.timestamp
        ? new Date(data.timestamp)
        : (data.date ? parseLocalDate(data.date) : null);
    if (!date || Number.isNaN(date.getTime())) return;

    const day = date.getDate();
    const month = date.getMonth();
    const year = date.getFullYear();

    if (year === 2025) {
        if (table === 'weight' && day === 15) {
            data.note = "Weight up slightly. Had a salty dinner last night.";
        } else if (table === 'sleep' && day === 10) {
            data.note = "Hard to fall asleep. Drank coffee too late in the afternoon.";
        } else if (table === 'sleep' && day === 20) {
            data.note = "Slept incredibly well. Did a 5k run in the evening.";
        } else if (table === 'steps' && day === 5) {
            data.note = "Walked to work and took the stairs all day.";
        } else if (table === 'steps' && day === 22) {
            data.note = "Long hiking trip in the state park!";
        } else if (table === 'activities' && day === 12) {
            data.note = "New personal best speed today!";
        } else if (table === 'music' && day === 14 && month === 2) {
            data.note = "Listen while coding the new life dashboard features!";
        } else if (table === 'transactions' && data.amount_cents < -10000 && day === 1) {
            data.note = "Monthly rent payment.";
        } else if (table === 'transactions' && data.amount_cents < -5000 && day === 18) {
            data.note = "Weekly grocery run at Whole Foods.";
        } else if ((table === 'location' || table === 'place_visits') && day === 20 && month === 5) {
            data.note = "Had a great lunch meeting here.";
        } else if (table === 'nutrition_servings' && data.food_name && data.food_name.toLowerCase().includes('coffee') && day === 7) {
            data.note = "Extra strong espresso shot today.";
        } else if (table === 'dives' && day === 18 && month === 7) {
            data.note = "Amazing dive! Saw a turtle and several reef sharks.";
        }
    }
}
