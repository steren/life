# Data Importers

The application and `life.js` CLI support importing data from CSV, JSON, ICS, JS archive files, `.gz`-compressed exports, folders, and `.zip` archives.

## Import Pipeline Capabilities

*   **Provenance, Deduplication & Notes**: Every importer populates `source` (e.g., `pge`, `tesla`, `withings`). Database `UNIQUE` indexes scope records by `(key, source)` (or merge complementary hourly meter fields on `electricity_hourly` with combined provenance such as `pge,tesla`). Existing user-entered `note` annotations are preserved across re-imports.
*   **Batch Tracking & Rollback**: Each file import creates an entry in `import_batches` recording `filename`, content `sha256`, `provider`, `rows_processed`, and `errors_count`, and stamps `import_batch_id` on newly inserted rows. Any batch can be undone from Data Explorer (`#/data` -> `import_batches` -> **Rollback**) or via `node life.js rollback <db_path> <batch_id>`. Re-importing with **Skip unchanged files** (`--skip-unchanged`) skips files whose SHA-256 hash is already recorded.
*   **Archives, `.gz` Streams & Character Encodings**:
    *   `.zip` archives (browser UI) and directories (UI & `life.js`) automatically skip binary/media assets, hidden dotfiles, `__MACOSX/` metadata, and files larger than 100 MB.
    *   `.gz` files (`.csv.gz`, `.json.gz`, `.ics.gz`) are decompressed natively via `DecompressionStream('gzip')`.
    *   Text decoding automatically handles UTF-8 (with or without BOM), UTF-16LE, UTF-16BE, and legacy Windows-1252 exports so accented names and currency symbols are preserved.
*   **CSV Preambles & Web Worker Parsing**: `CSVParser` automatically skips narrow key-value metadata preamble lines preceding wide tabular headers (common in utility and bank downloads). In the browser, parsing, SHA-256 hashing, and row mapping run off the main thread in `src/workers/import-worker.js`, after saving a rolling pre-import OPFS snapshot.

## Energy

### PG&E (Pacific Gas and Electric)
*   **File Type**: CSV (including Green Button CSV exports with leading `Name`/`Address`/`Account Number` metadata preambles, or `.csv.gz`)
*   **Detection**: Checks for columns `TYPE` and `START TIME` (or `Electric usage`).
*   **Data Processed**:
    *   **Electric usage**: Imports into `electricity_hourly`. Supports both split `IMPORT (kWh)` / `EXPORT (kWh)` columns and single signed `USAGE (kWh)` net-meter exports (mapping positive values to `grid_import_kwh` and negative values to `grid_export_kwh`), plus `COST` -> `cost_usd`. Daily grid totals and costs are aggregated directly from `electricity_hourly`.
    *   **Natural gas usage**: Imports into `gas_daily` keyed by calendar `date` (`YYYY-MM-DD`). Maps `USAGE (therms)` / `Usage` to `usage_therms` and `COST` / `Cost` to `cost_usd`.

### Tesla
*   **File Type**: CSV (Tesla App Export)
*   **Detection**: Checks for `Solar Energy` related columns.
*   **Data Processed**:
    *   Imports into `electricity_hourly` (merging cleanly with PG&E cost/grid data for the same hour while recording combined `source`).
    *   `Solar Energy (kWh)` -> `solar_kwh`
    *   `Home (kWh)` -> `home_consumption_kwh`
    *   `Vehicle (kWh)` -> `vehicle_kwh`
    *   `From Grid (kWh)` -> `grid_import_kwh`
    *   `To Grid (kWh)` -> `grid_export_kwh`
    *   `From Powerwall (kWh)` -> `battery_kwh`

## Finance

### SFCU (Stanford Federal Credit Union & Compatible Bank CSVs)
*   **File Type**: CSV
*   **Detection**: Checks for columns `Account Number`, `Post Date`, and `Description`.
*   **Data Processed**:
    *   Reads optional `Currency` (ISO 4217 code, defaulting to `'USD'`). Parses `Debit`, `Credit`, optional signed `Amount`, and `Balance` into exact integer minor units (`BigInt` arithmetic scaled by ISO 4217 currency decimals: `10^2` for `USD`/`EUR`, `10^0` for `JPY`, `10^3` for `KWD`), supporting US (`1,234.56`), European (`1.234,56`), accounting (`($1,234.56)`), and trailing-minus (`123.45-`) formats.
    *   Resolves or creates the matching account in `accounts` by `(account_number, source)` (or by matching `currency` when `Account Number` is blank) and updates `balance_cents`.
    *   Records closing balance snapshots into `account_balances` (`timestamp`, `account_id`, `balance_cents`, `currency`).
    *   Imports transactions into `transactions`: maps `Post Date` to `timestamp`, `Description` to `description`, `Category` to `category`, `Status` to `status`, and `Check` (when present) to `transaction_id`. Identical transactions on the same day within the same account are preserved and matched positionally on re-import.

## Health

### Withings
*   **File Type**: CSV (various exports)
*   **Detection**: Checks for columns such as `Activity type`, `Weight (kg)`, `light (s)`, `Systolic`, `Height (m)`, `value (°C)`, or `date` + `value`.
*   **Data Processed**:
    *   **Activities**: Maps records from `activities.csv` to `activities` (`calories_kcal`, `distance_meters`, `steps`, `elevation_meters`, `hr_average_bpm`, recorded `tz_offset_minutes`, and extra JSON metrics in `extra_json`).
    *   **Steps**: Maps daily aggregates from `aggregates_steps.csv` to `steps` keyed by calendar `date` (`YYYY-MM-DD`).
    *   **Weight**: Maps to `weight` (`weight_kg`, `fat_mass_kg`, `bone_mass_kg`, `muscle_mass_kg`, `hydration_kg`).
    *   **Sleep**: Maps to `sleep` (duration, stages, heart rate min/avg/max, snoring, recorded `tz_offset_minutes`, and additional sensor columns in `extra_json`). Manually logged sleep without stage breakdown falls back to the `from`/`to` interval.
    *   **Blood Pressure / Heart Rate**: Maps to `heart` (`systolic_mmhg`, `diastolic_mmhg`, `heart_rate_bpm`, `extra_json`). Heart-rate-only rows keep `NULL` blood pressure values.
    *   **Height & Temperature**: Maps to `height` (`height_m`) and `body_temperature` (`temperature_c`).
    *   `Comments` columns are preserved in `note`.

### Cronometer
*   **File Type**: CSV
*   **Detection**: Checks for `Energy (kcal)` and `Completed` (Daily Summary) or `Day`, `Time`, `Group`, and `Food Name` (Servings).
*   **Data Processed**:
    *   **Daily Summary**: Maps to `nutrition_daily` keyed by calendar `date` (`YYYY-MM-DD`).
    *   **Servings**: Maps to `nutrition_servings` keyed by `timestamp` + `food_name`.
    *   Converts `Vitamin D (IU)` to `vitamin_d_ug` (`1 IU = 0.025 µg`, or reads `Vitamin D (µg)` directly) and stores any additional unmapped nutrient columns in `extra_nutrients_json`.
    *   Nutrient columns absent from an export remain `NULL` rather than `0`.

### Dive Log
*   **File Type**: CSV (scuba diving log exports)
*   **Detection**: Checks for columns `Spot`, `Depth (m)`, and `Time (min)`.
*   **Data Processed**:
    *   Imports into `dives`. Parses `Date` (`DD/MM/YYYY`) into `timestamp`, maps `Spot`, `City`, `Region`, `Country`, explicit `Latitude`/`Longitude` (falling back to built-in dive site coordinate lookup), `max_depth_meters`, `duration_minutes`, `bottom_temp_c` (`Température fond`), `surface_temp_c` (`Température surface`), `Observations` -> `note`, and preserves any extra columns (technique, instructor, gas, special) in `extra_json`.

## Music & Audio

### Spotify
*   **File Type**: JSON (Extended Streaming History)
*   **Detection**: Checks for `spotify_track_uri`, `spotify_episode_uri`, `audiobook_uri`, or `master_metadata_track_name`.
*   **Data Processed**:
    *   Imports into `music` with `content_type` set to `'track'`, `'podcast'`, or `'audiobook'` and URI stored in `media_uri`.
    *   Podcast episodes leave `album_name` as `NULL` (with show name in `artist_name`), keeping music album rankings clean while surfacing podcast rankings separately.

## Social

### Twitter / X
*   **File Type**: JavaScript (`tweets.js` starting with `window.YTD.`) or JSON
*   **Detection**: Events holding `full_text` and `created_at`.
*   **Data Processed**: Imports into `posts` (`timestamp`, `text`, `post_id`, `likes`, `reposts`, `reply_to`, `lang`), uniquely indexed by `(post_id, source)`.

## Calendar

### Google Calendar (iCalendar)
*   **File Type**: ICS (`.ics` / `BEGIN:VCALENDAR`)
*   **Detection**: Events holding `DTSTART` and `SUMMARY`.
*   **Data Processed**:
    *   Imports each `VEVENT` into `calendar_events`, resolving historical IANA `TZID` wall-clock timestamps across DST transitions via `Intl.DateTimeFormat`, and storing `uid`, `recurrence_id` (`RECURRENCE-ID` single-instance overrides), `rrule`, `exdates_json` (`EXDATE` exclusions), and `tzid`.
    *   Recurring `DAILY`, `WEEKLY`, `MONTHLY`, and `YEARLY` `RRULE`s (including positive and negative ordinal `BYDAY` rules such as `2TU`, `-1FR`, and `BYMONTH=11;BYDAY=4TH`) expand dynamically across any queried date range while suppressing excluded and overridden occurrences.

## Location

### Google Timeline
*   **File Type**: JSON (`semanticSegments` or legacy `timelineObjects`)
*   **Data Processed**:
    *   **Path & activity points**: Imported into `location` (`timestamp`, `lat`, `lng`, `altitude_meters`, `accuracy_meters`, `activity_type`).
    *   **Place visits**: Imported into `place_visits` (`timestamp`, `end_timestamp`, `lat`, `lng`, `place_id`, `name`, `address`, `semantic_type`) so multi-day stays remain visible across every overlapped calendar day.

## Water

### Flume
*   **File Type**: CSV
*   **Detection**: Checks for columns `datetime` and `liters`.
*   **Data Processed**: Imports into `water_daily` keyed by calendar `date` (`YYYY-MM-DD`) and `usage_liters`.
