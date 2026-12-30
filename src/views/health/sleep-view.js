import * as dataRepository from '../../services/data-repository.js';
import { DataView } from '../../components/data-view/data-view.js';
import { ChartColors } from '../../utils/style.js';
import { recordedStartOfDayMs } from '../../utils/timezone.js';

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

        this.innerHTML = `
            <div class="dashboard-grid">
                <chart-card title="Sleep Duration" chart-id="sleep-duration-chart" y-min="5" y-max="10"></chart-card>
                <chart-card title="Sleep Schedule" chart-id="sleep-schedule-chart"></chart-card>
            </div>
        `;

        this.createChart('sleep-duration-chart', 'Duration (Hours)', 'sleep', 'duration_hours', ChartColors.Magenta, startDate, endDate);
        this.renderScheduleChart('sleep-schedule-chart', startDate, endDate);
    }

    async renderScheduleChart(chartId, startDate, endDate) {
        const chartCard = this.querySelector(`chart-card[chart-id="${chartId}"]`);
        if (!chartCard) return;

        const rawData = dataRepository.getTimeSeriesData('sleep', startDate, endDate, 'ASC');

        // Transform data to show bedtime and wake time as offsets from midnight
        // in the timezone where the sleep was originally recorded (when available).
        const processedData = rawData.map(row => {
            const startOfDay = recordedStartOfDayMs(row.timestamp, row.tz_offset_minutes);

            return {
                timestamp: row.timestamp,
                bedtime_offset: (row.start_timestamp - startOfDay) / 3600000,
                wake_offset: (row.timestamp - startOfDay) / 3600000
            };
        });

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

    async createChart(chartId, label, tableName, valueCol, color, startDate, endDate) {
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
