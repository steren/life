import { BaseImporter } from '../base-importer.js';
import { extractDateKey } from '../../utils/day-range.js';
import { extractIsoOffsetMinutes, resolveOffsetMinutesFromTzid } from '../../utils/timezone.js';
import { parseFlexibleTimestamp } from '../../utils/date-parser.js';

const LB_TO_KG = 0.45359237;

const KNOWN_ACTIVITY_DATA_KEYS = new Set([
    'calories', 'manual_calories', 'distance', 'manual_distance',
    'steps', 'elevation', 'hr_average'
]);

const KNOWN_SLEEP_COLUMNS_LOWER = new Set([
    'from', 'to', 'timezone', 'light (s)', 'deep (s)', 'rem (s)', 'awake (s)',
    'wake up (s)', 'duration to sleep (s)', 'duration to wake up (s)',
    'snoring (s)', 'snoring episodes', 'average heart rate',
    'heart rate (min)', 'heart rate (max)', 'notes', 'comments'
]);

const KNOWN_BP_COLUMNS_LOWER = new Set([
    'date', 'heart rate', 'systolic', 'diastolic', 'comments', 'notes'
]);

const NON_STEP_DATE_VALUE_FILENAME_RE = /(?:spo2|pwv|elevation|calories_passive|passive|quality|apnea|hrv|vascular|^(?:other|note|user_survey)\.csv$)/i;

function getBaseFilename(context = {}) {
    const raw = String(context?.filename || '').replace(/\\/g, '/');
    return (raw.split('/').pop() || '').toLowerCase();
}

function buildExtraObj(sourceObj, knownSet, { caseInsensitive = false } = {}) {
    const extra = {};
    for (const [k, v] of Object.entries(sourceObj)) {
        const lookupKey = caseInsensitive ? k.trim().toLowerCase() : k;
        if (knownSet.has(lookupKey)) continue;
        if (v === undefined || v === null || v === '') continue;
        extra[k] = v;
    }
    return extra;
}

function buildExtraJson(sourceObj, knownSet, options) {
    const extra = buildExtraObj(sourceObj, knownSet, options);
    return Object.keys(extra).length > 0 ? JSON.stringify(extra) : null;
}

function createCaseInsensitiveGetter(row) {
    let lowerMap = null;
    return (key) => {
        if (key in row) return row[key];
        if (!lowerMap) {
            lowerMap = new Map();
            for (const [k, v] of Object.entries(row)) {
                lowerMap.set(k.trim().toLowerCase(), v);
            }
        }
        return lowerMap.get(key.toLowerCase());
    };
}

function parseOptionalFloat(raw) {
    if (raw === undefined || raw === null) return null;
    const trimmed = String(raw).trim();
    if (trimmed === '') return null;
    const num = parseFloat(trimmed);
    return Number.isNaN(num) ? null : num;
}

function parsePositiveIntOrNull(raw) {
    if (raw === undefined || raw === null) return null;
    const trimmed = String(raw).trim();
    if (trimmed === '') return null;
    const num = parseInt(trimmed, 10);
    return (!Number.isNaN(num) && num > 0) ? num : null;
}

function isPureCalendarDateCell(rawDate) {
    if (rawDate === undefined || rawDate === null) return false;
    const trimmed = String(rawDate).trim();
    // Point-in-time timestamped 2-column measurements (e.g. manual_spo2.csv '2026-12-26 17:56:41')
    // include a clock component and must not be mistaken for whole-day aggregates.
    if (/\d:\d{2}/.test(trimmed)) return false;
    return Boolean(extractDateKey(trimmed));
}

function resolveDateValueMode(context = {}) {
    const base = getBaseFilename(context);
    if (base && NON_STEP_DATE_VALUE_FILENAME_RE.test(base)) {
        return null;
    }
    if (/\baggregates_distance\b/i.test(base)) {
        return 'distance';
    }
    if (/\baggregates_calories_earned\b/i.test(base)) {
        return 'calories_earned';
    }
    return 'steps';
}

function isDailyAggregateCsvShape(rows, context = {}) {
    const first = rows[0];
    if (!first || typeof first !== 'object') return false;
    if (!('date' in first) || !('value' in first)) return false;
    if ('Activity type' in first || 'value (°C)' in first || 'value (°F)' in first || 'type' in first || 'property' in first) {
        return false;
    }

    const mode = resolveDateValueMode(context);
    if (!mode) return false;

    const allowFloat = mode === 'distance' || mode === 'calories_earned';
    const checkLimit = Math.min(rows.length, 5);
    let validChecked = 0;
    for (let i = 0; i < checkLimit; i++) {
        const r = rows[i];
        if (!r || (r.date === '' && r.value === '')) continue;
        if (!isPureCalendarDateCell(r.date)) return false;
        const valStr = String(r.value ?? '').trim();
        if (allowFloat) {
            const num = Number(valStr);
            if (valStr === '' || !Number.isFinite(num) || num < 0) return false;
        } else if (!/^\d+$/.test(valStr)) {
            return false;
        }
        validChecked++;
    }
    return validChecked > 0;
}

function isSleepStateCsvShape(rows, context = {}) {
    const first = rows[0];
    if (!first || typeof first !== 'object') return false;
    if (!('start' in first) || !('duration' in first) || !('value' in first)) return false;

    const base = getBaseFilename(context).replace(/\.gz$/, '');
    // Exclude other Withings `raw_*` waveform streams (e.g. raw_bed_snoring.csv, raw_bed_hr.csv)
    if (base.startsWith('raw_') && !/sleep[-_]state/i.test(base)) {
        return false;
    }

    const isKnownFilename = /sleep[-_]state/i.test(base);
    const checkLimit = Math.min(rows.length, 15);
    let validChecked = 0;
    const nonZeroSleepStates = new Set();

    for (let i = 0; i < checkLimit; i++) {
        const r = rows[i];
        if (!r || (!r.start && !r.duration && !r.value)) continue;
        if (Number.isNaN(parseFlexibleTimestamp(r.start))) return false;

        let durs;
        let vals;
        try {
            durs = JSON.parse(r.duration);
            vals = JSON.parse(r.value);
        } catch {
            return false;
        }
        if (!Array.isArray(durs) || !Array.isArray(vals) || durs.length === 0 || durs.length !== vals.length) {
            return false;
        }
        for (let j = 0; j < vals.length; j++) {
            const d = Number(durs[j]);
            const v = Number(vals[j]);
            if (!Number.isFinite(d) || d <= 0) return false;
            if (v !== 0 && v !== 1 && v !== 2 && v !== 3) return false;
            if (v > 0) nonZeroSleepStates.add(v);
        }
        validChecked++;
    }

    if (validChecked === 0) return false;
    return isKnownFilename || nonZeroSleepStates.size >= 1;
}

function scoreSleepRecord(s) {
    let score = 0;
    if (s.average_heart_rate_bpm && s.average_heart_rate_bpm > 0) score += 1_000_000;
    if (s.heart_rate_min_bpm && s.heart_rate_min_bpm > 0) score += 200_000;
    if (s.snoring_seconds && s.snoring_seconds > 0) score += 100_000;
    if (s.extra_json) score += 100_000;
    const stageSeconds = (s.light_seconds || 0) + (s.deep_seconds || 0) + (s.rem_seconds || 0);
    score += stageSeconds > 0 ? stageSeconds : Math.round((s.duration_hours || 0) * 3600);
    return score;
}

function areOverlappingDuplicateSleeps(a, b) {
    if (a.timestamp === b.timestamp) return true;
    if (a.start_timestamp && b.start_timestamp) {
        if (a.start_timestamp === b.start_timestamp) return true;
        if (a.start_timestamp < a.timestamp && b.start_timestamp < b.timestamp) {
            const overlapStart = Math.max(a.start_timestamp, b.start_timestamp);
            const overlapEnd = Math.min(a.timestamp, b.timestamp);
            if (overlapEnd > overlapStart) {
                const overlapMs = overlapEnd - overlapStart;
                const minSpan = Math.min(a.timestamp - a.start_timestamp, b.timestamp - b.start_timestamp);
                if (minSpan > 0 && overlapMs >= 0.5 * minSpan) {
                    return true;
                }
            }
        }
    }
    return false;
}

export class WithingsImporter extends BaseImporter {
    static get source() {
        return 'withings';
    }

    static detect(rows, context = {}) {
        if (!rows || !Array.isArray(rows) || rows.length === 0) return false;
        const first = rows[0];
        if (!first || typeof first !== 'object') return false;

        const isActivity = 'Activity type' in first && 'Data' in first;
        const isBP = 'Systolic' in first && 'Diastolic' in first;
        const isHeight = 'Height (m)' in first;
        const isWeight = 'Weight (kg)' in first || ('Weight (lb)' in first && ('Fat mass (lb)' in first || 'Comments' in first));
        const isSleep = 'light (s)' in first && 'deep (s)' in first;
        const isSleepState = isSleepStateCsvShape(rows, context);
        const isTemp = 'value (°C)' in first || 'value (°F)' in first;
        const isDailyAggregate = isDailyAggregateCsvShape(rows, context);

        return isActivity || isBP || isHeight || isWeight || isSleep || isSleepState || isTemp || isDailyAggregate;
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
            isSleepStateCsvShape(rows, context) ||
            ('value (°C)' in first || 'value (°F)' in first);
        if (isSpecific) return 92;
        const base = getBaseFilename(context);
        if (/\baggregates_(?:steps|distance|calories_earned)\b/i.test(base)) return 88;
        return /step|withings/i.test(base) ? 82 : 35;
    }

    static getTable() {
        return null; // Dynamic table based on row content
    }

    static mapRow(row, context = {}) {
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

                    const hrAverageBpm = parsePositiveIntOrNull(data.hr_average);

                    const tzOffset =
                        resolveOffsetMinutesFromTzid(startTs, row.Timezone) ??
                        extractIsoOffsetMinutes(fromStr) ??
                        extractIsoOffsetMinutes(toStr);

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

        // 2. Daily Step, Distance & Active-Calorie Aggregates (aggregates_steps.csv, aggregates_distance.csv, aggregates_calories_earned.csv)
        if (
            'date' in row &&
            'value' in row &&
            !('Activity type' in row) &&
            !('value (°C)' in row) &&
            !('value (°F)' in row) &&
            !('type' in row) &&
            !('property' in row)
        ) {
            const mode = resolveDateValueMode(context);
            if (!mode || !isPureCalendarDateCell(row.date)) return null;
            const date = extractDateKey(row.date);
            if (!date) return null;

            const valStr = String(row.value ?? '').trim();
            if (mode === 'distance') {
                const dist = parseOptionalFloat(valStr);
                if (dist === null || dist < 0) return null;
                return {
                    table: 'steps',
                    data: {
                        date,
                        count: null,
                        type: 'Daily Aggregate',
                        distance_meters: Math.round(dist * 100) / 100,
                        calories_kcal: null
                    }
                };
            }

            if (mode === 'calories_earned') {
                const kcal = parseOptionalFloat(valStr);
                if (kcal === null || kcal < 0) return null;
                return {
                    table: 'steps',
                    data: {
                        date,
                        count: null,
                        type: 'Daily Aggregate',
                        distance_meters: null,
                        calories_kcal: Math.round(kcal * 100) / 100
                    }
                };
            }

            if (!/^\d+$/.test(valStr)) return null;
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
            const noteRaw = row.Comments ?? row.Notes;
            return {
                table: 'heart',
                data: {
                    timestamp: ts,
                    systolic_mmhg: parsePositiveIntOrNull(row.Systolic),
                    diastolic_mmhg: parsePositiveIntOrNull(row.Diastolic),
                    heart_rate_bpm: parsePositiveIntOrNull(row['Heart rate']),
                    extra_json: buildExtraJson(row, KNOWN_BP_COLUMNS_LOWER, { caseInsensitive: true }),
                    note: noteRaw && String(noteRaw).trim() ? String(noteRaw).trim() : null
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
                    note: row.Comments && String(row.Comments).trim() ? String(row.Comments).trim() : null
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
                    note: row.Comments && String(row.Comments).trim() ? String(row.Comments).trim() : null
                }
            };
        }

        // 6. Sleep (handles both lowercase and capitalized Withings Health Mate column names)
        if ('light (s)' in row && 'deep (s)' in row) {
            const getCol = createCaseInsensitiveGetter(row);
            const light = parseInt(getCol('light (s)') || 0, 10) || 0;
            const deep = parseInt(getCol('deep (s)') || 0, 10) || 0;
            const rem = parseInt(getCol('rem (s)') || 0, 10) || 0;
            const awake = parseInt(getCol('awake (s)') || 0, 10) || 0;
            let totalSeconds = light + deep + rem;

            const fromStr = getCol('from');
            const toStr = getCol('to');
            const startTs = parseFlexibleTimestamp(fromStr);
            const endTs = parseFlexibleTimestamp(toStr);
            if (Number.isNaN(endTs)) return null;

            if (totalSeconds === 0 && !Number.isNaN(startTs)) {
                const intervalSeconds = (endTs - startTs) / 1000;
                if (intervalSeconds > 0) {
                    totalSeconds = Math.round(intervalSeconds) - awake;
                }
            }

            if (totalSeconds > 0) {
                const tzCol = getCol('timezone');
                const tzOffset =
                    resolveOffsetMinutesFromTzid(endTs, tzCol) ??
                    extractIsoOffsetMinutes(toStr) ??
                    extractIsoOffsetMinutes(fromStr);

                const noteRaw = getCol('notes') ?? getCol('comments');
                const note = noteRaw && String(noteRaw).trim() ? String(noteRaw).trim() : null;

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
                        wake_up_seconds: parseInt(getCol('wake up (s)') || 0, 10) || 0,
                        duration_to_sleep_seconds: parseInt(getCol('duration to sleep (s)') || 0, 10) || 0,
                        duration_to_wake_up_seconds: parseInt(getCol('duration to wake up (s)') || 0, 10) || 0,
                        snoring_seconds: parseInt(getCol('snoring (s)') || 0, 10) || 0,
                        snoring_episodes: parseInt(getCol('snoring episodes') || 0, 10) || 0,
                        average_heart_rate_bpm: parsePositiveIntOrNull(getCol('average heart rate')),
                        heart_rate_min_bpm: parsePositiveIntOrNull(getCol('heart rate (min)')),
                        heart_rate_max_bpm: parsePositiveIntOrNull(getCol('heart rate (max)')),
                        tz_offset_minutes: tzOffset,
                        extra_json: buildExtraJson(row, KNOWN_SLEEP_COLUMNS_LOWER, { caseInsensitive: true }),
                        note
                    }
                };
            }
            return null;
        }

        // 7. Sleep Stage Hypnogram Streams (raw_bed_sleep-state.csv, raw_tracker_sleep-state.csv)
        if ('start' in row && 'duration' in row && 'value' in row && !('Activity type' in row) && !('light (s)' in row)) {
            const base = getBaseFilename(context).replace(/\.gz$/, '');
            if (base.startsWith('raw_') && !/sleep[-_]state/i.test(base)) return null;

            const startTs = parseFlexibleTimestamp(row.start);
            if (Number.isNaN(startTs)) return null;

            let durations;
            let values;
            try {
                durations = JSON.parse(row.duration);
                values = JSON.parse(row.value);
            } catch {
                return null;
            }
            if (!Array.isArray(durations) || !Array.isArray(values) || durations.length === 0 || durations.length !== values.length) {
                return null;
            }
            for (let i = 0; i < values.length; i++) {
                const d = Number(durations[i]);
                const v = Number(values[i]);
                if (!Number.isFinite(d) || d <= 0 || (v !== 0 && v !== 1 && v !== 2 && v !== 3)) {
                    return null;
                }
            }

            return {
                table: '_sleep_stage_chunks',
                data: {
                    start_sec: Math.round(startTs / 1000),
                    durations,
                    values
                }
            };
        }

        // 8. Body Temperature (°C or °F)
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

    /**
     * Deduplicates simultaneous multi-device sleep recordings (e.g. Withings Sleep Analyzer
     * bed mat + Withings watch ending at the same `to` or starting at the same `from`) and
     * partial early sync fragments, keeping the richer/complete record while preserving notes.
     */
    static postProcess(itemsByTable) {
        if (Array.isArray(itemsByTable._sleep_stage_chunks) && itemsByTable._sleep_stage_chunks.length > 0) {
            const epochMap = new Map();
            for (const chunk of itemsByTable._sleep_stage_chunks) {
                let cursorSec = chunk.start_sec;
                const durs = chunk.durations;
                const vals = chunk.values;
                for (let i = 0; i < vals.length; i++) {
                    const d = Math.round(Number(durs[i]));
                    const v = Number(vals[i]);
                    if (d > 0 && (v === 0 || v === 1 || v === 2 || v === 3)) {
                        epochMap.set(cursorSec, [d, v]);
                        cursorSec += d;
                    }
                }
            }
            delete itemsByTable._sleep_stage_chunks;

            const sortedStarts = Array.from(epochMap.keys()).sort((a, b) => a - b);
            const runs = [];
            for (let i = 0; i < sortedStarts.length; i++) {
                const st = sortedStarts[i];
                const [dur, val] = epochMap.get(st);
                const prev = runs.length > 0 ? runs[runs.length - 1] : null;
                if (prev && prev[2] === val && Math.abs((prev[0] + prev[1]) - st) <= 5) {
                    prev[1] = Math.max(prev[1], (st + dur) - prev[0]);
                } else {
                    runs.push([st, dur, val]);
                }
            }

            if (runs.length > 0) {
                itemsByTable._sleep_stage_runs = [{ runs }];
            }
        }

        const sleeps = itemsByTable.sleep;
        if (!Array.isArray(sleeps) || sleeps.length <= 1) {
            return itemsByTable;
        }

        const sorted = [...sleeps].sort((a, b) => {
            const sa = a.start_timestamp ?? a.timestamp;
            const sb = b.start_timestamp ?? b.timestamp;
            return sa - sb || a.timestamp - b.timestamp;
        });

        const deduped = [];
        for (const candidate of sorted) {
            let mergedIdx = -1;
            const candStart = candidate.start_timestamp ?? candidate.timestamp;
            for (let i = deduped.length - 1; i >= 0; i--) {
                const existing = deduped[i];
                if (existing.timestamp < candStart && existing.timestamp !== candidate.timestamp) {
                    // Wait: earlier item could still have a longer span if prior items weren't monotonic by end,
                    // so scan back at most a few items once end < candStart.
                    if (deduped.length - i > 8) break;
                    continue;
                }
                if (areOverlappingDuplicateSleeps(existing, candidate)) {
                    mergedIdx = i;
                    break;
                }
            }

            if (mergedIdx === -1) {
                deduped.push(candidate);
            } else {
                const existing = deduped[mergedIdx];
                if (scoreSleepRecord(candidate) > scoreSleepRecord(existing)) {
                    if (!candidate.note && existing.note) {
                        candidate.note = existing.note;
                    }
                    deduped[mergedIdx] = candidate;
                } else if (!existing.note && candidate.note) {
                    existing.note = candidate.note;
                }
            }
        }

        itemsByTable.sleep = deduped;
        return itemsByTable;
    }
}
