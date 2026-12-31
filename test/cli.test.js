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

    await t.test('import with --demo flag should seed accounts and notes on --table imports', () => {
        const diveLogsSample = path.join(samplesDir, 'health/dive-logs.csv');
        execFileSync('node', [cliPath, 'import', testDbPath, diveLogsSample, '--table', 'dives', '--source', 'divelog', '--demo'], { stdio: 'pipe' });

        const db = new DatabaseSync(testDbPath);
        const accounts = db.prepare('SELECT count(*) as count FROM accounts').get();
        assert.strictEqual(accounts.count, 4, 'Accounts should be seeded');

        const diveWithNote = db.prepare('SELECT note FROM dives WHERE dive_number = 109').get();
        assert.ok(diveWithNote, 'Should find dive 109');
        assert.match(diveWithNote.note, /Amazing dive!/, 'Note should match 2025 dive note');

        db.close();
    });

    await t.test('schema command lists all 21 importable tables and per-table columns + unit helpers', () => {
        const listOut = execFileSync('node', [cliPath, 'schema'], { encoding: 'utf8' });
        for (const tbl of ['electricity_hourly', 'dives', 'accounts', 'transactions', 'nutrition_daily', 'calendar_events', 'posts']) {
            assert.ok(listOut.includes(tbl), `schema list should include ${tbl}`);
        }

        const diveSchemaOut = execFileSync('node', [cliPath, 'schema', 'dives'], { encoding: 'utf8' });
        assert.match(diveSchemaOut, /max_depth_meters/);
        assert.match(diveSchemaOut, /_max_depth_feet/);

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

        // 1. Importing exported transactions.csv directly into a fresh empty DB (where account_id=1 does not exist yet)
        // resolves/creates a valid account without violating foreign_keys!
        const orphanSafeDb = path.join(dir, 'orphan_safe.sqlite');
        execFileSync('node', [
            cliPath, 'import', orphanSafeDb, path.join(exportDir, 'transactions.csv'), '--table', 'transactions'
        ], { encoding: 'utf8' });
        execFileSync('node', [cliPath, 'verify', orphanSafeDb], { encoding: 'utf8' });

        // 2. Importing accounts.csv then transactions.csv preserves exact amount_cents (not multiplied by 100!) and per-row source
        const roundTripDb = path.join(dir, 'roundtrip.sqlite');
        execFileSync('node', [
            cliPath, 'import', roundTripDb, path.join(exportDir, 'accounts.csv'), '--table', 'accounts'
        ], { encoding: 'utf8' });
        execFileSync('node', [
            cliPath, 'import', roundTripDb, path.join(exportDir, 'transactions.csv'), '--table', 'transactions'
        ], { encoding: 'utf8' });
        execFileSync('node', [cliPath, 'verify', roundTripDb], { encoding: 'utf8' });

        const db = new DatabaseSync(roundTripDb);
        const accs = db.prepare('SELECT * FROM accounts').all();
        assert.strictEqual(accs.length, 1);
        assert.strictEqual(accs[0].name, 'Amex Gold');

        const txs = db.prepare('SELECT * FROM transactions ORDER BY timestamp ASC').all();
        assert.strictEqual(txs.length, 2);
        assert.strictEqual(txs[0].amount_cents, -675);
        assert.strictEqual(txs[0].transaction_id, 'AMX-1');
        assert.strictEqual(txs[0].source, 'amex_agent');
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
});
