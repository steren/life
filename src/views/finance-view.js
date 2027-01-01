import * as dataRepository from '../services/data-repository.js';
import { DataView } from '../components/data-view/data-view.js';
import { ChartColors } from '../utils/style.js';
import { formatLocalDate, parseLocalDate, shiftLocalDays } from '../utils/day-range.js';
import { minorUnitsToMajor } from '../utils/currency.js';
import { escapeHtml } from '../utils/html.js';
import { highlightSearchHtml, tokenizeSearchQuery } from '../utils/search.js';

const TX_PAGE_SIZE = 50;
const CURRENCY_PALETTE = [
    ChartColors.Green,
    ChartColors.Cyan,
    ChartColors.Blue,
    ChartColors.Orange,
    ChartColors.Magenta
];

export class FinanceView extends DataView {
    constructor() {
        super();
        this.accounts = [];
        this.currentAccount = null;
        this.currentCategory = '';
        this.searchQuery = '';
        this.txPage = 1;
        this.txPageCount = 1;
        this._searchDebounceTimer = null;
    }

    connectedCallback() {
        super.connectedCallback();
        this.render();
    }

    disconnectedCallback() {
        clearTimeout(this._searchDebounceTimer);
        super.disconnectedCallback();
    }

    async render() {
        this.innerHTML = '';
        const template = document.getElementById('finance-view-template');
        const content = template.content.cloneNode(true);
        this.appendChild(content);

        const prevBtn = this.querySelector('#finance-page-prev');
        const nextBtn = this.querySelector('#finance-page-next');
        if (prevBtn) prevBtn.addEventListener('click', () => this.goToTxPage(this.txPage - 1));
        if (nextBtn) nextBtn.addEventListener('click', () => this.goToTxPage(this.txPage + 1));

        const catSelect = this.querySelector('#finance-category-select');
        if (catSelect) {
            catSelect.addEventListener('change', (e) => {
                this.currentCategory = e.target.value || '';
                this.txPage = 1;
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
                    this.txPage = 1;
                    this.loadTransactions();
                };
                if (!next.trim()) {
                    apply();
                } else {
                    this._searchDebounceTimer = setTimeout(apply, 120);
                }
            });
        }

        this.loadSummary();
        this.populateCategoryOptions();
        this.loadBalanceChart();
        await this.loadTransactions();
    }

    applyExternalSearch({ query = '', accountId = null } = {}) {
        const select = this.querySelector('#finance-account-select');
        if (accountId !== null && accountId !== undefined && select) {
            const strId = String(accountId);
            if (Array.from(select.options).some(opt => opt.value === strId)) {
                this.currentAccount = Number(accountId);
                select.value = strId;
            }
        }
        this.currentCategory = '';
        const catSelect = this.querySelector('#finance-category-select');
        if (catSelect) catSelect.value = '';

        this.searchQuery = String(query || '').trim();
        const searchInput = this.querySelector('#finance-search-input');
        if (searchInput) searchInput.value = this.searchQuery;

        this.txPage = 1;
        this.populateCategoryOptions();
        this.loadBalanceChart();
        this.loadTransactions();
    }

    populateCategoryOptions() {
        const catSelect = this.querySelector('#finance-category-select');
        if (!catSelect) return;

        const categories = dataRepository.getTransactionCategories({ accountId: this.currentAccount });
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
        this.txPage = 1;
        this.loadBalanceChart();
        this.loadTransactions();
    }

    goToTxPage(page) {
        if (page < 1 || page > this.txPageCount) return;
        this.txPage = page;
        this.loadTransactions();
    }

    async loadSummary() {
        const tables = dataRepository.getTables();

        if (tables.includes('accounts')) {
            const accounts = dataRepository.getAccounts();
            this.accounts = accounts;

            // Group balances by ISO currency code so mixed currencies are never erroneously summed
            const totalByCurrency = new Map();
            const retirementByCurrency = new Map();
            const sellByCurrency = new Map();

            const addCents = (map, currency, cents) => {
                map.set(currency, (map.get(currency) || 0) + cents);
            };

            accounts.forEach(acc => {
                const cents = acc.balance_cents !== undefined && acc.balance_cents !== null
                    ? Number(acc.balance_cents)
                    : 0;
                const currency = (acc.currency || 'USD').toUpperCase();
                const type = (acc.type || '').toLowerCase();
                const name = (acc.name || '').toLowerCase();

                if (type.includes('retirement') || name.includes('pension')) {
                    addCents(retirementByCurrency, currency, cents);
                } else if (type.includes('sell') || name.includes('stock') || name.includes('crypto')) {
                    addCents(sellByCurrency, currency, cents);
                    addCents(totalByCurrency, currency, cents);
                } else {
                    addCents(totalByCurrency, currency, cents);
                }
            });

            this.updateMultiCurrencyAmount('total-money', totalByCurrency);
            this.updateMultiCurrencyAmount('retirement-money', retirementByCurrency);
            this.updateMultiCurrencyAmount('sell-money', sellByCurrency);

            const select = this.querySelector('#finance-account-select');
            const txCounts = dataRepository.getAccountTransactionCounts();
            accounts.forEach(acc => {
                const opt = document.createElement('option');
                opt.value = acc.id;
                const baseLabel = acc.account_number ? `${acc.name} (${acc.account_number})` : acc.name;
                const txCount = txCounts.get(Number(acc.id)) || 0;
                opt.textContent = txCount > 0 ? `${baseLabel} · ${txCount.toLocaleString()}` : baseLabel;
                select.appendChild(opt);
            });

            select.addEventListener('change', (e) => {
                this.currentAccount = e.target.value ? Number(e.target.value) : null;
                this.txPage = 1;
                this.populateCategoryOptions();
                this.loadBalanceChart();
                this.loadTransactions();
            });
        } else {
            this.querySelector('#total-money').textContent = 'No data';
            this.querySelector('#retirement-money').textContent = 'No data';
            this.querySelector('#sell-money').textContent = 'No data';
        }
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

        const allSnapshots = dataRepository.getAccountBalancesWindow({
            accountId: this.currentAccount,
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

        const accountCurrencyMap = new Map();
        this.accounts.forEach(a => accountCurrencyMap.set(a.id, (a.currency || 'USD').toUpperCase()));

        const byAccount = new Map();
        const currencies = new Set();
        for (const snap of allSnapshots) {
            const cur = (snap.currency || accountCurrencyMap.get(snap.account_id) || 'USD').toUpperCase();
            currencies.add(cur);
            if (!byAccount.has(snap.account_id)) byAccount.set(snap.account_id, { currency: cur, list: [] });
            byAccount.get(snap.account_id).list.push(snap);
        }

        const pointers = new Map();
        const currentBalances = new Map(); // account_id -> { currency, cents }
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

        const currencyList = Array.from(currencies).sort();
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
                    sumsByCur[currency] = (sumsByCur[currency] || 0) + cents;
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
        const formatTickCurrency = singleCur
            ? (val) => {
                if (val === null || val === undefined || Number.isNaN(Number(val))) return '';
                try {
                    return new Intl.NumberFormat('en-US', {
                        style: 'currency',
                        currency: singleCur,
                        maximumFractionDigits: Number.isInteger(Number(val)) ? 0 : 2
                    }).format(Number(val));
                } catch {
                    return `${Number(val).toLocaleString('en-US')} ${singleCur}`;
                }
            }
            : null;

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

    async loadTransactions() {
        await this.showLoading();
        try {
            const tbody = this.querySelector('#transaction-body');
            const summaryEl = this.querySelector('#finance-tx-summary');
            tbody.innerHTML = '';
            if (summaryEl) summaryEl.textContent = '';

            const tables = dataRepository.getTables();
            if (!tables.includes('transactions')) {
                tbody.innerHTML = '<tr><td colspan="3" class="text-center p-1">No transactions table found</td></tr>';
                this.renderPagination(1);
                return;
            }

            const {
                rows: transactions,
                totalRows,
                allTimeRows = totalRows,
                allTimeMinDate = null,
                allTimeMaxDate = null,
                page,
                pageCount,
                netByCurrency = []
            } = dataRepository.getTransactionsPage({
                accountId: this.currentAccount,
                category: this.currentCategory,
                search: this.searchQuery,
                startDate: this.startDate,
                endDate: this.endDate,
                page: this.txPage,
                pageSize: TX_PAGE_SIZE
            });

            this.txPage = page;
            this.txPageCount = pageCount;
            this.renderPagination(pageCount);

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
                    const netStr = netByCurrency
                        .map(({ currency, netCents }) => {
                            const major = minorUnitsToMajor(netCents, currency);
                            const sign = major > 0 ? '+' : '';
                            return `${sign}${this.formatCurrency(major, currency)}`;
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

            if (transactions.length === 0) {
                if (allTimeRows > 0 && this.startDate && this.endDate) {
                    const spanHint = allTimeMinDate && allTimeMaxDate
                        ? ` from ${allTimeMinDate === allTimeMaxDate ? allTimeMinDate : `${allTimeMinDate} to ${allTimeMaxDate}`}`
                        : '';
                    const noun = isFiltered ? 'matching transaction' : 'transaction';
                    tbody.innerHTML = `
                        <tr>
                            <td colspan="3" class="text-center p-1">
                                <span>No ${isFiltered ? 'matching ' : ''}transactions in ${escapeHtml(this.startDate)} – ${escapeHtml(this.endDate)} (${allTimeRows.toLocaleString()} ${noun}${allTimeRows === 1 ? '' : 's'}${escapeHtml(spanHint)} outside this date range).</span>
                                <button type="button" class="secondary-btn text-small empty-range-action-btn" data-action="show-all-time">Show All Time</button>
                            </td>
                        </tr>
                    `;
                } else {
                    const msg = isFiltered ? 'No matching transactions found' : 'No transactions found';
                    tbody.innerHTML = `<tr><td colspan="3" class="text-center p-1">${escapeHtml(msg)}</td></tr>`;
                }
                return;
            }

            const searchTokens = tokenizeSearchQuery(this.searchQuery);
            const hl = (val) => highlightSearchHtml(val, searchTokens);

            tbody.innerHTML = transactions.map(t => {
                const dateHtml = hl(formatLocalDate(t.timestamp) || '');
                const descHtml = hl(t.description || 'Unknown');
                const catHtml = t.category
                    ? ` <span class="tx-category-badge">${hl(t.category)}</span>`
                    : '';
                const noteHtml = t.note
                    ? ` <span class="timeline-inline-note">${hl(t.note)}</span>`
                    : '';
                const currency = (t.currency || 'USD').toUpperCase();
                const amount = minorUnitsToMajor(t.amount_cents, currency);
                const amountClass = amount >= 0 ? '' : 'accent-color';
                const formattedAmount = this.formatCurrency(amount, currency);

                return `
                    <tr>
                        <td class="tabular-date">${dateHtml}</td>
                        <td>${descHtml}${catHtml}${noteHtml}</td>
                        <td class="align-right ${amountClass}">
                            ${hl(formattedAmount)}
                        </td>
                    </tr>
                `;
            }).join('');
        } finally {
            this.hideLoading();
        }
    }

    renderPagination(pageCount) {
        const pagination = this.querySelector('#finance-pagination');
        const prevBtn = this.querySelector('#finance-page-prev');
        const nextBtn = this.querySelector('#finance-page-next');
        const label = this.querySelector('#finance-page-label');
        if (!pagination || !prevBtn || !nextBtn || !label) return;

        pagination.hidden = pageCount <= 1;
        label.textContent = `Page ${this.txPage} of ${pageCount}`;
        prevBtn.disabled = this.txPage <= 1;
        nextBtn.disabled = this.txPage >= pageCount;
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
        try {
            return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(amount);
        } catch {
            return `${amount.toFixed(2)} ${currency}`;
        }
    }
}

customElements.define('finance-view', FinanceView);
