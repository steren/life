import * as dataRepository from '../services/data-repository.js';
import L from 'leaflet';
import { DataView } from '../components/data-view/data-view.js';
import { getThemeColor } from '../utils/style.js';
import { formatLocalDateTime } from '../utils/day-range.js';
import { escapeHtml } from '../utils/html.js';
import { createMapTileLayer } from '../utils/map-tiles.js';

export class MapView extends DataView {
    constructor() {
        super();
        this.map = null;
        this.currentTable = 'location';
        this.markersLayer = null;
        this.focusMarker = null;
        this.tileLayer = null;
        this._activeLoadPromise = null;
        this._onTilesChanged = () => this.refreshTileLayer();
    }

    connectedCallback() {
        super.connectedCallback();
        window.addEventListener('map-tiles-changed', this._onTilesChanged);
        this.render();
    }

    disconnectedCallback() {
        window.removeEventListener('map-tiles-changed', this._onTilesChanged);
        if (this._resizeObserver) {
            this._resizeObserver.disconnect();
            this._resizeObserver = null;
        }
        if (this.map) {
            this.map.remove();
            this.map = null;
        }
        super.disconnectedCallback();
    }

    async render() {
        const template = document.getElementById('map-view-template');
        this.replaceChildren(template.content.cloneNode(true));

        this.initMap();
        this._activeLoadPromise = this.loadData();
        await this._activeLoadPromise;
    }

    onDateRangeChanged() {
        this._activeLoadPromise = this.loadData();
    }

    async focusLocation({ lat, lng, title, subtitle, date, note } = {}) {
        if (this._activeLoadPromise) {
            await this._activeLoadPromise;
        }
        if (!this.map || lat === null || lat === undefined || lng === null || lng === undefined) return;
        const numLat = Number(lat);
        const numLng = Number(lng);
        if (Number.isNaN(numLat) || Number.isNaN(numLng)) return;

        if (this.focusMarker) {
            this.map.removeLayer(this.focusMarker);
            this.focusMarker = null;
        }

        this.map.setView([numLat, numLng], 15);
        this.focusMarker = L.circleMarker([numLat, numLng], {
            radius: 9,
            fillColor: getThemeColor('--accent-color'),
            color: getThemeColor('--text-color'),
            weight: 2.5,
            opacity: 1,
            fillOpacity: 0.95
        }).addTo(this.map);

        const lines = [];
        if (title) lines.push(`<strong>${escapeHtml(title)}</strong>`);
        if (subtitle) lines.push(escapeHtml(subtitle));
        if (date) lines.push(escapeHtml(date));
        if (note) lines.push(`Note: ${escapeHtml(note)}`);
        if (lines.length > 0) {
            this.focusMarker.bindPopup(lines.join('<br>')).openPopup();
        }
    }

    initMap() {
        this.map = L.map('leaflet-map', { preferCanvas: true }).setView([0, 0], 2);
        this.updateTheme();
        if (typeof ResizeObserver === 'function') {
            this._resizeObserver = new ResizeObserver(() => {
                if (this.map) {
                    this.map.invalidateSize({ pan: false });
                }
            });
            this._resizeObserver.observe(this);
        }
    }

    refreshTileLayer() {
        if (!this.map) return;
        if (this.tileLayer) {
            this.map.removeLayer(this.tileLayer);
        }
        this.tileLayer = createMapTileLayer(L, { withAttribution: true }).addTo(this.map);
    }

    updateTheme() {
        if (!this.map) return;

        if (!this.tileLayer) {
            this.tileLayer = createMapTileLayer(L, { withAttribution: true }).addTo(this.map);
        }

        if (this.markersLayer) {
            const pointFill = getThemeColor('--primary-color');
            const visitFill = getThemeColor('--secondary-color');
            const strokeColor = getThemeColor('--primary-text');
            this.markersLayer.eachLayer(layer => {
                if (typeof layer.setStyle === 'function') {
                    layer.setStyle({
                        fillColor: layer._isPlaceVisit ? visitFill : pointFill,
                        color: strokeColor
                    });
                }
            });
        }
    }

    async loadData() {
        if (!this.map || !this.currentTable) return;

        await this.showLoading();

        try {
            if (this.markersLayer) {
                this.map.removeLayer(this.markersLayer);
                this.markersLayer = null;
            }
            if (this.focusMarker) {
                this.map.removeLayer(this.focusMarker);
                this.focusMarker = null;
            }
            // Populate layer group off-map first and bind lazy popup generators so 3,000+ markers
            // mount in a single canvas pass without 3,000 upfront Intl Date formatting calls.
            const layerGroup = L.layerGroup();

            const statsDiv = this.querySelector('#map-stats');
            statsDiv.textContent = '';

            const startDate = this.startDate;
            const endDate = this.endDate;

            const locationRows = dataRepository.getSpatialData('location', startDate, endDate, 2000);
            const visitRows = dataRepository.getSpatialData('visits', startDate, endDate, 1000);

            const bounds = L.latLngBounds();
            const pointFill = getThemeColor('--primary-color');
            const visitFill = getThemeColor('--secondary-color');
            const markerStroke = getThemeColor('--primary-text');
            let plottedCount = 0;

            for (const row of locationRows) {
                if (row.lat != null && row.lng != null) {
                    const marker = L.circleMarker([row.lat, row.lng], {
                        radius: 5,
                        fillColor: pointFill,
                        color: markerStroke,
                        weight: 1,
                        opacity: 1,
                        fillOpacity: 0.8
                    });
                    if (row.timestamp || row.activity_type || row.speed_meters_per_second != null || row.note) {
                        marker.bindPopup(() => {
                            const lines = [];
                            if (row.timestamp) lines.push(`Time: ${escapeHtml(formatLocalDateTime(row.timestamp) || '')}`);
                            if (row.activity_type) lines.push(`Activity: ${escapeHtml(dataRepository.formatTravelActivityType(row.activity_type))}`);
                            if (row.speed_meters_per_second != null && row.speed_meters_per_second > 0) {
                                lines.push(`Speed: ${escapeHtml((row.speed_meters_per_second * 3.6).toFixed(1))} km/h`);
                            }
                            if (row.note) lines.push(`Note: ${escapeHtml(row.note)}`);
                            return lines.join('<br>');
                        });
                    }

                    layerGroup.addLayer(marker);
                    bounds.extend([row.lat, row.lng]);
                    plottedCount++;
                }
            }

            for (const visit of visitRows) {
                if (visit.lat != null && visit.lng != null) {
                    const marker = L.circleMarker([visit.lat, visit.lng], {
                        radius: 7,
                        fillColor: visitFill,
                        color: markerStroke,
                        weight: 1.5,
                        opacity: 1,
                        fillOpacity: 0.9
                    });
                    marker._isPlaceVisit = true;

                    marker.bindPopup(() => {
                        const title = visit.name || visit.address || visit.semantic_type || 'Place Visit';
                        const startStr = visit.timestamp ? (formatLocalDateTime(visit.timestamp) || '') : '';
                        const endStr = visit.end_timestamp ? (formatLocalDateTime(visit.end_timestamp) || '') : '';
                        const spanStr = endStr && endStr !== startStr ? `${startStr} – ${endStr}` : startStr;
                        const lines = [`<strong>${escapeHtml(title)}</strong>`];
                        if (visit.address && visit.name) lines.push(escapeHtml(visit.address));
                        if (spanStr) lines.push(escapeHtml(spanStr));
                        if (visit.note) lines.push(`Note: ${escapeHtml(visit.note)}`);
                        return lines.join('<br>');
                    });

                    layerGroup.addLayer(marker);
                    bounds.extend([visit.lat, visit.lng]);
                    plottedCount++;
                }
            }

            this.markersLayer = layerGroup.addTo(this.map);

            if (plottedCount > 0) {
                this.map.fitBounds(bounds);
            } else {
                statsDiv.textContent = 'No valid points found';
            }
        } catch (err) {
            console.error('Error loading map data:', err);
            const statsDiv = this.querySelector('#map-stats');
            if (statsDiv) statsDiv.textContent = 'Error loading data';
        } finally {
            this.hideLoading();
        }
    }
}

customElements.define('map-view', MapView);
