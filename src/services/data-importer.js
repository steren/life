import { CSVParser } from '../utils/csv-parser.js';
import { dbService } from '../db.js';
import { PgeImporter } from '../importers/energy/pge.js';
import { TeslaImporter } from '../importers/energy/tesla.js';
import { SfcuImporter } from '../importers/finance/sfcu.js';
import { WithingsImporter } from '../importers/health/withings.js';
import { CronometerImporter } from '../importers/health/cronometer.js';
import { GoogleTimelineImporter } from '../importers/location/google-timeline.js';
import { FlumeImporter } from '../importers/water/flume.js';
import { SpotifyImporter } from '../importers/music/spotify.js';
import { DiveLogImporter } from '../importers/health/dive-logs.js';
import { TwitterImporter } from '../importers/social/twitter.js';
import { GoogleCalendarImporter } from '../importers/calendar/google-calendar.js';
import { ICSParser } from '../utils/ics-parser.js';
import { parseLocalDate } from '../utils/day-range.js';

const DAILY_UNIQUE_TABLES = ['steps', 'nutrition_daily', 'gas_daily', 'water_daily'];
const INSTANT_UNIQUE_TABLES = [
    'location', 'place_visits', 'electricity_hourly',
    'weight', 'height', 'body_temperature', 'sleep', 'heart',
    'activities', 'account_balances'
];
const COMPLEX_KEY_TABLES = [
    'transactions', 'dives', 'nutrition_servings', 'music', 'calendar_events', 'posts'
];

export async function computeSha256Hex(content) {
    if (!globalThis.crypto || !globalThis.crypto.subtle) return null;
    const bytes = new TextEncoder().encode(content);
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest))
        .map(b => b.toString(16).padStart(2, '0'))
        .join('');
}

export class DataImporter {

    static importers = [
        PgeImporter, TeslaImporter, SfcuImporter, WithingsImporter,
        CronometerImporter, GoogleTimelineImporter, FlumeImporter,
        SpotifyImporter, DiveLogImporter, GoogleCalendarImporter, TwitterImporter
    ];

    static resolveProvider(provider) {
        if (!provider) return null;
        const normalized = provider.trim().toLowerCase();
        const aliases = {
            google_timeline: 'google-timeline',
            'google-calendar': 'google_calendar',
            dive_logs: 'divelog',
            'dive-logs': 'divelog'
        };
        const targetSource = aliases[normalized] || normalized;
        return this.importers.find(i => i.source === targetSource) || null;
    }

    /**
     * Pure CPU-only step (safe to run inside a Web Worker or on main thread):
     * computes SHA-256, parses CSV/JSON/ICS, detects importer, maps rows, and runs postProcess.
     */
    static async parseAndMap(filename, content, options = {}) {
        const sha256 = options.precomputedSha256 || await computeSha256Hex(content);

        let rows;
        let jsonData;
        const parseContent = content;
        const trimmedContent = parseContent.replace(/^\uFEFF/, '').trimStart();
        const lowerName = filename.toLowerCase();
        const isArchiveJs = trimmedContent.startsWith('window.YTD.');
        const hasJsonExt = lowerName.endsWith('.json') || lowerName.endsWith('.geojson');
        const looksLikeJson = trimmedContent.startsWith('{') || trimmedContent.startsWith('[');
        const isIcs = lowerName.endsWith('.ics') || trimmedContent.startsWith('BEGIN:VCALENDAR');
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
                    rows = CSVParser.parse(parseContent);
                    isJson = false;
                }
            } else {
                rows = CSVParser.parse(parseContent);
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

        const detectContext = { filename, isJson, isIcs };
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

        const itemsToProcess = isJson
            ? (ImporterClass.extractItems ? ImporterClass.extractItems(jsonData, detectContext) : (Array.isArray(jsonData) ? jsonData : [jsonData]))
            : rows;

        const processedItems = [];
        for (const row of itemsToProcess) {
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
            }
        }

        if (processedItems.length === 0) {
            return {
                abortedResult: {
                    success: 0,
                    skipped: 0,
                    errors: errorCount,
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

        for (const items of Object.values(itemsByTable)) {
            for (const item of items) {
                if (item && typeof item === 'object' && item.source === undefined) {
                    item.source = source;
                }
            }
        }

        return {
            importerName: ImporterClass.name,
            importerSource: ImporterClass.source || source || null,
            sha256,
            itemsByTable,
            errorCount
        };
    }

    static async import(filename, content, options = {}) {
        await dbService.ensureInitialized();

        const sha256 = await computeSha256Hex(content);
        if (options.skipUnchangedFiles && !options.demo && sha256 && dbService.getTables().includes('import_batches')) {
            const prior = dbService.query(
                'SELECT id, provider, rows_processed FROM import_batches WHERE sha256 = ? AND errors_count = 0 LIMIT 1',
                [sha256]
            );
            if (prior.length > 0 && (!options.provider || prior[0].provider === this.resolveProvider(options.provider)?.source)) {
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
        let successCount = 0;
        const skippedCount = 0;

        console.log(`Detected format: ${importerName}`);

        if (options.skipUnchangedFiles && !options.demo && sha256 && dbService.getTables().includes('import_batches')) {
            const prior = dbService.query(
                'SELECT id, provider, rows_processed FROM import_batches WHERE sha256 = ? AND errors_count = 0 LIMIT 1',
                [sha256]
            );
            if (prior.length > 0 && (!options.provider || prior[0].provider === this.resolveProvider(options.provider)?.source)) {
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
        dbService.query('BEGIN TRANSACTION');

        let batchId = null;
        try {
            if (dbService.getTables().includes('import_batches')) {
                dbService.query(
                    'INSERT INTO import_batches (timestamp, filename, sha256, provider, rows_processed, errors_count, source, note) VALUES (?, ?, ?, ?, 0, 0, ?, NULL)',
                    [Date.now(), filename, sha256 || null, importerSource, importerSource]
                );
                const batchRows = dbService.query('SELECT last_insert_rowid() AS id');
                batchId = batchRows.length > 0 ? batchRows[0].id : null;
            }

            const touchedAccountIds = new Set();
            if (itemsByTable['transactions'] && itemsByTable['transactions'].length > 0) {
                const txItems = itemsByTable['transactions'];
                const snapshotMap = new Map();

                for (const tx of txItems) {
                    const accountId = this.resolveAccountForTransaction(tx, batchId);
                    tx.account_id = accountId;
                    delete tx.account_number;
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
                            || (!isNewestFirst && !( !prior._isPending && isPending ));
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

            const calendarUidCounts = new Map();
            if (itemsByTable['calendar_events']) {
                for (const item of itemsByTable['calendar_events']) {
                    if (item.uid) {
                        calendarUidCounts.set(item.uid, (calendarUidCounts.get(item.uid) || 0) + 1);
                    }
                }
            }

            const matchTracker = new Map();

            for (const [table, items] of Object.entries(itemsByTable)) {
                if (!items || items.length === 0) continue;

                const isDailyUnique = DAILY_UNIQUE_TABLES.includes(table);
                const isInstantUnique = INSTANT_UNIQUE_TABLES.includes(table);
                const isComplex = COMPLEX_KEY_TABLES.includes(table);

                const existingMap = new Map();

                if (isDailyUnique) {
                    const dates = items.map(i => i.date).filter(Boolean);
                    if (dates.length === 0) continue;
                    const sortedDates = [...dates].sort();
                    const existingRecords = await this.findExistingDailyBatch(table, sortedDates[0], sortedDates[sortedDates.length - 1]);
                    for (const r of existingRecords) {
                        existingMap.set(this.buildUniqueKey(table, r), r.id);
                    }
                } else if (isInstantUnique) {
                    const timestamps = items.map(i => i.timestamp).filter(t => t !== null && t !== undefined);
                    if (timestamps.length === 0) continue;
                    const minTime = timestamps.reduce((min, t) => (t < min ? t : min), Infinity);
                    const maxTime = timestamps.reduce((max, t) => (t > max ? t : max), -Infinity);
                    const existingRecords = await this.findExistingBatch(table, minTime, maxTime);
                    for (const r of existingRecords) {
                        existingMap.set(this.buildUniqueKey(table, r), r.id);
                    }
                }

                for (const data of items) {
                    try {
                        data.import_batch_id = batchId;
                        let existingId = null;

                        if (isComplex) {
                            const strictUnique = this.isStrictUniqueComplexRow(table, data);
                            const key = `${table}|${this.buildKey(table, data)}`;
                            let tracker = matchTracker.get(key);
                            if (!tracker) {
                                let ids = await this.findExistingAll(table, data);
                                if (ids.length === 0 && table === 'calendar_events' && data.uid && calendarUidCounts.get(data.uid) === 1) {
                                    const byUid = dbService.query(
                                        "SELECT id FROM calendar_events WHERE uid = ? AND IFNULL(source, '') = ?",
                                        [data.uid, data.source ?? '']
                                    );
                                    if (byUid.length === 1) {
                                        ids = [byUid[0].id];
                                    }
                                }
                                tracker = { ids, next: 0, strictUnique };
                                matchTracker.set(key, tracker);
                            }

                            if (tracker.strictUnique) {
                                existingId = tracker.ids.length > 0 ? tracker.ids[0] : null;
                            } else if (tracker.next < tracker.ids.length) {
                                existingId = tracker.ids[tracker.next++];
                            }

                            if (existingId) {
                                await this.update(table, existingId, data, options);
                                if (table !== 'account_balances') successCount++;
                            } else {
                                const newId = await this.insert(table, data);
                                if (tracker.strictUnique && newId) {
                                    tracker.ids = [newId];
                                }
                                if (table !== 'account_balances') successCount++;
                            }
                        } else {
                            const uniqueKey = this.buildUniqueKey(table, data);
                            existingId = existingMap.get(uniqueKey) || null;

                            if (existingId) {
                                await this.update(table, existingId, data, options);
                                if (table !== 'account_balances') successCount++;
                            } else {
                                const newId = await this.insert(table, data);
                                if (newId) {
                                    existingMap.set(uniqueKey, newId);
                                }
                                if (table !== 'account_balances') successCount++;
                            }
                        }
                    } catch (err) {
                        console.warn('Row import error', err);
                        errorCount++;
                    }
                }
            }

            for (const accountId of touchedAccountIds) {
                const latestSnap = dbService.query(
                    'SELECT balance_cents, currency FROM account_balances WHERE account_id = ? ORDER BY timestamp DESC, id DESC LIMIT 1',
                    [accountId]
                );
                if (latestSnap.length > 0 && latestSnap[0].balance_cents !== null) {
                    dbService.query(
                        'UPDATE accounts SET balance_cents = ?, currency = COALESCE(currency, ?) WHERE id = ?',
                        [latestSnap[0].balance_cents, latestSnap[0].currency || 'USD', accountId]
                    );
                }
            }

            if (batchId !== null) {
                dbService.query(
                    'UPDATE import_batches SET rows_processed = ?, errors_count = ? WHERE id = ?',
                    [successCount, errorCount, batchId]
                );
            }

            dbService.query('COMMIT');
        } catch (e) {
            dbService.query('ROLLBACK');
            console.error('Import transaction failed', e);
            throw e;
        } finally {
            dbService.suppressModificationEvents = prevSuppress;
        }
        dbService.notifyModification();

        return {
            batchId,
            importerName,
            importerSource,
            success: successCount,
            skipped: skippedCount,
            errors: errorCount,
            message: `Type: ${importerName}. Processed: ${successCount}. Errors: ${errorCount}`
        };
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
            return tx.account_id;
        }

        const acctNum = tx.account_number || null;
        const src = tx.source || '';

        if (acctNum) {
            const existing = dbService.query(
                `SELECT id FROM accounts WHERE account_number = ? ORDER BY CASE WHEN IFNULL(source, '') = ? THEN 0 ELSE 1 END, id ASC LIMIT 1`,
                [acctNum, src]
            );
            if (existing.length > 0) {
                return existing[0].id;
            }

            const label = src ? `${src.toUpperCase()} ${acctNum}` : `Account ${acctNum}`;
            dbService.query(
                'INSERT INTO accounts (name, account_number, type, currency, balance_cents, import_batch_id, source) VALUES (?, ?, ?, ?, ?, ?, ?)',
                [label, acctNum, 'checking', tx.currency || 'USD', tx.balance_cents ?? 0, batchId, tx.source || null]
            );
            const created = dbService.query('SELECT last_insert_rowid() AS id');
            return created[0].id;
        }

        const txCurrency = (tx.currency || 'USD').toUpperCase();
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
            [defaultName, 'checking', txCurrency, tx.balance_cents ?? 0, batchId, tx.source || null]
        );
        const created = dbService.query('SELECT last_insert_rowid() AS id');
        return created[0].id;
    }

    static buildUniqueKey(table, data) {
        const src = data.source ?? '';
        if (DAILY_UNIQUE_TABLES.includes(table)) {
            return `${data.date}|${src}`;
        }
        if (table === 'electricity_hourly') {
            return `${data.timestamp}`;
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
        if (table === 'transactions') return Boolean(data.transaction_id);
        if (table === 'dives') return data.dive_number !== null && data.dive_number !== undefined;
        if (table === 'posts') return Boolean(data.post_id);
        if (table === 'calendar_events') return Boolean(data.uid);
        return false;
    }

    static async findExistingDailyBatch(table, minDate, maxDate) {
        if (DAILY_UNIQUE_TABLES.includes(table)) {
            return dbService.query(
                `SELECT id, date, source FROM "${table}" WHERE date >= ? AND date <= ?`,
                [minDate, maxDate]
            );
        }
        return [];
    }

    static async findExistingBatch(table, minTime, maxTime) {
        if (table === 'electricity_hourly') {
            return dbService.query(
                'SELECT id, timestamp, source FROM electricity_hourly WHERE timestamp >= ? AND timestamp <= ?',
                [minTime, maxTime]
            );
        }
        if (table === 'activities') {
            return dbService.query(
                'SELECT id, timestamp, type, source FROM activities WHERE timestamp >= ? AND timestamp <= ?',
                [minTime, maxTime]
            );
        }
        if (table === 'location') {
            return dbService.query(
                'SELECT id, timestamp, lat, lng, source FROM location WHERE timestamp >= ? AND timestamp <= ?',
                [minTime, maxTime]
            );
        }
        if (table === 'place_visits') {
            return dbService.query(
                'SELECT id, timestamp, end_timestamp, lat, lng, source FROM place_visits WHERE timestamp >= ? AND timestamp <= ?',
                [minTime, maxTime]
            );
        }
        if (table === 'account_balances') {
            return dbService.query(
                'SELECT id, timestamp, account_id FROM account_balances WHERE timestamp >= ? AND timestamp <= ?',
                [minTime, maxTime]
            );
        }
        if (INSTANT_UNIQUE_TABLES.includes(table)) {
            return dbService.query(
                `SELECT id, timestamp, source FROM "${table}" WHERE timestamp >= ? AND timestamp <= ?`,
                [minTime, maxTime]
            );
        }
        return [];
    }

    static buildKey(table, data) {
        const src = data.source ?? '';
        if (table === 'transactions') {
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

    static async findExistingAll(table, data) {
        const src = data.source ?? '';
        let result = [];
        if (table === 'transactions') {
            if (data.transaction_id) {
                result = dbService.query(
                    "SELECT id FROM transactions WHERE account_id IS ? AND transaction_id = ? AND IFNULL(source, '') = ? ORDER BY id",
                    [data.account_id ?? null, data.transaction_id, src]
                );
            } else {
                result = dbService.query(
                    "SELECT id FROM transactions WHERE account_id IS ? AND timestamp = ? AND description IS ? AND amount_cents = ? AND IFNULL(source, '') = ? ORDER BY id",
                    [data.account_id ?? null, data.timestamp, data.description ?? null, data.amount_cents, src]
                );
            }
        } else if (table === 'nutrition_servings') {
            result = dbService.query(
                "SELECT id FROM nutrition_servings WHERE timestamp = ? AND food_name IS ? AND IFNULL(source, '') = ? ORDER BY id",
                [data.timestamp, data.food_name ?? null, src]
            );
        } else if (table === 'music') {
            result = dbService.query(
                "SELECT id FROM music WHERE timestamp = ? AND media_uri IS ? AND track_name IS ? AND IFNULL(source, '') = ? ORDER BY id",
                [data.timestamp, data.media_uri ?? null, data.track_name ?? null, src]
            );
        } else if (table === 'dives') {
            if (data.dive_number !== null && data.dive_number !== undefined) {
                result = dbService.query(
                    "SELECT id FROM dives WHERE dive_number = ? AND IFNULL(source, '') = ? ORDER BY id",
                    [data.dive_number, src]
                );
            } else {
                result = dbService.query(
                    "SELECT id FROM dives WHERE timestamp = ? AND spot IS ? AND IFNULL(source, '') = ? ORDER BY id",
                    [data.timestamp, data.spot ?? null, src]
                );
            }
        } else if (table === 'posts') {
            if (data.post_id) {
                result = dbService.query(
                    "SELECT id FROM posts WHERE post_id = ? AND IFNULL(source, '') = ? ORDER BY id",
                    [data.post_id, src]
                );
            } else {
                result = dbService.query(
                    "SELECT id FROM posts WHERE timestamp = ? AND text IS ? AND IFNULL(source, '') = ? ORDER BY id",
                    [data.timestamp, data.text ?? null, src]
                );
            }
        } else if (table === 'calendar_events') {
            if (data.uid) {
                result = dbService.query(
                    "SELECT id FROM calendar_events WHERE uid = ? AND timestamp = ? AND IFNULL(source, '') = ? ORDER BY id",
                    [data.uid, data.timestamp, src]
                );
            } else {
                result = dbService.query(
                    "SELECT id FROM calendar_events WHERE timestamp = ? AND title IS ? AND IFNULL(source, '') = ? ORDER BY id",
                    [data.timestamp, data.title ?? null, src]
                );
            }
        }
        return result.map(r => r.id);
    }

    static async findExisting(table, data) {
        const src = data.source ?? '';
        if (DAILY_UNIQUE_TABLES.includes(table)) {
            const res = dbService.query(
                `SELECT id FROM "${table}" WHERE date = ? AND IFNULL(source, '') = ?`,
                [data.date, src]
            );
            return res.length > 0 ? res[0].id : null;
        }
        if (table === 'electricity_hourly') {
            const res = dbService.query('SELECT id FROM electricity_hourly WHERE timestamp = ?', [data.timestamp]);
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

    static async update(table, id, data, options = {}) {
        const existingRows = dbService.query(`SELECT note, source FROM "${table}" WHERE id = ?`, [id]);
        const existing = existingRows.length > 0 ? existingRows[0] : null;

        const payload = { ...data };

        // Preserve original import_batch_id on pre-existing rows so rolling back a later
        // overlapping batch only removes rows newly introduced by that later batch.
        delete payload.import_batch_id;

        if (!options.demo && existing && existing.note !== null && existing.note !== '') {
            delete payload.note;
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

        dbService.query(`UPDATE "${table}" SET ${setClause} WHERE id = ?`, values);
    }

    static async insert(table, data) {
        const batchId = data.import_batch_id ?? null;

        if (table === 'electricity_hourly') {
            let gridImport = data.grid_import_kwh ?? 0;
            let gridExport = data.grid_export_kwh ?? 0;
            if (data._isDailyAggregate && (gridImport !== 0 || gridExport !== 0)) {
                const nearbyOther = dbService.query(
                    "SELECT COUNT(*) AS cnt FROM electricity_hourly WHERE timestamp >= ? AND timestamp <= ? AND IFNULL(source, '') != '' AND IFNULL(source, '') != ?",
                    [data.timestamp - 12 * 3600000, data.timestamp + 12 * 3600000, data.source || '']
                );
                if (nearbyOther.length > 0 && Number(nearbyOther[0].cnt) > 1) {
                    gridImport = 0;
                    gridExport = 0;
                }
            }
            dbService.query(
                'INSERT INTO electricity_hourly (timestamp, grid_import_kwh, grid_export_kwh, solar_kwh, home_consumption_kwh, vehicle_kwh, battery_kwh, cost_usd, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [
                    data.timestamp,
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
            dbService.query(
                'INSERT INTO gas_daily (date, usage_therms, cost_usd, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?)',
                [data.date, data.usage_therms ?? 0, data.cost_usd ?? 0, batchId, data.source, data.note || null]
            );
        } else if (table === 'account_balances') {
            dbService.query(
                'INSERT INTO account_balances (timestamp, account_id, balance_cents, currency, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?)',
                [data.timestamp, data.account_id, data.balance_cents, data.currency || 'USD', batchId, data.source, data.note || null]
            );
        } else if (table === 'transactions') {
            dbService.query(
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
            dbService.query(
                'INSERT INTO steps (date, count, type, distance_meters, calories_kcal, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
                [data.date, data.count ?? null, data.type, data.distance_meters ?? null, data.calories_kcal ?? null, batchId, data.source, data.note || null]
            );
        } else if (table === 'weight') {
            dbService.query(
                'INSERT INTO weight (timestamp, weight_kg, fat_mass_kg, bone_mass_kg, muscle_mass_kg, hydration_kg, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [
                    data.timestamp,
                    data.weight_kg,
                    data.fat_mass_kg || null,
                    data.bone_mass_kg || null,
                    data.muscle_mass_kg || null,
                    data.hydration_kg || null,
                    batchId,
                    data.source,
                    data.note || null
                ]
            );
        } else if (table === 'height') {
            dbService.query(
                'INSERT INTO height (timestamp, height_m, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?)',
                [data.timestamp, data.height_m, batchId, data.source, data.note || null]
            );
        } else if (table === 'body_temperature') {
            dbService.query(
                'INSERT INTO body_temperature (timestamp, temperature_c, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?)',
                [data.timestamp, data.temperature_c, batchId, data.source, data.note || null]
            );
        } else if (table === 'sleep') {
            dbService.query(
                'INSERT INTO sleep (timestamp, start_timestamp, duration_hours, light_seconds, deep_seconds, rem_seconds, awake_seconds, wake_up_seconds, duration_to_sleep_seconds, duration_to_wake_up_seconds, snoring_seconds, snoring_episodes, average_heart_rate_bpm, heart_rate_min_bpm, heart_rate_max_bpm, tz_offset_minutes, extra_json, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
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
                    data.tz_offset_minutes ?? null,
                    data.extra_json || null,
                    batchId,
                    data.source,
                    data.note || null
                ]
            );
        } else if (table === 'heart') {
            dbService.query(
                'INSERT INTO heart (timestamp, systolic_mmhg, diastolic_mmhg, heart_rate_bpm, extra_json, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
                [data.timestamp, data.systolic_mmhg ?? null, data.diastolic_mmhg ?? null, data.heart_rate_bpm || null, data.extra_json || null, batchId, data.source, data.note || null]
            );
        } else if (table === 'location') {
            dbService.query(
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
            dbService.query(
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
            dbService.query(
                'INSERT INTO water_daily (date, usage_liters, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?)',
                [data.date, data.usage_liters, batchId, data.source, data.note || null]
            );
        } else if (table === 'nutrition_daily') {
            const keys = Object.keys(data).filter(k => k !== 'date' && k !== 'source' && !k.startsWith('_'));
            const columns = ['date', ...keys, 'source'];
            const placeholders = columns.map(() => '?').join(', ');
            const values = [data.date, ...keys.map(k => data[k]), data.source];

            dbService.query(
                `INSERT INTO nutrition_daily (${columns.map(c => `"${c}"`).join(', ')}) VALUES (${placeholders})`,
                values
            );
        } else if (table === 'nutrition_servings') {
            const keys = Object.keys(data).filter(k => k !== 'timestamp' && k !== 'source' && !k.startsWith('_'));
            const columns = ['timestamp', ...keys, 'source'];
            const placeholders = columns.map(() => '?').join(', ');
            const values = [data.timestamp, ...keys.map(k => data[k]), data.source];

            dbService.query(
                `INSERT INTO nutrition_servings (${columns.map(c => `"${c}"`).join(', ')}) VALUES (${placeholders})`,
                values
            );
        } else if (table === 'activities') {
            dbService.query(
                'INSERT INTO activities (timestamp, end_timestamp, type, calories_kcal, distance_meters, steps, elevation_meters, hr_average_bpm, tz_offset_minutes, extra_json, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [
                    data.timestamp,
                    data.end_timestamp || null,
                    data.type,
                    data.calories_kcal || 0,
                    data.distance_meters || 0,
                    data.steps || 0,
                    data.elevation_meters || 0,
                    data.hr_average_bpm ?? null,
                    data.tz_offset_minutes ?? null,
                    data.extra_json || null,
                    batchId,
                    data.source,
                    data.note || null
                ]
            );
        } else if (table === 'music') {
            dbService.query(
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
            dbService.query(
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
            dbService.query(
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
            dbService.query(
                'INSERT INTO dives (timestamp, dive_number, spot, city, region, country, lat, lng, max_depth_meters, duration_minutes, bottom_temp_c, surface_temp_c, dive_type, center, divers, total_divers, tz_offset_minutes, extra_json, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [
                    data.timestamp,
                    data.dive_number,
                    data.spot,
                    data.city,
                    data.region,
                    data.country,
                    data.lat ?? null,
                    data.lng ?? null,
                    data.max_depth_meters,
                    data.duration_minutes,
                    data.bottom_temp_c ?? null,
                    data.surface_temp_c ?? null,
                    data.dive_type,
                    data.center,
                    data.divers,
                    data.total_divers,
                    data.tz_offset_minutes ?? null,
                    data.extra_json || null,
                    batchId,
                    data.source,
                    data.note || null
                ]
            );
        }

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
