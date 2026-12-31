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
    return rounded.toLocaleString('en-US', {
        maximumFractionDigits: decimals
    });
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
        this._seriesMeta = null;
    }

    static get observedAttributes() {
        return ['y-min', 'y-max', 'y-grace', 'start-date', 'end-date'];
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
        this.chartInstance.options.scales.y.beginAtZero = false; // Ensure this is set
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
            interval = 'daily',
            aggregation = 'avg',
            startDate,
            endDate,
            fill = false,
            stacked = false,
            showLegend,
            unit = '',
            unitPrefix = '',
            yTickFormatter = null,
            valueFormatter = null
        } = config;

        // Reset timestamps & notes map (populated per time bucket below)
        this.timestamps = [];
        this.notesMap = new Map();

        // Sort data by timestamp just in case (work on a shallow copy so callers aren't mutated)
        const sortedData = [...data].sort((a, b) => a.timestamp - b.timestamp);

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

        // Advance past any records before startTs
        while (dataIdx < sortedData.length && sortedData[dataIdx].timestamp < startTs) {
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

            const dateObj = new Date(currentTs);
            const ymd = `${dateObj.getFullYear()}-${String(dateObj.getMonth() + 1).padStart(2, '0')}-${String(dateObj.getDate()).padStart(2, '0')}`;
            if (effectiveInterval === 'monthly') {
                labels.push(`${dateObj.getFullYear()}-${String(dateObj.getMonth() + 1).padStart(2, '0')}`);
            } else if (effectiveInterval !== 'hourly') {
                labels.push(ymd);
            } else {
                const hm = `${String(dateObj.getHours()).padStart(2, '0')}:${String(dateObj.getMinutes()).padStart(2, '0')}`;
                labels.push(`${ymd} ${hm}`);
            }
            this.timestamps.push(currentTs);

            const bucketRows = [];
            while (dataIdx < sortedData.length && sortedData[dataIdx].timestamp < nextTs) {
                if (sortedData[dataIdx].timestamp >= currentTs) {
                    bucketRows.push(sortedData[dataIdx]);
                }
                dataIdx++;
            }

            if (bucketRows.length > 0) {
                const notes = bucketRows.map(r => r.note).filter(Boolean);
                if (notes.length > 0) {
                    this.notesMap.set(currentTs, notes.join('; '));
                }
            }

            series.forEach(s => {
                const vals = bucketRows
                    .map(r => r[s.key])
                    .filter(v => v !== null && v !== undefined && !Number.isNaN(v));
                const aggMode = s.aggregation || aggregation;
                if (vals.length === 1) {
                    normalizedData[s.key].push(vals[0]);
                } else if (vals.length > 1) {
                    const sum = vals.reduce((acc, v) => acc + Number(v), 0);
                    normalizedData[s.key].push(aggMode === 'sum' ? sum : sum / vals.length);
                } else {
                    normalizedData[s.key].push(null);
                }
            });

            currentTs = nextTs;
        }

        // Calculate Rolling Average sized appropriately to the bucket resolution
        let windowSize = 7;
        if (effectiveInterval === 'hourly') windowSize = 168;
        else if (effectiveInterval === 'weekly') windowSize = 4;
        else if (effectiveInterval === 'monthly') windowSize = 3;
        const movingAverages = {};

        series.forEach(s => {
            const rawData = normalizedData[s.key];
            movingAverages[s.key] = calculateMovingAverage(rawData, windowSize);
        });

        this._seriesMeta = { series, fill };

        // Initialize cached colors before building datasets
        this._updateThemeColors();

        const datasets = [];
        series.forEach(s => {
            const resolvedColor = this._resolveColor(s.color);
            const cleanLabel = (unit || unitPrefix || s.unit || s.unitPrefix)
                ? stripTrailingUnitFromLabel(s.label)
                : s.label;
            const seriesUnit = s.unit ?? unit;
            const seriesUnitPrefix = s.unitPrefix ?? unitPrefix;
            const seriesFormatter = s.valueFormatter || null;
            // Original Daily Data (Faded)
            const rawDataset = {
                label: cleanLabel,
                _unit: seriesUnit,
                _unitPrefix: seriesUnitPrefix,
                _valueFormatter: seriesFormatter,
                data: normalizedData[s.key],
                borderColor: this._hexToRgba(resolvedColor, 0.2),
                borderWidth: 1,
                pointRadius: normalizedData[s.key].map((val, idx, arr) => {
                    const ts = this.timestamps[idx];
                    if (this.notesMap.has(ts)) return 6;
                    if (val !== null && val !== undefined && arr[idx - 1] == null && arr[idx + 1] == null) return 3;
                    return 0;
                }),
                pointHoverRadius: 6,
                pointBackgroundColor: normalizedData[s.key].map((val, idx) => {
                    const ts = this.timestamps[idx];
                    return this.notesMap.has(ts) ? this._themeColors.noteInlineColor : resolvedColor;
                }),
                pointBorderColor: normalizedData[s.key].map((val, idx) => {
                    const ts = this.timestamps[idx];
                    return this.notesMap.has(ts) ? this._themeColors.noteColor : resolvedColor;
                }),
                pointBorderWidth: normalizedData[s.key].map((val, idx) => {
                    const ts = this.timestamps[idx];
                    return this.notesMap.has(ts) ? 2 : 0;
                }),
                tension: 0,
                stepped: 'middle',
                fill: false,
                spanGaps: false,
                order: 1
            };
            if (stacked) rawDataset.stack = 'raw';
            datasets.push(rawDataset);

            // Rolling Average (Prominent)
            const avgSuffix = effectiveInterval === 'monthly'
                ? '(3m Avg)'
                : (effectiveInterval === 'weekly' ? '(4w Avg)' : '(7d Avg)');
            const avgSeries = movingAverages[s.key];
            const avgDataset = {
                label: `${cleanLabel} ${avgSuffix}`,
                _unit: seriesUnit,
                _unitPrefix: seriesUnitPrefix,
                _valueFormatter: seriesFormatter,
                data: avgSeries,
                borderColor: resolvedColor,
                borderWidth: 2,
                pointRadius: avgSeries.map((val, idx, arr) =>
                    (val !== null && val !== undefined && arr[idx - 1] == null && arr[idx + 1] == null) ? 3 : 0
                ),
                pointBackgroundColor: resolvedColor,
                pointHoverRadius: 4,
                tension: 0.4,
                fill: fill ? (stacked ? true : 'origin') : false,
                backgroundColor: fill ? this._hexToRgba(resolvedColor, 0.2) : undefined,
                spanGaps: false,
                order: 2
            };
            if (stacked) avgDataset.stack = 'avg';
            datasets.push(avgDataset);
        });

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

        // Define sync plugin
        const syncPlugin = {
            id: 'syncPlugin',
            afterEvent: (chart, args) => {
                const { event } = args;
                if (event.type !== 'mousemove' && event.type !== 'mouseout') return;

                const noteHoverEl = this.querySelector('.chart-note-hover');

                if (event.type === 'mouseout' || !args.inChartArea) {
                    if (noteHoverEl) noteHoverEl.classList.add('hidden');
                    this.dispatchEvent(new CustomEvent('chart-hover', {
                        detail: { timestamp: null, originalEvent: event },
                        bubbles: true,
                        composed: true
                    }));
                    return;
                }

                if (event.type === 'mousemove') {
                    const elements = chart.getElementsAtEventForMode(event, 'index', { intersect: false }, true);
                    if (elements && elements.length > 0) {
                        const index = elements[0].index;
                        const timestamp = this.timestamps[index];
                        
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

        this.setConfiguration({
            type: 'line',
            data: { labels, datasets },
            options: {
                responsive: true,
                maintainAspectRatio: false,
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
                        footerColor: this._themeColors.noteColor,
                        borderColor: this._themeColors.borderColor,
                        borderWidth: 1,
                        displayColors: true,
                        filter: (tooltipItem) => tooltipItem.parsed.y !== null && tooltipItem.parsed.y !== undefined,
                        callbacks: {
                            label: function (context) {
                                let label = context.dataset.label || '';
                                if (label) {
                                    label += ': ';
                                }
                                if (context.parsed.y !== null && context.parsed.y !== undefined) {
                                    const val = context.parsed.y;
                                    const dsFmt = context.dataset._valueFormatter || valueFormatter;
                                    if (typeof dsFmt === 'function') {
                                        label += dsFmt(val, context);
                                    } else {
                                        const isAvg = context.dataset.label && context.dataset.label.endsWith('Avg)');
                                        const formatted = formatNumericValue(val, { decimals: isAvg ? 1 : 2 });
                                        label += attachUnit(formatted, {
                                            unit: context.dataset._unit || unit,
                                            unitPrefix: context.dataset._unitPrefix || unitPrefix
                                        });
                                    }
                                }
                                return label;
                            },
                            footer: (tooltipItems) => {
                                if (!tooltipItems.length) return '';
                                const index = tooltipItems[0].dataIndex;
                                const timestamp = this.timestamps[index];
                                if (this.notesMap && this.notesMap.has(timestamp)) {
                                    return `Note: ${this.notesMap.get(timestamp)}`;
                                }
                                return '';
                            }
                        }
                    },
                    legend: {
                        display: showLegend ?? (series.length > 1),
                        labels: {
                            color: this._themeColors.textPrimary,
                            filter: (item) => item.datasetIndex % 2 === 1
                        }
                    }
                },
                scales: {
                    y: {
                        stacked: stacked,
                        beginAtZero: false,
                        min: this.yMin,
                        max: this.yMax,
                        grace: this.yGrace,
                        grid: {
                            color: this._themeColors.borderColor
                        },
                        ticks: {
                            display: true,
                            color: this._themeColors.textSecondary,
                            callback: typeof yTickFormatter === 'function'
                                ? yTickFormatter
                                : (unit || unitPrefix)
                                    ? (val) => attachUnit(formatNumericValue(val, { decimals: 2 }), { unit, unitPrefix })
                                    : undefined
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
                            maxTicksLimit: 10,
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
            plugins: [verticalLinePlugin, syncPlugin]
        });

        // Also update internal state if needed
        this.startDate = startDate;
        this.endDate = endDate;
    }

    _resolveColor(color) {
        if (!color) return getThemeColor('--primary-color');
        if (color.startsWith('--')) return getThemeColor(color);
        const varMatch = color.match(/^var\(\s*(--[a-zA-Z0-9-]+)\s*\)$/);
        if (varMatch) return getThemeColor(varMatch[1]);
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

    _updateThemeColors() {
        const textColor = getThemeColor('--text-color');
        const textMuted = getThemeColor('--text-muted') || textColor;
        const borderColor = getThemeColor('--border-color');
        const cardBg = getThemeColor('--card-bg');
        const noteColor = getThemeColor('--note-color');
        const noteInlineColor = getThemeColor('--note-inline-color');

        this._themeColors = {
            textPrimary: textColor,
            textSecondary: textMuted,
            borderColor: borderColor,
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
        if (options.scales.y && options.scales.y.grid) options.scales.y.grid.color = this._themeColors.borderColor;
        if (options.scales.y && options.scales.y.ticks) options.scales.y.ticks.color = this._themeColors.textSecondary;

        // Update legend
        if (options.plugins.legend && options.plugins.legend.labels) options.plugins.legend.labels.color = this._themeColors.textPrimary;

        // Update tooltip
        if (options.plugins.tooltip) {
            options.plugins.tooltip.backgroundColor = this._themeColors.cardBg;
            options.plugins.tooltip.titleColor = this._themeColors.textPrimary;
            options.plugins.tooltip.bodyColor = this._themeColors.textSecondary;
            options.plugins.tooltip.footerColor = this._themeColors.noteColor;
            options.plugins.tooltip.borderColor = this._themeColors.borderColor;
        }

        // Update series and note marker colors when configured with theme tokens
        if (this._seriesMeta) {
            const { series, fill } = this._seriesMeta;
            const datasets = this.chartInstance.data.datasets;
            series.forEach((s, idx) => {
                const resolvedColor = this._resolveColor(s.color);
                const rawDs = datasets[idx * 2];
                const avgDs = datasets[idx * 2 + 1];
                if (rawDs) {
                    rawDs.borderColor = this._hexToRgba(resolvedColor, 0.2);
                    if (Array.isArray(rawDs.data)) {
                        rawDs.pointBackgroundColor = rawDs.data.map((_, i) =>
                            this.notesMap && this.notesMap.has(this.timestamps[i])
                                ? this._themeColors.noteInlineColor
                                : resolvedColor
                        );
                        rawDs.pointBorderColor = rawDs.data.map((_, i) =>
                            this.notesMap && this.notesMap.has(this.timestamps[i])
                                ? this._themeColors.noteColor
                                : resolvedColor
                        );
                    }
                }
                if (avgDs) {
                    avgDs.borderColor = resolvedColor;
                    avgDs.pointBackgroundColor = resolvedColor;
                    if (fill) avgDs.backgroundColor = this._hexToRgba(resolvedColor, 0.2);
                }
            });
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

        if (timestamp === null) {
            this.chartInstance.tooltip.setActiveElements([], { x: 0, y: 0 });
            this.chartInstance.update('none'); // Update without animation
            if (noteHoverEl) noteHoverEl.classList.add('hidden');
            return;
        }

        // Find closest index
        // Since timestamps are sorted, we could binary search, but checking all is fine for small N.
        let closestIndex = -1;
        let minDiff = Infinity;

        // Optimized: assume sorted
        // actually just linear scan is fine for < 1000 points
        for (let i = 0; i < this.timestamps.length; i++) {
            const diff = Math.abs(this.timestamps[i] - timestamp);
            if (diff < minDiff) {
                minDiff = diff;
                closestIndex = i;
            }
        }

        // Must be reasonably close? e.g. within half a step?
        // Let's say if it's within the view range it's fine.
        // Actually for sync, we want the closest point even if slightly off (e.g. hourly vs daily)
        // accepted for now.

        if (closestIndex !== -1) {
            const activeElements = this.chartInstance.data.datasets.map((ds, i) => ({
                datasetIndex: i,
                index: closestIndex,
            }));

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
