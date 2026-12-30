const WINDOWS_TZ_ALIASES = {
    'Pacific Standard Time': 'America/Los_Angeles',
    'Mountain Standard Time': 'America/Denver',
    'Central Standard Time': 'America/Chicago',
    'Eastern Standard Time': 'America/New_York',
    'GMT Standard Time': 'Europe/London',
    'W. Europe Standard Time': 'Europe/Berlin',
    'Romance Standard Time': 'Europe/Paris',
    'Central European Standard Time': 'Europe/Warsaw',
    'Tokyo Standard Time': 'Asia/Tokyo',
    'AUS Eastern Standard Time': 'Australia/Sydney',
    'UTC': 'UTC',
    'Etc/UTC': 'UTC'
};

const formatterCache = new Map();

function getFormatter(tzid) {
    const normalized = WINDOWS_TZ_ALIASES[tzid] || tzid;
    let fmt = formatterCache.get(normalized);
    if (!fmt) {
        fmt = new Intl.DateTimeFormat('en-US', {
            timeZone: normalized,
            hourCycle: 'h23',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit'
        });
        formatterCache.set(normalized, fmt);
    }
    return fmt;
}

/**
 * Returns the UTC offset in milliseconds (e.g. -28800000 for PST) of `tzid` at `utcMs`.
 */
export function getTimeZoneOffsetMs(utcMs, tzid) {
    const fmt = getFormatter(tzid);
    const parts = fmt.formatToParts(new Date(utcMs));
    let y = 0, mo = 0, d = 0, h = 0, mi = 0, s = 0;
    for (const part of parts) {
        if (part.type === 'year') y = Number(part.value);
        else if (part.type === 'month') mo = Number(part.value);
        else if (part.type === 'day') d = Number(part.value);
        else if (part.type === 'hour') h = Number(part.value) % 24;
        else if (part.type === 'minute') mi = Number(part.value);
        else if (part.type === 'second') s = Number(part.value);
    }
    const wallAsUtc = Date.UTC(y, mo - 1, d, h, mi, s);
    // Strip sub-second component from utcMs so subtraction is exact to the second
    const roundedUtc = Math.floor(utcMs / 1000) * 1000;
    return wallAsUtc - roundedUtc;
}

/**
 * Resolves a wall-clock date/time in an IANA timezone `tzid` into an exact
 * UTC Unix-ms timestamp and UTC offset in minutes, independent of the host OS timezone.
 * Falls back to local Date construction if `tzid` is unrecognized.
 * @returns {{timestamp: number, tzOffsetMinutes: number}}
 */
export function resolveZonedDateTime({ year, month, day, hour = 0, minute = 0, second = 0, ms = 0, tzid }) {
    if (!tzid) {
        const localDate = new Date(year, month - 1, day, hour, minute, second, ms);
        return {
            timestamp: localDate.getTime(),
            tzOffsetMinutes: -localDate.getTimezoneOffset()
        };
    }

    try {
        const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, second) + ms;
        const offset1 = getTimeZoneOffsetMs(targetAsUtc, tzid);
        const guess1 = targetAsUtc - offset1;
        const offset2 = getTimeZoneOffsetMs(guess1, tzid);
        const exactUtc = targetAsUtc - offset2;
        const finalOffset = getTimeZoneOffsetMs(exactUtc, tzid);
        return {
            timestamp: exactUtc,
            tzOffsetMinutes: Math.round(finalOffset / 60000)
        };
    } catch {
        const fallback = new Date(year, month - 1, day, hour, minute, second, ms);
        return {
            timestamp: fallback.getTime(),
            tzOffsetMinutes: -fallback.getTimezoneOffset()
        };
    }
}

/**
 * Extracts wall-clock {year, month, day, hour, minute, second} of `utcMs` in `tzid`.
 */
export function getZonedParts(utcMs, tzid) {
    if (!tzid) {
        const d = new Date(utcMs);
        return {
            year: d.getFullYear(),
            month: d.getMonth() + 1,
            day: d.getDate(),
            hour: d.getHours(),
            minute: d.getMinutes(),
            second: d.getSeconds(),
            weekday: d.getDay()
        };
    }
    try {
        const offsetMs = getTimeZoneOffsetMs(utcMs, tzid);
        const shifted = new Date(utcMs + offsetMs);
        return {
            year: shifted.getUTCFullYear(),
            month: shifted.getUTCMonth() + 1,
            day: shifted.getUTCDate(),
            hour: shifted.getUTCHours(),
            minute: shifted.getUTCMinutes(),
            second: shifted.getUTCSeconds(),
            weekday: shifted.getUTCDay()
        };
    } catch {
        const d = new Date(utcMs);
        return {
            year: d.getFullYear(),
            month: d.getMonth() + 1,
            day: d.getDate(),
            hour: d.getHours(),
            minute: d.getMinutes(),
            second: d.getSeconds(),
            weekday: d.getDay()
        };
    }
}

/**
 * Parses an explicit wall-clock UTC offset (in minutes) from an ISO-8601 string if present:
 * - '...-08:00' or '...-0800' -> -480
 * - '...+02:00' -> 120
 * - '...+00:00' -> 0
 * Returns null for floating timestamps AND for trailing 'Z' (which indicates UTC serialization
 * without revealing the user's recorded wall-clock timezone).
 */
export function extractIsoOffsetMinutes(input) {
    if (!input || typeof input !== 'string') return null;
    const trimmed = input.trim();
    if (/Z$/i.test(trimmed)) return null;
    const m = trimmed.match(/([+-])(\d{2}):?(\d{2})$/);
    if (!m) return null;
    const sign = m[1] === '+' ? 1 : -1;
    return sign * (Number(m[2]) * 60 + Number(m[3]));
}

/**
 * Resolves the UTC offset in minutes for `utcMs` in an IANA `tzid` (e.g. 'America/Los_Angeles' -> -480),
 * or returns null when `tzid` is empty/unrecognized or `utcMs` is not finite.
 */
export function resolveOffsetMinutesFromTzid(utcMs, tzid) {
    if (!tzid || typeof tzid !== 'string' || !Number.isFinite(utcMs)) return null;
    const trimmed = tzid.trim();
    if (!trimmed) return null;
    try {
        return Math.round(getTimeZoneOffsetMs(utcMs, trimmed) / 60000);
    } catch {
        return null;
    }
}

/**
 * Computes the UTC-ms instant corresponding to 00:00:00 wall-clock midnight on
 * the day of `timestamp` in its recorded `tzOffsetMinutes` (or local timezone when null).
 */
export function recordedStartOfDayMs(timestamp, tzOffsetMinutes = null) {
    if (typeof tzOffsetMinutes === 'number' && !Number.isNaN(tzOffsetMinutes)) {
        const offsetMs = tzOffsetMinutes * 60000;
        const shifted = new Date(timestamp + offsetMs);
        const shiftedMidnight = Date.UTC(
            shifted.getUTCFullYear(),
            shifted.getUTCMonth(),
            shifted.getUTCDate()
        );
        return shiftedMidnight - offsetMs;
    }
    const local = new Date(timestamp);
    return new Date(local.getFullYear(), local.getMonth(), local.getDate()).getTime();
}
