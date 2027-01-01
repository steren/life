import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { TeslaImporter } from './tesla.js';
import { CSVParser } from '../../utils/csv-parser.js';

test('TeslaImporter with Real Data', async (t) => {
    const samplePath = path.resolve(import.meta.dirname, '../../../data-samples/energy/tesla/data');
    const content = fs.readFileSync(samplePath, 'utf-8');
    const rows = CSVParser.parse(content);

    await t.test('detects Tesla data with and without Solar Energy column, and supports Timestamp/Date headers', () => {
        assert.ok(TeslaImporter.detect(rows));
        assert.ok(TeslaImporter.detect([
            { 'Date time': '2025-01-01T00:00:00Z', 'Home (kWh)': '1.2', 'Vehicle (kWh)': '7.5' }
        ]));
        assert.ok(TeslaImporter.detect([
            { 'Timestamp': '2025-01-01T08:00:00Z', 'Solar Energy (kWh)': '12.4', 'Home (kWh)': '8.1' }
        ]));
        assert.strictEqual(TeslaImporter.detect([{ 'Solar Energy (kWh)': '12.4' }]), false);
        assert.strictEqual(TeslaImporter.detect([{ 'Date time': '2025-01-01', 'Other': '1' }]), false);

        const mappedTs = TeslaImporter.mapRow({
            'Timestamp': '2025-06-01T08:00:00Z',
            'Solar Energy (kWh)': '15.2',
            'Home (kWh)': '9.4'
        });
        assert.ok(mappedTs);
        assert.strictEqual(mappedTs.data.solar_kwh, 15.2);
        assert.strictEqual(mappedTs.data.home_consumption_kwh, 9.4);
    });

    await t.test('maps valid row correctly', () => {
        const row = rows.find(r => r['Date time'] === '2025-11-01T07:00:00.000-08:00');
        assert.ok(row, 'Should find the specific row');

        const mapped = TeslaImporter.mapRow(row);
        const expectedTimestamp = new Date('2025-11-01T07:00:00.000-08:00').getTime();

        assert.strictEqual(mapped.table, 'electricity_hourly');
        assert.strictEqual(mapped.data.timestamp, expectedTimestamp);
        assert.strictEqual(mapped.data.home_consumption_kwh, 26.8);
        assert.strictEqual(mapped.data.solar_kwh, 36.8);
    });

    await t.test('postProcess flags daily exports and aggregates sub-hourly 15m exports into hourly buckets', () => {
        const dailyItems = rows.slice(0, 5).map(r => TeslaImporter.mapRow(r).data);
        const processedDaily = TeslaImporter.postProcess({ electricity_hourly: dailyItems });
        assert.strictEqual(processedDaily.electricity_hourly.length, 5);
        assert.strictEqual(processedDaily.electricity_hourly[0]._isDailyAggregate, true);

        const subHourly = [
            '2025-06-01T10:00:00Z',
            '2025-06-01T10:15:00Z',
            '2025-06-01T10:30:00Z',
            '2025-06-01T10:45:00Z'
        ].map(ts => TeslaImporter.mapRow({
            'Date time': ts,
            'Solar Energy (kWh)': '1.25',
            'Home (kWh)': '0.5',
            'From Grid (kWh)': '0.1',
            'To Grid (kWh)': '0.85'
        }).data);

        const bucketed = TeslaImporter.postProcess({ electricity_hourly: subHourly });
        assert.strictEqual(bucketed.electricity_hourly.length, 1);
        assert.strictEqual(bucketed.electricity_hourly[0].solar_kwh, 5);
        assert.strictEqual(bucketed.electricity_hourly[0].home_consumption_kwh, 2);
        assert.strictEqual(bucketed.electricity_hourly[0].grid_import_kwh, 0.4);
        assert.strictEqual(bucketed.electricity_hourly[0].grid_export_kwh, 3.4);
        assert.strictEqual(bucketed.electricity_hourly[0]._isDailyAggregate, undefined);
    });
});
