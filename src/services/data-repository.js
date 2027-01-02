import { dbService } from '../db.js';
import { minorUnitsToMajor } from '../utils/currency.js';
import {
    dayStartTs,
    formatLocalDate,
    localNoonTs,
    parseLocalDate,
    shiftLocalDays,
    toDayKey
} from '../utils/day-range.js';
import { expandRecurringEvent } from '../utils/rrule.js';
import {
    buildSearchSnippet,
    buildSqlTokenClause,
    escapeLikePattern,
    matchesSearchTokens,
    tokenizeSearchQuery
} from '../utils/search.js';
import { estimateOffsetMinutesFromCoords, resolveOffsetMinutesFromTzid } from '../utils/timezone.js';
import { inferAuthorHandleFromPosts, mergeNoteTweetDuplicates, parseTweetForDisplay } from '../utils/tweet-format.js';

const METADATA_TABLES = new Set(['import_batches']);

export function getTables() {
    return dbService.getTables();
}

export function getTableRowCounts() {
    const counts = {};
    if (!dbService.driver) return counts;
    for (const table of getTables()) {
        try {
            const res = dbService.query(`SELECT COUNT(*) AS count FROM "${table}"`);
            counts[table] = res.length > 0 ? Number(res[0].count || 0) : 0;
        } catch {
            counts[table] = 0;
        }
    }
    return counts;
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

export function tableHasNonNull(tableName, columnNames) {
    const tables = getTables();
    if (!tables.includes(tableName)) return false;
    const validCols = new Set(getTableColumns(tableName).map(c => c.name));
    const cols = (Array.isArray(columnNames) ? columnNames : [columnNames]).filter(c => validCols.has(c));
    if (cols.length === 0) return false;
    const cond = cols.map(c => `"${c}" IS NOT NULL`).join(' OR ');
    const rows = dbService.query(`SELECT 1 AS hit FROM "${tableName}" WHERE ${cond} LIMIT 1`);
    return rows.length > 0;
}

export function tableHasPositive(tableName, columnNames) {
    const tables = getTables();
    if (!tables.includes(tableName)) return false;
    const validCols = new Set(getTableColumns(tableName).map(c => c.name));
    const cols = (Array.isArray(columnNames) ? columnNames : [columnNames]).filter(c => validCols.has(c));
    if (cols.length === 0) return false;
    const cond = cols.map(c => `"${c}" > 0`).join(' OR ');
    const rows = dbService.query(`SELECT 1 AS hit FROM "${tableName}" WHERE ${cond} LIMIT 1`);
    return rows.length > 0;
}

function normalizeStepsRow(row) {
    return {
        ...row,
        count: row.count !== null && row.count !== undefined && row.count > 0 ? row.count : null,
        distance_meters: row.distance_meters !== null && row.distance_meters !== undefined && row.distance_meters > 0 ? row.distance_meters : null,
        calories_kcal: row.calories_kcal !== null && row.calories_kcal !== undefined && row.calories_kcal > 0 ? row.calories_kcal : null,
        passive_calories_kcal: row.passive_calories_kcal !== null && row.passive_calories_kcal !== undefined && row.passive_calories_kcal > 0 ? row.passive_calories_kcal : null,
        elevation_meters: row.elevation_meters !== null && row.elevation_meters !== undefined && row.elevation_meters > 0 ? row.elevation_meters : null
    };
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
        for (const table of tables) {
            if (table === 'import_batches' || !tableHasColumn(table, 'import_batch_id')) continue;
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

        dbService.query('DELETE FROM import_batches WHERE id = ?', [batchId]);
        dbService.query('COMMIT');
    } catch (err) {
        dbService.query('ROLLBACK');
        throw err;
    }

    return { batchId, deletedRows, filename: batchRows[0].filename };
}

// --- Raw data explorer ---

const DATE_COLUMNS = ['timestamp', 'date', 'imported_at', 'time', 'time_watched', 'created_at', 'datetime'];

export function getTablePage(tableName, {
    startDate,
    endDate,
    search = '',
    page = 1,
    pageSize = 100,
    sortBy = null,
    sortDir = null
} = {}) {
    const colMeta = getTableColumns(tableName);
    const columnNames = colMeta.map(c => c.name);
    const dateColumn = DATE_COLUMNS.find(col => columnNames.includes(col)) || null;

    if (columnNames.length === 0) {
        return {
            rows: [],
            dateColumn: null,
            sortColumn: null,
            sortDir: 'DESC',
            totalRows: 0,
            allTimeRows: 0,
            allTimeMinDate: null,
            allTimeMaxDate: null,
            page: 1,
            pageCount: 1,
            offset: 0
        };
    }

    const hasRequestedSort = Boolean(sortBy && columnNames.includes(sortBy));
    const sortColumn = hasRequestedSort
        ? sortBy
        : (dateColumn || (columnNames.includes('id') ? 'id' : columnNames[0]));
    const effectiveSortDir = String(sortDir || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

    const nonDateConditions = [];
    const nonDateParams = [];
    const tokens = tokenizeSearchQuery(search);
    if (tokens.length > 0) {
        const tsCols = columnNames
            .filter(c => c === 'timestamp' || c.endsWith('_timestamp') || c === 'imported_at')
            .map(c => `"${c}"`);
        const tokenClause = buildSqlTokenClause(columnNames.map(c => `"${c}"`), tokens, {
            timestampColumns: tsCols
        });
        if (tokenClause.sql) {
            nonDateConditions.push(tokenClause.sql);
            nonDateParams.push(...tokenClause.params);
        }
    }

    const conditions = [...nonDateConditions];
    const params = [...nonDateParams];
    const hasDateFilter = Boolean(dateColumn && startDate && endDate);
    if (hasDateFilter) {
        conditions.unshift(`"${dateColumn}" >= ? AND "${dateColumn}" <= ?`);
        if (dateColumn === 'date') {
            params.unshift(startDate, endDate);
        } else {
            params.unshift(
                new Date(startDate + 'T00:00:00').getTime(),
                new Date(endDate + 'T23:59:59.999').getTime()
            );
        }
    }

    const where = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
    const countRows = dbService.query(`SELECT COUNT(*) AS count FROM "${tableName}"${where}`, params);
    const totalRows = countRows.length > 0 ? Number(countRows[0].count || 0) : 0;

    let allTimeRows = totalRows;
    let allTimeMinDate = null;
    let allTimeMaxDate = null;
    if (hasDateFilter) {
        const nonDateWhere = nonDateConditions.length > 0 ? ` WHERE ${nonDateConditions.join(' AND ')}` : '';
        const allTimeRes = dbService.query(
            `SELECT COUNT(*) AS count, MIN("${dateColumn}") AS min_v, MAX("${dateColumn}") AS max_v FROM "${tableName}"${nonDateWhere}`,
            nonDateParams
        );
        if (allTimeRes.length > 0) {
            allTimeRows = Number(allTimeRes[0].count || 0);
            const minV = allTimeRes[0].min_v;
            const maxV = allTimeRes[0].max_v;
            if (dateColumn === 'date') {
                allTimeMinDate = minV ? String(minV).slice(0, 10) : null;
                allTimeMaxDate = maxV ? String(maxV).slice(0, 10) : null;
            } else {
                allTimeMinDate = minV !== null && minV !== undefined ? formatLocalDate(Number(minV)) : null;
                allTimeMaxDate = maxV !== null && maxV !== undefined ? formatLocalDate(Number(maxV)) : null;
            }
        }
    }

    const pageCount = Math.max(1, Math.ceil(totalRows / pageSize));
    const currentPage = Math.min(Math.max(1, page), pageCount);
    const offset = (currentPage - 1) * pageSize;

    let query = `SELECT * FROM "${tableName}"${where}`;
    if (sortColumn) {
        if (sortColumn === dateColumn || sortColumn === 'id') {
            query += ` ORDER BY "${sortColumn}" ${effectiveSortDir}`;
        } else {
            const meta = colMeta.find(c => c.name === sortColumn);
            const isText = String(meta?.type || '').toUpperCase() === 'TEXT';
            const colExpr = isText ? `"${sortColumn}" COLLATE NOCASE` : `"${sortColumn}"`;
            const tieBreaker = columnNames.includes('id') ? ', "id" DESC' : '';
            query += ` ORDER BY ("${sortColumn}" IS NULL) ASC, ${colExpr} ${effectiveSortDir}${tieBreaker}`;
        }
    }
    query += ` LIMIT ? OFFSET ?`;

    const rows = dbService.query(query, [...params, pageSize, offset]);

    return {
        rows,
        dateColumn,
        sortColumn,
        sortDir: effectiveSortDir,
        totalRows,
        allTimeRows,
        allTimeMinDate,
        allTimeMaxDate,
        page: currentPage,
        pageCount,
        offset
    };
}

// --- Finance ---

/**
 * Returns distinct non-empty account names across `balances` and `transactions`.
 */
export function getFinanceAccounts() {
    const tables = new Set(getTables());
    const seen = new Set();
    const names = [];

    for (const tbl of ['balances', 'transactions']) {
        if (!tables.has(tbl) || !tableHasColumn(tbl, 'account')) continue;
        const rows = dbService.query(
            `SELECT DISTINCT account FROM "${tbl}" WHERE account IS NOT NULL AND TRIM(account) != '' ORDER BY account COLLATE NOCASE ASC`
        );
        for (const r of rows) {
            const nm = String(r.account).trim();
            if (nm && !seen.has(nm)) {
                seen.add(nm);
                names.push(nm);
            }
        }
    }

    return names.sort((a, b) => a.localeCompare(b));
}

/**
 * Returns the latest balance snapshot per distinct `account` (including unnamed `''`) from `balances`.
 */
export function getLatestBalances() {
    const tables = getTables();
    if (!tables.includes('balances')) return [];

    return dbService.query(
        `SELECT b.*
         FROM balances b
         JOIN (
             SELECT IFNULL(account, '') AS acct_key, MAX(timestamp) AS max_ts
             FROM balances
             GROUP BY IFNULL(account, '')
         ) latest ON IFNULL(b.account, '') = latest.acct_key AND b.timestamp = latest.max_ts
         ORDER BY b.account COLLATE NOCASE ASC, b.id DESC`
    ).filter((row, idx, arr) => {
        const key = row.account ?? '';
        return idx === arr.findIndex(r => (r.account ?? '') === key);
    });
}

export function getAccountTransactionCounts() {
    const counts = new Map();
    const tables = getTables();
    if (!tables.includes('transactions')) return counts;
    const rows = dbService.query(
        "SELECT account, COUNT(*) AS count FROM transactions WHERE account IS NOT NULL AND TRIM(account) != '' GROUP BY account"
    );
    for (const r of rows) {
        counts.set(String(r.account).trim(), Number(r.count || 0));
    }
    return counts;
}

export function getBalances({ account = '', startDate, endDate } = {}) {
    const tables = getTables();
    if (!tables.includes('balances')) return [];

    let query = 'SELECT * FROM balances';
    const params = [];
    const conditions = [];

    const acctFilter = account ? String(account).trim() : '';
    if (acctFilter) {
        conditions.push('account = ?');
        params.push(acctFilter);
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
export function getBalancesWindow({ account = '', startTs, endTs } = {}) {
    const tables = getTables();
    if (!tables.includes('balances')) return [];

    const acctFilter = account ? String(account).trim() : '';
    if (startTs == null || endTs == null) {
        return getBalances({ account: acctFilter });
    }

    const acctClause = acctFilter ? ' AND account = ?' : '';
    const priorParams = acctFilter ? [startTs, acctFilter] : [startTs];
    const priorRows = dbService.query(
        `SELECT b.*
         FROM balances b
         JOIN (
             SELECT IFNULL(account, '') AS acct_key, MAX(timestamp) AS max_ts
             FROM balances
             WHERE timestamp < ?${acctClause}
             GROUP BY IFNULL(account, '')
         ) latest ON IFNULL(b.account, '') = latest.acct_key AND b.timestamp = latest.max_ts
         ORDER BY b.timestamp ASC, b.id ASC`,
        priorParams
    );

    const rangeParams = acctFilter ? [startTs, endTs, acctFilter] : [startTs, endTs];
    const rangeRows = dbService.query(
        `SELECT * FROM balances
         WHERE timestamp >= ? AND timestamp <= ?${acctClause}
         ORDER BY timestamp ASC, id ASC`,
        rangeParams
    );

    return priorRows.length > 0 ? [...priorRows, ...rangeRows] : rangeRows;
}

export function getTransactionCategories({ account = '' } = {}) {
    const tables = getTables();
    if (!tables.includes('transactions')) return [];

    const conditions = ["category IS NOT NULL", "TRIM(category) != ''"];
    const params = [];
    const acctFilter = account ? String(account).trim() : '';
    if (acctFilter) {
        conditions.push('account = ?');
        params.push(acctFilter);
    }

    return dbService.query(
        `SELECT DISTINCT category FROM transactions WHERE ${conditions.join(' AND ')} ORDER BY category ASC`,
        params
    ).map(r => r.category);
}

export function getTransactions({ account = '', category, search = '', startDate, endDate, limit = 50 } = {}) {
    const { rows } = getTransactionsPage({
        account,
        category,
        search,
        startDate,
        endDate,
        page: 1,
        pageSize: limit || 1000000
    });
    return rows;
}

function _buildTransactionsFilter({ account = '', category = '', search = '', startDate, endDate } = {}) {
    const nonDateParams = [];
    const nonDateConditions = [];

    const acctFilter = account ? String(account).trim() : '';
    if (acctFilter) {
        nonDateConditions.push('account = ?');
        nonDateParams.push(acctFilter);
    }

    if (category && category !== 'All') {
        nonDateConditions.push('category = ?');
        nonDateParams.push(category);
    }

    const tokens = tokenizeSearchQuery(search);
    if (tokens.length > 0) {
        const tokenClause = buildSqlTokenClause([
            'description',
            'account',
            'category',
            'note',
            'status',
            'transaction_id',
            'currency',
            "PRINTF('%.2f', ABS(COALESCE(amount_cents, 0)) / 100.0)",
            'CAST(ABS(COALESCE(amount_cents, 0)) AS TEXT)'
        ], tokens, { timestampColumns: ['timestamp'] });
        if (tokenClause.sql) {
            nonDateConditions.push(tokenClause.sql);
            nonDateParams.push(...tokenClause.params);
        }
    }

    const conditions = [...nonDateConditions];
    const params = [...nonDateParams];
    const hasDateFilter = Boolean(startDate && endDate);
    if (hasDateFilter) {
        conditions.unshift('timestamp >= ? AND timestamp <= ?');
        params.unshift(
            new Date(startDate + 'T00:00:00').getTime(),
            new Date(endDate + 'T23:59:59.999').getTime()
        );
    }

    const where = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
    return { where, params, nonDateConditions, nonDateParams, hasDateFilter };
}

/**
 * Fetches a `[offset, offset + limit)` slice of transactions matching the active window and filters
 * without re-running summary/all-time aggregate queries, used by virtualized scrolling in FinanceView.
 */
export function getTransactionsSlice({
    account = '',
    category = '',
    search = '',
    startDate,
    endDate,
    offset = 0,
    limit = 200
} = {}) {
    const tables = getTables();
    if (!tables.includes('transactions')) return [];

    const { where, params } = _buildTransactionsFilter({ account, category, search, startDate, endDate });
    return dbService.query(
        `SELECT * FROM transactions${where} ORDER BY timestamp DESC, id DESC LIMIT ? OFFSET ?`,
        [...params, Math.max(1, limit), Math.max(0, offset)]
    );
}

export function getTransactionsPage({
    account = '',
    category = '',
    search = '',
    startDate,
    endDate,
    page = 1,
    pageSize = 50
} = {}) {
    const tables = getTables();
    if (!tables.includes('transactions')) {
        return {
            rows: [],
            totalRows: 0,
            allTimeRows: 0,
            allTimeMinDate: null,
            allTimeMaxDate: null,
            page: 1,
            pageCount: 1,
            offset: 0,
            netByCurrency: []
        };
    }

    const {
        where,
        params,
        nonDateConditions,
        nonDateParams,
        hasDateFilter
    } = _buildTransactionsFilter({ account, category, search, startDate, endDate });

    const summaryRows = dbService.query(
        `SELECT COALESCE(UPPER(NULLIF(TRIM(currency), '')), 'USD') AS currency,
                COUNT(*) AS count,
                COALESCE(SUM(amount_cents), 0) AS net_cents
         FROM transactions${where}
         GROUP BY COALESCE(UPPER(NULLIF(TRIM(currency), '')), 'USD')
         ORDER BY count DESC, currency ASC`,
        params
    );

    let totalRows = 0;
    const netByCurrency = summaryRows.map(r => {
        const count = Number(r.count || 0);
        totalRows += count;
        return {
            currency: r.currency || 'USD',
            count,
            netCents: Number(r.net_cents || 0)
        };
    });

    let allTimeRows = totalRows;
    let allTimeMinDate = null;
    let allTimeMaxDate = null;
    if (hasDateFilter) {
        const nonDateWhere = nonDateConditions.length > 0 ? ` WHERE ${nonDateConditions.join(' AND ')}` : '';
        const allTimeRes = dbService.query(
            `SELECT COUNT(*) AS count, MIN(timestamp) AS min_ts, MAX(timestamp) AS max_ts FROM transactions${nonDateWhere}`,
            nonDateParams
        );
        if (allTimeRes.length > 0) {
            allTimeRows = Number(allTimeRes[0].count || 0);
            allTimeMinDate = allTimeRes[0].min_ts !== null && allTimeRes[0].min_ts !== undefined
                ? formatLocalDate(Number(allTimeRes[0].min_ts))
                : null;
            allTimeMaxDate = allTimeRes[0].max_ts !== null && allTimeRes[0].max_ts !== undefined
                ? formatLocalDate(Number(allTimeRes[0].max_ts))
                : null;
        }
    }

    const pageCount = Math.max(1, Math.ceil(totalRows / pageSize));
    const currentPage = Math.min(Math.max(1, page), pageCount);
    const offset = (currentPage - 1) * pageSize;

    const rows = dbService.query(
        `SELECT * FROM transactions${where} ORDER BY timestamp DESC, id DESC LIMIT ? OFFSET ?`,
        [...params, pageSize, offset]
    );

    return {
        rows,
        totalRows,
        allTimeRows,
        allTimeMinDate,
        allTimeMaxDate,
        page: currentPage,
        pageCount,
        offset,
        netByCurrency
    };
}

// Windows up to 45 inclusive calendar days (~1.5 months, covering 28..31-day months and the
// "Last 30 days" preset) render daily bars; wider windows aggregate by calendar month.
export const CASHFLOW_DAILY_MAX_DAYS = 45;

// Inter-account transfer matching window: up to 5 local calendar days apart (+1h for fall-back DST).
export const TRANSFER_MAX_DIFF_MS = 5 * 86400000 + 3600000;

function countInclusiveCalendarDays(startDateStr, endDateStr) {
    if (!startDateStr || !endDateStr) return null;
    const sParts = String(startDateStr).split('-').map(Number);
    const eParts = String(endDateStr).split('-').map(Number);
    if (sParts.length !== 3 || eParts.length !== 3 || sParts.some(Number.isNaN) || eParts.some(Number.isNaN)) {
        return null;
    }
    const startUtc = Date.UTC(sParts[0], sParts[1] - 1, sParts[2]);
    const endUtc = Date.UTC(eParts[0], eParts[1] - 1, eParts[2]);
    return Math.abs(Math.round((endUtc - startUtc) / 86400000)) + 1;
}

export function resolveCashflowInterval(startDate, endDate) {
    const days = countInclusiveCalendarDays(startDate, endDate);
    if (days === null) return 'monthly';
    return days <= CASHFLOW_DAILY_MAX_DAYS ? 'daily' : 'monthly';
}

function toFifteenMinSlotTs(ts) {
    return ts >= 0
        ? Math.trunc(ts / 900000) * 900000
        : Math.trunc((ts - 899999) / 900000) * 900000;
}

/**
 * Identifies 1-to-1 inter-account transfer legs (equal magnitude, opposite sign, same currency,
 * distinct non-empty accounts, within `TRANSFER_MAX_DIFF_MS`) using closest-timestamp greedy pairing.
 * Scans a padding margin around `[rangeStartTs, rangeEndTs]` so transfers straddling a window
 * boundary still pair accurately even when only one leg falls inside the active date window.
 */
function _findMatchedTransferLegs(rangeStartTs, rangeEndTs) {
    const hasBounds = rangeStartTs !== null && rangeEndTs !== null;
    const posRangeSql = hasBounds ? ' AND timestamp >= ? AND timestamp <= ?' : '';
    const posMargin = 2 * TRANSFER_MAX_DIFF_MS;
    const negMargin = 3 * TRANSFER_MAX_DIFF_MS;
    const posParams = hasBounds ? [rangeStartTs - posMargin, rangeEndTs + posMargin] : [];

    const posRows = dbService.query(
        `SELECT id,
                timestamp,
                amount_cents,
                LOWER(TRIM(account)) AS acct,
                COALESCE(UPPER(NULLIF(TRIM(currency), '')), 'USD') AS cur
         FROM transactions
         WHERE timestamp IS NOT NULL
           AND amount_cents > 0
           AND account IS NOT NULL
           AND TRIM(account) != ''${posRangeSql}
         ORDER BY timestamp ASC, id ASC`,
        posParams
    );

    if (posRows.length === 0) return [];

    const negRangeSql = hasBounds ? ' AND timestamp >= ? AND timestamp <= ?' : '';
    const negParams = hasBounds
        ? [rangeStartTs - negMargin, rangeEndTs + negMargin, rangeStartTs - posMargin, rangeEndTs + posMargin]
        : [];

    const negRows = dbService.query(
        `SELECT id,
                timestamp,
                -amount_cents AS abs_cents,
                LOWER(TRIM(account)) AS acct,
                COALESCE(UPPER(NULLIF(TRIM(currency), '')), 'USD') AS cur
         FROM transactions
         WHERE timestamp IS NOT NULL
           AND amount_cents < 0
           AND account IS NOT NULL
           AND TRIM(account) != ''${negRangeSql}
           AND -amount_cents IN (
               SELECT DISTINCT amount_cents
               FROM transactions
               WHERE timestamp IS NOT NULL
                 AND amount_cents > 0
                 AND account IS NOT NULL
                 AND TRIM(account) != ''${posRangeSql}
           )
         ORDER BY timestamp ASC, id ASC`,
        negParams
    );

    if (negRows.length === 0) return [];

    const negByKey = new Map();
    for (let i = 0; i < negRows.length; i++) {
        const n = negRows[i];
        const key = `${n.cur}:${n.abs_cents}`;
        let list = negByKey.get(key);
        if (!list) {
            list = [];
            negByKey.set(key, list);
        }
        list.push(n);
    }

    const candidates = [];
    const leftIdxByKey = new Map();
    for (let i = 0; i < posRows.length; i++) {
        const p = posRows[i];
        const key = `${p.cur}:${p.amount_cents}`;
        const negs = negByKey.get(key);
        if (!negs) continue;

        let lo = leftIdxByKey.get(key) || 0;
        const minNegTs = p.timestamp - TRANSFER_MAX_DIFF_MS;
        const maxNegTs = p.timestamp + TRANSFER_MAX_DIFF_MS;
        while (lo < negs.length && negs[lo].timestamp < minNegTs) {
            lo++;
        }
        leftIdxByKey.set(key, lo);

        for (let j = lo; j < negs.length && negs[j].timestamp <= maxNegTs; j++) {
            const n = negs[j];
            if (n.acct !== p.acct) {
                candidates.push({
                    pos: p,
                    neg: n,
                    diff: Math.abs(p.timestamp - n.timestamp),
                    minTs: Math.min(p.timestamp, n.timestamp)
                });
            }
        }
    }

    if (candidates.length === 0) return [];

    candidates.sort((a, b) =>
        (a.diff - b.diff) ||
        (a.minTs - b.minTs) ||
        (a.pos.id - b.pos.id) ||
        (a.neg.id - b.neg.id)
    );

    const matchedIds = new Set();
    const matchedLegs = [];
    for (let i = 0; i < candidates.length; i++) {
        const { pos, neg } = candidates[i];
        if (matchedIds.has(pos.id) || matchedIds.has(neg.id)) continue;
        matchedIds.add(pos.id);
        matchedIds.add(neg.id);
        matchedLegs.push(
            {
                id: pos.id,
                timestamp: pos.timestamp,
                absCents: Number(pos.amount_cents),
                currency: pos.cur,
                isIncome: true
            },
            {
                id: neg.id,
                timestamp: neg.timestamp,
                absCents: Number(neg.abs_cents),
                currency: neg.cur,
                isIncome: false
            }
        );
    }

    return matchedLegs;
}

/**
 * Sums income and expenses per local calendar month (or per local calendar day when the active
 * window is close to a month, `<= CASHFLOW_DAILY_MAX_DAYS`), excluding inter-account transfers.
 */
export function getIncomeExpenseSeries({
    account = '',
    category = '',
    search = '',
    startDate,
    endDate
} = {}) {
    let normStart = startDate || null;
    let normEnd = endDate || null;
    if (normStart && normEnd && normStart > normEnd) {
        [normStart, normEnd] = [normEnd, normStart];
    }

    const tables = getTables();
    if (!tables.includes('transactions')) {
        return {
            interval: resolveCashflowInterval(normStart, normEnd),
            startDate: normStart,
            endDate: normEnd,
            currencies: [],
            currencyStats: {},
            buckets: [],
            excludedTransferCount: 0
        };
    }

    const {
        where,
        params,
        nonDateConditions,
        nonDateParams,
        hasDateFilter
    } = _buildTransactionsFilter({
        account,
        category,
        search,
        startDate: normStart,
        endDate: normEnd
    });

    const rangeStartTs = hasDateFilter ? new Date(normStart + 'T00:00:00').getTime() : null;
    const rangeEndTs = hasDateFilter ? new Date(normEnd + 'T23:59:59.999').getTime() : null;

    const extraCond = 'timestamp IS NOT NULL AND COALESCE(amount_cents, 0) != 0';
    const slotWhere = where ? `${where} AND ${extraCond}` : ` WHERE ${extraCond}`;
    const slotRows = dbService.query(
        `SELECT (CASE WHEN timestamp >= 0 THEN (timestamp / 900000) * 900000 ELSE ((timestamp - 899999) / 900000) * 900000 END) AS slot_ts,
                COALESCE(UPPER(NULLIF(TRIM(currency), '')), 'USD') AS currency,
                COALESCE(SUM(CASE WHEN amount_cents > 0 THEN amount_cents ELSE 0 END), 0) AS income_cents,
                COALESCE(SUM(CASE WHEN amount_cents < 0 THEN -amount_cents ELSE 0 END), 0) AS expense_cents
         FROM transactions${slotWhere}
         GROUP BY slot_ts, COALESCE(UPPER(NULLIF(TRIM(currency), '')), 'USD')
         ORDER BY slot_ts ASC, currency ASC`,
        params
    );

    if (slotRows.length === 0) {
        return {
            interval: resolveCashflowInterval(normStart, normEnd),
            startDate: normStart,
            endDate: normEnd,
            currencies: [],
            currencyStats: {},
            buckets: [],
            excludedTransferCount: 0
        };
    }

    const slotMap = new Map();
    for (let i = 0; i < slotRows.length; i++) {
        const r = slotRows[i];
        const slotTs = Number(r.slot_ts);
        const cur = r.currency || 'USD';
        slotMap.set(`${slotTs}:${cur}`, {
            slotTs,
            currency: cur,
            incomeCents: Number(r.income_cents || 0),
            expenseCents: Number(r.expense_cents || 0)
        });
    }

    const allMatchedLegs = _findMatchedTransferLegs(rangeStartTs, rangeEndTs);
    let inRangeLegs = hasDateFilter
        ? allMatchedLegs.filter(l => l.timestamp >= rangeStartTs && l.timestamp <= rangeEndTs)
        : allMatchedLegs;

    if (inRangeLegs.length > 0 && nonDateConditions.length > 0) {
        const matchingFilterIds = new Set();
        const extraFilterSql = nonDateConditions.join(' AND ');
        const CHUNK_SIZE = 400;
        for (let offset = 0; offset < inRangeLegs.length; offset += CHUNK_SIZE) {
            const slice = inRangeLegs.slice(offset, offset + CHUNK_SIZE);
            const placeholders = slice.map(() => '?').join(', ');
            const rows = dbService.query(
                `SELECT id FROM transactions WHERE id IN (${placeholders}) AND (${extraFilterSql})`,
                [...slice.map(l => l.id), ...nonDateParams]
            );
            for (let j = 0; j < rows.length; j++) {
                matchingFilterIds.add(rows[j].id);
            }
        }
        inRangeLegs = inRangeLegs.filter(l => matchingFilterIds.has(l.id));
    }

    for (let i = 0; i < inRangeLegs.length; i++) {
        const leg = inRangeLegs[i];
        const slotTs = toFifteenMinSlotTs(leg.timestamp);
        const entry = slotMap.get(`${slotTs}:${leg.currency}`);
        if (!entry) continue;
        if (leg.isIncome) {
            entry.incomeCents = Math.max(0, entry.incomeCents - leg.absCents);
        } else {
            entry.expenseCents = Math.max(0, entry.expenseCents - leg.absCents);
        }
    }

    const activeSlots = [];
    let minSlotTs = Infinity;
    let maxSlotTs = -Infinity;
    for (const entry of slotMap.values()) {
        if (entry.incomeCents > 0 || entry.expenseCents > 0) {
            activeSlots.push(entry);
            if (entry.slotTs < minSlotTs) minSlotTs = entry.slotTs;
            if (entry.slotTs > maxSlotTs) maxSlotTs = entry.slotTs;
        }
    }

    const effectiveStart = normStart || (Number.isFinite(minSlotTs) ? formatLocalDate(minSlotTs) : null);
    const effectiveEnd = normEnd || (Number.isFinite(maxSlotTs) ? formatLocalDate(maxSlotTs) : null);
    const interval = resolveCashflowInterval(effectiveStart, effectiveEnd);

    if (activeSlots.length === 0) {
        return {
            interval,
            startDate: effectiveStart,
            endDate: effectiveEnd,
            currencies: [],
            currencyStats: {},
            buckets: [],
            excludedTransferCount: inRangeLegs.length
        };
    }

    const bucketMap = new Map(); // bucketTs -> Map<currency, { incomeCents, expenseCents }>
    for (let i = 0; i < activeSlots.length; i++) {
        const { slotTs, currency, incomeCents, expenseCents } = activeSlots[i];
        const d = new Date(slotTs);
        const bucketTs = interval === 'daily'
            ? new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
            : new Date(d.getFullYear(), d.getMonth(), 1).getTime();

        let byCur = bucketMap.get(bucketTs);
        if (!byCur) {
            byCur = new Map();
            bucketMap.set(bucketTs, byCur);
        }
        let sums = byCur.get(currency);
        if (!sums) {
            sums = { incomeCents: 0, expenseCents: 0 };
            byCur.set(currency, sums);
        }
        sums.incomeCents += incomeCents;
        sums.expenseCents += expenseCents;
    }

    const currencyStats = {};
    for (const byCur of bucketMap.values()) {
        for (const [cur, { incomeCents, expenseCents }] of byCur.entries()) {
            if (incomeCents <= 0 && expenseCents <= 0) continue;
            let stat = currencyStats[cur];
            if (!stat) {
                stat = { activeBuckets: 0, totalIncomeCents: 0, totalExpenseCents: 0 };
                currencyStats[cur] = stat;
            }
            stat.activeBuckets += 1;
            stat.totalIncomeCents += incomeCents;
            stat.totalExpenseCents += expenseCents;
        }
    }

    const currencies = Object.keys(currencyStats).sort((a, b) => {
        const sa = currencyStats[a];
        const sb = currencyStats[b];
        if (sb.activeBuckets !== sa.activeBuckets) return sb.activeBuckets - sa.activeBuckets;
        const volDiff = (sb.totalIncomeCents + sb.totalExpenseCents) - (sa.totalIncomeCents + sa.totalExpenseCents);
        if (volDiff !== 0) return volDiff;
        if (a === 'USD') return -1;
        if (b === 'USD') return 1;
        return a.localeCompare(b);
    });

    const sortedBucketTimestamps = Array.from(bucketMap.keys()).sort((a, b) => a - b);
    const buckets = sortedBucketTimestamps.map(bucketTs => {
        const byCur = bucketMap.get(bucketTs);
        const point = { timestamp: bucketTs };
        for (let i = 0; i < currencies.length; i++) {
            const cur = currencies[i];
            const sums = byCur.get(cur);
            const incCents = sums ? sums.incomeCents : 0;
            const expCents = sums ? sums.expenseCents : 0;
            point[`inc_${cur}`] = incCents > 0 ? minorUnitsToMajor(incCents, cur) : 0;
            point[`exp_${cur}`] = expCents > 0 ? minorUnitsToMajor(expCents, cur) : 0;
        }
        return point;
    });

    return {
        interval,
        startDate: effectiveStart,
        endDate: effectiveEnd,
        currencies,
        currencyStats,
        buckets,
        excludedTransferCount: inRangeLegs.length
    };
}

// --- Finance: Orders ---

export function getOrderWebsites() {
    const tables = getTables();
    if (!tables.includes('orders')) return [];
    return dbService.query(
        `SELECT website,
                COUNT(*) AS item_count,
                COUNT(DISTINCT COALESCE(NULLIF(TRIM(order_id), ''), 'item-' || id)) AS order_count
         FROM orders
         WHERE website IS NOT NULL AND TRIM(website) != ''
         GROUP BY website
         ORDER BY item_count DESC, website COLLATE NOCASE ASC`
    ).map(r => ({
        website: String(r.website).trim(),
        itemCount: Number(r.item_count || 0),
        orderCount: Number(r.order_count || 0)
    }));
}

export function getOrderCategories({ website = '' } = {}) {
    const tables = getTables();
    if (!tables.includes('orders')) return [];
    const conditions = ["category IS NOT NULL", "TRIM(category) != ''"];
    const params = [];
    const siteFilter = website ? String(website).trim() : '';
    if (siteFilter) {
        conditions.push('website = ?');
        params.push(siteFilter);
    }
    return dbService.query(
        `SELECT DISTINCT category FROM orders WHERE ${conditions.join(' AND ')} ORDER BY category COLLATE NOCASE ASC`,
        params
    ).map(r => r.category);
}

function _buildOrdersFilter({ website = '', category = '', search = '', startDate, endDate } = {}) {
    const nonDateParams = [];
    const nonDateConditions = [];

    const siteFilter = website ? String(website).trim() : '';
    if (siteFilter) {
        nonDateConditions.push('website = ?');
        nonDateParams.push(siteFilter);
    }

    if (category && category !== 'All') {
        nonDateConditions.push('category = ?');
        nonDateParams.push(category);
    }

    const tokens = tokenizeSearchQuery(search);
    if (tokens.length > 0) {
        const tokenClause = buildSqlTokenClause([
            'product_name',
            'order_id',
            'asin',
            'category',
            'website',
            'note',
            'status',
            'condition',
            'currency',
            'order_type',
            "PRINTF('%.2f', ABS(COALESCE(total_amount_cents, 0)) / 100.0)",
            'CAST(ABS(COALESCE(total_amount_cents, 0)) AS TEXT)'
        ], tokens, { timestampColumns: ['timestamp', 'ship_timestamp'] });
        if (tokenClause.sql) {
            nonDateConditions.push(tokenClause.sql);
            nonDateParams.push(...tokenClause.params);
        }
    }

    const conditions = [...nonDateConditions];
    const params = [...nonDateParams];
    let normStart = startDate || null;
    let normEnd = endDate || null;
    if (normStart && normEnd && normStart > normEnd) {
        [normStart, normEnd] = [normEnd, normStart];
    }
    const hasDateFilter = Boolean(normStart && normEnd);
    if (hasDateFilter) {
        conditions.unshift('timestamp >= ? AND timestamp <= ?');
        params.unshift(
            new Date(normStart + 'T00:00:00').getTime(),
            new Date(normEnd + 'T23:59:59.999').getTime()
        );
    }

    const where = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
    return { where, params, nonDateConditions, nonDateParams, hasDateFilter, tokens, normStart, normEnd };
}

export function getOrdersSummary({ website = '', category = '', search = '', startDate, endDate } = {}) {
    const tables = getTables();
    if (!tables.includes('orders')) {
        return {
            totalItems: 0,
            totalQuantity: 0,
            distinctOrders: 0,
            spendByCurrency: [],
            topCategories: [],
            interval: resolveCashflowInterval(startDate, endDate),
            startDate: startDate || null,
            endDate: endDate || null,
            currencies: [],
            buckets: []
        };
    }

    const { where, params, normStart, normEnd } = _buildOrdersFilter({
        website,
        category,
        search,
        startDate,
        endDate
    });

    const overallRow = dbService.query(
        `SELECT COUNT(*) AS item_count,
                COALESCE(SUM(COALESCE(quantity, 1)), 0) AS total_qty,
                COUNT(DISTINCT COALESCE(NULLIF(TRIM(order_id), ''), 'item-' || id)) AS order_count
         FROM orders${where}`,
        params
    )[0] || {};

    const totalItems = Number(overallRow.item_count || 0);
    const totalQuantity = Number(overallRow.total_qty || 0);
    const distinctOrders = Number(overallRow.order_count || 0);

    const byCurrencyRows = dbService.query(
        `SELECT COALESCE(UPPER(NULLIF(TRIM(currency), '')), 'USD') AS currency,
                COUNT(*) AS item_count,
                COUNT(DISTINCT COALESCE(NULLIF(TRIM(order_id), ''), 'item-' || id)) AS order_count,
                COALESCE(SUM(COALESCE(total_amount_cents, 0)), 0) AS total_cents,
                COALESCE(SUM(COALESCE(tax_cents, 0)), 0) AS tax_cents,
                COALESCE(SUM(COALESCE(discount_cents, 0)), 0) AS discount_cents
         FROM orders${where}
         GROUP BY COALESCE(UPPER(NULLIF(TRIM(currency), '')), 'USD')
         ORDER BY item_count DESC, currency ASC`,
        params
    );

    const spendByCurrency = byCurrencyRows.map(r => ({
        currency: r.currency || 'USD',
        itemCount: Number(r.item_count || 0),
        orderCount: Number(r.order_count || 0),
        totalCents: Number(r.total_cents || 0),
        taxCents: Number(r.tax_cents || 0),
        discountCents: Number(r.discount_cents || 0)
    }));

    const catCond = "category IS NOT NULL AND TRIM(category) != ''";
    const catWhere = where ? `${where} AND ${catCond}` : ` WHERE ${catCond}`;
    const topCategories = dbService.query(
        `SELECT category,
                COUNT(*) AS item_count,
                COALESCE(UPPER(NULLIF(TRIM(currency), '')), 'USD') AS currency,
                COALESCE(SUM(COALESCE(total_amount_cents, 0)), 0) AS total_cents
         FROM orders${catWhere}
         GROUP BY category, COALESCE(UPPER(NULLIF(TRIM(currency), '')), 'USD')
         ORDER BY total_cents DESC, item_count DESC, category ASC
         LIMIT 8`,
        params
    ).map(r => ({
        category: r.category,
        itemCount: Number(r.item_count || 0),
        currency: r.currency || 'USD',
        totalCents: Number(r.total_cents || 0)
    }));

    const slotCond = 'timestamp IS NOT NULL';
    const slotWhere = where ? `${where} AND ${slotCond}` : ` WHERE ${slotCond}`;
    const slotRows = dbService.query(
        `SELECT (CASE WHEN timestamp >= 0 THEN (timestamp / 900000) * 900000 ELSE ((timestamp - 899999) / 900000) * 900000 END) AS slot_ts,
                COALESCE(UPPER(NULLIF(TRIM(currency), '')), 'USD') AS currency,
                COALESCE(SUM(COALESCE(total_amount_cents, 0)), 0) AS spend_cents,
                COUNT(*) AS item_count
         FROM orders${slotWhere}
         GROUP BY slot_ts, COALESCE(UPPER(NULLIF(TRIM(currency), '')), 'USD')
         ORDER BY slot_ts ASC, currency ASC`,
        params
    );

    let minSlotTs = Infinity;
    let maxSlotTs = -Infinity;
    for (let i = 0; i < slotRows.length; i++) {
        const st = Number(slotRows[i].slot_ts);
        if (st < minSlotTs) minSlotTs = st;
        if (st > maxSlotTs) maxSlotTs = st;
    }

    const effectiveStart = normStart || (Number.isFinite(minSlotTs) ? formatLocalDate(minSlotTs) : null);
    const effectiveEnd = normEnd || (Number.isFinite(maxSlotTs) ? formatLocalDate(maxSlotTs) : null);
    const interval = resolveCashflowInterval(effectiveStart, effectiveEnd);

    const bucketMap = new Map();
    const currenciesSet = new Set();
    for (let i = 0; i < slotRows.length; i++) {
        const r = slotRows[i];
        const slotTs = Number(r.slot_ts);
        const cur = r.currency || 'USD';
        const spendCents = Number(r.spend_cents || 0);
        const itemCount = Number(r.item_count || 0);
        currenciesSet.add(cur);

        const d = new Date(slotTs);
        const bucketTs = interval === 'daily'
            ? new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
            : new Date(d.getFullYear(), d.getMonth(), 1).getTime();

        let entry = bucketMap.get(bucketTs);
        if (!entry) {
            entry = { itemCount: 0, byCur: new Map() };
            bucketMap.set(bucketTs, entry);
        }
        entry.itemCount += itemCount;
        entry.byCur.set(cur, (entry.byCur.get(cur) || 0) + spendCents);
    }

    const currencies = Array.from(currenciesSet).sort((a, b) => (
        a === 'USD' ? -1 : b === 'USD' ? 1 : a.localeCompare(b)
    ));
    const sortedTs = Array.from(bucketMap.keys()).sort((a, b) => a - b);
    const buckets = sortedTs.map(bucketTs => {
        const entry = bucketMap.get(bucketTs);
        const point = {
            timestamp: bucketTs,
            itemCount: entry.itemCount
        };
        for (let i = 0; i < currencies.length; i++) {
            const cur = currencies[i];
            const cents = entry.byCur.get(cur) || 0;
            point[`spend_${cur}`] = cents > 0 ? minorUnitsToMajor(cents, cur) : 0;
        }
        return point;
    });

    return {
        totalItems,
        totalQuantity,
        distinctOrders,
        spendByCurrency,
        topCategories,
        interval,
        startDate: effectiveStart,
        endDate: effectiveEnd,
        currencies,
        buckets
    };
}

export function getOrdersPage({
    website = '',
    category = '',
    search = '',
    startDate,
    endDate,
    page = 1,
    pageSize = 50
} = {}) {
    const safePageSize = Math.max(1, Math.min(200, Number(pageSize) || 50));
    const tables = getTables();
    if (!tables.includes('orders')) {
        return {
            rows: [],
            totalRows: 0,
            distinctOrders: 0,
            allTimeRows: 0,
            allTimeMinDate: null,
            allTimeMaxDate: null,
            page: 1,
            pageCount: 1,
            offset: 0,
            spendByCurrency: [],
            tokens: []
        };
    }

    const {
        where,
        params,
        nonDateConditions,
        nonDateParams,
        hasDateFilter,
        tokens
    } = _buildOrdersFilter({ website, category, search, startDate, endDate });

    const countRow = dbService.query(
        `SELECT COUNT(*) AS count,
                COUNT(DISTINCT COALESCE(NULLIF(TRIM(order_id), ''), 'item-' || id)) AS order_count
         FROM orders${where}`,
        params
    )[0] || {};
    const totalRows = Number(countRow.count || 0);
    const distinctOrders = Number(countRow.order_count || 0);

    const spendByCurrency = dbService.query(
        `SELECT COALESCE(UPPER(NULLIF(TRIM(currency), '')), 'USD') AS currency,
                COUNT(*) AS count,
                COALESCE(SUM(COALESCE(total_amount_cents, 0)), 0) AS total_cents
         FROM orders${where}
         GROUP BY COALESCE(UPPER(NULLIF(TRIM(currency), '')), 'USD')
         ORDER BY count DESC, currency ASC`,
        params
    ).map(r => ({
        currency: r.currency || 'USD',
        count: Number(r.count || 0),
        totalCents: Number(r.total_cents || 0)
    }));

    let allTimeRows = totalRows;
    let allTimeMinDate = null;
    let allTimeMaxDate = null;
    if (hasDateFilter) {
        const nonDateWhere = nonDateConditions.length > 0 ? ` WHERE ${nonDateConditions.join(' AND ')}` : '';
        const allTimeRes = dbService.query(
            `SELECT COUNT(*) AS count, MIN(timestamp) AS min_ts, MAX(timestamp) AS max_ts FROM orders${nonDateWhere}`,
            nonDateParams
        );
        if (allTimeRes.length > 0) {
            allTimeRows = Number(allTimeRes[0].count || 0);
            allTimeMinDate = allTimeRes[0].min_ts !== null && allTimeRes[0].min_ts !== undefined
                ? formatLocalDate(Number(allTimeRes[0].min_ts))
                : null;
            allTimeMaxDate = allTimeRes[0].max_ts !== null && allTimeRes[0].max_ts !== undefined
                ? formatLocalDate(Number(allTimeRes[0].max_ts))
                : null;
        }
    }

    const pageCount = Math.max(1, Math.ceil(totalRows / safePageSize));
    const currentPage = Math.min(Math.max(1, Math.floor(Number(page) || 1)), pageCount);
    const offset = (currentPage - 1) * safePageSize;

    const rows = totalRows > 0
        ? dbService.query(
            `SELECT * FROM orders${where} ORDER BY timestamp DESC, id DESC LIMIT ? OFFSET ?`,
            [...params, safePageSize, offset]
        )
        : [];

    return {
        rows,
        totalRows,
        distinctOrders,
        allTimeRows,
        allTimeMinDate,
        allTimeMaxDate,
        page: currentPage,
        pageCount,
        offset,
        spendByCurrency,
        tokens
    };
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
 * Lists distinct non-empty property/meter locations across `electricity_hourly`,
 * `gas_daily`, and `water_daily`, ordered by most recent recorded data first.
 */
export function getEnergyLocations() {
    const tables = new Set(getTables());
    const byLoc = new Map();

    const recordLoc = (loc, ts) => {
        const clean = String(loc || '').trim();
        if (!clean) return;
        const prev = byLoc.get(clean);
        if (prev === undefined || ts > prev) {
            byLoc.set(clean, ts);
        }
    };

    if (tables.has('electricity_hourly') && tableHasColumn('electricity_hourly', 'location')) {
        const rows = dbService.query(
            `SELECT location, MAX(timestamp) AS max_ts
             FROM electricity_hourly
             WHERE location IS NOT NULL AND TRIM(location) != ''
             GROUP BY location`
        );
        for (const r of rows) recordLoc(r.location, Number(r.max_ts || 0));
    }

    for (const tbl of ['gas_daily', 'water_daily']) {
        if (!tables.has(tbl) || !tableHasColumn(tbl, 'location')) continue;
        const rows = dbService.query(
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
 * Projects only the columns needed by Energy charts and computes `net_grid_kwh`
 * directly in SQLite so multi-year `electricity_hourly` slices never allocate
 * duplicate 80k-object arrays in JS.
 */
export function getElectricitySeries(startDate, endDate, { location = '' } = {}) {
    const tables = getTables();
    if (!tables.includes('electricity_hourly')) return [];

    const hasLocCol = tableHasColumn('electricity_hourly', 'location');
    const locFilter = hasLocCol && location ? String(location).trim() : '';
    const conds = [];
    const params = [];

    if (startDate && endDate) {
        conds.push('timestamp >= ? AND timestamp <= ?');
        params.push(
            new Date(startDate + 'T00:00:00').getTime(),
            new Date(endDate + 'T23:59:59.999').getTime()
        );
    }
    if (locFilter) {
        conds.push('location = ?');
        params.push(locFilter);
    }

    const whereSql = conds.length > 0 ? ` WHERE ${conds.join(' AND ')}` : '';

    // Utility-only rows (`source = 'pge'`) never measure behind-the-meter solar or home consumption;
    // normalize any legacy zero-defaulted values to NULL so Solar vs Consumption does not flatline at 0 kWh.
    const solarExpr = "CASE WHEN source = 'pge' AND IFNULL(solar_kwh, 0) = 0 AND IFNULL(home_consumption_kwh, 0) = 0 THEN NULL ELSE solar_kwh END";
    const homeExpr = "CASE WHEN source = 'pge' AND IFNULL(solar_kwh, 0) = 0 AND IFNULL(home_consumption_kwh, 0) = 0 THEN NULL ELSE home_consumption_kwh END";

    if (!locFilter && hasLocCol) {
        const locCountRows = dbService.query(
            "SELECT COUNT(DISTINCT IFNULL(location, '')) AS cnt FROM electricity_hourly"
        );
        if (Number(locCountRows[0]?.cnt || 0) > 1) {
            return dbService.query(
                `SELECT timestamp,
                        CASE WHEN COUNT(${solarExpr}) > 0 THEN SUM(${solarExpr}) ELSE NULL END AS solar_kwh,
                        CASE WHEN COUNT(${homeExpr}) > 0 THEN SUM(${homeExpr}) ELSE NULL END AS home_consumption_kwh,
                        SUM(COALESCE(grid_import_kwh, 0) - COALESCE(grid_export_kwh, 0)) AS net_grid_kwh,
                        CASE WHEN COUNT(cost_usd) > 0 THEN SUM(cost_usd) ELSE NULL END AS cost_usd,
                        MAX(note) AS note
                 FROM electricity_hourly${whereSql}
                 GROUP BY timestamp
                 ORDER BY timestamp ASC`,
                params
            );
        }
    }

    return dbService.query(
        `SELECT timestamp,
                location,
                ${solarExpr} AS solar_kwh,
                ${homeExpr} AS home_consumption_kwh,
                (COALESCE(grid_import_kwh, 0) - COALESCE(grid_export_kwh, 0)) AS net_grid_kwh,
                cost_usd,
                note
         FROM electricity_hourly${whereSql}
         ORDER BY timestamp ASC`,
        params
    );
}

/**
 * Queries daily energy/water tables (`gas_daily`, `water_daily`) with optional
 * location filtering and sums across properties when viewing All Locations.
 */
export function getEnergyDailySeries(tableName, startDate, endDate, { location = '' } = {}) {
    const tables = getTables();
    if (!tables.includes(tableName)) return [];

    const hasLocCol = tableHasColumn(tableName, 'location');
    const locFilter = hasLocCol && location ? String(location).trim() : '';
    const conds = [];
    const params = [];

    if (startDate && endDate) {
        conds.push('date >= ? AND date <= ?');
        params.push(startDate, endDate);
    }
    if (locFilter) {
        conds.push('location = ?');
        params.push(locFilter);
    }

    const whereSql = conds.length > 0 ? ` WHERE ${conds.join(' AND ')}` : '';
    let rows;

    if (!locFilter && hasLocCol) {
        const locCountRows = dbService.query(
            `SELECT COUNT(DISTINCT IFNULL(location, '')) AS cnt FROM "${tableName}"`
        );
        if (Number(locCountRows[0]?.cnt || 0) > 1) {
            if (tableName === 'gas_daily') {
                rows = dbService.query(
                    `SELECT date,
                            CASE WHEN COUNT(usage_therms) > 0 THEN SUM(usage_therms) ELSE NULL END AS usage_therms,
                            CASE WHEN COUNT(cost_usd) > 0 THEN SUM(cost_usd) ELSE NULL END AS cost_usd,
                            MAX(note) AS note
                     FROM gas_daily${whereSql}
                     GROUP BY date
                     ORDER BY date ASC`,
                    params
                );
            } else {
                rows = dbService.query(
                    `SELECT date,
                            CASE WHEN COUNT(usage_liters) > 0 THEN SUM(usage_liters) ELSE NULL END AS usage_liters,
                            MAX(note) AS note
                     FROM "${tableName}"${whereSql}
                     GROUP BY date
                     ORDER BY date ASC`,
                    params
                );
            }
            return rows.map(row => ({
                ...row,
                timestamp: parseLocalDate(row.date).getTime()
            }));
        }
    }

    rows = dbService.query(`SELECT * FROM "${tableName}"${whereSql} ORDER BY date ASC`, params);
    return rows.map(row => ({
        ...row,
        timestamp: parseLocalDate(row.date).getTime()
    }));
}

export function getTimeSeriesData(tableName, startDate, endDate, orderBy = 'ASC', { includePrior = false, valueColumn = null } = {}) {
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
        const isSteps = tableName === 'steps';
        return dbService.query(query, params).map(row => {
            const mapped = {
                ...row,
                timestamp: parseLocalDate(row.date).getTime()
            };
            return isSteps ? normalizeStepsRow(mapped) : mapped;
        });
    }

    let startTs = null;
    let endTs = null;
    if (startDate && endDate) {
        startTs = new Date(startDate + 'T00:00:00').getTime();
        endTs = new Date(endDate + 'T23:59:59.999').getTime();
    }

    const rangeRows = getTimestampRangeData(tableName, startTs, endTs, orderBy);
    if (!includePrior || startTs === null || !tableHasColumn(tableName, 'timestamp')) {
        return rangeRows;
    }

    const nonNullClause = valueColumn && tableHasColumn(tableName, valueColumn)
        ? ` AND "${valueColumn}" IS NOT NULL`
        : '';
    const priorRows = dbService.query(
        `SELECT * FROM "${tableName}" WHERE timestamp < ?${nonNullClause} ORDER BY timestamp DESC LIMIT 1`,
        [startTs]
    );
    if (priorRows.length === 0) return rangeRows;
    return String(orderBy).toUpperCase() === 'DESC'
        ? [...rangeRows, ...priorRows]
        : [...priorRows, ...rangeRows];
}

/**
 * Expands an interval row (`visits` or `travels`) into the local calendar day keys ('YYYY-MM-DD')
 * it overlaps within [rangeStartTs, rangeEndTs], using calendar-safe DST stepping.
 */
export function expandVisitDays(visit, rangeStartTs, rangeEndTs) {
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

export const expandPlaceVisitDays = expandVisitDays;

export function getVisitsInRange(startTs, endTs, orderBy = 'DESC') {
    const tables = getTables();
    if (!tables.includes('visits')) return [];

    if (startTs == null || endTs == null) {
        return dbService.query(`SELECT * FROM visits ORDER BY timestamp ${orderBy}`);
    }

    return dbService.query(
        `SELECT * FROM visits WHERE timestamp <= ? AND COALESCE(end_timestamp, timestamp) >= ? ORDER BY timestamp ${orderBy}`,
        [endTs, startTs]
    );
}

export const getPlaceVisitsInRange = getVisitsInRange;

export function getTravelsInRange(startTs, endTs, orderBy = 'DESC') {
    const tables = getTables();
    if (!tables.includes('travels')) return [];

    if (startTs == null || endTs == null) {
        return dbService.query(`SELECT * FROM travels ORDER BY timestamp ${orderBy}`);
    }

    return dbService.query(
        `SELECT * FROM travels WHERE timestamp <= ? AND COALESCE(end_timestamp, timestamp) >= ? ORDER BY timestamp ${orderBy}`,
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
        const isSteps = tableName === 'steps';
        const rows = dbService.query(query, params).map(row => {
            const mapped = {
                ...row,
                timestamp: localNoonTs(row.date)
            };
            return isSteps ? normalizeStepsRow(mapped) : mapped;
        });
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
        if (tableName === 'visits' || tableName === 'travels') {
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

// --- Social / Tweets (SQLite Aggregates & Paginated Search) ---

function buildTweetsFilterConditions({ startDate = null, endDate = null, search = '', filter = 'all' } = {}) {
    const conds = [];
    const params = [];

    if (startDate && endDate) {
        const startObj = parseLocalDate(startDate);
        const endObj = parseLocalDate(endDate);
        endObj.setHours(23, 59, 59, 999);
        conds.push('timestamp >= ?', 'timestamp <= ?');
        params.push(startObj.getTime(), endObj.getTime());
    }

    if (filter === 'original') {
        conds.push("(text IS NULL OR text NOT LIKE 'RT @%')", "(reply_to IS NULL OR reply_to = '')");
    } else if (filter === 'replies') {
        conds.push("(text IS NULL OR text NOT LIKE 'RT @%')", "reply_to IS NOT NULL", "reply_to != ''");
    } else if (filter === 'reposts') {
        conds.push("text LIKE 'RT @%'");
    }

    const tokens = tokenizeSearchQuery(search);
    if (tokens.length > 0) {
        const tc = buildSqlTokenClause(['text', 'reply_to', 'note'], tokens, {
            timestampColumns: ['timestamp']
        });
        if (tc.sql) {
            conds.push(tc.sql);
            params.push(...tc.params);
        }
    }

    return { conds, params, tokens };
}

export function getTweetsSummary(startDate = null, endDate = null) {
    const tables = getTables();
    if (!tables.includes('posts')) {
        return {
            totalPosts: 0,
            allTimePosts: 0,
            originalCount: 0,
            replyCount: 0,
            repostCount: 0,
            totalLikes: 0,
            totalReposts: 0,
            dailyCounts: []
        };
    }

    const allTimePosts = Number(dbService.query('SELECT COUNT(*) AS c FROM posts')[0]?.c || 0);
    const { conds, params } = buildTweetsFilterConditions({ startDate, endDate });
    const whereSql = conds.length > 0 ? ` WHERE ${conds.join(' AND ')}` : '';

    const aggRow = dbService.query(
        `SELECT
            COUNT(*) AS total_posts,
            COALESCE(SUM(CASE WHEN text LIKE 'RT @%' THEN 1 ELSE 0 END), 0) AS repost_count,
            COALESCE(SUM(CASE WHEN (text IS NULL OR text NOT LIKE 'RT @%') AND reply_to IS NOT NULL AND reply_to != '' THEN 1 ELSE 0 END), 0) AS reply_count,
            COALESCE(SUM(CASE WHEN (text IS NULL OR text NOT LIKE 'RT @%') AND (reply_to IS NULL OR reply_to = '') THEN 1 ELSE 0 END), 0) AS original_count,
            COALESCE(SUM(CASE WHEN text IS NULL OR text NOT LIKE 'RT @%' THEN COALESCE(likes, 0) ELSE 0 END), 0) AS total_likes,
            COALESCE(SUM(CASE WHEN text IS NULL OR text NOT LIKE 'RT @%' THEN COALESCE(reposts, 0) ELSE 0 END), 0) AS total_reposts
         FROM posts${whereSql}`,
        params
    )[0] || {};

    const slotConds = [...conds, 'timestamp IS NOT NULL'];
    const slotWhere = ` WHERE ${slotConds.join(' AND ')}`;
    const slotRows = dbService.query(
        `SELECT (CASE WHEN timestamp >= 0 THEN (timestamp / 900000) * 900000 ELSE ((timestamp - 899999) / 900000) * 900000 END) AS slot_ts,
                COUNT(*) AS cnt
         FROM posts${slotWhere}
         GROUP BY slot_ts
         ORDER BY slot_ts ASC`,
        params
    );

    const dailyMap = new Map();
    for (const r of slotRows) {
        const d = new Date(r.slot_ts);
        d.setHours(0, 0, 0, 0);
        const dayTs = d.getTime();
        dailyMap.set(dayTs, (dailyMap.get(dayTs) || 0) + Number(r.cnt || 0));
    }
    const dailyCounts = Array.from(dailyMap.entries(), ([timestamp, count]) => ({ timestamp, count }));

    return {
        totalPosts: Number(aggRow.total_posts || 0),
        allTimePosts,
        originalCount: Number(aggRow.original_count || 0),
        replyCount: Number(aggRow.reply_count || 0),
        repostCount: Number(aggRow.repost_count || 0),
        totalLikes: Number(aggRow.total_likes || 0),
        totalReposts: Number(aggRow.total_reposts || 0),
        dailyCounts
    };
}

export function getTweetsPage({
    startDate = null,
    endDate = null,
    search = '',
    filter = 'all',
    page = 1,
    pageSize = 50
} = {}) {
    const safePageSize = Math.max(1, Math.min(200, Number(pageSize) || 50));
    const tables = getTables();
    if (!tables.includes('posts')) {
        return {
            rows: [],
            totalRows: 0,
            allTimeRows: 0,
            page: 1,
            pageCount: 1,
            pageSize: safePageSize,
            tokens: [],
            ownerHandle: null
        };
    }

    const allTimeRows = Number(dbService.query('SELECT COUNT(*) AS c FROM posts')[0]?.c || 0);
    const { conds, params, tokens } = buildTweetsFilterConditions({ startDate, endDate, search, filter });
    const whereSql = conds.length > 0 ? ` WHERE ${conds.join(' AND ')}` : '';

    const totalRows = Number(dbService.query(`SELECT COUNT(*) AS c FROM posts${whereSql}`, params)[0]?.c || 0);
    const pageCount = Math.max(1, Math.ceil(totalRows / safePageSize));
    const safePage = Math.max(1, Math.min(pageCount, Math.floor(Number(page) || 1)));
    const offset = (safePage - 1) * safePageSize;

    const rawRows = totalRows > 0
        ? dbService.query(
            `SELECT * FROM posts${whereSql} ORDER BY timestamp DESC, id DESC LIMIT ? OFFSET ?`,
            [...params, safePageSize, offset]
        )
        : [];

    const mergedAsc = mergeNoteTweetDuplicates(rawRows);
    const rows = mergedAsc.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0) || (b.id || 0) - (a.id || 0));

    return {
        rows,
        totalRows,
        allTimeRows,
        page: safePage,
        pageCount,
        pageSize: safePageSize,
        tokens,
        ownerHandle: getTwitterOwnerHandle()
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
                if (table === 'visits' || table === 'travels') {
                    let query = `SELECT timestamp, end_timestamp FROM "${table}" WHERE timestamp <= ? AND COALESCE(end_timestamp, timestamp) >= ?`;
                    if (where) query += ` AND (${where})`;
                    scope.queryAll(query, [endTs, startTs]).forEach(row => {
                        expandVisitDays(row, startTs, endTs).forEach(d => days.add(d));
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
 * `activities` IANA timezones, `visits`, and 4-hour bucketed `location` coordinates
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
            'SELECT timestamp, tz_offset_minutes FROM activities WHERE timestamp >= ? AND timestamp <= ? AND tz_offset_minutes IS NOT NULL ORDER BY timestamp ASC',
            [minTs - actPad, maxTs + actPad]
        );
        for (const a of actRows) {
            if (typeof a.tz_offset_minutes === 'number') {
                activitySignals.push({
                    ts: a.timestamp,
                    offset: a.tz_offset_minutes
                });
            }
        }
    }

    const visitSignals = [];
    if (tables.includes('visits')) {
        const visitPad = 36 * 3600000;
        const visits = dbService.query(
            'SELECT timestamp, COALESCE(end_timestamp, timestamp) AS end_ts, lat, lng FROM visits WHERE timestamp <= ? AND COALESCE(end_timestamp, timestamp) >= ? AND lat IS NOT NULL AND lng IS NOT NULL ORDER BY timestamp ASC',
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

        // 1. Direct nearby activity within ±24h with recorded UTC offset
        const nearAct = findNearestByTs(activitySignals, row.timestamp, 24 * 3600000);
        if (nearAct && typeof nearAct.offset === 'number') {
            resolvedOffset = nearAct.offset;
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

        // 4. Multi-day stay bracketed by activities with recorded UTC offset within ±7 days
        if (resolvedOffset === null && activitySignals.length > 0) {
            const weekAct = findNearestByTs(activitySignals, row.timestamp, 7 * 86400000);
            if (weekAct && typeof weekAct.offset === 'number') {
                resolvedOffset = weekAct.offset;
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

    return dbService.query(query, params).map(row => normalizeStepsRow({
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

// --- Cross-Archive & Timeline Search ---

const ACTIVITY_ICON_NAMES = new Set(['running', 'cycling', 'swimming', 'hiking', 'ski', 'multisport']);

function resolveActivityIcon(type) {
    const slug = String(type || '').toLowerCase().replace(/\s+/g, '');
    return ACTIVITY_ICON_NAMES.has(slug) ? slug : 'workout';
}

const TRAVEL_ACTIVITY_LABELS = {
    FLYING: 'Flight',
    IN_TRAIN: 'Train',
    IN_SUBWAY: 'Subway',
    IN_TRAM: 'Tram',
    IN_LIGHT_RAIL: 'Light Rail',
    IN_BUS: 'Bus',
    IN_FERRY: 'Ferry',
    SAILING: 'Sailing',
    BOATING: 'Boating',
    IN_TRANSIT_VEHICLE: 'Transit',
    IN_PASSENGER_VEHICLE: 'Driving',
    IN_VEHICLE: 'Driving',
    IN_TAXI: 'Taxi',
    MOTORCYCLING: 'Motorcycling',
    CYCLING: 'Cycling',
    ON_BICYCLE: 'Cycling',
    WALKING: 'Walking',
    ON_FOOT: 'Walking',
    HIKING: 'Hiking',
    RUNNING: 'Running',
    SKIING: 'Skiing',
    SNOWBOARDING: 'Snowboarding',
    PARKING: 'Parked'
};

export function formatTravelActivityType(activityType) {
    if (!activityType) return 'Travel';
    const raw = String(activityType).trim();
    if (!raw || /^UNKNOWN/i.test(raw)) return 'Travel';
    const upper = raw.toUpperCase();
    if (TRAVEL_ACTIVITY_LABELS[upper]) return TRAVEL_ACTIVITY_LABELS[upper];
    return raw
        .replace(/^IN_/i, '')
        .toLowerCase()
        .replace(/_/g, ' ')
        .replace(/\b\w/g, c => c.toUpperCase());
}

export function formatSemanticPlaceType(semanticType) {
    if (!semanticType) return '';
    const cleaned = String(semanticType)
        .replace(/^(?:TYPE|INFERRED)_/i, '')
        .trim();
    if (!cleaned || /^(?:UNKNOWN|ALIASED_LOCATION|SEARCHED_ADDRESS)$/i.test(cleaned)) {
        return '';
    }
    return cleaned
        .toLowerCase()
        .replace(/_/g, ' ')
        .replace(/\b\w/g, c => c.toUpperCase());
}

function formatSignedCurrencyLabel(amountCents, currency = 'USD') {
    const cur = String(currency || 'USD').toUpperCase();
    const major = minorUnitsToMajor(Number(amountCents || 0), cur);
    try {
        return new Intl.NumberFormat('en-US', {
            style: 'currency',
            currency: cur,
            signDisplay: 'exceptZero'
        }).format(major);
    } catch {
        const prefix = major > 0 ? '+' : '';
        return `${prefix}${major.toFixed(2)} ${cur}`;
    }
}

/**
 * Lists local calendar day keys ('YYYY-MM-DD') in `[startTs, endTs]` containing at least
 * one Timeline-visible event matching `query`, sorted most recent first.
 *
 * @param {string} query
 * @param {number} startTs
 * @param {number} endTs
 * @param {Array<{table: string, where?: string}|string>} [fallbackSources=[]]
 * @returns {string[]}
 */
export function getTimelineMatchingDays(query, startTs, endTs, fallbackSources = []) {
    const tokens = tokenizeSearchQuery(query);
    if (tokens.length === 0) {
        return fallbackSources.length > 0 ? getDaysWithData(fallbackSources, startTs, endTs) : [];
    }

    const tables = new Set(getTables());
    if (!dbService.driver || tables.size === 0) return [];

    const days = new Set();
    const startDay = toDayKey(startTs);
    const endDay = toDayKey(endTs);

    const addSlotRows = (rows) => {
        for (const r of rows) {
            if (r.slot_ts !== null && r.slot_ts !== undefined) {
                const day = toDayKey(Number(r.slot_ts));
                if (day >= startDay && day <= endDay) days.add(day);
            }
        }
    };

    const slotExpr = '(CASE WHEN timestamp >= 0 THEN (timestamp / 900000) * 900000 ELSE ((timestamp - 899999) / 900000) * 900000 END)';

    // Allow searching directly by ISO date fragment (e.g. "2025-07" or "2025-07-14")
    if (fallbackSources.length > 0 && tokens.every(t => /^\d{2,4}(?:-\d{1,2}){0,2}$/.test(t))) {
        for (const d of getDaysWithData(fallbackSources, startTs, endTs)) {
            if (tokens.every(t => d.includes(t))) days.add(d);
        }
    }

    if (tables.has('visits')) {
        const tc = buildSqlTokenClause(['name', 'address', 'semantic_type', 'note'], tokens);
        const visits = dbService.query(
            `SELECT timestamp, end_timestamp FROM visits
             WHERE timestamp <= ? AND COALESCE(end_timestamp, timestamp) >= ? AND ${tc.sql}`,
            [endTs, startTs, ...tc.params]
        );
        for (const visit of visits) {
            for (const d of expandVisitDays(visit, startTs, endTs)) {
                days.add(d);
            }
        }
    }

    if (tables.has('travels')) {
        const tc = buildSqlTokenClause(['activity_type', 'transit_line', 'from_stop', 'to_stop', 'note'], tokens);
        const travelRows = dbService.query(
            `SELECT timestamp, end_timestamp FROM travels
             WHERE timestamp <= ? AND COALESCE(end_timestamp, timestamp) >= ? AND ${tc.sql}`,
            [endTs, startTs, ...tc.params]
        );
        for (const tr of travelRows) {
            for (const d of expandVisitDays(tr, startTs, endTs)) {
                days.add(d);
            }
        }
    }

    if (tables.has('calendar_events')) {
        const occurrences = getCalendarEventsInRange(startTs, endTs, 'ASC');
        for (const ev of occurrences) {
            if (matchesSearchTokens([ev.title, ev.description, ev.location, ev.note], tokens)) {
                days.add(toDayKey(ev.timestamp));
            }
        }
    }

    if (tables.has('dives')) {
        const tc = buildSqlTokenClause(
            ['spot', 'city', 'region', 'country', 'center', 'divers', 'dive_type', 'note'],
            tokens
        );
        addSlotRows(dbService.query(
            `SELECT ${slotExpr} AS slot_ts FROM dives
             WHERE timestamp >= ? AND timestamp <= ? AND ${tc.sql}
             GROUP BY slot_ts`,
            [startTs, endTs, ...tc.params]
        ));
    }

    if (tables.has('activities')) {
        const tc = buildSqlTokenClause(['type', 'note'], tokens);
        addSlotRows(dbService.query(
            `SELECT ${slotExpr} AS slot_ts FROM activities
             WHERE timestamp >= ? AND timestamp <= ?
               AND type IS NOT NULL AND type != 'Walking' AND type != 'Daily Aggregate'
               AND ${tc.sql}
             GROUP BY slot_ts`,
            [startTs, endTs, ...tc.params]
        ));
    }

    if (tables.has('posts')) {
        const tc = buildSqlTokenClause(['text', 'reply_to', 'note'], tokens);
        addSlotRows(dbService.query(
            `SELECT ${slotExpr} AS slot_ts FROM posts
             WHERE timestamp >= ? AND timestamp <= ? AND ${tc.sql}
             GROUP BY slot_ts`,
            [startTs, endTs, ...tc.params]
        ));
    }

    if (tables.has('nutrition_servings')) {
        const tc = buildSqlTokenClause(['food_name', 'meal_group', 'category', 'amount', 'note'], tokens);
        addSlotRows(dbService.query(
            `SELECT ${slotExpr} AS slot_ts FROM nutrition_servings
             WHERE timestamp >= ? AND timestamp <= ? AND ${tc.sql}
             GROUP BY slot_ts`,
            [startTs, endTs, ...tc.params]
        ));
    }

    if (tables.has('nutrition_daily')) {
        const tc = buildSqlTokenClause(['note'], tokens);
        const rows = dbService.query(
            `SELECT DISTINCT date FROM nutrition_daily
             WHERE date >= ? AND date <= ? AND note IS NOT NULL AND TRIM(note) != '' AND ${tc.sql}`,
            [startDay, endDay, ...tc.params]
        );
        for (const r of rows) {
            if (r.date) days.add(r.date);
        }
    }

    if (tables.has('music')) {
        const tc = buildSqlTokenClause(['track_name', 'artist_name', 'album_name', 'note'], tokens);
        addSlotRows(dbService.query(
            `SELECT ${slotExpr} AS slot_ts FROM music
             WHERE timestamp >= ? AND timestamp <= ? AND ${tc.sql}
             GROUP BY slot_ts`,
            [startTs, endTs, ...tc.params]
        ));
    }

    if (tables.has('location')) {
        const tc = buildSqlTokenClause(['activity_type', 'note'], tokens);
        addSlotRows(dbService.query(
            `SELECT ${slotExpr} AS slot_ts FROM location
             WHERE timestamp >= ? AND timestamp <= ?
               AND ((note IS NOT NULL AND TRIM(note) != '') OR (activity_type IS NOT NULL AND TRIM(activity_type) != ''))
               AND ${tc.sql}
             GROUP BY slot_ts`,
            [startTs, endTs, ...tc.params]
        ));
    }

    if (tables.has('steps')) {
        const tc = buildSqlTokenClause(['type', 'note'], tokens);
        const rows = dbService.query(
            `SELECT DISTINCT date FROM steps
             WHERE date >= ? AND date <= ? AND count > 0 AND note IS NOT NULL AND TRIM(note) != '' AND ${tc.sql}`,
            [startDay, endDay, ...tc.params]
        );
        for (const r of rows) {
            if (r.date) days.add(r.date);
        }
    }

    if (tables.has('weight')) {
        const tc = buildSqlTokenClause(['CAST(weight_kg AS TEXT)', 'note'], tokens);
        addSlotRows(dbService.query(
            `SELECT ${slotExpr} AS slot_ts FROM weight
             WHERE timestamp >= ? AND timestamp <= ?
               AND note IS NOT NULL AND TRIM(note) != '' AND ${tc.sql}
             GROUP BY slot_ts`,
            [startTs, endTs, ...tc.params]
        ));
    }

    if (tables.has('sleep')) {
        const tc = buildSqlTokenClause(['note'], tokens);
        addSlotRows(dbService.query(
            `SELECT ${slotExpr} AS slot_ts FROM sleep
             WHERE timestamp >= ? AND timestamp <= ?
               AND note IS NOT NULL AND TRIM(note) != '' AND ${tc.sql}
             GROUP BY slot_ts`,
            [startTs, endTs, ...tc.params]
        ));
    }

    if (tables.has('heart') && tableHasColumn('heart', 'ecg_afib_result')) {
        const ecgCols = ['ecg_afib_result', 'ecg_leads', 'ecg_wear_position', 'note']
            .filter(c => tableHasColumn('heart', c));
        const tc = buildSqlTokenClause(ecgCols, tokens);
        addSlotRows(dbService.query(
            `SELECT ${slotExpr} AS slot_ts FROM heart
             WHERE timestamp >= ? AND timestamp <= ?
               AND ecg_afib_result IS NOT NULL AND TRIM(ecg_afib_result) != ''
               AND ${tc.sql}
             GROUP BY slot_ts`,
            [startTs, endTs, ...tc.params]
        ));
    }

    if (tables.has('orders')) {
        const tc = buildSqlTokenClause(
            ['product_name', 'order_id', 'asin', 'category', 'website', 'note'],
            tokens
        );
        addSlotRows(dbService.query(
            `SELECT ${slotExpr} AS slot_ts FROM orders
             WHERE timestamp >= ? AND timestamp <= ? AND ${tc.sql}
             GROUP BY slot_ts`,
            [startTs, endTs, ...tc.params]
        ));
    }

    return Array.from(days).sort().reverse();
}

let _timelineBoundsCache = null;
let _timelineRollupsCache = null;

let _twitterOwnerHandleCache = null;

/**
 * Infers the archive owner's X/Twitter @handle when any imported post contains a
 * self-authored status/media URL (`x.com/<handle>/status/<post_id>/...`) matching its own `post_id`.
 * Cached by `(driver, mutationVersion)` so timeline batch reads incur zero repeated SQL queries.
 *
 * @returns {string|null}
 */
export function getTwitterOwnerHandle() {
    if (!dbService.driver) return null;
    const token = _getTimelineCacheToken();
    if (_matchesTimelineCacheToken(_twitterOwnerHandleCache, token)) {
        return _twitterOwnerHandleCache.handle;
    }
    let handle = null;
    try {
        const tables = new Set(getTables());
        if (tables.has('posts')) {
            const rows = dbService.query(
                `SELECT post_id, text
                 FROM posts
                 WHERE post_id IS NOT NULL
                   AND text NOT LIKE 'RT @%'
                   AND (text LIKE '%x.com/%/status/%' OR text LIKE '%twitter.com/%/status/%')
                 LIMIT 40`
            );
            handle = inferAuthorHandleFromPosts(rows);
        }
    } catch {
        handle = null;
    }
    if (token) {
        _twitterOwnerHandleCache = { ...token, handle };
    }
    return handle;
}

function _getTimelineCacheToken() {
    const driver = dbService.driver;
    if (!driver) return null;
    const tz = typeof Intl !== 'undefined' ? (Intl.DateTimeFormat().resolvedOptions().timeZone || '') : '';
    return {
        driver,
        mutationVersion: driver.mutationVersion || 0,
        tz
    };
}

function _matchesTimelineCacheToken(cached, token) {
    return Boolean(
        cached &&
        token &&
        cached.driver === token.driver &&
        cached.mutationVersion === token.mutationVersion &&
        cached.tz === token.tz
    );
}

/**
 * Returns the earliest and latest local calendar dates ('YYYY-MM-DD') across the
 * Timeline-feeding tables so All-Time Timeline view spans every recorded life event
 * (including multi-day `visits`, `travels`, and recurring `calendar_events`).
 */
export function getTimelineDataBounds(sources = []) {
    const tables = new Set(getTables());
    if (!dbService.driver || tables.size === 0) return null;

    const token = _getTimelineCacheToken();
    const sourcesKey = sources.map(s => (typeof s === 'string' ? s : `${s.table}:${s.where || ''}`)).join('|');
    if (_matchesTimelineCacheToken(_timelineBoundsCache, token) && _timelineBoundsCache.sourcesKey === sourcesKey) {
        return _timelineBoundsCache.bounds;
    }

    let minTs = Infinity;
    let maxTs = -Infinity;

    for (const source of sources) {
        const { table, where } = typeof source === 'string' ? { table: source } : source;
        if (!tables.has(table)) continue;

        try {
            if (tableHasColumn(table, 'timestamp')) {
                const maxExpr = tableHasColumn(table, 'end_timestamp')
                    ? 'MAX(COALESCE(end_timestamp, timestamp))'
                    : 'MAX(timestamp)';
                const whereSql = where ? ` WHERE ${where}` : '';
                const res = dbService.query(
                    `SELECT MIN(timestamp) AS min_ts, ${maxExpr} AS max_ts FROM "${table}"${whereSql}`
                );
                if (res.length > 0 && res[0].min_ts !== null && res[0].max_ts !== null) {
                    minTs = Math.min(minTs, Number(res[0].min_ts));
                    maxTs = Math.max(maxTs, Number(res[0].max_ts));
                }
            } else if (tableHasColumn(table, 'date')) {
                const whereSql = where ? ` WHERE ${where}` : '';
                const res = dbService.query(
                    `SELECT MIN(date) AS min_d, MAX(date) AS max_d FROM "${table}"${whereSql}`
                );
                if (res.length > 0 && res[0].min_d && res[0].max_d) {
                    minTs = Math.min(minTs, localNoonTs(res[0].min_d));
                    maxTs = Math.max(maxTs, localNoonTs(res[0].max_d));
                }
            }
        } catch (e) {
            console.warn(`Could not read timeline bounds for ${table}`, e);
        }
    }

    if (!Number.isFinite(minTs) || !Number.isFinite(maxTs)) {
        return getDataDateBounds();
    }

    // If recurring calendar rules exist without an upper bound beyond maxTs, extend up to today if recurring templates started earlier
    if (tables.has('calendar_events') && tableHasColumn('calendar_events', 'rrule')) {
        const hasRecur = dbService.query(
            "SELECT COUNT(*) AS c FROM calendar_events WHERE rrule IS NOT NULL AND rrule != '' AND COALESCE(status, '') != 'CANCELLED'"
        )[0]?.c > 0;
        if (hasRecur) {
            const nowTs = Date.now();
            if (minTs <= nowTs && maxTs < nowTs) {
                const occs = getCalendarEventsInRange(maxTs, nowTs, 'DESC');
                if (occs.length > 0) {
                    maxTs = Math.max(maxTs, occs[0].timestamp);
                }
            }
        }
    }

    const bounds = {
        minTimestamp: minTs,
        maxTimestamp: maxTs,
        minDate: formatLocalDate(minTs),
        maxDate: formatLocalDate(maxTs)
    };
    if (token) {
        _timelineBoundsCache = { ...token, sourcesKey, bounds };
    }
    return bounds;
}

/**
 * Aggregates all Timeline-feeding tables into lightweight per-day rollup records inside `[startTs, endTs]`.
 *
 * Performance optimizations for multi-decade archives:
 * - `location` uses an `O(D log N)` B-tree day skip-scan over `idx_location_timestamp` plus a sparse
 *   query on `note IS NOT NULL`, avoiding scanning millions of intra-day GPS points.
 * - `music` and `nutrition_servings` are grouped inside SQLite into 15-minute buckets (`900000` ms —
 *   exact across every IANA timezone offset, including `:30` and `:45` zones).
 * - Results are cached in memory keyed by `(dbService.driver, mutationVersion, timezone)` so switching
 *   between Timeline zoom levels (`Days`, `Monthly`, `Yearly`, `All-Time`) is `O(1)` without re-querying SQLite.
 *
 * @param {number} startTs
 * @param {number} endTs
 * @returns {Map<string, object>} Map of `'YYYY-MM-DD'` -> daily summary object
 */
export function getTimelineDailyRollups(startTs, endTs) {
    const dayMap = new Map();
    const tables = new Set(getTables());
    if (!dbService.driver || tables.size === 0 || !(endTs >= startTs)) {
        return dayMap;
    }

    const startDay = toDayKey(startTs);
    const endDay = toDayKey(endTs);
    const token = _getTimelineCacheToken();
    if (
        _matchesTimelineCacheToken(_timelineRollupsCache, token) &&
        startTs >= _timelineRollupsCache.startTs &&
        endTs <= _timelineRollupsCache.endTs
    ) {
        if (startTs === _timelineRollupsCache.startTs && endTs === _timelineRollupsCache.endTs) {
            return _timelineRollupsCache.dayMap;
        }
        for (const [dk, rec] of _timelineRollupsCache.dayMap.entries()) {
            if (dk >= startDay && dk <= endDay) {
                dayMap.set(dk, rec);
            }
        }
        return dayMap;
    }
    const slotExpr = '(CASE WHEN timestamp >= 0 THEN (timestamp / 900000) * 900000 ELSE ((timestamp - 899999) / 900000) * 900000 END)';

    const ensureDay = (dayKey) => {
        if (!dayKey || dayKey < startDay || dayKey > endDay) return null;
        let rec = dayMap.get(dayKey);
        if (!rec) {
            rec = {
                date: dayKey,
                steps: 0,
                stepDistanceMeters: 0,
                sleepHours: null,
                weightKg: null,
                caloriesKcal: null,
                servingsCount: 0,
                servingsKcal: 0,
                workouts: [],
                dives: [],
                ecgs: [],
                places: [],
                _placeSeen: new Set(),
                travels: [],
                travelsCount: 0,
                calendarTitles: [],
                calendarCount: 0,
                musicTracks: 0,
                musicDurationMs: 0,
                postsCount: 0,
                postSnippets: [],
                orderItemsCount: 0,
                orderNames: [],
                locationPoints: 0,
                notes: [],
                _noteSeen: new Set()
            };
            dayMap.set(dayKey, rec);
        }
        return rec;
    };

    const addNote = (rec, rawNote) => {
        if (!rec || !rawNote) return;
        const clean = String(rawNote).trim().replace(/\s+/g, ' ');
        if (!clean || rec._noteSeen.has(clean)) return;
        rec._noteSeen.add(clean);
        rec.notes.push(clean);
    };

    const addPlace = (rec, rawLabel) => {
        if (!rec || !rawLabel) return;
        const clean = String(rawLabel).trim().replace(/\s+/g, ' ');
        if (!clean) return;
        const key = clean.toLowerCase();
        if (rec._placeSeen.has(key)) return;
        rec._placeSeen.add(key);
        rec.places.push(clean);
    };

    // 1. Steps (daily table)
    if (tables.has('steps')) {
        const rows = dbService.query(
            `SELECT date,
                    SUM(COALESCE(count, 0)) AS total_steps,
                    SUM(COALESCE(distance_meters, 0)) AS total_dist,
                    GROUP_CONCAT(CASE WHEN note IS NOT NULL AND TRIM(note) != '' THEN note END, '\n') AS notes_blob
             FROM steps
             WHERE date >= ? AND date <= ? AND count > 0
             GROUP BY date`,
            [startDay, endDay]
        );
        for (const r of rows) {
            const rec = ensureDay(r.date);
            if (!rec) continue;
            rec.steps += Number(r.total_steps || 0);
            rec.stepDistanceMeters += Number(r.total_dist || 0);
            if (r.notes_blob) {
                r.notes_blob.split('\n').forEach(n => addNote(rec, n));
            }
        }
    }

    // 2. Workouts (`activities`, excluding Walking & Daily Aggregate)
    if (tables.has('activities')) {
        const rows = dbService.query(
            `SELECT timestamp, end_timestamp, type, distance_meters, calories_kcal, note
             FROM activities
             WHERE timestamp >= ? AND timestamp <= ?
               AND type IS NOT NULL AND type != 'Walking' AND type != 'Daily Aggregate'
             ORDER BY timestamp ASC`,
            [startTs, endTs]
        );
        for (const r of rows) {
            const rec = ensureDay(toDayKey(r.timestamp));
            if (!rec) continue;
            const durationMinutes = (r.end_timestamp && r.end_timestamp > r.timestamp)
                ? Math.round((r.end_timestamp - r.timestamp) / 60000)
                : null;
            rec.workouts.push({
                type: r.type,
                icon: resolveActivityIcon(r.type),
                distanceMeters: Number(r.distance_meters || 0),
                durationMinutes,
                caloriesKcal: Number(r.calories_kcal || 0)
            });
            addNote(rec, r.note);
        }
    }

    // 3. Scuba Dives
    if (tables.has('dives')) {
        const rows = dbService.query(
            `SELECT timestamp, dive_number, spot, city, country, max_depth_meters, duration_minutes, note
             FROM dives
             WHERE timestamp >= ? AND timestamp <= ?
             ORDER BY timestamp ASC`,
            [startTs, endTs]
        );
        for (const r of rows) {
            const rec = ensureDay(toDayKey(r.timestamp));
            if (!rec) continue;
            rec.dives.push({
                diveNumber: r.dive_number ?? null,
                spot: r.spot || '',
                city: r.city || '',
                country: r.country || '',
                maxDepthMeters: r.max_depth_meters != null ? Number(r.max_depth_meters) : null,
                durationMinutes: r.duration_minutes != null ? Number(r.duration_minutes) : null
            });
            addNote(rec, r.note);
        }
    }

    // 4. Visits (including multi-day stays)
    if (tables.has('visits')) {
        const visits = getVisitsInRange(startTs, endTs, 'ASC');
        for (const v of visits) {
            const label = v.name || v.address || formatSemanticPlaceType(v.semantic_type) || '';
            for (const d of expandVisitDays(v, startTs, endTs)) {
                const rec = ensureDay(d);
                if (!rec) continue;
                addPlace(rec, label);
                addNote(rec, v.note);
            }
        }
    }

    // 4b. Travels (flights, long-distance trains/ferries, and noted journeys highlighted on rollups)
    if (tables.has('travels')) {
        const travelRows = getTravelsInRange(startTs, endTs, 'ASC');
        for (const tr of travelRows) {
            const upperAct = String(tr.activity_type || '').toUpperCase();
            const isFlight = upperAct === 'FLYING';
            const isLongJourney = isFlight || (Number(tr.distance_meters || 0) >= 80000);
            const modeLabel = formatTravelActivityType(tr.activity_type);
            for (const d of expandVisitDays(tr, startTs, endTs)) {
                const rec = ensureDay(d);
                if (!rec) continue;
                rec.travelsCount++;
                if (isLongJourney && rec.travels.length < 3) {
                    rec.travels.push({
                        mode: modeLabel,
                        line: tr.transit_line || '',
                        distanceMeters: Number(tr.distance_meters || 0),
                        isFlight
                    });
                }
                addNote(rec, tr.note);
            }
        }
    }

    // 5. Location GPS points: O(D log N) B-tree day skip-scan + sparse noted-ping lookup
    if (tables.has('location')) {
        const scope = dbService.createStatementScope({ readOnly: true });
        try {
            const skipSql = 'SELECT timestamp FROM location WHERE timestamp >= ? AND timestamp <= ? ORDER BY timestamp ASC LIMIT 1';
            let cursor = startTs;
            while (cursor <= endTs) {
                const found = scope.queryAll(skipSql, [cursor, endTs]);
                if (found.length === 0 || found[0].timestamp == null) break;
                const foundTs = Number(found[0].timestamp);
                const rec = ensureDay(toDayKey(foundTs));
                if (rec && rec.locationPoints === 0) {
                    rec.locationPoints = 1;
                }
                const nextDayStart = shiftLocalDays(foundTs, 1);
                cursor = nextDayStart > foundTs ? nextDayStart : foundTs + 1;
            }
            const noteRows = scope.queryAll(
                "SELECT timestamp, note FROM location WHERE timestamp >= ? AND timestamp <= ? AND note IS NOT NULL AND note != ''",
                [startTs, endTs]
            );
            for (const nr of noteRows) {
                const rec = ensureDay(toDayKey(Number(nr.timestamp)));
                if (rec) {
                    rec.locationPoints = Math.max(1, rec.locationPoints);
                    addNote(rec, nr.note);
                }
            }
        } finally {
            scope.close();
        }
    }

    // 6. Sleep (max session duration per wake-up day)
    if (tables.has('sleep')) {
        const rows = dbService.query(
            `SELECT timestamp, duration_hours, note
             FROM sleep
             WHERE timestamp >= ? AND timestamp <= ? AND duration_hours > 0`,
            [startTs, endTs]
        );
        for (const r of rows) {
            const rec = ensureDay(toDayKey(r.timestamp));
            if (!rec) continue;
            const dur = Number(r.duration_hours || 0);
            if (dur > 0 && (rec.sleepHours === null || dur > rec.sleepHours)) {
                rec.sleepHours = dur;
            }
            addNote(rec, r.note);
        }
    }

    // 7. Weight (latest measurement of the day)
    if (tables.has('weight')) {
        const rows = dbService.query(
            `SELECT timestamp, weight_kg, note
             FROM weight
             WHERE timestamp >= ? AND timestamp <= ? AND weight_kg > 0
             ORDER BY timestamp DESC`,
            [startTs, endTs]
        );
        for (const r of rows) {
            const rec = ensureDay(toDayKey(r.timestamp));
            if (!rec) continue;
            if (rec.weightKg === null) {
                rec.weightKg = Number(r.weight_kg);
            }
            addNote(rec, r.note);
        }
    }

    // 8. Nutrition (`nutrition_daily` + 15-min bucketed `nutrition_servings`)
    if (tables.has('nutrition_daily')) {
        const rows = dbService.query(
            `SELECT date,
                    MAX(energy_kcal) AS kcal,
                    MAX(CASE WHEN note IS NOT NULL AND TRIM(note) != '' THEN note ELSE NULL END) AS sample_note
             FROM nutrition_daily
             WHERE date >= ? AND date <= ? AND energy_kcal > 0
             GROUP BY date`,
            [startDay, endDay]
        );
        for (const r of rows) {
            const rec = ensureDay(r.date);
            if (!rec) continue;
            if (r.kcal > 0) rec.caloriesKcal = Math.round(Number(r.kcal));
            addNote(rec, r.sample_note);
        }
    }

    if (tables.has('nutrition_servings')) {
        const rows = dbService.query(
            `SELECT ${slotExpr} AS slot_ts,
                    COUNT(*) AS item_count,
                    SUM(COALESCE(energy_kcal, 0)) AS sum_kcal,
                    MAX(CASE WHEN note IS NOT NULL AND TRIM(note) != '' THEN note ELSE NULL END) AS sample_note
             FROM nutrition_servings
             WHERE timestamp >= ? AND timestamp <= ?
             GROUP BY slot_ts`,
            [startTs, endTs]
        );
        for (const r of rows) {
            const rec = ensureDay(toDayKey(Number(r.slot_ts)));
            if (!rec) continue;
            rec.servingsCount += Number(r.item_count || 0);
            rec.servingsKcal += Number(r.sum_kcal || 0);
            addNote(rec, r.sample_note);
        }
    }

    // 9. Music & Podcasts (15-min bucketed in SQLite)
    if (tables.has('music')) {
        const rows = dbService.query(
            `SELECT ${slotExpr} AS slot_ts,
                    COUNT(*) AS play_count,
                    SUM(COALESCE(duration_ms, 0)) AS sum_ms,
                    MAX(CASE WHEN note IS NOT NULL AND TRIM(note) != '' THEN note ELSE NULL END) AS sample_note
             FROM music
             WHERE timestamp >= ? AND timestamp <= ?
             GROUP BY slot_ts`,
            [startTs, endTs]
        );
        for (const r of rows) {
            const rec = ensureDay(toDayKey(Number(r.slot_ts)));
            if (!rec) continue;
            rec.musicTracks += Number(r.play_count || 0);
            rec.musicDurationMs += Number(r.sum_ms || 0);
            addNote(rec, r.sample_note);
        }
    }

    // 10. Calendar Events (including dynamically expanded RRULE recurrences)
    if (tables.has('calendar_events')) {
        const occurrences = getCalendarEventsInRange(startTs, endTs, 'ASC');
        for (const ev of occurrences) {
            const rec = ensureDay(toDayKey(ev.timestamp));
            if (!rec) continue;
            rec.calendarCount++;
            const title = String(ev.title || '(Busy)').trim();
            if (title && !rec.calendarTitles.includes(title) && rec.calendarTitles.length < 4) {
                rec.calendarTitles.push(title);
            }
            addNote(rec, ev.note);
        }
    }

    // 11. Social Posts
    if (tables.has('posts')) {
        const rows = dbService.query(
            `SELECT timestamp, post_id, text, reply_to, source, note
             FROM posts
             WHERE timestamp >= ? AND timestamp <= ?
             ORDER BY timestamp ASC`,
            [startTs, endTs]
        );
        for (const r of mergeNoteTweetDuplicates(rows)) {
            const rec = ensureDay(toDayKey(r.timestamp));
            if (!rec) continue;
            rec.postsCount++;
            if (r.text && rec.postSnippets.length < 2) {
                const displayBody = parseTweetForDisplay(r).bodyText || String(r.text);
                const clean = displayBody.trim().replace(/\s+/g, ' ');
                if (clean) rec.postSnippets.push(clean.length > 44 ? `${clean.slice(0, 43)}…` : clean);
            }
            addNote(rec, r.note);
        }
    }

    // 12. ECG Checkups (`heart` rows with `ecg_afib_result`)
    if (tables.has('heart') && tableHasColumn('heart', 'ecg_afib_result')) {
        const rows = dbService.query(
            `SELECT timestamp, ecg_afib_result, heart_rate_bpm, note
             FROM heart
             WHERE timestamp >= ? AND timestamp <= ?
               AND ecg_afib_result IS NOT NULL AND TRIM(ecg_afib_result) != ''
             ORDER BY timestamp ASC`,
            [startTs, endTs]
        );
        for (const r of rows) {
            const rec = ensureDay(toDayKey(r.timestamp));
            if (!rec) continue;
            rec.ecgs.push({
                result: r.ecg_afib_result,
                bpm: r.heart_rate_bpm ?? null
            });
            addNote(rec, r.note);
        }
    }

    // 13. Orders (retail & digital purchase line items)
    if (tables.has('orders')) {
        const rows = dbService.query(
            `SELECT timestamp, product_name, note
             FROM orders
             WHERE timestamp >= ? AND timestamp <= ?
             ORDER BY timestamp ASC`,
            [startTs, endTs]
        );
        for (const r of rows) {
            const rec = ensureDay(toDayKey(r.timestamp));
            if (!rec) continue;
            rec.orderItemsCount++;
            if (r.product_name && rec.orderNames.length < 2) {
                const clean = String(r.product_name).trim().replace(/\s+/g, ' ');
                if (clean) rec.orderNames.push(clean);
            }
            addNote(rec, r.note);
        }
    }

    // Finalize temporary sets and fallback serving calories
    for (const rec of dayMap.values()) {
        if (rec.caloriesKcal === null && rec.servingsKcal > 0) {
            rec.caloriesKcal = Math.round(rec.servingsKcal);
        }
        delete rec._placeSeen;
        delete rec._noteSeen;
    }

    if (token) {
        _timelineRollupsCache = { ...token, startTs, endTs, dayMap };
    }
    return dayMap;
}

const NOTE_EXTRA_SOURCES = [
    { table: 'location', label: 'Location Note', icon: 'place', targetView: 'timeline', hasCoords: true },
    { table: 'steps', label: 'Steps Note', icon: 'steps', targetView: 'timeline', isDateTable: true },
    { table: 'weight', label: 'Weight Note', icon: 'weight', targetView: 'timeline' },
    { table: 'sleep', label: 'Sleep Note', icon: 'sleep', targetView: 'timeline' },
    { table: 'nutrition_daily', label: 'Nutrition Note', icon: 'nutrition', targetView: 'timeline', isDateTable: true },
    { table: 'heart', label: 'Heart Note', icon: 'heart', targetView: 'health/heart' },
    { table: 'body_temperature', label: 'Body Temperature Note', icon: 'note', targetView: 'health/body' },
    { table: 'height', label: 'Height Note', icon: 'note', targetView: 'health/body' },
    { table: 'electricity_hourly', label: 'Electricity Note', icon: 'note', targetView: 'energy' },
    { table: 'gas_daily', label: 'Gas Note', icon: 'note', targetView: 'energy', isDateTable: true },
    { table: 'water_daily', label: 'Water Note', icon: 'note', targetView: 'energy', isDateTable: true },
    { table: 'balances', label: 'Balance Note', icon: 'finance', targetView: 'finance' }
];

const NOTE_PRIMARY_SOURCES = [
    { table: 'visits', label: 'Place Note', icon: 'place', targetView: 'timeline', titleCol: 'name', hasCoords: true },
    { table: 'travels', label: 'Travel Note', icon: 'place', targetView: 'timeline', titleCol: 'transit_line', hasCoords: false },
    { table: 'calendar_events', label: 'Calendar Note', icon: 'calendar', targetView: 'timeline', titleCol: 'title' },
    { table: 'transactions', label: 'Transaction Note', icon: 'finance', targetView: 'finance', titleCol: 'description' },
    { table: 'orders', label: 'Order Note', icon: 'order', targetView: 'finance/orders', titleCol: 'product_name' },
    { table: 'dives', label: 'Dive Note', icon: 'dive', targetView: 'timeline', titleCol: 'spot' },
    { table: 'activities', label: 'Workout Note', icon: 'workout', targetView: 'timeline', titleCol: 'type' },
    { table: 'nutrition_servings', label: 'Food Note', icon: 'nutrition', targetView: 'timeline', titleCol: 'food_name' },
    { table: 'music', label: 'Music Note', icon: 'music', targetView: 'timeline', titleCol: 'track_name' },
    { table: 'posts', label: 'Post Note', icon: 'post', targetView: 'timeline', titleCol: 'text' }
];

/**
 * Searches across places, calendar events (including recurring RRULE series),
 * financial transactions, workouts, scuba dives, food entries, music history,
 * social posts, and user notes across all tables.
 *
 * Repeated high-frequency items (`music` plays, recurring `nutrition_servings` items,
 * and recurring `calendar_events` templates) are grouped so a single oft-repeated
 * song or breakfast item never drowns out distinct life events.
 *
 * @param {string} query
 * @param {object} [options]
 * @param {string} [options.category='all'] 'all' | 'places' | 'calendar' | 'finance' | 'health' | 'nutrition' | 'music' | 'social' | 'notes'
 * @param {string|null} [options.startDate=null] Optional 'YYYY-MM-DD' lower bound
 * @param {string|null} [options.endDate=null] Optional 'YYYY-MM-DD' upper bound
 * @param {number} [options.limit=80] Maximum items returned
 */
export function searchArchive(query, { category = 'all', startDate = null, endDate = null, limit = 80 } = {}) {
    const emptyCounts = {
        all: 0,
        places: 0,
        calendar: 0,
        finance: 0,
        health: 0,
        nutrition: 0,
        music: 0,
        social: 0,
        notes: 0
    };

    const tokens = tokenizeSearchQuery(query);
    if (tokens.length === 0 || !dbService.driver) {
        return { query: String(query ?? '').trim(), tokens: [], results: [], countsByCategory: emptyCounts, totalMatches: 0 };
    }

    const tables = new Set(getTables());
    const hasRange = Boolean(startDate && endDate);
    const startTs = hasRange ? new Date(startDate + 'T00:00:00').getTime() : null;
    const endTs = hasRange ? new Date(endDate + 'T23:59:59.999').getTime() : null;
    const perSourceLimit = category === 'all' ? Math.max(20, Math.ceil(limit / 3)) : limit;
    const buckets = {
        places: [],
        calendar: [],
        finance: [],
        health: [],
        nutrition: [],
        music: [],
        social: [],
        notes: []
    };
    const counts = { ...emptyCounts };
    const want = (cat) => category === 'all' || category === cat;

    // 1. Places & Travels (`visits` + `travels`)
    const placeItems = [];
    let placeTotalCount = 0;

    if (tables.has('visits')) {
        const tc = buildSqlTokenClause(['name', 'address', 'semantic_type', 'note'], tokens);
        const conds = [tc.sql];
        const params = [...tc.params];
        if (hasRange) {
            conds.unshift('timestamp <= ? AND COALESCE(end_timestamp, timestamp) >= ?');
            params.unshift(endTs, startTs);
        }
        const where = `WHERE ${conds.join(' AND ')}`;
        const visitCount = Number(dbService.query(`SELECT COUNT(*) AS c FROM visits ${where}`, params)[0]?.c || 0);
        placeTotalCount += visitCount;

        if (want('places') && visitCount > 0) {
            const rows = dbService.query(
                `SELECT * FROM visits ${where} ORDER BY timestamp DESC LIMIT ?`,
                [...params, perSourceLimit]
            );
            for (const r of rows) {
                const effectiveTs = hasRange
                    ? Math.min(Math.max(r.timestamp, startTs), endTs)
                    : r.timestamp;
                const semLabel = formatSemanticPlaceType(r.semantic_type);
                const title = r.name || r.address || semLabel || 'Visit';
                const subtitle = r.name && r.address ? r.address : (r.name ? semLabel : '');
                placeItems.push({
                    id: `visits:${r.id}`,
                    category: 'places',
                    subtype: 'Place',
                    icon: 'place',
                    table: 'visits',
                    rowId: r.id,
                    timestamp: effectiveTs,
                    date: toDayKey(effectiveTs),
                    title,
                    subtitle,
                    meta: semLabel && title !== semLabel && subtitle !== semLabel ? semLabel : '',
                    note: r.note || '',
                    lat: r.lat ?? null,
                    lng: r.lng ?? null,
                    targetView: 'timeline'
                });
            }
        }
    }

    if (tables.has('travels')) {
        const tc = buildSqlTokenClause(['activity_type', 'transit_line', 'from_stop', 'to_stop', 'note'], tokens);
        const conds = [tc.sql];
        const params = [...tc.params];
        if (hasRange) {
            conds.unshift('timestamp <= ? AND COALESCE(end_timestamp, timestamp) >= ?');
            params.unshift(endTs, startTs);
        }
        const where = `WHERE ${conds.join(' AND ')}`;
        const travelCount = Number(dbService.query(`SELECT COUNT(*) AS c FROM travels ${where}`, params)[0]?.c || 0);
        placeTotalCount += travelCount;

        if (want('places') && travelCount > 0) {
            const rows = dbService.query(
                `SELECT * FROM travels ${where} ORDER BY timestamp DESC LIMIT ?`,
                [...params, perSourceLimit]
            );
            for (const r of rows) {
                const effectiveTs = hasRange
                    ? Math.min(Math.max(r.timestamp, startTs), endTs)
                    : r.timestamp;
                const modeLabel = formatTravelActivityType(r.activity_type);
                const title = r.transit_line ? `${modeLabel} · ${r.transit_line}` : modeLabel;
                const stopsStr = [r.from_stop, r.to_stop].filter(Boolean).join(' → ');
                const metaParts = [];
                if (r.distance_meters >= 100) {
                    metaParts.push(`${(r.distance_meters / 1000).toFixed(1).replace(/\.0$/, '')} km`);
                }
                if (r.end_timestamp && r.end_timestamp > r.timestamp) {
                    metaParts.push(`${Math.round((r.end_timestamp - r.timestamp) / 60000)} min`);
                }
                placeItems.push({
                    id: `travels:${r.id}`,
                    category: 'places',
                    subtype: 'Travel',
                    icon: 'place',
                    table: 'travels',
                    rowId: r.id,
                    timestamp: effectiveTs,
                    date: toDayKey(effectiveTs),
                    title,
                    subtitle: stopsStr,
                    meta: metaParts.join(' · '),
                    note: r.note || '',
                    lat: r.start_lat ?? r.end_lat ?? null,
                    lng: r.start_lng ?? r.end_lng ?? null,
                    targetView: 'timeline'
                });
            }
        }
    }

    counts.places = placeTotalCount;
    if (placeItems.length > 0) {
        placeItems.sort((a, b) => b.timestamp - a.timestamp);
        buckets.places.push(...placeItems.slice(0, perSourceLimit));
    }

    // 2. Calendar Events (single + recurring RRULE templates collapsed to latest occurrence)
    if (tables.has('calendar_events')) {
        const tc = buildSqlTokenClause(['title', 'description', 'location', 'note'], tokens);
        const singleConds = ["(rrule IS NULL OR rrule = '')", "COALESCE(status, '') != 'CANCELLED'", tc.sql];
        const singleParams = [...tc.params];
        if (hasRange) {
            singleConds.push('timestamp >= ? AND timestamp <= ?');
            singleParams.push(startTs, endTs);
        }
        const singleWhere = `WHERE ${singleConds.join(' AND ')}`;
        const singleCount = Number(
            dbService.query(`SELECT COUNT(*) AS c FROM calendar_events ${singleWhere}`, singleParams)[0]?.c || 0
        );

        const recurConds = ["rrule IS NOT NULL AND rrule != ''", "COALESCE(status, '') != 'CANCELLED'", tc.sql];
        const recurParams = [...tc.params];
        if (hasRange) {
            recurConds.push('timestamp <= ?');
            recurParams.push(endTs);
        }
        const recurTemplates = dbService.query(
            `SELECT * FROM calendar_events WHERE ${recurConds.join(' AND ')} ORDER BY timestamp DESC`,
            recurParams
        );

        let overridesByUid = null;
        const getOverrides = () => {
            if (overridesByUid !== null) return overridesByUid;
            overridesByUid = new Map();
            if (tableHasColumn('calendar_events', 'recurrence_id')) {
                for (const r of dbService.query(
                    'SELECT uid, recurrence_id FROM calendar_events WHERE uid IS NOT NULL AND recurrence_id IS NOT NULL'
                )) {
                    if (!overridesByUid.has(r.uid)) overridesByUid.set(r.uid, new Set());
                    overridesByUid.get(r.uid).add(r.recurrence_id);
                }
            }
            return overridesByUid;
        };

        const anchorUpperTs = hasRange ? endTs : Math.max(Date.now(), getLatestDataDate() || Date.now());
        const recurMatches = [];
        for (const tmpl of recurTemplates) {
            const overridden = tmpl.uid ? getOverrides().get(tmpl.uid) : null;
            const winEnd = Math.max(anchorUpperTs, tmpl.timestamp);
            const winStart = hasRange ? startTs : Math.max(tmpl.timestamp, winEnd - 366 * 86400000);
            let occs = expandRecurringEvent(tmpl, winStart, winEnd, overridden);
            if (!hasRange && occs.length === 0) {
                occs = expandRecurringEvent(tmpl, tmpl.timestamp, tmpl.timestamp + 366 * 86400000, overridden);
            }
            if (occs.length > 0) {
                const latest = occs[occs.length - 1];
                recurMatches.push({ tmpl, latest, count: occs.length });
            }
        }

        counts.calendar = singleCount + recurMatches.length;

        if (want('calendar') && counts.calendar > 0) {
            const singleRows = dbService.query(
                `SELECT * FROM calendar_events ${singleWhere} ORDER BY timestamp DESC LIMIT ?`,
                [...singleParams, perSourceLimit]
            );
            const calItems = [];
            for (const r of singleRows) {
                const descSnippet = r.description ? buildSearchSnippet(r.description, tokens, 100) : '';
                calItems.push({
                    id: `calendar_events:${r.id}`,
                    category: 'calendar',
                    subtype: 'Calendar',
                    icon: 'calendar',
                    table: 'calendar_events',
                    rowId: r.id,
                    timestamp: r.timestamp,
                    date: toDayKey(r.timestamp),
                    title: r.title || '(Busy)',
                    subtitle: [r.location, descSnippet].filter(Boolean).join(' · '),
                    meta: r.all_day ? 'All day' : '',
                    note: r.note || '',
                    targetView: 'timeline'
                });
            }
            for (const { tmpl, latest, count } of recurMatches) {
                const descSnippet = tmpl.description ? buildSearchSnippet(tmpl.description, tokens, 100) : '';
                calItems.push({
                    id: `calendar_events:${tmpl.id}`,
                    category: 'calendar',
                    subtype: 'Calendar',
                    icon: 'calendar',
                    table: 'calendar_events',
                    rowId: tmpl.id,
                    timestamp: latest.timestamp,
                    date: toDayKey(latest.timestamp),
                    title: tmpl.title || '(Busy)',
                    subtitle: [tmpl.location, descSnippet].filter(Boolean).join(' · '),
                    meta: count > 1 ? `Recurring (${count})` : 'Recurring',
                    note: tmpl.note || '',
                    targetView: 'timeline'
                });
            }
            calItems.sort((a, b) => b.timestamp - a.timestamp);
            buckets.calendar.push(...calItems.slice(0, perSourceLimit));
        }
    }

    // 3. Finance (transactions + orders)
    let financeTotalCount = 0;
    const financeItems = [];
    if (tables.has('transactions')) {
        const exprs = [
            'description',
            'account',
            'category',
            'note',
            'status',
            'transaction_id',
            'currency',
            "PRINTF('%.2f', ABS(COALESCE(amount_cents, 0)) / 100.0)",
            'CAST(ABS(COALESCE(amount_cents, 0)) AS TEXT)'
        ];
        const tc = buildSqlTokenClause(exprs, tokens);
        const conds = [tc.sql];
        const params = [...tc.params];
        if (hasRange) {
            conds.unshift('timestamp >= ? AND timestamp <= ?');
            params.unshift(startTs, endTs);
        }
        const where = `WHERE ${conds.join(' AND ')}`;
        const txCount = Number(
            dbService.query(`SELECT COUNT(*) AS c FROM transactions ${where}`, params)[0]?.c || 0
        );
        financeTotalCount += txCount;

        if (want('finance') && txCount > 0) {
            const rows = dbService.query(
                `SELECT *
                 FROM transactions
                 ${where}
                 ORDER BY timestamp DESC, id DESC
                 LIMIT ?`,
                [...params, perSourceLimit]
            );
            for (const r of rows) {
                const cur = (r.currency || 'USD').toUpperCase();
                financeItems.push({
                    id: `transactions:${r.id}`,
                    category: 'finance',
                    subtype: 'Transaction',
                    icon: 'finance',
                    table: 'transactions',
                    rowId: r.id,
                    timestamp: r.timestamp,
                    date: toDayKey(r.timestamp),
                    title: r.description || 'Transaction',
                    subtitle: [r.account, r.category].filter(Boolean).join(' · '),
                    meta: formatSignedCurrencyLabel(r.amount_cents, cur),
                    note: r.note || '',
                    account: r.account || null,
                    searchSeed: query,
                    targetView: 'finance'
                });
            }
        }
    }

    if (tables.has('orders')) {
        const exprs = [
            'product_name',
            'order_id',
            'asin',
            'category',
            'website',
            'note',
            'status',
            'condition',
            'currency',
            'order_type',
            "PRINTF('%.2f', ABS(COALESCE(total_amount_cents, 0)) / 100.0)",
            'CAST(ABS(COALESCE(total_amount_cents, 0)) AS TEXT)'
        ];
        const tc = buildSqlTokenClause(exprs, tokens);
        const conds = [tc.sql];
        const params = [...tc.params];
        if (hasRange) {
            conds.unshift('timestamp >= ? AND timestamp <= ?');
            params.unshift(startTs, endTs);
        }
        const where = `WHERE ${conds.join(' AND ')}`;
        const orderCount = Number(
            dbService.query(`SELECT COUNT(*) AS c FROM orders ${where}`, params)[0]?.c || 0
        );
        financeTotalCount += orderCount;

        if (want('finance') && orderCount > 0) {
            const rows = dbService.query(
                `SELECT *
                 FROM orders
                 ${where}
                 ORDER BY timestamp DESC, id DESC
                 LIMIT ?`,
                [...params, perSourceLimit]
            );
            for (const r of rows) {
                const cur = (r.currency || 'USD').toUpperCase();
                const major = minorUnitsToMajor(Number(r.total_amount_cents || 0), cur);
                let amtLabel;
                try {
                    amtLabel = new Intl.NumberFormat('en-US', { style: 'currency', currency: cur }).format(major);
                } catch {
                    amtLabel = `${major.toFixed(2)} ${cur}`;
                }
                const qtySuffix = r.quantity > 1 ? ` (×${r.quantity})` : '';
                financeItems.push({
                    id: `orders:${r.id}`,
                    category: 'finance',
                    subtype: 'Order',
                    icon: 'order',
                    table: 'orders',
                    rowId: r.id,
                    timestamp: r.timestamp,
                    date: toDayKey(r.timestamp),
                    title: r.product_name || 'Order',
                    subtitle: [r.website, r.category, r.order_id].filter(Boolean).join(' · '),
                    meta: `${amtLabel}${qtySuffix}`,
                    note: r.note || '',
                    searchSeed: query,
                    targetView: 'finance/orders'
                });
            }
        }
    }

    counts.finance = financeTotalCount;
    if (financeItems.length > 0) {
        financeItems.sort((a, b) => b.timestamp - a.timestamp);
        buckets.finance.push(...financeItems.slice(0, perSourceLimit));
    }

    // 4. Health & Dives (dives + activities)
    let healthCount = 0;
    const healthItems = [];
    if (tables.has('dives')) {
        const tc = buildSqlTokenClause(
            ['spot', 'city', 'region', 'country', 'center', 'divers', 'dive_type', 'note'],
            tokens
        );
        const conds = [tc.sql];
        const params = [...tc.params];
        if (hasRange) {
            conds.unshift('timestamp >= ? AND timestamp <= ?');
            params.unshift(startTs, endTs);
        }
        const where = `WHERE ${conds.join(' AND ')}`;
        const diveCount = Number(dbService.query(`SELECT COUNT(*) AS c FROM dives ${where}`, params)[0]?.c || 0);
        healthCount += diveCount;

        if (want('health') && diveCount > 0) {
            const rows = dbService.query(
                `SELECT * FROM dives ${where} ORDER BY timestamp DESC LIMIT ?`,
                [...params, perSourceLimit]
            );
            for (const r of rows) {
                const hasCoords = typeof r.lat === 'number' && Number.isFinite(r.lat) &&
                    typeof r.lng === 'number' && Number.isFinite(r.lng);
                const place = [r.city, r.region, r.country].filter(Boolean).join(', ');
                const metaParts = [];
                if (r.max_depth_meters != null) metaParts.push(`${r.max_depth_meters}m`);
                if (r.duration_minutes != null) metaParts.push(`${r.duration_minutes} min`);
                healthItems.push({
                    id: `dives:${r.id}`,
                    category: 'health',
                    subtype: 'Dive',
                    icon: 'dive',
                    table: 'dives',
                    rowId: r.id,
                    timestamp: r.timestamp,
                    date: toDayKey(r.timestamp),
                    title: r.spot || place || (r.dive_number ? `Dive #${r.dive_number}` : 'Scuba Dive'),
                    subtitle: [r.spot ? place : '', r.center].filter(Boolean).join(' · '),
                    meta: metaParts.join(' · '),
                    note: r.note || '',
                    lat: hasCoords ? r.lat : null,
                    lng: hasCoords ? r.lng : null,
                    targetView: 'timeline'
                });
            }
        }
    }

    if (tables.has('activities')) {
        const tc = buildSqlTokenClause(['type', 'note'], tokens);
        const conds = [
            "COALESCE(type, '') != 'Daily Aggregate'",
            "(COALESCE(type, '') != 'Walking' OR (note IS NOT NULL AND TRIM(note) != ''))",
            tc.sql
        ];
        const params = [...tc.params];
        if (hasRange) {
            conds.unshift('timestamp >= ? AND timestamp <= ?');
            params.unshift(startTs, endTs);
        }
        const where = `WHERE ${conds.join(' AND ')}`;
        const actCount = Number(dbService.query(`SELECT COUNT(*) AS c FROM activities ${where}`, params)[0]?.c || 0);
        healthCount += actCount;

        if (want('health') && actCount > 0) {
            const rows = dbService.query(
                `SELECT * FROM activities ${where} ORDER BY timestamp DESC LIMIT ?`,
                [...params, perSourceLimit]
            );
            for (const r of rows) {
                const metaParts = [];
                if (r.distance_meters > 0) metaParts.push(`${(r.distance_meters / 1000).toFixed(2)} km`);
                if (r.end_timestamp && r.end_timestamp > r.timestamp) {
                    metaParts.push(`${Math.round((r.end_timestamp - r.timestamp) / 60000)} min`);
                }
                if (r.calories_kcal > 0) metaParts.push(`${Math.round(r.calories_kcal)} kcal`);
                if (r.vo2_max > 0) metaParts.push(`VO2 ${r.vo2_max}`);
                healthItems.push({
                    id: `activities:${r.id}`,
                    category: 'health',
                    subtype: 'Workout',
                    icon: resolveActivityIcon(r.type),
                    table: 'activities',
                    rowId: r.id,
                    timestamp: r.timestamp,
                    date: toDayKey(r.timestamp),
                    title: r.type || 'Workout',
                    subtitle: '',
                    meta: metaParts.join(' · '),
                    note: r.note || '',
                    targetView: 'timeline'
                });
            }
        }
    }

    if (tables.has('heart') && tableHasColumn('heart', 'ecg_afib_result')) {
        const ecgCols = ['ecg_afib_result', 'ecg_leads', 'ecg_wear_position', 'note']
            .filter(c => tableHasColumn('heart', c));
        const tc = buildSqlTokenClause(ecgCols, tokens);
        const conds = ["ecg_afib_result IS NOT NULL", "TRIM(ecg_afib_result) != ''", tc.sql];
        const params = [...tc.params];
        if (hasRange) {
            conds.unshift('timestamp >= ? AND timestamp <= ?');
            params.unshift(startTs, endTs);
        }
        const where = `WHERE ${conds.join(' AND ')}`;
        const ecgCount = Number(dbService.query(`SELECT COUNT(*) AS c FROM heart ${where}`, params)[0]?.c || 0);
        healthCount += ecgCount;

        if (want('health') && ecgCount > 0) {
            const rows = dbService.query(
                `SELECT * FROM heart ${where} ORDER BY timestamp DESC LIMIT ?`,
                [...params, perSourceLimit]
            );
            for (const r of rows) {
                const metaParts = [];
                if (r.heart_rate_bpm > 0) metaParts.push(`${r.heart_rate_bpm} bpm`);
                if (r.ecg_qtc_ms > 0) metaParts.push(`QTc ${Math.round(r.ecg_qtc_ms)} ms`);
                if (r.ecg_leads) metaParts.push(r.ecg_leads);
                healthItems.push({
                    id: `heart:${r.id}`,
                    category: 'health',
                    subtype: 'ECG',
                    icon: 'heart',
                    table: 'heart',
                    rowId: r.id,
                    timestamp: r.timestamp,
                    date: toDayKey(r.timestamp),
                    title: `ECG · ${r.ecg_afib_result}`,
                    subtitle: '',
                    meta: metaParts.join(' · '),
                    note: r.note || '',
                    targetView: 'timeline'
                });
            }
        }
    }
    counts.health = healthCount;
    if (healthItems.length > 0) {
        healthItems.sort((a, b) => b.timestamp - a.timestamp);
        buckets.health.push(...healthItems.slice(0, perSourceLimit));
    }

    // 5. Nutrition (grouped by food_name + note so daily staples don't flood results)
    if (tables.has('nutrition_servings')) {
        const tc = buildSqlTokenClause(['food_name', 'meal_group', 'category', 'amount', 'note'], tokens);
        const conds = [tc.sql];
        const params = [...tc.params];
        if (hasRange) {
            conds.unshift('timestamp >= ? AND timestamp <= ?');
            params.unshift(startTs, endTs);
        }
        const where = `WHERE ${conds.join(' AND ')}`;
        counts.nutrition = Number(
            dbService.query(
                `SELECT COUNT(*) AS c FROM (
                    SELECT 1 FROM nutrition_servings ${where}
                    GROUP BY COALESCE(food_name, ''), COALESCE(note, '')
                 )`,
                params
            )[0]?.c || 0
        );

        if (want('nutrition') && counts.nutrition > 0) {
            const rows = dbService.query(
                `SELECT MAX(id) AS id,
                        food_name,
                        MAX(meal_group) AS meal_group,
                        MAX(amount) AS amount,
                        MAX(energy_kcal) AS energy_kcal,
                        note,
                        MAX(timestamp) AS timestamp,
                        COUNT(*) AS entry_count
                 FROM nutrition_servings
                 ${where}
                 GROUP BY COALESCE(food_name, ''), COALESCE(note, '')
                 ORDER BY timestamp DESC
                 LIMIT ?`,
                [...params, perSourceLimit]
            );
            for (const r of rows) {
                const subParts = [];
                if (r.meal_group) subParts.push(r.meal_group);
                if (r.amount) subParts.push(r.amount);
                const metaParts = [];
                if (r.energy_kcal != null && r.energy_kcal > 0) metaParts.push(`${Math.round(r.energy_kcal)} kcal`);
                if (r.entry_count > 1) metaParts.push(`${r.entry_count} logs`);
                buckets.nutrition.push({
                    id: `nutrition_servings:${r.id}`,
                    category: 'nutrition',
                    subtype: 'Food',
                    icon: 'nutrition',
                    table: 'nutrition_servings',
                    rowId: r.id,
                    timestamp: r.timestamp,
                    date: toDayKey(r.timestamp),
                    title: r.food_name || 'Food Entry',
                    subtitle: subParts.join(' · '),
                    meta: metaParts.join(' · '),
                    note: r.note || '',
                    targetView: 'timeline'
                });
            }
        }
    }

    // 6. Music (grouped by track + artist + album + note so repeated plays collapse cleanly)
    if (tables.has('music')) {
        const tc = buildSqlTokenClause(['track_name', 'artist_name', 'album_name', 'note'], tokens);
        const conds = [tc.sql];
        const params = [...tc.params];
        if (hasRange) {
            conds.unshift('timestamp >= ? AND timestamp <= ?');
            params.unshift(startTs, endTs);
        }
        const where = `WHERE ${conds.join(' AND ')}`;
        counts.music = Number(
            dbService.query(
                `SELECT COUNT(*) AS c FROM (
                    SELECT 1 FROM music ${where}
                    GROUP BY COALESCE(track_name, ''), COALESCE(artist_name, ''), COALESCE(album_name, ''), COALESCE(note, '')
                 )`,
                params
            )[0]?.c || 0
        );

        if (want('music') && counts.music > 0) {
            const rows = dbService.query(
                `SELECT MAX(id) AS id,
                        track_name,
                        artist_name,
                        album_name,
                        content_type,
                        note,
                        MAX(timestamp) AS timestamp,
                        COUNT(*) AS play_count
                 FROM music
                 ${where}
                 GROUP BY COALESCE(track_name, ''), COALESCE(artist_name, ''), COALESCE(album_name, ''), COALESCE(note, '')
                 ORDER BY timestamp DESC
                 LIMIT ?`,
                [...params, perSourceLimit]
            );
            for (const r of rows) {
                buckets.music.push({
                    id: `music:${r.id}`,
                    category: 'music',
                    subtype: r.content_type === 'podcast' ? 'Podcast' : (r.content_type === 'audiobook' ? 'Audiobook' : 'Music'),
                    icon: 'music',
                    table: 'music',
                    rowId: r.id,
                    timestamp: r.timestamp,
                    date: toDayKey(r.timestamp),
                    title: r.track_name || 'Unknown Track',
                    subtitle: [r.artist_name, r.album_name].filter(Boolean).join(' · '),
                    meta: r.play_count > 1 ? `${r.play_count} plays` : '1 play',
                    note: r.note || '',
                    targetView: 'timeline'
                });
            }
        }
    }

    // 7. Social Posts
    if (tables.has('posts')) {
        const tc = buildSqlTokenClause(['text', 'reply_to', 'note'], tokens);
        const conds = [tc.sql];
        const params = [...tc.params];
        if (hasRange) {
            conds.unshift('timestamp >= ? AND timestamp <= ?');
            params.unshift(startTs, endTs);
        }
        const where = `WHERE ${conds.join(' AND ')}`;
        counts.social = Number(dbService.query(`SELECT COUNT(*) AS c FROM posts ${where}`, params)[0]?.c || 0);

        if (want('social') && counts.social > 0) {
            const rows = dbService.query(
                `SELECT * FROM posts ${where} ORDER BY timestamp DESC LIMIT ?`,
                [...params, perSourceLimit]
            );
            for (const r of rows) {
                const metaParts = [];
                if (r.likes > 0) metaParts.push(`${r.likes} ♥`);
                if (r.reposts > 0) metaParts.push(`${r.reposts} ↻`);
                buckets.social.push({
                    id: `posts:${r.id}`,
                    category: 'social',
                    subtype: 'Post',
                    icon: 'post',
                    table: 'posts',
                    rowId: r.id,
                    timestamp: r.timestamp,
                    date: toDayKey(r.timestamp),
                    title: buildSearchSnippet(r.text || 'Post', tokens, 120),
                    subtitle: r.reply_to ? `Reply to @${r.reply_to}` : '',
                    meta: metaParts.join(' · '),
                    note: r.note || '',
                    targetView: 'timeline'
                });
            }
        }
    }

    // 8. Notes across all tables
    const noteSources = category === 'notes'
        ? [...NOTE_EXTRA_SOURCES, ...NOTE_PRIMARY_SOURCES]
        : NOTE_EXTRA_SOURCES;

    let extraNotesCount = 0;
    let primaryNotesCount = 0;
    const noteItems = [];

    const scanNoteSource = (src, collectRows) => {
        if (!tables.has(src.table) || !tableHasColumn(src.table, 'note')) return 0;
        const exprs = src.titleCol ? ['note', src.titleCol] : ['note'];
        const tc = buildSqlTokenClause(exprs, tokens);
        const conds = ["note IS NOT NULL", "TRIM(note) != ''", tc.sql];
        const params = [...tc.params];

        // Require at least one search token to match `note` itself so rows with unrelated
        // notes aren't counted as note hits solely because their title matched.
        if (src.titleCol) {
            const noteChecks = tokens.map(t => {
                params.push(`%${escapeLikePattern(t)}%`);
                return "LOWER(CAST(COALESCE(note, '') AS TEXT)) LIKE ? ESCAPE '\\'";
            });
            conds.push(`(${noteChecks.join(' OR ')})`);
        }

        if (hasRange && !src.noDate) {
            if (src.isDateTable) {
                conds.unshift('date >= ? AND date <= ?');
                params.unshift(startDate, endDate);
            } else {
                conds.unshift('timestamp >= ? AND timestamp <= ?');
                params.unshift(startTs, endTs);
            }
        }

        const where = `WHERE ${conds.join(' AND ')}`;
        const c = Number(dbService.query(`SELECT COUNT(*) AS c FROM "${src.table}" ${where}`, params)[0]?.c || 0);
        if (!collectRows || c === 0) return c;

        const orderSql = src.noDate
            ? 'ORDER BY id DESC'
            : (src.isDateTable ? 'ORDER BY date DESC' : 'ORDER BY timestamp DESC');
        const rows = dbService.query(
            `SELECT * FROM "${src.table}" ${where} ${orderSql} LIMIT ?`,
            [...params, perSourceLimit]
        );
        for (const r of rows) {
            const ts = src.noDate
                ? (getLatestDataDate() || Date.now())
                : (src.isDateTable ? localNoonTs(r.date) : r.timestamp);
            const dateStr = src.noDate ? null : (src.isDateTable ? r.date : toDayKey(r.timestamp));
            const contextTitle = src.titleCol && r[src.titleCol]
                ? buildSearchSnippet(String(r[src.titleCol]), tokens, 70)
                : (r.name || '');
            noteItems.push({
                id: `note:${src.table}:${r.id}`,
                category: 'notes',
                subtype: src.label,
                icon: src.icon || 'note',
                table: src.table,
                rowId: r.id,
                timestamp: ts,
                date: dateStr,
                title: buildSearchSnippet(r.note, tokens, 110),
                subtitle: contextTitle ? `${src.label} · ${contextTitle}` : src.label,
                meta: '',
                note: '',
                lat: src.hasCoords ? (r.lat ?? null) : null,
                lng: src.hasCoords ? (r.lng ?? null) : null,
                targetView: src.targetView
            });
        }
        return c;
    };

    for (const src of NOTE_EXTRA_SOURCES) {
        extraNotesCount += scanNoteSource(src, want('notes'));
    }
    for (const src of NOTE_PRIMARY_SOURCES) {
        primaryNotesCount += scanNoteSource(src, category === 'notes');
    }

    counts.notes = extraNotesCount + primaryNotesCount;
    if (noteItems.length > 0) {
        noteItems.sort((a, b) => b.timestamp - a.timestamp);
        buckets.notes.push(...noteItems.slice(0, perSourceLimit));
    }

    // Total across distinct items (exclude primaryNotesCount from `all` since those rows are already counted in their primary category)
    counts.all = counts.places + counts.calendar + counts.finance + counts.health +
        counts.nutrition + counts.music + counts.social + extraNotesCount;

    let merged;
    if (category !== 'all') {
        merged = (buckets[category] || []).slice(0, limit);
    } else {
        // Balanced merge: guarantee up to 6 recent hits from every active category first,
        // then fill remaining capacity up to `limit` with the most recent remaining items.
        const activeBuckets = Object.values(buckets).filter(b => b.length > 0);
        const guaranteedPerCat = Math.max(4, Math.min(10, Math.floor(limit / Math.max(1, activeBuckets.length))));
        const picked = [];
        const overflow = [];
        for (const b of activeBuckets) {
            picked.push(...b.slice(0, guaranteedPerCat));
            overflow.push(...b.slice(guaranteedPerCat));
        }
        overflow.sort((a, b) => b.timestamp - a.timestamp);
        merged = [...picked, ...overflow.slice(0, Math.max(0, limit - picked.length))];
        merged.sort((a, b) => b.timestamp - a.timestamp);
        merged = merged.slice(0, limit);
    }

    const totalMatches = category === 'all' ? counts.all : (counts[category] || 0);
    return {
        query: String(query ?? '').trim(),
        tokens,
        results: merged,
        countsByCategory: counts,
        totalMatches
    };
}
