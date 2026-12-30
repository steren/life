import { BaseImporter } from '../base-importer.js';
import { extractDateKey } from '../../utils/day-range.js';
import { extractIsoOffsetMinutes, resolveOffsetMinutesFromTzid } from '../../utils/timezone.js';
import { parseFlexibleTimestamp } from '../../utils/date-parser.js';

const LB_TO_KG = 0.45359237;

const KNOWN_ACTIVITY_DATA_KEYS = new Set([
    'calories', 'manual_calories', 'distance', 'manual_distance',
    'steps', 'elevation', 'hr_average'
]);

const KNOWN_SLEEP_COLUMNS = new Set([
    'from', 'to', 'Timezone', 'light (s)', 'deep (s)', 'rem (s)', 'awake (s)',
    'wake up (s)', 'duration to sleep (s)', 'duration to wake up (s)',
    'snoring (s)', 'snoring episodes', 'average heart rate',
    'heart rate (min)', 'heart rate (max)'
]);

const KNOWN_BP_COLUMNS = new Set([
    'Date', 'date', 'Heart rate', 'Systolic', 'Diastolic', 'Comments'
]);

function buildExtraObj(sourceObj, knownSet) {
    const extra = {};
    for (const [k, v] of Object.entries(sourceObj)) {
        if (knownSet.has(k)) continue;
        if (v === undefined || v === null || v === '') continue;
        extra[k] = v;
    }
    return extra;
}

function buildExtraJson(sourceObj, knownSet) {
    const extra = buildExtraObj(sourceObj, knownSet);
    return Object.keys(extra).length > 0 ? JSON.stringify(extra) : null;
}

function parseOptionalFloat(raw) {
    if (raw === undefined || raw === null) return null;
    const trimmed = String(raw).trim();
    if (trimmed === '') return null;
    const num = parseFloat(trimmed);
    return Number.isNaN(num) ? null : num;
}

function isStepsCsvShape(rows) {
    const first = rows[0];
    if (!first || typeof first !== 'object') return false;
    if (!('date' in first) || !('value' in first)) return false;
    if ('Activity type' in first || 'value (°C)' in first || 'value (°F)' in first) return false;

    const checkLimit = Math.min(rows.length, 5);
    let validChecked = 0;
    for (let i = 0; i < checkLimit; i++) {
        const r = rows[i];
        if (!r || (r.date === '' && r.value === '')) continue;
        const dateKey = extractDateKey(r.date);
        const valStr = String(r.value ?? '').trim();
        if (!dateKey || !/^\d+$/.test(valStr)) {
            return false;
        }
        validChecked++;
    }
    return validChecked > 0;
}

export class WithingsImporter extends BaseImporter {
    static get source() {
        return 'withings';
    }

    static detect(rows) {
        if (!rows || !Array.isArray(rows) || rows.length === 0) return false;
        const first = rows[0];
        if (!first || typeof first !== 'object') return false;

        const isActivity = 'Activity type' in first && 'Data' in first;
        const isBP = 'Systolic' in first && 'Diastolic' in first;
        const isHeight = 'Height (m)' in first;
        const isWeight = 'Weight (kg)' in first || ('Weight (lb)' in first && ('Fat mass (lb)' in first || 'Comments' in first));
        const isSleep = 'light (s)' in first && 'deep (s)' in first;
        const isTemp = 'value (°C)' in first || 'value (°F)' in first;
        const isSteps = isStepsCsvShape(rows);

        return isActivity || isBP || isHeight || isWeight || isSleep || isTemp || isSteps;
    }

    static detectConfidence(rows, context = {}) {
        if (!this.detect(rows, context)) return 0;
        const first = rows[0];
        const isSpecific =
            ('Activity type' in first && 'Data' in first) ||
            ('Systolic' in first && 'Diastolic' in first) ||
            ('Height (m)' in first) ||
            ('Weight (kg)' in first || 'Weight (lb)' in first) ||
            ('light (s)' in first && 'deep (s)' in first) ||
            ('value (°C)' in first || 'value (°F)' in first);
        if (isSpecific) return 92;
        // Generic 2-column 'date,value' steps CSV: boost when filename mentions steps/withings,
        // keep low otherwise so provider-specific importers always take precedence.
        const fname = context.filename || '';
        return /step|withings/i.test(fname) ? 82 : 35;
    }

    static getTable() {
        return null; // Dynamic table based on row content
    }

    static mapRow(row) {
        // 1. Activities (Sessions)
        if ('Activity type' in row && 'Data' in row) {
            try {
                const data = row.Data && String(row.Data).trim() !== '' ? JSON.parse(row.Data) : {};
                let gps = null;
                if (row.GPS && typeof row.GPS === 'string' && row.GPS.trim().startsWith('{')) {
                    try {
                        const parsedGps = JSON.parse(row.GPS);
                        if (parsedGps && typeof parsedGps === 'object' && Object.keys(parsedGps).length > 0) {
                            gps = parsedGps;
                        }
                    } catch {
                        gps = null;
                    }
                }

                const activityType = row['Activity type'];
                const isEmptyMultiSport = activityType === 'Multi Sport' && Object.keys(data).length === 0 && !gps;

                if (activityType && !isEmptyMultiSport) {
                    const fromStr = row.from || row['from (manual)'];
                    const toStr = row.to || row['to (manual)'];
                    const startTs = parseFlexibleTimestamp(fromStr);
                    const endTs = parseFlexibleTimestamp(toStr);
                    if (Number.isNaN(startTs)) return null;

                    const pedometerDist = parseFloat(data.distance || data.manual_distance || 0) || 0;
                    const gpsDist = gps && Number(gps.distance) > 0
                        ? Math.round(Number(gps.distance) * 100) / 100
                        : 0;
                    const distanceMeters = gpsDist > 0 ? gpsDist : pedometerDist;

                    const parsedHr = parseInt(data.hr_average, 10);
                    const hrAverageBpm = (!Number.isNaN(parsedHr) && parsedHr > 0) ? parsedHr : null;

                    const tzOffset =
                        extractIsoOffsetMinutes(fromStr) ??
                        extractIsoOffsetMinutes(toStr) ??
                        resolveOffsetMinutesFromTzid(startTs, row.Timezone);

                    const extra = buildExtraObj(data, KNOWN_ACTIVITY_DATA_KEYS);
                    if (gps) {
                        extra.gps = gps;
                        if (pedometerDist > 0 && pedometerDist !== distanceMeters) {
                            extra.pedometer_distance_meters = pedometerDist;
                        }
                    }
                    if (row.Timezone && String(row.Timezone).trim() !== '') {
                        extra.timezone = String(row.Timezone).trim();
                    }

                    return {
                        table: 'activities',
                        data: {
                            timestamp: startTs,
                            end_timestamp: Number.isNaN(endTs) ? null : endTs,
                            type: activityType,
                            calories_kcal: parseFloat(data.calories || data.manual_calories || 0),
                            distance_meters: distanceMeters,
                            steps: parseInt(data.steps || 0, 10),
                            elevation_meters: parseFloat(data.elevation || 0),
                            hr_average_bpm: hrAverageBpm,
                            tz_offset_minutes: tzOffset,
                            extra_json: Object.keys(extra).length > 0 ? JSON.stringify(extra) : null
                        }
                    };
                }
            } catch (e) {
                console.warn('Failed to parse activity data JSON', e);
            }
            return null;
        }

        // 2. Steps (Daily Aggregates)
        if ('date' in row && 'value' in row && !('Activity type' in row) && !('value (°C)' in row) && !('value (°F)' in row)) {
            const date = extractDateKey(row.date);
            const valStr = String(row.value ?? '').trim();
            if (!date || !/^\d+$/.test(valStr)) return null;
            const count = parseInt(valStr, 10);

            return {
                table: 'steps',
                data: {
                    date,
                    count,
                    type: 'Daily Aggregate',
                    distance_meters: parseOptionalFloat(row.distance),
                    calories_kcal: parseOptionalFloat(row.calories)
                }
            };
        }

        // 3. Blood Pressure & Heart Rate
        if ('Systolic' in row && 'Diastolic' in row && (row.Systolic || row.Diastolic || row['Heart rate'])) {
            const ts = parseFlexibleTimestamp(row.Date ?? row.date);
            if (Number.isNaN(ts)) return null;
            return {
                table: 'heart',
                data: {
                    timestamp: ts,
                    systolic_mmhg: row.Systolic ? parseInt(row.Systolic, 10) : null,
                    diastolic_mmhg: row.Diastolic ? parseInt(row.Diastolic, 10) : null,
                    heart_rate_bpm: row['Heart rate'] ? parseInt(row['Heart rate'], 10) : null,
                    extra_json: buildExtraJson(row, KNOWN_BP_COLUMNS),
                    note: row.Comments ? row.Comments.trim() : null
                }
            };
        }

        // 4. Height
        if ('Height (m)' in row && row['Height (m)']) {
            const ts = parseFlexibleTimestamp(row.Date ?? row.date);
            if (Number.isNaN(ts)) return null;
            const heightM = parseOptionalFloat(row['Height (m)']);
            if (heightM === null || heightM <= 0) return null;
            return {
                table: 'height',
                data: {
                    timestamp: ts,
                    height_m: heightM,
                    note: row.Comments ? row.Comments.trim() : null
                }
            };
        }

        // 5. Weight (kg or lb)
        if (('Weight (kg)' in row && row['Weight (kg)']) || ('Weight (lb)' in row && row['Weight (lb)'])) {
            const ts = parseFlexibleTimestamp(row.Date ?? row.date);
            if (Number.isNaN(ts)) return null;
            const isLb = !('Weight (kg)' in row && row['Weight (kg)']) && ('Weight (lb)' in row);
            const scale = (val) => val === null ? null : Math.round(val * LB_TO_KG * 100) / 100;

            const weightKg = isLb ? scale(parseOptionalFloat(row['Weight (lb)'])) : parseOptionalFloat(row['Weight (kg)']);
            if (weightKg === null || weightKg <= 0) return null;

            const fatMass = isLb ? scale(parseOptionalFloat(row['Fat mass (lb)'])) : parseOptionalFloat(row['Fat mass (kg)']);
            const boneMass = isLb ? scale(parseOptionalFloat(row['Bone mass (lb)'])) : parseOptionalFloat(row['Bone mass (kg)']);
            const muscleMass = isLb ? scale(parseOptionalFloat(row['Muscle mass (lb)'])) : parseOptionalFloat(row['Muscle mass (kg)']);
            const hydration = isLb ? scale(parseOptionalFloat(row['Hydration (lb)'])) : parseOptionalFloat(row['Hydration (kg)']);

            return {
                table: 'weight',
                data: {
                    timestamp: ts,
                    weight_kg: weightKg,
                    fat_mass_kg: fatMass,
                    bone_mass_kg: boneMass,
                    muscle_mass_kg: muscleMass,
                    hydration_kg: hydration,
                    note: row.Comments ? row.Comments.trim() : null
                }
            };
        }

        // 6. Sleep
        if ('light (s)' in row && 'deep (s)' in row) {
            const light = parseInt(row['light (s)'] || 0, 10);
            const deep = parseInt(row['deep (s)'] || 0, 10);
            const rem = parseInt(row['rem (s)'] || 0, 10);
            const awake = parseInt(row['awake (s)'] || 0, 10);
            let totalSeconds = light + deep + rem;

            const startTs = parseFlexibleTimestamp(row.from);
            const endTs = parseFlexibleTimestamp(row.to);
            if (Number.isNaN(endTs)) return null;

            if (totalSeconds === 0 && !Number.isNaN(startTs)) {
                const intervalSeconds = (endTs - startTs) / 1000;
                if (intervalSeconds > 0) {
                    totalSeconds = Math.round(intervalSeconds) - awake;
                }
            }

            if (totalSeconds > 0) {
                const tzOffset =
                    extractIsoOffsetMinutes(row.to) ??
                    extractIsoOffsetMinutes(row.from) ??
                    resolveOffsetMinutesFromTzid(endTs, row.Timezone);

                return {
                    table: 'sleep',
                    data: {
                        timestamp: endTs,
                        start_timestamp: Number.isNaN(startTs) ? null : startTs,
                        duration_hours: parseFloat((totalSeconds / 3600).toFixed(2)),
                        light_seconds: light,
                        deep_seconds: deep,
                        rem_seconds: rem,
                        awake_seconds: awake,
                        wake_up_seconds: parseInt(row['wake up (s)'] || 0, 10),
                        duration_to_sleep_seconds: parseInt(row['duration to sleep (s)'] || 0, 10),
                        duration_to_wake_up_seconds: parseInt(row['duration to wake up (s)'] || 0, 10),
                        snoring_seconds: parseInt(row['snoring (s)'] || 0, 10),
                        snoring_episodes: parseInt(row['snoring episodes'] || 0, 10),
                        average_heart_rate_bpm: parseInt(row['average heart rate'], 10) || null,
                        heart_rate_min_bpm: parseInt(row['heart rate (min)'], 10) || null,
                        heart_rate_max_bpm: parseInt(row['heart rate (max)'], 10) || null,
                        tz_offset_minutes: tzOffset,
                        extra_json: buildExtraJson(row, KNOWN_SLEEP_COLUMNS)
                    }
                };
            }
            return null;
        }

        // 7. Body Temperature (°C or °F)
        if (('value (°C)' in row && row['value (°C)']) || ('value (°F)' in row && row['value (°F)'])) {
            const ts = parseFlexibleTimestamp(row.date ?? row.Date);
            if (Number.isNaN(ts)) return null;
            let tempC = parseOptionalFloat(row['value (°C)']);
            if (tempC === null && 'value (°F)' in row) {
                const tempF = parseOptionalFloat(row['value (°F)']);
                if (tempF !== null) {
                    tempC = Math.round(((tempF - 32) * 5 / 9) * 100) / 100;
                }
            }
            if (tempC === null) return null;
            return {
                table: 'body_temperature',
                data: {
                    timestamp: ts,
                    temperature_c: tempC
                }
            };
        }

        return null;
    }
}
