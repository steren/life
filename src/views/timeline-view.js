import * as dataRepository from '../services/data-repository.js';
import { DataView } from '../components/data-view/data-view.js';
import '../components/timeline-day.js';
import { getDaysWindow, toDayKey, parseLocalDate } from '../utils/day-range.js';
import { escapeHtml } from '../utils/html.js';
import {
    estimatePendingHeight,
    computeMonthMarkers,
    estimateUnrenderedDateAtOffset
} from '../utils/timeline-scroll.js';

// Tables feeding the timeline, with the condition qualifying a row as an event.
const TIMELINE_SOURCES = [
    { table: 'location' },
    { table: 'place_visits' },
    { table: 'steps', where: 'count > 0' },
    { table: 'activities', where: "type IS NOT NULL AND type != 'Walking'" },
    { table: 'weight' },
    { table: 'sleep' },
    { table: 'nutrition_daily', where: 'energy_kcal > 0' },
    { table: 'nutrition_servings' },
    { table: 'music' },
    { table: 'dives' },
    { table: 'posts' },
    { table: 'calendar_events' }
];

// Days rendered per batch. Further batches load as the user scrolls down.
const DAYS_PER_CHUNK = 10;

// Maximum days loaded synchronously per frame when jumping far down the timeline via a month chip.
const MAX_JUMP_DAYS_PER_FRAME = 120;

// How close to the end of the timeline the user must scroll to trigger the next batch.
const LOAD_MORE_MARGIN_PX = 600;

export class TimelineView extends DataView {
    constructor() {
        super();
        this.days = [];
        this.loadedDays = 0;
        this.isLoadingChunk = false;
        this.sentinel = null;
        this.sentinelObserver = null;
        this.spacer = null;
        this._resizeObserver = null;
        this._loadGen = 0;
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
        this._activeLoadPromise = this.loadData();
    }

    getScrollContainer() {
        return this.closest('.view-container') || document.getElementById('view-container');
    }

    /**
     * Lists the days holding data for the selected range, then renders the first batch.
     * Remaining days are rendered on demand by loadNextChunk() as the user scrolls.
     */
    async loadData() {
        const content = this.querySelector('#timeline-content');
        if (!content) return;

        const loadGen = ++this._loadGen;
        await this.showLoading();
        if (loadGen !== this._loadGen || !this.isConnected) return;

        try {
            this.teardownSentinel();
            content.innerHTML = '';
            this.days = [];
            this.loadedDays = 0;

            const startDate = this.startDate;
            const endDate = this.endDate;

            if (!startDate || !endDate) return;

            this.rangeStartTs = new Date(startDate + 'T00:00:00').getTime();
            this.rangeEndTs = new Date(endDate + 'T23:59:59.999').getTime();

            const trimmedSearch = this.searchQuery.trim();
            this.days = trimmedSearch
                ? dataRepository.getTimelineMatchingDays(trimmedSearch, this.rangeStartTs, this.rangeEndTs, TIMELINE_SOURCES)
                : dataRepository.getDaysWithData(TIMELINE_SOURCES, this.rangeStartTs, this.rangeEndTs);

            if (this.days.length === 0) {
                if (trimmedSearch) {
                    content.innerHTML = `
                        <div class="no-data timeline-search-empty">
                            <p>No days matching <strong>${escapeHtml(trimmedSearch)}</strong> in this date range.</p>
                            <div class="timeline-search-empty-actions">
                                <button type="button" class="primary-btn" data-action="timeline-search-all">Search All Time</button>
                                <button type="button" class="secondary-btn" data-action="timeline-clear-search">Clear Filter</button>
                            </div>
                        </div>
                    `;
                } else {
                    content.innerHTML = '<div class="no-data">No events found for this period.</div>';
                }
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
                const dayEvents = eventsByDay[dateStr];
                if (!dayEvents || dayEvents.length === 0) return;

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
     * Renders the next batch of days, reading only the events those days need,
     * and refreshes both the virtualized spacer and month jump chips immediately.
     */
    loadNextChunk() {
        const added = this.appendDaysBatch(DAYS_PER_CHUNK);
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
    async jumpToDate(dateStr) {
        const container = this.getScrollContainer();
        const content = this.querySelector('#timeline-content');
        if (!container || !content || !dateStr) return;

        const targetIndex = this.days.indexOf(dateStr);
        if (targetIndex === -1) return;

        const desiredLoaded = Math.min(this.days.length, targetIndex + DAYS_PER_CHUNK);
        const needToLoad = desiredLoaded - this.loadedDays;
        const loadedNewChunks = needToLoad > 0;
        const loadGen = this._loadGen;

        if (needToLoad > MAX_JUMP_DAYS_PER_FRAME) {
            await this.showLoading();
        }

        try {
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
            if (needToLoad > MAX_JUMP_DAYS_PER_FRAME && loadGen === this._loadGen) {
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

        const containerRect = container.getBoundingClientRect();
        const dayRect = targetEl.getBoundingClientRect();
        const targetTop = Math.max(0, dayRect.top - containerRect.top + container.scrollTop - 8);

        const prefersReducedMotion = typeof window !== 'undefined' &&
            typeof window.matchMedia === 'function' &&
            window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        const distance = Math.abs(targetTop - container.scrollTop);
        const useSmooth = !loadedNewChunks && !prefersReducedMotion && distance <= container.clientHeight * 4;

        container.scrollTo({
            top: targetTop,
            behavior: useSmooth ? 'smooth' : 'auto'
        });
    }

    /**
     * Scrolls directly to `dateStr` (used by Global Search navigation), applying an optional
     * highlight query so matching items expand and highlight without hiding neighboring days.
     */
    async focusDate(dateStr, { highlightQuery = '' } = {}) {
        if (this._activeLoadPromise) {
            await this._activeLoadPromise;
        }
        if (!this.isConnected || !dateStr) return;

        if (this.searchQuery && !this.days.includes(dateStr)) {
            this.searchQuery = '';
            const searchInput = this.querySelector('#timeline-search-input');
            if (searchInput) searchInput.value = '';
            this._activeLoadPromise = this.loadData();
            await this._activeLoadPromise;
        }

        this.highlightQuery = String(highlightQuery || '').trim();
        await this.jumpToDate(dateStr);
        if (!this.isConnected) return;

        const content = this.querySelector('#timeline-content');
        if (!content) return;

        content.querySelectorAll('.day-card.is-search-target').forEach(el => {
            el.classList.remove('is-search-target');
        });

        const targetEl = content.querySelector(`timeline-day[data-date="${dateStr}"]`);
        if (targetEl) {
            if (this.highlightQuery && typeof targetEl.setHighlightQuery === 'function') {
                targetEl.setHighlightQuery(this.highlightQuery);
            }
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
     * Reads every event of the given days and groups them by day.
     * @param {string[]} chunkDays days ('YYYY-MM-DD'), most recent first
     * @returns {Object<string, Array>} events indexed by day
     */
    fetchEvents(chunkDays) {
        // The day list is contiguous, so this window holds exactly these days' events.
        const { startTs, endTs } = getDaysWindow(chunkDays, this.rangeStartTs, this.rangeEndTs);
        const chunkDaySet = new Set(chunkDays);

        const read = (table) => dataRepository.getTimestampRangeData(table, startTs, endTs, 'DESC');

        const events = [];

        // 1. Fetch Location GPS points (coalescing dense un-noted pings within 30-min windows per day
        //    so 1-minute GPS logs never flood the DOM with thousands of cards)
        try {
            const rawLocations = read('location');
            const GPS_COALESCE_MS = 30 * 60 * 1000;
            let activeCluster = null;

            const flushCluster = () => {
                if (!activeCluster) return;
                const { lead, count } = activeCluster;
                events.push({
                    timestamp: lead.timestamp,
                    type: 'location',
                    lat: lead.lat,
                    lng: lead.lng,
                    activity_type: lead.activity_type,
                    title: count > 1 ? `Location Update (${count} pts)` : 'Location Update',
                    details: `${lead.lat.toFixed(4)}, ${lead.lng.toFixed(4)}`,
                    note: lead.note
                });
                activeCluster = null;
            };

            // `rawLocations` is ordered DESC by timestamp
            for (const row of rawLocations) {
                if (row.note) {
                    flushCluster();
                    events.push({
                        timestamp: row.timestamp,
                        type: 'location',
                        lat: row.lat,
                        lng: row.lng,
                        activity_type: row.activity_type,
                        title: 'Location Update',
                        details: `${row.lat.toFixed(4)}, ${row.lng.toFixed(4)}`,
                        note: row.note
                    });
                    continue;
                }

                const dayKey = toDayKey(row.timestamp);
                if (
                    activeCluster &&
                    activeCluster.dayKey === dayKey &&
                    (activeCluster.lastTs - row.timestamp) <= GPS_COALESCE_MS
                ) {
                    activeCluster.count++;
                    activeCluster.lastTs = row.timestamp;
                } else {
                    flushCluster();
                    activeCluster = { lead: row, dayKey, lastTs: row.timestamp, count: 1 };
                }
            }
            flushCluster();
        } catch (e) { console.warn('Location fetch failed', e); }

        // 1b. Fetch Place Visits (expanding multi-day stays across every overlapped day)
        try {
            dataRepository.getPlaceVisitsInRange(startTs, endTs, 'DESC').forEach(visit => {
                const overlappedDays = dataRepository.expandPlaceVisitDays(visit, startTs, endTs);
                overlappedDays.forEach(dayKey => {
                    if (!chunkDaySet.has(dayKey)) return;
                    events.push({
                        timestamp: visit.timestamp,
                        end_timestamp: visit.end_timestamp,
                        dayKey,
                        type: 'place_visit',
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
        } catch (e) { console.warn('Place visits fetch failed', e); }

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
                        details: `${row.count} steps` + (row.distance_meters ? `, ${(row.distance_meters / 1000).toFixed(2)}km` : ''),
                        note: row.note
                    });
                }
            });
        } catch (e) { console.warn('Steps fetch failed', e); }

        // 2b. Fetch Workouts (any activity that isn't walking)
        try {
            read('activities').forEach(row => {
                if (!row.type || row.type === 'Walking') return;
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
                    note: row.note
                });
            });
        } catch (e) { console.warn('Activities fetch failed', e); }

        // 3. Fetch Weight
        try {
            read('weight').forEach(row => {
                events.push({
                    timestamp: row.timestamp,
                    type: 'weight',
                    title: 'Weight Measurement',
                    details: `${row.weight_kg} kg`,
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
                    tz_offset_minutes: row.tz_offset_minutes,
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
            read('posts').forEach(row => {
                events.push({
                    timestamp: row.timestamp,
                    type: 'post',
                    text: row.text,
                    likes: row.likes,
                    reposts: row.reposts,
                    reply_to: row.reply_to,
                    note: row.note
                });
            });
        } catch (e) { console.warn('Posts fetch failed', e); }

        // Group by Day
        const groupedByDay = {};
        events.forEach(event => {
            const dateStr = event.dayKey || toDayKey(event.timestamp);
            if (!groupedByDay[dateStr]) {
                groupedByDay[dateStr] = [];
            }
            groupedByDay[dateStr].push(event);
        });

        return groupedByDay;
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

        const content = this.querySelector('#timeline-content');
        if (!content) return;

        const dayEls = Array.from(content.children).filter(el => el.tagName === 'TIMELINE-DAY');
        if (dayEls.length === 0) return;

        const first = dayEls[0];
        const last = dayEls[dayEls.length - 1];
        const renderedHeight = last.offsetTop + last.offsetHeight - first.offsetTop;

        const pending = estimatePendingHeight(renderedHeight, dayEls.length, this.days.length - this.loadedDays);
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

    updateStats() {
        const stats = this.querySelector('#timeline-stats');
        if (!stats) return;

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
        scaleEl.innerHTML = '';

        if (!container || !content || !this.days || this.days.length === 0) return;

        const dayEls = Array.from(content.children).filter(el => el.tagName === 'TIMELINE-DAY');
        if (dayEls.length === 0) return;

        const containerRect = container.getBoundingClientRect();
        // Keep the fixed scale rail aligned below the header even when the header wraps onto two rows
        scaleEl.style.top = `${Math.max(0, Math.round(containerRect.top))}px`;

        const totalHeight = container.scrollHeight;
        const viewHeight = container.clientHeight;
        if (totalHeight <= viewHeight || viewHeight <= 0) return;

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
            viewHeight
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
                this.jumpToDate(item.date);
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
        if (this._resizeObserver) {
            this._resizeObserver.disconnect();
            this._resizeObserver = null;
        }

        this._scrollHandler = this.handleScroll.bind(this);
        this._mouseMoveHandler = this.handleMouseMove.bind(this);

        container.addEventListener('scroll', this._scrollHandler, { passive: true });
        // Use capture: true to attempt to catch events before they are swallowed
        window.addEventListener('pointermove', this._mouseMoveHandler, { passive: true, capture: true });

        if (typeof ResizeObserver === 'function') {
            this._resizeObserver = new ResizeObserver(() => {
                if (!this.isConnected) return;
                this.updateScale();
            });
            this._resizeObserver.observe(container);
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
        if (this._resizeObserver) {
            this._resizeObserver.disconnect();
            this._resizeObserver = null;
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

        // Always update if we are visible/scrolling, or if we want hover effect.
        // For now, only update if scrolling was recently active or just keep it responsive.
        if (this.isScrolling) {
            this.updateIndicator();
        }
    }

    handleScroll() {
        if (!this.isConnected) return;

        this.isScrolling = true;
        this.updateIndicator();

        // A jump into the reserved space leaves the sentinel behind, out of the
        // observer's reach: check it on every scroll so days keep loading.
        this.loadMoreIfSentinelVisible();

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

        // Fallback: If mouse hasn't moved recently but we are scrolling, 
        // it's likely a scrollbar drag where events are swallowed.
        // Estimate position based on scroll thumb.
        if (mouseAge > 100 && this.isScrolling) {
            const trackHeight = container.clientHeight;
            const contentHeight = container.scrollHeight;
            const scrollTop = container.scrollTop;

            if (contentHeight > trackHeight) {
                // Estimate thumb position
                // Thumb height is variable, usually: trackHeight * (trackHeight / contentHeight)
                const minThumb = 30; // Min px
                let thumbHeight = Math.max(minThumb, trackHeight * (trackHeight / contentHeight));

                const scrollableDist = contentHeight - trackHeight;
                const trackScrollableDist = trackHeight - thumbHeight;

                const ratio = scrollTop / scrollableDist;
                const thumbTop = ratio * trackScrollableDist;
                const thumbCenter = thumbTop + thumbHeight / 2;

                const containerRect = container.getBoundingClientRect();
                const estimatedY = containerRect.top + thumbCenter;

                // Only use estimate if reasonable (e.g. mouse was near scrollbar last time)
                // Or just assume if we are scrolling without mouse events, we are dragging scrollbar.
                targetY = estimatedY;
            }
        }

        if (!targetY) return;

        // Check bounds
        const rect = container.getBoundingClientRect();
        if (targetY < rect.top || targetY > rect.bottom) {
            indicator.style.display = 'none';
            return;
        }

        // Find date at targetY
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

        const days = Array.from(content.children).filter(el => el.tagName === 'TIMELINE-DAY');
        if (days.length === 0) return null;

        // 1. Check strict overlap
        for (const day of days) {
            const rect = day.getBoundingClientRect();
            if (clientY >= rect.top && clientY <= rect.bottom) {
                return day.dataset.date;
            }
        }

        // 2. Check closest if not overlapping (e.g. gap)
        // If above first element
        const firstRect = days[0].getBoundingClientRect();
        if (clientY < firstRect.top) return days[0].dataset.date;

        // If below last rendered element, estimate date across the virtualized spacer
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

        // If in between elements, find the one "above" the cursor (since we read top-down)
        // Iterate backwards to find first element whose bottom is above clientY?
        // Or just iterate forwards and keep track of last seen.

        // Simpler: Find the element with smallest distance to clientY
        let closestDate = null;
        let minDist = Infinity;

        for (const day of days) {
            const rect = day.getBoundingClientRect();
            // dist to center?
            const dist = Math.abs(clientY - (rect.top + rect.height / 2));
            if (dist < minDist) {
                minDist = dist;
                closestDate = day.dataset.date;
            }
        }

        return closestDate;
    }

    async render() {
        this.innerHTML = '';
        const template = document.getElementById('timeline-view-template');
        const content = template.content.cloneNode(true);
        this.appendChild(content);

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
                    this._activeLoadPromise = this.loadData();
                }
            });
        }

        this.setupScrollListeners(); // Setup listeners after render

        this._activeLoadPromise = this.loadData();
        await this._activeLoadPromise;
    }

}

customElements.define('timeline-view', TimelineView);
