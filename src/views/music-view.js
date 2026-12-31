import * as dataRepository from '../services/data-repository.js';
import { DataView } from '../components/data-view/data-view.js';
import { ChartColors } from '../utils/style.js';
import { escapeHtml } from '../utils/html.js';
import { formatDurationBreakdown } from '../utils/math.js';
import '../components/chart-card/chart-card.js';

export class MusicView extends DataView {
    constructor() {
        super();
    }

    connectedCallback() {
        super.connectedCallback();
        this.render();
    }

    async render() {
        this.innerHTML = '';
        const template = document.getElementById('music-view-template');
        const content = template.content.cloneNode(true);
        this.appendChild(content);

        await this.loadData();
    }

    async loadData() {
        await this.showLoading();

        try {
            const agg = dataRepository.getMusicAggregates(this.startDate, this.endDate, 10);
            this.renderChart(agg.dailyMinutes);
            this.renderTopStats(agg);
        } finally {
            this.hideLoading();
        }
    }

    onDateRangeChanged() {
        this.loadData();
    }

    renderChart(chartData) {
        const chartCard = this.querySelector('chart-card[chart-id="music-chart"]');
        if (!chartCard) return;

        chartCard.setTimeSeriesData(chartData, {
            series: [{ label: 'Listening Time', key: 'duration', color: ChartColors.Green }],
            unit: 'min',
            interval: 'daily',
            startDate: this.startDate,
            endDate: this.endDate,
            fill: true
        });
    }

    renderTopStats({ totalMs, topArtists, topAlbums, topTracks, topPodcasts }) {
        const container = this.querySelector('#music-values');
        if (!container) return;

        const exactHoursTitle = `${(Math.max(0, Number(totalMs) || 0) / 3600000).toLocaleString(undefined, {
            minimumFractionDigits: 1,
            maximumFractionDigits: 1
        })} hrs total`;
        const listeningHtml = formatDurationBreakdown(totalMs)
            .map(p => `${escapeHtml(p.value)} <span class="unit">${escapeHtml(p.unit)}</span>`)
            .join(' ');

        const renderList = (items, type) => {
            if (items.length === 0) return '<p class="stat-empty">No data</p>';
            return `<ol class="stat-list">
                ${items.map(item => {
                const name = escapeHtml(type === 'track' ? item.name : item[0]);
                const count = type === 'track' ? item.count : item[1];
                const sub = type === 'track' ? `<span class="stat-sub">by ${escapeHtml(item.artist)}</span>` : '';
                return `<li>
                        <div class="stat-item-info">
                            <span class="stat-item-name" title="${name}">${name}</span>
                            ${sub}
                        </div>
                        <span class="stat-item-count">${count}</span>
                    </li>`;
            }).join('')}
            </ol>`;
        };

        container.innerHTML = `
            <div class="stat-card">
                <h3>Listening Time</h3>
                <p class="stat-value" title="${escapeHtml(exactHoursTitle)}">${listeningHtml}</p>
            </div>
            <div class="stat-card">
                <h3>Top Artists</h3>
                ${renderList(topArtists, 'artist')}
            </div>
            <div class="stat-card">
                <h3>Top Albums</h3>
                ${renderList(topAlbums, 'album')}
            </div>
            <div class="stat-card">
                <h3>Top Tracks</h3>
                ${renderList(topTracks, 'track')}
            </div>
            ${topPodcasts.length > 0 ? `
            <div class="stat-card">
                <h3>Top Podcasts</h3>
                ${renderList(topPodcasts, 'podcast')}
            </div>
            ` : ''}
        `;
    }
}

customElements.define('music-view', MusicView);
