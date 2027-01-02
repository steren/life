import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

import { dbService } from '../src/db.js';

// Minimal DOM custom-element shim so FinanceView / DataView load cleanly in Node.js.
if (typeof globalThis.HTMLElement === 'undefined') {
    globalThis.HTMLElement = class HTMLElement {
        constructor() {
            this.isConnected = true;
            this._attrs = new Map();
        }
        setAttribute(k, v) { this._attrs.set(k, String(v)); }
        getAttribute(k) { return this._attrs.has(k) ? this._attrs.get(k) : null; }
        removeAttribute(k) { this._attrs.delete(k); }
        addEventListener() {}
        removeEventListener() {}
        querySelector() { return null; }
        querySelectorAll() { return []; }
        closest() { return null; }
    };
}
if (typeof globalThis.customElements === 'undefined') {
    const registry = new Map();
    globalThis.customElements = {
        define(name, ctor) { registry.set(name, ctor); },
        get(name) { return registry.get(name); }
    };
}
if (typeof globalThis.window === 'undefined') {
    globalThis.window = {
        innerHeight: 800,
        addEventListener() {},
        removeEventListener() {}
    };
}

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
