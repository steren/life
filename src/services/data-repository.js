import { dbService } from '../db.js';
import { dayStartTs, formatLocalDate, parseLocalDate, toDayKey } from '../utils/day-range.js';
import { expandRecurringEvent } from '../utils/rrule.js';

export function getTables() {
    return dbService.getTables();
}

/**
 * Generic query execution for raw data views or complex edge cases.
 */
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

// --- Manual entry ---

/**
 * Lists the columns of a table as returned by PRAGMA table_info
 * (objects with name, type, pk...).
 */
export function getTableColumns(tableName) {
    const tables = getTables();
    if (!tables.includes(tableName)) return [];
    return dbService.query(`PRAGMA table_info("${tableName}")`);
}

function tableHasColumn(tableName, colName) {
    return getTableColumns(tableName).some(c => c.name === colName);
}

/**
 * Inserts a single record. Column names are validated against the table
 * schema before being interpolated into the statement.
 */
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

// --- Raw data explorer ---

// Column names that hold the date of a row, by order of preference.
const DATE_COLUMNS = ['timestamp', 'date', 'time', 'time_watched', 'created_at', 'datetime'];

/**
 * Reads one page of a table, most recent rows first when the table has a date
 * column.
 */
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

export function getTransactions({ accountId, startDate, endDate, limit = 50 } = {}) {
    let query = 'SELECT * FROM transactions';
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

    query += ' ORDER BY timestamp DESC';

    if (limit) {
        query += ` LIMIT ${limit}`;
    }

    return dbService.query(query, params);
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
 * Expands a place_visits row into the UTC day keys ('YYYY-MM-DD') it overlaps
 * within [rangeStartTs, rangeEndTs].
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
        cursor += 86400000;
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
        return dbService.query(`SELECT * FROM calendar_events ORDER BY timestamp ${orderBy}`);
    }

    const singleEvents = dbService.query(
        "SELECT * FROM calendar_events WHERE (rrule IS NULL OR rrule = '') AND timestamp >= ? AND timestamp <= ?",
        [startTs, endTs]
    );

    const recurringTemplates = dbService.query(
        "SELECT * FROM calendar_events WHERE rrule IS NOT NULL AND rrule != '' AND timestamp <= ?",
        [endTs]
    );

    const expanded = [...singleEvents];
    for (const tmpl of recurringTemplates) {
        expanded.push(...expandRecurringEvent(tmpl, startTs, endTs));
    }

    expanded.sort((a, b) => orderBy.toUpperCase() === 'DESC' ? b.timestamp - a.timestamp : a.timestamp - b.timestamp);
    return expanded;
}

/**
 * Fetches rows within a Unix-ms timestamp slice [startTs, endTs].
 * Supports calendar-date tables (anchoring each date at 12:00 UTC so it maps
 * uniquely to its 'YYYY-MM-DD' day key) and RRULE-expanded calendar_events.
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
            timestamp: Date.parse(`${row.date}T12:00:00.000Z`)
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

    let query = `SELECT * FROM "${tableName}"`;
    const params = [];

    if (startDate && endDate) {
        const startTs = new Date(startDate + 'T00:00:00').getTime();
        const endTs = new Date(endDate + 'T23:59:59.999').getTime();
        if (tableName === 'place_visits') {
            query += ' WHERE timestamp <= ? AND COALESCE(end_timestamp, timestamp) >= ?';
            params.push(endTs, startTs);
        } else {
            query += ' WHERE timestamp >= ? AND timestamp <= ?';
            params.push(startTs, endTs);
        }
    }

    query += ' ORDER BY timestamp DESC';
    if (limit) query += ` LIMIT ${limit}`;

    return dbService.query(query, params);
}

// --- Timeline / General ---

export function getDateRangeData(tableName, startDate, endDate) {
    return getTimeSeriesData(tableName, startDate, endDate, 'DESC');
}

/**
 * Lists the days (UTC, 'YYYY-MM-DD') holding at least one row in the given sources,
 * most recent first. Includes multi-day place_visits spans, RRULE calendar recurrences,
 * and calendar-date aggregate tables.
 */
export function getDaysWithData(sources, startTs, endTs) {
    const tables = getTables();
    const days = new Set();

    for (const source of sources) {
        const { table, where } = typeof source === 'string' ? { table: source } : source;
        if (!tables.includes(table)) continue;

        try {
            if (table === 'place_visits') {
                let query = 'SELECT timestamp, end_timestamp FROM place_visits WHERE timestamp <= ? AND COALESCE(end_timestamp, timestamp) >= ?';
                if (where) query += ` AND (${where})`;
                dbService.query(query, [endTs, startTs]).forEach(visit => {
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
                dbService.query(query, [toDayKey(startTs), toDayKey(endTs)]).forEach(row => {
                    if (!row.day) return;
                    const ts = Date.parse(`${row.day}T12:00:00.000Z`);
                    if (ts >= startTs && ts <= endTs) {
                        days.add(row.day);
                    }
                });
                continue;
            }

            let query = `SELECT DISTINCT strftime('%Y-%m-%d', timestamp / 1000, 'unixepoch') AS day FROM "${table}"`;
            query += ' WHERE timestamp >= ? AND timestamp <= ?';
            if (where) query += ` AND (${where})`;

            dbService.query(query, [startTs, endTs]).forEach(row => {
                if (row.day) days.add(row.day);
            });
        } catch (e) {
            console.warn(`Could not list days with data for table ${table}`, e);
        }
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
    const tables = getTables();
    let maxTimestamp = 0;

    for (const table of tables) {
        try {
            const columns = dbService.query(`PRAGMA table_info("${table}")`);
            const hasTimestamp = columns.some(c => c.name === 'timestamp');
            const hasDate = columns.some(c => c.name === 'date');

            if (hasTimestamp) {
                const res = dbService.query(`SELECT MAX(timestamp) AS max_ts FROM "${table}"`);
                if (res.length > 0 && res[0].max_ts) {
                    maxTimestamp = Math.max(maxTimestamp, res[0].max_ts);
                }
            } else if (hasDate) {
                const res = dbService.query(`SELECT MAX(date) AS max_date FROM "${table}"`);
                if (res.length > 0 && res[0].max_date) {
                    const ts = parseLocalDate(res[0].max_date).getTime();
                    if (!Number.isNaN(ts)) {
                        maxTimestamp = Math.max(maxTimestamp, ts);
                    }
                }
            }
        } catch (e) {
            console.warn(`Could not get max date for table ${table}`, e);
        }
    }

    return maxTimestamp > 0 ? maxTimestamp : null;
}
