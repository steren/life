/**
 * Deterministic cross-engine timestamp parser.
 *
 * Avoids implementation-defined `Date.parse` behavior on space-separated dates,
 * single-digit hours ("2025-04-10 8:00"), 12-hour "00:00 AM" times, and slash dates
 * ("MM/DD/YYYY") where WebKit, SpiderMonkey, and V8 can disagree.
 *
 * @param {string|number} raw
 * @returns {number} Unix epoch milliseconds, or `NaN` when invalid.
 */
export function parseFlexibleTimestamp(raw) {
    if (typeof raw === 'number') {
        return Number.isFinite(raw) ? raw : NaN;
    }
    if (typeof raw !== 'string') return NaN;

    const str = raw.trim();
    if (!str) return NaN;

    // 1. ISO 8601 date-time with explicit Z or ±HH:MM / ±HHMM offset:
    //    e.g. "2025-01-07T08:28:43-08:00", "2025-01-07 08:28:43.250Z"
    const zonedMatch = /^(\d{4})-(\d{1,2})-(\d{1,2})[T\s](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?\s*(Z|([+-])(\d{2}):?(\d{2}))$/i.exec(str);
    if (zonedMatch) {
        const year = Number(zonedMatch[1]);
        const month = Number(zonedMatch[2]);
        const day = Number(zonedMatch[3]);
        const hour = Number(zonedMatch[4]);
        const minute = Number(zonedMatch[5]);
        const second = zonedMatch[6] ? Number(zonedMatch[6]) : 0;
        const ms = zonedMatch[7] ? Number(zonedMatch[7].slice(0, 3).padEnd(3, '0')) : 0;

        if (!isValidCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 60) {
            return NaN;
        }

        let offsetMinutes = 0;
        if (zonedMatch[8].toUpperCase() !== 'Z') {
            const sign = zonedMatch[9] === '-' ? -1 : 1;
            offsetMinutes = sign * (Number(zonedMatch[10]) * 60 + Number(zonedMatch[11]));
        }

        return Date.UTC(year, month - 1, day, hour, minute, second, ms) - offsetMinutes * 60000;
    }

    // 2. Local YYYY-MM-DD (or YYYY/MM/DD) with optional 24h or 12h AM/PM time:
    //    e.g. "2025-04-10", "2025-04-10 8:00", "2025-04-10 00:00 AM", "2025-04-10 12:30:15 PM"
    const ymdMatch = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(?:\s*(AM|PM))?)?$/i.exec(str);
    if (ymdMatch) {
        const year = Number(ymdMatch[1]);
        const month = Number(ymdMatch[2]);
        const day = Number(ymdMatch[3]);
        const rawHour = ymdMatch[4] !== undefined ? Number(ymdMatch[4]) : 0;
        const minute = ymdMatch[5] !== undefined ? Number(ymdMatch[5]) : 0;
        const second = ymdMatch[6] !== undefined ? Number(ymdMatch[6]) : 0;
        const ms = ymdMatch[7] ? Number(ymdMatch[7].slice(0, 3).padEnd(3, '0')) : 0;
        const meridiem = ymdMatch[8] ? ymdMatch[8].toUpperCase() : null;

        const hour = resolveHour(rawHour, meridiem);
        if (!isValidCalendarDate(year, month, day) || hour === null || minute > 59 || second > 60) {
            return NaN;
        }
        return new Date(year, month - 1, day, hour, minute, second, ms).getTime();
    }

    // 3. US slash date MM/DD/YYYY with optional 24h or 12h AM/PM time:
    //    e.g. "04/10/2025", "4/9/2025 9:15 PM"
    const mdyMatch = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?)?$/i.exec(str);
    if (mdyMatch) {
        const month = Number(mdyMatch[1]);
        const day = Number(mdyMatch[2]);
        const year = Number(mdyMatch[3]);
        const rawHour = mdyMatch[4] !== undefined ? Number(mdyMatch[4]) : 0;
        const minute = mdyMatch[5] !== undefined ? Number(mdyMatch[5]) : 0;
        const second = mdyMatch[6] !== undefined ? Number(mdyMatch[6]) : 0;
        const meridiem = mdyMatch[7] ? mdyMatch[7].toUpperCase() : null;

        const hour = resolveHour(rawHour, meridiem);
        if (!isValidCalendarDate(year, month, day) || hour === null || minute > 59 || second > 60) {
            return NaN;
        }
        return new Date(year, month - 1, day, hour, minute, second, 0).getTime();
    }

    // 4. Fallback for RFC 2822 / textual month strings (e.g. Twitter "Wed Oct 10 20:19:24 +0000 2018")
    return Date.parse(str);
}

function resolveHour(rawHour, meridiem) {
    if (!meridiem) {
        return rawHour >= 0 && rawHour <= 23 ? rawHour : null;
    }
    // Cronometer exports "00:00 AM" for untimed entries; standard 12-hour clocks use 1..12
    if (rawHour < 0 || rawHour > 12) return null;
    if (meridiem === 'AM') {
        return rawHour === 12 ? 0 : rawHour;
    }
    return rawHour === 12 ? 12 : rawHour + 12;
}

function isValidCalendarDate(year, month, day) {
    if (month < 1 || month > 12 || day < 1 || day > 31) return false;
    const probe = new Date(Date.UTC(year, month - 1, day));
    return (
        probe.getUTCFullYear() === year &&
        probe.getUTCMonth() === month - 1 &&
        probe.getUTCDate() === day
    );
}
