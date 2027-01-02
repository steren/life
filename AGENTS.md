# Life — Agent Guide

Life stores personal data (Location, Calendar, Health, Finance, Energy, Music, Social) in a local SQLite `.sqlite` file managed via the zero-dependency `life.js` CLI and local web UI.

## Using the `life.js` CLI

- **Inspect database & schema** (full table reference in [docs/schema.md](docs/schema.md)):
  ```bash
  node life.js summary <db_path>            # List tables and row counts
  node life.js schema [table_name]          # List all tables, or columns & unit helpers for one table
  node life.js verify <db_path>             # Run SQLite integrity, foreign-key, and header checks
  ```
- **Import provider exports** (see [docs/retrieve-data.md](docs/retrieve-data.md) to download user exports and [docs/importers.md](docs/importers.md) for supported formats):
  ```bash
  node life.js import <db_path> <file_or_dir> --skip-unchanged --backup
  ```
- **Add a single record via CLI flags (`add`)**:
  ```bash
  node life.js add <db_path> --table dives \
    --timestamp 2026-03-14T09:30:00 --dive-number 142 \
    --spot "Blue Corner" --country Palau --lat 7.1353 --lng 134.2219 \
    --max-depth-meters 29.4 --duration-minutes 48 --note "Grey reef sharks" --backup
  ```
- **Import custom CSV/TSV or pipe data from `stdin` (`-`) into any table**:
  ```bash
  node life.js import <db_path> - --table <table_name> --source <slug> --backup <<'CSV'
  timestamp,account,amount_cents,currency,description
  2026-04-10,Amex Gold,-675,USD,Blue Bottle Coffee
  CSV
  ```
  Useful `--table` flags: `--map <col=field,...>` (use `col=ignore` to skip), `--account <name>`, `--currency <code>`, `--location <name>`, `--lat <deg> --lng <deg>` (alias `--lon`), `--delimiter <auto|,|;|tab>`, `--date-order <auto|ymd|mdy|dmy>`, `--skip-errors`.
- **Always geolocate spatial entries (`dives`, `visits`, `location`, `travels`)**: When inserting or importing dives, place visits, GPS points, or travel segments whose source lacks coordinates, **look up accurate decimal-degree `lat` and `lng` coordinates** for each dive site, venue, city, or stop and include them via `lat,lng` columns (or `--lat <deg> --lng <deg>`) so records plot on maps and spatial search.
- **Export, rollback & optimize**:
  ```bash
  node life.js export <db_path> <out_dir> [--format jsonl|csv]
  node life.js rollback <db_path> <batch_id>
  node life.js optimize <db_path>
  ```

## Developing Life & Adding a New Data Source

- Read [CONTRIBUTING.md](CONTRIBUTING.md) before modifying code — it includes the [codebase map](CONTRIBUTING.md#codebase-map), [local UI & targeted test commands](CONTRIBUTING.md#running-locally--testing) (including `demo.sqlite`), coding/database/theme conventions, and [repo-wide CI invariants & data safety rules](CONTRIBUTING.md#repo-wide-invariants--data-safety).
- Read and follow [.agents/skills/adding-a-new-data-type/SKILL.md](.agents/skills/adding-a-new-data-type/SKILL.md) when adding a new data source or importer.
