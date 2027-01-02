import * as dataRepository from '../../services/data-repository.js';
import { escapeHtml } from '../../utils/html.js';
import { buildSearchSnippet, highlightSearchHtml } from '../../utils/search.js';

const SEARCH_CATEGORIES = [
    { id: 'all', label: 'All' },
    { id: 'places', label: 'Places' },
    { id: 'calendar', label: 'Calendar' },
    { id: 'finance', label: 'Finance' },
    { id: 'health', label: 'Health & Dives' },
    { id: 'nutrition', label: 'Food' },
    { id: 'music', label: 'Music' },
    { id: 'social', label: 'Posts' },
    { id: 'notes', label: 'Notes' }
];

const DEBOUNCE_MS = 100;

export class GlobalSearch extends HTMLElement {
    constructor() {
        super();
        this.activeCategory = 'all';
        this.scope = 'all'; // 'all' | 'range'
        this.startDate = null;
        this.endDate = null;
        this.query = '';
        this.results = [];
        this.countsByCategory = {};
        this.activeIndex = 0;
        this._debounceTimer = null;
    }

    connectedCallback() {
        this.renderShell();
        this.bindEvents();
    }

    disconnectedCallback() {
        if (this._debounceTimer) {
            clearTimeout(this._debounceTimer);
            this._debounceTimer = null;
        }
    }

    get isOpen() {
        const dialog = this.querySelector('#global-search-dialog');
        return Boolean(dialog && dialog.open);
    }

    open({ startDate = null, endDate = null, initialQuery = null, scope = null } = {}) {
        this.startDate = startDate;
        this.endDate = endDate;
        if (scope === 'all' || scope === 'range') {
            this.scope = scope;
        }

        const dialog = this.querySelector('#global-search-dialog');
        const input = this.querySelector('#global-search-input');
        if (!dialog || !input) return;

        if (typeof initialQuery === 'string') {
            this.query = initialQuery;
            input.value = initialQuery;
        }

        this.updateScopeButton();
        this.runSearch();

        if (!dialog.open) {
            if (typeof dialog.showModal === 'function') {
                dialog.showModal();
            } else {
                dialog.setAttribute('open', '');
            }
        }

        requestAnimationFrame(() => {
            input.focus();
            input.select();
        });
    }

    close() {
        const dialog = this.querySelector('#global-search-dialog');
        if (!dialog || !dialog.open) return;
        if (typeof dialog.close === 'function') {
            dialog.close();
        } else {
            dialog.removeAttribute('open');
        }
    }

    renderShell() {
        this.innerHTML = `
            <dialog id="global-search-dialog" class="search-dialog" aria-label="Search archive" closedby="any">
                <div class="search-dialog-panel">
                    <search class="search-dialog-header">
                        <span class="icon icon-search search-dialog-lead-icon" aria-hidden="true"></span>
                        <input type="search"
                            id="global-search-input"
                            class="search-dialog-input"
                            placeholder="Search places, events, transactions, orders, dives, food, music, posts, notes…"
                            aria-label="Search archive"
                            autocomplete="off"
                            spellcheck="false">
                        <button type="button"
                            id="global-search-scope-btn"
                            class="search-scope-chip"
                            title="Toggle between searching all history and the active header date range">
                            All time
                        </button>
                        <button type="button"
                            id="global-search-close-btn"
                            class="search-close-chip"
                            aria-label="Close search">
                            Esc
                        </button>
                    </search>
                    <div id="global-search-categories" class="search-category-bar" role="group" aria-label="Filter results by category"></div>
                    <div id="global-search-results" class="search-results-list" role="listbox" aria-label="Search results"></div>
                </div>
            </dialog>
        `;
        this.renderCategories();
        this.renderEmptyQueryHint();
    }

    bindEvents() {
        const dialog = this.querySelector('#global-search-dialog');
        const input = this.querySelector('#global-search-input');
        const scopeBtn = this.querySelector('#global-search-scope-btn');
        const closeBtn = this.querySelector('#global-search-close-btn');
        const catBar = this.querySelector('#global-search-categories');
        const resultsEl = this.querySelector('#global-search-results');

        // Progressive-enhancement light-dismiss fallback where `<dialog closedby="any">` is unsupported
        if (typeof HTMLDialogElement === 'undefined' || !('closedBy' in HTMLDialogElement.prototype)) {
            const isOutsideDialog = (e) => {
                const r = dialog.getBoundingClientRect();
                return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
            };
            let pressedOutside = false;
            dialog.addEventListener('pointerdown', (e) => {
                pressedOutside = isOutsideDialog(e);
            });
            dialog.addEventListener('pointerup', (e) => {
                if (pressedOutside && isOutsideDialog(e)) {
                    this.close();
                }
                pressedOutside = false;
            });
        }

        closeBtn.addEventListener('click', () => this.close());

        scopeBtn.addEventListener('click', () => {
            this.scope = this.scope === 'all' ? 'range' : 'all';
            this.updateScopeButton();
            this.runSearch();
            input.focus();
        });

        input.addEventListener('input', () => {
            this.query = input.value;
            if (this._debounceTimer) clearTimeout(this._debounceTimer);
            this._debounceTimer = setTimeout(() => {
                this._debounceTimer = null;
                this.runSearch();
            }, DEBOUNCE_MS);
        });

        dialog.addEventListener('keydown', (e) => {
            if (e.key === 'ArrowDown') {
                if (this.results.length === 0) return;
                e.preventDefault();
                this.setActiveIndex((this.activeIndex + 1) % this.results.length);
            } else if (e.key === 'ArrowUp') {
                if (this.results.length === 0) return;
                e.preventDefault();
                this.setActiveIndex((this.activeIndex - 1 + this.results.length) % this.results.length);
            } else if (e.key === 'Enter') {
                if (e.isComposing || e.keyCode === 229) return;
                if (e.target === scopeBtn || e.target === closeBtn || e.target.closest('.search-cat-chip')) {
                    return;
                }
                if (this.results.length > 0 && this.results[this.activeIndex]) {
                    e.preventDefault();
                    const item = this.results[this.activeIndex];
                    this.activateResult(item, item.targetView || 'timeline');
                }
            }
        });

        catBar.addEventListener('click', (e) => {
            const chip = e.target.closest('[data-category]');
            if (!chip) return;
            this.activeCategory = chip.dataset.category;
            this.activeIndex = 0;
            this.runSearch();
            input.focus();
        });

        resultsEl.addEventListener('click', (e) => {
            const switchScopeBtn = e.target.closest('[data-action="search-all-time"]');
            if (switchScopeBtn) {
                this.scope = 'all';
                this.updateScopeButton();
                this.runSearch();
                input.focus();
                return;
            }

            const actionBtn = e.target.closest('[data-result-action]');
            const rowEl = e.target.closest('[data-result-index]');
            if (!rowEl) return;

            const idx = Number(rowEl.dataset.resultIndex);
            const item = this.results[idx];
            if (!item) return;

            const action = actionBtn ? actionBtn.dataset.resultAction : (item.targetView || 'timeline');
            this.activateResult(item, action);
        });
    }

    updateScopeButton() {
        const scopeBtn = this.querySelector('#global-search-scope-btn');
        if (!scopeBtn) return;
        const isRange = this.scope === 'range' && this.startDate && this.endDate;
        const rangeLabel = this.startDate === this.endDate
            ? this.startDate
            : `${this.startDate} – ${this.endDate}`;
        scopeBtn.textContent = isRange ? rangeLabel : 'All time';
        scopeBtn.classList.toggle('is-active', Boolean(isRange));
    }

    setActiveIndex(nextIdx) {
        this.activeIndex = nextIdx;
        const resultsEl = this.querySelector('#global-search-results');
        if (!resultsEl) return;

        resultsEl.querySelectorAll('.search-result-item').forEach((el, idx) => {
            const active = idx === nextIdx;
            el.classList.toggle('is-active', active);
            el.setAttribute('aria-selected', active ? 'true' : 'false');
            if (active && typeof el.scrollIntoView === 'function') {
                el.scrollIntoView({ block: 'nearest' });
            }
        });
    }

    runSearch() {
        const trimmed = String(this.query || '').trim();
        if (!trimmed) {
            this.results = [];
            this.countsByCategory = {};
            this.activeIndex = 0;
            this.renderCategories();
            this.renderEmptyQueryHint();
            return;
        }

        const useRange = this.scope === 'range' && this.startDate && this.endDate;
        const response = dataRepository.searchArchive(trimmed, {
            category: this.activeCategory,
            startDate: useRange ? this.startDate : null,
            endDate: useRange ? this.endDate : null,
            limit: 80
        });

        this.results = response.results;
        this.countsByCategory = response.countsByCategory;
        this.activeIndex = 0;
        this.renderCategories();
        this.renderResults(response);
    }

    renderCategories() {
        const catBar = this.querySelector('#global-search-categories');
        if (!catBar) return;

        const hasQuery = Boolean(String(this.query || '').trim());
        catBar.innerHTML = SEARCH_CATEGORIES.map(cat => {
            const count = hasQuery ? (this.countsByCategory[cat.id] || 0) : null;
            const isActive = this.activeCategory === cat.id;
            const isEmpty = hasQuery && count === 0 && !isActive && cat.id !== 'all';
            const countBadge = count !== null ? ` <span class="search-cat-count">${count}</span>` : '';
            return `
                <button type="button"
                    class="search-cat-chip${isActive ? ' is-active' : ''}${isEmpty ? ' is-empty' : ''}"
                    data-category="${escapeHtml(cat.id)}"
                    aria-pressed="${isActive ? 'true' : 'false'}">
                    ${escapeHtml(cat.label)}${countBadge}
                </button>
            `;
        }).join('');
    }

    renderEmptyQueryHint() {
        const resultsEl = this.querySelector('#global-search-results');
        if (!resultsEl) return;
        resultsEl.innerHTML = `
            <div class="search-empty-state">
                <p class="search-empty-title">Search across your entire life archive</p>
                <p class="search-empty-hint">
                    Find places visited, calendar events, bank transactions, scuba dives, workouts, meals, songs, social posts, and personal notes.
                    Wrap exact phrases in quotes (e.g. <code>"whole foods"</code>).
                </p>
            </div>
        `;
    }

    renderResults({ tokens, totalMatches }) {
        const resultsEl = this.querySelector('#global-search-results');
        if (!resultsEl) return;

        if (this.results.length === 0) {
            const inRangeOnly = this.scope === 'range' && this.startDate && this.endDate;
            resultsEl.innerHTML = `
                <div class="search-empty-state">
                    <p class="search-empty-title">No matching records found</p>
                    <p class="search-empty-hint">
                        ${inRangeOnly
                            ? (this.startDate === this.endDate
                                ? `No matches on ${escapeHtml(this.startDate)}.`
                                : `No matches between ${escapeHtml(this.startDate)} and ${escapeHtml(this.endDate)}.`)
                            : 'Try broader keywords or switch category filters above.'}
                    </p>
                    ${inRangeOnly
                        ? '<button type="button" class="secondary-btn" data-action="search-all-time">Search All Time</button>'
                        : ''}
                </div>
            `;
            return;
        }

        const countHeader = totalMatches > this.results.length
            ? `Showing ${this.results.length} most recent of ${totalMatches.toLocaleString()} matches`
            : `${totalMatches.toLocaleString()} match${totalMatches === 1 ? '' : 'es'}`;

        const itemsHtml = this.results.map((item, idx) => {
            const active = idx === this.activeIndex;
            const titleHtml = highlightSearchHtml(item.title, tokens);
            const subtitleHtml = item.subtitle ? highlightSearchHtml(item.subtitle, tokens) : '';
            const noteSnippet = item.note ? buildSearchSnippet(item.note, tokens, 100) : '';
            const noteHtml = noteSnippet ? highlightSearchHtml(noteSnippet, tokens) : '';
            const hasCoords = item.lat !== null && item.lat !== undefined && item.lng !== null && item.lng !== undefined;

            const actions = [];
            if (item.targetView === 'finance') {
                actions.push(`<button type="button" class="search-action-pill is-primary" data-result-action="finance">Finance</button>`);
                if (item.date) {
                    actions.push(`<button type="button" class="search-action-pill" data-result-action="timeline">Timeline</button>`);
                }
            } else if (item.targetView === 'finance/orders') {
                actions.push(`<button type="button" class="search-action-pill is-primary" data-result-action="finance/orders">Orders</button>`);
                if (item.date) {
                    actions.push(`<button type="button" class="search-action-pill" data-result-action="timeline">Timeline</button>`);
                }
            } else if (item.targetView && item.targetView !== 'timeline') {
                const label = item.targetView.startsWith('health') ? 'Health' : 'Energy';
                actions.push(`<button type="button" class="search-action-pill is-primary" data-result-action="${escapeHtml(item.targetView)}">${label}</button>`);
                if (item.date) {
                    actions.push(`<button type="button" class="search-action-pill" data-result-action="timeline">Timeline</button>`);
                }
            } else {
                actions.push(`<button type="button" class="search-action-pill is-primary" data-result-action="timeline">Timeline</button>`);
                if (item.category === 'social') {
                    actions.push(`<button type="button" class="search-action-pill" data-result-action="media/tweets">Tweets</button>`);
                } else if (item.category === 'music') {
                    actions.push(`<button type="button" class="search-action-pill" data-result-action="media/music">Music</button>`);
                }
            }
            if (hasCoords) {
                actions.push(`<button type="button" class="search-action-pill" data-result-action="map">Map</button>`);
            }

            return `
                <div class="search-result-item${active ? ' is-active' : ''}"
                    role="option"
                    aria-selected="${active ? 'true' : 'false'}"
                    data-result-index="${idx}">
                    <span class="search-result-icon icon icon-${escapeHtml(item.icon || 'note')}" aria-hidden="true"></span>
                    <div class="search-result-body">
                        <div class="search-result-top">
                            <span class="search-result-title">${titleHtml}</span>
                            ${item.meta ? `<span class="search-result-meta">${escapeHtml(item.meta)}</span>` : ''}
                        </div>
                        ${(subtitleHtml || noteHtml) ? `
                            <div class="search-result-sub">
                                ${subtitleHtml ? `<span>${subtitleHtml}</span>` : ''}
                                ${subtitleHtml && noteHtml ? ' · ' : ''}
                                ${noteHtml ? `<span class="timeline-inline-note">${noteHtml}</span>` : ''}
                            </div>
                        ` : ''}
                    </div>
                    <div class="search-result-right">
                        ${item.date ? `<span class="search-result-date">${escapeHtml(item.date)}</span>` : ''}
                        <div class="search-result-actions">${actions.join('')}</div>
                    </div>
                </div>
            `;
        }).join('');

        resultsEl.innerHTML = `
            <div class="search-results-summary">${escapeHtml(countHeader)}</div>
            ${itemsHtml}
        `;
    }

    activateResult(item, action) {
        const currentQuery = String(this.query || '').trim();
        this.close();
        this.dispatchEvent(new CustomEvent('search-navigate', {
            detail: {
                item,
                action: action || item.targetView || 'timeline',
                query: currentQuery
            },
            bubbles: true,
            composed: true
        }));
    }
}

customElements.define('global-search', GlobalSearch);
