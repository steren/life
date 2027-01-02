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

## CLI Tool

The project includes a zero-dependency CLI tool (`life.js`) that runs on Node.js using the same WebAssembly SQLite engine and standard Web APIs as the browser UI.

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
- `--table <name>`: Import CSV/TSV directly into any SQLite table (designed for AI agents and custom spreadsheets). Accepts both exact SQLite schema column names (run `node life.js schema [table_name]` or see [docs/schema.md](docs/schema.md)) and human spreadsheet headers with built-in unit conversions.
- `--source <slug>`: Provenance `source` tag for `--table` imports (defaults to `<csv_name>_csv`).
- `--map <col=field,...>`: Override or bind CSV columns for `--table` imports (repeatable; pass `col=ignore` to skip a column).
- `--delimiter <auto|,|;|tab>` / `--date-order <auto|ymd|mdy|dmy>`: Override delimiter or slash-date order for `--table` imports.
- `--currency <code>` / `--account <name>`: Default ISO 4217 currency and target account name for finance imports (`transactions`, `balances`).
- `--location <name>`: Property or service address for energy & water imports (`electricity_hourly`, `gas_daily`, `water_daily`; embedded file locations automatically reuse a uniquely prefix-matched existing database location, and otherwise prompt interactively or require `--location`).
- `--lat <deg>` / `--lng <deg>` (alias `--lon`): Default decimal-degree coordinates (`-90..90`, `-180..180`) for spatial `--table` imports (`dives`, `visits`, `location`) when rows omit `lat`/`lng` columns.
- `--stdin`: Read CSV/TSV/JSON/ICS payload from standard input (equivalent to passing `-` as the input path).
- `--provider <name>`: Force a built-in data importer (e.g., `pge`, `tesla`, `sfcu`, `amex`, `sg`, `amazon`, `withings`, `cronometer`, `google_timeline`, `google_calendar`, `spotify`, `flume`, `twitter`).
- `--skip-unchanged`: Skip files whose SHA-256 hash is already recorded in `import_batches`.
- `--skip-errors`: Import valid rows and skip invalid rows when a file has row-level errors (by default, files with any row error are rejected atomically with `0` rows written).
- `--backup`: Write `<db_path>.bak` before modifying an existing database.
- `--demo`: Seeds demo `balances` snapshots and adds custom note annotations for 2025 records.

Single-row CLI insert (`add`) and agent CSV push (`stdin` heredoc) — when inserting spatial records (`dives`, `visits`, `location`, `travels`), look up and include `lat` and `lng` so entries appear on maps:

```bash
node life.js schema dives                               # Inspect exact schema columns & unit helpers

# Insert one dive directly via CLI flags:
node life.js add life.sqlite --table dives \
  --timestamp 2026-03-14T09:30:00 --dive-number 142 \
  --spot "Blue Corner" --country Palau --lat 7.1353 --lng 134.2219 \
  --max-depth-meters 29.4 --duration-minutes 48 --bottom-temp-c 28.0 \
  --note "Grey reef sharks on incoming current" --backup

# Or batch-import CSV over stdin:
node life.js import life.sqlite - --table dives --source agent_divelog --backup <<'CSV'
timestamp,dive_number,spot,country,lat,lng,max_depth_meters,duration_minutes,bottom_temp_c,note
2026-03-14T09:30:00,142,Blue Corner,Palau,7.1353,134.2219,29.4,48,28.0,Grey reef sharks on incoming current
CSV
```

Additional schema inspection and long-term maintenance commands:

```bash
node life.js schema [table_name]                        # List all importable tables or columns for one table
node life.js verify <db_path>                           # Integrity, foreign-key, and schema header check
node life.js optimize <db_path>                         # Reclaim space and refresh stats (VACUUM + ANALYZE)
node life.js export <db_path> <out_dir> [--format csv]  # Export schema.sql + plain-text JSONL or CSV per table
node life.js rollback <db_path> <batch_id>              # Undo an import batch by ID
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for architecture, coding and database conventions, and running tests, and [.agents/skills/adding-a-new-data-type/SKILL.md](.agents/skills/adding-a-new-data-type/SKILL.md) for adding a new data source.
