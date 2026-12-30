import { ICSParser } from './ics-parser.js';
import { getZonedParts, resolveZonedDateTime } from './timezone.js';

const WEEKDAY_INDEX = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
const SUPPORTED_FREQS = new Set(['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY']);

/**
 * Parses an RFC 5545 RRULE string (e.g. "FREQ=MONTHLY;BYDAY=2TU")
 * into a structured rule object.
 */
export function parseRRule(rruleStr) {
    if (!rruleStr || typeof rruleStr !== 'string') return null;
    const cleaned = rruleStr.replace(/^RRULE:/i, '').trim();
    if (!cleaned) return null;

    const rule = { interval: 1 };
    for (const part of cleaned.split(';')) {
        const eq = part.indexOf('=');
        if (eq === -1) continue;
        const key = part.slice(0, eq).toUpperCase();
        const val = part.slice(eq + 1);
        if (key === 'FREQ') rule.freq = val.toUpperCase();
        else if (key === 'INTERVAL') rule.interval = Math.max(1, parseInt(val, 10) || 1);
        else if (key === 'COUNT') rule.count = parseInt(val, 10);
        else if (key === 'UNTIL') {
            const parsed = ICSParser.parseDate(val);
            if (parsed) rule.until = parsed.allDay ? parsed.timestamp + 86400000 - 1 : parsed.timestamp;
        } else if (key === 'BYMONTH') {
            rule.byMonth = val.split(',').map(n => parseInt(n, 10)).filter(n => n >= 1 && n <= 12);
        } else if (key === 'BYMONTHDAY') {
            rule.byMonthDay = val.split(',').map(n => parseInt(n, 10)).filter(n => !Number.isNaN(n));
        } else if (key === 'BYDAY') {
            rule.byDay = val.split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
        }
    }

    return rule.freq ? rule : null;
}

function parseByDayToken(token) {
    const match = /^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/.exec(token);
    if (!match) return null;
    const ordinal = match[1] ? parseInt(match[1], 10) : null;
    if (ordinal === 0 || Number.isNaN(ordinal)) return null;
    return { ordinal, dow: WEEKDAY_INDEX[match[2]] };
}

/**
 * Resolves all matching day-of-month numbers (1..31) in `(year, month0)` for a list
 * of RFC 5545 `BYDAY` tokens such as `["2TU"]` (2nd Tuesday), `["-1FR"]` (last Friday),
 * or `["MO", "WE"]` (every Monday and Wednesday).
 */
function resolveByDayInMonth(year, month0, byDayTokens) {
    const daysInMonth = new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();
    const byDow = [[], [], [], [], [], [], []];
    for (let d = 1; d <= daysInMonth; d++) {
        const dow = new Date(Date.UTC(year, month0, d)).getUTCDay();
        byDow[dow].push(d);
    }

    const matchedDays = new Set();
    for (const rawToken of byDayTokens) {
        const parsed = parseByDayToken(rawToken);
        if (!parsed) continue;
        const list = byDow[parsed.dow];
        if (parsed.ordinal === null) {
            for (const d of list) matchedDays.add(d);
        } else if (parsed.ordinal > 0) {
            if (parsed.ordinal <= list.length) {
                matchedDays.add(list[parsed.ordinal - 1]);
            }
        } else {
            const idx = list.length + parsed.ordinal;
            if (idx >= 0 && idx < list.length) {
                matchedDays.add(list[idx]);
            }
        }
    }
    return Array.from(matchedDays).sort((a, b) => a - b);
}

/**
 * Resolves `BYDAY` tokens across an entire year (when `FREQ=YEARLY` has `BYDAY` without `BYMONTH`,
 * e.g. `BYDAY=20MO` = 20th Monday of the year, or `BYDAY=-1SU` = last Sunday of the year).
 */
function resolveByDayInYear(year, byDayTokens) {
    const byDow = [[], [], [], [], [], [], []];
    const cursor = new Date(Date.UTC(year, 0, 1));
    while (cursor.getUTCFullYear() === year) {
        byDow[cursor.getUTCDay()].push({
            month1: cursor.getUTCMonth() + 1,
            day: cursor.getUTCDate()
        });
        cursor.setUTCDate(cursor.getUTCDate() + 1);
    }

    const results = [];
    for (const rawToken of byDayTokens) {
        const parsed = parseByDayToken(rawToken);
        if (!parsed) continue;
        const list = byDow[parsed.dow];
        if (parsed.ordinal === null) {
            for (const d of list) {
                results.push(d);
            }
        } else if (parsed.ordinal > 0) {
            if (parsed.ordinal <= list.length) results.push(list[parsed.ordinal - 1]);
        } else {
            const idx = list.length + parsed.ordinal;
            if (idx >= 0 && idx < list.length) results.push(list[idx]);
        }
    }
    return results;
}

function parseExdatesSet(exdatesJson, overriddenTimestamps) {
    const excluded = new Set();
    if (exdatesJson) {
        try {
            const arr = typeof exdatesJson === 'string' ? JSON.parse(exdatesJson) : exdatesJson;
            if (Array.isArray(arr)) {
                for (const ts of arr) {
                    if (typeof ts === 'number' && !Number.isNaN(ts)) excluded.add(ts);
                }
            }
        } catch {
            // Ignore malformed exdates_json
        }
    }
    if (overriddenTimestamps) {
        for (const ts of overriddenTimestamps) {
            excluded.add(ts);
        }
    }
    return excluded;
}

/**
 * Expands a calendar_events row carrying an `rrule` across `[rangeStartTs, rangeEndTs]`,
 * respecting `exdates_json`, `RECURRENCE-ID` overrides, ordinal `BYDAY` rules, and `tzid`.
 */
export function expandRecurringEvent(event, rangeStartTs, rangeEndTs, overriddenTimestamps = null) {
    if (!event.rrule) {
        if (event.timestamp >= rangeStartTs && event.timestamp <= rangeEndTs) {
            return [event];
        }
        return [];
    }

    const rule = parseRRule(event.rrule);
    if (!rule || !SUPPORTED_FREQS.has(rule.freq)) {
        return (event.timestamp >= rangeStartTs && event.timestamp <= rangeEndTs) ? [event] : [];
    }

    const duration = event.end_timestamp && event.end_timestamp >= event.timestamp
        ? event.end_timestamp - event.timestamp
        : 0;

    const effectiveEnd = rule.until != null ? Math.min(rangeEndTs, rule.until) : rangeEndTs;
    if (event.timestamp > effectiveEnd) return [];

    const excludedSet = parseExdatesSet(event.exdates_json, overriddenTimestamps);
    const tzid = event.all_day ? null : (event.tzid || null);
    const originParts = getZonedParts(event.timestamp, tzid);

    const occurrences = [];
    const maxCount = rule.count != null ? rule.count : 5000;
    let totalGenerated = 0;

    for (let step = 0; step < 10000 && totalGenerated < maxCount; step++) {
        const candidates = buildStepCandidates(originParts, tzid, rule, step);
        let pastEffectiveEnd = false;

        for (const candidateTs of candidates) {
            if (candidateTs < event.timestamp) continue;
            if (rule.until != null && candidateTs > rule.until) {
                pastEffectiveEnd = true;
                break;
            }
            totalGenerated++;
            if (totalGenerated > maxCount) {
                pastEffectiveEnd = true;
                break;
            }
            if (candidateTs > effectiveEnd) {
                pastEffectiveEnd = true;
                break;
            }
            if (excludedSet.has(candidateTs)) {
                continue;
            }
            if (candidateTs >= rangeStartTs && candidateTs <= rangeEndTs) {
                occurrences.push({
                    ...event,
                    timestamp: candidateTs,
                    end_timestamp: duration > 0 ? candidateTs + duration : event.end_timestamp
                });
            }
        }

        if (pastEffectiveEnd) break;
    }

    return occurrences;
}

function makeTimestamp(year, month1Based, day, originParts, tzid) {
    const cal = new Date(Date.UTC(year, month1Based - 1, day));
    return resolveZonedDateTime({
        year: cal.getUTCFullYear(),
        month: cal.getUTCMonth() + 1,
        day: cal.getUTCDate(),
        hour: originParts.hour,
        minute: originParts.minute,
        second: originParts.second,
        tzid
    }).timestamp;
}

function resolveMonthDays(year, month0, byMonthDays, fallbackDay) {
    const daysInMonth = new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();
    if (!byMonthDays || byMonthDays.length === 0) {
        return fallbackDay <= daysInMonth ? [fallbackDay] : [];
    }
    const valid = new Set();
    for (const raw of byMonthDays) {
        const d = raw > 0 ? raw : daysInMonth + 1 + raw;
        if (d >= 1 && d <= daysInMonth) valid.add(d);
    }
    return Array.from(valid).sort((a, b) => a - b);
}

function buildStepCandidates(originParts, tzid, rule, step) {
    const offset = step * rule.interval;

    if (rule.freq === 'DAILY') {
        return [makeTimestamp(originParts.year, originParts.month, originParts.day + offset, originParts, tzid)];
    }

    if (rule.freq === 'WEEKLY') {
        if (!rule.byDay || rule.byDay.length === 0) {
            return [makeTimestamp(originParts.year, originParts.month, originParts.day + offset * 7, originParts, tzid)];
        }
        const weekBaseCal = new Date(Date.UTC(originParts.year, originParts.month - 1, originParts.day + offset * 7));
        const sundayDay = weekBaseCal.getUTCDate() - weekBaseCal.getUTCDay();
        const baseY = weekBaseCal.getUTCFullYear();
        const baseM = weekBaseCal.getUTCMonth() + 1;
        const results = [];
        for (const token of rule.byDay) {
            const parsed = parseByDayToken(token);
            if (!parsed) continue;
            results.push(makeTimestamp(baseY, baseM, sundayDay + parsed.dow, originParts, tzid));
        }
        return results.sort((a, b) => a - b);
    }

    if (rule.freq === 'MONTHLY') {
        const targetZeroMonth = (originParts.month - 1) + offset;
        const year = originParts.year + Math.floor(targetZeroMonth / 12);
        const month0 = ((targetZeroMonth % 12) + 12) % 12;

        const days = (rule.byDay && rule.byDay.length > 0)
            ? resolveByDayInMonth(year, month0, rule.byDay)
            : resolveMonthDays(year, month0, rule.byMonthDay, originParts.day);

        return days.map(d => makeTimestamp(year, month0 + 1, d, originParts, tzid));
    }

    if (rule.freq === 'YEARLY') {
        const year = originParts.year + offset;

        if (rule.byDay && rule.byDay.length > 0 && (!rule.byMonth || rule.byMonth.length === 0)) {
            return resolveByDayInYear(year, rule.byDay)
                .map(({ month1, day }) => makeTimestamp(year, month1, day, originParts, tzid))
                .sort((a, b) => a - b);
        }

        const months1 = (rule.byMonth && rule.byMonth.length > 0)
            ? rule.byMonth
            : [originParts.month];

        const results = [];
        for (const m1 of months1) {
            const month0 = m1 - 1;
            const days = (rule.byDay && rule.byDay.length > 0)
                ? resolveByDayInMonth(year, month0, rule.byDay)
                : resolveMonthDays(year, month0, rule.byMonthDay, originParts.day);
            for (const d of days) {
                results.push(makeTimestamp(year, m1, d, originParts, tzid));
            }
        }
        return results.sort((a, b) => a - b);
    }

    return [];
}
