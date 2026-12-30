import { describe, it } from 'node:test';
import assert from 'node:assert';
import { FlumeImporter } from './flume.js';

describe('FlumeImporter', () => {
    describe('detect', () => {
        it('should return true for valid Flume CSV rows in liters or gallons', () => {
            assert.strictEqual(FlumeImporter.detect([{ datetime: '2023-01-01 00:00:00', liters: '100' }]), true);
            assert.strictEqual(FlumeImporter.detect([{ datetime: '2023-01-01 00:00:00', gallons: '50' }]), true);
        });

        it('should return false for invalid rows', () => {
            const rows = [{ other: 'data' }];
            assert.strictEqual(FlumeImporter.detect(rows), false);
        });

        it('should return false for empty rows', () => {
            assert.strictEqual(FlumeImporter.detect([]), false);
        });
    });

    describe('mapRow & postProcess', () => {
        it('should map a valid liters row to calendar date and usage_liters', () => {
            const row = { datetime: '2025-11-01 00:00:00', liters: '4059.12' };
            const result = FlumeImporter.mapRow(row);

            assert.deepStrictEqual(result, {
                table: 'water_daily',
                data: {
                    date: '2025-11-01',
                    usage_liters: 4059.12
                }
            });
        });

        it('should convert US gallons exports to liters and sum intraday hourly buckets per date', () => {
            const r1 = FlumeImporter.mapRow({ datetime: '2025-11-01 01:00:00', gallons: '10' }).data;
            const r2 = FlumeImporter.mapRow({ datetime: '2025-11-01 02:00:00', gallons: '10' }).data;
            assert.strictEqual(r1.usage_liters, 37.85);

            const processed = FlumeImporter.postProcess({ water_daily: [r1, r2] });
            assert.strictEqual(processed.water_daily.length, 1);
            assert.strictEqual(processed.water_daily[0].date, '2025-11-01');
            assert.strictEqual(processed.water_daily[0].usage_liters, 75.7);
        });

        it('should return null for invalid data or missing fields', () => {
            assert.strictEqual(FlumeImporter.mapRow({ datetime: 'invalid', liters: '100' }), null);
            assert.strictEqual(FlumeImporter.mapRow({ datetime: '2023-01-01', liters: 'invalid' }), null);
            assert.strictEqual(FlumeImporter.mapRow({ liters: '100' }), null);
        });
    });

    describe('getTable', () => {
        it('should return water_daily', () => {
            assert.strictEqual(FlumeImporter.getTable(), 'water_daily');
        });
    });
});
