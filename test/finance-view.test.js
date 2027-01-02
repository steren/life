import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import * as nodeModule from 'node:module';

const CHART_STUB_URL = 'data:text/javascript,export default class Chart { constructor(canvas, config) { this.canvas = canvas; this.config = config; this.data = config.data; this.options = config.options; this.tooltip = { _active: [], setActiveElements(els) { this._active = els; } }; } update() {} destroy() {} isDatasetVisible() { return true; } }';
if (typeof nodeModule.registerHooks === 'function') {
    nodeModule.registerHooks({
        resolve(specifier, context, nextResolve) {
            if (specifier === 'chart.js') {
                return { shortCircuit: true, url: CHART_STUB_URL };
            }
            return nextResolve(specifier, context);
        }
    });
} else {
    nodeModule.register(`data:text/javascript,${encodeURIComponent(`
export async function resolve(specifier, context, nextResolve) {
    if (specifier === 'chart.js') {
        return { shortCircuit: true, url: ${JSON.stringify(CHART_STUB_URL)} };
    }
    return nextResolve(specifier, context);
}
`)}`);
}

import { dbService } from '../src/db.js';
import * as dataRepository from '../src/services/data-repository.js';

// Minimal DOM custom-element shim so FinanceView / ChartCard / DataView load cleanly in Node.js.
if (typeof globalThis.HTMLElement === 'undefined') {
    globalThis.HTMLElement = class HTMLElement {
        constructor() {
            this.isConnected = true;
            this._attrs = new Map();
            this.innerHTML = '';
        }
        setAttribute(k, v) { this._attrs.set(k, String(v)); }
        getAttribute(k) { return this._attrs.has(k) ? this._attrs.get(k) : null; }
        hasAttribute(k) { return this._attrs.has(k); }
        removeAttribute(k) { this._attrs.delete(k); }
        addEventListener() {}
        removeEventListener() {}
        dispatchEvent() { return true; }
        querySelector(sel) {
            if (sel === 'canvas') return { getContext: () => ({}) };
            return null;
        }
        querySelectorAll() { return []; }
        closest() { return null; }
        replaceChildren() { this.innerHTML = ''; }
    };
}
if (typeof globalThis.customElements === 'undefined') {
    const registry = new Map();
    globalThis.customElements = {
        define(name, ctor) { registry.set(name, ctor); },
        get(name) { return registry.get(name); }
    };
}
if (typeof globalThis.document === 'undefined') {
    globalThis.document = {
        body: {},
        documentElement: {}
    };
}
if (typeof globalThis.window === 'undefined') {
    globalThis.window = {
        innerHeight: 800,
        addEventListener() {},
        removeEventListener() {}
    };
}

const { ChartCard } = await import('../src/components/chart-card/chart-card.js');
const { FinanceView } = await import('../src/views/finance-view.js');

function createMockTableDom() {
    const makeTh = (className, text) => ({
        tagName: 'TH',
        scope: 'col',
        className,
        textContent: text,
        parentNode: null,
        remove() {
            if (this.parentNode) {
                const idx = this.parentNode.children.indexOf(this);
                if (idx >= 0) this.parentNode.children.splice(idx, 1);
                this.parentNode = null;
            }
        }
    });

    const doc = {
        createElement(tag) {
            return makeTh('', tag.toUpperCase());
        }
    };

    const headerRow = {
        ownerDocument: doc,
        children: [],
        appendChild(child) {
            child.parentNode = this;
            this.children.push(child);
            return child;
        },
        insertBefore(newNode, refNode) {
            newNode.parentNode = this;
            if (!refNode) {
                this.children.push(newNode);
                return newNode;
            }
            const idx = this.children.indexOf(refNode);
            if (idx >= 0) {
                this.children.splice(idx, 0, newNode);
            } else {
                this.children.push(newNode);
            }
            return newNode;
        },
        querySelector(sel) {
            const cls = sel.startsWith('.') ? sel.slice(1) : '';
            return this.children.find(c => c.className.split(/\s+/).includes(cls)) || null;
        }
    };

    headerRow.appendChild(makeTh('tx-col-date', 'Date'));
    headerRow.appendChild(makeTh('tx-col-desc', 'Description'));
    headerRow.appendChild(makeTh('tx-col-account', 'Account'));
    headerRow.appendChild(makeTh('tx-col-amount align-right', 'Amount'));

    const classes = new Set(['data-table', 'finance-tx-table', 'has-account-col']);
    const attrs = new Map();
    const tableEl = {
        classList: {
            toggle(cls, force) {
                const add = force !== undefined ? Boolean(force) : !classes.has(cls);
                if (add) classes.add(cls);
                else classes.delete(cls);
                return add;
            },
            contains(cls) {
                return classes.has(cls);
            }
        },
        setAttribute(k, v) { attrs.set(k, String(v)); },
        getAttribute(k) { return attrs.get(k) ?? null; },
        removeAttribute(k) { attrs.delete(k); },
        querySelector(sel) {
            if (sel === '#finance-tx-header-row' || sel === 'thead tr') return headerRow;
            return null;
        }
    };

    const tbody = {
        innerHTML: '',
        replaceChildren() { this.innerHTML = ''; },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        getBoundingClientRect() { return { top: 0, bottom: 0 }; }
    };

    const summaryEl = {
        textContent: '',
        innerHTML: ''
    };

    const accountSelect = {
        value: '',
        options: []
    };

    return { tableEl, headerRow, tbody, summaryEl, accountSelect };
}

function attachMockDom(view, dom) {
    view.isConnected = true;
    view.querySelector = (sel) => {
        if (sel === '#finance-tx-table') return dom.tableEl;
        if (sel === '#transaction-body') return dom.tbody;
        if (sel === '#finance-tx-summary') return dom.summaryEl;
        if (sel === '#finance-account-select') return dom.accountSelect;
        return null;
    };
    view.getScrollContainer = () => ({
        clientHeight: 350,
        scrollTop: 0,
        addEventListener() {},
        removeEventListener() {},
        getBoundingClientRect() { return { top: 0, bottom: 350 }; }
    });
}

after(() => {
    dbService.close();
});

describe('FinanceView transaction table Account column', () => {
    it('defines Date, Description, Account, and Amount headers in index.html finance-view-template', () => {
        const root = path.resolve(import.meta.dirname, '..');
        const html = fs.readFileSync(path.join(root, 'index.html'), 'utf-8');
        const tplMatch = html.match(/<template id="finance-view-template">([\s\S]*?)<\/template>/);
        assert.ok(tplMatch, 'finance-view-template must exist in index.html');

        const tableMatch = tplMatch[1].match(/<table[^>]*id="finance-tx-table"[^>]*>([\s\S]*?)<\/table>/);
        assert.ok(tableMatch, 'finance-tx-table must exist inside finance-view-template');

        const headers = Array.from(tableMatch[1].matchAll(/<th\b[^>]*>([^<]+)<\/th>/g)).map(m => m[1].trim());
        assert.deepStrictEqual(headers, ['Date', 'Description', 'Account', 'Amount']);
    });

    it('renders Account as its own column when displaying All Accounts and omits it for a single account', async () => {
        await dbService.connectBytes(null);
        const ts1 = new Date(2025, 4, 15, 12, 0, 0).getTime();
        const ts2 = new Date(2025, 4, 16, 12, 0, 0).getTime();
        const ts3 = new Date(2025, 4, 17, 12, 0, 0).getTime();

        dbService.query(
            `INSERT INTO transactions (timestamp, account, amount_cents, currency, description, category, note, source)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?),
                    (?, ?, ?, ?, ?, ?, ?, ?),
                    (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                ts1, 'SFCU ******3444', -650, 'USD', 'Blue Bottle Coffee', 'Dining', 'oat latte', 'sfcu',
                ts2, 'Société Générale (00050987654)', -4250, 'EUR', 'Boulangerie <Paris>', 'Food', null, 'sg',
                ts3, null, -1200, 'USD', 'Cash Tip', null, null, 'manual'
            ]
        );

        const view = new FinanceView();
        const dom = createMockTableDom();
        attachMockDom(view, dom);

        // 1. All Accounts (default currentAccount === '')
        view.currentAccount = '';
        view.searchQuery = 'Société';
        await view.loadTransactions();

        assert.strictEqual(dom.tableEl.classList.contains('has-account-col'), true);
        assert.deepStrictEqual(
            dom.headerRow.children.map(th => th.textContent),
            ['Date', 'Description', 'Account', 'Amount']
        );
        // Filtered row highlights Account inside its clickable button in td.tx-account-cell
        assert.match(
            dom.tbody.innerHTML,
            /<td class="tx-account-cell"><button type="button" class="tx-account-filter-btn" data-account="Société Générale \(00050987654\)" title="Filter by Société Générale \(00050987654\)"><mark class="search-highlight">Société<\/mark> Générale \(00050987654\)<\/button><\/td>/
        );
        assert.match(dom.tbody.innerHTML, /Boulangerie &lt;Paris&gt;/);

        // Clear search so all 3 rows render (including null-account row)
        view.searchQuery = '';
        await view.loadTransactions();
        const allAccountRows = Array.from(dom.tbody.innerHTML.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g));
        assert.strictEqual(allAccountRows.length, 3);
        for (const [, rowInner] of allAccountRows) {
            const tdCount = Array.from(rowInner.matchAll(/<td\b/g)).length;
            assert.strictEqual(tdCount, 4, 'Every row in All Accounts view must have 4 <td> cells');
        }
        // Null account renders an empty Account cell to preserve 4-column alignment
        assert.ok(dom.tbody.innerHTML.includes('<td class="tx-account-cell"></td>'));
        // Category badge and note remain in Description cell, without duplicating account as a badge
        assert.ok(dom.tbody.innerHTML.includes('<span class="tx-category-badge">Dining</span>'));
        assert.ok(dom.tbody.innerHTML.includes('<span class="timeline-inline-note">oat latte</span>'));
        assert.ok(!dom.tbody.innerHTML.includes('<span class="tx-category-badge">SFCU ******3444</span>'));

        // 2. Single account selected -> 3 columns (Date, Description, Amount)
        view._measuredRowHeight = 38;
        view.currentAccount = 'SFCU ******3444';
        await view.loadTransactions();

        assert.strictEqual(view._measuredRowHeight, 0, 'Switching column count resets cached row height measurement');
        assert.strictEqual(dom.tableEl.classList.contains('has-account-col'), false);
        assert.deepStrictEqual(
            dom.headerRow.children.map(th => th.textContent),
            ['Date', 'Description', 'Amount']
        );
        const singleAccountRows = Array.from(dom.tbody.innerHTML.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g));
        assert.strictEqual(singleAccountRows.length, 1);
        assert.strictEqual(Array.from(singleAccountRows[0][1].matchAll(/<td\b/g)).length, 3);
        assert.ok(!dom.tbody.innerHTML.includes('tx-account-cell'));

        // 3. Empty state colspans match active column count (3 for single account, 4 for All Accounts)
        view.searchQuery = 'nonexistent-merchant-xyz';
        await view.loadTransactions();
        assert.match(dom.tbody.innerHTML, /<td colspan="3"/);

        // 4. Switching back to All Accounts restores Account header before Amount and uses colspan="4"
        view.currentAccount = '';
        await view.loadTransactions();
        assert.strictEqual(dom.tableEl.classList.contains('has-account-col'), true);
        assert.deepStrictEqual(
            dom.headerRow.children.map(th => th.textContent),
            ['Date', 'Description', 'Account', 'Amount']
        );
        assert.match(dom.tbody.innerHTML, /<td colspan="4"/);
    });

    it('uses matching colspan on virtualized scroll spacers for All Accounts (4) vs single account (3)', async () => {
        await dbService.connectBytes(null);
        const baseTs = new Date(2025, 0, 1, 12, 0, 0).getTime();
        const scope = dbService.createStatementScope();
        dbService.query('BEGIN TRANSACTION');
        for (let i = 0; i < 120; i++) {
            scope.run(
                'INSERT INTO transactions (timestamp, account, amount_cents, currency, description, source) VALUES (?, ?, ?, ?, ?, ?)',
                [baseTs + i * 3600000, i % 2 === 0 ? 'Checking' : 'Amex', -(100 + i), 'USD', `Item #${i}`, 'sfcu']
            );
        }
        dbService.query('COMMIT');
        scope.close();

        const view = new FinanceView();
        const dom = createMockTableDom();
        attachMockDom(view, dom);

        // Viewport 350px / 35px = 10 rows -> directRenderMax = 50 -> 120 rows activates virtualization
        view.currentAccount = '';
        await view.loadTransactions();
        assert.strictEqual(view._isVirtualized, true);
        assert.match(dom.tbody.innerHTML, /class="tx-virtual-spacer"[^>]*><td colspan="4"/);

        view.currentAccount = 'Checking';
        await view.loadTransactions();
        assert.strictEqual(view._isVirtualized, true);
        assert.match(dom.tbody.innerHTML, /class="tx-virtual-spacer"[^>]*><td colspan="3"/);
    });

    it('filters by account when clicking an account button in the Account column', async () => {
        await dbService.connectBytes(null);
        const ts1 = new Date(2025, 5, 10, 12, 0, 0).getTime();
        const ts2 = new Date(2025, 5, 11, 12, 0, 0).getTime();

        dbService.query(
            `INSERT INTO transactions (timestamp, account, amount_cents, currency, description, source)
             VALUES (?, ?, ?, ?, ?, ?),
                    (?, ?, ?, ?, ?, ?)`,
            [
                ts1, 'American Express (-21004)', -2499, 'USD', 'Bookstore', 'amex',
                ts2, 'SFCU & Savings "Primary"', -850, 'USD', 'Cafe', 'sfcu'
            ]
        );

        const view = new FinanceView();
        const dom = createMockTableDom();
        attachMockDom(view, dom);

        await view.loadTransactions();
        assert.ok(dom.tbody.innerHTML.includes('data-account="SFCU &amp; Savings &quot;Primary&quot;"'));

        // Simulate clicking inside the button (e.g. directly or on a nested <mark> element)
        const clickedBtn = {
            getAttribute(attr) {
                return attr === 'data-account' ? 'SFCU & Savings "Primary"' : null;
            }
        };
        const nestedTarget = {
            closest(sel) {
                return sel === '.tx-account-filter-btn' ? clickedBtn : null;
            }
        };

        await view._handleTransactionTableClick({ target: nestedTarget });

        assert.strictEqual(view.currentAccount, 'SFCU & Savings "Primary"');
        assert.strictEqual(dom.accountSelect.value, 'SFCU & Savings "Primary"');
        assert.strictEqual(dom.tableEl.classList.contains('has-account-col'), false);
        assert.ok(dom.tbody.innerHTML.includes('Cafe'));
        assert.ok(!dom.tbody.innerHTML.includes('Bookstore'));
    });
});

describe('FinanceView Income & Expenses chart and transfer exclusion', () => {
    it('declares EUR:USD input and finance-cashflow-chart in index.html finance-view-template', () => {
        const root = path.resolve(import.meta.dirname, '..');
        const html = fs.readFileSync(path.join(root, 'index.html'), 'utf-8');
        const tplMatch = html.match(/<template id="finance-view-template">([\s\S]*?)<\/template>/);
        assert.ok(tplMatch, 'finance-view-template must exist in index.html');
        assert.match(tplMatch[1], /id="finance-eur-usd-input"/);
        assert.match(tplMatch[1], />EUR:USD<\/label>/);
        assert.match(tplMatch[1], /id="finance-cashflow-chart-row"/);
        assert.match(tplMatch[1], /<chart-card[^>]*title="Income &amp; Expenses"|<chart-card[^>]*title="Income & Expenses"/);
        assert.match(tplMatch[1], /chart-id="finance-cashflow-chart"/);
    });

    it('sums monthly for wide windows and daily when the time window is close to a month', async () => {
        await dbService.connectBytes(null);
        const rows = [
            // Nov 2025
            [new Date(2025, 10, 15, 12, 0, 0).getTime(), 'Checking', 250000, 'USD', 'Payroll Nov', 'Income'],
            [new Date(2025, 10, 20, 12, 0, 0).getTime(), 'Checking', -8500, 'USD', 'Groceries', 'Food'],
            // Dec 2025
            [new Date(2025, 11, 1, 9, 0, 0).getTime(), 'Checking', 250000, 'USD', 'Payroll Dec 1', 'Income'],
            [new Date(2025, 11, 1, 14, 0, 0).getTime(), 'Checking', -180000, 'USD', 'Rent', 'Housing'],
            [new Date(2025, 11, 15, 9, 0, 0).getTime(), 'Checking', 250000, 'USD', 'Payroll Dec 15', 'Income'],
            [new Date(2025, 11, 18, 18, 30, 0).getTime(), 'Amex', -4250, 'USD', 'Bakery', 'Food']
        ];
        for (const r of rows) {
            dbService.query(
                'INSERT INTO transactions (timestamp, account, amount_cents, currency, description, category, source) VALUES (?, ?, ?, ?, ?, ?, ?)',
                [...r, 'sfcu']
            );
        }

        // 1-year window -> monthly aggregation
        const annual = dataRepository.getIncomeExpenseSeries({
            startDate: '2025-01-01',
            endDate: '2025-12-31'
        });
        assert.strictEqual(annual.interval, 'monthly');
        assert.deepStrictEqual(annual.currencies, ['USD']);
        assert.strictEqual(annual.buckets.length, 2);

        const novBucket = annual.buckets.find(b => b.timestamp === new Date(2025, 10, 1).getTime());
        const decBucket = annual.buckets.find(b => b.timestamp === new Date(2025, 11, 1).getTime());
        assert.ok(novBucket && decBucket);
        assert.strictEqual(novBucket.inc_USD, 2500);
        assert.strictEqual(novBucket.exp_USD, 85);
        assert.strictEqual(decBucket.inc_USD, 5000);
        assert.strictEqual(decBucket.exp_USD, 1842.5);

        // 30-day preset / 1-month window (31 inclusive days) -> daily aggregation
        const monthlyWindow = dataRepository.getIncomeExpenseSeries({
            startDate: '2025-12-01',
            endDate: '2025-12-31'
        });
        assert.strictEqual(monthlyWindow.interval, 'daily');
        assert.strictEqual(monthlyWindow.buckets.length, 3);
        const dec1 = monthlyWindow.buckets.find(b => b.timestamp === new Date(2025, 11, 1).getTime());
        const dec15 = monthlyWindow.buckets.find(b => b.timestamp === new Date(2025, 11, 15).getTime());
        const dec18 = monthlyWindow.buckets.find(b => b.timestamp === new Date(2025, 11, 18).getTime());
        assert.deepStrictEqual(
            { inc1: dec1.inc_USD, exp1: dec1.exp_USD, inc15: dec15.inc_USD, exp18: dec18.exp_USD },
            { inc1: 2500, exp1: 1800, inc15: 2500, exp18: 42.5 }
        );

        // 45-day window (roughly a month and a half) stays daily; 60-day window switches to monthly
        assert.strictEqual(dataRepository.resolveCashflowInterval('2025-11-17', '2025-12-31'), 'daily');
        assert.strictEqual(dataRepository.resolveCashflowInterval('2025-11-01', '2025-12-31'), 'monthly');
    });

    it('excludes inter-account transfers (same value and roughly same date) while preserving real income, expenses, and refunds', async () => {
        await dbService.connectBytes(null);
        const txs = [
            // 1. Real paycheck & grocery spend in Nov/Dec
            [new Date(2025, 10, 15, 10, 0, 0).getTime(), 'SFCU Checking', 300000, 'USD', 'Payroll'],
            [new Date(2025, 10, 18, 12, 0, 0).getTime(), 'American Express', -12000, 'USD', 'Grocery Store'],

            // 2. Same-day transfer between Checking and Savings ($1,000.00) -> MUST BE EXCLUDED
            [new Date(2025, 10, 20, 9, 0, 0).getTime(), 'SFCU Checking', -100000, 'USD', 'Transfer to Savings'],
            [new Date(2025, 10, 20, 15, 0, 0).getTime(), 'SFCU Savings', 100000, 'USD', 'Transfer from Checking'],

            // 3. Multi-day ACH lag straddling Nov/Dec boundary (Amex Autopay Nov 28, Checking ACH Debit Dec 1, 3 days apart) -> MUST BE EXCLUDED
            [new Date(2025, 10, 28, 12, 0, 0).getTime(), 'American Express', 64280, 'USD', 'AUTOPAY PAYMENT - THANK YOU'],
            [new Date(2025, 11, 1, 12, 0, 0).getTime(), 'SFCU Checking', -64280, 'USD', 'ACH Debit AMEX EPAYMENT'],
            [new Date(2025, 11, 5, 12, 0, 0).getTime(), 'SFCU Checking', -5500, 'USD', 'Restaurant'],

            // 4. 1-to-1 disambiguation in Oct: ONE -$500 transfer out on Oct 10, TWO +$500 credits (Savings Oct 10 + Client Oct 12)
            //    Only ONE +$500 credit pairs with -$500; the other +$500 remains counted as real Income!
            [new Date(2025, 9, 10, 10, 0, 0).getTime(), 'SFCU Checking', -50000, 'USD', 'Transfer to Savings'],
            [new Date(2025, 9, 10, 11, 0, 0).getTime(), 'SFCU Savings', 50000, 'USD', 'Transfer from Checking'],
            [new Date(2025, 9, 12, 14, 0, 0).getTime(), 'SFCU Checking', 50000, 'USD', 'Freelance Invoice'],

            // 5. Same-account purchase + refund ($75 on Amex) -> NOT an inter-account transfer
            [new Date(2025, 8, 4, 12, 0, 0).getTime(), 'American Express', -7500, 'USD', 'Jacket'],
            [new Date(2025, 8, 6, 12, 0, 0).getTime(), 'American Express', 7500, 'USD', 'Jacket Refund'],

            // 6. Different currencies with same integer cents (-10000 USD vs +10000 EUR) -> NOT a transfer
            [new Date(2025, 7, 10, 12, 0, 0).getTime(), 'SFCU Checking', -10000, 'USD', 'Hardware'],
            [new Date(2025, 7, 10, 12, 0, 0).getTime(), 'Société Générale', 10000, 'EUR', 'Remboursement'],

            // 7. Opposite-sign equal amount 15 days apart (> 5-day window) -> NOT a transfer
            [new Date(2025, 6, 1, 12, 0, 0).getTime(), 'SFCU Checking', -20000, 'USD', 'Utility Bill'],
            [new Date(2025, 6, 16, 12, 0, 0).getTime(), 'SFCU Savings', 20000, 'USD', 'Bonus']
        ];

        for (const [ts, acct, cents, cur, desc] of txs) {
            dbService.query(
                'INSERT INTO transactions (timestamp, account, amount_cents, currency, description, source) VALUES (?, ?, ?, ?, ?, ?)',
                [ts, acct, cents, cur, desc, 'manual']
            );
        }

        const annual = dataRepository.getIncomeExpenseSeries({
            startDate: '2025-01-01',
            endDate: '2025-12-31'
        });
        assert.strictEqual(annual.interval, 'monthly');

        const byMonth = new Map(annual.buckets.map(b => {
            const d = new Date(b.timestamp);
            return [`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`, b];
        }));

        // Nov: only $3,000 payroll and $120 grocery counted ($1,000 savings transfer & $642.80 Amex autopay excluded)
        assert.strictEqual(byMonth.get('2025-11').inc_USD, 3000);
        assert.strictEqual(byMonth.get('2025-11').exp_USD, 120);

        // Dec: only $55 restaurant counted ($642.80 Checking ACH debit paired with Nov 28 Amex autopay excluded)
        assert.strictEqual(byMonth.get('2025-12').inc_USD, 0);
        assert.strictEqual(byMonth.get('2025-12').exp_USD, 55);

        // Oct: 1-to-1 matching keeps the $500 freelance invoice while excluding the $500 transfer pair
        assert.strictEqual(byMonth.get('2025-10').inc_USD, 500);
        assert.strictEqual(byMonth.get('2025-10').exp_USD, 0);

        // Sep: same-account purchase + refund not treated as inter-account transfer
        assert.strictEqual(byMonth.get('2025-09').inc_USD, 75);
        assert.strictEqual(byMonth.get('2025-09').exp_USD, 75);

        // Aug: USD and EUR kept distinct
        assert.strictEqual(byMonth.get('2025-08').exp_USD, 100);
        assert.strictEqual(byMonth.get('2025-08').inc_EUR, 100);

        // Jul: 15 days apart -> both counted
        assert.strictEqual(byMonth.get('2025-07').inc_USD, 200);
        assert.strictEqual(byMonth.get('2025-07').exp_USD, 200);

        // Viewing ONLY December (2025-12-01..2025-12-31) still excludes Dec 1 ACH Debit whose Nov 28 Amex leg is pre-window!
        const decOnly = dataRepository.getIncomeExpenseSeries({
            startDate: '2025-12-01',
            endDate: '2025-12-31'
        });
        assert.strictEqual(decOnly.interval, 'daily');
        assert.strictEqual(decOnly.buckets.length, 1);
        assert.strictEqual(decOnly.buckets[0].exp_USD, 55);

        // Filtering to a single account (American Express) still excludes its AUTOPAY transfer from Checking
        const amexNov = dataRepository.getIncomeExpenseSeries({
            account: 'American Express',
            startDate: '2025-11-01',
            endDate: '2025-11-30'
        });
        assert.strictEqual(amexNov.interval, 'daily');
        assert.strictEqual(amexNov.buckets.length, 1);
        assert.strictEqual(amexNov.buckets[0].inc_USD, 0);
        assert.strictEqual(amexNov.buckets[0].exp_USD, 120);
    });

    it('renders Income & Expenses bar chart in FinanceView with currency ticks, Net tooltip footer, hover sync, and theme updates', async () => {
        const prevGetComputedStyle = globalThis.getComputedStyle;
        let palette = {
            '--text-color': '#1f2e33',
            '--text-muted': '#5c6c72',
            '--border-color': '#dbcec1',
            '--card-bg': '#ffffff',
            '--chart-green': '#5f8f76',
            '--chart-red': '#a85d57',
            '--chart-cyan': '#5199b2',
            '--chart-orange': '#b4764f'
        };
        globalThis.getComputedStyle = () => ({
            getPropertyValue: (prop) => palette[prop] || ''
        });

        try {
            await dbService.connectBytes(null);
            dbService.query(
                `INSERT INTO transactions (timestamp, account, amount_cents, currency, description, source)
                 VALUES (?, ?, ?, ?, ?, ?),
                        (?, ?, ?, ?, ?, ?),
                        (?, ?, ?, ?, ?, ?),
                        (?, ?, ?, ?, ?, ?)`,
                [
                    new Date(2025, 6, 1, 10, 0, 0).getTime(), 'Checking', 500000, 'USD', 'Payroll', 'sfcu',
                    new Date(2025, 6, 12, 14, 0, 0).getTime(), 'Checking', -185000, 'USD', 'Rent & Utils', 'sfcu',
                    new Date(2025, 6, 20, 12, 0, 0).getTime(), 'Checking', -40000, 'USD', 'Card Payment', 'sfcu',
                    new Date(2025, 6, 21, 12, 0, 0).getTime(), 'Amex', 40000, 'USD', 'Autopay Thank You', 'amex'
                ]
            );

            const cashflowRow = { hidden: true };
            const cashflowCard = new ChartCard();
            cashflowCard.setAttribute('title', 'Income & Expenses');
            cashflowCard.setAttribute('chart-id', 'finance-cashflow-chart');

            const view = new FinanceView();
            view._startDate = '2025-01-01';
            view._endDate = '2025-12-31';
            view.querySelector = (sel) => {
                if (sel === '#finance-cashflow-chart-row') return cashflowRow;
                if (sel === 'chart-card[chart-id="finance-cashflow-chart"]') return cashflowCard;
                return null;
            };

            view.loadCashflowChart();

            assert.strictEqual(cashflowRow.hidden, false);
            const chart = cashflowCard.chartInstance;
            assert.ok(chart, 'Chart.js instance must be created');
            assert.strictEqual(chart.config.type, 'bar');
            assert.deepStrictEqual(chart.data.labels, [
                '2025-01', '2025-02', '2025-03', '2025-04', '2025-05', '2025-06',
                '2025-07', '2025-08', '2025-09', '2025-10', '2025-11', '2025-12'
            ]);
            assert.strictEqual(chart.data.datasets.length, 2);
            assert.strictEqual(chart.data.datasets[0].label, 'Income');
            assert.strictEqual(chart.data.datasets[1].label, 'Expenses');

            // Index 6 = 2025-07 (+$5,000 income above 0, -$1,850 expenses below 0; $400 transfer excluded); empty months are null
            assert.strictEqual(chart.data.datasets[0].data[6], 5000);
            assert.strictEqual(chart.data.datasets[1].data[6], -1850);
            assert.strictEqual(chart.data.datasets[0].data[0], null);
            assert.strictEqual(chart.options.scales.y.beginAtZero, true);
            assert.strictEqual(chart.options.scales.y.stacked, true);
            assert.strictEqual(chart.options.scales.x.stacked, true);
            assert.strictEqual(cashflowCard._showZeroLine, true);

            // Y-axis currency formatter (positive & negative) & tooltip Net footer
            const yFmt = chart.options.scales.y.ticks.callback;
            assert.strictEqual(yFmt(2000, 1, [{ value: -2000 }, { value: 0 }, { value: 2000 }, { value: 4000 }]), '$2,000');
            assert.strictEqual(yFmt(-2000, 0, [{ value: -2000 }, { value: 0 }, { value: 2000 }, { value: 4000 }]), '-$2,000');
            const footerText = chart.options.plugins.tooltip.callbacks.footer([{ dataIndex: 6 }]);
            assert.strictEqual(footerText, 'Net: +$3,150.00');

            // Mid-month hover sync timestamp (2025-07-25) highlights the enclosing July (index 6) bar rather than August (index 7)
            cashflowCard.setHighlightTimestamp(new Date(2025, 6, 25, 12, 0, 0).getTime());
            assert.deepStrictEqual(chart.tooltip._active, [
                { datasetIndex: 0, index: 6 },
                { datasetIndex: 1, index: 6 }
            ]);

            // Theme update refreshes bar fill/border colors from dark palette tokens
            palette = {
                '--text-color': '#e9eef0',
                '--text-muted': '#9fb0b6',
                '--border-color': '#35434a',
                '--card-bg': '#212a2e',
                '--chart-green': '#8fbfa4',
                '--chart-red': '#c98682'
            };
            cashflowCard.updateTheme();
            assert.strictEqual(chart.data.datasets[0].borderColor, '#8fbfa4');
            assert.strictEqual(chart.data.datasets[1].borderColor, '#c98682');

            // Switching to a 31-day window switches the chart to daily bars (expenses still negative)
            view._startDate = '2025-07-01';
            view._endDate = '2025-07-31';
            view.loadCashflowChart();
            assert.strictEqual(cashflowCard.chartInstance.data.labels.length, 31);
            assert.strictEqual(cashflowCard.chartInstance.data.labels[0], '2025-07-01');
            assert.strictEqual(cashflowCard.chartInstance.data.datasets[0].data[0], 5000);
            assert.strictEqual(cashflowCard.chartInstance.data.datasets[1].data[11], -1850);

            // Window containing ONLY transfer legs hides the chart row cleanly
            view._startDate = '2025-07-19';
            view._endDate = '2025-07-25';
            view.loadCashflowChart();
            assert.strictEqual(cashflowRow.hidden, true);
        } finally {
            globalThis.getComputedStyle = prevGetComputedStyle;
        }
    });

    it('merges EUR and USD into USD across Total Balance, Balance History, and Income & Expenses using the EUR:USD parameter', async () => {
        await dbService.connectBytes(null);
        const octTs = new Date(2025, 9, 10, 12, 0, 0).getTime();

        dbService.query(
            `INSERT INTO balances (timestamp, account, balance_cents, currency, source)
             VALUES (?, ?, ?, ?, ?),
                    (?, ?, ?, ?, ?)`,
            [
                octTs, 'SFCU Checking', 1000000, 'USD', 'sfcu',
                octTs, 'Société Générale', 200000, 'EUR', 'sg'
            ]
        );

        dbService.query(
            `INSERT INTO transactions (timestamp, account, amount_cents, currency, description, source)
             VALUES (?, ?, ?, ?, ?, ?),
                    (?, ?, ?, ?, ?, ?),
                    (?, ?, ?, ?, ?, ?),
                    (?, ?, ?, ?, ?, ?)`,
            [
                octTs, 'SFCU Checking', 300000, 'USD', 'US Payroll', 'sfcu',
                octTs, 'SFCU Checking', -100000, 'USD', 'US Rent', 'sfcu',
                octTs, 'Société Générale', 100000, 'EUR', 'FR Facture', 'sg',
                octTs, 'Société Générale', -50000, 'EUR', 'FR Train', 'sg'
            ]
        );

        const totalHeading = { textContent: '' };
        const totalEl = { textContent: '', title: '', removeAttribute() { this.title = ''; } };
        const fxInput = { value: '1.10' };
        const balanceRow = { hidden: true };
        const balanceCard = new ChartCard();
        balanceCard.setAttribute('chart-id', 'finance-balance-chart');
        const cashflowRow = { hidden: true };
        const cashflowCard = new ChartCard();
        cashflowCard.setAttribute('chart-id', 'finance-cashflow-chart');

        const view = new FinanceView();
        view.eurUsdRate = 1.10;
        view._startDate = '2025-10-01';
        view._endDate = '2025-12-31';
        view.latestBalances = dataRepository.getLatestBalances();
        view.querySelector = (sel) => {
            if (sel === '#total-money-heading') return totalHeading;
            if (sel === '#total-money') return totalEl;
            if (sel === '#finance-eur-usd-input') return fxInput;
            if (sel === '#finance-balance-chart-row') return balanceRow;
            if (sel === 'chart-card[chart-id="finance-balance-chart"]') return balanceCard;
            if (sel === '#finance-cashflow-chart-row') return cashflowRow;
            if (sel === 'chart-card[chart-id="finance-cashflow-chart"]') return cashflowCard;
            return null;
        };

        view.updateSummaryDisplay();
        view.loadBalanceChart();
        view.loadCashflowChart();

        // At EUR:USD = 1.10:
        // Balance: $10,000 + €2,000 * 1.10 = $12,200.00
        assert.strictEqual(totalEl.textContent, '$12,200.00');
        assert.match(totalEl.title, /\$10,000\.00 \+ €2,000\.00/);
        assert.strictEqual(balanceCard.chartInstance.data.datasets.length, 2); // 1 raw + 1 avg USD Balance line
        assert.strictEqual(balanceCard.chartInstance.data.datasets[0].label, 'Balance');
        assert.strictEqual(balanceCard.chartInstance.data.datasets[0].data.find(v => v !== null), 12200);

        // Cashflow Oct 2025 (index 0):
        // Income = $3,000 + €1,000 * 1.10 = +$4,100
        // Expenses = -($1,000 + €500 * 1.10) = -$1,550
        assert.strictEqual(cashflowCard.chartInstance.data.datasets.length, 2);
        assert.strictEqual(cashflowCard.chartInstance.data.datasets[0].label, 'Income');
        assert.strictEqual(cashflowCard.chartInstance.data.datasets[1].label, 'Expenses');
        assert.strictEqual(cashflowCard.chartInstance.data.datasets[0].data[0], 4100);
        assert.strictEqual(cashflowCard.chartInstance.data.datasets[1].data[0], -1550);
        assert.strictEqual(
            cashflowCard.chartInstance.options.plugins.tooltip.callbacks.footer([{ dataIndex: 0 }]),
            'Net: +$2,550.00'
        );

        // Updating EUR:USD parameter to 1.25 immediately updates Total Balance, Balance History, and Income & Expenses
        view.setEurUsdRate(1.25);
        assert.strictEqual(fxInput.value, '1.25');
        assert.strictEqual(totalEl.textContent, '$12,500.00');
        assert.strictEqual(balanceCard.chartInstance.data.datasets[0].data.find(v => v !== null), 12500);
        assert.strictEqual(cashflowCard.chartInstance.data.datasets[0].data[0], 4250);
        assert.strictEqual(cashflowCard.chartInstance.data.datasets[1].data[0], -1625);
        assert.strictEqual(
            cashflowCard.chartInstance.options.plugins.tooltip.callbacks.footer([{ dataIndex: 0 }]),
            'Net: +$2,625.00'
        );
    });
});
