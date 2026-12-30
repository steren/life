import { BaseImporter } from '../base-importer.js';
import { ICSParser } from '../../utils/ics-parser.js';

/**
 * Imports Google Calendar / iCalendar (.ics) exports, preserving UID, IANA TZID
 * (including calendar-level X-WR-TIMEZONE / VTIMEZONE fallback for floating events),
 * DURATION fallback when DTEND is omitted, RRULE recurrence specifications,
 * EXDATE exception dates, and RECURRENCE-ID overrides.
 */
export class GoogleCalendarImporter extends BaseImporter {
    static get source() {
        return 'google_calendar';
    }

    static detect(rows) {
        if (!rows || !Array.isArray(rows) || rows.length === 0) return false;
        const first = rows[0];
        return !!(
            first &&
            typeof first === 'object' &&
            'DTSTART' in first &&
            ('SUMMARY' in first || 'UID' in first || 'DTEND' in first || 'DURATION' in first)
        );
    }

    static detectConfidence(rows, context = {}) {
        return this.detect(rows, context) ? 96 : 0;
    }

    static getTable() {
        return 'calendar_events';
    }

    static mapRow(row) {
        if (!row || !row.DTSTART) return null;
        if (!row.SUMMARY && !row.UID && !row.DTEND && !row.DURATION) return null;

        const calendarTzid = row._calendarTzid || null;
        const withFallbackTz = (params) => {
            if ((params && params.TZID) || !calendarTzid) return params || {};
            return { ...(params || {}), TZID: calendarTzid };
        };

        const start = ICSParser.parseDate(row.DTSTART.value, withFallbackTz(row.DTSTART.params));
        if (!start) return null;

        let endTimestamp = null;
        if (row.DTEND) {
            const end = ICSParser.parseDate(row.DTEND.value, withFallbackTz(row.DTEND.params));
            if (end) endTimestamp = end.timestamp;
        } else if (row.DURATION && row.DURATION.value) {
            const durationMs = ICSParser.parseDurationMs(row.DURATION.value);
            if (durationMs !== null) {
                endTimestamp = start.timestamp + durationMs;
            }
        }
        if (endTimestamp === null && start.allDay) {
            endTimestamp = start.timestamp + 24 * 3600 * 1000;
        }

        let recurrenceId = null;
        if (row['RECURRENCE-ID']) {
            const parsedRec = ICSParser.parseDate(
                row['RECURRENCE-ID'].value,
                withFallbackTz(row['RECURRENCE-ID'].params)
            );
            if (parsedRec) recurrenceId = parsedRec.timestamp;
        }

        let exdatesJson = null;
        const exdateEntries = row.EXDATE_LIST || (row.EXDATE ? [row.EXDATE] : []);
        if (exdateEntries.length > 0) {
            const exdates = [];
            for (const entry of exdateEntries) {
                if (!entry || !entry.value) continue;
                const exParams = withFallbackTz(entry.params);
                for (const token of entry.value.split(',')) {
                    const parsedEx = ICSParser.parseDate(token.trim(), exParams);
                    if (parsedEx) exdates.push(parsedEx.timestamp);
                }
            }
            if (exdates.length > 0) {
                exdatesJson = JSON.stringify(Array.from(new Set(exdates)).sort((a, b) => a - b));
            }
        }

        const explicitTzid = row.DTSTART.params && row.DTSTART.params.TZID ? row.DTSTART.params.TZID : null;
        const isFloatingDateTime = !start.allDay && !explicitTzid && !/Z$/i.test(row.DTSTART.value || '');
        const resolvedTzid = explicitTzid || (isFloatingDateTime ? calendarTzid : null);

        const rawTitle = row.SUMMARY && typeof row.SUMMARY.value === 'string' ? row.SUMMARY.value.trim() : '';
        const title = rawTitle !== '' ? row.SUMMARY.value : '(Busy)';

        return {
            timestamp: start.timestamp,
            end_timestamp: endTimestamp,
            uid: row.UID ? (row.UID.value || null) : null,
            recurrence_id: recurrenceId,
            title,
            description: row.DESCRIPTION ? row.DESCRIPTION.value : null,
            location: row.LOCATION ? row.LOCATION.value : null,
            all_day: start.allDay ? 1 : 0,
            status: row.STATUS ? row.STATUS.value : null,
            rrule: row.RRULE ? (row.RRULE.value || null) : null,
            exdates_json: exdatesJson,
            tzid: resolvedTzid,
            source: 'google_calendar'
        };
    }
}
