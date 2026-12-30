import { ICSParser } from './ics-parser.js';
import { getZonedParts, resolveZonedDateTime } from './timezone.js';

const WEEKDAY_INDEX = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

/**
 * Parses an RFC 5545 RRULE string (e.g. "FREQ=YEARLY;BYMONTH=3;INTERVAL=1")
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
 * respecting `exdates_json`, `RECURRENCE-ID` overrides, and original `tzid` wall-clock time.
 */
export function expandRecurringEvent(event, rangeStartTs, rangeEndTs, overriddenTimestamps = null) {
    if (!event.rrule) {
        if (event.timestamp >= rangeStartTs && event.timestamp <= rangeEndTs) {
            return [event];
        }
        return [];
    }

    const rule = parseRRule(event.rrule);
    if (!rule) {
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
    // Normalize calendar arithmetic (e.g. day = 45 rolls into next month) using UTC Date math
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
            const code = token.slice(-2);
            const dow = WEEKDAY_INDEX[code];
            if (dow === undefined) continue;
            results.push(makeTimestamp(baseY, baseM, sundayDay + dow, originParts, tzid));
        }
        return results.sort((a, b) => a - b);
    }

    if (rule.freq === 'MONTHLY') {
        const targetZeroMonth = (originParts.month - 1) + offset;
        const year = originParts.year + Math.floor(targetZeroMonth / 12);
        const month0 = ((targetZeroMonth % 12) + 12) % 12;
        const dayOfMonth = (rule.byMonthDay && rule.byMonthDay[0]) || originParts.day;
        const check = new Date(Date.UTC(year, month0, dayOfMonth));
        if (check.getUTCMonth() !== month0) return [];
        return [makeTimestamp(year, month0 + 1, dayOfMonth, originParts, tzid)];
    }

    if (rule.freq === 'YEARLY') {
        const year = originParts.year + offset;
        const months1 = (rule.byMonth && rule.byMonth.length > 0)
            ? rule.byMonth
            : [originParts.month];
        const dayOfMonth = (rule.byMonthDay && rule.byMonthDay[0]) || originParts.day;
        const results = [];
        for (const m1 of months1) {
            const check = new Date(Date.UTC(year, m1 - 1, dayOfMonth));
            if (check.getUTCMonth() !== m1 - 1) continue;
            results.push(makeTimestamp(year, m1, dayOfMonth, originParts, tzid));
        }
        return results.sort((a, b) => a - b);
    }

    return [];
}
