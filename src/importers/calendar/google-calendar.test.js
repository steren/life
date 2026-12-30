import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

import { GoogleCalendarImporter } from './google-calendar.js';
import { ICSParser } from '../../utils/ics-parser.js';

const samplePath = path.resolve(import.meta.dirname, '../../../data-samples/calendar/google/personal-calendar.ics');
const sampleContent = fs.readFileSync(samplePath, 'utf-8');

test('ICSParser parses every VEVENT of the sample file', () => {
    const rows = ICSParser.parse(sampleContent);
    assert.strictEqual(rows.length, 10);
    for (const row of rows) {
        assert.ok(row.DTSTART, 'every event should have a DTSTART');
        assert.ok(row.SUMMARY, 'every event should have a SUMMARY');
    }
});

test('ICSParser unfolds continuation lines and unescapes text', () => {
    const rows = ICSParser.parse(sampleContent);
    const tahoe = rows.find(r => r.SUMMARY.value === 'Vacation: Tahoe');
    assert.ok(tahoe);
    assert.ok(tahoe.DESCRIPTION.value.includes('remember to pick up the rental skis'));
    assert.strictEqual(rows[0].LOCATION.value, '123 Main St, Palo Alto, CA');
    assert.ok(rows[0].DESCRIPTION.value.includes('\nBring insurance card.'));
});

test('detect recognizes parsed ICS events', () => {
    const rows = ICSParser.parse(sampleContent);
    assert.strictEqual(GoogleCalendarImporter.detect(rows), true);
    assert.strictEqual(GoogleCalendarImporter.detect([]), false);
    assert.strictEqual(GoogleCalendarImporter.detect([{ 'TYPE': 'Electric usage' }]), false);
});

test('mapRow resolves IANA TZID independently of host timezone and maps EXDATE / RECURRENCE-ID', () => {
    const rows = ICSParser.parse(sampleContent);
    const mapped = GoogleCalendarImporter.mapRow(rows[0]);

    assert.strictEqual(mapped.title, 'Dentist appointment');
    assert.strictEqual(mapped.uid, 'demo-event-0001@google.com');
    assert.strictEqual(mapped.tzid, 'America/Los_Angeles');
    assert.strictEqual(mapped.location, '123 Main St, Palo Alto, CA');
    assert.strictEqual(mapped.all_day, 0);
    assert.strictEqual(mapped.status, 'CONFIRMED');
    assert.strictEqual(mapped.source, 'google_calendar');
    // 2025-01-14 10:00:00 in America/Los_Angeles (PST = UTC-8) is 18:00:00 UTC
    assert.strictEqual(mapped.timestamp, Date.UTC(2025, 0, 14, 18, 0, 0));
    assert.strictEqual(mapped.end_timestamp, Date.UTC(2025, 0, 14, 19, 0, 0));

    // Verify Europe/Paris CEST (UTC+2) resolution + multi-line EXDATE
    const icsText = [
        'BEGIN:VCALENDAR',
        'BEGIN:VEVENT',
        'UID:paris-standup@example.com',
        'DTSTART;TZID=Europe/Paris:20250602T090000',
        'DTEND;TZID=Europe/Paris:20250602T093000',
        'RRULE:FREQ=WEEKLY;COUNT=4',
        'EXDATE;TZID=Europe/Paris:20250609T090000',
        'EXDATE;TZID=Europe/Paris:20250616T090000',
        'SUMMARY:Paris Standup',
        'END:VEVENT',
        'END:VCALENDAR'
    ].join('\r\n');
    const parsed = ICSParser.parse(icsText);
    const parisEvent = GoogleCalendarImporter.mapRow(parsed[0]);
    assert.strictEqual(parisEvent.timestamp, Date.UTC(2025, 5, 2, 7, 0, 0));
    assert.deepStrictEqual(JSON.parse(parisEvent.exdates_json), [
        Date.UTC(2025, 5, 9, 7, 0, 0),
        Date.UTC(2025, 5, 16, 7, 0, 0)
    ]);
});

test('mapRow maps an all-day event with exclusive DTEND', () => {
    const rows = ICSParser.parse(sampleContent);
    const tahoe = rows.find(r => r.SUMMARY.value === 'Vacation: Tahoe');
    const mapped = GoogleCalendarImporter.mapRow(tahoe);

    assert.strictEqual(mapped.all_day, 1);
    assert.strictEqual(mapped.uid, 'demo-event-0003@google.com');
    assert.strictEqual(mapped.timestamp, new Date(2025, 2, 10).getTime());
    assert.strictEqual(mapped.end_timestamp, new Date(2025, 2, 15).getTime());
});

test('mapRow maps a UTC event', () => {
    const rows = ICSParser.parse(sampleContent);
    const sync = rows.find(r => r.SUMMARY.value === 'Team sync (video call)');
    const mapped = GoogleCalendarImporter.mapRow(sync);

    assert.strictEqual(mapped.all_day, 0);
    assert.strictEqual(mapped.timestamp, Date.UTC(2025, 3, 22, 16, 0, 0));
    assert.ok(mapped.location === '' || mapped.location === null);
});

test('mapRow returns null for rows without a start or summary', () => {
    assert.strictEqual(GoogleCalendarImporter.mapRow({}), null);
    assert.strictEqual(GoogleCalendarImporter.mapRow({ DTSTART: { value: 'garbage' }, SUMMARY: { value: 'x' } }), null);
});

test('uses calendar X-WR-TIMEZONE for floating DTSTART, computes DURATION, and titles private/busy blocks', () => {
    const icsText = [
        'BEGIN:VCALENDAR',
        'X-WR-TIMEZONE:Europe/Paris',
        'BEGIN:VEVENT',
        'UID:floating-paris@example.com',
        'DTSTART:20250602T090000',
        'DURATION:PT1H30M',
        'END:VEVENT',
        'END:VCALENDAR'
    ].join('\r\n');
    const parsed = ICSParser.parse(icsText);
    const mapped = GoogleCalendarImporter.mapRow(parsed[0]);
    // 09:00 Europe/Paris CEST (UTC+2) -> 07:00 UTC, +1h30m -> 08:30 UTC
    assert.strictEqual(mapped.timestamp, Date.UTC(2025, 5, 2, 7, 0, 0));
    assert.strictEqual(mapped.end_timestamp, Date.UTC(2025, 5, 2, 8, 30, 0));
    assert.strictEqual(mapped.tzid, 'Europe/Paris');
    assert.strictEqual(mapped.title, '(Busy)');
});
