import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { PgeImporter } from './pge.js';
import { CSVParser } from '../../utils/csv-parser.js';

test('PgeImporter with Real Data', async (t) => {
    const samplePath = path.resolve(import.meta.dirname, '../../../data-samples/energy/pge/pge_electric_usage.csv');
    const content = fs.readFileSync(samplePath, 'utf-8');

    await t.test('detects PGE data directly via CSVParser preamble skipping and extracts service Address location', () => {
        const rows = CSVParser.parse(content);
        assert.ok(PgeImporter.detect(rows));

        const firstRow = rows.find(r => r['TYPE'] === 'Electric usage' && r['DATE'] === '2025-01-01' && r['START TIME'] === '07:00');
        assert.ok(firstRow, 'Should find electricity row');

        const mapped = PgeImporter.mapRow(firstRow, { rows });
        assert.strictEqual(mapped.table, 'electricity_hourly');
        assert.strictEqual(mapped.data.location, '1234 STREET, MOUNTAIN VIEW CA 900003863');
        assert.strictEqual(mapped.data.grid_import_kwh, 0.36);
        assert.strictEqual(mapped.data.cost_usd, 0.13);
    });

    await t.test('detects and maps Gas data (with or without START TIME) and preserves NOTES', () => {
        const gasSamplePath = path.resolve(import.meta.dirname, '../../../data-samples/energy/pge/pge_natural_gas_usage.csv');
        const gasContent = fs.readFileSync(gasSamplePath, 'utf-8');
        const gasRows = CSVParser.parse(gasContent);

        assert.ok(PgeImporter.detect(gasRows));
        const gasRow = gasRows.find(r => r['DATE'] === '2025-12-13');
        assert.ok(gasRow, 'Should find row with data');

        const mapped = PgeImporter.mapRow(gasRow);
        assert.strictEqual(mapped.table, 'gas_daily');
        assert.strictEqual(mapped.data.date, '2025-12-13');
        assert.strictEqual(mapped.data.usage_therms, 2.05);
        assert.ok(typeof mapped.data.cost_usd === 'number');

        const dailyNoTime = [{ TYPE: 'Natural gas usage', DATE: '2025-12-14', 'USAGE (therms)': '1.80', COST: '$4.10', NOTES: 'Estimated read' }];
        assert.strictEqual(PgeImporter.detect(dailyNoTime), true);
        const mappedNoTime = PgeImporter.mapRow(dailyNoTime[0]);
        assert.strictEqual(mappedNoTime.data.note, 'Estimated read');
    });

    await t.test('aggregates 15-minute PG&E electric intervals into hourly buckets', () => {
        const rows15m = ['00:00', '00:15', '00:30', '00:45'].map(tStr =>
            PgeImporter.mapRow({
                TYPE: 'Electric usage',
                DATE: '2025-04-01',
                'START TIME': tStr,
                'IMPORT (kWh)': '0.25',
                'EXPORT (kWh)': '0.00',
                COST: '$0.10',
                NOTES: tStr === '00:15' ? 'Peak' : ''
            }).data
        );
        const processed = PgeImporter.postProcess({ electricity_hourly: rows15m });
        assert.strictEqual(processed.electricity_hourly.length, 1);
        assert.strictEqual(processed.electricity_hourly[0].grid_import_kwh, 1);
        assert.strictEqual(processed.electricity_hourly[0].cost_usd, 0.4);
        assert.strictEqual(processed.electricity_hourly[0].note, 'Peak');
    });
});
