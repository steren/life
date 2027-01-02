import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
    DateRangePicker,
    computeRangeBarTicks,
    dayNumberToIsoDate,
    formatDaySpanLabel,
    isPlausibleIsoDate,
    isoDateToDayNumber,
    resolveRangeBarDomain,
    shiftIsoDate
} from './date-range-picker.js';

/**
 * Minimal DOM test double sufficient to mount DateRangePicker in Node without external dependencies
 * and exercise pointer drag-and-drop, keyboard sliders, presets, and specific-date controls.
 */
function createMockPickerEnvironment() {
    class MockClassList {
        constructor(el) {
            this._el = el;
            this._set = new Set();
        }
        _syncFromAttr(str) {
            this._set = new Set(String(str || '').split(/\s+/).filter(Boolean));
        }
        _syncToAttr() {
            this._el._attrs.set('class', [...this._set].join(' '));
        }
        add(...names) {
            names.forEach(n => { if (n) this._set.add(n); });
            this._syncToAttr();
        }
        remove(...names) {
            names.forEach(n => this._set.delete(n));
            this._syncToAttr();
        }
        toggle(name, force) {
            const shouldAdd = force === undefined ? !this._set.has(name) : Boolean(force);
            if (shouldAdd) this._set.add(name);
            else this._set.delete(name);
            this._syncToAttr();
            return shouldAdd;
        }
        contains(name) {
            return this._set.has(name);
        }
    }

    class MockStyle {
        constructor() {
            this._props = new Map();
        }
        setProperty(name, val) {
            this._props.set(name, String(val));
        }
        getPropertyValue(name) {
            return this._props.get(name) || '';
        }
    }

    class MockElement {
        constructor(tagName = 'div', ownerDocument = null) {
            this.tagName = String(tagName).toUpperCase();
            this.ownerDocument = ownerDocument;
            this.children = [];
            this.parentNode = null;
            this._attrs = new Map();
            this._listeners = new Map();
            this.classList = new MockClassList(this);
            this.style = new MockStyle();
            this.dataset = {};
            this._textContent = '';
            this.value = '';
            this.min = '';
            this.max = '';
            this.disabled = false;
            this.open = false;
            this._rect = { left: 0, top: 0, right: 328, bottom: 34, width: 328, height: 34 };
        }

        get id() { return this._attrs.get('id') || ''; }
        set id(v) { this.setAttribute('id', v); }

        get className() { return this._attrs.get('class') || ''; }
        set className(v) { this.setAttribute('class', v); }

        setAttribute(name, val) {
            const s = String(val);
            this._attrs.set(name, s);
            if (name === 'class') {
                this.classList._syncFromAttr(s);
            } else if (name.startsWith('data-')) {
                const camel = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
                this.dataset[camel] = s;
            } else if (name === 'value') {
                this.value = s;
            } else if (name === 'min') {
                this.min = s;
            } else if (name === 'max') {
                this.max = s;
            }
            if (typeof this.attributeChangedCallback === 'function') {
                const ctor = this.constructor;
                if (Array.isArray(ctor.observedAttributes) && ctor.observedAttributes.includes(name)) {
                    this.attributeChangedCallback(name, null, s);
                }
            }
        }

        getAttribute(name) {
            return this._attrs.has(name) ? this._attrs.get(name) : null;
        }

        hasAttribute(name) {
            return this._attrs.has(name);
        }

        get textContent() {
            if (this.children.length === 0) return this._textContent;
            return this.children.map(c => c.textContent).join('');
        }

        set textContent(v) {
            this.children = [];
            this._textContent = String(v ?? '');
        }

        appendChild(child) {
            child.parentNode = this;
            child.ownerDocument = this.ownerDocument;
            this.children.push(child);
            return child;
        }

        replaceChildren(...nodes) {
            this.children = [];
            this._textContent = '';
            for (const n of nodes) this.appendChild(n);
        }

        set innerHTML(html) {
            this.children = [];
            this._textContent = '';
            const parsed = parseHtmlFragment(html, this.ownerDocument);
            for (const child of parsed) {
                this.appendChild(child);
            }
        }

        getBoundingClientRect() {
            return this._rect;
        }

        addEventListener(type, fn) {
            if (!this._listeners.has(type)) this._listeners.set(type, []);
            this._listeners.get(type).push(fn);
        }

        dispatchEvent(event) {
            if (!event.target) {
                Object.defineProperty(event, 'target', { value: this, configurable: true });
            }
            const handlers = this._listeners.get(event.type) || [];
            for (const fn of handlers) {
                fn.call(this, event);
            }
            if (event.bubbles && this.parentNode) {
                this.parentNode.dispatchEvent(event);
            }
            return true;
        }

        matches(selector) {
            return matchesSimpleSelector(this, selector);
        }

        closest(selector) {
            let cur = this;
            while (cur) {
                if (matchesSimpleSelector(cur, selector)) return cur;
                cur = cur.parentNode;
            }
            return null;
        }

        querySelector(selector) {
            return this.querySelectorAll(selector)[0] || null;
        }

        querySelectorAll(selector) {
            const results = [];
            const visit = (node) => {
                for (const child of node.children) {
                    if (matchesSimpleSelector(child, selector)) {
                        results.push(child);
                    }
                    visit(child);
                }
            };
            visit(this);
            return results;
        }
    }

    function matchesSimpleSelector(el, selector) {
        const sel = selector.trim();
        if (sel === ':popover-open') return false;
        if (sel.startsWith('.')) {
            return el.classList.contains(sel.slice(1));
        }
        if (sel.startsWith('[') && sel.endsWith(']')) {
            const inner = sel.slice(1, -1);
            const eqIdx = inner.indexOf('=');
            if (eqIdx === -1) return el.hasAttribute(inner);
            const attrName = inner.slice(0, eqIdx);
            const attrVal = inner.slice(eqIdx + 1).replace(/^['"]|['"]$/g, '');
            return el.getAttribute(attrName) === attrVal;
        }
        const attrMatch = sel.match(/^([a-z0-9-]+)\[([a-z0-9-]+)=['"]([^'"]+)['"]\]$/i);
        if (attrMatch) {
            return el.tagName === attrMatch[1].toUpperCase() && el.getAttribute(attrMatch[2]) === attrMatch[3];
        }
        return el.tagName === sel.toUpperCase();
    }

    const VOID_TAGS = new Set(['INPUT', 'BR', 'HR', 'IMG', 'META', 'LINK']);

    function parseHtmlFragment(html, ownerDocument) {
        const root = { children: [] };
        const stack = [root];
        const tokenRe = /<\/?([a-zA-Z0-9-]+)([^>]*)>|([^<]+)/g;
        let m;
        while ((m = tokenRe.exec(html)) !== null) {
            const full = m[0];
            if (m[3] !== undefined) {
                const text = m[3];
                if (text.trim() && stack.length > 1) {
                    const top = stack[stack.length - 1];
                    if (top.children.length === 0) {
                        top._textContent = (top._textContent || '') + text.trim();
                    }
                }
                continue;
            }
            const tag = m[1];
            const attrsRaw = m[2] || '';
            if (full.startsWith('</')) {
                if (stack.length > 1) stack.pop();
                continue;
            }
            const el = new MockElement(tag, ownerDocument);
            const attrRe = /([a-zA-Z0-9:-]+)(?:="([^"]*)")?/g;
            let am;
            while ((am = attrRe.exec(attrsRaw)) !== null) {
                if (am[1] === '/') continue;
                el.setAttribute(am[1], am[2] ?? '');
            }
            const parent = stack[stack.length - 1];
            if (parent === root) root.children.push(el);
            else parent.appendChild(el);

            const selfClosing = attrsRaw.trim().endsWith('/') || VOID_TAGS.has(el.tagName);
            if (!selfClosing) {
                stack.push(el);
            }
        }
        return root.children;
    }

    const mockDoc = {
        createElement(tag) {
            return new MockElement(tag, mockDoc);
        }
    };

    Object.setPrototypeOf(Object.getPrototypeOf(DateRangePicker.prototype), MockElement.prototype);

    function createPicker({ startDate, endDate, dataMinDate, dataMaxDate, minDate, maxDate } = {}) {
        const base = new MockElement('date-range-picker', mockDoc);
        const picker = new DateRangePicker();
        Object.assign(picker, base);
        picker.classList._el = picker;
        picker._instanceBaseId = 'test-picker';
        picker._popoverId = 'test-picker-popover';

        if (minDate) picker.setAttribute('min-date', minDate);
        if (maxDate) picker.setAttribute('max-date', maxDate);
        if (startDate) picker.setAttribute('start-date', startDate);
        if (endDate) picker.setAttribute('end-date', endDate);
        picker.connectedCallback();
        if (dataMinDate || dataMaxDate) {
            picker.setDataBounds(dataMinDate, dataMaxDate);
        }

        // Configure a clean 328px track with 14px handles -> 300px usable axis [14..314]
        const track = picker.querySelector('.date-range-bar-track');
        const startHandle = picker.querySelector('.date-range-handle-start');
        const endHandle = picker.querySelector('.date-range-handle-end');
        track._rect = { left: 0, top: 0, right: 328, bottom: 34, width: 328, height: 34 };
        startHandle._rect = { left: 0, top: 3, right: 14, bottom: 31, width: 14, height: 28 };
        endHandle._rect = { left: 314, top: 3, right: 328, bottom: 31, width: 14, height: 28 };

        return picker;
    }

    return { createPicker };
}

describe('DateRangePicker date math, range bar domain, and ticks', () => {
    it('validates plausible ISO dates including leap years and rejects invalid calendar dates', () => {
        assert.strictEqual(isPlausibleIsoDate('2024-02-29'), true);
        assert.strictEqual(isPlausibleIsoDate('2025-02-29'), false);
        assert.strictEqual(isPlausibleIsoDate('2025-13-01'), false);
        assert.strictEqual(isPlausibleIsoDate('2025-04-31'), false);
        assert.strictEqual(isPlausibleIsoDate('0002-05-10'), false);
        assert.strictEqual(isPlausibleIsoDate('2025-07-18'), true);
    });

    it('maps ISO dates to exact integer day indices across DST boundaries', () => {
        // US spring-forward (23h local day) and fall-back (25h local day)
        const d1 = isoDateToDayNumber('2025-03-08');
        const d2 = isoDateToDayNumber('2025-03-09');
        const d3 = isoDateToDayNumber('2025-03-10');
        assert.strictEqual(d2 - d1, 1);
        assert.strictEqual(d3 - d2, 1);
        assert.strictEqual(dayNumberToIsoDate(d2), '2025-03-09');
        assert.strictEqual(shiftIsoDate('2025-11-01', 2), '2025-11-03');
        assert.strictEqual(formatDaySpanLabel('2025-07-18', '2025-07-18'), '1 day');
        assert.strictEqual(formatDaySpanLabel('2025-01-01', '2025-12-31'), '365 days');
    });

    it('resolves bar domain from archive bounds, expands for wider presets, and handles 1-day archives', () => {
        const archiveDomain = resolveRangeBarDomain({
            startDate: '2025-02-15',
            endDate: '2026-02-15',
            dataMinDate: '2024-09-17',
            dataMaxDate: '2026-02-15'
        });
        assert.strictEqual(archiveDomain.minDate, '2024-09-17');
        assert.strictEqual(archiveDomain.maxDate, '2026-02-15');
        assert.strictEqual(archiveDomain.totalDays, 516);

        // Selecting "Last 5 years" on a 1.5-year DB expands the bar domain smoothly without clipping
        const expandedDomain = resolveRangeBarDomain({
            startDate: '2021-02-15',
            endDate: '2026-02-15',
            dataMinDate: '2024-09-17',
            dataMaxDate: '2026-02-15'
        });
        assert.strictEqual(expandedDomain.minDate, '2021-02-15');
        assert.strictEqual(expandedDomain.maxDate, '2026-02-15');

        // A single-day archive still creates a positive non-zero draggable span
        const singleDayDomain = resolveRangeBarDomain({
            startDate: '2025-07-18',
            endDate: '2025-07-18',
            dataMinDate: '2025-07-18',
            dataMaxDate: '2025-07-18'
        });
        assert.ok(singleDayDomain.totalDays >= 30);
        assert.strictEqual(singleDayDomain.maxDate, '2025-07-18');
    });

    it('generates non-overlapping scale ticks for short, medium, and multi-decade archives', () => {
        for (const [minD, maxD] of [
            ['2025-07-01', '2025-07-31'],
            ['2024-09-17', '2026-02-15'],
            ['2008-03-15', '2026-11-20']
        ]) {
            const ticks = computeRangeBarTicks(minD, maxD);
            assert.ok(ticks.length >= 2 && ticks.length <= 7, `expected 2..7 ticks for ${minD}..${maxD}, got ${ticks.length}`);
            for (let i = 1; i < ticks.length; i++) {
                assert.ok(
                    ticks[i].ratio - ticks[i - 1].ratio >= 0.149,
                    `ticks collided for ${minD}..${maxD}: ${JSON.stringify(ticks)}`
                );
            }
        }
    });
});

describe('DateRangePicker draggable range bar & specific date interactions', () => {
    const { createPicker } = createMockPickerEnvironment();

    it('drags and drops left and right handles and pans the selected window across the bar', () => {
        // Domain: 2025-01-01 .. 2025-04-11 (exact 100-day span on a 300px usable axis -> 3px per day)
        const picker = createPicker({
            startDate: '2025-01-21', // day 20 -> x = 14 + 60 = 74
            endDate: '2025-03-22',   // day 80 -> x = 14 + 240 = 254
            dataMinDate: '2025-01-01',
            dataMaxDate: '2025-04-11'
        });

        const emitted = [];
        picker.addEventListener('date-change', (e) => emitted.push(e.detail));

        const track = picker.querySelector('.date-range-bar-track');
        const startHandle = picker.querySelector('.date-range-handle-start');
        const endHandle = picker.querySelector('.date-range-handle-end');

        // 1. Drag left handle from day 20 (x=74) to day 10 (x=44) — emits once on drop (pointerup)
        const downStart = new Event('pointerdown', { bubbles: true });
        Object.assign(downStart, { button: 0, pointerId: 1, clientX: 70 });
        Object.defineProperty(downStart, 'target', { value: startHandle });
        track.dispatchEvent(downStart);

        const moveStart = new Event('pointermove', { bubbles: true });
        Object.assign(moveStart, { pointerId: 1, clientX: 40 }); // delta -30px -> -10 days -> day 10 (2025-01-11)
        track.dispatchEvent(moveStart);

        // Live preview updates during drag without firing date-change yet
        assert.strictEqual(emitted.length, 0);
        assert.strictEqual(picker.querySelector('[data-endpoint="start"]').textContent, '2025-01-11');
        assert.strictEqual(picker.querySelector('.date-trigger-text').textContent, '2025-01-11 – 2025-03-22');

        const upStart = new Event('pointerup', { bubbles: true });
        Object.assign(upStart, { pointerId: 1, clientX: 40 });
        track.dispatchEvent(upStart);

        assert.strictEqual(emitted.length, 1);
        assert.deepStrictEqual(emitted[0], { startDate: '2025-01-11', endDate: '2025-03-22' });

        // 2. Drag right handle from day 80 (x=254) to day 90 (x=284 -> 2025-04-01)
        const downEnd = new Event('pointerdown', { bubbles: true });
        Object.assign(downEnd, { button: 0, pointerId: 2, clientX: 258 });
        Object.defineProperty(downEnd, 'target', { value: endHandle });
        track.dispatchEvent(downEnd);

        const moveEnd = new Event('pointermove', { bubbles: true });
        Object.assign(moveEnd, { pointerId: 2, clientX: 288 }); // +30px -> +10 days -> day 90
        track.dispatchEvent(moveEnd);

        const upEnd = new Event('pointerup', { bubbles: true });
        Object.assign(upEnd, { pointerId: 2, clientX: 288 });
        track.dispatchEvent(upEnd);

        assert.strictEqual(emitted.length, 2);
        assert.deepStrictEqual(emitted[1], { startDate: '2025-01-11', endDate: '2025-04-01' });

        // 3. Drag middle selection window right by +15px (+5 days), preserving exact 80-day span
        const downWin = new Event('pointerdown', { bubbles: true });
        Object.assign(downWin, { button: 0, pointerId: 3, clientX: 160 });
        track.dispatchEvent(downWin);

        const moveWin = new Event('pointermove', { bubbles: true });
        Object.assign(moveWin, { pointerId: 3, clientX: 175 }); // +15px -> +5 days -> days 15..95
        track.dispatchEvent(moveWin);

        const upWin = new Event('pointerup', { bubbles: true });
        Object.assign(upWin, { pointerId: 3, clientX: 175 });
        track.dispatchEvent(upWin);

        assert.strictEqual(emitted.length, 3);
        assert.deepStrictEqual(emitted[2], { startDate: '2025-01-16', endDate: '2025-04-06' });
    });

    it('supports selecting a specific single date and stepping backward/forward day by day', () => {
        const picker = createPicker({
            startDate: '2025-01-01',
            endDate: '2025-12-31',
            dataMinDate: '2025-01-01',
            dataMaxDate: '2025-12-31'
        });

        const emitted = [];
        picker.addEventListener('date-change', (e) => emitted.push(e.detail));

        const specificInput = picker.querySelector('.specific-date');
        assert.strictEqual(specificInput.value, '');

        // Select a specific date in Advanced -> sets both startDate and endDate to 2025-07-18
        specificInput.value = '2025-07-18';
        specificInput.dispatchEvent(new Event('change', { bubbles: true }));

        assert.strictEqual(emitted.length, 1);
        assert.deepStrictEqual(emitted[0], { startDate: '2025-07-18', endDate: '2025-07-18' });
        assert.strictEqual(picker.startDate, '2025-07-18');
        assert.strictEqual(picker.endDate, '2025-07-18');
        assert.strictEqual(picker.querySelector('.date-trigger-text').textContent, '2025-07-18');
        assert.strictEqual(picker.querySelector('.date-range-span').textContent, '1 day');
        assert.strictEqual(picker.querySelector('.date-specific-group').classList.contains('is-active'), true);

        // Step previous day (‹) -> 2025-07-17
        picker.querySelector('.date-step-prev').dispatchEvent(new Event('click', { bubbles: true }));
        assert.deepStrictEqual(emitted[1], { startDate: '2025-07-17', endDate: '2025-07-17' });
        assert.strictEqual(picker.querySelector('.specific-date').value, '2025-07-17');

        // Step next day (›) -> 2025-07-18
        picker.querySelector('.date-step-next').dispatchEvent(new Event('click', { bubbles: true }));
        assert.deepStrictEqual(emitted[2], { startDate: '2025-07-18', endDate: '2025-07-18' });

        // Both handles remain independently draggable even when converged on a single day
        const track = picker.querySelector('.date-range-bar-track');
        const startHandle = picker.querySelector('.date-range-handle-start');
        const downLeft = new Event('pointerdown', { bubbles: true });
        Object.assign(downLeft, { button: 0, pointerId: 9, clientX: 160 });
        Object.defineProperty(downLeft, 'target', { value: startHandle });
        track.dispatchEvent(downLeft);

        const moveLeft = new Event('pointermove', { bubbles: true });
        Object.assign(moveLeft, { pointerId: 9, clientX: 100 });
        track.dispatchEvent(moveLeft);

        const upLeft = new Event('pointerup', { bubbles: true });
        Object.assign(upLeft, { pointerId: 9, clientX: 100 });
        track.dispatchEvent(upLeft);

        assert.strictEqual(emitted.length, 4);
        assert.ok(emitted[3].startDate < '2025-07-18');
        assert.strictEqual(emitted[3].endDate, '2025-07-18');
        assert.strictEqual(picker.querySelector('.specific-date').value, '');
    });

    it('supports keyboard slider navigation and Shift+Arrow 7-day steps without crossing handles', () => {
        const picker = createPicker({
            startDate: '2025-02-01',
            endDate: '2025-02-10',
            dataMinDate: '2025-01-01',
            dataMaxDate: '2025-03-31'
        });

        const emitted = [];
        picker.addEventListener('date-change', (e) => emitted.push(e.detail));

        const sliderStart = picker.querySelector('.date-range-slider-start');
        const sliderEnd = picker.querySelector('.date-range-slider-end');

        // Shift+ArrowRight on start slider advances +7 days (2025-02-01 -> 2025-02-08)
        const kd = new Event('keydown', { bubbles: true, cancelable: true });
        Object.assign(kd, { key: 'ArrowRight', shiftKey: true });
        sliderStart.dispatchEvent(kd);
        assert.deepStrictEqual(emitted[0], { startDate: '2025-02-08', endDate: '2025-02-10' });

        // Attempting to move start slider past end slider clamps cleanly at endDate (2025-02-10)
        sliderStart.value = String(Number(sliderEnd.value) + 15);
        sliderStart.dispatchEvent(new Event('change', { bubbles: true }));
        assert.deepStrictEqual(emitted[1], { startDate: '2025-02-10', endDate: '2025-02-10' });
    });

    it('clamps fallback popover positioning inside mobile and narrow tablet viewports', () => {
        const picker = createPicker({
            startDate: '2025-02-01',
            endDate: '2025-02-10',
            dataMinDate: '2025-01-01',
            dataMaxDate: '2025-03-31'
        });

        const trigger = picker.querySelector('.date-picker-trigger');
        const popover = picker.querySelector('.date-range-popover');
        const prevWindow = globalThis.window;
        const prevCSS = globalThis.CSS;

        try {
            globalThis.CSS = { supports: () => false };

            // Mobile viewport (375px): trigger near left edge -> clamped symmetrically to 12px..12px
            globalThis.window = { innerWidth: 375 };
            trigger._rect = { left: 46, top: 52, right: 230, bottom: 90, width: 184, height: 38 };
            picker._positionFallbackIfNeeded();
            assert.strictEqual(popover.style.top, '96px');
            assert.strictEqual(popover.style.left, '12px');
            assert.strictEqual(popover.style.right, '12px');

            // Mid-sized viewport (700px): trigger near left edge (right=220) -> rightPx clamped so 412px popover stays >= 8px from left edge
            globalThis.window = { innerWidth: 700 };
            trigger._rect = { left: 36, top: 50, right: 220, bottom: 88, width: 184, height: 38 };
            picker._positionFallbackIfNeeded();
            assert.strictEqual(popover.style.left, 'auto');
            assert.strictEqual(popover.style.right, '280px');
        } finally {
            globalThis.window = prevWindow;
            globalThis.CSS = prevCSS;
        }
    });
});

