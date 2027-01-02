import * as dataRepository from '../../services/data-repository.js';
import { DataView } from '../../components/data-view/data-view.js';
import { ChartColors } from '../../utils/style.js';
import { formatLocalDate, shiftLocalDays } from '../../utils/day-range.js';
import { escapeHtml } from '../../utils/html.js';

const ACTIVITY_PAGE_STEP = 60;

function formatActivityDuration(startTs, endTs) {
    if (!startTs || !endTs || endTs <= startTs) return '';
    const mins = Math.round((endTs - startTs) / 60000);
    if (mins <= 0) return '';
    if (mins >= 60) {
        const h = Math.floor(mins / 60);
        const m = mins % 60;
        return m > 0 ? `${h}h ${m}m` : `${h}h`;
    }
    return `${mins} min`;
}

export class HealthActivityView extends DataView {
    constructor() {
        super();
        this.selectedType = 'All';
        this.visibleLimit = ACTIVITY_PAGE_STEP;
    }

    connectedCallback() {
        super.connectedCallback();
        this.render();
    }

    onDateRangeChanged() {
        this.visibleLimit = ACTIVITY_PAGE_STEP;
        this.render();
    }

    async render() {
        const startDate = this.startDate;
        const endDate = this.endDate;

        const hasPassiveCalories = dataRepository.tableHasPositive('steps', 'passive_calories_kcal');
        const hasActiveCalories = dataRepository.tableHasPositive('steps', 'calories_kcal');
        const hasDailyCalories = hasPassiveCalories || hasActiveCalories;
        const hasDailyElevation = dataRepository.tableHasPositive('steps', 'elevation_meters');
        const hasVo2Max = dataRepository.tableHasNonNull('activities', 'vo2_max');

        this.innerHTML = `
            <div class="dashboard-grid">
                <chart-card title="Steps" chart-id="activity-steps-chart"></chart-card>
                <chart-card title="Active Time (7-day total)" chart-id="activity-active-time-chart"></chart-card>
                ${hasDailyCalories ? '<chart-card title="Daily Calories Burned" chart-id="activity-calories-chart"></chart-card>' : ''}
                ${hasDailyElevation ? '<chart-card title="Daily Elevation Climbed" chart-id="activity-elevation-chart"></chart-card>' : ''}
                ${hasVo2Max ? '<chart-card title="VO2 Max" chart-id="activity-vo2-chart"></chart-card>' : ''}
            </div>
            <div class="list-container">
                <div class="list-header">
                    <h3>Recent Activities</h3>
                    <div id="activity-filter-container"></div>
                </div>
                <ul id="activity-list" class="data-list"></ul>
                <div id="activity-more-container" class="table-pagination" hidden></div>
            </div>
        `;

        this.createChart('activity-steps-chart', 'Steps', 'steps', 'count', ChartColors.Green, startDate, endDate, 'steps');
        this.createActiveTimeChart(startDate, endDate);
        if (hasDailyCalories) {
            this.createDailyCaloriesChart(startDate, endDate, { hasActiveCalories, hasPassiveCalories });
        }
        if (hasDailyElevation) {
            this.createChart('activity-elevation-chart', 'Elevation', 'steps', 'elevation_meters', ChartColors.Cyan, startDate, endDate, 'm');
        }
        if (hasVo2Max) {
            this.createChart('activity-vo2-chart', 'VO2 Max', 'activities', 'vo2_max', ChartColors.Magenta, startDate, endDate, 'mL/kg/min');
        }
        this.renderActivityList(startDate, endDate);
    }

    createDailyCaloriesChart(startDate, endDate, { hasActiveCalories, hasPassiveCalories }) {
        const chartCard = this.querySelector('chart-card[chart-id="activity-calories-chart"]');
        if (!chartCard || !dataRepository.getTables().includes('steps')) return;
        const data = dataRepository.getTimeSeriesData('steps', startDate, endDate, 'ASC');
        const series = [];
        if (hasPassiveCalories) {
            series.push({ label: 'Passive', key: 'passive_calories_kcal', color: ChartColors.Blue });
        }
        if (hasActiveCalories) {
            series.push({ label: 'Active', key: 'calories_kcal', color: ChartColors.Orange });
        }
        chartCard.setDateRange(startDate, endDate);
        chartCard.setTimeSeriesData(data, {
            series,
            unit: 'kcal',
            startDate,
            endDate,
            interval: 'daily',
            stacked: series.length > 1,
            fill: series.length > 1
        });
    }

    /**
     * Charts active time (total duration of activities that aren't walking)
     * as a 7-day rolling total, one point per day.
     */
    async createActiveTimeChart(startDate, endDate) {
        const chartCard = this.querySelector('chart-card[chart-id="activity-active-time-chart"]');
        if (!chartCard) return;

        const valid = await this.checkTable('activities');
        if (!valid) {
            chartCard.innerHTML += `<p>Table "activities" not found.</p>`;
            return;
        }

        const startTs = new Date(startDate + 'T00:00:00').getTime();
        const endTs = new Date(endDate + 'T23:59:59.999').getTime();

        // Read 6 extra days back so the first days of the range have a full window.
        const rows = dataRepository.getTimestampRangeData('activities', shiftLocalDays(startTs, -6), endTs, 'ASC');

        const minutesByDay = new Map();
        rows.forEach(row => {
            if (!row.type || row.type === 'Walking') return;
            if (!row.end_timestamp || row.end_timestamp <= row.timestamp) return;
            const dayTs = new Date(row.timestamp).setHours(0, 0, 0, 0);
            const minutes = (row.end_timestamp - row.timestamp) / 60000;
            minutesByDay.set(dayTs, (minutesByDay.get(dayTs) || 0) + minutes);
        });

        const data = [];
        for (let dayTs = startTs; dayTs <= endTs; dayTs = shiftLocalDays(dayTs, 1)) {
            let weeklyMinutes = 0;
            for (let i = 0; i < 7; i++) {
                const windowDayTs = shiftLocalDays(dayTs, -i);
                weeklyMinutes += minutesByDay.get(windowDayTs) || 0;
            }
            data.push({ timestamp: dayTs, active_hours: Math.round(weeklyMinutes / 60 * 10) / 10 });
        }

        chartCard.setDateRange(startDate, endDate);
        chartCard.setTimeSeriesData(data, {
            series: [{
                label: 'Active Time',
                key: 'active_hours',
                color: ChartColors.Orange
            }],
            unit: 'h',
            startDate: startDate,
            endDate: endDate,
            interval: 'daily'
        });
    }

    async renderActivityList(startDate, endDate) {
        const listContainer = this.querySelector('#activity-list');
        const filterContainer = this.querySelector('#activity-filter-container');
        const moreContainer = this.querySelector('#activity-more-container');
        if (!listContainer) return;

        // 1. Get available workout/activity session types (excluding daily step aggregates)
        const types = dataRepository.getActivityTypes();
        if (this.selectedType !== 'All' && !types.includes(this.selectedType)) {
            this.selectedType = 'All';
        }

        // 2. Render Filter if it doesn't exist yet
        if (filterContainer && filterContainer.innerHTML === '') {
            const select = document.createElement('select');
            select.className = 'select-input';
            select.setAttribute('aria-label', 'Filter activities by type');
            select.innerHTML = `<option value="All">All Types</option>` +
                types.map(t => `<option value="${escapeHtml(t)}" ${this.selectedType === t ? 'selected' : ''}>${escapeHtml(t)}</option>`).join('');

            select.addEventListener('change', (e) => {
                this.selectedType = e.target.value;
                this.visibleLimit = ACTIVITY_PAGE_STEP;
                this.renderActivityList(this.startDate, this.endDate);
            });
            filterContainer.appendChild(select);
        }

        // 3. Fetch session records from `activities` (requesting +1 to detect more pages)
        const rows = dataRepository.getActivities({
            startDate,
            endDate,
            type: this.selectedType,
            limit: this.visibleLimit + 1
        });

        const hasMore = rows.length > this.visibleLimit;
        const visibleRows = hasMore ? rows.slice(0, this.visibleLimit) : rows;

        if (visibleRows.length === 0) {
            listContainer.innerHTML = '<li>No activities found.</li>';
            if (moreContainer) {
                moreContainer.hidden = true;
                moreContainer.replaceChildren();
            }
            return;
        }

        listContainer.innerHTML = visibleRows.map(item => {
            const date = formatLocalDate(item.timestamp);
            const duration = formatActivityDuration(item.timestamp, item.end_timestamp);
            const distance = item.distance_meters > 0 ? `${(item.distance_meters / 1000).toFixed(2)} km` : '';
            const steps = item.steps > 0 ? `${item.steps.toLocaleString()} steps` : '';
            const calories = item.calories_kcal > 0 ? `${Math.round(item.calories_kcal)} kcal` : '';
            const hr = item.hr_average_bpm > 0 ? `${item.hr_average_bpm} bpm` : '';
            const vo2 = item.vo2_max > 0 ? `VO2 ${item.vo2_max}` : '';
            const load = item.training_load > 0 ? `Load ${Math.round(item.training_load)}` : '';
            const type = item.type || 'Activity';

            return `
                <li class="activity-item">
                    <div class="activity-header">
                        <span class="activity-type">${escapeHtml(type)}</span>
                        <span class="activity-date">${escapeHtml(date)}</span>
                    </div>
                    <div class="activity-details">
                        ${duration ? `<span>${escapeHtml(duration)}</span>` : ''}
                        ${distance ? `<span>${escapeHtml(distance)}</span>` : ''}
                        ${steps ? `<span>${escapeHtml(steps)}</span>` : ''}
                        ${calories ? `<span>${escapeHtml(calories)}</span>` : ''}
                        ${hr ? `<span>${escapeHtml(hr)}</span>` : ''}
                        ${vo2 ? `<span>${escapeHtml(vo2)}</span>` : ''}
                        ${load ? `<span>${escapeHtml(load)}</span>` : ''}
                    </div>
                </li>
            `;
        }).join('');

        if (moreContainer) {
            if (hasMore) {
                moreContainer.hidden = false;
                moreContainer.innerHTML = '<button type="button" id="activity-show-more-btn" class="secondary-btn">Show More</button>';
                const btn = moreContainer.querySelector('#activity-show-more-btn');
                if (btn) {
                    btn.addEventListener('click', () => {
                        this.visibleLimit += ACTIVITY_PAGE_STEP;
                        this.renderActivityList(this.startDate, this.endDate);
                    });
                }
            } else {
                moreContainer.hidden = true;
                moreContainer.replaceChildren();
            }
        }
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

customElements.define('health-activity-view', HealthActivityView);
