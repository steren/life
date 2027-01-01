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
        const hasSegmentMuscle = dataRepository.tableHasNonNull('weight', [
            'muscle_mass_torso_kg', 'muscle_mass_left_arm_kg', 'muscle_mass_right_arm_kg',
            'muscle_mass_left_leg_kg', 'muscle_mass_right_leg_kg'
        ]);
        const hasSegmentFat = dataRepository.tableHasNonNull('weight', [
            'fat_mass_torso_kg', 'fat_mass_left_arm_kg', 'fat_mass_right_arm_kg',
            'fat_mass_left_leg_kg', 'fat_mass_right_leg_kg'
        ]);
        const hasBmr = dataRepository.tableHasNonNull('weight', 'bmr_kcal');
        const hasMetabolicAge = dataRepository.tableHasNonNull('weight', 'metabolic_age_years');
        const hasBodyWaterSplit = dataRepository.tableHasNonNull('weight', ['intracellular_water_kg', 'extracellular_water_kg']);
        const hasNerve = dataRepository.tableHasNonNull('weight', 'nerve_health_score');
        const hasTempRange = dataRepository.tableHasNonNull('body_temperature', ['temperature_min_c', 'temperature_max_c']);

        this.innerHTML = `
            <div class="dashboard-grid">
                <chart-card title="Weight" chart-id="body-weight-chart" y-grace="0.5"></chart-card>
                <chart-card title="Body Composition" chart-id="body-composition-chart"></chart-card>
                ${hasSegmentMuscle ? '<chart-card title="Muscle Mass by Segment" chart-id="body-segment-muscle-chart"></chart-card>' : ''}
                ${hasSegmentFat ? '<chart-card title="Fat Mass by Segment" chart-id="body-segment-fat-chart"></chart-card>' : ''}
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

        if (hasSegmentMuscle) {
            this.bindSeries('body-segment-muscle-chart', weightData, [
                { label: 'Torso', key: 'muscle_mass_torso_kg', color: ChartColors.Red },
                { label: 'Left Leg', key: 'muscle_mass_left_leg_kg', color: ChartColors.Blue },
                { label: 'Right Leg', key: 'muscle_mass_right_leg_kg', color: ChartColors.Cyan },
                { label: 'Left Arm', key: 'muscle_mass_left_arm_kg', color: ChartColors.Orange },
                { label: 'Right Arm', key: 'muscle_mass_right_arm_kg', color: ChartColors.Green }
            ], startDate, endDate, 'kg');
        }

        if (hasSegmentFat) {
            this.bindSeries('body-segment-fat-chart', weightData, [
                { label: 'Torso', key: 'fat_mass_torso_kg', color: ChartColors.Orange },
                { label: 'Left Leg', key: 'fat_mass_left_leg_kg', color: ChartColors.Blue },
                { label: 'Right Leg', key: 'fat_mass_right_leg_kg', color: ChartColors.Cyan },
                { label: 'Left Arm', key: 'fat_mass_left_arm_kg', color: ChartColors.Yellow },
                { label: 'Right Arm', key: 'fat_mass_right_arm_kg', color: ChartColors.Magenta }
            ], startDate, endDate, 'kg');
        }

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

        if (dataRepository.getTables().includes('height')) {
            const heightData = dataRepository.getTimeSeriesData('height', startDate, endDate, 'ASC', {
                includePrior: true,
                valueColumn: 'height_m'
            });
            this.bindSeries('body-height-chart', heightData, [
                { label: 'Height', key: 'height_m', color: ChartColors.Blue }
            ], startDate, endDate, 'm', { carryForward: true });
        } else {
            const heightCard = this.querySelector('chart-card[chart-id="body-height-chart"]');
            if (heightCard) heightCard.innerHTML += '<p>Table "height" not found.</p>';
        }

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
}

customElements.define('health-body-view', HealthBodyView);
