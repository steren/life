import { dbService } from '../db.js';
import {
    dayStartTs,
    formatLocalDate,
    localNoonTs,
    parseLocalDate,
    shiftLocalDays,
    toDayKey
} from '../utils/day-range.js';
import { expandRecurringEvent } from '../utils/rrule.js';
import { estimateOffsetMinutesFromCoords, resolveOffsetMinutesFromTzid } from '../utils/timezone.js';

const METADATA_TABLES = new Set(['import_batches']);

export function getTables() {
    return dbService.getTables();
}

export function executeQuery(query, params = []) {
    return dbService.query(query, params);
}

export function exportDatabase() {
    return dbService.export();
}

export async function saveDatabase() {
    return dbService.saveToDisk();
}

export function hasFileHandle() {
    return !!dbService.fileHandle;
}

export function optimizeDatabase() {
    dbService.optimize();
}

// --- Manual entry, editing & batch rollback ---

export function getTableColumns(tableName) {
    return dbService.getTableColumns(tableName);
}

function tableHasColumn(tableName, colName) {
    return getTableColumns(tableName).some(c => c.name === colName);
}

export function insertRecord(tableName, data) {
    const validColumns = new Set(getTableColumns(tableName).map(c => c.name));
    if (validColumns.size === 0) throw new Error(`Unknown table: ${tableName}`);

    const columns = Object.keys(data);
    for (const col of columns) {
        if (!validColumns.has(col)) throw new Error(`Unknown column: ${col}`);
    }
    if (columns.length === 0) throw new Error('No values to insert');

    const placeholders = columns.map(() => '?').join(', ');
    dbService.query(
        `INSERT INTO "${tableName}" (${columns.map(c => `"${c}"`).join(', ')}) VALUES (${placeholders})`,
        columns.map(c => data[c])
    );
}

export function updateRecord(tableName, id, data) {
    const validColumns = new Set(getTableColumns(tableName).map(c => c.name));
    if (validColumns.size === 0) throw new Error(`Unknown table: ${tableName}`);
    if (id === undefined || id === null) throw new Error('Missing row id');

    const columns = Object.keys(data).filter(col => col !== 'id');
    for (const col of columns) {
        if (!validColumns.has(col)) throw new Error(`Unknown column: ${col}`);
    }
    if (columns.length === 0) throw new Error('No values to update');

    const setClause = columns.map(c => `"${c}" = ?`).join(', ');
    dbService.query(
        `UPDATE "${tableName}" SET ${setClause} WHERE id = ?`,
        [...columns.map(c => data[c]), id]
    );
}

export function deleteRecord(tableName, id) {
    const validColumns = getTableColumns(tableName);
    if (validColumns.length === 0) throw new Error(`Unknown table: ${tableName}`);
    if (id === undefined || id === null) throw new Error('Missing row id');
    dbService.query(`DELETE FROM "${tableName}" WHERE id = ?`, [id]);
}

/**
 * Atomically deletes every row introduced by `batchId` across all data tables
 * and removes the corresponding `import_batches` entry.
 */
export function rollbackImportBatch(batchId) {
    const tables = getTables();
    if (!tables.includes('import_batches')) {
        throw new Error('import_batches table does not exist');
    }
    const batchRows = dbService.query('SELECT * FROM import_batches WHERE id = ?', [batchId]);
    if (batchRows.length === 0) {
        throw new Error(`Import batch #${batchId} not found`);
    }

    let deletedRows = 0;
    dbService.query('BEGIN TRANSACTION');
    try {
        // Delete child finance tables before accounts so ON DELETE CASCADE / FK order is clean
        const orderedTables = [
            ...tables.filter(t => t !== 'import_batches' && t !== 'accounts'),
            ...(tables.includes('accounts') ? ['accounts'] : [])
        ];

        for (const table of orderedTables) {
            if (!tableHasColumn(table, 'import_batch_id')) continue;
            const countRes = dbService.query(
                `SELECT COUNT(*) AS count FROM "${table}" WHERE import_batch_id = ?`,
                [batchId]
            );
            const count = countRes.length > 0 ? countRes[0].count : 0;
            if (count > 0) {
                dbService.query(`DELETE FROM "${table}" WHERE import_batch_id = ?`, [batchId]);
                deletedRows += count;
            }
        }

        // Refresh remaining account balances from surviving snapshots
        if (tables.includes('accounts') && tables.includes('account_balances')) {
            const accounts = dbService.query('SELECT id FROM accounts');
            for (const acc of accounts) {
                const snap = dbService.query(
                    'SELECT balance_cents FROM account_balances WHERE account_id = ? ORDER BY timestamp DESC, id DESC LIMIT 1',
                    [acc.id]
                );
                if (snap.length > 0 && snap[0].balance_cents !== null) {
                    dbService.query('UPDATE accounts SET balance_cents = ? WHERE id = ?', [snap[0].balance_cents, acc.id]);
                }
            }
        }

        dbService.query('DELETE FROM import_batches WHERE id = ?', [batchId]);
        dbService.query('COMMIT');
    } catch (err) {
        dbService.query('ROLLBACK');
        throw err;
    }

    return { batchId, deletedRows, filename: batchRows[0].filename };
}

// --- Raw data explorer ---

const DATE_COLUMNS = ['timestamp', 'date', 'time', 'time_watched', 'created_at', 'datetime'];

export function getTablePage(tableName, { startDate, endDate, page = 1, pageSize = 100 } = {}) {
    const columnNames = getTableColumns(tableName).map(c => c.name);
    const dateColumn = DATE_COLUMNS.find(col => columnNames.includes(col)) || null;

    if (columnNames.length === 0) {
        return { rows: [], dateColumn: null, totalRows: 0, page: 1, pageCount: 1, offset: 0 };
    }

    let where = '';
    const params = [];
    if (dateColumn && startDate && endDate) {
        where = ` WHERE "${dateColumn}" >= ? AND "${dateColumn}" <= ?`;
        if (dateColumn === 'date') {
            params.push(startDate, endDate);
        } else {
            params.push(new Date(startDate + 'T00:00:00').getTime());
            params.push(new Date(endDate + 'T23:59:59.999').getTime());
        }
    }

    const countRows = dbService.query(`SELECT COUNT(*) AS count FROM "${tableName}"${where}`, params);
    const totalRows = countRows.length > 0 ? countRows[0].count : 0;

    const pageCount = Math.max(1, Math.ceil(totalRows / pageSize));
    const currentPage = Math.min(Math.max(1, page), pageCount);
    const offset = (currentPage - 1) * pageSize;

    let query = `SELECT * FROM "${tableName}"${where}`;
    if (dateColumn) query += ` ORDER BY "${dateColumn}" DESC`;
    query += ` LIMIT ? OFFSET ?`;

    const rows = dbService.query(query, [...params, pageSize, offset]);

    return { rows, dateColumn, totalRows, page: currentPage, pageCount, offset };
}

// --- Finance ---

export function getAccounts() {
    return dbService.query('SELECT * FROM accounts');
}

export function getAccountBalances({ accountId, startDate, endDate } = {}) {
    const tables = getTables();
    if (!tables.includes('account_balances')) return [];

    let query = 'SELECT * FROM account_balances';
    const params = [];
    const conditions = [];

    if (accountId) {
        conditions.push('account_id = ?');
        params.push(accountId);
    }

    if (startDate && endDate) {
        conditions.push('timestamp >= ? AND timestamp <= ?');
        params.push(new Date(startDate + 'T00:00:00').getTime());
        params.push(new Date(endDate + 'T23:59:59.999').getTime());
    }

    if (conditions.length > 0) {
        query += ' WHERE ' + conditions.join(' AND ');
    }

    query += ' ORDER BY timestamp ASC';
    return dbService.query(query, params);
}

/**
 * Returns the latest carry-forward balance snapshot per account prior to `startTs`
 * combined with all snapshots inside `[startTs, endTs]`, ordered ascending by timestamp.
 * Avoids scanning decades of pre-range balance rows when rendering a bounded Finance chart.
 */
export function getAccountBalancesWindow({ accountId, startTs, endTs } = {}) {
    const tables = getTables();
    if (!tables.includes('account_balances')) return [];

    if (startTs == null || endTs == null) {
        return getAccountBalances({ accountId });
    }

    const acctFilter = accountId ? ' AND account_id = ?' : '';
    const priorParams = accountId ? [startTs, accountId] : [startTs];
    const priorRows = dbService.query(
        `SELECT ab.*
         FROM account_balances ab
         JOIN (
             SELECT account_id, MAX(timestamp) AS max_ts
             FROM account_balances
             WHERE timestamp < ?${acctFilter}
             GROUP BY account_id
         ) latest ON ab.account_id = latest.account_id AND ab.timestamp = latest.max_ts
         ORDER BY ab.timestamp ASC, ab.id ASC`,
        priorParams
    );

    const rangeParams = accountId ? [startTs, endTs, accountId] : [startTs, endTs];
    const rangeRows = dbService.query(
        `SELECT * FROM account_balances
         WHERE timestamp >= ? AND timestamp <= ?${acctFilter}
         ORDER BY timestamp ASC, id ASC`,
        rangeParams
    );

    return priorRows.length > 0 ? [...priorRows, ...rangeRows] : rangeRows;
}

export function getTransactions({ accountId, startDate, endDate, limit = 50 } = {}) {
    const { rows } = getTransactionsPage({
        accountId,
        startDate,
        endDate,
        page: 1,
        pageSize: limit || 1000000
    });
    return rows;
}

export function getTransactionsPage({ accountId, startDate, endDate, page = 1, pageSize = 50 } = {}) {
    const tables = getTables();
    if (!tables.includes('transactions')) {
        return { rows: [], totalRows: 0, page: 1, pageCount: 1, offset: 0 };
    }

    const params = [];
    const conditions = [];

    if (accountId) {
        conditions.push('account_id = ?');
        params.push(accountId);
    }

    if (startDate && endDate) {
        conditions.push('timestamp >= ? AND timestamp <= ?');
        params.push(new Date(startDate + 'T00:00:00').getTime());
        params.push(new Date(endDate + 'T23:59:59.999').getTime());
    }

    const where = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
    const countRows = dbService.query(`SELECT COUNT(*) AS count FROM transactions${where}`, params);
    const totalRows = countRows.length > 0 ? countRows[0].count : 0;

    const pageCount = Math.max(1, Math.ceil(totalRows / pageSize));
    const currentPage = Math.min(Math.max(1, page), pageCount);
    const offset = (currentPage - 1) * pageSize;

    const rows = dbService.query(
        `SELECT * FROM transactions${where} ORDER BY timestamp DESC, id DESC LIMIT ? OFFSET ?`,
        [...params, pageSize, offset]
    );

    return { rows, totalRows, page: currentPage, pageCount, offset };
}

// --- Energy ---

export function getEnergyOldestDate() {
    const tables = getTables();
    const minDates = [];

    if (tables.includes('electricity_hourly')) {
        const res = dbService.query('SELECT MIN(timestamp) AS min_time FROM electricity_hourly');
        if (res.length > 0 && res[0].min_time) {
            minDates.push(formatLocalDate(res[0].min_time));
        }
    }

    for (const tbl of ['gas_daily', 'water_daily']) {
        if (tables.includes(tbl)) {
            const res = dbService.query(`SELECT MIN(date) AS min_date FROM "${tbl}"`);
            if (res.length > 0 && res[0].min_date) {
                minDates.push(res[0].min_date);
            }
        }
    }

    const valid = minDates.filter(Boolean).sort();
    if (valid.length === 0) return formatLocalDate(new Date());
    return valid[0];
}

/**
 * Projects only the columns needed by Energy charts and computes `net_grid_kwh`
 * directly in SQLite so multi-year `electricity_hourly` slices never allocate
 * duplicate 80k-object arrays in JS.
 */
export function getElectricitySeries(startDate, endDate) {
    const tables = getTables();
    if (!tables.includes('electricity_hourly')) return [];

    let query = `SELECT timestamp,
                        solar_kwh,
                        home_consumption_kwh,
                        (COALESCE(grid_import_kwh, 0) - COALESCE(grid_export_kwh, 0)) AS net_grid_kwh,
                        cost_usd,
                        note
                 FROM electricity_hourly`;
    const params = [];
    if (startDate && endDate) {
        query += ' WHERE timestamp >= ? AND timestamp <= ?';
        params.push(
            new Date(startDate + 'T00:00:00').getTime(),
            new Date(endDate + 'T23:59:59.999').getTime()
        );
    }
    query += ' ORDER BY timestamp ASC';
    return dbService.query(query, params);
}

export function getTimeSeriesData(tableName, startDate, endDate, orderBy = 'ASC') {
    const tables = getTables();
    if (!tables.includes(tableName)) return [];

    if (tableHasColumn(tableName, 'date') && !tableHasColumn(tableName, 'timestamp')) {
        let query = `SELECT * FROM "${tableName}"`;
        const params = [];
        if (startDate && endDate) {
            query += ' WHERE date >= ? AND date <= ?';
            params.push(startDate, endDate);
        }
        query += ` ORDER BY date ${orderBy}`;
        return dbService.query(query, params).map(row => ({
            ...row,
            timestamp: parseLocalDate(row.date).getTime()
        }));
    }

    let startTs = null;
    let endTs = null;
    if (startDate && endDate) {
        startTs = new Date(startDate + 'T00:00:00').getTime();
        endTs = new Date(endDate + 'T23:59:59.999').getTime();
    }

    return getTimestampRangeData(tableName, startTs, endTs, orderBy);
}

/**
 * Expands a place_visits row into the local calendar day keys ('YYYY-MM-DD')
 * it overlaps within [rangeStartTs, rangeEndTs], using calendar-safe DST stepping.
 */
export function expandPlaceVisitDays(visit, rangeStartTs, rangeEndTs) {
    const visitStart = visit.timestamp;
    const visitEnd = visit.end_timestamp && visit.end_timestamp >= visitStart
        ? visit.end_timestamp
        : visitStart;

    const clampedStart = rangeStartTs != null ? Math.max(visitStart, rangeStartTs) : visitStart;
    const clampedEnd = rangeEndTs != null ? Math.min(visitEnd, rangeEndTs) : visitEnd;
    if (clampedEnd < clampedStart) return [];

    const days = [];
    let cursor = dayStartTs(toDayKey(clampedStart));
    const lastDayStart = dayStartTs(toDayKey(clampedEnd));
    while (cursor <= lastDayStart) {
        days.push(toDayKey(cursor));
        cursor = shiftLocalDays(cursor, 1);
    }
    return days;
}

export function getPlaceVisitsInRange(startTs, endTs, orderBy = 'DESC') {
    const tables = getTables();
    if (!tables.includes('place_visits')) return [];

    if (startTs == null || endTs == null) {
        return dbService.query(`SELECT * FROM place_visits ORDER BY timestamp ${orderBy}`);
    }

    return dbService.query(
        `SELECT * FROM place_visits WHERE timestamp <= ? AND COALESCE(end_timestamp, timestamp) >= ? ORDER BY timestamp ${orderBy}`,
        [endTs, startTs]
    );
}

export function getCalendarEventsInRange(startTs, endTs, orderBy = 'DESC') {
    const tables = getTables();
    if (!tables.includes('calendar_events')) return [];

    if (startTs == null || endTs == null) {
        return dbService.query(`SELECT * FROM calendar_events WHERE COALESCE(status, '') != 'CANCELLED' ORDER BY timestamp ${orderBy}`);
    }

    const singleEvents = dbService.query(
        "SELECT * FROM calendar_events WHERE (rrule IS NULL OR rrule = '') AND COALESCE(status, '') != 'CANCELLED' AND timestamp >= ? AND timestamp <= ?",
        [startTs, endTs]
    );

    const recurringTemplates = dbService.query(
        "SELECT * FROM calendar_events WHERE rrule IS NOT NULL AND rrule != '' AND COALESCE(status, '') != 'CANCELLED' AND timestamp <= ?",
        [endTs]
    );

    // Collect RECURRENCE-ID overrides (including CANCELLED ones) so overridden
    // instances are suppressed from the recurring template expansion.
    const overridesByUid = new Map();
    if (recurringTemplates.length > 0 && tableHasColumn('calendar_events', 'recurrence_id')) {
        const overrideRows = dbService.query(
            'SELECT uid, recurrence_id FROM calendar_events WHERE uid IS NOT NULL AND recurrence_id IS NOT NULL'
        );
        for (const r of overrideRows) {
            if (!overridesByUid.has(r.uid)) overridesByUid.set(r.uid, new Set());
            overridesByUid.get(r.uid).add(r.recurrence_id);
        }
    }

    const expanded = [...singleEvents];
    for (const tmpl of recurringTemplates) {
        const overriddenSet = tmpl.uid ? overridesByUid.get(tmpl.uid) : null;
        for (const occ of expandRecurringEvent(tmpl, startTs, endTs, overriddenSet)) {
            expanded.push(occ);
        }
    }

    expanded.sort((a, b) => orderBy.toUpperCase() === 'DESC' ? b.timestamp - a.timestamp : a.timestamp - b.timestamp);
    return expanded;
}

/**
 * Fetches rows within a Unix-ms timestamp slice [startTs, endTs].
 * Calendar-date tables anchor each date at local noon (12:00:00) so it maps
 * unambiguously to its local 'YYYY-MM-DD' day key across every timezone and DST shift.
 */
export function getTimestampRangeData(tableName, startTs, endTs, orderBy = 'ASC') {
    const tables = getTables();
    if (!tables.includes(tableName)) return [];

    if (tableName === 'calendar_events' && startTs != null && endTs != null) {
        return getCalendarEventsInRange(startTs, endTs, orderBy);
    }

    if (tableHasColumn(tableName, 'date') && !tableHasColumn(tableName, 'timestamp')) {
        let query = `SELECT * FROM "${tableName}"`;
        const params = [];
        if (startTs != null && endTs != null) {
            query += ' WHERE date >= ? AND date <= ?';
            params.push(toDayKey(startTs), toDayKey(endTs));
        }
        query += ` ORDER BY date ${orderBy}`;
        const rows = dbService.query(query, params).map(row => ({
            ...row,
            timestamp: localNoonTs(row.date)
        }));
        if (startTs != null && endTs != null) {
            return rows.filter(r => r.timestamp >= startTs && r.timestamp <= endTs);
        }
        return rows;
    }

    let query = `SELECT * FROM "${tableName}"`;
    const params = [];

    if (startTs != null && endTs != null) {
        query += ' WHERE timestamp >= ? AND timestamp <= ?';
        params.push(startTs, endTs);
    }

    query += ` ORDER BY timestamp ${orderBy}`;

    return dbService.query(query, params);
}

// --- Map ---

export function getSpatialData(tableName, startDate, endDate, limit = 2000) {
    const tables = getTables();
    if (!tables.includes(tableName)) return [];

    let where = '';
    const params = [];

    if (startDate && endDate) {
        const startTs = new Date(startDate + 'T00:00:00').getTime();
        const endTs = new Date(endDate + 'T23:59:59.999').getTime();
        if (tableName === 'place_visits') {
            where = ' WHERE timestamp <= ? AND COALESCE(end_timestamp, timestamp) >= ?';
            params.push(endTs, startTs);
        } else {
            where = ' WHERE timestamp >= ? AND timestamp <= ?';
            params.push(startTs, endTs);
        }
    }

    if (limit && limit > 0) {
        const countRows = dbService.query(`SELECT COUNT(*) AS count FROM "${tableName}"${where}`, params);
        const total = countRows.length > 0 ? Number(countRows[0].count || 0) : 0;
        if (total > limit) {
            const stride = limit > 1 ? Math.ceil((total - 1) / (limit - 1)) : total;
            // Stride over (timestamp, id) via the covering timestamp index first, then fetch
            // full columns only for the <= `limit` sampled primary-key rowids.
            return dbService.query(
                `WITH sampled_ids AS (
                    SELECT id FROM (
                        SELECT id, ROW_NUMBER() OVER (ORDER BY timestamp ASC, id ASC) AS _rn
                        FROM "${tableName}"${where}
                    )
                    WHERE (_rn - 1) % ? = 0 OR _rn = ?
                    LIMIT ?
                )
                SELECT t.*
                FROM "${tableName}" t
                JOIN sampled_ids s ON t.id = s.id
                ORDER BY t.timestamp DESC`,
                [...params, stride, total, limit]
            );
        }
    }

    let query = `SELECT * FROM "${tableName}"${where} ORDER BY timestamp DESC`;
    if (limit) query += ` LIMIT ${limit}`;

    return dbService.query(query, params);
}

// --- Music (Multi-Decade SQL Aggregates) ---

export function getMusicAggregates(startDate, endDate, topLimit = 10) {
    const tables = getTables();
    if (!tables.includes('music')) {
        return {
            totalMs: 0,
            dailyMinutes: [],
            topArtists: [],
            topAlbums: [],
            topTracks: [],
            topPodcasts: []
        };
    }

    const baseConds = [];
    const baseParams = [];
    if (startDate && endDate) {
        baseConds.push('timestamp >= ?', 'timestamp <= ?');
        baseParams.push(
            new Date(startDate + 'T00:00:00').getTime(),
            new Date(endDate + 'T23:59:59.999').getTime()
        );
    }

    const buildWhere = (...extraConds) => {
        const all = [...baseConds, ...extraConds];
        return all.length > 0 ? ` WHERE ${all.join(' AND ')}` : '';
    };

    const totalRow = dbService.query(
        `SELECT COALESCE(SUM(duration_ms), 0) AS total_ms FROM music${buildWhere()}`,
        baseParams
    );
    const totalMs = totalRow.length > 0 ? Number(totalRow[0].total_ms || 0) : 0;

    // 15-minute slot grouping reduces 300k+ plays to compact numeric buckets while
    // mapping unambiguously to local calendar midnights across every IANA timezone.
    const slotRows = dbService.query(
        `SELECT (CASE WHEN timestamp >= 0 THEN (timestamp / 900000) * 900000 ELSE ((timestamp - 899999) / 900000) * 900000 END) AS slot_ts,
                SUM(COALESCE(duration_ms, 0)) AS sum_ms
         FROM music${buildWhere('timestamp IS NOT NULL')}
         GROUP BY slot_ts
         ORDER BY slot_ts ASC`,
        baseParams
    );

    const dailyMap = new Map();
    for (const r of slotRows) {
        const d = new Date(r.slot_ts);
        d.setHours(0, 0, 0, 0);
        const dayTs = d.getTime();
        dailyMap.set(dayTs, (dailyMap.get(dayTs) || 0) + Number(r.sum_ms || 0) / 60000);
    }
    const dailyMinutes = Array.from(dailyMap.entries(), ([timestamp, duration]) => ({ timestamp, duration }));

    const minPlayCond = 'COALESCE(duration_ms, 30000) >= 5000';

    const topArtists = dbService.query(
        `SELECT artist_name AS name, COUNT(*) AS count
         FROM music${buildWhere("COALESCE(content_type, 'track') = 'track'", minPlayCond, 'artist_name IS NOT NULL', "artist_name != ''")}
         GROUP BY artist_name
         ORDER BY count DESC, name ASC
         LIMIT ?`,
        [...baseParams, topLimit]
    ).map(r => [r.name, r.count]);

    const topAlbums = dbService.query(
        `SELECT album_name AS name, COUNT(*) AS count
         FROM music${buildWhere("COALESCE(content_type, 'track') = 'track'", minPlayCond, 'album_name IS NOT NULL', "album_name != ''")}
         GROUP BY album_name
         ORDER BY count DESC, name ASC
         LIMIT ?`,
        [...baseParams, topLimit]
    ).map(r => [r.name, r.count]);

    const topTracks = dbService.query(
        `SELECT track_name AS name, COALESCE(artist_name, '') AS artist, COUNT(*) AS count
         FROM music${buildWhere("COALESCE(content_type, 'track') = 'track'", minPlayCond, 'track_name IS NOT NULL', "track_name != ''")}
         GROUP BY track_name, COALESCE(artist_name, '')
         ORDER BY count DESC, name ASC
         LIMIT ?`,
        [...baseParams, topLimit]
    );

    const topPodcasts = dbService.query(
        `SELECT COALESCE(NULLIF(artist_name, ''), track_name) AS name, COUNT(*) AS count
         FROM music${buildWhere("content_type = 'podcast'", minPlayCond, "COALESCE(NULLIF(artist_name, ''), track_name) IS NOT NULL", "COALESCE(NULLIF(artist_name, ''), track_name) != ''")}
         GROUP BY COALESCE(NULLIF(artist_name, ''), track_name)
         ORDER BY count DESC, name ASC
         LIMIT ?`,
        [...baseParams, topLimit]
    ).map(r => [r.name, r.count]);

    return {
        totalMs,
        dailyMinutes,
        topArtists,
        topAlbums,
        topTracks,
        topPodcasts
    };
}

// --- Timeline / General ---

export function getDateRangeData(tableName, startDate, endDate) {
    return getTimeSeriesData(tableName, startDate, endDate, 'DESC');
}

/**
 * Lists the local calendar days ('YYYY-MM-DD') holding at least one row in the
 * given sources, most recent first. Uses 15-minute slot grouping in SQLite
 * (every IANA timezone offset is a multiple of 15 min) mapped through JS `toDayKey`
 * so Node `node:sqlite` and browser `sql.js` WASM agree identically in every timezone.
 */
export function getDaysWithData(sources, startTs, endTs) {
    const tables = getTables();
    const days = new Set();
    if (!dbService.driver) return [];

    const scope = dbService.createStatementScope({ readOnly: true });
    try {
        for (const source of sources) {
            const { table, where } = typeof source === 'string' ? { table: source } : source;
            if (!tables.includes(table)) continue;

            try {
                if (table === 'place_visits') {
                    let query = 'SELECT timestamp, end_timestamp FROM place_visits WHERE timestamp <= ? AND COALESCE(end_timestamp, timestamp) >= ?';
                    if (where) query += ` AND (${where})`;
                    scope.queryAll(query, [endTs, startTs]).forEach(visit => {
                        expandPlaceVisitDays(visit, startTs, endTs).forEach(d => days.add(d));
                    });
                    continue;
                }

                if (table === 'calendar_events') {
                    const occurrences = getCalendarEventsInRange(startTs, endTs, 'ASC');
                    occurrences.forEach(ev => {
                        days.add(toDayKey(ev.timestamp));
                    });
                    continue;
                }

                if (tableHasColumn(table, 'date') && !tableHasColumn(table, 'timestamp')) {
                    let query = `SELECT DISTINCT date AS day FROM "${table}" WHERE date >= ? AND date <= ?`;
                    if (where) query += ` AND (${where})`;
                    scope.queryAll(query, [toDayKey(startTs), toDayKey(endTs)]).forEach(row => {
                        if (!row.day) return;
                        const ts = localNoonTs(row.day);
                        if (ts >= startTs && ts <= endTs) {
                            days.add(row.day);
                        }
                    });
                    continue;
                }

                // O(D log N) B-tree index skip-scan: jump straight from each discovered day to the
                // start of the next local calendar day (`shiftLocalDays(ts, 1)`) instead of scanning
                // hundreds of thousands of intra-day GPS/Music rows.
                let skipSql = `SELECT timestamp FROM "${table}" WHERE timestamp >= ? AND timestamp <= ?`;
                if (where) skipSql += ` AND (${where})`;
                skipSql += ' ORDER BY timestamp ASC LIMIT 1';

                let cursor = startTs;
                while (cursor <= endTs) {
                    const rows = scope.queryAll(skipSql, [cursor, endTs]);
                    if (rows.length === 0 || rows[0].timestamp === null || rows[0].timestamp === undefined) {
                        break;
                    }
                    const foundTs = Number(rows[0].timestamp);
                    const day = toDayKey(foundTs);
                    if (day) days.add(day);
                    const nextDayStart = shiftLocalDays(foundTs, 1);
                    cursor = nextDayStart > foundTs ? nextDayStart : foundTs + 1;
                }
            } catch (e) {
                console.warn(`Could not list days with data for table ${table}`, e);
            }
        }
    } finally {
        scope.close();
    }

    return Array.from(days).sort().reverse();
}

// --- Health / Activities ---

export function getDistinctValues(tableName, columnName) {
    const tables = getTables();
    if (!tables.includes(tableName)) return [];
    const res = dbService.query(`SELECT DISTINCT "${columnName}" FROM "${tableName}" WHERE "${columnName}" IS NOT NULL ORDER BY "${columnName}" ASC`);
    return res.map(r => r[columnName]);
}

export function getActivityTypes() {
    const tables = getTables();
    if (!tables.includes('activities')) return [];
    const res = dbService.query(
        "SELECT DISTINCT type FROM activities WHERE type IS NOT NULL AND type != '' AND type != 'Daily Aggregate' ORDER BY type ASC"
    );
    return res.map(r => r.type);
}

export function getActivities({ startDate, endDate, type, limit } = {}) {
    const tables = getTables();
    if (!tables.includes('activities')) return [];

    let query = "SELECT * FROM activities WHERE COALESCE(type, '') != 'Daily Aggregate'";
    const params = [];

    if (startDate && endDate) {
        query += ' AND timestamp >= ? AND timestamp <= ?';
        params.push(
            new Date(startDate + 'T00:00:00').getTime(),
            new Date(endDate + 'T23:59:59.999').getTime()
        );
    }

    if (type && type !== 'All') {
        query += ' AND type = ?';
        params.push(type);
    }

    query += ' ORDER BY timestamp DESC';
    if (limit && limit > 0) {
        query += ` LIMIT ${Number(limit)}`;
    }

    return dbService.query(query, params);
}

function findNearestByTs(sortedList, targetTs, maxDeltaMs) {
    if (!sortedList || sortedList.length === 0) return null;
    let lo = 0;
    let hi = sortedList.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (sortedList[mid].ts < targetTs) lo = mid + 1;
        else hi = mid - 1;
    }
    let best = null;
    let bestDiff = Infinity;
    for (const idx of [hi, lo]) {
        if (idx >= 0 && idx < sortedList.length) {
            const diff = Math.abs(sortedList[idx].ts - targetTs);
            if (diff < bestDiff) {
                bestDiff = diff;
                best = sortedList[idx];
            }
        }
    }
    return best && bestDiff <= maxDeltaMs ? best : null;
}

/**
 * Returns sleep records in `[startDate, endDate]` enriched with their true local
 * `tz_offset_minutes` where the user physically slept. Withings `sleep.csv` exports
 * every timestamp in the account's home offset rather than travel timezones, so nearby
 * `activities` IANA timezones, `place_visits`, and 4-hour bucketed `location` coordinates
 * are consulted when available.
 */
export function getSleepWithLocalOffsets(startDate, endDate, orderBy = 'ASC') {
    const sleepRows = getTimeSeriesData('sleep', startDate, endDate, orderBy);
    return enrichSleepRowsWithLocalOffsets(sleepRows);
}

export function enrichSleepRowsWithLocalOffsets(sleepRows) {
    if (!sleepRows || sleepRows.length === 0) return [];

    const tables = getTables();
    let minTs = Infinity;
    let maxTs = -Infinity;
    for (const r of sleepRows) {
        if (r.timestamp < minTs) minTs = r.timestamp;
        if (r.timestamp > maxTs) maxTs = r.timestamp;
    }

    const activitySignals = [];
    if (tables.includes('activities')) {
        const actPad = 10 * 86400000;
        const actRows = dbService.query(
            'SELECT timestamp, tz_offset_minutes, extra_json FROM activities WHERE timestamp >= ? AND timestamp <= ? ORDER BY timestamp ASC',
            [minTs - actPad, maxTs + actPad]
        );
        for (const a of actRows) {
            let tzid = null;
            if (a.extra_json && a.extra_json.includes('timezone')) {
                try {
                    tzid = JSON.parse(a.extra_json)?.timezone || null;
                } catch {
                    tzid = null;
                }
            }
            if (tzid || typeof a.tz_offset_minutes === 'number') {
                activitySignals.push({
                    ts: a.timestamp,
                    tzid,
                    offset: a.tz_offset_minutes
                });
            }
        }
    }

    const visitSignals = [];
    if (tables.includes('place_visits')) {
        const visitPad = 36 * 3600000;
        const visits = dbService.query(
            'SELECT timestamp, COALESCE(end_timestamp, timestamp) AS end_ts, lat, lng FROM place_visits WHERE timestamp <= ? AND COALESCE(end_timestamp, timestamp) >= ? AND lat IS NOT NULL AND lng IS NOT NULL ORDER BY timestamp ASC',
            [maxTs + visitPad, minTs - visitPad]
        );
        for (const v of visits) {
            visitSignals.push({
                ts: Math.round((v.timestamp + v.end_ts) / 2),
                startTs: v.timestamp,
                endTs: v.end_ts,
                lat: v.lat,
                lng: v.lng
            });
        }
    }

    let locSignals = null;
    const getLocSignals = () => {
        if (locSignals !== null) return locSignals;
        locSignals = [];
        if (tables.includes('location')) {
            const locPad = 36 * 3600000;
            const buckets = dbService.query(
                'SELECT (timestamp / 14400000) * 14400000 AS bucket_ts, AVG(lat) AS lat, AVG(lng) AS lng FROM location WHERE timestamp >= ? AND timestamp <= ? AND lat IS NOT NULL AND lng IS NOT NULL GROUP BY bucket_ts ORDER BY bucket_ts ASC',
                [minTs - locPad, maxTs + locPad]
            );
            for (const b of buckets) {
                locSignals.push({ ts: b.bucket_ts + 7200000, lat: b.lat, lng: b.lng });
            }
        }
        return locSignals;
    };

    if (activitySignals.length === 0 && visitSignals.length === 0 && !tables.includes('location')) {
        return sleepRows;
    }

    return sleepRows.map(row => {
        let resolvedOffset = null;

        // 1. Direct nearby activity within ±24h with explicit IANA timezone
        const nearAct = findNearestByTs(activitySignals, row.timestamp, 24 * 3600000);
        if (nearAct && nearAct.tzid) {
            resolvedOffset = resolveOffsetMinutesFromTzid(row.timestamp, nearAct.tzid);
        }

        // 2. Overlapping or nearby place_visit within ±18h
        if (resolvedOffset === null && visitSignals.length > 0) {
            const nearVisit = findNearestByTs(visitSignals, row.timestamp, 18 * 3600000);
            if (nearVisit) {
                resolvedOffset = estimateOffsetMinutesFromCoords(row.timestamp, nearVisit.lat, nearVisit.lng);
            }
        }

        // 3. Nearby 4-hour GPS location bucket within ±24h (queried lazily only if needed)
        if (resolvedOffset === null) {
            const locs = getLocSignals();
            if (locs.length > 0) {
                const nearLoc = findNearestByTs(locs, row.timestamp, 24 * 3600000);
                if (nearLoc) {
                    resolvedOffset = estimateOffsetMinutesFromCoords(row.timestamp, nearLoc.lat, nearLoc.lng);
                }
            }
        }

        // 4. Multi-day stay bracketed by activities with matching timezone offset within ±7 days
        if (resolvedOffset === null && activitySignals.length > 0) {
            const weekAct = findNearestByTs(activitySignals, row.timestamp, 7 * 86400000);
            if (weekAct && weekAct.tzid) {
                resolvedOffset = resolveOffsetMinutesFromTzid(row.timestamp, weekAct.tzid);
            } else if (nearAct && typeof nearAct.offset === 'number') {
                resolvedOffset = nearAct.offset;
            }
        }

        if (resolvedOffset === null) {
            return row;
        }
        return {
            ...row,
            tz_offset_minutes: resolvedOffset
        };
    });
}

export function getSteps({ startDate, endDate, type } = {}) {
    const tableName = 'steps';
    const tables = getTables();
    if (!tables.includes(tableName)) return [];

    let query = `SELECT * FROM "${tableName}"`;
    const params = [];
    const whereClauses = [];

    if (startDate && endDate) {
        whereClauses.push('date >= ? AND date <= ?');
        params.push(startDate, endDate);
    }

    if (type && type !== 'All') {
        whereClauses.push('type = ?');
        params.push(type);
    }

    if (whereClauses.length > 0) {
        query += ' WHERE ' + whereClauses.join(' AND ');
    }

    query += ' ORDER BY date DESC';

    return dbService.query(query, params).map(row => ({
        ...row,
        timestamp: parseLocalDate(row.date).getTime()
    }));
}

export function getDiveLogs({ startDate, endDate } = {}) {
    const tableName = 'dives';
    const tables = getTables();
    if (!tables.includes(tableName)) return [];

    let query = `SELECT * FROM "${tableName}"`;
    const params = [];
    const whereClauses = [];

    if (startDate && endDate) {
        whereClauses.push('timestamp >= ? AND timestamp <= ?');
        params.push(new Date(startDate + 'T00:00:00').getTime());
        params.push(new Date(endDate + 'T23:59:59.999').getTime());
    }

    if (whereClauses.length > 0) {
        query += ' WHERE ' + whereClauses.join(' AND ');
    }

    query += ' ORDER BY timestamp DESC';

    return dbService.query(query, params);
}

export function getLatestDataDate() {
    const bounds = getDataDateBounds();
    return bounds ? bounds.maxTimestamp : null;
}

export function getDataDateBounds() {
    const tables = getTables();
    let minTimestamp = Infinity;
    let maxTimestamp = -Infinity;

    for (const table of tables) {
        if (METADATA_TABLES.has(table)) continue;
        try {
            const columns = getTableColumns(table);
            const hasTimestamp = columns.some(c => c.name === 'timestamp');
            const hasDate = columns.some(c => c.name === 'date');

            if (hasTimestamp) {
                const res = dbService.query(`SELECT MIN(timestamp) AS min_ts, MAX(timestamp) AS max_ts FROM "${table}"`);
                if (res.length > 0 && res[0].max_ts !== null) {
                    minTimestamp = Math.min(minTimestamp, res[0].min_ts);
                    maxTimestamp = Math.max(maxTimestamp, res[0].max_ts);
                }
            } else if (hasDate) {
                const res = dbService.query(`SELECT MIN(date) AS min_date, MAX(date) AS max_date FROM "${table}"`);
                if (res.length > 0 && res[0].max_date) {
                    const minTs = parseLocalDate(res[0].min_date).getTime();
                    const maxTs = parseLocalDate(res[0].max_date).getTime();
                    if (!Number.isNaN(minTs)) minTimestamp = Math.min(minTimestamp, minTs);
                    if (!Number.isNaN(maxTs)) maxTimestamp = Math.max(maxTimestamp, maxTs);
                }
            }
        } catch (e) {
            console.warn(`Could not get date bounds for table ${table}`, e);
        }
    }

    if (!Number.isFinite(maxTimestamp) || maxTimestamp <= 0) return null;
    return {
        minTimestamp,
        maxTimestamp,
        minDate: formatLocalDate(minTimestamp),
        maxDate: formatLocalDate(maxTimestamp)
    };
}
