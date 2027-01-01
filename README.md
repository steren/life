# Life

A personal tool to visualize and manage life data including Map, Timeline, Health, Finance, Energy, and Movies. 
See [supported data sources](docs/importers.md) and [instructions for retrieving data](docs/retrieve-data.md).

All data is stored in a local SQLite database (`.sqlite` file) and never leaves your machine.

Includes a web UI (fully client side, everything happens locally in your browser) and a CLI (no network call)


## How to serve locally

You can serve the application locally using Python or Node.js:

### Node.js (via npx)

```bash
npx -y serve -p 8000
```

### Python

```bash
python -m http.server 8000
```

Then open http://localhost:8000 in your browser.

## Running Tests

Run tests locally using Node.js:

```bash
node --test
```

## CLI Tool

The project includes a zero-dependency, runtime-agnostic CLI tool (`life.js`) powered by the exact same vendored WebAssembly SQLite engine (`vendor/sql-wasm.wasm`) and standard Web APIs (`WebAssembly`, `Uint8Array`, `TextEncoder`/`TextDecoder`, `crypto.subtle`, `URL`, `Intl`) as the browser UI. Host filesystem and argument access is isolated in a thin cross-runtime adapter (`src/utils/cli-host.js`), allowing `life.js` to run on Node.js, Deno, or Bun with zero external packages.

### View Database Summary

To see a summary of the tables and the number of rows contained in a database:

```bash
node life.js summary <db_path>
```

Example:

```bash
node life.js summary demo.sqlite
```

### Import & Maintain Data

To import a file, all files in a directory recursively, or CSV/TSV piped over `stdin` (`-`):

```bash
node life.js import <db_path> <file_or_dir_or_-> [options]
```

Options:
- `--table <name>`: Import CSV/TSV directly into any of the 20 SQLite tables (designed for AI agents and custom spreadsheets). Accepts both exact SQLite schema column names (run `node life.js schema [table_name]` or see [docs/schema.md](docs/schema.md)) and human spreadsheet headers with built-in unit conversions.
- `--source <slug>`: Provenance `source` tag for `--table` imports (defaults to `<csv_name>_csv`).
- `--map <col=field,...>`: Override or bind CSV columns for `--table` imports (repeatable; pass `col=ignore` to skip a column).
- `--delimiter <auto|,|;|tab>` / `--date-order <auto|ymd|mdy|dmy>`: Override delimiter or slash-date order for `--table` imports.
- `--currency <code>` / `--account <name>`: Default ISO 4217 currency and target account name for finance imports (`transactions`, `balances`).
- `--location <name>`: Property or service address for energy & water imports (`electricity_hourly`, `gas_daily`, `water_daily`; defaults to embedded file address or the latest known location).
- `--stdin`: Read CSV/TSV/JSON/ICS payload from standard input (equivalent to passing `-` as the input path).
- `--provider <name>`: Force a built-in data importer (e.g., `pge`, `tesla`, `sfcu`, `amex`, `sg`, `withings`, `cronometer`, `google_timeline`, `google_calendar`, `spotify`, `flume`, `twitter`).
- `--skip-unchanged`: Skip files whose SHA-256 hash is already recorded in `import_batches`.
- `--skip-errors`: Import valid rows and skip invalid rows when a file has row-level errors (by default, files with any row error are rejected atomically with `0` rows written).
- `--backup`: Write `<db_path>.bak` before modifying an existing database.
- `--demo`: Seeds demo `balances` snapshots and adds custom note annotations for 2025 records.

Agent CSV push example (`stdin` heredoc):

```bash
node life.js schema dives                               # Inspect exact schema columns & unit helpers
node life.js import life.sqlite - --table dives --source agent_divelog --backup <<'CSV'
timestamp,dive_number,spot,country,max_depth_meters,duration_minutes,bottom_temp_c,note
2026-03-14T09:30:00,142,Blue Corner,Palau,29.4,48,28.0,Grey reef sharks on incoming current
CSV
```

Additional schema inspection and long-term maintenance commands:

```bash
node life.js schema [table_name]                        # List all 20 importable tables or columns for one table
node life.js verify <db_path>                           # Integrity, foreign-key, and schema header check
node life.js optimize <db_path>                         # Reclaim space and refresh stats (VACUUM + ANALYZE)
node life.js export <db_path> <out_dir> [--format csv]  # Export schema.sql + plain-text JSONL or CSV per table
node life.js rollback <db_path> <batch_id>              # Undo an import batch by ID
```

## Development

### Technology Stack
*   **Vanilla JavaScript Only**: Do not use TypeScript. Use modern JavaScript (ESM imports, `await`, `fetch`...).
*   **No Frameworks**: No Angular, React, Next.js, or other JS frameworks.
*   **Web Standards**: Optimize for using standard web APIs. Utilize Web Components and Custom Elements where appropriate.

### Dependencies & Build
*   **No Build Step**: The app should run by serving `index.html` from a (local) web server.
*   **Libraries**: Minimal library usage allowed only for charting, mapping, and database access.
*   **Import Maps**: Use import maps to de-couple from library locations.

### HTML Structure
*   **Native Elements**: Prefer native HTML elements over custom ones (e.g., `<select>`, `<input type="date">`, `<input type="file">`).
*   **Semantic HTML**: Use tags like `<main>`, `<nav>`, `<footer>`, `<header>`.

### Styling
*   **Pure CSS**: Use classes and plain CSS. No Tailwind or shadcn/ui.
*   **Modern Features**: Use CSS variables, color functions, etc.
*   **Clean Code**: Maintain reusable CSS and avoid presentational class names (e.g., no "centered").
*   **Layout vs. theme**: `app.css` owns layout and structure and reads every colour, font, border, radius and shadow from a CSS variable. A theme in `themes/` (`cozy.css`, `pixel.css`) defines those variables, plus the few ornaments unique to it. New rules go in `app.css` with tokens; hard-coded colours or fonts outside a theme are a bug.
*   **Themes**: The header sun/moon toggle switches light and dark mode using a two-state override model (toggling away from the OS preference stores `'light'` or `'dark'` in `localStorage` under `theme`; toggling back to match the OS clears `theme` so the page follows the system again), while the header gear opens the settings popover for choosing the visual theme (`cozy`, the default, or `pixel`, persisted as `skin`). Each theme covers both appearances via `[data-theme="dark"]`.

### Database
*   **Schema**: Expected tables and columns are documented in [docs/schema.md](docs/schema.md).
*   **Denormalized Tables**: Prefer flat, self-contained data tables with human-readable values directly on each row (e.g., `account`, `location`) and **no references to other data tables** (only `import_batch_id` links rows to `import_batches` for rollback).
*   **Naming Convention**: Numeric measurement and monetary columns must include their unit in the name (e.g., `energy_kwh`, `duration_minutes`, `distance_meters`, `amount_cents`, `cost_usd`).
*   **Source & Uniqueness**: All tables must have a `source` column (`TEXT`) to identify the origin of the data (e.g., `'withings'`, `'pge'`), with `UNIQUE` indexes scoped by `(key, source)` so multiple providers can coexist safely.
*   **Timestamps & Calendar Dates**: Point-in-time events use `timestamp` (`INTEGER`, Unix timestamp in milliseconds). Whole-day aggregate tables (`steps`, `nutrition_daily`, `gas_daily`, `water_daily`) use `date` (`TEXT`, ISO `'YYYY-MM-DD'`) so calendar days never shift across timezones.

### Data Import
*   **Retrieving Data**: Step-by-step instructions for agents and users to export data from each provider are documented in [docs/retrieve-data.md](docs/retrieve-data.md).
*   **Importers**: Supported data importers and file formats are documented in [docs/importers.md](docs/importers.md).
