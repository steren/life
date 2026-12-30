import { formatLocalDate, parseLocalDate, shiftLocalDays } from '../../utils/day-range.js';

export class DateRangePicker extends HTMLElement {
    constructor() {
        super();
        this._startDate = null;
        this._endDate = null;
        this._dataMinDate = null;
        this._dataMaxDate = null;
    }

    connectedCallback() {
        this.render();
        this.setupEventListeners();
    }

    static get observedAttributes() {
        return ['start-date', 'end-date', 'min-date', 'max-date'];
    }

    attributeChangedCallback(name, oldValue, newValue) {
        if (oldValue === newValue) return;

        if (name === 'start-date') {
            this._startDate = newValue;
            const input = this.querySelector('.start-date');
            if (input) input.value = newValue;
        } else if (name === 'end-date') {
            this._endDate = newValue;
            const input = this.querySelector('.end-date');
            if (input) input.value = newValue;
        } else if (name === 'min-date') {
            this.querySelectorAll('input[type="date"]').forEach(input => { input.min = newValue; });
        } else if (name === 'max-date') {
            this.querySelectorAll('input[type="date"]').forEach(input => { input.max = newValue; });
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
     * so quick range presets ('30D', '1Y', '5Y', 'All') anchor to actual life data.
     */
    setDataBounds(minDate, maxDate) {
        this._dataMinDate = minDate || null;
        this._dataMaxDate = maxDate || null;
    }

    render() {
        if (this.querySelector('.date-controls-wrapper')) return;

        this.innerHTML = `
            <div class="date-controls-wrapper">
                <div class="date-presets" role="group" aria-label="Quick date ranges">
                    <button type="button" class="date-preset-btn" data-preset="30d" title="Last 30 days">30D</button>
                    <button type="button" class="date-preset-btn" data-preset="1y" title="Last 1 year">1Y</button>
                    <button type="button" class="date-preset-btn" data-preset="5y" title="Last 5 years">5Y</button>
                    <button type="button" class="date-preset-btn" data-preset="all" title="All data">All</button>
                </div>
                <label class="date-input-label">
                    <span class="date-label-text">Start:</span>
                    <input type="date" class="start-date date-input" aria-label="Start date">
                </label>
                <span class="date-range-sep" aria-hidden="true">–</span>
                <label class="date-input-label">
                    <span class="date-label-text">End:</span>
                    <input type="date" class="end-date date-input" aria-label="End date">
                </label>
            </div>
        `;

        if (this.hasAttribute('start-date')) {
            const input = this.querySelector('.start-date');
            if (input) input.value = this.getAttribute('start-date');
        }
        if (this.hasAttribute('end-date')) {
            const input = this.querySelector('.end-date');
            if (input) input.value = this.getAttribute('end-date');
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

    _emitRange(startStr, endStr) {
        let s = startStr;
        let e = endStr;
        // Guard against inverted date ranges (Start > End) by swapping cleanly
        if (s && e && s > e) {
            [s, e] = [e, s];
        }

        this._startDate = s;
        this._endDate = e;

        const startInput = this.querySelector('.start-date');
        const endInput = this.querySelector('.end-date');
        if (startInput && s) startInput.value = s;
        if (endInput && e) endInput.value = e;

        if (s) this.setAttribute('start-date', s);
        if (e) this.setAttribute('end-date', e);

        this.dispatchEvent(new CustomEvent('date-change', {
            detail: { startDate: s, endDate: e },
            bubbles: true,
            composed: true
        }));
    }

    applyPreset(preset) {
        const anchorEnd = this._dataMaxDate || this._endDate || formatLocalDate(new Date());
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
            if (this._dataMinDate) {
                startStr = this._dataMinDate;
            } else {
                const d = new Date(endObj.getFullYear() - 20, endObj.getMonth(), endObj.getDate());
                startStr = formatLocalDate(d);
            }
        }

        this._emitRange(startStr, anchorEnd);
    }

    setupEventListeners() {
        const startInput = this.querySelector('.start-date');
        const endInput = this.querySelector('.end-date');
        if (!startInput || !endInput) return;

        const handleChange = () => {
            this._emitRange(startInput.value, endInput.value);
        };

        startInput.addEventListener('change', handleChange);
        endInput.addEventListener('change', handleChange);

        this.querySelectorAll('.date-preset-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                this.applyPreset(btn.dataset.preset);
            });
        });
    }
}

customElements.define('date-range-picker', DateRangePicker);
