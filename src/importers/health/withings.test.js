import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { WithingsImporter } from './withings.js';
import { CSVParser } from '../../utils/csv-parser.js';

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

    await t.test('Steps Data', async (t) => {
        const rows = loadSample('aggregates_steps.csv');

        await t.test('detects steps data and rejects non-step generic date,value CSVs', () => {
            assert.ok(WithingsImporter.detect(rows));
            assert.strictEqual(WithingsImporter.detect([{ date: '2025-01-01', value: '142.53' }]), false);
            assert.strictEqual(WithingsImporter.detect([{ date: '2025-01-01', value: 'not-an-int' }]), false);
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
    });

    await t.test('Sleep Data', async (t) => {
        const rows = loadSample('sleep.csv');

        await t.test('detects sleep data', () => {
            assert.ok(WithingsImporter.detect(rows));
        });

        await t.test('maps sleep row correctly', () => {
            const row = rows[0];
            const result = WithingsImporter.mapRow(row);

            assert.strictEqual(result.table, 'sleep');
            assert.strictEqual(result.data.duration_hours, 8.83);
            assert.strictEqual(result.data.light_seconds, 15887);
            assert.strictEqual(result.data.deep_seconds, 7944);
            assert.strictEqual(result.data.rem_seconds, 7944);
            assert.strictEqual(result.data.awake_seconds, 1650);
            assert.ok('average_heart_rate_bpm' in result.data);

            const expectedTime = new Date("2025-01-01T16:14:00.000Z").getTime();
            assert.strictEqual(result.data.timestamp, expectedTime);
            assert.strictEqual(result.data.tz_offset_minutes, null, 'UTC Z timestamp should not fabricate London UTC+0 wall-clock offset');
        });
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
