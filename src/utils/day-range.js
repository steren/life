/**
 * Helpers to slice a time range into days.
 * A day is identified by its UTC calendar date ('YYYY-MM-DD'), consistent with
 * how event timestamps are bucketed for display.
 */

/** First millisecond of a day. */
export function dayStartTs(day) {
    return Date.parse(`${day}T00:00:00.000Z`);
}

/** Last millisecond of a day. */
export function dayEndTs(day) {
    return Date.parse(`${day}T23:59:59.999Z`);
}

/** Day a timestamp belongs to. */
export function toDayKey(timestamp) {
    return new Date(timestamp).toISOString().split('T')[0];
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
 * Unlike the helpers above this works in local time, matching views that
 * bucket by the day the user lived through. Days are shifted on the calendar
 * rather than by 24 hours: a daylight saving change makes a day 23 or 25 hours
 * long, so adding 24 hours and rounding down to midnight lands on the wrong
 * day, or on the same day forever.
 */
export function shiftLocalDays(dayTs, days) {
    const date = new Date(dayTs);
    date.setHours(0, 0, 0, 0);
    date.setDate(date.getDate() + days);
    return date.getTime();
}

/**
 * Parses a 'YYYY-MM-DD' calendar key as local midnight (00:00:00) so formatting
 * its year, month, day, or weekday in local time never shifts it back a day in
 * timezones west of UTC.
 */
export function parseLocalDate(dateStr) {
    const [year, month, day] = dateStr.split('-').map(Number);
    return new Date(year, month - 1, day);
}

/**
 * Formats a Date or Unix-ms timestamp as a local calendar date ('YYYY-MM-DD').
 */
export function formatLocalDate(input) {
    const d = input instanceof Date ? input : new Date(input);
    if (Number.isNaN(d.getTime())) return null;
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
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
