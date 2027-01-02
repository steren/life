import { formatLocalDate, parseLocalDate, shiftLocalDays } from './day-range.js';

export const TIMELINE_MODES = ['days', 'month', 'year', 'all'];

export const WEEKDAY_SHORT_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
export const WEEKDAY_NARROW_LABELS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
export const MONTH_SHORT_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const MONTH_LONG_LABELS = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
];

export function normalizeTimelineMode(mode) {
    const clean = String(mode || '').trim().toLowerCase();
    if (clean === 'monthly' || clean === 'months') return 'month';
    if (clean === 'yearly' || clean === 'years') return 'year';
    if (clean === 'all-time' || clean === 'alltime' || clean === 'lifetime' || clean === 'grid') return 'all';
    if (clean === 'day' || clean === 'linear') return 'days';
    return TIMELINE_MODES.includes(clean) ? clean : 'days';
}

export function stepTimelineZoom(currentMode, direction) {
    const idx = TIMELINE_MODES.indexOf(normalizeTimelineMode(currentMode));
    if (direction === 'in') {
        return TIMELINE_MODES[Math.max(0, idx - 1)];
    }
    if (direction === 'out') {
        return TIMELINE_MODES[Math.min(TIMELINE_MODES.length - 1, idx + 1)];
    }
    return TIMELINE_MODES[idx];
}

/**
 * Formats a canonical Timeline URL hash storing zoom level, optional focused target
 * (`YYYY-MM-DD` for `days`, `YYYY-MM` for `month`, `YYYY` for `year` / `all`), and optional `?q=` filter.
 */
export function buildTimelineHash({ mode = 'days', target = null, query = '' } = {}) {
    const normalized = normalizeTimelineMode(mode);
    const cleanTarget = target != null ? String(target).trim() : '';
    let basePath = '#/timeline';

    if (normalized === 'days') {
        if (/^\d{4}-\d{2}-\d{2}$/.test(cleanTarget)) {
            basePath = `#/timeline/day/${cleanTarget}`;
        }
    } else if (normalized === 'month') {
        basePath = /^\d{4}-\d{2}$/.test(cleanTarget)
            ? `#/timeline/month/${cleanTarget}`
            : '#/timeline/month';
    } else if (normalized === 'year') {
        basePath = /^\d{4}$/.test(cleanTarget)
            ? `#/timeline/year/${cleanTarget}`
            : '#/timeline/year';
    } else if (normalized === 'all') {
        basePath = /^\d{4}$/.test(cleanTarget)
            ? `#/timeline/all/${cleanTarget}`
            : '#/timeline/all';
    }

    const trimmedQuery = String(query || '').trim();
    return trimmedQuery ? `${basePath}?q=${encodeURIComponent(trimmedQuery)}` : basePath;
}

/**
 * Parses a location hash or route path into `{ isTimeline, mode, target, query }`.
 */
export function parseTimelineHash(hashOrUrl = '') {
    const str = String(hashOrUrl || '').trim();
    const hashIdx = str.indexOf('#');
    const rawHash = (hashIdx >= 0 ? str.slice(hashIdx + 1) : str).replace(/^\/+/, '');
    const qIdx = rawHash.indexOf('?');
    const pathPart = qIdx === -1 ? rawHash : rawHash.slice(0, qIdx);
    const queryPart = qIdx === -1 ? '' : rawHash.slice(qIdx + 1);
    const parts = pathPart.split('/').filter(Boolean);

    let query = '';
    if (queryPart) {
        try {
            query = new URLSearchParams(queryPart).get('q') || '';
        } catch {
            query = '';
        }
    }

    if (parts[0] !== 'timeline') {
        return { isTimeline: false, mode: 'days', target: null, query };
    }

    const seg1 = parts[1] || '';
    const seg2 = parts[2] || '';

    if (!seg1) {
        return { isTimeline: true, mode: 'days', target: null, query };
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(seg1)) {
        return { isTimeline: true, mode: 'days', target: seg1, query };
    }
    if (/^\d{4}-\d{2}$/.test(seg1)) {
        return { isTimeline: true, mode: 'month', target: seg1, query };
    }
    if (/^\d{4}$/.test(seg1)) {
        return { isTimeline: true, mode: 'year', target: seg1, query };
    }

    const mode = normalizeTimelineMode(seg1);
    let target = null;
    if (mode === 'days' && /^\d{4}-\d{2}-\d{2}$/.test(seg2)) {
        target = seg2;
    } else if (mode === 'month' && /^\d{4}-\d{2}$/.test(seg2)) {
        target = seg2;
    } else if ((mode === 'year' || mode === 'all') && /^\d{4}$/.test(seg2)) {
        target = seg2;
    }

    return { isTimeline: true, mode, target, query };
}

export function makeTimelineRouteKey({ mode = 'days', target = null, query = '' } = {}) {
    const normalized = normalizeTimelineMode(mode);
    const cleanTarget = target != null ? String(target).trim() : '';
    const cleanQuery = String(query || '').trim();
    return `${normalized}|${cleanTarget}|${cleanQuery}`;
}

export function formatCompactCount(n) {
    const num = Number(n || 0);
    if (!Number.isFinite(num)) return '0';
    if (Math.abs(num) >= 1_000_000) {
        const m = num / 1_000_000;
        return `${m >= 10 ? Math.round(m) : m.toFixed(1).replace(/\.0$/, '')}M`;
    }
    if (Math.abs(num) >= 10_000) {
        const k = num / 1_000;
        return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, '')}k`;
    }
    if (Math.abs(num) >= 1_000) {
        return `${(num / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
    }
    return Math.round(num).toLocaleString('en-US');
}

export function daysInMonth(year, monthIndex) {
    return new Date(year, monthIndex + 1, 0).getDate();
}

export function mondayFirstWeekday(dateObj) {
    return (dateObj.getDay() + 6) % 7; // 0 = Mon .. 6 = Sun
}

function pad2(n) {
    return String(n).padStart(2, '0');
}

export function makeDateKey(year, monthIndex, day) {
    return `${year}-${pad2(monthIndex + 1)}-${pad2(day)}`;
}

export function makeMonthKey(year, monthIndex) {
    return `${year}-${pad2(monthIndex + 1)}`;
}

/**
 * Computes the effective `[startDate, endDate]` and `[startTs, endTs]` query window
 * for a Timeline zoom level:
 * - `'days'`: exact user-selected `[startDate, endDate]`
 * - `'month'`: full calendar months touched by `[startDate, endDate]` (`YYYY-MM-01` .. month end)
 * - `'year'`: full calendar years touched by `[startDate, endDate]` (`YYYY-01-01` .. `YYYY-12-31`)
 * - `'all'`: full calendar years covering `[startDate, endDate]` (or `archiveBounds` when supplied)
 */
export function resolveTimelineModeWindow(mode, startDate, endDate, archiveBounds = null) {
    const normalized = normalizeTimelineMode(mode);

    let effectiveStart = startDate;
    let effectiveEnd = endDate;

    if (normalized === 'all' && archiveBounds?.minDate && archiveBounds?.maxDate) {
        effectiveStart = archiveBounds.minDate;
        effectiveEnd = archiveBounds.maxDate;
    }

    if (!effectiveStart || !effectiveEnd) {
        return null;
    }
    if (effectiveStart > effectiveEnd) {
        [effectiveStart, effectiveEnd] = [effectiveEnd, effectiveStart];
    }

    const sObj = parseLocalDate(effectiveStart);
    const eObj = parseLocalDate(effectiveEnd);

    if (normalized === 'month') {
        const sYear = sObj.getFullYear();
        const sMonth = sObj.getMonth();
        const eYear = eObj.getFullYear();
        const eMonth = eObj.getMonth();
        effectiveStart = makeDateKey(sYear, sMonth, 1);
        effectiveEnd = makeDateKey(eYear, eMonth, daysInMonth(eYear, eMonth));
    } else if (normalized === 'year' || normalized === 'all') {
        const sYear = sObj.getFullYear();
        const eYear = eObj.getFullYear();
        effectiveStart = `${sYear}-01-01`;
        effectiveEnd = `${eYear}-12-31`;
    }

    return {
        mode: normalized,
        startDate: effectiveStart,
        endDate: effectiveEnd,
        startTs: new Date(`${effectiveStart}T00:00:00`).getTime(),
        endTs: new Date(`${effectiveEnd}T23:59:59.999`).getTime()
    };
}

function truncateChip(str, maxLen = 28) {
    const s = String(str || '').trim();
    if (s.length <= maxLen) return s;
    return `${s.slice(0, maxLen - 1).trimEnd()}…`;
}

/**
 * Decorates a single day's raw rollup with:
 * - `intensity` (`1..4`) for visual day cells
 * - `hasMilestone` (`true` when the day has a dive, workout, calendar event, or note)
 * - `icons` ordered by salience
 * - `entries`: discrete individual items recorded on THAT day (for Google-Calendar Month cells, zero cross-day aggregation)
 * - `headlines`: top 2 entries
 * - `tooltip`: hover summary for that single day
 */
export function decorateDayRollup(day) {
    if (!day) return null;

    const icons = [];
    const pushIcon = (ic) => {
        if (ic && !icons.includes(ic)) icons.push(ic);
    };

    if (day.dives.length > 0) pushIcon('dive');
    for (const w of day.workouts) {
        pushIcon(w.icon || 'workout');
    }
    if (Array.isArray(day.ecgs) && day.ecgs.length > 0) pushIcon('heart');
    if (day.places.length > 0 || day.locationPoints > 0 || (day.travelsCount || 0) > 0) pushIcon('place');
    if (day.calendarCount > 0) pushIcon('calendar');
    if (day.notes.length > 0) pushIcon('note');
    if ((day.orderItemsCount || 0) > 0) pushIcon('order');
    if (day.postsCount > 0) pushIcon('post');
    if (day.musicTracks > 0) pushIcon('music');
    if (day.caloriesKcal > 0 || day.servingsCount > 0) pushIcon('nutrition');
    if (day.sleepHours > 0) pushIcon('sleep');
    if (day.steps > 0) pushIcon('steps');
    if (day.weightKg > 0) pushIcon('weight');

    let pts = 0;
    if (day.dives.length > 0) pts += 4;
    if (day.workouts.length > 0) pts += 3 + Math.min(2, day.workouts.length - 1);
    if (Array.isArray(day.ecgs) && day.ecgs.length > 0) pts += 2;
    if (day.places.length > 0) pts += Math.min(3, day.places.length);
    else if (day.locationPoints > 0 || (day.travelsCount || 0) > 0) pts += 1;
    if (Array.isArray(day.travels) && day.travels.length > 0) pts += 2;
    if (day.calendarCount > 0) pts += Math.min(2, day.calendarCount);
    if (day.notes.length > 0) pts += 2;
    if ((day.orderItemsCount || 0) > 0) pts += 1;
    if (day.postsCount > 0) pts += 1;
    if (day.steps >= 10000) pts += 3;
    else if (day.steps >= 6000) pts += 2;
    else if (day.steps > 0) pts += 1;
    if (day.sleepHours > 0) pts += 1;
    if (day.caloriesKcal > 0 || day.servingsCount > 0) pts += 1;
    if (day.musicDurationMs >= 3600000) pts += 2;
    else if (day.musicTracks > 0) pts += 1;
    if (day.weightKg > 0) pts += 1;

    const intensity = pts >= 8 ? 4 : (pts >= 5 ? 3 : (pts >= 3 ? 2 : 1));
    const hasMilestone = Boolean(
        day.dives.length > 0 ||
        day.workouts.length > 0 ||
        (Array.isArray(day.travels) && day.travels.length > 0) ||
        (Array.isArray(day.ecgs) && day.ecgs.length > 0) ||
        day.calendarCount > 0 ||
        day.notes.length > 0
    );

    // Discrete items belonging strictly to this single day (ordered most notable first)
    const entries = [];

    for (const dv of day.dives) {
        const loc = dv.spot || dv.city || dv.country || 'Dive';
        const label = dv.maxDepthMeters ? `${loc} (${Math.round(dv.maxDepthMeters)}m)` : loc;
        entries.push({ icon: 'dive', text: truncateChip(label, 28), isMilestone: true });
    }

    if (Array.isArray(day.ecgs)) {
        for (const ecg of day.ecgs) {
            const label = ecg.bpm ? `ECG · ${ecg.result} (${ecg.bpm})` : `ECG · ${ecg.result}`;
            entries.push({ icon: 'heart', text: truncateChip(label, 28), isMilestone: true });
        }
    }

    for (const w of day.workouts) {
        const suffix = w.distanceMeters >= 500
            ? ` · ${(w.distanceMeters / 1000).toFixed(1).replace(/\.0$/, '')}km`
            : (w.durationMinutes ? ` · ${w.durationMinutes}m` : '');
        entries.push({
            icon: w.icon || 'workout',
            text: truncateChip(`${w.type}${suffix}`, 28),
            isMilestone: true
        });
    }

    if (Array.isArray(day.travels)) {
        for (const tr of day.travels) {
            const distKm = tr.distanceMeters >= 1000
                ? ` · ${Math.round(tr.distanceMeters / 1000).toLocaleString('en-US')}km`
                : '';
            const label = tr.line ? `${tr.mode} ${tr.line}${distKm}` : `${tr.mode}${distKm}`;
            entries.push({ icon: 'place', text: truncateChip(label, 28), isMilestone: true });
        }
    }

    for (const title of day.calendarTitles) {
        entries.push({ icon: 'calendar', text: truncateChip(title, 28), isMilestone: true });
    }

    for (const place of day.places) {
        entries.push({ icon: 'place', text: truncateChip(place, 28), isPlace: true });
    }

    for (const note of day.notes) {
        entries.push({ icon: 'note', text: truncateChip(note, 28), isNote: true });
    }

    for (const post of day.postSnippets) {
        entries.push({ icon: 'post', text: truncateChip(post, 28), isPost: true });
    }

    if ((day.orderItemsCount || 0) > 0) {
        const firstOrderName = Array.isArray(day.orderNames) && day.orderNames.length > 0 ? day.orderNames[0] : '';
        const orderText = day.orderItemsCount === 1 && firstOrderName
            ? firstOrderName
            : (firstOrderName
                ? `${firstOrderName} +${day.orderItemsCount - 1}`
                : `${day.orderItemsCount} items ordered`);
        entries.push({ icon: 'order', text: truncateChip(orderText, 28) });
    }

    if (day.steps > 0) {
        entries.push({ icon: 'steps', text: `${day.steps.toLocaleString('en-US')} steps`, isMetric: true });
    }
    if (day.sleepHours > 0) {
        entries.push({ icon: 'sleep', text: `${day.sleepHours.toFixed(1)}h sleep`, isMetric: true });
    }
    if (day.caloriesKcal > 0) {
        entries.push({ icon: 'nutrition', text: `${day.caloriesKcal.toLocaleString('en-US')} kcal`, isMetric: true });
    } else if (day.servingsCount > 0) {
        entries.push({
            icon: 'nutrition',
            text: `${day.servingsCount} food item${day.servingsCount === 1 ? '' : 's'}`,
            isMetric: true
        });
    }
    if (day.weightKg > 0) {
        entries.push({ icon: 'weight', text: `${day.weightKg.toFixed(1)} kg`, isMetric: true });
    }
    if (day.musicTracks > 0) {
        entries.push({
            icon: 'music',
            text: `${day.musicTracks} track${day.musicTracks === 1 ? '' : 's'}`,
            isMetric: true
        });
    }
    if (entries.length === 0 && day.locationPoints > 0) {
        entries.push({
            icon: 'place',
            text: `${day.locationPoints} GPS pt${day.locationPoints === 1 ? '' : 's'}`,
            isMetric: true
        });
    }

    const tipParts = [day.date];
    if (day.dives.length > 0) {
        tipParts.push(day.dives.map(dv => dv.spot || dv.city || 'Dive').slice(0, 2).join(', '));
    }
    if (day.workouts.length > 0) tipParts.push(day.workouts.map(w => w.type).slice(0, 2).join(', '));
    if (day.places.length > 0) tipParts.push(day.places.slice(0, 2).join(', '));
    if (day.calendarTitles.length > 0) tipParts.push(day.calendarTitles[0]);
    if (day.steps > 0) tipParts.push(`${day.steps.toLocaleString('en-US')} steps`);
    if (day.sleepHours > 0) tipParts.push(`${day.sleepHours.toFixed(1)}h sleep`);
    if (day.caloriesKcal > 0) tipParts.push(`${day.caloriesKcal.toLocaleString('en-US')} kcal`);
    if (day.musicTracks > 0) tipParts.push(`${day.musicTracks} track${day.musicTracks === 1 ? '' : 's'}`);
    if ((day.orderItemsCount || 0) > 0) {
        const firstOrderName = Array.isArray(day.orderNames) && day.orderNames.length > 0 ? day.orderNames[0] : '';
        tipParts.push(
            day.orderItemsCount === 1 && firstOrderName
                ? truncateChip(firstOrderName, 28)
                : `${day.orderItemsCount} items ordered`
        );
    }
    if (day.notes.length > 0) tipParts.push(`Note: ${truncateChip(day.notes[0], 36)}`);

    return {
        ...day,
        icons,
        intensity,
        hasMilestone,
        entries,
        headlines: entries.slice(0, 2),
        tooltip: tipParts.join(' · ')
    };
}

/**
 * Builds a Monday-first 7-column weeks matrix for a single calendar month (`year`, `monthIndex`).
 * If `padToSixWeeks` is true, adds trailing blank rows up to 6 rows so 12-month Yearly grids align evenly.
 */
export function buildMonthCalendarWeeks(year, monthIndex, decoratedMap, matchingDaysSet = null, { padToSixWeeks = false } = {}) {
    const totalDaysInMonth = daysInMonth(year, monthIndex);
    const firstDateObj = new Date(year, monthIndex, 1);
    const leadingBlanks = mondayFirstWeekday(firstDateObj);
    const cells = [];

    for (let b = 0; b < leadingBlanks; b++) {
        cells.push({ date: null, dayOfMonth: null, rollup: null, isSearchMatch: false });
    }
    for (let day = 1; day <= totalDaysInMonth; day++) {
        const date = makeDateKey(year, monthIndex, day);
        const rollup = decoratedMap.get(date) || null;
        const isSearchMatch = Boolean(matchingDaysSet && matchingDaysSet.has(date));
        cells.push({ date, dayOfMonth: day, rollup, isSearchMatch });
    }
    while (cells.length % 7 !== 0 || (padToSixWeeks && cells.length < 42)) {
        cells.push({ date: null, dayOfMonth: null, rollup: null, isSearchMatch: false });
    }

    const weeks = [];
    for (let i = 0; i < cells.length; i += 7) {
        weeks.push(cells.slice(i, i + 7));
    }
    return weeks;
}

/**
 * Builds Google-Calendar-style full-month day grids for Month zoom level (most recent month first).
 * Zero cross-day aggregation: every day cell carries only its own individual entries.
 */
export function buildMonthlyViewData(rawDayMap, { startDate, endDate, matchingDaysSet = null, includeMonthKey = null } = {}) {
    if ((!rawDayMap || rawDayMap.size === 0) && !includeMonthKey) return [];
    if (!startDate || !endDate) return [];

    const decoratedMap = new Map();
    if (rawDayMap) {
        for (const [dateKey, raw] of rawDayMap.entries()) {
            decoratedMap.set(dateKey, decorateDayRollup(raw));
        }
    }

    const sObj = parseLocalDate(startDate);
    const eObj = parseLocalDate(endDate);
    const startTotalMonths = sObj.getFullYear() * 12 + sObj.getMonth();
    const endTotalMonths = eObj.getFullYear() * 12 + eObj.getMonth();

    const months = [];
    for (let mTotal = endTotalMonths; mTotal >= startTotalMonths; mTotal--) {
        const year = Math.floor(mTotal / 12);
        const monthIndex = mTotal % 12;
        const totalDaysInMonth = daysInMonth(year, monthIndex);
        const monthKey = makeMonthKey(year, monthIndex);
        const isPinned = includeMonthKey === monthKey;

        let hasActiveDay = false;
        let hasMatchingDay = false;
        for (let day = 1; day <= totalDaysInMonth; day++) {
            const dk = makeDateKey(year, monthIndex, day);
            if (decoratedMap.has(dk)) {
                hasActiveDay = true;
                if (matchingDaysSet && matchingDaysSet.has(dk)) {
                    hasMatchingDay = true;
                }
            }
        }

        if (!isPinned) {
            if (!hasActiveDay) continue;
            if (matchingDaysSet && !hasMatchingDay) continue;
        }

        const weeks = buildMonthCalendarWeeks(year, monthIndex, decoratedMap, matchingDaysSet);

        months.push({
            monthKey,
            year,
            monthIndex,
            label: `${MONTH_LONG_LABELS[monthIndex]} ${year}`,
            shortLabel: `${MONTH_SHORT_LABELS[monthIndex]} ${String(year).slice(-2)}`,
            daysInMonth: totalDaysInMonth,
            weekCount: weeks.length,
            weeks
        });
    }

    return months;
}

/**
 * Builds the 53-week × 7-day Monday-first daily grid for `year`, where every single day of the year
 * (`365` or `366` days) is one clickable cell.
 */
export function buildYearDailyGrid(year, decoratedMap, matchingDaysSet = null) {
    const jan1 = new Date(year, 0, 1, 0, 0, 0, 0);
    const dec31 = new Date(year, 11, 31, 0, 0, 0, 0);
    const leadingBlanks = mondayFirstWeekday(jan1);

    const weeks = [];
    const monthLabels = [];
    let currentWeek = new Array(leadingBlanks).fill(null);
    let lastLabeledMonth = -1;
    let totalDaysInYear = 0;

    for (let ts = jan1.getTime(); ; ts = shiftLocalDays(ts, 1)) {
        const d = new Date(ts);
        if (d.getFullYear() > year) break;

        totalDaysInYear++;
        const mIdx = d.getMonth();
        const dateKey = formatLocalDate(d);
        const rollup = decoratedMap.get(dateKey) || null;
        const isSearchMatch = Boolean(matchingDaysSet && matchingDaysSet.has(dateKey));

        if (mIdx !== lastLabeledMonth && d.getDate() <= 7) {
            monthLabels.push({ weekIndex: weeks.length, label: MONTH_SHORT_LABELS[mIdx] });
            lastLabeledMonth = mIdx;
        }

        currentWeek.push({
            date: dateKey,
            dayOfMonth: d.getDate(),
            monthIndex: mIdx,
            intensity: rollup ? rollup.intensity : 0,
            hasData: Boolean(rollup),
            hasMilestone: Boolean(rollup && rollup.hasMilestone),
            isSearchMatch,
            tooltip: rollup ? rollup.tooltip : `${dateKey} · No recorded data`
        });

        if (currentWeek.length === 7) {
            weeks.push(currentWeek);
            currentWeek = [];
        }
        if (d.getMonth() === 11 && d.getDate() === dec31.getDate()) {
            break;
        }
    }

    if (currentWeek.length > 0) {
        while (currentWeek.length < 7) currentWeek.push(null);
        weeks.push(currentWeek);
    }

    return { weeks, monthLabels, totalDaysInYear };
}

/**
 * Builds Year zoom data: 1 screen = 1 full calendar year composed of all 12 mini-month calendars
 * (`Jan–Dec`, all 365/366 individual clickable days), ordered most recent year first.
 */
export function buildYearlyViewData(rawDayMap, { startDate, endDate, matchingDaysSet = null, includeYear = null } = {}) {
    if ((!rawDayMap || rawDayMap.size === 0) && !Number.isFinite(includeYear)) return [];
    if (!startDate || !endDate) return [];

    const decoratedMap = new Map();
    const yearsWithData = new Set();
    const yearsWithMatch = new Set();

    if (rawDayMap) {
        for (const [dateKey, raw] of rawDayMap.entries()) {
            decoratedMap.set(dateKey, decorateDayRollup(raw));
            const yr = Number(dateKey.slice(0, 4));
            yearsWithData.add(yr);
            if (matchingDaysSet && matchingDaysSet.has(dateKey)) {
                yearsWithMatch.add(yr);
            }
        }
    }

    const startYear = parseLocalDate(startDate).getFullYear();
    const endYear = parseLocalDate(endDate).getFullYear();
    const years = [];

    for (let year = endYear; year >= startYear; year--) {
        const isPinned = includeYear === year;
        if (!isPinned) {
            if (!yearsWithData.has(year)) continue;
            if (matchingDaysSet && !yearsWithMatch.has(year)) continue;
        }

        let totalDaysInYear = 0;
        const months = [];
        for (let mIdx = 0; mIdx < 12; mIdx++) {
            const totalDays = daysInMonth(year, mIdx);
            totalDaysInYear += totalDays;
            months.push({
                monthKey: makeMonthKey(year, mIdx),
                year,
                monthIndex: mIdx,
                name: MONTH_LONG_LABELS[mIdx],
                shortName: MONTH_SHORT_LABELS[mIdx],
                daysInMonth: totalDays,
                weeks: buildMonthCalendarWeeks(year, mIdx, decoratedMap, matchingDaysSet, { padToSixWeeks: true })
            });
        }

        years.push({
            year,
            totalDaysInYear,
            months
        });
    }

    return years;
}

/**
 * Builds All-Time zoom data: one clickable cell per calendar day across all years in the range,
 * ordered most recent year first, with zero period aggregation.
 */
export function buildAllTimeViewData(rawDayMap, { startDate = null, endDate = null, matchingDaysSet = null, includeYear = null } = {}) {
    if ((!rawDayMap || rawDayMap.size === 0) && !Number.isFinite(includeYear)) {
        return { firstDate: null, lastDate: null, years: [] };
    }

    const sortedDates = rawDayMap ? Array.from(rawDayMap.keys()).sort() : [];
    const fallbackStart = Number.isFinite(includeYear) ? `${includeYear}-01-01` : null;
    const fallbackEnd = Number.isFinite(includeYear) ? `${includeYear}-12-31` : null;
    const firstDate = startDate || sortedDates[0] || fallbackStart;
    const lastDate = endDate || sortedDates[sortedDates.length - 1] || fallbackEnd;
    if (!firstDate || !lastDate) {
        return { firstDate: null, lastDate: null, years: [] };
    }

    const decoratedMap = new Map();
    const yearsWithData = new Set();
    const yearsWithMatch = new Set();

    if (rawDayMap) {
        for (const [dk, raw] of rawDayMap.entries()) {
            decoratedMap.set(dk, decorateDayRollup(raw));
            const yr = Number(dk.slice(0, 4));
            yearsWithData.add(yr);
            if (matchingDaysSet && matchingDaysSet.has(dk)) {
                yearsWithMatch.add(yr);
            }
        }
    }

    const startYear = parseLocalDate(firstDate).getFullYear();
    const endYear = parseLocalDate(lastDate).getFullYear();
    const years = [];

    for (let year = endYear; year >= startYear; year--) {
        const isPinned = includeYear === year;
        if (!isPinned) {
            if (!yearsWithData.has(year)) continue;
            if (matchingDaysSet && !yearsWithMatch.has(year)) continue;
        }

        const grid = buildYearDailyGrid(year, decoratedMap, matchingDaysSet);
        years.push({
            year,
            totalDaysInYear: grid.totalDaysInYear,
            weeks: grid.weeks,
            monthLabels: grid.monthLabels
        });
    }

    return {
        firstDate: sortedDates[0] || firstDate,
        lastDate: sortedDates[sortedDates.length - 1] || lastDate,
        years
    };
}
