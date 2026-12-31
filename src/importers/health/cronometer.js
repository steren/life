import { BaseImporter } from '../base-importer.js';
import { extractDateKey } from '../../utils/day-range.js';
import { parseFlexibleTimestamp } from '../../utils/date-parser.js';

const KJ_TO_KCAL = 1 / 4.184;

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

const NUTRIENT_DB_COLS = new Set(Object.values(NUTRIENT_MAP));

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

function round4(n) {
    return Math.round(n * 10000) / 10000;
}

function buildGroupSubtotalsMap(rows) {
    const groups = {};
    for (const r of rows) {
        const g = r._diaryGroup;
        if (!g || /^(all|total|daily total)$/i.test(g)) continue;
        const entry = groups[g] || { energy_kcal: 0, fat_g: 0, carbs_g: 0, protein_g: 0, _hasAny: false };
        if (r.energy_kcal != null) { entry.energy_kcal = round4(entry.energy_kcal + r.energy_kcal); entry._hasAny = true; }
        if (r.fat_g != null) { entry.fat_g = round4(entry.fat_g + r.fat_g); entry._hasAny = true; }
        if (r.carbs_g != null) { entry.carbs_g = round4(entry.carbs_g + r.carbs_g); entry._hasAny = true; }
        if (r.protein_g != null) { entry.protein_g = round4(entry.protein_g + r.protein_g); entry._hasAny = true; }
        groups[g] = entry;
    }
    const cleaned = {};
    for (const [g, val] of Object.entries(groups)) {
        if (val._hasAny) {
            cleaned[g] = {
                energy_kcal: val.energy_kcal,
                fat_g: val.fat_g,
                carbs_g: val.carbs_g,
                protein_g: val.protein_g
            };
        }
    }
    return Object.keys(cleaned).length > 0 ? cleaned : null;
}

function attachGroupsToExtraJson(rowObj, groupsMap) {
    if (!groupsMap) return;
    let extra = {};
    if (rowObj.extra_nutrients_json) {
        try {
            extra = JSON.parse(rowObj.extra_nutrients_json) || {};
        } catch {
            extra = {};
        }
    }
    extra._groups = groupsMap;
    rowObj.extra_nutrients_json = JSON.stringify(extra);
}

function sumDailyGroupRows(rows) {
    const base = { date: rows[0].date, completed: 0 };
    if (rows[0].source) base.source = rows[0].source;

    const nutrientSums = new Map();
    const extraSums = new Map();
    const notes = [];

    for (const r of rows) {
        if (r.completed) base.completed = 1;
        if (r.note && !notes.includes(r.note)) notes.push(r.note);

        for (const col of NUTRIENT_DB_COLS) {
            if (!(col in r)) continue;
            const val = r[col];
            if (val === null || val === undefined) {
                if (!nutrientSums.has(col)) nutrientSums.set(col, null);
            } else {
                nutrientSums.set(col, round4((nutrientSums.get(col) || 0) + val));
            }
        }

        if (r.extra_nutrients_json) {
            try {
                const parsed = JSON.parse(r.extra_nutrients_json);
                for (const [k, v] of Object.entries(parsed)) {
                    if (k === '_groups') continue;
                    if (typeof v === 'number') {
                        extraSums.set(k, round4((extraSums.get(k) || 0) + v));
                    } else if (!extraSums.has(k)) {
                        extraSums.set(k, v);
                    }
                }
            } catch {
                // Ignore malformed extra JSON
            }
        }
    }

    for (const [col, val] of nutrientSums.entries()) {
        base[col] = val;
    }
    if (extraSums.size > 0) {
        base.extra_nutrients_json = JSON.stringify(Object.fromEntries(extraSums));
    }
    if (notes.length > 0) {
        base.note = notes.join('; ');
    }
    return base;
}

export class CronometerImporter extends BaseImporter {
    static get source() {
        return 'cronometer';
    }

    static detect(rows) {
        if (!rows || !Array.isArray(rows) || rows.length === 0) return false;
        const first = rows[0];
        if (!first || typeof first !== 'object') return false;

        const isServings = 'Food Name' in first && ('Day' in first || 'Date' in first) && ('Group' in first || 'Amount' in first || 'Category' in first);
        const isDaily = !isServings && 'Date' in first && ('Completed' in first || 'Energy (kcal)' in first || 'Energy (kJ)' in first);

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

            if (!('energy_kcal' in data) && ('Energy (kJ)' in sourceRow)) {
                const kj = parseNullableNutrient(sourceRow['Energy (kJ)']);
                data.energy_kcal = kj === null ? null : round4(kj * KJ_TO_KCAL);
            }

            // Convert Vitamin D (IU) to µg (1 IU = 0.025 µg) when µg isn't directly supplied
            if (!('vitamin_d_ug' in data) && ('Vitamin D (IU)' in sourceRow)) {
                const iu = parseNullableNutrient(sourceRow['Vitamin D (IU)']);
                data.vitamin_d_ug = iu === null ? null : round4(iu * 0.025);
            }

            // Preserve any additional unmapped nutrient columns (e.g. Biotin, Chromium, Iodine)
            for (const [header, rawVal] of Object.entries(sourceRow)) {
                if (header in NUTRIENT_MAP || header === 'Vitamin D (IU)' || header === 'Energy (kJ)' || METADATA_COLUMNS.has(header)) {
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

        // 1. Servings ("Export Food & Recipe Entries" — with or without Diary Timestamps or per-item calories)
        if ('Food Name' in row && ('Day' in row || 'Date' in row)) {
            const dayStr = row.Day || row.Date;
            if (!dayStr) return null;
            const data = mapNutrients(row);
            const timeStr = row.Time || '00:00';
            data.timestamp = parseFlexibleTimestamp(`${dayStr} ${timeStr}`);

            const rawGroup = row.Group !== undefined && row.Group !== null ? String(row.Group).trim() : '';
            data.meal_group = rawGroup || 'Uncategorized';
            data.food_name = row['Food Name'];
            data.amount = row.Amount ?? null;
            data.category = row.Category ?? null;

            if (!data.timestamp || isNaN(data.timestamp)) return null;

            return {
                table: 'nutrition_servings',
                data
            };
        }

        // 2. Daily Summary ("Export Daily Nutrition" — with or without "Include diary group rows")
        if ('Date' in row && ('Completed' in row || 'Energy (kcal)' in row || 'Energy (kJ)' in row)) {
            const date = extractDateKey(row.Date);
            if (!date) return null;

            const data = mapNutrients(row);
            data.date = date;
            data.completed = /^(true|1|yes)$/i.test(String(row.Completed ?? '').trim()) ? 1 : 0;
            if ('Group' in row) {
                data._diaryGroup = String(row.Group ?? '').trim();
            }

            return {
                table: 'nutrition_daily',
                data
            };
        }

        return null;
    }

    /**
     * Consolidates "Include diary group rows" Daily Nutrition exports into one daily row per date,
     * preserving per-meal-group subtotals (`Breakfast`, `Lunch`, `Dinner`, `Snacks`) inside
     * `extra_nutrients_json._groups` so Timeline displays per-meal calories even when Cronometer's
     * Food & Recipe Entries export omits per-item nutrients.
     */
    static postProcess(itemsByTable) {
        const daily = itemsByTable['nutrition_daily'];
        if (!daily || daily.length === 0) return itemsByTable;

        const byDate = new Map();
        for (const item of daily) {
            const key = `${item.date}|${item.source || ''}`;
            if (!byDate.has(key)) byDate.set(key, []);
            byDate.get(key).push(item);
        }

        const consolidated = [];
        for (const rows of byDate.values()) {
            if (rows.length === 1) {
                const single = { ...rows[0] };
                const groupsMap = buildGroupSubtotalsMap(rows);
                delete single._diaryGroup;
                attachGroupsToExtraJson(single, groupsMap);
                consolidated.push(single);
                continue;
            }

            const hasGroupTag = rows.some(r => r._diaryGroup !== undefined);
            if (!hasGroupTag) {
                const last = { ...rows[rows.length - 1] };
                delete last._diaryGroup;
                consolidated.push(last);
                continue;
            }

            const groupsMap = buildGroupSubtotalsMap(rows);

            const explicitTotal = rows.find(r => /^(all|total|daily total)$/i.test(r._diaryGroup || ''));
            if (explicitTotal) {
                const chosen = { ...explicitTotal };
                delete chosen._diaryGroup;
                attachGroupsToExtraJson(chosen, groupsMap);
                consolidated.push(chosen);
                continue;
            }

            const blankGroupRows = rows.filter(r => r._diaryGroup === '');
            const namedGroupRows = rows.filter(r => r._diaryGroup !== '');
            if (blankGroupRows.length === 1 && namedGroupRows.length >= 1) {
                const blankKcal = blankGroupRows[0].energy_kcal || 0;
                const namedSumKcal = namedGroupRows.reduce((s, r) => s + (r.energy_kcal || 0), 0);
                if (namedSumKcal > 0 && Math.abs(blankKcal - namedSumKcal) <= 1.5) {
                    const chosen = { ...blankGroupRows[0] };
                    delete chosen._diaryGroup;
                    attachGroupsToExtraJson(chosen, groupsMap);
                    consolidated.push(chosen);
                    continue;
                }
            }

            const summed = sumDailyGroupRows(rows);
            attachGroupsToExtraJson(summed, groupsMap);
            consolidated.push(summed);
        }

        itemsByTable['nutrition_daily'] = consolidated.filter(row => {
            if (row.completed || row.note || row.extra_nutrients_json) return true;
            for (const col of NUTRIENT_DB_COLS) {
                if (row[col] !== null && row[col] !== undefined) return true;
            }
            return false;
        });
        return itemsByTable;
    }
}
