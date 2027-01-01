import { BaseImporter } from '../base-importer.js';
import { extractDateKey, formatLocalDate, localNoonTs } from '../../utils/day-range.js';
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

const NON_DAILY_AGGREGATE_FILENAME_RE = /(?:spo2|pwv|quality|apnea|hrv|vascular|^(?:other|note|user_survey|signal)\.csv$)/i;

const WEAR_POSITIONS = {
    '0': 'right_wrist',
    '1': 'left_wrist',
    '2': 'right_arm',
    '3': 'left_arm'
};

function getBaseFilename(context = {}) {
    const raw = String(context?.filename || '').replace(/\\/g, '/');
    return (raw.split('/').pop() || '').toLowerCase().replace(/\.gz$/, '');
}

function roundTo(val, digits = 2) {
    const factor = 10 ** digits;
    return Math.round(val * factor) / factor;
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
    const trimmed = String(raw).trim().replace(/[\s\u00A0\u202F,]/g, '');
    if (trimmed === '') return null;
    const num = Number(trimmed);
    return Number.isFinite(num) ? num : null;
}

function parsePositiveIntOrNull(raw) {
    const num = parseOptionalFloat(raw);
    if (num === null) return null;
    const rounded = Math.round(num);
    return rounded > 0 ? rounded : null;
}

function isPureCalendarDateCell(rawDate) {
    if (rawDate === undefined || rawDate === null) return false;
    const trimmed = String(rawDate).trim();
    if (/\d:\d{2}/.test(trimmed)) return false;
    return Boolean(extractDateKey(trimmed));
}

function resolveDailyAggregateMode(context = {}) {
    const base = getBaseFilename(context);
    if (base && NON_DAILY_AGGREGATE_FILENAME_RE.test(base)) {
        return null;
    }
    if (/\baggregates_distance\b/i.test(base)) return 'distance';
    if (/\baggregates_calories_earned\b/i.test(base)) return 'calories_earned';
    if (/\baggregates_calories_passive\b/i.test(base)) return 'calories_passive';
    if (/\baggregates_elevation\b/i.test(base)) return 'elevation';
    return 'steps';
}

function resolvePointDateValueMode(rows, context = {}) {
    const base = getBaseFilename(context);
    if (/\bpwv\b/i.test(base)) return 'pwv';
    if (/\bmanual_spo2\b/i.test(base)) return 'manual_spo2';
    return null;
}

function isPointDateValueCsvShape(rows, context = {}) {
    const mode = resolvePointDateValueMode(rows, context);
    if (!mode) return false;
    const first = rows[0];
    if (!first || typeof first !== 'object' || !('date' in first) || !('value' in first)) return false;
    const checkLimit = Math.min(rows.length, 5);
    let validChecked = 0;
    for (let i = 0; i < checkLimit; i++) {
        const r = rows[i];
        if (!r || (r.date === '' && r.value === '')) continue;
        if (Number.isNaN(parseFlexibleTimestamp(r.date))) return false;
        const num = parseOptionalFloat(r.value);
        if (num === null) return false;
        validChecked++;
    }
    return validChecked > 0;
}

function isDailyAggregateCsvShape(rows, context = {}) {
    const first = rows[0];
    if (!first || typeof first !== 'object') return false;
    if (!('date' in first) || !('value' in first)) return false;
    if ('Activity type' in first || 'value (°C)' in first || 'value (°F)' in first || 'type' in first || 'property' in first) {
        return false;
    }

    const mode = resolveDailyAggregateMode(context);
    if (!mode) return false;

    const allowFloat = mode !== 'steps';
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

function isSignalCsvShape(rows) {
    const first = rows[0];
    if (!first || typeof first !== 'object') return false;
    return 'date' in first && 'type' in first && 'frequency' in first && 'signal' in first &&
        ('wearposition' in first || 'doctor_assessment' in first);
}

function isOtherCsvShape(rows) {
    const first = rows[0];
    if (!first || typeof first !== 'object') return false;
    return 'type' in first && 'date' in first && 'value' in first && 'unit' in first;
}

function isTempNoteCsvShape(rows) {
    const first = rows[0];
    if (!first || typeof first !== 'object') return false;
    return 'date' in first && 'medicines' in first && 'symptoms' in first && 'texts' in first;
}

function resolveRawStreamKind(context = {}) {
    const base = getBaseFilename(context);
    if (!base) return null;
    if (/^raw_(?:bed|tracker)_sleep[-_]state\.csv$/i.test(base) || (!base.startsWith('raw_') && /sleep[-_]state/i.test(base))) {
        return 'sleep_state';
    }
    if (/^raw_(?:heart_rate_variability|bed)_hr rms sd\.csv$/i.test(base)) return 'hrv_rmssd';
    if (/^raw_(?:heart_rate_variability|bed)_hr sd nn\.csv$/i.test(base)) return 'hrv_sdnn';
    if (/^raw_hr_hr\.csv$/i.test(base)) return 'continuous_hr';
    if (/^raw_(?:bed_respiratory-rate|import_respiratory rate)\.csv$/i.test(base)) return 'respiratory_rate';
    if (/^raw_(?:bed|apnea)_apnea hypopnea index\.csv$/i.test(base)) return 'ahi';
    if (/^raw_spo2_auto_spo2\.csv$/i.test(base)) return 'auto_spo2';
    if (/^raw_bed_hr\.csv$/i.test(base)) return 'bed_hr';
    if (/^raw_bed_snoring\.csv$/i.test(base)) return 'bed_snoring';
    if (/^raw_core_body_temperature_core body temperature\.csv$/i.test(base)) return 'core_temp';
    if (/^raw_hr_skin temperature\.csv$/i.test(base)) return 'skin_temp';
    return null;
}

function isSleepStateCsvShape(rows, context = {}) {
    const first = rows[0];
    if (!first || typeof first !== 'object') return false;
    if (!('start' in first) || !('duration' in first) || !('value' in first)) return false;

    const base = getBaseFilename(context);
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

function isSupportedRawStreamCsvShape(rows, context = {}) {
    const first = rows[0];
    if (!first || typeof first !== 'object') return false;
    if (!('start' in first) || !('duration' in first) || !('value' in first)) return false;
    const kind = resolveRawStreamKind(context);
    if (!kind) {
        return isSleepStateCsvShape(rows, context);
    }
    if (kind === 'sleep_state') {
        return isSleepStateCsvShape(rows, context);
    }

    const checkLimit = Math.min(rows.length, 5);
    let validChecked = 0;
    for (let i = 0; i < checkLimit; i++) {
        const r = rows[i];
        if (!r || (!r.start && !r.duration && !r.value)) continue;
        if (Number.isNaN(parseFlexibleTimestamp(r.start))) return false;
        try {
            const durs = JSON.parse(r.duration);
            const vals = JSON.parse(r.value);
            if (!Array.isArray(durs) || !Array.isArray(vals) || durs.length !== vals.length) return false;
        } catch {
            return false;
        }
        validChecked++;
    }
    return validChecked > 0;
}

function decodeAfibResultCode(code) {
    const n = Math.round(Number(code));
    if (!Number.isFinite(n)) return null;
    if (n === 0) return 'Sinus Rhythm';
    if (n === 1 || n === 6) return 'Atrial Fibrillation';
    if (n === 2) return 'High Heart Rate';
    if (n === 5) return 'Low Heart Rate';
    return 'Inconclusive';
}

function normalizeSegmentPositionKey(pos) {
    const p = String(pos || '').trim().toLowerCase();
    if (p === 'torso') return 'torso';
    if (p === 'left arm') return 'left_arm';
    if (p === 'right arm') return 'right_arm';
    if (p === 'left leg') return 'left_leg';
    if (p === 'right leg') return 'right_leg';
    return null;
}

function computeWeightedPercentile(pairs, quantile = 0.1) {
    if (!pairs || pairs.length === 0) return null;
    pairs.sort((a, b) => a[0] - b[0]);
    let totalWeight = 0;
    for (const [, w] of pairs) totalWeight += w;
    if (totalWeight <= 0) return pairs[0][0];
    const target = totalWeight * quantile;
    let acc = 0;
    for (const [val, w] of pairs) {
        acc += w;
        if (acc >= target) return val;
    }
    return pairs[pairs.length - 1][0];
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

    static isBenignEmptyStream(context = {}) {
        const base = getBaseFilename(context);
        return Boolean(
            base === 'note.csv' ||
            base === 'signal.csv' ||
            base === 'other.csv' ||
            /^aggregates_(?:steps|distance|calories_earned|calories_passive|elevation)\.csv$/i.test(base) ||
            resolveRawStreamKind(context)
        );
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
        const isRawStream = isSupportedRawStreamCsvShape(rows, context);
        const isTemp = 'value (°C)' in first || 'value (°F)' in first;
        const isSignal = isSignalCsvShape(rows);
        const isOther = isOtherCsvShape(rows);
        const isTempNote = isTempNoteCsvShape(rows);
        const isPointDateValue = isPointDateValueCsvShape(rows, context);
        const isDailyAggregate = isDailyAggregateCsvShape(rows, context);

        return isActivity || isBP || isHeight || isWeight || isSleep || isRawStream ||
            isTemp || isSignal || isOther || isTempNote || isPointDateValue || isDailyAggregate;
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
            isSignalCsvShape(rows) ||
            isOtherCsvShape(rows) ||
            isTempNoteCsvShape(rows) ||
            isSupportedRawStreamCsvShape(rows, context) ||
            ('value (°C)' in first || 'value (°F)' in first);
        if (isSpecific) return 94;
        const base = getBaseFilename(context);
        if (/\b(?:aggregates_(?:steps|distance|calories_earned|calories_passive|elevation)|pwv|manual_spo2)\b/i.test(base)) {
            return 88;
        }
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
                        ? roundTo(Number(gps.distance), 2)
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

        // 2. ECG Recordings & Clinical Assessments (`signal.csv` — ignoring raw 500 Hz voltage arrays & ADC pressure)
        if ('frequency' in row && 'signal' in row && 'type' in row && 'date' in row) {
            const sigType = String(row.type || '').trim();
            if (!/electrocardiogram|\becg\b/i.test(sigType)) {
                return null;
            }
            const ts = parseFlexibleTimestamp(row.date);
            if (Number.isNaN(ts)) return null;

            const extra = {};
            const leadsMatch = /\[(.*)\]/.exec(sigType);
            const ecgLeads = leadsMatch
                ? leadsMatch[1].replace(/[[\]]/g, '').trim()
                : sigType;
            const freq = parseOptionalFloat(row.frequency);
            const ecgFrequencyHz = freq !== null && freq > 0 ? freq : null;
            const dur = parseOptionalFloat(row.duration);
            const ecgDurationSeconds = dur !== null && dur > 0 ? dur : null;
            const wearPos = String(row.wearposition ?? '').trim();
            const ecgWearPosition = WEAR_POSITIONS[wearPos] || (wearPos || null);
            const checkupDate = String(row.checkup_date ?? '').trim();
            if (checkupDate) extra.checkup_date = checkupDate;

            const assessment = String(row.doctor_assessment ?? '').trim();
            let ecgAfibResult = 'Recorded';
            if (assessment) {
                if (/atrial fibrillation|\bafib\b/i.test(assessment) && !/no sign|no atrial|without atrial/i.test(assessment)) {
                    ecgAfibResult = 'Atrial Fibrillation';
                } else if (/sinus rhythm|normal/i.test(assessment)) {
                    ecgAfibResult = 'Sinus Rhythm';
                }
            }

            return {
                table: 'heart',
                data: {
                    timestamp: ts,
                    ecg_afib_result: ecgAfibResult,
                    ecg_leads: ecgLeads || null,
                    ecg_frequency_hz: ecgFrequencyHz,
                    ecg_duration_seconds: ecgDurationSeconds,
                    ecg_wear_position: ecgWearPosition,
                    extra_json: Object.keys(extra).length > 0 ? JSON.stringify(extra) : null,
                    note: assessment || null
                }
            };
        }

        // 3. Body Scan Composition, ECG Intervals, Vascular Age & VO2 Max (`other.csv`)
        if ('type' in row && 'date' in row && 'value' in row && 'unit' in row && !('signal' in row)) {
            const metricType = String(row.type || '').trim();
            if (!metricType) return null;

            // Skip raw multi-frequency BIA impedance/phase & ambient scale calibration rows (Group 4)
            if (
                metricType.startsWith('Impedence') ||
                metricType.startsWith('Phase') ||
                metricType === 'BIA Error' ||
                metricType === 'Temperature' ||
                metricType === 'skin temperature' ||
                metricType === 'SPO2 Quality score' ||
                metricType === 'PWV Reached count' ||
                metricType === 'VA Reached count' ||
                metricType === 'Activity class'
            ) {
                return null;
            }

            const ts = parseFlexibleTimestamp(row.date);
            if (Number.isNaN(ts)) return null;
            const num = parseOptionalFloat(row.value);
            if (num === null) return null;

            // 3a. Body Scan Composition & Metabolic metrics -> coalesced per timestamp into `weight`
            if (metricType === 'Visceral Fat') {
                return { table: '_other_weight', data: { timestamp: ts, visceral_fat_index: roundTo(num, 2) } };
            }
            if (metricType === 'Basal Metabolic Rate (BMR)') {
                return { table: '_other_weight', data: { timestamp: ts, bmr_kcal: Math.round(num) } };
            }
            if (metricType === 'Metabolic Age') {
                return { table: '_other_weight', data: { timestamp: ts, metabolic_age_years: roundTo(num, 1) } };
            }
            if (metricType === 'FAT_FREE_MASS') {
                return { table: '_other_weight', data: { timestamp: ts, fat_free_mass_kg: roundTo(num, 2) } };
            }
            if (metricType === 'Extracellular Water') {
                return { table: '_other_weight', data: { timestamp: ts, extracellular_water_kg: roundTo(num, 2) } };
            }
            if (metricType === 'Intracellular Water') {
                return { table: '_other_weight', data: { timestamp: ts, intracellular_water_kg: roundTo(num, 2) } };
            }
            if (metricType === 'Max Nerve Response Score (NRS) feet') {
                return { table: '_other_weight', data: { timestamp: ts, nerve_health_score: roundTo(num, 1), extra: { nrs_feet: roundTo(num, 1) } } };
            }
            if (metricType === 'Electrodermal activity feet') {
                return { table: '_other_weight', data: { timestamp: ts, fallback_nerve_score: roundTo(num, 1), extra: { eda_feet: roundTo(num, 1) } } };
            }
            if (metricType === 'Electrodermal activity left foot') {
                return { table: '_other_weight', data: { timestamp: ts, extra: { eda_left_foot: roundTo(num, 1) } } };
            }
            if (metricType === 'Electrodermal activity right foot') {
                return { table: '_other_weight', data: { timestamp: ts, extra: { eda_right_foot: roundTo(num, 1) } } };
            }
            if (
                metricType === 'Fat Free Mass for segments' ||
                metricType === 'Fat Mass for segments in mass unit' ||
                metricType === 'Muscle Mass for segments'
            ) {
                const segKey = normalizeSegmentPositionKey(row.position);
                if (!segKey) return null;
                const fieldKey = metricType === 'Fat Free Mass for segments'
                    ? 'fat_free_kg'
                    : (metricType === 'Fat Mass for segments in mass unit' ? 'fat_kg' : 'muscle_kg');
                return {
                    table: '_other_weight',
                    data: { timestamp: ts, segment: { key: segKey, field: fieldKey, value: roundTo(num, 2) } }
                };
            }

            // 3b. Cardiovascular & ECG Interval metrics -> coalesced per timestamp into `heart`
            if (metricType === 'Vascular age') {
                return { table: '_other_heart', data: { timestamp: ts, vascular_age_years: roundTo(num, 1) } };
            }
            if (metricType === 'HR ECG' && num > 0) {
                return { table: '_other_heart', data: { timestamp: ts, heart_rate_bpm: Math.round(num) } };
            }
            if (metricType === 'Atrial fibrillation result' || metricType === 'Checked Atrial fibrillation') {
                const label = decodeAfibResultCode(num);
                return {
                    table: '_other_heart',
                    data: {
                        timestamp: ts,
                        ecg_afib_result: label,
                        ecg_afib_code: Math.round(num)
                    }
                };
            }
            if (metricType === 'QRS interval duration' && num > 0) {
                return { table: '_other_heart', data: { timestamp: ts, ecg_qrs_ms: roundTo(num, 1) } };
            }
            if (metricType === 'PR interval duration' && num > 0) {
                return { table: '_other_heart', data: { timestamp: ts, ecg_pr_ms: roundTo(num, 1) } };
            }
            if (metricType === 'QT interval duration' && num > 0) {
                return { table: '_other_heart', data: { timestamp: ts, ecg_qt_ms: roundTo(num, 1) } };
            }
            if (metricType === 'Corrected QT interval duration' && num > 0) {
                return { table: '_other_heart', data: { timestamp: ts, ecg_qtc_ms: roundTo(num, 1) } };
            }

            // 3c. Fitness metrics (`VO2MAX`, `Training load`, `Training Duration`) -> attached to `activities`
            if (metricType === 'VO2MAX' && num > 0) {
                return { table: '_activity_enrichments', data: { timestamp: ts, vo2_max: roundTo(num, 1) } };
            }
            if (metricType === 'Training load' && num >= 0) {
                return { table: '_activity_enrichments', data: { timestamp: ts, training_load: roundTo(num, 1) } };
            }
            if (metricType === 'Training Duration' && num > 0) {
                return { table: '_activity_enrichments', data: { timestamp: ts, training_duration_s: Math.round(num) } };
            }

            return null;
        }

        // 4. Body Temperature Notes (`note.csv`)
        if ('date' in row && 'medicines' in row && 'symptoms' in row && 'texts' in row) {
            const ts = parseFlexibleTimestamp(row.date);
            if (Number.isNaN(ts)) return null;
            const texts = String(row.texts ?? '').trim();
            const symptoms = String(row.symptoms ?? '').trim();
            const medicines = String(row.medicines ?? '').trim();
            const parts = [
                texts,
                symptoms ? `Symptoms: ${symptoms}` : '',
                medicines ? `Medicines: ${medicines}` : ''
            ].filter(Boolean);
            if (parts.length === 0) return null;
            const extra = {};
            if (symptoms) extra.symptoms = symptoms;
            if (medicines) extra.medicines = medicines;
            return {
                table: 'body_temperature',
                data: {
                    timestamp: ts,
                    temperature_c: null,
                    extra_json: Object.keys(extra).length > 0 ? JSON.stringify(extra) : null,
                    note: parts.join(' · ')
                }
            };
        }

        // 5. Point-in-time `date,value` CSVs (`pwv.csv`, `manual_spo2.csv`) and Daily Aggregates (`aggregates_*.csv`)
        if (
            'date' in row &&
            'value' in row &&
            !('Activity type' in row) &&
            !('value (°C)' in row) &&
            !('value (°F)' in row) &&
            !('type' in row) &&
            !('property' in row)
        ) {
            const pointMode = resolvePointDateValueMode([row], context);
            if (pointMode === 'pwv') {
                const ts = parseFlexibleTimestamp(row.date);
                const pwv = parseOptionalFloat(row.value);
                if (Number.isNaN(ts) || pwv === null || pwv <= 0 || pwv > 40) return null;
                return {
                    table: 'heart',
                    data: {
                        timestamp: ts,
                        pwv_meters_per_second: roundTo(pwv, 2)
                    }
                };
            }
            if (pointMode === 'manual_spo2') {
                const ts = parseFlexibleTimestamp(row.date);
                const spo2 = parseOptionalFloat(row.value);
                if (Number.isNaN(ts) || spo2 === null || spo2 < 50 || spo2 > 100) return null;
                return {
                    table: 'heart',
                    data: {
                        timestamp: ts,
                        spo2_percent: roundTo(spo2, 1)
                    }
                };
            }

            const mode = resolveDailyAggregateMode(context);
            if (!mode || !isPureCalendarDateCell(row.date)) return null;
            const date = extractDateKey(row.date);
            if (!date) return null;

            const valStr = String(row.value ?? '').trim();
            if (mode === 'distance') {
                const dist = parseOptionalFloat(valStr);
                if (dist === null || dist <= 0) return null;
                return {
                    table: 'steps',
                    data: {
                        date,
                        count: null,
                        type: 'Daily Aggregate',
                        distance_meters: roundTo(dist, 2),
                        calories_kcal: null
                    }
                };
            }
            if (mode === 'calories_earned') {
                const kcal = parseOptionalFloat(valStr);
                if (kcal === null || kcal <= 0) return null;
                return {
                    table: 'steps',
                    data: {
                        date,
                        count: null,
                        type: 'Daily Aggregate',
                        distance_meters: null,
                        calories_kcal: roundTo(kcal, 2)
                    }
                };
            }
            if (mode === 'calories_passive') {
                const kcal = parseOptionalFloat(valStr);
                if (kcal === null || kcal <= 0) return null;
                return {
                    table: 'steps',
                    data: {
                        date,
                        count: null,
                        type: 'Daily Aggregate',
                        passive_calories_kcal: roundTo(kcal, 2)
                    }
                };
            }
            if (mode === 'elevation') {
                const elev = parseOptionalFloat(valStr);
                if (elev === null || elev <= 0) return null;
                return {
                    table: 'steps',
                    data: {
                        date,
                        count: null,
                        type: 'Daily Aggregate',
                        elevation_meters: roundTo(elev, 2)
                    }
                };
            }

            if (!/^\d+$/.test(valStr)) return null;
            const parsedCount = parseInt(valStr, 10);
            const count = parsedCount > 0 ? parsedCount : null;
            const rawDist = parseOptionalFloat(row.distance);
            const rawCalories = parseOptionalFloat(row.calories);
            const distanceMeters = rawDist !== null && rawDist > 0 ? rawDist : null;
            const caloriesKcal = rawCalories !== null && rawCalories > 0 ? rawCalories : null;
            if (count === null && distanceMeters === null && caloriesKcal === null) {
                return null;
            }

            return {
                table: 'steps',
                data: {
                    date,
                    count,
                    type: 'Daily Aggregate',
                    distance_meters: distanceMeters,
                    calories_kcal: caloriesKcal
                }
            };
        }

        // 6. Blood Pressure & Heart Rate (`bp.csv`)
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

        // 7. Height (`height.csv`)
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

        // 8. Weight (`weight.csv`, kg or lb)
        if (('Weight (kg)' in row && row['Weight (kg)']) || ('Weight (lb)' in row && row['Weight (lb)'])) {
            const ts = parseFlexibleTimestamp(row.Date ?? row.date);
            if (Number.isNaN(ts)) return null;
            const isLb = !('Weight (kg)' in row && row['Weight (kg)']) && ('Weight (lb)' in row);
            const scale = (val) => val === null ? null : roundTo(val * LB_TO_KG, 2);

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

        // 9. Sleep (`sleep.csv`)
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

        // 10. High-Frequency Raw Physiology & Sleep Streams (`start,duration,value` JSON-array CSVs)
        if ('start' in row && 'duration' in row && 'value' in row && !('Activity type' in row) && !('light (s)' in row)) {
            const rawKind = resolveRawStreamKind(context);
            if (!rawKind) return null;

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

            if (rawKind === 'sleep_state') {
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

            return {
                table: '_raw_physiology_chunks',
                data: {
                    kind: rawKind,
                    start_sec: Math.round(startTs / 1000),
                    durations,
                    values
                }
            };
        }

        // 11. Body Temperature (`body_temperature.csv`, °C or °F)
        if (('value (°C)' in row && row['value (°C)']) || ('value (°F)' in row && row['value (°F)'])) {
            const ts = parseFlexibleTimestamp(row.date ?? row.Date);
            if (Number.isNaN(ts)) return null;
            let tempC = parseOptionalFloat(row['value (°C)']);
            if (tempC === null && 'value (°F)' in row) {
                const tempF = parseOptionalFloat(row['value (°F)']);
                if (tempF !== null) {
                    tempC = roundTo((tempF - 32) * 5 / 9, 2);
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
     * Consolidates per-timestamp `other.csv` body/heart rows, summarizes multi-year raw
     * physiology streams into clean daily & per-night metrics, and deduplicates multi-device
     * sleep sessions.
     */
    static postProcess(itemsByTable) {
        // 1. Coalesce `other.csv` Body Scan metrics per timestamp into `weight`
        if (Array.isArray(itemsByTable._other_weight) && itemsByTable._other_weight.length > 0) {
            const byTs = new Map();
            for (const item of itemsByTable._other_weight) {
                let rec = byTs.get(item.timestamp);
                if (!rec) {
                    rec = {
                        timestamp: item.timestamp,
                        weight_kg: null,
                        extraObj: {},
                        segments: {},
                        fallbackNerve: null
                    };
                    byTs.set(item.timestamp, rec);
                }
                for (const col of [
                    'visceral_fat_index', 'bmr_kcal', 'metabolic_age_years',
                    'fat_free_mass_kg', 'extracellular_water_kg', 'intracellular_water_kg',
                    'nerve_health_score'
                ]) {
                    if (item[col] !== undefined && item[col] !== null) {
                        rec[col] = item[col];
                    }
                }
                if (item.fallback_nerve_score !== undefined) {
                    rec.fallbackNerve = item.fallback_nerve_score;
                }
                if (item.extra) {
                    Object.assign(rec.extraObj, item.extra);
                }
                if (item.segment) {
                    const { key, field, value } = item.segment;
                    if (!rec.segments[key]) rec.segments[key] = {};
                    rec.segments[key][field] = value;
                }
            }
            delete itemsByTable._other_weight;

            if (!itemsByTable.weight) itemsByTable.weight = [];
            for (const rec of byTs.values()) {
                if (rec.nerve_health_score === undefined && rec.fallbackNerve !== null) {
                    rec.nerve_health_score = rec.fallbackNerve;
                }
                const extraObj = { ...rec.extraObj };
                if (Object.keys(rec.segments).length > 0) {
                    extraObj.segments = rec.segments;
                }
                delete rec.extraObj;
                delete rec.segments;
                delete rec.fallbackNerve;
                rec.extra_json = Object.keys(extraObj).length > 0 ? JSON.stringify(extraObj) : null;
                rec.source = 'withings';
                itemsByTable.weight.push(rec);
            }
        }

        // 2. Coalesce `other.csv` Cardiovascular & ECG interval metrics per timestamp into `heart`
        if (Array.isArray(itemsByTable._other_heart) && itemsByTable._other_heart.length > 0) {
            const byTs = new Map();
            for (const item of itemsByTable._other_heart) {
                let rec = byTs.get(item.timestamp);
                if (!rec) {
                    rec = { timestamp: item.timestamp, extraObj: {} };
                    byTs.set(item.timestamp, rec);
                }
                for (const col of [
                    'vascular_age_years', 'heart_rate_bpm', 'ecg_afib_result', 'ecg_afib_code',
                    'ecg_pr_ms', 'ecg_qrs_ms', 'ecg_qt_ms', 'ecg_qtc_ms'
                ]) {
                    if (item[col] !== undefined && item[col] !== null) {
                        rec[col] = item[col];
                    }
                }
                if (item.extra) {
                    Object.assign(rec.extraObj, item.extra);
                }
            }
            delete itemsByTable._other_heart;

            if (!itemsByTable.heart) itemsByTable.heart = [];
            for (const rec of byTs.values()) {
                const extraObj = rec.extraObj;
                delete rec.extraObj;
                rec.extra_json = Object.keys(extraObj).length > 0 ? JSON.stringify(extraObj) : null;
                rec.source = 'withings';
                itemsByTable.heart.push(rec);
            }
        }

        // 3. Coalesce `_activity_enrichments` (`VO2MAX`, `Training load`) per timestamp
        if (Array.isArray(itemsByTable._activity_enrichments) && itemsByTable._activity_enrichments.length > 0) {
            const byTs = new Map();
            for (const item of itemsByTable._activity_enrichments) {
                let rec = byTs.get(item.timestamp);
                if (!rec) {
                    rec = { timestamp: item.timestamp };
                    byTs.set(item.timestamp, rec);
                }
                if (item.vo2_max !== undefined) rec.vo2_max = item.vo2_max;
                if (item.training_load !== undefined) rec.training_load = item.training_load;
                if (item.training_duration_s !== undefined) rec.training_duration_s = item.training_duration_s;
            }
            itemsByTable._activity_enrichments = Array.from(byTs.values()).sort((a, b) => a.timestamp - b.timestamp);
        }

        // 4. Process raw physiology streams into daily summaries + per-night sleep overlays
        if (Array.isArray(itemsByTable._raw_physiology_chunks) && itemsByTable._raw_physiology_chunks.length > 0) {
            const dailyHeart = new Map(); // dayKey -> { hrSum, hrWeight, hrMin, hrMax, hrPairs, rmssdSum, rmssdW, sdnnSum, sdnnW, spo2Sum, spo2W, spo2Min }
            const dailyTemp = new Map();  // `${dayKey}|${sensor}` -> { dayKey, sensor, sum, weight, min, max }
            const sleepStreamsByKind = new Map(); // kind -> Map<epochSec, [durSec, val]>

            const getDailyHeartBucket = (dayKey) => {
                let b = dailyHeart.get(dayKey);
                if (!b) {
                    b = {
                        hrSum: 0, hrWeight: 0, hrMin: Infinity, hrMax: -Infinity, hrPairs: [],
                        rmssdSum: 0, rmssdW: 0,
                        sdnnSum: 0, sdnnW: 0,
                        spo2Sum: 0, spo2W: 0, spo2Min: Infinity
                    };
                    dailyHeart.set(dayKey, b);
                }
                return b;
            };

            const recordSleepEpoch = (kind, sec, dur, val) => {
                let m = sleepStreamsByKind.get(kind);
                if (!m) {
                    m = new Map();
                    sleepStreamsByKind.set(kind, m);
                }
                m.set(sec, [dur, val]);
            };

            for (const chunk of itemsByTable._raw_physiology_chunks) {
                const { kind, durations, values } = chunk;
                let cursorSec = chunk.start_sec;

                for (let i = 0; i < values.length; i++) {
                    const dur = Math.max(1, Math.round(Number(durations[i]) || 0));
                    const val = Number(values[i]);
                    const sampleSec = cursorSec;
                    cursorSec += dur;
                    if (!Number.isFinite(val)) continue;

                    if (kind === 'continuous_hr') {
                        if (val >= 30 && val <= 240) {
                            const dayKey = formatLocalDate(sampleSec * 1000);
                            if (dayKey) {
                                const b = getDailyHeartBucket(dayKey);
                                b.hrSum += val * dur;
                                b.hrWeight += dur;
                                if (val < b.hrMin) b.hrMin = val;
                                if (val > b.hrMax) b.hrMax = val;
                                b.hrPairs.push([val, dur]);
                            }
                        }
                    } else if (kind === 'hrv_rmssd') {
                        if (val > 0 && val <= 400) {
                            const dayKey = formatLocalDate(sampleSec * 1000);
                            if (dayKey) {
                                const b = getDailyHeartBucket(dayKey);
                                b.rmssdSum += val * dur;
                                b.rmssdW += dur;
                            }
                            recordSleepEpoch('hrv_rmssd', sampleSec, dur, val);
                        }
                    } else if (kind === 'hrv_sdnn') {
                        if (val > 0 && val <= 600) {
                            const dayKey = formatLocalDate(sampleSec * 1000);
                            if (dayKey) {
                                const b = getDailyHeartBucket(dayKey);
                                b.sdnnSum += val * dur;
                                b.sdnnW += dur;
                            }
                        }
                    } else if (kind === 'auto_spo2') {
                        if (val >= 60 && val <= 100) {
                            const dayKey = formatLocalDate(sampleSec * 1000);
                            if (dayKey) {
                                const b = getDailyHeartBucket(dayKey);
                                b.spo2Sum += val * dur;
                                b.spo2W += dur;
                                if (val < b.spo2Min) b.spo2Min = val;
                            }
                            recordSleepEpoch('spo2', sampleSec, dur, val);
                        }
                    } else if (kind === 'respiratory_rate') {
                        if (val >= 5 && val <= 50) {
                            recordSleepEpoch('respiratory_rate', sampleSec, dur, val);
                        }
                    } else if (kind === 'ahi') {
                        if (val >= 0 && val <= 200) {
                            recordSleepEpoch('ahi', sampleSec, dur, val);
                        }
                    } else if (kind === 'bed_hr') {
                        if (val >= 30 && val <= 220) {
                            recordSleepEpoch('bed_hr', sampleSec, dur, val);
                        }
                    } else if (kind === 'bed_snoring') {
                        if (val > 0) {
                            recordSleepEpoch('bed_snoring', sampleSec, dur, val);
                        }
                    } else if (kind === 'core_temp' || kind === 'skin_temp') {
                        if (val >= 25 && val <= 44) {
                            const dayKey = formatLocalDate(sampleSec * 1000);
                            if (dayKey) {
                                const sensor = kind === 'core_temp' ? 'core' : 'skin';
                                const tKey = `${dayKey}|${sensor}`;
                                let tb = dailyTemp.get(tKey);
                                if (!tb) {
                                    tb = { dayKey, sensor, sum: 0, weight: 0, min: Infinity, max: -Infinity };
                                    dailyTemp.set(tKey, tb);
                                }
                                tb.sum += val * dur;
                                tb.weight += dur;
                                if (val < tb.min) tb.min = val;
                                if (val > tb.max) tb.max = val;
                            }
                        }
                    }
                }
            }
            delete itemsByTable._raw_physiology_chunks;

            if (dailyHeart.size > 0) {
                if (!itemsByTable.heart) itemsByTable.heart = [];
                const sortedDays = Array.from(dailyHeart.keys()).sort();
                for (const dayKey of sortedDays) {
                    const b = dailyHeart.get(dayKey);
                    const rec = {
                        timestamp: localNoonTs(dayKey),
                        source: 'withings_daily'
                    };
                    let hasAny = false;
                    if (b.hrWeight > 0) {
                        rec.heart_rate_bpm = Math.round(b.hrSum / b.hrWeight);
                        rec.hr_min_bpm = Math.round(b.hrMin);
                        rec.hr_max_bpm = Math.round(b.hrMax);
                        const resting = computeWeightedPercentile(b.hrPairs, 0.1);
                        if (resting !== null) rec.hr_resting_bpm = Math.round(resting);
                        hasAny = true;
                    }
                    if (b.rmssdW > 0) {
                        rec.hrv_rmssd_ms = roundTo(b.rmssdSum / b.rmssdW, 1);
                        hasAny = true;
                    }
                    if (b.sdnnW > 0) {
                        rec.hrv_sdnn_ms = roundTo(b.sdnnSum / b.sdnnW, 1);
                        hasAny = true;
                    }
                    if (b.spo2W > 0) {
                        rec.spo2_percent = roundTo(b.spo2Sum / b.spo2W, 1);
                        if (Number.isFinite(b.spo2Min)) {
                            rec.extra_json = JSON.stringify({ spo2_min_percent: roundTo(b.spo2Min, 1) });
                        }
                        hasAny = true;
                    }
                    if (hasAny) {
                        itemsByTable.heart.push(rec);
                    }
                }
            }

            if (dailyTemp.size > 0) {
                if (!itemsByTable.body_temperature) itemsByTable.body_temperature = [];
                const sortedTempKeys = Array.from(dailyTemp.keys()).sort();
                for (const tKey of sortedTempKeys) {
                    const tb = dailyTemp.get(tKey);
                    if (tb.weight <= 0) continue;
                    itemsByTable.body_temperature.push({
                        timestamp: localNoonTs(tb.dayKey),
                        temperature_c: roundTo(tb.sum / tb.weight, 2),
                        temperature_min_c: roundTo(tb.min, 2),
                        temperature_max_c: roundTo(tb.max, 2),
                        extra_json: JSON.stringify({ sensor: tb.sensor }),
                        source: tb.sensor === 'core' ? 'withings_core' : 'withings_skin'
                    });
                }
            }

            if (sleepStreamsByKind.size > 0) {
                const streamPayloads = [];
                for (const [kind, epochMap] of sleepStreamsByKind.entries()) {
                    const starts = Array.from(epochMap.keys()).sort((a, b) => a - b);
                    const epochs = [];
                    for (const st of starts) {
                        const [dur, val] = epochMap.get(st);
                        epochs.push([st, dur, val]);
                    }
                    if (epochs.length > 0) {
                        streamPayloads.push({ kind, epochs });
                    }
                }
                if (streamPayloads.length > 0) {
                    itemsByTable._sleep_physiology_streams = streamPayloads;
                }
            }
        }

        // 5. Sleep Stage Hypnogram runs (`raw_bed_sleep-state.csv`, `raw_tracker_sleep-state.csv`)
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

        // 6. Multi-device sleep deduplication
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
