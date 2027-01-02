import { dayEndTs, dayStartTs, formatLocalDate, shiftLocalDays, shiftLocalMonths } from './day-range.js';

/**
 * Converts a resolved `#rgb` / `#rrggbb` / `rgb(r, g, b)` theme color string into
 * an `rgba(r, g, b, alpha)` color string for subtle chart fills.
 */
export function colorWithAlpha(resolvedColor, alpha = 0.16) {
    if (typeof resolvedColor !== 'string') return resolvedColor;
    const hex = resolvedColor.trim();
    if (/^#([A-Fa-f0-9]{3}){1,2}$/.test(hex)) {
        let chars = hex.slice(1).split('');
        if (chars.length === 3) {
            chars = [chars[0], chars[0], chars[1], chars[1], chars[2], chars[2]];
        }
        const num = Number('0x' + chars.join(''));
        return `rgba(${(num >> 16) & 255}, ${(num >> 8) & 255}, ${num & 255}, ${alpha})`;
    }
    const rgbMatch = hex.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
    if (rgbMatch) {
        return `rgba(${rgbMatch[1]}, ${rgbMatch[2]}, ${rgbMatch[3]}, ${alpha})`;
    }
    return resolvedColor;
}

function formatBucketLabel(ts, resolution) {
    const d = new Date(ts);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    if (resolution === 'monthly') {
        return `${yyyy}-${mm}`;
    }
    const dd = String(d.getDate()).padStart(2, '0');
    if (resolution === 'hourly') {
        const hh = String(d.getHours()).padStart(2, '0');
        const mi = String(d.getMinutes()).padStart(2, '0');
        return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
    }
    return `${yyyy}-${mm}-${dd}`;
}

/**
 * Formats an x-axis tick label concisely for compact cards while keeping full dates in tooltips.
 */
export function formatCumulativeTickLabel(rawLabel, spanDays) {
    const str = String(rawLabel || '');
    if (!str) return '';
    if (spanDays > 1095) {
        return str.slice(0, 4);
    }
    if (spanDays > 180) {
        return str.slice(0, 7);
    }
    if (spanDays <= 1.5 && str.length >= 16) {
        return str.slice(11, 16);
    }
    return str.slice(0, 10);
}

/**
 * Builds a uniform calendar-time cumulative step series (`labels`, `values`, `addedCounts`)
 * across `[startDate, endDate]`, carrying forward dives recorded prior to `startDate` so
 * multi-year dry spells render as flat horizontal plateaus and dive trips render as steps.
 *
 * @param {Array<{timestamp?: number}>} dives All dives matching active non-date filters
 * @param {{ startDate?: string|null, endDate?: string|null }} [options]
 */
export function buildCumulativeDiveSeries(dives, { startDate = null, endDate = null } = {}) {
    const timestamps = [];
    for (const d of (dives || [])) {
        const ts = Number(d?.timestamp);
        if (Number.isFinite(ts)) {
            timestamps.push(ts);
        }
    }
    timestamps.sort((a, b) => a - b);

    const hasStart = typeof startDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(startDate);
    const hasEnd = typeof endDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(endDate);

    let startTs;
    if (hasStart) {
        startTs = dayStartTs(startDate);
    } else if (timestamps.length > 0) {
        const first = new Date(timestamps[0]);
        first.setHours(0, 0, 0, 0);
        startTs = first.getTime();
    } else {
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        startTs = today.getTime();
    }

    let endTs;
    if (hasEnd) {
        endTs = dayEndTs(endDate);
    } else if (timestamps.length > 0) {
        const last = new Date(timestamps[timestamps.length - 1]);
        last.setHours(23, 59, 59, 999);
        endTs = last.getTime();
    } else {
        const end = new Date(startTs);
        end.setHours(23, 59, 59, 999);
        endTs = end.getTime();
    }

    if (startTs > endTs) {
        [startTs, endTs] = [endTs, startTs];
    }

    const spanDays = Math.max(0, (endTs - startTs) / 86400000);
    let resolution = 'daily';
    if (spanDays <= 1.5) {
        resolution = 'hourly';
    } else if (spanDays > 5475) {
        resolution = 'monthly';
    } else if (spanDays > 1460) {
        resolution = 'weekly';
    }

    let idx = 0;
    while (idx < timestamps.length && timestamps[idx] < startTs) {
        idx++;
    }
    const priorCount = idx;

    const labels = [];
    const values = [];
    const addedCounts = [];
    let runningTotal = priorCount;
    let currentTs = startTs;

    while (currentTs <= endTs) {
        let nextTs;
        if (resolution === 'hourly') {
            nextTs = currentTs + 3600000;
        } else if (resolution === 'weekly') {
            nextTs = shiftLocalDays(currentTs, 7);
        } else if (resolution === 'monthly') {
            nextTs = shiftLocalMonths(currentTs, 1);
        } else {
            nextTs = shiftLocalDays(currentTs, 1);
        }

        let added = 0;
        while (idx < timestamps.length && timestamps[idx] < nextTs && timestamps[idx] <= endTs) {
            added++;
            idx++;
        }
        runningTotal += added;

        labels.push(formatBucketLabel(currentTs, resolution));
        values.push(runningTotal);
        addedCounts.push(added);

        currentTs = nextTs;
    }

    return {
        labels,
        values,
        addedCounts,
        priorCount,
        finalCount: runningTotal,
        resolution,
        spanDays
    };
}

function truncateTooltipLine(text, maxLength = 56) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (clean.length <= maxLength) return clean;
    return `${clean.slice(0, maxLength - 1).trimEnd()}…`;
}

/**
 * Builds structured hover tooltip text (`{ header, lines }`) for a dive point on the
 * Depth vs Time scatter chart, surfacing dive number, date, spot/location, depth,
 * duration, water temperature, dive type/center/partners, and notes.
 *
 * @param {Object} dive
 * @param {{ partners?: string[] }} [options]
 * @returns {{ header: string, lines: string[] }}
 */
export function formatDiveScatterTooltip(dive, { partners = [] } = {}) {
    const d = dive || {};
    const numPart = d.dive_number !== null && d.dive_number !== undefined && String(d.dive_number).trim() !== ''
        ? `Dive #${String(d.dive_number).trim()}`
        : '';
    const ts = Number(d.timestamp);
    const datePart = Number.isFinite(ts) ? (formatLocalDate(ts) || '') : '';
    const header = [numPart, datePart].filter(Boolean).join(' · ') || 'Dive';

    const spot = String(d.spot || '').trim();
    const rawPlaces = spot
        ? [d.city || d.region, d.country]
        : [d.city, d.region, d.country];
    const seenPlace = new Set(spot ? [spot.toLowerCase()] : []);
    const placeParts = [];
    for (const part of rawPlaces) {
        const trimmed = String(part || '').trim();
        if (!trimmed) continue;
        const lower = trimmed.toLowerCase();
        if (!seenPlace.has(lower)) {
            seenPlace.add(lower);
            placeParts.push(trimmed);
        }
    }
    const placeStr = placeParts.join(', ');
    const locationLine = spot && placeStr
        ? truncateTooltipLine(`${spot} — ${placeStr}`)
        : truncateTooltipLine(spot || placeStr);

    const metricParts = [];
    const depth = Number(d.max_depth_meters);
    if (Number.isFinite(depth) && depth > 0) {
        metricParts.push(`${Number(depth.toFixed(1))} m`);
    }
    const duration = Number(d.duration_minutes);
    if (Number.isFinite(duration) && duration > 0) {
        metricParts.push(`${Number(duration.toFixed(0))} min`);
    }
    const hasBottom = d.bottom_temp_c !== null && d.bottom_temp_c !== undefined && d.bottom_temp_c !== '' && Number.isFinite(Number(d.bottom_temp_c));
    const hasSurface = d.surface_temp_c !== null && d.surface_temp_c !== undefined && d.surface_temp_c !== '' && Number.isFinite(Number(d.surface_temp_c));
    if (hasBottom && hasSurface) {
        const bt = Number(Number(d.bottom_temp_c).toFixed(1));
        const st = Number(Number(d.surface_temp_c).toFixed(1));
        metricParts.push(bt === st ? `${bt} °C` : `${bt} / ${st} °C`);
    } else if (hasBottom || hasSurface) {
        const singleTemp = Number(Number(hasBottom ? d.bottom_temp_c : d.surface_temp_c).toFixed(1));
        metricParts.push(`${singleTemp} °C`);
    }
    const metricsLine = metricParts.join(' · ');

    const contextParts = [];
    const diveType = String(d.dive_type || '').trim();
    const center = String(d.center || '').trim();
    if (diveType) contextParts.push(diveType);
    if (center) contextParts.push(center);
    const namedPartners = (partners || [])
        .map(p => String(p || '').trim())
        .filter(p => p && !/^\d+\s*n\d+$/i.test(p));
    if (namedPartners.length > 0) {
        const shown = namedPartners.slice(0, 3).join(', ');
        const extra = namedPartners.length > 3 ? ` +${namedPartners.length - 3}` : '';
        contextParts.push(`with ${shown}${extra}`);
    }
    const contextLine = truncateTooltipLine(contextParts.join(' · '));

    const noteLine = truncateTooltipLine(d.note || '');

    return {
        header,
        lines: [locationLine, metricsLine, contextLine, noteLine].filter(Boolean)
    };
}

/**
 * Computes the next sequential `dive_number` (`MAX(dive_number) + 1`, or `1` when empty).
 *
 * @param {Array<{dive_number?: number|string|null}>} existingDives
 * @returns {number}
 */
export function computeNextDiveNumber(existingDives = []) {
    let maxNum = 0;
    for (const d of (existingDives || [])) {
        const n = Number(d?.dive_number);
        if (Number.isInteger(n) && n > maxNum) {
            maxNum = n;
        }
    }
    return maxNum + 1;
}

/**
 * Finds location metadata (`city`, `region`, `country`, `center`, `lat`, `lng`) from the most
 * recent existing dive at `spotName` (case-insensitive) to assist form entry.
 *
 * @param {string} spotName
 * @param {Array<Object>} existingDives
 * @returns {{ city: string, region: string, country: string, center: string, lat: number|null, lng: number|null }|null}
 */
export function findRecentSpotDefaults(spotName, existingDives = []) {
    const target = String(spotName || '').trim().toLowerCase();
    if (!target) return null;

    let best = null;
    for (const d of (existingDives || [])) {
        if (!d || String(d.spot || '').trim().toLowerCase() !== target) continue;
        if (!best || (Number(d.timestamp) || 0) > (Number(best.timestamp) || 0)) {
            best = d;
        }
    }
    if (!best) return null;

    const hasCoords = typeof best.lat === 'number' && !Number.isNaN(best.lat) &&
        typeof best.lng === 'number' && !Number.isNaN(best.lng);

    return {
        city: String(best.city || '').trim(),
        region: String(best.region || '').trim(),
        country: String(best.country || '').trim(),
        center: String(best.center || '').trim(),
        lat: hasCoords ? best.lat : null,
        lng: hasCoords ? best.lng : null
    };
}

function parseOptionalNumber(rawVal, { label, min = -Infinity, max = Infinity, integer = false } = {}) {
    const str = String(rawVal ?? '').trim();
    if (!str) return null;
    const num = Number(str);
    if (!Number.isFinite(num) || (integer && !Number.isInteger(num))) {
        throw new Error(`${label} must be a valid ${integer ? 'whole number' : 'number'}.`);
    }
    if (num < min || num > max) {
        if (Number.isFinite(min) && Number.isFinite(max)) {
            throw new Error(`${label} must be between ${min} and ${max}.`);
        }
        if (Number.isFinite(min)) {
            throw new Error(`${label} must be at least ${min}.`);
        }
    }
    return num;
}

/**
 * Validates and converts raw Add Dive form fields into a normalized `dives` SQLite row object.
 * Throws a user-facing `Error` when required or constrained fields are invalid.
 *
 * @param {Object} rawFields
 * @param {Array<Object>} [existingDives=[]]
 * @returns {Object} Ready for `insertRecord('dives', record)`
 */
export function buildDiveRecordFromForm(rawFields = {}, existingDives = []) {
    const dateStr = String(rawFields.date ?? '').trim();
    const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
    if (!dateMatch) {
        throw new Error('Please enter a valid dive date (YYYY-MM-DD).');
    }
    const year = Number(dateMatch[1]);
    const month = Number(dateMatch[2]);
    const day = Number(dateMatch[3]);
    const dateCheck = new Date(year, month - 1, day);
    if (dateCheck.getFullYear() !== year || dateCheck.getMonth() !== month - 1 || dateCheck.getDate() !== day) {
        throw new Error('Please enter a valid calendar date.');
    }

    let hours = 12;
    let minutes = 0;
    const timeStr = String(rawFields.time ?? '').trim();
    if (timeStr) {
        const timeMatch = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(timeStr);
        if (!timeMatch) {
            throw new Error('Please enter a valid start time (HH:MM).');
        }
        hours = Number(timeMatch[1]);
        minutes = Number(timeMatch[2]);
        if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
            throw new Error('Please enter a valid start time (HH:MM).');
        }
    }

    const localDt = new Date(year, month - 1, day, hours, minutes, 0, 0);
    const timestamp = localDt.getTime();
    const tzOffsetMinutes = -localDt.getTimezoneOffset();

    const diveNumber = parseOptionalNumber(rawFields.dive_number, {
        label: 'Dive number',
        min: 1,
        integer: true
    });

    if (diveNumber !== null) {
        const duplicateManual = (existingDives || []).some(
            d => Number(d?.dive_number) === diveNumber && String(d?.source || '') === 'manual'
        );
        if (duplicateManual) {
            throw new Error(`Dive #${diveNumber} already exists. Choose a different dive number.`);
        }
    }

    const maxDepthMeters = parseOptionalNumber(rawFields.max_depth_meters, {
        label: 'Max depth',
        min: 0
    });
    const durationMinutes = parseOptionalNumber(rawFields.duration_minutes, {
        label: 'Duration',
        min: 0
    });
    const bottomTempC = parseOptionalNumber(rawFields.bottom_temp_c, {
        label: 'Bottom temperature',
        min: -5,
        max: 50
    });
    const surfaceTempC = parseOptionalNumber(rawFields.surface_temp_c, {
        label: 'Surface temperature',
        min: -5,
        max: 50
    });
    const totalDivers = parseOptionalNumber(rawFields.total_divers, {
        label: 'Total divers',
        min: 1,
        integer: true
    });

    let lat = parseOptionalNumber(rawFields.lat, {
        label: 'Latitude',
        min: -90,
        max: 90
    });
    let lng = parseOptionalNumber(rawFields.lng, {
        label: 'Longitude',
        min: -180,
        max: 180
    });
    if ((lat !== null && lng === null) || (lat === null && lng !== null)) {
        throw new Error('Please provide both Latitude and Longitude, or leave both blank.');
    }

    const cleanText = (val) => {
        const s = String(val ?? '').trim();
        return s ? s : null;
    };

    const spot = cleanText(rawFields.spot);
    const city = cleanText(rawFields.city);
    const region = cleanText(rawFields.region);
    const country = cleanText(rawFields.country);
    const diveType = cleanText(rawFields.dive_type);
    const center = cleanText(rawFields.center);
    const note = cleanText(rawFields.note);

    if (lat === null && lng === null && spot) {
        const spotDefaults = findRecentSpotDefaults(spot, existingDives);
        if (spotDefaults && spotDefaults.lat !== null && spotDefaults.lng !== null) {
            lat = spotDefaults.lat;
            lng = spotDefaults.lng;
        }
    }

    let divers = null;
    const rawDivers = String(rawFields.divers ?? '').trim();
    if (rawDivers) {
        const list = rawDivers
            .split(/[,+]+/)
            .map(s => s.trim())
            .filter(Boolean);
        if (list.length > 0) {
            divers = JSON.stringify(list);
        }
    }

    return {
        timestamp,
        dive_number: diveNumber,
        spot,
        city,
        region,
        country,
        lat,
        lng,
        max_depth_meters: maxDepthMeters,
        duration_minutes: durationMinutes,
        bottom_temp_c: bottomTempC,
        surface_temp_c: surfaceTempC,
        dive_type: diveType,
        center,
        divers,
        total_divers: totalDivers,
        tz_offset_minutes: tzOffsetMinutes,
        source: 'manual',
        note
    };
}
