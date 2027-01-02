import * as dataRepository from '../services/data-repository.js';
import { DataView } from '../components/data-view/data-view.js';
import '../components/timeline-day.js';
import { getDaysWindow, toDayKey } from '../utils/day-range.js';
import { escapeHtml } from '../utils/html.js';
import { highlightSearchHtml, tokenizeSearchQuery } from '../utils/search.js';
import {
    buildAllTimeViewData,
    buildMonthlyViewData,
    buildTimelineHash,
    buildYearlyViewData,
    daysInMonth,
    decorateDayRollup,
    makeTimelineRouteKey,
    MONTH_LONG_LABELS,
    normalizeTimelineMode,
    parseTimelineHash,
    resolveTimelineModeWindow,
    stepTimelineZoom,
    TIMELINE_MODES,
    WEEKDAY_NARROW_LABELS,
    WEEKDAY_SHORT_LABELS
} from '../utils/timeline-aggregation.js';
import {
    estimatePendingHeight,
    computeMonthMarkers,
    estimateUnrenderedDateAtOffset
} from '../utils/timeline-scroll.js';

// Tables feeding the timeline, with the condition qualifying a row as an event.
const TIMELINE_SOURCES = [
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
    { table: 'orders' },
    { table: 'calendar_events' },
    { table: 'heart', where: "ecg_afib_result IS NOT NULL AND TRIM(ecg_afib_result) != ''" }
];

// Progressive virtualization batch sizes per zoom level so initial paint stays < 6ms even on multi-decade archives.
const DAYS_PER_CHUNK = 10;
const MONTHS_PER_CHUNK = 3;
const YEARS_PER_CHUNK = 2;
const ALLTIME_YEARS_PER_CHUNK = 8;

// Maximum days loaded synchronously per frame when jumping far down the timeline via a month chip or day click.
const MAX_JUMP_DAYS_PER_FRAME = 500;

const ZOOM_LEVEL_LABELS = {
    days: 'Days',
    month: 'Monthly',
    year: 'Yearly',
    all: 'All-Time'
};

// How close to the end of the timeline the user must scroll to trigger the next batch.
const LOAD_MORE_MARGIN_PX = 600;

// Maximum discrete day items displayed inside a single Monthly calendar day cell before "+N more".
const MAX_MONTH_CELL_ENTRIES = 3;

export class TimelineView extends DataView {
    constructor() {
        super();
        this.viewMode = 'days';
        this._useFullArchiveInAll = true;
        this.days = [];
        this.loadedDays = 0;
        this._periodItems = [];
        this._loadedPeriods = 0;
        this._periodMatchingDaysSet = null;
        this._periodSearchTokens = [];
        this._decoratedDayMap = new Map();
        this._sortedActiveDays = [];
        this._pinnedDay = null;
        this._pinnedMonthKey = null;
        this._pinnedYear = null;
        this._appliedRouteKey = null;
        this._navGen = 0;
        this.isLoadingChunk = false;
        this.sentinel = null;
        this.sentinelObserver = null;
        this.spacer = null;
        this._resizeObserver = null;
        this._loadGen = 0;
        this._scrollRafId = 0;
        this._periodStatsText = '';
        this._suppressRangeReload = false;
        this.searchQuery = '';
        this.highlightQuery = '';
        this._searchDebounceTimer = null;
        this._highlightClearTimer = null;
        this._activeLoadPromise = null;
    }

    connectedCallback() {
        super.connectedCallback();
        this.render();
    }

    onDateRangeChanged() {
        if (this._suppressRangeReload) return;
        if (this.viewMode === 'all') {
            this._useFullArchiveInAll = false;
        }
        this._activeLoadPromise = this.loadData();
    }

    _readCurrentHashRoute() {
        if (typeof window !== 'undefined' && window.location?.hash) {
            const parsed = parseTimelineHash(window.location.hash);
            if (parsed.isTimeline) {
                return {
                    mode: parsed.mode,
                    target: parsed.target,
                    query: parsed.query
                };
            }
        }
        return {
            mode: this.viewMode || 'days',
            target: null,
            query: this.searchQuery || ''
        };
    }

    _getCanonicalTarget(mode = this.viewMode) {
        if (mode === 'days') return this._pinnedDay || null;
        if (mode === 'month') return this._pinnedMonthKey || null;
        if (mode === 'year' || mode === 'all') {
            return Number.isFinite(this._pinnedYear) ? String(this._pinnedYear) : null;
        }
        return null;
    }

    _commitUrlHash(route, { replace = false } = {}) {
        const nextHash = buildTimelineHash(route);
        this._appliedRouteKey = makeTimelineRouteKey(route);
        if (typeof window === 'undefined' || window.location.hash === nextHash) {
            return;
        }
        if (replace && window.history?.replaceState) {
            window.history.replaceState(null, '', nextHash);
        } else {
            // Assigning window.location.hash pushes a real browser history entry so Back/Forward works.
            window.location.hash = nextHash;
        }
    }

    /**
     * Updates the current history entry in-place with the month/year the user drilled down from
     * when the current URL has no explicit target yet (e.g. scrolled down on `#/timeline/month`
     * to August 2025 before clicking a day), so Browser Back returns to that exact month/year.
     */
    _checkpointParentScrollContext(childTarget) {
        if (typeof window === 'undefined' || !window.history?.replaceState || !childTarget) return;
        const current = parseTimelineHash(window.location.hash);
        if (!current.isTimeline || current.target) return;

        const targetStr = String(childTarget);
        if (this.viewMode === 'month' && /^\d{4}-\d{2}/.test(targetStr)) {
            const monthKey = targetStr.slice(0, 7);
            this._commitUrlHash({ mode: 'month', target: monthKey, query: this.searchQuery }, { replace: true });
        } else if (this.viewMode === 'year' && /^\d{4}/.test(targetStr)) {
            const yearKey = targetStr.slice(0, 4);
            this._commitUrlHash({ mode: 'year', target: yearKey, query: this.searchQuery }, { replace: true });
        }
    }

    loadSubView() {
        const route = this._readCurrentHashRoute();
        const key = makeTimelineRouteKey(route);
        if (this._appliedRouteKey === key && this._activeLoadPromise) {
            return this._activeLoadPromise;
        }
        return this._applyTimelineRoute(route, { updateHash: false, scrollTop: !route.target });
    }

    _findVisibleScrollContext() {
        const container = this.getScrollContainer();
        const content = this.querySelector('#timeline-content');
        if (!container || !content || container.scrollTop <= 40) return null;

        const controlsBottom = (this.querySelector('.timeline-controls')?.getBoundingClientRect().bottom || 90) + 12;
        if (this.viewMode === 'days') {
            for (const el of content.querySelectorAll('timeline-day[data-date]')) {
                if (el.getBoundingClientRect().bottom > controlsBottom) {
                    return el.dataset.date;
                }
            }
        } else if (this.viewMode === 'month') {
            for (const el of content.querySelectorAll('.timeline-month-card[data-month]')) {
                if (el.getBoundingClientRect().bottom > controlsBottom) {
                    return el.dataset.month;
                }
            }
        } else if (this.viewMode === 'year') {
            for (const el of content.querySelectorAll('.timeline-year-card[data-year]')) {
                if (el.getBoundingClientRect().bottom > controlsBottom) {
                    return el.dataset.year;
                }
            }
        } else if (this.viewMode === 'all') {
            for (const el of content.querySelectorAll('.alltime-year-row[data-year]')) {
                if (el.getBoundingClientRect().bottom > controlsBottom) {
                    return el.dataset.year;
                }
            }
        }
        return null;
    }

    _resolveStepZoomTarget(currentMode, nextMode) {
        const visibleCtx = this._findVisibleScrollContext();
        if (currentMode === 'days' && nextMode === 'month') {
            const day = this._pinnedDay || visibleCtx;
            return day ? day.slice(0, 7) : null;
        }
        if (currentMode === 'month' && nextMode === 'year') {
            const month = this._pinnedMonthKey || visibleCtx;
            return month ? month.slice(0, 4) : null;
        }
        if (currentMode === 'all' && nextMode === 'year') {
            return (Number.isFinite(this._pinnedYear) ? String(this._pinnedYear) : null) || visibleCtx || null;
        }
        if (currentMode === 'year' && nextMode === 'month') {
            const yearStr = (Number.isFinite(this._pinnedYear) ? String(this._pinnedYear) : null) || visibleCtx;
            if (!yearStr) return null;
            const latestDayInYear = this._sortedActiveDays.find(d => d.startsWith(`${yearStr}-`));
            return latestDayInYear ? latestDayInYear.slice(0, 7) : `${yearStr}-12`;
        }
        if (currentMode === 'month' && nextMode === 'days') {
            const monthStr = this._pinnedMonthKey || visibleCtx;
            if (!monthStr) return null;
            const latestDayInMonth = this._sortedActiveDays.find(d => d.startsWith(`${monthStr}-`));
            return latestDayInMonth || `${monthStr}-01`;
        }
        return null;
    }

    stepZoom(direction) {
        const next = stepTimelineZoom(this.viewMode, direction);
        if (next === this.viewMode) {
            return this._activeLoadPromise;
        }
        const target = this._resolveStepZoomTarget(this.viewMode, next);
        return this.setViewMode(next, { target, updateHash: true });
    }

    setViewMode(mode, { target = null, updateHash = true, replaceHash = false, scrollTop = true } = {}) {
        return this._applyTimelineRoute(
            { mode, target, query: this.searchQuery },
            { updateHash, replaceHash, scrollTop }
        );
    }

    async _applyTimelineRoute(
        { mode = 'days', target = null, query = null } = {},
        { updateHash = false, replaceHash = false, scrollTop = true } = {}
    ) {
        const navGen = ++this._navGen;
        const nextMode = normalizeTimelineMode(mode);
        const nextQuery = query !== null && query !== undefined ? String(query) : this.searchQuery;
        const cleanTarget = target != null ? String(target).trim() : '';

        this._pinnedDay = (nextMode === 'days' && /^\d{4}-\d{2}-\d{2}$/.test(cleanTarget))
            ? cleanTarget
            : null;
        this._pinnedMonthKey = (nextMode === 'month' && /^\d{4}-\d{2}$/.test(cleanTarget))
            ? cleanTarget
            : null;
        this._pinnedYear = ((nextMode === 'year' || nextMode === 'all') && /^\d{4}$/.test(cleanTarget))
            ? Number(cleanTarget)
            : null;

        if (this.searchQuery !== nextQuery) {
            this.searchQuery = nextQuery;
            const searchInput = this.querySelector('#timeline-search-input');
            if (searchInput && searchInput.value !== nextQuery) {
                searchInput.value = nextQuery;
            }
        }

        if (nextMode === 'all') {
            this._useFullArchiveInAll = true;
            const bounds = dataRepository.getTimelineDataBounds(TIMELINE_SOURCES);
            if (bounds?.minDate && bounds?.maxDate) {
                this._ensureDateRangeCovers(bounds.minDate, bounds.maxDate);
            }
            if (Number.isFinite(this._pinnedYear)) {
                this._ensureDateRangeCovers(`${this._pinnedYear}-01-01`, `${this._pinnedYear}-12-31`);
            }
        } else if (nextMode === 'year' && Number.isFinite(this._pinnedYear)) {
            this._ensureDateRangeCovers(`${this._pinnedYear}-01-01`, `${this._pinnedYear}-12-31`);
        } else if (nextMode === 'month' && this._pinnedMonthKey) {
            const yr = Number(this._pinnedMonthKey.slice(0, 4));
            const mIdx = Number(this._pinnedMonthKey.slice(5, 7)) - 1;
            const maxDay = String(daysInMonth(yr, mIdx)).padStart(2, '0');
            this._ensureDateRangeCovers(`${this._pinnedMonthKey}-01`, `${this._pinnedMonthKey}-${maxDay}`);
        } else if (nextMode === 'days' && this._pinnedDay) {
            this._ensureDateRangeCovers(this._pinnedDay, this._pinnedDay);
        }

        this.viewMode = nextMode;
        this.dataset.mode = nextMode;
        this._hideHoverTip();
        this._syncModeSwitchButtons();

        const canonicalTarget = this._getCanonicalTarget(nextMode);
        const canonicalRoute = { mode: nextMode, target: canonicalTarget, query: nextQuery };
        if (updateHash) {
            this._commitUrlHash(canonicalRoute, { replace: replaceHash });
        } else {
            this._appliedRouteKey = makeTimelineRouteKey(canonicalRoute);
        }

        if (scrollTop && !canonicalTarget) {
            const scroller = this.getScrollContainer();
            if (scroller) scroller.scrollTop = 0;
        }

        const runLoadAndFocus = async () => {
            await this.loadData();
            if (navGen !== this._navGen || !this.isConnected) return;

            if (nextMode === 'days' && this._pinnedDay) {
                await this.jumpToDate(this._pinnedDay, { instant: true, pulse: true });
            } else if (nextMode === 'month' && this._pinnedMonthKey) {
                const idx = this._periodItems.findIndex(m => m.monthKey === this._pinnedMonthKey);
                if (idx >= 0) {
                    await this.jumpToPeriodIndex(idx, { instant: true, pulse: true });
                }
            } else if ((nextMode === 'year' || nextMode === 'all') && Number.isFinite(this._pinnedYear)) {
                const idx = this._periodItems.findIndex(y => y.year === this._pinnedYear);
                if (idx >= 0) {
                    await this.jumpToPeriodIndex(idx, { instant: true, pulse: true });
                }
            }
        };

        this._activeLoadPromise = runLoadAndFocus();
        return this._activeLoadPromise;
    }

    _syncModeSwitchButtons() {
        const idx = TIMELINE_MODES.indexOf(this.viewMode);
        const zoomInBtn = this.querySelector('[data-zoom-dir="in"]');
        const zoomOutBtn = this.querySelector('[data-zoom-dir="out"]');
        if (zoomInBtn) {
            const canIn = idx > 0;
            zoomInBtn.disabled = !canIn;
            const inLabel = canIn
                ? `Zoom in to ${ZOOM_LEVEL_LABELS[TIMELINE_MODES[idx - 1]]} (+)`
                : `Zoom in (${ZOOM_LEVEL_LABELS[this.viewMode]})`;
            zoomInBtn.title = inLabel;
            zoomInBtn.setAttribute('aria-label', inLabel);
        }
        if (zoomOutBtn) {
            const canOut = idx < TIMELINE_MODES.length - 1;
            zoomOutBtn.disabled = !canOut;
            const outLabel = canOut
                ? `Zoom out to ${ZOOM_LEVEL_LABELS[TIMELINE_MODES[idx + 1]]} (−)`
                : `Zoom out (${ZOOM_LEVEL_LABELS[this.viewMode]})`;
            zoomOutBtn.title = outLabel;
            zoomOutBtn.setAttribute('aria-label', outLabel);
        }
    }

    _ensureDateRangeCovers(minDateStr, maxDateStr = minDateStr) {
        if (!minDateStr || !maxDateStr) return;
        const curStart = this.startDate;
        const curEnd = this.endDate;
        if (curStart && curEnd && curStart <= minDateStr && curEnd >= maxDateStr) {
            return;
        }

        const nextStart = curStart ? (minDateStr < curStart ? minDateStr : curStart) : minDateStr;
        const nextEnd = curEnd ? (maxDateStr > curEnd ? maxDateStr : curEnd) : maxDateStr;

        this._suppressRangeReload = true;
        try {
            this._startDate = nextStart;
            this._endDate = nextEnd;
            this.setAttribute('start-date', nextStart);
            this.setAttribute('end-date', nextEnd);
            const picker = typeof document !== 'undefined' ? document.getElementById('global-date-picker') : null;
            if (picker && typeof picker._emitRange === 'function') {
                picker._emitRange(nextStart, nextEnd);
            }
        } finally {
            this._suppressRangeReload = false;
        }
    }

    async drillToDay(dateStr) {
        if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return;
        this._checkpointParentScrollContext(dateStr);
        await this._applyTimelineRoute(
            { mode: 'days', target: dateStr, query: this.searchQuery },
            { updateHash: true, scrollTop: false }
        );
    }

    async drillToMonth(monthKey) {
        if (!monthKey || !/^\d{4}-\d{2}$/.test(monthKey)) return;
        this._checkpointParentScrollContext(monthKey);
        await this._applyTimelineRoute(
            { mode: 'month', target: monthKey, query: this.searchQuery },
            { updateHash: true, scrollTop: false }
        );
    }

    async drillToYear(yearRaw) {
        const year = Number(yearRaw);
        if (!Number.isFinite(year)) return;
        this._checkpointParentScrollContext(String(year));
        await this._applyTimelineRoute(
            { mode: 'year', target: String(year), query: this.searchQuery },
            { updateHash: true, scrollTop: false }
        );
    }

    _getPeriodChunkSize() {
        if (this.viewMode === 'month') return MONTHS_PER_CHUNK;
        if (this.viewMode === 'year') return YEARS_PER_CHUNK;
        if (this.viewMode === 'all') return ALLTIME_YEARS_PER_CHUNK;
        return DAYS_PER_CHUNK;
    }

    _getRenderedPeriodElements() {
        const content = this.querySelector('#timeline-content');
        if (!content) return [];
        if (this.viewMode === 'month') return Array.from(content.querySelectorAll('.timeline-month-card'));
        if (this.viewMode === 'year') return Array.from(content.querySelectorAll('.timeline-year-card'));
        if (this.viewMode === 'all') return Array.from(content.querySelectorAll('.alltime-year-row'));
        return Array.from(content.children).filter(el => el.tagName === 'TIMELINE-DAY');
    }

    async jumpToPeriodIndex(targetIndex, { pulse = false, instant = false, syncUrl = false } = {}) {
        if (targetIndex < 0 || targetIndex >= this._periodItems.length) return;
        const container = this.getScrollContainer();
        const content = this.querySelector('#timeline-content');
        if (!container || !content) return;

        if (syncUrl) {
            const targetItem = this._periodItems[targetIndex];
            if (targetItem) {
                if (this.viewMode === 'month' && targetItem.monthKey) {
                    this._pinnedMonthKey = targetItem.monthKey;
                    this._commitUrlHash(
                        { mode: 'month', target: targetItem.monthKey, query: this.searchQuery },
                        { replace: true }
                    );
                } else if ((this.viewMode === 'year' || this.viewMode === 'all') && Number.isFinite(targetItem.year)) {
                    this._pinnedYear = targetItem.year;
                    this._commitUrlHash(
                        { mode: this.viewMode, target: String(targetItem.year), query: this.searchQuery },
                        { replace: true }
                    );
                }
            }
        }

        const chunkSize = this._getPeriodChunkSize();
        const desired = Math.min(this._periodItems.length, targetIndex + 1);
        const loadedNew = desired > this._loadedPeriods;
        while (this._loadedPeriods < desired) {
            const added = this.appendPeriodsBatch(Math.max(chunkSize, desired - this._loadedPeriods));
            if (added === 0) break;
        }
        this.updateSpacer();
        this.updateScale();

        const els = this._getRenderedPeriodElements();
        const targetEl = els[targetIndex];
        if (!targetEl) return;

        const alignTarget = (behavior) => {
            const stickyOffset = (this.querySelector('.timeline-controls')?.offsetHeight || 48) + 6;
            const containerRect = container.getBoundingClientRect();
            const rect = targetEl.getBoundingClientRect();
            const targetTop = Math.max(0, rect.top - containerRect.top + container.scrollTop - stickyOffset);
            container.scrollTo({ top: targetTop, behavior });
        };

        const prefersReducedMotion = typeof window !== 'undefined' &&
            typeof window.matchMedia === 'function' &&
            window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        const currentDist = Math.abs(targetEl.getBoundingClientRect().top - container.getBoundingClientRect().top);
        const useSmooth = !instant && !loadedNew && !prefersReducedMotion && currentDist <= container.clientHeight * 3;

        alignTarget(useSmooth ? 'smooth' : 'auto');
        if (instant || loadedNew) {
            requestAnimationFrame(() => {
                if (!this.isConnected || !targetEl.isConnected) return;
                alignTarget('auto');
                this.updateSpacer();
                this.updateScale();
            });
        }

        if (pulse) {
            content.querySelectorAll('.is-search-target').forEach(el => el.classList.remove('is-search-target'));
            targetEl.classList.add('is-search-target');
            clearTimeout(this._highlightClearTimer);
            this._highlightClearTimer = setTimeout(() => {
                targetEl.classList.remove('is-search-target');
            }, 2200);
        }
    }

    getScrollContainer() {
        return this.closest('.view-container') || document.getElementById('view-container');
    }

    /**
     * Loads the active zoom level (`days`, `month`, `year`, or `all`), streaming period items
     * in progressive chunks so initial paint stays instant regardless of archive lifespan.
     */
    async loadData() {
        const content = this.querySelector('#timeline-content');
        if (!content) return;

        const loadGen = ++this._loadGen;
        if (!this.isConnected) return;

        try {
            this.teardownSentinel();
            this._hideHoverTip();
            content.replaceChildren();
            this.days = [];
            this.loadedDays = 0;
            this._periodItems = [];
            this._loadedPeriods = 0;
            this._periodMatchingDaysSet = null;
            this._periodSearchTokens = [];
            this._decoratedDayMap = new Map();
            this._sortedActiveDays = [];
            this._periodStatsText = '';

            const startDate = this.startDate;
            const endDate = this.endDate;
            const trimmedSearch = this.searchQuery.trim();

            if (this.viewMode !== 'days') {
                const archiveBounds = (this.viewMode === 'all' && this._useFullArchiveInAll)
                    ? dataRepository.getTimelineDataBounds(TIMELINE_SOURCES)
                    : null;
                const win = resolveTimelineModeWindow(this.viewMode, startDate, endDate, archiveBounds);
                if (!win) return;

                this.rangeStartTs = win.startTs;
                this.rangeEndTs = win.endTs;

                const rawDayMap = dataRepository.getTimelineDailyRollups(win.startTs, win.endTs);
                const matchingDaysSet = trimmedSearch
                    ? new Set(dataRepository.getTimelineMatchingDays(trimmedSearch, win.startTs, win.endTs, TIMELINE_SOURCES))
                    : null;

                const hasPinned = (this.viewMode === 'month' && this._pinnedMonthKey) ||
                    ((this.viewMode === 'year' || this.viewMode === 'all') && Number.isFinite(this._pinnedYear));
                const hasAny = (rawDayMap.size > 0 && (!matchingDaysSet || matchingDaysSet.size > 0)) ||
                    (hasPinned && !matchingDaysSet);
                if (!hasAny) {
                    content.innerHTML = this._renderEmptyStateHtml(trimmedSearch);
                    this._periodStatsText = trimmedSearch ? '0 matching days' : '';
                    this.updateStats();
                    this.updateScale();
                    return;
                }

                for (const [dk, raw] of rawDayMap.entries()) {
                    this._decoratedDayMap.set(dk, decorateDayRollup(raw));
                }
                this._sortedActiveDays = matchingDaysSet
                    ? Array.from(matchingDaysSet).sort().reverse()
                    : Array.from(rawDayMap.keys()).sort().reverse();
                this._periodMatchingDaysSet = matchingDaysSet;
                this._periodSearchTokens = tokenizeSearchQuery(trimmedSearch);
                this._periodStatsText = matchingDaysSet
                    ? `${matchingDaysSet.size.toLocaleString('en-US')} matching day${matchingDaysSet.size === 1 ? '' : 's'}`
                    : '';

                if (this.viewMode === 'month') {
                    this._periodItems = buildMonthlyViewData(rawDayMap, {
                        startDate: win.startDate,
                        endDate: win.endDate,
                        matchingDaysSet,
                        includeMonthKey: matchingDaysSet ? null : this._pinnedMonthKey
                    });
                } else if (this.viewMode === 'year') {
                    this._periodItems = buildYearlyViewData(rawDayMap, {
                        startDate: win.startDate,
                        endDate: win.endDate,
                        matchingDaysSet,
                        includeYear: matchingDaysSet ? null : this._pinnedYear
                    });
                } else {
                    const allTime = buildAllTimeViewData(rawDayMap, {
                        startDate: win.startDate,
                        endDate: win.endDate,
                        matchingDaysSet,
                        includeYear: matchingDaysSet ? null : this._pinnedYear
                    });
                    this._periodItems = allTime.years;
                    if (this._periodItems.length > 0) {
                        content.innerHTML = this._renderAllTimeHeaderHtml(this._periodItems[0]);
                    }
                }

                if (this._periodItems.length === 0) {
                    content.innerHTML = this._renderEmptyStateHtml(trimmedSearch);
                    this.updateStats();
                    this.updateScale();
                    return;
                }

                this.setupSentinel(content);
                this.loadNextChunk();
                return;
            }

            if (!startDate || !endDate) return;

            this.rangeStartTs = new Date(startDate + 'T00:00:00').getTime();
            this.rangeEndTs = new Date(endDate + 'T23:59:59.999').getTime();

            this.days = trimmedSearch
                ? dataRepository.getTimelineMatchingDays(trimmedSearch, this.rangeStartTs, this.rangeEndTs, TIMELINE_SOURCES)
                : dataRepository.getDaysWithData(TIMELINE_SOURCES, this.rangeStartTs, this.rangeEndTs);

            // Ensure a day explicitly opened via drill-down / URL (#/timeline/day/YYYY-MM-DD) is always addressable,
            // even if that calendar day had zero recorded database events.
            if (
                this._pinnedDay &&
                this._pinnedDay >= startDate &&
                this._pinnedDay <= endDate &&
                !this.days.includes(this._pinnedDay)
            ) {
                const insertIdx = this.days.findIndex(d => d < this._pinnedDay);
                if (insertIdx === -1) {
                    this.days.push(this._pinnedDay);
                } else {
                    this.days.splice(insertIdx, 0, this._pinnedDay);
                }
            }
            this._sortedActiveDays = this.days;

            if (this.days.length === 0) {
                content.innerHTML = this._renderEmptyStateHtml(trimmedSearch);
                this.updateStats();
                this.updateScale();
                return;
            }

            this.setupSentinel(content);
            this.loadNextChunk();
        } finally {
            if (loadGen === this._loadGen) {
                this.hideLoading();
            }
        }
    }

    /**
     * Appends up to `count` unrendered days into `#timeline-content` in one SQL window read.
     * @param {number} count
     * @returns {number} number of day keys consumed from `this.days`
     */
    appendDaysBatch(count = DAYS_PER_CHUNK) {
        if (this.isLoadingChunk || this.loadedDays >= this.days.length) return 0;

        const content = this.querySelector('#timeline-content');
        if (!content) return 0;

        this.isLoadingChunk = true;
        try {
            const chunkDays = this.days.slice(this.loadedDays, this.loadedDays + count);
            const eventsByDay = this.fetchEvents(chunkDays);
            const activeQuery = this.searchQuery.trim() || this.highlightQuery.trim();

            chunkDays.forEach(dateStr => {
                const dayEvents = eventsByDay[dateStr] || [];
                if (dayEvents.length === 0 && dateStr !== this._pinnedDay) return;

                dayEvents.sort((a, b) => b.timestamp - a.timestamp);

                const dayEl = document.createElement('timeline-day');
                dayEl.dataset.date = dateStr;
                dayEl.data = { date: dateStr, events: dayEvents, searchQuery: activeQuery };
                content.insertBefore(dayEl, this.sentinel);
            });

            this.loadedDays += chunkDays.length;
            this.updateStats();

            if (this.loadedDays >= this.days.length) this.teardownSentinel();
            return chunkDays.length;
        } finally {
            this.isLoadingChunk = false;
        }
    }

    /**
     * Appends up to `count` unrendered Month screens, Year screens, or All-Time year rows before `this.sentinel`.
     */
    appendPeriodsBatch(count) {
        if (this.isLoadingChunk || this._loadedPeriods >= this._periodItems.length) return 0;

        const content = this.querySelector('#timeline-content');
        if (!content) return 0;

        this.isLoadingChunk = true;
        try {
            const startIdx = this._loadedPeriods;
            const chunk = this._periodItems.slice(startIdx, startIdx + count);
            const hl = (val) => highlightSearchHtml(val, this._periodSearchTokens);
            const total = this._periodItems.length;

            const html = chunk.map((item, offset) => {
                const idx = startIdx + offset;
                if (this.viewMode === 'month') {
                    return this._renderMonthCardHtml(item, this._periodMatchingDaysSet, hl, idx, total);
                }
                if (this.viewMode === 'year') {
                    return this._renderYearCardHtml(item, this._periodMatchingDaysSet, idx, total);
                }
                return this._renderAllTimeYearRowHtml(item, this._periodMatchingDaysSet);
            }).join('');

            if (this.sentinel && this.sentinel.parentNode === content) {
                this.sentinel.insertAdjacentHTML('beforebegin', html);
            } else {
                content.insertAdjacentHTML('beforeend', html);
            }

            this._loadedPeriods += chunk.length;
            this.updateStats();

            if (this._loadedPeriods >= this._periodItems.length) {
                this.teardownSentinel();
            }
            return chunk.length;
        } finally {
            this.isLoadingChunk = false;
        }
    }

    /**
     * Renders the next virtualized batch for the active zoom level and refreshes the spacer & jump rail.
     */
    loadNextChunk() {
        const added = this.viewMode === 'days'
            ? this.appendDaysBatch(DAYS_PER_CHUNK)
            : this.appendPeriodsBatch(this._getPeriodChunkSize());
        if (added === 0) return;

        this.updateSpacer();
        this.updateScale();

        requestAnimationFrame(() => {
            if (!this.isConnected) return;
            this.updateSpacer();
            this.updateScale();
            // The batch may not fill the viewport: keep loading until it does.
            this.loadMoreIfSentinelVisible();
        });
    }

    /**
     * Jumps to a target month's topmost day (`dateStr`), rendering any intermediate
     * unrendered batches first so the user lands directly on the real `<timeline-day>` card.
     * @param {string} dateStr
     */
    async jumpToDate(dateStr, { instant = false, pulse = false, syncUrl = false } = {}) {
        const container = this.getScrollContainer();
        const content = this.querySelector('#timeline-content');
        if (!container || !content || !dateStr) return;

        const targetIndex = this.days.indexOf(dateStr);
        if (targetIndex === -1) return;

        if (syncUrl) {
            this._pinnedDay = dateStr;
            this._commitUrlHash(
                { mode: 'days', target: dateStr, query: this.searchQuery },
                { replace: true }
            );
        }

        const desiredLoaded = Math.min(this.days.length, targetIndex + DAYS_PER_CHUNK);
        const needToLoad = desiredLoaded - this.loadedDays;
        const loadedNewChunks = needToLoad > 0;
        const loadGen = this._loadGen;

        const showOverlay = needToLoad > MAX_JUMP_DAYS_PER_FRAME;
        try {
            if (showOverlay) {
                await this.showLoading();
            }
            while (this.loadedDays < desiredLoaded) {
                if (loadGen !== this._loadGen || !this.isConnected) return;
                const step = Math.min(MAX_JUMP_DAYS_PER_FRAME, desiredLoaded - this.loadedDays);
                const added = this.appendDaysBatch(step);
                if (added === 0) break;
                if (this.loadedDays < desiredLoaded) {
                    await new Promise(resolve => requestAnimationFrame(resolve));
                }
            }
        } finally {
            if (showOverlay) {
                this.hideLoading();
            }
        }

        if (loadGen !== this._loadGen || !this.isConnected) return;

        this.updateSpacer();
        this.updateScale();

        let targetEl = content.querySelector(`timeline-day[data-date="${dateStr}"]`);
        if (!targetEl) {
            for (let i = targetIndex; i < this.loadedDays; i++) {
                const fallbackEl = content.querySelector(`timeline-day[data-date="${this.days[i]}"]`);
                if (fallbackEl) {
                    targetEl = fallbackEl;
                    break;
                }
            }
        }
        if (!targetEl) return;

        const alignDay = (behavior) => {
            const stickyOffset = (this.querySelector('.timeline-controls')?.offsetHeight || 48) + 8;
            const containerRect = container.getBoundingClientRect();
            const dayRect = targetEl.getBoundingClientRect();
            const targetTop = Math.max(0, dayRect.top - containerRect.top + container.scrollTop - stickyOffset);
            container.scrollTo({ top: targetTop, behavior });
        };

        const prefersReducedMotion = typeof window !== 'undefined' &&
            typeof window.matchMedia === 'function' &&
            window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        const currentDist = Math.abs(targetEl.getBoundingClientRect().top - container.getBoundingClientRect().top);
        const useSmooth = !instant && !loadedNewChunks && !prefersReducedMotion && currentDist <= container.clientHeight * 4;

        alignDay(useSmooth ? 'smooth' : 'auto');
        if (instant || loadedNewChunks) {
            requestAnimationFrame(() => {
                if (!this.isConnected || !targetEl.isConnected) return;
                alignDay('auto');
                this.updateSpacer();
                this.updateScale();
            });
        }

        if (pulse) {
            content.querySelectorAll('.day-card.is-search-target').forEach(el => {
                el.classList.remove('is-search-target');
            });
            const card = targetEl.querySelector('.day-card');
            if (card) {
                card.classList.add('is-search-target');
                clearTimeout(this._highlightClearTimer);
                this._highlightClearTimer = setTimeout(() => {
                    card.classList.remove('is-search-target');
                }, 3200);
            }
        }
    }

    /**
     * Scrolls directly to `dateStr` (used by Global Search navigation), applying an optional
     * highlight query so matching items expand and highlight without hiding neighboring days.
     */
    async focusDate(dateStr, { highlightQuery = '', updateHash = true } = {}) {
        if (!dateStr) return;
        this.highlightQuery = String(highlightQuery || '').trim();
        await this._applyTimelineRoute(
            { mode: 'days', target: dateStr, query: this.searchQuery },
            { updateHash, scrollTop: false }
        );
        if (!this.isConnected) return;

        const content = this.querySelector('#timeline-content');
        if (!content) return;

        const targetEl = content.querySelector(`timeline-day[data-date="${dateStr}"]`);
        if (targetEl && this.highlightQuery && typeof targetEl.setHighlightQuery === 'function') {
            targetEl.setHighlightQuery(this.highlightQuery);
        }
    }

    /**
     * Reads every event of the given days and groups them by day.
     * @param {string[]} chunkDays days ('YYYY-MM-DD'), most recent first
     * @param {{startTs?: number, endTs?: number}} [rangeOverride]
     * @returns {Object<string, Array>} events indexed by day
     */
    fetchEvents(chunkDays, rangeOverride = null) {
        // The day list is contiguous, so this window holds exactly these days' events.
        const { startTs, endTs } = rangeOverride?.startTs != null && rangeOverride?.endTs != null
            ? rangeOverride
            : getDaysWindow(chunkDays, this.rangeStartTs, this.rangeEndTs);
        const chunkDaySet = new Set(chunkDays);

        const read = (table) => dataRepository.getTimestampRangeData(table, startTs, endTs, 'DESC');

        const events = [];

        // 1. Fetch Location GPS points (decimating stationary pings by anchor time & movement threshold
        //    so continuous 2-minute rawSignals logs never collapse full-day trips into a single point)
        try {
            const rawLocations = read('location');
            const STATIONARY_ANCHOR_MS = 15 * 60 * 1000;
            const MIN_MOVE_INTERVAL_MS = 60 * 1000;
            const MOVE_DEG_THRESHOLD = 0.00045; // ~50m
            const FAST_MOVE_DEG_THRESHOLD = 0.003; // ~330m (highway / train / flight)

            let lastKept = null;
            let pendingTail = null;
            let clusterCount = 0;

            const pushLocationEvent = (row, count = 1) => {
                events.push({
                    timestamp: row.timestamp,
                    type: 'location',
                    lat: row.lat,
                    lng: row.lng,
                    activity_type: row.activity_type,
                    title: count > 1 ? `Location Update (${count} pts)` : 'Location Update',
                    details: `${row.lat.toFixed(4)}, ${row.lng.toFixed(4)}`,
                    note: row.note
                });
            };

            const flushPendingTail = () => {
                if (pendingTail) {
                    pushLocationEvent(pendingTail, clusterCount);
                    pendingTail = null;
                    clusterCount = 0;
                }
            };

            // `rawLocations` is ordered DESC by timestamp
            for (const row of rawLocations) {
                if (row.lat == null || row.lng == null) continue;
                const dayKey = toDayKey(row.timestamp);

                if (row.note) {
                    flushPendingTail();
                    pushLocationEvent(row, 1);
                    lastKept = { dayKey, timestamp: row.timestamp, lat: row.lat, lng: row.lng, activity_type: row.activity_type };
                    continue;
                }

                if (!lastKept || lastKept.dayKey !== dayKey) {
                    flushPendingTail();
                    pushLocationEvent(row, 1);
                    lastKept = { dayKey, timestamp: row.timestamp, lat: row.lat, lng: row.lng, activity_type: row.activity_type };
                    continue;
                }

                const dt = lastKept.timestamp - row.timestamp;
                const dLat = Math.abs(row.lat - lastKept.lat);
                const dLng = Math.abs(row.lng - lastKept.lng);
                const movedFast = dLat >= FAST_MOVE_DEG_THRESHOLD || dLng >= FAST_MOVE_DEG_THRESHOLD;
                const moved = (dLat >= MOVE_DEG_THRESHOLD || dLng >= MOVE_DEG_THRESHOLD) && dt >= MIN_MOVE_INTERVAL_MS;
                const activityChanged = Boolean(row.activity_type || lastKept.activity_type) && row.activity_type !== lastKept.activity_type;

                if (movedFast || moved || activityChanged || dt >= STATIONARY_ANCHOR_MS) {
                    pushLocationEvent(row, clusterCount + 1);
                    pendingTail = null;
                    clusterCount = 0;
                    lastKept = { dayKey, timestamp: row.timestamp, lat: row.lat, lng: row.lng, activity_type: row.activity_type };
                } else {
                    pendingTail = row;
                    clusterCount++;
                }
            }
            flushPendingTail();
        } catch (e) { console.warn('Location fetch failed', e); }

        // 1b. Fetch Visits (expanding multi-day stays across every overlapped day)
        try {
            dataRepository.getVisitsInRange(startTs, endTs, 'DESC').forEach(visit => {
                const overlappedDays = dataRepository.expandVisitDays(visit, startTs, endTs);
                overlappedDays.forEach(dayKey => {
                    if (!chunkDaySet.has(dayKey)) return;
                    events.push({
                        timestamp: visit.timestamp,
                        end_timestamp: visit.end_timestamp,
                        dayKey,
                        type: 'visit',
                        lat: visit.lat,
                        lng: visit.lng,
                        name: visit.name,
                        address: visit.address,
                        semantic_type: visit.semantic_type,
                        isMultiDay: overlappedDays.length > 1,
                        note: visit.note
                    });
                });
            });
        } catch (e) { console.warn('Visits fetch failed', e); }

        // 1c. Fetch Travels (movement & transit intervals between visits)
        try {
            dataRepository.getTravelsInRange(startTs, endTs, 'DESC').forEach(tr => {
                const overlappedDays = dataRepository.expandVisitDays(tr, startTs, endTs);
                overlappedDays.forEach(dayKey => {
                    if (!chunkDaySet.has(dayKey)) return;
                    events.push({
                        timestamp: tr.timestamp,
                        end_timestamp: tr.end_timestamp,
                        dayKey,
                        type: 'travel',
                        activity_type: tr.activity_type,
                        distance_meters: tr.distance_meters,
                        start_lat: tr.start_lat,
                        start_lng: tr.start_lng,
                        end_lat: tr.end_lat,
                        end_lng: tr.end_lng,
                        transit_line: tr.transit_line,
                        from_stop: tr.from_stop,
                        to_stop: tr.to_stop,
                        note: tr.note
                    });
                });
            });
        } catch (e) { console.warn('Travels fetch failed', e); }

        // 2. Fetch Activities (Steps)
        try {
            read('steps').forEach(row => {
                const type = row.type || 'Activity';
                if (row.count > 0) {
                    events.push({
                        timestamp: row.timestamp,
                        dayKey: row.date,
                        type: 'activity',
                        title: type,
                        count: row.count,
                        distance_meters: row.distance_meters,
                        calories_kcal: row.calories_kcal,
                        passive_calories_kcal: row.passive_calories_kcal,
                        elevation_meters: row.elevation_meters,
                        details: `${row.count} steps` + (row.distance_meters ? `, ${(row.distance_meters / 1000).toFixed(2)}km` : ''),
                        note: row.note
                    });
                }
            });
        } catch (e) { console.warn('Steps fetch failed', e); }

        // 2b. Fetch Workouts (any activity that isn't walking or daily aggregate)
        try {
            read('activities').forEach(row => {
                if (!row.type || row.type === 'Walking' || row.type === 'Daily Aggregate') return;
                events.push({
                    timestamp: row.timestamp,
                    type: 'workout',
                    activity_type: row.type,
                    end_timestamp: row.end_timestamp,
                    calories_kcal: row.calories_kcal,
                    distance_meters: row.distance_meters,
                    steps: row.steps,
                    elevation_meters: row.elevation_meters,
                    hr_average_bpm: row.hr_average_bpm,
                    vo2_max: row.vo2_max,
                    training_load: row.training_load,
                    note: row.note
                });
            });
        } catch (e) { console.warn('Activities fetch failed', e); }

        // 2c. Fetch ECG Checkups
        try {
            read('heart').forEach(row => {
                if (!row.ecg_afib_result) return;
                events.push({
                    timestamp: row.timestamp,
                    type: 'ecg',
                    ecg_afib_result: row.ecg_afib_result,
                    heart_rate_bpm: row.heart_rate_bpm,
                    ecg_leads: row.ecg_leads,
                    ecg_pr_ms: row.ecg_pr_ms,
                    ecg_qrs_ms: row.ecg_qrs_ms,
                    ecg_qt_ms: row.ecg_qt_ms,
                    ecg_qtc_ms: row.ecg_qtc_ms,
                    note: row.note
                });
            });
        } catch (e) { console.warn('ECG fetch failed', e); }

        // 3. Fetch Weight
        try {
            read('weight').forEach(row => {
                if (row.weight_kg === null || row.weight_kg === undefined) return;
                events.push({
                    timestamp: row.timestamp,
                    type: 'weight',
                    title: 'Weight Measurement',
                    details: `${row.weight_kg} kg`,
                    visceral_fat_index: row.visceral_fat_index,
                    bmr_kcal: row.bmr_kcal,
                    note: row.note
                });
            });
        } catch (e) { console.warn('Weight fetch failed', e); }

        // 4. Fetch Sleep (resolving local travel timezone offsets when available)
        try {
            dataRepository.enrichSleepRowsWithLocalOffsets(read('sleep')).forEach(row => {
                events.push({
                    timestamp: row.timestamp,
                    type: 'sleep',
                    duration_hours: row.duration_hours,
                    start_timestamp: row.start_timestamp,
                    deep_seconds: row.deep_seconds,
                    light_seconds: row.light_seconds,
                    rem_seconds: row.rem_seconds,
                    awake_seconds: row.awake_seconds,
                    snoring_seconds: row.snoring_seconds,
                    average_heart_rate_bpm: row.average_heart_rate_bpm,
                    heart_rate_min_bpm: row.heart_rate_min_bpm,
                    heart_rate_max_bpm: row.heart_rate_max_bpm,
                    respiratory_rate_bpm: row.respiratory_rate_bpm,
                    apnea_hypopnea_index: row.apnea_hypopnea_index,
                    spo2_percent: row.spo2_percent,
                    hrv_rmssd_ms: row.hrv_rmssd_ms,
                    tz_offset_minutes: row.tz_offset_minutes,
                    sleep_stages: row.sleep_stages,
                    hr_series: row.hr_series,
                    snoring_runs: row.snoring_runs,
                    note: row.note
                });
            });
        } catch (e) { console.warn('Sleep fetch failed', e); }

        // 5. Fetch Nutrition (combining nutrition_daily totals/meal-group subtotals with nutrition_servings food items)
        try {
            const dailyByDate = new Map();
            read('nutrition_daily').forEach(row => {
                if (!row.date) return;
                let groupSubtotals = null;
                if (row.extra_nutrients_json) {
                    try {
                        const parsed = JSON.parse(row.extra_nutrients_json);
                        if (parsed && parsed._groups && typeof parsed._groups === 'object') {
                            groupSubtotals = parsed._groups;
                        }
                    } catch {
                        groupSubtotals = null;
                    }
                }
                dailyByDate.set(row.date, {
                    timestamp: row.timestamp,
                    date: row.date,
                    energy_kcal: row.energy_kcal,
                    fat_g: row.fat_g,
                    carbs_g: row.carbs_g,
                    protein_g: row.protein_g,
                    groups: groupSubtotals,
                    note: row.note || null
                });
            });

            const mealsByDate = new Map();
            read('nutrition_servings').forEach(row => {
                const dateStr = toDayKey(row.timestamp);
                const groupName = (row.meal_group && String(row.meal_group).trim()) || 'Uncategorized';
                if (!mealsByDate.has(dateStr)) {
                    mealsByDate.set(dateStr, new Map());
                }
                const dayMeals = mealsByDate.get(dateStr);
                if (!dayMeals.has(groupName)) {
                    dayMeals.set(groupName, {
                        timestamp: row.timestamp,
                        dayKey: dateStr,
                        meal_group: groupName,
                        foods: [],
                        servingCalories: 0,
                        hasPositiveServingCalories: false,
                        fat_g: 0,
                        carbs_g: 0,
                        protein_g: 0
                    });
                }
                const meal = dayMeals.get(groupName);
                meal.foods.push({ name: row.food_name, amount: row.amount, note: row.note });
                if (row.energy_kcal !== null && row.energy_kcal !== undefined) {
                    meal.servingCalories += row.energy_kcal;
                    if (row.energy_kcal > 0) meal.hasPositiveServingCalories = true;
                }
                meal.fat_g += row.fat_g || 0;
                meal.carbs_g += row.carbs_g || 0;
                meal.protein_g += row.protein_g || 0;
            });

            const allNutritionDates = new Set([...dailyByDate.keys(), ...mealsByDate.keys()]);
            for (const dateStr of allNutritionDates) {
                const daily = dailyByDate.get(dateStr) || null;
                const dayMeals = mealsByDate.get(dateStr) || null;
                const hasDailyTotals = Boolean(daily && daily.energy_kcal !== null && daily.energy_kcal !== undefined && daily.energy_kcal > 0);
                const dailyTotals = hasDailyTotals
                    ? {
                        calories: Math.round(daily.energy_kcal),
                        fat_g: daily.fat_g || 0,
                        carbs_g: daily.carbs_g || 0,
                        protein_g: daily.protein_g || 0,
                        note: daily.note
                    }
                    : null;

                if (dayMeals && dayMeals.size > 0) {
                    const anyPositiveServings = Array.from(dayMeals.values()).some(m => m.hasPositiveServingCalories);

                    for (const meal of dayMeals.values()) {
                        const groupSub = daily && daily.groups ? daily.groups[meal.meal_group] : null;
                        let calories = null;
                        let fat = meal.fat_g;
                        let carbs = meal.carbs_g;
                        let protein = meal.protein_g;

                        if (anyPositiveServings) {
                            calories = Math.round(meal.servingCalories);
                        } else if (groupSub && groupSub.energy_kcal !== null && groupSub.energy_kcal !== undefined) {
                            calories = Math.round(groupSub.energy_kcal);
                            fat = groupSub.fat_g || 0;
                            carbs = groupSub.carbs_g || 0;
                            protein = groupSub.protein_g || 0;
                        }

                        events.push({
                            timestamp: meal.timestamp,
                            dayKey: dateStr,
                            type: 'nutrition',
                            meal_group: meal.meal_group,
                            foods: meal.foods,
                            calories,
                            fat_g: fat,
                            carbs_g: carbs,
                            protein_g: protein,
                            dailyTotals
                        });
                    }

                    // Also include any meal groups present in nutrition_daily._groups that had no serving rows
                    if (daily && daily.groups) {
                        for (const [gName, gVal] of Object.entries(daily.groups)) {
                            if (dayMeals.has(gName) || !gVal || !(gVal.energy_kcal > 0)) continue;
                            events.push({
                                timestamp: daily.timestamp,
                                dayKey: dateStr,
                                type: 'nutrition',
                                meal_group: gName,
                                foods: [],
                                calories: Math.round(gVal.energy_kcal),
                                fat_g: gVal.fat_g || 0,
                                carbs_g: gVal.carbs_g || 0,
                                protein_g: gVal.protein_g || 0,
                                dailyTotals
                            });
                        }
                    }
                } else if (hasDailyTotals) {
                    const groupEntries = daily.groups
                        ? Object.entries(daily.groups).filter(([, gVal]) => gVal && gVal.energy_kcal > 0)
                        : [];
                    if (groupEntries.length > 0) {
                        for (const [gName, gVal] of groupEntries) {
                            events.push({
                                timestamp: daily.timestamp,
                                dayKey: dateStr,
                                type: 'nutrition',
                                meal_group: gName,
                                foods: [],
                                calories: Math.round(gVal.energy_kcal),
                                fat_g: gVal.fat_g || 0,
                                carbs_g: gVal.carbs_g || 0,
                                protein_g: gVal.protein_g || 0,
                                dailyTotals
                            });
                        }
                    } else {
                        events.push({
                            timestamp: daily.timestamp,
                            dayKey: dateStr,
                            type: 'nutrition',
                            meal_group: null,
                            foods: [],
                            calories: dailyTotals.calories,
                            fat_g: dailyTotals.fat_g,
                            carbs_g: dailyTotals.carbs_g,
                            protein_g: dailyTotals.protein_g,
                            dailyTotals,
                            note: daily.note
                        });
                    }
                }
            }
        } catch (e) { console.warn('Nutrition fetch failed', e); }

        // 6. Fetch Music (Spotify)
        try {
            read('music').forEach(row => {
                events.push({
                    timestamp: row.timestamp,
                    type: 'music',
                    content_type: row.content_type,
                    track_name: row.track_name,
                    artist_name: row.artist_name,
                    duration_ms: row.duration_ms,
                    platform: row.platform,
                    note: row.note
                });
            });
        } catch (e) { console.warn('Music fetch failed', e); }

        // 7. Fetch Dive Logs
        try {
            read('dives').forEach(row => {
                events.push({
                    timestamp: row.timestamp,
                    type: 'dive',
                    dive_number: row.dive_number,
                    spot: row.spot,
                    city: row.city,
                    region: row.region,
                    country: row.country,
                    lat: row.lat,
                    lng: row.lng,
                    max_depth_meters: row.max_depth_meters,
                    duration_minutes: row.duration_minutes,
                    bottom_temp_c: row.bottom_temp_c,
                    surface_temp_c: row.surface_temp_c,
                    dive_type: row.dive_type,
                    center: row.center,
                    divers: row.divers,
                    total_divers: row.total_divers,
                    note: row.note
                });
            });
        } catch (e) { console.warn('Dives fetch failed', e); }

        // 8. Fetch Calendar Events (including dynamically expanded RRULE recurrences)
        try {
            dataRepository.getCalendarEventsInRange(startTs, endTs, 'DESC').forEach(row => {
                events.push({
                    timestamp: row.timestamp,
                    type: 'calendar',
                    title: row.title,
                    description: row.description,
                    location: row.location,
                    end_timestamp: row.end_timestamp,
                    all_day: row.all_day,
                    status: row.status,
                    note: row.note
                });
            });
        } catch (e) { console.warn('Calendar fetch failed', e); }

        // 9. Fetch Social Posts (Twitter)
        try {
            const ownerHandle = dataRepository.getTwitterOwnerHandle();
            read('posts').forEach(row => {
                events.push({
                    timestamp: row.timestamp,
                    type: 'post',
                    post_id: row.post_id,
                    source: row.source,
                    author_handle: (!row.source || row.source === 'twitter') ? ownerHandle : null,
                    text: row.text,
                    likes: row.likes,
                    reposts: row.reposts,
                    reply_to: row.reply_to,
                    note: row.note
                });
            });
        } catch (e) { console.warn('Posts fetch failed', e); }

        // 10. Fetch Orders (Amazon & retail/digital purchase line items)
        try {
            read('orders').forEach(row => {
                events.push({
                    timestamp: row.timestamp,
                    type: 'order',
                    order_id: row.order_id,
                    product_name: row.product_name,
                    asin: row.asin,
                    category: row.category,
                    quantity: row.quantity,
                    total_amount_cents: row.total_amount_cents,
                    currency: row.currency,
                    website: row.website,
                    order_type: row.order_type,
                    note: row.note
                });
            });
        } catch (e) { console.warn('Orders fetch failed', e); }

        return Object.groupBy(events, event => event.dayKey || toDayKey(event.timestamp));
    }

    /**
     * Appends the element observed to trigger loading of the next batch of days,
     * followed by the spacer standing in for the days not rendered yet.
     */
    setupSentinel(content) {
        this.sentinel = document.createElement('div');
        this.sentinel.className = 'timeline-sentinel';
        this.sentinel.textContent = 'Loading more…';
        content.appendChild(this.sentinel);

        // Below the sentinel, so scrolling to the end of the rendered days still
        // triggers the next batch rather than landing in the reserved space.
        this.spacer = document.createElement('div');
        this.spacer.className = 'timeline-spacer';
        this.spacer.setAttribute('aria-hidden', 'true');
        content.appendChild(this.spacer);

        this.sentinelObserver = new IntersectionObserver(entries => {
            if (entries.some(entry => entry.isIntersecting)) this.loadNextChunk();
        }, { root: this.getScrollContainer(), rootMargin: `${LOAD_MORE_MARGIN_PX}px 0px` });

        this.sentinelObserver.observe(this.sentinel);
    }

    teardownSentinel() {
        if (this.sentinelObserver) {
            this.sentinelObserver.disconnect();
            this.sentinelObserver = null;
        }
        if (this.sentinel) {
            this.sentinel.remove();
            this.sentinel = null;
        }
        if (this.spacer) {
            this.spacer.remove();
            this.spacer = null;
        }
    }

    /**
     * Keeps the scrollbar the size of the whole selected range by reserving, below
     * the rendered days, the height the days still to render are expected to take.
     */
    updateSpacer() {
        if (!this.spacer) return;

        const renderedEls = this._getRenderedPeriodElements();
        if (renderedEls.length === 0) return;

        const first = renderedEls[0];
        const last = renderedEls[renderedEls.length - 1];
        const renderedHeight = last.offsetTop + last.offsetHeight - first.offsetTop;

        const remaining = this.viewMode === 'days'
            ? (this.days.length - this.loadedDays)
            : (this._periodItems.length - this._loadedPeriods);
        const pending = estimatePendingHeight(renderedHeight, renderedEls.length, remaining);
        this.spacer.style.height = `${pending}px`;
    }

    /**
     * The observer only reports changes, so a batch that leaves the sentinel on
     * screen (short content, tall window) needs an explicit follow-up check.
     */
    loadMoreIfSentinelVisible() {
        if (!this.sentinel) return;

        const container = this.getScrollContainer();
        if (!container) return;

        const sentinelRect = this.sentinel.getBoundingClientRect();
        const containerRect = container.getBoundingClientRect();

        if (sentinelRect.top <= containerRect.bottom + LOAD_MORE_MARGIN_PX) {
            this.loadNextChunk();
        }
    }

    _renderEmptyStateHtml(trimmedSearch) {
        if (trimmedSearch) {
            return `
                <div class="no-data timeline-search-empty">
                    <p>No records matching <strong>${escapeHtml(trimmedSearch)}</strong>${this.viewMode === 'all' ? ' in this archive' : ' in this date range'}.</p>
                    <div class="timeline-search-empty-actions">
                        ${this.viewMode !== 'all' ? '<button type="button" class="primary-btn" data-action="timeline-search-all">Search All Time</button>' : ''}
                        <button type="button" class="secondary-btn" data-action="timeline-clear-search">Clear Filter</button>
                    </div>
                </div>
            `;
        }
        return '<div class="no-data">No events found for this period.</div>';
    }

    _renderMonthCardHtml(m, matchingDaysSet, hl, idx, total) {
        const weekdayHeaderHtml = WEEKDAY_SHORT_LABELS
            .map(lbl => `<div class="cal-weekday-head">${escapeHtml(lbl)}</div>`)
            .join('');

        const cellsHtml = m.weeks.flat().map(cell => {
            if (!cell.date) {
                return '<div class="cal-day-cell is-outside" aria-hidden="true"></div>';
            }
            const r = cell.rollup;
            const searchClass = matchingDaysSet
                ? (cell.isSearchMatch ? ' is-search-match' : ' is-dimmed')
                : '';

            if (!r) {
                return `
                    <button type="button" class="cal-day-cell is-empty${searchClass}"
                        data-open-day="${escapeHtml(cell.date)}">
                        <span class="cal-day-top">
                            <span class="cal-day-num">${cell.dayOfMonth}</span>
                        </span>
                    </button>
                `;
            }

            const visibleIcons = r.icons.slice(0, 4);
            const extraIcons = r.icons.length - visibleIcons.length;
            const visibleEntries = r.entries.slice(0, MAX_MONTH_CELL_ENTRIES);
            const moreEntries = r.entries.length - visibleEntries.length;

            return `
                <button type="button"
                    class="cal-day-cell has-data intensity-${r.intensity}${searchClass}"
                    data-open-day="${escapeHtml(cell.date)}">
                    <span class="cal-day-top">
                        <span class="cal-day-num">${cell.dayOfMonth}</span>
                        <span class="cal-day-icons" aria-hidden="true">
                            ${visibleIcons.map(ic => `<span class="icon icon-${escapeHtml(ic)}"></span>`).join('')}
                            ${extraIcons > 0 ? `<span class="cal-icon-more">+${extraIcons}</span>` : ''}
                        </span>
                    </span>
                    <span class="cal-day-entries">
                        ${visibleEntries.map(entry => `
                            <span class="cal-entry-pill${entry.isMilestone ? ' is-milestone' : (entry.isNote ? ' is-note' : (entry.isMetric ? ' is-metric' : ''))}">
                                ${entry.icon ? `<span class="icon icon-${escapeHtml(entry.icon)}" aria-hidden="true"></span>` : ''}
                                <span class="cal-entry-text">${hl(entry.text)}</span>
                            </span>
                        `).join('')}
                        ${moreEntries > 0 ? `<span class="cal-entry-more">+${moreEntries} more</span>` : ''}
                    </span>
                </button>
            `;
        }).join('');

        return `
            <section class="timeline-period-card timeline-month-card"
                data-month="${escapeHtml(m.monthKey)}"
                data-period-label="${escapeHtml(m.shortLabel)}">
                <header class="period-screen-header">
                    <h2 class="period-card-title">
                        <span>${escapeHtml(MONTH_LONG_LABELS[m.monthIndex])}</span>
                        <button type="button" class="month-title-year-btn"
                            data-drill-year="${m.year}"
                            title="Open ${m.year} in Yearly view">${m.year}</button>
                    </h2>
                    <div class="period-step-nav">
                        <button type="button" class="icon-btn period-step-btn"
                            data-step-period="${idx - 1}" ${idx === 0 ? 'disabled' : ''}
                            title="Newer month" aria-label="Newer month">‹</button>
                        <button type="button" class="icon-btn period-step-btn"
                            data-step-period="${idx + 1}" ${idx >= total - 1 ? 'disabled' : ''}
                            title="Older month" aria-label="Older month">›</button>
                    </div>
                </header>
                <div class="month-calendar-grid weeks-${m.weekCount}" role="grid" aria-label="${escapeHtml(m.label)}">
                    ${weekdayHeaderHtml}
                    ${cellsHtml}
                </div>
            </section>
        `;
    }

    _renderYearCardHtml(yr, matchingDaysSet, idx, total) {
        const narrowWeekdayHtml = WEEKDAY_NARROW_LABELS
            .map(lbl => `<span class="year-mini-wd" aria-hidden="true">${lbl}</span>`)
            .join('');

        const miniMonthsHtml = yr.months.map(m => {
            const dayCellsHtml = m.weeks.flat().map(cell => {
                if (!cell.date) {
                    return '<span class="year-day-pad" aria-hidden="true"></span>';
                }
                const r = cell.rollup;
                const searchCls = matchingDaysSet
                    ? (cell.isSearchMatch ? ' is-search-match' : ' is-dimmed')
                    : '';
                const stateCls = r
                    ? `has-data i${r.intensity}${r.hasMilestone ? ' m' : ''}`
                    : 'is-empty';
                return `<button type="button" class="year-day-btn ${stateCls}${searchCls}" data-open-day="${cell.date}">${cell.dayOfMonth}</button>`;
            }).join('');

            return `
                <div class="year-mini-month" data-drill-month="${escapeHtml(m.monthKey)}">
                    <button type="button" class="year-mini-month-title"
                        data-drill-month="${escapeHtml(m.monthKey)}"
                        title="Open ${escapeHtml(m.name)} ${yr.year} in Monthly view">
                        <span>${escapeHtml(m.name)}</span>
                        <span class="period-drill-chevron" aria-hidden="true">›</span>
                    </button>
                    <div class="year-mini-cal">
                        ${narrowWeekdayHtml}
                        ${dayCellsHtml}
                    </div>
                </div>
            `;
        }).join('');

        return `
            <section class="timeline-period-card timeline-year-card"
                data-year="${yr.year}"
                data-period-label="${yr.year}">
                <header class="period-screen-header">
                    <h2 class="period-card-title">${yr.year}</h2>
                    <div class="period-step-nav">
                        <button type="button" class="icon-btn period-step-btn"
                            data-step-period="${idx - 1}" ${idx === 0 ? 'disabled' : ''}
                            title="Newer year" aria-label="Newer year">‹</button>
                        <button type="button" class="icon-btn period-step-btn"
                            data-step-period="${idx + 1}" ${idx >= total - 1 ? 'disabled' : ''}
                            title="Older year" aria-label="Older year">›</button>
                    </div>
                </header>
                <div class="year-12months-grid">
                    ${miniMonthsHtml}
                </div>
            </section>
        `;
    }

    _renderAllTimeHeaderHtml(referenceYear) {
        const weekColsCount = 53;
        const monthLabelMap = new Map((referenceYear?.monthLabels || []).map(m => [m.weekIndex, m.label]));
        const headers = Array.from({ length: weekColsCount }, (_, wIdx) => {
            const lbl = monthLabelMap.get(wIdx) || '';
            return `<span class="alltime-month-col-lbl">${escapeHtml(lbl)}</span>`;
        }).join('');

        return `
            <div class="alltime-axis-header" aria-hidden="true">
                <span class="alltime-year-spacer"></span>
                <div class="alltime-month-cols">${headers}</div>
            </div>
        `;
    }

    _renderAllTimeYearRowHtml(yr, matchingDaysSet) {
        const paddedWeeks = yr.weeks.length < 53
            ? [...yr.weeks, ...Array.from({ length: 53 - yr.weeks.length }, () => new Array(7).fill(null))]
            : yr.weeks;

        const weekColsHtml = paddedWeeks.map(week => `
            <div class="alltime-week-col">
                ${week.map(sq => {
                    if (!sq) {
                        return '<span class="ad-pad" aria-hidden="true"></span>';
                    }
                    const searchCls = matchingDaysSet
                        ? (sq.isSearchMatch ? ' sm' : ' dm')
                        : '';
                    return `<button type="button" class="ad i${sq.intensity}${sq.hasMilestone ? ' m' : ''}${searchCls}" data-open-day="${sq.date}"></button>`;
                }).join('')}
            </div>
        `).join('');

        return `
            <section class="alltime-year-row"
                data-year="${yr.year}"
                data-drill-year="${yr.year}"
                data-period-label="${yr.year}">
                <button type="button" class="alltime-year-lbl"
                    data-drill-year="${yr.year}"
                    title="Open ${yr.year} in Yearly view">
                    <span>${yr.year}</span>
                    <span class="period-drill-chevron" aria-hidden="true">›</span>
                </button>
                <div class="alltime-weeks-grid" role="group" aria-label="${yr.year} days">
                    ${weekColsHtml}
                </div>
            </section>
        `;
    }

    _showHoverTip(dayBtn) {
        if (!dayBtn || this.viewMode === 'days') return;
        const tipEl = this.querySelector('#timeline-hover-tip');
        if (!tipEl) return;
        const dateStr = dayBtn.dataset.openDay;
        if (!dateStr) return;

        const dec = this._decoratedDayMap.get(dateStr);
        tipEl.textContent = dec ? dec.tooltip : `${dateStr} · No recorded events`;
        tipEl.classList.add('is-visible');

        const rect = dayBtn.getBoundingClientRect();
        const tipW = tipEl.offsetWidth || 220;
        const tipH = tipEl.offsetHeight || 28;
        const vw = window.innerWidth || 1280;

        let x = rect.left + rect.width / 2 - tipW / 2;
        x = Math.max(8, Math.min(vw - tipW - 8, x));
        let y = rect.top - tipH - 6;
        if (y < 56) {
            y = rect.bottom + 6;
        }
        tipEl.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
    }

    _hideHoverTip() {
        const tipEl = this.querySelector('#timeline-hover-tip');
        if (tipEl) tipEl.classList.remove('is-visible');
    }

    updateStats() {
        const stats = this.querySelector('#timeline-stats');
        if (!stats) return;

        if (this.viewMode !== 'days') {
            stats.textContent = this._periodStatsText || '';
            return;
        }

        const hasFilter = Boolean(this.searchQuery.trim());
        if (this.days.length === 0) {
            stats.textContent = hasFilter ? '0 matching days' : '';
        } else if (this.loadedDays >= this.days.length) {
            const noun = hasFilter ? 'matching day' : 'day';
            const suffix = hasFilter ? '' : ' with data';
            stats.textContent = `${this.days.length} ${noun}${this.days.length > 1 ? 's' : ''}${suffix}`;
        } else {
            const noun = hasFilter ? 'matching days' : 'days';
            stats.textContent = `${this.loadedDays} of ${this.days.length} ${noun}`;
        }
    }

    updateScale() {
        const scaleEl = this.querySelector('#timeline-scale');
        const container = this.getScrollContainer();
        const content = this.querySelector('#timeline-content');

        if (!scaleEl) return;
        scaleEl.replaceChildren();

        if (!container || !content) return;
        if (typeof getComputedStyle === 'function' && getComputedStyle(scaleEl).display === 'none') {
            return;
        }

        const containerRect = container.getBoundingClientRect();
        const controlsEl = this.querySelector('.timeline-controls');
        const controlsBottom = controlsEl ? controlsEl.getBoundingClientRect().bottom : containerRect.top;
        const scaleTop = Math.max(0, Math.round(Math.max(containerRect.top, controlsBottom)));
        scaleEl.style.top = `${scaleTop}px`;

        const totalHeight = container.scrollHeight;
        const viewHeight = container.clientHeight;
        const scaleViewHeight = Math.max(1, Math.round(containerRect.bottom - scaleTop));
        if (totalHeight <= viewHeight + 12 || viewHeight <= 0) return;

        if (this.viewMode !== 'days') {
            const totalItems = this._periodItems.length;
            if (totalItems < 2) return;

            const renderedEls = this._getRenderedPeriodElements();
            if (renderedEls.length === 0) return;

            const firstTop = renderedEls[0].getBoundingClientRect().top - containerRect.top + container.scrollTop;
            const lastBottom = renderedEls[renderedEls.length - 1].getBoundingClientRect().bottom - containerRect.top + container.scrollTop;
            const avgH = Math.max(40, (lastBottom - firstTop) / renderedEls.length);

            const minGapPct = (26 / scaleViewHeight) * 100;
            let lastPct = -Infinity;

            for (let idx = 0; idx < totalItems; idx++) {
                const item = this._periodItems[idx];
                const label = this.viewMode === 'month' ? item.shortLabel : String(item.year);
                let top;
                if (idx < renderedEls.length) {
                    const r = renderedEls[idx].getBoundingClientRect();
                    top = r.top - containerRect.top + container.scrollTop;
                } else {
                    top = lastBottom + (idx - renderedEls.length) * avgH;
                }
                const pct = Math.min(97, Math.max(3, (top / totalHeight) * 100));
                if (pct - lastPct <= minGapPct) continue;
                lastPct = pct;

                const marker = document.createElement('button');
                marker.type = 'button';
                marker.className = 'scale-marker';
                marker.textContent = label;
                marker.style.top = `${pct}%`;
                marker.title = `Jump to ${label}`;
                marker.setAttribute('aria-label', `Jump to ${label}`);
                marker.addEventListener('click', (e) => {
                    e.stopPropagation();
                    this.jumpToPeriodIndex(idx, { syncUrl: true });
                });
                scaleEl.appendChild(marker);
            }
            return;
        }

        if (!this.days || this.days.length === 0) return;

        const dayEls = Array.from(content.children).filter(el => el.tagName === 'TIMELINE-DAY');
        if (dayEls.length === 0) return;

        const renderedOffsetsByDate = new Map();
        for (const dayEl of dayEls) {
            const dateStr = dayEl.dataset.date;
            if (!dateStr) continue;
            const dayRect = dayEl.getBoundingClientRect();
            renderedOffsetsByDate.set(dateStr, dayRect.top - containerRect.top + container.scrollTop);
        }

        const firstRect = dayEls[0].getBoundingClientRect();
        const lastRect = dayEls[dayEls.length - 1].getBoundingClientRect();
        const firstTop = firstRect.top - containerRect.top + container.scrollTop;
        const renderedBottom = lastRect.bottom - containerRect.top + container.scrollTop;

        const markers = computeMonthMarkers({
            days: this.days,
            loadedDays: this.loadedDays,
            renderedOffsetsByDate,
            firstTop,
            renderedBottom,
            totalHeight,
            viewHeight: scaleViewHeight
        });

        for (const item of markers) {
            const marker = document.createElement('button');
            marker.type = 'button';
            marker.className = 'scale-marker';
            marker.textContent = item.label;
            marker.style.top = `${item.pct}%`;
            marker.title = `Jump to ${item.label}`;
            marker.setAttribute('aria-label', `Jump to ${item.label}`);

            marker.addEventListener('click', (e) => {
                e.stopPropagation();
                this.jumpToDate(item.date, { syncUrl: true });
            });

            scaleEl.appendChild(marker);
        }
    }

    setupScrollListeners() {
        const container = this.getScrollContainer();
        if (!container) return;

        if (this._scrollHandler) {
            container.removeEventListener('scroll', this._scrollHandler);
            window.removeEventListener('pointermove', this._mouseMoveHandler, true);
        }
        if (this._keyDownHandler) {
            window.removeEventListener('keydown', this._keyDownHandler);
        }
        if (this._resizeObserver) {
            this._resizeObserver.disconnect();
            this._resizeObserver = null;
        }

        this._scrollHandler = this.handleScroll.bind(this);
        this._mouseMoveHandler = this.handleMouseMove.bind(this);
        this._keyDownHandler = this.handleKeyDown.bind(this);

        container.addEventListener('scroll', this._scrollHandler, { passive: true });
        window.addEventListener('pointermove', this._mouseMoveHandler, { passive: true, capture: true });
        window.addEventListener('keydown', this._keyDownHandler);

        if (typeof ResizeObserver === 'function') {
            this._resizeObserver = new ResizeObserver(() => {
                if (!this.isConnected) return;
                this.updateScale();
            });
            this._resizeObserver.observe(container);
        }
    }

    handleKeyDown(e) {
        if (!this.isConnected || this.hidden || this.offsetParent === null) return;
        if (e.metaKey || e.ctrlKey || e.altKey) return;
        const tag = e.target?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable) return;

        if (e.key === '+' || e.key === '=') {
            e.preventDefault();
            this.stepZoom('in');
        } else if (e.key === '-') {
            e.preventDefault();
            this.stepZoom('out');
        }
    }

    disconnectedCallback() {
        const container = this.getScrollContainer();
        if (container && this._scrollHandler) {
            container.removeEventListener('scroll', this._scrollHandler);
        }
        if (this._mouseMoveHandler) {
            window.removeEventListener('pointermove', this._mouseMoveHandler, true);
        }
        if (this._keyDownHandler) {
            window.removeEventListener('keydown', this._keyDownHandler);
        }
        if (this._resizeObserver) {
            this._resizeObserver.disconnect();
            this._resizeObserver = null;
        }
        if (this._scrollRafId) {
            cancelAnimationFrame(this._scrollRafId);
            this._scrollRafId = 0;
        }
        clearTimeout(this._scrollTimeout);
        clearTimeout(this._searchDebounceTimer);
        clearTimeout(this._highlightClearTimer);
        this.teardownSentinel();
        super.disconnectedCallback();
    }

    handleMouseMove(e) {
        this.lastMouseY = e.clientY;
        this.lastMouseMoveTime = Date.now();

        if (this.isScrolling && !this._scrollRafId) {
            this._scrollRafId = requestAnimationFrame(() => {
                this._scrollRafId = 0;
                if (this.isConnected && this.isScrolling) this.updateIndicator();
            });
        }
    }

    handleScroll() {
        if (!this.isConnected) return;

        this.isScrolling = true;
        this._hideHoverTip();

        if (!this._scrollRafId) {
            this._scrollRafId = requestAnimationFrame(() => {
                this._scrollRafId = 0;
                if (!this.isConnected) return;
                this.updateIndicator();
                this.loadMoreIfSentinelVisible();
            });
        }

        clearTimeout(this._scrollTimeout);
        this._scrollTimeout = setTimeout(() => {
            this.isScrolling = false;
            this.hideIndicator();
        }, 500);
    }

    hideIndicator() {
        const indicator = this.querySelector('#timeline-date-indicator');
        if (indicator) indicator.style.display = 'none';
    }

    updateIndicator() {
        const container = this.getScrollContainer();
        if (!container) return;

        const indicator = this.querySelector('#timeline-date-indicator');
        if (!indicator) return;

        let targetY = this.lastMouseY;
        const now = Date.now();
        const mouseAge = now - (this.lastMouseMoveTime || 0);

        if (mouseAge > 100 && this.isScrolling) {
            const trackHeight = container.clientHeight;
            const contentHeight = container.scrollHeight;
            const scrollTop = container.scrollTop;

            if (contentHeight > trackHeight) {
                const minThumb = 30;
                const thumbHeight = Math.max(minThumb, trackHeight * (trackHeight / contentHeight));
                const scrollableDist = contentHeight - trackHeight;
                const trackScrollableDist = trackHeight - thumbHeight;
                const ratio = scrollTop / scrollableDist;
                const thumbTop = ratio * trackScrollableDist;
                const thumbCenter = thumbTop + thumbHeight / 2;
                const containerRect = container.getBoundingClientRect();
                targetY = containerRect.top + thumbCenter;
            }
        }

        if (!targetY) return;

        const rect = container.getBoundingClientRect();
        if (targetY < rect.top || targetY > rect.bottom) {
            indicator.style.display = 'none';
            return;
        }

        const dateStr = this.findDateAtPosition(targetY);

        if (dateStr) {
            indicator.textContent = dateStr;
            indicator.style.display = 'block';
            indicator.style.top = `${targetY}px`;
        } else {
            indicator.style.display = 'none';
        }
    }

    findDateAtPosition(clientY) {
        const content = this.querySelector('#timeline-content');
        if (!content) return null;

        if (this.viewMode !== 'days') {
            const cards = Array.from(content.querySelectorAll('[data-period-label]'));
            if (cards.length === 0) return null;
            for (const c of cards) {
                const r = c.getBoundingClientRect();
                if (clientY >= r.top && clientY <= r.bottom) {
                    return c.dataset.periodLabel;
                }
            }
            if (clientY < cards[0].getBoundingClientRect().top) return cards[0].dataset.periodLabel;
            return cards[cards.length - 1].dataset.periodLabel;
        }

        const days = Array.from(content.children).filter(el => el.tagName === 'TIMELINE-DAY');
        if (days.length === 0) return null;

        for (const day of days) {
            const rect = day.getBoundingClientRect();
            if (clientY >= rect.top && clientY <= rect.bottom) {
                return day.dataset.date;
            }
        }

        const firstRect = days[0].getBoundingClientRect();
        if (clientY < firstRect.top) return days[0].dataset.date;

        const lastRect = days[days.length - 1].getBoundingClientRect();
        if (clientY > lastRect.bottom) {
            if (this.spacer && this.loadedDays < this.days.length) {
                const spacerHeight = this.spacer.offsetHeight;
                const estimated = estimateUnrenderedDateAtOffset({
                    days: this.days,
                    loadedDays: this.loadedDays,
                    offsetBelowRendered: clientY - lastRect.bottom,
                    spacerHeight
                });
                if (estimated) return estimated;
            }
            return days[days.length - 1].dataset.date;
        }

        let closestDate = null;
        let minDist = Infinity;

        for (const day of days) {
            const rect = day.getBoundingClientRect();
            const dist = Math.abs(clientY - (rect.top + rect.height / 2));
            if (dist < minDist) {
                minDist = dist;
                closestDate = day.dataset.date;
            }
        }

        return closestDate;
    }

    async render() {
        const initialRoute = this._readCurrentHashRoute();
        this.viewMode = initialRoute.mode;
        this.searchQuery = initialRoute.query;

        const template = document.getElementById('timeline-view-template');
        this.replaceChildren(template.content.cloneNode(true));
        this.dataset.mode = this.viewMode;
        this._syncModeSwitchButtons();

        const zoomControl = this.querySelector('.timeline-zoom-control');
        if (zoomControl) {
            zoomControl.addEventListener('click', (e) => {
                const stepBtn = e.target.closest('[data-zoom-dir]');
                if (stepBtn && !stepBtn.disabled) {
                    this.stepZoom(stepBtn.dataset.zoomDir);
                }
            });
        }

        const searchInput = this.querySelector('#timeline-search-input');
        if (searchInput) {
            searchInput.value = this.searchQuery;
            searchInput.addEventListener('input', () => {
                const next = searchInput.value;
                clearTimeout(this._searchDebounceTimer);
                const applyFilter = () => {
                    if (this.searchQuery === next) return;
                    this.searchQuery = next;
                    this.highlightQuery = '';
                    this._commitUrlHash(
                        { mode: this.viewMode, target: this._getCanonicalTarget(), query: next },
                        { replace: true }
                    );
                    const scroller = this.getScrollContainer();
                    if (scroller) scroller.scrollTop = 0;
                    this._activeLoadPromise = this.loadData();
                };
                if (!next.trim()) {
                    applyFilter();
                } else {
                    this._searchDebounceTimer = setTimeout(applyFilter, 120);
                }
            });
        }

        const timelineContent = this.querySelector('#timeline-content');
        if (timelineContent) {
            timelineContent.addEventListener('click', (e) => {
                const openDayBtn = e.target.closest('[data-open-day]');
                if (openDayBtn) {
                    this.drillToDay(openDayBtn.dataset.openDay);
                    return;
                }
                const stepPeriodBtn = e.target.closest('[data-step-period]');
                if (stepPeriodBtn && !stepPeriodBtn.disabled) {
                    this.jumpToPeriodIndex(Number(stepPeriodBtn.dataset.stepPeriod), { syncUrl: true });
                    return;
                }
                const monthBtn = e.target.closest('[data-drill-month]');
                if (monthBtn) {
                    this.drillToMonth(monthBtn.dataset.drillMonth);
                    return;
                }
                const yearBtn = e.target.closest('[data-drill-year]');
                if (yearBtn) {
                    this.drillToYear(yearBtn.dataset.drillYear);
                    return;
                }
                if (e.target.closest('[data-action="timeline-search-all"]')) {
                    this.dispatchEvent(new CustomEvent('open-global-search', {
                        detail: { query: this.searchQuery.trim(), scope: 'all' },
                        bubbles: true,
                        composed: true
                    }));
                } else if (e.target.closest('[data-action="timeline-clear-search"]')) {
                    this.searchQuery = '';
                    this.highlightQuery = '';
                    if (searchInput) {
                        searchInput.value = '';
                        searchInput.focus();
                    }
                    this._commitUrlHash(
                        { mode: this.viewMode, target: this._getCanonicalTarget(), query: '' },
                        { replace: true }
                    );
                    this._activeLoadPromise = this.loadData();
                }
            });

            timelineContent.addEventListener('pointerover', (e) => {
                if (this.viewMode === 'days') return;
                const dayBtn = e.target.closest('[data-open-day]');
                if (dayBtn) {
                    this._showHoverTip(dayBtn);
                }
            });
            timelineContent.addEventListener('pointerout', (e) => {
                if (this.viewMode === 'days') return;
                if (e.target.closest('[data-open-day]')) {
                    this._hideHoverTip();
                }
            });
            timelineContent.addEventListener('focusin', (e) => {
                if (this.viewMode === 'days') return;
                const dayBtn = e.target.closest('[data-open-day]');
                if (dayBtn) {
                    this._showHoverTip(dayBtn);
                }
            });
            timelineContent.addEventListener('focusout', () => {
                this._hideHoverTip();
            });
        }

        this.setupScrollListeners();

        await this._applyTimelineRoute(initialRoute, {
            updateHash: false,
            scrollTop: !initialRoute.target
        });
    }

}

customElements.define('timeline-view', TimelineView);
