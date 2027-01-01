import * as dataRepository from '../../services/data-repository.js';
import { DataView } from '../../components/data-view/data-view.js';
import { ChartColors } from '../../utils/style.js';

export class HealthBodyView extends DataView {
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

        const hasVisceral = dataRepository.tableHasNonNull('weight', 'visceral_fat_index');
        const hasBmr = dataRepository.tableHasNonNull('weight', 'bmr_kcal');
        const hasMetabolicAge = dataRepository.tableHasNonNull('weight', 'metabolic_age_years');
        const hasBodyWaterSplit = dataRepository.tableHasNonNull('weight', ['intracellular_water_kg', 'extracellular_water_kg']);
        const hasNerve = dataRepository.tableHasNonNull('weight', 'nerve_health_score');
        const hasTempRange = dataRepository.tableHasNonNull('body_temperature', ['temperature_min_c', 'temperature_max_c']);

        this.innerHTML = `
            <div class="dashboard-grid">
                <chart-card title="Weight" chart-id="body-weight-chart" y-grace="0.5"></chart-card>
                <chart-card title="Body Composition" chart-id="body-composition-chart"></chart-card>
                ${hasVisceral ? '<chart-card title="Visceral Fat" chart-id="body-visceral-chart"></chart-card>' : ''}
                ${hasBmr ? '<chart-card title="Basal Metabolic Rate (BMR)" chart-id="body-bmr-chart"></chart-card>' : ''}
                ${hasMetabolicAge ? '<chart-card title="Metabolic Age" chart-id="body-metabolic-age-chart"></chart-card>' : ''}
                ${hasBodyWaterSplit ? '<chart-card title="Intracellular vs Extracellular Water" chart-id="body-water-split-chart"></chart-card>' : ''}
                ${hasNerve ? '<chart-card title="Foot Nerve Health Score" chart-id="body-nerve-chart"></chart-card>' : ''}
                <chart-card title="Height" chart-id="body-height-chart"></chart-card>
                <chart-card title="Body Temperature" chart-id="body-temp-chart"></chart-card>
            </div>
        `;

        const weightData = dataRepository.getTables().includes('weight')
            ? dataRepository.getTimeSeriesData('weight', startDate, endDate, 'ASC')
            : [];

        this.bindSeries('body-weight-chart', weightData, [
            { label: 'Weight', key: 'weight_kg', color: ChartColors.Magenta }
        ], startDate, endDate, 'kg');

        this.bindSeries('body-composition-chart', weightData, [
            { label: 'Fat', key: 'fat_mass_kg', color: ChartColors.Yellow },
            { label: 'Muscle', key: 'muscle_mass_kg', color: ChartColors.Red },
            { label: 'Bone', key: 'bone_mass_kg', color: ChartColors.Blue },
            { label: 'Water', key: 'hydration_kg', color: ChartColors.Cyan }
        ], startDate, endDate, 'kg', { stacked: true, fill: true });

        if (hasVisceral) {
            this.bindSeries('body-visceral-chart', weightData, [
                { label: 'Visceral Fat', key: 'visceral_fat_index', color: ChartColors.Orange }
            ], startDate, endDate, '');
        }

        if (hasBmr) {
            this.bindSeries('body-bmr-chart', weightData, [
                { label: 'BMR', key: 'bmr_kcal', color: ChartColors.Green }
            ], startDate, endDate, 'kcal');
        }

        if (hasMetabolicAge) {
            this.bindSeries('body-metabolic-age-chart', weightData, [
                { label: 'Metabolic Age', key: 'metabolic_age_years', color: ChartColors.Magenta }
            ], startDate, endDate, 'yr');
        }

        if (hasBodyWaterSplit) {
            this.bindSeries('body-water-split-chart', weightData, [
                { label: 'Intracellular', key: 'intracellular_water_kg', color: ChartColors.Blue },
                { label: 'Extracellular', key: 'extracellular_water_kg', color: ChartColors.Cyan }
            ], startDate, endDate, 'kg', { stacked: true, fill: true });
        }

        if (hasNerve) {
            this.bindSeries('body-nerve-chart', weightData, [
                { label: 'Nerve Score', key: 'nerve_health_score', color: ChartColors.Cyan }
            ], startDate, endDate, 'pts');
        }

        this.createChart('body-height-chart', 'Height', 'height', 'height_m', ChartColors.Blue, startDate, endDate, 'm');

        if (dataRepository.getTables().includes('body_temperature')) {
            const tempData = dataRepository.getTimeSeriesData('body_temperature', startDate, endDate, 'ASC');
            const tempSeries = [{ label: 'Temperature', key: 'temperature_c', color: ChartColors.Red }];
            if (hasTempRange) {
                tempSeries.push(
                    { label: 'Daily Min', key: 'temperature_min_c', color: ChartColors.Blue },
                    { label: 'Daily Max', key: 'temperature_max_c', color: ChartColors.Orange }
                );
            }
            this.bindSeries('body-temp-chart', tempData, tempSeries, startDate, endDate, '°C');
        }
    }

    bindSeries(chartId, data, series, startDate, endDate, unit = '', extraOpts = {}) {
        const chartCard = this.querySelector(`chart-card[chart-id="${chartId}"]`);
        if (!chartCard) return;
        chartCard.setDateRange(startDate, endDate);
        chartCard.setTimeSeriesData(data, {
            series,
            unit,
            startDate,
            endDate,
            interval: 'daily',
            ...extraOpts
        });
    }

    async createChart(chartId, label, tableName, valueCol, color, startDate, endDate, unit = '') {
        const chartCard = this.querySelector(`chart-card[chart-id="${chartId}"]`);
        if (!chartCard) return;
        if (!dataRepository.getTables().includes(tableName)) {
            chartCard.innerHTML += `<p>Table "${tableName}" not found.</p>`;
            return;
        }
        const data = dataRepository.getTimeSeriesData(tableName, startDate, endDate, 'ASC');
        this.bindSeries(chartId, data, [{ label, key: valueCol || 'value', color }], startDate, endDate, unit);
    }
}

customElements.define('health-body-view', HealthBodyView);
