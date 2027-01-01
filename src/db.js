// SQLite magic header ID ('LIFE' in ASCII) and current schema version.
export const APP_APPLICATION_ID = 0x4c494645;
export const APP_SCHEMA_VERSION = 4;

const EXPECTED_SCHEMA_TABLES = [
    'import_batches', 'location', 'place_visits', 'weight', 'sleep', 'steps',
    'activities', 'balances', 'transactions',
    'electricity_hourly', 'gas_daily', 'heart', 'body_temperature', 'height',
    'water_daily', 'nutrition_daily', 'nutrition_servings', 'music', 'posts',
    'calendar_events', 'dives'
];
const EXPECTED_MIN_INDEX_COUNT = 60;

/**
 * Declarative versioned schema migration registry (`targetVersion -> (dbService) => void`).
 * Future schema upgrades (`2`, `3`, ...) execute sequentially inside atomic transactions
 * so decade-old `.sqlite` files upgrade deterministically without ad-hoc startup patches.
 */
export const SCHEMA_MIGRATIONS = {
    1(service) {
        service.refreshTables();
        if (service.tables.includes('blood_pressure') && !service.tables.includes('heart')) {
            service.query('ALTER TABLE blood_pressure RENAME TO heart');
            service.query('DROP INDEX IF EXISTS idx_blood_pressure_timestamp');
            service.refreshTables();
        }
        for (const table of service.tables) {
            if (table === 'import_batches') continue;
            const cols = service.driver.queryAll(`PRAGMA table_info("${table}")`).map(c => c.name);
            if (!cols.includes('import_batch_id')) {
                service.query(`ALTER TABLE "${table}" ADD COLUMN import_batch_id INTEGER`);
            }
        }
    },
    2(service) {
        service.refreshTables();
        for (const table of ['electricity_hourly', 'gas_daily', 'water_daily']) {
            if (!service.tables.includes(table)) continue;
            const cols = service.driver.queryAll(`PRAGMA table_info("${table}")`).map(c => c.name);
            if (!cols.includes('location')) {
                service.driver.run(`ALTER TABLE "${table}" ADD COLUMN location TEXT`);
            }
        }
        service.driver.run('DROP INDEX IF EXISTS idx_electricity_hourly_timestamp');
        service.driver.run('DROP INDEX IF EXISTS idx_gas_daily_date_source');
        service.driver.run('DROP INDEX IF EXISTS idx_water_daily_date_source');
        if (service.tables.includes('electricity_hourly')) {
            service.driver.run('CREATE INDEX IF NOT EXISTS idx_electricity_hourly_timestamp ON electricity_hourly (timestamp)');
            service.driver.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_electricity_hourly_ts_loc ON electricity_hourly (timestamp, IFNULL(location, ''))");
        }
        if (service.tables.includes('gas_daily')) {
            service.driver.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_gas_daily_date_loc_source ON gas_daily (date, IFNULL(location, ''), IFNULL(source, ''))");
        }
        if (service.tables.includes('water_daily')) {
            service.driver.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_water_daily_date_loc_source ON water_daily (date, IFNULL(location, ''), IFNULL(source, ''))");
        }
        service.refreshTables();
    },
    3(service) {
        service.refreshTables();
        const additions = {
            weight: [
                ['visceral_fat_index', 'REAL'],
                ['bmr_kcal', 'REAL'],
                ['metabolic_age_years', 'REAL'],
                ['fat_free_mass_kg', 'REAL'],
                ['extracellular_water_kg', 'REAL'],
                ['intracellular_water_kg', 'REAL'],
                ['nerve_health_score', 'REAL'],
                ['extra_json', 'TEXT']
            ],
            sleep: [
                ['respiratory_rate_bpm', 'REAL'],
                ['apnea_hypopnea_index', 'REAL'],
                ['spo2_percent', 'REAL'],
                ['hrv_rmssd_ms', 'REAL']
            ],
            steps: [
                ['passive_calories_kcal', 'REAL'],
                ['elevation_meters', 'REAL']
            ],
            activities: [
                ['vo2_max', 'REAL'],
                ['training_load', 'REAL']
            ],
            heart: [
                ['hr_min_bpm', 'INTEGER'],
                ['hr_max_bpm', 'INTEGER'],
                ['hr_resting_bpm', 'INTEGER'],
                ['hrv_rmssd_ms', 'REAL'],
                ['hrv_sdnn_ms', 'REAL'],
                ['spo2_percent', 'REAL'],
                ['pwv_meters_per_second', 'REAL'],
                ['vascular_age_years', 'REAL'],
                ['ecg_afib_result', 'TEXT']
            ],
            body_temperature: [
                ['temperature_min_c', 'REAL'],
                ['temperature_max_c', 'REAL'],
                ['extra_json', 'TEXT']
            ]
        };
        for (const [table, colsToAdd] of Object.entries(additions)) {
            if (!service.tables.includes(table)) continue;
            const existingCols = new Set(service.driver.queryAll(`PRAGMA table_info("${table}")`).map(c => c.name));
            for (const [colName, colType] of colsToAdd) {
                if (!existingCols.has(colName)) {
                    service.driver.run(`ALTER TABLE "${table}" ADD COLUMN "${colName}" ${colType}`);
                }
            }
        }
        service.refreshTables();
    },
    4(service) {
        service.refreshTables();
        const hasAccounts = service.tables.includes('accounts');
        const hasAccountBalances = service.tables.includes('account_balances');
        const hasTransactions = service.tables.includes('transactions');

        const accountLabelById = new Map();
        const accountRows = hasAccounts
            ? service.driver.queryAll('SELECT id, name, account_number, currency, balance_cents, import_batch_id, source, note FROM accounts ORDER BY id ASC')
            : [];
        if (accountRows.length > 0) {
            const nameCounts = new Map();
            for (const a of accountRows) {
                const nm = a.name ? String(a.name).trim() : '';
                if (nm) nameCounts.set(nm.toLowerCase(), (nameCounts.get(nm.toLowerCase()) || 0) + 1);
            }
            for (const a of accountRows) {
                const nm = a.name ? String(a.name).trim() : '';
                const num = a.account_number ? String(a.account_number).trim() : '';
                let label = nm || num || null;
                if (nm && num && (nameCounts.get(nm.toLowerCase()) || 0) > 1 && !nm.includes(num)) {
                    label = `${nm} (${num})`;
                }
                accountLabelById.set(a.id, { label, currency: a.currency || 'USD', row: a });
            }
        }

        service.driver.run(
            'CREATE TABLE IF NOT EXISTS balances (id INTEGER PRIMARY KEY, timestamp INTEGER, account TEXT, balance_cents INTEGER, currency TEXT, import_batch_id INTEGER REFERENCES import_batches(id) ON DELETE SET NULL, source TEXT, note TEXT)'
        );
        service.driver.run('CREATE INDEX IF NOT EXISTS idx_balances_timestamp ON balances (timestamp)');
        service.driver.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_balances_acc_ts ON balances (IFNULL(account, ''), timestamp)");

        const accountsWithSnapshots = new Set();
        if (hasAccountBalances) {
            const snapRows = service.driver.queryAll(
                'SELECT timestamp, account_id, balance_cents, currency, import_batch_id, source, note FROM account_balances ORDER BY timestamp ASC, id ASC'
            );
            for (const s of snapRows) {
                const meta = s.account_id != null ? accountLabelById.get(s.account_id) : null;
                if (s.account_id != null) accountsWithSnapshots.add(s.account_id);
                const acct = meta ? meta.label : null;
                const cur = s.currency || (meta ? meta.currency : 'USD');
                service.driver.run(
                    'INSERT OR REPLACE INTO balances (timestamp, account, balance_cents, currency, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?)',
                    [s.timestamp, acct, s.balance_cents, cur, s.import_batch_id ?? null, s.source ?? null, s.note ?? null]
                );
            }
        }

        if (hasTransactions) {
            const txCols = new Set(service.driver.queryAll('PRAGMA table_info("transactions")').map(c => c.name));
            if (txCols.has('account_id') || txCols.has('balance_cents')) {
                if (txCols.has('balance_cents')) {
                    const txBalRows = service.driver.queryAll(
                        `SELECT timestamp, ${txCols.has('account_id') ? 'account_id' : 'NULL AS account_id'}, ${txCols.has('account') ? 'account' : 'NULL AS account'}, balance_cents, currency, import_batch_id, source
                         FROM transactions
                         WHERE balance_cents IS NOT NULL AND timestamp IS NOT NULL
                         ORDER BY timestamp ASC, id ASC`
                    );
                    for (const tb of txBalRows) {
                        const meta = tb.account_id != null ? accountLabelById.get(tb.account_id) : null;
                        if (tb.account_id != null) accountsWithSnapshots.add(tb.account_id);
                        const acct = tb.account ?? (meta ? meta.label : null);
                        const cur = tb.currency || (meta ? meta.currency : 'USD');
                        service.driver.run(
                            'INSERT OR IGNORE INTO balances (timestamp, account, balance_cents, currency, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, NULL)',
                            [tb.timestamp, acct, tb.balance_cents, cur, tb.import_batch_id ?? null, tb.source ?? null]
                        );
                    }
                }

                service.driver.run(
                    'CREATE TABLE transactions_v4 (id INTEGER PRIMARY KEY, timestamp INTEGER, account TEXT, amount_cents INTEGER, currency TEXT, description TEXT, category TEXT, status TEXT, transaction_id TEXT, import_batch_id INTEGER REFERENCES import_batches(id) ON DELETE SET NULL, source TEXT, note TEXT)'
                );
                const oldTxRows = service.driver.queryAll('SELECT * FROM transactions ORDER BY id ASC');
                for (const t of oldTxRows) {
                    const meta = t.account_id != null ? accountLabelById.get(t.account_id) : null;
                    const acct = t.account !== undefined ? t.account : (meta ? meta.label : null);
                    const cur = t.currency || (meta ? meta.currency : 'USD');
                    service.driver.run(
                        'INSERT INTO transactions_v4 (id, timestamp, account, amount_cents, currency, description, category, status, transaction_id, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                        [
                            t.id,
                            t.timestamp ?? null,
                            acct,
                            t.amount_cents ?? null,
                            cur,
                            t.description ?? null,
                            t.category ?? null,
                            t.status ?? null,
                            t.transaction_id ?? null,
                            t.import_batch_id ?? null,
                            t.source ?? null,
                            t.note ?? null
                        ]
                    );
                }
                service.driver.run('DROP TABLE transactions');
                service.driver.run('ALTER TABLE transactions_v4 RENAME TO transactions');
            }
        }

        if (accountRows.length > 0) {
            const fallbackTsRows = service.driver.queryAll(
                'SELECT COALESCE((SELECT MAX(timestamp) FROM balances), (SELECT MAX(timestamp) FROM transactions)) AS max_ts'
            );
            const fallbackTs = Number(fallbackTsRows[0]?.max_ts) || 1735689600000;
            for (const a of accountRows) {
                if (accountsWithSnapshots.has(a.id)) continue;
                if (a.balance_cents === null || a.balance_cents === undefined) continue;
                if (Number(a.balance_cents) === 0 && service.tables.includes('transactions')) {
                    const meta = accountLabelById.get(a.id);
                    const txCheck = service.driver.queryAll(
                        "SELECT COUNT(*) AS cnt FROM transactions WHERE IFNULL(account, '') = ?",
                        [meta?.label ?? '']
                    );
                    if (Number(txCheck[0]?.cnt || 0) > 0) continue;
                }
                const meta = accountLabelById.get(a.id);
                let snapTs = fallbackTs;
                if (a.import_batch_id && service.tables.includes('import_batches')) {
                    const bRows = service.driver.queryAll('SELECT timestamp FROM import_batches WHERE id = ?', [a.import_batch_id]);
                    if (bRows.length > 0 && bRows[0].timestamp) snapTs = bRows[0].timestamp;
                }
                service.driver.run(
                    'INSERT OR IGNORE INTO balances (timestamp, account, balance_cents, currency, import_batch_id, source, note) VALUES (?, ?, ?, ?, ?, ?, ?)',
                    [snapTs, meta ? meta.label : null, a.balance_cents, a.currency || 'USD', a.import_batch_id ?? null, a.source ?? null, a.note ?? null]
                );
            }
        }

        if (hasAccountBalances) {
            service.driver.run('DROP TABLE IF EXISTS account_balances');
        }
        if (hasAccounts) {
            service.driver.run('DROP TABLE IF EXISTS accounts');
        }
        if (service.tables.includes('transactions')) {
            service.driver.run('CREATE INDEX IF NOT EXISTS idx_transactions_timestamp ON transactions (timestamp)');
            service.driver.run('CREATE INDEX IF NOT EXISTS idx_transactions_account_ts ON transactions (account, timestamp)');
            service.driver.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_transactions_txid_source ON transactions (IFNULL(account, ''), transaction_id, IFNULL(source, '')) WHERE transaction_id IS NOT NULL");
        }
        service.refreshTables();
    }
};

export class DiskConflictError extends Error {
    constructor(message) {
        super(message);
        this.name = 'DiskConflictError';
        this.code = 'DISK_CONFLICT';
    }
}

let cachedSqlJsPromise = null;

/**
 * Loads the vendored SQLite WebAssembly engine (`vendor/sql-wasm.js` + `vendor/sql-wasm.wasm`)
 * using standard Web APIs (`WebAssembly`, `URL`, `TextDecoder`, `Uint8Array`) across browsers,
 * Web Workers, Deno, Bun, and Node.js without any native or `node:sqlite` dependency.
 */
async function loadSqlJs() {
    if (cachedSqlJsPromise) return cachedSqlJsPromise;

    if (typeof globalThis.initSqlJs === 'function') {
        cachedSqlJsPromise = globalThis.initSqlJs({
            locateFile: filename => `vendor/${filename}`
        });
        return cachedSqlJsPromise;
    }

    cachedSqlJsPromise = (async () => {
        const jsUrl = new URL('../vendor/sql-wasm.js', import.meta.url);
        const wasmUrl = new URL('../vendor/sql-wasm.wasm', import.meta.url);

        let jsText;
        let wasmBytes;
        if (jsUrl.protocol !== 'file:' && typeof fetch === 'function') {
            const [jsRes, wasmRes] = await Promise.all([fetch(jsUrl), fetch(wasmUrl)]);
            jsText = await jsRes.text();
            wasmBytes = new Uint8Array(await wasmRes.arrayBuffer());
        } else {
            const { cliHost } = await import('./utils/cli-host.js');
            [jsText, wasmBytes] = await Promise.all([
                cliHost.readText(jsUrl),
                cliHost.readBytes(wasmUrl)
            ]);
        }

        const mod = { exports: {} };
        const factory = new Function('module', 'exports', '__dirname', 'require', jsText);
        factory(mod, mod.exports, '', () => ({}));
        const initFn = mod.exports?.default || mod.exports;
        return initFn({ wasmBinary: wasmBytes });
    })();

    return cachedSqlJsPromise;
}

function normalizeSqlParams(params) {
    for (let i = 0; i < params.length; i++) {
        if (params[i] === undefined) {
            return params.map(v => (v === undefined ? null : v));
        }
    }
    return params;
}

/**
 * Universal WebAssembly SQLite driver (`sql.js`) shared identically across Browser and CLI.
 */
class SqlJsDriver {
    constructor(db) {
        this.db = db;
        this.mutationVersion = 0;
    }

    queryAll(sql, params = []) {
        if (params.length > 0) {
            const bound = normalizeSqlParams(params);
            const stmt = this.db.prepare(sql);
            try {
                stmt.bind(bound);
                const results = [];
                while (stmt.step()) {
                    results.push(stmt.getAsObject());
                }
                return results;
            } finally {
                stmt.free();
            }
        }

        const result = this.db.exec(sql);
        if (!result || result.length === 0) return [];
        const { columns, values } = result[0];
        return values.map(row => {
            const obj = {};
            columns.forEach((col, index) => {
                obj[col] = row[index];
            });
            return obj;
        });
    }

    run(sql, params = []) {
        this.mutationVersion++;
        if (params.length > 0) {
            const bound = normalizeSqlParams(params);
            const stmt = this.db.prepare(sql);
            try {
                stmt.run(bound);
            } finally {
                stmt.free();
            }
            return;
        }
        this.db.exec(sql);
    }

    /**
     * Creates a scoped prepared-statement cache for tight batch loops.
     * Call `scope.close()` in a `finally` block to free all compiled WASM statements.
     */
    createStatementScope() {
        const driver = this;
        const db = this.db;
        const stmts = new Map();
        let rowIdStmt = null;

        const getStmt = (sql) => {
            let stmt = stmts.get(sql);
            if (!stmt) {
                stmt = db.prepare(sql);
                stmts.set(sql, stmt);
            }
            return stmt;
        };

        return {
            run(sql, params = []) {
                driver.mutationVersion++;
                const stmt = getStmt(sql);
                const bound = normalizeSqlParams(params);
                try {
                    stmt.run(bound);
                } catch (err) {
                    try { stmt.reset(); } catch {}
                    throw err;
                }
            },
            queryAll(sql, params = []) {
                const stmt = getStmt(sql);
                const bound = normalizeSqlParams(params);
                try {
                    stmt.bind(bound);
                    const results = [];
                    while (stmt.step()) {
                        results.push(stmt.getAsObject());
                    }
                    return results;
                } finally {
                    try { stmt.reset(); } catch {}
                }
            },
            lastInsertRowId() {
                if (!rowIdStmt) {
                    rowIdStmt = db.prepare('SELECT last_insert_rowid()');
                }
                try {
                    rowIdStmt.step();
                    const row = rowIdStmt.get();
                    return row && row.length > 0 ? row[0] : null;
                } finally {
                    try { rowIdStmt.reset(); } catch {}
                }
            },
            close() {
                for (const stmt of stmts.values()) {
                    try { stmt.free(); } catch {}
                }
                stmts.clear();
                if (rowIdStmt) {
                    try { rowIdStmt.free(); } catch {}
                    rowIdStmt = null;
                }
            }
        };
    }

    export() {
        const bytes = this.db.export();
        // sql.js closes and reopens the SQLite handle inside export(), resetting connection pragmas
        this.db.run('PRAGMA foreign_keys = ON');
        return bytes;
    }

    close() {
        this.db.close();
    }
}

class DatabaseService {
    constructor() {
        this.db = null;
        this.driver = null;
        this.tables = [];
        this._tableColumnsCache = new Map();
        this._schemaVerified = false;
        this.isImportingBatch = false;
        this.fileHandle = null;
        this.lastKnownDiskMeta = null;
        this.hasExternalConflict = false;
        this.suppressModificationEvents = false;
        this.isReadOnlyNewerSchema = false;
        this.schemaVersion = 0;
        this._saveChain = Promise.resolve();
        this.instanceId = Math.random().toString(36).slice(2, 12);
        this._onExternalConflict = null;
        this._onSaved = null;
        this._syncChannel = null;
        this._initSyncChannel();
    }

    _initSyncChannel() {
        if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') return;
        try {
            this._syncChannel = new BroadcastChannel('life-dashboard-sync');
            if (typeof this._syncChannel.unref === 'function') {
                this._syncChannel.unref();
            }
            this._syncChannel.onmessage = (event) => {
                const msg = event.data;
                if (!msg || msg.type !== 'db-saved' || msg.instanceId === this.instanceId) return;
                if (!this.fileHandle || msg.fileName !== this.fileHandle.name) return;
                if (this.lastKnownDiskMeta &&
                    (msg.lastModified !== this.lastKnownDiskMeta.lastModified || msg.size !== this.lastKnownDiskMeta.size)) {
                    this.hasExternalConflict = true;
                    if (this._onExternalConflict) {
                        this._onExternalConflict(msg);
                    }
                }
            };
        } catch {
            this._syncChannel = null;
        }
    }

    set onExternalConflict(callback) {
        this._onExternalConflict = callback;
    }

    setFileHandle(handle) {
        this.fileHandle = handle;
        this.hasExternalConflict = false;
        if (!handle) {
            this.lastKnownDiskMeta = null;
        }
    }

    async recordHandleDiskMeta(handle = this.fileHandle) {
        if (!handle || typeof handle.getFile !== 'function') return null;
        const file = await handle.getFile();
        this.lastKnownDiskMeta = {
            lastModified: file.lastModified,
            size: file.size
        };
        this.hasExternalConflict = false;
        return this.lastKnownDiskMeta;
    }

    getUserVersion() {
        if (!this.driver) return 0;
        const rows = this.driver.queryAll('PRAGMA user_version');
        return rows.length > 0 ? Number(rows[0].user_version || 0) : 0;
    }

    getApplicationId() {
        if (!this.driver) return 0;
        const rows = this.driver.queryAll('PRAGMA application_id');
        return rows.length > 0 ? Number(rows[0].application_id || 0) : 0;
    }

    /**
     * Runs SQLite's built-in integrity and foreign-key checks.
     */
    verifyIntegrity({ full = false } = {}) {
        if (!this.driver) throw new Error('Database not connected');
        const pragma = full ? 'integrity_check' : 'quick_check';
        const rows = this.driver.queryAll(`PRAGMA ${pragma}`);
        const col = full ? 'integrity_check' : 'quick_check';
        const ok = rows.length === 1 && rows[0][col] === 'ok';
        if (!ok) {
            throw new Error(`Database integrity check failed: ${JSON.stringify(rows)}`);
        }
        const fkViolations = this.driver.queryAll('PRAGMA foreign_key_check');
        if (fkViolations.length > 0) {
            throw new Error(`Foreign key check failed (${fkViolations.length} violations): ${JSON.stringify(fkViolations.slice(0, 5))}`);
        }
        return true;
    }

    /**
     * Reclaims unused pages and updates query planner statistics for multi-decade performance.
     */
    optimize() {
        if (!this.driver) throw new Error('Database not connected');
        if (this.isReadOnlyNewerSchema) {
            throw new Error('Cannot optimize a read-only newer-schema database.');
        }
        this.driver.run('PRAGMA optimize');
        this.driver.run('ANALYZE');
        this.driver.run('VACUUM');
        this.notifyModification();
    }

    /**
     * Serializes writes to disk through a single promise queue (and cross-tab Web Lock),
     * checks that another tab/process has not modified the underlying file since it was
     * opened, and verifies SQLite integrity before writing.
     */
    saveToDisk(handle = this.fileHandle, { forceOverwrite = false } = {}) {
        const writeTask = async () => {
            if (!this.driver) return false;
            if (this.isReadOnlyNewerSchema) {
                throw new Error(
                    `Refusing to overwrite database with newer schema version (${this.schemaVersion} > ${APP_SCHEMA_VERSION}).`
                );
            }
            if (!handle) {
                console.warn('Cannot save to disk: No file handle available.');
                return false;
            }

            if (!forceOverwrite && handle === this.fileHandle && this.lastKnownDiskMeta && typeof handle.getFile === 'function') {
                const currentFile = await handle.getFile();
                if (currentFile.lastModified !== this.lastKnownDiskMeta.lastModified ||
                    currentFile.size !== this.lastKnownDiskMeta.size) {
                    this.hasExternalConflict = true;
                    if (this._onExternalConflict) {
                        this._onExternalConflict({
                            fileName: handle.name,
                            lastModified: currentFile.lastModified,
                            size: currentFile.size
                        });
                    }
                    throw new DiskConflictError(
                        `File "${handle.name}" changed on disk since this tab opened it. Reload or use Save As to avoid overwriting newer changes.`
                    );
                }
            }

            this.verifyIntegrity();
            const data = this.export();
            return this._writeBytesToHandle(data, handle, { forceOverwrite: true });
        };

        const runWithLock = () => {
            if (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function') {
                return navigator.locks.request('life-dashboard-file-save', writeTask);
            }
            return writeTask();
        };

        const op = this._saveChain.then(runWithLock);
        this._saveChain = op.catch(() => {});
        return op;
    }

    /**
     * Writes pre-verified, pre-exported SQLite bytes (e.g. produced inside the
     * Import Web Worker) to disk through the same lock and external-conflict guard
     * as `saveToDisk`, without repeating main-thread `verifyIntegrity()` or `export()`.
     */
    saveExportedBytesToDisk(exportedBytes, handle = this.fileHandle, { forceOverwrite = false } = {}) {
        const writeTask = async () => {
            if (!exportedBytes || exportedBytes.byteLength === 0) return false;
            if (this.isReadOnlyNewerSchema) {
                throw new Error(
                    `Refusing to overwrite database with newer schema version (${this.schemaVersion} > ${APP_SCHEMA_VERSION}).`
                );
            }
            if (!handle) {
                console.warn('Cannot save to disk: No file handle available.');
                return false;
            }
            return this._writeBytesToHandle(exportedBytes, handle, { forceOverwrite });
        };

        const runWithLock = () => {
            if (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function') {
                return navigator.locks.request('life-dashboard-file-save', writeTask);
            }
            return writeTask();
        };

        const op = this._saveChain.then(runWithLock);
        this._saveChain = op.catch(() => {});
        return op;
    }

    async _writeBytesToHandle(data, handle, { forceOverwrite = false } = {}) {
        if (!forceOverwrite && handle === this.fileHandle && this.lastKnownDiskMeta && typeof handle.getFile === 'function') {
            const currentFile = await handle.getFile();
            if (currentFile.lastModified !== this.lastKnownDiskMeta.lastModified ||
                currentFile.size !== this.lastKnownDiskMeta.size) {
                this.hasExternalConflict = true;
                if (this._onExternalConflict) {
                    this._onExternalConflict({
                        fileName: handle.name,
                        lastModified: currentFile.lastModified,
                        size: currentFile.size
                    });
                }
                throw new DiskConflictError(
                    `File "${handle.name}" changed on disk since this tab opened it. Reload or use Save As to avoid overwriting newer changes.`
                );
            }
        }

        const writable = await handle.createWritable();
        await writable.write(data);
        await writable.close();

        const meta = await this.recordHandleDiskMeta(handle);
        if (this._syncChannel && meta && handle.name) {
            try {
                this._syncChannel.postMessage({
                    type: 'db-saved',
                    instanceId: this.instanceId,
                    fileName: handle.name,
                    lastModified: meta.lastModified,
                    size: meta.size
                });
            } catch {
                // Ignore BroadcastChannel errors
            }
        }
        if (this._onSaved) {
            this._onSaved();
        }
        return true;
    }

    async connect(file) {
        const arrayBuffer = await file.arrayBuffer();
        const uint8Array = new Uint8Array(arrayBuffer);
        await this.connectBytes(uint8Array);
        this.lastKnownDiskMeta = (typeof file.lastModified === 'number' && typeof file.size === 'number')
            ? { lastModified: file.lastModified, size: file.size }
            : null;
        return true;
    }

    /**
     * Opens an in-memory WebAssembly SQLite database from standard `Uint8Array` bytes
     * (or creates a blank database when `uint8Array` is null/empty).
     */
    async connectBytes(uint8Array = null, { skipSchemaInit = false } = {}) {
        const SQL = await loadSqlJs();
        if (this.driver) {
            this.driver.close();
        }
        const bytes = uint8Array && uint8Array.byteLength > 0 ? uint8Array : undefined;
        this.db = new SQL.Database(bytes);
        this.driver = new SqlJsDriver(this.db);
        this._tableColumnsCache.clear();
        this._schemaVerified = false;
        this.lastKnownDiskMeta = null;
        this.hasExternalConflict = false;

        if (skipSchemaInit) {
            this.driver.run('PRAGMA foreign_keys = ON');
            this.schemaVersion = this.getUserVersion();
            this.isReadOnlyNewerSchema = this.schemaVersion > APP_SCHEMA_VERSION;
            this.suppressModificationEvents = true;
            try {
                this.refreshTables();
            } finally {
                this.suppressModificationEvents = false;
            }
        } else {
            this._initializeOpenedDatabase();
        }
        return true;
    }

    /**
     * Portable file loader using WebAssembly SQLite (`Uint8Array` in -> WASM SQLite).
     */
    async connectFile(dbPath, options = {}) {
        const { cliHost } = await import('./utils/cli-host.js');
        const bytes = (await cliHost.exists(dbPath)) ? await cliHost.readBytes(dbPath) : null;
        return this.connectBytes(bytes, options);
    }

    async connectNode(dbPath, options = {}) {
        return this.connectFile(dbPath, options);
    }

    async ensureInitialized() {
        if (this.driver) {
            if (!this.isReadOnlyNewerSchema) {
                this.ensureSchema();
            }
            return;
        }
        await this.connectBytes(null);
    }

    _initializeOpenedDatabase() {
        this.driver.run('PRAGMA foreign_keys = ON');
        this.schemaVersion = this.getUserVersion();
        if (this.schemaVersion > APP_SCHEMA_VERSION) {
            this.isReadOnlyNewerSchema = true;
            this.suppressModificationEvents = true;
            try {
                this.refreshTables();
            } finally {
                this.suppressModificationEvents = false;
            }
            console.warn(
                `Database schema version (${this.schemaVersion}) is newer than supported (${APP_SCHEMA_VERSION}). Opened in read-only mode.`
            );
            return;
        }

        this.isReadOnlyNewerSchema = false;
        this.ensureSchema();
    }

    _hasCompleteCurrentSchema() {
        if (!this.driver) return false;
        if (this.schemaVersion !== APP_SCHEMA_VERSION) return false;
        if (this.getApplicationId() !== APP_APPLICATION_ID) return false;

        this.refreshTables();
        const tableSet = new Set(this.tables);
        for (const expected of EXPECTED_SCHEMA_TABLES) {
            if (!tableSet.has(expected)) return false;
        }
        const idxCountRows = this.driver.queryAll(
            "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'"
        );
        const idxCount = idxCountRows.length > 0 ? Number(idxCountRows[0].cnt || 0) : 0;
        return idxCount >= EXPECTED_MIN_INDEX_COUNT;
    }

    ensureSchema() {
        if (!this.driver || this.isReadOnlyNewerSchema || this._schemaVerified) return;

        this.suppressModificationEvents = true;
        try {
            if (this._hasCompleteCurrentSchema()) {
                this._schemaVerified = true;
                return;
            }
            this.createSchema();
        } finally {
            this.suppressModificationEvents = false;
        }
    }

    /**
     * Runs sequential versioned migrations from the database's current `PRAGMA user_version`
     * up to `targetVersion`, wrapping each version step in an atomic transaction.
     */
    runSchemaMigrations({ targetVersion = APP_SCHEMA_VERSION, migrations = SCHEMA_MIGRATIONS } = {}) {
        if (!this.driver || this.isReadOnlyNewerSchema) return 0;

        this.refreshTables();
        let currentVersion = this.getUserVersion();
        if (this.tables.length === 0 || currentVersion >= targetVersion) {
            return 0;
        }

        let appliedSteps = 0;
        for (let nextVersion = currentVersion + 1; nextVersion <= targetVersion; nextVersion++) {
            const migrateFn = migrations[nextVersion];
            this.driver.run('BEGIN TRANSACTION');
            try {
                if (typeof migrateFn === 'function') {
                    migrateFn(this);
                }
                this.driver.run(`PRAGMA user_version = ${nextVersion}`);
                this.driver.run('COMMIT');
                this.schemaVersion = nextVersion;
                currentVersion = nextVersion;
                appliedSteps++;
            } catch (err) {
                try {
                    this.driver.run('ROLLBACK');
                } catch {
                    // Ignore rollback failure if SQLite already rolled back
                }
                throw err;
            }
        }

        this.refreshTables();
        return appliedSteps;
    }

    createSchema() {
        // Apply any pending versioned upgrades on existing pre-current databases first
        this.runSchemaMigrations();

        // Note: keep column definitions free of commas inside CHECK(...) expressions so
        // schema-doc and demo-db column parsers split cleanly on column commas.
        const schemas = [
            `CREATE TABLE IF NOT EXISTS import_batches (
                id INTEGER PRIMARY KEY,
                timestamp INTEGER,
                filename TEXT,
                sha256 TEXT,
                provider TEXT,
                rows_processed INTEGER,
                errors_count INTEGER,
                source TEXT,
                note TEXT
            )`,
            `CREATE TABLE IF NOT EXISTS location (id INTEGER PRIMARY KEY, timestamp INTEGER, lat REAL CHECK(lat IS NULL OR (lat >= -90 AND lat <= 90)), lng REAL CHECK(lng IS NULL OR (lng >= -180 AND lng <= 180)), altitude_meters REAL, accuracy_meters REAL, activity_type TEXT, import_batch_id INTEGER REFERENCES import_batches(id) ON DELETE SET NULL, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS place_visits (id INTEGER PRIMARY KEY, timestamp INTEGER, end_timestamp INTEGER, lat REAL CHECK(lat IS NULL OR (lat >= -90 AND lat <= 90)), lng REAL CHECK(lng IS NULL OR (lng >= -180 AND lng <= 180)), place_id TEXT, name TEXT, address TEXT, semantic_type TEXT, import_batch_id INTEGER REFERENCES import_batches(id) ON DELETE SET NULL, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS weight (id INTEGER PRIMARY KEY, timestamp INTEGER, weight_kg REAL CHECK(weight_kg IS NULL OR weight_kg > 0), fat_mass_kg REAL, bone_mass_kg REAL, muscle_mass_kg REAL, hydration_kg REAL, visceral_fat_index REAL, bmr_kcal REAL, metabolic_age_years REAL, fat_free_mass_kg REAL, extracellular_water_kg REAL, intracellular_water_kg REAL, nerve_health_score REAL, extra_json TEXT, import_batch_id INTEGER REFERENCES import_batches(id) ON DELETE SET NULL, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS sleep (id INTEGER PRIMARY KEY, timestamp INTEGER, start_timestamp INTEGER, duration_hours REAL CHECK(duration_hours IS NULL OR duration_hours >= 0), light_seconds INTEGER, deep_seconds INTEGER, rem_seconds INTEGER, awake_seconds INTEGER, wake_up_seconds INTEGER, duration_to_sleep_seconds INTEGER, duration_to_wake_up_seconds INTEGER, snoring_seconds INTEGER, snoring_episodes INTEGER, average_heart_rate_bpm INTEGER, heart_rate_min_bpm INTEGER, heart_rate_max_bpm INTEGER, respiratory_rate_bpm REAL, apnea_hypopnea_index REAL, spo2_percent REAL, hrv_rmssd_ms REAL, tz_offset_minutes INTEGER, extra_json TEXT, import_batch_id INTEGER REFERENCES import_batches(id) ON DELETE SET NULL, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS steps (id INTEGER PRIMARY KEY, date TEXT CHECK(date IS NULL OR date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'), count INTEGER CHECK(count IS NULL OR count >= 0), type TEXT, distance_meters REAL, calories_kcal REAL, passive_calories_kcal REAL, elevation_meters REAL, import_batch_id INTEGER REFERENCES import_batches(id) ON DELETE SET NULL, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS activities (id INTEGER PRIMARY KEY, timestamp INTEGER, end_timestamp INTEGER, type TEXT, calories_kcal REAL, distance_meters REAL, steps INTEGER, elevation_meters REAL, hr_average_bpm INTEGER, vo2_max REAL, training_load REAL, tz_offset_minutes INTEGER, extra_json TEXT, import_batch_id INTEGER REFERENCES import_batches(id) ON DELETE SET NULL, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS balances (id INTEGER PRIMARY KEY, timestamp INTEGER, account TEXT, balance_cents INTEGER, currency TEXT, import_batch_id INTEGER REFERENCES import_batches(id) ON DELETE SET NULL, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS transactions (id INTEGER PRIMARY KEY, timestamp INTEGER, account TEXT, amount_cents INTEGER, currency TEXT, description TEXT, category TEXT, status TEXT, transaction_id TEXT, import_batch_id INTEGER REFERENCES import_batches(id) ON DELETE SET NULL, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS electricity_hourly (id INTEGER PRIMARY KEY, timestamp INTEGER, location TEXT, grid_import_kwh REAL, grid_export_kwh REAL, solar_kwh REAL, home_consumption_kwh REAL, vehicle_kwh REAL, battery_kwh REAL, cost_usd REAL, import_batch_id INTEGER REFERENCES import_batches(id) ON DELETE SET NULL, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS gas_daily (id INTEGER PRIMARY KEY, date TEXT CHECK(date IS NULL OR date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'), location TEXT, usage_therms REAL, cost_usd REAL, import_batch_id INTEGER REFERENCES import_batches(id) ON DELETE SET NULL, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS heart (id INTEGER PRIMARY KEY, timestamp INTEGER, systolic_mmhg INTEGER, diastolic_mmhg INTEGER, heart_rate_bpm INTEGER, hr_min_bpm INTEGER, hr_max_bpm INTEGER, hr_resting_bpm INTEGER, hrv_rmssd_ms REAL, hrv_sdnn_ms REAL, spo2_percent REAL, pwv_meters_per_second REAL, vascular_age_years REAL, ecg_afib_result TEXT, extra_json TEXT, import_batch_id INTEGER REFERENCES import_batches(id) ON DELETE SET NULL, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS body_temperature (id INTEGER PRIMARY KEY, timestamp INTEGER, temperature_c REAL, temperature_min_c REAL, temperature_max_c REAL, extra_json TEXT, import_batch_id INTEGER REFERENCES import_batches(id) ON DELETE SET NULL, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS height (id INTEGER PRIMARY KEY, timestamp INTEGER, height_m REAL CHECK(height_m IS NULL OR height_m > 0), import_batch_id INTEGER REFERENCES import_batches(id) ON DELETE SET NULL, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS water_daily (id INTEGER PRIMARY KEY, date TEXT CHECK(date IS NULL OR date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'), location TEXT, usage_liters REAL, import_batch_id INTEGER REFERENCES import_batches(id) ON DELETE SET NULL, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS nutrition_daily (
                id INTEGER PRIMARY KEY,
                date TEXT CHECK(date IS NULL OR date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
                energy_kcal REAL,
                alcohol_g REAL,
                caffeine_mg REAL,
                water_g REAL,
                b1_mg REAL,
                b2_mg REAL,
                b3_mg REAL,
                b5_mg REAL,
                b6_mg REAL,
                b12_ug REAL,
                folate_ug REAL,
                vitamin_a_ug REAL,
                vitamin_c_mg REAL,
                vitamin_d_ug REAL,
                vitamin_e_mg REAL,
                vitamin_k_ug REAL,
                calcium_mg REAL,
                copper_mg REAL,
                iron_mg REAL,
                magnesium_mg REAL,
                manganese_mg REAL,
                phosphorus_mg REAL,
                potassium_mg REAL,
                selenium_ug REAL,
                sodium_mg REAL,
                zinc_mg REAL,
                carbs_g REAL,
                fiber_g REAL,
                starch_g REAL,
                sugars_g REAL,
                added_sugars_g REAL,
                net_carbs_g REAL,
                fat_g REAL,
                cholesterol_mg REAL,
                monounsaturated_g REAL,
                polyunsaturated_g REAL,
                saturated_g REAL,
                trans_fats_g REAL,
                omega_3_g REAL,
                omega_6_g REAL,
                cystine_g REAL,
                histidine_g REAL,
                isoleucine_g REAL,
                leucine_g REAL,
                lysine_g REAL,
                methionine_g REAL,
                phenylalanine_g REAL,
                protein_g REAL,
                threonine_g REAL,
                tryptophan_g REAL,
                tyrosine_g REAL,
                valine_g REAL,
                completed INTEGER,
                extra_nutrients_json TEXT,
                import_batch_id INTEGER REFERENCES import_batches(id) ON DELETE SET NULL,
                source TEXT,
                note TEXT
            )`,
            `CREATE TABLE IF NOT EXISTS nutrition_servings (
                id INTEGER PRIMARY KEY,
                timestamp INTEGER,
                meal_group TEXT,
                food_name TEXT,
                amount TEXT,
                category TEXT,
                energy_kcal REAL,
                alcohol_g REAL,
                caffeine_mg REAL,
                water_g REAL,
                b1_mg REAL,
                b2_mg REAL,
                b3_mg REAL,
                b5_mg REAL,
                b6_mg REAL,
                b12_ug REAL,
                folate_ug REAL,
                vitamin_a_ug REAL,
                vitamin_c_mg REAL,
                vitamin_d_ug REAL,
                vitamin_e_mg REAL,
                vitamin_k_ug REAL,
                calcium_mg REAL,
                copper_mg REAL,
                iron_mg REAL,
                magnesium_mg REAL,
                manganese_mg REAL,
                phosphorus_mg REAL,
                potassium_mg REAL,
                selenium_ug REAL,
                sodium_mg REAL,
                zinc_mg REAL,
                carbs_g REAL,
                fiber_g REAL,
                starch_g REAL,
                sugars_g REAL,
                added_sugars_g REAL,
                net_carbs_g REAL,
                fat_g REAL,
                cholesterol_mg REAL,
                monounsaturated_g REAL,
                polyunsaturated_g REAL,
                saturated_g REAL,
                trans_fats_g REAL,
                omega_3_g REAL,
                omega_6_g REAL,
                cystine_g REAL,
                histidine_g REAL,
                isoleucine_g REAL,
                leucine_g REAL,
                lysine_g REAL,
                methionine_g REAL,
                phenylalanine_g REAL,
                protein_g REAL,
                threonine_g REAL,
                tryptophan_g REAL,
                tyrosine_g REAL,
                valine_g REAL,
                extra_nutrients_json TEXT,
                import_batch_id INTEGER REFERENCES import_batches(id) ON DELETE SET NULL,
                source TEXT,
                note TEXT
            )`,
            `CREATE TABLE IF NOT EXISTS music (
                id INTEGER PRIMARY KEY,
                timestamp INTEGER,
                content_type TEXT CHECK(content_type IS NULL OR content_type = 'track' OR content_type = 'podcast' OR content_type = 'audiobook'),
                track_name TEXT,
                artist_name TEXT,
                album_name TEXT,
                media_uri TEXT,
                duration_ms INTEGER CHECK(duration_ms IS NULL OR duration_ms >= 0),
                platform TEXT,
                import_batch_id INTEGER REFERENCES import_batches(id) ON DELETE SET NULL,
                source TEXT,
                note TEXT
            )`,
            `CREATE TABLE IF NOT EXISTS posts (id INTEGER PRIMARY KEY, timestamp INTEGER, text TEXT, post_id TEXT, likes INTEGER, reposts INTEGER, reply_to TEXT, lang TEXT, import_batch_id INTEGER REFERENCES import_batches(id) ON DELETE SET NULL, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS calendar_events (id INTEGER PRIMARY KEY, timestamp INTEGER, end_timestamp INTEGER, uid TEXT, recurrence_id INTEGER, title TEXT, description TEXT, location TEXT, all_day INTEGER, status TEXT, rrule TEXT, exdates_json TEXT, tzid TEXT, import_batch_id INTEGER REFERENCES import_batches(id) ON DELETE SET NULL, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS dives (
                id INTEGER PRIMARY KEY,
                timestamp INTEGER,
                dive_number INTEGER,
                spot TEXT,
                city TEXT,
                region TEXT,
                country TEXT,
                lat REAL CHECK(lat IS NULL OR (lat >= -90 AND lat <= 90)),
                lng REAL CHECK(lng IS NULL OR (lng >= -180 AND lng <= 180)),
                max_depth_meters REAL CHECK(max_depth_meters IS NULL OR max_depth_meters >= 0),
                duration_minutes REAL CHECK(duration_minutes IS NULL OR duration_minutes >= 0),
                bottom_temp_c REAL,
                surface_temp_c REAL,
                dive_type TEXT,
                center TEXT,
                divers TEXT,
                total_divers INTEGER,
                tz_offset_minutes INTEGER,
                extra_json TEXT,
                import_batch_id INTEGER REFERENCES import_batches(id) ON DELETE SET NULL,
                source TEXT,
                note TEXT
            )`
        ];

        schemas.forEach(sql => this.driver.run(sql));
        this.refreshTables();

        const indexes = [
            `CREATE INDEX IF NOT EXISTS idx_location_timestamp ON location (timestamp)`,
            `CREATE INDEX IF NOT EXISTS idx_location_noted_ts ON location (timestamp) WHERE note IS NOT NULL AND note != ''`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_location_unique ON location (timestamp, lat, lng, IFNULL(source, ''))`,
            `CREATE INDEX IF NOT EXISTS idx_place_visits_timestamp ON place_visits (timestamp)`,
            `CREATE INDEX IF NOT EXISTS idx_place_visits_end_timestamp ON place_visits (end_timestamp)`,
            `CREATE INDEX IF NOT EXISTS idx_place_visits_place_id ON place_visits (place_id) WHERE place_id IS NOT NULL`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_place_visits_unique ON place_visits (timestamp, IFNULL(end_timestamp, -1), lat, lng, IFNULL(source, ''))`,
            `CREATE INDEX IF NOT EXISTS idx_steps_date ON steps (date)`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_steps_date_source ON steps (date, IFNULL(source, ''))`,
            `CREATE INDEX IF NOT EXISTS idx_activities_timestamp ON activities (timestamp)`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_activities_unique ON activities (timestamp, IFNULL(type, ''), IFNULL(source, ''))`,
            `CREATE INDEX IF NOT EXISTS idx_weight_timestamp ON weight (timestamp)`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_weight_ts_source ON weight (timestamp, IFNULL(source, ''))`,
            `CREATE INDEX IF NOT EXISTS idx_sleep_timestamp ON sleep (timestamp)`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_sleep_ts_source ON sleep (timestamp, IFNULL(source, ''))`,
            `CREATE INDEX IF NOT EXISTS idx_balances_timestamp ON balances (timestamp)`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_balances_acc_ts ON balances (IFNULL(account, ''), timestamp)`,
            `CREATE INDEX IF NOT EXISTS idx_transactions_timestamp ON transactions (timestamp)`,
            `CREATE INDEX IF NOT EXISTS idx_transactions_account_ts ON transactions (account, timestamp)`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_transactions_txid_source ON transactions (IFNULL(account, ''), transaction_id, IFNULL(source, '')) WHERE transaction_id IS NOT NULL`,
            `CREATE INDEX IF NOT EXISTS idx_electricity_hourly_timestamp ON electricity_hourly (timestamp)`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_electricity_hourly_ts_loc ON electricity_hourly (timestamp, IFNULL(location, ''))`,
            `CREATE INDEX IF NOT EXISTS idx_gas_daily_date ON gas_daily (date)`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_gas_daily_date_loc_source ON gas_daily (date, IFNULL(location, ''), IFNULL(source, ''))`,
            `CREATE INDEX IF NOT EXISTS idx_heart_timestamp ON heart (timestamp)`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_heart_ts_source ON heart (timestamp, IFNULL(source, ''))`,
            `CREATE INDEX IF NOT EXISTS idx_body_temperature_timestamp ON body_temperature (timestamp)`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_body_temperature_ts_source ON body_temperature (timestamp, IFNULL(source, ''))`,
            `CREATE INDEX IF NOT EXISTS idx_height_timestamp ON height (timestamp)`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_height_ts_source ON height (timestamp, IFNULL(source, ''))`,
            `CREATE INDEX IF NOT EXISTS idx_water_daily_date ON water_daily (date)`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_water_daily_date_loc_source ON water_daily (date, IFNULL(location, ''), IFNULL(source, ''))`,
            `CREATE INDEX IF NOT EXISTS idx_nutrition_daily_date ON nutrition_daily (date)`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_nutrition_daily_date_source ON nutrition_daily (date, IFNULL(source, ''))`,
            `CREATE INDEX IF NOT EXISTS idx_nutrition_servings_timestamp ON nutrition_servings (timestamp)`,
            `CREATE INDEX IF NOT EXISTS idx_nutrition_servings_lookup ON nutrition_servings (timestamp, food_name, source)`,
            `CREATE INDEX IF NOT EXISTS idx_music_timestamp ON music (timestamp)`,
            `CREATE INDEX IF NOT EXISTS idx_music_lookup ON music (timestamp, media_uri, track_name, source)`,
            `CREATE INDEX IF NOT EXISTS idx_dives_timestamp ON dives (timestamp)`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_dives_number_source ON dives (dive_number, IFNULL(source, '')) WHERE dive_number IS NOT NULL`,
            `CREATE INDEX IF NOT EXISTS idx_posts_timestamp ON posts (timestamp)`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_posts_id_source ON posts (post_id, IFNULL(source, '')) WHERE post_id IS NOT NULL`,
            `CREATE INDEX IF NOT EXISTS idx_calendar_events_timestamp ON calendar_events (timestamp)`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_calendar_events_uid_ts_source ON calendar_events (uid, timestamp, IFNULL(source, '')) WHERE uid IS NOT NULL`,
            `CREATE INDEX IF NOT EXISTS idx_import_batches_timestamp ON import_batches (timestamp)`,
            `CREATE INDEX IF NOT EXISTS idx_import_batches_sha256 ON import_batches (sha256)`
        ];

        indexes.forEach(sql => this.driver.run(sql));

        // Partial indexes on import_batch_id make batch rollbacks O(log N) on multi-million-row tables
        // while occupying zero space for manually added rows (where import_batch_id IS NULL).
        for (const table of this.tables) {
            if (table === 'import_batches') continue;
            this.driver.run(
                `CREATE INDEX IF NOT EXISTS "idx_${table}_batch_id" ON "${table}" (import_batch_id) WHERE import_batch_id IS NOT NULL`
            );
        }

        if (this.getApplicationId() !== APP_APPLICATION_ID) {
            this.driver.run(`PRAGMA application_id = ${APP_APPLICATION_ID}`);
        }
        if (this.getUserVersion() !== APP_SCHEMA_VERSION) {
            this.driver.run(`PRAGMA user_version = ${APP_SCHEMA_VERSION}`);
        }
        this.schemaVersion = APP_SCHEMA_VERSION;

        this.refreshTables();
        this._schemaVerified = true;
    }

    createStatementScope({ readOnly = false } = {}) {
        if (!this.driver) throw new Error('Database not connected');
        if (!readOnly && this.isReadOnlyNewerSchema) {
            throw new Error(
                `Database schema version (${this.schemaVersion}) is newer than this app supports (${APP_SCHEMA_VERSION}). Opened in read-only mode to prevent data loss.`
            );
        }
        return this.driver.createStatementScope();
    }

    beginImportBatch() {
        this.isImportingBatch = true;
    }

    endImportBatch({ notify = false } = {}) {
        this.isImportingBatch = false;
        if (notify) {
            this.notifyModification();
        }
    }

    /**
     * Hot-swaps the in-memory WASM database with pre-verified SQLite bytes
     * produced by the Import Web Worker while preserving `fileHandle` and `lastKnownDiskMeta`.
     */
    async replaceWithVerifiedBytes(uint8Array) {
        const preservedHandle = this.fileHandle;
        const preservedMeta = this.lastKnownDiskMeta;
        const preservedConflict = this.hasExternalConflict;
        await this.connectBytes(uint8Array, { skipSchemaInit: true });
        this.fileHandle = preservedHandle;
        this.lastKnownDiskMeta = preservedMeta;
        this.hasExternalConflict = preservedConflict;
        this._schemaVerified = true;
    }

    query(sql, params = []) {
        if (!this.driver) throw new Error('Database not connected');

        const upperSql = sql.trim().toUpperCase();
        const isSchemaChange = upperSql.startsWith('CREATE') || upperSql.startsWith('DROP') || upperSql.startsWith('ALTER');
        const isMutating = upperSql.startsWith('INSERT') || upperSql.startsWith('UPDATE') ||
            upperSql.startsWith('DELETE') || isSchemaChange;
        const isReadQuery = upperSql.startsWith('SELECT') || upperSql.startsWith('PRAGMA') ||
            upperSql.startsWith('WITH') || upperSql.startsWith('EXPLAIN');

        if (this.isReadOnlyNewerSchema && isMutating) {
            throw new Error(
                `Database schema version (${this.schemaVersion}) is newer than this app supports (${APP_SCHEMA_VERSION}). Opened in read-only mode to prevent data loss.`
            );
        }

        try {
            let results = [];
            if (isReadQuery) {
                results = this.driver.queryAll(sql, params);
            } else {
                this.driver.run(sql, params);
            }

            if (isSchemaChange) {
                this._schemaVerified = false;
                this.refreshTables();
            }

            if (isMutating) {
                this.notifyModification();
            }

            return results;
        } catch (error) {
            console.error('Query error:', error);
            throw error;
        }
    }

    refreshTables() {
        this._tableColumnsCache.clear();
        if (!this.driver) {
            this.tables = [];
            return [];
        }
        const result = this.driver.queryAll("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'");
        this.tables = result.map(row => row.name);
        return this.tables;
    }

    getTables() {
        return this.tables;
    }

    getTableColumns(tableName) {
        if (!this.driver || !this.tables.includes(tableName)) return [];
        let cols = this._tableColumnsCache.get(tableName);
        if (!cols) {
            cols = this.driver.queryAll(`PRAGMA table_info("${tableName}")`);
            this._tableColumnsCache.set(tableName, cols);
        }
        return cols;
    }

    getAll(tableName, limit = 1000) {
        return this.query(`SELECT * FROM "${tableName}" LIMIT ?`, [limit]);
    }

    export() {
        if (!this.driver) throw new Error('Database not connected');
        return this.driver.export();
    }

    /**
     * Replaces the live in-memory WASM database from a binary Uint8Array snapshot
     * (e.g. when restoring an OPFS checkpoint).
     */
    async restoreFromBytes(uint8Array) {
        await this.connectBytes(uint8Array);
        this.notifyModification();
    }

    close() {
        if (this.driver) {
            this.driver.close();
        }
        this.driver = null;
        this.db = null;
        this.tables = [];
        this._tableColumnsCache.clear();
        this._schemaVerified = false;
        this.isImportingBatch = false;
        this.isReadOnlyNewerSchema = false;
        this.hasExternalConflict = false;
        this.lastKnownDiskMeta = null;
    }

    set onModification(callback) {
        this._onModification = callback;
    }

    set onSaved(callback) {
        this._onSaved = callback;
    }

    notifyModification() {
        if (this.suppressModificationEvents || this.isImportingBatch) return;
        if (this._onModification) {
            this._onModification();
        }
    }
}

export const dbService = new DatabaseService();
