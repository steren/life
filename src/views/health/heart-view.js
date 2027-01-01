import * as dataRepository from '../../services/data-repository.js';
import { DataView } from '../../components/data-view/data-view.js';
import { ChartColors } from '../../utils/style.js';

export class HealthHeartView extends DataView {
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

        const hasRestingHr = dataRepository.tableHasNonNull('heart', 'hr_resting_bpm');
        const hasHrv = dataRepository.tableHasNonNull('heart', ['hrv_rmssd_ms', 'hrv_sdnn_ms']);
        const hasSpo2 = dataRepository.tableHasNonNull('heart', 'spo2_percent');
        const hasPwv = dataRepository.tableHasNonNull('heart', 'pwv_meters_per_second');
        const hasVascularAge = dataRepository.tableHasNonNull('heart', 'vascular_age_years');
        const hasEcgIntervals = dataRepository.tableHasNonNull('heart', ['ecg_pr_ms', 'ecg_qrs_ms', 'ecg_qt_ms', 'ecg_qtc_ms']);

        this.innerHTML = `
            <div class="dashboard-grid">
                <chart-card title="Blood Pressure" chart-id="bp-chart"></chart-card>
                <chart-card title="Heart Rate" chart-id="hr-chart"></chart-card>
                ${hasHrv ? '<chart-card title="Heart Rate Variability" chart-id="hrv-chart"></chart-card>' : ''}
                ${hasSpo2 ? '<chart-card title="Blood Oxygen (SpO2)" chart-id="spo2-chart" y-min="90" y-max="100"></chart-card>' : ''}
                ${hasPwv ? '<chart-card title="Pulse Wave Velocity" chart-id="pwv-chart"></chart-card>' : ''}
                ${hasVascularAge ? '<chart-card title="Vascular Age" chart-id="vascular-age-chart"></chart-card>' : ''}
                ${hasEcgIntervals ? '<chart-card title="ECG Intervals" chart-id="ecg-intervals-chart"></chart-card>' : ''}
            </div>
        `;

        const valid = dataRepository.getTables().includes('heart');
        if (!valid) return;

        const data = dataRepository.getTimeSeriesData('heart', startDate, endDate, 'ASC');

        this.bindSeries('bp-chart', data, [
            { label: 'Systolic', key: 'systolic_mmhg', color: ChartColors.Red },
            { label: 'Diastolic', key: 'diastolic_mmhg', color: ChartColors.Blue }
        ], startDate, endDate, 'mmHg');

        const hrSeries = [{ label: 'Heart Rate', key: 'heart_rate_bpm', color: ChartColors.Red }];
        if (hasRestingHr) {
            hrSeries.push({ label: 'Resting HR', key: 'hr_resting_bpm', color: ChartColors.Cyan });
        }
        this.bindSeries('hr-chart', data, hrSeries, startDate, endDate, 'bpm');

        if (hasHrv) {
            const hrvSeries = [];
            if (dataRepository.tableHasNonNull('heart', 'hrv_rmssd_ms')) {
                hrvSeries.push({ label: 'RMSSD', key: 'hrv_rmssd_ms', color: ChartColors.Green });
            }
            if (dataRepository.tableHasNonNull('heart', 'hrv_sdnn_ms')) {
                hrvSeries.push({ label: 'SDNN', key: 'hrv_sdnn_ms', color: ChartColors.Blue });
            }
            this.bindSeries('hrv-chart', data, hrvSeries, startDate, endDate, 'ms');
        }

        if (hasSpo2) {
            this.bindSeries('spo2-chart', data, [
                { label: 'SpO2', key: 'spo2_percent', color: ChartColors.Cyan }
            ], startDate, endDate, '%');
        }

        if (hasPwv) {
            this.bindSeries('pwv-chart', data, [
                { label: 'PWV', key: 'pwv_meters_per_second', color: ChartColors.Orange }
            ], startDate, endDate, 'm/s');
        }

        if (hasVascularAge) {
            this.bindSeries('vascular-age-chart', data, [
                { label: 'Vascular Age', key: 'vascular_age_years', color: ChartColors.Magenta }
            ], startDate, endDate, 'yr');
        }

        if (hasEcgIntervals) {
            const ecgSeries = [];
            if (dataRepository.tableHasNonNull('heart', 'ecg_qtc_ms')) {
                ecgSeries.push({ label: 'QTc', key: 'ecg_qtc_ms', color: ChartColors.Red });
            }
            if (dataRepository.tableHasNonNull('heart', 'ecg_qt_ms')) {
                ecgSeries.push({ label: 'QT', key: 'ecg_qt_ms', color: ChartColors.Orange });
            }
            if (dataRepository.tableHasNonNull('heart', 'ecg_pr_ms')) {
                ecgSeries.push({ label: 'PR', key: 'ecg_pr_ms', color: ChartColors.Blue });
            }
            if (dataRepository.tableHasNonNull('heart', 'ecg_qrs_ms')) {
                ecgSeries.push({ label: 'QRS', key: 'ecg_qrs_ms', color: ChartColors.Green });
            }
            this.bindSeries('ecg-intervals-chart', data, ecgSeries, startDate, endDate, 'ms');
        }
    }

    bindSeries(chartId, data, series, startDate, endDate, unit = '') {
        const chartCard = this.querySelector(`chart-card[chart-id="${chartId}"]`);
        if (!chartCard) return;
        chartCard.setDateRange(startDate, endDate);
        chartCard.setTimeSeriesData(data, {
            series,
            unit,
            startDate,
            endDate,
            interval: 'daily'
        });
    }
}

customElements.define('health-heart-view', HealthHeartView);
