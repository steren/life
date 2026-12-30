import { BaseImporter } from '../base-importer.js';
import { extractDateKey } from '../../utils/day-range.js';
import { extractIsoOffsetMinutes } from '../../utils/timezone.js';
import { parseFlexibleTimestamp } from '../../utils/date-parser.js';

const KNOWN_ACTIVITY_DATA_KEYS = new Set([
    'calories', 'manual_calories', 'distance', 'manual_distance',
    'steps', 'elevation', 'hr_average'
]);

const KNOWN_SLEEP_COLUMNS = new Set([
    'from', 'to', 'light (s)', 'deep (s)', 'rem (s)', 'awake (s)',
    'wake up (s)', 'duration to sleep (s)', 'duration to wake up (s)',
    'snoring (s)', 'snoring episodes', 'average heart rate',
    'heart rate (min)', 'heart rate (max)'
]);

const KNOWN_BP_COLUMNS = new Set([
    'Date', 'Heart rate', 'Systolic', 'Diastolic', 'Comments'
]);

function buildExtraJson(sourceObj, knownSet) {
    const extra = {};
    for (const [k, v] of Object.entries(sourceObj)) {
        if (knownSet.has(k)) continue;
        if (v === undefined || v === null || v === '') continue;
        extra[k] = v;
    }
    return Object.keys(extra).length > 0 ? JSON.stringify(extra) : null;
}

export class WithingsImporter extends BaseImporter {
    static get source() {
        return 'withings';
    }

    static detect(rows) {
        if (!rows || !Array.isArray(rows) || rows.length === 0) return false;
        const first = rows[0];

        const isActivity = 'Activity type' in first && 'Data' in first;
        const isBP = 'Systolic' in first && 'Diastolic' in first;
        const isHeight = 'Height (m)' in first;
        const isWeight = 'Weight (kg)' in first;
        const isSleep = 'light (s)' in first && 'deep (s)' in first;
        const isTemp = 'value (°C)' in first;
        const isSteps = 'date' in first && 'value' in first && !('Activity type' in first);

        return isActivity || isBP || isHeight || isWeight || isSleep || isTemp || isSteps;
    }

    static getTable() {
        return null; // Dynamic table based on row content
    }

    static mapRow(row) {
        // 1. Activities (Sessions)
        if ('Activity type' in row && 'Data' in row) {
            try {
                const data = JSON.parse(row.Data);
                const activityType = row['Activity type'];

                if (activityType && activityType !== 'Multi Sport') {
                    const startTs = parseFlexibleTimestamp(row.from);
                    const endTs = parseFlexibleTimestamp(row.to);
                    if (Number.isNaN(startTs)) return null;
                    return {
                        table: 'activities',
                        data: {
                            timestamp: startTs,
                            end_timestamp: Number.isNaN(endTs) ? null : endTs,
                            type: activityType,
                            calories_kcal: parseFloat(data.calories || data.manual_calories || 0),
                            distance_meters: parseFloat(data.distance || data.manual_distance || 0),
                            steps: parseInt(data.steps || 0, 10),
                            elevation_meters: parseFloat(data.elevation || 0),
                            hr_average_bpm: parseInt(data.hr_average || 0, 10),
                            tz_offset_minutes: extractIsoOffsetMinutes(row.from) ?? extractIsoOffsetMinutes(row.to),
                            extra_json: buildExtraJson(data, KNOWN_ACTIVITY_DATA_KEYS)
                        }
                    };
                }
            } catch (e) {
                console.warn('Failed to parse activity data JSON', e);
            }
            return null;
        }

        // 2. Steps (Daily Aggregates)
        if ('date' in row && 'value' in row && !('Activity type' in row)) {
            const date = extractDateKey(row.date);
            const count = parseInt(row.value, 10);
            if (!date || isNaN(count)) return null;

            return {
                table: 'steps',
                data: {
                    date,
                    count,
                    type: 'Daily Aggregate',
                    distance_meters: row.distance ? parseFloat(row.distance) : null,
                    calories_kcal: row.calories ? parseFloat(row.calories) : null
                }
            };
        }

        // 3. Blood Pressure & Heart Rate
        if ('Systolic' in row && 'Diastolic' in row && (row.Systolic || row.Diastolic || row['Heart rate'])) {
            const ts = parseFlexibleTimestamp(row.Date);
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
            const ts = parseFlexibleTimestamp(row.Date);
            if (Number.isNaN(ts)) return null;
            return {
                table: 'height',
                data: {
                    timestamp: ts,
                    height_m: parseFloat(row['Height (m)']),
                    note: row.Comments ? row.Comments.trim() : null
                }
            };
        }

        // 5. Weight
        if ('Weight (kg)' in row && row['Weight (kg)']) {
            const ts = parseFlexibleTimestamp(row.Date);
            if (Number.isNaN(ts)) return null;
            return {
                table: 'weight',
                data: {
                    timestamp: ts,
                    weight_kg: parseFloat(row['Weight (kg)']),
                    fat_mass_kg: parseFloat(row['Fat mass (kg)'] || 0),
                    bone_mass_kg: parseFloat(row['Bone mass (kg)'] || 0),
                    muscle_mass_kg: parseFloat(row['Muscle mass (kg)'] || 0),
                    hydration_kg: parseFloat(row['Hydration (kg)'] || 0),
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
                        tz_offset_minutes: extractIsoOffsetMinutes(row.to) ?? extractIsoOffsetMinutes(row.from),
                        extra_json: buildExtraJson(row, KNOWN_SLEEP_COLUMNS)
                    }
                };
            }
            return null;
        }

        // 7. Body Temperature
        if ('value (°C)' in row && row['value (°C)']) {
            const ts = parseFlexibleTimestamp(row.date);
            if (Number.isNaN(ts)) return null;
            return {
                table: 'body_temperature',
                data: {
                    timestamp: ts,
                    temperature_c: parseFloat(row['value (°C)'])
                }
            };
        }

        return null;
    }
}
