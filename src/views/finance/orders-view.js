import * as dataRepository from '../../services/data-repository.js';
import { DataView } from '../../components/data-view/data-view.js';
import { ChartColors } from '../../utils/style.js';
import { formatLocalDate } from '../../utils/day-range.js';
import { minorUnitsToMajor } from '../../utils/currency.js';
import { escapeHtml } from '../../utils/html.js';
import { highlightSearchHtml } from '../../utils/search.js';

const ORDERS_PER_PAGE = 50;
const DEFAULT_EUR_USD_RATE = 1.10;
const EUR_USD_STORAGE_KEY = 'life_finance_eur_usd_rate';

const ORDER_CHART_PALETTE = [
    ChartColors.Orange,
    ChartColors.Blue,
    ChartColors.Cyan,
    ChartColors.Magenta
];

const currencyFormatterCache = new Map();

function getCurrencyFormatter(currency) {
    const code = (currency || 'USD').toUpperCase();
    let fmt = currencyFormatterCache.get(code);
    if (!fmt) {
        try {
            fmt = new Intl.NumberFormat('en-US', { style: 'currency', currency: code });
        } catch {
            fmt = null;
        }
        currencyFormatterCache.set(code, fmt);
    }
    return fmt;
}

function readStoredEurUsdRate() {
    try {
        const raw = globalThis.localStorage?.getItem(EUR_USD_STORAGE_KEY);
        if (raw !== null && raw !== undefined && raw !== '') {
            const parsed = Number(raw);
            if (Number.isFinite(parsed) && parsed > 0) {
                return parsed;
            }
        }
    } catch {
        // Ignore storage restrictions
    }
    return DEFAULT_EUR_USD_RATE;
}

export class FinanceOrdersView extends DataView {
    constructor() {
        super();
        this.currentWebsite = '';
        this.currentCategory = '';
        this.searchQuery = '';
        this.page = 1;
        this.eurUsdRate = readStoredEurUsdRate();
        this._websitesCount = 0;
        this._searchDebounceTimer = null;
    }

    connectedCallback() {
        super.connectedCallback();
        this.renderShell();
        this.bindEvents();
        this.populateWebsiteOptions();
        this.populateCategoryOptions();
        this.loadData();
    }

    disconnectedCallback() {
        if (this._searchDebounceTimer) {
            clearTimeout(this._searchDebounceTimer);
            this._searchDebounceTimer = null;
        }
        super.disconnectedCallback();
    }

    onDateRangeChanged() {
        this.page = 1;
        this.loadData();
    }

    setEurUsdRate(rate) {
        const parsed = Number(rate);
        if (!Number.isFinite(parsed) || parsed <= 0 || this.eurUsdRate === parsed) return;
        this.eurUsdRate = parsed;
        if (this.isConnected) {
            this.loadData();
        }
    }

    applyExternalSearch({ query = '', website = '', category = '' } = {}) {
        this.currentWebsite = website ? String(website).trim() : '';
        this.currentCategory = category ? String(category).trim() : '';
        this.searchQuery = String(query || '').trim();
        this.page = 1;

        const siteSelect = this.querySelector('#orders-website-select');
        if (siteSelect) {
            if (this.currentWebsite && Array.from(siteSelect.options).some(o => o.value === this.currentWebsite)) {
                siteSelect.value = this.currentWebsite;
            } else {
                this.currentWebsite = '';
                siteSelect.value = '';
            }
        }

        this.populateCategoryOptions();
        const catSelect = this.querySelector('#orders-category-select');
        if (catSelect && this.currentCategory) {
            if (Array.from(catSelect.options).some(o => o.value === this.currentCategory)) {
                catSelect.value = this.currentCategory;
            } else {
                this.currentCategory = '';
                catSelect.value = '';
            }
        }

        const searchInput = this.querySelector('#orders-search-input');
        if (searchInput) {
            searchInput.value = this.searchQuery;
        }

        this.loadData();
    }

    _toMergedUsdCents(cents, currency) {
        const cur = (currency || 'USD').toUpperCase();
        if (cur === 'EUR') {
            return Math.round(minorUnitsToMajor(cents, 'EUR') * this.eurUsdRate * 100);
        }
        return cents;
    }

    formatCurrency(amount, currency = 'USD') {
        const fmt = getCurrencyFormatter(currency);
        if (fmt) {
            return fmt.format(amount);
        }
        return `${Number(amount || 0).toFixed(2)} ${(currency || 'USD').toUpperCase()}`;
    }

    _buildCurrencyTickFormatter(singleCur) {
        if (!singleCur) return null;
        const baseFmt = getCurrencyFormatter(singleCur);
        const maxCurDigits = baseFmt ? (baseFmt.resolvedOptions().maximumFractionDigits ?? 2) : 2;
        return (val, _index, ticks) => {
            if (val === null || val === undefined || Number.isNaN(Number(val))) return '';
            const cleaned = Number(Number(val).toPrecision(12));
            if (!Number.isFinite(cleaned)) return '';
            const hasCents = maxCurDigits > 0 && (Array.isArray(ticks) && ticks.length > 0
                ? ticks.some(t => {
                    const tv = Number(Number(t && typeof t === 'object' ? t.value : t).toPrecision(12));
                    return Number.isFinite(tv) && !Number.isInteger(Number(tv.toFixed(maxCurDigits)));
                })
                : !Number.isInteger(Number(cleaned.toFixed(maxCurDigits))));
            const digits = hasCents ? maxCurDigits : 0;
            const rounded = Object.is(Number(cleaned.toFixed(digits)), -0) ? 0 : Number(cleaned.toFixed(digits));
            try {
                return new Intl.NumberFormat('en-US', {
                    style: 'currency',
                    currency: singleCur,
                    minimumFractionDigits: digits,
                    maximumFractionDigits: digits
                }).format(rounded);
            } catch {
                return `${rounded.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })} ${singleCur}`;
            }
        };
    }

    renderShell() {
        this.innerHTML = `
            <div class="orders-dashboard">
                <div class="stats-row" id="orders-stats"></div>

                <div class="finance-controls">
                    <label for="orders-website-select" class="sr-only">Storefront</label>
                    <select id="orders-website-select" class="select-input finance-account-select"
                        aria-label="Filter by storefront" hidden>
                        <option value="">All Storefronts</option>
                    </select>
                    <label for="orders-category-select" class="sr-only">Category</label>
                    <select id="orders-category-select" class="select-input finance-category-select"
                        aria-label="Filter orders by category" hidden>
                        <option value="">All Categories</option>
                    </select>
                    <search class="inline-search finance-search-bar">
                        <span class="icon icon-search inline-search-icon" aria-hidden="true"></span>
                        <input type="search" id="orders-search-input" class="inline-search-input"
                            placeholder="Search items, order ID, ASIN, category, store, notes…"
                            aria-label="Search orders" autocomplete="off" spellcheck="false">
                    </search>
                    <span id="orders-count-summary" class="search-count-summary" aria-live="polite"></span>
                </div>

                <div class="chart-row" id="finance-orders-chart-row" hidden>
                    <chart-card title="Order Spending" chart-id="finance-orders-chart" y-min="0"></chart-card>
                </div>

                <div id="orders-empty-state" hidden></div>

                <div class="transaction-list" id="orders-table-container" tabindex="0" role="region" aria-label="Orders">
                    <table class="data-table finance-tx-table finance-orders-table has-account-col" id="finance-orders-table">
                        <caption class="sr-only">Orders</caption>
                        <thead>
                            <tr id="finance-orders-header-row">
                                <th scope="col" class="tx-col-date">Date</th>
                                <th scope="col" class="tx-col-desc">Item</th>
                                <th scope="col" class="tx-col-account">Store</th>
                                <th scope="col" class="tx-col-amount align-right">Amount</th>
                            </tr>
                        </thead>
                        <tbody id="orders-body"></tbody>
                    </table>
                </div>

                <nav id="orders-pagination" class="table-pagination" aria-label="Order pages" hidden>
                    <button id="orders-page-prev" class="pagination-btn" type="button" aria-label="Previous page">&lt;</button>
                    <span id="orders-page-label"></span>
                    <button id="orders-page-next" class="pagination-btn" type="button" aria-label="Next page">&gt;</button>
                </nav>
            </div>
        `;
    }

    bindEvents() {
        const siteSelect = this.querySelector('#orders-website-select');
        const catSelect = this.querySelector('#orders-category-select');
        const searchInput = this.querySelector('#orders-search-input');
        const tbody = this.querySelector('#orders-body');
        const prevBtn = this.querySelector('#orders-page-prev');
        const nextBtn = this.querySelector('#orders-page-next');

        if (siteSelect) {
            siteSelect.addEventListener('change', (e) => {
                this.setWebsiteFilter(e.target.value || '');
            });
        }

        if (catSelect) {
            catSelect.addEventListener('change', (e) => {
                this.currentCategory = e.target.value || '';
                this.page = 1;
                this.loadData();
            });
        }

        if (searchInput) {
            searchInput.value = this.searchQuery;
            searchInput.addEventListener('input', () => {
                const next = searchInput.value;
                clearTimeout(this._searchDebounceTimer);
                const apply = () => {
                    if (this.searchQuery === next) return;
                    this.searchQuery = next;
                    this.page = 1;
                    this.loadData();
                };
                if (!next.trim()) {
                    apply();
                } else {
                    this._searchDebounceTimer = setTimeout(apply, 120);
                }
            });
        }

        if (tbody) {
            tbody.addEventListener('click', (e) => {
                const btn = e.target && typeof e.target.closest === 'function'
                    ? e.target.closest('[data-website]')
                    : null;
                if (btn) {
                    const site = btn.getAttribute('data-website');
                    if (site) this.setWebsiteFilter(site);
                }
            });
        }

        if (prevBtn) {
            prevBtn.addEventListener('click', () => {
                if (this.page > 1) {
                    this.page -= 1;
                    this.renderOrdersPage({ scrollToTable: true });
                }
            });
        }

        if (nextBtn) {
            nextBtn.addEventListener('click', () => {
                this.page += 1;
                this.renderOrdersPage({ scrollToTable: true });
            });
        }
    }

    setWebsiteFilter(website) {
        const next = website ? String(website).trim() : '';
        if (this.currentWebsite === next) return;
        this.currentWebsite = next;
        this.page = 1;

        const siteSelect = this.querySelector('#orders-website-select');
        if (siteSelect) siteSelect.value = next;

        this.populateCategoryOptions();
        this.loadData();
    }

    populateWebsiteOptions() {
        const siteSelect = this.querySelector('#orders-website-select');
        if (!siteSelect) return;

        const websites = dataRepository.getOrderWebsites();
        this._websitesCount = websites.length;
        if (websites.length <= 1) {
            siteSelect.hidden = true;
            this.currentWebsite = '';
            return;
        }

        siteSelect.innerHTML = '<option value="">All Storefronts</option>' +
            websites.map(w => (
                `<option value="${escapeHtml(w.website)}">${escapeHtml(`${w.website} · ${w.itemCount.toLocaleString('en-US')}`)}</option>`
            )).join('');
        if (this.currentWebsite && websites.some(w => w.website === this.currentWebsite)) {
            siteSelect.value = this.currentWebsite;
        } else {
            this.currentWebsite = '';
            siteSelect.value = '';
        }
        siteSelect.hidden = false;
    }

    populateCategoryOptions() {
        const catSelect = this.querySelector('#orders-category-select');
        if (!catSelect) return;

        const categories = dataRepository.getOrderCategories({ website: this.currentWebsite });
        if (categories.length === 0) {
            catSelect.hidden = true;
            this.currentCategory = '';
            return;
        }

        if (this.currentCategory && !categories.includes(this.currentCategory)) {
            this.currentCategory = '';
        }

        catSelect.innerHTML = '<option value="">All Categories</option>' +
            categories.map(c => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
        catSelect.value = this.currentCategory;
        catSelect.hidden = false;
    }

    _isShowingAllWebsites() {
        return !this.currentWebsite;
    }

    _syncTableColumns() {
        const tableEl = this.querySelector('#finance-orders-table');
        const showStoreCol = this._isShowingAllWebsites();
        if (tableEl) {
            tableEl.classList.toggle('has-account-col', showStoreCol);
            const headerRow = tableEl.querySelector('#finance-orders-header-row') || tableEl.querySelector('thead tr');
            if (headerRow) {
                const existingTh = headerRow.querySelector('.tx-col-account');
                if (showStoreCol && !existingTh) {
                    const doc = headerRow.ownerDocument || document;
                    const th = doc.createElement('th');
                    th.scope = 'col';
                    th.className = 'tx-col-account';
                    th.textContent = 'Store';
                    const amountTh = headerRow.querySelector('.tx-col-amount');
                    headerRow.insertBefore(th, amountTh || null);
                } else if (!showStoreCol && existingTh) {
                    existingTh.remove();
                }
            }
        }
        return showStoreCol ? 4 : 3;
    }

    _formatMergedCurrencyMap(spendByCurrency) {
        const rawByCur = new Map();
        const mergedByCur = new Map();
        for (const entry of spendByCurrency || []) {
            const cur = (entry.currency || 'USD').toUpperCase();
            const cents = Number(entry.totalCents || 0);
            rawByCur.set(cur, (rawByCur.get(cur) || 0) + cents);
            const targetCur = cur === 'EUR' ? 'USD' : cur;
            mergedByCur.set(targetCur, (mergedByCur.get(targetCur) || 0) + this._toMergedUsdCents(cents, cur));
        }

        if (mergedByCur.size === 0) {
            return { text: this.formatCurrency(0, 'USD'), title: '', mergedByCur };
        }

        const ordered = Array.from(mergedByCur.keys()).sort((a, b) => (
            a === 'USD' ? -1 : b === 'USD' ? 1 : a.localeCompare(b)
        ));
        const text = ordered
            .map(cur => this.formatCurrency(minorUnitsToMajor(mergedByCur.get(cur) || 0, cur), cur))
            .join(' + ');

        let title = '';
        if (rawByCur.has('EUR')) {
            const rawParts = Array.from(rawByCur.keys())
                .sort((a, b) => (a === 'USD' ? -1 : b === 'USD' ? 1 : a.localeCompare(b)))
                .map(cur => this.formatCurrency(minorUnitsToMajor(rawByCur.get(cur) || 0, cur), cur));
            title = `${rawParts.join(' + ')} (EUR:USD ${this.eurUsdRate})`;
        }

        return { text, title, mergedByCur };
    }

    loadData() {
        const summary = dataRepository.getOrdersSummary({
            website: this.currentWebsite,
            category: this.currentCategory,
            search: this.searchQuery,
            startDate: this.startDate,
            endDate: this.endDate
        });
        this.renderStats(summary);
        this.renderChart(summary);
        this.renderOrdersPage();
    }

    renderStats(summary) {
        const statsEl = this.querySelector('#orders-stats');
        if (!statsEl) return;

        if (summary.totalItems === 0 && !this.searchQuery.trim() && !this.currentCategory && !this.currentWebsite) {
            statsEl.innerHTML = '';
            statsEl.hidden = true;
            return;
        }
        statsEl.hidden = false;

        const { text: totalText, title: totalTitle, mergedByCur } = this._formatMergedCurrencyMap(summary.spendByCurrency);

        let avgOrderSub = '';
        if (summary.distinctOrders > 0 && mergedByCur.size === 1) {
            const [onlyCur, cents] = Array.from(mergedByCur.entries())[0];
            const avgMajor = minorUnitsToMajor(Math.round(cents / summary.distinctOrders), onlyCur);
            avgOrderSub = `${this.formatCurrency(avgMajor, onlyCur)} avg order`;
        }

        const itemParts = [
            `${summary.totalItems.toLocaleString('en-US')} ${summary.totalItems === 1 ? 'item' : 'items'}`
        ];
        if (summary.totalQuantity > summary.totalItems) {
            itemParts.push(`${summary.totalQuantity.toLocaleString('en-US')} units`);
        }
        if (avgOrderSub) {
            itemParts.push(avgOrderSub);
        }

        // Aggregate topCategories across EUR/USD so the #1 category card reflects combined spend
        const catTotals = new Map();
        for (const row of summary.topCategories || []) {
            const prev = catTotals.get(row.category) || { usdEquivCents: 0, itemCount: 0 };
            prev.usdEquivCents += this._toMergedUsdCents(row.totalCents, row.currency);
            prev.itemCount += row.itemCount;
            catTotals.set(row.category, prev);
        }
        const rankedCats = Array.from(catTotals.entries())
            .sort((a, b) => (b[1].usdEquivCents - a[1].usdEquivCents) || (b[1].itemCount - a[1].itemCount));

        const topCatHtml = rankedCats.length > 0
            ? `<div class="stat-card">
                <h3>Top Category</h3>
                <p class="stat-value">${escapeHtml(rankedCats[0][0])}</p>
                <p class="stat-sub">${escapeHtml(`${this.formatCurrency(minorUnitsToMajor(rankedCats[0][1].usdEquivCents, 'USD'), 'USD')} · ${rankedCats[0][1].itemCount.toLocaleString('en-US')} ${rankedCats[0][1].itemCount === 1 ? 'item' : 'items'}`)}</p>
               </div>`
            : '';

        const titleAttr = totalTitle ? ` title="${escapeHtml(totalTitle)}"` : '';
        statsEl.innerHTML = `
            <div class="stat-card">
                <h3>Total Spent</h3>
                <p class="stat-value"${titleAttr}>${escapeHtml(totalText)}</p>
                ${totalTitle ? `<p class="stat-sub">${escapeHtml(totalTitle)}</p>` : ''}
            </div>
            <div class="stat-card">
                <h3>Orders</h3>
                <p class="stat-value">${escapeHtml(summary.distinctOrders.toLocaleString('en-US'))}</p>
                <p class="stat-sub">${escapeHtml(itemParts.join(' · '))}</p>
            </div>
            ${topCatHtml}
        `;
    }

    renderChart(summary) {
        const chartRow = this.querySelector('#finance-orders-chart-row');
        const chartCard = this.querySelector('chart-card[chart-id="finance-orders-chart"]');
        if (!chartRow || !chartCard) return;

        if (!summary.buckets || summary.buckets.length === 0 || !summary.currencies || summary.currencies.length === 0) {
            chartRow.hidden = true;
            return;
        }

        const mergedCurSet = new Set();
        for (const cur of summary.currencies) {
            mergedCurSet.add(cur === 'EUR' ? 'USD' : cur);
        }
        const mergedCurrencies = Array.from(mergedCurSet).sort((a, b) => (
            a === 'USD' ? -1 : b === 'USD' ? 1 : a.localeCompare(b)
        ));

        const mergedBuckets = summary.buckets.map(b => {
            const point = {
                timestamp: b.timestamp,
                itemCount: b.itemCount || 0
            };
            for (const cur of mergedCurrencies) {
                if (cur === 'USD') {
                    const usdVal = Number(b.spend_USD || 0) + Number(b.spend_EUR || 0) * this.eurUsdRate;
                    point.spend_USD = Math.round(usdVal * 100) / 100;
                } else {
                    point[`spend_${cur}`] = Number(b[`spend_${cur}`] || 0);
                }
            }
            return point;
        });

        const isSingleCur = mergedCurrencies.length === 1;
        const series = mergedCurrencies.map((cur, idx) => ({
            label: isSingleCur ? 'Order Spend' : `Order Spend (${cur})`,
            key: `spend_${cur}`,
            color: ORDER_CHART_PALETTE[idx % ORDER_CHART_PALETTE.length],
            aggregation: 'sum',
            valueFormatter: (val) => this.formatCurrency(Number(val), cur)
        }));

        const bucketsByTs = new Map(mergedBuckets.map(b => [b.timestamp, b]));
        const tooltipFooter = (tooltipItems) => {
            if (!tooltipItems || tooltipItems.length === 0) return '';
            const dataIndex = tooltipItems[0].dataIndex;
            const bucketTs = chartCard.timestamps?.[dataIndex];
            const point = bucketTs !== undefined ? bucketsByTs.get(bucketTs) : null;
            if (!point || !point.itemCount) return '';
            return `${point.itemCount.toLocaleString('en-US')} ${point.itemCount === 1 ? 'item' : 'items'}`;
        };

        const effectiveStart = this.startDate || summary.startDate;
        const effectiveEnd = this.endDate || summary.endDate;
        const singleCur = isSingleCur ? mergedCurrencies[0] : null;

        chartRow.hidden = false;
        chartCard.setDateRange(effectiveStart, effectiveEnd);
        chartCard.setTimeSeriesData(mergedBuckets, {
            type: 'bar',
            stacked: mergedCurrencies.length > 1,
            series,
            startDate: effectiveStart,
            endDate: effectiveEnd,
            interval: summary.interval,
            aggregation: 'sum',
            showLegend: mergedCurrencies.length > 1,
            yTickFormatter: this._buildCurrencyTickFormatter(singleCur),
            tooltipFooter
        });
    }

    renderOrdersPage({ scrollToTable = false } = {}) {
        const tableContainer = this.querySelector('#orders-table-container');
        const emptyStateEl = this.querySelector('#orders-empty-state');
        const tbody = this.querySelector('#orders-body');
        const summaryEl = this.querySelector('#orders-count-summary');
        const paginationEl = this.querySelector('#orders-pagination');
        const prevBtn = this.querySelector('#orders-page-prev');
        const nextBtn = this.querySelector('#orders-page-next');
        const pageLabel = this.querySelector('#orders-page-label');
        if (!tbody) return;

        const colCount = this._syncTableColumns();
        const pageRes = dataRepository.getOrdersPage({
            website: this.currentWebsite,
            category: this.currentCategory,
            search: this.searchQuery,
            startDate: this.startDate,
            endDate: this.endDate,
            page: this.page,
            pageSize: ORDERS_PER_PAGE
        });
        this.page = pageRes.page;

        const isFiltered = Boolean(this.searchQuery.trim() || this.currentCategory || this.currentWebsite);
        const hasOutOfRange = pageRes.allTimeRows > pageRes.totalRows;

        if (summaryEl) {
            if (pageRes.totalRows === 0) {
                if (hasOutOfRange) {
                    summaryEl.innerHTML = `${escapeHtml(`0 in date range (${pageRes.allTimeRows.toLocaleString('en-US')} all time)`)} <button type="button" class="link-action-btn" data-action="show-all-time">Show all time</button>`;
                } else {
                    summaryEl.textContent = isFiltered ? '0 matching items' : '';
                }
            } else if (isFiltered) {
                const { text: totalText } = this._formatMergedCurrencyMap(pageRes.spendByCurrency);
                const baseSummary = `${pageRes.totalRows.toLocaleString('en-US')} matching${hasOutOfRange ? ` (${pageRes.allTimeRows.toLocaleString('en-US')} all time)` : ''} · ${totalText}`;
                if (hasOutOfRange) {
                    summaryEl.innerHTML = `${escapeHtml(baseSummary)} <button type="button" class="link-action-btn" data-action="show-all-time">Show all time</button>`;
                } else {
                    summaryEl.textContent = baseSummary;
                }
            } else {
                const baseSummary = `${pageRes.distinctOrders.toLocaleString('en-US')} order${pageRes.distinctOrders === 1 ? '' : 's'} · ${pageRes.totalRows.toLocaleString('en-US')} item${pageRes.totalRows === 1 ? '' : 's'}${hasOutOfRange ? ` in range (${pageRes.allTimeRows.toLocaleString('en-US')} all time)` : ''}`;
                if (hasOutOfRange) {
                    summaryEl.innerHTML = `${escapeHtml(baseSummary)} <button type="button" class="link-action-btn" data-action="show-all-time">Show all time</button>`;
                } else {
                    summaryEl.textContent = baseSummary;
                }
            }
        }

        if (pageRes.allTimeRows === 0 && !isFiltered) {
            if (tableContainer) tableContainer.hidden = true;
            if (paginationEl) paginationEl.hidden = true;
            if (emptyStateEl) {
                emptyStateEl.hidden = false;
                emptyStateEl.innerHTML = `
                    <div class="card media-empty-card">
                        <div class="media-empty-icon" aria-hidden="true">
                            <span class="icon icon-order"></span>
                        </div>
                        <h3>Orders</h3>
                        <p class="media-empty-copy">No orders imported yet. Import an Amazon order archive (<code>Your_Orders.zip</code> or <code>Order History.csv</code>) to explore your purchases, categories, and spending history here.</p>
                        <div class="media-empty-actions">
                            <a href="#/data" class="secondary-btn">Open Data &amp; Imports</a>
                        </div>
                    </div>
                `;
            }
            tbody.replaceChildren();
            return;
        }

        if (emptyStateEl) {
            emptyStateEl.hidden = true;
            emptyStateEl.innerHTML = '';
        }
        if (tableContainer) tableContainer.hidden = false;

        if (pageRes.rows.length === 0) {
            if (paginationEl) paginationEl.hidden = true;
            if (pageRes.allTimeRows > 0 && this.startDate && this.endDate) {
                const spanHint = pageRes.allTimeMinDate && pageRes.allTimeMaxDate
                    ? ` from ${pageRes.allTimeMinDate === pageRes.allTimeMaxDate ? pageRes.allTimeMinDate : `${pageRes.allTimeMinDate} to ${pageRes.allTimeMaxDate}`}`
                    : '';
                const noun = isFiltered ? 'matching item' : 'order item';
                tbody.innerHTML = `
                    <tr>
                        <td colspan="${colCount}" class="text-center p-1">
                            <span>No ${isFiltered ? 'matching ' : ''}orders in ${escapeHtml(this.startDate)} – ${escapeHtml(this.endDate)} (${pageRes.allTimeRows.toLocaleString('en-US')} ${noun}${pageRes.allTimeRows === 1 ? '' : 's'}${escapeHtml(spanHint)} outside this date range).</span>
                            <button type="button" class="secondary-btn text-small empty-range-action-btn" data-action="show-all-time">Show All Time</button>
                        </td>
                    </tr>
                `;
            } else {
                tbody.innerHTML = `<tr><td colspan="${colCount}" class="text-center p-1">${escapeHtml(isFiltered ? 'No matching orders found' : 'No orders found')}</td></tr>`;
            }
            return;
        }

        const hl = (val) => highlightSearchHtml(val, pageRes.tokens);
        const showStoreCol = this._isShowingAllWebsites();

        tbody.innerHTML = pageRes.rows.map(row => {
            const dateStr = formatLocalDate(row.timestamp) || '';
            const dateHtml = dateStr
                ? `<a class="orders-date-link" href="#/timeline/day/${escapeHtml(dateStr)}" title="View ${escapeHtml(dateStr)} on Timeline">${hl(dateStr)}</a>`
                : '';
            const titleHtml = hl(row.product_name || 'Unknown Item');
            const qtyBadgeHtml = row.quantity > 1
                ? ` <span class="tx-category-badge">×${escapeHtml(String(row.quantity))}</span>`
                : '';
            const catBadgeHtml = row.category
                ? ` <span class="tx-category-badge">${hl(row.category)}</span>`
                : '';
            const noteHtml = row.note
                ? ` <span class="timeline-inline-note">${hl(row.note)}</span>`
                : '';
            const orderMetaParts = [];
            if (row.order_id) orderMetaParts.push(row.order_id);
            if (row.asin) orderMetaParts.push(row.asin);
            const metaIdHtml = orderMetaParts.length > 0 && pageRes.tokens.length > 0 &&
                orderMetaParts.some(part => pageRes.tokens.some(tok => String(part).toLowerCase().includes(tok)))
                ? ` <span class="orders-meta-id">${hl(orderMetaParts.join(' · '))}</span>`
                : '';
            const rowTitleAttr = orderMetaParts.length > 0
                ? ` title="${escapeHtml(`Order ${row.order_id || ''}${row.asin ? ` · ASIN ${row.asin}` : ''}`.trim())}"`
                : '';

            const storeInnerHtml = row.website
                ? `<button type="button" class="tx-account-filter-btn" data-website="${escapeHtml(row.website)}" title="Filter by ${escapeHtml(row.website)}">${hl(row.website)}</button>`
                : '';
            const storeCellHtml = showStoreCol
                ? `<td class="tx-account-cell">${storeInnerHtml}</td>`
                : '';

            const currency = (row.currency || 'USD').toUpperCase();
            const major = minorUnitsToMajor(Number(row.total_amount_cents || 0), currency);
            const formattedAmount = this.formatCurrency(major, currency);

            return `<tr>` +
                `<td class="tabular-date">${dateHtml}</td>` +
                `<td class="tx-desc-cell"${rowTitleAttr}>${titleHtml}${qtyBadgeHtml}${catBadgeHtml}${metaIdHtml}${noteHtml}</td>` +
                storeCellHtml +
                `<td class="align-right">${hl(formattedAmount)}</td>` +
                `</tr>`;
        }).join('');

        if (paginationEl) {
            paginationEl.hidden = pageRes.pageCount <= 1;
            if (prevBtn) prevBtn.disabled = pageRes.page <= 1;
            if (nextBtn) nextBtn.disabled = pageRes.page >= pageRes.pageCount;
            if (pageLabel) {
                pageLabel.textContent = `Page ${pageRes.page.toLocaleString('en-US')} of ${pageRes.pageCount.toLocaleString('en-US')}`;
            }
        }

        if (scrollToTable && tableContainer && typeof tableContainer.scrollIntoView === 'function') {
            tableContainer.scrollIntoView({ block: 'start', behavior: 'smooth' });
        }
    }
}

if (typeof customElements !== 'undefined' && !customElements.get('finance-orders-view')) {
    customElements.define('finance-orders-view', FinanceOrdersView);
}
