/**
 * Helpers to slice a time range into local calendar days ('YYYY-MM-DD') so
 * Timeline, Charts, and DateRangePicker bucket events consistently by the day
 * the user experienced them.
 */

/**
 * Parses a 'YYYY-MM-DD' calendar key as local midnight (00:00:00.000).
 */
export function parseLocalDate(dateStr) {
    const [year, month, day] = dateStr.split('-').map(Number);
    return new Date(year, month - 1, day);
}

/**
 * Formats a Date or Unix-ms timestamp as a local calendar date ('YYYY-MM-DD').
 */
export function formatLocalDate(input) {
    if (input === null || input === undefined) return null;
    const d = input instanceof Date ? input : new Date(input);
    if (Number.isNaN(d.getTime())) return null;
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

/**
 * Formats a Date or Unix-ms timestamp with an ISO 'YYYY-MM-DD' local date prefix:
 * - Returns `'YYYY-MM-DD'` when `omitMidnight` is true and local time is `00:00:00.000`.
 * - Otherwise returns `'YYYY-MM-DD HH:MM'` (or `'YYYY-MM-DD HH:MM:SS'` when seconds != 0).
 */
export function formatLocalDateTime(input, { omitMidnight = true } = {}) {
    if (input === null || input === undefined) return null;
    const d = input instanceof Date ? input : new Date(input);
    if (Number.isNaN(d.getTime())) return null;
    const dateStr = formatLocalDate(d);
    const hh = d.getHours();
    const mi = d.getMinutes();
    const ss = d.getSeconds();
    const ms = d.getMilliseconds();
    if (omitMidnight && hh === 0 && mi === 0 && ss === 0 && ms === 0) {
        return dateStr;
    }
    const hhStr = String(hh).padStart(2, '0');
    const miStr = String(mi).padStart(2, '0');
    if (ss !== 0) {
        return `${dateStr} ${hhStr}:${miStr}:${String(ss).padStart(2, '0')}`;
    }
    return `${dateStr} ${hhStr}:${miStr}`;
}

/** First millisecond of a local calendar day ('YYYY-MM-DD'). */
export function dayStartTs(day) {
    return parseLocalDate(day).getTime();
}

/** Last millisecond of a local calendar day ('YYYY-MM-DD'). */
export function dayEndTs(day) {
    const d = parseLocalDate(day);
    d.setHours(23, 59, 59, 999);
    return d.getTime();
}

/** Local noon of a 'YYYY-MM-DD' date key, safely away from DST midnight transitions. */
export function localNoonTs(day) {
    const d = parseLocalDate(day);
    d.setHours(12, 0, 0, 0);
    return d.getTime();
}

/** Local calendar day ('YYYY-MM-DD') a timestamp belongs to. */
export function toDayKey(timestamp) {
    return formatLocalDate(timestamp);
}

/**
 * Timestamp window covering a batch of days, never reaching outside the selected range.
 * @param {string[]} days days ('YYYY-MM-DD'), most recent first
 * @param {number} rangeStartTs start of the selected range, in milliseconds
 * @param {number} rangeEndTs end of the selected range, in milliseconds
 * @returns {{startTs: number, endTs: number}}
 */
export function getDaysWindow(days, rangeStartTs, rangeEndTs) {
    return {
        startTs: Math.max(rangeStartTs, dayStartTs(days[days.length - 1])),
        endTs: Math.min(rangeEndTs, dayEndTs(days[0]))
    };
}

/**
 * Local midnight `days` days away from the day `dayTs` falls in.
 * Shifts on the calendar rather than adding 24h so 23h/25h DST days never drift.
 */
export function shiftLocalDays(dayTs, days) {
    const date = new Date(dayTs);
    date.setHours(0, 0, 0, 0);
    date.setDate(date.getDate() + days);
    return date.getTime();
}

/**
 * Local 1st-of-month `months` months away from `dayTs`.
 */
export function shiftLocalMonths(dayTs, months) {
    const date = new Date(dayTs);
    return new Date(date.getFullYear(), date.getMonth() + months, 1).getTime();
}

/**
 * Extracts a timezone-invariant 'YYYY-MM-DD' calendar key from an input date string
 * (ISO 'YYYY-MM-DD', 'YYYY-MM-DD HH:MM:SS', 'YYYY-MM-DDTHH:MM...', or US 'M/D/YYYY')
 * without UTC-midnight date shifting. Returns null if the input is not a valid date.
 */
export function extractDateKey(input) {
    if (input === null || input === undefined) return null;
    if (typeof input === 'number') {
        return formatLocalDate(input);
    }
    const str = String(input).trim();
    if (!str) return null;

    const isoMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/);
    if (isoMatch) {
        const year = Number(isoMatch[1]);
        const month = Number(isoMatch[2]);
        const day = Number(isoMatch[3]);
        const check = new Date(year, month - 1, day);
        if (check.getFullYear() === year && check.getMonth() === month - 1 && check.getDate() === day) {
            return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
        }
        return null;
    }

    const usMatch = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:$|\s)/);
    if (usMatch) {
        const month = Number(usMatch[1]);
        const day = Number(usMatch[2]);
        const year = Number(usMatch[3]);
        const check = new Date(year, month - 1, day);
        if (check.getFullYear() === year && check.getMonth() === month - 1 && check.getDate() === day) {
            return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        }
        return null;
    }

    const parsed = new Date(str);
    if (Number.isNaN(parsed.getTime())) return null;
    return formatLocalDate(parsed);
}
