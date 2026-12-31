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

/**
 * Infers a representative IANA timezone from geographic coordinates `(lat, lng)`
 * so travel records exported without an explicit timezone (such as Withings `sleep.csv`)
 * can be displayed in the DST-accurate local wall-clock time where they occurred.
 */
export function estimateTzidFromCoords(lat, lng) {
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

    // Hawaii & Polynesia
    if (lat >= -25 && lat <= 25 && lng >= -165 && lng <= -145) return 'Pacific/Honolulu';
    // Alaska
    if (lat >= 54 && lng >= -170 && lng < -130) return 'America/Anchorage';

    // USA & Canada
    if (lat >= 24 && lat <= 72 && lng >= -130 && lng <= -52) {
        if (lat >= 31.3 && lat < 37 && lng >= -114.8 && lng < -109.05) return 'America/Phoenix';
        if (lng < -114.5) return 'America/Los_Angeles';
        if (lng < -102) return 'America/Denver';
        if (lng < -86) return 'America/Chicago';
        if (lng < -60) return 'America/New_York';
        return 'America/Halifax';
    }

    // Mexico, Central America & Caribbean
    if (lat >= 7 && lat < 24 && lng >= -118 && lng <= -58) {
        if (lng >= -75) return 'America/Santo_Domingo';
        if (lng >= -85) return lat >= 19 ? 'America/New_York' : 'America/Panama';
        if (lng >= -105) return 'America/Mexico_City';
        return 'America/Tijuana';
    }

    // South America
    if (lat >= -56 && lat < 12 && lng >= -82 && lng <= -34) {
        if (lng < -67) return 'America/Lima';
        if (lng < -55) return lat < -18 ? 'America/Santiago' : 'America/Caracas';
        return 'America/Sao_Paulo';
    }

    // Europe
    if (lat >= 35 && lat <= 72 && lng >= -25 && lng <= 40) {
        if (lng < -12 && lat >= 62) return 'Atlantic/Reykjavik';
        if ((lng < -6 && lat < 44) || (lng < 1.8 && lat >= 50 && !(lat < 51.1 && lng > 1.3))) {
            return 'Europe/London';
        }
        if (lng < 23.5) return 'Europe/Paris';
        if (lng >= 26 && lat < 42) return 'Europe/Istanbul';
        return 'Europe/Athens';
    }

    // Middle East, Asia & Oceania
    if (lat >= 12 && lat < 42 && lng > 34 && lng < 60) {
        return lng < 40 ? 'Asia/Jerusalem' : 'Asia/Dubai';
    }
    if (lat >= 6 && lat <= 36 && lng >= 68 && lng <= 90) return 'Asia/Kolkata';
    if (lat >= -11 && lat <= 24 && lng > 95 && lng < 110) return 'Asia/Bangkok';
    if (lat >= -35 && lat <= 50 && lng >= 110 && lng < 126) return 'Asia/Singapore';
    if (lat >= 24 && lat <= 46 && lng >= 126 && lng <= 146) return 'Asia/Tokyo';
    if (lat >= -45 && lat < -10 && lng >= 141 && lng <= 155) return 'Australia/Sydney';
    if (lat < -33 && lng >= 166 && lng <= 180) return 'Pacific/Auckland';

    return null;
}

/**
 * Estimates the local UTC offset in minutes at `(utcMs, lat, lng)`, using IANA DST rules
 * where mapped and falling back to solar 15°-longitude bands elsewhere.
 */
export function estimateOffsetMinutesFromCoords(utcMs, lat, lng) {
    if (!Number.isFinite(utcMs) || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    const tzid = estimateTzidFromCoords(lat, lng);
    if (tzid) {
        const resolved = resolveOffsetMinutesFromTzid(utcMs, tzid);
        if (resolved !== null) return resolved;
    }
    return Math.round(lng / 15) * 60;
}
