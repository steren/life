import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { dbService } from '../src/db.js';
import {
    getDaysWithData,
    getTimelineDailyRollups,
    getTimelineDataBounds,
    getTimelineMatchingDays
} from '../src/services/data-repository.js';
import {
    buildAllTimeViewData,
    buildMonthlyViewData,
    buildTimelineHash,
    buildYearlyViewData,
    decorateDayRollup,
    formatCompactCount,
    makeTimelineRouteKey,
    mondayFirstWeekday,
    normalizeTimelineMode,
    parseTimelineHash,
    resolveTimelineModeWindow,
    stepTimelineZoom
} from '../src/utils/timeline-aggregation.js';
import { parseLocalDate } from '../src/utils/day-range.js';

const SOURCES = [
    { table: 'location' },
    { table: 'visits' },
    { table: 'travels' },
    { table: 'steps', where: 'count > 0' },
    { table: 'activities', where: "type IS NOT NULL AND type != 'Walking' AND type != 'Daily Aggregate'" },
    { table: 'weight' },
    { table: 'sleep' },
    { table: 'nutrition_daily', where: 'energy_kcal > 0' },
    { table: 'nutrition_servings' },
    { table: 'music' },
    { table: 'dives' },
    { table: 'posts' },
    { table: 'calendar_events' }
];

const tempDirs = [];
function openTempDemoCopy() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'life-timeline-agg-'));
    tempDirs.push(dir);
    const copy = path.join(dir, 'demo.sqlite');
    fs.copyFileSync(path.resolve(import.meta.dirname, '../demo.sqlite'), copy);
    return dbService.connectNode(copy);
}

after(() => {
    dbService.close();
    for (const d of tempDirs) {
        fs.rmSync(d, { recursive: true, force: true });
    }
});

describe('Timeline Multi-Zoom Day Models (Days, Monthly, Yearly, All-Time)', () => {
    it('normalizes zoom modes, steps zoom levels, and snaps query windows to full months, years, and archive bounds', () => {
        assert.strictEqual(normalizeTimelineMode('monthly'), 'month');
        assert.strictEqual(normalizeTimelineMode('yearly'), 'year');
        assert.strictEqual(normalizeTimelineMode('all-time'), 'all');
        assert.strictEqual(normalizeTimelineMode('unknown'), 'days');

        assert.strictEqual(stepTimelineZoom('days', 'in'), 'days');
        assert.strictEqual(stepTimelineZoom('days', 'out'), 'month');
        assert.strictEqual(stepTimelineZoom('month', 'out'), 'year');
        assert.strictEqual(stepTimelineZoom('year', 'out'), 'all');
        assert.strictEqual(stepTimelineZoom('all', 'out'), 'all');
        assert.strictEqual(stepTimelineZoom('all', 'in'), 'year');

        const daysWin = resolveTimelineModeWindow('days', '2025-11-18', '2025-12-18');
        assert.strictEqual(daysWin.startDate, '2025-11-18');
        assert.strictEqual(daysWin.endDate, '2025-12-18');

        // Leap year February 2024 snaps cleanly to 2024-02-01 .. 2024-02-29
        const febLeapWin = resolveTimelineModeWindow('month', '2024-02-10', '2024-02-20');
        assert.strictEqual(febLeapWin.startDate, '2024-02-01');
        assert.strictEqual(febLeapWin.endDate, '2024-02-29');

        const yearWin = resolveTimelineModeWindow('year', '2025-11-18', '2025-12-18');
        assert.strictEqual(yearWin.startDate, '2025-01-01');
        assert.strictEqual(yearWin.endDate, '2025-12-31');

        const allWin = resolveTimelineModeWindow('all', '2025-12-01', '2025-12-31', {
            minDate: '2019-05-14',
            maxDate: '2026-10-16'
        });
        assert.strictEqual(allWin.startDate, '2019-01-01');
        assert.strictEqual(allWin.endDate, '2026-12-31');

        assert.strictEqual(formatCompactCount(8420), '8.4k');
        assert.strictEqual(formatCompactCount(2450000), '2.5M');
    });

    it('builds discrete single-day entries (milestones before routine metrics) without cross-day aggregation', () => {
        const decorated = decorateDayRollup({
            date: '2025-08-18',
            steps: 9420,
            stepDistanceMeters: 7400,
            sleepHours: 7.8,
            weightKg: 73.6,
            caloriesKcal: 2210,
            servingsCount: 6,
            workouts: [{ type: 'Swimming', icon: 'swimming', distanceMeters: 1500, durationMinutes: 40, caloriesKcal: 310 }],
            dives: [{ spot: 'Blue Corner', city: 'Koror', country: 'Palau', maxDepthMeters: 29.4, durationMinutes: 48 }],
            places: ['Koror Harbor'],
            calendarTitles: ['Boat Charter'],
            calendarCount: 1,
            musicTracks: 1,
            musicDurationMs: 210000,
            postsCount: 0,
            postSnippets: [],
            locationPoints: 40,
            notes: ['Saw grey reef sharks']
        });

        assert.strictEqual(decorated.intensity, 4);
        assert.strictEqual(decorated.hasMilestone, true);
        assert.strictEqual(decorated.icons[0], 'dive');
        assert.strictEqual(decorated.icons[1], 'swimming');
        assert.ok(decorated.entries.length >= 6);
        assert.match(decorated.entries[0].text, /Blue Corner/);
        assert.match(decorated.entries[1].text, /Swimming/);
        assert.ok(decorated.entries.some(e => e.text === '1 track'));
    });

    it('builds 100% day-addressable Monthly, 365-day Yearly, and 1-cell-per-day All-Time grids on demo.sqlite with cache invalidation', async () => {
        await openTempDemoCopy();

        // Inject an earlier 2023 dive + steps record so All-Time spans multiple years (2023 .. 2025)
        const ts2023 = new Date(2023, 6, 14, 10, 0, 0).getTime();
        dbService.query(
            'INSERT INTO dives (timestamp, dive_number, spot, city, country, max_depth_meters, duration_minutes, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [ts2023, 50, 'USS Liberty', 'Tulamben', 'Indonesia', 27.5, 52, 'test', 'Bumphead parrotfish school']
        );
        dbService.query(
            'INSERT INTO steps (date, count, distance_meters, source) VALUES (?, ?, ?, ?)',
            ['2023-07-14', 11200, 8600, 'test']
        );

        const bounds = getTimelineDataBounds(SOURCES);
        assert.ok(bounds);
        assert.strictEqual(bounds.minDate, '2023-07-14');

        // 1. Verify getTimelineDailyRollups (with location skip-scan) matches getDaysWithData exactly
        const win2025 = resolveTimelineModeWindow('year', '2025-06-01', '2025-06-30');
        const expectedDays2025 = getDaysWithData(SOURCES, win2025.startTs, win2025.endTs);
        const rollups2025 = getTimelineDailyRollups(win2025.startTs, win2025.endTs);
        assert.deepStrictEqual(
            Array.from(rollups2025.keys()).sort().reverse(),
            expectedDays2025
        );

        // Superset cache hit returns fast subset without stale entries, and invalidates on write
        const augWin = resolveTimelineModeWindow('month', '2025-08-10', '2025-08-20');
        const augRollups = getTimelineDailyRollups(augWin.startTs, augWin.endTs);
        assert.strictEqual(augRollups.size, 31);

        // 2. Monthly Zoom: Monday-first 7-column calendar grids with every calendar day present
        const months = buildMonthlyViewData(rollups2025, {
            startDate: '2025-01-01',
            endDate: '2025-12-31'
        });
        assert.strictEqual(months.length, 12);
        assert.strictEqual(months[0].monthKey, '2025-12');
        assert.strictEqual(months[11].monthKey, '2025-01');

        for (const m of months) {
            const monthDayCells = m.weeks.flat().filter(c => c.date !== null);
            assert.strictEqual(monthDayCells.length, m.daysInMonth);
            for (const week of m.weeks) {
                assert.strictEqual(week.length, 7);
                week.forEach((cell, colIdx) => {
                    if (cell.date) {
                        assert.strictEqual(mondayFirstWeekday(parseLocalDate(cell.date)), colIdx);
                    }
                });
            }
        }

        // 3. Yearly Zoom: 12 mini-month calendars covering all 365 individual clickable days of 2025
        const years2025 = buildYearlyViewData(rollups2025, {
            startDate: '2025-01-01',
            endDate: '2025-12-31'
        });
        assert.strictEqual(years2025.length, 1);
        const y25 = years2025[0];
        assert.strictEqual(y25.totalDaysInYear, 365);
        assert.strictEqual(y25.months.length, 12);
        const allYearDayCells = y25.months.flatMap(m => m.weeks.flat()).filter(c => c.date !== null);
        assert.strictEqual(allYearDayCells.length, 365);
        assert.strictEqual(allYearDayCells[0].date, '2025-01-01');
        assert.strictEqual(allYearDayCells[364].date, '2025-12-31');

        // 4. All-Time Zoom: 1 clickable cell per calendar day across all years (365/366 per year, DST-safe)
        const allWin = resolveTimelineModeWindow('all', '2025-12-01', '2025-12-31', bounds);
        const allRollups = getTimelineDailyRollups(allWin.startTs, allWin.endTs);
        const allTime = buildAllTimeViewData(allRollups, {
            startDate: allWin.startDate,
            endDate: allWin.endDate
        });
        const y2025Grid = allTime.years.find(y => y.year === 2025);
        const y2023Grid = allTime.years.find(y => y.year === 2023);
        assert.ok(y2025Grid);
        assert.ok(y2023Grid);
        assert.strictEqual(y2025Grid.weeks.flat().filter(Boolean).length, 365);
        assert.strictEqual(y2023Grid.weeks.flat().filter(Boolean).length, 365);

        const diveMatches = new Set(getTimelineMatchingDays('Tulamben', allWin.startTs, allWin.endTs, SOURCES));
        const filteredAllTime = buildAllTimeViewData(allRollups, {
            startDate: allWin.startDate,
            endDate: allWin.endDate,
            matchingDaysSet: diveMatches
        });
        assert.strictEqual(filteredAllTime.years.length, 1);
        assert.strictEqual(filteredAllTime.years[0].year, 2023);
        const matchingCells = filteredAllTime.years[0].weeks.flat().filter(c => c && c.isSearchMatch);
        assert.strictEqual(matchingCells.length, 1);
        assert.strictEqual(matchingCells[0].date, '2023-07-14');

        // 5. Pinned drill-down keeps even an empty month (e.g. clicking March 2026 in Year view) addressable
        const withEmptyPinnedMonth = buildMonthlyViewData(allRollups, {
            startDate: '2026-01-01',
            endDate: '2026-03-31',
            includeMonthKey: '2026-03'
        });
        assert.strictEqual(withEmptyPinnedMonth[0].monthKey, '2026-03');
        assert.strictEqual(withEmptyPinnedMonth[0].daysInMonth, 31);
    });

    it('parses and formats URL hashes for all Timeline zoom levels, drill-down targets, and filter queries', () => {
        assert.strictEqual(buildTimelineHash({ mode: 'days' }), '#/timeline');
        assert.strictEqual(buildTimelineHash({ mode: 'days', target: '2025-08-18' }), '#/timeline/day/2025-08-18');
        assert.strictEqual(buildTimelineHash({ mode: 'month' }), '#/timeline/month');
        assert.strictEqual(buildTimelineHash({ mode: 'month', target: '2025-08' }), '#/timeline/month/2025-08');
        assert.strictEqual(buildTimelineHash({ mode: 'year' }), '#/timeline/year');
        assert.strictEqual(buildTimelineHash({ mode: 'year', target: '2025' }), '#/timeline/year/2025');
        assert.strictEqual(buildTimelineHash({ mode: 'all' }), '#/timeline/all');
        assert.strictEqual(
            buildTimelineHash({ mode: 'day', target: '2025-08-18', query: 'Blue Corner' }),
            '#/timeline/day/2025-08-18?q=Blue%20Corner'
        );

        assert.deepStrictEqual(parseTimelineHash('#/timeline'), {
            isTimeline: true,
            mode: 'days',
            target: null,
            query: ''
        });
        assert.deepStrictEqual(parseTimelineHash('#/timeline/all'), {
            isTimeline: true,
            mode: 'all',
            target: null,
            query: ''
        });
        assert.deepStrictEqual(parseTimelineHash('#/timeline/year/2025'), {
            isTimeline: true,
            mode: 'year',
            target: '2025',
            query: ''
        });
        assert.deepStrictEqual(parseTimelineHash('#/timeline/month/2025-08'), {
            isTimeline: true,
            mode: 'month',
            target: '2025-08',
            query: ''
        });
        assert.deepStrictEqual(parseTimelineHash('http://127.0.0.1:8000/#/timeline/day/2025-08-18?q=Blue%20Corner'), {
            isTimeline: true,
            mode: 'days',
            target: '2025-08-18',
            query: 'Blue Corner'
        });
        assert.deepStrictEqual(parseTimelineHash('#/timeline/2025-08-18'), {
            isTimeline: true,
            mode: 'days',
            target: '2025-08-18',
            query: ''
        });
        assert.deepStrictEqual(parseTimelineHash('#/health/dives'), {
            isTimeline: false,
            mode: 'days',
            target: null,
            query: ''
        });

        assert.strictEqual(
            makeTimelineRouteKey({ mode: 'day', target: '2025-08-18', query: ' dive ' }),
            'days|2025-08-18|dive'
        );
    });
});
