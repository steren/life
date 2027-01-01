import * as dataRepository from '../../services/data-repository.js';
import { DataView } from '../../components/data-view/data-view.js';
import { ChartColors } from '../../utils/style.js';
import { formatLocalDateTime } from '../../utils/day-range.js';
import { escapeHtml } from '../../utils/html.js';

const ECG_PAGE_STEP = 30;

export class HealthHeartView extends DataView {
    constructor() {
        super();
        this.ecgLimit = ECG_PAGE_STEP;
    }

    connectedCallback() {
        super.connectedCallback();
        this.render();
    }

    onDateRangeChanged() {
        this.ecgLimit = ECG_PAGE_STEP;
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
        const hasEcg = dataRepository.tableHasNonNull('heart', ['ecg_afib_result', 'ecg_leads', 'ecg_pr_ms', 'ecg_qrs_ms', 'ecg_qt_ms', 'ecg_qtc_ms']);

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
            ${hasEcg ? `
                <div class="list-container">
                    <div class="list-header">
                        <h3>ECG Recordings</h3>
                    </div>
                    <ul id="ecg-list" class="data-list"></ul>
                    <div id="ecg-more-container" class="table-pagination" hidden></div>
                </div>
            ` : ''}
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

        if (hasEcg) {
            this.renderEcgList(startDate, endDate);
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

    renderEcgList(startDate, endDate) {
        const listEl = this.querySelector('#ecg-list');
        const moreEl = this.querySelector('#ecg-more-container');
        if (!listEl) return;

        const rows = dataRepository.getEcgRecordings({
            startDate,
            endDate,
            limit: this.ecgLimit + 1
        });
        const hasMore = rows.length > this.ecgLimit;
        const visible = hasMore ? rows.slice(0, this.ecgLimit) : rows;

        if (visible.length === 0) {
            listEl.innerHTML = '<li>No ECG recordings in this date range.</li>';
            if (moreEl) {
                moreEl.hidden = true;
                moreEl.innerHTML = '';
            }
            return;
        }

        listEl.innerHTML = visible.map(item => {
            const when = formatLocalDateTime(item.timestamp, { omitMidnight: false }) || '';
            let extra = {};
            if (item.extra_json) {
                try {
                    extra = JSON.parse(item.extra_json) || {};
                } catch {
                    extra = {};
                }
            }
            const prMs = item.ecg_pr_ms ?? extra.pr_ms;
            const qrsMs = item.ecg_qrs_ms ?? extra.qrs_ms;
            const qtMs = item.ecg_qt_ms ?? extra.qt_ms;
            const qtcMs = item.ecg_qtc_ms ?? extra.qtc_ms;
            const leads = item.ecg_leads || extra.ecg_leads;
            const durationSec = item.ecg_duration_seconds ?? extra.ecg_duration_s;
            const freqHz = item.ecg_frequency_hz ?? extra.ecg_frequency_hz;

            const details = [];
            if (item.heart_rate_bpm > 0) details.push(`${item.heart_rate_bpm} bpm`);
            if (prMs > 0) details.push(`PR ${Math.round(prMs)} ms`);
            if (qrsMs > 0) details.push(`QRS ${Math.round(qrsMs)} ms`);
            if (qtMs > 0) details.push(`QT ${Math.round(qtMs)} ms`);
            if (qtcMs > 0) details.push(`QTc ${Math.round(qtcMs)} ms`);
            if (leads) details.push(String(leads));
            if (durationSec > 0 && freqHz > 0) {
                details.push(`${Math.round(durationSec)}s · ${Math.round(freqHz)} Hz`);
            } else if (durationSec > 0) {
                details.push(`${Math.round(durationSec)}s`);
            }
            const note = item.note || extra.doctor_assessment || '';

            return `
                <li class="activity-item">
                    <div class="activity-header">
                        <span class="activity-type">${escapeHtml(item.ecg_afib_result || 'ECG')}</span>
                        <span class="activity-date tabular-date">${escapeHtml(when)}</span>
                    </div>
                    ${details.length > 0 ? `
                        <div class="activity-details">
                            ${details.map(d => `<span>${escapeHtml(d)}</span>`).join('')}
                        </div>
                    ` : ''}
                    ${note ? `<div class="ecg-note-text">${escapeHtml(note)}</div>` : ''}
                </li>
            `;
        }).join('');

        if (moreEl) {
            if (hasMore) {
                moreEl.hidden = false;
                moreEl.innerHTML = '<button type="button" id="ecg-show-more-btn" class="secondary-btn">Show More</button>';
                const btn = moreEl.querySelector('#ecg-show-more-btn');
                if (btn) {
                    btn.addEventListener('click', () => {
                        this.ecgLimit += ECG_PAGE_STEP;
                        this.renderEcgList(this.startDate, this.endDate);
                    });
                }
            } else {
                moreEl.hidden = true;
                moreEl.innerHTML = '';
            }
        }
    }
}

customElements.define('health-heart-view', HealthHeartView);
