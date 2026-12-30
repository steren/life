import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { DiveLogImporter } from './dive-logs.js';
import { CSVParser } from '../../utils/csv-parser.js';

describe('DiveLogImporter', () => {
    describe('detect', () => {
        it('should return true for valid Dive Log CSV headers', () => {
            const rows = [{ Spot: 'Mauresque', 'Depth (m)': '16,2', 'Time (min)': '30' }];
            assert.strictEqual(DiveLogImporter.detect(rows), true);
        });

        it('should return false for missing headers', () => {
            const rows = [{ Other: 'data' }];
            assert.strictEqual(DiveLogImporter.detect(rows), false);
        });

        it('should return false for empty rows', () => {
            assert.strictEqual(DiveLogImporter.detect([]), false);
        });
    });

    describe('mapRow', () => {
        it('should map a valid row with resolved coordinates, temperatures, and extra_json overflow', () => {
            const row = {
                Number: '109',
                Spot: 'Manta Heaven',
                City: 'Kona',
                Country: 'USA',
                Date: '18/08/2025',
                Type: 'Exploration',
                'Depth (m)': '11,6',
                'Time (min)': '50',
                Observations: 'Raies manta, cigale des mers',
                Center: 'Big Island Divers',
                Divers: 'Steren + Anne + 5 plongeurs + mono',
                '# divers': '8',
                'Température fond': '24',
                'Température surface': '26,5',
                Special: 'Nuit',
                Gas: 'EAN32'
            };

            const result = DiveLogImporter.mapRow(row);

            assert.deepStrictEqual(result, {
                table: 'dives',
                data: {
                    timestamp: new Date(2025, 7, 18).getTime(),
                    dive_number: 109,
                    spot: 'Manta Heaven',
                    city: 'Kona',
                    region: null,
                    country: 'USA',
                    lat: 19.6399,
                    lng: -155.9969,
                    max_depth_meters: 11.6,
                    duration_minutes: 50.0,
                    bottom_temp_c: 24.0,
                    surface_temp_c: 26.5,
                    dive_type: 'Exploration',
                    center: 'Big Island Divers',
                    divers: JSON.stringify(['Steren', 'Anne', '5 plongeurs', 'mono']),
                    total_divers: 8,
                    tz_offset_minutes: null,
                    extra_json: JSON.stringify({ Special: 'Nuit', Gas: 'EAN32' }),
                    note: 'Raies manta, cigale des mers'
                }
            });
        });

        it('should prefer explicit Latitude and Longitude columns when present', () => {
            const row = {
                Date: '18/08/2025',
                Spot: 'Custom Reef',
                Latitude: '19,7123',
                Longitude: '-156,0456',
                'Depth (m)': '18',
                'Time (min)': '45'
            };
            const result = DiveLogImporter.mapRow(row);
            assert.strictEqual(result.data.lat, 19.7123);
            assert.strictEqual(result.data.lng, -156.0456);
        });

        it('should handle missing city or country cleanly', () => {
            const row = {
                Date: '18/08/2025',
                Spot: 'Blue Hole',
                Country: 'Belize',
                'Depth (m)': '30',
                'Time (min)': '40'
            };

            const result = DiveLogImporter.mapRow(row);
            assert.strictEqual(result.data.spot, 'Blue Hole');
            assert.strictEqual(result.data.city, null);
            assert.strictEqual(result.data.country, 'Belize');
            assert.strictEqual(result.data.lat, 17.316);
            assert.strictEqual(result.data.lng, -87.5351);
        });

        it('should return null for invalid date', () => {
            const row = {
                Date: 'invalid-date',
                Spot: 'Manta Heaven',
                'Depth (m)': '11,6',
                'Time (min)': '50'
            };
            assert.strictEqual(DiveLogImporter.mapRow(row), null);
        });

        it('should parse data-samples/health/dive-logs.csv with aligned surface/bottom temperatures and Special', () => {
            const samplePath = path.resolve(import.meta.dirname, '../../../data-samples/health/dive-logs.csv');
            const rows = CSVParser.parse(fs.readFileSync(samplePath, 'utf-8'));
            assert.strictEqual(rows.length, 4);

            const dive106 = DiveLogImporter.mapRow(rows[0]);
            assert.strictEqual(dive106.data.surface_temp_c, null);
            assert.strictEqual(dive106.data.bottom_temp_c, 19);

            const dive107 = DiveLogImporter.mapRow(rows[1]);
            assert.strictEqual(dive107.data.surface_temp_c, 12.5);
            assert.strictEqual(dive107.data.bottom_temp_c, 11.0);

            const dive109 = DiveLogImporter.mapRow(rows[3]);
            assert.strictEqual(dive109.data.surface_temp_c, 26);
            assert.strictEqual(dive109.data.bottom_temp_c, 24);
            assert.strictEqual(JSON.parse(dive109.data.extra_json).Special, 'Nuit');
        });
    });

    describe('getTable', () => {
        it('should return dives', () => {
            assert.strictEqual(DiveLogImporter.getTable(), 'dives');
        });
    });
});
