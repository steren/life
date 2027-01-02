import * as dataRepository from '../services/data-repository.js';
import { DataView } from '../components/data-view/data-view.js';
import { ChartColors } from '../utils/style.js';
import { formatLocalDate, parseLocalDate, shiftLocalDays } from '../utils/day-range.js';
import { minorUnitsToMajor } from '../utils/currency.js';
import { escapeHtml } from '../utils/html.js';
import { highlightSearchHtml, tokenizeSearchQuery } from '../utils/search.js';
import './finance/orders-view.js';

export const FINANCE_SUBVIEWS = ['accounts', 'orders'];

function normalizeFinanceSubView(subview) {
    const clean = String(subview || '').trim().toLowerCase();
    if (clean === 'orders' || clean === 'amazon') return 'orders';
    return 'accounts';
}

// Virtualization thresholds expressed in multiples of the live scroll-container height
// (screenfuls) rather than fixed row counts, adapting from mobile screens to 4K monitors.
const DIRECT_RENDER_VIEWPORTS = 5;
const OVERSCAN_VIEWPORTS = 1.5;
const REWINDOW_MARGIN_VIEWPORTS = 0.5;
const TX_MAX_CACHED_BLOCKS = 30;
const FALLBACK_ROW_HEIGHT_PX = 35;
const FALLBACK_VIEWPORT_PX = 800;

const CURRENCY_PALETTE = [
    ChartColors.Green,
    ChartColors.Cyan,
    ChartColors.Blue,
    ChartColors.Orange,
    ChartColors.Magenta
];

const CASHFLOW_INCOME_PALETTE = [
    ChartColors.Green,
    ChartColors.Cyan,
    ChartColors.Blue
];

const CASHFLOW_EXPENSE_PALETTE = [
    ChartColors.Red,
    ChartColors.Orange,
    ChartColors.Yellow,
    ChartColors.Magenta
];

export const DEFAULT_EUR_USD_RATE = 1.10;
const EUR_USD_STORAGE_KEY = 'life_finance_eur_usd_rate';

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

function writeStoredEurUsdRate(rate) {
    try {
        globalThis.localStorage?.setItem(EUR_USD_STORAGE_KEY, String(rate));
    } catch {
        // Ignore storage restrictions
    }
}

function formatEurUsdRateInput(rate) {
    return Math.abs(rate * 100 - Math.round(rate * 100)) < 1e-9
        ? rate.toFixed(2)
        : String(rate);
}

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

export class FinanceView extends DataView {
    constructor() {
        super();
        this.accounts = [];
        this.latestBalances = [];
        this.currentAccount = '';
        this.currentCategory = '';
        this.searchQuery = '';
        this.eurUsdRate = readStoredEurUsdRate();
        this._searchDebounceTimer = null;
        this._activeSubView = 'accounts';
        this._accountsNeedsRefresh = false;
        this._ordersNeedsDateSync = false;
        this._pendingOrdersSearch = null;

        // Virtualized transaction table state
        this._txLoadSeq = 0;
        this._txTotalRows = 0;
        this._txBlockSize = 0;
        this._isVirtualized = false;
        this._txBlockCache = new Map();
        this._txSearchTokens = [];
        this._renderedStart = -1;
        this._renderedEnd = -1;
        this._measuredRowHeight = 0;
        this._lastAccountColVisible = null;
        this._scrollContainer = null;
        this._scrollRafId = 0;
        this._onScroll = () => this._scheduleVirtualUpdate();
        this._onResize = () => {
            this._measuredRowHeight = 0;
            this._scheduleVirtualUpdate(true);
        };
    }

    connectedCallback() {
        super.connectedCallback();
        this.render();
    }

    disconnectedCallback() {
        clearTimeout(this._searchDebounceTimer);
        this._teardownVirtualScroll();
        super.disconnectedCallback();
    }

    getScrollContainer() {
        return this.closest('.view-container') || document.getElementById('view-container');
    }

    _isShowingAllAccounts() {
        return !this.currentAccount;
    }

    _getColumnCount() {
        return this._isShowingAllAccounts() ? 4 : 3;
    }

    _syncTableColumns(tableEl) {
        const showAccount = this._isShowingAllAccounts();
        if (tableEl) {
            tableEl.classList.toggle('has-account-col', showAccount);
            const headerRow = tableEl.querySelector('#finance-tx-header-row') || tableEl.querySelector('thead tr');
            if (headerRow) {
                const existingAccountTh = headerRow.querySelector('.tx-col-account');
                if (showAccount && !existingAccountTh) {
                    const doc = headerRow.ownerDocument || document;
                    const th = doc.createElement('th');
                    th.scope = 'col';
                    th.className = 'tx-col-account';
                    th.textContent = 'Account';
                    const amountTh = headerRow.querySelector('.tx-col-amount');
                    headerRow.insertBefore(th, amountTh || null);
                } else if (!showAccount && existingAccountTh) {
                    existingAccountTh.remove();
                }
            }
        }
        if (this._lastAccountColVisible !== showAccount) {
            this._lastAccountColVisible = showAccount;
            this._measuredRowHeight = 0;
        }
        return showAccount ? 4 : 3;
    }

    _getViewportMetrics() {
        const scroller = this.getScrollContainer();
        const viewportHeight = (scroller && scroller.clientHeight > 0)
            ? scroller.clientHeight
            : ((typeof window !== 'undefined' && window.innerHeight > 0) ? window.innerHeight : FALLBACK_VIEWPORT_PX);
        const rowHeight = this._measuredRowHeight || FALLBACK_ROW_HEIGHT_PX;
        const viewportRows = Math.max(1, Math.ceil(viewportHeight / rowHeight));
        const overscanRows = Math.max(1, Math.ceil(viewportRows * OVERSCAN_VIEWPORTS));
        const rewindowMargin = Math.max(1, Math.floor(viewportRows * REWINDOW_MARGIN_VIEWPORTS));
        const directRenderMax = Math.max(
            viewportRows + 2 * overscanRows,
            Math.ceil(viewportRows * DIRECT_RENDER_VIEWPORTS)
        );
        return {
            scroller,
            viewportHeight,
            rowHeight,
            viewportRows,
            overscanRows,
            rewindowMargin,
            directRenderMax
        };
    }

    async render() {
        const template = document.getElementById('finance-view-template');
        this.replaceChildren(template.content.cloneNode(true));

        this.querySelectorAll('.finance-nav a').forEach(link => {
            const subview = link.dataset.subview;
            link.setAttribute('href', `#/finance/${subview}`);
        });

        const fxInput = this.querySelector('#finance-eur-usd-input');
        if (fxInput) {
            fxInput.value = formatEurUsdRateInput(this.eurUsdRate);
            fxInput.addEventListener('input', () => {
                const parsed = Number(fxInput.value);
                if (Number.isFinite(parsed) && parsed > 0) {
                    this.setEurUsdRate(parsed, { syncInput: false });
                }
            });
            fxInput.addEventListener('change', () => {
                const parsed = Number(fxInput.value);
                if (Number.isFinite(parsed) && parsed > 0) {
                    this.setEurUsdRate(parsed, { syncInput: false });
                } else {
                    fxInput.value = formatEurUsdRateInput(this.eurUsdRate);
                }
            });
        }

        const catSelect = this.querySelector('#finance-category-select');
        if (catSelect) {
            catSelect.addEventListener('change', (e) => {
                this.currentCategory = e.target.value || '';
                this.loadCashflowChart();
                this.loadTransactions();
            });
        }

        const searchInput = this.querySelector('#finance-search-input');
        if (searchInput) {
            searchInput.value = this.searchQuery;
            searchInput.addEventListener('input', () => {
                const next = searchInput.value;
                clearTimeout(this._searchDebounceTimer);
                const apply = () => {
                    if (this.searchQuery === next) return;
                    this.searchQuery = next;
                    this.loadCashflowChart();
                    this.loadTransactions();
                };
                if (!next.trim()) {
                    apply();
                } else {
                    this._searchDebounceTimer = setTimeout(apply, 120);
                }
            });
        }

        const tbody = this.querySelector('#transaction-body');
        if (tbody) {
            tbody.addEventListener('click', (e) => this._handleTransactionTableClick(e));
        }

        this.loadSummary();
        this.populateCategoryOptions();
        this.loadBalanceChart();
        this.loadCashflowChart();
        await this.loadTransactions();
    }

    async loadSubView(subview) {
        const targetSubView = normalizeFinanceSubView(subview);
        this._activeSubView = targetSubView;

        this.querySelectorAll('.finance-nav a').forEach(link => {
            const isMatch = link.dataset.subview === targetSubView;
            link.classList.toggle('active', isMatch);
            if (isMatch) {
                link.setAttribute('aria-current', 'page');
                if (typeof link.scrollIntoView === 'function') {
                    link.scrollIntoView({ block: 'nearest', inline: 'nearest' });
                }
            } else {
                link.removeAttribute('aria-current');
            }
        });

        const accountsPanel = this.querySelector('#finance-accounts-panel');
        const ordersPanel = this.querySelector('#finance-orders-panel');
        if (accountsPanel) accountsPanel.hidden = targetSubView !== 'accounts';
        if (ordersPanel) ordersPanel.hidden = targetSubView !== 'orders';

        if (targetSubView === 'orders') {
            this._teardownVirtualScroll();
            if (!ordersPanel) return;

            let ordersView = ordersPanel.querySelector('finance-orders-view') || ordersPanel.firstElementChild;
            if (!ordersView) {
                ordersView = document.createElement('finance-orders-view');
                if (this.startDate) ordersView.setAttribute('start-date', this.startDate);
                if (this.endDate) ordersView.setAttribute('end-date', this.endDate);
                ordersView.eurUsdRate = this.eurUsdRate;
                ordersPanel.appendChild(ordersView);
                this._ordersNeedsDateSync = false;
            } else if (this._ordersNeedsDateSync) {
                this._ordersNeedsDateSync = false;
                if (typeof ordersView.setDateRange === 'function') {
                    ordersView.setDateRange(this.startDate, this.endDate);
                }
            }

            if (this._pendingOrdersSearch && typeof ordersView.applyExternalSearch === 'function') {
                const pending = this._pendingOrdersSearch;
                this._pendingOrdersSearch = null;
                ordersView.applyExternalSearch(pending);
            }
            return;
        }

        if (this._accountsNeedsRefresh) {
            this._accountsNeedsRefresh = false;
            this.loadBalanceChart();
            this.loadCashflowChart();
            await this.loadTransactions();
        } else if (this._isVirtualized) {
            this._setupVirtualScroll();
            this._updateVirtualWindow({ force: true });
        }
    }

    applyExternalSearch(opts = {}) {
        const { query = '', account = '', subview = '' } = opts;
        if (normalizeFinanceSubView(subview) === 'orders') {
            this._pendingOrdersSearch = opts;
            this.loadSubView('orders');
            return;
        }
        if (this._activeSubView !== 'accounts') {
            this.loadSubView('accounts');
        }
        const select = this.querySelector('#finance-account-select');
        const nextAccount = account ? String(account).trim() : '';
        if (select) {
            if (nextAccount && Array.from(select.options).some(opt => opt.value === nextAccount)) {
                this.currentAccount = nextAccount;
                select.value = nextAccount;
            } else if (!nextAccount) {
                this.currentAccount = '';
                select.value = '';
            }
        }
        this.currentCategory = '';
        const catSelect = this.querySelector('#finance-category-select');
        if (catSelect) catSelect.value = '';

        this.searchQuery = String(query || '').trim();
        const searchInput = this.querySelector('#finance-search-input');
        if (searchInput) searchInput.value = this.searchQuery;

        this.updateSummaryDisplay();
        this.populateCategoryOptions();
        this.loadBalanceChart();
        this.loadCashflowChart();
        this.loadTransactions();
    }

    populateCategoryOptions() {
        const catSelect = this.querySelector('#finance-category-select');
        if (!catSelect) return;

        const categories = dataRepository.getTransactionCategories({ account: this.currentAccount });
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

    onDateRangeChanged() {
        const ordersPanel = this.querySelector('#finance-orders-panel');
        const ordersView = ordersPanel ? (ordersPanel.querySelector('finance-orders-view') || ordersPanel.firstElementChild) : null;

        if (this._activeSubView === 'orders') {
            this._accountsNeedsRefresh = true;
            if (ordersView && typeof ordersView.setDateRange === 'function') {
                ordersView.setDateRange(this.startDate, this.endDate);
            }
            return;
        }

        if (ordersView) {
            this._ordersNeedsDateSync = true;
        }
        this.loadBalanceChart();
        this.loadCashflowChart();
        this.loadTransactions();
    }

    setEurUsdRate(rate, { syncInput = true } = {}) {
        const parsed = Number(rate);
        if (!Number.isFinite(parsed) || parsed <= 0) return;
        if (syncInput) {
            const fxInput = this.querySelector('#finance-eur-usd-input');
            if (fxInput) {
                fxInput.value = formatEurUsdRateInput(parsed);
            }
        }
        if (this.eurUsdRate === parsed) return;
        this.eurUsdRate = parsed;
        writeStoredEurUsdRate(parsed);

        const ordersPanel = this.querySelector('#finance-orders-panel');
        const ordersView = ordersPanel ? (ordersPanel.querySelector('finance-orders-view') || ordersPanel.firstElementChild) : null;
        if (ordersView && typeof ordersView.setEurUsdRate === 'function') {
            ordersView.setEurUsdRate(parsed);
        }

        this.updateSummaryDisplay();
        this.loadBalanceChart();
        this.loadCashflowChart();
        if (this.searchQuery.trim() || this.currentCategory) {
            this.loadTransactions();
        }
    }

    _toMergedUsdCents(cents, currency) {
        const cur = (currency || 'USD').toUpperCase();
        if (cur === 'EUR') {
            return Math.round(minorUnitsToMajor(cents, 'EUR') * this.eurUsdRate * 100);
        }
        return cents;
    }

    updateSummaryDisplay() {
        const headingEl = this.querySelector('#total-money-heading');
        const totalEl = this.querySelector('#total-money');
        if (!totalEl) return;

        if (headingEl) {
            headingEl.textContent = this.currentAccount ? `${this.currentAccount} — Balance` : 'Total Balance';
        }

        const relevant = this.currentAccount
            ? this.latestBalances.filter(b => (b.account || '') === this.currentAccount)
            : this.latestBalances;

        if (relevant.length === 0) {
            totalEl.textContent = this.currentAccount ? 'No balance snapshots' : 'No data';
            if (typeof totalEl.removeAttribute === 'function') totalEl.removeAttribute('title');
            return;
        }

        const rawByCurrency = new Map();
        const mergedByCurrency = new Map();
        for (const snap of relevant) {
            const cents = snap.balance_cents !== undefined && snap.balance_cents !== null
                ? Number(snap.balance_cents)
                : 0;
            const currency = (snap.currency || 'USD').toUpperCase();
            rawByCurrency.set(currency, (rawByCurrency.get(currency) || 0) + cents);
            const targetCur = currency === 'EUR' ? 'USD' : currency;
            const mergedCents = this._toMergedUsdCents(cents, currency);
            mergedByCurrency.set(targetCur, (mergedByCurrency.get(targetCur) || 0) + mergedCents);
        }

        this.updateMultiCurrencyAmount('total-money', mergedByCurrency);
        if (rawByCurrency.has('EUR')) {
            const rawParts = Array.from(rawByCurrency.keys())
                .sort((a, b) => (a === 'USD' ? -1 : b === 'USD' ? 1 : a.localeCompare(b)))
                .map(cur => this.formatCurrency(minorUnitsToMajor(rawByCurrency.get(cur) || 0, cur), cur));
            totalEl.title = `${rawParts.join(' + ')} (EUR:USD ${this.eurUsdRate})`;
        } else if (typeof totalEl.removeAttribute === 'function') {
            totalEl.removeAttribute('title');
        }
    }

    async loadSummary() {
        const tables = dataRepository.getTables();
        this.latestBalances = tables.includes('balances') ? dataRepository.getLatestBalances() : [];
        this.accounts = dataRepository.getFinanceAccounts();
        this.updateSummaryDisplay();

        const select = this.querySelector('#finance-account-select');
        if (!select) return;

        const txCounts = dataRepository.getAccountTransactionCounts();
        this.accounts.forEach(accountName => {
            const opt = document.createElement('option');
            opt.value = accountName;
            const txCount = txCounts.get(accountName) || 0;
            opt.textContent = txCount > 0 ? `${accountName} · ${txCount.toLocaleString()}` : accountName;
            select.appendChild(opt);
        });

        if (this.currentAccount && this.accounts.includes(this.currentAccount)) {
            select.value = this.currentAccount;
        }

        select.addEventListener('change', (e) => {
            this.setAccountFilter(e.target.value || '');
        });
    }

    _handleTransactionTableClick(e) {
        const target = e && e.target;
        const btn = target && typeof target.closest === 'function'
            ? target.closest('.tx-account-filter-btn')
            : null;
        if (!btn) return;
        const account = btn.getAttribute('data-account');
        if (account) {
            return this.setAccountFilter(account);
        }
    }

    setAccountFilter(accountName) {
        const next = accountName ? String(accountName) : '';
        if (this.currentAccount === next) return;
        this.currentAccount = next;

        const select = this.querySelector('#finance-account-select');
        if (select) {
            select.value = next;
        }

        this.updateSummaryDisplay();
        this.populateCategoryOptions();
        this.loadBalanceChart();
        this.loadCashflowChart();
        return this.loadTransactions();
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

    loadBalanceChart() {
        const chartRow = this.querySelector('#finance-balance-chart-row');
        const chartCard = this.querySelector('chart-card[chart-id="finance-balance-chart"]');
        if (!chartRow || !chartCard) return;

        const parsedRangeStartTs = this.startDate ? parseLocalDate(this.startDate).getTime() : null;
        let parsedRangeEndTs = null;
        if (this.endDate) {
            const endD = parseLocalDate(this.endDate);
            endD.setHours(23, 59, 59, 999);
            parsedRangeEndTs = endD.getTime();
        }

        const allSnapshots = dataRepository.getBalancesWindow({
            account: this.currentAccount,
            startTs: parsedRangeStartTs,
            endTs: parsedRangeEndTs
        });

        if (allSnapshots.length === 0) {
            chartRow.hidden = true;
            return;
        }

        const rangeStartTs = parsedRangeStartTs !== null
            ? parsedRangeStartTs
            : new Date(allSnapshots[0].timestamp).setHours(0, 0, 0, 0);
        const rangeEndDate = this.endDate
            ? parseLocalDate(this.endDate)
            : new Date(allSnapshots[allSnapshots.length - 1].timestamp);
        rangeEndDate.setHours(0, 0, 0, 0);
        const lastSnapDayTs = new Date(allSnapshots[allSnapshots.length - 1].timestamp).setHours(0, 0, 0, 0);
        const effectiveEndDayTs = Math.min(rangeEndDate.getTime(), lastSnapDayTs);

        const byAccount = new Map();
        const currencies = new Set();
        for (const snap of allSnapshots) {
            const acctKey = snap.account || '';
            const cur = (snap.currency || 'USD').toUpperCase();
            currencies.add(cur === 'EUR' ? 'USD' : cur);
            if (!byAccount.has(acctKey)) byAccount.set(acctKey, { currency: cur, list: [] });
            byAccount.get(acctKey).list.push(snap);
        }

        const pointers = new Map();
        const currentBalances = new Map(); // account -> { currency, cents }
        for (const [accId, entry] of byAccount.entries()) {
            entry.list.sort((a, b) => a.timestamp - b.timestamp);
            // Seed carry-forward balance prior to rangeStartTs directly without walking pre-range years
            let idx = 0;
            while (idx < entry.list.length && entry.list[idx].timestamp < rangeStartTs) {
                currentBalances.set(accId, {
                    currency: entry.currency,
                    cents: Number(entry.list[idx].balance_cents || 0)
                });
                idx++;
            }
            pointers.set(accId, idx);
        }

        const currencyList = Array.from(currencies).sort((a, b) => (
            a === 'USD' ? -1 : b === 'USD' ? 1 : a.localeCompare(b)
        ));
        const chartData = [];
        const firstSnapDayTs = new Date(allSnapshots[0].timestamp).setHours(0, 0, 0, 0);
        const walkStartTs = Math.max(rangeStartTs, firstSnapDayTs);

        for (let dayTs = walkStartTs; dayTs <= effectiveEndDayTs; dayTs = shiftLocalDays(dayTs, 1)) {
            const nextDayTs = shiftLocalDays(dayTs, 1);
            for (const [accId, entry] of byAccount.entries()) {
                let idx = pointers.get(accId);
                while (idx < entry.list.length && entry.list[idx].timestamp < nextDayTs) {
                    currentBalances.set(accId, {
                        currency: entry.currency,
                        cents: Number(entry.list[idx].balance_cents || 0)
                    });
                    idx++;
                }
                pointers.set(accId, idx);
            }

            if (dayTs >= rangeStartTs && currentBalances.size > 0) {
                const sumsByCur = {};
                for (const { currency, cents } of currentBalances.values()) {
                    const targetCur = currency === 'EUR' ? 'USD' : currency;
                    sumsByCur[targetCur] = (sumsByCur[targetCur] || 0) + this._toMergedUsdCents(cents, currency);
                }
                const point = { timestamp: dayTs };
                for (const cur of currencyList) {
                    point[`bal_${cur}`] = sumsByCur[cur] !== undefined
                        ? minorUnitsToMajor(Math.round(sumsByCur[cur]), cur)
                        : null;
                }
                chartData.push(point);
            }
        }

        if (chartData.length === 0) {
            chartRow.hidden = true;
            return;
        }

        chartRow.hidden = false;
        const singleCur = currencyList.length === 1 ? currencyList[0] : null;
        const formatTickCurrency = this._buildCurrencyTickFormatter(singleCur);

        chartCard.setDateRange(this.startDate, this.endDate);
        chartCard.setTimeSeriesData(chartData, {
            series: currencyList.map((cur, idx) => ({
                label: currencyList.length === 1 ? 'Balance' : `Balance (${cur})`,
                key: `bal_${cur}`,
                color: CURRENCY_PALETTE[idx % CURRENCY_PALETTE.length],
                valueFormatter: (val) => this.formatCurrency(Number(val), cur)
            })),
            startDate: this.startDate,
            endDate: this.endDate,
            interval: 'daily',
            fill: currencyList.length === 1,
            yTickFormatter: formatTickCurrency
        });
    }

    loadCashflowChart() {
        const chartRow = this.querySelector('#finance-cashflow-chart-row');
        const chartCard = this.querySelector('chart-card[chart-id="finance-cashflow-chart"]');
        if (!chartRow || !chartCard) return;

        const {
            interval,
            startDate: resolvedStart,
            endDate: resolvedEnd,
            currencies,
            buckets
        } = dataRepository.getIncomeExpenseSeries({
            account: this.currentAccount,
            category: this.currentCategory,
            search: this.searchQuery,
            startDate: this.startDate,
            endDate: this.endDate
        });

        if (buckets.length === 0 || currencies.length === 0) {
            chartRow.hidden = true;
            return;
        }

        // Merge EUR into USD using the view's EUR:USD rate and plot Expenses as negative values (< 0).
        const mergedCurrenciesSet = new Set();
        for (let i = 0; i < currencies.length; i++) {
            const cur = currencies[i];
            mergedCurrenciesSet.add(cur === 'EUR' ? 'USD' : cur);
        }
        const mergedCurrencies = Array.from(mergedCurrenciesSet).sort((a, b) => (
            a === 'USD' ? -1 : b === 'USD' ? 1 : a.localeCompare(b)
        ));

        const mergedStats = {};
        for (let i = 0; i < mergedCurrencies.length; i++) {
            mergedStats[mergedCurrencies[i]] = { hasIncome: false, hasExpenses: false };
        }

        const mergedBuckets = buckets.map((b) => {
            const point = { timestamp: b.timestamp };
            for (let i = 0; i < mergedCurrencies.length; i++) {
                const cur = mergedCurrencies[i];
                let incMajor = 0;
                let expMajor = 0;
                if (cur === 'USD') {
                    incMajor = Number(b.inc_USD || 0) + Number(b.inc_EUR || 0) * this.eurUsdRate;
                    expMajor = Number(b.exp_USD || 0) + Number(b.exp_EUR || 0) * this.eurUsdRate;
                    incMajor = Math.round(incMajor * 100) / 100;
                    expMajor = Math.round(expMajor * 100) / 100;
                } else {
                    incMajor = Number(b[`inc_${cur}`] || 0);
                    expMajor = Number(b[`exp_${cur}`] || 0);
                }
                if (incMajor > 0) mergedStats[cur].hasIncome = true;
                if (expMajor > 0) mergedStats[cur].hasExpenses = true;
                point[`inc_${cur}`] = incMajor > 0 ? incMajor : 0;
                point[`exp_${cur}`] = expMajor > 0 ? -expMajor : 0;
            }
            return point;
        });

        const isSingleCurrency = mergedCurrencies.length === 1;
        const series = [];
        mergedCurrencies.forEach((cur, idx) => {
            const stat = mergedStats[cur];
            const includeIncome = isSingleCurrency || stat.hasIncome;
            const includeExpenses = isSingleCurrency || stat.hasExpenses;

            if (includeIncome) {
                series.push({
                    label: isSingleCurrency ? 'Income' : `Income (${cur})`,
                    key: `inc_${cur}`,
                    color: CASHFLOW_INCOME_PALETTE[idx % CASHFLOW_INCOME_PALETTE.length],
                    aggregation: 'sum',
                    valueFormatter: (val) => this.formatCurrency(Number(val), cur)
                });
            }
            if (includeExpenses) {
                series.push({
                    label: isSingleCurrency ? 'Expenses' : `Expenses (${cur})`,
                    key: `exp_${cur}`,
                    color: CASHFLOW_EXPENSE_PALETTE[idx % CASHFLOW_EXPENSE_PALETTE.length],
                    aggregation: 'sum',
                    valueFormatter: (val) => this.formatCurrency(Number(val), cur)
                });
            }
        });

        if (series.length === 0) {
            chartRow.hidden = true;
            return;
        }

        chartRow.hidden = false;
        const bucketsByTs = new Map(mergedBuckets.map(b => [b.timestamp, b]));
        const tooltipFooter = (tooltipItems) => {
            if (!tooltipItems || tooltipItems.length === 0) return '';
            const dataIndex = tooltipItems[0].dataIndex;
            const bucketTs = chartCard.timestamps?.[dataIndex];
            const point = bucketTs !== undefined ? bucketsByTs.get(bucketTs) : null;
            if (!point) return '';

            const netParts = [];
            for (let i = 0; i < mergedCurrencies.length; i++) {
                const cur = mergedCurrencies[i];
                const inc = Number(point[`inc_${cur}`] || 0);
                const exp = Number(point[`exp_${cur}`] || 0);
                if (inc > 0 && exp < 0) {
                    const net = Number((inc + exp).toFixed(6));
                    const sign = net > 0 ? '+' : '';
                    netParts.push(`${sign}${this.formatCurrency(net, cur)}`);
                }
            }
            return netParts.length > 0 ? `Net: ${netParts.join(' / ')}` : '';
        };

        const effectiveStart = this.startDate || resolvedStart;
        const effectiveEnd = this.endDate || resolvedEnd;
        const singleCur = isSingleCurrency ? mergedCurrencies[0] : null;

        chartCard.setDateRange(effectiveStart, effectiveEnd);
        chartCard.setTimeSeriesData(mergedBuckets, {
            type: 'bar',
            stacked: true,
            showZeroLine: true,
            series,
            startDate: effectiveStart,
            endDate: effectiveEnd,
            interval,
            aggregation: 'sum',
            showLegend: true,
            yTickFormatter: this._buildCurrencyTickFormatter(singleCur),
            tooltipFooter
        });
    }

    async loadTransactions() {
        const loadSeq = ++this._txLoadSeq;
        await this.showLoading();
        if (loadSeq !== this._txLoadSeq || !this.isConnected) return;

        try {
            const tableEl = this.querySelector('#finance-tx-table');
            const tbody = this.querySelector('#transaction-body');
            const summaryEl = this.querySelector('#finance-tx-summary');
            if (!tbody) return;

            const colCount = this._syncTableColumns(tableEl);

            tbody.replaceChildren();
            if (summaryEl) summaryEl.textContent = '';

            const tables = dataRepository.getTables();
            if (!tables.includes('transactions')) {
                this._teardownVirtualScroll();
                if (tableEl) tableEl.removeAttribute('aria-rowcount');
                tbody.innerHTML = `<tr><td colspan="${colCount}" class="text-center p-1">No transactions table found</td></tr>`;
                return;
            }

            const { scroller, directRenderMax } = this._getViewportMetrics();
            const blockSize = directRenderMax;

            const {
                rows: firstBlockRows,
                totalRows,
                allTimeRows = totalRows,
                allTimeMinDate = null,
                allTimeMaxDate = null,
                netByCurrency = []
            } = dataRepository.getTransactionsPage({
                account: this.currentAccount,
                category: this.currentCategory,
                search: this.searchQuery,
                startDate: this.startDate,
                endDate: this.endDate,
                page: 1,
                pageSize: blockSize
            });

            this._txTotalRows = totalRows;
            this._txBlockSize = blockSize;
            this._isVirtualized = totalRows > blockSize;
            this._txBlockCache = new Map([[0, firstBlockRows]]);
            this._txSearchTokens = tokenizeSearchQuery(this.searchQuery);
            this._renderedStart = -1;
            this._renderedEnd = -1;

            if (tableEl) {
                if (totalRows > 0) {
                    tableEl.setAttribute('aria-rowcount', String(totalRows + 1));
                } else {
                    tableEl.removeAttribute('aria-rowcount');
                }
            }

            // If the user was scrolled far down into a previous transaction list when changing
            // filters or time window, bring the top of the transaction table back into view.
            const txListEl = this.querySelector('.transaction-list');
            if (scroller && txListEl) {
                const scrollerTop = scroller.getBoundingClientRect().top;
                const listTop = txListEl.getBoundingClientRect().top;
                if (listTop < scrollerTop) {
                    scroller.scrollTop = Math.max(0, scroller.scrollTop + (listTop - scrollerTop) - 12);
                }
            }

            const isFiltered = Boolean(this.searchQuery.trim() || this.currentCategory);
            const hasOutOfRange = allTimeRows > totalRows;
            if (summaryEl) {
                if (totalRows === 0) {
                    if (hasOutOfRange) {
                        summaryEl.innerHTML = `${escapeHtml(`0 in date range (${allTimeRows.toLocaleString()} all time)`)} <button type="button" class="link-action-btn" data-action="show-all-time">Show all time</button>`;
                    } else {
                        summaryEl.textContent = isFiltered ? '0 matching transactions' : '';
                    }
                } else if (isFiltered && netByCurrency.length > 0) {
                    const mergedNetByCur = new Map();
                    for (const { currency, netCents } of netByCurrency) {
                        const cur = (currency || 'USD').toUpperCase();
                        const targetCur = cur === 'EUR' ? 'USD' : cur;
                        mergedNetByCur.set(targetCur, (mergedNetByCur.get(targetCur) || 0) + this._toMergedUsdCents(netCents, cur));
                    }
                    const netStr = Array.from(mergedNetByCur.entries())
                        .sort((a, b) => (a[0] === 'USD' ? -1 : b[0] === 'USD' ? 1 : a[0].localeCompare(b[0])))
                        .map(([cur, cents]) => {
                            const major = minorUnitsToMajor(cents, cur);
                            const sign = major > 0 ? '+' : '';
                            return `${sign}${this.formatCurrency(major, cur)}`;
                        })
                        .join(' / ');
                    const baseSummary = `${totalRows.toLocaleString()} matching${hasOutOfRange ? ` (${allTimeRows.toLocaleString()} all time)` : ''} · Net ${netStr}`;
                    if (hasOutOfRange) {
                        summaryEl.innerHTML = `${escapeHtml(baseSummary)} <button type="button" class="link-action-btn" data-action="show-all-time">Show all time</button>`;
                    } else {
                        summaryEl.textContent = baseSummary;
                    }
                } else {
                    const baseSummary = `${totalRows.toLocaleString()} transaction${totalRows === 1 ? '' : 's'}${hasOutOfRange ? ` in range (${allTimeRows.toLocaleString()} all time)` : ''}`;
                    if (hasOutOfRange) {
                        summaryEl.innerHTML = `${escapeHtml(baseSummary)} <button type="button" class="link-action-btn" data-action="show-all-time">Show all time</button>`;
                    } else {
                        summaryEl.textContent = baseSummary;
                    }
                }
            }

            if (totalRows === 0 || firstBlockRows.length === 0) {
                this._teardownVirtualScroll();
                if (allTimeRows > 0 && this.startDate && this.endDate) {
                    const spanHint = allTimeMinDate && allTimeMaxDate
                        ? ` from ${allTimeMinDate === allTimeMaxDate ? allTimeMinDate : `${allTimeMinDate} to ${allTimeMaxDate}`}`
                        : '';
                    const noun = isFiltered ? 'matching transaction' : 'transaction';
                    tbody.innerHTML = `
                        <tr>
                            <td colspan="${colCount}" class="text-center p-1">
                                <span>No ${isFiltered ? 'matching ' : ''}transactions in ${escapeHtml(this.startDate)} – ${escapeHtml(this.endDate)} (${allTimeRows.toLocaleString()} ${noun}${allTimeRows === 1 ? '' : 's'}${escapeHtml(spanHint)} outside this date range).</span>
                                <button type="button" class="secondary-btn text-small empty-range-action-btn" data-action="show-all-time">Show All Time</button>
                            </td>
                        </tr>
                    `;
                } else {
                    const msg = isFiltered ? 'No matching transactions found' : 'No transactions found';
                    tbody.innerHTML = `<tr><td colspan="${colCount}" class="text-center p-1">${escapeHtml(msg)}</td></tr>`;
                }
                return;
            }

            if (!this._isVirtualized) {
                this._teardownVirtualScroll();
                tbody.innerHTML = this._renderRowsHtml(firstBlockRows, 0);
                this._renderedStart = 0;
                this._renderedEnd = firstBlockRows.length;
                this._measureRowHeightIfNeeded(tbody);
                return;
            }

            this._setupVirtualScroll();
            this._updateVirtualWindow({ force: true });
        } finally {
            if (loadSeq === this._txLoadSeq) {
                this.hideLoading();
            }
        }
    }

    _setupVirtualScroll() {
        const scroller = this.getScrollContainer();
        if (this._scrollContainer && this._scrollContainer !== scroller) {
            this._teardownVirtualScroll();
        }
        if (scroller && !this._scrollContainer) {
            this._scrollContainer = scroller;
            scroller.addEventListener('scroll', this._onScroll, { passive: true });
            window.addEventListener('resize', this._onResize, { passive: true });
        }
    }

    _teardownVirtualScroll() {
        if (this._scrollRafId) {
            cancelAnimationFrame(this._scrollRafId);
            this._scrollRafId = 0;
        }
        if (this._scrollContainer) {
            this._scrollContainer.removeEventListener('scroll', this._onScroll);
            this._scrollContainer = null;
        }
        window.removeEventListener('resize', this._onResize);
    }

    _scheduleVirtualUpdate(force = false) {
        if (force) this._forceNextVirtualUpdate = true;
        if (this._scrollRafId) return;
        this._scrollRafId = requestAnimationFrame(() => {
            this._scrollRafId = 0;
            if (!this.isConnected) return;
            const shouldForce = Boolean(this._forceNextVirtualUpdate);
            this._forceNextVirtualUpdate = false;
            this._updateVirtualWindow({ force: shouldForce });
        });
    }

    _getRowsForRange(start, end) {
        const blockSize = this._txBlockSize;
        if (blockSize <= 0) return [];
        const firstBlock = Math.floor(start / blockSize);
        const lastBlock = Math.floor(Math.max(0, end - 1) / blockSize);

        for (let b = firstBlock; b <= lastBlock; b++) {
            if (!this._txBlockCache.has(b)) {
                const blockRows = dataRepository.getTransactionsSlice({
                    account: this.currentAccount,
                    category: this.currentCategory,
                    search: this.searchQuery,
                    startDate: this.startDate,
                    endDate: this.endDate,
                    offset: b * blockSize,
                    limit: blockSize
                });
                this._txBlockCache.set(b, blockRows);
                if (this._txBlockCache.size > TX_MAX_CACHED_BLOCKS) {
                    for (const key of this._txBlockCache.keys()) {
                        if (key !== 0 && (key < firstBlock || key > lastBlock)) {
                            this._txBlockCache.delete(key);
                            break;
                        }
                    }
                }
            }
        }

        const out = [];
        for (let idx = start; idx < end; idx++) {
            const b = Math.floor(idx / blockSize);
            const block = this._txBlockCache.get(b);
            const row = block ? block[idx - b * blockSize] : null;
            if (row) out.push(row);
        }
        return out;
    }

    _measureRowHeightIfNeeded(tbody) {
        if (this._measuredRowHeight > 0 || !tbody) return false;
        const realRows = tbody.querySelectorAll('tr:not(.tx-virtual-spacer)');
        if (realRows.length === 0) return false;
        const firstRect = realRows[0].getBoundingClientRect();
        const lastRect = realRows[realRows.length - 1].getBoundingClientRect();
        const measured = (lastRect.bottom - firstRect.top) / realRows.length;
        if (measured >= 18 && measured <= 220) {
            this._measuredRowHeight = measured;
            return true;
        }
        return false;
    }

    _updateVirtualWindow({ force = false } = {}) {
        const tbody = this.querySelector('#transaction-body');
        if (!tbody || !this._isVirtualized) return;

        const {
            scroller,
            rowHeight,
            viewportRows,
            overscanRows,
            rewindowMargin
        } = this._getViewportMetrics();

        let offsetInTbody = 0;
        if (scroller) {
            const scrollerRect = scroller.getBoundingClientRect();
            const tbodyRect = tbody.getBoundingClientRect();
            offsetInTbody = Math.max(0, scrollerRect.top - tbodyRect.top);
        }

        const firstVisible = Math.min(this._txTotalRows - 1, Math.max(0, Math.floor(offsetInTbody / rowHeight)));
        const visibleRows = viewportRows + 1;
        const lastVisible = Math.min(this._txTotalRows, firstVisible + visibleRows);

        if (!force && this._renderedStart >= 0) {
            const topOk = this._renderedStart === 0 || (firstVisible - this._renderedStart) >= rewindowMargin;
            const bottomOk = this._renderedEnd === this._txTotalRows || (this._renderedEnd - lastVisible) >= rewindowMargin;
            if (topOk && bottomOk) return;
        }

        const nextStart = Math.max(0, firstVisible - overscanRows);
        const nextEnd = Math.min(
            this._txTotalRows,
            Math.max(nextStart + visibleRows + overscanRows, lastVisible + overscanRows)
        );

        if (!force && nextStart === this._renderedStart && nextEnd === this._renderedEnd) return;

        const sliceRows = this._getRowsForRange(nextStart, nextEnd);
        const actualEnd = nextStart + sliceRows.length;
        const topPadPx = Math.round(nextStart * rowHeight);
        const bottomPadPx = Math.round(Math.max(0, this._txTotalRows - actualEnd) * rowHeight);

        const colCount = this._getColumnCount();
        const topSpacerHtml = topPadPx > 0
            ? `<tr class="tx-virtual-spacer" data-pos="top" aria-hidden="true"><td colspan="${colCount}" style="height:${topPadPx}px"></td></tr>`
            : '';
        const bottomSpacerHtml = bottomPadPx > 0
            ? `<tr class="tx-virtual-spacer" data-pos="bottom" aria-hidden="true"><td colspan="${colCount}" style="height:${bottomPadPx}px"></td></tr>`
            : '';

        tbody.innerHTML = topSpacerHtml + this._renderRowsHtml(sliceRows, nextStart) + bottomSpacerHtml;
        this._renderedStart = nextStart;
        this._renderedEnd = actualEnd;

        if (this._measureRowHeightIfNeeded(tbody)) {
            const refinedRowH = this._measuredRowHeight;
            const topTd = tbody.querySelector('tr.tx-virtual-spacer[data-pos="top"] > td');
            if (topTd) {
                topTd.style.height = `${Math.round(nextStart * refinedRowH)}px`;
            }
            const bottomTd = tbody.querySelector('tr.tx-virtual-spacer[data-pos="bottom"] > td');
            if (bottomTd) {
                bottomTd.style.height = `${Math.round(Math.max(0, this._txTotalRows - actualEnd) * refinedRowH)}px`;
            }
        }
    }

    _renderRowsHtml(transactions, startIndex = 0) {
        const searchTokens = this._txSearchTokens;
        const hl = (val) => highlightSearchHtml(val, searchTokens);
        const showAccountCol = this._isShowingAllAccounts();
        const chunks = new Array(transactions.length);

        for (let i = 0; i < transactions.length; i++) {
            const t = transactions[i];
            const dateHtml = hl(formatLocalDate(t.timestamp) || '');
            const descHtml = hl(t.description || 'Unknown');
            const catHtml = t.category
                ? ` <span class="tx-category-badge">${hl(t.category)}</span>`
                : '';
            const noteHtml = t.note
                ? ` <span class="timeline-inline-note">${hl(t.note)}</span>`
                : '';
            const acctInnerHtml = t.account
                ? `<button type="button" class="tx-account-filter-btn" data-account="${escapeHtml(t.account)}" title="Filter by ${escapeHtml(t.account)}">${hl(t.account)}</button>`
                : '';
            const acctCellHtml = showAccountCol
                ? `<td class="tx-account-cell">${acctInnerHtml}</td>`
                : '';
            const currency = (t.currency || 'USD').toUpperCase();
            const amount = minorUnitsToMajor(t.amount_cents, currency);
            const amountClass = amount >= 0 ? '' : 'accent-color';
            const formattedAmount = this.formatCurrency(amount, currency);

            chunks[i] = `<tr aria-rowindex="${startIndex + i + 2}">` +
                `<td class="tabular-date">${dateHtml}</td>` +
                `<td class="tx-desc-cell">${descHtml}${catHtml}${noteHtml}</td>` +
                acctCellHtml +
                `<td class="align-right ${amountClass}">${hl(formattedAmount)}</td>` +
                `</tr>`;
        }

        return chunks.join('');
    }

    updateMultiCurrencyAmount(id, currencyMap) {
        const el = this.querySelector(`#${id}`);
        if (!el) return;
        if (!currencyMap || currencyMap.size === 0) {
            el.textContent = this.formatCurrency(0, 'USD');
            return;
        }
        const ordered = Array.from(currencyMap.keys()).sort((a, b) => (a === 'USD' ? -1 : b === 'USD' ? 1 : a.localeCompare(b)));
        el.textContent = ordered
            .map(cur => this.formatCurrency(minorUnitsToMajor(currencyMap.get(cur) || 0, cur), cur))
            .join(' + ');
    }

    formatCurrency(amount, currency = 'USD') {
        const fmt = getCurrencyFormatter(currency);
        if (fmt) {
            return fmt.format(amount);
        }
        return `${amount.toFixed(2)} ${(currency || 'USD').toUpperCase()}`;
    }
}

customElements.define('finance-view', FinanceView);
