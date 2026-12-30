# Database Schema

This document outlines the expected database schema for the Life Dashboard application. The application uses a SQLite database (via `sql.js` in the browser and `node:sqlite` in the CLI).

## Conventions

- **Instants vs. Calendar Days**: Point-in-time events and intervals store `timestamp` (and optional `end_timestamp` / `start_timestamp`) as Unix milliseconds (`INTEGER`). Whole-day aggregate tables (`steps`, `nutrition_daily`, `gas_daily`, `water_daily`) store `date` as an ISO calendar date string `'YYYY-MM-DD'` (`TEXT`) so daily records remain invariant across timezones.
- **Units in Column Names**: Numeric measurement and monetary columns include their unit in the column name (e.g., `distance_meters`, `calories_kcal`, `amount_cents`, `cost_usd`, `vitamin_d_ug`).
- **Provenance & Uniqueness**: Every table includes `source` (`TEXT`) and `note` (`TEXT`), with `UNIQUE` indexes scoped by `(key, source)` so imports from multiple providers never silently overwrite each other.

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
| `calories_kcal` | REAL | Calories burned (kcal) |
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
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |

### `body_temperature`
Stores body temperature measurements.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `timestamp` | INTEGER | Date/Time of measurement (Unix ms) |
| `temperature_c` | REAL | Temperature (°C) |
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |

### `height`
Stores height measurements.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `timestamp` | INTEGER | Date/Time of measurement (Unix ms) |
| `height_m` | REAL | Height (m) |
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
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |

## Calendar

### `calendar_events`
Stores calendar events (meetings, trips, appointments, and recurring rules).

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `timestamp` | INTEGER | Start of the event (Unix ms) |
| `end_timestamp` | INTEGER | End of the event (Unix ms) |
| `uid` | TEXT | iCalendar `UID` identifier |
| `title` | TEXT | Event title |
| `description` | TEXT | Event description |
| `location` | TEXT | Event location |
| `all_day` | INTEGER | 1 for all-day events, 0 for timed events |
| `status` | TEXT | Event status (e.g. `"CONFIRMED"`, `"CANCELLED"`) |
| `rrule` | TEXT | iCalendar `RRULE` recurrence specification |
| `tzid` | TEXT | Original timezone identifier (e.g. `"America/Los_Angeles"`) |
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
| `currency` | TEXT | ISO 4217 currency code (e.g. `"USD"`) |
| `balance_cents` | INTEGER | Latest balance in minor currency units (cents) |
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |

### `account_balances`
Stores historical account balance snapshots for net-worth and balance-over-time tracking.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `timestamp` | INTEGER | Snapshot timestamp (Unix ms) |
| `account_id` | INTEGER | Foreign Key linking to `accounts.id` |
| `balance_cents` | INTEGER | Balance in minor currency units (cents) |
| `currency` | TEXT | ISO 4217 currency code (e.g. `"USD"`) |
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |

### `transactions`
Stores financial transactions associated with accounts in integer minor units.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `timestamp` | INTEGER | Date of transaction (Unix ms) |
| `account_id` | INTEGER | Foreign Key linking to `accounts.id` |
| `amount_cents` | INTEGER | Signed transaction amount in minor currency units (cents) |
| `currency` | TEXT | ISO 4217 currency code (e.g. `"USD"`) |
| `description` | TEXT | Description/Payee |
| `category` | TEXT | Transaction category |
| `status` | TEXT | Transaction status (e.g. `"Posted"`, `"Pending"`) |
| `transaction_id` | TEXT | External bank transaction or check identifier |
| `balance_cents` | INTEGER | Running account balance after transaction (cents) |
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |

## Energy & Water

### `electricity_hourly`
Stores hourly electricity data: Grid Import/Export, Solar Production, Home Consumption, Vehicle Charging, Powerwall usage, and Grid Cost. Daily totals are aggregated directly from this table.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `timestamp` | INTEGER | Hourly timestamp (Unix ms) |
| `grid_import_kwh` | REAL | Electricity imported from grid (kWh) |
| `grid_export_kwh` | REAL | Electricity exported to grid (kWh) |
| `solar_kwh` | REAL | Solar energy produced (kWh) |
| `home_consumption_kwh` | REAL | Energy consumed by home (kWh) |
| `vehicle_kwh` | REAL | Energy used for vehicle charging (kWh) |
| `battery_kwh` | REAL | Energy from Powerwall (kWh) |
| `cost_usd` | REAL | Cost of grid interaction (USD) |
| `source` | TEXT | Source(s) of the data (e.g. `'pge'`, `'tesla'`, `'pge,tesla'`) |
| `note` | TEXT | User-attached note |

### `gas_daily`
Stores daily natural gas usage keyed by calendar date.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `date` | TEXT | Calendar date (`YYYY-MM-DD`) |
| `usage_therms` | REAL | Gas usage (therms) |
| `cost_usd` | REAL | Daily cost (USD) |
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |

### `water_daily`
Stores daily water usage keyed by calendar date.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `date` | TEXT | Calendar date (`YYYY-MM-DD`) |
| `usage_liters` | REAL | Water usage (liters) |
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |
