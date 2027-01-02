import Chart from 'chart.js';
import { calculateMovingAverage } from '../../utils/math.js';
import { getThemeColor } from '../../utils/style.js';
import { shiftLocalDays, shiftLocalMonths, parseLocalDate } from '../../utils/day-range.js';
import { escapeHtml } from '../../utils/html.js';

function stripTrailingUnitFromLabel(label) {
    if (!label || typeof label !== 'string') return '';
    return label.replace(/\s*\((?:kg|g|m|cm|mm|km|h|hrs?|hours?|min|s|kcal|cal|kWh|Wh|therms?|L|ml|bpm|mmHg|°C|°F|\$|[A-Z]{3})\)\s*$/i, '').trim();
}

function formatNumericValue(val, { decimals = 2 } = {}) {
    if (val === null || val === undefined || Number.isNaN(Number(val))) return '';
    const num = Number(val);
    const rounded = Number.isInteger(num) ? num : Number(num.toFixed(decimals));
    const safeRounded = Object.is(rounded, -0) ? 0 : rounded;
    return safeRounded.toLocaleString('en-US', {
        maximumFractionDigits: decimals
    });
}

function cleanTickNumber(val) {
    if (val === null || val === undefined || val === '') return NaN;
    const num = Number(val);
    if (!Number.isFinite(num)) return NaN;
    if (num === 0) return 0;
    return Number(num.toPrecision(12));
}

function countFractionDigits(num, maxDecimals) {
    if (!Number.isFinite(num) || Number.isInteger(num)) return 0;
    const clamped = Number(num.toFixed(maxDecimals));
    if (Number.isInteger(clamped)) return 0;
    const str = clamped.toString();
    const dotIdx = str.indexOf('.');
    return dotIdx === -1 ? 0 : Math.min(maxDecimals, str.length - dotIdx - 1);
}

function resolveAxisMaxDecimals(cleanedTicks) {
    let minStep = Infinity;
    for (let i = 1; i < cleanedTicks.length; i++) {
        const diff = Math.abs(cleanedTicks[i] - cleanedTicks[i - 1]);
        if (diff > 0 && diff < minStep) minStep = diff;
    }
    if (Number.isFinite(minStep) && minStep < 0.01) {
        return Math.min(6, Math.ceil(-Math.log10(minStep)) + 1);
    }
    return 2;
}

export function formatYAxisTick(val, ticks, { unit = '', unitPrefix = '' } = {}) {
    const cleaned = cleanTickNumber(val);
    if (Number.isNaN(cleaned)) return '';

    const cleanedTicks = Array.isArray(ticks) && ticks.length > 0
        ? ticks.map(t => cleanTickNumber(t && typeof t === 'object' ? t.value : t)).filter(Number.isFinite)
        : [cleaned];
    const maxDecimals = resolveAxisMaxDecimals(cleanedTicks);

    let axisDecimals = 0;
    for (let i = 0; i < cleanedTicks.length; i++) {
        const d = countFractionDigits(cleanedTicks[i], maxDecimals);
        if (d > axisDecimals) {
            axisDecimals = d;
            if (axisDecimals >= maxDecimals) break;
        }
    }

    const rounded = Number(cleaned.toFixed(axisDecimals));
    const safeRounded = Object.is(rounded, -0) || rounded === 0 ? 0 : rounded;
    const formatted = safeRounded.toLocaleString('en-US', {
        minimumFractionDigits: axisDecimals,
        maximumFractionDigits: axisDecimals
    });
    return attachUnit(formatted, { unit, unitPrefix });
}

function attachUnit(formattedNum, { unit = '', unitPrefix = '' } = {}) {
    if (formattedNum === '') return '';
    if (unitPrefix) {
        if (formattedNum.startsWith('-')) {
            return `-${unitPrefix}${formattedNum.slice(1)}`;
        }
        return `${unitPrefix}${formattedNum}`;
    }
    if (unit) {
        return `${formattedNum} ${unit}`;
    }
    return formattedNum;
}

function ensureSortedByTimestamp(data) {
    if (!Array.isArray(data) || data.length < 2) return data || [];
    for (let i = 1; i < data.length; i++) {
        if (data[i].timestamp < data[i - 1].timestamp) {
            return data.toSorted((a, b) => a.timestamp - b.timestamp);
        }
    }
    return data;
}

export class ChartCard extends HTMLElement {
    constructor() {
        super();
        this.chartInstance = null;
        this._startDate = null;
        this._endDate = null;
        this.timestamps = []; // Store timestamps for sync
        this._yMin = null;
        this._yMax = null;
        this._yGrace = null;
        this._showZeroLine = false;
        this._seriesMeta = null;
        this._highlightedIndex = -1;
        this._lastEmittedHoverTs = undefined;
    }

    static get observedAttributes() {
        return ['y-min', 'y-max', 'y-grace', 'start-date', 'end-date', 'show-zero-line'];
    }

    attributeChangedCallback(name, oldValue, newValue) {
        if (oldValue === newValue) return;
        switch (name) {
            case 'y-min':
                this.yMin = newValue === null ? null : Number(newValue);
                break;
            case 'y-max':
                this.yMax = newValue === null ? null : Number(newValue);
                break;
            case 'y-grace':
                this.yGrace = newValue === null ? null : Number(newValue);
                break;
            case 'start-date':
                this.startDate = newValue;
                break;
            case 'end-date':
                this.endDate = newValue;
                break;
            case 'show-zero-line':
                this._showZeroLine = newValue !== null && newValue !== 'false';
                if (this.chartInstance) {
                    this.updateTheme();
                    this._updateChartYAxis();
                }
                break;
        }
    }

    get yMin() { return this._yMin; }
    set yMin(val) {
        this._yMin = val;
        this._updateChartYAxis();
    }

    get yMax() { return this._yMax; }
    set yMax(val) {
        this._yMax = val;
        this._updateChartYAxis();
    }

    get yGrace() { return this._yGrace; }
    set yGrace(val) {
        this._yGrace = val;
        this._updateChartYAxis();
    }

    _updateChartYAxis() {
        if (!this.chartInstance) return;
        this.chartInstance.options.scales.y.min = this._yMin;
        this.chartInstance.options.scales.y.max = this._yMax;
        this.chartInstance.options.scales.y.grace = this._yGrace;
        this.chartInstance.options.scales.y.beginAtZero = Boolean(this._showZeroLine);
        this.chartInstance.update();
    }

    get startDate() { return this._startDate; }
    set startDate(val) { this._startDate = val; }

    get endDate() { return this._endDate; }
    set endDate(val) { this._endDate = val; }

    setDateRange(start, end) {
        this.startDate = start;
        this.endDate = end;
    }

    connectedCallback() {
        if (!this.hasAttribute('rendered')) {
            this.render();
            this.setAttribute('rendered', 'true');
        }
    }

    disconnectedCallback() {
        if (this.chartInstance) {
            this.chartInstance.destroy();
            this.chartInstance = null;
        }
    }

    render() {
        const title = this.getAttribute('title') || 'Chart';
        const chartId = this.getAttribute('chart-id') || `chart-${Math.random().toString(36).slice(2, 11)}`;

        this.innerHTML = `
            <div class="chart-container">
                <h3>${escapeHtml(title)}</h3>
                <div class="chart-note-hover hidden"></div>
                <canvas id="${escapeHtml(chartId)}" role="img" aria-label="${escapeHtml(title)}"></canvas>
            </div>
        `;
    }

    /**
     * Sets the configuration for the Chart.js instance.
     * @param {Object} config - The Chart.js configuration object.
     */
    setConfiguration(config) {
        // Ensure we are rendered
        if (!this.hasAttribute('rendered')) {
            this.render();
            this.setAttribute('rendered', 'true');
        }

        // Destroy existing chart if it exists
        if (this.chartInstance) {
            this.chartInstance.destroy();
        }

        const canvas = this.querySelector('canvas');
        if (!canvas) {
            console.error('ChartCard: Canvas element not found.');
            return;
        }

        this.chartInstance = new Chart(canvas, config);
    }

    /**
     * Sets chart data and options directly.
     * @param {Object} data - Chart.js data object { labels, datasets }
     * @param {Object} options - Chart.js options object
     */
    setChartData(data, options) {
        this.setConfiguration({
            ...options,
            data: data
        });
    }

    /**
     * Sets time-series data handling gaps and enforcing date range.
     * @param {Array<Object>} data - Array of data objects { timestamp, ...values }
     * @param {Object} config - Configuration options
     * @param {Array<Object>} config.series - Array of { label, key, color }
     * @param {string} [config.interval='daily'] - 'daily' or 'hourly'
     * @param {string|number} [config.startDate] - Start date/timestamp
     * @param {string|number} [config.endDate] - End date/timestamp
     */
    setTimeSeriesData(data, config) {
        const {
            series,
            type = 'line',
            interval = 'daily',
            aggregation = 'avg',
            startDate,
            endDate,
            fill = false,
            stacked = false,
            carryForward = false,
            showZeroLine,
            showLegend,
            unit = '',
            unitPrefix = '',
            yTickFormatter = null,
            valueFormatter = null,
            tooltipFooter = null
        } = config;

        const isBar = type === 'bar';
        this._hasCustomTooltipFooter = typeof tooltipFooter === 'function';
        this._showZeroLine = Boolean(
            showZeroLine ?? (this.hasAttribute('show-zero-line') && this.getAttribute('show-zero-line') !== 'false')
        );

        // Reset timestamps & notes map (populated per time bucket below)
        this.timestamps = [];
        this.notesMap = new Map();
        this._highlightedIndex = -1;
        this._lastEmittedHoverTs = undefined;

        // Avoid copying & sorting 50k+ SQLite rows when already ordered ascending
        const sortedData = ensureSortedByTimestamp(data);

        // Determine range in local time so 'YYYY-MM-DD' matches the date picker's local days
        let startTs, endTs;

        if (startDate) {
            if (typeof startDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
                startTs = parseLocalDate(startDate).getTime();
            } else {
                startTs = new Date(startDate).getTime();
            }
        } else {
            startTs = sortedData.length > 0 ? new Date(sortedData[0].timestamp).setHours(0, 0, 0, 0) : new Date().setHours(0, 0, 0, 0);
        }

        if (endDate) {
            if (typeof endDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
                const d = parseLocalDate(endDate);
                d.setHours(23, 59, 59, 999);
                endTs = d.getTime();
            } else {
                endTs = new Date(endDate).getTime();
            }
        } else {
            endTs = sortedData.length > 0 ? sortedData[sortedData.length - 1].timestamp : new Date().getTime();
        }

        // Automatically downsample multi-year ranges so 10-30 year spans never
        // allocate 100,000+ Chart.js canvas points on the UI thread.
        const spanDays = Math.max(0, (endTs - startTs) / 86400000);
        let effectiveInterval = interval;
        if (effectiveInterval === 'hourly' && spanDays > 60) {
            effectiveInterval = 'daily';
        }
        if (effectiveInterval === 'daily' && spanDays > 5475) {
            effectiveInterval = 'monthly';
        } else if (effectiveInterval === 'daily' && spanDays > 1460) {
            effectiveInterval = 'weekly';
        }

        if (effectiveInterval === 'monthly') {
            const d = new Date(startTs);
            startTs = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
        }

        // Generate full time range
        const labels = [];
        const normalizedData = {};
        series.forEach(s => normalizedData[s.key] = []);

        const step = effectiveInterval === 'hourly' ? 3600 * 1000 : 86400 * 1000;

        let dataIdx = 0;
        let currentTs = startTs;
        const reusableDate = new Date(0);
        let cachedDayStart = -Infinity;
        let cachedDayEnd = -Infinity;
        let cachedYmd = '';

        // Advance past any records before startTs (capturing latest prior values for carryForward series)
        const priorValues = {};
        series.forEach(s => { priorValues[s.key] = null; });
        while (dataIdx < sortedData.length && sortedData[dataIdx].timestamp < startTs) {
            const preRow = sortedData[dataIdx];
            for (let sIdx = 0; sIdx < series.length; sIdx++) {
                const key = series[sIdx].key;
                const v = preRow[key];
                if (v !== null && v !== undefined && !Number.isNaN(Number(v))) {
                    priorValues[key] = Number(v);
                }
            }
            dataIdx++;
        }

        while (currentTs <= endTs) {
            let nextTs;
            if (effectiveInterval === 'hourly') {
                nextTs = currentTs + step;
            } else if (effectiveInterval === 'weekly') {
                nextTs = shiftLocalDays(currentTs, 7);
            } else if (effectiveInterval === 'monthly') {
                nextTs = shiftLocalMonths(currentTs, 1);
            } else {
                nextTs = shiftLocalDays(currentTs, 1);
            }

            if (effectiveInterval === 'hourly') {
                reusableDate.setTime(currentTs);
                if (currentTs < cachedDayStart || currentTs >= cachedDayEnd) {
                    cachedYmd = `${reusableDate.getFullYear()}-${String(reusableDate.getMonth() + 1).padStart(2, '0')}-${String(reusableDate.getDate()).padStart(2, '0')}`;
                    cachedDayStart = new Date(reusableDate.getFullYear(), reusableDate.getMonth(), reusableDate.getDate()).getTime();
                    cachedDayEnd = shiftLocalDays(cachedDayStart, 1);
                }
                const hm = `${String(reusableDate.getHours()).padStart(2, '0')}:${String(reusableDate.getMinutes()).padStart(2, '0')}`;
                labels.push(`${cachedYmd} ${hm}`);
            } else {
                reusableDate.setTime(currentTs);
                const yyyy = reusableDate.getFullYear();
                const mm = String(reusableDate.getMonth() + 1).padStart(2, '0');
                if (effectiveInterval === 'monthly') {
                    labels.push(`${yyyy}-${mm}`);
                } else {
                    const dd = String(reusableDate.getDate()).padStart(2, '0');
                    labels.push(`${yyyy}-${mm}-${dd}`);
                }
            }
            this.timestamps.push(currentTs);

            const bucketStartIdx = dataIdx;
            while (dataIdx < sortedData.length && sortedData[dataIdx].timestamp < nextTs) {
                dataIdx++;
            }
            const bucketEndIdx = dataIdx;

            if (bucketEndIdx > bucketStartIdx) {
                let noteStr = '';
                for (let b = bucketStartIdx; b < bucketEndIdx; b++) {
                    const n = sortedData[b].note;
                    if (n) {
                        noteStr = noteStr ? `${noteStr}; ${n}` : n;
                    }
                }
                if (noteStr) {
                    this.notesMap.set(currentTs, noteStr);
                }

                for (let sIdx = 0; sIdx < series.length; sIdx++) {
                    const s = series[sIdx];
                    const key = s.key;
                    let sum = 0;
                    let count = 0;
                    let singleVal = null;
                    for (let b = bucketStartIdx; b < bucketEndIdx; b++) {
                        const v = sortedData[b][key];
                        if (v !== null && v !== undefined && !Number.isNaN(v)) {
                            singleVal = v;
                            sum += Number(v);
                            count++;
                        }
                    }
                    if (count === 0) {
                        normalizedData[key].push(null);
                    } else if (count === 1) {
                        normalizedData[key].push(singleVal);
                    } else {
                        const aggMode = s.aggregation || aggregation;
                        normalizedData[key].push(aggMode === 'sum' ? sum : sum / count);
                    }
                }
            } else {
                for (let sIdx = 0; sIdx < series.length; sIdx++) {
                    normalizedData[series[sIdx].key].push(null);
                }
            }

            currentTs = nextTs;
        }

        this._seriesMeta = { series, fill, type: isBar ? 'bar' : 'line', interval: effectiveInterval };

        // Initialize cached colors before building datasets
        this._updateThemeColors();

        const datasets = [];
        if (isBar) {
            series.forEach((s) => {
                const resolvedColor = this._resolveColor(s.color);
                const cleanLabel = (unit || unitPrefix || s.unit || s.unitPrefix)
                    ? stripTrailingUnitFromLabel(s.label)
                    : s.label;
                const seriesUnit = s.unit ?? unit;
                const seriesUnitPrefix = s.unitPrefix ?? unitPrefix;
                const seriesFormatter = s.valueFormatter || null;
                const rawValues = normalizedData[s.key];
                const barValues = new Array(rawValues.length);
                for (let i = 0; i < rawValues.length; i++) {
                    const v = rawValues[i];
                    const num = (v !== null && v !== undefined) ? Number(v) : NaN;
                    barValues[i] = (!Number.isNaN(num) && num !== 0) ? num : null;
                }

                const barDataset = {
                    label: cleanLabel,
                    _isBar: true,
                    _cleanLabel: cleanLabel,
                    _unit: seriesUnit,
                    _unitPrefix: seriesUnitPrefix,
                    _valueFormatter: seriesFormatter,
                    data: barValues,
                    backgroundColor: this._hexToRgba(resolvedColor, 0.78),
                    hoverBackgroundColor: resolvedColor,
                    borderColor: resolvedColor,
                    borderWidth: 1,
                    borderRadius: 2,
                    maxBarThickness: 36
                };
                if (stacked) barDataset.stack = s.stack || 'bar';
                datasets.push(barDataset);
            });
        } else {
            // Calculate Rolling Average (or carried-forward curve) sized to the bucket resolution
            let windowSize = 7;
            if (effectiveInterval === 'hourly') windowSize = 168;
            else if (effectiveInterval === 'weekly') windowSize = 4;
            else if (effectiveInterval === 'monthly') windowSize = 3;
            const movingAverages = {};

            series.forEach(s => {
                const rawData = normalizedData[s.key];
                const seriesCarryForward = Boolean(s.carryForward ?? carryForward);
                if (seriesCarryForward) {
                    const carried = new Array(rawData.length);
                    let lastVal = priorValues[s.key];
                    for (let i = 0; i < rawData.length; i++) {
                        const v = rawData[i];
                        if (v !== null && v !== undefined && !Number.isNaN(Number(v))) {
                            lastVal = Number(v);
                        }
                        carried[i] = lastVal;
                    }
                    movingAverages[s.key] = carried;
                } else {
                    movingAverages[s.key] = calculateMovingAverage(rawData, windowSize);
                }
            });

            const avgWindowTag = effectiveInterval === 'monthly'
                ? '3m'
                : (effectiveInterval === 'weekly' ? '4w' : '7d');
            const avgSuffix = `(${avgWindowTag} Avg)`;

            const hasNotes = this.notesMap.size > 0;
            series.forEach((s, sIdx) => {
                const resolvedColor = this._resolveColor(s.color);
                const cleanLabel = (unit || unitPrefix || s.unit || s.unitPrefix)
                    ? stripTrailingUnitFromLabel(s.label)
                    : s.label;
                const seriesUnit = s.unit ?? unit;
                const seriesUnitPrefix = s.unitPrefix ?? unitPrefix;
                const seriesFormatter = s.valueFormatter || null;
                const seriesCarryForward = Boolean(s.carryForward ?? carryForward);
                const rawValues = normalizedData[s.key];
                const len = rawValues.length;

                let rawPointRadius = 0;
                let rawPointBg = resolvedColor;
                let rawPointBorder = resolvedColor;
                let rawPointBorderWidth = 0;

                // Check whether any isolated point or note requires per-index point arrays
                let needsRawRadiusArray = hasNotes;
                if (!needsRawRadiusArray) {
                    for (let i = 0; i < len; i++) {
                        const val = rawValues[i];
                        if (val !== null && val !== undefined && rawValues[i - 1] == null && rawValues[i + 1] == null) {
                            needsRawRadiusArray = true;
                            break;
                        }
                    }
                }

                if (needsRawRadiusArray) {
                    rawPointRadius = new Array(len);
                    if (hasNotes) {
                        rawPointBg = new Array(len);
                        rawPointBorder = new Array(len);
                        rawPointBorderWidth = new Array(len);
                    }
                    for (let i = 0; i < len; i++) {
                        const ts = this.timestamps[i];
                        const isNote = hasNotes && this.notesMap.has(ts);
                        if (isNote) {
                            rawPointRadius[i] = 6;
                            rawPointBg[i] = this._themeColors.noteInlineColor;
                            rawPointBorder[i] = this._themeColors.noteColor;
                            rawPointBorderWidth[i] = 2;
                        } else {
                            const val = rawValues[i];
                            rawPointRadius[i] = (val !== null && val !== undefined && rawValues[i - 1] == null && rawValues[i + 1] == null) ? 3 : 0;
                            if (hasNotes) {
                                rawPointBg[i] = resolvedColor;
                                rawPointBorder[i] = resolvedColor;
                                rawPointBorderWidth[i] = 0;
                            }
                        }
                    }
                }

                // Original Daily Data (Faded)
                const rawDataset = {
                    label: cleanLabel,
                    _isRaw: true,
                    _avgDatasetIndex: sIdx * 2 + 1,
                    _cleanLabel: cleanLabel,
                    _unit: seriesUnit,
                    _unitPrefix: seriesUnitPrefix,
                    _valueFormatter: seriesFormatter,
                    data: rawValues,
                    borderColor: this._hexToRgba(resolvedColor, 0.2),
                    borderWidth: 1,
                    pointRadius: rawPointRadius,
                    pointHoverRadius: 6,
                    pointBackgroundColor: rawPointBg,
                    pointBorderColor: rawPointBorder,
                    pointBorderWidth: rawPointBorderWidth,
                    tension: 0,
                    stepped: 'middle',
                    fill: false,
                    spanGaps: false,
                    order: 1
                };
                if (stacked) rawDataset.stack = 'raw';
                datasets.push(rawDataset);

                // Rolling Average / Carried-Forward Curve (Prominent)
                const avgSeries = movingAverages[s.key];
                let avgPointRadius = 0;
                for (let i = 0; i < avgSeries.length; i++) {
                    const val = avgSeries[i];
                    if (val !== null && val !== undefined && avgSeries[i - 1] == null && avgSeries[i + 1] == null) {
                        avgPointRadius = new Array(avgSeries.length);
                        for (let j = 0; j < avgSeries.length; j++) {
                            const v = avgSeries[j];
                            avgPointRadius[j] = (v !== null && v !== undefined && avgSeries[j - 1] == null && avgSeries[j + 1] == null) ? 3 : 0;
                        }
                        break;
                    }
                }

                const avgDataset = {
                    label: seriesCarryForward ? cleanLabel : `${cleanLabel} ${avgSuffix}`,
                    _isAvg: true,
                    _rawDatasetIndex: sIdx * 2,
                    _cleanLabel: cleanLabel,
                    _avgTag: avgWindowTag,
                    _carryForward: seriesCarryForward,
                    _unit: seriesUnit,
                    _unitPrefix: seriesUnitPrefix,
                    _valueFormatter: seriesFormatter,
                    data: avgSeries,
                    borderColor: resolvedColor,
                    borderWidth: 2,
                    pointRadius: avgPointRadius,
                    pointBackgroundColor: resolvedColor,
                    pointHoverRadius: 4,
                    tension: seriesCarryForward ? 0 : 0.4,
                    fill: fill ? (stacked ? true : 'origin') : false,
                    backgroundColor: fill ? this._hexToRgba(resolvedColor, 0.2) : undefined,
                    spanGaps: false,
                    order: 2
                };
                if (stacked) avgDataset.stack = 'avg';
                datasets.push(avgDataset);
            });
        }

        // Define prominent y = 0 reference line plugin for signed charts (e.g. Electricity: Grid Flow)
        const zeroLinePlugin = {
            id: 'zeroLine',
            beforeDatasetsDraw: (chart) => {
                if (!this._showZeroLine) return;
                const yScale = chart.scales?.y;
                const area = chart.chartArea;
                if (!yScale || !area) return;
                if (0 < yScale.min || 0 > yScale.max) return;
                const rawY = yScale.getPixelForValue(0);
                if (!Number.isFinite(rawY)) return;
                const yZero = Math.round(rawY);

                const ctx = chart.ctx;
                ctx.save();
                ctx.beginPath();
                ctx.moveTo(area.left, yZero);
                ctx.lineTo(area.right, yZero);
                ctx.lineWidth = 2;
                ctx.strokeStyle = this._themeColors.zeroLineColor;
                ctx.stroke();
                ctx.restore();
            }
        };

        // Define vertical line plugin
        const verticalLinePlugin = {
            id: 'verticalLine',
            afterDraw: (chart) => {
                if (chart.tooltip && chart.tooltip._active && chart.tooltip._active.length) {
                    const activePoint = chart.tooltip._active[0];
                    const ctx = chart.ctx;
                    const x = activePoint.element.x;
                    const topY = chart.scales.y.top;
                    const bottomY = chart.scales.y.bottom;

                    ctx.save();
                    ctx.beginPath();
                    ctx.moveTo(x, topY);
                    ctx.lineTo(x, bottomY);
                    ctx.lineWidth = 1;
                    ctx.strokeStyle = this._themeColors.textSecondary;
                    ctx.stroke();
                    ctx.restore();
                }
            }
        };

        // Define sync plugin (supports pointer hover and mobile touch/tap)
        const syncPlugin = {
            id: 'syncPlugin',
            afterEvent: (chart, args) => {
                const { event } = args;
                const isMoveOrTap = event.type === 'mousemove' ||
                    event.type === 'click' ||
                    event.type === 'touchstart' ||
                    event.type === 'touchmove';
                if (!isMoveOrTap && event.type !== 'mouseout') return;

                const noteHoverEl = this.querySelector('.chart-note-hover');

                if (event.type === 'mouseout' || !args.inChartArea) {
                    if (noteHoverEl) noteHoverEl.classList.add('hidden');
                    if (this._lastEmittedHoverTs !== null) {
                        this._lastEmittedHoverTs = null;
                        this.dispatchEvent(new CustomEvent('chart-hover', {
                            detail: { timestamp: null, originalEvent: event },
                            bubbles: true,
                            composed: true
                        }));
                    }
                    return;
                }

                if (isMoveOrTap) {
                    const elements = chart.getElementsAtEventForMode(event, 'index', { intersect: false }, true);
                    if (elements && elements.length > 0) {
                        const index = elements[0].index;
                        const timestamp = this.timestamps[index];

                        if (this._lastEmittedHoverTs === timestamp) {
                            return;
                        }
                        this._lastEmittedHoverTs = timestamp;

                        if (noteHoverEl) {
                            if (this.notesMap && this.notesMap.has(timestamp)) {
                                noteHoverEl.textContent = `📝 ${this.notesMap.get(timestamp)}`;
                                noteHoverEl.classList.remove('hidden');
                            } else {
                                noteHoverEl.classList.add('hidden');
                            }
                        }

                        this.dispatchEvent(new CustomEvent('chart-hover', {
                            detail: { timestamp, originalEvent: event },
                            bubbles: true,
                            composed: true
                        }));
                    } else {
                        if (noteHoverEl) noteHoverEl.classList.add('hidden');
                    }
                }
            }
        };

        const cardWidth = this.clientWidth || 600;
        const maxXTicks = cardWidth < 420 ? 4 : (cardWidth < 680 ? 6 : 10);

        this.setConfiguration({
            type: isBar ? 'bar' : 'line',
            data: { labels, datasets },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                animation: false,
                normalized: true,
                interaction: {
                    mode: 'index',
                    intersect: false,
                },
                plugins: {
                    tooltip: {
                        enabled: true,
                        mode: 'index',
                        intersect: false,
                        position: 'nearest',
                        backgroundColor: this._themeColors.cardBg,
                        titleColor: this._themeColors.textPrimary,
                        bodyColor: this._themeColors.textSecondary,
                        footerColor: this._hasCustomTooltipFooter
                            ? this._themeColors.textPrimary
                            : this._themeColors.noteColor,
                        borderColor: this._themeColors.borderColor,
                        borderWidth: 1,
                        displayColors: true,
                        filter: (tooltipItem) => {
                            const y = tooltipItem.parsed?.y;
                            if (y === null || y === undefined || Number.isNaN(y)) return false;
                            const ds = tooltipItem.dataset;
                            if (ds && ds._isRaw) {
                                const chart = tooltipItem.chart;
                                const avgIdx = ds._avgDatasetIndex;
                                const avgVisible = !chart || typeof chart.isDatasetVisible !== 'function' || chart.isDatasetVisible(avgIdx);
                                if (avgVisible) {
                                    const avgVal = chart?.data?.datasets?.[avgIdx]?.data?.[tooltipItem.dataIndex];
                                    if (avgVal !== null && avgVal !== undefined && !Number.isNaN(Number(avgVal))) {
                                        return false;
                                    }
                                }
                            }
                            return true;
                        },
                        callbacks: {
                            label: function (context) {
                                const ds = context.dataset || {};
                                const y = context.parsed?.y;
                                if (y === null || y === undefined || Number.isNaN(y)) return '';

                                const formatVal = (val, targetDs, isAvgVal) => {
                                    const dsFmt = targetDs?._valueFormatter || valueFormatter;
                                    if (typeof dsFmt === 'function') {
                                        return dsFmt(val, context);
                                    }
                                    const decimals = isAvgVal
                                        ? ((targetDs?._carryForward || Math.abs(Number(val)) < 10) ? 2 : 1)
                                        : 2;
                                    const formatted = formatNumericValue(val, { decimals });
                                    return attachUnit(formatted, {
                                        unit: targetDs?._unit ?? unit,
                                        unitPrefix: targetDs?._unitPrefix ?? unitPrefix
                                    });
                                };

                                if (ds._isAvg) {
                                    const baseLabel = ds._cleanLabel || ds.label || '';
                                    const avgTag = ds._avgTag || '7d';
                                    const avgText = formatVal(y, ds, true);
                                    const rawDs = context.chart?.data?.datasets?.[ds._rawDatasetIndex];
                                    const rawVal = rawDs?.data?.[context.dataIndex];
                                    const hasRaw = rawVal !== null && rawVal !== undefined && !Number.isNaN(Number(rawVal));

                                    if (hasRaw) {
                                        const rawText = formatVal(Number(rawVal), rawDs, false);
                                        if (ds._carryForward) {
                                            return baseLabel ? `${baseLabel}: ${rawText}` : rawText;
                                        }
                                        return baseLabel
                                            ? `${baseLabel}: ${rawText} (${avgTag}: ${avgText})`
                                            : `${rawText} (${avgTag}: ${avgText})`;
                                    }

                                    if (ds._carryForward) {
                                        return baseLabel ? `${baseLabel}: ${avgText}` : avgText;
                                    }
                                    return baseLabel ? `${baseLabel} (${avgTag}): ${avgText}` : `(${avgTag}: ${avgText})`;
                                }

                                const baseLabel = ds._cleanLabel || ds.label || '';
                                const valText = formatVal(y, ds, false);
                                return baseLabel ? `${baseLabel}: ${valText}` : valText;
                            },
                            footer: (tooltipItems) => {
                                if (!tooltipItems.length) return '';
                                const parts = [];
                                if (typeof tooltipFooter === 'function') {
                                    const custom = tooltipFooter(tooltipItems);
                                    if (custom) parts.push(custom);
                                }
                                const index = tooltipItems[0].dataIndex;
                                const timestamp = this.timestamps[index];
                                if (this.notesMap && this.notesMap.has(timestamp)) {
                                    parts.push(`Note: ${this.notesMap.get(timestamp)}`);
                                }
                                return parts.join('\n');
                            }
                        }
                    },
                    legend: {
                        display: showLegend ?? (series.length > 1),
                        labels: {
                            color: this._themeColors.textPrimary,
                            ...(isBar ? {} : { filter: (item) => item.datasetIndex % 2 === 1 })
                        }
                    }
                },
                scales: {
                    y: {
                        stacked: stacked,
                        beginAtZero: isBar || this._showZeroLine,
                        min: this.yMin,
                        max: this.yMax,
                        grace: this.yGrace,
                        grid: this._buildYGridConfig(),
                        ticks: {
                            display: true,
                            ...this._buildYTickStyle(),
                            callback: typeof yTickFormatter === 'function'
                                ? yTickFormatter
                                : (val, _index, ticks) => formatYAxisTick(val, ticks, { unit, unitPrefix })
                        }
                    },
                    x: {
                        stacked: stacked,
                        grid: {
                            display: false
                        },
                        ticks: {
                            display: true,
                            color: this._themeColors.textSecondary,
                            maxRotation: 0,
                            autoSkip: true,
                            maxTicksLimit: maxXTicks,
                            callback: function (value) {
                                const raw = this.getLabelForValue(value);
                                if (effectiveInterval === 'hourly' && labels.length > 168 && typeof raw === 'string') {
                                    return raw.split(' ')[0];
                                }
                                return raw;
                            }
                        }
                    }
                }
            },
            plugins: isBar ? [zeroLinePlugin, syncPlugin] : [zeroLinePlugin, verticalLinePlugin, syncPlugin]
        });

        // Also update internal state if needed
        this.startDate = startDate;
        this.endDate = endDate;
    }

    _resolveColor(color) {
        const readProp = (prop) => getThemeColor(prop, this._rootComputedStyle);
        if (!color) return readProp('--primary-color');
        if (color.startsWith('--')) return readProp(color);
        const varMatch = color.match(/^var\(\s*(--[a-zA-Z0-9-]+)\s*\)$/);
        if (varMatch) return readProp(varMatch[1]);
        return color;
    }

    _hexToRgba(color, alpha) {
        const resolved = this._resolveColor(color);
        if (/^#([A-Fa-f0-9]{3}){1,2}$/.test(resolved)) {
            let c = resolved.substring(1).split('');
            if (c.length === 3) {
                c = [c[0], c[0], c[1], c[1], c[2], c[2]];
            }
            const num = Number('0x' + c.join(''));
            return `rgba(${(num >> 16) & 255}, ${(num >> 8) & 255}, ${num & 255}, ${alpha})`;
        }
        const rgbMatch = resolved.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
        if (rgbMatch) {
            return `rgba(${rgbMatch[1]}, ${rgbMatch[2]}, ${rgbMatch[3]}, ${alpha})`;
        }
        return resolved;
    }

    _isZeroTick(ctx) {
        const val = ctx?.tick?.value;
        return val !== undefined && val !== null && cleanTickNumber(val) === 0;
    }

    _buildYGridConfig() {
        if (!this._showZeroLine) {
            return {
                color: this._themeColors.borderColor,
                lineWidth: 1
            };
        }
        return {
            color: (ctx) => this._isZeroTick(ctx)
                ? this._themeColors.zeroLineColor
                : this._themeColors.borderColor,
            lineWidth: (ctx) => this._isZeroTick(ctx) ? 2 : 1
        };
    }

    _buildYTickStyle() {
        if (!this._showZeroLine) {
            return {
                color: this._themeColors.textSecondary,
                font: {}
            };
        }
        return {
            color: (ctx) => this._isZeroTick(ctx)
                ? this._themeColors.textPrimary
                : this._themeColors.textSecondary,
            font: (ctx) => this._isZeroTick(ctx)
                ? { weight: '600' }
                : {}
        };
    }

    _updateThemeColors() {
        const rootEl = document.body || document.documentElement;
        const style = typeof getComputedStyle === 'function' && rootEl ? getComputedStyle(rootEl) : null;
        this._rootComputedStyle = style;
        const read = (prop) => getThemeColor(prop, style);

        const textColor = read('--text-color');
        const textMuted = read('--text-muted') || textColor;
        const borderColor = read('--border-color');
        const zeroLineColor = read('--chart-zero-line') || textMuted || borderColor;
        const cardBg = read('--card-bg');
        const noteColor = read('--note-color');
        const noteInlineColor = read('--note-inline-color');

        this._themeColors = {
            textPrimary: textColor,
            textSecondary: textMuted,
            borderColor: borderColor,
            zeroLineColor: zeroLineColor,
            cardBg: cardBg,
            noteColor: noteColor,
            noteInlineColor: noteInlineColor
        };
    }

    /**
     * Updates the chart theme.
     * Can be called by parent components when theme changes.
     */
    updateTheme() {
        if (!this.chartInstance) return;

        this._updateThemeColors();

        const options = this.chartInstance.options;

        // Update scales
        if (options.scales.x && options.scales.x.ticks) options.scales.x.ticks.color = this._themeColors.textSecondary;
        if (options.scales.y) {
            options.scales.y.grid = {
                ...(options.scales.y.grid || {}),
                ...this._buildYGridConfig()
            };
            if (options.scales.y.ticks) {
                Object.assign(options.scales.y.ticks, this._buildYTickStyle());
            }
        }

        // Update legend
        if (options.plugins.legend && options.plugins.legend.labels) options.plugins.legend.labels.color = this._themeColors.textPrimary;

        // Update tooltip
        if (options.plugins.tooltip) {
            options.plugins.tooltip.backgroundColor = this._themeColors.cardBg;
            options.plugins.tooltip.titleColor = this._themeColors.textPrimary;
            options.plugins.tooltip.bodyColor = this._themeColors.textSecondary;
            options.plugins.tooltip.footerColor = this._hasCustomTooltipFooter
                ? this._themeColors.textPrimary
                : this._themeColors.noteColor;
            options.plugins.tooltip.borderColor = this._themeColors.borderColor;
        }

        // Update series and note marker colors when configured with theme tokens
        if (this._seriesMeta) {
            const { series, fill, type: chartType } = this._seriesMeta;
            const datasets = this.chartInstance.data.datasets;
            if (chartType === 'bar') {
                series.forEach((s, idx) => {
                    const resolvedColor = this._resolveColor(s.color);
                    const barDs = datasets[idx];
                    if (barDs) {
                        barDs.backgroundColor = this._hexToRgba(resolvedColor, 0.78);
                        barDs.hoverBackgroundColor = resolvedColor;
                        barDs.borderColor = resolvedColor;
                    }
                });
            } else {
                series.forEach((s, idx) => {
                    const resolvedColor = this._resolveColor(s.color);
                    const rawDs = datasets[idx * 2];
                    const avgDs = datasets[idx * 2 + 1];
                    if (rawDs) {
                        rawDs.borderColor = this._hexToRgba(resolvedColor, 0.2);
                        if (this.notesMap && this.notesMap.size > 0 && Array.isArray(rawDs.data)) {
                            rawDs.pointBackgroundColor = rawDs.data.map((_, i) =>
                                this.notesMap.has(this.timestamps[i])
                                    ? this._themeColors.noteInlineColor
                                    : resolvedColor
                            );
                            rawDs.pointBorderColor = rawDs.data.map((_, i) =>
                                this.notesMap.has(this.timestamps[i])
                                    ? this._themeColors.noteColor
                                    : resolvedColor
                            );
                        } else {
                            rawDs.pointBackgroundColor = resolvedColor;
                            rawDs.pointBorderColor = resolvedColor;
                        }
                    }
                    if (avgDs) {
                        avgDs.borderColor = resolvedColor;
                        avgDs.pointBackgroundColor = resolvedColor;
                        if (fill) avgDs.backgroundColor = this._hexToRgba(resolvedColor, 0.2);
                    }
                });
            }
        }

        this.chartInstance.update();
    }

    /**
     * Highlights a specific timestamp on the chart.
     * @param {number|null} timestamp - The timestamp to highlight.
     */
    setHighlightTimestamp(timestamp) {
        if (!this.chartInstance) return;

        const noteHoverEl = this.querySelector('.chart-note-hover');

        if (timestamp === null || this.timestamps.length === 0) {
            if (this._highlightedIndex !== -1) {
                this._highlightedIndex = -1;
                this.chartInstance.tooltip.setActiveElements([], { x: 0, y: 0 });
                this.chartInstance.update('none');
            }
            if (noteHoverEl) noteHoverEl.classList.add('hidden');
            return;
        }

        // O(log N) binary search over sorted `this.timestamps`
        const arr = this.timestamps;
        let lo = 0;
        let hi = arr.length - 1;
        while (lo <= hi) {
            const mid = (lo + hi) >>> 1;
            const midVal = arr[mid];
            if (midVal < timestamp) lo = mid + 1;
            else if (midVal > timestamp) hi = mid - 1;
            else {
                lo = mid;
                hi = mid;
                break;
            }
        }

        let closestIndex = -1;
        const isBucketedBar = this._seriesMeta?.type === 'bar';
        if (lo >= arr.length) {
            closestIndex = arr.length - 1;
        } else if (hi < 0) {
            closestIndex = 0;
        } else if (isBucketedBar) {
            closestIndex = hi;
        } else {
            closestIndex = (timestamp - arr[hi] <= arr[lo] - timestamp) ? hi : lo;
        }

        if (closestIndex === this._highlightedIndex) {
            return;
        }
        this._highlightedIndex = closestIndex;

        if (closestIndex !== -1) {
            const activeElements = [];
            this.chartInstance.data.datasets.forEach((ds, i) => {
                if (isBucketedBar) {
                    const val = ds?.data?.[closestIndex];
                    if (val === null || val === undefined || Number.isNaN(Number(val))) return;
                }
                activeElements.push({ datasetIndex: i, index: closestIndex });
            });

            this.chartInstance.tooltip.setActiveElements(activeElements, { x: 0, y: 0 });
            this.chartInstance.update('none');

            // Show note on sync hover too
            if (noteHoverEl) {
                const ts = this.timestamps[closestIndex];
                if (this.notesMap && this.notesMap.has(ts)) {
                    noteHoverEl.textContent = `📝 ${this.notesMap.get(ts)}`;
                    noteHoverEl.classList.remove('hidden');
                } else {
                    noteHoverEl.classList.add('hidden');
                }
            }
        }
    }
}

customElements.define('chart-card', ChartCard);
