# Database Schema

This document outlines the expected database schema for the Life Dashboard application. Both the browser UI and the `life.js` CLI use the exact same vendored WebAssembly SQLite engine (`vendor/sql-wasm.wasm`).

## Conventions

- **SQLite Header Versioning & Migrations**: Every database stamps `PRAGMA application_id = 0x4C494645` (`'LIFE'`) and `PRAGMA user_version = 3`. Sequential schema upgrades run inside atomic per-version transactions via `SCHEMA_MIGRATIONS` in `src/db.js`. If a database carries a higher `user_version` than the running app supports, the app opens it in **read-only mode** so older clients never corrupt or downgrade newer files.
- **Foreign Keys & Domain Constraints**: Connections enforce `PRAGMA foreign_keys = ON`. `account_balances.account_id` and `transactions.account_id` reference `accounts(id) ON DELETE CASCADE`, and `import_batch_id` across all 21 data tables references `import_batches(id) ON DELETE SET NULL` (backed by partial indexes `WHERE import_batch_id IS NOT NULL` for fast batch rollbacks). Domain `CHECK` constraints enforce valid latitude (`[-90, 90]`), longitude (`[-180, 180]`), ISO `YYYY-MM-DD` calendar dates, valid `music.content_type` values, and non-negative physical measurements.
- **Instants vs. Calendar Days**: Point-in-time events and intervals store `timestamp` (and optional `end_timestamp` / `start_timestamp`) as Unix milliseconds (`INTEGER`), plus optional `tz_offset_minutes` (`INTEGER`) or `tzid` (`TEXT`) where original wall-clock timezone matters across future moves/travel. Whole-day aggregate tables (`steps`, `nutrition_daily`, `gas_daily`, `water_daily`) store `date` as an ISO calendar date string `'YYYY-MM-DD'` (`TEXT`) so daily records remain invariant across timezones.
- **Units & Multi-Currency Minor Units**: Numeric measurement and monetary columns include their unit in the column name (e.g., `distance_meters`, `calories_kcal`, `amount_cents`, `cost_usd`, `vitamin_d_ug`). Monetary `balance_cents` and `amount_cents` columns store exact integer minor units scaled by each row's ISO 4217 `currency` exponent (e.g., `10^2` for `USD`/`EUR`, `10^0` for `JPY`, `10^3` for `KWD`).
- **Provenance, Uniqueness & Extensibility**: Every table includes `source` (`TEXT`) and `note` (`TEXT`), with `UNIQUE` indexes scoped by `(key, source)` so imports from multiple providers never silently overwrite each other. Sensor and nutrition tables include `extra_json` / `extra_nutrients_json` (`TEXT`) so newly added provider fields are preserved without schema churn.

## Location (Map)

### `location`
Stores GPS path points and activity coordinates.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `timestamp` | INTEGER | Timestamp (Unix ms) |
| `lat` | REAL | Latitude |
| `lng` | REAL | Longitude |
| `altitude_meters` | REAL | Altitude (meters) |
| `accuracy_meters` | REAL | Horizontal accuracy (meters) |
| `activity_type` | TEXT | Travel/activity mode when part of a movement segment |
| `import_batch_id` | INTEGER | Foreign key linking to `import_batches.id` |
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |

### `place_visits`
Stores semantic place visits with start/end dwell intervals so multi-day stays remain visible across every day of the visit.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `timestamp` | INTEGER | Visit start time (Unix ms) |
| `end_timestamp` | INTEGER | Visit end time (Unix ms) |
| `lat` | REAL | Latitude |
| `lng` | REAL | Longitude |
| `place_id` | TEXT | Provider place identifier (e.g. Google Place ID) |
| `name` | TEXT | Place name |
| `address` | TEXT | Formatted street address |
| `semantic_type` | TEXT | Semantic place category (e.g. `TYPE_HOME`, `TYPE_WORK`) |
| `import_batch_id` | INTEGER | Foreign key linking to `import_batches.id` |
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |

## Health

### `weight`
Stores body weight and composition measurements.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `timestamp` | INTEGER | Date/Time of measurement (Unix ms) |
| `weight_kg` | REAL | Weight value (kg) |
| `fat_mass_kg` | REAL | Fat mass (kg) |
| `bone_mass_kg` | REAL | Bone mass (kg) |
| `muscle_mass_kg` | REAL | Muscle mass (kg) |
| `hydration_kg` | REAL | Hydration (kg) |
| `visceral_fat_index` | REAL | Visceral fat index |
| `bmr_kcal` | REAL | Basal Metabolic Rate (kcal/day) |
| `metabolic_age_years` | REAL | Estimated metabolic age (years) |
| `fat_free_mass_kg` | REAL | Fat-free mass (kg) |
| `extracellular_water_kg` | REAL | Extracellular water mass (kg) |
| `intracellular_water_kg` | REAL | Intracellular water mass (kg) |
| `nerve_health_score` | REAL | Foot nerve response / electrodermal activity score |
| `extra_json` | TEXT | JSON object of segmental body composition & foot EDA fields |
| `import_batch_id` | INTEGER | Foreign key linking to `import_batches.id` |
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |

### `sleep`
Stores sleep duration and detailed sleep metrics.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `timestamp` | INTEGER | Wake-up / end time of sleep record (Unix ms) |
| `start_timestamp` | INTEGER | Start time of sleep (Unix ms) |
| `duration_hours` | REAL | Sleep duration (hours) |
| `light_seconds` | INTEGER | Light sleep duration (seconds) |
| `deep_seconds` | INTEGER | Deep sleep duration (seconds) |
| `rem_seconds` | INTEGER | REM sleep duration (seconds) |
| `awake_seconds` | INTEGER | Time spent awake during sleep (seconds) |
| `wake_up_seconds` | INTEGER | Time spent waking up (seconds) |
| `duration_to_sleep_seconds` | INTEGER | Time taken to fall asleep (seconds) |
| `duration_to_wake_up_seconds` | INTEGER | Time taken to wake up fully (seconds) |
| `snoring_seconds` | INTEGER | Total snoring duration (seconds) |
| `snoring_episodes` | INTEGER | Number of snoring episodes |
| `average_heart_rate_bpm` | INTEGER | Average heart rate during sleep (bpm) |
| `heart_rate_min_bpm` | INTEGER | Minimum heart rate during sleep (bpm) |
| `heart_rate_max_bpm` | INTEGER | Maximum heart rate during sleep (bpm) |
| `respiratory_rate_bpm` | REAL | Average respiratory rate during sleep (breaths/min) |
| `apnea_hypopnea_index` | REAL | Nightly Apnea-Hypopnea Index AHI (events/hour) |
| `spo2_percent` | REAL | Average blood oxygen saturation SpO2 during sleep (%) |
| `hrv_rmssd_ms` | REAL | Average heart rate variability RMSSD during sleep (ms) |
| `tz_offset_minutes` | INTEGER | Recorded UTC offset in minutes (e.g. `-480` for PST) |
| `extra_json` | TEXT | JSON object of additional sleep sensor fields |
| `import_batch_id` | INTEGER | Foreign key linking to `import_batches.id` |
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |

### `steps`
Stores daily step count aggregates keyed by calendar date.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `date` | TEXT | Calendar date (`YYYY-MM-DD`) |
| `count` | INTEGER | Total steps for the day |
| `type` | TEXT | Measurement type (e.g. `"Daily Aggregate"`) |
| `distance_meters` | REAL | Distance covered (meters) |
| `calories_kcal` | REAL | Active calories burned (kcal) |
| `passive_calories_kcal` | REAL | Passive / basal calories burned (kcal) |
| `elevation_meters` | REAL | Daily elevation climbed (meters) |
| `import_batch_id` | INTEGER | Foreign key linking to `import_batches.id` |
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |

### `activities`
Stores workout and activity sessions (Running, Cycling, Swimming, Walking, etc.).

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `timestamp` | INTEGER | Start time (Unix ms) |
| `end_timestamp` | INTEGER | End time (Unix ms) |
| `type` | TEXT | Activity type (e.g. `"Running"`) |
| `calories_kcal` | REAL | Calories burned (kcal) |
| `distance_meters` | REAL | Distance covered (meters) |
| `steps` | INTEGER | Steps taken |
| `elevation_meters` | REAL | Elevation gain (meters) |
| `hr_average_bpm` | INTEGER | Average heart rate (bpm) |
| `vo2_max` | REAL | Estimated VO2 max (mL/kg/min) |
| `training_load` | REAL | Workout training load score |
| `tz_offset_minutes` | INTEGER | Recorded UTC offset in minutes |
| `extra_json` | TEXT | JSON object of additional workout metrics |
| `import_batch_id` | INTEGER | Foreign key linking to `import_batches.id` |
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |

### `heart`
Stores heart measurements: blood pressure and heart rate. Heart-rate-only measurements have `NULL` systolic/diastolic values.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `timestamp` | INTEGER | Date/Time of measurement (Unix ms) |
| `systolic_mmhg` | INTEGER | Systolic pressure (mmHg) |
| `diastolic_mmhg` | INTEGER | Diastolic pressure (mmHg) |
| `heart_rate_bpm` | INTEGER | Heart rate (bpm) |
| `hr_min_bpm` | INTEGER | Minimum heart rate (bpm) |
| `hr_max_bpm` | INTEGER | Maximum heart rate (bpm) |
| `hr_resting_bpm` | INTEGER | Resting heart rate (bpm) |
| `hrv_rmssd_ms` | REAL | Heart rate variability RMSSD (ms) |
| `hrv_sdnn_ms` | REAL | Heart rate variability SDNN (ms) |
| `spo2_percent` | REAL | Blood oxygen saturation SpO2 (%) |
| `pwv_meters_per_second` | REAL | Arterial Pulse Wave Velocity (m/s) |
| `vascular_age_years` | REAL | Estimated vascular age (years) |
| `ecg_afib_result` | TEXT | ECG rhythm / atrial fibrillation classification |
| `extra_json` | TEXT | JSON object of additional cardiovascular & ECG interval metrics |
| `import_batch_id` | INTEGER | Foreign key linking to `import_batches.id` |
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |

### `body_temperature`
Stores body temperature measurements.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `timestamp` | INTEGER | Date/Time of measurement (Unix ms) |
| `temperature_c` | REAL | Temperature (°C) |
| `temperature_min_c` | REAL | Minimum temperature (°C) |
| `temperature_max_c` | REAL | Maximum temperature (°C) |
| `extra_json` | TEXT | JSON object of additional temperature & symptom notes |
| `import_batch_id` | INTEGER | Foreign key linking to `import_batches.id` |
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |

### `height`
Stores height measurements.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `timestamp` | INTEGER | Date/Time of measurement (Unix ms) |
| `height_m` | REAL | Height (m) |
| `import_batch_id` | INTEGER | Foreign key linking to `import_batches.id` |
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |

### `nutrition_daily`
Stores daily nutrient and macro totals keyed by calendar date.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `date` | TEXT | Calendar date (`YYYY-MM-DD`) |
| `energy_kcal` | REAL | Total calories (kcal) |
| `protein_g` | REAL | Total protein (g) |
| `carbs_g` | REAL | Total carbohydrates (g) |
| `fat_g` | REAL | Total fat (g) |
| `vitamin_d_ug` | REAL | Vitamin D (µg) |
| `...` | REAL | Other standard nutrient fields (fiber, sugars, vitamins/minerals, amino acids) |
| `completed` | INTEGER | 1 when daily log was marked completed, 0 otherwise |
| `extra_nutrients_json` | TEXT | JSON object of additional unmapped nutrient columns |
| `import_batch_id` | INTEGER | Foreign key linking to `import_batches.id` |
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |

### `nutrition_servings`
Stores individual food entries/servings.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `timestamp` | INTEGER | Time of entry (Unix ms) |
| `meal_group` | TEXT | Group (e.g. Breakfast, Lunch) |
| `food_name` | TEXT | Description of food |
| `amount` | TEXT | Amount entered |
| `category` | TEXT | Food category |
| `energy_kcal` | REAL | Calories for this serving (kcal) |
| `vitamin_d_ug` | REAL | Vitamin D (µg) |
| `...` | REAL | Other standard nutrient fields (macros, vitamins/minerals, amino acids) |
| `extra_nutrients_json` | TEXT | JSON object of additional unmapped nutrient columns |
| `import_batch_id` | INTEGER | Foreign key linking to `import_batches.id` |
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |

### `dives`
Stores history of scuba diving logs with coordinates and bottom/surface water temperatures.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `timestamp` | INTEGER | Start of the dive (Unix ms) |
| `dive_number` | INTEGER | Sequence number of the dive |
| `spot` | TEXT | Dive spot/site name |
| `city` | TEXT | City where the dive was located |
| `region` | TEXT | Region/state/province where the dive was located |
| `country` | TEXT | Country where the dive was located |
| `lat` | REAL | Dive site latitude |
| `lng` | REAL | Dive site longitude |
| `max_depth_meters` | REAL | Maximum depth reached (meters) |
| `duration_minutes` | REAL | Duration of the dive (minutes) |
| `bottom_temp_c` | REAL | Bottom water temperature (°C) |
| `surface_temp_c` | REAL | Surface water temperature (°C) |
| `dive_type` | TEXT | Type of dive (e.g. `"Exploration"`, `"Technique"`) |
| `center` | TEXT | Diving center |
| `divers` | TEXT | JSON array of divers |
| `total_divers` | INTEGER | Total number of divers on the dive |
| `tz_offset_minutes` | INTEGER | Recorded UTC offset in minutes |
| `extra_json` | TEXT | JSON object of additional dive fields (technique, instructor, special, gas) |
| `import_batch_id` | INTEGER | Foreign key linking to `import_batches.id` |
| `source` | TEXT | Source of the data |
| `note` | TEXT | Observations and notes |

## Music & Audio

### `music`
Stores listening history across music tracks, podcast episodes, and audiobook chapters.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `timestamp` | INTEGER | Time of listen (Unix ms) |
| `content_type` | TEXT | `'track'`, `'podcast'`, or `'audiobook'` |
| `track_name` | TEXT | Track, episode, or chapter title |
| `artist_name` | TEXT | Artist, podcast show, or author |
| `album_name` | TEXT | Album or audiobook title (`NULL` for podcasts) |
| `media_uri` | TEXT | Provider URI or track/episode identifier |
| `duration_ms` | INTEGER | Duration played (ms) |
| `platform` | TEXT | Platform (e.g. `android`, `cast`) |
| `import_batch_id` | INTEGER | Foreign key linking to `import_batches.id` |
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |

## Calendar

### `calendar_events`
Stores calendar events (meetings, trips, appointments, recurring rules, and exception dates/overrides).

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `timestamp` | INTEGER | Start of the event (Unix ms) |
| `end_timestamp` | INTEGER | End of the event (Unix ms) |
| `uid` | TEXT | iCalendar `UID` identifier |
| `recurrence_id` | INTEGER | Overridden occurrence timestamp from `RECURRENCE-ID` (Unix ms) |
| `title` | TEXT | Event title |
| `description` | TEXT | Event description |
| `location` | TEXT | Event location |
| `all_day` | INTEGER | 1 for all-day events, 0 for timed events |
| `status` | TEXT | Event status (e.g. `"CONFIRMED"`, `"CANCELLED"`) |
| `rrule` | TEXT | iCalendar `RRULE` recurrence specification |
| `exdates_json` | TEXT | JSON array of excluded occurrence timestamps/dates (`EXDATE`) |
| `tzid` | TEXT | Original IANA timezone identifier (e.g. `"America/Los_Angeles"`) |
| `import_batch_id` | INTEGER | Foreign key linking to `import_batches.id` |
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |

## Social

### `posts`
Stores social media posts (e.g. tweets from a Twitter/X archive).

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `timestamp` | INTEGER | Time of posting (Unix ms) |
| `text` | TEXT | Full text of the post |
| `post_id` | TEXT | Platform's post identifier |
| `likes` | INTEGER | Number of likes/favorites |
| `reposts` | INTEGER | Number of reposts/retweets |
| `reply_to` | TEXT | Screen name the post replies to |
| `lang` | TEXT | Language code |
| `import_batch_id` | INTEGER | Foreign key linking to `import_batches.id` |
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |

## Finance

### `accounts`
Stores financial account metadata and latest balance in integer minor units.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `name` | TEXT | Name of the account (e.g. `"SFCU Checking"`, `"Savings"`) |
| `account_number` | TEXT | Masked or external account identifier (e.g. `"******3444"`) |
| `type` | TEXT | Account category (`checking`, `savings`, `retirement`, `sellable_asset`) |
| `currency` | TEXT | ISO 4217 currency code (e.g. `"USD"`, `"EUR"`, `"JPY"`) |
| `balance_cents` | INTEGER | Latest balance in integer minor units for `currency` |
| `import_batch_id` | INTEGER | Foreign key linking to `import_batches.id` |
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |

### `account_balances`
Stores historical account balance snapshots for net-worth and balance-over-time tracking.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `timestamp` | INTEGER | Snapshot timestamp (Unix ms) |
| `account_id` | INTEGER | Foreign Key linking to `accounts.id` (`ON DELETE CASCADE`) |
| `balance_cents` | INTEGER | Balance in integer minor units for `currency` |
| `currency` | TEXT | ISO 4217 currency code (e.g. `"USD"`, `"EUR"`, `"JPY"`) |
| `import_batch_id` | INTEGER | Foreign key linking to `import_batches.id` |
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |

### `transactions`
Stores financial transactions associated with accounts in integer minor units.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `timestamp` | INTEGER | Date of transaction (Unix ms) |
| `account_id` | INTEGER | Foreign Key linking to `accounts.id` (`ON DELETE CASCADE`) |
| `amount_cents` | INTEGER | Signed transaction amount in integer minor units for `currency` |
| `currency` | TEXT | ISO 4217 currency code (e.g. `"USD"`, `"EUR"`, `"JPY"`) |
| `description` | TEXT | Description/Payee |
| `category` | TEXT | Transaction category |
| `status` | TEXT | Transaction status (e.g. `"Posted"`, `"Pending"`) |
| `transaction_id` | TEXT | External bank transaction or check identifier |
| `balance_cents` | INTEGER | Running account balance after transaction (cents) |
| `import_batch_id` | INTEGER | Foreign key linking to `import_batches.id` |
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |

## Energy & Water

### `electricity_hourly`
Stores hourly electricity data: Grid Import/Export, Solar Production, Home Consumption, Vehicle Charging, Powerwall usage, and Grid Cost. Daily totals are aggregated directly from this table.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `timestamp` | INTEGER | Hourly timestamp (Unix ms) |
| `location` | TEXT | Property or meter location (e.g. service address or site name) |
| `grid_import_kwh` | REAL | Electricity imported from grid (kWh) |
| `grid_export_kwh` | REAL | Electricity exported to grid (kWh) |
| `solar_kwh` | REAL | Solar energy produced (kWh) |
| `home_consumption_kwh` | REAL | Energy consumed by home (kWh) |
| `vehicle_kwh` | REAL | Energy used for vehicle charging (kWh) |
| `battery_kwh` | REAL | Energy from Powerwall (kWh) |
| `cost_usd` | REAL | Cost of grid interaction (USD) |
| `import_batch_id` | INTEGER | Foreign key linking to `import_batches.id` |
| `source` | TEXT | Source(s) of the data (e.g. `'pge'`, `'tesla'`, `'pge,tesla'`) |
| `note` | TEXT | User-attached note |

### `gas_daily`
Stores daily natural gas usage keyed by calendar date.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `date` | TEXT | Calendar date (`YYYY-MM-DD`) |
| `location` | TEXT | Property or meter location (e.g. service address or site name) |
| `usage_therms` | REAL | Gas usage (therms) |
| `cost_usd` | REAL | Daily cost (USD) |
| `import_batch_id` | INTEGER | Foreign key linking to `import_batches.id` |
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |

### `water_daily`
Stores daily water usage keyed by calendar date.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `date` | TEXT | Calendar date (`YYYY-MM-DD`) |
| `location` | TEXT | Property or meter location (e.g. service address or site name) |
| `usage_liters` | REAL | Water usage (liters) |
| `import_batch_id` | INTEGER | Foreign key linking to `import_batches.id` |
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |

## Provenance & Audit

### `import_batches`
Records every import run (filename, SHA-256 content hash, provider, and row counts) so archives remain auditable across decades.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `timestamp` | INTEGER | Time of import execution (Unix ms) |
| `filename` | TEXT | Imported file name |
| `sha256` | TEXT | Hex SHA-256 digest of the imported file content |
| `provider` | TEXT | Resolved importer provider identifier |
| `rows_processed` | INTEGER | Number of records inserted or updated |
| `errors_count` | INTEGER | Number of row errors encountered |
| `source` | TEXT | Source identifier |
| `note` | TEXT | Optional user note on the import batch |
