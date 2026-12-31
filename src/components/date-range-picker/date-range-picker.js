import { formatLocalDate, parseLocalDate, shiftLocalDays } from '../../utils/day-range.js';

export const DATE_PRESETS = ['30d', '1y', '5y', 'all'];

const PRESET_LABELS = [
    { key: '30d', label: 'Last 30 days' },
    { key: '1y', label: 'Last year' },
    { key: '5y', label: 'Last 5 years' },
    { key: 'all', label: 'All time' }
];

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
        this._popoverId = null;
    }

    connectedCallback() {
        if (!this._popoverId) {
            const base = this.id || `date-range-picker-${nextPickerInstanceId++}`;
            this._popoverId = `${base}-popover`;
        }
        this.render();
        this.setupEventListeners();
        this._updateTriggerDisplay();
        this._syncDropdownState();
    }

    disconnectedCallback() {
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
        } else if (name === 'max-date') {
            this.querySelectorAll('input[type="date"]').forEach(input => { input.max = newValue || ''; });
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
     * so quick range presets ('30d', '1y', '5y', 'all') anchor to actual life data.
     */
    setDataBounds(minDate, maxDate) {
        this._dataMinDate = minDate || null;
        this._dataMaxDate = maxDate || null;
        this._syncDropdownState();
    }

    render() {
        if (this.querySelector('.date-picker-trigger')) return;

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
                    <div class="date-custom-heading">Custom</div>
                    <div class="date-custom-fields">
                        <label class="date-custom-field">
                            <span>Start</span>
                            <input type="date" class="start-date date-input" aria-label="Start date">
                        </label>
                        <label class="date-custom-field">
                            <span>End</span>
                            <input type="date" class="end-date date-input" aria-label="End date">
                        </label>
                    </div>
                </div>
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

    _updateTriggerDisplay() {
        const textEl = this.querySelector('.date-trigger-text');
        const triggerBtn = this.querySelector('.date-picker-trigger');
        if (!textEl) return;

        const s = this._startDate || '';
        const e = this._endDate || '';
        const label = s && e ? `${s} – ${e}` : (s || e || 'Select dates');
        textEl.textContent = label;
        if (triggerBtn) {
            triggerBtn.setAttribute('aria-label', `Date range: ${label}`);
            triggerBtn.title = `Date range: ${label}`;
        }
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
    }

    _positionFallbackIfNeeded() {
        if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('anchor-name: none')) {
            return;
        }
        const triggerBtn = this.querySelector('.date-picker-trigger');
        const popover = this.querySelector('.date-range-popover');
        if (!triggerBtn || !popover || typeof window === 'undefined') return;

        const rect = triggerBtn.getBoundingClientRect();
        const rightPx = Math.max(8, Math.round(window.innerWidth - rect.right));
        const topPx = Math.round(rect.bottom + 6);
        popover.style.top = `${topPx}px`;
        popover.style.right = `${rightPx}px`;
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

    setupEventListeners() {
        const popover = this.querySelector('.date-range-popover');
        const startInput = this.querySelector('.start-date');
        const endInput = this.querySelector('.end-date');

        if (popover) {
            popover.addEventListener('beforetoggle', (e) => {
                if (e.newState === 'open') {
                    if (startInput) startInput.value = this._startDate || '';
                    if (endInput) endInput.value = this._endDate || '';
                    this._syncDropdownState();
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

        const isPlausibleIsoDate = (val) => /^(19|20|21)\d{2}-\d{2}-\d{2}$/.test(val);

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
