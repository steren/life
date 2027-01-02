# Data Importers

The application and `life.js` CLI support importing data from CSV, JSON, ICS, JS archive files, `.gz`-compressed exports, folders, and `.zip`, `.tar.gz`, `.tgz`, and `.tar` archives. For step-by-step instructions on downloading exports from each provider, see [Retrieving Data](retrieve-data.md). To add support for a new provider, see [Adding a New Data Source](../.agents/skills/adding-a-new-data-type/SKILL.md) and [CONTRIBUTING.md](../CONTRIBUTING.md).

## Import Pipeline Capabilities

*   **Content-Sniffed Routing & Confidence Scoring**: Format routing inspects file content (`BEGIN:VCALENDAR`, `window.YTD.`, `{...}` / `[...]`, or CSV) independently of file extensions, and selects importers by `detectConfidence(data, { filename, isJson, isIcs })` (`0..100`) so high-specificity multi-column schemas always win over generic 2-column shapes.
*   **Provenance, Deduplication & Notes**: Every importer populates `source` (e.g., `pge`, `tesla`, `withings`). Database `UNIQUE` indexes scope records by `(key, source)` (or merge complementary hourly meter fields on `electricity_hourly` with combined provenance such as `pge,tesla`). Existing user-entered `note` annotations are preserved across re-imports.
*   **Batch Tracking & Rollback**: Each file import creates an entry in `import_batches` recording `filename`, content `sha256`, `provider`, `rows_processed`, and `errors_count`, and stamps `import_batch_id` on newly inserted rows. Any batch can be undone from Data Explorer (`#/data` -> `import_batches` -> **Rollback**) or via `node life.js rollback <db_path> <batch_id>`. Re-importing with **Skip unchanged files** (`--skip-unchanged`) skips files whose SHA-256 hash is already recorded.
*   **Archives, `.gz` Streams & Character Encodings**:
    *   `.zip`, `.tar.gz` / `.tgz`, and `.tar` archives and directories (both Web UI and `life.js` CLI) automatically skip binary/media assets, plain-text `README.txt` / `.md` files, unimported high-frequency raw waveform streams (such as Withings `raw_*.csv` and `signal.csv`), hidden dotfiles, `__MACOSX/` metadata, and entries larger than 100 MB (streaming `.tar.gz` / `.tgz` blocks directly so oversized entries are skipped in constant memory).
    *   `.gz` files (`.csv.gz`, `.json.gz`, `.ics.gz`) are decompressed natively via `DecompressionStream('gzip')`.
    *   Text decoding automatically handles UTF-8 (with or without BOM), UTF-16LE, UTF-16BE, and legacy Windows-1252 exports so accented names and currency symbols are preserved.
*   **CSV Preambles, Overflow Rescue & Web Worker Parsing**: `CSVParser` automatically skips narrow key-value metadata preamble lines preceding wide tabular headers (common in utility and bank downloads), auto-detects comma/semicolon/tab delimiters for custom spreadsheets, and captures non-empty trailing overflow cells (`_overflow_N`) rather than truncating misaligned rows. In the browser, parsing, SHA-256 hashing, row mapping, and SQLite commits run off the main thread in `src/workers/import-worker.js`, after saving a rolling pre-import OPFS snapshot.
*   **Interactive Custom CSV Column Mapper, Direct Google Sheets / CSV Paste & CLI `--table` Push**: Any personal spreadsheet, third-party CSV/TSV export, or agent-generated CSV (such as custom dive logs, solar/utility/water logs, bank/card statements, or health trackers) can be:
    *   Mapped interactively in `#/import` via **Map Custom CSV…**, pasted straight from **Google Sheets / Excel** or raw CSV via `Ctrl+V` / `⌘V` (or **Paste Sheet / CSV…**), or rescued from any unrecognized CSV warning.
    *   Pushed non-interactively from the CLI by AI agents or scripts into any SQLite table via `node life.js import <db_path> <file.csv|-> --table <table_name> [--source <slug>] [--map <col=field,...>] [--account <name>] [--currency <code>] [--location <name>] [--date-order <auto|ymd|mdy|dmy>] [--delimiter <auto|,|;|tab>]` (with full schema and helper discovery via `node life.js schema [table_name]`).
    *   Both UI and CLI share the same analyzer and mapper (`src/utils/custom-csv-mapper.js`), accepting exact SQLite column names from [docs/schema.md](schema.md) (including Unix epoch ms/s timestamps and integer `_cents` columns) as well as human headers, automatic type & date-order inference (`YYYY-MM-DD`, `MM/DD/YYYY`, `DD/MM/YYYY`), built-in unit conversions (`lb -> kg`, `ft -> m`, `°F -> °C`, `Wh -> kWh`, `gal -> L`, `CCF -> therms`), sub-hourly/intraday bucketing, and batch tracking (`import_batches`).

## Energy

### PG&E (Pacific Gas and Electric)
*   **File Type**: CSV (including Green Button CSV exports with leading `Name`/`Address`/`Account Number` metadata preambles, or `.csv.gz`)
*   **Detection**: Checks case-insensitively for `TYPE` and `DATE` plus usage/time columns (`START TIME`, `IMPORT (kWh)`, `EXPORT (kWh)`, `USAGE (kWh)`, `USAGE (therms)`, or `USAGE`).
*   **Data Processed**:
    *   Extracts any embedded `Address` / `Service Address` preamble (or row `Location` / `Address` column) and prefix-matches it against existing database energy locations: if uniquely one existing location matches, that existing location is reused automatically; otherwise (or when absent), Life prompts the user for a location (or requires `--location` in non-interactive CLI runs) and never imports raw utility location strings directly.
    *   **Electric usage**: Imports into `electricity_hourly` keyed by `(timestamp, location)` (automatically bucketing sub-hourly 15-minute intervals into 1-hour sums). Supports both split `IMPORT (kWh)` / `EXPORT (kWh)` columns and single signed `USAGE (kWh)` net-meter exports (mapping positive values to `grid_import_kwh` and negative values to `grid_export_kwh`), plus `COST` -> `cost_usd` and `NOTES` -> `note`. Utility-metered PG&E `grid_import_kwh`, `grid_export_kwh`, and `cost_usd` values always take priority over Tesla readings regardless of import order.
    *   **Natural gas usage**: Imports into `gas_daily` keyed by `(date, location, source)` (`YYYY-MM-DD`, with or without `START TIME`). Maps `USAGE (therms)` / `Usage` / `USAGE` to `usage_therms`, `COST` / `Cost` to `cost_usd`, and `NOTES` -> `note`.

### Tesla
*   **File Type**: CSV (Tesla App Export, including extensionless `data` files)
*   **Detection**: Checks for `Solar Energy` columns or `Date time` paired with at least two Tesla energy columns (`Home (kWh)`, `From Powerwall (kWh)`, `Powerwall (kWh)`, `Vehicle (kWh)`, `From Grid (kWh)`, `To Grid (kWh)`, `Grid (kWh)`).
*   **Data Processed**:
    *   Imports into `electricity_hourly` keyed by `(timestamp, location)`: because Tesla app CSV exports do not embed a service address, both the web app and `life.js` CLI prompt the user to select an existing property location or enter a new address (or accept `--location "<address>"` in non-interactive CLI runs) so Tesla merges cleanly with PG&E at `(timestamp, location)` as `source = 'pge,tesla'`. Aggregates sub-hourly (5-min / 15-min) exports into 1-hour buckets; whenever PG&E and Tesla overlap (in either import order, across hourly, sub-hourly, or 24-hour daily Tesla exports), PG&E's utility-metered `grid_import_kwh`, `grid_export_kwh`, and `cost_usd` always take priority while Tesla populates behind-the-meter `solar_kwh`, `home_consumption_kwh`, `vehicle_kwh`, and `battery_kwh`.
    *   `Solar Energy (kWh)` -> `solar_kwh`
    *   `Home (kWh)` -> `home_consumption_kwh`
    *   `Vehicle (kWh)` -> `vehicle_kwh`
    *   `From Grid (kWh)` / `To Grid (kWh)` (or signed `Grid (kWh)`) -> `grid_import_kwh` / `grid_export_kwh`
    *   `From Powerwall (kWh)` / `Powerwall (kWh)` -> `battery_kwh`

## Finance

### SFCU (Stanford Federal Credit Union)
*   **File Type**: CSV
*   **Detection**: Checks for `Account Number`, `Post Date`, and `Description`, or compatible bank headers (`Post Date` / `Posting Date` / `Transaction Date` + `Description` + `Debit`/`Credit` or `Amount` with `Balance`/`Account Number`/`Status`).
*   **Data Processed**:
    *   Reads optional `Currency` (ISO 4217 code, defaulting to `'USD'`). Parses `Debit`, `Credit`, optional signed `Amount`, and `Balance` into exact integer minor units (`BigInt` arithmetic scaled by ISO 4217 currency decimals: `10^2` for `USD`/`EUR`, `10^0` for `JPY`, `10^3` for `KWD`), supporting US (`1,234.56`), European (`1.234,56`), accounting (`($1,234.56)`), and trailing-minus (`123.45-`) formats.
    *   Sets `account` directly on each row (e.g. `"SFCU ******3444"`, or `"SFCU (<Currency>)"` when `Account Number` is blank, overridable via `--account <name>`).
    *   Records closing balance snapshots into `balances` (`timestamp`, `account`, `balance_cents`, `currency`), inferring newest-first vs. oldest-first order even on single-day exports via running-balance progression and preferring `Posted` snapshots over `Pending` rows.
    *   Imports transactions into `transactions`: maps `Post Date` / `Posting Date` / `Transaction Date` to `timestamp`, `Description` to `description`, `Category` to `category`, `Status` to `status`, `Transaction ID` / `Reference` / `Check` to `transaction_id`, and `Memo` / `Note` to `note`.

### American Express (Amex)
*   **File Type**: CSV (`activity.csv` / `amex.csv`, both expanded 13-column and compact 3–5 column exports)
*   **Detection**: Checks for `Date`, `Description`, and `Amount` paired with Amex signature columns (`Card Member` / `Cardmember`, `Appears On Your Statement As`, `Extended Details`, or `Account #` + `Reference`), or compact `Date,Description,Amount` exports when the filename indicates `amex` / `american express`.
*   **Data Processed**:
    *   Inverts Amex statement signs into cash-flow minor units (`amount_cents`): positive card charges (`39.52`) become negative expenses (`-3952`), and negative payments, refunds, or statement credits (`-250.00`) become positive inflows (`+25000`).
    *   Sets `account` directly on each transaction (`"American Express (-21004)"` when `Account #` is present, or `"American Express"` when absent, overridable via `--account <name>`).
    *   Normalizes fixed-width whitespace runs in `Description` (falling back to `Appears On Your Statement As`), strips Excel-protective single quotes from 18-digit `Reference` IDs (`'32025...'` -> `32025...`) into `transaction_id`, maps `Category` (e.g., `Restaurant-Restaurant`, `Transportation-Taxis & Coach`), auto-detects `MM/DD/YYYY` vs. international `DD/MM/YYYY` dates across the file, and extracts foreign-currency annotations (`Foreign Spend Amount: ...` in `Extended Details`) into `note`.

### Société Générale (SG)
*   **File Type**: CSV (`;` semicolon-delimited French bank statement export, UTF-8 or Windows-1252)
*   **Detection**: Automatically skips and captures the leading 6-field SG account summary preamble (`<Account>;<Start>;<End>;<Count>;<BalanceDate>;<Balance> EUR`) and matches headers `Date de l'opération`, `Libellé`, and `Détail de l'écriture` / `Montant de l'opération` (+ optional `Devise`).
*   **Data Processed**:
    *   Normalizes 11-digit *Numéro de compte*, 16-digit `="Guichet+Compte"`, 21/23-digit RIB, and 27-character French IBAN identifiers in the preamble to the canonical 11-character French account number so exports across different SG formats share the same `account` label (`"Société Générale (00050987654)"`).
    *   Parses French `DD/MM/YYYY` dates, decimal-comma amounts (`-79,87` -> `-7987` cents), and `Devise` (`EUR`), using the untruncated `Détail de l'écriture` merchant description (normalized for trailing padding spaces so overlapping exports deduplicate cleanly) and inferring operation categories (`Card`, `Transfer`, `Direct Debit`, `Bank Fee`, `Check`, `ATM`).
    *   Reconstructs exact historical running balances across newest-first transactions from the preamble's closing balance and records daily + closing balance snapshots into `balances`.

### Amazon
*   **File Type**: `.zip` archive (`Your_Orders.zip` from Amazon Privacy Central) or CSV (`Order History.csv`, `Retail.OrderHistory.*.csv`, `Digital Content Orders.csv`)
*   **Detection**:
    *   **Retail Orders**: Checks for `Order ID`, `Order Date`, `ASIN`, and `Product Name` paired with `Total Amount` (or `Total Owed`), `Unit Price` / `Original Quantity` / `Quantity`, and `Website`.
    *   **Digital Content Orders**: Checks for `Order ID`, `Order Date`, `ASIN`, `Product Name`, `Digital Order Item ID`, `Component Type`, and `Transaction Amount`.
*   **Data Processed**:
    *   Imports fulfilled/authorized items into `orders` (`source = 'amazon'`), skipping cancelled orders (`Order Status = 'Cancelled'`) and zero-quantity Whole Foods / Prime Now substitution placeholder rows (`Original Quantity = 0` with `Total Amount = 0`).
    *   **Retail Orders (`order_type = 'retail'`)**: Maps `Order Date` -> `timestamp`, `Ship Date` -> `ship_timestamp`, `Order ID` -> `order_id`, `Product Name` -> `product_name`, `ASIN` -> `asin` (normalizing `_ASINLESS_` / `Not Available` to `NULL`), `Department` -> `category`, `Original Quantity` / `Quantity` -> `quantity`, `Unit Price` -> `unit_price_cents`, `Unit Price Tax * quantity` -> `tax_cents`, `Shipping Charge` -> `shipping_cents`, `Total Discounts` (stripping Excel-protective single quotes such as `'-1.8'`) -> signed `discount_cents`, `Total Amount` / `Total Owed` -> `total_amount_cents`, `Currency` -> `currency`, `Website` -> `website`, `Product Condition` -> `condition`, and `Order Status` -> `status`. Personal shipping/billing addresses, gift recipient contacts, and tracking numbers are ignored.
    *   **Digital Content Orders (`order_type = 'digital'`)**: Coalesces split monetary component rows (`Price Amount`, `Tax`, and negative `Promotion` credits) per `Digital Order Item ID` (`item_id`) into a single `orders` record with combined `total_amount_cents`, `tax_cents`, `discount_cents`, `unit_price_cents`, normalized `Marketplace` (`website`, e.g. `Amazon.com`, `Audible.com`), and inferred `category` (`Subscription`, `Audiobook`, or `Digital Content`).
    *   Auxiliary non-order files inside `Your_Orders.zip` (PDF invoices, delivery JPEG photos, cart history, customer reviews, communication preferences, and return/refund status metadata CSVs) are skipped automatically.

## Health

### Withings
*   **File Type**: CSV or full Withings `.zip` archive
*   **Detection**: Checks for `Activity type` + `Data`, `Weight (kg)` / `Weight (lb)`, `light (s)` + `deep (s)`, `Systolic` + `Diastolic`, `Height (m)`, `value (°C)` / `value (°F)`, ECG `signal.csv` (`frequency` + `signal`), multi-metric `other.csv` (`type,date,value,unit`), temperature `note.csv`, point-in-time `pwv.csv` and `manual_spo2.csv`, pure calendar-date `aggregates_steps.csv` / `aggregates_distance.csv` / `aggregates_calories_earned.csv` / `aggregates_calories_passive.csv` / `aggregates_elevation.csv`, and supported `raw_*` physiology streams (`sleep-state`, `HR RMS SD` / `HR SD NN`, `raw_hr_hr`, `respiratory-rate`, `Apnea Hypopnea Index`, `auto_spo2`, `raw_bed_hr`, `raw_bed_snoring`, `Core body temperature`, `skin temperature`). Redundant minute step/distance/calorie trackers (`raw_tracker_steps/distance/calories-earned/elevation`), split watch GPS channels (`raw_location_*`), mattress pressure (`raw_bed_Pressure`, `ADC pressure`), raw multi-frequency BIA impedance/phase (`Impedence`, `Phase`), and account/order metadata CSVs remain ignored.
*   **Data Processed**:
    *   **Cardiovascular, ECG, PWV, HRV & Continuous HR (`heart`)**:
        *   **Blood Pressure**: Maps `bp.csv` (`systolic_mmhg`, `diastolic_mmhg`, `heart_rate_bpm`). Heart-rate-only rows keep `NULL` blood pressure values.
        *   **ECG & Intervals**: Maps `signal.csv` (`Electrocardiogram` rows, discarding raw 500 Hz voltage arrays while mapping lead setup to `ecg_leads`, sampling frequency to `ecg_frequency_hz`, duration to `ecg_duration_seconds`, wear position to `ecg_wear_position`, and `doctor_assessment` clinical notes to `note`) and merges matching `other.csv` classifications (`Atrial fibrillation result` -> `ecg_afib_result` + `ecg_afib_code`, `HR ECG` -> `heart_rate_bpm`, and `PR` / `QRS` / `QT` / `QTc` durations in ms -> `ecg_pr_ms`, `ecg_qrs_ms`, `ecg_qt_ms`, `ecg_qtc_ms`).
        *   **Pulse Wave Velocity & Vascular Age**: Maps `pwv.csv` (`pwv_meters_per_second`) and `other.csv` `Vascular age` (`vascular_age_years`).
        *   **Blood Oxygen (SpO2)**: Maps `manual_spo2.csv` spot readings and `raw_spo2_auto_spo2.csv` daily summaries (`spo2_percent`).
        *   **Continuous Watch HR & HRV**: Summarizes `raw_hr_hr.csv` (`heart_rate_bpm` daily mean, `hr_min_bpm`, `hr_max_bpm`, and 10th-percentile `hr_resting_bpm`) and `raw_heart_rate_variability_HR RMS SD/SD NN.csv` + `raw_bed_HR RMS SD/SD NN.csv` (`hrv_rmssd_ms`, `hrv_sdnn_ms`) into daily `heart` records (`source = 'withings_daily'`).
    *   **Sleep & Overnight Physiology (`sleep`)**: Maps `sleep.csv` case-insensitively across lowercase and capitalized Health Mate headers, deduplicating simultaneous multi-device recordings while preserving separate naps. Attaches minute-level hypnogram stages from `raw_bed_sleep-state.csv` and `raw_tracker_sleep-state.csv` (`sleep_stages`), overnight respiratory rate from `raw_bed_respiratory-rate.csv` / `raw_import_Respiratory rate.csv` (`respiratory_rate_bpm`), nightly Apnea-Hypopnea Index from `raw_bed_Apnea Hypopnea Index.csv` / `raw_apnea_Apnea Hypopnea Index.csv` (`apnea_hypopnea_index`, filtering negative artifact sentinels), overnight `spo2_percent` and `hrv_rmssd_ms`, and downsampled overnight heart-rate curves (`hr_series`) + snoring intervals (`snoring_runs`) from `raw_bed_hr.csv` and `raw_bed_snoring.csv`.
    *   **Weight & Body Scan Composition (`weight`)**: Maps `weight.csv` (`weight_kg`, converting `Weight (lb)` when needed, plus nullable `fat_mass_kg`, `bone_mass_kg`, `muscle_mass_kg`, `hydration_kg`) and merges timestamp-aligned `other.csv` Body Scan metrics (`visceral_fat_index`, `bmr_kcal` parsing thousands commas, `metabolic_age_years`, `fat_free_mass_kg`, `extracellular_water_kg`, `intracellular_water_kg`, `nerve_health_score`, and dedicated per-segment `fat_mass_*_kg`, `muscle_mass_*_kg`, and `fat_free_mass_*_kg` columns for `torso`, `left_arm`, `right_arm`, `left_leg`, and `right_leg`).
    *   **Activities, VO2 Max & Daily Totals (`activities`, `steps`)**: Maps `activities.csv` workouts (preferring satellite `GPS.distance` when recorded) and attaches matching `other.csv` `VO2MAX` (`vo2_max`) and `Training load` (`training_load`). Maps daily aggregates from `aggregates_steps.csv` (`count`), `aggregates_distance.csv` (`distance_meters`), `aggregates_calories_earned.csv` (`calories_kcal`), `aggregates_calories_passive.csv` (`passive_calories_kcal`), and `aggregates_elevation.csv` (`elevation_meters`) onto `steps` keyed by calendar `date` (`YYYY-MM-DD`), omitting unmeasured `0` placeholder days so unworn periods remain `NULL`.
    *   **Height & Core / Body Temperature (`height`, `body_temperature`)**: Maps `height.csv` (`height_m`), discrete thermometer readings from `body_temperature.csv` (`temperature_c`, converting `°F` when needed) + `note.csv` symptom/medicine annotations, and daily continuous temperature summaries (`temperature_c`, `temperature_min_c`, `temperature_max_c`) from `raw_core_body_temperature_Core body temperature.csv` and `raw_hr_skin temperature.csv`.
    *   `Comments` / `Notes` columns are preserved in `note`.

### Cronometer
*   **File Type**: CSV
*   **Detection**: Checks for `Date`, `Energy (kcal)`, and `Completed` (Daily Summary) or `Day`, `Time`, `Group`, and `Food Name` (Servings).
*   **Data Processed**:
    *   **Daily Summary**: Maps to `nutrition_daily` keyed by calendar `date` (`YYYY-MM-DD`, parsing `Completed` case-insensitively).
    *   **Servings**: Maps to `nutrition_servings` keyed by `timestamp` + `food_name`.
    *   Converts `Vitamin D (IU)` to `vitamin_d_ug` (`1 IU = 0.025 µg`, or reads `Vitamin D (µg)` directly), preserves `Note` / `Comments` in `note`, and stores any additional unmapped nutrient columns in `extra_nutrients_json`.
    *   Both absent columns and blank (`''`) nutrient cells remain `NULL` rather than fabricating `0`s (while explicit `0` cells stay `0`).

## Music & Audio

### Spotify
*   **File Type**: JSON (Extended Streaming History `Streaming_History_*.json` or standard 1-year GDPR account export `StreamingHistory_music_*.json` / `StreamingHistory_podcast_*.json`)
*   **Detection**: Checks for Extended History keys (`ms_played` + `spotify_track_uri` / `spotify_episode_uri` / `audiobook_uri` / `master_metadata_track_name` / `episode_name`) or standard export keys (`endTime` + `msPlayed` + `trackName` / `episodeName` / `podcastName`).
*   **Data Processed**:
    *   Imports positive-duration plays into `music` with `content_type` set to `'track'`, `'podcast'`, or `'audiobook'` and URI stored in `media_uri`, collapsing duplicate/overlapping Spotify Connect telemetry reports and coalescing consecutive paused/resumed or device-handoff fragments of an unfinished play (within 30 minutes) into a single listen while preserving genuine repeat plays.
    *   Podcast episodes leave `album_name` as `NULL` (with show name in `artist_name`), and sub-5-second scrubbed skips are excluded from Top Artists/Albums/Tracks/Podcasts play counts while still contributing to total listening time.

## Social

### Twitter / X
*   **File Type**: JavaScript (`tweets.js`, `tweets-part*.js`, `note-tweet.js` starting with `window.YTD.`) or JSON
*   **Detection**: Items holding `full_text` + `created_at` or `noteTweet.core.text` + `noteTweet.createdAt`.
*   **Data Processed**: Imports into `posts` (`timestamp`, `text`, `post_id`, `likes`, `reposts`, `reply_to`, `lang`), expanding shortened `t.co` links from `entities.urls` / `media` / `noteTweet.core.urls` into their full destination URLs, automatically resolving any remaining `t.co` links over HTTP during `life.js` CLI imports (pass `--no-resolve-links` to skip network lookups), and unescaping HTML entities (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&#39;`).

## Calendar

### Google Calendar (iCalendar)
*   **File Type**: ICS (`.ics` / `BEGIN:VCALENDAR`)
*   **Detection**: `VEVENT` entries holding `DTSTART` alongside `SUMMARY`, `UID`, `DTEND`, or `DURATION`.
*   **Data Processed**:
    *   Imports each `VEVENT` into `calendar_events`, resolving historical IANA `TZID` wall-clock timestamps across DST transitions via `Intl.DateTimeFormat` (falling back to calendar-level `X-WR-TIMEZONE` / `VTIMEZONE` `TZID` for floating `DATE-TIME` events), computing `end_timestamp` from `DURATION` when `DTEND` is omitted, titling untitled blocks `(Busy)`, and storing `uid`, `recurrence_id`, `rrule`, `exdates_json`, and `tzid`.
    *   Recurring `DAILY`, `WEEKLY`, `MONTHLY`, and `YEARLY` `RRULE`s (including positive and negative ordinal `BYDAY` rules such as `2TU`, `-1FR`, and `BYMONTH=11;BYDAY=4TH`) expand dynamically across any queried date range while suppressing excluded and overridden occurrences.

## Location

### Google Timeline
*   **File Type**: JSON, `.zip`, or `.tar.gz` / `.tgz` (on-device `Timeline.json` with `semanticSegments` / `rawSignals` / `userLocationProfile`, post-migration Takeout `Timeline Edits.json` with `timelineEdits`, and legacy Takeout `Semantic Location History/*.json` with `timelineObjects` or `< 100 MB` `Records.json` with `locations`)
*   **Data Processed**:
    *   **Path, activity, parking & raw GPS points (`location`)**: Imported into `location` (`timestamp`, `lat`, `lng`, `altitude_meters`, `accuracy_meters`, `speed_meters_per_second`, `activity_type`), matching separate 2-hour `timelinePath` buckets and `rawSignals` fixes (`accuracyMm`, `altitudeMeters`, `speedMetersPerSecond`) against overlapping `activity` segments, interpolating legacy `waypointPath` / `transitStops` routes when `simplifiedRawPath` is absent, and recording `parking` / `parkingEvent` coordinates (`activity_type = 'PARKING'`).
    *   **Visits (`visits`)**: Imported into `visits` (`timestamp`, `end_timestamp`, `lat`, `lng`, `place_id`, `name`, `address`, `semantic_type`), including nested `childVisits`, `userLocationProfile.frequentPlaces` labels (`TYPE_HOME`, `TYPE_WORK`), coordinate fallbacks (`centerLatE7`, `checkin`, `otherCandidateLocations`) for confirmed legacy visits lacking `location.latitudeE7`, and user `timelineMemory.note` annotations. Cross-export whole-second matching merges sub-second legacy Takeout visits with second-truncated on-device `Timeline.json` visits without duplicating stays, while propagating `name` and `address` across matching `place_id`s.
    *   **Travel & transit segments (`travels`)**: Imported into `travels` (`timestamp`, `end_timestamp`, `activity_type`, `distance_meters`, `start_lat`, `start_lng`, `end_lat`, `end_lng`, `transit_line`, `from_stop`, `to_stop`), resolving legacy `activities[]` / `waypointPath.travelMode` fallbacks, capturing public transit line and departure/arrival stop names from `transitPath`, and deduplicating overlapping exports across millisecond vs. whole-second timestamps.

## Water

### Flume
*   **File Type**: CSV
*   **Detection**: Checks case-insensitively for `datetime` / `date_time` alongside `liters`, `gallons`, `water_usage_l`, or `water_usage_gal`.
*   **Data Processed**: Imports into `water_daily` keyed by `(date, location, source)` (`YYYY-MM-DD`) and `usage_liters` (converting US gallons via `1 gal = 3.785411784 L`, summing intraday hourly/minute buckets per calendar date, and prompting for `location` or using `--location` when no location column is present).
