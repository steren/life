import { BaseImporter } from '../base-importer.js';
import { extractDateKey } from '../../utils/day-range.js';
import { parseFlexibleTimestamp } from '../../utils/date-parser.js';

const NUTRIENT_MAP = {
    'Energy (kcal)': 'energy_kcal',
    'Alcohol (g)': 'alcohol_g',
    'Caffeine (mg)': 'caffeine_mg',
    'Water (g)': 'water_g',
    'B1 (Thiamine) (mg)': 'b1_mg',
    'B2 (Riboflavin) (mg)': 'b2_mg',
    'B3 (Niacin) (mg)': 'b3_mg',
    'B5 (Pantothenic Acid) (mg)': 'b5_mg',
    'B6 (Pyridoxine) (mg)': 'b6_mg',
    'B12 (Cobalamin) (µg)': 'b12_ug',
    'Folate (µg)': 'folate_ug',
    'Vitamin A (µg)': 'vitamin_a_ug',
    'Vitamin C (mg)': 'vitamin_c_mg',
    'Vitamin D (µg)': 'vitamin_d_ug',
    'Vitamin D (ug)': 'vitamin_d_ug',
    'Vitamin E (mg)': 'vitamin_e_mg',
    'Vitamin K (µg)': 'vitamin_k_ug',
    'Calcium (mg)': 'calcium_mg',
    'Copper (mg)': 'copper_mg',
    'Iron (mg)': 'iron_mg',
    'Magnesium (mg)': 'magnesium_mg',
    'Manganese (mg)': 'manganese_mg',
    'Phosphorus (mg)': 'phosphorus_mg',
    'Potassium (mg)': 'potassium_mg',
    'Selenium (µg)': 'selenium_ug',
    'Sodium (mg)': 'sodium_mg',
    'Zinc (mg)': 'zinc_mg',
    'Carbs (g)': 'carbs_g',
    'Fiber (g)': 'fiber_g',
    'Starch (g)': 'starch_g',
    'Sugars (g)': 'sugars_g',
    'Added Sugars (g)': 'added_sugars_g',
    'Net Carbs (g)': 'net_carbs_g',
    'Fat (g)': 'fat_g',
    'Cholesterol (mg)': 'cholesterol_mg',
    'Monounsaturated (g)': 'monounsaturated_g',
    'Polyunsaturated (g)': 'polyunsaturated_g',
    'Saturated (g)': 'saturated_g',
    'Trans-Fats (g)': 'trans_fats_g',
    'Omega-3 (g)': 'omega_3_g',
    'Omega-6 (g)': 'omega_6_g',
    'Cystine (g)': 'cystine_g',
    'Histidine (g)': 'histidine_g',
    'Isoleucine (g)': 'isoleucine_g',
    'Leucine (g)': 'leucine_g',
    'Lysine (g)': 'lysine_g',
    'Methionine (g)': 'methionine_g',
    'Phenylalanine (g)': 'phenylalanine_g',
    'Protein (g)': 'protein_g',
    'Threonine (g)': 'threonine_g',
    'Tryptophan (g)': 'tryptophan_g',
    'Tyrosine (g)': 'tyrosine_g',
    'Valine (g)': 'valine_g'
};

const METADATA_COLUMNS = new Set([
    'Date', 'Day', 'Time', 'Group', 'Food Name', 'Amount', 'Category', 'Completed', 'Note', 'Comments'
]);

function parseNullableNutrient(raw) {
    if (raw === undefined || raw === null) return null;
    const str = String(raw).trim();
    if (str === '') return null;
    const num = parseFloat(str);
    return Number.isNaN(num) ? null : num;
}

export class CronometerImporter extends BaseImporter {
    static get source() {
        return 'cronometer';
    }

    static detect(rows) {
        if (!rows || !Array.isArray(rows) || rows.length === 0) return false;
        const first = rows[0];
        if (!first || typeof first !== 'object') return false;

        const isDaily = 'Date' in first && 'Completed' in first && 'Energy (kcal)' in first;
        const isServings = 'Day' in first && 'Time' in first && 'Group' in first && 'Food Name' in first;

        return isDaily || isServings;
    }

    static detectConfidence(rows, context = {}) {
        return this.detect(rows, context) ? 95 : 0;
    }

    static getTable() {
        return null; // Dynamic
    }

    static mapRow(row) {
        const mapNutrients = (sourceRow) => {
            const data = {};
            const extra = {};

            for (const [csvHeader, dbCol] of Object.entries(NUTRIENT_MAP)) {
                if (!(csvHeader in sourceRow)) continue;
                data[dbCol] = parseNullableNutrient(sourceRow[csvHeader]);
            }

            // Convert Vitamin D (IU) to µg (1 IU = 0.025 µg) when µg isn't directly supplied
            if (!('vitamin_d_ug' in data) && ('Vitamin D (IU)' in sourceRow)) {
                const iu = parseNullableNutrient(sourceRow['Vitamin D (IU)']);
                data.vitamin_d_ug = iu === null ? null : Math.round(iu * 0.025 * 10000) / 10000;
            }

            // Preserve any additional unmapped nutrient columns (e.g. Biotin, Chromium, Iodine)
            for (const [header, rawVal] of Object.entries(sourceRow)) {
                if (header in NUTRIENT_MAP || header === 'Vitamin D (IU)' || METADATA_COLUMNS.has(header)) {
                    continue;
                }
                if (rawVal === undefined || rawVal === null || String(rawVal).trim() === '') continue;
                const num = parseFloat(rawVal);
                extra[header] = Number.isNaN(num) ? rawVal : num;
            }

            if (Object.keys(extra).length > 0) {
                data.extra_nutrients_json = JSON.stringify(extra);
            }

            const rawNote = sourceRow.Note ?? sourceRow.Comments;
            if (rawNote !== undefined && rawNote !== null && String(rawNote).trim() !== '') {
                data.note = String(rawNote).trim();
            }

            return data;
        };

        // 1. Daily Summary
        if ('Date' in row && 'Completed' in row) {
            const date = extractDateKey(row.Date);
            if (!date) return null;

            const data = mapNutrients(row);
            data.date = date;
            data.completed = /^(true|1|yes)$/i.test(String(row.Completed ?? '').trim()) ? 1 : 0;

            return {
                table: 'nutrition_daily',
                data
            };
        }

        // 2. Servings
        if ('Day' in row && 'Time' in row) {
            const data = mapNutrients(row);
            const timeStr = row.Time || '00:00';
            data.timestamp = parseFlexibleTimestamp(`${row.Day} ${timeStr}`);

            data.meal_group = row.Group;
            data.food_name = row['Food Name'];
            data.amount = row.Amount;
            data.category = row.Category;

            if (!data.timestamp || isNaN(data.timestamp)) return null;

            return {
                table: 'nutrition_servings',
                data
            };
        }

        return null;
    }
}
