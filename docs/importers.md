# Data Importers

The application supports importing data from various CSV, JSON, ICS, and JS archive sources. Below is a list of supported importers and their details.

**Note**: All importers automatically populate the `source` column in the database with a unique identifier (e.g., `pge`, `tesla`, `withings`) to track data provenance, and database `UNIQUE` indexes scope records by `(key, source)` (or merge complementary hourly meter fields on `electricity_hourly` with combined provenance such as `pge,tesla`). Existing user-entered `note` annotations are preserved across re-imports.

## Energy

### PG&E (Pacific Gas and Electric)
*   **File Type**: CSV
*   **Detection**: Checks for columns `TYPE` and `START TIME` (or `Electric usage`).
*   **Data Processed**:
    *   **Electric usage**: Imports into `electricity_hourly` table. Maps `IMPORT (kWh)` to `grid_import_kwh`, `EXPORT (kWh)` to `grid_export_kwh`, and `COST` to `cost_usd`. Daily grid totals and costs are aggregated directly from `electricity_hourly`.
    *   **Natural gas usage**: Imports into `gas_daily` table keyed by `date` (`YYYY-MM-DD`). Maps `USAGE (therms)` / `Usage` to `usage_therms` and `COST` / `Cost` to `cost_usd`.

### Tesla
*   **File Type**: CSV (Tesla App Export)
*   **Detection**: Checks for `Solar Energy` related columns.
*   **Data Processed**:
    *   Imports into `electricity_hourly` table (merging cleanly with PG&E cost data for the same hour while recording combined `source`).
    *   `Solar Energy (kWh)` -> `solar_kwh`
    *   `Home (kWh)` -> `home_consumption_kwh`
    *   `Vehicle (kWh)` -> `vehicle_kwh`
    *   `From Grid (kWh)` -> `grid_import_kwh`
    *   `To Grid (kWh)` -> `grid_export_kwh`
    *   `From Powerwall (kWh)` -> `battery_kwh`

## Finance

### SFCU (Stanford Federal Credit Union)
*   **File Type**: CSV
*   **Detection**: Checks for columns `Account Number`, `Post Date`, and `Description`.
*   **Data Processed**:
    *   Resolves or creates the matching account in `accounts` by `(account_number, source)` (e.g. `"******3444"`) and updates `balance_cents` (`currency = 'USD'`).
    *   Records daily closing balance snapshots into `account_balances` (`timestamp`, `account_id`, `balance_cents`, `currency`).
    *   Imports transactions into `transactions`: maps `Post Date` to `timestamp`, `Description` to `description`, `Debit`/`Credit` to signed integer `amount_cents`, `Balance` to `balance_cents`, `Status` to `status`, and `Check` (when present) to `transaction_id`.
    *   Identical transactions on the same day within the same account are preserved and matched positionally on re-import.

## Health

### Withings
*   **File Type**: CSV (various exports)
*   **Detection**: Checks for specific columns like `Activity type`, `Weight (kg)`, `light (s)`, etc.
*   **Data Processed**:
    *   **Activities**: Maps all records from `activities.csv` to `activities` (`calories_kcal`, `distance_meters`, `steps`, `elevation_meters`, `hr_average_bpm`).
    *   **Steps**: Maps daily aggregates from `aggregates_steps.csv` to `steps` keyed by calendar `date` (`YYYY-MM-DD`).
    *   **Weight**: Maps to `weight` (`weight_kg`, `fat_mass_kg`, `bone_mass_kg`, `muscle_mass_kg`, `hydration_kg`).
    *   **Sleep**: Maps to `sleep` (duration, stages, `average_heart_rate_bpm`, `heart_rate_min_bpm`, `heart_rate_max_bpm`, snoring). Manually logged sleep without stage breakdown falls back to the `from`/`to` interval.
    *   **Blood Pressure / Heart Rate**: Maps to `heart` (`systolic_mmhg`, `diastolic_mmhg`, `heart_rate_bpm`). Heart-rate-only rows keep `NULL` blood pressure values.
    *   **Height & Temperature**: Maps to `height` (`height_m`) and `body_temperature` (`temperature_c`).
    *   `Comments` columns are preserved in `note`.

### Cronometer
*   **File Type**: CSV
*   **Detection**: Checks for `Energy (kcal)` and `Completed` (Daily Summary) or `Food Name` (Servings).
*   **Data Processed**:
    *   **Daily Summary**: Maps to `nutrition_daily` keyed by calendar `date` (`YYYY-MM-DD`).
    *   **Servings**: Maps to `nutrition_servings` keyed by `timestamp` + `food_name`.
    *   Converts `Vitamin D (IU)` to `vitamin_d_ug` (`1 IU = 0.025 µg`, or reads `Vitamin D (µg)` directly) and stores any additional unmapped nutrient columns in `extra_nutrients_json`.
    *   Nutrient columns absent from an export remain `NULL` rather than `0`.

### Dive Log
*   **File Type**: CSV (scuba diving log exports)
*   **Detection**: Checks for columns `Spot`, `Depth (m)`, and `Time (min)`.
*   **Data Processed**:
    *   Imports into `dives`. Parses `Date` (`DD/MM/YYYY`) into `timestamp`, maps `Spot`, `City`, `Region`, `Country`, explicit `Latitude`/`Longitude` (falling back to built-in dive site coordinate lookup so `lat` and `lng` are stored in the DB), `max_depth_meters`, `duration_minutes`, `bottom_temp_c` (`Température fond`), and `surface_temp_c` (`Température surface`).

## Music & Audio

### Spotify
*   **File Type**: JSON (Streaming History)
*   **Detection**: Checks for `spotify_track_uri` and `master_metadata_track_name`.
*   **Data Processed**:
    *   Imports into `music` with `content_type` set to `'track'`, `'podcast'`, or `'audiobook'` and URI stored in `media_uri`.
    *   Podcast episodes leave `album_name` as `NULL` (with show name in `artist_name`), keeping music album rankings clean while preserving podcast and audiobook listening history.

## Social

### Twitter / X
*   **File Type**: JavaScript (`tweets.js` starting with `window.YTD.`)
*   **Detection**: Events holding `full_text` and `created_at`.
*   **Data Processed**: Imports into `posts` (`timestamp`, `text`, `post_id`, `likes`, `reposts`, `reply_to`, `lang`), uniquely indexed by `(post_id, source)`.

## Calendar

### Google Calendar
*   **File Type**: ICS (iCalendar export)
*   **Detection**: `.ics` files (or `BEGIN:VCALENDAR`) whose events hold `DTSTART` and `SUMMARY`.
*   **Data Processed**:
    *   Imports each `VEVENT` into `calendar_events`, preserving `uid`, `rrule`, and `tzid` alongside `timestamp`, `end_timestamp`, `title`, `description`, `location`, `all_day`, and `status`.
    *   Events with a `UID` match by `(uid, timestamp, source)` so renamed or rescheduled single-UID events update cleanly, and recurring `RRULE` events expand dynamically across any queried date range.

## Location

### Google Timeline
*   **File Type**: JSON (`semanticSegments` or legacy `timelineObjects`)
*   **Data Processed**:
    *   **Path & activity points**: Imported into `location` (`timestamp`, `lat`, `lng`, `altitude_meters`, `accuracy_meters`, `activity_type`).
    *   **Place visits**: Imported into `place_visits` (`timestamp`, `end_timestamp`, `lat`, `lng`, `place_id`, `name`, `address`, `semantic_type`) so multi-day stays remain visible across every day of the visit.

## Water

### Flume
*   **File Type**: CSV
*   **Detection**: Checks for columns `datetime` and `liters`.
*   **Data Processed**: Imports into `water_daily` keyed by calendar `date` (`YYYY-MM-DD`) and `usage_liters`.
