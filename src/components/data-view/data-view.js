export class DataView extends HTMLElement {
    constructor() {
        super();
        this._startDate = null;
        this._endDate = null;
        this._refreshSeq = 0;
        this._suppressAttrRefresh = false;
        this.observer = null;
        this.handleChartHover = this.handleChartHover.bind(this);
    }

    static get observedAttributes() {
        return ['start-date', 'end-date'];
    }

    attributeChangedCallback(name, oldValue, newValue) {
        if (oldValue !== newValue) {
            if (name === 'start-date') this._startDate = newValue;
            if (name === 'end-date') this._endDate = newValue;

            if (this.isConnected && !this._suppressAttrRefresh) {
                this.updateChildren();
                this.onDateRangeChanged();
            }
        }
    }

    /**
     * Updates both `start-date` and `end-date` atomically so views refresh once
     * instead of firing an intermediate query with half-updated bounds.
     */
    setDateRange(startVal, endVal) {
        const changed = startVal !== this._startDate || endVal !== this._endDate;
        this._startDate = startVal;
        this._endDate = endVal;
        this._suppressAttrRefresh = true;
        try {
            if (startVal !== null && startVal !== undefined) {
                this.setAttribute('start-date', startVal);
            }
            if (endVal !== null && endVal !== undefined) {
                this.setAttribute('end-date', endVal);
            }
        } finally {
            this._suppressAttrRefresh = false;
        }
        if (changed && this.isConnected) {
            this.updateChildren();
            this.onDateRangeChanged();
        }
    }

    get startDate() { return this._startDate; }
    set startDate(val) {
        this._startDate = val;
        this.setAttribute('start-date', val);
        this.updateChildren();
    }

    get endDate() { return this._endDate; }
    set endDate(val) {
        this._endDate = val;
        this.setAttribute('end-date', val);
        this.updateChildren();
    }

    connectedCallback() {
        // Setup MutationObserver to handle dynamic children
        this.observer = new MutationObserver((mutations) => {
            let needsUpdate = false;
            for (const mutation of mutations) {
                if (mutation.addedNodes.length > 0) {
                    needsUpdate = true;
                    // Check if new node is date-picker and attach listener
                    mutation.addedNodes.forEach(node => {
                        if (node.tagName === 'DATE-RANGE-PICKER') {
                            this.setupDatePicker(node);
                        }
                    });
                }
            }
            if (needsUpdate) this.updateChildren();
        });

        this.observer.observe(this, { childList: true, subtree: true });

        // Initial setup
        const picker = this.querySelector('date-range-picker');
        if (picker) {
            this.setupDatePicker(picker);
            // If picker has values, inherit them?
            // Or if we have values, push to picker?
            // "picker should control the data-view" -> Picker is source of truth if present.
            if (picker.startDate) this._startDate = picker.startDate;
            if (picker.endDate) this._endDate = picker.endDate;
        }

        // Listen for bubbling events just in case (though we attach directly too)
        this.addEventListener('date-change', this.handleDateChange.bind(this));

        // Listen for chart hover events
        this.addEventListener('chart-hover', this.handleChartHover);
    }

    disconnectedCallback() {
        if (this.observer) this.observer.disconnect();
        if (this._hoverRafId) {
            cancelAnimationFrame(this._hoverRafId);
            this._hoverRafId = null;
        }
    }

    setupDatePicker(picker) {
        // We rely on event bubbling mostly, but can explicit attach if needed
        // date-range-picker emits 'date-change' which bubbles.
    }

    handleDateChange(e) {
        const target = e.target;
        if (target.tagName === 'DATE-RANGE-PICKER') {
            this.setDateRange(target.startDate, target.endDate);
        }
    }

    updateChildren() {
        if (!this._startDate || !this._endDate) return;

        const charts = this.querySelectorAll('chart-card');
        charts.forEach(chart => {
            // Check if chart needs update
            if (chart.startDate !== this._startDate || chart.endDate !== this._endDate) {
                chart.startDate = this._startDate;
                chart.endDate = this._endDate;

                // If chart has a method to re-render or similar, call it.
                // Currently chart-card doesn't auto-refresh, but we set the props.
                // We might need to dispatch an event to the chart or call a method if the chart supports it.
                // For now, adhering to "inherit" requirement.
            }
        });
    }

    /**
     * Updates the theme for the view and its children.
     * Propagates theme update to any child component that supports it.
     * @param {string} theme - 'dark' or 'light'
     */
    updateTheme(theme) {
        // Find all elements that might need theme update
        this.querySelectorAll('*').forEach(el => {
            if (typeof el.updateTheme === 'function') {
                el.updateTheme(theme);
            }
        });

        // Also call onThemeChanged hook if implemented by subclass
        if (typeof this.onThemeChanged === 'function') {
            this.onThemeChanged(theme);
        }
    }

    /**
     * Hook for subclasses to respond to date changes.
     * Default implementation calls refresh().
     */
    onDateRangeChanged() {
        this.refresh();
    }

    /**
     * Refreshes the view data.
     * Handles loading state and error handling.
     */
    async refresh() {
        const seq = ++this._refreshSeq;
        await this.showLoading();
        if (seq !== this._refreshSeq || !this.isConnected) return;
        try {
            await this.loadData();
        } catch (error) {
            console.error('DataView: Error refreshing data', error);
        } finally {
            if (seq === this._refreshSeq) {
                this.hideLoading();
            }
        }
    }

    /**
     * Abstract method to load data.
     * Should be overridden by subclasses.
     */
    async loadData() {
        // To be overridden
    }

    handleChartHover(e) {
        this._pendingHover = {
            timestamp: e.detail.timestamp,
            sourceChart: e.target
        };
        if (this._hoverRafId) return;

        this._hoverRafId = requestAnimationFrame(() => {
            this._hoverRafId = null;
            const pending = this._pendingHover;
            if (!pending || !this.isConnected) return;

            const charts = this.querySelectorAll('chart-card');
            charts.forEach(chart => {
                if (chart !== pending.sourceChart) {
                    if (typeof chart.setHighlightTimestamp === 'function') {
                        chart.setHighlightTimestamp(pending.timestamp);
                    }
                }
            });
        });
    }

    async showLoading() {
        const loadingOverlay = this.querySelector('.loading-overlay');
        if (loadingOverlay) {
            loadingOverlay.classList.remove('hidden');
            // Yield to UI to allow paint ensures the loading spinner appears before heavy JS runs
            await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
        }
    }

    hideLoading() {
        const loadingOverlay = this.querySelector('.loading-overlay');
        if (loadingOverlay) {
            loadingOverlay.classList.add('hidden');
        }
    }
}

customElements.define('data-view', DataView);
