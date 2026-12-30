import { BaseImporter } from '../base-importer.js';
import { ICSParser } from '../../utils/ics-parser.js';

/**
 * Imports Google Calendar / iCalendar (.ics) exports, preserving UID, IANA TZID,
 * RRULE recurrence specifications, EXDATE exception dates, and RECURRENCE-ID overrides.
 */
export class GoogleCalendarImporter extends BaseImporter {
    static get source() {
        return 'google_calendar';
    }

    static detect(rows) {
        if (!rows || !Array.isArray(rows) || rows.length === 0) return false;
        const first = rows[0];
        return typeof first === 'object' && 'DTSTART' in first && 'SUMMARY' in first;
    }

    static getTable() {
        return 'calendar_events';
    }

    static mapRow(row) {
        if (!row.DTSTART || !row.SUMMARY) return null;

        const start = ICSParser.parseDate(row.DTSTART.value, row.DTSTART.params);
        if (!start) return null;

        let endTimestamp = null;
        if (row.DTEND) {
            const end = ICSParser.parseDate(row.DTEND.value, row.DTEND.params);
            if (end) endTimestamp = end.timestamp;
        }
        if (endTimestamp === null && start.allDay) {
            endTimestamp = start.timestamp + 24 * 3600 * 1000;
        }

        let recurrenceId = null;
        if (row['RECURRENCE-ID']) {
            const parsedRec = ICSParser.parseDate(row['RECURRENCE-ID'].value, row['RECURRENCE-ID'].params);
            if (parsedRec) recurrenceId = parsedRec.timestamp;
        }

        let exdatesJson = null;
        const exdateEntries = row.EXDATE_LIST || (row.EXDATE ? [row.EXDATE] : []);
        if (exdateEntries.length > 0) {
            const exdates = [];
            for (const entry of exdateEntries) {
                if (!entry || !entry.value) continue;
                for (const token of entry.value.split(',')) {
                    const parsedEx = ICSParser.parseDate(token.trim(), entry.params);
                    if (parsedEx) exdates.push(parsedEx.timestamp);
                }
            }
            if (exdates.length > 0) {
                exdatesJson = JSON.stringify(Array.from(new Set(exdates)).sort((a, b) => a - b));
            }
        }

        return {
            timestamp: start.timestamp,
            end_timestamp: endTimestamp,
            uid: row.UID ? (row.UID.value || null) : null,
            recurrence_id: recurrenceId,
            title: row.SUMMARY.value,
            description: row.DESCRIPTION ? row.DESCRIPTION.value : null,
            location: row.LOCATION ? row.LOCATION.value : null,
            all_day: start.allDay ? 1 : 0,
            status: row.STATUS ? row.STATUS.value : null,
            rrule: row.RRULE ? (row.RRULE.value || null) : null,
            exdates_json: exdatesJson,
            tzid: (row.DTSTART.params && row.DTSTART.params.TZID) ? row.DTSTART.params.TZID : null,
            source: 'google_calendar'
        };
    }
}
