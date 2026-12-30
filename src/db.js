// import initSqlJs from 'sql.js'; // Loaded via script tag in index.html

class DatabaseService {
    constructor() {
        this.db = null;
        this.tables = [];
        this.fileHandle = null;
        this.suppressModificationEvents = false;
    }

    setFileHandle(handle) {
        this.fileHandle = handle;
    }

    /**
     * Writes the database to disk. Defaults to the handle the database was
     * opened with; pass a handle to save a database that has none yet.
     */
    async saveToDisk(handle = this.fileHandle) {
        if (!this.db) return false;
        if (!handle) {
            console.warn('Cannot save to disk: No file handle available.');
            return false;
        }

        try {
            console.log('Exporting database for save...');
            const data = this.export();

            console.log('Writing to file...');
            const writable = await handle.createWritable();
            await writable.write(data);
            await writable.close();
            console.log('Database saved successfully.');
            return true;
        } catch (error) {
            console.error('Failed to save database to disk:', error);
            throw error;
        }
    }

    async connect(file) {
        try {
            const SQL = await initSqlJs({
                locateFile: filename => `vendor/${filename}`
            });

            const arrayBuffer = await file.arrayBuffer();
            const uint8Array = new Uint8Array(arrayBuffer);

            this.db = new SQL.Database(uint8Array);
            this.ensureSchema();

            return true;
        } catch (error) {
            console.error('Database connection error:', error);
            throw error;
        }
    }

    async connectNode(dbPath) {
        try {
            const { DatabaseSync } = await import('node:sqlite');
            this.db = new DatabaseSync(dbPath);
            this.isNode = true;
            this.ensureSchema();
            return true;
        } catch (error) {
            console.error('Database connection error (Node):', error);
            throw error;
        }
    }

    async ensureInitialized() {
        if (this.db) {
            this.ensureSchema();
            return;
        }
        try {
            const SQL = await initSqlJs({
                locateFile: filename => `vendor/${filename}`
            });
            this.db = new SQL.Database();
            this.ensureSchema();
        } catch (error) {
            console.error('Failed to initialize empty database:', error);
            throw error;
        }
    }

    ensureSchema() {
        if (!this.db) return;

        // Creating the schema is not a change the user made, so it
        // must not mark the database as having unsaved changes.
        this.suppressModificationEvents = true;
        try {
            this.createSchema();
        } finally {
            this.suppressModificationEvents = false;
        }
    }

    createSchema() {
        this.refreshTables();
        if (this.tables.includes('blood_pressure') && !this.tables.includes('heart')) {
            this.query('ALTER TABLE blood_pressure RENAME TO heart');
            this.query('DROP INDEX IF EXISTS idx_blood_pressure_timestamp');
            this.refreshTables();
        }

        const schemas = [
            `CREATE TABLE IF NOT EXISTS location (id INTEGER PRIMARY KEY, timestamp INTEGER, lat REAL, lng REAL, altitude_meters REAL, accuracy_meters REAL, activity_type TEXT, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS place_visits (id INTEGER PRIMARY KEY, timestamp INTEGER, end_timestamp INTEGER, lat REAL, lng REAL, place_id TEXT, name TEXT, address TEXT, semantic_type TEXT, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS weight (id INTEGER PRIMARY KEY, timestamp INTEGER, weight_kg REAL, fat_mass_kg REAL, bone_mass_kg REAL, muscle_mass_kg REAL, hydration_kg REAL, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS sleep (id INTEGER PRIMARY KEY, timestamp INTEGER, start_timestamp INTEGER, duration_hours REAL, light_seconds INTEGER, deep_seconds INTEGER, rem_seconds INTEGER, awake_seconds INTEGER, wake_up_seconds INTEGER, duration_to_sleep_seconds INTEGER, duration_to_wake_up_seconds INTEGER, snoring_seconds INTEGER, snoring_episodes INTEGER, average_heart_rate_bpm INTEGER, heart_rate_min_bpm INTEGER, heart_rate_max_bpm INTEGER, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS steps (id INTEGER PRIMARY KEY, date TEXT, count INTEGER, type TEXT, distance_meters REAL, calories_kcal REAL, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS activities (id INTEGER PRIMARY KEY, timestamp INTEGER, end_timestamp INTEGER, type TEXT, calories_kcal REAL, distance_meters REAL, steps INTEGER, elevation_meters REAL, hr_average_bpm INTEGER, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS accounts (id INTEGER PRIMARY KEY, name TEXT, account_number TEXT, type TEXT, currency TEXT, balance_cents INTEGER, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS account_balances (id INTEGER PRIMARY KEY, timestamp INTEGER, account_id INTEGER, balance_cents INTEGER, currency TEXT, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS transactions (id INTEGER PRIMARY KEY, timestamp INTEGER, account_id INTEGER, amount_cents INTEGER, currency TEXT, description TEXT, category TEXT, status TEXT, transaction_id TEXT, balance_cents INTEGER, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS electricity_hourly (id INTEGER PRIMARY KEY, timestamp INTEGER, grid_import_kwh REAL, grid_export_kwh REAL, solar_kwh REAL, home_consumption_kwh REAL, vehicle_kwh REAL, battery_kwh REAL, cost_usd REAL, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS gas_daily (id INTEGER PRIMARY KEY, date TEXT, usage_therms REAL, cost_usd REAL, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS heart (id INTEGER PRIMARY KEY, timestamp INTEGER, systolic_mmhg INTEGER, diastolic_mmhg INTEGER, heart_rate_bpm INTEGER, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS body_temperature (id INTEGER PRIMARY KEY, timestamp INTEGER, temperature_c REAL, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS height (id INTEGER PRIMARY KEY, timestamp INTEGER, height_m REAL, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS water_daily (id INTEGER PRIMARY KEY, date TEXT, usage_liters REAL, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS nutrition_daily (
                id INTEGER PRIMARY KEY,
                date TEXT,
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
                source TEXT,
                note TEXT
            )`,
            `CREATE TABLE IF NOT EXISTS music (
                id INTEGER PRIMARY KEY,
                timestamp INTEGER,
                content_type TEXT,
                track_name TEXT,
                artist_name TEXT,
                album_name TEXT,
                media_uri TEXT,
                duration_ms INTEGER,
                platform TEXT,
                source TEXT,
                note TEXT
            )`,
            `CREATE TABLE IF NOT EXISTS posts (id INTEGER PRIMARY KEY, timestamp INTEGER, text TEXT, post_id TEXT, likes INTEGER, reposts INTEGER, reply_to TEXT, lang TEXT, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS calendar_events (id INTEGER PRIMARY KEY, timestamp INTEGER, end_timestamp INTEGER, uid TEXT, title TEXT, description TEXT, location TEXT, all_day INTEGER, status TEXT, rrule TEXT, tzid TEXT, source TEXT, note TEXT)`,
            `CREATE TABLE IF NOT EXISTS dives (
                id INTEGER PRIMARY KEY,
                timestamp INTEGER,
                dive_number INTEGER,
                spot TEXT,
                city TEXT,
                region TEXT,
                country TEXT,
                lat REAL,
                lng REAL,
                max_depth_meters REAL,
                duration_minutes REAL,
                bottom_temp_c REAL,
                surface_temp_c REAL,
                dive_type TEXT,
                center TEXT,
                divers TEXT,
                total_divers INTEGER,
                source TEXT,
                note TEXT
            )`
        ];

        schemas.forEach(sql => this.query(sql));

        // Indexes for range queries, deduplication lookups, and uniqueness enforcement
        const indexes = [
            `CREATE INDEX IF NOT EXISTS idx_location_timestamp ON location (timestamp)`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_location_unique ON location (timestamp, lat, lng, IFNULL(source, ''))`,
            `CREATE INDEX IF NOT EXISTS idx_place_visits_timestamp ON place_visits (timestamp)`,
            `CREATE INDEX IF NOT EXISTS idx_place_visits_end_timestamp ON place_visits (end_timestamp)`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_place_visits_unique ON place_visits (timestamp, IFNULL(end_timestamp, -1), lat, lng, IFNULL(source, ''))`,
            `CREATE INDEX IF NOT EXISTS idx_steps_date ON steps (date)`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_steps_date_source ON steps (date, IFNULL(source, ''))`,
            `CREATE INDEX IF NOT EXISTS idx_activities_timestamp ON activities (timestamp)`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_activities_unique ON activities (timestamp, IFNULL(type, ''), IFNULL(source, ''))`,
            `CREATE INDEX IF NOT EXISTS idx_weight_timestamp ON weight (timestamp)`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_weight_ts_source ON weight (timestamp, IFNULL(source, ''))`,
            `CREATE INDEX IF NOT EXISTS idx_sleep_timestamp ON sleep (timestamp)`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_sleep_ts_source ON sleep (timestamp, IFNULL(source, ''))`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_number_source ON accounts (account_number, IFNULL(source, '')) WHERE account_number IS NOT NULL`,
            `CREATE INDEX IF NOT EXISTS idx_account_balances_timestamp ON account_balances (timestamp)`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_account_balances_acc_ts ON account_balances (account_id, timestamp)`,
            `CREATE INDEX IF NOT EXISTS idx_transactions_timestamp ON transactions (timestamp)`,
            `CREATE INDEX IF NOT EXISTS idx_transactions_account_ts ON transactions (account_id, timestamp)`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_transactions_txid_source ON transactions (account_id, transaction_id, IFNULL(source, '')) WHERE transaction_id IS NOT NULL`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_electricity_hourly_timestamp ON electricity_hourly (timestamp)`,
            `CREATE INDEX IF NOT EXISTS idx_gas_daily_date ON gas_daily (date)`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_gas_daily_date_source ON gas_daily (date, IFNULL(source, ''))`,
            `CREATE INDEX IF NOT EXISTS idx_heart_timestamp ON heart (timestamp)`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_heart_ts_source ON heart (timestamp, IFNULL(source, ''))`,
            `CREATE INDEX IF NOT EXISTS idx_body_temperature_timestamp ON body_temperature (timestamp)`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_body_temperature_ts_source ON body_temperature (timestamp, IFNULL(source, ''))`,
            `CREATE INDEX IF NOT EXISTS idx_height_timestamp ON height (timestamp)`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_height_ts_source ON height (timestamp, IFNULL(source, ''))`,
            `CREATE INDEX IF NOT EXISTS idx_water_daily_date ON water_daily (date)`,
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_water_daily_date_source ON water_daily (date, IFNULL(source, ''))`,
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
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_calendar_events_uid_ts_source ON calendar_events (uid, timestamp, IFNULL(source, '')) WHERE uid IS NOT NULL`
        ];

        indexes.forEach(sql => this.query(sql));

        this.refreshTables();
    }

    query(sql, params = []) {
        if (!this.db) throw new Error("Database not connected");

        const upperSql = sql.trim().toUpperCase();
        const isSchemaChange = upperSql.startsWith('CREATE') || upperSql.startsWith('DROP') || upperSql.startsWith('ALTER');

        if (upperSql.startsWith('INSERT') || upperSql.startsWith('UPDATE') ||
            upperSql.startsWith('DELETE') || isSchemaChange) {
            this.notifyModification();
        }

        try {
            if (this.isNode) {
                if (params.length === 0) {
                    if (upperSql.startsWith('SELECT') || upperSql.startsWith('PRAGMA')) {
                        const results = this.db.prepare(sql).all();
                        if (isSchemaChange) {
                            this.refreshTables();
                        }
                        return results;
                    } else {
                        this.db.exec(sql);
                        if (isSchemaChange) {
                            this.refreshTables();
                        }
                        return [];
                    }
                } else {
                    const stmt = this.db.prepare(sql);
                    if (upperSql.startsWith('SELECT') || upperSql.startsWith('PRAGMA')) {
                        const results = stmt.all(...params);
                        return results;
                    } else {
                        stmt.run(...params);
                        return [];
                    }
                }
            }

            let results;
            if (params.length > 0) {
                const stmt = this.db.prepare(sql);
                stmt.bind(params);
                results = [];
                while (stmt.step()) {
                    results.push(stmt.getAsObject());
                }
                stmt.free();
            } else {
                const result = this.db.exec(sql);
                if (!result || result.length === 0) {
                    results = [];
                } else {
                    const columns = result[0].columns;
                    const values = result[0].values;

                    results = values.map(row => {
                        const obj = {};
                        columns.forEach((col, index) => {
                            obj[col] = row[index];
                        });
                        return obj;
                    });
                }
            }

            if (isSchemaChange) {
                this.refreshTables();
            }

            return results;
        } catch (error) {
            console.error('Query error:', error);
            return [];
        }
    }

    refreshTables() {
        if (!this.db) {
            this.tables = [];
            return [];
        }
        const result = this.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'");
        this.tables = result.map(row => row.name);
        return this.tables;
    }

    getTables() {
        return this.tables;
    }

    getAll(tableName, limit = 1000) {
        return this.query(`SELECT * FROM "${tableName}" LIMIT ?`, [limit]);
    }

    export() {
        if (!this.db) throw new Error("Database not connected");
        return this.db.export();
    }

    set onModification(callback) {
        this._onModification = callback;
    }

    notifyModification() {
        if (this.suppressModificationEvents) return;
        if (this._onModification) {
            this._onModification();
        }
    }
}

export const dbService = new DatabaseService();
