import * as dataRepository from '../services/data-repository.js';
import { DataView } from '../components/data-view/data-view.js';
import { ChartColors } from '../utils/style.js';
import { parseLocalDate, shiftLocalDays } from '../utils/day-range.js';

export class FinanceView extends DataView {
    constructor() {
        super();
        this.accounts = [];
        this.currentAccount = null;
    }

    connectedCallback() {
        super.connectedCallback();
        this.render();
    }

    async render() {
        this.innerHTML = '';
        const template = document.getElementById('finance-view-template');
        const content = template.content.cloneNode(true);
        this.appendChild(content);

        this.loadSummary();
        this.loadBalanceChart();
        this.loadTransactions();
    }

    onDateRangeChanged() {
        this.loadBalanceChart();
        this.loadTransactions();
    }

    async loadSummary() {
        const tables = dataRepository.getTables();

        if (tables.includes('accounts')) {
            const accounts = dataRepository.getAccounts();
            this.accounts = accounts;

            let totalCents = 0;
            let retirementCents = 0;
            let sellCents = 0;

            accounts.forEach(acc => {
                const cents = acc.balance_cents !== undefined && acc.balance_cents !== null
                    ? Number(acc.balance_cents)
                    : 0;
                const type = (acc.type || '').toLowerCase();
                const name = (acc.name || '').toLowerCase();

                if (type.includes('retirement') || name.includes('pension')) {
                    retirementCents += cents;
                } else if (type.includes('sell') || name.includes('stock') || name.includes('crypto')) {
                    sellCents += cents;
                    totalCents += cents;
                } else {
                    totalCents += cents;
                }
            });

            this.updateAmount('total-money', totalCents / 100);
            this.updateAmount('retirement-money', retirementCents / 100);
            this.updateAmount('sell-money', sellCents / 100);

            const select = this.querySelector('#finance-account-select');
            accounts.forEach(acc => {
                const opt = document.createElement('option');
                opt.value = acc.id;
                opt.textContent = acc.account_number ? `${acc.name} (${acc.account_number})` : acc.name;
                select.appendChild(opt);
            });

            select.addEventListener('change', (e) => {
                this.currentAccount = e.target.value ? Number(e.target.value) : null;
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

        // Fetch all snapshots for the selected account(s) up through endDate so
        // opening balances prior to startDate carry forward across non-transaction days.
        const allSnapshots = dataRepository.getAccountBalances({
            accountId: this.currentAccount
        });

        if (allSnapshots.length === 0) {
            chartRow.hidden = true;
            return;
        }

        const rangeStartTs = this.startDate
            ? parseLocalDate(this.startDate).getTime()
            : new Date(allSnapshots[0].timestamp).setHours(0, 0, 0, 0);
        const rangeEndDate = this.endDate
            ? parseLocalDate(this.endDate)
            : new Date(allSnapshots[allSnapshots.length - 1].timestamp);
        rangeEndDate.setHours(0, 0, 0, 0);
        const lastSnapDayTs = new Date(allSnapshots[allSnapshots.length - 1].timestamp).setHours(0, 0, 0, 0);
        const effectiveEndDayTs = Math.min(rangeEndDate.getTime(), lastSnapDayTs);

        // Group snapshots by account_id sorted chronologically
        const byAccount = new Map();
        for (const snap of allSnapshots) {
            if (!byAccount.has(snap.account_id)) byAccount.set(snap.account_id, []);
            byAccount.get(snap.account_id).push(snap);
        }

        const pointers = new Map();
        const currentBalances = new Map();
        for (const [accId, list] of byAccount.entries()) {
            pointers.set(accId, 0);
            list.sort((a, b) => a.timestamp - b.timestamp);
        }

        const chartData = [];
        const firstSnapDayTs = new Date(allSnapshots[0].timestamp).setHours(0, 0, 0, 0);
        const walkStartTs = Math.min(rangeStartTs, firstSnapDayTs);

        for (let dayTs = walkStartTs; dayTs <= effectiveEndDayTs; dayTs = shiftLocalDays(dayTs, 1)) {
            const nextDayTs = shiftLocalDays(dayTs, 1);
            for (const [accId, list] of byAccount.entries()) {
                let idx = pointers.get(accId);
                while (idx < list.length && list[idx].timestamp < nextDayTs) {
                    currentBalances.set(accId, Number(list[idx].balance_cents || 0));
                    idx++;
                }
                pointers.set(accId, idx);
            }

            if (dayTs >= rangeStartTs && currentBalances.size > 0) {
                let totalCents = 0;
                for (const cents of currentBalances.values()) {
                    totalCents += cents;
                }
                chartData.push({
                    timestamp: dayTs,
                    balance_dollars: Math.round(totalCents) / 100
                });
            }
        }

        if (chartData.length === 0) {
            chartRow.hidden = true;
            return;
        }

        chartRow.hidden = false;
        chartCard.setDateRange(this.startDate, this.endDate);
        chartCard.setTimeSeriesData(chartData, {
            series: [{ label: 'Balance ($)', key: 'balance_dollars', color: ChartColors.Green }],
            startDate: this.startDate,
            endDate: this.endDate,
            interval: 'daily',
            fill: true
        });
    }

    async loadTransactions() {
        await this.showLoading();
        try {
            const tbody = this.querySelector('#transaction-body');
            tbody.innerHTML = '';

            const tables = dataRepository.getTables();
            if (!tables.includes('transactions')) {
                tbody.innerHTML = '<tr><td colspan="3" class="text-center p-1">No transactions table found</td></tr>';
                return;
            }

            const transactions = dataRepository.getTransactions({
                accountId: this.currentAccount,
                startDate: this.startDate,
                endDate: this.endDate,
                limit: 50
            });

            if (transactions.length === 0) {
                tbody.innerHTML = '<tr><td colspan="3" class="text-center p-1">No transactions found</td></tr>';
                return;
            }

            tbody.innerHTML = transactions.map(t => {
                const date = new Date(t.timestamp).toLocaleDateString();
                const desc = t.description || 'Unknown';
                const amount = (Number(t.amount_cents || 0)) / 100;
                const amountClass = amount >= 0 ? '' : 'accent-color';
                const currency = t.currency || 'USD';

                return `
                    <tr>
                        <td>${date}</td>
                        <td>${desc}</td>
                        <td class="align-right ${amountClass}">
                            ${this.formatCurrency(amount, currency)}
                        </td>
                    </tr>
                `;
            }).join('');
        } finally {
            this.hideLoading();
        }
    }

    updateAmount(id, amount, currency = 'USD') {
        const el = this.querySelector(`#${id}`);
        if (el) el.textContent = this.formatCurrency(amount, currency);
    }

    formatCurrency(amount, currency = 'USD') {
        return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(amount);
    }
}

customElements.define('finance-view', FinanceView);
