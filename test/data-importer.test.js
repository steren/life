import { test, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

import { dbService } from '../src/db.js';
import { DataImporter } from '../src/services/data-importer.js';
import {
    getCalendarEventsInRange,
    getDaysWithData,
    getEnergyOldestDate,
    getPlaceVisitsInRange
} from '../src/services/data-repository.js';

const testDbPath = path.resolve(import.meta.dirname, '../test_importer_temp.sqlite');

before(async () => {
    if (fs.existsSync(testDbPath)) {
        fs.unlinkSync(testDbPath);
    }
    await dbService.connectNode(testDbPath);
});

after(() => {
    if (fs.existsSync(testDbPath)) {
        fs.unlinkSync(testDbPath);
    }
});

test('DataImporter schema, deduplication, and multi-source handling', async (t) => {

    await t.test('preserves identical same-day transactions, creates accounts dynamically, and records account_balances', async () => {
        const csv = [
            'Account Number,Post Date,Check,Description,Debit,Credit,Status,Balance',
            '"******3444",12/30/2025,,"ACH Debit Coffee Shop",5.50,,Posted,100.00',
            '"******3444",12/30/2025,,"ACH Debit Coffee Shop",5.50,,Posted,94.50',
            '"******3444",12/30/2025,,"ACH Debit Grocery Store",88.60,,Posted,5.90',
            '"******9999",12/30/2025,,"Transfer In",,250.00,Posted,1250.00'
        ].join('\n');

        await DataImporter.import('AccountHistory.csv', csv);

        let rows = dbService.query("SELECT * FROM transactions WHERE description = 'ACH Debit Coffee Shop'");
        assert.strictEqual(rows.length, 2, 'Both identical coffee purchases should be stored');
        assert.strictEqual(rows[0].amount_cents, -550);

        // Re-importing the same file must not collapse nor duplicate them
        await DataImporter.import('AccountHistory.csv', csv);

        rows = dbService.query("SELECT * FROM transactions WHERE description = 'ACH Debit Coffee Shop'");
        assert.strictEqual(rows.length, 2, 'Re-import should neither collapse nor duplicate');

        const accounts = dbService.query('SELECT * FROM accounts ORDER BY id');
        assert.strictEqual(accounts.length, 2, 'Two distinct account numbers should create two accounts');
        assert.strictEqual(accounts[0].account_number, '******3444');
        assert.strictEqual(accounts[0].balance_cents, 590);
        assert.strictEqual(accounts[1].account_number, '******9999');
        assert.strictEqual(accounts[1].balance_cents, 125000);

        const snaps = dbService.query('SELECT * FROM account_balances ORDER BY account_id');
        assert.strictEqual(snaps.length, 2);
    });

    await t.test('preserves multiple servings logged at the same time and stays idempotent', async () => {
        const csv = [
            'Day,Time,Group,Food Name,Amount,Energy (kcal),Category',
            '2026-02-07,08:00 AM,Breakfast,"Oatmeal","1 cup",150.0,"Grains"',
            '2026-02-07,08:00 AM,Breakfast,"Coffee","1 cup",5.0,"Beverages"',
            '2026-02-07,08:00 AM,Breakfast,"Coffee","1 cup",5.0,"Beverages"'
        ].join('\n');

        await DataImporter.import('servings.csv', csv);

        let rows = dbService.query('SELECT * FROM nutrition_servings');
        assert.strictEqual(rows.length, 3, 'Same-time servings should all be stored');

        await DataImporter.import('servings.csv', csv);

        rows = dbService.query('SELECT * FROM nutrition_servings');
        assert.strictEqual(rows.length, 3, 'Re-import should neither collapse nor duplicate servings');
    });

    await t.test('merges PGE and Tesla data for the same hour with combined provenance', async () => {
        const pgeCsv = [
            'TYPE,DATE,START TIME,END TIME,IMPORT (kWh),EXPORT (kWh),COST,NOTES',
            'Electric usage,2025-03-01,00:00,00:59,0.46,0.00,$0.16'
        ].join('\n');
        const teslaCsv = [
            'Date time,Home (kWh),Vehicle (kWh),From Powerwall (kWh),Solar Energy (kWh),From Grid (kWh),To Grid (kWh)',
            '2025-03-01T00:00:00,1.2,0.0,0.5,0.0,0.4,0.0'
        ].join('\n');

        await DataImporter.import('pge.csv', pgeCsv);
        await DataImporter.import('tesla.csv', teslaCsv);

        const ts = new Date('2025-03-01T00:00:00').getTime();
        const rows = dbService.query('SELECT * FROM electricity_hourly WHERE timestamp = ?', [ts]);
        assert.strictEqual(rows.length, 1, 'PGE and Tesla data should merge into one hourly row');
        assert.strictEqual(rows[0].cost_usd, 0.16, 'PGE cost_usd should survive the Tesla import');
        assert.strictEqual(rows[0].home_consumption_kwh, 1.2, 'Tesla data should be merged in');
        assert.strictEqual(rows[0].source, 'pge,tesla', 'Both sources should be recorded in provenance');
        assert.strictEqual(getEnergyOldestDate(), '2025-03-01');
    });

    await t.test('deduplicates within-batch duplicates and preserves user notes on re-import', async () => {
        const weightCsv = [
            'Date,"Weight (kg)","Fat mass (kg)","Bone mass (kg)","Muscle mass (kg)","Hydration (kg)",Comments',
            '"2025-05-10 08:00:00",72.0,12.0,3.1,54.0,40.0,""',
            '"2025-05-10 08:00:00",72.4,12.1,3.1,54.2,40.1,""'
        ].join('\n');

        const res = await DataImporter.import('weight.csv', weightCsv, { provider: 'withings' });
        assert.strictEqual(res.errors, 0);

        const ts = new Date('2025-05-10 08:00:00').getTime();
        let rows = dbService.query('SELECT * FROM weight WHERE timestamp = ?', [ts]);
        assert.strictEqual(rows.length, 1, 'Within-file duplicate timestamp should update in place');
        assert.strictEqual(rows[0].weight_kg, 72.4);

        // User edits note in the UI
        dbService.query('UPDATE weight SET note = ? WHERE id = ?', ['My custom user note', rows[0].id]);

        // Re-importing the file must not erase the user's note
        await DataImporter.import('weight.csv', weightCsv, { provider: 'withings' });
        rows = dbService.query('SELECT * FROM weight WHERE timestamp = ?', [ts]);
        assert.strictEqual(rows[0].note, 'My custom user note');

        // A second provider at the exact same timestamp coexists without overwriting Withings
        dbService.query(
            'INSERT INTO weight (timestamp, weight_kg, source) VALUES (?, ?, ?)',
            [ts, 72.6, 'manual']
        );
        rows = dbService.query('SELECT * FROM weight WHERE timestamp = ? ORDER BY source', [ts]);
        assert.strictEqual(rows.length, 2, 'Different sources at the same timestamp coexist');
    });

    await t.test('supports multi-day place_visits and recurring RRULE calendar expansion', async () => {
        const startIso = new Date(2025, 6, 10, 15, 0, 0).toISOString();
        const endIso = new Date(2025, 6, 12, 10, 0, 0).toISOString();
        const timelineJson = JSON.stringify({
            semanticSegments: [
                {
                    startTime: startIso,
                    endTime: endIso,
                    visit: {
                        topCandidate: {
                            name: 'Mountain Lodge',
                            placeLocation: { latLng: '39.0968,-120.0324' }
                        }
                    }
                }
            ]
        });
        await DataImporter.import('timeline.json', timelineJson);

        const midDayStart = new Date(2025, 6, 11, 0, 0, 0).getTime();
        const midDayEnd = new Date(2025, 6, 11, 23, 59, 59).getTime();
        const visits = getPlaceVisitsInRange(midDayStart, midDayEnd);
        assert.strictEqual(visits.length, 1, 'Multi-day visit should appear on intermediate day');
        assert.strictEqual(visits[0].name, 'Mountain Lodge');

        const days = getDaysWithData(
            [{ table: 'place_visits' }],
            new Date(2025, 6, 9, 0, 0, 0).getTime(),
            new Date(2025, 6, 13, 23, 59, 59).getTime()
        );
        assert.deepStrictEqual(days, ['2025-07-12', '2025-07-11', '2025-07-10']);

        const ics = [
            'BEGIN:VCALENDAR',
            'VERSION:2.0',
            'BEGIN:VEVENT',
            'UID:weekly-sync@example.com',
            'DTSTART:20250804T160000Z',
            'DTEND:20250804T163000Z',
            'RRULE:FREQ=WEEKLY;COUNT=3',
            'SUMMARY:Weekly Sync',
            'END:VEVENT',
            'END:VCALENDAR'
        ].join('\r\n');
        await DataImporter.import('recurring.ics', ics);

        const stored = dbService.query("SELECT * FROM calendar_events WHERE uid = 'weekly-sync@example.com'");
        assert.strictEqual(stored.length, 1, 'Recurring rule is stored as a single template row');

        const expanded = getCalendarEventsInRange(
            Date.parse('2025-08-01T00:00:00Z'),
            Date.parse('2025-08-31T23:59:59Z'),
            'ASC'
        );
        assert.strictEqual(expanded.length, 3, 'RRULE expands into 3 weekly occurrences');
    });

    await t.test('supports explicit --provider overrides for every registered importer', async () => {
        const providers = [
            'pge', 'tesla', 'sfcu', 'withings', 'cronometer',
            'google_timeline', 'google-timeline', 'flume', 'spotify',
            'divelog', 'google_calendar', 'twitter'
        ];
        for (const p of providers) {
            assert.ok(DataImporter.resolveProvider(p), `resolveProvider should resolve "${p}"`);
        }

        const flumeRes = await DataImporter.import('water.csv', 'datetime,liters\n2025-05-01 00:00:00,420.5', { provider: 'flume' });
        assert.strictEqual(flumeRes.success, 1);

        const spotifyJson = JSON.stringify([{
            ts: '2025-05-01T15:00:00Z',
            ms_played: 180000,
            master_metadata_track_name: 'Test Song',
            master_metadata_album_artist_name: 'Test Artist',
            master_metadata_album_album_name: 'Test Album',
            spotify_track_uri: 'spotify:track:123'
        }]);
        const spotifyRes = await DataImporter.import('spotify.json', spotifyJson, { provider: 'spotify' });
        assert.strictEqual(spotifyRes.success, 1);
    });
});
