---
name: adding-a-new-data-type
description: Instructions and guidelines for adding support for a new data type or visualization to the Life Dashboard.
---

# Adding a New Data Type

This guide outlines the end-to-end process and long-term robustness requirements for adding a new data source, table, or visualization to the Life Dashboard.

## Core Robustness & Portability Rules

1.  **Zero Node/DOM Lock-In in Shared Code**: Importers and utilities under `src/importers/`, `src/services/`, and `src/utils/` (except `cli-host.js`) execute in **three** environments: the browser main thread, the Import Web Worker (`src/workers/import-worker.js`), and the `life.js` CLI (Node.js, Deno, Bun via WebAssembly SQLite). Never import `node:*` modules, Node `Buffer`, or DOM globals (`window`, `document`) inside importers or shared services.
2.  **Instants vs. Calendar Dates**:
    *   **Point-in-time events & intervals** use `timestamp INTEGER` (Unix milliseconds, plus optional `start_timestamp` / `end_timestamp` and `tz_offset_minutes INTEGER` or `tzid TEXT` when recorded wall-clock time matters across travel/relocation).
    *   **Whole-day aggregates** (like `steps`, `nutrition_daily`, `gas_daily`, `water_daily`) MUST use `date TEXT CHECK(date IS NULL OR date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]')` (`'YYYY-MM-DD'`) extracted via `extractDateKey` (`src/utils/day-range.js`) so calendar days never shift across timezones.
3.  **Deterministic Parsing (No Raw `new Date(str)` or Float Money)**:
    *   Parse timestamps with `parseFlexibleTimestamp` (`src/utils/date-parser.js`) or IANA-aware `resolveZonedDateTime` (`src/utils/timezone.js`) — never `new Date(nonIsoString)`, which varies across browser engines.
    *   Store monetary values as exact integer minor units (`_cents INTEGER`) scaled by each row's ISO 4217 `currency` exponent (`10^2` for `USD`/`EUR`, `10^0` for `JPY`, `10^3` for `KWD`), parsed via `parseMinorUnits(val, currency)` and formatted via `minorUnitsToMajor(cents, currency)` (`src/utils/currency.js`).
4.  **Denormalized Schema, Units, Provenance & SQLite Conventions**:
    *   **Denormalized, Self-Contained Tables (No Cross-Table References)**: Data tables are flat and self-contained with **no foreign-key references to other data tables**—store human-readable identifiers directly on each row (e.g. `account TEXT` on `transactions` and `balances`, `location TEXT` on energy/water tables) rather than creating separate lookup tables with surrogate `_id` columns. This keeps every table readable on its own in the Data Explorer and portable across CSV/JSONL exports.
    *   **SQLite Headers & Foreign Keys**: Every database stamps `PRAGMA application_id = 0x4C494645` (`'LIFE'`) and `PRAGMA user_version = 1` (opening newer `user_version` files in read-only mode so older clients never corrupt newer files), and enforces `PRAGMA foreign_keys = ON`.
    *   Include units in all measurement column names (`distance_meters`, `duration_minutes`, `energy_kwh`, `temperature_c`, `amount_cents`, `cost_usd`, `vitamin_d_ug`).
    *   Every data table MUST end with:
        *   `import_batch_id INTEGER REFERENCES import_batches(id) ON DELETE SET NULL` (only `import_batch_id` uses a foreign key, backed by partial `WHERE import_batch_id IS NOT NULL` indexes for fast batch rollbacks)
        *   `source TEXT`
        *   `note TEXT`
    *   Include `extra_json TEXT` (or `extra_nutrients_json TEXT`) on sensor/rich-export tables so unmapped provider fields survive future re-exports without schema churn.
5.  **Theme Tokens, XSS Escaping & Strict CSP**:
    *   Never use hard-coded hex (`#...`) or `rgb()`/`hsl()` colors in `app.css` or `src/**/*.js` (enforced by `test/theme.test.js`). Use CSS custom properties defined in both `themes/cozy.css` and `themes/pixel.css`, and `ChartColors` / `getThemeColor` (`src/utils/style.js`) for charts.
    *   Always escape untrusted database/file strings interpolated into `innerHTML` using `escapeHtml` (`src/utils/html.js`), or assign via `textContent`.
    *   Never add inline `onclick="..."` handlers or inline `<script>` tags (`index.html` enforces a strict `Content-Security-Policy`).

---

## Steps

### 1. Update Documentation
*   **Files**: [docs/schema.md](docs/schema.md), [docs/importers.md](docs/importers.md), and [docs/retrieve-data.md](docs/retrieve-data.md)
*   **Action**:
    *   In `docs/schema.md`, document the new table or columns (`| \`col_name\` | TYPE | Description |`). `test/schema-doc.test.js` automatically verifies that every table and column in `src/db.js` matches `docs/schema.md`.
    *   In `docs/importers.md`, document the file format, detection criteria, and mapped columns.
    *   In `docs/retrieve-data.md`, document step-by-step instructions for agents and users to download/export the raw data from the provider.

### 2. Add Sanitized Sample Data
*   **Directory**: [data-samples/](data-samples/)
*   **Action**: Place a representative, sanitized sample file (**covering the year 2025**, with zero personal/sensitive information) in the appropriate category folder (e.g., `data-samples/health/`).

### 3. Define Database Schema & Constraints
*   **File**: [src/db.js](src/db.js) (`createSchema()`)
*   **Action**:
    1.  Add your `CREATE TABLE IF NOT EXISTS ...` statement to the `schemas` array (note: `create-demo-db/index.js` invokes `life.js`, which uses `src/db.js` directly — there is only one schema source of truth).
    2.  Add domain `CHECK(...)` constraints where appropriate (e.g. `lat >= -90 AND lat <= 90`, `duration_minutes >= 0`, valid `date GLOB`).
        *   **Important parser rule**: Keep `CHECK(...)` expressions **free of commas** (use `OR` chains rather than `IN ('a', 'b')`, and use inline column `REFERENCES parent(id)` rather than table-level `FOREIGN KEY(...)`) so `test/schema-doc.test.js` and `test/demo-db.test.js` split column definitions cleanly on commas.
    3.  Add a timestamp/date index and a `(key, IFNULL(source, ''))` `UNIQUE` index to the `indexes` array so multiple providers can coexist without overwriting each other. (`createSchema()` automatically creates the partial `idx_<table>_batch_id` index for `import_batch_id`).

### 4. Create the Importer & Unit Tests
*   **Directory**: Under [src/importers/](src/importers/) in the matching category subfolder (e.g., `src/importers/health/my-device.js`).
*   **Base Class**: Extend `BaseImporter` (`../base-importer.js`).
*   **Required Methods**:
    *   `static get source()`: Return a lowercase provider slug (e.g. `'my_device'`).
    *   `static detect(rows, context)` (or raw JSON/ICS object): Return `true` only when headers/structure match this format. Optionally override `static detectConfidence(rows, context)` (`0..100`, default `50` when `detect` is true) so specific multi-column formats outrank generic 2-column shapes.
    *   `static mapRow(row)` (and/or `static extractItems(rawData)` for nested JSON): Return `{ table: 'your_table', data: { ... } }` or `null` for invalid rows. Use `parseFlexibleTimestamp`, `extractDateKey`, or `parseMinorUnits`.
    *   `static postProcess(itemsByTable)` *(optional)*: Cross-row aggregation before DB commit.
*   **Unit Test**: Create `<importer>.test.js` next to the importer using `node:test` and `node:assert`, testing `detect`, `mapRow`, edge cases, and invalid dates.

### 5. Register the Importer & Precache Assets
Wire the new importer and any new browser modules in **four** places:
1.  **Data Importer Service** ([src/services/data-importer.js](src/services/data-importer.js)):
    *   Import and add your class to `static importers = [...]` (add any shorthand aliases in `resolveProvider`).
    *   Register your table in `DAILY_UNIQUE_TABLES`, `INSTANT_UNIQUE_TABLES` (updating `buildUniqueKey` / `findExistingBatch` if composite), or `COMPLEX_KEY_TABLES` (updating `buildKey`, `findExistingAll`, and `isStrictUniqueComplexRow`).
    *   Update `insert(table, data)` (including `import_batch_id`!) and `update(table, id, data, options)` (preserving existing non-empty `note` when `!options.demo`, and **not** overwriting the existing row's `import_batch_id` on update so batch rollback only removes rows originally introduced by that batch).
2.  **Import UI Dropdown** ([src/views/import-view.js](src/views/import-view.js)):
    *   Add `{ value: 'my_device', label: 'My Device' }` to the `providers` map.
3.  **CLI & Custom CSV Mapper** ([life.js](life.js), [src/utils/custom-csv-mapper.js](src/utils/custom-csv-mapper.js) & [README.md](README.md)):
    *   Add the new provider slug to the `--provider` option list in `life.js` and `README.md`.
    *   If adding a new SQLite table or column, add it to `CUSTOM_CSV_TABLES` in `src/utils/custom-csv-mapper.js` so `life.js import --table` and the Custom CSV Mapper support it (`test/custom-csv-mapper.test.js` enforces full schema column coverage).
4.  **Offline Service Worker Precache** ([sw.js](sw.js)):
    *   Add every new browser runtime `.js` file under `src/` to `PRECACHE_URLS` in `sw.js` (`test/lts-robustness.test.js` enforces 100% precache coverage of `src/`).

### 6. Visualize Data (Multi-Decade Safe)
*   **Repository Queries** ([src/services/data-repository.js](src/services/data-repository.js)):
    *   Push aggregations (`GROUP BY`, `COUNT`, `SUM`), pagination (`LIMIT` / `OFFSET`), and spatial stride sampling into SQLite rather than loading multi-year tables into JS arrays.
*   **Dashboard / Charts** ([src/views/](src/views/)):
    *   Extend `DataView` (`src/components/data-view/data-view.js`) and use `chart-card` (`src/components/chart-card/chart-card.js`), which automatically downsamples multi-year series (`hourly -> daily -> weekly -> monthly`).
*   **Timeline Integration**:
    *   In [src/views/timeline-view.js](src/views/timeline-view.js), add `{ table: 'your_table' }` to `TIMELINE_SOURCES` (so `getDaysWithData` includes it in virtualized 10-day chunks) and map rows inside `fetchEvents(chunkDays)` using `read('your_table')`.
    *   Render the event card (escaping all user/file text via `escapeHtml`) in [src/components/timeline-day.js](src/components/timeline-day.js).

### 7. Regenerate Demo DB & Verify Across Timezones
Run the full verification suite across negative, zero, and positive UTC offsets:
```bash
node create-demo-db/index.js
node life.js verify demo.sqlite
node --test
TZ=UTC node --test
TZ=Asia/Tokyo node --test
```
