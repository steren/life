import { CSVParser } from '../utils/csv-parser.js';
import { dbService } from '../db.js';
import { PgeImporter } from '../importers/energy/pge.js';
import { TeslaImporter } from '../importers/energy/tesla.js';
import { SfcuImporter } from '../importers/finance/sfcu.js';
import { AmexImporter } from '../importers/finance/amex.js';
import { SgImporter } from '../importers/finance/sg.js';
import { AmazonImporter } from '../importers/finance/amazon.js';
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
    'location', 'visits', 'travels', 'electricity_hourly',
    'weight', 'height', 'body_temperature', 'sleep', 'heart',
    'activities', 'balances'
];
const COMPLEX_KEY_TABLES = [
    'transactions', 'orders', 'dives', 'nutrition_servings', 'music', 'calendar_events', 'posts'
];

function parseSourceTokens(sourceStr) {
    if (!sourceStr) return [];
    return String(sourceStr).split(',').map(s => s.trim()).filter(Boolean);
}

function isPgeSourceToken(token) {
    const lower = token.toLowerCase();
    return lower === 'pge' || lower === 'pg&e';
}

function isTeslaSourceToken(token) {
    return token.toLowerCase() === 'tesla';
}

function hasSourceToken(sourceStr, predicate) {
    return parseSourceTokens(sourceStr).some(predicate);
}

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
        PgeImporter, TeslaImporter, SfcuImporter, AmexImporter, SgImporter, AmazonImporter,
        WithingsImporter, CronometerImporter, GoogleTimelineImporter, FlumeImporter,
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
            'société-générale': 'sg',
            amazon_orders: 'amazon',
            'amazon-orders': 'amazon'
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
            itemsByTable = await ImporterClass.postProcess(itemsByTable, detectContext, options);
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

    static normalizeEnergyLocation(raw) {
        if (raw === undefined || raw === null) return '';
        return String(raw).trim().replace(/\s+/g, ' ');
    }

    static canonicalizeEnergyLocationKey(raw) {
        if (raw === undefined || raw === null) return '';
        return String(raw)
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase()
            .replace(/\b(\d{5})-(\d{4})\b/g, '$1$2')
            .replace(/[’‘`',.;:#/\\-]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }

    /**
     * Matches an embedded energy/water file location against existing database locations using
     * case- and punctuation-insensitive prefix matching. If uniquely one existing location matches
     * (either as a prefix of the file location or having the file location as a prefix), returns
     * that existing database location; otherwise returns `null` so raw file locations are never
     * imported directly without prompting.
     */
    static matchExistingEnergyLocation(rawLocation, existingLocations) {
        const normalized = this.normalizeEnergyLocation(rawLocation);
        if (!normalized || !Array.isArray(existingLocations) || existingLocations.length === 0) {
            return null;
        }
        if (existingLocations.includes(normalized)) {
            return normalized;
        }

        const fileKey = this.canonicalizeEnergyLocationKey(normalized);
        if (!fileKey) return null;

        const isPrefix = (shortKey, longKey) => {
            if (!shortKey || !longKey || !longKey.startsWith(shortKey)) return false;
            if (shortKey.length === longKey.length) return true;
            const rest = longKey.slice(shortKey.length);
            if (rest.startsWith(' ')) return true;
            if (/\d$/.test(shortKey) || /^\d/.test(rest)) {
                return /(?:^| )\d{5}$/.test(shortKey) && /^\d{4}(?: |$)/.test(rest);
            }
            return shortKey.includes(' ');
        };

        const exactMatches = [];
        const prefixMatches = [];

        for (const existing of existingLocations) {
            const cleanExisting = this.normalizeEnergyLocation(existing);
            if (!cleanExisting) continue;
            const existingKey = this.canonicalizeEnergyLocationKey(cleanExisting);
            if (!existingKey) continue;

            if (existingKey === fileKey) {
                exactMatches.push(cleanExisting);
                prefixMatches.push(cleanExisting);
                continue;
            }

            const matched = existingKey.length <= fileKey.length
                ? isPrefix(existingKey, fileKey)
                : isPrefix(fileKey, existingKey);
            if (matched) {
                prefixMatches.push(cleanExisting);
            }
        }

        if (exactMatches.length === 1) {
            return exactMatches[0];
        }
        if (prefixMatches.length === 1) {
            return prefixMatches[0];
        }
        return null;
    }

    /**
     * Extracts distinct normalized locations embedded in the parsed energy/water file itself
     * (excluding any user-supplied `defaultLocation`).
     */
    static extractParsedEnergyFileLocations(parsed) {
        if (!parsed || parsed.abortedResult || !parsed.itemsByTable) return [];
        const seen = new Set();
        const locs = [];
        for (const tbl of ENERGY_LOCATION_TABLES) {
            const list = parsed.itemsByTable[tbl];
            if (!Array.isArray(list) || list.length === 0) continue;
            for (const item of list) {
                if (!item || typeof item !== 'object' || item._fromDefaultLocation) continue;
                const clean = this.normalizeEnergyLocation(item.location);
                if (clean && !seen.has(clean)) {
                    seen.add(clean);
                    locs.push(clean);
                }
            }
        }
        return locs;
    }

    /**
     * Returns true when `parsed` produces rows in `electricity_hourly`, `gas_daily`, or `water_daily`
     * without an explicit `options.location` / `customMapping.defaultLocation`, unless every row has
     * an embedded file location that uniquely prefix-matches an existing location in the database.
     */
    static parsedNeedsEnergyLocation(parsed, options = {}, scope = null) {
        if (!parsed || parsed.abortedResult || !parsed.itemsByTable) return false;
        if (this.normalizeEnergyLocation(options.location)) return false;
        if (this.normalizeEnergyLocation(options.customMapping?.defaultLocation)) return false;

        let hasEnergyRows = false;
        for (const tbl of ENERGY_LOCATION_TABLES) {
            if (Array.isArray(parsed.itemsByTable[tbl]) && parsed.itemsByTable[tbl].length > 0) {
                hasEnergyRows = true;
                break;
            }
        }
        if (!hasEnergyRows) return false;

        const existingLocations = Array.isArray(options.existingLocations)
            ? options.existingLocations
            : this.listEnergyLocationsInDb(scope);
        if (existingLocations.length === 0) return true;

        const checked = new Map();
        for (const tbl of ENERGY_LOCATION_TABLES) {
            const list = parsed.itemsByTable[tbl];
            if (!Array.isArray(list) || list.length === 0) continue;
            for (const item of list) {
                if (!item || typeof item !== 'object') continue;
                const loc = this.normalizeEnergyLocation(item.location);
                if (!loc) return true;
                let matched;
                if (checked.has(loc)) {
                    matched = checked.get(loc);
                } else {
                    matched = this.matchExistingEnergyLocation(loc, existingLocations);
                    checked.set(loc, matched);
                }
                if (!matched) return true;
            }
        }
        return false;
    }

    /**
     * Lists distinct non-empty property/meter locations across `electricity_hourly`, `gas_daily`,
     * and `water_daily`, ordered by most recent recorded measurement first.
     */
    static listEnergyLocationsInDb(scope = null) {
        const execQuery = (sql, params = []) => scope ? scope.queryAll(sql, params) : dbService.query(sql, params);
        const tables = new Set(dbService.getTables());
        const byLoc = new Map();

        const recordLoc = (loc, ts) => {
            const clean = this.normalizeEnergyLocation(loc);
            if (!clean) return;
            const prev = byLoc.get(clean);
            if (prev === undefined || ts > prev) {
                byLoc.set(clean, ts);
            }
        };

        if (tables.has('electricity_hourly')) {
            const rows = execQuery(
                `SELECT location, MAX(timestamp) AS max_ts
                 FROM electricity_hourly
                 WHERE location IS NOT NULL AND TRIM(location) != ''
                 GROUP BY location`
            );
            for (const r of rows) recordLoc(r.location, Number(r.max_ts || 0));
        }

        for (const tbl of ['gas_daily', 'water_daily']) {
            if (!tables.has(tbl)) continue;
            const rows = execQuery(
                `SELECT location, MAX(date) AS max_date
                 FROM "${tbl}"
                 WHERE location IS NOT NULL AND TRIM(location) != ''
                 GROUP BY location`
            );
            for (const r of rows) {
                const d = r.max_date ? parseLocalDate(r.max_date) : null;
                const ts = d && !Number.isNaN(d.getTime()) ? d.getTime() : 0;
                recordLoc(r.location, ts);
            }
        }

        return Array.from(byLoc.entries())
            .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
            .map(([loc]) => loc);
    }

    /**
     * Returns a previously succeeded `import_batches` row matching `sha256` if and only if
     * `--skip-unchanged` can safely skip re-importing the file. Never skips a prior energy/water
     * batch that left unlocated (`location IS NULL`) rows or whose location differs from an
     * explicitly requested `options.location`.
     */
    static findSkippablePriorBatch(sha256, options = {}) {
        if (!options.skipUnchangedFiles || options.demo || !sha256) return null;
        const tables = new Set(dbService.getTables());
        if (!tables.has('import_batches')) return null;

        const prior = dbService.query(
            'SELECT id, provider, rows_processed FROM import_batches WHERE sha256 = ? AND errors_count = 0 ORDER BY id DESC LIMIT 1',
            [sha256]
        );
        if (prior.length === 0) return null;

        const expectedSource = options.customMapping
            ? (String(options.customMapping.source || 'custom_csv').trim() || 'custom_csv')
            : (options.provider ? this.resolveProvider(options.provider)?.source : null);
        if (expectedSource && prior[0].provider !== expectedSource) return null;

        const batchId = prior[0].id;
        const explicitLoc = this.normalizeEnergyLocation(options.location || options.customMapping?.defaultLocation);

        if (options.requireEnergyLocation || explicitLoc) {
            for (const tbl of ENERGY_LOCATION_TABLES) {
                if (!tables.has(tbl)) continue;
                const unlocated = dbService.query(
                    `SELECT 1 FROM "${tbl}" WHERE import_batch_id = ? AND (location IS NULL OR TRIM(location) = '') LIMIT 1`,
                    [batchId]
                );
                if (unlocated.length > 0) return null;

                if (explicitLoc) {
                    const diffLoc = dbService.query(
                        `SELECT 1 FROM "${tbl}" WHERE import_batch_id = ? AND IFNULL(location, '') != ? LIMIT 1`,
                        [batchId, explicitLoc]
                    );
                    if (diffLoc.length > 0) return null;
                }
            }
        }

        const explicitLat = options.customMapping?.defaultLat;
        const explicitLng = options.customMapping?.defaultLng;
        if (typeof explicitLat === 'number' && Number.isFinite(explicitLat) &&
            typeof explicitLng === 'number' && Number.isFinite(explicitLng)) {
            for (const tbl of ['dives', 'visits', 'location']) {
                if (!tables.has(tbl)) continue;
                const missingOrDiffCoords = dbService.query(
                    `SELECT 1 FROM "${tbl}" WHERE import_batch_id = ? AND (lat IS NULL OR lng IS NULL OR ABS(lat - ?) > 1e-6 OR ABS(lng - ?) > 1e-6) LIMIT 1`,
                    [batchId, explicitLat, explicitLng]
                );
                if (missingOrDiffCoords.length > 0) return null;
            }
        }

        return prior[0];
    }

    static async import(filename, content, options = {}) {
        await dbService.ensureInitialized();

        const sha256 = options.precomputedSha256 || await computeSha256Hex(options.utf8Bytes || content);
        const skippable = this.findSkippablePriorBatch(sha256, options);
        if (skippable) {
            return {
                success: 0,
                skipped: 1,
                skippedUnchanged: true,
                errors: 0,
                importerSource: skippable.provider || null,
                message: `Skipped unchanged file (${skippable.provider || filename}): ${skippable.rows_processed} rows already imported.`
            };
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

        const skippable = this.findSkippablePriorBatch(sha256, options);
        if (skippable) {
            return {
                success: 0,
                skipped: 1,
                skippedUnchanged: true,
                errors: 0,
                importerSource: skippable.provider || null,
                message: `Skipped unchanged file (${skippable.provider || filename}): ${skippable.rows_processed} rows already imported.`
            };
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

            const seenAcctNames = new Set();
            const accountNames = [];
            const recordAccountName = (rawAcct) => {
                const nm = rawAcct ? String(rawAcct).trim() : '';
                if (nm && !seenAcctNames.has(nm)) {
                    seenAcctNames.add(nm);
                    accountNames.push(nm);
                }
                return nm || null;
            };
            const explicitAccountOverride = options.account ? String(options.account).trim() : '';

            const hasCompanionTransactions = Boolean(itemsByTable['transactions'] && itemsByTable['transactions'].length > 0);
            if (hasCompanionTransactions) {
                const txItems = itemsByTable['transactions'];
                const snapshotMap = new Map();

                for (const tx of txItems) {
                    tx.account = recordAccountName(explicitAccountOverride || tx.account || tx.account_name || tx.account_number || '');
                    delete tx.account_id;
                    delete tx.account_number;
                    delete tx.account_name;
                    delete tx.account_type;
                }

                const isNewestFirst = this._inferTransactionsNewestFirst(txItems);

                for (const tx of txItems) {
                    const isPending = typeof tx.status === 'string' && /^pending$/i.test(tx.status.trim());
                    const rowBalanceCents = tx._balance_cents !== undefined ? tx._balance_cents : tx.balance_cents;
                    if (rowBalanceCents !== null && rowBalanceCents !== undefined && tx.timestamp) {
                        const snapKey = `${tx.account ?? ''}|${tx.timestamp}`;
                        const prior = snapshotMap.get(snapKey);
                        const shouldReplace = !prior
                            || (prior._isPending && !isPending)
                            || (!isNewestFirst && !(!prior._isPending && isPending));
                        if (shouldReplace) {
                            snapshotMap.set(snapKey, {
                                timestamp: tx.timestamp,
                                account: tx.account,
                                balance_cents: rowBalanceCents,
                                currency: tx.currency || 'USD',
                                import_batch_id: batchId,
                                source: tx.source || importerSource,
                                _isPending: isPending
                            });
                        }
                    }
                    delete tx._balance_cents;
                    delete tx.balance_cents;
                }

                if (snapshotMap.size > 0) {
                    if (!itemsByTable['balances']) {
                        itemsByTable['balances'] = [];
                    }
                    for (const snap of snapshotMap.values()) {
                        delete snap._isPending;
                        itemsByTable['balances'].push(snap);
                    }
                }
            }

            if (itemsByTable['balances'] && itemsByTable['balances'].length > 0) {
                for (const snap of itemsByTable['balances']) {
                    snap.account = recordAccountName(explicitAccountOverride || snap.account || snap.account_name || snap.account_number || '');
                    delete snap.account_id;
                    delete snap.account_number;
                    delete snap.account_name;
                    delete snap.account_type;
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

            const { energyLocations, missingLocation } = this._reconcileEnergyLocations(itemsByTable, options, scope);
            if (missingLocation && options.requireEnergyLocation) {
                dbService.query('ROLLBACK');
                return {
                    batchId: null,
                    importerName,
                    importerSource,
                    success: 0,
                    skipped: 0,
                    errors: 1,
                    errorDetails: ['Location is required for energy and water imports.'],
                    reason: 'location_required',
                    message: `Not imported — "${filename}" (${importerName}) requires a property/meter location.`
                };
            }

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
            const placeCatalogPayloads = itemsByTable._place_catalog || null;
            if (placeCatalogPayloads) {
                delete itemsByTable._place_catalog;
            }
            const timelineNotePayloads = itemsByTable._timeline_notes || null;
            if (timelineNotePayloads) {
                delete itemsByTable._timeline_notes;
            }

            let totalCandidateRows = 0;
            for (const [tbl, list] of Object.entries(itemsByTable)) {
                if (list && (tbl !== 'balances' || !hasCompanionTransactions)) {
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

                const isFuzzyIntervalTable = table === 'visits' || table === 'travels';
                const buildSecKey = (row) => {
                    const sSec = Math.floor(Number(row.timestamp) / 1000);
                    const eSec = row.end_timestamp != null ? Math.floor(Number(row.end_timestamp) / 1000) : -1;
                    return `${row.source ?? ''}|${sSec}|${eSec}`;
                };

                // Maps uniqueKey -> { id, note, source, ... }
                const existingMap = new Map();
                const existingBySecondMap = isFuzzyIntervalTable ? new Map() : null;
                const registerSecondEntry = (entry) => {
                    if (!existingBySecondMap) return;
                    const sk = buildSecKey(entry);
                    let bucket = existingBySecondMap.get(sk);
                    if (!bucket) {
                        bucket = [];
                        existingBySecondMap.set(sk, bucket);
                    }
                    bucket.push(entry);
                };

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
                    const padMs = isFuzzyIntervalTable ? 2000 : 0;
                    const existingRecords = await this.findExistingBatch(table, minTime - padMs, maxTime + padMs);
                    for (const r of existingRecords) {
                        const meta = {
                            id: r.id,
                            timestamp: r.timestamp,
                            end_timestamp: r.end_timestamp ?? null,
                            lat: r.lat ?? null,
                            lng: r.lng ?? null,
                            place_id: r.place_id ?? null,
                            name: r.name ?? null,
                            address: r.address ?? null,
                            semantic_type: r.semantic_type ?? null,
                            activity_type: r.activity_type ?? null,
                            grid_import_kwh: r.grid_import_kwh ?? null,
                            grid_export_kwh: r.grid_export_kwh ?? null,
                            cost_usd: r.cost_usd ?? null,
                            note: r.note ?? null,
                            source: r.source ?? null,
                            ecg_afib_result: r.ecg_afib_result ?? null
                        };
                        existingMap.set(this.buildUniqueKey(table, r), meta);
                        if (isFuzzyIntervalTable) {
                            registerSecondEntry(meta);
                        }
                    }
                }

                // Batch-prefetch COMPLEX_KEY_TABLES in [minTime, maxTime] so 50k Spotify/Transaction rows
                // resolve in 1 SQL query instead of 50k individual SELECT queries.
                let complexPrefetch = null;
                if (isComplex) {
                    complexPrefetch = this._prefetchComplexBatch(table, items);
                }

                const incomingMusicKeys = table === 'music' ? new Set() : null;
                if (incomingMusicKeys) {
                    for (const item of items) {
                        incomingMusicKeys.add(`music|${this.buildKey('music', item)}`);
                    }
                }

                // Pre-detect intra-file duplicate keys so we only read last_insert_rowid() when needed.
                const duplicateKeys = new Set();
                const duplicateSecKeys = isFuzzyIntervalTable ? new Set() : null;
                if (!isComplex) {
                    const seenKeys = new Set();
                    const seenSecKeys = isFuzzyIntervalTable ? new Set() : null;
                    for (const item of items) {
                        const uk = this.buildUniqueKey(table, item);
                        if (seenKeys.has(uk)) duplicateKeys.add(uk);
                        else seenKeys.add(uk);
                        if (seenSecKeys) {
                            const sk = buildSecKey(item);
                            if (seenSecKeys.has(sk)) duplicateSecKeys.add(sk);
                            else seenSecKeys.add(sk);
                        }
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
                            let rescuedMusicNotes = null;
                            if (table === 'music' && Array.isArray(data._mergedTimestamps)) {
                                const mergedTimestamps = data._mergedTimestamps;
                                delete data._mergedTimestamps;
                                for (const fragTs of mergedTimestamps) {
                                    if (fragTs === data.timestamp) continue;
                                    const fragProbe = { ...data, timestamp: fragTs };
                                    const fragKey = `music|${this.buildKey('music', fragProbe)}`;
                                    if (incomingMusicKeys && incomingMusicKeys.has(fragKey)) continue;

                                    let fragEntries = complexPrefetch && complexPrefetch.byKey.has(fragKey)
                                        ? complexPrefetch.byKey.get(fragKey)
                                        : null;
                                    if (!fragEntries) {
                                        fragEntries = (complexPrefetch && complexPrefetch.coversAllForRow(fragProbe))
                                            ? []
                                            : this._findExistingAllWithMeta('music', fragProbe, scope);
                                    }
                                    if (fragEntries.length > 0) {
                                        if (!rescuedMusicNotes) rescuedMusicNotes = [];
                                        for (const fe of fragEntries) {
                                            if (fe.note) rescuedMusicNotes.push(fe.note);
                                            scope.run('DELETE FROM music WHERE id = ?', [fe.id]);
                                        }
                                        if (complexPrefetch) {
                                            complexPrefetch.byKey.delete(fragKey);
                                        }
                                        matchTracker.delete(fragKey);
                                    }
                                }
                            } else if (table === 'music' && '_mergedTimestamps' in data) {
                                delete data._mergedTimestamps;
                            }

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

                            if (rescuedMusicNotes && rescuedMusicNotes.length > 0) {
                                const combinedNotes = [];
                                const addNoteParts = (raw) => {
                                    if (!raw) return;
                                    for (const p of String(raw).split('\n')) {
                                        const t = p.trim();
                                        if (t && !combinedNotes.includes(t)) combinedNotes.push(t);
                                    }
                                };
                                if (existingEntry && existingEntry.note) addNoteParts(existingEntry.note);
                                for (const rn of rescuedMusicNotes) addNoteParts(rn);
                                if (data.note) addNoteParts(data.note);
                                if (combinedNotes.length > 0) {
                                    data.note = combinedNotes.join('\n');
                                    if (existingEntry) {
                                        existingEntry.note = null;
                                    }
                                }
                            }

                            if (existingEntry) {
                                await this.update(table, existingEntry.id, data, options, existingEntry, scope);
                                if (table !== 'balances' || !hasCompanionTransactions) successCount++;
                            } else {
                                const needId = tracker.strictUnique && duplicateKeys.has(key);
                                const newId = await this.insert(table, data, scope, {
                                    needRowId: needId,
                                    checkNearbyOtherElectricity: hasOtherElectricitySourceInWindow
                                });
                                if (needId && newId) {
                                    tracker.entries = [{ id: newId, note: data.note ?? null, source: data.source ?? null }];
                                }
                                if (table !== 'balances' || !hasCompanionTransactions) successCount++;
                            }
                        } else {
                            const uniqueKey = this.buildUniqueKey(table, data);
                            existingEntry = existingMap.get(uniqueKey) || null;
                            let isFuzzyMatch = false;

                            if (!existingEntry && existingBySecondMap) {
                                const secBucket = existingBySecondMap.get(buildSecKey(data));
                                if (secBucket) {
                                    if (table === 'visits') {
                                        existingEntry = secBucket.find(cand =>
                                            (cand.place_id && data.place_id && cand.place_id === data.place_id) ||
                                            (cand.lat != null && data.lat != null &&
                                                Math.abs(cand.lat - data.lat) <= 0.002 &&
                                                Math.abs(cand.lng - data.lng) <= 0.002)
                                        ) || null;
                                    } else if (table === 'travels') {
                                        existingEntry = secBucket[0] || null;
                                    }
                                    if (existingEntry) {
                                        isFuzzyMatch = true;
                                    }
                                }
                            }

                            if (existingEntry) {
                                let updateData = data;
                                if (isFuzzyMatch) {
                                    // Preserve existing row's unique-index timestamp/coord columns while merging richer fields
                                    updateData = { ...data };
                                    delete updateData.timestamp;
                                    delete updateData.end_timestamp;
                                    if (table === 'visits') {
                                        delete updateData.lat;
                                        delete updateData.lng;
                                        if (existingEntry.name) delete updateData.name;
                                        if (existingEntry.address) delete updateData.address;
                                        if (existingEntry.place_id) delete updateData.place_id;
                                        if (existingEntry.semantic_type && !/^INFERRED_/i.test(existingEntry.semantic_type)) {
                                            delete updateData.semantic_type;
                                        }
                                    } else if (table === 'travels') {
                                        const canUpgradeAct = (
                                            (!existingEntry.activity_type ||
                                                existingEntry.activity_type === 'IN_VEHICLE' ||
                                                existingEntry.activity_type === 'IN_TRANSIT_VEHICLE') &&
                                            data.activity_type &&
                                            data.activity_type !== existingEntry.activity_type
                                        );
                                        if (canUpgradeAct) {
                                            const targetKey = this.buildUniqueKey('travels', {
                                                ...existingEntry,
                                                activity_type: data.activity_type
                                            });
                                            if (existingMap.has(targetKey)) {
                                                delete updateData.activity_type;
                                            } else {
                                                existingMap.delete(this.buildUniqueKey('travels', existingEntry));
                                                existingEntry.activity_type = data.activity_type;
                                                existingMap.set(targetKey, existingEntry);
                                            }
                                        } else {
                                            delete updateData.activity_type;
                                        }
                                    }
                                }
                                await this.update(table, existingEntry.id, updateData, options, existingEntry, scope);
                                if (table !== 'balances' || !hasCompanionTransactions) successCount++;
                            } else {
                                const needId = duplicateKeys.has(uniqueKey) || Boolean(duplicateSecKeys && duplicateSecKeys.has(buildSecKey(data)));
                                const newId = await this.insert(table, data, scope, {
                                    needRowId: needId,
                                    checkNearbyOtherElectricity: hasOtherElectricitySourceInWindow
                                });
                                if (needId && newId) {
                                    const newMeta = {
                                        id: newId,
                                        timestamp: data.timestamp,
                                        end_timestamp: data.end_timestamp ?? null,
                                        lat: data.lat ?? null,
                                        lng: data.lng ?? null,
                                        place_id: data.place_id ?? null,
                                        name: data.name ?? null,
                                        address: data.address ?? null,
                                        semantic_type: data.semantic_type ?? null,
                                        activity_type: data.activity_type ?? null,
                                        grid_import_kwh: data.grid_import_kwh ?? null,
                                        grid_export_kwh: data.grid_export_kwh ?? null,
                                        cost_usd: data.cost_usd ?? null,
                                        note: data.note ?? null,
                                        source: data.source ?? null,
                                        ecg_afib_result: data.ecg_afib_result ?? null
                                    };
                                    existingMap.set(uniqueKey, newMeta);
                                    if (isFuzzyIntervalTable) {
                                        registerSecondEntry(newMeta);
                                    }
                                }
                                if (table !== 'balances' || !hasCompanionTransactions) successCount++;
                            }
                        }
                    } catch (err) {
                        console.warn('Row import error', err);
                        errorCount++;
                        if (errorDetails.length < MAX_ERROR_DETAILS) {
                            const dateHint = data.date || (typeof data.timestamp === 'number' && !Number.isNaN(data.timestamp)
                                ? new Date(data.timestamp).toISOString().slice(0, 10)
                                : '');
                            const nameHint = data.description || data.product_name || data.spot || data.title || data.food_name || data.track_name || data.account || '';
                            const ctxParts = [table, dateHint, nameHint ? String(nameHint).slice(0, 36) : ''].filter(Boolean);
                            errorDetails.push(`${ctxParts.join(' · ')}: ${err && err.message ? err.message : String(err)}`);
                        }
                    }

                    if (table !== 'balances' || !hasCompanionTransactions) {
                        processedRowCounter++;
                        if (onRowProgress && (processedRowCounter % 5000 === 0 || processedRowCounter === totalCandidateRows)) {
                            onRowProgress(processedRowCounter, totalCandidateRows);
                        }
                        if (yieldEveryRows > 0 && processedRowCounter % yieldEveryRows === 0) {
                            await new Promise(resolve => setTimeout(resolve, 0));
                        }
                    }
                }

                if (table === 'music') {
                    for (const [trackedKey, tracker] of matchTracker.entries()) {
                        if (!trackedKey.startsWith('music|')) continue;
                        if (tracker.next > 0 && tracker.next < tracker.entries.length) {
                            const survivor = tracker.entries[0];
                            const noteParts = [];
                            const addNoteParts = (raw) => {
                                if (!raw) return;
                                for (const p of String(raw).split('\n')) {
                                    const t = p.trim();
                                    if (t && !noteParts.includes(t)) noteParts.push(t);
                                }
                            };
                            addNoteParts(survivor.note);
                            const beforeCount = noteParts.length;
                            for (let idx = tracker.next; idx < tracker.entries.length; idx++) {
                                const extra = tracker.entries[idx];
                                addNoteParts(extra.note);
                                scope.run('DELETE FROM music WHERE id = ?', [extra.id]);
                            }
                            if (noteParts.length > beforeCount) {
                                const mergedNote = noteParts.join('\n');
                                scope.run('UPDATE music SET note = ? WHERE id = ?', [mergedNote, survivor.id]);
                                survivor.note = mergedNote;
                            }
                            tracker.entries.length = tracker.next;
                        }
                    }
                }

                if (table === 'electricity_hourly' && items.some(i => hasSourceToken(i.source, isPgeSourceToken))) {
                    this._suppressOverlappingTeslaDailyGrid(items, scope);
                }
            }

            if (dbService.getTables().includes('visits')) {
                if (placeCatalogPayloads && placeCatalogPayloads.length > 0) {
                    const catalogById = new Map();
                    for (const entry of placeCatalogPayloads) {
                        if (!entry || !entry.place_id) continue;
                        const prev = catalogById.get(entry.place_id) || { name: null, address: null };
                        if (!prev.name && entry.name) prev.name = entry.name;
                        if (!prev.address && entry.address) prev.address = entry.address;
                        catalogById.set(entry.place_id, prev);
                    }
                    if (catalogById.size > 0) {
                        const missingRows = scope.queryAll(
                            "SELECT DISTINCT place_id FROM visits WHERE place_id IS NOT NULL AND (name IS NULL OR name = '' OR address IS NULL OR address = '')"
                        );
                        for (const row of missingRows) {
                            const cat = catalogById.get(row.place_id);
                            if (cat && (cat.name || cat.address)) {
                                scope.run(
                                    `UPDATE visits
                                     SET name = COALESCE(NULLIF(name, ''), ?),
                                         address = COALESCE(NULLIF(address, ''), ?)
                                     WHERE place_id = ?
                                       AND (name IS NULL OR name = '' OR address IS NULL OR address = '')`,
                                    [cat.name || null, cat.address || null, row.place_id]
                                );
                            }
                        }
                    }
                }

                if (itemsByTable['visits'] && itemsByTable['visits'].some(v => !v.name || !v.address)) {
                    scope.run(
                        `UPDATE visits
                         SET name = COALESCE(NULLIF(name, ''), (
                                 SELECT pv2.name FROM visits pv2
                                 WHERE pv2.place_id = visits.place_id AND pv2.name IS NOT NULL AND pv2.name != ''
                                 LIMIT 1
                             )),
                             address = COALESCE(NULLIF(address, ''), (
                                 SELECT pv2.address FROM visits pv2
                                 WHERE pv2.place_id = visits.place_id AND pv2.address IS NOT NULL AND pv2.address != ''
                                 LIMIT 1
                             ))
                         WHERE place_id IS NOT NULL
                           AND (name IS NULL OR name = '' OR address IS NULL OR address = '')
                           AND EXISTS (
                               SELECT 1 FROM visits pv3
                               WHERE pv3.place_id = visits.place_id
                                 AND ((pv3.name IS NOT NULL AND pv3.name != '') OR (pv3.address IS NOT NULL AND pv3.address != ''))
                           )`
                    );

                    if (dbService.getTables().includes('travels') && itemsByTable['visits'].some(v => !v.name)) {
                        const missingVisits = scope.queryAll(
                            `SELECT id, lat, lng FROM visits
                             WHERE (name IS NULL OR name = '')
                               AND (semantic_type IS NULL OR semantic_type NOT IN ('TYPE_HOME', 'INFERRED_HOME', 'TYPE_WORK', 'INFERRED_WORK'))`
                        );
                        if (missingVisits.length > 0) {
                            const stopRows = scope.queryAll(
                                `SELECT start_lat, start_lng, from_stop, end_lat, end_lng, to_stop FROM travels
                                 WHERE (from_stop IS NOT NULL AND from_stop != '')
                                    OR (to_stop IS NOT NULL AND to_stop != '')`
                            );
                            if (stopRows.length > 0) {
                                const stopGrid = new Map();
                                const addStopPin = (lat, lng, stopName) => {
                                    if (!stopName || lat == null || lng == null) return;
                                    const key = `${Math.round(lat * 10000)},${Math.round(lng * 10000)}`;
                                    let bucket = stopGrid.get(key);
                                    if (!bucket) {
                                        bucket = [];
                                        stopGrid.set(key, bucket);
                                    }
                                    bucket.push({ lat, lng, name: stopName });
                                };
                                for (const tr of stopRows) {
                                    addStopPin(tr.end_lat, tr.end_lng, tr.to_stop);
                                    addStopPin(tr.start_lat, tr.start_lng, tr.from_stop);
                                }
                                for (const mv of missingVisits) {
                                    const gx = Math.round(mv.lat * 10000);
                                    const gy = Math.round(mv.lng * 10000);
                                    let matchedName = null;
                                    for (let dx = -1; dx <= 1 && !matchedName; dx++) {
                                        for (let dy = -1; dy <= 1 && !matchedName; dy++) {
                                            const bucket = stopGrid.get(`${gx + dx},${gy + dy}`);
                                            if (!bucket) continue;
                                            for (const pin of bucket) {
                                                if (Math.abs(pin.lat - mv.lat) <= 0.00005 && Math.abs(pin.lng - mv.lng) <= 0.00005) {
                                                    matchedName = pin.name;
                                                    break;
                                                }
                                            }
                                        }
                                    }
                                    if (matchedName) {
                                        scope.run('UPDATE visits SET name = ? WHERE id = ?', [matchedName, mv.id]);
                                    }
                                }
                            }
                        }
                    }
                }
            }

            if (timelineNotePayloads && timelineNotePayloads.length > 0 && dbService.getTables().includes('visits')) {
                for (const mem of timelineNotePayloads) {
                    if (!mem || !mem.note || !Number.isFinite(mem.startTs)) continue;
                    const hitVisits = scope.queryAll(
                        'SELECT id, note FROM visits WHERE timestamp <= ? AND COALESCE(end_timestamp, timestamp) >= ? ORDER BY (COALESCE(end_timestamp, timestamp) - timestamp) DESC LIMIT 1',
                        [mem.endTs ?? mem.startTs, mem.startTs]
                    );
                    if (hitVisits.length > 0) {
                        const cur = hitVisits[0].note || '';
                        if (!cur.includes(mem.note)) {
                            const nextNote = cur ? `${cur}\n${mem.note}` : mem.note;
                            scope.run('UPDATE visits SET note = ? WHERE id = ?', [nextNote, hitVisits[0].id]);
                        }
                    }
                }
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
                if (tbl === 'balances' && hasCompanionTransactions) continue;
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
                energyLocations,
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
            if ((a.account ?? '') !== (b.account ?? '')) continue;
            const aBal = a._balance_cents ?? a.balance_cents;
            const bBal = b._balance_cents ?? b.balance_cents;
            if (aBal == null || bBal == null || !a.amount_cents || !b.amount_cents) continue;
            if (aBal - a.amount_cents === bBal && aBal + a.amount_cents !== bBal) {
                return true;
            }
            if (aBal + a.amount_cents === bBal && aBal - a.amount_cents !== bBal) {
                return false;
            }
        }
        return false;
    }

    static _reconcileEnergyLocations(itemsByTable, options = {}, scope = null) {
        const energyEntries = Object.entries(itemsByTable).filter(
            ([tbl, list]) => ENERGY_LOCATION_TABLES.has(tbl) && Array.isArray(list) && list.length > 0
        );
        if (energyEntries.length === 0) {
            return { energyLocations: [], missingLocation: false };
        }

        const explicitLoc = this.normalizeEnergyLocation(
            options.location || options.customMapping?.defaultLocation
        );
        const hasExplicitOverride = Boolean(this.normalizeEnergyLocation(options.location));

        let existingLocations = null;
        const resolvedFileLocs = new Map();
        const resolveEmbeddedLocation = (loc) => {
            if (resolvedFileLocs.has(loc)) {
                return resolvedFileLocs.get(loc);
            }
            if (existingLocations === null) {
                existingLocations = this.listEnergyLocationsInDb(scope);
            }
            const resolved = this.matchExistingEnergyLocation(loc, existingLocations);
            resolvedFileLocs.set(loc, resolved);
            return resolved;
        };

        const seenLocations = new Set();
        const energyLocations = [];
        let missingLocation = false;
        const resolvedPairs = [];

        for (const [, list] of energyEntries) {
            for (const item of list) {
                const usedDefaultLoc = Boolean(item._fromDefaultLocation);
                const currentLoc = this.normalizeEnergyLocation(item.location);
                let nextLoc = '';
                if (hasExplicitOverride) {
                    nextLoc = explicitLoc;
                } else if (usedDefaultLoc && explicitLoc) {
                    nextLoc = explicitLoc;
                } else if (currentLoc) {
                    const matchedLoc = resolveEmbeddedLocation(currentLoc);
                    if (matchedLoc) {
                        nextLoc = matchedLoc;
                    } else if (explicitLoc) {
                        nextLoc = explicitLoc;
                    }
                } else if (explicitLoc) {
                    nextLoc = explicitLoc;
                }

                if (!nextLoc) {
                    missingLocation = true;
                }
                resolvedPairs.push([item, nextLoc]);
            }
        }

        if (missingLocation && options.requireEnergyLocation) {
            return { energyLocations: [], missingLocation: true };
        }

        for (const [item, nextLoc] of resolvedPairs) {
            if ('_fromDefaultLocation' in item) {
                delete item._fromDefaultLocation;
            }
            if (nextLoc) {
                item.location = nextLoc;
                if (!seenLocations.has(nextLoc)) {
                    seenLocations.add(nextLoc);
                    energyLocations.push(nextLoc);
                }
            } else {
                delete item.location;
            }
        }

        // When importing located energy/water rows for a source, clean up any orphaned unlocated
        // (`location IS NULL`) rows from the same source in the overlapping time/date window so
        // re-importing with a chosen location supersedes prior unlocated imports cleanly.
        if (energyLocations.length > 0) {
            const execRun = (sql, params = []) => scope ? scope.run(sql, params) : dbService.query(sql, params);
            const tables = new Set(dbService.getTables());

            for (const [tbl, list] of energyEntries) {
                if (!tables.has(tbl)) continue;
                const bySource = new Map();
                for (const item of list) {
                    if (!item.location) continue;
                    const src = item.source ?? '';
                    if (tbl === 'electricity_hourly') {
                        const ts = item.timestamp;
                        if (typeof ts !== 'number' || !Number.isFinite(ts)) continue;
                        const span = bySource.get(src);
                        if (!span) bySource.set(src, { min: ts, max: ts });
                        else {
                            if (ts < span.min) span.min = ts;
                            if (ts > span.max) span.max = ts;
                        }
                    } else {
                        const dt = item.date;
                        if (!dt) continue;
                        const span = bySource.get(src);
                        if (!span) bySource.set(src, { min: dt, max: dt });
                        else {
                            if (dt < span.min) span.min = dt;
                            if (dt > span.max) span.max = dt;
                        }
                    }
                }

                for (const [src, span] of bySource.entries()) {
                    if (tbl === 'electricity_hourly') {
                        execRun(
                            `DELETE FROM electricity_hourly
                             WHERE (location IS NULL OR TRIM(location) = '')
                               AND IFNULL(source, '') = ?
                               AND timestamp >= ? AND timestamp <= ?`,
                            [src, span.min, span.max]
                        );
                    } else {
                        execRun(
                            `DELETE FROM "${tbl}"
                             WHERE (location IS NULL OR TRIM(location) = '')
                               AND IFNULL(source, '') = ?
                               AND date >= ? AND date <= ?`,
                            [src, span.min, span.max]
                        );
                    }
                }
            }
        }

        return { energyLocations, missingLocation };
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
            `SELECT id, timestamp, start_timestamp, duration_hours, light_seconds, deep_seconds, rem_seconds, awake_seconds, sleep_stages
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

            let existingStages = null;
            if (sr.sleep_stages) {
                try {
                    const parsed = JSON.parse(sr.sleep_stages);
                    if (Array.isArray(parsed) && parsed.length > 0) {
                        existingStages = parsed;
                    }
                } catch {
                    existingStages = null;
                }
            }

            if (existingStages) {
                const existingErr = computeStageError(existingStages, sr);
                const candidateErr = computeStageError(clipped, sr);
                if (candidateErr >= existingErr) {
                    matchedSleeps++;
                    continue;
                }
            }

            scope.run('UPDATE sleep SET sleep_stages = ? WHERE id = ?', [JSON.stringify(clipped), sr.id]);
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
                    respiratory_rate_bpm, apnea_hypopnea_index, spo2_percent, hrv_rmssd_ms,
                    hr_series, snoring_runs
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

            let changed = false;
            let nextResp = sr.respiratory_rate_bpm;
            let nextAhi = sr.apnea_hypopnea_index;
            let nextSpo2 = sr.spo2_percent;
            let nextHrv = sr.hrv_rmssd_ms;
            let nextAvgHr = sr.average_heart_rate_bpm;
            let nextMinHr = sr.heart_rate_min_bpm;
            let nextMaxHr = sr.heart_rate_max_bpm;
            let nextHrSeries = sr.hr_series ?? null;
            let nextSnoringRuns = sr.snoring_runs ?? null;

            const resp = collectOverlap('respiratory_rate', startSec, endSec);
            if (resp && resp.totalSec >= 600) {
                nextResp = Math.round(resp.mean * 10) / 10;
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
                    nextHrSeries = JSON.stringify(hrSeries);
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
                    nextSnoringRuns = JSON.stringify(runs);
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
                         hr_series = ?,
                         snoring_runs = ?
                     WHERE id = ?`,
                    [
                        nextResp ?? null,
                        nextAhi ?? null,
                        nextSpo2 ?? null,
                        nextHrv ?? null,
                        nextAvgHr ?? null,
                        nextMinHr ?? null,
                        nextMaxHr ?? null,
                        nextHrSeries,
                        nextSnoringRuns,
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
        if (table === 'visits') {
            return `${data.timestamp}|${data.end_timestamp ?? -1}|${data.lat}|${data.lng}|${src}`;
        }
        if (table === 'travels') {
            return `${data.timestamp}|${data.end_timestamp ?? -1}|${data.activity_type ?? ''}|${src}`;
        }
        if (table === 'balances') {
            return `${data.account ?? ''}|${data.timestamp}`;
        }
        return `${data.timestamp}|${src}`;
    }

    static isStrictUniqueComplexRow(table, data) {
        if (table === 'transactions') return Boolean(data.transaction_id);
        if (table === 'orders') return Boolean(data.item_id);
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
                'SELECT id, timestamp, location, grid_import_kwh, grid_export_kwh, cost_usd, source, note FROM electricity_hourly WHERE timestamp >= ? AND timestamp <= ?',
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
        if (table === 'visits') {
            return dbService.query(
                'SELECT id, timestamp, end_timestamp, lat, lng, place_id, name, address, semantic_type, source, note FROM visits WHERE timestamp >= ? AND timestamp <= ?',
                [minTime, maxTime]
            );
        }
        if (table === 'travels') {
            return dbService.query(
                'SELECT id, timestamp, end_timestamp, activity_type, source, note FROM travels WHERE timestamp >= ? AND timestamp <= ?',
                [minTime, maxTime]
            );
        }
        if (table === 'balances') {
            return dbService.query(
                'SELECT id, timestamp, account, source, note FROM balances WHERE timestamp >= ? AND timestamp <= ?',
                [minTime, maxTime]
            );
        }
        if (table === 'heart') {
            return dbService.query(
                'SELECT id, timestamp, ecg_afib_result, source, note FROM heart WHERE timestamp >= ? AND timestamp <= ?',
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
        let minTime = Infinity;
        let maxTime = -Infinity;
        for (const item of items) {
            const t = item.timestamp;
            if (t !== null && t !== undefined) {
                if (t < minTime) minTime = t;
                if (t > maxTime) maxTime = t;
            }
            if (Array.isArray(item._mergedTimestamps)) {
                for (const mt of item._mergedTimestamps) {
                    if (mt !== null && mt !== undefined) {
                        if (mt < minTime) minTime = mt;
                        if (mt > maxTime) maxTime = mt;
                    }
                }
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
            selectCols = 'id, timestamp, account, transaction_id, description, amount_cents, source, note';
        } else if (table === 'orders') {
            selectCols = 'id, timestamp, order_id, item_id, asin, product_name, quantity, total_amount_cents, source, note';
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
                if (table === 'orders' && !data.item_id) return true;
                if (table === 'dives' && (data.dive_number === null || data.dive_number === undefined)) return true;
                if (table === 'posts' && !data.post_id) return true;
                return false;
            }
        };
    }

    static buildKey(table, data) {
        const src = data.source ?? '';
        if (table === 'transactions') {
            if (data.transaction_id) {
                return `txid|${data.account ?? ''}|${data.transaction_id}|${src}`;
            }
            return `pos|${data.account ?? ''}|${data.timestamp}|${data.description ?? ''}|${data.amount_cents}|${src}`;
        } else if (table === 'orders') {
            if (data.item_id) {
                return `itemid|${data.item_id}|${src}`;
            }
            return `pos|${data.order_id ?? ''}|${data.timestamp}|${data.asin ?? ''}|${data.product_name ?? ''}|${data.quantity ?? 1}|${data.total_amount_cents ?? 0}|${src}`;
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
        if (table === 'transactions') {
            if (data.transaction_id) {
                result = execQuery(
                    "SELECT id, note, source FROM transactions WHERE IFNULL(account, '') = ? AND transaction_id = ? AND IFNULL(source, '') = ? ORDER BY id",
                    [data.account ?? '', data.transaction_id, src]
                );
            } else {
                result = execQuery(
                    "SELECT id, note, source FROM transactions WHERE IFNULL(account, '') = ? AND timestamp = ? AND description IS ? AND amount_cents = ? AND IFNULL(source, '') = ? ORDER BY id",
                    [data.account ?? '', data.timestamp, data.description ?? null, data.amount_cents, src]
                );
            }
        } else if (table === 'orders') {
            if (data.item_id) {
                result = execQuery(
                    "SELECT id, note, source FROM orders WHERE item_id = ? AND IFNULL(source, '') = ? ORDER BY id",
                    [data.item_id, src]
                );
            } else {
                result = execQuery(
                    "SELECT id, note, source FROM orders WHERE IFNULL(order_id, '') = ? AND timestamp = ? AND IFNULL(asin, '') = ? AND product_name IS ? AND COALESCE(quantity, 1) = ? AND COALESCE(total_amount_cents, 0) = ? AND IFNULL(source, '') = ? ORDER BY id",
                    [
                        data.order_id ?? '',
                        data.timestamp,
                        data.asin ?? '',
                        data.product_name ?? null,
                        data.quantity ?? 1,
                        data.total_amount_cents ?? 0,
                        src
                    ]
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
        if (table === 'visits') {
            const res = dbService.query(
                "SELECT id FROM visits WHERE timestamp = ? AND IFNULL(end_timestamp, -1) = ? AND lat = ? AND lng = ? AND IFNULL(source, '') = ?",
                [data.timestamp, data.end_timestamp ?? -1, data.lat, data.lng, src]
            );
            return res.length > 0 ? res[0].id : null;
        }
        if (table === 'travels') {
            const res = dbService.query(
                "SELECT id FROM travels WHERE timestamp = ? AND IFNULL(end_timestamp, -1) = ? AND IFNULL(activity_type, '') = ? AND IFNULL(source, '') = ?",
                [data.timestamp, data.end_timestamp ?? -1, data.activity_type ?? '', src]
            );
            return res.length > 0 ? res[0].id : null;
        }
        if (table === 'balances') {
            const res = dbService.query(
                "SELECT id FROM balances WHERE IFNULL(account, '') = ? AND timestamp = ?",
                [data.account ?? '', data.timestamp]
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

    static _suppressOverlappingTeslaDailyGrid(items, scope) {
        let minTs = Infinity;
        let maxTs = -Infinity;
        for (const item of items) {
            if (!hasSourceToken(item.source, isPgeSourceToken)) continue;
            const ts = item.timestamp;
            if (typeof ts === 'number' && Number.isFinite(ts)) {
                if (ts < minTs) minTs = ts;
                if (ts > maxTs) maxTs = ts;
            }
        }
        if (minTs === Infinity) return;

        // Clear 24-hour grid totals on any pre-existing isolated Tesla daily-aggregate rows whose
        // timestamp PG&E did not hit directly (e.g. DST shifts or partial-day PG&E exports), while
        // preserving genuine hourly Tesla rows (which have adjacent Tesla rows within ±18h).
        const candidates = scope.queryAll(
            `SELECT id, timestamp, IFNULL(location, '') AS loc, source
             FROM electricity_hourly
             WHERE timestamp >= ? AND timestamp <= ?
               AND (grid_import_kwh IS NOT NULL OR grid_export_kwh IS NOT NULL)
               AND LOWER(IFNULL(source, '')) LIKE '%tesla%'
               AND LOWER(IFNULL(source, '')) NOT LIKE '%pge%'
               AND LOWER(IFNULL(source, '')) NOT LIKE '%pg&e%'`,
            [minTs - 12 * 3600000, maxTs + 12 * 3600000]
        );

        for (const cand of candidates) {
            if (!hasSourceToken(cand.source, isTeslaSourceToken) || hasSourceToken(cand.source, isPgeSourceToken)) {
                continue;
            }
            const nearbyTesla = scope.queryAll(
                `SELECT source FROM electricity_hourly
                 WHERE timestamp >= ? AND timestamp <= ?
                   AND timestamp != ?
                   AND IFNULL(location, '') = ?
                   AND LOWER(IFNULL(source, '')) LIKE '%tesla%'`,
                [cand.timestamp - 18 * 3600000, cand.timestamp + 18 * 3600000, cand.timestamp, cand.loc]
            );
            if (nearbyTesla.some(r => hasSourceToken(r.source, isTeslaSourceToken))) {
                continue;
            }

            const nearbyPge = scope.queryAll(
                `SELECT source FROM electricity_hourly
                 WHERE timestamp >= ? AND timestamp <= ?
                   AND IFNULL(location, '') = ?
                   AND (LOWER(IFNULL(source, '')) LIKE '%pge%' OR LOWER(IFNULL(source, '')) LIKE '%pg&e%')`,
                [cand.timestamp - 12 * 3600000, cand.timestamp + 12 * 3600000, cand.loc]
            );
            if (nearbyPge.some(r => hasSourceToken(r.source, isPgeSourceToken))) {
                scope.run(
                    'UPDATE electricity_hourly SET grid_import_kwh = NULL, grid_export_kwh = NULL WHERE id = ?',
                    [cand.id]
                );
            }
        }
    }

    static async update(table, id, data, options = {}, existingMeta = null, scope = null) {
        let existing = existingMeta;
        if (!existing) {
            const cols = table === 'electricity_hourly'
                ? 'note, source, grid_import_kwh, grid_export_kwh, cost_usd'
                : 'note, source';
            const existingRows = scope
                ? scope.queryAll(`SELECT ${cols} FROM "${table}" WHERE id = ?`, [id])
                : dbService.query(`SELECT ${cols} FROM "${table}" WHERE id = ?`, [id]);
            existing = existingRows.length > 0 ? existingRows[0] : null;
        }

        const payload = { ...data };

        // Preserve original import_batch_id on pre-existing rows so rolling back a later
        // overlapping batch only removes rows newly introduced by that later batch.
        delete payload.import_batch_id;

        if (!options.demo && existing && existing.note !== null && existing.note !== '') {
            delete payload.note;
        }

        if (
            existing &&
            table === 'heart' &&
            payload.ecg_afib_result === 'Recorded' &&
            existing.ecg_afib_result &&
            existing.ecg_afib_result !== 'Recorded'
        ) {
            delete payload.ecg_afib_result;
        }

        if (table === 'electricity_hourly' && existing && existing.source && payload.source) {
            const existingSources = parseSourceTokens(existing.source);
            const incomingSources = parseSourceTokens(payload.source);

            const existingHasPge = existingSources.some(isPgeSourceToken);
            const incomingHasPge = incomingSources.some(isPgeSourceToken);
            const existingHasTesla = existingSources.some(isTeslaSourceToken);
            const incomingHasTesla = incomingSources.some(isTeslaSourceToken);

            // PG&E utility-metered readings always take priority over Tesla behind-the-meter readings,
            // regardless of import order or whether the Tesla export is hourly, sub-hourly, or daily.
            if (existingHasPge && incomingHasTesla && !incomingHasPge) {
                if (
                    existing.grid_import_kwh === undefined ||
                    existing.grid_import_kwh !== null ||
                    existing.grid_export_kwh !== null
                ) {
                    delete payload.grid_import_kwh;
                    delete payload.grid_export_kwh;
                }
                if (existing.cost_usd !== null && existing.cost_usd !== undefined) {
                    delete payload.cost_usd;
                }
                if (existing.note !== null && existing.note !== undefined && existing.note !== '') {
                    delete payload.note;
                }
            } else if (incomingHasPge && existingHasTesla && !existingHasPge) {
                const incomingHasGrid =
                    (payload.grid_import_kwh !== null && payload.grid_import_kwh !== undefined) ||
                    (payload.grid_export_kwh !== null && payload.grid_export_kwh !== undefined);
                if (incomingHasGrid) {
                    if (payload.grid_import_kwh === null || payload.grid_import_kwh === undefined) {
                        payload.grid_import_kwh = 0;
                    }
                    if (payload.grid_export_kwh === null || payload.grid_export_kwh === undefined) {
                        payload.grid_export_kwh = 0;
                    }
                }
            }

            // Prevent a 24-hour daily summary row (e.g. Tesla year export or daily custom CSV)
            // from overwriting a single hour's utility-metered grid_import_kwh / grid_export_kwh.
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
                if (payload.ecg_afib_result !== undefined) existing.ecg_afib_result = payload.ecg_afib_result;
                if (payload.grid_import_kwh !== undefined) existing.grid_import_kwh = payload.grid_import_kwh;
                if (payload.grid_export_kwh !== undefined) existing.grid_export_kwh = payload.grid_export_kwh;
                if (payload.cost_usd !== undefined) existing.cost_usd = payload.cost_usd;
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
            let gridImport = data.grid_import_kwh ?? null;
            let gridExport = data.grid_export_kwh ?? null;
            if (data._isDailyAggregate && checkNearbyOtherElectricity && ((gridImport ?? 0) !== 0 || (gridExport ?? 0) !== 0)) {
                const isTesla = hasSourceToken(data.source, isTeslaSourceToken);
                const nearbyOther = execQuery(
                    "SELECT source FROM electricity_hourly WHERE timestamp >= ? AND timestamp <= ? AND IFNULL(location, '') = ? AND IFNULL(source, '') != '' AND IFNULL(source, '') != ?",
                    [data.timestamp - 12 * 3600000, data.timestamp + 12 * 3600000, data.location ?? '', data.source || '']
                );
                const hasNearbyPge = isTesla && nearbyOther.some(r => hasSourceToken(r.source, isPgeSourceToken));
                if (hasNearbyPge || nearbyOther.length > 1) {
                    gridImport = null;
                    gridExport = null;
                }
            }
            execRun(
                'INSERT INTO electricity_hourly (timestamp, location, grid_import_kwh, grid_export_kwh, solar_kwh, home_consumption_kwh, vehicle_kwh, battery_kwh, cost_usd, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [
                    data.timestamp,
                    data.location || null,
                    gridImport,
                    gridExport,
                    data.solar_kwh ?? null,
                    data.home_consumption_kwh ?? null,
                    data.vehicle_kwh ?? null,
                    data.battery_kwh ?? null,
                    data.cost_usd ?? null,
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
        } else if (table === 'balances') {
            execRun(
                'INSERT INTO balances (timestamp, account, balance_cents, currency, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?)',
                [data.timestamp, data.account || null, data.balance_cents, data.currency || 'USD', batchId, data.source, data.note || null]
            );
        } else if (table === 'transactions') {
            execRun(
                'INSERT INTO transactions (timestamp, account, amount_cents, currency, description, category, status, transaction_id, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [
                    data.timestamp,
                    data.account || null,
                    data.amount_cents,
                    data.currency || 'USD',
                    data.description,
                    data.category || null,
                    data.status || null,
                    data.transaction_id || null,
                    batchId,
                    data.source,
                    data.note || null
                ]
            );
        } else if (table === 'orders') {
            execRun(
                'INSERT INTO orders (timestamp, ship_timestamp, order_id, item_id, product_name, asin, category, quantity, unit_price_cents, tax_cents, shipping_cents, discount_cents, total_amount_cents, currency, website, condition, order_type, status, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [
                    data.timestamp,
                    data.ship_timestamp ?? null,
                    data.order_id || null,
                    data.item_id || null,
                    data.product_name,
                    data.asin || null,
                    data.category || null,
                    data.quantity ?? 1,
                    data.unit_price_cents ?? null,
                    data.tax_cents ?? null,
                    data.shipping_cents ?? null,
                    data.discount_cents ?? null,
                    data.total_amount_cents ?? 0,
                    data.currency || 'USD',
                    data.website || null,
                    data.condition || null,
                    data.order_type || 'retail',
                    data.status || null,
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
                'INSERT INTO weight (timestamp, weight_kg, fat_mass_kg, bone_mass_kg, muscle_mass_kg, hydration_kg, visceral_fat_index, bmr_kcal, metabolic_age_years, fat_free_mass_kg, extracellular_water_kg, intracellular_water_kg, nerve_health_score, fat_mass_torso_kg, fat_mass_left_arm_kg, fat_mass_right_arm_kg, fat_mass_left_leg_kg, fat_mass_right_leg_kg, muscle_mass_torso_kg, muscle_mass_left_arm_kg, muscle_mass_right_arm_kg, muscle_mass_left_leg_kg, muscle_mass_right_leg_kg, fat_free_mass_torso_kg, fat_free_mass_left_arm_kg, fat_free_mass_right_arm_kg, fat_free_mass_left_leg_kg, fat_free_mass_right_leg_kg, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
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
                    data.fat_mass_torso_kg ?? null,
                    data.fat_mass_left_arm_kg ?? null,
                    data.fat_mass_right_arm_kg ?? null,
                    data.fat_mass_left_leg_kg ?? null,
                    data.fat_mass_right_leg_kg ?? null,
                    data.muscle_mass_torso_kg ?? null,
                    data.muscle_mass_left_arm_kg ?? null,
                    data.muscle_mass_right_arm_kg ?? null,
                    data.muscle_mass_left_leg_kg ?? null,
                    data.muscle_mass_right_leg_kg ?? null,
                    data.fat_free_mass_torso_kg ?? null,
                    data.fat_free_mass_left_arm_kg ?? null,
                    data.fat_free_mass_right_arm_kg ?? null,
                    data.fat_free_mass_left_leg_kg ?? null,
                    data.fat_free_mass_right_leg_kg ?? null,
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
                'INSERT INTO body_temperature (timestamp, temperature_c, temperature_min_c, temperature_max_c, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?)',
                [
                    data.timestamp,
                    data.temperature_c ?? null,
                    data.temperature_min_c ?? null,
                    data.temperature_max_c ?? null,
                    batchId,
                    data.source,
                    data.note || null
                ]
            );
        } else if (table === 'sleep') {
            execRun(
                'INSERT INTO sleep (timestamp, start_timestamp, duration_hours, light_seconds, deep_seconds, rem_seconds, awake_seconds, wake_up_seconds, duration_to_sleep_seconds, duration_to_wake_up_seconds, snoring_seconds, snoring_episodes, average_heart_rate_bpm, heart_rate_min_bpm, heart_rate_max_bpm, respiratory_rate_bpm, apnea_hypopnea_index, spo2_percent, hrv_rmssd_ms, tz_offset_minutes, sleep_stages, hr_series, snoring_runs, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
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
                    data.sleep_stages || null,
                    data.hr_series || null,
                    data.snoring_runs || null,
                    batchId,
                    data.source,
                    data.note || null
                ]
            );
        } else if (table === 'heart') {
            execRun(
                'INSERT INTO heart (timestamp, systolic_mmhg, diastolic_mmhg, heart_rate_bpm, hr_min_bpm, hr_max_bpm, hr_resting_bpm, hrv_rmssd_ms, hrv_sdnn_ms, spo2_percent, pwv_meters_per_second, vascular_age_years, ecg_afib_result, ecg_afib_code, ecg_leads, ecg_frequency_hz, ecg_duration_seconds, ecg_wear_position, ecg_pr_ms, ecg_qrs_ms, ecg_qt_ms, ecg_qtc_ms, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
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
                    data.ecg_afib_code ?? null,
                    data.ecg_leads || null,
                    data.ecg_frequency_hz ?? null,
                    data.ecg_duration_seconds ?? null,
                    data.ecg_wear_position || null,
                    data.ecg_pr_ms ?? null,
                    data.ecg_qrs_ms ?? null,
                    data.ecg_qt_ms ?? null,
                    data.ecg_qtc_ms ?? null,
                    batchId,
                    data.source,
                    data.note || null
                ]
            );
        } else if (table === 'location') {
            execRun(
                'INSERT INTO location (timestamp, lat, lng, altitude_meters, accuracy_meters, speed_meters_per_second, activity_type, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [
                    data.timestamp,
                    data.lat,
                    data.lng,
                    data.altitude_meters ?? null,
                    data.accuracy_meters ?? null,
                    data.speed_meters_per_second ?? null,
                    data.activity_type || null,
                    batchId,
                    data.source,
                    data.note || null
                ]
            );
        } else if (table === 'visits') {
            execRun(
                'INSERT INTO visits (timestamp, end_timestamp, lat, lng, place_id, name, address, semantic_type, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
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
        } else if (table === 'travels') {
            execRun(
                'INSERT INTO travels (timestamp, end_timestamp, activity_type, distance_meters, start_lat, start_lng, end_lat, end_lng, transit_line, from_stop, to_stop, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [
                    data.timestamp,
                    data.end_timestamp ?? null,
                    data.activity_type || null,
                    data.distance_meters ?? null,
                    data.start_lat ?? null,
                    data.start_lng ?? null,
                    data.end_lat ?? null,
                    data.end_lng ?? null,
                    data.transit_line || null,
                    data.from_stop || null,
                    data.to_stop || null,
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
                'INSERT INTO activities (timestamp, end_timestamp, type, calories_kcal, distance_meters, steps, elevation_meters, hr_average_bpm, vo2_max, training_load, tz_offset_minutes, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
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
                'INSERT INTO dives (timestamp, dive_number, spot, city, region, country, lat, lng, max_depth_meters, duration_minutes, bottom_temp_c, surface_temp_c, dive_type, center, divers, total_divers, tz_offset_minutes, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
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
        } else if ((table === 'location' || table === 'visits') && day === 20 && month === 5) {
            data.note = "Had a great lunch meeting here.";
        } else if (table === 'nutrition_servings' && data.food_name && data.food_name.toLowerCase().includes('coffee') && day === 7) {
            data.note = "Extra strong espresso shot today.";
        } else if (table === 'dives' && day === 18 && month === 7) {
            data.note = "Amazing dive! Saw a turtle and several reef sharks.";
        } else if (table === 'orders' && day === 14 && month === 5) {
            data.note = "Gear for the summer diving trip.";
        }
    }
}
