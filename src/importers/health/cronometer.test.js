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
        const extra = JSON.parse(first.data.extra_nutrients_json);
        assert.ok('ALA (g)' in extra, 'Extra tracked Cronometer nutrients should be preserved in extra_nutrients_json');
    });

    it('should detect and parse real 6-column servings data as well as legacy per-item nutrient servings', () => {
        const content = readFileSync('data-samples/health/cronometer/servings.csv', 'utf8');
        const rows = CSVParser.parse(content);

        assert.ok(CronometerImporter.detect(rows), 'Should detect 6-column servings CSV');

        const mapped = rows.map(row => CronometerImporter.mapRow(row)).filter(r => r);
        assert.ok(mapped.length >= 300, 'Should parse synthetic 2025 meal entries');

        const first = mapped[0];
        assert.strictEqual(first.table, 'nutrition_servings');
        assert.strictEqual(first.data.meal_group, 'Breakfast');
        assert.strictEqual(first.data.food_name, 'Rolled Oats, Dry');
        assert.strictEqual(first.data.amount, '0.5 cup');
        assert.strictEqual(first.data.category, 'Cereals, Grains and Pasta');

        // Legacy Cronometer servings export with inline nutrient columns
        const legacyRows = CSVParser.parse(
            'Day,Time,Group,Food Name,Amount,Energy (kcal),Protein (g),Category\n2025-02-07,08:00 AM,Breakfast,"Oatmeal","1 cup",150.0,5.0,"Grains"'
        );
        assert.ok(CronometerImporter.detect(legacyRows));
        const legacyMapped = CronometerImporter.mapRow(legacyRows[0]);
        assert.strictEqual(legacyMapped.data.energy_kcal, 150.0);
        assert.strictEqual(legacyMapped.data.protein_g, 5.0);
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

    it('should consolidate "Include diary group rows" Daily Nutrition exports and preserve _groups meal subtotals', () => {
        const groupOnlyCsv = [
            'Date,Group,Energy (kcal),Fat (g),Carbs (g),Protein (g),Completed',
            '2025-07-01,Breakfast,500,18,55,30,true',
            '2025-07-01,Lunch,700,24,75,45,true',
            '2025-07-01,Dinner,900,32,95,55,true',
            '2025-07-01,Snacks,0,0,0,0,true'
        ].join('\n');
        const groupRows = CSVParser.parse(groupOnlyCsv);
        assert.strictEqual(CronometerImporter.detect(groupRows), true);
        const mappedGroups = groupRows.map(r => CronometerImporter.mapRow(r).data);
        const summed = CronometerImporter.postProcess({ nutrition_daily: mappedGroups });
        assert.strictEqual(summed.nutrition_daily.length, 1);
        assert.strictEqual(summed.nutrition_daily[0].energy_kcal, 2100);
        assert.strictEqual(summed.nutrition_daily[0].protein_g, 130);
        const extra = JSON.parse(summed.nutrition_daily[0].extra_nutrients_json);
        assert.strictEqual(extra._groups.Breakfast.energy_kcal, 500);
        assert.strictEqual(extra._groups.Lunch.energy_kcal, 700);
        assert.strictEqual(extra._groups.Dinner.energy_kcal, 900);

        // Export Food & Recipe Entries without per-item calories or Time column
        const strippedServings = CSVParser.parse('Day,Group,Food Name,Amount,Category\n2025-07-01,Breakfast,"Chobani, Greek Yogurt","1 container",Dairy');
        assert.strictEqual(CronometerImporter.detect(strippedServings), true);
        const serving = CronometerImporter.mapRow(strippedServings[0]);
        assert.strictEqual(serving.table, 'nutrition_servings');
        assert.strictEqual(serving.data.meal_group, 'Breakfast');
        assert.strictEqual(serving.data.food_name, 'Chobani, Greek Yogurt');

        // Unlogged empty Cronometer diary placeholder rows (all blank nutrients, Completed=false) are dropped
        const withBlankDay = CSVParser.parse(
            'Date,Energy (kcal),Fat (g),Carbs (g),Protein (g),Completed\n2025-07-01,,,,false\n2025-07-02,2150,75,230,140,false'
        );
        const mappedWithBlank = withBlankDay.map(r => CronometerImporter.mapRow(r).data);
        const cleaned = CronometerImporter.postProcess({ nutrition_daily: mappedWithBlank });
        assert.strictEqual(cleaned.nutrition_daily.length, 1);
        assert.strictEqual(cleaned.nutrition_daily[0].date, '2025-07-02');
    });
});
