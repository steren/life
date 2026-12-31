import * as dataRepository from '../../services/data-repository.js';
import { DataView } from '../../components/data-view/data-view.js';
import { ChartColors } from '../../utils/style.js';

function isLoggedNutritionRow(row) {
    return Boolean(
        row.completed ||
        row.note ||
        row.energy_kcal ||
        row.fat_g ||
        row.carbs_g ||
        row.protein_g ||
        row.water_g
    );
}

export class HealthNutritionView extends DataView {
    constructor() {
        super();
    }

    connectedCallback() {
        super.connectedCallback();
        this.render();
    }

    onDateRangeChanged() {
        this.render();
    }

    async render() {
        const startDate = this.startDate;
        const endDate = this.endDate;

        this.innerHTML = `
            <div class="dashboard-grid">
                <chart-card title="Energy Intake" chart-id="energy-chart"></chart-card>
                <chart-card title="Macronutrients" chart-id="macros-chart"></chart-card>
                <chart-card title="Water Intake" chart-id="water-chart"></chart-card>
            </div>
        `;

        // Energy Chart
        this.createChart('energy-chart', 'Calories', 'nutrition_daily', 'energy_kcal', ChartColors.Yellow, startDate, endDate, 'kcal');

        // Macros Chart (Multi-series)
        this.createMultiSeriesChart('macros-chart', [
            { label: 'Protein', key: 'protein_g', color: ChartColors.Red },
            { label: 'Carbs', key: 'carbs_g', color: ChartColors.Blue },
            { label: 'Fat', key: 'fat_g', color: ChartColors.Orange }
        ], 'nutrition_daily', startDate, endDate, 'g');

        // Water Chart
        this.createChart('water-chart', 'Water', 'nutrition_daily', 'water_g', ChartColors.Blue, startDate, endDate, 'g');
    }

    async createChart(chartId, label, tableName, valueCol, color, startDate, endDate, unit = '') {
        const chartCard = this.querySelector(`chart-card[chart-id="${chartId}"]`);
        if (!chartCard) return;

        const valid = await this.checkTable(tableName);
        if (!valid) {
            chartCard.innerHTML += `<p>Table "${tableName}" not found.</p>`;
            return;
        }

        const data = dataRepository.getTimeSeriesData(tableName, startDate, endDate, 'ASC')
            .filter(row => tableName !== 'nutrition_daily' || isLoggedNutritionRow(row));

        chartCard.setDateRange(startDate, endDate);

        chartCard.setTimeSeriesData(data, {
            series: [{
                label: label,
                key: valueCol || 'value',
                color: color
            }],
            unit,
            startDate: startDate,
            endDate: endDate,
            interval: 'daily',
            fill: true
        });
    }

    async createMultiSeriesChart(chartId, seriesConfig, tableName, startDate, endDate, unit = '') {
        const chartCard = this.querySelector(`chart-card[chart-id="${chartId}"]`);
        if (!chartCard) return;

        const valid = await this.checkTable(tableName);
        if (!valid) {
            chartCard.innerHTML += `<p>Table "${tableName}" not found.</p>`;
            return;
        }

        const data = dataRepository.getTimeSeriesData(tableName, startDate, endDate, 'ASC')
            .filter(row => tableName !== 'nutrition_daily' || isLoggedNutritionRow(row));

        chartCard.setDateRange(startDate, endDate);

        chartCard.setTimeSeriesData(data, {
            series: seriesConfig,
            unit,
            startDate: startDate,
            endDate: endDate,
            interval: 'daily',
            fill: true
        });
    }

    async checkTable(tableName) {
        const tables = dataRepository.getTables();
        return tables.includes(tableName);
    }
}

customElements.define('health-nutrition-view', HealthNutritionView);
