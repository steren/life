# Database Schema

This document outlines the expected database schema for the Life Dashboard application. Both the browser UI and the `life.js` CLI use the exact same vendored WebAssembly SQLite engine (`vendor/sql-wasm.wasm`). For database design and column naming conventions, see [CONTRIBUTING.md](../CONTRIBUTING.md).

## Location (Map)

### `location`
Stores GPS path points, raw fixes, and parked-vehicle coordinates.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `timestamp` | INTEGER | Timestamp (Unix ms) |
| `lat` | REAL | Latitude |
| `lng` | REAL | Longitude |
| `altitude_meters` | REAL | Altitude (meters) |
| `accuracy_meters` | REAL | Horizontal accuracy (meters) |
| `speed_meters_per_second` | REAL | Ground speed (m/s) |
| `activity_type` | TEXT | Travel/activity mode when part of a movement segment (or `PARKING`) |
| `import_batch_id` | INTEGER | Foreign key linking to `import_batches.id` |
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |

### `visits`
Stores semantic place visits (including nested child visits) with start/end dwell intervals so multi-day stays remain visible across every day of the visit.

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

### `travels`
Stores movement and transit journeys between places (flights, train/subway/bus rides, drives, cycling, walks) with start/end intervals, route distance, origin/destination coordinates, and transit line/stop metadata.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `timestamp` | INTEGER | Segment start time (Unix ms) |
| `end_timestamp` | INTEGER | Segment end time (Unix ms) |
| `activity_type` | TEXT | Travel mode (e.g. `FLYING`, `IN_TRAIN`, `IN_SUBWAY`, `IN_PASSENGER_VEHICLE`, `CYCLING`, `WALKING`) |
| `distance_meters` | REAL | Segment distance (meters) |
| `start_lat` | REAL | Origin latitude |
| `start_lng` | REAL | Origin longitude |
| `end_lat` | REAL | Destination latitude |
| `end_lng` | REAL | Destination longitude |
| `transit_line` | TEXT | Public transit line name when applicable (e.g. `"T"`) |
| `from_stop` | TEXT | Departure transit stop name |
| `to_stop` | TEXT | Arrival transit stop name |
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
| `fat_mass_torso_kg` | REAL | Torso fat mass (kg) |
| `fat_mass_left_arm_kg` | REAL | Left arm fat mass (kg) |
| `fat_mass_right_arm_kg` | REAL | Right arm fat mass (kg) |
| `fat_mass_left_leg_kg` | REAL | Left leg fat mass (kg) |
| `fat_mass_right_leg_kg` | REAL | Right leg fat mass (kg) |
| `muscle_mass_torso_kg` | REAL | Torso muscle mass (kg) |
| `muscle_mass_left_arm_kg` | REAL | Left arm muscle mass (kg) |
| `muscle_mass_right_arm_kg` | REAL | Right arm muscle mass (kg) |
| `muscle_mass_left_leg_kg` | REAL | Left leg muscle mass (kg) |
| `muscle_mass_right_leg_kg` | REAL | Right leg muscle mass (kg) |
| `fat_free_mass_torso_kg` | REAL | Torso fat-free mass (kg) |
| `fat_free_mass_left_arm_kg` | REAL | Left arm fat-free mass (kg) |
| `fat_free_mass_right_arm_kg` | REAL | Right arm fat-free mass (kg) |
| `fat_free_mass_left_leg_kg` | REAL | Left leg fat-free mass (kg) |
| `fat_free_mass_right_leg_kg` | REAL | Right leg fat-free mass (kg) |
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
| `sleep_stages` | TEXT | Hypnogram sleep stage intervals (`[[offset_s, duration_s, stage], ...]`) |
| `hr_series` | TEXT | Downsampled overnight heart-rate series (`[[offset_s, bpm], ...]`) |
| `snoring_runs` | TEXT | Overnight snoring intervals (`[[offset_s, duration_s], ...]`) |
| `import_batch_id` | INTEGER | Foreign key linking to `import_batches.id` |
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |

### `steps`
Stores daily step count aggregates keyed by calendar date.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `date` | TEXT | Calendar date (`YYYY-MM-DD`) |
| `count` | INTEGER | Total steps for the day (`NULL` when untracked) |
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
| `import_batch_id` | INTEGER | Foreign key linking to `import_batches.id` |
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |

### `heart`
Stores heart and cardiovascular measurements: blood pressure, heart rate, HRV, SpO2, pulse wave velocity, and ECG recordings/intervals. Heart-rate-only and ECG measurements have `NULL` systolic/diastolic values.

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
| `ecg_afib_code` | INTEGER | Provider ECG rhythm / AFib classification code |
| `ecg_leads` | TEXT | ECG lead configuration (e.g. `"Lead DI"`, `"Lead DII, Lead DIII"`) |
| `ecg_frequency_hz` | REAL | ECG sampling frequency (Hz) |
| `ecg_duration_seconds` | REAL | ECG recording duration (seconds) |
| `ecg_wear_position` | TEXT | Device wear position during ECG (e.g. `"left_wrist"`) |
| `ecg_pr_ms` | REAL | ECG PR interval duration (ms) |
| `ecg_qrs_ms` | REAL | ECG QRS complex duration (ms) |
| `ecg_qt_ms` | REAL | ECG QT interval duration (ms) |
| `ecg_qtc_ms` | REAL | ECG corrected QT (QTc) interval duration (ms) |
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

### `balances`
Stores historical account balance snapshots for net-worth and balance-over-time tracking.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `timestamp` | INTEGER | Snapshot timestamp (Unix ms) |
| `account` | TEXT | Account name or identifier (e.g. `"SFCU ******3444"`, `"401k"`) |
| `balance_cents` | INTEGER | Balance in integer minor units for `currency` |
| `currency` | TEXT | ISO 4217 currency code (e.g. `"USD"`, `"EUR"`, `"JPY"`) |
| `import_batch_id` | INTEGER | Foreign key linking to `import_batches.id` |
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |

### `transactions`
Stores financial transactions in integer minor units.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `timestamp` | INTEGER | Date of transaction (Unix ms) |
| `account` | TEXT | Account name or identifier (e.g. `"SFCU ******3444"`, `"American Express (-21004)"`) |
| `amount_cents` | INTEGER | Signed transaction amount in integer minor units for `currency` |
| `currency` | TEXT | ISO 4217 currency code (e.g. `"USD"`, `"EUR"`, `"JPY"`) |
| `description` | TEXT | Description/Payee |
| `category` | TEXT | Transaction category |
| `status` | TEXT | Transaction status (e.g. `"Posted"`, `"Pending"`) |
| `transaction_id` | TEXT | External bank transaction or check identifier |
| `import_batch_id` | INTEGER | Foreign key linking to `import_batches.id` |
| `source` | TEXT | Source of the data |
| `note` | TEXT | User-attached note |

### `orders`
Stores itemized retail and digital purchase order line items in integer minor units.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary Key |
| `timestamp` | INTEGER | Order date/time (Unix ms) |
| `ship_timestamp` | INTEGER | Shipment or fulfillment date/time (Unix ms) |
| `order_id` | TEXT | Order identifier (e.g. `"114-8659580-2492260"`) |
| `item_id` | TEXT | Line-item identifier when available (e.g. digital order item ID) |
| `product_name` | TEXT | Product or item title |
| `asin` | TEXT | Product catalog identifier (e.g. Amazon ASIN) |
| `category` | TEXT | Department or item category (e.g. `"Grocery"`, `"Electronics"`, `"Subscription"`) |
| `quantity` | INTEGER | Quantity ordered |
| `unit_price_cents` | INTEGER | Per-unit pre-tax price in integer minor units for `currency` |
| `tax_cents` | INTEGER | Line-item tax in integer minor units for `currency` |
| `shipping_cents` | INTEGER | Line-item shipping charge in integer minor units for `currency` |
| `discount_cents` | INTEGER | Line-item discount in signed integer minor units for `currency` |
| `total_amount_cents` | INTEGER | Total net amount charged for this item in integer minor units for `currency` |
| `currency` | TEXT | ISO 4217 currency code (e.g. `"USD"`, `"EUR"`) |
| `website` | TEXT | Storefront or marketplace (e.g. `"Amazon.com"`, `"wholefoods.com"`, `"Audible.com"`) |
| `condition` | TEXT | Item condition (e.g. `"New"`, `"Used"`) |
| `order_type` | TEXT | `'retail'` or `'digital'` |
| `status` | TEXT | Order status (e.g. `"Closed"`, `"Authorized"`) |
| `import_batch_id` | INTEGER | Foreign key linking to `import_batches.id` |
| `source` | TEXT | Source of the data (e.g. `'amazon'`) |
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
