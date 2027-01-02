import { test, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, execSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const testDbPath = path.resolve(import.meta.dirname, '../test_temp.sqlite');
const cliPath = path.resolve(import.meta.dirname, '../life.js');
const samplesDir = path.resolve(import.meta.dirname, '../data-samples');
const tempDirs = [];

function makeTempDir() {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'life-cli-test-'));
    tempDirs.push(d);
    return d;
}

before(() => {
    if (fs.existsSync(testDbPath)) {
        fs.unlinkSync(testDbPath);
    }
});

after(() => {
    if (fs.existsSync(testDbPath)) {
        fs.unlinkSync(testDbPath);
    }
    for (const d of tempDirs) {
        fs.rmSync(d, { recursive: true, force: true });
    }
});

test('CLI Tool tests', async (t) => {
    await t.test('import command should create and populate DB via generic --table dives CSV importer', () => {
        const diveLogsSample = path.join(samplesDir, 'health/dive-logs.csv');
        execFileSync('node', [cliPath, 'import', testDbPath, diveLogsSample, '--table', 'dives', '--source', 'divelog'], { stdio: 'pipe' });

        assert.ok(fs.existsSync(testDbPath), 'test_temp.sqlite should have been created');

        const db = new DatabaseSync(testDbPath);
        const dives = db.prepare('SELECT count(*) as count FROM dives').get();
        assert.ok(dives && dives.count === 4, 'All 4 sample dives should be imported via --table dives');
        db.close();
    });

    await t.test('summary command should return output with table counts', () => {
        const output = execSync(`node "${cliPath}" summary "${testDbPath}"`).toString();

        assert.match(output, /Database Summary for test_temp.sqlite/, 'Output should contain database summary title');
        assert.match(output, /dives\s*\|\s*\d+/, 'Output should contain dives table with row counts');
    });

    await t.test('import with --demo flag should seed demo balances and notes on --table imports', () => {
        const diveLogsSample = path.join(samplesDir, 'health/dive-logs.csv');
        execFileSync('node', [cliPath, 'import', testDbPath, diveLogsSample, '--table', 'dives', '--source', 'divelog', '--demo'], { stdio: 'pipe' });

        const db = new DatabaseSync(testDbPath);
        const balances = db.prepare('SELECT count(*) as count FROM balances').get();
        assert.strictEqual(balances.count, 6, 'Demo balance snapshots should be seeded');

        const diveWithNote = db.prepare('SELECT note FROM dives WHERE dive_number = 109').get();
        assert.ok(diveWithNote, 'Should find dive 109');
        assert.match(diveWithNote.note, /Amazing dive!/, 'Note should match 2025 dive note');

        db.close();
    });

    await t.test('schema command lists all importable tables and per-table columns + unit helpers', () => {
        const listOut = execFileSync('node', [cliPath, 'schema'], { encoding: 'utf8' });
        for (const tbl of ['visits', 'travels', 'location', 'electricity_hourly', 'dives', 'balances', 'transactions', 'nutrition_daily', 'calendar_events', 'posts']) {
            assert.ok(listOut.includes(tbl), `schema list should include ${tbl}`);
        }

        const diveSchemaOut = execFileSync('node', [cliPath, 'schema', 'dives'], { encoding: 'utf8' });
        assert.match(diveSchemaOut, /max_depth_meters/);
        assert.match(diveSchemaOut, /_max_depth_feet/);
        assert.match(diveSchemaOut, /Coordinates:/);
        assert.match(diveSchemaOut, /--lat/);

        const unknownRes = spawnSync('node', [cliPath, 'schema', 'nonexistent_table'], { encoding: 'utf8' });
        assert.notStrictEqual(unknownRes.status, 0);
        assert.match(unknownRes.stderr, /Unknown table "nonexistent_table"/);
    });

    await t.test('import --table pushes CSV via stdin (-) and --stdin with exact schema columns, epoch ms, and unit aliases', () => {
        const dir = makeTempDir();
        const agentDb = path.join(dir, 'agent.sqlite');

        const divesCsv = [
            'timestamp,dive_number,spot,country,max_depth_meters,duration_minutes,bottom_temp_c,extra_json,note',
            '2025-08-18T09:30:00,301,Blue Corner,Palau,29.4,48,28.1,"{""tank_bar"":200}",Grey reef sharks',
            '1755584100000,302,German Channel,Palau,22.0,53,28.6,,Manta cleaning station'
        ].join('\n');

        const out1 = execFileSync(
            'node',
            [cliPath, 'import', agentDb, '-', '--table', 'dives', '--source', 'agent_scuba'],
            { input: divesCsv, encoding: 'utf8' }
        );
        assert.match(out1, /Imported 2 rows into "dives"/);

        // Repeat with --skip-unchanged skips identical stdin payload cleanly
        const outSkip = execFileSync(
            'node',
            [cliPath, 'import', agentDb, '-', '--table', 'dives', '--source', 'agent_scuba', '--skip-unchanged'],
            { input: divesCsv, encoding: 'utf8' }
        );
        assert.match(outSkip, /Skipped unchanged file/);

        // Push extended trace nutrient columns via --stdin (without positional "-") and table alias
        const nutritionTsv = [
            'date\tenergy_kcal\tprotein_g\tb12_ug\tzinc_mg\tfolate_ug\tcompleted\tnote',
            '2025-08-18\t2240\t148.5\t4.8\t13.2\t410\t1\tHigh protein day'
        ].join('\n');
        execFileSync(
            'node',
            [cliPath, 'import', agentDb, '--stdin', '--table=nutrition_daily', '--source=agent_nutrition', '--delimiter=tab'],
            { input: nutritionTsv, encoding: 'utf8' }
        );

        const db = new DatabaseSync(agentDb);
        const dives = db.prepare('SELECT * FROM dives ORDER BY dive_number ASC').all();
        assert.strictEqual(dives.length, 2);
        assert.strictEqual(dives[0].spot, 'Blue Corner');
        assert.strictEqual(dives[0].max_depth_meters, 29.4);
        assert.strictEqual(dives[0].source, 'agent_scuba');
        assert.deepStrictEqual(JSON.parse(dives[0].extra_json), { tank_bar: 200 });
        assert.strictEqual(dives[1].timestamp, 1755584100000);

        const nut = db.prepare('SELECT * FROM nutrition_daily WHERE date = ?').get('2025-08-18');
        assert.strictEqual(nut.energy_kcal, 2240);
        assert.strictEqual(nut.b12_ug, 4.8);
        assert.strictEqual(nut.zinc_mg, 13.2);
        assert.strictEqual(nut.folate_ug, 410);
        assert.strictEqual(nut.completed, 1);
        db.close();

        const verifyOut = execFileSync('node', [cliPath, 'verify', agentDb], { encoding: 'utf8' });
        assert.match(verifyOut, /Verification OK/);
    });

    await t.test('import --table supports --map overrides, --account, --currency, and CSV export round-trips', () => {
        const dir = makeTempDir();
        const financeDb = path.join(dir, 'finance.sqlite');
        const customCsvPath = path.join(dir, 'card.csv');

        fs.writeFileSync(customCsvPath, [
            'When,Merchant,Charge,RefCode',
            '10/22/2025,BLUE BOTTLE COFFEE,6.75,AMX-1',
            '10/24/2025,AUTOPAY,-250.00,AMX-2'
        ].join('\n'));

        // Flags placed before and after positional args both work
        execFileSync('node', [
            cliPath, 'import',
            '--table', 'transactions',
            financeDb, customCsvPath,
            '--account', 'Amex Gold',
            '--currency', 'USD',
            '--source', 'amex_agent',
            '--date-order', 'mdy',
            '--map', 'When=timestamp,Merchant=description,Charge=_amount_major_inverted,RefCode=transaction_id'
        ], { encoding: 'utf8' });

        const exportDir = path.join(dir, 'exported_csv');
        execFileSync('node', [cliPath, 'export', financeDb, exportDir, '--format', 'csv'], { encoding: 'utf8' });

        // Self-contained CSV round-trip: importing exported transactions.csv directly into a fresh DB
        // preserves account name, exact amount_cents (not multiplied by 100!), and per-row source!
        const roundTripDb = path.join(dir, 'roundtrip.sqlite');
        execFileSync('node', [
            cliPath, 'import', roundTripDb, path.join(exportDir, 'transactions.csv'), '--table', 'transactions'
        ], { encoding: 'utf8' });
        execFileSync('node', [cliPath, 'verify', roundTripDb], { encoding: 'utf8' });

        const db = new DatabaseSync(roundTripDb);
        const txs = db.prepare('SELECT * FROM transactions ORDER BY timestamp ASC').all();
        assert.strictEqual(txs.length, 2);
        assert.strictEqual(txs[0].account, 'Amex Gold');
        assert.strictEqual(txs[0].amount_cents, -675);
        assert.strictEqual(txs[0].transaction_id, 'AMX-1');
        assert.strictEqual(txs[0].source, 'amex_agent');
        assert.strictEqual(txs[1].account, 'Amex Gold');
        assert.strictEqual(txs[1].amount_cents, 25000);
        db.close();
    });

    await t.test('import --table reports actionable errors on invalid table or missing required columns without creating stray DB', () => {
        const dir = makeTempDir();
        const missingDb1 = path.join(dir, 'should_not_exist_1.sqlite');
        const badTableRes = spawnSync(
            'node',
            [cliPath, 'import', missingDb1, '-', '--table', 'bogus_table'],
            { input: 'a,b\n1,2\n', encoding: 'utf8' }
        );
        assert.notStrictEqual(badTableRes.status, 0);
        assert.match(badTableRes.stderr, /Unknown target table "bogus_table"/);
        assert.strictEqual(fs.existsSync(missingDb1), false);

        const missingDb2 = path.join(dir, 'should_not_exist_2.sqlite');
        const badColsRes = spawnSync(
            'node',
            [cliPath, 'import', missingDb2, '-', '--table', 'weight'],
            { input: 'foo,bar\n2025-01-01,hello\n', encoding: 'utf8' }
        );
        assert.notStrictEqual(badColsRes.status, 0);
        assert.match(badColsRes.stderr, /Schema columns/);
        assert.strictEqual(fs.existsSync(missingDb2), false);
    });

    await t.test('requires --location for non-interactive locationless energy/water imports and lists known DB locations', () => {
        const dir = makeTempDir();
        const energyDb = path.join(dir, 'energy.sqlite');
        const pgePath = path.join(dir, 'pge.csv');
        const teslaPath = path.join(dir, 'data');

        fs.writeFileSync(pgePath, [
            'Name,JANE DOE',
            'Address,"2342 HILO CT, MOUNTAIN VIEW CA 940403863"',
            '',
            'TYPE,DATE,START TIME,END TIME,IMPORT (kWh),EXPORT (kWh),COST,NOTES',
            'Electric usage,2025-11-01,07:00,07:59,0.40,0.00,$0.15,',
            'Electric usage,2025-11-02,07:00,07:59,0.35,0.00,$0.13,'
        ].join('\n'));
        fs.writeFileSync(teslaPath, [
            'Date time,Home (kWh),Vehicle (kWh),From Powerwall (kWh),Solar Energy (kWh),From Grid (kWh),To Grid (kWh)',
            '2025-11-01 07:00:00,26.8,0.0,0.0,36.8,2.0,12.0',
            '2025-11-02 07:00:00,24.1,0.0,0.0,34.2,1.8,11.5'
        ].join('\n'));

        // PG&E with embedded Address preamble must NOT directly import raw utility address on an empty DB
        const pgeNoMatchFail = spawnSync('node', [cliPath, 'import', energyDb, pgePath], { encoding: 'utf8' });
        assert.notStrictEqual(pgeNoMatchFail.status, 0);
        assert.match(pgeNoMatchFail.stderr, /did not match any existing location/);
        assert.match(pgeNoMatchFail.stderr, /Pass --location/);

        // Importing PG&E with explicit --location stores the chosen location
        execFileSync('node', [
            cliPath, 'import', energyDb, pgePath, '--location', '2342 Hilo Ct, Mountain View'
        ], { encoding: 'utf8' });

        // Non-TTY Tesla import without --location fails and lists the existing DB location
        const failRes = spawnSync('node', [cliPath, 'import', energyDb, teslaPath], { encoding: 'utf8' });
        assert.notStrictEqual(failRes.status, 0);
        assert.match(failRes.stderr, /Pass --location/);
        assert.match(failRes.stderr, /2342 Hilo Ct, Mountain View/);

        // Passing --location merges Tesla cleanly onto the PG&E property
        execFileSync('node', [
            cliPath, 'import', energyDb, teslaPath, '--location', '2342 Hilo Ct, Mountain View'
        ], { encoding: 'utf8' });

        const db = new DatabaseSync(energyDb);
        const rows = db.prepare('SELECT location, solar_kwh, home_consumption_kwh, grid_import_kwh, source FROM electricity_hourly ORDER BY timestamp ASC').all();
        db.close();

        assert.strictEqual(rows.length, 2);
        assert.strictEqual(rows[0].location, '2342 Hilo Ct, Mountain View');
        assert.strictEqual(rows[0].solar_kwh, 36.8);
        assert.strictEqual(rows[0].home_consumption_kwh, 26.8);
        assert.strictEqual(rows[0].grid_import_kwh, 0.4);
        assert.strictEqual(rows[0].source, 'pge,tesla');

        // Prefix match via CLI: when Tesla is imported first with a shorter address prefix,
        // subsequent PG&E import (with full ZIP+4 preamble and no --location) adopts the existing DB location without prompting
        const energyDb2 = path.join(dir, 'energy_prefix.sqlite');
        execFileSync('node', [
            cliPath, 'import', energyDb2, teslaPath, '--location', '2342 Hilo Ct'
        ], { encoding: 'utf8' });
        execFileSync('node', [cliPath, 'import', energyDb2, pgePath], { encoding: 'utf8' });

        const db2 = new DatabaseSync(energyDb2);
        const rows2 = db2.prepare('SELECT location, solar_kwh, grid_import_kwh, source FROM electricity_hourly ORDER BY timestamp ASC').all();
        db2.close();

        assert.strictEqual(rows2.length, 2);
        assert.strictEqual(rows2[0].location, '2342 Hilo Ct');
        assert.strictEqual(rows2[0].solar_kwh, 36.8);
        assert.strictEqual(rows2[0].grid_import_kwh, 0.4);
        assert.strictEqual(rows2[0].source, 'pge,tesla');
    });

    await t.test('supports --lat/--lng (including negative coordinates), missing-coordinate tips, and single-row "life.js add"', () => {
        const dir = makeTempDir();
        const spatialDb = path.join(dir, 'spatial.sqlite');

        // 1. Importing unmapped dive spot without coordinates succeeds and prints a helpful coordinate lookup tip
        const noCoordOut = execFileSync(
            'node',
            [cliPath, 'import', spatialDb, '-', '--table', 'dives', '--source', 'trip'],
            {
                input: 'timestamp,dive_number,spot,country,max_depth_meters\n2025-09-01T10:00:00,201,Uncharted Pinnacle,Fiji,24.5\n',
                encoding: 'utf8'
            }
        );
        assert.match(noCoordOut, /Tip: 1 dive row has no lat\/lng coordinates/);

        // 2. Re-importing with --lat and --lon (including negative values) populates coordinates; per-row lat/lng overrides CLI defaults
        const multiDivesCsv = [
            'timestamp,dive_number,spot,country,lat,lng,max_depth_meters',
            '2025-09-01T10:00:00,201,Uncharted Pinnacle,Fiji,,,24.5',
            '2025-09-02T10:00:00,202,Custom Reef,Fiji,-17.7500,177.0500,19.0'
        ].join('\n');
        const withCoordsOut = execFileSync(
            'node',
            [cliPath, 'import', spatialDb, '-', '--table', 'dives', '--source', 'trip', '--lat', '-18.1416', '--lon', '-178.4419'],
            { input: multiDivesCsv, encoding: 'utf8' }
        );
        assert.ok(!withCoordsOut.includes('no lat/lng coordinates'), 'Tip should not print when all dives have coordinates');

        // 3. --lat / --lng also satisfies required coordinates on visits CSVs that omit lat,lng columns
        execFileSync(
            'node',
            [cliPath, 'import', spatialDb, '-', '--table', 'visits', '--source', 'manual_visit', '--lat', '35.6580', '--lng', '139.7016'],
            {
                input: 'timestamp,name\n2025-09-05T14:00:00,Shibuya Crossing\n',
                encoding: 'utf8'
            }
        );

        // 4. Single-row "life.js add" supports kebab-case schema flags, unit helpers (--max-depth-feet), negative coordinates, and --backup
        const addOut = execFileSync('node', [
            cliPath, 'add', spatialDb,
            '--table', 'dives',
            '--timestamp', '2025-09-10T09:15:00',
            '--dive-number', '203',
            '--spot', 'Manta Point',
            '--country', 'Indonesia',
            '--lat', '-8.7278',
            '--lng', '115.4586',
            '--max-depth-feet', '65',
            '--duration-minutes', '51',
            '--note', 'Three reef mantas at cleaning station',
            '--backup'
        ], { encoding: 'utf8' });
        assert.match(addOut, /Created backup/);
        assert.match(addOut, /Added 1 row into "dives"/);
        assert.strictEqual(fs.existsSync(`${spatialDb}.bak`), true);

        // Rejects unpaired --lat without --lng and out-of-range coordinates
        const unpairedRes = spawnSync('node', [
            cliPath, 'add', spatialDb, '--table', 'dives', '--timestamp', '2025-09-11', '--lat', '10.5'
        ], { encoding: 'utf8' });
        assert.notStrictEqual(unpairedRes.status, 0);
        assert.match(unpairedRes.stderr, /--lat and --lng must be provided together/);

        const outOfRangeRes = spawnSync('node', [
            cliPath, 'import', spatialDb, '-', '--table', 'dives', '--lat', '95', '--lng', '10'
        ], { input: 'timestamp,spot\n2025-09-11,Test\n', encoding: 'utf8' });
        assert.notStrictEqual(outOfRangeRes.status, 0);
        assert.match(outOfRangeRes.stderr, /between -90 and 90/);

        const db = new DatabaseSync(spatialDb);
        const dives = db.prepare('SELECT dive_number, spot, lat, lng, max_depth_meters, note, source FROM dives ORDER BY dive_number ASC').all();
        const visit = db.prepare('SELECT name, lat, lng FROM visits').get();
        db.close();

        assert.strictEqual(dives.length, 3);
        assert.strictEqual(dives[0].dive_number, 201);
        assert.strictEqual(dives[0].lat, -18.1416);
        assert.strictEqual(dives[0].lng, -178.4419);
        assert.strictEqual(dives[1].dive_number, 202);
        assert.strictEqual(dives[1].lat, -17.75);
        assert.strictEqual(dives[1].lng, 177.05);
        assert.strictEqual(dives[2].dive_number, 203);
        assert.strictEqual(dives[2].lat, -8.7278);
        assert.strictEqual(dives[2].lng, 115.4586);
        assert.strictEqual(dives[2].max_depth_meters, 19.81); // 65 ft -> 19.81 m
        assert.strictEqual(dives[2].source, 'manual');

        assert.strictEqual(visit.name, 'Shibuya Crossing');
        assert.strictEqual(visit.lat, 35.658);
        assert.strictEqual(visit.lng, 139.7016);
    });
});
