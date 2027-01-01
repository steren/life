import { test, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

import { dbService } from '../src/db.js';
import { DataImporter } from '../src/services/data-importer.js';
import {
    getCalendarEventsInRange,
    getDaysWithData,
    getElectricitySeries,
    getEnergyDailySeries,
    getEnergyLocations,
    getEnergyOldestDate,
    getPlaceVisitsInRange,
    getAccountTransactionCounts,
    getSteps,
    getTablePage,
    getTableRowCounts,
    getTimeSeriesData,
    getTimestampRangeData,
    getTransactionsPage,
    tableHasPositive
} from '../src/services/data-repository.js';
import { buildTableMappingConfigForCsv } from '../src/utils/custom-csv-mapper.js';
import { formatDurationBreakdown } from '../src/utils/math.js';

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

    await t.test('preserves identical same-day transactions, sets account labels directly, and records balances', async () => {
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
        assert.strictEqual(rows[0].account, 'SFCU ******3444');
        assert.strictEqual('balance_cents' in rows[0], false);

        // Re-importing the same file must not collapse nor duplicate them
        await DataImporter.import('AccountHistory.csv', csv);

        rows = dbService.query("SELECT * FROM transactions WHERE description = 'ACH Debit Coffee Shop'");
        assert.strictEqual(rows.length, 2, 'Re-import should neither collapse nor duplicate');

        const snaps = dbService.query('SELECT * FROM balances ORDER BY account ASC');
        assert.strictEqual(snaps.length, 2, 'Two distinct accounts should record two closing balance snapshots');
        assert.strictEqual(snaps[0].account, 'SFCU ******3444');
        assert.strictEqual(snaps[0].balance_cents, 590);
        assert.strictEqual(snaps[1].account, 'SFCU ******9999');
        assert.strictEqual(snaps[1].balance_cents, 125000);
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

    await t.test('supports multi-day visits and recurring RRULE calendar expansion', async () => {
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
            [{ table: 'visits' }],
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
            'pge', 'tesla', 'sfcu', 'amex', 'sg', 'withings', 'cronometer',
            'google_timeline', 'google-timeline', 'flume', 'spotify',
            'google_calendar', 'twitter'
        ];
        for (const p of providers) {
            assert.ok(DataImporter.resolveProvider(p), `resolveProvider should resolve "${p}"`);
        }
        assert.strictEqual(DataImporter.resolveProvider('divelog'), null, 'DiveLogImporter should no longer be a built-in provider');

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

    await t.test('sniffs extensionless JSON files, preserves PG&E hourly grid flows against daily Tesla exports, and orders same-day balances', async () => {
        // 1. Extensionless JSON file (no .json suffix)
        const extensionlessTimeline = JSON.stringify({
            rawSignals: [
                {
                    position: {
                        LatLng: '37.3861,-122.0839',
                        accuracyMm: 6200,
                        altitudeMeters: 24,
                        timestamp: '2025-04-10T18:00:00Z'
                    }
                }
            ]
        });
        const tlRes = await DataImporter.import('TimelineExport', extensionlessTimeline);
        assert.strictEqual(tlRes.success, 1, 'Extensionless JSON should auto-detect and import');

        // 2. PG&E hourly grid metering must not be clobbered by a 24-hour Tesla daily summary row
        const pgeDayCsv = [
            'Name,JANE DOE',
            'Account Number,12345',
            '',
            'TYPE,DATE,START TIME,END TIME,IMPORT (kWh),EXPORT (kWh),COST,NOTES',
            'Electric usage,2025-04-15,07:00,07:59,0.50,0.00,$0.18,',
            'Electric usage,2025-04-15,08:00,08:59,0.40,0.00,$0.15,Morning read',
            'Electric usage,2025-04-16,08:00,08:59,0.42,0.00,$0.16,'
        ].join('\n');
        const teslaDailyCsv = [
            'Date time,Home (kWh),Vehicle (kWh),From Powerwall (kWh),Solar Energy (kWh),From Grid (kWh),To Grid (kWh)',
            '2025-04-15 08:00:00,24.5,0.0,0.0,38.0,2.0,15.5',
            '2025-04-16 08:00:00,22.0,0.0,0.0,35.0,1.5,14.5'
        ].join('\n');

        await DataImporter.import('pge_april.csv', pgeDayCsv);
        await DataImporter.import('tesla_daily_data', teslaDailyCsv);

        const apr15Eight = new Date('2025-04-15T08:00:00').getTime();
        const mergedElec = dbService.query('SELECT * FROM electricity_hourly WHERE timestamp = ?', [apr15Eight]);
        assert.strictEqual(mergedElec.length, 1);
        assert.strictEqual(mergedElec[0].solar_kwh, 38.0, 'Tesla daily solar should merge in');
        assert.strictEqual(mergedElec[0].grid_import_kwh, 0.40, 'PG&E hourly grid_import_kwh must not be overwritten by 24h Tesla total');
        assert.strictEqual(mergedElec[0].grid_export_kwh, 0.00, 'PG&E hourly grid_export_kwh must not be overwritten by 24h Tesla total');
        assert.strictEqual(mergedElec[0].note, 'Morning read', 'PG&E NOTES column should survive merge');
        assert.strictEqual(mergedElec[0].source, 'pge,tesla');

        // 3. Single-day newest-first bank CSV with Pending row on top: closing Posted balance wins
        const singleDayBankCsv = [
            'Account Number,Post Date,Check,Description,Debit,Credit,Status,Balance',
            '"******7777",12/01/2025,,"Card Hold",10.00,,Pending,490.00',
            '"******7777",12/01/2025,,"Evening Dinner",50.00,,Posted,500.00',
            '"******7777",12/01/2025,,"Morning Payroll",,300.00,Posted,550.00'
        ].join('\n');
        await DataImporter.import('SingleDay.csv', singleDayBankCsv);

        const bal7777 = dbService.query("SELECT * FROM balances WHERE account = 'SFCU ******7777'");
        assert.strictEqual(bal7777.length, 1);
        assert.strictEqual(bal7777[0].balance_cents, 50000, 'Posted closing balance ($500.00) should win over Pending ($490) and morning ($550)');
    });

    await t.test('ties energy & water data to explicit/preamble locations without auto-guessing, cleans up prior unlocated rows, and avoids fake 0 kWh solar on PG&E rows', async () => {
        await dbService.connectBytes(null);

        const teslaFirstCsv = [
            'Date time,Home (kWh),Vehicle (kWh),From Powerwall (kWh),Solar Energy (kWh)',
            '2025-09-01 12:00:00,2.5,0.0,0.0,6.2',
            '2025-09-01 13:00:00,3.1,0.0,0.0,6.8'
        ].join('\n');

        const pgeWithPreamble = [
            'Name,JANE DOE',
            'Address,"742 HILO AVE, PALO ALTO CA 94301"',
            'Account Number,1234567890',
            'Service,Service 1',
            '',
            'TYPE,DATE,START TIME,END TIME,IMPORT (kWh),EXPORT (kWh),COST,NOTES',
            'Electric usage,2025-09-01,11:00,11:59,0.55,0.00,$0.22,',
            'Electric usage,2025-09-01,12:00,12:59,0.20,3.70,$0.08,'
        ].join('\n');

        // 1. parsedNeedsEnergyLocation flags BOTH locationless exports AND exports whose embedded
        //    location does not prefix-match any existing database location (never importing raw file locations)
        const parsedTesla = await DataImporter.parseAndMap('data', teslaFirstCsv);
        assert.strictEqual(DataImporter.parsedNeedsEnergyLocation(parsedTesla), true);
        assert.strictEqual(DataImporter.parsedNeedsEnergyLocation(parsedTesla, { location: '742 HILO AVE, PALO ALTO CA 94301' }), false);

        const parsedPge = await DataImporter.parseAndMap('pge_sept.csv', pgeWithPreamble);
        assert.strictEqual(DataImporter.parsedNeedsEnergyLocation(parsedPge), true);
        assert.deepStrictEqual(DataImporter.extractParsedEnergyFileLocations(parsedPge), ['742 HILO AVE, PALO ALTO CA 94301']);

        // requireEnergyLocation aborts cleanly when location is missing or unmatched
        const rejected = await DataImporter.commitParsedImport('data', parsedTesla, { requireEnergyLocation: true });
        assert.strictEqual(rejected.reason, 'location_required');
        assert.strictEqual(rejected.success, 0);

        const rejectedPge = await DataImporter.commitParsedImport('pge_sept.csv', parsedPge, { requireEnergyLocation: true });
        assert.strictEqual(rejectedPge.reason, 'location_required');
        assert.strictEqual(rejectedPge.success, 0);

        // 2. If an older database had unlocated (`location IS NULL`) Tesla rows, re-importing Tesla
        //    with the chosen location cleans up those orphaned rows and merges cleanly with PG&E
        //    even when `skipUnchangedFiles` is enabled.
        await DataImporter.import('data', teslaFirstCsv);
        assert.strictEqual(
            dbService.query('SELECT COUNT(*) AS cnt FROM electricity_hourly WHERE location IS NULL')[0].cnt,
            2
        );

        await DataImporter.import('pge_sept.csv', pgeWithPreamble, { location: '742 HILO AVE, PALO ALTO CA 94301' });
        assert.deepStrictEqual(DataImporter.listEnergyLocationsInDb(), ['742 HILO AVE, PALO ALTO CA 94301']);
        // Once an existing DB location prefix-matches, parsedNeedsEnergyLocation returns false
        assert.strictEqual(DataImporter.parsedNeedsEnergyLocation(parsedPge), false);

        // PG&E-only 11:00 hour stores NULL (not 0) for solar_kwh and home_consumption_kwh
        const elevenAmTs = new Date('2025-09-01T11:00:00').getTime();
        const pgeOnlyRow = dbService.query('SELECT * FROM electricity_hourly WHERE timestamp = ?', [elevenAmTs])[0];
        assert.strictEqual(pgeOnlyRow.solar_kwh, null);
        assert.strictEqual(pgeOnlyRow.home_consumption_kwh, null);

        // Re-importing identical Tesla file with explicit location + skipUnchangedFiles must NOT be skipped
        // because the prior batch left unlocated rows.
        const fixedTeslaRes = await DataImporter.import('data', teslaFirstCsv, {
            location: '742 HILO AVE, PALO ALTO CA 94301',
            skipUnchangedFiles: true
        });
        assert.strictEqual(fixedTeslaRes.success, 2);
        assert.deepStrictEqual(fixedTeslaRes.energyLocations, ['742 HILO AVE, PALO ALTO CA 94301']);
        assert.strictEqual(
            dbService.query('SELECT COUNT(*) AS cnt FROM electricity_hourly WHERE location IS NULL')[0].cnt,
            0,
            'Orphaned unlocated Tesla rows should be cleaned up on located re-import'
        );

        const noonTs = new Date('2025-09-01T12:00:00').getTime();
        const onePmTs = new Date('2025-09-01T13:00:00').getTime();
        const hiloRows = dbService.query('SELECT * FROM electricity_hourly ORDER BY timestamp ASC');
        assert.strictEqual(hiloRows.length, 3);
        assert.strictEqual(hiloRows[1].timestamp, noonTs);
        assert.strictEqual(hiloRows[1].location, '742 HILO AVE, PALO ALTO CA 94301');
        assert.strictEqual(hiloRows[1].solar_kwh, 6.2);
        assert.strictEqual(hiloRows[1].grid_export_kwh, 3.7);
        assert.strictEqual(hiloRows[1].source, 'pge,tesla');
        assert.strictEqual(hiloRows[2].timestamp, onePmTs);
        assert.strictEqual(hiloRows[2].location, '742 HILO AVE, PALO ALTO CA 94301');

        // 3. Flume water CSV imported with explicit chosen location attaches to that property
        await DataImporter.import('flume_sept.csv', 'datetime,liters\n2025-09-01 00:00:00,512.4', {
            location: '742 HILO AVE, PALO ALTO CA 94301'
        });
        const waterRows = dbService.query('SELECT * FROM water_daily');
        assert.strictEqual(waterRows.length, 1);
        assert.strictEqual(waterRows[0].location, '742 HILO AVE, PALO ALTO CA 94301');

        // 4. Second property at the exact same timestamp requires explicit/prompted location (does not match Property 1)
        //    and coexists cleanly without overwriting Property 1
        const cabinPge = [
            'Name,JANE DOE',
            'Address,"88 TAHOE CABIN RD, TRUCKEE CA 96161"',
            '',
            'TYPE,DATE,START TIME,END TIME,IMPORT (kWh),EXPORT (kWh),COST,NOTES',
            'Electric usage,2025-09-01,12:00,12:59,1.80,0.00,$0.65,Cabin heater'
        ].join('\n');
        const parsedCabin = await DataImporter.parseAndMap('pge_cabin.csv', cabinPge);
        assert.strictEqual(DataImporter.parsedNeedsEnergyLocation(parsedCabin), true);
        await DataImporter.import('pge_cabin.csv', cabinPge, { location: '88 TAHOE CABIN RD, TRUCKEE CA 96161' });

        const locs = getEnergyLocations();
        assert.strictEqual(locs.length, 2);
        assert.ok(locs.includes('742 HILO AVE, PALO ALTO CA 94301'));
        assert.ok(locs.includes('88 TAHOE CABIN RD, TRUCKEE CA 96161'));

        const hiloOnly = getElectricitySeries('2025-09-01', '2025-09-01', { location: '742 HILO AVE, PALO ALTO CA 94301' });
        const cabinOnly = getElectricitySeries('2025-09-01', '2025-09-01', { location: '88 TAHOE CABIN RD, TRUCKEE CA 96161' });
        const allCombined = getElectricitySeries('2025-09-01', '2025-09-01');
        assert.strictEqual(hiloOnly.length, 3);
        assert.strictEqual(cabinOnly.length, 1);
        assert.strictEqual(cabinOnly[0].solar_kwh, null, 'PG&E cabin row has NULL solar_kwh');
        assert.strictEqual(allCombined.length, 3, 'All Locations sums concurrent timestamps across properties');
        const noonCombined = allCombined.find(r => r.timestamp === noonTs);
        assert.strictEqual(Math.round(noonCombined.cost_usd * 100) / 100, 0.73);

        const waterFiltered = getEnergyDailySeries('water_daily', '2025-09-01', '2025-09-01', { location: '88 TAHOE CABIN RD, TRUCKEE CA 96161' });
        assert.strictEqual(waterFiltered.length, 0);

        // 5. Google Timeline visits do NOT leak into energy locations when Tesla is imported without location
        await dbService.connectBytes(null);
        await DataImporter.import('takeout.json', JSON.stringify({
            timelineObjects: [
                {
                    placeVisit: {
                        location: {
                            latitudeE7: 374419000,
                            longitudeE7: -1221430000,
                            placeId: 'ChIJ_HOME_123',
                            name: 'Home Base',
                            address: '500 UNIVERSITY AVE, PALO ALTO CA',
                            semanticType: 'TYPE_HOME'
                        },
                        duration: { startTimestamp: '2025-08-01T00:00:00.554Z', endTimestamp: '2025-08-01T08:00:00.121Z' }
                    }
                },
                {
                    activitySegment: {
                        duration: { startTimestamp: '2025-08-01T08:00:00.888Z', endTimestamp: '2025-08-01T08:25:00.432Z' },
                        distance: 4200,
                        activities: [{ activityType: 'IN_VEHICLE', probability: 90 }],
                        transitPath: {
                            name: 'Caltrain',
                            transitStops: [
                                { latitudeE7: 374430000, longitudeE7: -1221650000, placeId: 'ChIJPaloAltoCaltrain', name: 'Palo Alto Station', address: 'Palo Alto, CA' },
                                { latitudeE7: 373940000, longitudeE7: -1220760000, placeId: 'ChIJMtnViewCaltrain', name: 'Mountain View Station', address: 'Mountain View, CA' }
                            ]
                        }
                    }
                }
            ]
        }));
        await DataImporter.import('tesla_only.csv', teslaFirstCsv);
        const unlocatedElec = dbService.query('SELECT location FROM electricity_hourly');
        assert.strictEqual(unlocatedElec[0].location, null);

        // 6. Cross-export deduplication + place_id enrichment:
        //    - Re-migrated 2025-08-01 visit & travel with whole-second (.000) truncated timestamps and shifted centroid
        //      merge into the existing 2023 Takeout rows without duplicating!
        //    - Newer 2025-12-20 visit to ChIJ_HOME_123 and ChIJMtnViewCaltrain (from transitStops catalog!) inherit name & address!
        await DataImporter.import('ondevice_timeline.json', JSON.stringify({
            semanticSegments: [
                {
                    startTime: '2025-08-01T00:00:00.000Z',
                    endTime: '2025-08-01T08:00:00.000Z',
                    visit: {
                        topCandidate: {
                            placeId: 'ChIJ_HOME_123',
                            semanticType: 'INFERRED_HOME',
                            placeLocation: { latLng: '37.4419120°, -122.1430150°' }
                        }
                    }
                },
                {
                    startTime: '2025-08-01T08:00:00.000Z',
                    endTime: '2025-08-01T08:25:00.000Z',
                    activity: {
                        distanceMeters: 4215,
                        topCandidate: { type: 'IN_TRAIN', probability: 0.98 },
                        start: { latLng: '37.4430°, -122.1650°' },
                        end: { latLng: '37.3940°, -122.0760°' }
                    }
                },
                {
                    startTime: '2025-12-20T18:00:00-08:00',
                    endTime: '2025-12-21T08:00:00-08:00',
                    visit: {
                        topCandidate: {
                            placeId: 'ChIJ_HOME_123',
                            semanticType: 'INFERRED_HOME',
                            placeLocation: { latLng: '37.4419°, -122.1430°' }
                        }
                    }
                },
                {
                    startTime: '2025-12-21T09:00:00-08:00',
                    endTime: '2025-12-21T09:15:00-08:00',
                    visit: {
                        topCandidate: {
                            placeId: 'ChIJMtnViewCaltrain',
                            semanticType: 'SEARCHED_ADDRESS',
                            placeLocation: { latLng: '37.3940°, -122.0760°' }
                        }
                    }
                }
            ]
        }));
        const allVisits = dbService.query('SELECT * FROM visits ORDER BY timestamp ASC');
        assert.strictEqual(allVisits.length, 3, 'Same-second .554Z and .000Z August visit must merge into 1 row, not 2');
        assert.strictEqual(allVisits[0].name, 'Home Base');
        assert.strictEqual(allVisits[0].semantic_type, 'TYPE_HOME');
        assert.strictEqual(allVisits[1].name, 'Home Base');
        assert.strictEqual(allVisits[1].address, '500 UNIVERSITY AVE, PALO ALTO CA');
        assert.strictEqual(allVisits[2].name, 'Mountain View Station', 'Transit stop catalog backfills name onto later on-device visit');

        const allTravels = dbService.query('SELECT * FROM travels');
        assert.strictEqual(allTravels.length, 1, 'Same-second .888Z and .000Z August travel must merge into 1 row');
        assert.strictEqual(allTravels[0].transit_line, 'Caltrain');
        assert.strictEqual(allTravels[0].from_stop, 'Palo Alto Station');
        assert.strictEqual(allTravels[0].activity_type, 'IN_TRAIN');

        // 6. Readable row error details on partial CSV failures + column-header sorting in getTablePage
        const partialCsv = [
            'Date,Libellé,Montant',
            '2025-09-10,BOULANGERIE,-12,50',
            '2025-09-11, SALAIRE ,2500,00',
            ',TOTAL SELON SOGE,2487,50'
        ].join('\n');
        const mapCfg = buildTableMappingConfigForCsv(partialCsv, 'transactions', {
            delimiter: ',',
            defaultCurrency: 'EUR',
            accountName: 'SG Checking',
            columnOverrides: [
                { csvColumn: 'Date', targetField: 'timestamp' },
                { csvColumn: 'Libellé', targetField: 'description' },
                { csvColumn: 'Montant', targetField: '_amount_major' }
            ]
        });
        // Note: comma delimiter with unquoted "-12,50" splits columns; use semicolon like French SG sheet
        const sgSheetCsv = [
            'Date;Libellé;Détail de l\'écriture;Montant',
            '2025-09-10;CARTE X4410;CARTE X4410 BOULANGERIE PARIS;-12,50',
            '2025-09-11;VIR RECU;VIR RECU SALAIRE SEPTEMBRE;2500,00',
            '2025-09-12;Missing data;;'
        ].join('\n');
        const sgCfg = buildTableMappingConfigForCsv(sgSheetCsv, 'transactions', {
            filename: 'Comptes Société Générale - Societe Generale - Compte Courant.csv',
            defaultCurrency: 'EUR',
            accountName: 'SG Checking'
        });
        assert.strictEqual(sgCfg.ok, true);
        assert.strictEqual(
            sgCfg.config.source,
            'comptes_societe_generale_societe_generale_compte_courant_csv'
        );
        assert.strictEqual(sgCfg.config.columnMap["Détail de l'écriture"], 'description', 'Should prefer Détail de l\'écriture over Libellé as description');

        // Default atomic validation: when 1 row fails, 0 rows are committed and validRows count is returned
        const abortedRes = await DataImporter.import('sg-sheet.csv', sgSheetCsv, { customMapping: sgCfg.config });
        assert.strictEqual(abortedRes.reason, 'row_errors_aborted');
        assert.strictEqual(abortedRes.success, 0);
        assert.strictEqual(abortedRes.validRows, 2);
        assert.strictEqual(abortedRes.errors, 1);
        assert.ok(Array.isArray(abortedRes.errorDetails) && abortedRes.errorDetails.length === 1);
        assert.match(abortedRes.errorDetails[0], /Row 4: Missing or invalid transaction amount \(empty\).*Missing data/);
        assert.strictEqual(dbService.query('SELECT COUNT(*) AS cnt FROM transactions')[0].cnt, 0, 'Atomic default must not write partial rows');

        // Opting into skipInvalidRows ("Import 2 valid rows") commits valid rows and skips the invalid row
        const validOnlyRes = await DataImporter.import('sg-sheet.csv', sgSheetCsv, {
            customMapping: sgCfg.config,
            skipInvalidRows: true
        });
        assert.strictEqual(validOnlyRes.success, 2);
        assert.strictEqual(validOnlyRes.skippedInvalidRows, 1);
        assert.strictEqual(validOnlyRes.errors, 0);
        assert.deepStrictEqual(validOnlyRes.importedTables, [{ table: 'transactions', count: 2 }]);
        assert.deepStrictEqual(validOnlyRes.accountNames, ['SG Checking']);
        assert.strictEqual(validOnlyRes.minDate, '2025-09-10');
        assert.strictEqual(validOnlyRes.maxDate, '2025-09-11');

        // Out-of-range queries report allTimeRows + span so Finance & Data Explorer never appear empty silently
        const futureTxPage = getTransactionsPage({ startDate: '2026-01-01', endDate: '2026-12-31' });
        assert.strictEqual(futureTxPage.totalRows, 0);
        assert.strictEqual(futureTxPage.allTimeRows, 2);
        assert.strictEqual(futureTxPage.allTimeMinDate, '2025-09-10');
        assert.strictEqual(futureTxPage.allTimeMaxDate, '2025-09-11');

        const futureRawPage = getTablePage('transactions', { startDate: '2026-01-01', endDate: '2026-12-31' });
        assert.strictEqual(futureRawPage.totalRows, 0);
        assert.strictEqual(futureRawPage.allTimeRows, 2);
        assert.strictEqual(futureRawPage.allTimeMinDate, '2025-09-10');
        assert.strictEqual(futureRawPage.allTimeMaxDate, '2025-09-11');

        const tableCounts = getTableRowCounts();
        assert.strictEqual(tableCounts.transactions, 2);
        const acctCounts = getAccountTransactionCounts();
        assert.strictEqual(Array.from(acctCounts.values())[0], 2);

        const sortedAsc = getTablePage('transactions', { sortBy: 'amount_cents', sortDir: 'ASC' });
        assert.strictEqual(sortedAsc.rows[0].amount_cents, -1250);
        assert.strictEqual(sortedAsc.rows[0].description, 'CARTE X4410 BOULANGERIE PARIS');
        const sortedDesc = getTablePage('transactions', { sortBy: 'amount_cents', sortDir: 'DESC' });
        assert.strictEqual(sortedDesc.rows[0].amount_cents, 250000);
        assert.strictEqual(sortedDesc.rows[0].description, 'VIR RECU SALAIRE SEPTEMBRE');

        // 7. Listening duration breakdown (days + hours when >= 24h, hours + min when < 24h)
        assert.deepStrictEqual(formatDurationBreakdown(1497.4 * 3600000), [
            { value: '62', unit: 'days' },
            { value: '9', unit: 'hrs' }
        ]);
        assert.deepStrictEqual(formatDurationBreakdown(5.5 * 3600000), [
            { value: '5', unit: 'hrs' },
            { value: '30', unit: 'min' }
        ]);
        assert.deepStrictEqual(formatDurationBreakdown(42 * 60000), [
            { value: '42', unit: 'min' }
        ]);
    });

    await t.test('normalizes legacy 0-step rows in steps queries to null so charts break cleanly across unworn gaps', async () => {
        dbService.query(
            'INSERT INTO steps (date, count, distance_meters, calories_kcal, passive_calories_kcal, elevation_meters, source) VALUES (?, ?, ?, ?, ?, ?, ?)',
            ['2020-07-01', 0, 0, 0, 1740.5, 0, 'withings']
        );
        dbService.query(
            'INSERT INTO steps (date, count, distance_meters, calories_kcal, passive_calories_kcal, elevation_meters, source) VALUES (?, ?, ?, ?, ?, ?, ?)',
            ['2023-05-01', 6840, 5210.4, 245.2, 1760.0, 48.0, 'withings']
        );

        const series = getTimeSeriesData('steps', '2020-01-01', '2023-12-31', 'ASC');
        assert.strictEqual(series.length, 2);
        assert.strictEqual(series[0].date, '2020-07-01');
        assert.strictEqual(series[0].count, null);
        assert.strictEqual(series[0].distance_meters, null);
        assert.strictEqual(series[0].calories_kcal, null);
        assert.strictEqual(series[0].passive_calories_kcal, 1740.5);
        assert.strictEqual(series[0].elevation_meters, null);

        assert.strictEqual(series[1].date, '2023-05-01');
        assert.strictEqual(series[1].count, 6840);
        assert.strictEqual(series[1].elevation_meters, 48.0);

        const tsSeries = getTimestampRangeData(
            'steps',
            new Date('2020-01-01T00:00:00').getTime(),
            new Date('2020-12-31T23:59:59').getTime(),
            'ASC'
        );
        assert.strictEqual(tsSeries.length, 1);
        assert.strictEqual(tsSeries[0].count, null);

        const stepList = getSteps({ startDate: '2020-01-01', endDate: '2020-12-31' });
        assert.strictEqual(stepList[0].count, null);

        assert.strictEqual(tableHasPositive('steps', 'elevation_meters'), true);
    });

    await t.test('prefix-matches embedded energy file locations against existing database locations', async () => {
        // 1. Unit checks for matchExistingEnergyLocation across directions, ZIP+4, punctuation, and ambiguity
        assert.strictEqual(
            DataImporter.matchExistingEnergyLocation(
                '2342 HILO CT, MOUNTAIN VIEW CA 940403863',
                ['2342 Hilo Ct']
            ),
            '2342 Hilo Ct'
        );
        assert.strictEqual(
            DataImporter.matchExistingEnergyLocation(
                '2342 HILO CT, MOUNTAIN VIEW CA 940403863',
                ['2342 Hilo Ct, Mountain View, CA 94040']
            ),
            '2342 Hilo Ct, Mountain View, CA 94040'
        );
        assert.strictEqual(
            DataImporter.matchExistingEnergyLocation(
                '2342 Hilo Ct, Mountain View, CA 94040',
                ['2342 HILO CT, MOUNTAIN VIEW CA 940403863']
            ),
            '2342 HILO CT, MOUNTAIN VIEW CA 940403863'
        );
        assert.strictEqual(
            DataImporter.matchExistingEnergyLocation(
                '123 MAIN STREET, PALO ALTO CA 94301',
                ['123 Main St']
            ),
            '123 Main St'
        );
        // Must NOT split numbers (other than 5-digit ZIP vs 9-digit ZIP+4) or single-word labels,
        // and must return null whenever no prefix matches (never falling back to raw file location)
        assert.strictEqual(
            DataImporter.matchExistingEnergyLocation('2342 HILO CT, MOUNTAIN VIEW CA 940403863', []),
            null
        );
        assert.strictEqual(
            DataImporter.matchExistingEnergyLocation('100 OAK ST APT 12', ['100 Oak St Apt 1']),
            null
        );
        assert.strictEqual(
            DataImporter.matchExistingEnergyLocation('100 OAK ST APT 1A', ['100 Oak St Apt 1']),
            null
        );
        assert.strictEqual(
            DataImporter.matchExistingEnergyLocation('HOMESTEAD RD, SUNNYVALE CA 94087', ['Home']),
            null
        );
        // Ambiguous prefix matching (>1 existing match) returns null so caller prompts
        assert.strictEqual(
            DataImporter.matchExistingEnergyLocation(
                '100 Main St',
                ['100 Main St Apt A', '100 Main St Apt B']
            ),
            null
        );
        assert.strictEqual(
            DataImporter.matchExistingEnergyLocation(
                '100 MAIN ST APT A, MOUNTAIN VIEW CA 94040',
                ['100 Main St Apt A', '100 Main St Apt B']
            ),
            '100 Main St Apt A'
        );

        // Never directly imports embedded file location when no existing DB location matches
        await dbService.connectBytes(null);
        const pgeUnmatchedCsv = [
            'Name,JANE DOE',
            'Address,"2342 HILO CT, MOUNTAIN VIEW CA 940403863"',
            '',
            'TYPE,DATE,START TIME,END TIME,IMPORT (kWh),EXPORT (kWh),COST,NOTES',
            'Electric usage,2025-10-01,12:00,12:59,0.10,3.50,$0.04,'
        ].join('\n');
        await DataImporter.import('pge_raw.csv', pgeUnmatchedCsv);
        assert.deepStrictEqual(DataImporter.listEnergyLocationsInDb(), [], 'Raw file location must never be imported directly');
        assert.strictEqual(dbService.query('SELECT location FROM electricity_hourly')[0].location, null);

        // 2. End-to-end import: Tesla imported first with short user-entered location, followed by PG&E
        //    electric & gas exports containing full 9-digit ZIP+4 service address preamble
        await dbService.connectBytes(null);

        const teslaCsv = [
            'Date time,Home (kWh),Vehicle (kWh),From Powerwall (kWh),Solar Energy (kWh)',
            '2025-10-01 12:00:00,2.4,0.0,0.0,5.8'
        ].join('\n');
        await DataImporter.import('data', teslaCsv, { location: '2342 Hilo Ct, Mountain View, CA 94040' });

        const pgeCombinedCsv = [
            'Name,JANE DOE',
            'Address,"2342 HILO CT, MOUNTAIN VIEW CA 940403863"',
            'Account Number,8505089847',
            '',
            'TYPE,DATE,START TIME,END TIME,IMPORT (kWh),EXPORT (kWh),COST,NOTES',
            'Electric usage,2025-10-01,12:00,12:59,0.10,3.50,$0.04,',
            'Natural gas usage,2025-10-01,00:00,23:59,1.45,,$3.62,'
        ].join('\n');
        const pgeRes = await DataImporter.import('pge_oct.csv', pgeCombinedCsv, { requireEnergyLocation: true });
        assert.deepStrictEqual(pgeRes.energyLocations, ['2342 Hilo Ct, Mountain View, CA 94040']);
        assert.deepStrictEqual(getEnergyLocations(), ['2342 Hilo Ct, Mountain View, CA 94040']);

        const elecRows = dbService.query('SELECT * FROM electricity_hourly');
        assert.strictEqual(elecRows.length, 1, 'PG&E should merge onto existing prefix-matched Tesla location');
        assert.strictEqual(elecRows[0].location, '2342 Hilo Ct, Mountain View, CA 94040');
        assert.strictEqual(elecRows[0].solar_kwh, 5.8);
        assert.strictEqual(elecRows[0].grid_export_kwh, 3.5);
        assert.strictEqual(elecRows[0].source, 'pge,tesla');

        const gasRows = dbService.query('SELECT * FROM gas_daily');
        assert.strictEqual(gasRows.length, 1);
        assert.strictEqual(gasRows[0].location, '2342 Hilo Ct, Mountain View, CA 94040');

        // 3. Reverse direction: DB has full address from confirmed import, incoming energy file has shorter prefix
        await dbService.connectBytes(null);
        await DataImporter.import('pge_oct.csv', pgeCombinedCsv, {
            location: '2342 Hilo Ct, Mountain View, CA 94040',
            requireEnergyLocation: true
        });

        const flumeWithShortLoc = [
            'datetime,location,liters',
            '2025-10-01 00:00:00,"2342 Hilo Ct",410.5'
        ].join('\n');
        const flumeRes = await DataImporter.import('flume_oct.csv', flumeWithShortLoc, { requireEnergyLocation: true });
        assert.deepStrictEqual(flumeRes.energyLocations, ['2342 Hilo Ct, Mountain View, CA 94040']);
        assert.deepStrictEqual(getEnergyLocations(), ['2342 Hilo Ct, Mountain View, CA 94040']);

        const waterRows = dbService.query('SELECT * FROM water_daily');
        assert.strictEqual(waterRows.length, 1);
        assert.strictEqual(waterRows[0].location, '2342 Hilo Ct, Mountain View, CA 94040');
    });

    await t.test('always gives PG&E priority over Tesla across hourly, sub-hourly, and daily exports in any import order', async () => {
        const loc = '742 Hilo Ave, Palo Alto, CA 94301';
        const pgeHourlyCsv = [
            'Name,JANE DOE',
            'Address,"742 HILO AVE, PALO ALTO CA 94301"',
            '',
            'TYPE,DATE,START TIME,END TIME,IMPORT (kWh),EXPORT (kWh),COST,NOTES',
            'Electric usage,2025-06-10,12:00,12:59,0.18,3.40,$0.07,PG&E noon meter',
            'Electric usage,2025-06-10,13:00,13:59,0.05,4.10,$0.02,'
        ].join('\n');

        // Sub-hourly (15-min) Tesla export whose From Grid / To Grid totals differ from PG&E's revenue meter
        const teslaSubHourlyCsv = [
            'Date time,Home (kWh),Vehicle (kWh),From Powerwall (kWh),Solar Energy (kWh),From Grid (kWh),To Grid (kWh)',
            '2025-06-10 12:00:00,0.6,0.0,0.1,1.4,0.10,0.80',
            '2025-06-10 12:15:00,0.6,0.0,0.0,1.5,0.08,0.85',
            '2025-06-10 12:30:00,0.7,0.0,0.0,1.6,0.07,0.90',
            '2025-06-10 12:45:00,0.6,0.5,0.0,1.5,0.05,0.80',
            '2025-06-10 13:00:00,0.5,0.0,0.0,1.7,0.04,1.00',
            '2025-06-10 13:15:00,0.5,0.0,0.0,1.7,0.03,1.05',
            '2025-06-10 13:30:00,0.5,0.0,0.0,1.8,0.02,1.10',
            '2025-06-10 13:45:00,0.5,0.0,0.0,1.8,0.02,1.05',
            '2025-06-10 14:00:00,0.8,0.0,0.0,1.2,0.15,0.55'
        ].join('\n');

        // 1. PG&E imported first, then sub-hourly Tesla second (+ re-import of updated Tesla)
        await dbService.connectBytes(null);
        await DataImporter.import('pge_june.csv', pgeHourlyCsv, { location: loc });
        await DataImporter.import('tesla_june.csv', teslaSubHourlyCsv, { location: loc });

        const rowsPgeFirst = dbService.query('SELECT * FROM electricity_hourly ORDER BY timestamp ASC');
        assert.strictEqual(rowsPgeFirst.length, 3);
        assert.strictEqual(rowsPgeFirst[0].grid_import_kwh, 0.18, 'PG&E grid_import_kwh must win when Tesla is imported second');
        assert.strictEqual(rowsPgeFirst[0].grid_export_kwh, 3.40, 'PG&E grid_export_kwh must win when Tesla is imported second');
        assert.strictEqual(rowsPgeFirst[0].cost_usd, 0.07);
        assert.strictEqual(rowsPgeFirst[0].note, 'PG&E noon meter');
        assert.strictEqual(rowsPgeFirst[0].solar_kwh, 6.0, 'Tesla behind-the-meter solar_kwh should still merge in');
        assert.strictEqual(rowsPgeFirst[0].home_consumption_kwh, 2.5);
        assert.strictEqual(rowsPgeFirst[0].vehicle_kwh, 0.5);
        assert.strictEqual(rowsPgeFirst[0].battery_kwh, 0.1);
        assert.strictEqual(rowsPgeFirst[0].source, 'pge,tesla');
        assert.strictEqual(rowsPgeFirst[1].grid_import_kwh, 0.05);
        assert.strictEqual(rowsPgeFirst[1].grid_export_kwh, 4.10);
        assert.strictEqual(rowsPgeFirst[2].grid_import_kwh, 0.15, 'Uncovered 14:00 hour keeps Tesla hourly grid reading');
        assert.strictEqual(rowsPgeFirst[2].source, 'tesla');

        // Re-importing updated Tesla onto pge,tesla updates solar_kwh without overwriting PG&E grid readings
        const teslaUpdatedHourlyCsv = [
            'Date time,Home (kWh),Vehicle (kWh),From Powerwall (kWh),Solar Energy (kWh),From Grid (kWh),To Grid (kWh)',
            '2025-06-10 12:00:00,2.6,0.5,0.1,6.4,0.99,9.99',
            '2025-06-10 13:00:00,2.0,0.0,0.0,7.0,0.88,8.88'
        ].join('\n');
        await DataImporter.import('tesla_june_revised.csv', teslaUpdatedHourlyCsv, { location: loc });
        const afterReimport = dbService.query('SELECT * FROM electricity_hourly ORDER BY timestamp ASC');
        assert.strictEqual(afterReimport[0].solar_kwh, 6.4);
        assert.strictEqual(afterReimport[0].grid_import_kwh, 0.18, 'Re-importing Tesla onto pge,tesla must still preserve PG&E grid_import_kwh');
        assert.strictEqual(afterReimport[0].grid_export_kwh, 3.40, 'Re-importing Tesla onto pge,tesla must still preserve PG&E grid_export_kwh');

        // 2. Reverse order: sub-hourly Tesla imported first, then PG&E second -> identical merged grid/solar values
        await dbService.connectBytes(null);
        await DataImporter.import('tesla_june.csv', teslaSubHourlyCsv, { location: loc });
        await DataImporter.import('pge_june.csv', pgeHourlyCsv, { location: loc });

        const rowsTeslaFirst = dbService.query('SELECT * FROM electricity_hourly ORDER BY timestamp ASC');
        assert.strictEqual(rowsTeslaFirst.length, 3);
        assert.strictEqual(rowsTeslaFirst[0].grid_import_kwh, 0.18, 'PG&E grid_import_kwh must overwrite Tesla when PG&E is imported second');
        assert.strictEqual(rowsTeslaFirst[0].grid_export_kwh, 3.40, 'PG&E grid_export_kwh must overwrite Tesla when PG&E is imported second');
        assert.strictEqual(rowsTeslaFirst[0].cost_usd, 0.07);
        assert.strictEqual(rowsTeslaFirst[0].solar_kwh, 6.0);
        assert.strictEqual(rowsTeslaFirst[0].home_consumption_kwh, 2.5);
        assert.strictEqual(rowsTeslaFirst[0].source, 'pge,tesla');
        assert.strictEqual(rowsTeslaFirst[1].grid_import_kwh, 0.05);
        assert.strictEqual(rowsTeslaFirst[1].grid_export_kwh, 4.10);
        assert.strictEqual(rowsTeslaFirst[2].grid_import_kwh, 0.15, 'Non-overlapping 14:00 hourly Tesla row keeps its 1-hour grid reading');
        assert.strictEqual(rowsTeslaFirst[2].grid_export_kwh, 0.55);

        // 3. Daily 24h Tesla imported FIRST, followed by PG&E hourly that misses the exact 08:00 timestamp on day 2
        await dbService.connectBytes(null);
        const teslaDailyFirst = [
            'Date time,Home (kWh),Vehicle (kWh),From Powerwall (kWh),Solar Energy (kWh),From Grid (kWh),To Grid (kWh)',
            '2025-06-15 08:00:00,22.0,0.0,0.0,36.0,3.2,17.2',
            '2025-06-16 08:00:00,24.0,0.0,0.0,39.0,4.5,19.5'
        ].join('\n');
        const pgePartialDay2 = [
            'TYPE,DATE,START TIME,END TIME,IMPORT (kWh),EXPORT (kWh),COST,NOTES',
            'Electric usage,2025-06-15,08:00,08:59,0.35,0.10,$0.12,',
            'Electric usage,2025-06-16,09:00,09:59,0.25,1.20,$0.09,',
            'Electric usage,2025-06-16,10:00,10:59,0.10,2.80,$0.04,'
        ].join('\n');

        await DataImporter.import('tesla_year.csv', teslaDailyFirst, { location: loc });
        await DataImporter.import('pge_partial.csv', pgePartialDay2, { location: loc });

        const dailyThenPge = dbService.query('SELECT * FROM electricity_hourly ORDER BY timestamp ASC');
        assert.strictEqual(dailyThenPge.length, 4);
        assert.strictEqual(dailyThenPge[0].source, 'pge,tesla');
        assert.strictEqual(dailyThenPge[0].grid_import_kwh, 0.35);
        assert.strictEqual(dailyThenPge[0].grid_export_kwh, 0.10);
        assert.strictEqual(dailyThenPge[0].solar_kwh, 36.0);
        // Day 2 08:00 unmatched daily Tesla row has its 24h grid totals cleared so it does not double-count alongside PG&E 09:00/10:00
        assert.strictEqual(dailyThenPge[1].source, 'tesla');
        assert.strictEqual(dailyThenPge[1].solar_kwh, 39.0);
        assert.strictEqual(dailyThenPge[1].grid_import_kwh, null);
        assert.strictEqual(dailyThenPge[1].grid_export_kwh, null);
        assert.strictEqual(dailyThenPge[2].grid_import_kwh, 0.25);
        assert.strictEqual(dailyThenPge[3].grid_export_kwh, 2.80);
    });
});
