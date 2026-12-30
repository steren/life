import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { WithingsImporter } from './withings.js';
import { CSVParser } from '../../utils/csv-parser.js';
import { DataImporter } from '../../services/data-importer.js';
import { dbService } from '../../db.js';
import { compareArchiveEntryOrder, isSupportedArchiveEntry } from '../../utils/archive-filter.js';

test('WithingsImporter', async (t) => {

    const loadSample = (filename) => {
        const samplePath = path.resolve(import.meta.dirname, `../../../data-samples/health/withings/${filename}`);
        const content = fs.readFileSync(samplePath, 'utf-8');
        return CSVParser.parse(content);
    };

    await t.test('Weight Data', async (t) => {
        const rows = loadSample('weight.csv');

        await t.test('detects weight data', () => {
            assert.ok(WithingsImporter.detect(rows));
        });

        await t.test('maps weight row correctly', () => {
            const row = rows[0];
            const result = WithingsImporter.mapRow(row);

            assert.strictEqual(result.table, 'weight');
            assert.strictEqual(result.data.weight_kg, 74.98);
            const expectedTime = new Date("2025-01-01 08:00:00").getTime();
            assert.strictEqual(result.data.timestamp, expectedTime);
        });
    });

    await t.test('Steps, Distance & Active Calories Aggregates', async (t) => {
        const rows = loadSample('aggregates_steps.csv');

        await t.test('detects steps data and rejects non-step date,value CSVs (SpO2, PWV, elevation, passive calories)', () => {
            assert.ok(WithingsImporter.detect(rows));
            assert.strictEqual(WithingsImporter.detect([{ date: '2025-01-01', value: '142.53' }]), false);
            assert.strictEqual(WithingsImporter.detect([{ date: '2025-01-01', value: 'not-an-int' }]), false);
            // Timestamped 2-column measurements (e.g. manual_spo2.csv) must be rejected even without filename
            assert.strictEqual(WithingsImporter.detect([{ date: '2025-12-26 17:56:41', value: '98' }]), false);
            assert.strictEqual(WithingsImporter.mapRow({ date: '2025-12-26 17:56:41', value: '98' }), null);
            // Daily manual SpO2 sum / elevation / passive calories must be rejected by filename even when provider=withings
            assert.strictEqual(WithingsImporter.detect([{ date: '2025-12-26', value: '197' }], { filename: 'aggregates_manual_spo2.csv' }), false);
            assert.strictEqual(WithingsImporter.mapRow({ date: '2025-12-26', value: '197' }, { filename: 'aggregates_manual_spo2.csv' }), null);
            assert.strictEqual(WithingsImporter.detect([{ date: '2025-12-26', value: '12' }], { filename: 'aggregates_elevation.csv' }), false);
            assert.strictEqual(WithingsImporter.detect([{ date: '2025-12-26', value: '1850' }], { filename: 'aggregates_calories_passive.csv' }), false);
            assert.ok(WithingsImporter.detectConfidence(rows, { filename: 'aggregates_steps.csv' }) > WithingsImporter.detectConfidence(rows, { filename: 'generic.csv' }));
        });

        await t.test('maps steps row to calendar date without UTC shifting', () => {
            const row = rows[0]; // 2026-01-11,272
            const result = WithingsImporter.mapRow(row);

            assert.strictEqual(result.table, 'steps');
            assert.strictEqual(result.data.date, '2026-01-11');
            assert.strictEqual(result.data.count, 272);
            assert.strictEqual(result.data.type, 'Daily Aggregate');
        });

        await t.test('detects and maps synthetic aggregates_distance.csv and aggregates_calories_earned.csv samples', () => {
            const distRows = loadSample('aggregates_distance.csv');
            const kcalRows = loadSample('aggregates_calories_earned.csv');
            assert.ok(WithingsImporter.detect(distRows, { filename: 'aggregates_distance.csv' }));
            assert.ok(WithingsImporter.detect(kcalRows, { filename: 'aggregates_calories_earned.csv' }));

            const distMapped = WithingsImporter.mapRow(distRows[0], { filename: 'aggregates_distance.csv' });
            assert.strictEqual(distMapped.table, 'steps');
            assert.strictEqual(distMapped.data.count, null);
            assert.ok(distMapped.data.distance_meters > 0);

            const kcalMapped = WithingsImporter.mapRow(kcalRows[0], { filename: 'aggregates_calories_earned.csv' });
            assert.strictEqual(kcalMapped.table, 'steps');
            assert.strictEqual(kcalMapped.data.count, null);
            assert.ok(kcalMapped.data.calories_kcal > 0);
        });

        await t.test('merges aggregates_calories_earned.csv, aggregates_distance.csv, and aggregates_steps.csv in any order without SpO2 overwrite', async () => {
            await dbService.connectBytes(null);

            // Import alphabetically (calories_earned -> distance -> manual_spo2 -> steps -> manual_spo2)
            await DataImporter.import('aggregates_calories_earned.csv', 'date,value\n2025-06-10,312.456\n');
            await DataImporter.import('aggregates_distance.csv', 'date,value\n2025-06-10,6420.789\n');
            const spo2DailyRes = await DataImporter.import('aggregates_manual_spo2.csv', 'date,value\n2025-06-10,197\n', { provider: 'withings' });
            assert.strictEqual(spo2DailyRes.success, 0);

            await DataImporter.import('aggregates_steps.csv', 'date,value\n2025-06-10,8450\n');
            const spo2PointRes = await DataImporter.import('manual_spo2.csv', 'date,value\n2025-06-10 09:15:00,98\n', { provider: 'withings' });
            assert.strictEqual(spo2PointRes.success, 0);

            const stepRows = dbService.query("SELECT date, count, distance_meters, calories_kcal FROM steps WHERE date = '2025-06-10'");
            assert.strictEqual(stepRows.length, 1);
            assert.strictEqual(stepRows[0].count, 8450, 'Daily step count must not be overwritten by SpO2');
            assert.strictEqual(stepRows[0].distance_meters, 6420.79);
            assert.strictEqual(stepRows[0].calories_kcal, 312.46);
        });
    });

    await t.test('Sleep Data', async (t) => {
        const rows = loadSample('sleep.csv');

        await t.test('detects sleep data', () => {
            assert.ok(WithingsImporter.detect(rows));
        });

        await t.test('maps sleep sample row and legacy UTC Z sleep row correctly', () => {
            const row = rows[0];
            const result = WithingsImporter.mapRow(row);

            assert.strictEqual(result.table, 'sleep');
            assert.strictEqual(result.data.duration_hours, 8.5);
            assert.strictEqual(result.data.light_seconds, 15600);
            assert.strictEqual(result.data.deep_seconds, 7800);
            assert.strictEqual(result.data.rem_seconds, 7200);
            assert.strictEqual(result.data.awake_seconds, 1200);
            assert.strictEqual(result.data.duration_to_sleep_seconds, 480);
            assert.strictEqual(result.data.average_heart_rate_bpm, 61);
            assert.strictEqual(result.data.heart_rate_min_bpm, 50);
            assert.strictEqual(result.data.heart_rate_max_bpm, 84);
            assert.strictEqual(result.data.tz_offset_minutes, -480);

            // Also verify legacy lowercase / UTC 'Z' sleep row does not fabricate London UTC+0 offset
            const legacyUtc = WithingsImporter.mapRow({
                'from': '2025-01-01T06:56:55.687Z',
                'to': '2025-01-01T16:14:00.000Z',
                'light (s)': '15887',
                'deep (s)': '7944',
                'rem (s)': '7944',
                'awake (s)': '1650',
                'wake up (s)': '120',
                'average heart rate': '60'
            });
            assert.strictEqual(legacyUtc.data.timestamp, new Date('2025-01-01T16:14:00.000Z').getTime());
            assert.strictEqual(legacyUtc.data.wake_up_seconds, 120);
            assert.strictEqual(legacyUtc.data.tz_offset_minutes, null, 'UTC Z timestamp should not fabricate London UTC+0 wall-clock offset');
        });

        await t.test('maps capitalized Health Mate sleep headers, Notes, and Night events without leaking mapped fields to extra_json', () => {
            const mapped = WithingsImporter.mapRow({
                'from': '2025-03-14T22:57:00-08:00',
                'to': '2025-03-15T07:03:00-08:00',
                'light (s)': '11100',
                'deep (s)': '9000',
                'rem (s)': '7200',
                'awake (s)': '780',
                'wake up': '2',
                'Duration to sleep (s)': '240',
                'Duration to wake up (s)': '120',
                'Snoring (s)': '360',
                'Snoring episodes': '3',
                'Average heart rate': '62',
                'Heart rate (min)': '49',
                'Heart rate (max)': '94',
                'Night events': '{"1":[0]}',
                'Notes': 'Restful sleep'
            });

            assert.strictEqual(mapped.table, 'sleep');
            assert.strictEqual(mapped.data.wake_up_seconds, 0, '"wake up" count must not pollute wake_up_seconds');
            assert.strictEqual(mapped.data.duration_to_sleep_seconds, 240);
            assert.strictEqual(mapped.data.duration_to_wake_up_seconds, 120);
            assert.strictEqual(mapped.data.snoring_seconds, 360);
            assert.strictEqual(mapped.data.snoring_episodes, 3);
            assert.strictEqual(mapped.data.average_heart_rate_bpm, 62);
            assert.strictEqual(mapped.data.heart_rate_min_bpm, 49);
            assert.strictEqual(mapped.data.heart_rate_max_bpm, 94);
            assert.strictEqual(mapped.data.tz_offset_minutes, -480);
            assert.strictEqual(mapped.data.note, 'Restful sleep');

            const extra = JSON.parse(mapped.data.extra_json);
            assert.deepStrictEqual(extra, {
                'wake up': '2',
                'Night events': '{"1":[0]}'
            });
        });

        await t.test('deduplicates multi-device and partial-sync overlapping sleep rows while preserving daytime naps', async () => {
            await dbService.connectBytes(null);
            const csv = [
                'from,to,"light (s)","deep (s)","rem (s)","awake (s)","wake up","Duration to sleep (s)","Duration to wake up (s)","Snoring (s)","Snoring episodes","Average heart rate","Heart rate (min)","Heart rate (max)","Night events",Notes',
                // Night 1: Rich Sleep Mat row followed by poorer Watch row sharing `to`
                '2025-01-11T21:04:00-08:00,2025-01-12T06:58:00-08:00,16500,9000,8340,1800,1,1200,0,180,2,71,57,82,"{""1"":[0]}",',
                '2025-01-11T23:01:00-08:00,2025-01-12T06:58:00-08:00,14520,5760,8340,0,0,0,0,0,0,0,0,0,,Watch note',
                // Daytime nap on Jan 12 (non-overlapping -> must be preserved!)
                '2025-01-12T14:00:00-08:00,2025-01-12T14:45:00-08:00,1800,900,0,0,0,0,0,0,0,64,58,72,,Afternoon nap',
                // Night 2: Early partial sync fragment followed by full night sharing `from`
                '2025-01-12T22:51:00-08:00,2025-01-12T23:10:00-08:00,900,0,0,0,0,0,0,0,0,59,55,64,,',
                '2025-01-12T22:51:00-08:00,2025-01-13T06:35:00-08:00,14400,7200,5760,300,1,180,0,0,0,67,52,85,,'
            ].join('\n');

            const res = await DataImporter.import('sleep.csv', csv);
            assert.strictEqual(res.errors, 0);
            assert.strictEqual(res.success, 3);

            const dbRows = dbService.query('SELECT duration_hours, average_heart_rate_bpm, snoring_seconds, note FROM sleep ORDER BY timestamp ASC');
            assert.strictEqual(dbRows.length, 3);
            assert.strictEqual(dbRows[0].duration_hours, 9.4, 'Rich Sleep Mat record must win over poorer Watch duplicate');
            assert.strictEqual(dbRows[0].average_heart_rate_bpm, 71);
            assert.strictEqual(dbRows[0].snoring_seconds, 180);
            assert.strictEqual(dbRows[0].note, 'Watch note', 'Non-empty note from merged duplicate is preserved');
            assert.strictEqual(dbRows[1].duration_hours, 0.75, 'Non-overlapping daytime nap is preserved');
            assert.strictEqual(dbRows[2].duration_hours, 7.6, 'Full night sleep wins over early partial sync fragment');
        });
    });

    await t.test('Archive Entry Filtering & Ordering', () => {
        assert.strictEqual(isSupportedArchiveEntry('README.txt'), false);
        assert.strictEqual(isSupportedArchiveEntry('raw_bed_hr.csv'), false);
        assert.strictEqual(isSupportedArchiveEntry('raw_tracker_steps.csv'), false);
        assert.strictEqual(isSupportedArchiveEntry('signal.csv'), false);
        assert.strictEqual(isSupportedArchiveEntry('account.csv'), false);
        assert.strictEqual(isSupportedArchiveEntry('manual_spo2.csv'), false);
        assert.strictEqual(isSupportedArchiveEntry('aggregates_steps.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('aggregates_distance.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('aggregates_calories_earned.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('AccountHistory.csv'), true, 'SFCU AccountHistory.csv must remain supported');

        const ordered = ['aggregates_calories_earned.csv', 'aggregates_distance.csv', 'aggregates_steps.csv', 'weight.csv']
            .sort(compareArchiveEntryOrder);
        assert.strictEqual(ordered[0], 'aggregates_steps.csv');
    });

    await t.test('Activities Data', async (t) => {
        const rows = loadSample('activities.csv');

        await t.test('detects activities data', () => {
            assert.ok(WithingsImporter.detect(rows));
        });

        await t.test('maps activities row with unit-suffixed columns', () => {
            const row = rows[0];
            const result = WithingsImporter.mapRow(row);

            assert.strictEqual(result.table, 'activities');
            assert.strictEqual(result.data.steps, 318);
            assert.strictEqual(result.data.type, 'Walking');
            assert.strictEqual(result.data.distance_meters, 277);
            assert.strictEqual(result.data.calories_kcal, 18);
            assert.strictEqual(result.data.elevation_meters, 5);
            assert.strictEqual(result.data.hr_average_bpm, null, 'Unmeasured hr_average=0 should map to null');

            const expectedTime = new Date("2025-01-07T08:28:43-08:00").getTime();
            assert.strictEqual(result.data.timestamp, expectedTime);

            const expectedEndTime = new Date("2025-01-07T08:33:00-08:00").getTime();
            assert.strictEqual(result.data.end_timestamp, expectedEndTime);
        });

        await t.test('uses GPS column distance and preserves GPS coordinates on Cycling rides', () => {
            const cyclingRow = rows.find(r => r['Activity type'] === 'Cycling' && r.GPS && r.GPS.includes('9403.13'));
            assert.ok(cyclingRow, 'Should find GPS-tracked Cycling row in activities.csv');
            const mapped = WithingsImporter.mapRow(cyclingRow);
            assert.strictEqual(mapped.data.distance_meters, 9403.13);
            assert.strictEqual(mapped.data.hr_average_bpm, 111);
            const extra = JSON.parse(mapped.data.extra_json);
            assert.ok(extra.gps);
            assert.strictEqual(extra.pedometer_distance_meters, 388);
            assert.strictEqual(extra.timezone, 'America/Los_Angeles');
        });
    });

    await t.test('Blood Pressure Data', async (t) => {
        const rows = loadSample('bp.csv');

        await t.test('detects bp data', () => {
            assert.ok(WithingsImporter.detect(rows));
        });

        await t.test('maps bp row correctly', () => {
            const row = rows[1];
            const result = WithingsImporter.mapRow(row);

            assert.strictEqual(result.table, 'heart');
            assert.strictEqual(result.data.systolic_mmhg, 120);
            assert.strictEqual(result.data.diastolic_mmhg, 80);
            assert.strictEqual(result.data.heart_rate_bpm, 70);

            const expectedTime = new Date("2026-01-10 18:30:00").getTime();
            assert.strictEqual(result.data.timestamp, expectedTime);
        });
    });

    await t.test('Height Data', async (t) => {
        const rows = loadSample('height.csv');

        await t.test('detects height data', () => {
            assert.ok(WithingsImporter.detect(rows));
        });

        await t.test('maps height row correctly', () => {
            const row = rows[0];
            const result = WithingsImporter.mapRow(row);

            assert.strictEqual(result.table, 'height');
            assert.strictEqual(result.data.height_m, 1.75);

            const expectedTime = new Date("2026-01-01 12:00:00").getTime();
            assert.strictEqual(result.data.timestamp, expectedTime);
        });
    });

    await t.test('Body Temperature Data', async (t) => {
        const rows = loadSample('body_temperature.csv');

        await t.test('detects body temp data', () => {
            assert.ok(WithingsImporter.detect(rows));
        });

        await t.test('maps body temp row correctly', () => {
            const row = rows[0];
            const result = WithingsImporter.mapRow(row);

            assert.strictEqual(result.table, 'body_temperature');
            assert.strictEqual(result.data.temperature_c, 36.6);

            const expectedTime = new Date("2026-01-10 08:05:00").getTime();
            assert.strictEqual(result.data.timestamp, expectedTime);
        });
    });

    await t.test('Data preservation', async (t) => {
        await t.test('keeps heart-rate-only measurements from bp.csv', () => {
            const rows = loadSample('bp.csv');
            const hrOnlyRow = rows[0];
            const result = WithingsImporter.mapRow(hrOnlyRow);

            assert.ok(result, 'Heart-rate-only row should not be dropped');
            assert.strictEqual(result.table, 'heart');
            assert.strictEqual(result.data.systolic_mmhg, null);
            assert.strictEqual(result.data.diastolic_mmhg, null);
            assert.strictEqual(result.data.heart_rate_bpm, 65);
        });

        await t.test('maps Comments column to note and keeps unmeasured body composition fields null', () => {
            const result = WithingsImporter.mapRow({
                'Date': '2025-01-01 08:00:00',
                'Weight (kg)': '74.98',
                'Fat mass (kg)': '12.5',
                'Bone mass (kg)': '',
                'Comments': 'after morning run'
            });
            assert.strictEqual(result.data.note, 'after morning run');
            assert.strictEqual(result.data.fat_mass_kg, 12.5);
            assert.strictEqual(result.data.bone_mass_kg, null);
            assert.strictEqual(result.data.muscle_mass_kg, null);
            assert.strictEqual(result.data.hydration_kg, null);
        });

        await t.test('keeps manually logged sleep without stage breakdown', () => {
            const result = WithingsImporter.mapRow({
                'from': '2025-01-01T23:00:00Z',
                'to': '2025-01-02T07:00:00Z',
                'light (s)': '0',
                'deep (s)': '0',
                'rem (s)': '0',
                'awake (s)': '0'
            });
            assert.ok(result, 'Manual sleep entry should not be dropped');
            assert.strictEqual(result.table, 'sleep');
            assert.strictEqual(result.data.duration_hours, 8);
        });
    });
});
