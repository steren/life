import * as dataRepository from '../../services/data-repository.js';
import { DataView } from '../../components/data-view/data-view.js';
import { ChartColors } from '../../utils/style.js';
import { parseLocalDate } from '../../utils/day-range.js';
import { recordedStartOfDayMs } from '../../utils/timezone.js';

function localWakeDateKey(timestamp, tzOffsetMinutes) {
    if (typeof tzOffsetMinutes === 'number' && !Number.isNaN(tzOffsetMinutes)) {
        const shifted = new Date(timestamp + tzOffsetMinutes * 60000);
        const y = shifted.getUTCFullYear();
        const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
        const d = String(shifted.getUTCDate()).padStart(2, '0');
        return `${y}-${m}-${d}`;
    }
    const local = new Date(timestamp);
    const y = local.getFullYear();
    const m = String(local.getMonth() + 1).padStart(2, '0');
    const d = String(local.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

export class HealthSleepView extends DataView {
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

        const hasResp = dataRepository.tableHasNonNull('sleep', 'respiratory_rate_bpm');
        const hasAhi = dataRepository.tableHasNonNull('sleep', 'apnea_hypopnea_index');
        const hasSleepHrv = dataRepository.tableHasNonNull('sleep', 'hrv_rmssd_ms');
        const hasSleepSpo2 = dataRepository.tableHasNonNull('sleep', 'spo2_percent');

        this.innerHTML = `
            <div class="dashboard-grid">
                <chart-card title="Sleep Duration" chart-id="sleep-duration-chart" y-min="5" y-max="10"></chart-card>
                <chart-card title="Sleep Schedule" chart-id="sleep-schedule-chart"></chart-card>
                ${hasResp ? '<chart-card title="Respiratory Rate" chart-id="sleep-resp-chart"></chart-card>' : ''}
                ${hasAhi ? '<chart-card title="Sleep Apnea (AHI)" chart-id="sleep-ahi-chart"></chart-card>' : ''}
                ${hasSleepHrv ? '<chart-card title="Overnight HRV (RMSSD)" chart-id="sleep-hrv-chart"></chart-card>' : ''}
                ${hasSleepSpo2 ? '<chart-card title="Overnight Blood Oxygen (SpO2)" chart-id="sleep-spo2-chart" y-min="90" y-max="100"></chart-card>' : ''}
            </div>
        `;

        this.createChart('sleep-duration-chart', 'Duration', 'sleep', 'duration_hours', ChartColors.Magenta, startDate, endDate, 'h');
        this.renderScheduleChart('sleep-schedule-chart', startDate, endDate);
        if (hasResp) {
            this.createChart('sleep-resp-chart', 'Respiratory Rate', 'sleep', 'respiratory_rate_bpm', ChartColors.Cyan, startDate, endDate, 'br/min');
        }
        if (hasAhi) {
            this.createChart('sleep-ahi-chart', 'AHI', 'sleep', 'apnea_hypopnea_index', ChartColors.Orange, startDate, endDate, '/h');
        }
        if (hasSleepHrv) {
            this.createChart('sleep-hrv-chart', 'HRV (RMSSD)', 'sleep', 'hrv_rmssd_ms', ChartColors.Green, startDate, endDate, 'ms');
        }
        if (hasSleepSpo2) {
            this.createChart('sleep-spo2-chart', 'SpO2', 'sleep', 'spo2_percent', ChartColors.Blue, startDate, endDate, '%');
        }
    }

    async renderScheduleChart(chartId, startDate, endDate) {
        const chartCard = this.querySelector(`chart-card[chart-id="${chartId}"]`);
        if (!chartCard) return;

        const rawData = dataRepository.getSleepWithLocalOffsets(startDate, endDate, 'ASC');

        // Group by local wake calendar day and pick the primary (longest) overnight sleep session
        // per day so brief afternoon naps do not pull bedtime/wake-up averages into mid-afternoon.
        const primaryByDay = new Map();
        for (const row of rawData) {
            if (!row.start_timestamp || !row.timestamp || row.timestamp <= row.start_timestamp) continue;

            const startOfDay = recordedStartOfDayMs(row.timestamp, row.tz_offset_minutes);
            const wakeOffset = (row.timestamp - startOfDay) / 3600000;
            const durationH = row.duration_hours ?? ((row.timestamp - row.start_timestamp) / 3600000);

            // Skip standalone brief daytime naps (< 3h waking between 11:30 and 22:30 local time)
            if (durationH < 3 && wakeOffset >= 11.5 && wakeOffset <= 22.5) {
                continue;
            }

            const dayKey = localWakeDateKey(row.timestamp, row.tz_offset_minutes);
            const prev = primaryByDay.get(dayKey);
            if (!prev || durationH > prev.durationH) {
                let bedtimeOffset = (row.start_timestamp - startOfDay) / 3600000;
                // Keep evening bedtimes on a continuous [-12, +12] axis around midnight (e.g. 22:30 -> -1.5)
                while (bedtimeOffset > 12) bedtimeOffset -= 24;
                while (bedtimeOffset < -12) bedtimeOffset += 24;

                let normalizedWake = wakeOffset;
                if (normalizedWake < bedtimeOffset) {
                    normalizedWake += 24;
                }

                primaryByDay.set(dayKey, {
                    durationH,
                    point: {
                        timestamp: parseLocalDate(dayKey).getTime(),
                        note: row.note || null,
                        bedtime_offset: bedtimeOffset,
                        wake_offset: normalizedWake
                    }
                });
            }
        }

        const processedData = Array.from(primaryByDay.values())
            .map(entry => entry.point)
            .sort((a, b) => a.timestamp - b.timestamp);

        const formatOffsetClock = (offsetHours) => {
            if (offsetHours === null || offsetHours === undefined || Number.isNaN(offsetHours)) return '';
            const totalMinutes = ((Math.round(offsetHours * 60) % 1440) + 1440) % 1440;
            const hh = String(Math.floor(totalMinutes / 60)).padStart(2, '0');
            const mm = String(totalMinutes % 60).padStart(2, '0');
            return `${hh}:${mm}`;
        };

        chartCard.setDateRange(startDate, endDate);
        chartCard.setTimeSeriesData(processedData, {
            series: [
                { label: 'Bedtime', key: 'bedtime_offset', color: ChartColors.Yellow },
                { label: 'Wake Up', key: 'wake_offset', color: ChartColors.Cyan }
            ],
            startDate: startDate,
            endDate: endDate,
            interval: 'daily',
            yTickFormatter: formatOffsetClock,
            valueFormatter: formatOffsetClock
        });
    }

    async createChart(chartId, label, tableName, valueCol, color, startDate, endDate, unit = '') {
        const chartCard = this.querySelector(`chart-card[chart-id="${chartId}"]`);
        if (!chartCard) return;

        const valid = await this.checkTable(tableName);
        if (!valid) {
            chartCard.innerHTML += `<p>Table "${tableName}" not found.</p>`;
            return;
        }

        const data = dataRepository.getTimeSeriesData(tableName, startDate, endDate, 'ASC');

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
            interval: 'daily'
        });
    }

    async checkTable(tableName) {
        const tables = dataRepository.getTables();
        return tables.includes(tableName);
    }
}

customElements.define('health-sleep-view', HealthSleepView);
