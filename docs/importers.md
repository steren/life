# Data Importers

The application and `life.js` CLI support importing data from CSV, JSON, ICS, JS archive files, `.gz`-compressed exports, folders, and `.zip` archives. For step-by-step instructions on downloading exports from each provider, see [Retrieving Data](retrieve-data.md).

## Import Pipeline Capabilities

*   **Content-Sniffed Routing & Confidence Scoring**: Format routing inspects file content (`BEGIN:VCALENDAR`, `window.YTD.`, `{...}` / `[...]`, or CSV) independently of file extensions, and selects importers by `detectConfidence(data, { filename, isJson, isIcs })` (`0..100`) so high-specificity multi-column schemas always win over generic 2-column shapes.
*   **Provenance, Deduplication & Notes**: Every importer populates `source` (e.g., `pge`, `tesla`, `withings`). Database `UNIQUE` indexes scope records by `(key, source)` (or merge complementary hourly meter fields on `electricity_hourly` with combined provenance such as `pge,tesla`). Existing user-entered `note` annotations are preserved across re-imports.
*   **Batch Tracking & Rollback**: Each file import creates an entry in `import_batches` recording `filename`, content `sha256`, `provider`, `rows_processed`, and `errors_count`, and stamps `import_batch_id` on newly inserted rows. Any batch can be undone from Data Explorer (`#/data` -> `import_batches` -> **Rollback**) or via `node life.js rollback <db_path> <batch_id>`. Re-importing with **Skip unchanged files** (`--skip-unchanged`) skips files whose SHA-256 hash is already recorded.
*   **Archives, `.gz` Streams & Character Encodings**:
    *   `.zip` archives and directories (both Web UI and `life.js` CLI) automatically skip binary/media assets, plain-text `README.txt` / `.md` files, unimported high-frequency raw waveform streams (such as Withings `raw_*.csv` and `signal.csv`), hidden dotfiles, `__MACOSX/` metadata, and entries larger than 100 MB.
    *   `.gz` files (`.csv.gz`, `.json.gz`, `.ics.gz`) are decompressed natively via `DecompressionStream('gzip')`.
    *   Text decoding automatically handles UTF-8 (with or without BOM), UTF-16LE, UTF-16BE, and legacy Windows-1252 exports so accented names and currency symbols are preserved.
*   **CSV Preambles, Overflow Rescue & Web Worker Parsing**: `CSVParser` automatically skips narrow key-value metadata preamble lines preceding wide tabular headers (common in utility and bank downloads), auto-detects comma/semicolon/tab delimiters for custom spreadsheets, and captures non-empty trailing overflow cells (`_overflow_N`) rather than truncating misaligned rows. In the browser, parsing, SHA-256 hashing, row mapping, and SQLite commits run off the main thread in `src/workers/import-worker.js`, after saving a rolling pre-import OPFS snapshot.
*   **Interactive Custom CSV Column Mapper, Direct Google Sheets / CSV Paste & CLI `--table` Push**: Any personal spreadsheet, third-party CSV/TSV export, or agent-generated CSV (such as custom dive logs, solar/utility/water logs, bank/card statements, or health trackers) can be:
    *   Mapped interactively in `#/import` via **Map Custom CSV…**, pasted straight from **Google Sheets / Excel** or raw CSV via `Ctrl+V` / `⌘V` (or **Paste Sheet / CSV…**), or rescued from any unrecognized CSV warning.
    *   Pushed non-interactively from the CLI by AI agents or scripts into any of the 21 SQLite tables via `node life.js import <db_path> <file.csv|-> --table <table_name> [--source <slug>] [--map <col=field,...>] [--account <name>] [--currency <code>] [--location <name>] [--date-order <auto|ymd|mdy|dmy>] [--delimiter <auto|,|;|tab>]` (with full schema and helper discovery via `node life.js schema [table_name]`).
    *   Both UI and CLI share the same analyzer and mapper (`src/utils/custom-csv-mapper.js`), accepting exact SQLite column names from [docs/schema.md](schema.md) (including Unix epoch ms/s timestamps and integer `_cents` columns) as well as human headers, automatic type & date-order inference (`YYYY-MM-DD`, `MM/DD/YYYY`, `DD/MM/YYYY`), built-in unit conversions (`lb -> kg`, `ft -> m`, `°F -> °C`, `Wh -> kWh`, `gal -> L`, `CCF -> therms`), sub-hourly/intraday bucketing, batch tracking (`import_batches`), and `extra_json` preservation.

## Energy

### PG&E (Pacific Gas and Electric)
*   **File Type**: CSV (including Green Button CSV exports with leading `Name`/`Address`/`Account Number` metadata preambles, or `.csv.gz`)
*   **Detection**: Checks case-insensitively for `TYPE` and `DATE` plus usage/time columns (`START TIME`, `IMPORT (kWh)`, `EXPORT (kWh)`, `USAGE (kWh)`, `USAGE (therms)`, or `USAGE`).
*   **Data Processed**:
    *   Extracts `location` automatically from the Green Button CSV `Address` / `Service Address` preamble (or row `Location` / `Address` column, falling back to `--location` or the latest known location in the database).
    *   **Electric usage**: Imports into `electricity_hourly` keyed by `(timestamp, location)` (automatically bucketing sub-hourly 15-minute intervals into 1-hour sums). Supports both split `IMPORT (kWh)` / `EXPORT (kWh)` columns and single signed `USAGE (kWh)` net-meter exports (mapping positive values to `grid_import_kwh` and negative values to `grid_export_kwh`), plus `COST` -> `cost_usd` and `NOTES` -> `note`.
    *   **Natural gas usage**: Imports into `gas_daily` keyed by `(date, location, source)` (`YYYY-MM-DD`, with or without `START TIME`). Maps `USAGE (therms)` / `Usage` / `USAGE` to `usage_therms`, `COST` / `Cost` to `cost_usd`, and `NOTES` -> `note`.

### Tesla
*   **File Type**: CSV (Tesla App Export, including extensionless `data` files)
*   **Detection**: Checks for `Solar Energy` columns or `Date time` paired with at least two Tesla energy columns (`Home (kWh)`, `From Powerwall (kWh)`, `Powerwall (kWh)`, `Vehicle (kWh)`, `From Grid (kWh)`, `To Grid (kWh)`, `Grid (kWh)`).
*   **Data Processed**:
    *   Imports into `electricity_hourly` keyed by `(timestamp, location)`: because Tesla app CSV exports do not embed a service address, `location` is resolved via `--location` or the latest-location heuristic (preferring the most recent utility meter `location` across energy tables so Tesla merges cleanly with PG&E at `(timestamp, location)` as `source = 'pge,tesla'`, or falling back to the latest `place_visits` / `location` record; if Tesla is imported before PG&E, unlocated rows are automatically reconciled to the first concrete utility location). Aggregates sub-hourly (5-min / 15-min) exports into 1-hour buckets and prevents 24-hour daily summary exports from overwriting hourly utility-metered `grid_import_kwh` / `grid_export_kwh` values.
    *   `Solar Energy (kWh)` -> `solar_kwh`
    *   `Home (kWh)` -> `home_consumption_kwh`
    *   `Vehicle (kWh)` -> `vehicle_kwh`
    *   `From Grid (kWh)` / `To Grid (kWh)` (or signed `Grid (kWh)`) -> `grid_import_kwh` / `grid_export_kwh`
    *   `From Powerwall (kWh)` / `Powerwall (kWh)` -> `battery_kwh`

## Finance

### SFCU (Stanford Federal Credit Union & Compatible Bank CSVs)
*   **File Type**: CSV
*   **Detection**: Checks for `Account Number`, `Post Date`, and `Description`, or compatible bank headers (`Post Date` / `Posting Date` / `Transaction Date` + `Description` + `Debit`/`Credit` or `Amount` with `Balance`/`Account Number`/`Status`).
*   **Data Processed**:
    *   Reads optional `Currency` (ISO 4217 code, defaulting to `'USD'`). Parses `Debit`, `Credit`, optional signed `Amount`, and `Balance` into exact integer minor units (`BigInt` arithmetic scaled by ISO 4217 currency decimals: `10^2` for `USD`/`EUR`, `10^0` for `JPY`, `10^3` for `KWD`), supporting US (`1,234.56`), European (`1.234,56`), accounting (`($1,234.56)`), and trailing-minus (`123.45-`) formats.
    *   Resolves or creates the matching account in `accounts` by `(account_number, source)` (or by matching `currency` when `Account Number` is blank) and updates `balance_cents`.
    *   Records closing balance snapshots into `account_balances` (`timestamp`, `account_id`, `balance_cents`, `currency`), inferring newest-first vs. oldest-first order even on single-day exports via running-balance progression and preferring `Posted` snapshots over `Pending` rows.
    *   Imports transactions into `transactions`: maps `Post Date` / `Posting Date` / `Transaction Date` to `timestamp`, `Description` to `description`, `Category` to `category`, `Status` to `status`, `Transaction ID` / `Reference` / `Check` to `transaction_id`, and `Memo` / `Note` to `note`.

### American Express (Amex)
*   **File Type**: CSV (`activity.csv` / `amex.csv`, both expanded 13-column and compact 3–5 column exports)
*   **Detection**: Checks for `Date`, `Description`, and `Amount` paired with Amex signature columns (`Card Member` / `Cardmember`, `Appears On Your Statement As`, `Extended Details`, or `Account #` + `Reference`), or compact `Date,Description,Amount` exports when the filename indicates `amex` / `american express`.
*   **Data Processed**:
    *   Inverts Amex statement signs into cash-flow minor units (`amount_cents`): positive card charges (`39.52`) become negative expenses (`-3952`), and negative payments, refunds, or statement credits (`-250.00`) become positive inflows (`+25000`).
    *   Resolves or creates a `credit` account in `accounts` (`name = 'American Express'`, `type = 'credit'`, `source = 'amex'`) keyed by `Account #` (e.g., `-21004` and supplementary cards like `-21012`), or by account name when `Account #` is absent.
    *   Normalizes fixed-width whitespace runs in `Description` (falling back to `Appears On Your Statement As`), strips Excel-protective single quotes from 18-digit `Reference` IDs (`'32025...'` -> `32025...`) into `transaction_id`, maps `Category` (e.g., `Restaurant-Restaurant`, `Transportation-Taxis & Coach`), auto-detects `MM/DD/YYYY` vs. international `DD/MM/YYYY` dates across the file, and extracts foreign-currency annotations (`Foreign Spend Amount: ...` in `Extended Details`) into `note`.

### Société Générale (SG)
*   **File Type**: CSV (`;` semicolon-delimited French bank statement export, UTF-8 or Windows-1252)
*   **Detection**: Automatically skips and captures the leading 6-field SG account summary preamble (`<Account>;<Start>;<End>;<Count>;<BalanceDate>;<Balance> EUR`) and matches headers `Date de l'opération`, `Libellé`, and `Détail de l'écriture` / `Montant de l'opération` (+ optional `Devise`).
*   **Data Processed**:
    *   Normalizes 11-digit *Numéro de compte*, 16-digit `="Guichet+Compte"`, 21/23-digit RIB, and 27-character French IBAN identifiers in the preamble to the canonical 11-character French account number so exports across different SG formats link to the same `Société Générale` account in `accounts`.
    *   Parses French `DD/MM/YYYY` dates, decimal-comma amounts (`-79,87` -> `-7987` cents), and `Devise` (`EUR`), using the untruncated `Détail de l'écriture` merchant description (normalized for trailing padding spaces so overlapping exports deduplicate cleanly) and inferring operation categories (`Card`, `Transfer`, `Direct Debit`, `Bank Fee`, `Check`, `ATM`).
    *   Reconstructs exact historical running `balance_cents` across newest-first transactions from the preamble's closing balance and records daily + closing balance snapshots into `account_balances`.

## Health

### Withings
*   **File Type**: CSV or full Withings `.zip` archive
*   **Detection**: Checks for `Activity type` + `Data`, `Weight (kg)` / `Weight (lb)`, `light (s)` + `deep (s)`, `Systolic` + `Diastolic`, `Height (m)`, `value (°C)` / `value (°F)`, or pure calendar-date `date` + `value` daily aggregates (`aggregates_steps.csv`, `aggregates_distance.csv`, and `aggregates_calories_earned.csv`, while excluding SpO2, PWV, elevation, and passive BMR CSVs).
*   **Data Processed**:
    *   **Activities**: Maps records from `activities.csv` (falling back to `from (manual)` / `to (manual)` and `Timezone`) to `activities` (`calories_kcal`, `distance_meters` preferring satellite `GPS.distance` over wrist pedometer steps when recorded, `steps`, `elevation_meters`, nullable `hr_average_bpm` when `> 0`, recorded `tz_offset_minutes`, and `GPS` coordinates/speeds + extra metrics in `extra_json`).
    *   **Steps, Distance & Active Calories**: Maps daily aggregates from `aggregates_steps.csv` (`count`), `aggregates_distance.csv` (`distance_meters`), and `aggregates_calories_earned.csv` (`calories_kcal`) onto `steps` keyed by calendar `date` (`YYYY-MM-DD`).
    *   **Weight**: Maps to `weight` (`weight_kg`, converting `Weight (lb)` when needed, and nullable `fat_mass_kg`, `bone_mass_kg`, `muscle_mass_kg`, `hydration_kg` without fabricating `0`s for unmeasured body composition).
    *   **Sleep**: Maps to `sleep` case-insensitively across lowercase and capitalized Health Mate headers (duration, stages, heart rate min/avg/max when `> 0`, snoring, `Notes` -> `note`, recorded `tz_offset_minutes` leaving UTC `'Z'` timestamps in local wall-clock time unless an explicit offset or `Timezone` column is supplied, and additional sensor columns like `Night events` and `wake up` count in `extra_json`). Automatically deduplicates simultaneous multi-device recordings (e.g. Sleep Mat + Watch) and partial early sync fragments while preserving separate daytime naps. Also parses `raw_bed_sleep-state.csv` and `raw_tracker_sleep-state.csv` (`0` = Awake, `1` = Light, `2` = Deep, `3` = REM), coalescing contiguous stage epochs into compact `stages` runs in `sleep.extra_json` to power the per-night hypnogram breakdown in Timeline view.
    *   **Blood Pressure / Heart Rate**: Maps to `heart` (`systolic_mmhg`, `diastolic_mmhg`, `heart_rate_bpm`, `extra_json`). Heart-rate-only rows keep `NULL` blood pressure values.
    *   **Height & Temperature**: Maps to `height` (`height_m`) and `body_temperature` (`temperature_c`, converting `value (°F)` when needed).
    *   `Comments` / `Notes` columns are preserved in `note`.

### Cronometer
*   **File Type**: CSV
*   **Detection**: Checks for `Date`, `Energy (kcal)`, and `Completed` (Daily Summary) or `Day`, `Time`, `Group`, and `Food Name` (Servings).
*   **Data Processed**:
    *   **Daily Summary**: Maps to `nutrition_daily` keyed by calendar `date` (`YYYY-MM-DD`, parsing `Completed` case-insensitively).
    *   **Servings**: Maps to `nutrition_servings` keyed by `timestamp` + `food_name`.
    *   Converts `Vitamin D (IU)` to `vitamin_d_ug` (`1 IU = 0.025 µg`, or reads `Vitamin D (µg)` directly), preserves `Note` / `Comments` in `note`, and stores any additional unmapped nutrient columns in `extra_nutrients_json`.
    *   Both absent columns and blank (`''`) nutrient cells remain `NULL` rather than fabricating `0`s (while explicit `0` cells stay `0`).

> **Scuba Dive Logs (`dives`)**: Custom dive log spreadsheets have no standardized provider format and are imported via the **Custom CSV Column Mapper** (`Map Custom CSV…` or pasting directly from Google Sheets in `#/import`, or `node life.js import <db_path> <dives.csv> --table dives` on the CLI), which auto-detects `dives` columns, `DD/MM/YYYY` / `YYYY-MM-DD` dates, decimal commas, unit conversions (`ft -> m`, `°F -> °C`), dive site coordinates, and `extra_json` overflow fields.

## Music & Audio

### Spotify
*   **File Type**: JSON (Extended Streaming History `Streaming_History_*.json` or standard 1-year GDPR account export `StreamingHistory_music_*.json` / `StreamingHistory_podcast_*.json`)
*   **Detection**: Checks for Extended History keys (`ms_played` + `spotify_track_uri` / `spotify_episode_uri` / `audiobook_uri` / `master_metadata_track_name` / `episode_name`) or standard export keys (`endTime` + `msPlayed` + `trackName` / `episodeName` / `podcastName`).
*   **Data Processed**:
    *   Imports positive-duration plays into `music` with `content_type` set to `'track'`, `'podcast'`, or `'audiobook'` and URI stored in `media_uri`.
    *   Podcast episodes leave `album_name` as `NULL` (with show name in `artist_name`), and sub-5-second scrubbed skips are excluded from Top Artists/Albums/Tracks/Podcasts play counts while still contributing to total listening time.

## Social

### Twitter / X
*   **File Type**: JavaScript (`tweets.js`, `tweets-part*.js`, `note-tweet.js` starting with `window.YTD.`) or JSON
*   **Detection**: Items holding `full_text` + `created_at` or `noteTweet.core.text` + `noteTweet.createdAt`.
*   **Data Processed**: Imports into `posts` (`timestamp`, `text`, `post_id`, `likes`, `reposts`, `reply_to`, `lang`), expanding shortened `t.co` links from `entities.urls` / `media` into their full destination URLs and unescaping HTML entities (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&#39;`).

## Calendar

### Google Calendar (iCalendar)
*   **File Type**: ICS (`.ics` / `BEGIN:VCALENDAR`)
*   **Detection**: `VEVENT` entries holding `DTSTART` alongside `SUMMARY`, `UID`, `DTEND`, or `DURATION`.
*   **Data Processed**:
    *   Imports each `VEVENT` into `calendar_events`, resolving historical IANA `TZID` wall-clock timestamps across DST transitions via `Intl.DateTimeFormat` (falling back to calendar-level `X-WR-TIMEZONE` / `VTIMEZONE` `TZID` for floating `DATE-TIME` events), computing `end_timestamp` from `DURATION` when `DTEND` is omitted, titling untitled blocks `(Busy)`, and storing `uid`, `recurrence_id`, `rrule`, `exdates_json`, and `tzid`.
    *   Recurring `DAILY`, `WEEKLY`, `MONTHLY`, and `YEARLY` `RRULE`s (including positive and negative ordinal `BYDAY` rules such as `2TU`, `-1FR`, and `BYMONTH=11;BYDAY=4TH`) expand dynamically across any queried date range while suppressing excluded and overridden occurrences.

## Location

### Google Timeline
*   **File Type**: JSON (`semanticSegments`, legacy `timelineObjects`, and/or on-device `rawSignals`)
*   **Data Processed**:
    *   **Path, activity & raw GPS points**: Imported into `location` (`timestamp`, `lat`, `lng`, `altitude_meters`, `accuracy_meters`, `activity_type`), handling combined `timelinePath` + `activity` segments and millimeter-accuracy `rawSignals` entries.
    *   **Place visits**: Imported into `place_visits` (`timestamp`, `end_timestamp`, `lat`, `lng`, `place_id`, `name`, `address`, `semantic_type`) so multi-day stays remain visible across every overlapped calendar day. Cross-export `place_id` matching automatically propagates `name` and `address` from legacy Google Takeout exports onto newer on-device `Timeline.json` visits sharing the same `place_id`.

## Water

### Flume
*   **File Type**: CSV
*   **Detection**: Checks case-insensitively for `datetime` / `date_time` alongside `liters`, `gallons`, `water_usage_l`, or `water_usage_gal`.
*   **Data Processed**: Imports into `water_daily` keyed by `(date, location, source)` (`YYYY-MM-DD`) and `usage_liters` (converting US gallons via `1 gal = 3.785411784 L`, summing intraday hourly/minute buckets per calendar date, and resolving `location` via `--location` or the latest-location heuristic when no location column is present).
