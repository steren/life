---
name: adding-a-new-data-type
description: Step-by-step instructions for adding support for a new data source and importer to Life.
---

# Adding a New Data Source

This guide walks through adding a new data source (provider export format and importer) to Life.

Before starting, review [CONTRIBUTING.md](../../../CONTRIBUTING.md) for general development guidance (cross-runtime portability, SQLite schema and naming rules, date/currency parsing helpers, theme tokens, XSS/CSP rules, and testing).

## Steps

### 1. Document the Data Source
*   **[docs/retrieve-data.md](../../../docs/retrieve-data.md)**: Add step-by-step instructions for users and agents to export/download raw data from the provider, and add a row to the Quick Reference table.
*   **[docs/importers.md](../../../docs/importers.md)**: Document the file format, auto-detection criteria, and mapped columns.
*   **[docs/schema.md](../../../docs/schema.md)** *(if adding a table or columns)*: Document every new table or column (`| \`col_name\` | TYPE | Description |`). `test/schema-doc.test.js` verifies 1:1 parity with `src/db.js`.

### 2. Add Sanitized Sample Data
*   **Directory**: [data-samples/](../../../data-samples/)
*   Place a representative, sanitized sample export (**covering the year 2025**, with zero personal/sensitive information) in the matching category folder (e.g., `data-samples/health/<provider>/`).

### 3. Update Database Schema & Custom CSV Mapper (If Needed)
If existing tables in [docs/schema.md](../../../docs/schema.md) do not cover the new data source:
1.  **[src/db.js](../../../src/db.js)** (`createSchema()`): Add the `CREATE TABLE IF NOT EXISTS ...` definition to `schemas` and add a timestamp/date index plus a `(key, IFNULL(source, ''))` `UNIQUE` index to `indexes`, following the database conventions in [CONTRIBUTING.md](../../../CONTRIBUTING.md).
    *   **Never add `extra_json` or catch-all JSON columns**: Do not add `extra_json` (or JSON blob columns) to stash unmapped provider fields or structured sub-metrics (e.g., per-body-part measurements). Model every metric worth capturing as its own typed SQLite column with explicit units in the column name, and ignore unmapped or redundant provider fields.
2.  **[src/utils/custom-csv-mapper.js](../../../src/utils/custom-csv-mapper.js)**: Add any new SQLite table or column to `CUSTOM_CSV_TABLES` so `life.js import --table` and the Custom CSV Mapper support it (`test/custom-csv-mapper.test.js` enforces full schema column coverage).

### 4. Implement the Importer & Unit Tests
*   **Directory**: Under [src/importers/](../../../src/importers/) in the matching category subfolder (e.g., `src/importers/health/my-device.js`), extending `BaseImporter` ([src/importers/base-importer.js](../../../src/importers/base-importer.js)).
*   **Methods**:
    *   `static get source()`: Return a lowercase provider slug (e.g., `'my_device'`).
    *   `static detect(rows, context)`: Return `true` only when headers or payload structure match this format. Optionally override `static detectConfidence(rows, context)` (`0..100`, default `50` when `detect` is true) so specific multi-column formats outrank generic shapes.
    *   `static mapRow(row)` (and/or `static extractItems(rawData)` for nested JSON): Return `{ table: 'target_table', data: { ... } }` (or an array of `{ table, data }` items) or `null` for invalid rows, using the shared date and currency helpers documented in [CONTRIBUTING.md](../../../CONTRIBUTING.md). Map only dedicated typed schema columns — never pack leftover or sub-metric fields into `extra_json`.
    *   `static postProcess(itemsByTable)` *(optional)*: Cross-row aggregation before DB commit.
*   **Unit Test**: Create `<importer>.test.js` next to the importer using `node:test` and `node:assert`, testing `detect`, `mapRow`, edge cases, and malformed dates/values.

### 5. Register the Data Source
Wire the new importer across the app and CLI:
1.  **Data Importer Service** ([src/services/data-importer.js](../../../src/services/data-importer.js)):
    *   Import and add the class to `static importers = [...]` (and add any shorthand aliases in `resolveProvider`).
    *   If you added a new table, register it in `DAILY_UNIQUE_TABLES`, `INSTANT_UNIQUE_TABLES` (updating `buildUniqueKey` / `findExistingBatch` if composite), or `COMPLEX_KEY_TABLES` (updating `buildKey`, `findExistingAll`, and `isStrictUniqueComplexRow`), and add its `insert(table, data)` (including `import_batch_id`) and `update(table, id, data, options)` branches (preserving existing non-empty `note` when `!options.demo` and keeping the original `import_batch_id` on update).
2.  **Import UI & Supported Sources** ([src/views/import-view.js](../../../src/views/import-view.js) & [src/utils/supported-sources.js](../../../src/utils/supported-sources.js)):
    *   Add `{ value: 'my_device', label: 'My Device' }` to `providers` and add display-name entries to `PROVIDER_LABELS` in `src/views/import-view.js`.
    *   Add the source summary to `SUPPORTED_SOURCE_GROUPS` in `src/utils/supported-sources.js`.
3.  **CLI & README** ([life.js](../../../life.js) & [README.md](../../../README.md)):
    *   Add the new provider slug to the `--provider` option list in `life.js` and `README.md`.
4.  **Service Worker Precache** ([sw.js](../../../sw.js)):
    *   Add the new importer `.js` file path to `PRECACHE_URLS` in `sw.js`.
5.  **Views & Timeline** *(only if introducing a new table not yet shown in the UI)*:
    *   Add query helpers in [src/services/data-repository.js](../../../src/services/data-repository.js) and views/charts under [src/views/](../../../src/views/).
    *   Register `{ table: 'your_table' }` in `TIMELINE_SOURCES` and map rows in `fetchEvents(chunkDays)` in [src/views/timeline-view.js](../../../src/views/timeline-view.js), then render the event card in [src/components/timeline-day.js](../../../src/components/timeline-day.js).

### 6. Rebuild Demo DB & Verify
Regenerate `demo.sqlite` from `data-samples/` and run the test suite across timezones (see [CONTRIBUTING.md](../../../CONTRIBUTING.md)):
```bash
node create-demo-db/index.js
node life.js verify demo.sqlite
node --test
TZ=UTC node --test
TZ=Asia/Tokyo node --test
```
