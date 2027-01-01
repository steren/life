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

        await t.test('detects steps/elevation/passive-kcal aggregates and rejects unnormalized daily SpO2 sums', () => {
            assert.ok(WithingsImporter.detect(rows));
            assert.strictEqual(WithingsImporter.detect([{ date: '2025-01-01', value: '142.53' }]), false);
            assert.strictEqual(WithingsImporter.detect([{ date: '2025-01-01', value: 'not-an-int' }]), false);
            // Timestamped 2-column measurements without a recognized filename (pwv / manual_spo2) must be rejected
            assert.strictEqual(WithingsImporter.detect([{ date: '2025-12-26 17:56:41', value: '98' }]), false);
            assert.strictEqual(WithingsImporter.mapRow({ date: '2025-12-26 17:56:41', value: '98' }), null);
            // Unnormalized daily manual SpO2 sum must remain rejected even when provider=withings
            assert.strictEqual(WithingsImporter.detect([{ date: '2025-12-26', value: '197' }], { filename: 'aggregates_manual_spo2.csv' }), false);
            assert.strictEqual(WithingsImporter.mapRow({ date: '2025-12-26', value: '197' }, { filename: 'aggregates_manual_spo2.csv' }), null);
            // Daily elevation and passive calories aggregates are now accepted into `steps`
            assert.strictEqual(WithingsImporter.detect([{ date: '2025-12-26', value: '12.4' }], { filename: 'aggregates_elevation.csv' }), true);
            assert.strictEqual(WithingsImporter.detect([{ date: '2025-12-26', value: '1850.5' }], { filename: 'aggregates_calories_passive.csv' }), true);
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
            assert.strictEqual(spo2PointRes.success, 1, 'manual_spo2.csv routes to heart without touching steps');

            const stepRows = dbService.query("SELECT date, count, distance_meters, calories_kcal FROM steps WHERE date = '2025-06-10'");
            assert.strictEqual(stepRows.length, 1);
            assert.strictEqual(stepRows[0].count, 8450, 'Daily step count must not be overwritten by SpO2');
            assert.strictEqual(stepRows[0].distance_meters, 6420.79);
            assert.strictEqual(stepRows[0].calories_kcal, 312.46);
            assert.strictEqual(dbService.query('SELECT spo2_percent FROM heart')[0].spo2_percent, 98);
        });

        await t.test('omits 0-step unworn placeholder days as null instead of 0 and handles all-zero aggregate files cleanly', async () => {
            // Detection must still succeed when leading rows are 0
            const zeroLeadingRows = [
                { date: '2025-06-12', value: '0' },
                { date: '2025-06-11', value: '0' },
                { date: '2025-06-10', value: '8450' }
            ];
            assert.strictEqual(WithingsImporter.detect(zeroLeadingRows, { filename: 'aggregates_steps.csv' }), true);
            assert.strictEqual(WithingsImporter.mapRow({ date: '2025-06-12', value: '0' }, { filename: 'aggregates_steps.csv' }), null);
            assert.strictEqual(WithingsImporter.mapRow({ date: '2025-06-12', value: '0' }, { filename: 'aggregates_distance.csv' }), null);
            assert.strictEqual(WithingsImporter.mapRow({ date: '2025-06-12', value: '0' }, { filename: 'aggregates_calories_earned.csv' }), null);
            assert.strictEqual(WithingsImporter.mapRow({ date: '2025-06-12', value: '0' }, { filename: 'aggregates_calories_passive.csv' }), null);
            assert.strictEqual(WithingsImporter.mapRow({ date: '2025-06-12', value: '0' }, { filename: 'aggregates_elevation.csv' }), null);

            await dbService.connectBytes(null);
            await DataImporter.import('aggregates_steps.csv', [
                'date,value',
                '2025-06-10,7200',
                '2025-06-11,0',
                '2025-06-12,0'
            ].join('\n'));
            await DataImporter.import('aggregates_calories_passive.csv', [
                'date,value',
                '2025-06-10,1750.2',
                '2025-06-11,1748.6',
                '2025-06-12,0'
            ].join('\n'));

            const rows = dbService.query('SELECT date, count, passive_calories_kcal FROM steps ORDER BY date ASC');
            assert.strictEqual(rows.length, 2, 'Completely unmeasured 0-value day (2025-06-12) should not insert a ghost row');
            assert.strictEqual(rows[0].date, '2025-06-10');
            assert.strictEqual(rows[0].count, 7200);
            assert.strictEqual(rows[0].passive_calories_kcal, 1750.2);
            assert.strictEqual(rows[1].date, '2025-06-11');
            assert.strictEqual(rows[1].count, null, 'Unworn 0-step day with passive BMR calories must store count as null, not 0');
            assert.strictEqual(rows[1].passive_calories_kcal, 1748.6);

            // All-zero aggregate stream (e.g. watch without altimeter or scale-only account) reports benignEmpty
            const allZeroElev = await DataImporter.import('aggregates_elevation.csv', 'date,value\n2025-06-10,0\n2025-06-11,0\n');
            assert.strictEqual(allZeroElev.benignEmpty, true);
            assert.strictEqual(allZeroElev.errors, 0);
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

        await t.test('maps capitalized Health Mate sleep headers and Notes without capturing extra_json', () => {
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
            assert.strictEqual('extra_json' in mapped.data, false);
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
        assert.strictEqual(isSupportedArchiveEntry('raw_tracker_steps.csv'), false);
        assert.strictEqual(isSupportedArchiveEntry('raw_location_latitude.csv'), false);
        assert.strictEqual(isSupportedArchiveEntry('raw_bed_Pressure.csv'), false);
        assert.strictEqual(isSupportedArchiveEntry('aggregates_manual_spo2.csv'), false);
        assert.strictEqual(isSupportedArchiveEntry('account.csv'), false);
        assert.strictEqual(isSupportedArchiveEntry('raw_bed_hr.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('signal.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('other.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('pwv.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('manual_spo2.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('aggregates_steps.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('aggregates_distance.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('aggregates_calories_earned.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('aggregates_calories_passive.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('aggregates_elevation.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('AccountHistory.csv'), true, 'SFCU AccountHistory.csv must remain supported');

        const ordered = ['other.csv', 'aggregates_calories_earned.csv', 'aggregates_distance.csv', 'aggregates_steps.csv', 'weight.csv']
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

        await t.test('uses GPS column distance and resolves timezone offset on Cycling rides without extra_json', () => {
            const cyclingRow = rows.find(r => r['Activity type'] === 'Cycling' && r.GPS && r.GPS.includes('9403.13'));
            assert.ok(cyclingRow, 'Should find GPS-tracked Cycling row in activities.csv');
            const mapped = WithingsImporter.mapRow(cyclingRow);
            assert.strictEqual(mapped.data.distance_meters, 9403.13);
            assert.strictEqual(mapped.data.hr_average_bpm, 111);
            assert.strictEqual(typeof mapped.data.tz_offset_minutes, 'number');
            assert.strictEqual('extra_json' in mapped.data, false);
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

    await t.test('Cardiovascular, Body Scan, Fitness, Elevation & Raw Physiology (Groups 1, 2 & 3)', async () => {
        await dbService.connectBytes(null);

        // 1. Primary weight, activities, and daily steps
        await DataImporter.import('weight.csv', [
            'Date,"Weight (kg)","Fat mass (kg)","Bone mass (kg)","Muscle mass (kg)","Hydration (kg)",Comments',
            '"2025-06-15 08:00:00",74.2,11.8,3.2,59.2,43.4,Morning weigh-in'
        ].join('\n'));

        await DataImporter.import('activities.csv', [
            'from,to,"from (manual)","to (manual)",Timezone,"Activity type",Data,GPS,Modified',
            '2025-06-15T09:00:00Z,2025-06-15T09:42:00Z,,,UTC,Running,"{""calories"":420,""steps"":6200,""distance"":7100,""elevation"":55,""hr_average"":154}",,2025-06-15T10:00:00Z'
        ].join('\n'));

        await DataImporter.import('aggregates_steps.csv', 'date,value\n2025-06-15,11400\n');
        await DataImporter.import('aggregates_elevation.csv', 'date,value\n2025-06-15,84.5\n');
        await DataImporter.import('aggregates_calories_passive.csv', 'date,value\n2025-06-15,1755.4\n');
        await DataImporter.import('aggregates_calories_earned.csv', 'date,value\n2025-06-15,512.6\n');

        // 2. ECG signal.csv (ignoring ADC pressure & stripping raw voltage arrays) + pwv.csv + manual_spo2.csv
        await DataImporter.import('signal.csv', [
            'date,type,frequency,duration,wearposition,signal,doctor_assessment,doctor_name,checkup_date',
            '2025-06-15T11:00:00Z,"ADC pressure",64,12,,"[1,2,3]",,,',
            '2025-06-15T11:30:00Z,"Electrocardiogram [Lead DI]",300,30,1,"[10,20,-15,8]","Normal sinus rhythm observed.",Dr. Example,2025-06-15T11:35:00Z',
            '2025-06-16T07:00:00Z,"Electrocardiogram [[Lead DII], [Lead DIII]]",500,30,,"[8,14,-11,6]",,,'
        ].join('\n'));

        await DataImporter.import('pwv.csv', 'date,value\n"2025-06-15 08:00:00",6.7\n');
        await DataImporter.import('manual_spo2.csv', 'date,value\n"2025-06-15 08:05:00",98\n');

        // 3. Multi-metric other.csv (Body Scan BMR with comma, Visceral Fat, Vascular Age, ECG intervals, VO2MAX, ignoring Impedence)
        const otherRes = await DataImporter.import('other.csv', [
            'type,date,value,unit,position',
            'Visceral Fat,"2025-06-15 08:00:00",1.9,',
            'Basal Metabolic Rate (BMR),"2025-06-15 08:00:00","1,760",',
            'Metabolic Age,"2025-06-15 08:00:00",33,',
            'FAT_FREE_MASS,"2025-06-15 08:00:00",62.4,',
            'Extracellular Water,"2025-06-15 08:00:00",18.1,',
            'Intracellular Water,"2025-06-15 08:00:00",25.3,',
            'Max Nerve Response Score (NRS) feet,"2025-06-15 08:00:00",76,',
            'Fat Free Mass for segments,"2025-06-15 08:00:00",33.3,kg,Torso',
            'Fat Free Mass for segments,"2025-06-15 08:00:00",4.1,kg,Left Arm',
            'Fat Free Mass for segments,"2025-06-15 08:00:00",4.4,kg,Right Arm',
            'Fat Free Mass for segments,"2025-06-15 08:00:00",10.5,kg,Left leg',
            'Fat Free Mass for segments,"2025-06-15 08:00:00",10.8,kg,Right leg',
            'Fat Mass for segments in mass unit,"2025-06-15 08:00:00",5.6,kg,Torso',
            'Fat Mass for segments in mass unit,"2025-06-15 08:00:00",0.7,kg,Left Arm',
            'Fat Mass for segments in mass unit,"2025-06-15 08:00:00",0.6,kg,Right Arm',
            'Fat Mass for segments in mass unit,"2025-06-15 08:00:00",2.0,kg,Left leg',
            'Fat Mass for segments in mass unit,"2025-06-15 08:00:00",1.9,kg,Right leg',
            'Muscle Mass for segments,"2025-06-15 08:00:00",27.8,kg,Torso',
            'Muscle Mass for segments,"2025-06-15 08:00:00",3.8,kg,Left Arm',
            'Muscle Mass for segments,"2025-06-15 08:00:00",4.1,kg,Right Arm',
            'Muscle Mass for segments,"2025-06-15 08:00:00",10.0,kg,Left leg',
            'Muscle Mass for segments,"2025-06-15 08:00:00",10.3,kg,Right leg',
            'Impedence 50kHz for segments,"2025-06-15 08:00:00",315,,Left leg',
            'Vascular age,"2025-06-15 08:00:00",36,',
            'Atrial fibrillation result,2025-06-15T11:30:00Z,0,',
            'HR ECG,2025-06-15T11:30:00Z,63,',
            'QRS interval duration,2025-06-15T11:30:00Z,88,',
            'PR interval duration,2025-06-15T11:30:00Z,146,',
            'QT interval duration,2025-06-15T11:30:00Z,372,',
            'Corrected QT interval duration,2025-06-15T11:30:00Z,401,',
            'Atrial fibrillation result,2025-06-16T07:00:00Z,0,',
            'QRS interval duration,2025-06-16T07:00:00Z,100,',
            'PR interval duration,2025-06-16T07:00:00Z,128,',
            'QT interval duration,2025-06-16T07:00:00Z,328,',
            'Corrected QT interval duration,2025-06-16T07:00:00Z,385,',
            'VO2MAX,2025-06-15T09:42:00Z,44,',
            'Training load,2025-06-15T09:42:00Z,86,'
        ].join('\n'));
        assert.strictEqual(otherRes.errors, 0);

        // 4. Raw physiology streams (continuous HR, HRV, core temp, and benign empty zero-only skin temp & note.csv)
        await DataImporter.import('raw_hr_hr.csv', [
            'start,duration,value',
            '2025-06-15T12:00:00Z,"[300,300,300,300]","[52,60,74,66]"'
        ].join('\n'));
        await DataImporter.import('raw_heart_rate_variability_HR RMS SD.csv', [
            'start,duration,value',
            '2025-06-15T12:00:00Z,"[300,300]","[50,58]"'
        ].join('\n'));
        await DataImporter.import('raw_heart_rate_variability_HR SD NN.csv', [
            'start,duration,value',
            '2025-06-15T12:00:00Z,"[300,300]","[64,72]"'
        ].join('\n'));
        await DataImporter.import('raw_core_body_temperature_Core body temperature.csv', [
            'start,duration,value',
            '2025-06-15T12:00:00Z,"[600,600,600]","[36.5,36.8,37.1]"'
        ].join('\n'));

        const benignSkinRes = await DataImporter.import('raw_hr_skin temperature.csv', [
            'start,duration,value',
            '2025-06-15T12:00:00Z,"[60,60]","[0,0]"'
        ].join('\n'));
        assert.strictEqual(benignSkinRes.benignEmpty, true);

        const benignNoteRes = await DataImporter.import('note.csv', 'date,medicines,symptoms,texts\n');
        assert.strictEqual(benignNoteRes.benignEmpty, true);

        // Verify weight merged Body Scan fields and per-segment columns cleanly without extra_json
        const wt = dbService.query('SELECT * FROM weight')[0];
        assert.strictEqual(wt.weight_kg, 74.2);
        assert.strictEqual(wt.visceral_fat_index, 1.9);
        assert.strictEqual(wt.bmr_kcal, 1760);
        assert.strictEqual(wt.metabolic_age_years, 33);
        assert.strictEqual(wt.fat_free_mass_kg, 62.4);
        assert.strictEqual(wt.extracellular_water_kg, 18.1);
        assert.strictEqual(wt.intracellular_water_kg, 25.3);
        assert.strictEqual(wt.nerve_health_score, 76);
        assert.strictEqual(wt.note, 'Morning weigh-in');
        assert.strictEqual('extra_json' in wt, false);

        assert.strictEqual(wt.fat_free_mass_torso_kg, 33.3);
        assert.strictEqual(wt.fat_free_mass_left_arm_kg, 4.1);
        assert.strictEqual(wt.fat_free_mass_right_arm_kg, 4.4);
        assert.strictEqual(wt.fat_free_mass_left_leg_kg, 10.5);
        assert.strictEqual(wt.fat_free_mass_right_leg_kg, 10.8);

        assert.strictEqual(wt.fat_mass_torso_kg, 5.6);
        assert.strictEqual(wt.fat_mass_left_arm_kg, 0.7);
        assert.strictEqual(wt.fat_mass_right_arm_kg, 0.6);
        assert.strictEqual(wt.fat_mass_left_leg_kg, 2);
        assert.strictEqual(wt.fat_mass_right_leg_kg, 1.9);

        assert.strictEqual(wt.muscle_mass_torso_kg, 27.8);
        assert.strictEqual(wt.muscle_mass_left_arm_kg, 3.8);
        assert.strictEqual(wt.muscle_mass_right_arm_kg, 4.1);
        assert.strictEqual(wt.muscle_mass_left_leg_kg, 10);
        assert.strictEqual(wt.muscle_mass_right_leg_kg, 10.3);

        // Verify lb-denominated segmental mass converts cleanly to kg on its dedicated column
        const lbSeg = WithingsImporter.mapRow({
            type: 'Fat Mass for segments in mass unit',
            date: '2025-06-16 08:00:00',
            value: '10',
            unit: 'lb',
            position: 'Torso'
        });
        assert.strictEqual(lbSeg.data.fat_mass_torso_kg, 4.54);

        // Verify daily steps merged elevation + active & passive calories
        const st = dbService.query('SELECT * FROM steps WHERE date = ?', ['2025-06-15'])[0];
        assert.strictEqual(st.count, 11400);
        assert.strictEqual(st.elevation_meters, 84.5);
        assert.strictEqual(st.calories_kcal, 512.6);
        assert.strictEqual(st.passive_calories_kcal, 1755.4);

        // Verify Running workout received VO2MAX & Training load
        const act = dbService.query("SELECT * FROM activities WHERE type = 'Running'")[0];
        assert.strictEqual(act.vo2_max, 44);
        assert.strictEqual(act.training_load, 86);
        assert.strictEqual('extra_json' in act, false);

        // Verify ECG rows store dedicated ECG columns without extra_json
        const ecgRows = dbService.query('SELECT * FROM heart WHERE ecg_afib_result IS NOT NULL ORDER BY timestamp ASC');
        assert.strictEqual(ecgRows.length, 2);

        const ecg = ecgRows[0];
        assert.strictEqual(ecg.ecg_afib_result, 'Sinus Rhythm');
        assert.strictEqual(ecg.ecg_afib_code, 0);
        assert.strictEqual(ecg.heart_rate_bpm, 63);
        assert.strictEqual(ecg.ecg_leads, 'Lead DI');
        assert.strictEqual(ecg.ecg_frequency_hz, 300);
        assert.strictEqual(ecg.ecg_duration_seconds, 30);
        assert.strictEqual(ecg.ecg_wear_position, 'left_wrist');
        assert.strictEqual(ecg.ecg_qrs_ms, 88);
        assert.strictEqual(ecg.ecg_pr_ms, 146);
        assert.strictEqual(ecg.ecg_qt_ms, 372);
        assert.strictEqual(ecg.ecg_qtc_ms, 401);
        assert.strictEqual(ecg.note, 'Normal sinus rhythm observed.');
        assert.strictEqual('extra_json' in ecg, false);

        const bodyScanEcg = ecgRows[1];
        assert.strictEqual(bodyScanEcg.ecg_afib_result, 'Sinus Rhythm');
        assert.strictEqual(bodyScanEcg.ecg_afib_code, 0);
        assert.strictEqual(bodyScanEcg.ecg_leads, 'Lead DII, Lead DIII');
        assert.strictEqual(bodyScanEcg.ecg_frequency_hz, 500);
        assert.strictEqual(bodyScanEcg.ecg_duration_seconds, 30);
        assert.strictEqual(bodyScanEcg.ecg_wear_position, null);
        assert.strictEqual(bodyScanEcg.ecg_qrs_ms, 100);
        assert.strictEqual(bodyScanEcg.ecg_pr_ms, 128);
        assert.strictEqual(bodyScanEcg.ecg_qt_ms, 328);
        assert.strictEqual(bodyScanEcg.ecg_qtc_ms, 385);
        assert.strictEqual('extra_json' in bodyScanEcg, false);

        // Verify PWV + Vascular Age merged on the same morning scale timestamp
        const pwvRow = dbService.query('SELECT * FROM heart WHERE pwv_meters_per_second IS NOT NULL')[0];
        assert.strictEqual(pwvRow.pwv_meters_per_second, 6.7);
        assert.strictEqual(pwvRow.vascular_age_years, 36);

        // Verify daily continuous HR & HRV summary row
        const dailyHr = dbService.query("SELECT * FROM heart WHERE source = 'withings_daily'")[0];
        assert.strictEqual(dailyHr.heart_rate_bpm, 63);
        assert.strictEqual(dailyHr.hr_min_bpm, 52);
        assert.strictEqual(dailyHr.hr_max_bpm, 74);
        assert.strictEqual(dailyHr.hr_resting_bpm, 52);
        assert.strictEqual(dailyHr.hrv_rmssd_ms, 54);
        assert.strictEqual(dailyHr.hrv_sdnn_ms, 68);

        // Verify daily core temperature summary
        const coreTemp = dbService.query("SELECT * FROM body_temperature WHERE source = 'withings_core'")[0];
        assert.strictEqual(coreTemp.temperature_c, 36.8);
        assert.strictEqual(coreTemp.temperature_min_c, 36.5);
        assert.strictEqual(coreTemp.temperature_max_c, 37.1);
        assert.strictEqual('extra_json' in coreTemp, false);
    });
});
