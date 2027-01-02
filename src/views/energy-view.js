import * as dataRepository from '../services/data-repository.js';
import { DataView } from '../components/data-view/data-view.js';
import { ChartColors } from '../utils/style.js';
import { shiftLocalDays } from '../utils/day-range.js';

export class EnergyView extends DataView {
    constructor() {
        super();
        this.selectedLocation = '';
    }

    connectedCallback() {
        super.connectedCallback();
        this.setupView();
        this.refresh();
    }

    setupView() {
        this.innerHTML = '';
        const template = document.getElementById('energy-view-template');
        const content = template.content.cloneNode(true);
        this.appendChild(content);

        const locSelect = this.querySelector('#energy-location-select');
        if (locSelect) {
            locSelect.addEventListener('change', (e) => {
                this.selectedLocation = e.target.value;
                this.loadData();
            });
        }
    }

    _syncLocationSelector() {
        const controls = this.querySelector('#energy-controls');
        const locSelect = this.querySelector('#energy-location-select');
        if (!controls || !locSelect) return '';

        const locations = dataRepository.getEnergyLocations();
        if (locations.length === 0) {
            controls.hidden = true;
            this.selectedLocation = '';
            return '';
        }

        controls.hidden = false;
        locSelect.innerHTML = '';

        if (locations.length === 1) {
            const opt = document.createElement('option');
            opt.value = locations[0];
            opt.textContent = locations[0];
            locSelect.appendChild(opt);
            this.selectedLocation = locations[0];
            locSelect.value = locations[0];
            return locations[0];
        }

        const allOpt = document.createElement('option');
        allOpt.value = '';
        allOpt.textContent = `All Locations (${locations.length})`;
        locSelect.appendChild(allOpt);

        for (const loc of locations) {
            const opt = document.createElement('option');
            opt.value = loc;
            opt.textContent = loc;
            locSelect.appendChild(opt);
        }

        if (this.selectedLocation && !locations.includes(this.selectedLocation)) {
            this.selectedLocation = '';
        }
        locSelect.value = this.selectedLocation;
        return this.selectedLocation;
    }

    async loadData() {
        const startDate = this.startDate;
        const endDate = this.endDate;
        const location = this._syncLocationSelector();

        // Single projected SQL read (including net_grid_kwh) shared across all three electricity charts
        const hourlyData = dataRepository.getElectricitySeries(startDate, endDate, { location });

        await this.renderMultiLineChart(
            'solar-chart',
            hourlyData,
            [
                { label: 'Solar Production', col: 'solar_kwh', color: ChartColors.Yellow },
                { label: 'Consumption', col: 'home_consumption_kwh', color: ChartColors.Magenta }
            ],
            startDate,
            endDate,
            'electricity_hourly',
            'sum',
            'kWh'
        );

        await this.renderMultiLineChart(
            'grid-flow-chart',
            hourlyData,
            [{ label: 'Net Grid (Import-Export)', col: 'net_grid_kwh', color: ChartColors.Orange }],
            startDate,
            endDate,
            'electricity_hourly',
            'sum',
            'kWh',
            { showZeroLine: true }
        );

        await this.renderDailyCostChart(startDate, endDate, hourlyData, location);

        await this.createSingleLineChart('gas-chart', 'Gas Import', 'gas_daily', 'usage_therms', ChartColors.Red, startDate, endDate, 'therms', location);
        await this.createSingleLineChart('water-chart', 'Water Usage', 'water_daily', 'usage_liters', ChartColors.Blue, startDate, endDate, 'L', location);
    }

    async renderDailyCostChart(startDate, endDate, hourlyData, location = '') {
        const chartCard = this.querySelector('chart-card[chart-id="energy-cost-chart"]');
        if (!chartCard) return;

        const costByDay = new Map();
        const addCosts = (rows, key) => {
            let curDayStart = -Infinity;
            let curDayEnd = -Infinity;
            let curEntry = null;

            for (let i = 0; i < rows.length; i++) {
                const row = rows[i];
                if (row.cost_usd == null) continue;
                const ts = row.timestamp;
                if (ts < curDayStart || ts >= curDayEnd) {
                    curDayStart = new Date(ts).setHours(0, 0, 0, 0);
                    curDayEnd = shiftLocalDays(curDayStart, 1);
                    curEntry = costByDay.get(curDayStart);
                    if (!curEntry) {
                        curEntry = { timestamp: curDayStart, electricity_cost: null, gas_cost: null };
                        costByDay.set(curDayStart, curEntry);
                    }
                }
                curEntry[key] = (curEntry[key] || 0) + row.cost_usd;
            }
        };

        addCosts(hourlyData, 'electricity_cost');
        addCosts(dataRepository.getEnergyDailySeries('gas_daily', startDate, endDate, { location }), 'gas_cost');

        const data = Array.from(costByDay.values())
            .map(entry => ({
                ...entry,
                electricity_cost: entry.electricity_cost == null ? null : Math.round(entry.electricity_cost * 100) / 100,
                gas_cost: entry.gas_cost == null ? null : Math.round(entry.gas_cost * 100) / 100
            }))
            .sort((a, b) => a.timestamp - b.timestamp);

        chartCard.setDateRange(startDate, endDate);
        chartCard.setTimeSeriesData(data, {
            series: [
                { label: 'Electricity', key: 'electricity_cost', color: ChartColors.Orange },
                { label: 'Gas', key: 'gas_cost', color: ChartColors.Red }
            ],
            unitPrefix: '$',
            startDate,
            endDate,
            interval: 'daily',
            aggregation: 'sum',
            stacked: true,
            fill: true
        });
    }

    async renderMultiLineChart(chartId, data, datasetsConfig, startDate, endDate, tableName = '', aggregation = 'avg', unit = '', extraOptions = {}) {
        const chartCard = this.querySelector(`chart-card[chart-id="${chartId}"]`);
        if (!chartCard) return;

        chartCard.setDateRange(startDate, endDate);
        const interval = this._detectInterval(data, tableName);

        chartCard.setTimeSeriesData(data, {
            series: datasetsConfig.map(cfg => ({
                label: cfg.label,
                key: cfg.col,
                color: cfg.color,
                aggregation
            })),
            unit,
            interval,
            aggregation,
            startDate,
            endDate,
            ...extraOptions
        });
    }

    async createSingleLineChart(chartId, label, tableName, valueCol, color, startDate, endDate, unit = '', location = '') {
        const chartCard = this.querySelector(`chart-card[chart-id="${chartId}"]`);
        if (!chartCard) return;

        const tables = dataRepository.getTables();
        if (!tables.includes(tableName)) {
            chartCard.insertAdjacentHTML('beforeend', `<p>Table not found.</p>`);
            return;
        }

        const data = dataRepository.getEnergyDailySeries(tableName, startDate, endDate, { location });
        chartCard.setDateRange(startDate, endDate);
        const interval = this._detectInterval(data, tableName);

        chartCard.setTimeSeriesData(data, {
            series: [{
                label,
                key: valueCol,
                color,
                aggregation: 'sum'
            }],
            unit,
            interval,
            aggregation: 'sum',
            startDate,
            endDate
        });
    }

    _detectInterval(data, tableName) {
        if (data.length >= 2) {
            const gaps = [];
            for (let i = 1; i < Math.min(data.length, 10); i++) {
                gaps.push(data[i].timestamp - data[i - 1].timestamp);
            }
            const medianGap = gaps.sort((a, b) => a - b)[Math.floor(gaps.length / 2)];
            if (medianGap >= 12 * 3600 * 1000) return 'daily';
            return 'hourly';
        }
        return tableName.includes('hourly') ? 'hourly' : 'daily';
    }
}

customElements.define('energy-view', EnergyView);
