# Contributing to Life

This guide covers architecture, coding conventions, database design, and verification for developing Life.

For step-by-step instructions on adding a new provider export format or importer, see [.agents/skills/adding-a-new-data-type/SKILL.md](.agents/skills/adding-a-new-data-type/SKILL.md).

## Running Locally & Testing

Serve the web UI locally with any static HTTP server (no build step):

```bash
npx -y serve -p 8000
# or
python -m http.server 8000
```

Run the test suite with Node.js (`>=20`):

```bash
node --test
```

When modifying importers, date/timezone logic, sample data, or schema definitions, rebuild the demo database and run the full verification suite across negative, zero, and positive UTC offsets:

```bash
node create-demo-db/index.js
node life.js verify demo.sqlite
node --test
TZ=UTC node --test
TZ=Asia/Tokyo node --test
```

## Technology Stack & Portability

*   **Vanilla JavaScript Only**: Do not use TypeScript. Use modern JavaScript (ESM imports, `async`/`await`, `fetch`).
*   **No Frameworks**: No Angular, React, Next.js, or other JS frameworks.
*   **Web Standards**: Build on standard Web APIs (`WebAssembly`, `Uint8Array`, `TextEncoder`/`TextDecoder`, `crypto.subtle`, `DecompressionStream`, `URL`, `Intl`) and Web Components / Custom Elements where appropriate.
*   **Zero Node/DOM Lock-In in Shared Code**: Code under `src/importers/`, `src/services/`, and `src/utils/` (except [src/utils/cli-host.js](src/utils/cli-host.js)) executes across **three** environments:
    1.  The browser main thread
    2.  The Import Web Worker ([src/workers/import-worker.js](src/workers/import-worker.js))
    3.  The [life.js](life.js) CLI (Node.js, Deno, or Bun, powered by the same vendored [vendor/sql-wasm.wasm](vendor/sql-wasm.wasm) SQLite engine; host filesystem and CLI argument access is isolated in [src/utils/cli-host.js](src/utils/cli-host.js))

    Never import `node:*` modules, Node `Buffer`, or DOM globals (`window`, `document`) inside importers or shared services and utilities.

## Dependencies, Build & Offline Precache

*   **No Build Step**: The web app runs directly by serving [index.html](index.html) from a static server, and `life.js` runs directly with zero npm dependencies.
*   **Vendored Libraries & Import Maps**: Minimal library usage is allowed only for charting, mapping, archive decompression, and database access. Runtime libraries live in `vendor/` (with SHA-256 checksums documented in [vendor/VERSIONS.md](vendor/VERSIONS.md) and verified by `test/lts-robustness.test.js`) and are referenced via import maps in [index.html](index.html).
*   **Offline Service Worker Precache**: Every browser runtime `.js` file under `src/` (excluding `*.test.js` and `cli-host.js`) must be listed in `PRECACHE_URLS` in [sw.js](sw.js) (`test/lts-robustness.test.js` enforces 100% precache coverage).

## HTML, Styling, Themes & Security

### HTML Structure
*   **Native Elements**: Prefer native HTML elements over custom ones (e.g., `<select>`, `<input type="date">`, `<input type="file">`).
*   **Semantic HTML**: Use semantic landmarks such as `<main>`, `<nav>`, `<footer>`, and `<header>`.

### Styling & Themes
*   **Pure CSS**: Use semantic classes and plain CSS. No Tailwind or shadcn/ui. Avoid presentational class names (e.g., no `"centered"`).
*   **Modern CSS**: Use CSS custom properties, color functions, and modern layout primitives.
*   **Layout vs. Theme Tokens**: [app.css](app.css) owns layout and structure and reads every color, font, border, radius, and shadow from a CSS custom property. Theme files in `themes/` ([themes/cozy.css](themes/cozy.css), [themes/pixel.css](themes/pixel.css)) define those tokens, plus ornaments unique to each theme. Never use hard-coded hex (`#...`), `rgb()`/`hsl()` colors, or font names in `app.css` or `src/**/*.js` (enforced by `test/theme.test.js`); use theme CSS variables and `ChartColors` / `getThemeColor` ([src/utils/style.js](src/utils/style.js)) for charts.
*   **Appearance & Theme Switching**: The header sun/moon toggle switches light and dark mode using a two-state override model (toggling away from the OS preference stores `'light'` or `'dark'` in `localStorage` under `theme`; toggling back to match the OS clears `theme` so the page follows the system again), while the header gear opens the settings popover for choosing the visual theme (`cozy`, the default, or `pixel`, persisted as `skin`). Each theme covers both appearances via `[data-theme="dark"]`.

### XSS Escaping & Strict CSP
*   Always escape untrusted database or file strings interpolated into `innerHTML` using `escapeHtml` ([src/utils/html.js](src/utils/html.js)), or assign via `textContent`.
*   Never add inline `onclick="..."` handlers or inline `<script>` tags ([index.html](index.html) enforces a strict `Content-Security-Policy`).

## Database, Dates & Parsing Conventions

*   **Single Schema Source of Truth**: All tables and indexes are defined in `createSchema()` in [src/db.js](src/db.js) and documented in [docs/schema.md](docs/schema.md) (`test/schema-doc.test.js` enforces 1:1 parity between `src/db.js` and `docs/schema.md`).
    *   Keep `CHECK(...)` expressions **free of commas** (use `OR` chains rather than `IN ('a', 'b')`, and inline column `REFERENCES parent(id)` rather than table-level `FOREIGN KEY(...)`) so `test/schema-doc.test.js` and `test/demo-db.test.js` split column definitions cleanly on commas.
*   **SQLite Headers & Foreign Keys**: Every database stamps `PRAGMA application_id = 0x4C494645` (`'LIFE'`) and `PRAGMA user_version = 1` (opening newer `user_version` files in read-only mode so older clients never corrupt newer files), and enforces `PRAGMA foreign_keys = ON`.
*   **Denormalized, Self-Contained Tables**: Data tables are flat and self-contained with human-readable identifiers directly on each row (e.g., `account TEXT` on `transactions` and `balances`, `location TEXT` on energy/water tables) and **no foreign-key references to other data tables**. This keeps every table readable on its own in the Data Explorer and portable across CSV/JSONL exports.
*   **Units in Column Names**: Numeric measurement and monetary columns must include their unit in the name (e.g., `distance_meters`, `duration_minutes`, `energy_kwh`, `temperature_c`, `amount_cents`, `cost_usd`, `vitamin_d_ug`).
*   **Provenance, Uniqueness & Trailing Columns**: Every data table must end with:
    *   `import_batch_id INTEGER REFERENCES import_batches(id) ON DELETE SET NULL` (the only foreign key, automatically indexed with a partial `WHERE import_batch_id IS NOT NULL` index for fast batch rollbacks)
    *   `source TEXT` (identifying the provider slug, e.g., `'withings'`, `'pge'`, with `UNIQUE` indexes scoped by `(key, IFNULL(source, ''))` so multiple providers can coexist safely)
    *   `note TEXT` (user-attached annotations, preserved across re-imports)

    Include `extra_json TEXT` (or `extra_nutrients_json TEXT`) on sensor and rich-export tables so unmapped provider fields survive future re-exports without schema churn.
*   **Instants vs. Calendar Dates**:
    *   **Point-in-time events & intervals** use `timestamp INTEGER` (Unix milliseconds, plus optional `start_timestamp` / `end_timestamp` and `tz_offset_minutes INTEGER` or `tzid TEXT` when recorded wall-clock time matters across travel or relocation).
    *   **Whole-day aggregates** (`steps`, `nutrition_daily`, `gas_daily`, `water_daily`) must use `date TEXT CHECK(date IS NULL OR date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]')` (`'YYYY-MM-DD'`) extracted via `extractDateKey` ([src/utils/day-range.js](src/utils/day-range.js)) so calendar days never shift across timezones.
*   **Deterministic Date & Currency Parsing**:
    *   Parse timestamps with `parseFlexibleTimestamp` ([src/utils/date-parser.js](src/utils/date-parser.js)) or IANA-aware `resolveZonedDateTime` ([src/utils/timezone.js](src/utils/timezone.js)) — never `new Date(nonIsoString)`, which varies across JavaScript engines.
    *   Store monetary values as exact integer minor units (`_cents INTEGER`) scaled by each row's ISO 4217 `currency` exponent (`10^2` for `USD`/`EUR`, `10^0` for `JPY`, `10^3` for `KWD`), parsed via `parseMinorUnits(val, currency)` and formatted via `minorUnitsToMajor(cents, currency)` ([src/utils/currency.js](src/utils/currency.js)).

## Multi-Decade Query & UI Performance

*   **SQLite-Side Aggregation & Pagination**: Push aggregations (`GROUP BY`, `COUNT`, `SUM`), pagination (`LIMIT` / `OFFSET`), and spatial stride sampling into SQLite queries in [src/services/data-repository.js](src/services/data-repository.js) rather than loading multi-year tables into JavaScript arrays.
*   **Views & Chart Downsampling**: Dashboard views under [src/views/](src/views/) extend `DataView` ([src/components/data-view/data-view.js](src/components/data-view/data-view.js)) and use `chart-card` ([src/components/chart-card/chart-card.js](src/components/chart-card/chart-card.js)), which automatically downsamples multi-year series (`hourly -> daily -> weekly -> monthly`).

## Documentation Reference

*   [docs/schema.md](docs/schema.md) — Expected SQLite tables and columns.
*   [docs/importers.md](docs/importers.md) — Supported data importers, file formats, and import pipeline behavior.
*   [docs/retrieve-data.md](docs/retrieve-data.md) — Step-by-step instructions for retrieving raw exports from each provider.
*   [.agents/skills/adding-a-new-data-type/SKILL.md](.agents/skills/adding-a-new-data-type/SKILL.md) — Checklist for adding a new data source and importer.
