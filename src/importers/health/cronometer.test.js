import { CronometerImporter } from './cronometer.js';
import { CSVParser } from '../../utils/csv-parser.js';
import { readFileSync } from 'fs';
import { describe, it } from 'node:test';
import assert from 'node:assert';

describe('CronometerImporter', () => {

    it('should detect and parse daily summary data with calendar date key', () => {
        const content = readFileSync('data-samples/health/cronometer/dailysummary.csv', 'utf8');
        const rows = CSVParser.parse(content);

        assert.ok(CronometerImporter.detect(rows), 'Should detect daily summary CSV');

        const mapped = rows.map(row => CronometerImporter.mapRow(row)).filter(r => r);
        assert.strictEqual(mapped.length, 365, 'Should parse 365 rows');

        const first = mapped[0];
        assert.strictEqual(first.table, 'nutrition_daily');
        assert.strictEqual(first.data.date, '2025-01-01');
        assert.strictEqual(first.data.energy_kcal, 2244.85);
        assert.strictEqual(first.data.protein_g, 147.34);
        assert.strictEqual(first.data.completed, 1);
    });

    it('should detect and parse servings data', () => {
        const content = readFileSync('data-samples/health/cronometer/servings.csv', 'utf8');
        const rows = CSVParser.parse(content);

        assert.ok(CronometerImporter.detect(rows), 'Should detect servings CSV');

        const mapped = rows.map(row => CronometerImporter.mapRow(row)).filter(r => r);
        assert.strictEqual(mapped.length, 4, 'Should parse 4 rows');

        const first = mapped[0];
        assert.strictEqual(first.table, 'nutrition_servings');
        assert.strictEqual(first.data.meal_group, 'Breakfast');
        assert.strictEqual(first.data.food_name, 'Oatmeal');
        assert.strictEqual(first.data.energy_kcal, 150.0);
    });

    it('should convert Vitamin D (IU) to vitamin_d_ug and capture extra nutrients JSON', () => {
        const row = {
            'Date': '2025-06-01',
            'Completed': 'true',
            'Energy (kcal)': '2100',
            'Vitamin D (IU)': '600',
            'Biotin (µg)': '35.5',
            'Iodine (µg)': '150'
        };
        const mapped = CronometerImporter.mapRow(row);
        assert.strictEqual(mapped.data.vitamin_d_ug, 15);
        assert.deepStrictEqual(JSON.parse(mapped.data.extra_nutrients_json), {
            'Biotin (µg)': 35.5,
            'Iodine (µg)': 150
        });
    });

    it('should preserve null for blank nutrient cells and omit absent columns without fabricating zeros', () => {
        const row = { 'Date': '2026-01-01', 'Completed': 'TRUE', 'Energy (kcal)': '2000', 'Protein (g)': '', 'Alcohol (g)': '0' };
        const mapped = CronometerImporter.mapRow(row);

        assert.strictEqual(mapped.data.energy_kcal, 2000);
        assert.strictEqual(mapped.data.completed, 1, 'Case-insensitive Completed=TRUE should map to 1');
        assert.strictEqual(mapped.data.protein_g, null, 'Empty cell means unknown nutrient data, not 0 g');
        assert.strictEqual(mapped.data.alcohol_g, 0, 'Explicit 0 remains 0');
        assert.ok(!('carbs_g' in mapped.data), 'Absent nutrient should be omitted, not set to 0');
    });

    it('should handle BOM in CSVParser (Integration check)', () => {
        const content = '\uFEFFDate,Energy (kcal),Completed\n2026-01-01,2000,true';
        const rows = CSVParser.parse(content);
        assert.strictEqual(rows.length, 1);
        assert.ok('Date' in rows[0], 'Header should be Date, not \\uFEFFDate');
    });
});
