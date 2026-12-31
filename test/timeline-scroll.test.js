import { test } from 'node:test';
import assert from 'node:assert';

import {
    estimatePendingHeight,
    computeMonthMarkers,
    estimateUnrenderedDateAtOffset
} from '../src/utils/timeline-scroll.js';

test('estimatePendingHeight extrapolates from the days rendered so far', () => {
    // 10 days taking 2000px average 200px per day, 40 days left to render.
    assert.strictEqual(estimatePendingHeight(2000, 10, 40), 8000);
    assert.strictEqual(estimatePendingHeight(1500, 10, 5), 750);
    assert.strictEqual(estimatePendingHeight(100, 3, 1), 33);
});

test('estimatePendingHeight reserves nothing without days left or measurements', () => {
    assert.strictEqual(estimatePendingHeight(2000, 10, 0), 0);
    assert.strictEqual(estimatePendingHeight(2000, 10, -1), 0);
    assert.strictEqual(estimatePendingHeight(2000, 0, 40), 0);
    assert.strictEqual(estimatePendingHeight(0, 10, 40), 0);
});

test('the reserved height keeps the total close to the fully rendered timeline', () => {
    const dayHeights = Array.from({ length: 50 }, (_, i) => 150 + (i % 7) * 30);
    const fullHeight = dayHeights.reduce((sum, height) => sum + height, 0);

    // Estimating after each batch should stay within a reasonable margin of the final height.
    for (let rendered = 10; rendered < dayHeights.length; rendered += 10) {
        const renderedHeight = dayHeights.slice(0, rendered).reduce((sum, height) => sum + height, 0);
        const estimated = renderedHeight + estimatePendingHeight(renderedHeight, rendered, dayHeights.length - rendered);
        assert.ok(Math.abs(estimated - fullHeight) / fullHeight < 0.1, `estimate ${estimated} should be close to ${fullHeight}`);
    }
});

test('computeMonthMarkers builds month chips for the entire range before scrolling past the first chunk', () => {
    // Build a 12-month descending date list (2026-12-30 down to 2026-01-01, 364 days)
    const days = [];
    const start = new Date(2026, 11, 30, 12, 0, 0);
    for (let i = 0; i < 364; i++) {
        const d = new Date(start.getTime() - i * 86400000);
        const yyyy = d.getFullYear();
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const dd = String(d.getDate()).padStart(2, '0');
        days.push(`${yyyy}-${mm}-${dd}`);
    }

    // Initial state before any scrolling: only the first 10 days (all in Dec 2026) are rendered
    const loadedDays = 10;
    const dayHeight = 220;
    const firstTop = 40;
    const renderedOffsetsByDate = new Map();
    for (let i = 0; i < loadedDays; i++) {
        renderedOffsetsByDate.set(days[i], firstTop + i * dayHeight);
    }
    const renderedBottom = firstTop + loadedDays * dayHeight; // 2240
    const pendingHeight = estimatePendingHeight(renderedBottom - firstTop, loadedDays, days.length - loadedDays);
    const totalHeight = renderedBottom + pendingHeight + 40;
    const viewHeight = 850;

    const markers = computeMonthMarkers({
        days,
        loadedDays,
        renderedOffsetsByDate,
        firstTop,
        renderedBottom,
        totalHeight,
        viewHeight,
        formatMonthLabel: (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
    });

    // All 12 months of 2026 should be present immediately on initial render, before scrolling!
    assert.strictEqual(markers.length, 12);
    assert.strictEqual(markers[0].label, '2026-12');
    assert.strictEqual(markers[0].date, '2026-12-30');
    assert.strictEqual(markers[1].label, '2026-11');
    assert.strictEqual(markers[1].date, '2026-11-30');
    assert.strictEqual(markers[11].label, '2026-01');
    assert.strictEqual(markers[11].date, '2026-01-31');

    // Percentages must be strictly increasing within [3, 97] with no collisions
    for (let i = 1; i < markers.length; i++) {
        assert.ok(markers[i].pct > markers[i - 1].pct, 'markers must increase monotonically down the rail');
    }
});

test('computeMonthMarkers returns empty array when content fits without scrolling and filters collisions on short viewports', () => {
    const days = ['2026-12-10', '2026-11-10', '2026-10-10', '2026-09-10'];
    const renderedOffsetsByDate = new Map([['2026-12-10', 20]]);

    // Fits inside viewport -> no chips
    assert.deepStrictEqual(computeMonthMarkers({
        days,
        loadedDays: 1,
        renderedOffsetsByDate,
        firstTop: 20,
        renderedBottom: 220,
        totalHeight: 800,
        viewHeight: 800
    }), []);

    // Very short viewport (80px tall with 25px min gap -> at most 3 non-overlapping chips)
    const cramped = computeMonthMarkers({
        days,
        loadedDays: 1,
        renderedOffsetsByDate,
        firstTop: 20,
        renderedBottom: 220,
        totalHeight: 1200,
        viewHeight: 80,
        minMarkerGapPx: 25
    });
    assert.ok(cramped.length > 0 && cramped.length < days.length);
});

test('estimateUnrenderedDateAtOffset interpolates across the virtualized spacer', () => {
    const days = ['2026-12-30', '2026-11-15', '2026-10-01', '2026-08-15', '2026-07-01'];
    assert.strictEqual(estimateUnrenderedDateAtOffset({
        days,
        loadedDays: 1,
        offsetBelowRendered: 0,
        spacerHeight: 400
    }), '2026-11-15');
    assert.strictEqual(estimateUnrenderedDateAtOffset({
        days,
        loadedDays: 1,
        offsetBelowRendered: 210,
        spacerHeight: 400
    }), '2026-08-15');
    assert.strictEqual(estimateUnrenderedDateAtOffset({
        days,
        loadedDays: 1,
        offsetBelowRendered: 999,
        spacerHeight: 400
    }), '2026-07-01');
});
