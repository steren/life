import * as dataRepository from '../services/data-repository.js';
import { DataView } from '../components/data-view/data-view.js';
import { ChartColors } from '../utils/style.js';

export class EnergyView extends DataView {
    constructor() {
        super();
    }

    connectedCallback() {
        super.connectedCallback();
        this.innerHTML = '<div class="loading-overlay">Loading Energy View...</div>';

        setTimeout(() => {
            this.setupView();
            this.refresh();
        }, 50);
    }

    setupView() {
        this.innerHTML = '';
        const template = document.getElementById('energy-view-template');
        const content = template.content.cloneNode(true);
        this.appendChild(content);

        const loader = this.querySelector('.loading-overlay');
        if (loader) loader.classList.remove('hidden');
    }

    async loadData() {
        const startDate = this.startDate;
        const endDate = this.endDate;

        // Read electricity_hourly once and reuse across all three electricity charts
        const hourlyData = dataRepository.getTimeSeriesData('electricity_hourly', startDate, endDate, 'ASC');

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

        const netGridData = hourlyData.map(row => ({
            ...row,
            net_grid_kwh: (row.grid_import_kwh || 0) - (row.grid_export_kwh || 0)
        }));

        await this.renderMultiLineChart(
            'grid-flow-chart',
            netGridData,
            [{ label: 'Net Grid (Import-Export)', col: 'net_grid_kwh', color: ChartColors.Orange }],
            startDate,
            endDate,
            'electricity_hourly',
            'sum',
            'kWh'
        );

        await this.renderDailyCostChart(startDate, endDate, hourlyData);

        await this.createSingleLineChart('gas-chart', 'Gas Import', 'gas_daily', 'usage_therms', ChartColors.Red, startDate, endDate, 'therms');
        await this.createSingleLineChart('water-chart', 'Water Usage', 'water_daily', 'usage_liters', ChartColors.Blue, startDate, endDate, 'L');
    }

    async renderDailyCostChart(startDate, endDate, hourlyData) {
        const chartCard = this.querySelector('chart-card[chart-id="energy-cost-chart"]');
        if (!chartCard) return;

        const costByDay = new Map();
        const addCosts = (rows, key) => {
            rows.forEach(row => {
                if (row.cost_usd == null) return;
                const dayTs = new Date(row.timestamp).setHours(0, 0, 0, 0);
                const entry = costByDay.get(dayTs) || { timestamp: dayTs, electricity_cost: null, gas_cost: null };
                entry[key] = (entry[key] || 0) + row.cost_usd;
                costByDay.set(dayTs, entry);
            });
        };

        addCosts(hourlyData, 'electricity_cost');
        addCosts(dataRepository.getTimeSeriesData('gas_daily', startDate, endDate, 'ASC'), 'gas_cost');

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

    async renderMultiLineChart(chartId, data, datasetsConfig, startDate, endDate, tableName = '', aggregation = 'avg', unit = '') {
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
            endDate
        });
    }

    async createSingleLineChart(chartId, label, tableName, valueCol, color, startDate, endDate, unit = '') {
        const chartCard = this.querySelector(`chart-card[chart-id="${chartId}"]`);
        if (!chartCard) return;

        const tables = dataRepository.getTables();
        if (!tables.includes(tableName)) {
            chartCard.insertAdjacentHTML('beforeend', `<p>Table not found.</p>`);
            return;
        }

        const data = dataRepository.getTimeSeriesData(tableName, startDate, endDate, 'ASC');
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
