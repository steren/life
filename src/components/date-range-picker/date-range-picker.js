import { formatLocalDate, parseLocalDate, shiftLocalDays } from '../../utils/day-range.js';

export const DATE_PRESETS = ['30d', '1y', '5y', 'all'];

const PRESET_LABELS = [
    { key: '30d', label: 'Last 30 days' },
    { key: '1y', label: 'Last year' },
    { key: '5y', label: 'Last 5 years' },
    { key: 'all', label: 'All time' }
];

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MS_PER_UTC_DAY = 86400000;

/**
 * Returns true if `val` is a valid proleptic Gregorian calendar date `'YYYY-MM-DD'` in 1900..2199.
 */
export function isPlausibleIsoDate(val) {
    if (typeof val !== 'string' || !/^(19|20|21)\d{2}-\d{2}-\d{2}$/.test(val)) {
        return false;
    }
    const [y, m, d] = val.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/**
 * Maps a `'YYYY-MM-DD'` calendar key to an exact, DST-invariant integer day index.
 */
export function isoDateToDayNumber(dateStr) {
    const [y, m, d] = dateStr.split('-').map(Number);
    return Math.round(Date.UTC(y, m - 1, d) / MS_PER_UTC_DAY);
}

/**
 * Maps an integer day index back to a `'YYYY-MM-DD'` calendar key without timezone drift.
 */
export function dayNumberToIsoDate(dayNum) {
    const dt = new Date(Math.round(dayNum) * MS_PER_UTC_DAY);
    const y = dt.getUTCFullYear();
    const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const d = String(dt.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

/**
 * Shifts a `'YYYY-MM-DD'` calendar key by `deltaDays` calendar days.
 */
export function shiftIsoDate(dateStr, deltaDays) {
    return dayNumberToIsoDate(isoDateToDayNumber(dateStr) + deltaDays);
}

/**
 * Formats an inclusive day count label (`'1 day'`, `'31 days'`, `'1,827 days'`) for `[startDate, endDate]`.
 */
export function formatDaySpanLabel(startDate, endDate) {
    if (!isPlausibleIsoDate(startDate) || !isPlausibleIsoDate(endDate)) return '';
    const days = Math.max(1, Math.abs(isoDateToDayNumber(endDate) - isoDateToDayNumber(startDate)) + 1);
    return days === 1 ? '1 day' : `${days.toLocaleString('en-US')} days`;
}

/**
 * Resolves the `[minDate, maxDate]` domain for the draggable range bar so it covers
 * the loaded archive bounds as well as the active `[startDate, endDate]` selection.
 */
export function resolveRangeBarDomain({
    startDate = null,
    endDate = null,
    dataMinDate = null,
    dataMaxDate = null,
    minDateAttr = null,
    maxDateAttr = null,
    today = null
} = {}) {
    const validStart = isPlausibleIsoDate(startDate) ? startDate : null;
    const validEnd = isPlausibleIsoDate(endDate) ? endDate : null;
    const validDataMin = isPlausibleIsoDate(dataMinDate) ? dataMinDate : null;
    const validDataMax = isPlausibleIsoDate(dataMaxDate) ? dataMaxDate : null;
    const validAttrMin = isPlausibleIsoDate(minDateAttr) ? minDateAttr : null;
    const validAttrMax = isPlausibleIsoDate(maxDateAttr) ? maxDateAttr : null;
    const validToday = isPlausibleIsoDate(today) ? today : null;

    const anchorMax = validAttrMax || validDataMax || validEnd || validToday || formatLocalDate(new Date());
    let anchorMin;
    if (validAttrMin) {
        anchorMin = validAttrMin;
    } else if (validDataMin) {
        anchorMin = validDataMin;
    } else {
        const endObj = parseLocalDate(anchorMax);
        anchorMin = formatLocalDate(new Date(endObj.getFullYear() - 5, endObj.getMonth(), endObj.getDate()));
    }

    let minDate = anchorMin <= anchorMax ? anchorMin : anchorMax;
    let maxDate = anchorMin <= anchorMax ? anchorMax : anchorMin;

    if (validStart) {
        if (validStart < minDate) minDate = validStart;
        if (validStart > maxDate) maxDate = validStart;
    }
    if (validEnd) {
        if (validEnd < minDate) minDate = validEnd;
        if (validEnd > maxDate) maxDate = validEnd;
    }

    if (minDate === maxDate) {
        if (!validAttrMin || shiftIsoDate(minDate, -30) >= validAttrMin) {
            minDate = shiftIsoDate(minDate, -30);
        } else if (!validAttrMax || shiftIsoDate(maxDate, 30) <= validAttrMax) {
            maxDate = shiftIsoDate(maxDate, 30);
        } else {
            maxDate = shiftIsoDate(minDate, 1);
        }
    }

    const minDay = isoDateToDayNumber(minDate);
    const maxDay = isoDateToDayNumber(maxDate);
    return {
        minDate,
        maxDate,
        minDay,
        maxDay,
        totalDays: Math.max(1, maxDay - minDay)
    };
}

/**
 * Computes non-overlapping calendar ticks (`{ date, label, ratio, align }`) along `[minDate, maxDate]`.
 */
export function computeRangeBarTicks(minDate, maxDate) {
    if (!isPlausibleIsoDate(minDate) || !isPlausibleIsoDate(maxDate)) return [];
    const minDay = isoDateToDayNumber(minDate);
    const maxDay = isoDateToDayNumber(maxDate);
    const totalDays = maxDay - minDay;
    if (totalDays <= 0) return [];

    const [minY, minM] = minDate.split('-').map(Number);
    const [maxY, maxM] = maxDate.split('-').map(Number);
    const candidates = [];

    if (totalDays > 730) {
        const spanYears = Math.max(1, maxY - minY);
        const stepChoices = [1, 2, 5, 10, 20, 50];
        const yearStep = stepChoices.find(s => Math.ceil(spanYears / s) <= 6) || 50;
        const firstYear = Math.ceil(minY / yearStep) * yearStep;
        for (let y = firstYear; y <= maxY; y += yearStep) {
            const dStr = `${y}-01-01`;
            const day = isoDateToDayNumber(dStr);
            if (day >= minDay && day <= maxDay) {
                candidates.push({
                    date: dStr,
                    label: String(y),
                    ratio: (day - minDay) / totalDays
                });
            }
        }
    } else if (totalDays > 100) {
        const totalMonths = (maxY - minY) * 12 + (maxM - minM);
        const monthSteps = [1, 2, 3, 4, 6];
        const mStep = monthSteps.find(s => Math.ceil(totalMonths / s) <= 6) || 6;
        let y = minY;
        let mIdx = Math.ceil((minM - 1) / mStep) * mStep;
        while (mIdx >= 12) {
            mIdx -= 12;
            y += 1;
        }
        while (y < maxY || (y === maxY && mIdx <= maxM - 1)) {
            const dStr = `${y}-${String(mIdx + 1).padStart(2, '0')}-01`;
            const day = isoDateToDayNumber(dStr);
            if (day >= minDay && day <= maxDay) {
                const label = mIdx === 0
                    ? String(y)
                    : `${SHORT_MONTHS[mIdx]} '${String(y).slice(-2)}`;
                candidates.push({
                    date: dStr,
                    label,
                    ratio: (day - minDay) / totalDays
                });
            }
            mIdx += mStep;
            while (mIdx >= 12) {
                mIdx -= 12;
                y += 1;
            }
        }
    } else {
        const count = Math.min(4, totalDays);
        for (let i = 0; i <= count; i++) {
            const day = minDay + Math.round((i / count) * totalDays);
            const dStr = dayNumberToIsoDate(day);
            const [, m, d] = dStr.split('-').map(Number);
            candidates.push({
                date: dStr,
                label: `${SHORT_MONTHS[m - 1]} ${d}`,
                ratio: (day - minDay) / totalDays
            });
        }
    }

    const filtered = [];
    for (const tick of candidates) {
        if (filtered.length === 0 || tick.ratio - filtered[filtered.length - 1].ratio >= 0.15) {
            filtered.push(tick);
        }
    }

    if (filtered.length < 2) {
        const formatShort = (dStr) => {
            const [y, m, d] = dStr.split('-').map(Number);
            return totalDays > 365
                ? `${SHORT_MONTHS[m - 1]} ${y}`
                : `${SHORT_MONTHS[m - 1]} ${d}`;
        };
        return [
            { date: minDate, label: formatShort(minDate), ratio: 0, align: 'start' },
            { date: maxDate, label: formatShort(maxDate), ratio: 1, align: 'end' }
        ];
    }

    return filtered.map(t => ({
        ...t,
        align: t.ratio < 0.08 ? 'start' : (t.ratio > 0.92 ? 'end' : 'center')
    }));
}

/**
 * Computes the `[startDate, endDate]` ('YYYY-MM-DD') range for a quick preset
 * (`'30d'`, `'1y'`, `'5y'`, `'all'`), anchored to `dataMaxDate` when loaded.
 */
export function computeDatePresetRange(
    preset,
    { dataMinDate = null, dataMaxDate = null, currentEndDate = null, today = null } = {}
) {
    const anchorEnd = dataMaxDate || currentEndDate || today || formatLocalDate(new Date());
    const endObj = parseLocalDate(anchorEnd);
    let startStr = anchorEnd;

    if (preset === '30d') {
        startStr = formatLocalDate(shiftLocalDays(endObj.getTime(), -30));
    } else if (preset === '1y') {
        const d = new Date(endObj.getFullYear() - 1, endObj.getMonth(), endObj.getDate());
        startStr = formatLocalDate(d);
    } else if (preset === '5y') {
        const d = new Date(endObj.getFullYear() - 5, endObj.getMonth(), endObj.getDate());
        startStr = formatLocalDate(d);
    } else if (preset === 'all') {
        if (dataMinDate) {
            startStr = dataMinDate;
        } else {
            const d = new Date(endObj.getFullYear() - 20, endObj.getMonth(), endObj.getDate());
            startStr = formatLocalDate(d);
        }
    }

    if (startStr && anchorEnd && startStr > anchorEnd) {
        return { startDate: anchorEnd, endDate: startStr };
    }
    return { startDate: startStr, endDate: anchorEnd };
}

/**
 * Identifies which preset (`'30d'`, `'1y'`, `'5y'`, `'all'`, or `'custom'`) matches `[startDate, endDate]`.
 */
export function detectActiveDatePreset(
    startDate,
    endDate,
    { dataMinDate = null, dataMaxDate = null, today = null } = {}
) {
    if (!startDate || !endDate) return 'custom';
    for (const preset of DATE_PRESETS) {
        const range = computeDatePresetRange(preset, {
            dataMinDate,
            dataMaxDate,
            currentEndDate: endDate,
            today
        });
        if (range.startDate === startDate && range.endDate === endDate) {
            return preset;
        }
    }
    return 'custom';
}

function clamp(val, min, max) {
    return Math.min(max, Math.max(min, val));
}

let nextPickerInstanceId = 1;
const BaseHTMLElement = typeof HTMLElement !== 'undefined' ? HTMLElement : class {};

export class DateRangePicker extends BaseHTMLElement {
    constructor() {
        super();
        this._startDate = null;
        this._endDate = null;
        this._dataMinDate = null;
        this._dataMaxDate = null;
        this._selectedPreset = 'custom';
        this._instanceBaseId = null;
        this._popoverId = null;
        this._dragState = null;
        this._lastTickDomainKey = null;
    }

    connectedCallback() {
        if (!this._instanceBaseId) {
            this._instanceBaseId = this.id || `date-range-picker-${nextPickerInstanceId++}`;
            this._popoverId = `${this._instanceBaseId}-popover`;
        }
        this.render();
        this.setupEventListeners();
        this._updateTriggerDisplay();
        this._syncDropdownState();
    }

    disconnectedCallback() {
        this._dragState = null;
        this.closeDropdown();
    }

    static get observedAttributes() {
        return ['start-date', 'end-date', 'min-date', 'max-date'];
    }

    attributeChangedCallback(name, oldValue, newValue) {
        if (oldValue === newValue) return;

        if (name === 'start-date') {
            this._startDate = newValue;
            const input = this.querySelector('.start-date');
            if (input && input.value !== (newValue || '')) input.value = newValue || '';
            this._updateTriggerDisplay();
            this._syncDropdownState();
        } else if (name === 'end-date') {
            this._endDate = newValue;
            const input = this.querySelector('.end-date');
            if (input && input.value !== (newValue || '')) input.value = newValue || '';
            this._updateTriggerDisplay();
            this._syncDropdownState();
        } else if (name === 'min-date') {
            this.querySelectorAll('input[type="date"]').forEach(input => { input.min = newValue || ''; });
            this._syncDropdownState();
        } else if (name === 'max-date') {
            this.querySelectorAll('input[type="date"]').forEach(input => { input.max = newValue || ''; });
            this._syncDropdownState();
        }
    }

    get startDate() {
        return this._startDate;
    }

    set startDate(value) {
        this.setAttribute('start-date', value);
    }

    get endDate() {
        return this._endDate;
    }

    set endDate(value) {
        this.setAttribute('end-date', value);
    }

    /**
     * Records the earliest and latest dates present in the loaded database
     * so quick range presets ('30d', '1y', '5y', 'all') and the range bar anchor to actual life data.
     */
    setDataBounds(minDate, maxDate) {
        this._dataMinDate = minDate || null;
        this._dataMaxDate = maxDate || null;
        this._syncDropdownState();
    }

    render() {
        if (this.querySelector('.date-picker-trigger')) return;

        const base = this._instanceBaseId || (this.id || `date-range-picker-${nextPickerInstanceId++}`);
        this._instanceBaseId = base;
        this._popoverId = `${base}-popover`;

        const presetsHtml = PRESET_LABELS.map(p => `
            <button type="button" class="date-preset-btn" data-preset="${p.key}">
                <span class="date-preset-name">${p.label}</span>
                <span class="date-preset-range" data-preset-range="${p.key}"></span>
            </button>
        `).join('');

        this.innerHTML = `
            <button type="button" class="secondary-btn date-picker-trigger"
                popovertarget="${this._popoverId}"
                aria-haspopup="dialog" aria-label="Change date range" title="Change date range">
                <span class="icon icon-calendar date-trigger-icon" aria-hidden="true"></span>
                <span class="date-trigger-text"></span>
                <span class="date-trigger-caret" aria-hidden="true">▾</span>
            </button>
            <div id="${this._popoverId}" class="date-range-popover" popover aria-label="Date range">
                <div class="date-preset-list" role="group" aria-label="Date range presets">
                    ${presetsHtml}
                </div>
                <div class="date-custom-section">
                    <div class="date-custom-header">
                        <span class="date-custom-heading">Custom range</span>
                        <span class="date-range-span"></span>
                    </div>
                    <div class="date-range-readout">
                        <div class="date-endpoint-pill date-endpoint-start">
                            <span class="date-endpoint-label">Left</span>
                            <output class="date-endpoint-value" data-endpoint="start"></output>
                        </div>
                        <span class="date-endpoint-arrow" aria-hidden="true">→</span>
                        <div class="date-endpoint-pill date-endpoint-end">
                            <span class="date-endpoint-label">Right</span>
                            <output class="date-endpoint-value" data-endpoint="end"></output>
                        </div>
                    </div>
                    <div class="date-range-bar">
                        <label class="sr-only" for="${base}-slider-start">Start date slider</label>
                        <input type="range" id="${base}-slider-start"
                            class="date-range-slider date-range-slider-start"
                            min="0" max="365" step="1" value="0">
                        <label class="sr-only" for="${base}-slider-end">End date slider</label>
                        <input type="range" id="${base}-slider-end"
                            class="date-range-slider date-range-slider-end"
                            min="0" max="365" step="1" value="365">
                        <div class="date-range-bar-track">
                            <div class="date-range-bar-rail" aria-hidden="true"></div>
                            <div class="date-range-bar-selection" aria-hidden="true"></div>
                            <div class="date-range-handle date-range-handle-start" aria-hidden="true">
                                <span class="date-range-handle-grip"></span>
                            </div>
                            <div class="date-range-handle date-range-handle-end" aria-hidden="true">
                                <span class="date-range-handle-grip"></span>
                            </div>
                        </div>
                        <div class="date-range-bar-scale" aria-hidden="true"></div>
                    </div>
                </div>
                <details class="date-advanced-section">
                    <summary class="date-advanced-summary">Advanced</summary>
                    <div class="date-advanced-body">
                        <div class="date-specific-group">
                            <label class="date-custom-field-label" for="${base}-specific-date">Specific date</label>
                            <div class="date-specific-controls">
                                <button type="button" class="secondary-btn date-step-btn date-step-prev"
                                    aria-label="Previous day" title="Previous day">‹</button>
                                <input type="date" id="${base}-specific-date" class="specific-date date-input">
                                <button type="button" class="secondary-btn date-step-btn date-step-next"
                                    aria-label="Next day" title="Next day">›</button>
                            </div>
                        </div>
                        <div class="date-custom-fields">
                            <div class="date-custom-field">
                                <label class="date-custom-field-label" for="${base}-start-date">Start date</label>
                                <input type="date" id="${base}-start-date" class="start-date date-input">
                            </div>
                            <div class="date-custom-field">
                                <label class="date-custom-field-label" for="${base}-end-date">End date</label>
                                <input type="date" id="${base}-end-date" class="end-date date-input">
                            </div>
                        </div>
                    </div>
                </details>
            </div>
        `;

        if (this.hasAttribute('start-date')) {
            this._startDate = this.getAttribute('start-date');
            const input = this.querySelector('.start-date');
            if (input) input.value = this._startDate || '';
        }
        if (this.hasAttribute('end-date')) {
            this._endDate = this.getAttribute('end-date');
            const input = this.querySelector('.end-date');
            if (input) input.value = this._endDate || '';
        }
        if (this.hasAttribute('min-date')) {
            const min = this.getAttribute('min-date');
            this.querySelectorAll('input[type="date"]').forEach(i => { i.min = min; });
        }
        if (this.hasAttribute('max-date')) {
            const max = this.getAttribute('max-date');
            this.querySelectorAll('input[type="date"]').forEach(i => { i.max = max; });
        }
    }

    _formatRangeLabel(startStr, endStr) {
        const s = startStr || '';
        const e = endStr || '';
        if (s && e) {
            return s === e ? s : `${s} – ${e}`;
        }
        return s || e || 'Select dates';
    }

    _updateTriggerDisplay(previewStart = this._startDate, previewEnd = this._endDate) {
        const textEl = this.querySelector('.date-trigger-text');
        const triggerBtn = this.querySelector('.date-picker-trigger');
        if (!textEl) return;

        const label = this._formatRangeLabel(previewStart, previewEnd);
        textEl.textContent = label;
        if (triggerBtn) {
            const isSingle = previewStart && previewEnd && previewStart === previewEnd;
            const ariaText = isSingle ? `Date: ${label}` : `Date range: ${label}`;
            triggerBtn.setAttribute('aria-label', ariaText);
            triggerBtn.title = ariaText;
        }
    }

    _resolveCurrentBarDomain(startStr = this._startDate, endStr = this._endDate) {
        if (this._dragState && this._dragState.domain) {
            return this._dragState.domain;
        }
        return resolveRangeBarDomain({
            startDate: startStr,
            endDate: endStr,
            dataMinDate: this._dataMinDate,
            dataMaxDate: this._dataMaxDate,
            minDateAttr: this.getAttribute('min-date'),
            maxDateAttr: this.getAttribute('max-date')
        });
    }

    _renderScaleTicks(domain) {
        const scaleEl = this.querySelector('.date-range-bar-scale');
        if (!scaleEl) return;
        const domainKey = `${domain.minDate}..${domain.maxDate}`;
        if (this._lastTickDomainKey === domainKey) return;
        this._lastTickDomainKey = domainKey;

        const ticks = computeRangeBarTicks(domain.minDate, domain.maxDate);
        scaleEl.replaceChildren();
        for (const tick of ticks) {
            const item = scaleEl.ownerDocument.createElement('span');
            item.className = `date-range-tick is-align-${tick.align}`;
            item.style.setProperty('--tick-ratio', tick.ratio.toFixed(6));
            const label = scaleEl.ownerDocument.createElement('span');
            label.className = 'date-range-tick-label';
            label.textContent = tick.label;
            item.appendChild(label);
            scaleEl.appendChild(item);
        }
    }

    _syncRangeBarVisuals(startStr = this._startDate, endStr = this._endDate, domainOverride = null) {
        const barEl = this.querySelector('.date-range-bar');
        if (!barEl) return;

        const domain = domainOverride || this._resolveCurrentBarDomain(startStr, endStr);
        const effStart = isPlausibleIsoDate(startStr) ? startStr : domain.minDate;
        const effEnd = isPlausibleIsoDate(endStr) ? endStr : domain.maxDate;

        const startOffset = clamp(isoDateToDayNumber(effStart) - domain.minDay, 0, domain.totalDays);
        const endOffset = clamp(Math.max(startOffset, isoDateToDayNumber(effEnd) - domain.minDay), 0, domain.totalDays);

        const startRatio = startOffset / domain.totalDays;
        const endRatio = endOffset / domain.totalDays;

        barEl.style.setProperty('--range-start', startRatio.toFixed(6));
        barEl.style.setProperty('--range-end', endRatio.toFixed(6));

        const sliderStart = this.querySelector('.date-range-slider-start');
        const sliderEnd = this.querySelector('.date-range-slider-end');
        if (sliderStart) {
            sliderStart.max = String(domain.totalDays);
            sliderStart.value = String(startOffset);
            sliderStart.setAttribute('aria-valuetext', effStart);
        }
        if (sliderEnd) {
            sliderEnd.max = String(domain.totalDays);
            sliderEnd.value = String(endOffset);
            sliderEnd.setAttribute('aria-valuetext', effEnd);
        }

        const startOut = this.querySelector('[data-endpoint="start"]');
        const endOut = this.querySelector('[data-endpoint="end"]');
        if (startOut) startOut.textContent = effStart;
        if (endOut) endOut.textContent = effEnd;

        const spanEl = this.querySelector('.date-range-span');
        if (spanEl) {
            spanEl.textContent = formatDaySpanLabel(effStart, effEnd);
        }

        this._renderScaleTicks(domain);
    }

    _syncDropdownState() {
        const active = detectActiveDatePreset(this._startDate, this._endDate, {
            dataMinDate: this._dataMinDate,
            dataMaxDate: this._dataMaxDate
        });
        this._selectedPreset = active;

        this.querySelectorAll('[data-preset-range]').forEach(rangeEl => {
            const key = rangeEl.dataset.presetRange;
            const { startDate, endDate } = computeDatePresetRange(key, {
                dataMinDate: this._dataMinDate,
                dataMaxDate: this._dataMaxDate,
                currentEndDate: this._endDate
            });
            rangeEl.textContent = startDate && endDate ? `${startDate} – ${endDate}` : '';
        });

        this.querySelectorAll('.date-preset-btn').forEach(btn => {
            const isMatch = btn.dataset.preset === active;
            btn.classList.toggle('is-active', isMatch);
            btn.setAttribute('aria-pressed', isMatch ? 'true' : 'false');
        });

        const customSection = this.querySelector('.date-custom-section');
        if (customSection) {
            customSection.classList.toggle('is-active', active === 'custom');
        }

        const isSingleDay = Boolean(
            this._startDate && this._endDate && this._startDate === this._endDate
        );
        const specificGroup = this.querySelector('.date-specific-group');
        if (specificGroup) {
            specificGroup.classList.toggle('is-active', active === 'custom' && isSingleDay);
        }
        const specificInput = this.querySelector('.specific-date');
        if (specificInput) {
            const nextSpecific = isSingleDay ? this._startDate : '';
            if (specificInput.value !== nextSpecific) {
                specificInput.value = nextSpecific;
            }
        }

        const startInput = this.querySelector('.start-date');
        const endInput = this.querySelector('.end-date');
        if (startInput && startInput.value !== (this._startDate || '')) {
            startInput.value = this._startDate || '';
        }
        if (endInput && endInput.value !== (this._endDate || '')) {
            endInput.value = this._endDate || '';
        }

        const prevBtn = this.querySelector('.date-step-prev');
        const nextBtn = this.querySelector('.date-step-next');
        const minAttr = this.getAttribute('min-date');
        const maxAttr = this.getAttribute('max-date');
        const stepAnchor = this._getStepAnchorDate();
        if (prevBtn) {
            prevBtn.disabled = Boolean(isPlausibleIsoDate(minAttr) && stepAnchor && stepAnchor <= minAttr);
        }
        if (nextBtn) {
            nextBtn.disabled = Boolean(isPlausibleIsoDate(maxAttr) && stepAnchor && stepAnchor >= maxAttr);
        }

        this._syncRangeBarVisuals(this._startDate, this._endDate);
    }

    _getStepAnchorDate() {
        if (this._startDate && this._endDate && this._startDate === this._endDate && isPlausibleIsoDate(this._startDate)) {
            return this._startDate;
        }
        if (isPlausibleIsoDate(this._endDate)) return this._endDate;
        if (isPlausibleIsoDate(this._dataMaxDate)) return this._dataMaxDate;
        return formatLocalDate(new Date());
    }

    stepSpecificDate(deltaDays) {
        const base = this._getStepAnchorDate();
        if (!isPlausibleIsoDate(base)) return;
        const isAlreadySingle = Boolean(this._startDate && this._endDate && this._startDate === this._endDate);
        let targetDate = (!isAlreadySingle && deltaDays > 0)
            ? base
            : shiftIsoDate(base, deltaDays);

        const minAttr = this.getAttribute('min-date');
        const maxAttr = this.getAttribute('max-date');
        if (isPlausibleIsoDate(minAttr) && targetDate < minAttr) targetDate = minAttr;
        if (isPlausibleIsoDate(maxAttr) && targetDate > maxAttr) targetDate = maxAttr;

        this._emitRange(targetDate, targetDate);
    }

    _positionFallbackIfNeeded() {
        if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('anchor-name: none')) {
            return;
        }
        const triggerBtn = this.querySelector('.date-picker-trigger');
        const popover = this.querySelector('.date-range-popover');
        if (!triggerBtn || !popover || typeof window === 'undefined') return;

        const rect = triggerBtn.getBoundingClientRect();
        const topPx = Math.round(rect.bottom + 6);
        popover.style.top = `${topPx}px`;

        if (window.innerWidth <= 640) {
            popover.style.left = '12px';
            popover.style.right = '12px';
        } else {
            const popWidth = Math.min(412, Math.max(240, window.innerWidth - 24));
            const maxRight = Math.max(8, window.innerWidth - popWidth - 8);
            const rightPx = Math.min(maxRight, Math.max(8, Math.round(window.innerWidth - rect.right)));
            popover.style.left = 'auto';
            popover.style.right = `${rightPx}px`;
        }
    }

    closeDropdown() {
        const popover = this.querySelector('.date-range-popover');
        if (popover && typeof popover.hidePopover === 'function' && popover.matches(':popover-open')) {
            popover.hidePopover();
        }
    }

    _emitRange(startStr, endStr) {
        let s = startStr;
        let e = endStr;
        if (s && e && s > e) {
            [s, e] = [e, s];
        }

        const minAttr = this.getAttribute('min-date');
        const maxAttr = this.getAttribute('max-date');
        if (isPlausibleIsoDate(minAttr)) {
            if (s && s < minAttr) s = minAttr;
            if (e && e < minAttr) e = minAttr;
        }
        if (isPlausibleIsoDate(maxAttr)) {
            if (s && s > maxAttr) s = maxAttr;
            if (e && e > maxAttr) e = maxAttr;
        }

        this._startDate = s;
        this._endDate = e;

        const startInput = this.querySelector('.start-date');
        const endInput = this.querySelector('.end-date');
        if (startInput && s && startInput.value !== s) startInput.value = s;
        if (endInput && e && endInput.value !== e) endInput.value = e;

        if (s) this.setAttribute('start-date', s);
        if (e) this.setAttribute('end-date', e);

        this._updateTriggerDisplay();
        this._syncDropdownState();

        this.dispatchEvent(new CustomEvent('date-change', {
            detail: { startDate: s, endDate: e },
            bubbles: true,
            composed: true
        }));
    }

    applyPreset(preset) {
        const { startDate, endDate } = computeDatePresetRange(preset, {
            dataMinDate: this._dataMinDate,
            dataMaxDate: this._dataMaxDate,
            currentEndDate: this._endDate
        });
        this._emitRange(startDate, endDate);
    }

    _setDraggingClasses(mode) {
        const barEl = this.querySelector('.date-range-bar');
        const startPill = this.querySelector('.date-endpoint-start');
        const endPill = this.querySelector('.date-endpoint-end');
        const startHandle = this.querySelector('.date-range-handle-start');
        const endHandle = this.querySelector('.date-range-handle-end');

        const dragStart = mode === 'start' || mode === 'window';
        const dragEnd = mode === 'end' || mode === 'window';

        if (barEl) barEl.classList.toggle('is-dragging', Boolean(mode));
        if (startPill) startPill.classList.toggle('is-dragging', dragStart);
        if (endPill) endPill.classList.toggle('is-dragging', dragEnd);
        if (startHandle) startHandle.classList.toggle('is-dragging', mode === 'start');
        if (endHandle) endHandle.classList.toggle('is-dragging', mode === 'end');
    }

    _measureTrackAxis(trackEl) {
        const rect = trackEl.getBoundingClientRect();
        const startHandle = this.querySelector('.date-range-handle-start');
        const handleRect = startHandle ? startHandle.getBoundingClientRect() : null;
        const handleWidth = handleRect && handleRect.width > 0 ? handleRect.width : 14;
        const axisStart = rect.left + handleWidth;
        const axisWidth = Math.max(1, rect.width - handleWidth * 2);
        return { axisStart, axisWidth, handleWidth };
    }

    _setupRangeBarListeners() {
        const trackEl = this.querySelector('.date-range-bar-track');
        const sliderStart = this.querySelector('.date-range-slider-start');
        const sliderEnd = this.querySelector('.date-range-slider-end');

        if (trackEl) {
            trackEl.addEventListener('pointerdown', (event) => {
                if (event.button !== 0) return;

                const domain = resolveRangeBarDomain({
                    startDate: this._startDate,
                    endDate: this._endDate,
                    dataMinDate: this._dataMinDate,
                    dataMaxDate: this._dataMaxDate,
                    minDateAttr: this.getAttribute('min-date'),
                    maxDateAttr: this.getAttribute('max-date')
                });
                const effStart = isPlausibleIsoDate(this._startDate) ? this._startDate : domain.minDate;
                const effEnd = isPlausibleIsoDate(this._endDate) ? this._endDate : domain.maxDate;

                const initialStartOffset = clamp(isoDateToDayNumber(effStart) - domain.minDay, 0, domain.totalDays);
                const initialEndOffset = clamp(
                    Math.max(initialStartOffset, isoDateToDayNumber(effEnd) - domain.minDay),
                    0,
                    domain.totalDays
                );

                const { axisStart, axisWidth, handleWidth } = this._measureTrackAxis(trackEl);
                const startX = axisStart + (initialStartOffset / domain.totalDays) * axisWidth;
                const endX = axisStart + (initialEndOffset / domain.totalDays) * axisWidth;
                const clientX = event.clientX;
                const hitMargin = 10;

                const hitStartEl = event.target && typeof event.target.closest === 'function'
                    ? event.target.closest('.date-range-handle-start')
                    : null;
                const hitEndEl = event.target && typeof event.target.closest === 'function'
                    ? event.target.closest('.date-range-handle-end')
                    : null;

                let mode;
                let grabOffsetPx = 0;
                let draftStartOffset = initialStartOffset;
                let draftEndOffset = initialEndOffset;

                const inStartZone = clientX >= startX - handleWidth - hitMargin && clientX <= startX + 4;
                const inEndZone = clientX >= endX - 4 && clientX <= endX + handleWidth + hitMargin;

                if (hitStartEl) {
                    mode = 'start';
                    grabOffsetPx = clientX - startX;
                } else if (hitEndEl) {
                    mode = 'end';
                    grabOffsetPx = clientX - endX;
                } else if (inStartZone && (!inEndZone || Math.abs(clientX - (startX - handleWidth / 2)) <= Math.abs(clientX - (endX + handleWidth / 2)))) {
                    mode = 'start';
                    grabOffsetPx = clientX - startX;
                } else if (inEndZone) {
                    mode = 'end';
                    grabOffsetPx = clientX - endX;
                } else if (clientX > startX + 4 && clientX < endX - 4) {
                    mode = 'window';
                } else if (clientX <= startX) {
                    mode = 'start';
                    grabOffsetPx = 0;
                    const ratio = clamp((clientX - axisStart) / axisWidth, 0, 1);
                    draftStartOffset = clamp(Math.round(ratio * domain.totalDays), 0, initialEndOffset);
                } else {
                    mode = 'end';
                    grabOffsetPx = 0;
                    const ratio = clamp((clientX - axisStart) / axisWidth, 0, 1);
                    draftEndOffset = clamp(Math.round(ratio * domain.totalDays), initialStartOffset, domain.totalDays);
                }

                this._dragState = {
                    pointerId: event.pointerId,
                    mode,
                    domain,
                    downClientX: clientX,
                    grabOffsetPx,
                    initialStartOffset,
                    initialEndOffset,
                    draftStartOffset,
                    draftEndOffset,
                    hasMoved: false,
                    committed: false
                };

                if (typeof trackEl.setPointerCapture === 'function') {
                    try {
                        trackEl.setPointerCapture(event.pointerId);
                    } catch {
                        // Synthetic pointer events in tests may not have an active browser pointerId
                    }
                }

                this._setDraggingClasses(mode);
                const draftStart = dayNumberToIsoDate(domain.minDay + draftStartOffset);
                const draftEnd = dayNumberToIsoDate(domain.minDay + draftEndOffset);
                this._syncRangeBarVisuals(draftStart, draftEnd, domain);
                this._updateTriggerDisplay(draftStart, draftEnd);
            });

            trackEl.addEventListener('pointermove', (event) => {
                const state = this._dragState;
                if (!state || state.pointerId !== event.pointerId) return;

                const { axisStart, axisWidth } = this._measureTrackAxis(trackEl);
                const { domain } = state;
                const dx = event.clientX - state.downClientX;
                if (Math.abs(dx) >= 4) {
                    state.hasMoved = true;
                }

                if (state.mode === 'start') {
                    const targetX = event.clientX - state.grabOffsetPx;
                    const ratio = clamp((targetX - axisStart) / axisWidth, 0, 1);
                    state.draftStartOffset = clamp(
                        Math.round(ratio * domain.totalDays),
                        0,
                        state.draftEndOffset
                    );
                } else if (state.mode === 'end') {
                    const targetX = event.clientX - state.grabOffsetPx;
                    const ratio = clamp((targetX - axisStart) / axisWidth, 0, 1);
                    state.draftEndOffset = clamp(
                        Math.round(ratio * domain.totalDays),
                        state.draftStartOffset,
                        domain.totalDays
                    );
                } else if (state.mode === 'window' && state.hasMoved) {
                    const rawDelta = Math.round((dx / axisWidth) * domain.totalDays);
                    const clampedDelta = clamp(
                        rawDelta,
                        -state.initialStartOffset,
                        domain.totalDays - state.initialEndOffset
                    );
                    state.draftStartOffset = state.initialStartOffset + clampedDelta;
                    state.draftEndOffset = state.initialEndOffset + clampedDelta;
                }

                const draftStart = dayNumberToIsoDate(domain.minDay + state.draftStartOffset);
                const draftEnd = dayNumberToIsoDate(domain.minDay + state.draftEndOffset);
                this._syncRangeBarVisuals(draftStart, draftEnd, domain);
                this._updateTriggerDisplay(draftStart, draftEnd);
            });

            const finishDrag = (event, { cancelled = false } = {}) => {
                const state = this._dragState;
                if (!state || (event && state.pointerId !== event.pointerId)) return;

                this._dragState = null;
                this._setDraggingClasses(null);

                if (cancelled) {
                    this._updateTriggerDisplay();
                    this._syncDropdownState();
                    return;
                }

                const { domain } = state;
                let finalStartOffset = state.draftStartOffset;
                let finalEndOffset = state.draftEndOffset;

                // Single-pointer click (< 4px movement) inside the middle selection snaps the nearest handle
                if (state.mode === 'window' && !state.hasMoved && event) {
                    const { axisStart, axisWidth } = this._measureTrackAxis(trackEl);
                    const clickRatio = clamp((event.clientX - axisStart) / axisWidth, 0, 1);
                    const clickOffset = clamp(Math.round(clickRatio * domain.totalDays), 0, domain.totalDays);
                    if (Math.abs(clickOffset - finalStartOffset) <= Math.abs(clickOffset - finalEndOffset)) {
                        finalStartOffset = Math.min(clickOffset, finalEndOffset);
                    } else {
                        finalEndOffset = Math.max(clickOffset, finalStartOffset);
                    }
                }

                const nextStart = dayNumberToIsoDate(domain.minDay + finalStartOffset);
                const nextEnd = dayNumberToIsoDate(domain.minDay + finalEndOffset);

                if (nextStart !== this._startDate || nextEnd !== this._endDate) {
                    this._emitRange(nextStart, nextEnd);
                } else {
                    this._updateTriggerDisplay();
                    this._syncDropdownState();
                }
            };

            trackEl.addEventListener('pointerup', (event) => finishDrag(event, { cancelled: false }));
            trackEl.addEventListener('pointercancel', (event) => finishDrag(event, { cancelled: true }));
            trackEl.addEventListener('lostpointercapture', (event) => {
                if (this._dragState && this._dragState.pointerId === event.pointerId) {
                    finishDrag(event, { cancelled: true });
                }
            });
        }

        const handleSliderInput = (which, commit) => {
            if (!sliderStart || !sliderEnd) return;
            const domain = this._resolveCurrentBarDomain();
            let startOffset = clamp(Number(sliderStart.value) || 0, 0, domain.totalDays);
            let endOffset = clamp(Number(sliderEnd.value) || 0, 0, domain.totalDays);

            if (which === 'start' && startOffset > endOffset) {
                startOffset = endOffset;
                sliderStart.value = String(startOffset);
            } else if (which === 'end' && endOffset < startOffset) {
                endOffset = startOffset;
                sliderEnd.value = String(endOffset);
            }

            const nextStart = dayNumberToIsoDate(domain.minDay + startOffset);
            const nextEnd = dayNumberToIsoDate(domain.minDay + endOffset);

            if (commit) {
                this._emitRange(nextStart, nextEnd);
            } else {
                this._syncRangeBarVisuals(nextStart, nextEnd, domain);
                this._updateTriggerDisplay(nextStart, nextEnd);
            }
        };

        if (sliderStart) {
            sliderStart.addEventListener('input', () => handleSliderInput('start', false));
            sliderStart.addEventListener('change', () => handleSliderInput('start', true));
            sliderStart.addEventListener('keydown', (e) => {
                if (e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
                    e.preventDefault();
                    const delta = e.key === 'ArrowLeft' ? -7 : 7;
                    sliderStart.value = String(Number(sliderStart.value) + delta);
                    handleSliderInput('start', true);
                }
            });
        }

        if (sliderEnd) {
            sliderEnd.addEventListener('input', () => handleSliderInput('end', false));
            sliderEnd.addEventListener('change', () => handleSliderInput('end', true));
            sliderEnd.addEventListener('keydown', (e) => {
                if (e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
                    e.preventDefault();
                    const delta = e.key === 'ArrowLeft' ? -7 : 7;
                    sliderEnd.value = String(Number(sliderEnd.value) + delta);
                    handleSliderInput('end', true);
                }
            });
        }
    }

    setupEventListeners() {
        const popover = this.querySelector('.date-range-popover');
        const startInput = this.querySelector('.start-date');
        const endInput = this.querySelector('.end-date');
        const specificInput = this.querySelector('.specific-date');
        const prevBtn = this.querySelector('.date-step-prev');
        const nextBtn = this.querySelector('.date-step-next');
        const advancedDetails = this.querySelector('.date-advanced-section');

        if (popover) {
            popover.addEventListener('beforetoggle', (e) => {
                if (e.newState === 'open') {
                    if (startInput) startInput.value = this._startDate || '';
                    if (endInput) endInput.value = this._endDate || '';
                    this._syncDropdownState();
                    if (
                        advancedDetails &&
                        this._selectedPreset === 'custom' &&
                        this._startDate &&
                        this._startDate === this._endDate
                    ) {
                        advancedDetails.open = true;
                    }
                    this._positionFallbackIfNeeded();
                }
            });
        }

        this.querySelectorAll('.date-preset-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                this.applyPreset(btn.dataset.preset);
                this.closeDropdown();
            });
        });

        this._setupRangeBarListeners();

        if (specificInput) {
            specificInput.addEventListener('change', () => {
                const d = specificInput.value;
                if (!isPlausibleIsoDate(d)) return;
                this._emitRange(d, d);
            });
        }

        if (prevBtn) {
            prevBtn.addEventListener('click', () => this.stepSpecificDate(-1));
        }
        if (nextBtn) {
            nextBtn.addEventListener('click', () => this.stepSpecificDate(1));
        }

        if (startInput && endInput) {
            startInput.addEventListener('change', () => {
                const s = startInput.value;
                if (!isPlausibleIsoDate(s)) return;
                let e = isPlausibleIsoDate(endInput.value) ? endInput.value : (this._endDate || s);
                if (s > e) {
                    e = s;
                    endInput.value = e;
                }
                this._emitRange(s, e);
            });

            endInput.addEventListener('change', () => {
                const e = endInput.value;
                if (!isPlausibleIsoDate(e)) return;
                let s = isPlausibleIsoDate(startInput.value) ? startInput.value : (this._startDate || e);
                if (e < s) {
                    s = e;
                    startInput.value = s;
                }
                this._emitRange(s, e);
            });
        }
    }
}

if (typeof customElements !== 'undefined' && !customElements.get('date-range-picker')) {
    customElements.define('date-range-picker', DateRangePicker);
}
