import { parseLocalDate } from './day-range.js';

/**
 * Helpers keeping the timeline scrollbar and month jump chips sized to the
 * whole selected range, even though days are rendered in batches as the user scrolls.
 */

/**
 * Height to reserve below the rendered days so the scrollbar already accounts
 * for the days still to be rendered.
 * @param {number} renderedHeight height taken by the days rendered so far, in pixels
 * @param {number} renderedDays number of days rendered so far
 * @param {number} pendingDays number of days left to render
 * @returns {number} height to reserve, in pixels
 */
export function estimatePendingHeight(renderedHeight, renderedDays, pendingDays) {
    if (pendingDays <= 0 || renderedDays <= 0 || renderedHeight <= 0) return 0;
    return Math.round((renderedHeight / renderedDays) * pendingDays);
}

/**
 * Computes non-overlapping month jump markers across the entire `days` list
 * (combining exact measured offsets for already-rendered days with extrapolated
 * offsets inside the virtualized spacer for days not yet rendered).
 *
 * @param {object} params
 * @param {string[]} params.days all `'YYYY-MM-DD'` days with data, most recent first
 * @param {number} params.loadedDays count of days from `days` loaded so far
 * @param {Map<string, number>} params.renderedOffsetsByDate measured `top` (px) for rendered days
 * @param {number} params.firstTop measured `top` (px) of the first rendered day
 * @param {number} params.renderedBottom measured `bottom` (px) of the last rendered day
 * @param {number} params.totalHeight scroll container `scrollHeight` (px)
 * @param {number} params.viewHeight scroll container `clientHeight` (px)
 * @param {number} [params.minMarkerGapPx=25] minimum vertical pixel spacing between chips
 * @param {(dateObj: Date) => string} [params.formatMonthLabel] optional label formatter
 * @returns {Array<{ date: string, index: number, monthKey: string, label: string, top: number, pct: number }>}
 */
export function computeMonthMarkers({
    days,
    loadedDays,
    renderedOffsetsByDate,
    firstTop,
    renderedBottom,
    totalHeight,
    viewHeight,
    minMarkerGapPx = 25,
    formatMonthLabel = (d) => d.toLocaleDateString(undefined, { month: 'short', year: '2-digit' })
}) {
    if (
        !Array.isArray(days) ||
        days.length === 0 ||
        !(renderedOffsetsByDate instanceof Map) ||
        renderedOffsetsByDate.size === 0 ||
        !(totalHeight > viewHeight) ||
        !(viewHeight > 0)
    ) {
        return [];
    }

    const renderedCount = renderedOffsetsByDate.size;
    const renderedHeight = Math.max(0, renderedBottom - firstTop);
    const avgDayHeight = renderedCount > 0 && renderedHeight > 0
        ? renderedHeight / renderedCount
        : 0;

    const effectiveLoaded = Math.max(0, Math.min(days.length, loadedDays || renderedCount));
    const monthsSeen = new Set();
    const candidates = [];

    for (let i = 0; i < days.length; i++) {
        const dateStr = days[i];
        if (!dateStr) continue;

        const d = parseLocalDate(dateStr);
        const monthKey = `${d.getFullYear()}-${d.getMonth()}`;
        if (monthsSeen.has(monthKey)) continue;
        monthsSeen.add(monthKey);

        let rawTop;
        if (renderedOffsetsByDate.has(dateStr)) {
            rawTop = renderedOffsetsByDate.get(dateStr);
        } else {
            const unrenderedBefore = Math.max(0, i - effectiveLoaded);
            rawTop = renderedBottom + unrenderedBefore * avgDayHeight;
        }

        const top = Math.max(0, Math.min(totalHeight, rawTop));
        const pct = Math.min(97, Math.max(3, (top / totalHeight) * 100));

        candidates.push({
            date: dateStr,
            index: i,
            monthKey,
            label: formatMonthLabel(d),
            top,
            pct
        });
    }

    candidates.sort((a, b) => a.pct - b.pct);

    const minGapPct = (minMarkerGapPx / viewHeight) * 100;
    const visible = [];
    let lastPct = -Infinity;

    for (const marker of candidates) {
        if (marker.pct - lastPct > minGapPct) {
            visible.push(marker);
            lastPct = marker.pct;
        }
    }

    return visible;
}

/**
 * Estimates which unrendered day corresponds to a vertical offset inside the
 * virtualized spacer below the last rendered `<timeline-day>`.
 *
 * @param {object} params
 * @param {string[]} params.days all `'YYYY-MM-DD'` days with data, most recent first
 * @param {number} params.loadedDays count of days loaded so far
 * @param {number} params.offsetBelowRendered pixels below the last rendered day's bottom
 * @param {number} params.spacerHeight current reserved spacer height in pixels
 * @returns {string|null}
 */
export function estimateUnrenderedDateAtOffset({
    days,
    loadedDays,
    offsetBelowRendered,
    spacerHeight
}) {
    if (!Array.isArray(days) || days.length === 0) return null;
    if (loadedDays >= days.length || !(spacerHeight > 0)) {
        return days[Math.min(days.length - 1, Math.max(0, loadedDays - 1))] || null;
    }
    const pendingCount = days.length - loadedDays;
    const ratio = Math.max(0, Math.min(0.999999, offsetBelowRendered / spacerHeight));
    const index = loadedDays + Math.floor(ratio * pendingCount);
    return days[Math.min(days.length - 1, index)];
}
