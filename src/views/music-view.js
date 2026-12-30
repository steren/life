import { dbService } from '../db.js';
import * as dataRepository from '../services/data-repository.js';
import { DataView } from '../components/data-view/data-view.js';
import { ChartColors } from '../utils/style.js';
import { escapeHtml } from '../utils/html.js';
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
            const startDate = this.startDate;
            const endDate = this.endDate;

            // Fetch data
            const musicData = dataRepository.getTimeSeriesData('music', startDate, endDate);

            this.renderChart(musicData);
            this.renderTopStats(musicData);

        } finally {
            this.hideLoading();
        }
    }

    onDateRangeChanged() {
        this.loadData();
    }

    renderChart(data) {
        const chartCard = this.querySelector('chart-card[chart-id="music-chart"]');
        if (!chartCard) return;

        // Aggregate by local calendar day
        const dailyDuration = new Map();

        data.forEach(row => {
            const d = new Date(row.timestamp);
            d.setHours(0, 0, 0, 0);
            const dayTs = d.getTime();
            const duration = (row.duration_ms || 0) / 60000; // Minutes
            dailyDuration.set(dayTs, (dailyDuration.get(dayTs) || 0) + duration);
        });

        // Convert Map to array of objects for setTimeSeriesData
        const chartData = [];
        for (const [timestamp, duration] of dailyDuration.entries()) {
            chartData.push({ timestamp, duration });
        }

        chartCard.setTimeSeriesData(chartData, {
            series: [{ label: 'Listening Time (min)', key: 'duration', color: ChartColors.Green }],
            interval: 'daily',
            startDate: this.startDate,
            endDate: this.endDate,
            fill: true
        });
    }

    renderTopStats(data) {
        const container = this.querySelector('#music-values');
        if (!container) return;

        let totalMs = 0;
        const artistCounts = {};
        const albumCounts = {};
        const trackCounts = {};
        const podcastCounts = {};

        data.forEach(row => {
            totalMs += (row.duration_ms || 0);
            const contentType = row.content_type || 'track';

            if (contentType === 'podcast') {
                const showName = row.artist_name || row.track_name;
                if (showName) {
                    podcastCounts[showName] = (podcastCounts[showName] || 0) + 1;
                }
                return;
            }

            if (contentType !== 'track') {
                return;
            }

            if (row.artist_name) {
                artistCounts[row.artist_name] = (artistCounts[row.artist_name] || 0) + 1;
            }

            if (row.album_name) {
                albumCounts[row.album_name] = (albumCounts[row.album_name] || 0) + 1;
            }

            if (row.track_name) {
                const key = `${row.track_name}|||${row.artist_name}`;
                trackCounts[key] = (trackCounts[key] || 0) + 1;
            }
        });

        const totalHours = (totalMs / 3600000).toFixed(1);

        const getTop = (counts, limit = 10) => Object.entries(counts)
            .sort((a, b) => b[1] - a[1])
            .slice(0, limit);

        const topArtists = getTop(artistCounts);
        const topAlbums = getTop(albumCounts);
        const topTracks = getTop(trackCounts).map(([k, v]) => {
            const [track, artist] = k.split('|||');
            return { name: track, artist, count: v };
        });
        const topPodcasts = getTop(podcastCounts);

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
                <p class="stat-value">${totalHours} <span class="unit">hrs</span></p>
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
