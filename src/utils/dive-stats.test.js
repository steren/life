import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbService } from '../db.js';
import { getDiveLogs, insertRecord } from '../services/data-repository.js';
import {
    buildCumulativeDiveSeries,
    buildDiveRecordFromForm,
    colorWithAlpha,
    computeNextDiveNumber,
    findRecentSpotDefaults,
    formatCumulativeTickLabel,
    formatDiveScatterTooltip
} from './dive-stats.js';

const tempDirs = [];
after(() => {
    dbService.close();
    for (const dir of tempDirs) {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

describe('Cumulative Dives calendar time-series builder', () => {
    it('renders multi-decade dive histories over real calendar months with flat plateaus across dry years', () => {
        // Reproduces the 31-year 1995..2026 pattern: 2 dives in Nov 1995, 8-year gap, 5 dives in Aug 2003, 3 dives in Nov 2016
        const dives = [
            { timestamp: new Date(1995, 10, 7, 10, 0).getTime() },
            { timestamp: new Date(1995, 10, 8, 14, 0).getTime() },
            { timestamp: new Date(2003, 7, 13, 9, 0).getTime() },
            { timestamp: new Date(2003, 7, 13, 15, 0).getTime() },
            { timestamp: new Date(2003, 7, 14, 10, 0).getTime() },
            { timestamp: new Date(2003, 7, 15, 10, 0).getTime() },
            { timestamp: new Date(2003, 7, 16, 10, 0).getTime() },
            { timestamp: new Date(2016, 10, 15, 9, 30).getTime() },
            { timestamp: new Date(2016, 10, 16, 11, 0).getTime() },
            { timestamp: new Date(2016, 10, 17, 10, 0).getTime() }
        ];

        const series = buildCumulativeDiveSeries(dives, {
            startDate: '1995-11-07',
            endDate: '2026-12-30'
        });

        assert.strictEqual(series.resolution, 'monthly');
        assert.strictEqual(series.priorCount, 0);
        assert.strictEqual(series.finalCount, 10);
        assert.strictEqual(series.labels[0], '1995-11');
        assert.strictEqual(series.values[0], 2);

        // Between Dec 1995 and Jul 2003 (92 dry months), cumulative count stays flat at 2 (not a diagonal slope!)
        const jun1999Idx = series.labels.indexOf('1999-06');
        const jul2003Idx = series.labels.indexOf('2003-07');
        const aug2003Idx = series.labels.indexOf('2003-08');
        assert.ok(jun1999Idx > 0 && jul2003Idx > jun1999Idx && aug2003Idx === jul2003Idx + 1);
        assert.strictEqual(series.values[jun1999Idx], 2);
        assert.strictEqual(series.values[jul2003Idx], 2);
        assert.strictEqual(series.values[aug2003Idx], 7);
        assert.strictEqual(series.addedCounts[aug2003Idx], 5);

        // Flat at 7 until Nov 2016, then steps to 10 and holds at 10 through Dec 2026
        const oct2016Idx = series.labels.indexOf('2016-10');
        const nov2016Idx = series.labels.indexOf('2016-11');
        assert.strictEqual(series.values[oct2016Idx], 7);
        assert.strictEqual(series.values[nov2016Idx], 10);
        assert.strictEqual(series.values[series.values.length - 1], 10);

        // Multi-year tick labels shorten cleanly to 4-digit years
        assert.strictEqual(formatCumulativeTickLabel('2003-08', series.spanDays), '2003');
    });

    it('carries forward prior dives when zoomed into a sub-range and groups same-day dives accurately', () => {
        const dives = [
            { timestamp: new Date(2020, 5, 10, 10, 0).getTime() },
            { timestamp: new Date(2022, 8, 1, 10, 0).getTime() },
            { timestamp: new Date(2025, 6, 18, 9, 0).getTime() },
            { timestamp: new Date(2025, 6, 18, 14, 0).getTime() }
        ];

        const yearly = buildCumulativeDiveSeries(dives, {
            startDate: '2025-01-01',
            endDate: '2025-12-31'
        });

        assert.strictEqual(yearly.resolution, 'daily');
        assert.strictEqual(yearly.priorCount, 2);
        assert.strictEqual(yearly.values[0], 2); // Jan 1 starts at 2 prior dives

        const jul17Idx = yearly.labels.indexOf('2025-07-17');
        const jul18Idx = yearly.labels.indexOf('2025-07-18');
        assert.strictEqual(yearly.values[jul17Idx], 2);
        assert.strictEqual(yearly.values[jul18Idx], 4); // Both dives on July 18 step together
        assert.strictEqual(yearly.addedCounts[jul18Idx], 2);
        assert.strictEqual(yearly.finalCount, 4);
        assert.strictEqual(formatCumulativeTickLabel('2025-07-18', yearly.spanDays), '2025-07');

        // Single specific-date zoom uses hourly buckets across the 24 hours of that day
        const singleDay = buildCumulativeDiveSeries(dives, {
            startDate: '2025-07-18',
            endDate: '2025-07-18'
        });
        assert.strictEqual(singleDay.resolution, 'hourly');
        assert.strictEqual(singleDay.labels.length, 24);
        assert.strictEqual(singleDay.priorCount, 2);
        assert.strictEqual(singleDay.values[8], 2);  // 08:00 -> still 2
        assert.strictEqual(singleDay.values[9], 3);  // 09:00 -> morning dive #3
        assert.strictEqual(singleDay.values[14], 4); // 14:00 -> afternoon dive #4
        assert.strictEqual(formatCumulativeTickLabel(singleDay.labels[9], singleDay.spanDays), '09:00');
    });

    it('converts resolved hex and rgb theme colors to translucent rgba fills', () => {
        assert.strictEqual(colorWithAlpha('#5199b2', 0.16), 'rgba(81, 153, 178, 0.16)');
        assert.strictEqual(colorWithAlpha('rgb(150, 213, 235)', 0.2), 'rgba(150, 213, 235, 0.2)');
    });

    it('formats rich Depth vs Time scatter tooltips with dive number, date, spot, temps, center, buddies, and notes', () => {
        const tip = formatDiveScatterTooltip(
            {
                dive_number: 109,
                timestamp: new Date(2025, 7, 18, 19, 0).getTime(),
                spot: 'Manta Heaven',
                city: 'Kona',
                region: 'Hawaii',
                country: 'USA',
                max_depth_meters: 11.6,
                duration_minutes: 50,
                bottom_temp_c: 24,
                surface_temp_c: 26,
                dive_type: 'Exploration',
                center: 'Big Island Divers',
                note: 'Amazing dive! Saw a turtle and several reef sharks.'
            },
            { partners: ['Anne', '2 N2'] }
        );

        assert.strictEqual(tip.header, 'Dive #109 · 2025-08-18');
        assert.deepStrictEqual(tip.lines, [
            'Manta Heaven — Kona, USA',
            '11.6 m · 50 min · 24 / 26 °C',
            'Exploration · Big Island Divers · with Anne',
            'Amazing dive! Saw a turtle and several reef sharks.'
        ]);

        // Deduplicates identical spot/city names and truncates long notes cleanly
        const compactTip = formatDiveScatterTooltip({
            dive_number: 42,
            timestamp: new Date(2016, 10, 15, 10, 0).getTime(),
            spot: 'Blue Hole',
            city: 'Blue Hole',
            country: 'Belize',
            max_depth_meters: 40,
            duration_minutes: 26,
            bottom_temp_c: 27,
            surface_temp_c: 27,
            note: 'A very long observation about stalactites and reef sharks deep inside the sinkhole cavern wall'
        });
        assert.strictEqual(compactTip.header, 'Dive #42 · 2016-11-15');
        assert.strictEqual(compactTip.lines[0], 'Blue Hole — Belize');
        assert.strictEqual(compactTip.lines[1], '40 m · 26 min · 27 °C');
        assert.ok(compactTip.lines[2].endsWith('…') && compactTip.lines[2].length <= 56);
    });

    it('computes next dive number, autofills spot location/coordinates, validates constraints, and inserts into SQLite', async () => {
        const existing = [
            {
                id: 1,
                timestamp: new Date(2025, 7, 18, 10, 0).getTime(),
                dive_number: 109,
                spot: 'Manta Heaven',
                city: 'Kona',
                region: 'Hawaii',
                country: 'USA',
                center: 'Big Island Divers',
                lat: 19.6399,
                lng: -155.9969,
                source: 'manual'
            }
        ];

        assert.strictEqual(computeNextDiveNumber([]), 1);
        assert.strictEqual(computeNextDiveNumber(existing), 110);

        const spotDefaults = findRecentSpotDefaults('manta heaven', existing);
        assert.deepStrictEqual(spotDefaults, {
            city: 'Kona',
            region: 'Hawaii',
            country: 'USA',
            center: 'Big Island Divers',
            lat: 19.6399,
            lng: -155.9969
        });

        // Builds normalized record, inheriting existing spot coordinates when lat/lng are left blank
        const record = buildDiveRecordFromForm(
            {
                date: '2025-08-19',
                time: '09:30',
                dive_number: '110',
                spot: 'Manta Heaven',
                city: 'Kona',
                region: 'Hawaii',
                country: 'USA',
                max_depth_meters: '18.4',
                duration_minutes: '52',
                bottom_temp_c: '24.5',
                surface_temp_c: '26',
                dive_type: 'Exploration',
                center: 'Big Island Divers',
                divers: 'Anne, Marc',
                total_divers: '3',
                note: 'Spotted two manta rays!'
            },
            existing
        );

        assert.strictEqual(record.dive_number, 110);
        assert.strictEqual(record.lat, 19.6399);
        assert.strictEqual(record.lng, -155.9969);
        assert.strictEqual(record.divers, '["Anne","Marc"]');
        assert.strictEqual(record.source, 'manual');

        // Rejects invalid dates, partial coordinates, negative depth, and duplicate manual dive numbers
        assert.throws(() => buildDiveRecordFromForm({ date: '2025-02-30' }), /valid calendar date/i);
        assert.throws(() => buildDiveRecordFromForm({ date: '2025-08-19', lat: '19.6', lng: '' }), /both Latitude and Longitude/i);
        assert.throws(() => buildDiveRecordFromForm({ date: '2025-08-19', max_depth_meters: '-5' }), /at least 0/i);
        assert.throws(() => buildDiveRecordFromForm({ date: '2025-08-19', dive_number: '109' }, existing), /already exists/i);

        // Persists cleanly into SQLite dives table and queries back via getDiveLogs
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'life-add-dive-'));
        tempDirs.push(dir);
        await dbService.connectNode(path.join(dir, 'dives.sqlite'));
        insertRecord('dives', record);

        const savedLogs = getDiveLogs({ startDate: '2025-08-19', endDate: '2025-08-19' });
        assert.strictEqual(savedLogs.length, 1);
        assert.strictEqual(savedLogs[0].dive_number, 110);
        assert.strictEqual(savedLogs[0].spot, 'Manta Heaven');
        assert.strictEqual(savedLogs[0].max_depth_meters, 18.4);
        assert.strictEqual(savedLogs[0].note, 'Spotted two manta rays!');
    });
});
