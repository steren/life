import { ICSParser } from './ics-parser.js';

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

/**
 * Expands a calendar_events row carrying an `rrule` across `[rangeStartTs, rangeEndTs]`.
 * Non-recurring events are returned as `[event]` if they fall within the window.
 * @param {object} event calendar_events row
 * @param {number} rangeStartTs window start (Unix ms)
 * @param {number} rangeEndTs window end (Unix ms)
 * @returns {object[]} expanded occurrence objects
 */
export function expandRecurringEvent(event, rangeStartTs, rangeEndTs) {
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

    const occurrences = [];
    const origin = new Date(event.timestamp);
    const maxCount = rule.count != null ? rule.count : 5000;
    let totalGenerated = 0;

    // Step forward from the event's start date using calendar arithmetic so
    // local wall-clock hour/minute stay stable across DST changes.
    for (let step = 0; step < 10000 && totalGenerated < maxCount; step++) {
        const candidates = buildStepCandidates(origin, rule, step);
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

function buildStepCandidates(origin, rule, step) {
    const offset = step * rule.interval;
    const h = origin.getHours();
    const mi = origin.getMinutes();
    const s = origin.getSeconds();
    const ms = origin.getMilliseconds();

    if (rule.freq === 'DAILY') {
        const d = new Date(origin.getFullYear(), origin.getMonth(), origin.getDate() + offset, h, mi, s, ms);
        return [d.getTime()];
    }

    if (rule.freq === 'WEEKLY') {
        const weekBase = new Date(origin.getFullYear(), origin.getMonth(), origin.getDate() + offset * 7, h, mi, s, ms);
        if (!rule.byDay || rule.byDay.length === 0) {
            return [weekBase.getTime()];
        }
        // Start from the Sunday of weekBase's week
        const sunday = new Date(weekBase.getFullYear(), weekBase.getMonth(), weekBase.getDate() - weekBase.getDay(), h, mi, s, ms);
        const results = [];
        for (const token of rule.byDay) {
            const code = token.slice(-2);
            const dow = WEEKDAY_INDEX[code];
            if (dow === undefined) continue;
            const d = new Date(sunday.getFullYear(), sunday.getMonth(), sunday.getDate() + dow, h, mi, s, ms);
            results.push(d.getTime());
        }
        return results.sort((a, b) => a - b);
    }

    if (rule.freq === 'MONTHLY') {
        const targetMonth = origin.getMonth() + offset;
        const year = origin.getFullYear() + Math.floor(targetMonth / 12);
        const month = ((targetMonth % 12) + 12) % 12;
        const dayOfMonth = (rule.byMonthDay && rule.byMonthDay[0]) || origin.getDate();
        const d = new Date(year, month, dayOfMonth, h, mi, s, ms);
        // Skip months that don't have that day (e.g. Feb 30 rolls to Mar 2)
        if (d.getMonth() !== month) return [];
        return [d.getTime()];
    }

    if (rule.freq === 'YEARLY') {
        const year = origin.getFullYear() + offset;
        const months = (rule.byMonth && rule.byMonth.length > 0)
            ? rule.byMonth.map(m => m - 1)
            : [origin.getMonth()];
        const dayOfMonth = (rule.byMonthDay && rule.byMonthDay[0]) || origin.getDate();
        const results = [];
        for (const month of months) {
            const d = new Date(year, month, dayOfMonth, h, mi, s, ms);
            if (d.getMonth() !== month) continue;
            results.push(d.getTime());
        }
        return results.sort((a, b) => a - b);
    }

    return [];
}
