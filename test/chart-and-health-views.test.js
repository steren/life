import { describe, it } from 'node:test';
import assert from 'node:assert';
import * as nodeModule from 'node:module';

// Map bare 'chart.js' specifier (resolved via browser importmap in index.html) to a lightweight stub in Node.
const CHART_STUB_URL = 'data:text/javascript,export default class Chart { constructor(canvas, config) { this.canvas = canvas; this.config = config; this.data = config.data; this.options = config.options; } update() {} destroy() {} isDatasetVisible() { return true; } }';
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

const { dbService } = await import('../src/db.js');
const dataRepository = await import('../src/services/data-repository.js');
const { ChartCard, formatYAxisTick } = await import('../src/components/chart-card/chart-card.js');
const { HealthHeartView } = await import('../src/views/health/heart-view.js');
const { HealthBodyView } = await import('../src/views/health/body-view.js');

describe('ChartCard y-axis decimal formatting, inline 7d tooltips, and Height carry-forward', () => {
    it('strips IEEE-754 float noise and forces consistent decimals across y-axis ticks', () => {
        const visceralRawValues = [
            1.7000000000000002,
            1.8000000000000003,
            1.9,
            2,
            2.1,
            2.2,
            2.3000000000000003,
            2.4000000000000004
        ];
        const visceralTicks = visceralRawValues.map(value => ({ value }));
        const formattedVisceral = visceralRawValues.map(v => formatYAxisTick(v, visceralTicks));
        assert.deepStrictEqual(formattedVisceral, ['1.7', '1.8', '1.9', '2.0', '2.1', '2.2', '2.3', '2.4']);

        const heightRawValues = [1.7, 1.75, 1.8, 1.85];
        const heightTicks = heightRawValues.map(value => ({ value }));
        assert.deepStrictEqual(
            heightRawValues.map(v => formatYAxisTick(v, heightTicks, { unit: 'm' })),
            ['1.70 m', '1.75 m', '1.80 m', '1.85 m']
        );

        const stepValues = [0, 2000, 4000];
        const stepTicks = stepValues.map(value => ({ value }));
        assert.deepStrictEqual(
            stepValues.map(v => formatYAxisTick(v, stepTicks, { unit: 'steps' })),
            ['0 steps', '2,000 steps', '4,000 steps']
        );

        const costValues = [0, 0.25, 0.5, 1];
        const costTicks = costValues.map(value => ({ value }));
        assert.deepStrictEqual(
            costValues.map(v => formatYAxisTick(v, costTicks, { unitPrefix: '$' })),
            ['$0.00', '$0.25', '$0.50', '$1.00']
        );

        // Verify unitless chart-card installs formatYAxisTick callback rather than undefined
        const card = new ChartCard();
        card.setTimeSeriesData(
            [{ timestamp: new Date('2026-08-28T12:00:00').getTime(), vf: 2.1 }],
            {
                series: [{ label: 'Visceral Fat', key: 'vf', color: '--accent-orange' }],
                startDate: '2026-08-28',
                endDate: '2026-08-29',
                unit: ''
            }
        );
        const yCallback = card.chartInstance.options.scales.y.ticks.callback;
        assert.strictEqual(typeof yCallback, 'function');
        assert.strictEqual(yCallback(2.4000000000000004, 7, visceralTicks), '2.4');
        assert.strictEqual(yCallback(2, 3, visceralTicks), '2.0');
    });

    it('formats 1d and 7d values on a single tooltip line per series', () => {
        const card = new ChartCard();
        const points = [
            { timestamp: new Date('2026-08-24T12:00:00').getTime(), protein_g: 80 },
            { timestamp: new Date('2026-08-26T12:00:00').getTime(), protein_g: 94.21 },
            { timestamp: new Date('2026-08-29T12:00:00').getTime(), protein_g: 123.09 }
        ];
        card.setTimeSeriesData(points, {
            series: [{ label: 'Protein', key: 'protein_g', color: '--accent-red' }],
            startDate: '2026-08-24',
            endDate: '2026-08-29',
            unit: 'g'
        });

        const chart = card.chartInstance;
        const tooltipOpts = chart.options.plugins.tooltip;
        const rawDs = chart.data.datasets[0];
        const avgDs = chart.data.datasets[1];

        // Index 5 = 2026-08-29 (has both 1d=123.09 and 7d=(80+94.21+123.09)/3 = 99.1)
        const rawItemDay5 = { chart, dataset: rawDs, datasetIndex: 0, dataIndex: 5, parsed: { y: rawDs.data[5] } };
        const avgItemDay5 = { chart, dataset: avgDs, datasetIndex: 1, dataIndex: 5, parsed: { y: avgDs.data[5] } };
        assert.strictEqual(tooltipOpts.filter(rawItemDay5), false, 'Duplicate 1d tooltip row is suppressed when 7d row is active');
        assert.strictEqual(tooltipOpts.filter(avgItemDay5), true);
        assert.strictEqual(tooltipOpts.callbacks.label(avgItemDay5), 'Protein: 123.09 g (7d: 99.1 g)');

        // Index 1 = 2026-08-25 (no 1d measurement, bridged by 7d rolling average = 80)
        const rawItemGap = { chart, dataset: rawDs, datasetIndex: 0, dataIndex: 1, parsed: { y: rawDs.data[1] } };
        const avgItemGap = { chart, dataset: avgDs, datasetIndex: 1, dataIndex: 1, parsed: { y: avgDs.data[1] } };
        assert.strictEqual(tooltipOpts.filter(rawItemGap), false);
        assert.strictEqual(tooltipOpts.filter(avgItemGap), true);
        assert.strictEqual(tooltipOpts.callbacks.label(avgItemGap), 'Protein (7d): 80 g');
    });

    it('carries forward the latest prior height data point for the curve when range has no height rows', async () => {
        await dbService.connectBytes(null);
        dataRepository.insertRecord('height', {
            timestamp: new Date('2013-06-26T16:04:50').getTime(),
            height_m: 1.78,
            source: 'withings',
            note: 'Initial profile height'
        });

        const heightRows = dataRepository.getTimeSeriesData('height', '2026-01-01', '2026-01-05', 'ASC', {
            includePrior: true,
            valueColumn: 'height_m'
        });
        assert.strictEqual(heightRows.length, 1);
        assert.strictEqual(heightRows[0].height_m, 1.78);

        const card = new ChartCard();
        card.setTimeSeriesData(heightRows, {
            series: [{ label: 'Height', key: 'height_m', color: '--accent-blue' }],
            startDate: '2026-01-01',
            endDate: '2026-01-05',
            unit: 'm',
            carryForward: true
        });

        const chart = card.chartInstance;
        assert.deepStrictEqual(chart.data.datasets[0].data, [null, null, null, null, null]);
        assert.deepStrictEqual(chart.data.datasets[1].data, [1.78, 1.78, 1.78, 1.78, 1.78]);
        assert.strictEqual(card.notesMap.size, 0, 'Pre-range note must not leak into current range');

        const tooltipLabel = chart.options.plugins.tooltip.callbacks.label({
            chart,
            dataset: chart.data.datasets[1],
            datasetIndex: 1,
            dataIndex: 2,
            parsed: { y: 1.78 }
        });
        assert.strictEqual(tooltipLabel, 'Height: 1.78 m');

        // Verify HealthBodyView wires includePrior + carryForward on body-height-chart
        const captured = new Map();
        const bodyView = new HealthBodyView();
        bodyView.startDate = '2026-01-01';
        bodyView.endDate = '2026-01-05';
        bodyView.querySelector = (sel) => {
            const match = sel.match(/chart-id="([^"]+)"/);
            if (!match) return null;
            const id = match[1];
            return {
                setDateRange() {},
                setTimeSeriesData(data, cfg) {
                    captured.set(id, { data, cfg });
                }
            };
        };
        await bodyView.render();
        const heightBound = captured.get('body-height-chart');
        assert.ok(heightBound, 'body-height-chart should be bound');
        assert.strictEqual(heightBound.cfg.carryForward, true);
        assert.strictEqual(heightBound.data.length, 1);
        assert.strictEqual(heightBound.data[0].height_m, 1.78);
    });

    it('removes the ECG Recordings list from HealthHeartView while keeping the ECG Intervals chart', async () => {
        await dbService.connectBytes(null);
        dataRepository.insertRecord('heart', {
            timestamp: new Date('2026-06-15T11:30:00Z').getTime(),
            heart_rate_bpm: 63,
            ecg_afib_result: 'Sinus Rhythm',
            ecg_leads: 'Lead DI',
            ecg_pr_ms: 146,
            ecg_qrs_ms: 88,
            ecg_qt_ms: 372,
            ecg_qtc_ms: 401,
            source: 'withings',
            note: 'Normal sinus rhythm'
        });

        const heartView = new HealthHeartView();
        heartView.startDate = '2026-01-01';
        heartView.endDate = '2026-12-31';
        await heartView.render();

        assert.ok(!heartView.innerHTML.includes('ECG Recordings'), 'ECG Recordings list heading must be removed');
        assert.ok(!heartView.innerHTML.includes('ecg-list'), '#ecg-list must not be rendered');
        assert.ok(heartView.innerHTML.includes('ecg-intervals-chart'), 'ECG Intervals chart should still render');
    });
});
