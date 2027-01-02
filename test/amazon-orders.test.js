import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as nodeModule from 'node:module';

const CHART_STUB_URL = 'data:text/javascript,export default class Chart { constructor(canvas, config) { this.canvas = canvas; this.config = config; this.data = config.data; this.options = config.options; this.tooltip = { _active: [], setActiveElements(els) { this._active = els; } }; } update() {} destroy() {} isDatasetVisible() { return true; } }';
const LEAFLET_STUB_URL = 'data:text/javascript,export default {};';
if (typeof nodeModule.registerHooks === 'function') {
    nodeModule.registerHooks({
        resolve(specifier, context, nextResolve) {
            if (specifier === 'chart.js') {
                return { shortCircuit: true, url: CHART_STUB_URL };
            }
            if (specifier === 'leaflet') {
                return { shortCircuit: true, url: LEAFLET_STUB_URL };
            }
            return nextResolve(specifier, context);
        }
    });
}

import { dbService } from '../src/db.js';
import { DataImporter } from '../src/services/data-importer.js';
import * as dataRepository from '../src/services/data-repository.js';
import { isSupportedArchiveEntry } from '../src/utils/archive-filter.js';
import { decorateDayRollup } from '../src/utils/timeline-aggregation.js';

// Minimal DOM custom-element shim for testing Custom Elements in Node.js.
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
const { TimelineDay } = await import('../src/components/timeline-day.js');
const { FINANCE_SUBVIEWS, FinanceView } = await import('../src/views/finance-view.js');
const { FinanceOrdersView } = await import('../src/views/finance/orders-view.js');

const ROOT = path.resolve(import.meta.dirname, '..');
const tempDirs = [];

function makeTempDbPath(prefix = 'amazon') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'life-amazon-'));
    tempDirs.push(dir);
    return path.join(dir, `${prefix}.sqlite`);
}

after(() => {
    dbService.close();
    for (const dir of tempDirs) {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

describe('Amazon Orders importer, Finance Orders sub-tab, Timeline, and Global Search', () => {
    it('imports sanitized Amazon retail & digital CSVs, deduplicates re-imports while preserving duplicate line items and notes, and filters archive noise', async () => {
        // Archive entry filtering for Your_Orders.zip
        assert.strictEqual(isSupportedArchiveEntry('Your Amazon Orders/Order History.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('Your Amazon Orders/Digital Content Orders.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('Your Amazon Orders/Cart History.csv'), false);
        assert.strictEqual(isSupportedArchiveEntry('Your Amazon Orders/Delivery Photos.csv'), false);
        assert.strictEqual(isSupportedArchiveEntry('Your Amazon Orders/Digital Returns.csv'), false);
        assert.strictEqual(isSupportedArchiveEntry('Your Returns & Refunds/Refund Details.csv'), false);
        assert.strictEqual(isSupportedArchiveEntry('Your Returns & Refunds/Return Requests.csv'), false);
        assert.strictEqual(isSupportedArchiveEntry('Your Returns & Refunds/Returns Status.csv'), false);
        assert.strictEqual(isSupportedArchiveEntry('Your Returns & Refunds/Replacement Orders.csv'), false);
        assert.strictEqual(isSupportedArchiveEntry('Whole Foods Orders/Communication Preferences.csv'), false);
        assert.strictEqual(isSupportedArchiveEntry('Additional Data/Retail.TransactionalInvoicing.1/Retail.TransactionalInvoicing.1.pdf'), false);
        assert.strictEqual(isSupportedArchiveEntry('Your Amazon Orders/Media/YourOrders.PhotoOnDelivery/media/photo.jpeg'), false);

        const dbPath = makeTempDbPath('import');
        await dbService.connectNode(dbPath);

        const retailCsv = fs.readFileSync(
            path.join(ROOT, 'data-samples/finance/amazon/Order History.csv'),
            'utf-8'
        );
        const digitalCsv = fs.readFileSync(
            path.join(ROOT, 'data-samples/finance/amazon/Digital Content Orders.csv'),
            'utf-8'
        );

        const retailRes = await DataImporter.import('Order History.csv', retailCsv);
        assert.strictEqual(retailRes.importerSource, 'amazon');
        assert.strictEqual(retailRes.errors, 0);
        // 10 rows in sample minus 1 zero-qty bag placeholder and 1 Cancelled order = 8 retail items
        assert.strictEqual(retailRes.success, 8);

        const digitalRes = await DataImporter.import('Digital Content Orders.csv', digitalCsv);
        assert.strictEqual(digitalRes.importerSource, 'amazon');
        assert.strictEqual(digitalRes.errors, 0);
        // 5 component rows coalesce into 2 digital items (Prime Membership + Project Hail Mary audiobook)
        assert.strictEqual(digitalRes.success, 2);

        const allOrders = dbService.query('SELECT * FROM orders ORDER BY timestamp ASC, id ASC');
        assert.strictEqual(allOrders.length, 10);

        // Attach a user note to one item and re-import both files: row count stays 10 and user note is preserved
        dbService.query('UPDATE orders SET note = ? WHERE asin = ?', ['Best espresso beans', 'B01N5IB20Q']);
        await DataImporter.import('Order History.csv', retailCsv);
        await DataImporter.import('Digital Content Orders.csv', digitalCsv);

        const afterReimport = dbService.query('SELECT * FROM orders ORDER BY timestamp ASC, id ASC');
        assert.strictEqual(afterReimport.length, 10);
        const coffeeRow = afterReimport.find(r => r.asin === 'B01N5IB20Q');
        assert.strictEqual(coffeeRow.note, 'Best espresso beans');

        // Two identical line items in the same order (same Order ID, ASIN, timestamp, qty, price) must both be stored
        const dupItemCsv = [
            '"ASIN","Currency","Department","Order Date","Order ID","Order Status","Original Quantity","Product Condition","Product Name","Ship Date","Shipping Charge","Total Amount","Total Discounts","Unit Price","Unit Price Tax","Website"',
            '"B074H64BPW","USD","Grocery","2025-07-08T22:53:06Z","113-6285976-6337805","Closed","1","New","Organic Peas & Carrots, 16 oz","2025-07-08T22:56:19Z","0","2.39","0","2.39","0","wholefoods.com"',
            '"B074H64BPW","USD","Grocery","2025-07-08T22:53:06Z","113-6285976-6337805","Closed","1","New","Organic Peas & Carrots, 16 oz","2025-07-08T22:56:19Z","0","2.39","0","2.39","0","wholefoods.com"'
        ].join('\n');
        const dupRes = await DataImporter.import('dup-order.csv', dupItemCsv);
        assert.strictEqual(dupRes.success, 2);
        assert.strictEqual(
            dbService.query("SELECT COUNT(*) AS c FROM orders WHERE order_id = '113-6285976-6337805'")[0].c,
            2
        );
        // Re-importing the duplicate-item order updates the 2 rows in place without creating a 3rd/4th row
        await DataImporter.import('dup-order.csv', dupItemCsv);
        assert.strictEqual(
            dbService.query("SELECT COUNT(*) AS c FROM orders WHERE order_id = '113-6285976-6337805'")[0].c,
            2
        );
    });

    it('declares Accounts and Orders sub-tabs under Finance and switches between panels cleanly', async () => {
        const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf-8');
        const tplMatch = indexHtml.match(/<template id="finance-view-template">([\s\S]*?)<\/template>/);
        assert.ok(tplMatch, 'index.html must define #finance-view-template');

        const subviewMatches = [...tplMatch[1].matchAll(/data-subview="([^"]+)"[^>]*>([^<]+)<\/a>/g)];
        assert.deepStrictEqual(FINANCE_SUBVIEWS, ['accounts', 'orders']);
        assert.deepStrictEqual(
            subviewMatches.map(m => ({ id: m[1], label: m[2].trim() })),
            [
                { id: 'accounts', label: 'Accounts' },
                { id: 'orders', label: 'Orders' }
            ]
        );

        const makeLink = (subview) => {
            const attrs = new Map([['data-subview', subview]]);
            const classes = new Set();
            return {
                dataset: { subview },
                classList: {
                    toggle(name, force) {
                        if (force) classes.add(name);
                        else classes.delete(name);
                    },
                    contains(name) { return classes.has(name); }
                },
                setAttribute(k, v) { attrs.set(k, String(v)); },
                removeAttribute(k) { attrs.delete(k); },
                getAttribute(k) { return attrs.get(k) ?? null; },
                scrollIntoView() {}
            };
        };

        const links = FINANCE_SUBVIEWS.map(makeLink);
        const accountsPanel = { hidden: false };
        let mountedOrdersView = null;
        const ordersPanel = {
            hidden: true,
            get firstElementChild() { return mountedOrdersView; },
            querySelector(sel) { return sel === 'finance-orders-view' ? mountedOrdersView : null; },
            appendChild(el) { mountedOrdersView = el; }
        };

        const origCreateElement = globalThis.document.createElement;
        globalThis.document.createElement = (tag) => ({
            tagName: tag.toUpperCase(),
            eurUsdRate: 1.10,
            attrs: new Map(),
            setAttribute(k, v) { this.attrs.set(k, String(v)); },
            setDateRange(s, e) { this.startDate = s; this.endDate = e; },
            setEurUsdRate(r) { this.eurUsdRate = r; },
            applyExternalSearch(opts) { this.appliedSearch = opts; }
        });

        try {
            const view = new FinanceView();
            view._startDate = '2025-01-01';
            view._endDate = '2025-12-31';
            view.eurUsdRate = 1.20;
            view.querySelectorAll = (sel) => (sel === '.finance-nav a' ? links : []);
            view.querySelector = (sel) => {
                if (sel === '#finance-accounts-panel') return accountsPanel;
                if (sel === '#finance-orders-panel') return ordersPanel;
                return null;
            };

            // Default route -> Accounts
            await view.loadSubView(null);
            assert.strictEqual(accountsPanel.hidden, false);
            assert.strictEqual(ordersPanel.hidden, true);
            assert.strictEqual(links[0].getAttribute('aria-current'), 'page');
            assert.strictEqual(links[1].getAttribute('aria-current'), null);

            // Switch to Orders (and alias 'amazon')
            await view.loadSubView('amazon');
            assert.strictEqual(accountsPanel.hidden, true);
            assert.strictEqual(ordersPanel.hidden, false);
            assert.strictEqual(links[1].getAttribute('aria-current'), 'page');
            assert.strictEqual(links[0].getAttribute('aria-current'), null);
            assert.ok(mountedOrdersView);
            assert.strictEqual(mountedOrdersView.tagName, 'FINANCE-ORDERS-VIEW');
            assert.strictEqual(mountedOrdersView.eurUsdRate, 1.20);

            // External search targeting orders activates Orders tab and forwards query
            view.applyExternalSearch({ subview: 'orders', query: 'Lavazza' });
            assert.deepStrictEqual(mountedOrdersView.appliedSearch, { subview: 'orders', query: 'Lavazza' });

            // Date range change while on Orders updates FinanceOrdersView immediately
            view._startDate = '2025-04-01';
            view._endDate = '2025-04-30';
            view.onDateRangeChanged();
            assert.strictEqual(mountedOrdersView.startDate, '2025-04-01');
            assert.strictEqual(mountedOrdersView.endDate, '2025-04-30');
            assert.strictEqual(view._accountsNeedsRefresh, true);
        } finally {
            globalThis.document.createElement = origCreateElement;
        }
    });

    it('computes SQLite order summaries, merges EUR/USD spending, renders Order Spending chart & table, and integrates with Timeline and Global Search', async () => {
        await dbService.connectBytes(null);

        const retailCsv = fs.readFileSync(
            path.join(ROOT, 'data-samples/finance/amazon/Order History.csv'),
            'utf-8'
        );
        const digitalCsv = fs.readFileSync(
            path.join(ROOT, 'data-samples/finance/amazon/Digital Content Orders.csv'),
            'utf-8'
        );
        await DataImporter.import('Order History.csv', retailCsv, { demo: true });
        await DataImporter.import('Digital Content Orders.csv', digitalCsv, { demo: true });

        // 1. Repository summaries & filters
        const websites = dataRepository.getOrderWebsites();
        assert.ok(websites.some(w => w.website === 'Amazon.com'));
        assert.ok(websites.some(w => w.website === 'wholefoods.com'));
        assert.ok(websites.some(w => w.website === 'Amazon.fr'));
        assert.ok(websites.some(w => w.website === 'Audible.com'));

        const categories = dataRepository.getOrderCategories();
        assert.ok(categories.includes('Grocery'));
        assert.ok(categories.includes('Subscription'));
        assert.ok(categories.includes('Audiobook'));

        const summary = dataRepository.getOrdersSummary({
            startDate: '2025-01-01',
            endDate: '2025-12-31'
        });
        assert.strictEqual(summary.totalItems, 10);
        assert.strictEqual(summary.distinctOrders, 8);
        assert.strictEqual(summary.interval, 'monthly');
        assert.deepStrictEqual(summary.currencies, ['USD', 'EUR']);

        const usdSpend = summary.spendByCurrency.find(s => s.currency === 'USD');
        const eurSpend = summary.spendByCurrency.find(s => s.currency === 'EUR');
        // USD: 41.64 + (14.99 + 8.98 + 9.49) + 21.28 + 59.96 + 58.90 + 151.68 + 0.00 = $366.92 -> 36692 cents
        assert.strictEqual(usdSpend.totalCents, 36692);
        // EUR: 14.49 -> 1449 cents
        assert.strictEqual(eurSpend.totalCents, 1449);

        // 2. FinanceOrdersView rendering & store column toggle
        const prevGetComputedStyle = globalThis.getComputedStyle;
        globalThis.getComputedStyle = () => ({
            getPropertyValue: (prop) => ({
                '--text-color': '#1f2e33',
                '--text-muted': '#5c6c72',
                '--border-color': '#dbcec1',
                '--card-bg': '#ffffff',
                '--chart-orange': '#b4764f'
            }[prop] || '')
        });

        try {
            const statsEl = { innerHTML: '', hidden: false };
            const chartRow = { hidden: true };
            const chartCard = new ChartCard();
            chartCard.setAttribute('chart-id', 'finance-orders-chart');
            const emptyEl = { innerHTML: '', hidden: true };
            const tableContainer = { hidden: false };
            const tbody = { innerHTML: '', replaceChildren() { this.innerHTML = ''; } };
            const countSummary = { textContent: '', innerHTML: '' };
            const pagination = { hidden: true };
            const headerChildren = [
                { className: 'tx-col-date', textContent: 'Date' },
                { className: 'tx-col-desc', textContent: 'Item' },
                { className: 'tx-col-account', textContent: 'Store', remove() { headerChildren.splice(headerChildren.indexOf(this), 1); } },
                { className: 'tx-col-amount align-right', textContent: 'Amount' }
            ];
            const headerRow = {
                ownerDocument: {
                    createElement() {
                        const node = {
                            scope: 'col',
                            className: '',
                            textContent: '',
                            remove() { headerChildren.splice(headerChildren.indexOf(node), 1); }
                        };
                        return node;
                    }
                },
                insertBefore(node, ref) {
                    const idx = ref ? headerChildren.indexOf(ref) : -1;
                    if (idx >= 0) headerChildren.splice(idx, 0, node);
                    else headerChildren.push(node);
                },
                querySelector(sel) {
                    const cls = sel.slice(1);
                    return headerChildren.find(c => c.className.split(/\s+/).includes(cls)) || null;
                }
            };
            const tableClasses = new Set(['has-account-col']);
            const tableEl = {
                classList: {
                    toggle(cls, force) {
                        if (force) tableClasses.add(cls);
                        else tableClasses.delete(cls);
                    },
                    contains(cls) { return tableClasses.has(cls); }
                },
                querySelector(sel) {
                    return sel === '#finance-orders-header-row' ? headerRow : null;
                }
            };

            const ordersView = new FinanceOrdersView();
            ordersView.eurUsdRate = 1.10;
            ordersView._startDate = '2025-01-01';
            ordersView._endDate = '2025-12-31';
            ordersView.querySelector = (sel) => {
                if (sel === '#orders-stats') return statsEl;
                if (sel === '#finance-orders-chart-row') return chartRow;
                if (sel === 'chart-card[chart-id="finance-orders-chart"]') return chartCard;
                if (sel === '#orders-empty-state') return emptyEl;
                if (sel === '#orders-table-container') return tableContainer;
                if (sel === '#finance-orders-table') return tableEl;
                if (sel === '#orders-body') return tbody;
                if (sel === '#orders-count-summary') return countSummary;
                if (sel === '#orders-pagination') return pagination;
                return null;
            };

            ordersView.loadData();

            // Merged total at EUR:USD 1.10: $366.92 + €14.49 * 1.10 ($15.94) = $382.86
            assert.ok(statsEl.innerHTML.includes('$382.86'));
            assert.strictEqual(chartRow.hidden, false);
            assert.ok(chartCard.chartInstance);
            assert.strictEqual(chartCard.chartInstance.config.type, 'bar');
            assert.deepStrictEqual(headerChildren.map(c => c.textContent), ['Date', 'Item', 'Store', 'Amount']);
            assert.ok(tbody.innerHTML.includes('Lavazza Super Crema'));
            assert.ok(tbody.innerHTML.includes('×2'));

            // Filtering to a single website hides the Store column (3 columns)
            ordersView.setWebsiteFilter('wholefoods.com');
            assert.strictEqual(tableEl.classList.contains('has-account-col'), false);
            assert.deepStrictEqual(headerChildren.map(c => c.textContent), ['Date', 'Item', 'Amount']);
            assert.ok(tbody.innerHTML.includes('Extra Virgin Olive Oil'));
            assert.ok(!tbody.innerHTML.includes('Lavazza'));
        } finally {
            globalThis.getComputedStyle = prevGetComputedStyle;
        }

        // 3. Timeline daily rollups, search matching days, and TimelineDay card rendering
        const startTs = new Date('2025-01-01T00:00:00').getTime();
        const endTs = new Date('2025-12-31T23:59:59.999').getTime();
        const rollups = dataRepository.getTimelineDailyRollups(startTs, endTs);
        const wfmDayKey = dataRepository.getTimelineMatchingDays('Sourdough Bagels', startTs, endTs)[0];
        assert.ok(wfmDayKey, 'Timeline search must match order product names');

        const wfmRollup = decorateDayRollup(rollups.get(wfmDayKey));
        assert.ok(wfmRollup.icons.includes('order'));
        assert.strictEqual(wfmRollup.orderItemsCount, 3);
        assert.ok(wfmRollup.entries.some(e => e.icon === 'order'));

        const dayCard = new TimelineDay();
        dayCard.data = {
            date: '2025-02-15',
            searchQuery: 'Bagels',
            events: dbService.query("SELECT * FROM orders WHERE order_id = '112-2025002-2000302'").map(r => ({
                ...r,
                type: 'order'
            }))
        };
        assert.ok(dayCard.innerHTML.includes('icon-order'));
        assert.ok(dayCard.innerHTML.includes('wholefoods.com · $33.46'));
        assert.ok(dayCard.innerHTML.includes('<mark class="search-highlight">Bagels</mark>'));
        // Auto-expanded when searchQuery matches an ordered item
        assert.ok(!dayCard.innerHTML.includes('id="orders-toggle-2025-02-15" hidden'));

        // 4. Global Search (`searchArchive`) finds orders under Finance and order notes under Notes
        const searchCressi = dataRepository.searchArchive('Cressi');
        assert.strictEqual(searchCressi.countsByCategory.finance, 1);
        assert.strictEqual(searchCressi.results[0].targetView, 'finance/orders');
        assert.strictEqual(searchCressi.results[0].icon, 'order');
        assert.strictEqual(searchCressi.results[0].meta, '$59.96');

        const searchOrderNote = dataRepository.searchArchive('"summer diving"', { category: 'notes' });
        assert.strictEqual(searchOrderNote.results.length, 1);
        assert.strictEqual(searchOrderNote.results[0].table, 'orders');
        assert.strictEqual(searchOrderNote.results[0].targetView, 'finance/orders');
    });
});
