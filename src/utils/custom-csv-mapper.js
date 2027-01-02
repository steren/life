import { CSVParser } from './csv-parser.js';
import { parseMinorUnits } from './currency.js';
import { parseFlexibleTimestamp } from './date-parser.js';
import { extractDateKey, formatLocalDate } from './day-range.js';

const LITERS_PER_US_GALLON = 3.785411784;
const METERS_PER_FOOT = 0.3048;
const METERS_PER_MILE = 1609.344;
const KG_PER_LB = 0.45359237;
const THERMS_PER_CCF = 1.037;
const KWH_PER_THERM = 29.3001;

const SOURCE_FIELD = {
    key: 'source',
    label: 'Source Tag (per-row)',
    type: 'text',
    exactOnly: true,
    schemaOnly: true,
    aliases: ['source']
};

const ALL_NUTRITION_DECIMAL_COLUMNS = [
    'energy_kcal', 'alcohol_g', 'caffeine_mg', 'water_g',
    'b1_mg', 'b2_mg', 'b3_mg', 'b5_mg', 'b6_mg', 'b12_ug', 'folate_ug',
    'vitamin_a_ug', 'vitamin_c_mg', 'vitamin_d_ug', 'vitamin_e_mg', 'vitamin_k_ug',
    'calcium_mg', 'copper_mg', 'iron_mg', 'magnesium_mg', 'manganese_mg',
    'phosphorus_mg', 'potassium_mg', 'selenium_ug', 'sodium_mg', 'zinc_mg',
    'carbs_g', 'fiber_g', 'starch_g', 'sugars_g', 'added_sugars_g', 'net_carbs_g',
    'fat_g', 'cholesterol_mg', 'monounsaturated_g', 'polyunsaturated_g',
    'saturated_g', 'trans_fats_g', 'omega_3_g', 'omega_6_g',
    'cystine_g', 'histidine_g', 'isoleucine_g', 'leucine_g', 'lysine_g',
    'methionine_g', 'phenylalanine_g', 'protein_g', 'threonine_g',
    'tryptophan_g', 'tyrosine_g', 'valine_g'
];

function buildRemainingNutrientFields(alreadyDefinedKeys) {
    const existing = new Set(alreadyDefinedKeys);
    const out = [];
    for (const col of ALL_NUTRITION_DECIMAL_COLUMNS) {
        if (existing.has(col)) continue;
        const baseName = col.replace(/_(?:kcal|mg|ug|g)$/, '').replace(/_/g, ' ');
        const aliases = [col];
        if (baseName.length >= 4) aliases.push(baseName);
        if (/^b\d+$/.test(baseName)) aliases.push(`vitamin ${baseName}`);
        out.push({
            key: col,
            label: col,
            type: 'decimal',
            schemaOnly: true,
            aliases
        });
    }
    out.push({
        key: 'extra_nutrients_json',
        label: 'Extra Nutrients JSON',
        type: 'text',
        exactOnly: true,
        schemaOnly: true,
        aliases: ['extra_nutrients_json']
    });
    return out;
}

/**
 * Target table definitions for interactive CSV column mapping, grouped by domain.
 * Virtual fields (prefixed with `_`) provide built-in unit conversions, sign conventions,
 * and split Date + Time merging before committing to SQLite.
 */
export const CUSTOM_CSV_TABLES = [
    // --- Energy & Water ---
    {
        table: 'electricity_hourly',
        label: 'Electricity — Solar, Grid & Cost',
        group: 'Energy & Water',
        category: 'energy',
        timeMode: 'timestamp',
        overflowCol: null,
        keywords: ['kwh', 'wh', 'solar', 'pv', 'grid', 'powerwall', 'electric', 'electricity', 'consumption', 'export', 'import', 'inverter', 'ev', 'charging'],
        fields: [
            { key: 'timestamp', label: 'Date / Timestamp', type: 'datetime', required: true, aliases: ['date time', 'datetime', 'timestamp', 'date', 'start date', 'period', 'hour'] },
            { key: '_time_of_day', label: 'Start Time (combines with Date)', type: 'time', aliases: ['start time', 'time', 'hour of day', 'heure'] },
            { key: 'location', label: 'Location / Service Address', type: 'text', aliases: ['location', 'address', 'service address', 'property', 'site', 'site name'] },
            { key: 'grid_import_kwh', label: 'Grid Import (kWh)', type: 'decimal', aliases: ['import (kwh)', 'from grid (kwh)', 'grid import', 'import kwh', 'imported', 'delivered', 'grid usage', 'kwh used', 'usage (kwh)'] },
            { key: '_grid_import_wh', label: 'Grid Import (Wh → kWh)', type: 'decimal', aliases: ['import (wh)', 'from grid (wh)', 'grid import wh'] },
            { key: 'grid_export_kwh', label: 'Grid Export (kWh)', type: 'decimal', aliases: ['export (kwh)', 'to grid (kwh)', 'grid export', 'export kwh', 'exported', 'received', 'feed in'] },
            { key: '_grid_export_wh', label: 'Grid Export (Wh → kWh)', type: 'decimal', aliases: ['export (wh)', 'to grid (wh)', 'grid export wh'] },
            { key: '_net_grid_kwh', label: 'Net Grid Flow (kWh, +import / -export)', type: 'decimal', aliases: ['net grid', 'grid (kwh)', 'net usage (kwh)', 'net kwh', 'net meter'] },
            { key: 'solar_kwh', label: 'Solar Production (kWh)', type: 'decimal', aliases: ['solar energy (kwh)', 'solar (kwh)', 'solar', 'pv (kwh)', 'solar generation', 'solar produced', 'production (kwh)', 'generated (kwh)'] },
            { key: '_solar_wh', label: 'Solar Production (Wh → kWh)', type: 'decimal', aliases: ['solar (wh)', 'pv (wh)', 'production (wh)', 'solar wh'] },
            { key: 'home_consumption_kwh', label: 'Home Consumption (kWh)', type: 'decimal', aliases: ['home (kwh)', 'home consumption', 'consumption (kwh)', 'load (kwh)', 'house (kwh)', 'total usage (kwh)'] },
            { key: 'vehicle_kwh', label: 'EV / Vehicle Charging (kWh)', type: 'decimal', aliases: ['vehicle (kwh)', 'ev (kwh)', 'wall connector', 'car charging'] },
            { key: 'battery_kwh', label: 'Battery / Powerwall (kWh)', type: 'decimal', aliases: ['from powerwall (kwh)', 'powerwall (kwh)', 'battery (kwh)', 'storage (kwh)'] },
            { key: 'cost_usd', label: 'Cost (USD)', type: 'currency', aliases: ['cost', 'cost ($)', 'cost (usd)', 'bill', 'charge ($)', 'electric cost'] },
            { key: 'note', label: 'Note', type: 'text', aliases: ['note', 'notes', 'comment', 'comments', 'remarks', 'remark', 'memo'] },
            SOURCE_FIELD
        ]
    },
    {
        table: 'gas_daily',
        label: 'Natural Gas — Daily Usage & Cost',
        group: 'Energy & Water',
        category: 'energy',
        timeMode: 'date',
        overflowCol: null,
        keywords: ['therm', 'therms', 'natural gas', 'gas usage', 'ccf', 'gaz'],
        fields: [
            { key: 'date', label: 'Date', type: 'date', required: true, aliases: ['date', 'day', 'billing date', 'usage date'] },
            { key: 'location', label: 'Location / Service Address', type: 'text', aliases: ['location', 'address', 'service address', 'property', 'site', 'site name'] },
            { key: 'usage_therms', label: 'Gas Usage (therms)', type: 'decimal', aliases: ['usage (therms)', 'therms', 'gas (therms)', 'usage', 'gas usage'] },
            { key: '_usage_ccf', label: 'Gas Usage (CCF → therms)', type: 'decimal', aliases: ['ccf', 'usage (ccf)', 'hundred cubic feet'] },
            { key: '_usage_kwh_gas', label: 'Gas Usage (kWh → therms)', type: 'decimal', aliases: ['gas (kwh)', 'kwh gas'] },
            { key: 'cost_usd', label: 'Cost (USD)', type: 'currency', aliases: ['cost', 'cost ($)', 'cost (usd)', 'amount ($)'] },
            { key: 'note', label: 'Note', type: 'text', aliases: ['note', 'notes', 'comment', 'comments', 'remarks', 'remark', 'memo'] },
            SOURCE_FIELD
        ]
    },
    {
        table: 'water_daily',
        label: 'Water — Daily Usage',
        group: 'Energy & Water',
        category: 'water',
        timeMode: 'date',
        overflowCol: null,
        keywords: ['water', 'liters', 'litres', 'gallons', 'flume', 'eau', 'm3'],
        fields: [
            { key: 'date', label: 'Date', type: 'date', required: true, aliases: ['date', 'datetime', 'date_time', 'day'] },
            { key: 'location', label: 'Location / Service Address', type: 'text', aliases: ['location', 'address', 'service address', 'property', 'site', 'site name'] },
            { key: 'usage_liters', label: 'Water Usage (Liters)', type: 'decimal', aliases: ['liters', 'litres', 'water_usage_l', 'usage (l)', 'volume (l)', 'water (l)'] },
            { key: '_usage_gallons', label: 'Water Usage (US Gallons → Liters)', type: 'decimal', aliases: ['gallons', 'gal', 'water_usage_gal', 'usage (gal)', 'usage (gallons)', 'water (gal)'] },
            { key: '_usage_m3', label: 'Water Usage (m³ → Liters)', type: 'decimal', aliases: ['m3', 'cubic meters', 'usage (m3)'] },
            { key: 'note', label: 'Note', type: 'text', aliases: ['note', 'notes', 'comment', 'comments', 'remarks', 'remark', 'memo'] },
            SOURCE_FIELD
        ]
    },

    // --- Health & Fitness ---
    {
        table: 'dives',
        label: 'Scuba Dives — Dive Log',
        group: 'Health & Fitness',
        category: 'health',
        timeMode: 'timestamp',
        overflowCol: null,
        keywords: ['dive', 'spot', 'depth', 'profondeur', 'plongee', 'bottom temp', 'surface temp', 'scuba', 'divers', 'buddy', 'tank', 'visibility'],
        fields: [
            { key: 'timestamp', label: 'Date / Timestamp', type: 'datetime', required: true, aliases: ['date', 'datetime', 'dive date', 'timestamp'] },
            { key: '_time_of_day', label: 'Time of Dive (combines with Date)', type: 'time', aliases: ['time', 'heure', 'time in', 'entry time', 'start time'] },
            { key: 'dive_number', label: 'Dive Number (#)', type: 'integer', aliases: ['number', 'dive number', 'dive #', 'no', '#', 'num', 'numero'] },
            { key: 'spot', label: 'Dive Site / Spot', type: 'text', aliases: ['spot', 'dive site', 'site', 'location name', 'reef'] },
            { key: 'city', label: 'City / Island', type: 'text', aliases: ['city', 'ville', 'island', 'town', 'area'] },
            { key: 'region', label: 'Region / State', type: 'text', aliases: ['region', 'state', 'province'] },
            { key: 'country', label: 'Country', type: 'text', aliases: ['country', 'pays'] },
            { key: 'lat', label: 'Latitude', type: 'decimal', aliases: ['lat', 'latitude', 'gps lat'] },
            { key: 'lng', label: 'Longitude', type: 'decimal', aliases: ['lng', 'lon', 'longitude', 'gps lon', 'gps lng'] },
            { key: 'max_depth_meters', label: 'Max Depth (meters)', type: 'decimal', aliases: ['depth (m)', 'max depth (m)', 'max depth', 'depth', 'profondeur', 'profondeur (m)'] },
            { key: '_max_depth_feet', label: 'Max Depth (feet → meters)', type: 'decimal', aliases: ['depth (ft)', 'max depth (ft)', 'depth feet'] },
            { key: 'duration_minutes', label: 'Duration / Bottom Time (minutes)', type: 'decimal', aliases: ['time (min)', 'duration (min)', 'duration', 'bottom time', 'duree', 'minutes'] },
            { key: 'bottom_temp_c', label: 'Bottom Water Temp (°C)', type: 'decimal', aliases: ['bottom temp', 'bottom temp (°c)', 'bottom temp (c)', 'temperature fond', 'température fond', 'water temp', 'temp (c)'] },
            { key: '_bottom_temp_f', label: 'Bottom Water Temp (°F → °C)', type: 'decimal', aliases: ['bottom temp (°f)', 'bottom temp (f)', 'water temp (f)'] },
            { key: 'surface_temp_c', label: 'Surface Water Temp (°C)', type: 'decimal', aliases: ['surface temp', 'surface temp (°c)', 'temperature surface', 'température surface'] },
            { key: '_surface_temp_f', label: 'Surface Water Temp (°F → °C)', type: 'decimal', aliases: ['surface temp (°f)', 'surface temp (f)'] },
            { key: 'dive_type', label: 'Dive Type', type: 'text', aliases: ['type', 'dive type', 'activity'] },
            { key: 'center', label: 'Dive Center / Shop', type: 'text', aliases: ['center', 'dive center', 'dive shop', 'club', 'operator', 'boat'] },
            { key: 'divers', label: 'Dive Buddies / Divers', type: 'text', aliases: ['divers', 'buddy', 'buddies', 'partner', 'palanquee'] },
            { key: 'total_divers', label: 'Total Divers Count', type: 'integer', aliases: ['# divers', 'total divers', 'diver count', 'group size'] },
            { key: 'tz_offset_minutes', label: 'UTC Offset (minutes)', type: 'integer', exactOnly: true, schemaOnly: true, aliases: ['tz_offset_minutes'] },
            { key: 'note', label: 'Observations / Notes', type: 'text', aliases: ['observations', 'notes', 'note', 'comments', 'comment', 'remarks', 'remark', 'memo', 'wildlife'] },
            SOURCE_FIELD
        ]
    },
    {
        table: 'weight',
        label: 'Weight & Body Composition',
        group: 'Health & Fitness',
        category: 'health',
        timeMode: 'timestamp',
        overflowCol: null,
        keywords: ['weight', 'poids', 'fat mass', 'muscle mass', 'bone mass', 'hydration', 'body fat', 'visceral fat', 'bmr'],
        fields: [
            { key: 'timestamp', label: 'Date / Timestamp', type: 'datetime', required: true, aliases: ['date', 'datetime', 'timestamp', 'measured at'] },
            { key: '_time_of_day', label: 'Time (combines with Date)', type: 'time', aliases: ['time', 'heure'] },
            { key: 'weight_kg', label: 'Weight (kg)', type: 'decimal', aliases: ['weight (kg)', 'weight', 'poids', 'poids (kg)', 'kg'] },
            { key: '_weight_lb', label: 'Weight (lb → kg)', type: 'decimal', aliases: ['weight (lb)', 'weight (lbs)', 'lbs', 'pounds'] },
            { key: 'fat_mass_kg', label: 'Fat Mass (kg)', type: 'decimal', aliases: ['fat mass (kg)', 'fat mass', 'fat (kg)'] },
            { key: '_fat_pct', label: 'Body Fat (% → kg)', type: 'decimal', aliases: ['body fat (%)', 'fat (%)', 'fat %', 'body fat %'] },
            { key: 'muscle_mass_kg', label: 'Muscle Mass (kg)', type: 'decimal', aliases: ['muscle mass (kg)', 'muscle mass', 'lean mass (kg)'] },
            { key: 'bone_mass_kg', label: 'Bone Mass (kg)', type: 'decimal', aliases: ['bone mass (kg)', 'bone mass'] },
            { key: 'hydration_kg', label: 'Hydration / Water (kg)', type: 'decimal', aliases: ['hydration (kg)', 'body water (kg)', 'water mass (kg)'] },
            { key: 'visceral_fat_index', label: 'Visceral Fat Index', type: 'decimal', aliases: ['visceral fat', 'visceral fat index'] },
            { key: 'bmr_kcal', label: 'Basal Metabolic Rate (kcal)', type: 'decimal', aliases: ['bmr', 'bmr (kcal)', 'basal metabolic rate'] },
            { key: 'metabolic_age_years', label: 'Metabolic Age (years)', type: 'decimal', aliases: ['metabolic age'] },
            { key: 'fat_free_mass_kg', label: 'Fat-Free Mass (kg)', type: 'decimal', aliases: ['fat free mass (kg)', 'fat-free mass', 'ffm'] },
            { key: 'extracellular_water_kg', label: 'Extracellular Water (kg)', type: 'decimal', aliases: ['extracellular water', 'ecw (kg)'] },
            { key: 'intracellular_water_kg', label: 'Intracellular Water (kg)', type: 'decimal', aliases: ['intracellular water', 'icw (kg)'] },
            { key: 'nerve_health_score', label: 'Nerve Health / EDA Score', type: 'decimal', aliases: ['nerve health score', 'nerve response score', 'electrodermal activity'] },
            { key: 'fat_mass_torso_kg', label: 'Torso Fat Mass (kg)', type: 'decimal', aliases: ['torso fat mass (kg)', 'torso fat (kg)', 'fat_mass_torso_kg'] },
            { key: 'fat_mass_left_arm_kg', label: 'Left Arm Fat Mass (kg)', type: 'decimal', aliases: ['left arm fat mass (kg)', 'left arm fat (kg)', 'fat_mass_left_arm_kg'] },
            { key: 'fat_mass_right_arm_kg', label: 'Right Arm Fat Mass (kg)', type: 'decimal', aliases: ['right arm fat mass (kg)', 'right arm fat (kg)', 'fat_mass_right_arm_kg'] },
            { key: 'fat_mass_left_leg_kg', label: 'Left Leg Fat Mass (kg)', type: 'decimal', aliases: ['left leg fat mass (kg)', 'left leg fat (kg)', 'fat_mass_left_leg_kg'] },
            { key: 'fat_mass_right_leg_kg', label: 'Right Leg Fat Mass (kg)', type: 'decimal', aliases: ['right leg fat mass (kg)', 'right leg fat (kg)', 'fat_mass_right_leg_kg'] },
            { key: 'muscle_mass_torso_kg', label: 'Torso Muscle Mass (kg)', type: 'decimal', aliases: ['torso muscle mass (kg)', 'torso muscle (kg)', 'muscle_mass_torso_kg'] },
            { key: 'muscle_mass_left_arm_kg', label: 'Left Arm Muscle Mass (kg)', type: 'decimal', aliases: ['left arm muscle mass (kg)', 'left arm muscle (kg)', 'muscle_mass_left_arm_kg'] },
            { key: 'muscle_mass_right_arm_kg', label: 'Right Arm Muscle Mass (kg)', type: 'decimal', aliases: ['right arm muscle mass (kg)', 'right arm muscle (kg)', 'muscle_mass_right_arm_kg'] },
            { key: 'muscle_mass_left_leg_kg', label: 'Left Leg Muscle Mass (kg)', type: 'decimal', aliases: ['left leg muscle mass (kg)', 'left leg muscle (kg)', 'muscle_mass_left_leg_kg'] },
            { key: 'muscle_mass_right_leg_kg', label: 'Right Leg Muscle Mass (kg)', type: 'decimal', aliases: ['right leg muscle mass (kg)', 'right leg muscle (kg)', 'muscle_mass_right_leg_kg'] },
            { key: 'fat_free_mass_torso_kg', label: 'Torso Fat-Free Mass (kg)', type: 'decimal', aliases: ['torso fat-free mass (kg)', 'fat_free_mass_torso_kg'] },
            { key: 'fat_free_mass_left_arm_kg', label: 'Left Arm Fat-Free Mass (kg)', type: 'decimal', aliases: ['left arm fat-free mass (kg)', 'fat_free_mass_left_arm_kg'] },
            { key: 'fat_free_mass_right_arm_kg', label: 'Right Arm Fat-Free Mass (kg)', type: 'decimal', aliases: ['right arm fat-free mass (kg)', 'fat_free_mass_right_arm_kg'] },
            { key: 'fat_free_mass_left_leg_kg', label: 'Left Leg Fat-Free Mass (kg)', type: 'decimal', aliases: ['left leg fat-free mass (kg)', 'fat_free_mass_left_leg_kg'] },
            { key: 'fat_free_mass_right_leg_kg', label: 'Right Leg Fat-Free Mass (kg)', type: 'decimal', aliases: ['right leg fat-free mass (kg)', 'fat_free_mass_right_leg_kg'] },
            { key: 'note', label: 'Note', type: 'text', aliases: ['note', 'notes', 'comments', 'comment'] },
            SOURCE_FIELD
        ]
    },
    {
        table: 'activities',
        label: 'Workouts & Activities',
        group: 'Health & Fitness',
        category: 'health',
        timeMode: 'timestamp',
        overflowCol: null,
        keywords: ['workout', 'activity type', 'running', 'cycling', 'elevation', 'pace', 'average heart rate', 'strava', 'garmin'],
        fields: [
            { key: 'timestamp', label: 'Start Date / Timestamp', type: 'datetime', required: true, aliases: ['start', 'from', 'date', 'datetime', 'start time', 'activity date', 'timestamp'] },
            { key: '_time_of_day', label: 'Start Time (combines with Date)', type: 'time', aliases: ['time', 'heure'] },
            { key: 'end_timestamp', label: 'End Timestamp', type: 'datetime', aliases: ['end', 'to', 'end time', 'finish'] },
            { key: '_duration_minutes', label: 'Duration (minutes → End Time)', type: 'decimal', aliases: ['duration (min)', 'duration (minutes)', 'moving time (min)', 'minutes'] },
            { key: '_duration_seconds', label: 'Duration (seconds → End Time)', type: 'decimal', aliases: ['duration (s)', 'duration (sec)', 'elapsed time (s)', 'moving time'] },
            { key: 'type', label: 'Activity Type (e.g. Running, Cycling)', type: 'text', aliases: ['activity type', 'type', 'sport', 'workout type', 'exercise'] },
            { key: 'distance_meters', label: 'Distance (meters)', type: 'decimal', aliases: ['distance (m)', 'distance meters', 'meters'] },
            { key: '_distance_km', label: 'Distance (km → meters)', type: 'decimal', aliases: ['distance (km)', 'km', 'kilometers'] },
            { key: '_distance_miles', label: 'Distance (miles → meters)', type: 'decimal', aliases: ['distance (mi)', 'distance (miles)', 'miles'] },
            { key: 'calories_kcal', label: 'Active Calories (kcal)', type: 'decimal', aliases: ['calories', 'calories (kcal)', 'kcal', 'active calories', 'energy (kcal)'] },
            { key: 'steps', label: 'Steps', type: 'integer', aliases: ['steps', 'step count'] },
            { key: 'elevation_meters', label: 'Elevation Gain (meters)', type: 'decimal', aliases: ['elevation', 'elevation (m)', 'elevation gain', 'ascent (m)'] },
            { key: 'hr_average_bpm', label: 'Average Heart Rate (bpm)', type: 'integer', aliases: ['avg hr', 'average heart rate', 'hr (bpm)', 'heart rate', 'bpm'] },
            { key: 'vo2_max', label: 'VO2 Max (mL/kg/min)', type: 'decimal', aliases: ['vo2 max', 'vo2max', 'vo2_max'] },
            { key: 'training_load', label: 'Training Load', type: 'decimal', aliases: ['training load', 'training_load'] },
            { key: 'tz_offset_minutes', label: 'UTC Offset (minutes)', type: 'integer', exactOnly: true, schemaOnly: true, aliases: ['tz_offset_minutes'] },
            { key: 'note', label: 'Note', type: 'text', aliases: ['note', 'notes', 'title', 'description', 'comments'] },
            SOURCE_FIELD
        ]
    },
    {
        table: 'steps',
        label: 'Daily Steps',
        group: 'Health & Fitness',
        category: 'health',
        timeMode: 'date',
        overflowCol: null,
        keywords: ['steps', 'step count', 'daily steps', 'pedometer'],
        fields: [
            { key: 'date', label: 'Date', type: 'date', required: true, aliases: ['date', 'day'] },
            { key: 'count', label: 'Step Count', type: 'integer', required: true, aliases: ['steps', 'count', 'step count', 'value', 'total steps'] },
            { key: 'type', label: 'Step / Activity Type', type: 'text', schemaOnly: true, aliases: ['type', 'activity type'] },
            { key: 'distance_meters', label: 'Distance (meters)', type: 'decimal', aliases: ['distance (m)', 'distance', 'meters'] },
            { key: '_distance_km', label: 'Distance (km → meters)', type: 'decimal', aliases: ['distance (km)', 'km'] },
            { key: 'calories_kcal', label: 'Active Calories (kcal)', type: 'decimal', aliases: ['calories', 'calories (kcal)', 'kcal', 'active calories'] },
            { key: 'passive_calories_kcal', label: 'Passive Calories (kcal)', type: 'decimal', aliases: ['passive calories', 'passive calories (kcal)', 'basal calories'] },
            { key: 'elevation_meters', label: 'Elevation Climbed (meters)', type: 'decimal', aliases: ['elevation', 'elevation (m)', 'elevation meters'] },
            { key: 'note', label: 'Note', type: 'text', aliases: ['note', 'notes', 'comments'] },
            SOURCE_FIELD
        ]
    },
    {
        table: 'sleep',
        label: 'Sleep Sessions',
        group: 'Health & Fitness',
        category: 'health',
        timeMode: 'timestamp',
        overflowCol: null,
        keywords: ['sleep', 'bedtime', 'wake up', 'rem', 'deep sleep', 'light sleep', 'awake', 'snoring'],
        fields: [
            { key: 'timestamp', label: 'Wake-Up / End Timestamp', type: 'datetime', required: true, aliases: ['to', 'wake up', 'end', 'wake time', 'date', 'timestamp'] },
            { key: 'start_timestamp', label: 'Bedtime / Start Timestamp', type: 'datetime', aliases: ['from', 'bedtime', 'start', 'sleep start', 'asleep'] },
            { key: 'duration_hours', label: 'Sleep Duration (hours)', type: 'decimal', aliases: ['duration (h)', 'duration (hours)', 'hours', 'sleep hours', 'total sleep (h)'] },
            { key: '_duration_minutes_sleep', label: 'Sleep Duration (minutes → hours)', type: 'decimal', aliases: ['duration (min)', 'asleep (min)', 'sleep minutes'] },
            { key: 'deep_seconds', label: 'Deep Sleep (seconds)', type: 'integer', aliases: ['deep (s)', 'deep seconds'] },
            { key: '_deep_minutes', label: 'Deep Sleep (minutes → seconds)', type: 'decimal', aliases: ['deep (min)', 'deep sleep (min)'] },
            { key: 'light_seconds', label: 'Light Sleep (seconds)', type: 'integer', aliases: ['light (s)', 'light seconds'] },
            { key: '_light_minutes', label: 'Light Sleep (minutes → seconds)', type: 'decimal', aliases: ['light (min)', 'light sleep (min)'] },
            { key: 'rem_seconds', label: 'REM Sleep (seconds)', type: 'integer', aliases: ['rem (s)', 'rem seconds'] },
            { key: '_rem_minutes', label: 'REM Sleep (minutes → seconds)', type: 'decimal', aliases: ['rem (min)', 'rem sleep (min)'] },
            { key: 'awake_seconds', label: 'Awake Time (seconds)', type: 'integer', aliases: ['awake (s)', 'awake seconds'] },
            { key: 'wake_up_seconds', label: 'Wake Up Duration (seconds)', type: 'integer', schemaOnly: true, aliases: ['wake_up_seconds', 'wake up (s)'] },
            { key: 'duration_to_sleep_seconds', label: 'Latency to Sleep (seconds)', type: 'integer', schemaOnly: true, aliases: ['duration_to_sleep_seconds', 'duration to sleep (s)'] },
            { key: 'duration_to_wake_up_seconds', label: 'Latency to Wake Up (seconds)', type: 'integer', schemaOnly: true, aliases: ['duration_to_wake_up_seconds', 'duration to wake up (s)'] },
            { key: 'average_heart_rate_bpm', label: 'Average Heart Rate (bpm)', type: 'integer', aliases: ['average heart rate', 'avg hr', 'hr avg'] },
            { key: 'heart_rate_min_bpm', label: 'Min Heart Rate (bpm)', type: 'integer', aliases: ['heart rate (min)', 'min hr'] },
            { key: 'heart_rate_max_bpm', label: 'Max Heart Rate (bpm)', type: 'integer', aliases: ['heart rate (max)', 'max hr'] },
            { key: 'snoring_seconds', label: 'Snoring (seconds)', type: 'integer', aliases: ['snoring (s)', 'snoring'] },
            { key: 'snoring_episodes', label: 'Snoring Episodes', type: 'integer', schemaOnly: true, aliases: ['snoring_episodes', 'snoring episodes'] },
            { key: 'respiratory_rate_bpm', label: 'Respiratory Rate (breaths/min)', type: 'decimal', aliases: ['respiratory rate', 'breathing rate', 'respiratory_rate_bpm'] },
            { key: 'apnea_hypopnea_index', label: 'Apnea-Hypopnea Index (events/h)', type: 'decimal', aliases: ['ahi', 'apnea hypopnea index', 'apnea_hypopnea_index'] },
            { key: 'spo2_percent', label: 'Blood Oxygen SpO2 (%)', type: 'decimal', aliases: ['spo2', 'spo2 (%)', 'spo2_percent'] },
            { key: 'hrv_rmssd_ms', label: 'Sleep HRV RMSSD (ms)', type: 'decimal', aliases: ['hrv', 'rmssd', 'hrv (ms)', 'hrv_rmssd_ms'] },
            { key: 'tz_offset_minutes', label: 'UTC Offset (minutes)', type: 'integer', exactOnly: true, schemaOnly: true, aliases: ['tz_offset_minutes'] },
            { key: 'sleep_stages', label: 'Sleep Hypnogram Stages', type: 'text', exactOnly: true, schemaOnly: true, aliases: ['sleep_stages'] },
            { key: 'hr_series', label: 'Overnight Heart Rate Series', type: 'text', exactOnly: true, schemaOnly: true, aliases: ['hr_series'] },
            { key: 'snoring_runs', label: 'Overnight Snoring Intervals', type: 'text', exactOnly: true, schemaOnly: true, aliases: ['snoring_runs'] },
            { key: 'note', label: 'Note', type: 'text', aliases: ['note', 'notes', 'comments'] },
            SOURCE_FIELD
        ]
    },
    {
        table: 'heart',
        label: 'Blood Pressure, Heart Rate & ECG',
        group: 'Health & Fitness',
        category: 'health',
        timeMode: 'timestamp',
        overflowCol: null,
        keywords: ['systolic', 'diastolic', 'blood pressure', 'mmhg', 'pulse', 'heart rate', 'ecg', 'qrs', 'qtc'],
        fields: [
            { key: 'timestamp', label: 'Date / Timestamp', type: 'datetime', required: true, aliases: ['date', 'datetime', 'timestamp'] },
            { key: '_time_of_day', label: 'Time (combines with Date)', type: 'time', aliases: ['time', 'heure'] },
            { key: 'systolic_mmhg', label: 'Systolic (mmHg)', type: 'integer', aliases: ['systolic', 'systolic (mmhg)', 'sys'] },
            { key: 'diastolic_mmhg', label: 'Diastolic (mmHg)', type: 'integer', aliases: ['diastolic', 'diastolic (mmhg)', 'dia'] },
            { key: 'heart_rate_bpm', label: 'Heart Rate / Pulse (bpm)', type: 'integer', aliases: ['heart rate', 'pulse', 'bpm', 'heart rate (bpm)'] },
            { key: 'hr_min_bpm', label: 'Min Heart Rate (bpm)', type: 'integer', aliases: ['min hr', 'hr min', 'hr_min_bpm'] },
            { key: 'hr_max_bpm', label: 'Max Heart Rate (bpm)', type: 'integer', aliases: ['max hr', 'hr max', 'hr_max_bpm'] },
            { key: 'hr_resting_bpm', label: 'Resting Heart Rate (bpm)', type: 'integer', aliases: ['resting hr', 'resting heart rate', 'hr_resting_bpm'] },
            { key: 'hrv_rmssd_ms', label: 'HRV RMSSD (ms)', type: 'decimal', aliases: ['hrv', 'rmssd', 'hrv rmssd', 'hrv (ms)'] },
            { key: 'hrv_sdnn_ms', label: 'HRV SDNN (ms)', type: 'decimal', aliases: ['sdnn', 'hrv sdnn'] },
            { key: 'spo2_percent', label: 'Blood Oxygen SpO2 (%)', type: 'decimal', aliases: ['spo2', 'spo2 (%)', 'oxygen saturation'] },
            { key: 'pwv_meters_per_second', label: 'Pulse Wave Velocity (m/s)', type: 'decimal', aliases: ['pwv', 'pwv (m/s)', 'pulse wave velocity'] },
            { key: 'vascular_age_years', label: 'Vascular Age (years)', type: 'decimal', aliases: ['vascular age'] },
            { key: 'ecg_afib_result', label: 'ECG / AFib Result', type: 'text', aliases: ['ecg result', 'afib result', 'atrial fibrillation result'] },
            { key: 'ecg_afib_code', label: 'ECG / AFib Code', type: 'integer', aliases: ['afib_code', 'afib code', 'ecg afib code'] },
            { key: 'ecg_leads', label: 'ECG Leads', type: 'text', aliases: ['leads', 'ecg lead', 'ecg leads'] },
            { key: 'ecg_frequency_hz', label: 'ECG Sampling Frequency (Hz)', type: 'decimal', aliases: ['ecg frequency', 'ecg frequency (hz)', 'sampling frequency', 'frequency (hz)'] },
            { key: 'ecg_duration_seconds', label: 'ECG Duration (seconds)', type: 'decimal', aliases: ['ecg_duration_s', 'ecg duration', 'ecg duration (s)', 'ecg duration (seconds)'] },
            { key: 'ecg_wear_position', label: 'ECG Wear Position', type: 'text', aliases: ['wear_position', 'wear position', 'ecg wear position'] },
            { key: 'ecg_pr_ms', label: 'ECG PR Interval (ms)', type: 'decimal', aliases: ['pr_ms', 'pr interval', 'pr (ms)', 'pr interval duration'] },
            { key: 'ecg_qrs_ms', label: 'ECG QRS Duration (ms)', type: 'decimal', aliases: ['qrs_ms', 'qrs interval', 'qrs duration', 'qrs (ms)', 'qrs interval duration'] },
            { key: 'ecg_qt_ms', label: 'ECG QT Interval (ms)', type: 'decimal', aliases: ['qt_ms', 'qt interval', 'qt (ms)', 'qt interval duration'] },
            { key: 'ecg_qtc_ms', label: 'ECG QTc Interval (ms)', type: 'decimal', aliases: ['qtc_ms', 'qtc', 'qtc interval', 'qtc (ms)', 'corrected qt interval duration'] },
            { key: 'note', label: 'Note', type: 'text', aliases: ['note', 'notes', 'comments'] },
            SOURCE_FIELD
        ]
    },
    {
        table: 'body_temperature',
        label: 'Body Temperature',
        group: 'Health & Fitness',
        category: 'health',
        timeMode: 'timestamp',
        overflowCol: null,
        keywords: ['body temperature', 'fever', 'value (°c)', 'value (°f)', 'thermometer', 'core temperature'],
        fields: [
            { key: 'timestamp', label: 'Date / Timestamp', type: 'datetime', required: true, aliases: ['date', 'datetime', 'timestamp'] },
            { key: 'temperature_c', label: 'Temperature (°C)', type: 'decimal', aliases: ['temperature (°c)', 'temp (°c)', 'value (°c)', 'celsius', 'temperature'] },
            { key: '_temperature_f', label: 'Temperature (°F → °C)', type: 'decimal', aliases: ['temperature (°f)', 'temp (°f)', 'value (°f)', 'fahrenheit'] },
            { key: 'temperature_min_c', label: 'Min Temperature (°C)', type: 'decimal', aliases: ['min temp (°c)', 'temperature_min_c'] },
            { key: 'temperature_max_c', label: 'Max Temperature (°C)', type: 'decimal', aliases: ['max temp (°c)', 'temperature_max_c'] },
            { key: 'note', label: 'Note', type: 'text', aliases: ['note', 'notes', 'comments'] },
            SOURCE_FIELD
        ]
    },
    {
        table: 'height',
        label: 'Height',
        group: 'Health & Fitness',
        category: 'health',
        timeMode: 'timestamp',
        overflowCol: null,
        keywords: ['height', 'taille', 'stature'],
        fields: [
            { key: 'timestamp', label: 'Date / Timestamp', type: 'datetime', required: true, aliases: ['date', 'datetime', 'timestamp'] },
            { key: 'height_m', label: 'Height (meters)', type: 'decimal', aliases: ['height (m)', 'height', 'meters'] },
            { key: '_height_cm', label: 'Height (cm → meters)', type: 'decimal', aliases: ['height (cm)', 'cm', 'taille (cm)'] },
            { key: 'note', label: 'Note', type: 'text', aliases: ['note', 'notes', 'comments'] },
            SOURCE_FIELD
        ]
    },
    {
        table: 'nutrition_daily',
        label: 'Nutrition — Daily Summary',
        group: 'Health & Fitness',
        category: 'health',
        timeMode: 'date',
        overflowCol: 'extra_nutrients_json',
        keywords: ['energy (kcal)', 'protein (g)', 'carbs (g)', 'fat (g)', 'fiber (g)', 'daily nutrition', 'macros'],
        fields: [
            { key: 'date', label: 'Date', type: 'date', required: true, aliases: ['date', 'day'] },
            { key: 'energy_kcal', label: 'Calories (kcal)', type: 'decimal', aliases: ['energy (kcal)', 'calories', 'kcal', 'calories (kcal)'] },
            { key: 'protein_g', label: 'Protein (g)', type: 'decimal', aliases: ['protein (g)', 'protein'] },
            { key: 'carbs_g', label: 'Carbs (g)', type: 'decimal', aliases: ['carbs (g)', 'carbohydrates (g)', 'carbs', 'carbohydrates'] },
            { key: 'fat_g', label: 'Fat (g)', type: 'decimal', aliases: ['fat (g)', 'total fat (g)', 'fat'] },
            { key: 'fiber_g', label: 'Fiber (g)', type: 'decimal', aliases: ['fiber (g)', 'dietary fiber (g)', 'fiber'] },
            { key: 'sugars_g', label: 'Sugars (g)', type: 'decimal', aliases: ['sugars (g)', 'sugar (g)', 'sugars'] },
            { key: 'water_g', label: 'Water (g / mL)', type: 'decimal', aliases: ['water (g)', 'water (ml)', 'water'] },
            { key: 'caffeine_mg', label: 'Caffeine (mg)', type: 'decimal', aliases: ['caffeine (mg)', 'caffeine'] },
            { key: 'alcohol_g', label: 'Alcohol (g)', type: 'decimal', aliases: ['alcohol (g)', 'alcohol'] },
            { key: 'sodium_mg', label: 'Sodium (mg)', type: 'decimal', aliases: ['sodium (mg)', 'sodium'] },
            { key: 'cholesterol_mg', label: 'Cholesterol (mg)', type: 'decimal', aliases: ['cholesterol (mg)', 'cholesterol'] },
            { key: 'saturated_g', label: 'Saturated Fat (g)', type: 'decimal', aliases: ['saturated (g)', 'saturated fat (g)'] },
            { key: 'omega_3_g', label: 'Omega-3 (g)', type: 'decimal', aliases: ['omega-3 (g)', 'omega 3 (g)'] },
            { key: 'vitamin_c_mg', label: 'Vitamin C (mg)', type: 'decimal', aliases: ['vitamin c (mg)'] },
            { key: 'vitamin_d_ug', label: 'Vitamin D (µg)', type: 'decimal', aliases: ['vitamin d (µg)', 'vitamin d (ug)'] },
            { key: 'calcium_mg', label: 'Calcium (mg)', type: 'decimal', aliases: ['calcium (mg)'] },
            { key: 'iron_mg', label: 'Iron (mg)', type: 'decimal', aliases: ['iron (mg)'] },
            { key: 'magnesium_mg', label: 'Magnesium (mg)', type: 'decimal', aliases: ['magnesium (mg)'] },
            { key: 'potassium_mg', label: 'Potassium (mg)', type: 'decimal', aliases: ['potassium (mg)'] },
            ...buildRemainingNutrientFields([
                'energy_kcal', 'protein_g', 'carbs_g', 'fat_g', 'fiber_g', 'sugars_g',
                'water_g', 'caffeine_mg', 'alcohol_g', 'sodium_mg', 'cholesterol_mg',
                'saturated_g', 'omega_3_g', 'vitamin_c_mg', 'vitamin_d_ug',
                'calcium_mg', 'iron_mg', 'magnesium_mg', 'potassium_mg'
            ]),
            { key: 'completed', label: 'Completed (boolean / 0-1)', type: 'boolean', aliases: ['completed'] },
            { key: 'note', label: 'Note', type: 'text', aliases: ['note', 'notes', 'comments'] },
            SOURCE_FIELD,
            { key: '_extra', label: 'Preserve in extra_nutrients_json', type: 'extra', repeatable: true, aliases: [] }
        ]
    },
    {
        table: 'nutrition_servings',
        label: 'Nutrition — Food & Meal Entries',
        group: 'Health & Fitness',
        category: 'health',
        timeMode: 'timestamp',
        overflowCol: 'extra_nutrients_json',
        keywords: ['food name', 'meal', 'serving', 'breakfast', 'lunch', 'dinner', 'portion'],
        fields: [
            { key: 'timestamp', label: 'Date / Timestamp', type: 'datetime', required: true, aliases: ['day', 'date', 'datetime', 'timestamp'] },
            { key: '_time_of_day', label: 'Time (combines with Date)', type: 'time', aliases: ['time', 'meal time', 'heure'] },
            { key: 'food_name', label: 'Food Name', type: 'text', required: true, aliases: ['food name', 'food', 'item', 'dish', 'recipe'] },
            { key: 'meal_group', label: 'Meal Group (e.g. Breakfast, Lunch)', type: 'text', aliases: ['group', 'meal', 'meal group'] },
            { key: 'amount', label: 'Serving Amount', type: 'text', aliases: ['amount', 'serving', 'portion', 'quantity'] },
            { key: 'category', label: 'Food Category', type: 'text', aliases: ['category'] },
            { key: 'energy_kcal', label: 'Calories (kcal)', type: 'decimal', aliases: ['energy (kcal)', 'calories', 'kcal'] },
            { key: 'protein_g', label: 'Protein (g)', type: 'decimal', aliases: ['protein (g)', 'protein'] },
            { key: 'carbs_g', label: 'Carbs (g)', type: 'decimal', aliases: ['carbs (g)', 'carbs', 'carbohydrates (g)'] },
            { key: 'fat_g', label: 'Fat (g)', type: 'decimal', aliases: ['fat (g)', 'fat'] },
            ...buildRemainingNutrientFields(['energy_kcal', 'protein_g', 'carbs_g', 'fat_g']),
            { key: 'note', label: 'Note', type: 'text', aliases: ['note', 'notes', 'comments'] },
            SOURCE_FIELD,
            { key: '_extra', label: 'Preserve in extra_nutrients_json', type: 'extra', repeatable: true, aliases: [] }
        ]
    },

    // --- Finance ---
    {
        table: 'transactions',
        label: 'Finance — Bank & Card Transactions',
        group: 'Finance',
        category: 'finance',
        timeMode: 'timestamp',
        overflowCol: null,
        keywords: ['transaction', 'debit', 'credit', 'amount', 'montant', 'libelle', 'merchant', 'payee', 'post date', 'balance', 'amex', 'account', 'card'],
        fields: [
            { key: 'timestamp', label: 'Transaction Date', type: 'datetime', required: true, aliases: ['post date', 'posting date', 'transaction date', 'date', 'date operation', "date de l'operation", 'date de valeur', 'value date'] },
            {
                key: 'description',
                label: 'Description / Merchant',
                type: 'text',
                required: true,
                preferredAliases: ["detail de l'ecriture", 'transaction details', 'full description'],
                aliases: ['description', 'merchant', 'payee', "detail de l'ecriture", 'libelle', 'libellé', 'detail', 'name', 'narration']
            },
            { key: '_amount_major', label: 'Amount (signed: -expense / +income)', type: 'currency', aliases: ['amount', 'montant', 'montant (eur)', 'net amount', 'value'] },
            { key: '_amount_major_inverted', label: 'Amount (inverted: +charge / -credit, e.g. Amex)', type: 'currency', aliases: ['charge', 'card amount'] },
            { key: '_debit_major', label: 'Debit / Expense Column', type: 'currency', aliases: ['debit', 'débit', 'withdrawal', 'outflow', 'expense'] },
            { key: '_credit_major', label: 'Credit / Income Column', type: 'currency', aliases: ['credit', 'crédit', 'deposit', 'inflow', 'income'] },
            { key: 'amount_cents', label: 'Amount (integer minor units / cents)', type: 'integer', exactOnly: true, schemaOnly: true, aliases: ['amount_cents', 'amount cents'] },
            { key: '_balance_major', label: 'Running Balance (records into balances)', type: 'currency', aliases: ['balance', 'solde', 'running balance', 'account balance'] },
            { key: 'currency', label: 'Currency (ISO 4217, e.g. USD, EUR)', type: 'text', aliases: ['currency', 'devise', 'curr'] },
            { key: 'category', label: 'Category', type: 'text', aliases: ['category', 'categorie', 'catégorie', 'type'] },
            { key: 'account', label: 'Account', type: 'text', aliases: ['account', 'account name', 'account number', 'card member', 'card number', 'compte', 'numero de compte', 'iban'] },
            { key: 'status', label: 'Status (Posted / Pending)', type: 'text', aliases: ['status', 'state', 'statut'] },
            { key: 'transaction_id', label: 'Transaction / Reference ID', type: 'text', aliases: ['transaction id', 'reference', 'ref', 'check', 'id'] },
            { key: 'note', label: 'Note / Memo', type: 'text', aliases: ['memo', 'note', 'notes', 'additional details', 'extended details', 'comments'] },
            SOURCE_FIELD
        ]
    },
    {
        table: 'balances',
        label: 'Finance — Account Balances',
        group: 'Finance',
        category: 'finance',
        timeMode: 'timestamp',
        overflowCol: null,
        keywords: ['net worth', 'balance history', 'account balance', 'closing balance', 'balances'],
        fields: [
            { key: 'timestamp', label: 'Date / Timestamp', type: 'datetime', required: true, aliases: ['date', 'datetime', 'timestamp', 'as of'] },
            { key: '_time_of_day', label: 'Time (combines with Date)', type: 'time', aliases: ['time', 'heure'] },
            { key: 'account', label: 'Account', type: 'text', aliases: ['account', 'account name', 'name', 'account number', 'compte', 'label'] },
            { key: '_balance_major', label: 'Balance Amount', type: 'currency', aliases: ['balance', 'current balance', 'amount', 'value', 'solde', 'net worth'] },
            { key: 'balance_cents', label: 'Balance (integer minor units / cents)', type: 'integer', exactOnly: true, schemaOnly: true, aliases: ['balance_cents', 'balance cents'] },
            { key: 'currency', label: 'Currency (ISO 4217)', type: 'text', aliases: ['currency', 'devise', 'curr'] },
            { key: 'note', label: 'Note', type: 'text', aliases: ['note', 'notes', 'memo', 'comments'] },
            SOURCE_FIELD
        ]
    },
    {
        table: 'orders',
        label: 'Finance — Shopping & Retail Orders',
        group: 'Finance',
        category: 'finance',
        timeMode: 'timestamp',
        overflowCol: null,
        keywords: ['order id', 'product name', 'asin', 'sku', 'unit price', 'shipping charge', 'order date', 'ship date', 'marketplace', 'total owed'],
        fields: [
            { key: 'timestamp', label: 'Order Date / Timestamp', type: 'datetime', required: true, aliases: ['order date', 'date', 'datetime', 'timestamp', 'purchased at'] },
            { key: '_time_of_day', label: 'Order Time (combines with Date)', type: 'time', aliases: ['time', 'heure'] },
            { key: 'ship_timestamp', label: 'Ship / Fulfillment Date', type: 'datetime', aliases: ['ship date', 'fulfilled date', 'delivery date', 'ship_timestamp'] },
            { key: 'product_name', label: 'Product / Item Name', type: 'text', required: true, aliases: ['product name', 'item', 'item name', 'title', 'product'] },
            { key: 'order_id', label: 'Order ID', type: 'text', aliases: ['order id', 'order number', 'order #', 'order_id'] },
            { key: 'item_id', label: 'Line Item ID', type: 'text', schemaOnly: true, aliases: ['item_id', 'item id', 'digital order item id'] },
            { key: 'asin', label: 'ASIN / Product SKU', type: 'text', aliases: ['asin', 'sku', 'isbn'] },
            { key: 'category', label: 'Department / Category', type: 'text', aliases: ['department', 'category', 'product category'] },
            { key: 'quantity', label: 'Quantity', type: 'integer', aliases: ['quantity', 'original quantity', 'qty', 'quantity ordered'] },
            { key: '_total_amount_major', label: 'Total Amount Charged', type: 'currency', aliases: ['total amount', 'total owed', 'item total', 'line total', 'order total'] },
            { key: '_unit_price_major', label: 'Unit Price (pre-tax)', type: 'currency', aliases: ['unit price', 'item price', 'price'] },
            { key: '_tax_major', label: 'Tax Amount', type: 'currency', aliases: ['tax', 'unit price tax', 'sales tax', 'item tax'] },
            { key: '_shipping_major', label: 'Shipping Charge', type: 'currency', aliases: ['shipping charge', 'shipping', 'delivery fee'] },
            { key: '_discount_major', label: 'Discount Amount', type: 'currency', aliases: ['total discounts', 'discount', 'discounts', 'promo'] },
            { key: 'total_amount_cents', label: 'Total Amount (integer minor units / cents)', type: 'integer', exactOnly: true, schemaOnly: true, aliases: ['total_amount_cents'] },
            { key: 'unit_price_cents', label: 'Unit Price (integer minor units / cents)', type: 'integer', exactOnly: true, schemaOnly: true, aliases: ['unit_price_cents'] },
            { key: 'tax_cents', label: 'Tax (integer minor units / cents)', type: 'integer', exactOnly: true, schemaOnly: true, aliases: ['tax_cents'] },
            { key: 'shipping_cents', label: 'Shipping (integer minor units / cents)', type: 'integer', exactOnly: true, schemaOnly: true, aliases: ['shipping_cents'] },
            { key: 'discount_cents', label: 'Discount (integer minor units / cents)', type: 'integer', exactOnly: true, schemaOnly: true, aliases: ['discount_cents'] },
            { key: 'currency', label: 'Currency (ISO 4217, e.g. USD, EUR)', type: 'text', aliases: ['currency', 'base currency code', 'devise', 'curr'] },
            { key: 'website', label: 'Storefront / Website', type: 'text', aliases: ['website', 'marketplace', 'store', 'storefront', 'merchant'] },
            { key: 'condition', label: 'Condition (New / Used)', type: 'text', aliases: ['product condition', 'condition'] },
            { key: 'order_type', label: 'Order Type (retail / digital)', type: 'text', aliases: ['order type', 'order_type'] },
            { key: 'status', label: 'Order Status', type: 'text', aliases: ['order status', 'status'] },
            { key: 'note', label: 'Note', type: 'text', aliases: ['note', 'notes', 'memo', 'comments'] },
            SOURCE_FIELD
        ]
    },

    // --- Location & Calendar ---
    {
        table: 'visits',
        label: 'Location — Visits',
        group: 'Location & Calendar',
        category: 'location',
        timeMode: 'timestamp',
        overflowCol: null,
        keywords: ['place', 'venue', 'address', 'checkin', 'check-in', 'visit', 'visits'],
        fields: [
            { key: 'timestamp', label: 'Arrival / Start Timestamp', type: 'datetime', required: true, aliases: ['start', 'arrival', 'date', 'datetime', 'timestamp'] },
            { key: '_time_of_day', label: 'Time (combines with Date)', type: 'time', aliases: ['time', 'start time'] },
            { key: 'end_timestamp', label: 'Departure / End Timestamp', type: 'datetime', aliases: ['end', 'departure', 'end time'] },
            { key: '_duration_minutes', label: 'Duration (minutes → End Time)', type: 'decimal', aliases: ['duration (min)', 'duration', 'minutes'] },
            { key: 'name', label: 'Place Name', type: 'text', aliases: ['name', 'place', 'place name', 'venue', 'title'] },
            { key: 'address', label: 'Address', type: 'text', aliases: ['address', 'street', 'formatted address', 'location'] },
            { key: 'lat', label: 'Latitude', type: 'decimal', required: true, aliases: ['lat', 'latitude'] },
            { key: 'lng', label: 'Longitude', type: 'decimal', required: true, aliases: ['lng', 'lon', 'longitude'] },
            { key: 'semantic_type', label: 'Category / Semantic Type', type: 'text', aliases: ['category', 'type', 'semantic type'] },
            { key: 'place_id', label: 'Place ID', type: 'text', aliases: ['place id', 'id'] },
            { key: 'note', label: 'Note', type: 'text', aliases: ['note', 'notes', 'comments'] },
            SOURCE_FIELD
        ]
    },
    {
        table: 'travels',
        label: 'Location — Travels & Transit',
        group: 'Location & Calendar',
        category: 'location',
        timeMode: 'timestamp',
        overflowCol: null,
        keywords: ['travel', 'travels', 'transit', 'flight', 'train', 'commute', 'journey', 'from stop', 'to stop', 'transit line'],
        fields: [
            { key: 'timestamp', label: 'Departure / Start Timestamp', type: 'datetime', required: true, aliases: ['start', 'departure', 'start time', 'date', 'datetime', 'timestamp'] },
            { key: '_time_of_day', label: 'Start Time (combines with Date)', type: 'time', aliases: ['time', 'heure'] },
            { key: 'end_timestamp', label: 'Arrival / End Timestamp', type: 'datetime', aliases: ['end', 'arrival', 'end time'] },
            { key: '_duration_minutes', label: 'Duration (minutes → End Time)', type: 'decimal', aliases: ['duration (min)', 'duration (minutes)', 'duration', 'minutes'] },
            { key: '_duration_seconds', label: 'Duration (seconds → End Time)', type: 'decimal', aliases: ['duration (s)', 'duration (sec)'] },
            { key: 'activity_type', label: 'Travel Mode (e.g. FLYING, IN_TRAIN, CYCLING)', type: 'text', aliases: ['activity type', 'mode', 'travel mode', 'type', 'transport'] },
            { key: 'distance_meters', label: 'Distance (meters)', type: 'decimal', aliases: ['distance (m)', 'distance meters', 'meters', 'distance'] },
            { key: '_distance_km', label: 'Distance (km → meters)', type: 'decimal', aliases: ['distance (km)', 'km', 'kilometers'] },
            { key: '_distance_miles', label: 'Distance (miles → meters)', type: 'decimal', aliases: ['distance (mi)', 'distance (miles)', 'miles'] },
            { key: 'start_lat', label: 'Origin Latitude', type: 'decimal', aliases: ['start lat', 'origin lat', 'from lat', 'start_lat'] },
            { key: 'start_lng', label: 'Origin Longitude', type: 'decimal', aliases: ['start lng', 'start lon', 'origin lng', 'from lng', 'start_lng'] },
            { key: 'end_lat', label: 'Destination Latitude', type: 'decimal', aliases: ['end lat', 'dest lat', 'to lat', 'end_lat'] },
            { key: 'end_lng', label: 'Destination Longitude', type: 'decimal', aliases: ['end lng', 'end lon', 'dest lng', 'to lng', 'end_lng'] },
            { key: 'transit_line', label: 'Transit Line', type: 'text', aliases: ['transit line', 'line', 'route', 'train', 'flight number'] },
            { key: 'from_stop', label: 'From Stop / Origin Station', type: 'text', aliases: ['from stop', 'origin', 'from', 'departure stop', 'from station'] },
            { key: 'to_stop', label: 'To Stop / Arrival Station', type: 'text', aliases: ['to stop', 'destination', 'to', 'arrival stop', 'to station'] },
            { key: 'note', label: 'Note', type: 'text', aliases: ['note', 'notes', 'comments'] },
            SOURCE_FIELD
        ]
    },
    {
        table: 'location',
        label: 'Location — GPS Coordinates',
        group: 'Location & Calendar',
        category: 'location',
        timeMode: 'timestamp',
        overflowCol: null,
        keywords: ['gps', 'latitude', 'longitude', 'altitude', 'accuracy', 'waypoint', 'trackpoint', 'speed'],
        fields: [
            { key: 'timestamp', label: 'Timestamp', type: 'datetime', required: true, aliases: ['timestamp', 'datetime', 'date', 'time'] },
            { key: 'lat', label: 'Latitude', type: 'decimal', required: true, aliases: ['lat', 'latitude'] },
            { key: 'lng', label: 'Longitude', type: 'decimal', required: true, aliases: ['lng', 'lon', 'longitude'] },
            { key: 'altitude_meters', label: 'Altitude (meters)', type: 'decimal', aliases: ['altitude', 'altitude (m)', 'elevation', 'ele'] },
            { key: 'accuracy_meters', label: 'Accuracy (meters)', type: 'decimal', aliases: ['accuracy', 'accuracy (m)', 'hdop'] },
            { key: 'speed_meters_per_second', label: 'Speed (m/s)', type: 'decimal', aliases: ['speed (m/s)', 'speed', 'velocity', 'speed_meters_per_second'] },
            { key: '_speed_kmh', label: 'Speed (km/h → m/s)', type: 'decimal', aliases: ['speed (km/h)', 'km/h', 'kph'] },
            { key: '_speed_mph', label: 'Speed (mph → m/s)', type: 'decimal', aliases: ['speed (mph)', 'mph'] },
            { key: 'activity_type', label: 'Travel / Activity Mode', type: 'text', aliases: ['activity', 'activity type', 'mode'] },
            { key: 'note', label: 'Note', type: 'text', aliases: ['note', 'notes', 'name', 'label'] },
            SOURCE_FIELD
        ]
    },
    {
        table: 'calendar_events',
        label: 'Calendar — Events',
        group: 'Location & Calendar',
        category: 'calendar',
        timeMode: 'timestamp',
        overflowCol: null,
        keywords: ['event', 'subject', 'summary', 'start date', 'end date', 'all day', 'calendar', 'meeting'],
        fields: [
            { key: 'timestamp', label: 'Start Date / Timestamp', type: 'datetime', required: true, aliases: ['start date', 'start', 'start time', 'date', 'dtstart'] },
            { key: '_time_of_day', label: 'Start Time (combines with Start Date)', type: 'time', aliases: ['time', 'heure'] },
            { key: 'end_timestamp', label: 'End Date / Timestamp', type: 'datetime', aliases: ['end date', 'end', 'end time', 'dtend'] },
            { key: '_duration_minutes', label: 'Duration (minutes → End Time)', type: 'decimal', aliases: ['duration (min)', 'duration', 'minutes'] },
            { key: 'title', label: 'Event Title / Subject', type: 'text', required: true, aliases: ['subject', 'summary', 'title', 'event', 'name'] },
            { key: 'location', label: 'Location', type: 'text', aliases: ['location', 'place', 'room'] },
            { key: 'description', label: 'Description', type: 'text', aliases: ['description', 'details', 'body'] },
            { key: 'all_day', label: 'All-Day Event (boolean / 0-1)', type: 'boolean', aliases: ['all day', 'all day event', 'all_day'] },
            { key: 'uid', label: 'Event UID', type: 'text', aliases: ['uid', 'event id', 'id'] },
            { key: 'recurrence_id', label: 'Recurrence ID Timestamp', type: 'datetime', exactOnly: true, schemaOnly: true, aliases: ['recurrence_id'] },
            { key: 'status', label: 'Event Status', type: 'text', schemaOnly: true, aliases: ['status'] },
            { key: 'rrule', label: 'Recurrence Rule (RRULE)', type: 'text', exactOnly: true, schemaOnly: true, aliases: ['rrule'] },
            { key: 'exdates_json', label: 'Excluded Dates JSON', type: 'text', exactOnly: true, schemaOnly: true, aliases: ['exdates_json'] },
            { key: 'tzid', label: 'Timezone (IANA TZID)', type: 'text', aliases: ['tzid', 'timezone', 'time zone'] },
            { key: 'note', label: 'Note', type: 'text', aliases: ['note', 'notes'] },
            SOURCE_FIELD
        ]
    },

    // --- Music & Social ---
    {
        table: 'music',
        label: 'Music, Podcasts & Audiobooks',
        group: 'Music & Social',
        category: 'music',
        timeMode: 'timestamp',
        overflowCol: null,
        keywords: ['track', 'artist', 'album', 'song', 'scrobble', 'lastfm', 'played', 'podcast'],
        fields: [
            { key: 'timestamp', label: 'Played At / Timestamp', type: 'datetime', required: true, aliases: ['timestamp', 'played at', 'end time', 'endtime', 'date', 'datetime', 'ts'] },
            { key: '_time_of_day', label: 'Time (combines with Date)', type: 'time', aliases: ['time'] },
            { key: 'track_name', label: 'Track / Episode Title', type: 'text', required: true, aliases: ['track', 'track name', 'song', 'title', 'episode', 'trackname'] },
            { key: 'artist_name', label: 'Artist / Show Name', type: 'text', aliases: ['artist', 'artist name', 'artistname', 'author', 'podcast', 'show'] },
            { key: 'album_name', label: 'Album Name', type: 'text', aliases: ['album', 'album name', 'albumname'] },
            { key: 'duration_ms', label: 'Duration Played (ms)', type: 'integer', aliases: ['ms_played', 'msplayed', 'duration (ms)', 'duration_ms'] },
            { key: '_duration_seconds', label: 'Duration Played (seconds → ms)', type: 'decimal', aliases: ['duration (s)', 'seconds', 'duration'] },
            { key: '_duration_minutes', label: 'Duration Played (minutes → ms)', type: 'decimal', aliases: ['duration (min)', 'minutes'] },
            { key: 'content_type', label: 'Content Type (track / podcast / audiobook)', type: 'text', aliases: ['content type', 'type'] },
            { key: 'platform', label: 'Platform / Device', type: 'text', aliases: ['platform', 'device', 'client'] },
            { key: 'media_uri', label: 'Track URI / ID', type: 'text', aliases: ['uri', 'media uri', 'track uri', 'id'] },
            { key: 'note', label: 'Note', type: 'text', aliases: ['note', 'notes'] },
            SOURCE_FIELD
        ]
    },
    {
        table: 'posts',
        label: 'Social Posts',
        group: 'Music & Social',
        category: 'social',
        timeMode: 'timestamp',
        overflowCol: null,
        keywords: ['post', 'tweet', 'full_text', 'reposts', 'retweets', 'likes', 'bluesky', 'mastodon'],
        fields: [
            { key: 'timestamp', label: 'Posted At / Timestamp', type: 'datetime', required: true, aliases: ['created_at', 'created at', 'date', 'datetime', 'timestamp', 'posted at'] },
            { key: 'text', label: 'Post Text', type: 'text', required: true, aliases: ['text', 'full_text', 'content', 'body', 'message', 'post'] },
            { key: 'likes', label: 'Likes Count', type: 'integer', aliases: ['likes', 'favorite_count', 'favorites'] },
            { key: 'reposts', label: 'Reposts / Retweets Count', type: 'integer', aliases: ['reposts', 'retweet_count', 'retweets', 'shares'] },
            { key: 'reply_to', label: 'Reply To Handle', type: 'text', aliases: ['reply_to', 'in_reply_to', 'reply to'] },
            { key: 'post_id', label: 'Post ID', type: 'text', aliases: ['post_id', 'id', 'tweet_id'] },
            { key: 'lang', label: 'Language Code', type: 'text', aliases: ['lang', 'language'] },
            { key: 'note', label: 'Note', type: 'text', aliases: ['note', 'notes'] },
            SOURCE_FIELD
        ]
    }
];

const TABLE_NAME_ALIASES = {
    electricity: 'electricity_hourly',
    electric: 'electricity_hourly',
    solar: 'electricity_hourly',
    gas: 'gas_daily',
    natural_gas: 'gas_daily',
    water: 'water_daily',
    dive: 'dives',
    divelog: 'dives',
    dive_log: 'dives',
    dive_logs: 'dives',
    activity: 'activities',
    workout: 'activities',
    workouts: 'activities',
    step: 'steps',
    temp: 'body_temperature',
    temperature: 'body_temperature',
    nutrition: 'nutrition_daily',
    servings: 'nutrition_servings',
    nutrition_serving: 'nutrition_servings',
    transaction: 'transactions',
    tx: 'transactions',
    order: 'orders',
    amazon: 'orders',
    amazon_orders: 'orders',
    balance: 'balances',
    account_balance: 'balances',
    account_balances: 'balances',
    place: 'visits',
    places: 'visits',
    visit: 'visits',
    place_visit: 'visits',
    place_visits: 'visits',
    travel: 'travels',
    travel_segment: 'travels',
    travel_segments: 'travels',
    journey: 'travels',
    journeys: 'travels',
    trip: 'travels',
    trips: 'travels',
    locations: 'location',
    gps: 'location',
    calendar: 'calendar_events',
    calendar_event: 'calendar_events',
    events: 'calendar_events',
    post: 'posts',
    tweet: 'posts',
    tweets: 'posts'
};

export function resolveTargetTableName(rawName) {
    if (!rawName) return null;
    const cleaned = String(rawName).trim().toLowerCase().replace(/[-\s]+/g, '_');
    const canonical = TABLE_NAME_ALIASES[cleaned] || cleaned;
    return CUSTOM_CSV_TABLES.some(t => t.table === canonical) ? canonical : null;
}

export function getCustomCsvTableMeta(tableName) {
    return CUSTOM_CSV_TABLES.find(t => t.table === tableName) || null;
}

function normalizeHeaderToken(str) {
    return String(str ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[’‘`']/g, "'")
        .toLowerCase()
        .replace(/[_\-/]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

export function slugifySourceName(filename) {
    const base = String(filename || '')
        .replace(/^.*[/\\]/, '')
        .replace(/\.(?:csv|tsv|txt)(?:\.gz)?$/i, '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
    if (!base) return 'custom_csv';
    return base.endsWith('_csv') ? base : `${base}_csv`;
}

/**
 * Parses flexible numeric strings including US thousands (`1,234.56`), European comma decimals
 * (`28,5`, `1 234,56`), and trailing unit suffixes (`28.5 m`, `45 min`, `14.2 kWh`).
 *
 * @param {string|number|null|undefined} raw
 * @returns {number} Finite float or `NaN`
 */
export function parseFlexibleNumber(raw) {
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
    if (raw === null || raw === undefined) return NaN;
    let str = String(raw).trim();
    if (!str) return NaN;

    let negative = false;
    if (/^\(.*\)$/.test(str)) {
        negative = true;
        str = str.slice(1, -1).trim();
    } else if (str.endsWith('-')) {
        negative = true;
        str = str.slice(0, -1).trim();
    }

    // Strip currency symbols, spaces (including NBSP / narrow NBSP), and trailing unit words
    str = str
        .replace(/[\u00A0\u202F\s]/g, '')
        .replace(/^[$€£¥₹CHF]+/i, '')
        .replace(/[a-zA-Z°%µ/]+$/g, '');

    if (!str) return NaN;

    const lastComma = str.lastIndexOf(',');
    const lastDot = str.lastIndexOf('.');
    if (lastComma !== -1 && lastDot !== -1) {
        if (lastComma > lastDot) {
            // European: 1.234,56
            str = str.replace(/\./g, '').replace(',', '.');
        } else {
            // US: 1,234.56
            str = str.replace(/,/g, '');
        }
    } else if (lastComma !== -1) {
        // Single comma: if followed by 3 digits and leading part is >= 1 digit with multiple commas, treat as thousands;
        // otherwise if 1, 2, or !=3 decimal digits (e.g. "28,5" or "12,50"), treat as decimal comma!
        const commaCount = (str.match(/,/g) || []).length;
        const afterComma = str.slice(lastComma + 1);
        if (commaCount > 1 || (afterComma.length === 3 && /^[+-]?[1-9]\d{0,2}$/.test(str.slice(0, lastComma)))) {
            // Ambiguous `1,234` vs `1,234` kWh: in CSVs `1,234` without `.` is almost always thousands (1234),
            // whereas `0,425` (leading 0) is decimal 0.425!
            str = str.replace(/,/g, '');
        } else {
            str = str.replace(',', '.');
        }
    }

    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(str)) return NaN;
    const num = Number(str);
    if (!Number.isFinite(num)) return NaN;
    return negative ? -Math.abs(num) : num;
}

const SLASH_DATE_RE = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?)?$/i;
const TIME_ONLY_RE = /^(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?$/i;

export function parseTimeOfDayMs(raw) {
    if (raw === null || raw === undefined) return null;
    const m = TIME_ONLY_RE.exec(String(raw).trim());
    if (!m) return null;
    let h = Number(m[1]);
    const min = Number(m[2]);
    const sec = m[3] ? Number(m[3]) : 0;
    const mer = m[4] ? m[4].toUpperCase() : null;
    if (min > 59 || sec > 59) return null;
    if (mer) {
        if (h < 0 || h > 12) return null;
        if (mer === 'AM') h = h === 12 ? 0 : h;
        else h = h === 12 ? 12 : h + 12;
    } else if (h < 0 || h > 23) {
        return null;
    }
    return ((h * 3600) + (min * 60) + sec) * 1000;
}

/**
 * Parses a date or timestamp string respecting `dateOrder` (`'auto' | 'ymd' | 'mdy' | 'dmy'`)
 * and optional separate `timeStr` (`'14:30'`).
 */
export function parseMappedTimestamp(dateRaw, { dateOrder = 'auto', timeRaw = null } = {}) {
    if (dateRaw === null || dateRaw === undefined) return NaN;
    const str = String(dateRaw).trim();
    if (!str) return NaN;

    // Pure Unix epoch seconds (9-10 digits) or milliseconds (11-14 digits)
    if (/^-?\d{11,14}$/.test(str)) return Number(str);
    if (/^\d{9,10}$/.test(str)) return Number(str) * 1000;

    let baseTs = NaN;
    const slashMatch = SLASH_DATE_RE.exec(str);
    if (slashMatch) {
        const p1 = Number(slashMatch[1]);
        const p2 = Number(slashMatch[2]);
        const year = Number(slashMatch[3]);
        const hasInlineTime = slashMatch[4] !== undefined;
        let month;
        let day;
        if (dateOrder === 'dmy' || (dateOrder !== 'mdy' && p1 > 12 && p2 <= 12)) {
            day = p1;
            month = p2;
        } else {
            month = p1;
            day = p2;
        }
        if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
            const probe = new Date(Date.UTC(year, month - 1, day));
            if (probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day) {
                if (hasInlineTime) {
                    const timePart = str.slice(str.indexOf(slashMatch[3]) + 4).trim();
                    const timeMs = parseTimeOfDayMs(timePart);
                    const midnight = new Date(year, month - 1, day, 0, 0, 0, 0).getTime();
                    baseTs = timeMs !== null ? midnight + timeMs : midnight;
                } else {
                    baseTs = new Date(year, month - 1, day, 0, 0, 0, 0).getTime();
                }
            }
        }
    } else {
        baseTs = parseFlexibleTimestamp(str);
    }

    if (Number.isNaN(baseTs)) return NaN;

    // Combine separate Time of Day column if base date didn't already carry a non-midnight time (or apply offset)
    if (timeRaw !== null && timeRaw !== undefined && String(timeRaw).trim() !== '') {
        const timeMs = parseTimeOfDayMs(timeRaw);
        if (timeMs !== null) {
            const d = new Date(baseTs);
            const dayMidnight = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
            return dayMidnight + timeMs;
        }
    }

    return baseTs;
}

export function parseMappedDateKey(dateRaw, { dateOrder = 'auto' } = {}) {
    if (dateRaw === null || dateRaw === undefined) return null;
    const str = String(dateRaw).trim();
    if (!str) return null;

    if (dateOrder !== 'dmy') {
        const isoOrUs = extractDateKey(str);
        if (isoOrUs && !SLASH_DATE_RE.test(str)) return isoOrUs;
    }

    const ts = parseMappedTimestamp(str, { dateOrder });
    if (Number.isNaN(ts)) return null;
    return formatLocalDate(ts);
}

/**
 * Inspects sample values for each CSV column and infers value types, date order (`ymd`/`mdy`/`dmy`),
 * and currency hints.
 */
export function analyzeCsvColumns(headers, sampleRows) {
    let sawDmy = false;
    let sawMdy = false;
    let sawEur = false;
    let sawGbp = false;
    let sawJpy = false;

    const analyses = headers.map((header) => {
        const normHeader = normalizeHeaderToken(header);
        const nonEmpty = [];
        for (const row of sampleRows) {
            const v = row[header];
            if (v !== undefined && v !== null && String(v).trim() !== '') {
                nonEmpty.push(String(v).trim());
                if (nonEmpty.length >= 25) break;
            }
        }

        if (/\beur\b|€|montant|libelle|solde/.test(normHeader)) sawEur = true;
        if (/\bgbp\b|£/.test(normHeader)) sawGbp = true;
        if (/\bjpy\b|¥/.test(normHeader)) sawJpy = true;

        if (nonEmpty.length === 0) {
            return {
                header,
                normHeader,
                inferredType: 'empty',
                typeLabel: 'Empty',
                samples: []
            };
        }

        let dateCount = 0;
        let dateTimeCount = 0;
        let timeCount = 0;
        let intCount = 0;
        let decCount = 0;
        let currencySymbolCount = 0;
        let boolCount = 0;

        for (const val of nonEmpty) {
            if (val.includes('€') || /\bEUR\b/.test(val)) { sawEur = true; currencySymbolCount++; }
            else if (val.includes('£') || /\bGBP\b/.test(val)) { sawGbp = true; currencySymbolCount++; }
            else if (val.includes('¥') || /\bJPY\b/.test(val)) { sawJpy = true; currencySymbolCount++; }
            else if (val.includes('$') || /\bUSD\b/.test(val)) { currencySymbolCount++; }

            if (TIME_ONLY_RE.test(val)) {
                timeCount++;
                continue;
            }

            if (/^(?:true|false|yes|no|oui|non)$/i.test(val)) {
                boolCount++;
                continue;
            }

            const slash = SLASH_DATE_RE.exec(val);
            if (slash) {
                const p1 = Number(slash[1]);
                const p2 = Number(slash[2]);
                if (p1 > 12 && p2 <= 12) sawDmy = true;
                else if (p2 > 12 && p1 <= 12) sawMdy = true;
                if (slash[4] !== undefined) dateTimeCount++;
                else dateCount++;
                continue;
            }

            if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[T\s]+\d{1,2}:\d{2})/.test(val)) {
                dateTimeCount++;
                continue;
            }
            if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/.test(val)) {
                dateCount++;
                continue;
            }

            const num = parseFlexibleNumber(val);
            if (!Number.isNaN(num) && !/^\d{4}-\d{2}$/.test(val)) {
                if (Number.isInteger(num) && !/[.,]/.test(val)) intCount++;
                else decCount++;
            }
        }

        const total = nonEmpty.length;
        const ratio = (c) => c / total;
        let inferredType = 'text';
        let typeLabel = 'Text';

        if (ratio(timeCount) >= 0.75) {
            inferredType = 'time';
            typeLabel = 'Time';
        } else if (ratio(dateTimeCount + dateCount) >= 0.75) {
            if (dateTimeCount > 0) {
                inferredType = 'datetime';
                typeLabel = 'Date & Time';
            } else {
                inferredType = 'date';
                typeLabel = 'Date';
            }
        } else if (ratio(boolCount) >= 0.8) {
            inferredType = 'boolean';
            typeLabel = 'Boolean';
        } else if (ratio(intCount + decCount) >= 0.75) {
            const looksMonetary = currencySymbolCount > 0 ||
                /\b(?:amount|cost|price|debit|credit|balance|montant|solde|usd|eur)\b/.test(normHeader);
            if (looksMonetary) {
                inferredType = 'currency';
                typeLabel = 'Money';
            } else if (decCount > 0) {
                inferredType = 'decimal';
                typeLabel = 'Number';
            } else {
                inferredType = 'integer';
                typeLabel = 'Integer';
            }
        }

        return {
            header,
            normHeader,
            inferredType,
            typeLabel,
            samples: nonEmpty.slice(0, 3)
        };
    });

    const detectedDateOrder = sawDmy && !sawMdy ? 'dmy' : (sawMdy && !sawDmy ? 'mdy' : 'auto');
    const detectedCurrency = sawEur ? 'EUR' : (sawGbp ? 'GBP' : (sawJpy ? 'JPY' : 'USD'));

    return {
        columns: analyses,
        detectedDateOrder,
        detectedCurrency
    };
}

function scoreFieldMatch(field, colAnalysis) {
    if (field.type === 'extra') return 0;
    const h = colAnalysis.normHeader;
    if (!h) return 0;

    const keyNorm = normalizeHeaderToken(field.key.replace(/^_/, ''));
    if (!field.key.startsWith('_') && h === keyNorm) {
        return colAnalysis.inferredType === 'empty' ? 95 : 125;
    }

    let bestAliasScore = 0;
    if (Array.isArray(field.preferredAliases)) {
        for (const pref of field.preferredAliases) {
            const normPref = normalizeHeaderToken(pref);
            if (normPref && h === normPref) {
                bestAliasScore = Math.max(bestAliasScore, 110);
            }
        }
    }
    const candidates = [keyNorm, ...field.aliases.map(normalizeHeaderToken)];

    for (const alias of candidates) {
        if (!alias) continue;
        if (h === alias) {
            bestAliasScore = Math.max(bestAliasScore, 100);
        } else if (!field.exactOnly) {
            if (h.replace(/\s*\([^)]*\)\s*/g, '').trim() === alias) {
                bestAliasScore = Math.max(bestAliasScore, 92);
            } else if (alias.length >= 3 && (h.startsWith(alias + ' ') || h.endsWith(' ' + alias) || h.includes(' ' + alias + ' '))) {
                bestAliasScore = Math.max(bestAliasScore, 78);
            } else if (alias.length >= 4 && h.includes(alias)) {
                bestAliasScore = Math.max(bestAliasScore, 64);
            }
        }
    }

    if (bestAliasScore === 0) {
        // Fallback: if header contains "date" or "time" and types align cleanly
        if ((field.type === 'datetime' || field.type === 'date') &&
            (colAnalysis.inferredType === 'date' || colAnalysis.inferredType === 'datetime') &&
            /\b(?:date|day|time|jour|when)\b/.test(h)) {
            bestAliasScore = 55;
        } else if (field.type === 'time' && colAnalysis.inferredType === 'time') {
            bestAliasScore = 60;
        }
    }

    if (bestAliasScore === 0) return 0;

    // Type compatibility adjustment
    const colType = colAnalysis.inferredType;
    if (colType === 'empty') return Math.round(bestAliasScore * 0.5);

    if (field.type === 'datetime' || field.type === 'date') {
        if (colType === 'date' || colType === 'datetime') return bestAliasScore + 15;
        if (colType === 'integer' || colType === 'text') return Math.round(bestAliasScore * 0.55);
        return 0;
    }
    if (field.type === 'time') {
        return colType === 'time' ? bestAliasScore + 15 : (colType === 'text' ? Math.round(bestAliasScore * 0.4) : 0);
    }
    if (field.type === 'decimal' || field.type === 'integer' || field.type === 'currency') {
        if (colType === 'decimal' || colType === 'integer' || colType === 'currency') return bestAliasScore + 10;
        if (colType === 'date' || colType === 'datetime' || colType === 'time') return 0;
        return Math.round(bestAliasScore * 0.45);
    }
    if (field.type === 'text') {
        if (colType === 'date' || colType === 'datetime') return Math.round(bestAliasScore * 0.3);
        return bestAliasScore;
    }
    return bestAliasScore;
}

/**
 * Recommends a column-to-field mapping object (`{ [csvHeader]: targetFieldKey | '' }`)
 * for a chosen `tableName`.
 */
export function suggestColumnMapping(tableName, columnAnalyses, { preserveExtra = false } = {}) {
    const meta = getCustomCsvTableMeta(tableName);
    const mapping = {};
    for (const col of columnAnalyses) {
        mapping[col.header] = '';
    }
    if (!meta) return mapping;

    const hasImportBatchHeader = columnAnalyses.some(c => c.normHeader === 'import batch id');

    // Build all candidate `(col, field, score)` pairs and greedily assign highest confidence first
    const pairs = [];
    for (const col of columnAnalyses) {
        if (col.normHeader === 'import batch id') continue;
        if (hasImportBatchHeader && col.normHeader === 'id') continue;
        for (const field of meta.fields) {
            if (field.type === 'extra') continue;
            const score = scoreFieldMatch(field, col);
            if (score >= 45) {
                pairs.push({ header: col.header, fieldKey: field.key, repeatable: Boolean(field.repeatable), score });
            }
        }
    }
    pairs.sort((a, b) => b.score - a.score);

    const assignedHeaders = new Set();
    const assignedFields = new Set();

    // Prevent mutually-redundant virtual unit fields from both auto-binding simultaneously
    const conflictGroups = [
        ['grid_import_kwh', '_grid_import_wh', '_net_grid_kwh'],
        ['grid_export_kwh', '_grid_export_wh'],
        ['solar_kwh', '_solar_wh'],
        ['usage_therms', '_usage_ccf', '_usage_kwh_gas'],
        ['usage_liters', '_usage_gallons', '_usage_m3'],
        ['max_depth_meters', '_max_depth_feet'],
        ['bottom_temp_c', '_bottom_temp_f'],
        ['surface_temp_c', '_surface_temp_f'],
        ['weight_kg', '_weight_lb'],
        ['distance_meters', '_distance_km', '_distance_miles'],
        ['duration_hours', '_duration_minutes_sleep'],
        ['temperature_c', '_temperature_f'],
        ['height_m', '_height_cm'],
        ['amount_cents', '_amount_major', '_amount_major_inverted'],
        ['balance_cents', '_balance_major'],
        ['duration_ms', '_duration_seconds', '_duration_minutes']
    ];

    const conflictsWithAssigned = (fieldKey) => {
        for (const group of conflictGroups) {
            if (group.includes(fieldKey) && group.some(g => assignedFields.has(g))) {
                return true;
            }
        }
        return false;
    };

    for (const pair of pairs) {
        if (assignedHeaders.has(pair.header)) continue;
        if (!pair.repeatable && (assignedFields.has(pair.fieldKey) || conflictsWithAssigned(pair.fieldKey))) continue;
        mapping[pair.header] = pair.fieldKey;
        assignedHeaders.add(pair.header);
        if (!pair.repeatable) assignedFields.add(pair.fieldKey);
    }

    // Fallback: if the required date/timestamp field wasn't matched by name, bind the first detected date/datetime column
    if (meta.timeMode !== 'none') {
        const primaryTimeKey = meta.timeMode === 'date' ? 'date' : 'timestamp';
        if (!assignedFields.has(primaryTimeKey)) {
            const firstDateCol = columnAnalyses.find(
                c => !assignedHeaders.has(c.header) && (c.inferredType === 'datetime' || c.inferredType === 'date')
            );
            if (firstDateCol) {
                mapping[firstDateCol.header] = primaryTimeKey;
                assignedHeaders.add(firstDateCol.header);
                assignedFields.add(primaryTimeKey);
            }
        }
    }

    if (preserveExtra && meta.overflowCol) {
        for (const col of columnAnalyses) {
            if (col.normHeader === 'import batch id' || col.normHeader === 'id') continue;
            if (!mapping[col.header] && col.inferredType !== 'empty') {
                mapping[col.header] = '_extra';
            }
        }
    }

    return mapping;
}

/**
 * Scores all target tables against the CSV's headers, sample values, filename,
 * and optional user-selected `preferredType` category, returning the best table and ranked list.
 */
export function detectBestTargetTable(columnAnalyses, { filename = '', preferredType = '' } = {}) {
    const normFile = normalizeHeaderToken(String(filename || '').replace(/^.*[/\\]/, ''));
    const allHeaderText = columnAnalyses.map(c => c.normHeader).join(' | ');

    const ranked = CUSTOM_CSV_TABLES.map((meta) => {
        let score = 0;

        // 1. Filename keyword cues
        for (const kw of meta.keywords) {
            const normKw = normalizeHeaderToken(kw);
            if (normKw.length >= 3 && normFile.includes(normKw)) {
                score += 22;
            }
        }

        // 2. Table domain keyword cues across headers
        for (const kw of meta.keywords) {
            const normKw = normalizeHeaderToken(kw);
            if (normKw && allHeaderText.includes(normKw)) {
                score += 18;
            }
        }

        // 3. Field match quality from suggested column mapping
        const suggested = suggestColumnMapping(meta.table, columnAnalyses, { preserveExtra: false });
        let matchedNonTimeFields = 0;
        let hasPrimaryTime = false;
        const primaryTimeKey = meta.timeMode === 'none' ? null : (meta.timeMode === 'date' ? 'date' : 'timestamp');
        const hasAnyDateCol = columnAnalyses.some(c => c.inferredType === 'date' || c.inferredType === 'datetime');

        for (const col of columnAnalyses) {
            const targetKey = suggested[col.header];
            if (!targetKey || targetKey === '_extra' || targetKey === 'source') continue;
            const field = meta.fields.find(f => f.key === targetKey);
            if (!field) continue;
            const fScore = scoreFieldMatch(field, col);
            score += Math.round(fScore * 0.35);
            if (primaryTimeKey && targetKey === primaryTimeKey) hasPrimaryTime = true;
            else if (targetKey !== '_time_of_day') matchedNonTimeFields++;
        }

        if (meta.timeMode === 'none') {
            if (hasAnyDateCol) {
                score = Math.round(score * 0.2);
            } else if (matchedNonTimeFields >= 2) {
                score += 20 + matchedNonTimeFields * 8;
            } else {
                score = Math.round(score * 0.25);
            }
        } else if (hasPrimaryTime && matchedNonTimeFields > 0) {
            score += 25 + matchedNonTimeFields * 8;
        } else if (matchedNonTimeFields === 0) {
            score = Math.round(score * 0.25);
        }

        // 4. Boost tables belonging to the user's selected `Type:` dropdown filter when set
        if (preferredType && meta.category === preferredType) {
            score += 45;
        }

        return {
            table: meta.table,
            label: meta.label,
            category: meta.category,
            score
        };
    });

    ranked.sort((a, b) => b.score - a.score);
    const best = ranked[0];
    return {
        bestTable: best && best.score > 20 ? best.table : (
            preferredType
                ? (CUSTOM_CSV_TABLES.find(t => t.category === preferredType)?.table || 'electricity_hourly')
                : 'electricity_hourly'
        ),
        isAutoConfident: Boolean(best && best.score >= 55),
        rankedTables: ranked
    };
}

function selectRepresentativeSampleRows(rows, columns, maxSample = 35) {
    if (!Array.isArray(rows) || rows.length <= maxSample) {
        return Array.isArray(rows) ? rows.slice(0, maxSample) : [];
    }
    const nonEmptyHeaders = columns
        .filter(c => c.inferredType !== 'empty')
        .map(c => c.header);
    if (nonEmptyHeaders.length <= 1) {
        return rows.slice(0, maxSample);
    }

    const isPresent = (row, header) => {
        const v = row[header];
        return v !== undefined && v !== null && String(v).trim() !== '';
    };

    const picked = new Set();
    const coveredHeaders = new Set();

    // 1. Prefer rows with >= 2 populated columns so leading date-only spine rows do not crowd out real records
    for (let i = 0; i < rows.length && picked.size < maxSample; i++) {
        let count = 0;
        for (let c = 0; c < nonEmptyHeaders.length; c++) {
            if (isPresent(rows[i], nonEmptyHeaders[c])) count++;
        }
        if (count >= 2) {
            picked.add(i);
            for (let c = 0; c < nonEmptyHeaders.length; c++) {
                if (isPresent(rows[i], nonEmptyHeaders[c])) coveredHeaders.add(nonEmptyHeaders[c]);
            }
        }
    }

    // 2. Ensure every non-empty column in the file is represented at least once (even if sparse further down)
    for (const header of nonEmptyHeaders) {
        if (coveredHeaders.has(header)) continue;
        for (let i = 0; i < rows.length; i++) {
            if (isPresent(rows[i], header)) {
                if (picked.size >= maxSample && !picked.has(i)) {
                    const last = Array.from(picked).pop();
                    picked.delete(last);
                }
                picked.add(i);
                coveredHeaders.add(header);
                break;
            }
        }
    }

    // 3. Top up from leading rows if fewer than maxSample multi-column rows existed
    for (let i = 0; i < rows.length && picked.size < maxSample; i++) {
        picked.add(i);
    }

    return Array.from(picked).sort((a, b) => a - b).map(i => rows[i]);
}

/**
 * Analyzes a raw CSV text string in one call for UI initialization.
 */
export function analyzeCustomCsv(text, { filename = '', preferredType = '', delimiter = 'auto' } = {}) {
    const parsed = CSVParser.parseForMapping(text, { delimiter, maxSampleRows: 35 });
    const analysis = analyzeCsvColumns(parsed.headers, parsed.rows);
    const sampleRows = selectRepresentativeSampleRows(parsed.rows, analysis.columns, 35);
    const detection = detectBestTargetTable(analysis.columns, { filename, preferredType });
    const columnMap = suggestColumnMapping(detection.bestTable, analysis.columns);

    return {
        delimiter: parsed.delimiter,
        headers: parsed.headers,
        totalRows: parsed.totalRows,
        sampleRows,
        columns: analysis.columns,
        detectedDateOrder: analysis.detectedDateOrder,
        detectedCurrency: analysis.detectedCurrency,
        bestTable: detection.bestTable,
        isAutoConfident: detection.isAutoConfident,
        rankedTables: detection.rankedTables,
        suggestedColumnMap: columnMap,
        suggestedSource: slugifySourceName(filename)
    };
}

/**
 * Validates whether a `mappingConfig` satisfies the required fields of `mappingConfig.table`.
 */
export function validateCustomCsvMapping(mappingConfig) {
    const meta = getCustomCsvTableMeta(mappingConfig?.table);
    if (!meta) return { valid: false, reason: 'Select a target data type.' };

    const assigned = new Set(Object.values(mappingConfig.columnMap || {}).filter(Boolean));
    const hasDefaultCoords = Number.isFinite(mappingConfig?.defaultLat) &&
        Number.isFinite(mappingConfig?.defaultLng) &&
        meta.fields.some(f => f.key === 'lat') &&
        meta.fields.some(f => f.key === 'lng');
    const effectiveAssigned = new Set(assigned);
    if (hasDefaultCoords) {
        effectiveAssigned.add('lat');
        effectiveAssigned.add('lng');
    }

    const timeKey = meta.timeMode === 'none' ? null : (meta.timeMode === 'date' ? 'date' : 'timestamp');
    if (timeKey && !assigned.has(timeKey)) {
        const label = meta.fields.find(f => f.key === timeKey)?.label || 'Date';
        return { valid: false, reason: `Map a column to "${label}" to continue.` };
    }

    if (meta.table === 'transactions') {
        const hasAmount = assigned.has('amount_cents') ||
            assigned.has('_amount_major') ||
            assigned.has('_amount_major_inverted') ||
            assigned.has('_debit_major') ||
            assigned.has('_credit_major');
        if (!hasAmount) {
            return { valid: false, reason: 'Map at least one Amount (or Debit / Credit / amount_cents) column.' };
        }
    }

    if (meta.table === 'balances') {
        if (!assigned.has('_balance_major') && !assigned.has('balance_cents')) {
            return { valid: false, reason: 'Map a Balance column (major units or balance_cents).' };
        }
    }

    if (meta.table === 'gas_daily') {
        if (!assigned.has('usage_therms') && !assigned.has('_usage_ccf') && !assigned.has('_usage_kwh_gas')) {
            return { valid: false, reason: 'Map a Gas Usage column (therms, CCF, or kWh).' };
        }
    }

    if (meta.table === 'water_daily') {
        if (!assigned.has('usage_liters') && !assigned.has('_usage_gallons') && !assigned.has('_usage_m3')) {
            return { valid: false, reason: 'Map a Water Usage column (Liters, Gallons, or m³).' };
        }
    }

    if (meta.table === 'weight' && !assigned.has('weight_kg') && !assigned.has('_weight_lb')) {
        return { valid: false, reason: 'Map a Weight column (kg or lb).' };
    }

    if (meta.table === 'body_temperature' && !assigned.has('temperature_c') && !assigned.has('_temperature_f')) {
        return { valid: false, reason: 'Map a Temperature column (°C or °F).' };
    }

    if (meta.table === 'height' && !assigned.has('height_m') && !assigned.has('_height_cm')) {
        return { valid: false, reason: 'Map a Height column (m or cm).' };
    }

    for (const field of meta.fields) {
        if (field.required && field.key !== timeKey && !effectiveAssigned.has(field.key)) {
            return { valid: false, reason: `Map a column to "${field.label}" to continue.` };
        }
    }

    if (timeKey) {
        const nonTimeCount = Array.from(effectiveAssigned).filter(k => k !== timeKey && k !== '_time_of_day' && k !== 'source').length;
        if (nonTimeCount === 0) {
            return { valid: false, reason: 'Map at least one measurement or text column besides Date.' };
        }
    }

    return { valid: true, reason: '' };
}

/**
 * Parses CLI `--map` specifications (e.g. `["Date=timestamp,Val=weight_kg", "Note=note"]`)
 * into `Array<{ csvColumn: string, targetField: string }>`.
 */
export function parseColumnMapOverrides(mapSpecs = []) {
    const out = [];
    for (const spec of mapSpecs) {
        if (!spec) continue;
        for (const token of String(spec).split(',')) {
            const trimmed = token.trim();
            if (!trimmed) continue;
            const eqIdx = trimmed.indexOf('=');
            if (eqIdx <= 0) {
                throw new Error(`Invalid --map entry "${trimmed}". Expected "<csv_column>=<target_field>".`);
            }
            const csvColumn = trimmed.slice(0, eqIdx).trim();
            const targetField = trimmed.slice(eqIdx + 1).trim();
            out.push({ csvColumn, targetField });
        }
    }
    return out;
}

/**
 * Builds and validates a `customMapping` configuration for importing CSV/TSV text
 * directly into `rawTableName` (used by `life.js import --table <name>`).
 */
export function buildTableMappingConfigForCsv(text, rawTableName, {
    filename = 'custom.csv',
    source = '',
    overrideSource = false,
    delimiter = 'auto',
    dateOrder = 'auto',
    defaultCurrency = '',
    accountName = '',
    defaultLocation = '',
    defaultLat = null,
    defaultLng = null,
    columnOverrides = []
} = {}) {
    const resolvedTable = resolveTargetTableName(rawTableName);
    if (!resolvedTable) {
        const allTables = CUSTOM_CSV_TABLES.map(t => t.table).join(', ');
        return {
            ok: false,
            error: `Unknown target table "${rawTableName}". Valid tables: ${allTables}`
        };
    }

    const meta = getCustomCsvTableMeta(resolvedTable);
    const parsed = CSVParser.parseForMapping(text, { delimiter, maxSampleRows: 35 });
    if (parsed.headers.length === 0 || parsed.totalRows === 0) {
        return {
            ok: false,
            error: 'CSV input is empty or contains no data rows.'
        };
    }

    const analysis = analyzeCsvColumns(parsed.headers, parsed.rows);
    const columnMap = suggestColumnMapping(resolvedTable, analysis.columns);
    const validFields = meta.fields.filter(f => f.type !== 'extra' || meta.overflowCol);

    for (const { csvColumn, targetField } of columnOverrides) {
        const exactHeader = parsed.headers.find(h => h === csvColumn)
            || parsed.headers.find(h => h.trim().toLowerCase() === csvColumn.toLowerCase())
            || parsed.headers.find(h => normalizeHeaderToken(h) === normalizeHeaderToken(csvColumn));
        if (!exactHeader) {
            return {
                ok: false,
                error: `Column "${csvColumn}" in --map was not found in CSV headers: [${parsed.headers.join(', ')}]`
            };
        }

        if (!targetField || /^(?:ignore|none|skip|-)$/i.test(targetField)) {
            columnMap[exactHeader] = '';
            continue;
        }

        const fieldLower = targetField.toLowerCase();
        const matchedField = validFields.find(f => f.key.toLowerCase() === fieldLower)
            || validFields.find(f => f.key.toLowerCase() === `_${fieldLower}`);
        if (!matchedField) {
            const validKeys = validFields.map(f => f.key).join(', ');
            return {
                ok: false,
                error: `Unknown target field "${targetField}" for table "${resolvedTable}". Valid fields: ${validKeys}`
            };
        }

        if (!matchedField.repeatable) {
            for (const key of Object.keys(columnMap)) {
                if (columnMap[key] === matchedField.key) {
                    columnMap[key] = '';
                }
            }
        }
        columnMap[exactHeader] = matchedField.key;
    }

    const effectiveSource = String(source || '').trim() || slugifySourceName(filename);
    const effectiveCurrency = String(defaultCurrency || '').trim().toUpperCase() || analysis.detectedCurrency || 'USD';

    const config = {
        table: resolvedTable,
        delimiter,
        dateOrder: dateOrder || 'auto',
        defaultCurrency: effectiveCurrency,
        accountName: String(accountName || '').trim(),
        defaultLocation: String(defaultLocation || '').trim(),
        defaultLat: typeof defaultLat === 'number' && Number.isFinite(defaultLat) ? defaultLat : null,
        defaultLng: typeof defaultLng === 'number' && Number.isFinite(defaultLng) ? defaultLng : null,
        source: effectiveSource,
        overrideSource: Boolean(overrideSource),
        columnMap
    };

    const check = validateCustomCsvMapping(config);
    if (!check.valid) {
        const mappedPairs = Object.entries(columnMap)
            .filter(([, v]) => Boolean(v))
            .map(([k, v]) => `${k} -> ${v}`)
            .join(', ');
        const schemaKeys = validFields.filter(f => !f.key.startsWith('_') && f.key !== 'source').map(f => f.key);
        const helperKeys = validFields.filter(f => f.key.startsWith('_') && f.type !== 'extra').map(f => f.key);
        return {
            ok: false,
            error: [
                check.reason,
                `  CSV headers      : ${parsed.headers.join(', ')}`,
                `  Auto-mapped      : ${mappedPairs || '(none)'}`,
                `  Schema columns   : ${schemaKeys.join(', ')}`,
                ...(helperKeys.length > 0 ? [`  Unit helpers     : ${helperKeys.join(', ')}`] : []),
                `  Tip: Match column headers to "node life.js schema ${resolvedTable}" or pass --map "<csv_col>=<field>".`
            ].join('\n')
        };
    }

    return {
        ok: true,
        config,
        headers: parsed.headers,
        totalRows: parsed.totalRows,
        error: ''
    };
}

function fToC(f) {
    return Math.round(((f - 32) * 5 / 9) * 100) / 100;
}

/**
 * Maps parsed CSV row objects into normalized SQLite table payloads using `mappingConfig`,
 * applying unit conversions, date-order resolution, overflow JSON packing, and intra-bucket aggregation.
 *
 * @param {Array<Object>} rows
 * @param {object} mappingConfig
 * @returns {{ table: string, source: string, items: Array<Object>, skippedEmpty: number, errorCount: number }}
 */
export function mapCustomCsvRows(rows, mappingConfig) {
    const meta = getCustomCsvTableMeta(mappingConfig?.table);
    if (!meta) {
        throw new Error(`Unsupported target table: ${mappingConfig?.table}`);
    }

    const table = meta.table;
    const source = String(mappingConfig.source || 'custom_csv').trim() || 'custom_csv';
    const overrideSource = Boolean(mappingConfig.overrideSource);
    const rawDateOrder = mappingConfig.dateOrder || 'auto';
    const defaultCurrency = String(mappingConfig.defaultCurrency || 'USD').trim().toUpperCase() || 'USD';
    const defaultAccountName = String(mappingConfig.accountName || '').trim();
    const defaultLocation = String(mappingConfig.defaultLocation || '').trim().replace(/\s+/g, ' ');
    const defaultLat = typeof mappingConfig.defaultLat === 'number' && Number.isFinite(mappingConfig.defaultLat)
        ? mappingConfig.defaultLat
        : null;
    const defaultLng = typeof mappingConfig.defaultLng === 'number' && Number.isFinite(mappingConfig.defaultLng)
        ? mappingConfig.defaultLng
        : null;
    const hasDefaultCoords = defaultLat !== null && defaultLng !== null;
    const columnMap = mappingConfig.columnMap || {};

    const fieldByKey = new Map(meta.fields.map(f => [f.key, f]));
    const activeEntries = Object.entries(columnMap).filter(([, targetKey]) => Boolean(targetKey));

    let timeSourceCol = null;
    let dateSourceCol = null;
    for (const [csvCol, targetKey] of activeEntries) {
        if (targetKey === '_time_of_day') timeSourceCol = csvCol;
        if (targetKey === 'timestamp' || targetKey === 'date') dateSourceCol = csvCol;
    }

    let dateOrder = rawDateOrder;
    if (dateOrder === 'auto' && dateSourceCol && Array.isArray(rows)) {
        let sawDmy = false;
        let sawMdy = false;
        const limit = Math.min(rows.length, 100);
        for (let i = 0; i < limit; i++) {
            const raw = rows[i] ? rows[i][dateSourceCol] : null;
            if (raw === undefined || raw === null) continue;
            const m = SLASH_DATE_RE.exec(String(raw).trim());
            if (!m) continue;
            const p1 = Number(m[1]);
            const p2 = Number(m[2]);
            if (p1 > 12 && p2 <= 12) sawDmy = true;
            else if (p2 > 12 && p1 <= 12) sawMdy = true;
        }
        if (sawDmy && !sawMdy) dateOrder = 'dmy';
        else if (sawMdy && !sawDmy) dateOrder = 'mdy';
    }

    const mappedItems = [];
    let skippedEmpty = 0;
    let errorCount = 0;
    const errorDetails = [];
    const MAX_ROW_ERROR_DETAILS = 25;

    const quoteShort = (val) => {
        if (val === undefined || val === null || String(val).trim() === '') return '(empty)';
        const s = String(val).trim().replace(/\s+/g, ' ');
        return `"${s.length > 40 ? `${s.slice(0, 39)}…` : s}"`;
    };

    const buildRowSnippet = (row, skipCol = null) => {
        const pairs = [];
        for (const [k, v] of Object.entries(row)) {
            if (k === skipCol || k.startsWith('_overflow_')) continue;
            if (v === undefined || v === null) continue;
            const s = String(v).trim().replace(/\s+/g, ' ');
            if (!s) continue;
            pairs.push(`${k}: ${quoteShort(s)}`);
            if (pairs.length >= 2) break;
        }
        return pairs.length > 0 ? ` (${pairs.join(', ')})` : '';
    };

    const recordRowError = (rowIdx, message) => {
        errorCount++;
        if (errorDetails.length < MAX_ROW_ERROR_DETAILS) {
            errorDetails.push(`Row ${rowIdx + 2}: ${message}`);
        }
    };

    for (let rowIdx = 0; rowIdx < rows.length; rowIdx++) {
        const row = rows[rowIdx];
        // Skip completely blank lines
        const hasAnyCell = activeEntries.some(([csvCol]) => {
            const v = row[csvCol];
            return v !== undefined && v !== null && String(v).trim() !== '';
        });
        if (!hasAnyCell) {
            skippedEmpty++;
            continue;
        }

        const out = { source };
        const extraObj = {};
        let hasExtra = false;

        // 1. Primary Date / Timestamp (when timeMode !== 'none')
        const rawDateVal = dateSourceCol ? row[dateSourceCol] : null;
        if (meta.timeMode === 'date') {
            const dateKey = parseMappedDateKey(rawDateVal, { dateOrder });
            if (!dateKey) {
                recordRowError(
                    rowIdx,
                    `Invalid date ${quoteShort(rawDateVal)}${dateSourceCol ? ` in "${dateSourceCol}"` : ''}${buildRowSnippet(row, dateSourceCol)}`
                );
                continue;
            }
            out.date = dateKey;
        } else if (meta.timeMode !== 'none') {
            const rawTimeVal = timeSourceCol ? row[timeSourceCol] : null;
            const ts = parseMappedTimestamp(rawDateVal, { dateOrder, timeRaw: rawTimeVal });
            if (Number.isNaN(ts)) {
                recordRowError(
                    rowIdx,
                    `Invalid date/time ${quoteShort(rawDateVal)}${dateSourceCol ? ` in "${dateSourceCol}"` : ''}${buildRowSnippet(row, dateSourceCol)}`
                );
                continue;
            }
            out.timestamp = ts;
        }

        // Skip pre-filled calendar/date-spine spreadsheet rows (e.g. `2022-11-11,,`) where the date is valid
        // but every other cell on the row is blank.
        if (meta.timeMode !== 'none' && !hasDefaultCoords) {
            let hasNonTimeCell = false;
            for (const [k, v] of Object.entries(row)) {
                if (k === dateSourceCol || k === timeSourceCol) continue;
                if (v !== undefined && v !== null && String(v).trim() !== '') {
                    hasNonTimeCell = true;
                    break;
                }
            }
            if (!hasNonTimeCell) {
                skippedEmpty++;
                continue;
            }
        }

        // 2. Remaining mapped columns
        let debitCents = null;
        let creditCents = null;
        let signedAmountRaw = null;
        let invertedAmountRaw = null;
        let balanceMajorRaw = null;
        let orderTotalMajorRaw = null;
        let orderUnitPriceMajorRaw = null;
        let orderTaxMajorRaw = null;
        let orderShippingMajorRaw = null;
        let orderDiscountMajorRaw = null;
        let fatPctVal = null;
        let durationMinutesHelper = null;
        let durationSecondsHelper = null;

        for (const [csvCol, targetKey] of activeEntries) {
            if (targetKey === 'timestamp' || targetKey === 'date' || targetKey === '_time_of_day') continue;
            const rawVal = row[csvCol];
            if (rawVal === undefined || rawVal === null) continue;
            const strVal = String(rawVal).trim();
            if (strVal === '') continue;

            if (targetKey === '_extra') {
                const numProbe = parseFlexibleNumber(strVal);
                extraObj[csvCol] = (!Number.isNaN(numProbe) && /^[+-]?\d+(?:[.,]\d+)?$/.test(strVal))
                    ? numProbe
                    : strVal;
                hasExtra = true;
                continue;
            }

            // Virtual unit / currency / duration helpers
            switch (targetKey) {
                case '_grid_import_wh': {
                    const n = parseFlexibleNumber(strVal);
                    if (!Number.isNaN(n)) out.grid_import_kwh = (out.grid_import_kwh || 0) + n / 1000;
                    continue;
                }
                case '_grid_export_wh': {
                    const n = parseFlexibleNumber(strVal);
                    if (!Number.isNaN(n)) out.grid_export_kwh = (out.grid_export_kwh || 0) + Math.abs(n) / 1000;
                    continue;
                }
                case '_net_grid_kwh': {
                    const n = parseFlexibleNumber(strVal);
                    if (!Number.isNaN(n)) {
                        if (n >= 0) {
                            out.grid_import_kwh = (out.grid_import_kwh || 0) + n;
                            if (out.grid_export_kwh === undefined) out.grid_export_kwh = 0;
                        } else {
                            out.grid_export_kwh = (out.grid_export_kwh || 0) + Math.abs(n);
                            if (out.grid_import_kwh === undefined) out.grid_import_kwh = 0;
                        }
                    }
                    continue;
                }
                case '_solar_wh': {
                    const n = parseFlexibleNumber(strVal);
                    if (!Number.isNaN(n)) out.solar_kwh = (out.solar_kwh || 0) + n / 1000;
                    continue;
                }
                case '_usage_ccf': {
                    const n = parseFlexibleNumber(strVal);
                    if (!Number.isNaN(n)) out.usage_therms = Math.round(n * THERMS_PER_CCF * 1000) / 1000;
                    continue;
                }
                case '_usage_kwh_gas': {
                    const n = parseFlexibleNumber(strVal);
                    if (!Number.isNaN(n)) out.usage_therms = Math.round((n / KWH_PER_THERM) * 1000) / 1000;
                    continue;
                }
                case '_usage_gallons': {
                    const n = parseFlexibleNumber(strVal);
                    if (!Number.isNaN(n)) out.usage_liters = Math.round(n * LITERS_PER_US_GALLON * 100) / 100;
                    continue;
                }
                case '_usage_m3': {
                    const n = parseFlexibleNumber(strVal);
                    if (!Number.isNaN(n)) out.usage_liters = Math.round(n * 1000 * 100) / 100;
                    continue;
                }
                case '_max_depth_feet': {
                    const n = parseFlexibleNumber(strVal);
                    if (!Number.isNaN(n) && n >= 0) out.max_depth_meters = Math.round(n * METERS_PER_FOOT * 100) / 100;
                    continue;
                }
                case '_bottom_temp_f': {
                    const n = parseFlexibleNumber(strVal);
                    if (!Number.isNaN(n)) out.bottom_temp_c = fToC(n);
                    continue;
                }
                case '_surface_temp_f': {
                    const n = parseFlexibleNumber(strVal);
                    if (!Number.isNaN(n)) out.surface_temp_c = fToC(n);
                    continue;
                }
                case '_weight_lb': {
                    const n = parseFlexibleNumber(strVal);
                    if (!Number.isNaN(n) && n > 0) out.weight_kg = Math.round(n * KG_PER_LB * 100) / 100;
                    continue;
                }
                case '_fat_pct': {
                    const n = parseFlexibleNumber(strVal);
                    if (!Number.isNaN(n) && n >= 0) fatPctVal = n;
                    continue;
                }
                case '_distance_km': {
                    const n = parseFlexibleNumber(strVal);
                    if (!Number.isNaN(n) && n >= 0) out.distance_meters = Math.round(n * 1000);
                    continue;
                }
                case '_distance_miles': {
                    const n = parseFlexibleNumber(strVal);
                    if (!Number.isNaN(n) && n >= 0) out.distance_meters = Math.round(n * METERS_PER_MILE);
                    continue;
                }
                case '_speed_kmh': {
                    const n = parseFlexibleNumber(strVal);
                    if (!Number.isNaN(n) && n >= 0) out.speed_meters_per_second = Math.round((n / 3.6) * 100) / 100;
                    continue;
                }
                case '_speed_mph': {
                    const n = parseFlexibleNumber(strVal);
                    if (!Number.isNaN(n) && n >= 0) out.speed_meters_per_second = Math.round(n * 0.44704 * 100) / 100;
                    continue;
                }
                case '_duration_minutes': {
                    const n = parseFlexibleNumber(strVal);
                    if (!Number.isNaN(n) && n >= 0) durationMinutesHelper = n;
                    continue;
                }
                case '_duration_seconds': {
                    const n = parseFlexibleNumber(strVal);
                    if (!Number.isNaN(n) && n >= 0) durationSecondsHelper = n;
                    continue;
                }
                case '_duration_minutes_sleep': {
                    const n = parseFlexibleNumber(strVal);
                    if (!Number.isNaN(n) && n >= 0) out.duration_hours = Math.round((n / 60) * 100) / 100;
                    continue;
                }
                case '_deep_minutes': {
                    const n = parseFlexibleNumber(strVal);
                    if (!Number.isNaN(n) && n >= 0) out.deep_seconds = Math.round(n * 60);
                    continue;
                }
                case '_light_minutes': {
                    const n = parseFlexibleNumber(strVal);
                    if (!Number.isNaN(n) && n >= 0) out.light_seconds = Math.round(n * 60);
                    continue;
                }
                case '_rem_minutes': {
                    const n = parseFlexibleNumber(strVal);
                    if (!Number.isNaN(n) && n >= 0) out.rem_seconds = Math.round(n * 60);
                    continue;
                }
                case '_temperature_f': {
                    const n = parseFlexibleNumber(strVal);
                    if (!Number.isNaN(n)) out.temperature_c = fToC(n);
                    continue;
                }
                case '_height_cm': {
                    const n = parseFlexibleNumber(strVal);
                    if (!Number.isNaN(n) && n > 0) out.height_m = Math.round((n / 100) * 1000) / 1000;
                    continue;
                }
                case '_amount_major':
                    signedAmountRaw = strVal;
                    continue;
                case '_amount_major_inverted':
                    invertedAmountRaw = strVal;
                    continue;
                case '_debit_major':
                    debitCents = strVal;
                    continue;
                case '_credit_major':
                    creditCents = strVal;
                    continue;
                case '_balance_major':
                    balanceMajorRaw = strVal;
                    continue;
                case '_total_amount_major':
                    orderTotalMajorRaw = strVal;
                    continue;
                case '_unit_price_major':
                    orderUnitPriceMajorRaw = strVal;
                    continue;
                case '_tax_major':
                    orderTaxMajorRaw = strVal;
                    continue;
                case '_shipping_major':
                    orderShippingMajorRaw = strVal;
                    continue;
                case '_discount_major':
                    orderDiscountMajorRaw = strVal;
                    continue;
                default:
                    break;
            }

            const fieldMeta = fieldByKey.get(targetKey);
            const fType = fieldMeta ? fieldMeta.type : 'text';

            if (fType === 'datetime') {
                const ts = parseMappedTimestamp(strVal, { dateOrder });
                if (!Number.isNaN(ts)) out[targetKey] = ts;
            } else if (fType === 'integer') {
                const n = parseFlexibleNumber(strVal);
                if (!Number.isNaN(n)) out[targetKey] = Math.round(n);
            } else if (fType === 'decimal' || fType === 'currency') {
                const n = parseFlexibleNumber(strVal);
                if (!Number.isNaN(n)) out[targetKey] = n;
            } else if (fType === 'boolean') {
                out[targetKey] = /^(?:1|true|yes|y|oui)$/i.test(strVal) ? 1 : 0;
            } else {
                // Concatenate multiple columns mapped to `note` cleanly
                if (targetKey === 'note' && out.note) {
                    out.note = `${out.note} · ${strVal}`;
                } else {
                    out[targetKey] = strVal;
                }
            }
        }

        // 3. Post-field synthesis & domain validations
        if (fatPctVal !== null && out.weight_kg > 0 && out.fat_mass_kg === undefined) {
            out.fat_mass_kg = Math.round((out.weight_kg * fatPctVal / 100) * 100) / 100;
        }

        if (table === 'activities' || table === 'calendar_events' || table === 'travels' || table === 'visits') {
            if (!out.end_timestamp && out.timestamp) {
                if (durationMinutesHelper !== null) {
                    out.end_timestamp = out.timestamp + Math.round(durationMinutesHelper * 60000);
                } else if (durationSecondsHelper !== null) {
                    out.end_timestamp = out.timestamp + Math.round(durationSecondsHelper * 1000);
                }
            }
            if (table === 'activities' && !out.type) {
                out.type = 'Workout';
            }
        }

        if (table === 'music') {
            if (out.duration_ms === undefined) {
                if (durationSecondsHelper !== null) out.duration_ms = Math.round(durationSecondsHelper * 1000);
                else if (durationMinutesHelper !== null) out.duration_ms = Math.round(durationMinutesHelper * 60000);
                else out.duration_ms = 0;
            }
            if (out.content_type) {
                const ct = String(out.content_type).toLowerCase();
                out.content_type = (ct === 'podcast' || ct === 'audiobook') ? ct : 'track';
            } else {
                out.content_type = 'track';
            }
        }

        if (table === 'sleep' && out.duration_hours === undefined && out.start_timestamp && out.timestamp > out.start_timestamp) {
            out.duration_hours = Math.round(((out.timestamp - out.start_timestamp) / 3600000) * 100) / 100;
        }

        if (overrideSource || !out.source) {
            out.source = source;
        }

        if ((table === 'electricity_hourly' || table === 'gas_daily' || table === 'water_daily') && !out.location && defaultLocation) {
            out.location = defaultLocation;
            out._fromDefaultLocation = true;
        }

        if (table === 'transactions' || table === 'balances') {
            const cur = String(out.currency || defaultCurrency).trim().toUpperCase() || 'USD';
            out.currency = cur;
            if (!out.account && defaultAccountName) {
                out.account = defaultAccountName;
            }

            if (table === 'transactions') {
                if (balanceMajorRaw !== null) {
                    const bCents = parseMinorUnits(balanceMajorRaw, cur);
                    if (bCents !== null) out._balance_cents = bCents;
                }
                let amountCents = (out.amount_cents !== undefined && out.amount_cents !== null)
                    ? out.amount_cents
                    : null;
                if (signedAmountRaw !== null) {
                    amountCents = parseMinorUnits(signedAmountRaw, cur);
                } else if (invertedAmountRaw !== null) {
                    const parsed = parseMinorUnits(invertedAmountRaw, cur);
                    amountCents = parsed !== null ? -parsed : null;
                } else if (debitCents !== null || creditCents !== null) {
                    const d = debitCents !== null ? parseMinorUnits(debitCents, cur) : 0;
                    const c = creditCents !== null ? parseMinorUnits(creditCents, cur) : 0;
                    if (d !== null || c !== null) {
                        amountCents = Math.abs(c || 0) - Math.abs(d || 0);
                    }
                }
                if (amountCents === null) {
                    const rawAmt = signedAmountRaw ?? invertedAmountRaw ?? debitCents ?? creditCents;
                    recordRowError(
                        rowIdx,
                        `Missing or invalid transaction amount ${quoteShort(rawAmt)}${buildRowSnippet(row)}`
                    );
                    continue;
                }
                out.amount_cents = amountCents;
                if (!out.description) out.description = 'Transaction';
            } else {
                if (balanceMajorRaw !== null) {
                    const bCents = parseMinorUnits(balanceMajorRaw, cur);
                    if (bCents !== null) out.balance_cents = bCents;
                }
                if (out.balance_cents === undefined || out.balance_cents === null) {
                    recordRowError(
                        rowIdx,
                        `Missing or invalid account balance ${quoteShort(balanceMajorRaw)}${buildRowSnippet(row)}`
                    );
                    continue;
                }
            }
        }

        if ((table === 'dives' || table === 'visits' || table === 'location') &&
            (out.lat === undefined || out.lng === undefined) &&
            hasDefaultCoords) {
            if (out.lat === undefined) out.lat = defaultLat;
            if (out.lng === undefined) out.lng = defaultLng;
        }

        if (table === 'dives') {
            if (out.max_depth_meters !== undefined && out.max_depth_meters < 0) {
                out.max_depth_meters = Math.abs(out.max_depth_meters);
            }
            if (out.duration_minutes !== undefined && out.duration_minutes < 0) {
                out.duration_minutes = Math.abs(out.duration_minutes);
            }
            if (out.divers && typeof out.divers === 'string' && !out.divers.trim().startsWith('[')) {
                const list = out.divers.split(/[,+]/).map(s => s.trim()).filter(Boolean);
                out.divers = JSON.stringify(list);
                if (out.total_divers === undefined && list.length > 0) {
                    out.total_divers = list.length + 1;
                }
            }
        }

        if ((table === 'location' || table === 'visits') &&
            (out.lat === undefined || out.lng === undefined || out.lat < -90 || out.lat > 90 || out.lng < -180 || out.lng > 180)) {
            recordRowError(rowIdx, `Missing or out-of-range coordinates (lat=${out.lat ?? 'empty'}, lng=${out.lng ?? 'empty'})${buildRowSnippet(row)}`);
            continue;
        }

        if (table === 'travels') {
            if (out.distance_meters !== undefined && out.distance_meters < 0) {
                out.distance_meters = Math.abs(out.distance_meters);
            }
            const badCoord = (latKey, lngKey) => (
                (out[latKey] !== undefined && (out[latKey] < -90 || out[latKey] > 90)) ||
                (out[lngKey] !== undefined && (out[lngKey] < -180 || out[lngKey] > 180))
            );
            if (badCoord('start_lat', 'start_lng') || badCoord('end_lat', 'end_lng')) {
                recordRowError(rowIdx, `Out-of-range travel coordinates${buildRowSnippet(row)}`);
                continue;
            }
        }

        if (table === 'weight' && !(out.weight_kg > 0)) {
            recordRowError(rowIdx, `Missing or non-positive weight${buildRowSnippet(row)}`);
            continue;
        }

        if (table === 'height' && !(out.height_m > 0)) {
            recordRowError(rowIdx, `Missing or non-positive height${buildRowSnippet(row)}`);
            continue;
        }

        if (table === 'body_temperature' && out.temperature_c === undefined) {
            recordRowError(rowIdx, `Missing or invalid body temperature${buildRowSnippet(row)}`);
            continue;
        }

        if (table === 'water_daily' && out.usage_liters === undefined) {
            recordRowError(rowIdx, `Missing or invalid water usage${buildRowSnippet(row)}`);
            continue;
        }

        if (table === 'gas_daily' && out.usage_therms === undefined) {
            recordRowError(rowIdx, `Missing or invalid gas usage${buildRowSnippet(row)}`);
            continue;
        }

        if (table === 'steps') {
            if (out.count !== undefined && out.count < 0) {
                recordRowError(rowIdx, `Missing or negative step count${buildRowSnippet(row)}`);
                continue;
            }
            const countCol = activeEntries.find(([, k]) => k === 'count')?.[0];
            const rawCountStr = countCol ? String(row[countCol] ?? '').trim() : '';
            if (rawCountStr !== '' && out.count === undefined) {
                recordRowError(rowIdx, `Missing or negative step count${buildRowSnippet(row)}`);
                continue;
            }
            if (out.count === 0) {
                out.count = null;
            }
            const hasOtherStepsMetric =
                (out.distance_meters !== undefined && out.distance_meters > 0) ||
                (out.calories_kcal !== undefined && out.calories_kcal > 0) ||
                (out.passive_calories_kcal !== undefined && out.passive_calories_kcal > 0) ||
                (out.elevation_meters !== undefined && out.elevation_meters > 0) ||
                Boolean(out.note);
            if (out.count === null) {
                if (!hasOtherStepsMetric) {
                    skippedEmpty++;
                    continue;
                }
            } else if (out.count === undefined) {
                if (hasOtherStepsMetric) {
                    out.count = null;
                } else {
                    recordRowError(rowIdx, `Missing or negative step count${buildRowSnippet(row)}`);
                    continue;
                }
            }
        }

        if (table === 'nutrition_servings' && !out.food_name) {
            recordRowError(rowIdx, `Missing required food name${buildRowSnippet(row)}`);
            continue;
        }

        if (table === 'calendar_events' && !out.title) {
            out.title = '(Busy)';
        }

        if (table === 'posts' && !out.text) {
            recordRowError(rowIdx, `Missing required post text${buildRowSnippet(row)}`);
            continue;
        }

        if (table === 'orders') {
            if (!out.product_name) {
                recordRowError(rowIdx, `Missing required product name${buildRowSnippet(row)}`);
                continue;
            }
            const cur = String(out.currency || defaultCurrency).trim().toUpperCase() || 'USD';
            out.currency = cur;
            if (out.quantity !== undefined && out.quantity < 0) {
                recordRowError(rowIdx, `Negative order quantity (${out.quantity})${buildRowSnippet(row)}`);
                continue;
            }
            if (out.quantity === undefined) {
                out.quantity = 1;
            }
            if (orderUnitPriceMajorRaw !== null && out.unit_price_cents === undefined) {
                const c = parseMinorUnits(orderUnitPriceMajorRaw, cur);
                if (c !== null) out.unit_price_cents = c;
            }
            if (orderTaxMajorRaw !== null && out.tax_cents === undefined) {
                const c = parseMinorUnits(orderTaxMajorRaw, cur);
                if (c !== null) out.tax_cents = c;
            }
            if (orderShippingMajorRaw !== null && out.shipping_cents === undefined) {
                const c = parseMinorUnits(orderShippingMajorRaw, cur);
                if (c !== null) out.shipping_cents = c;
            }
            if (orderDiscountMajorRaw !== null && out.discount_cents === undefined) {
                const c = parseMinorUnits(orderDiscountMajorRaw, cur);
                if (c !== null) out.discount_cents = c > 0 ? -c : c;
            }
            if (orderTotalMajorRaw !== null && out.total_amount_cents === undefined) {
                const c = parseMinorUnits(orderTotalMajorRaw, cur);
                if (c !== null) out.total_amount_cents = c;
            }
            if (out.total_amount_cents === undefined && out.unit_price_cents !== undefined) {
                out.total_amount_cents =
                    out.unit_price_cents * out.quantity +
                    (out.tax_cents || 0) +
                    (out.shipping_cents || 0) +
                    (out.discount_cents || 0);
            }
            if (out.order_type) {
                const ot = String(out.order_type).trim().toLowerCase();
                out.order_type = ot === 'digital' ? 'digital' : 'retail';
            } else {
                out.order_type = 'retail';
            }
        }

        if (hasExtra && meta.overflowCol) {
            if (out[meta.overflowCol]) {
                try {
                    const existingJson = JSON.parse(out[meta.overflowCol]);
                    if (existingJson && typeof existingJson === 'object' && !Array.isArray(existingJson)) {
                        out[meta.overflowCol] = JSON.stringify({ ...existingJson, ...extraObj });
                    }
                } catch {
                    // Keep explicit JSON string as-is if non-object
                }
            } else {
                out[meta.overflowCol] = JSON.stringify(extraObj);
            }
        }

        mappedItems.push(out);
    }

    // 4. Table-level bucket aggregation for sub-hourly electricity and intraday daily water/gas
    let finalItems = mappedItems;
    if (table === 'electricity_hourly' && mappedItems.length > 0) {
        const hasNonMidnight = mappedItems.some(item => {
            const d = new Date(item.timestamp);
            return d.getHours() !== 0 || d.getMinutes() !== 0;
        });
        const byHour = new Map();
        const sumFields = ['grid_import_kwh', 'grid_export_kwh', 'solar_kwh', 'home_consumption_kwh', 'vehicle_kwh', 'battery_kwh', 'cost_usd'];
        for (const item of mappedItems) {
            const d = new Date(item.timestamp);
            d.setMinutes(0, 0, 0);
            const hourTs = d.getTime();
            const bucketKey = `${hourTs}|${item.location || ''}|${item.source || ''}`;
            const existing = byHour.get(bucketKey);
            if (!existing) {
                const clone = { ...item, timestamp: hourTs };
                if (!hasNonMidnight) clone._isDailyAggregate = true;
                byHour.set(bucketKey, clone);
            } else {
                for (const f of sumFields) {
                    if (item[f] !== undefined) {
                        existing[f] = Math.round(((existing[f] || 0) + item[f]) * 10000) / 10000;
                    }
                }
                if (item.note && !existing.note) existing.note = item.note;
            }
        }
        finalItems = Array.from(byHour.values());
    } else if ((table === 'water_daily' || table === 'gas_daily') && mappedItems.length > 1) {
        const valField = table === 'water_daily' ? 'usage_liters' : 'usage_therms';
        const byDate = new Map();
        for (const item of mappedItems) {
            const bucketKey = `${item.date}|${item.location || ''}`;
            const existing = byDate.get(bucketKey);
            if (!existing) {
                byDate.set(bucketKey, { ...item });
            } else {
                if (item[valField] !== undefined) {
                    existing[valField] = Math.round(((existing[valField] || 0) + item[valField]) * 1000) / 1000;
                }
                if (table === 'gas_daily' && item.cost_usd !== undefined) {
                    existing.cost_usd = Math.round(((existing.cost_usd || 0) + item.cost_usd) * 100) / 100;
                }
                if (item.note && !existing.note) existing.note = item.note;
            }
        }
        finalItems = Array.from(byDate.values());
    }

    return {
        table,
        source,
        items: finalItems,
        skippedEmpty,
        errorCount,
        errorDetails
    };
}
