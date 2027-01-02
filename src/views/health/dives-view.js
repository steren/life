import { dbService } from '../../db.js';
import * as dataRepository from '../../services/data-repository.js';
import { DataView } from '../../components/data-view/data-view.js';
import { getChartColor, getThemeColor, ChartColors } from '../../utils/style.js';
import { formatLocalDate, dayStartTs, dayEndTs } from '../../utils/day-range.js';
import {
    buildCumulativeDiveSeries,
    buildDiveRecordFromForm,
    colorWithAlpha,
    computeNextDiveNumber,
    findRecentSpotDefaults,
    formatCumulativeTickLabel,
    formatDiveScatterTooltip
} from '../../utils/dive-stats.js';
import { escapeHtml } from '../../utils/html.js';
import { createMapTileLayer } from '../../utils/map-tiles.js';
import Chart from 'chart.js';
import L from 'leaflet';

export class HealthDivesView extends DataView {
    constructor() {
        super();
        this.charts = {};
        
        // Leaflet maps
        this.dashboardMap = null;
        this.dashboardTileLayer = null;
        this.listMap = null;
        this.dashboardMarkersGroup = null;
        this.listMarkersGroup = null;
        this.activeListMarker = null;
        this.minimapObserver = null;
        
        // Active Tab
        this.activeTab = 'dashboard'; // 'dashboard' or 'list'
        
        // Filter states
        this.selectedCountry = '';
        this.selectedRegion = '';
        this.selectedCity = '';
        this.selectedType = '';
        this.selectedCenter = '';
        
        // Table Pagination
        this.tablePage = 1;
        this.tablePageSize = 5;
    }

    connectedCallback() {
        super.connectedCallback();
        this.renderStructure();
        this.initMaps();
        this.bindFilterEvents();
        this.populateFilters();
        this.bindTabEvents();
        this.bindAddDiveEvents();
        this.updateDashboard();
    }

    disconnectedCallback() {
        // Cleanup charts
        Object.values(this.charts).forEach(chart => {
            if (chart) chart.destroy();
        });
        this.charts = {};

        // Cleanup maps
        if (this.dashboardMap) {
            this.dashboardMap.remove();
            this.dashboardMap = null;
        }

        // Cleanup card minimaps
        if (this.minimapObserver) {
            this.minimapObserver.disconnect();
            this.minimapObserver = null;
        }
        if (this.cardMinimaps) {
            this.cardMinimaps.forEach(m => {
                try { m.remove(); } catch(e) {}
            });
            this.cardMinimaps = [];
        }
        super.disconnectedCallback();
    }

    onDateRangeChanged() {
        this.updateDashboard();
    }

    onThemeChanged() {
        this.updateDashboard();
    }

    _createTileLayer(withAttribution = true) {
        return createMapTileLayer(L, { withAttribution });
    }

    getCoordinates(d) {
        if (!d) return null;
        if (typeof d.lat === 'number' && Number.isFinite(d.lat) &&
            typeof d.lng === 'number' && Number.isFinite(d.lng)) {
            return [d.lat, d.lng];
        }
        return null;
    }

    extractPartners(diversJson) {
        if (!diversJson) return [];
        let diversList = [];
        try {
            diversList = JSON.parse(diversJson);
            if (!Array.isArray(diversList)) {
                diversList = typeof diversJson === 'string' ? diversJson.split(/[+,]/) : [];
            }
        } catch (e) {
            if (typeof diversJson === 'string') {
                diversList = diversJson.split(/[+,]/);
            }
        }
        const partners = [];
        diversList.forEach(p => {
            let name = p.trim().toLowerCase();
            if (!name) return;
            if (name.includes('steren')) return;
            if (name === '?') return;
            if (name.includes('mono') || name.includes('instructor')) return;
            if (name.includes('plongeur') || name.includes('diver')) return;
            
            // Format to Title Case
            const formatted = p.trim().replace(/\b\w/g, c => c.toUpperCase());
            partners.push(formatted);
        });
        return partners;
    }

    renderStructure() {
        this.innerHTML = `
            <style>
                .dives-dashboard-container {
                    display: flex;
                    flex-direction: column;
                    gap: 1.5rem;
                    width: 100%;
                    box-sizing: border-box;
                }
                
                .dives-header {
                    display: flex;
                    justify-content: space-between;
                    align-items: center;
                    flex-wrap: wrap;
                    gap: 1rem;
                    background: var(--card-bg);
                    padding: 1rem;
                    border: var(--border-width) solid var(--border-color);
                    border-radius: var(--card-radius);
                    box-shadow: var(--card-shadow);
                }
                
                .dives-title-area {
                    display: flex;
                    flex-direction: column;
                    gap: 0.5rem;
                }

                .dives-title {
                    font-size: 1.8rem;
                    font-weight: bold;
                    margin: 0;
                    color: var(--text-color);
                }

                .dives-tabs {
                    display: flex;
                    gap: 0.25rem;
                    background: var(--bg-color);
                    border: var(--border-width) solid var(--border-color);
                    border-radius: var(--radius);
                    padding: 2px;
                }

                .dives-tab-btn {
                    background: none;
                    border: none;
                    border-radius: var(--radius);
                    color: var(--text-color);
                    padding: 0.4rem 1rem;
                    font-family: var(--font-ui);
                    font-weight: var(--weight-strong);
                    cursor: pointer;
                    font-size: 0.85rem;
                    text-transform: var(--label-transform);
                    transition: all 0.2s;
                }

                .dives-tab-btn.active {
                    background: var(--primary-color);
                    color: var(--primary-text);
                }
                
                .dives-filters {
                    display: flex;
                    gap: 0.75rem;
                    flex-wrap: wrap;
                    align-items: center;
                }
                
                .dives-filter-group {
                    display: flex;
                    flex-direction: column;
                    gap: 0.25rem;
                    min-width: 0;
                }
                
                .dives-filter-group label {
                    font-size: 0.75rem;
                    text-transform: var(--label-transform);
                    opacity: 0.8;
                    font-weight: bold;
                }

                @media (max-width: 680px) {
                    .dives-header {
                        padding: 0.75rem;
                        gap: 0.75rem;
                    }

                    .dives-tabs {
                        order: 1;
                    }

                    .dives-header-actions {
                        order: 2;
                        margin-inline-start: auto;
                    }

                    .dives-filters {
                        order: 3;
                        flex: 1 1 100%;
                        display: grid;
                        grid-template-columns: repeat(2, minmax(0, 1fr));
                        gap: 0.5rem 0.65rem;
                    }

                    .dives-filter-group select {
                        width: 100%;
                        min-inline-size: 0;
                    }
                }
                
                .dives-grid {
                    display: grid;
                    grid-template-columns: repeat(auto-fit, minmax(min(100%, 300px), 1fr));
                    gap: 1.5rem;
                }
                
                @media (min-width: 1024px) {
                    .dives-grid {
                        grid-template-columns: 320px 1fr 1fr;
                    }
                }
                
                .dives-column {
                    display: flex;
                    flex-direction: column;
                    gap: 1.5rem;
                    min-width: 0;
                }
                
                .dives-card {
                    background: var(--card-bg);
                    border: var(--border-width) solid var(--border-color);
                    border-radius: var(--card-radius);
                    box-shadow: var(--card-shadow);
                    padding: 1rem;
                    display: flex;
                    flex-direction: column;
                    gap: 0.75rem;
                    box-sizing: border-box;
                    min-width: 0;
                }
                
                .dives-card h3 {
                    margin: 0;
                    font-size: 0.95rem;
                    text-transform: var(--label-transform);
                    border-bottom: var(--border-width) solid var(--border-color);
                    padding-bottom: 0.5rem;
                    letter-spacing: var(--label-tracking);
                }
                
                .dives-stats-grid {
                    display: grid;
                    grid-template-columns: 1fr 1fr;
                    gap: 0.75rem;
                }
                
                .dives-stat-card-large {
                    grid-row: span 2;
                    background: var(--surface-muted);
                    border: var(--border-width) solid var(--border-color);
                    border-radius: var(--radius);
                    padding: 1rem;
                    display: flex;
                    flex-direction: column;
                    justify-content: center;
                    align-items: center;
                    text-align: center;
                }
                
                .dives-stat-card-small {
                    background: var(--bg-color);
                    border: var(--border-width) solid var(--border-color);
                    border-radius: var(--radius);
                    padding: 0.5rem 0.75rem;
                    display: flex;
                    flex-direction: column;
                    justify-content: center;
                    min-width: 0;
                }
                
                .stat-num-lg {
                    font-size: clamp(2.1rem, 7vw, 3rem);
                    font-weight: var(--weight-heading);
                    line-height: 1;
                    color: var(--secondary-color);
                }
                
                .stat-num-sm {
                    font-size: clamp(1.2rem, 4.5vw, 1.5rem);
                    font-weight: var(--weight-heading);
                    line-height: 1.2;
                    font-family: var(--font-mono);
                }
                
                .stat-lbl-lg {
                    font-size: 0.85rem;
                    text-transform: var(--label-transform);
                    opacity: 0.8;
                    margin-bottom: 0.25rem;
                }
                
                .stat-lbl-sm {
                    font-size: 0.7rem;
                    text-transform: var(--label-transform);
                    opacity: 0.7;
                    margin-bottom: 0.15rem;
                }
                
                .chart-canvas-container {
                    position: relative;
                    width: 100%;
                    height: 200px;
                }
                
                /* .table-pagination and .pagination-btn come from app.css */

                .mini-table {
                    width: 100%;
                    border-collapse: collapse;
                    font-size: 0.85rem;
                }
                
                .mini-table th, .mini-table td {
                    padding: 0.4rem 0.5rem;
                    text-align: left;
                    border-bottom: 1px solid var(--border-color);
                }
                
                .mini-table th {
                    font-weight: bold;
                    opacity: 0.8;
                }

                /* List View Layout */
                .dives-list-grid {
                    display: grid;
                    grid-template-columns: repeat(auto-fit, minmax(min(100%, 300px), 1fr));
                    gap: 1.5rem;
                    width: 100%;
                }

                .dive-card-item {
                    border: var(--border-width) solid var(--border-color);
                    border-radius: var(--card-radius);
                    box-shadow: var(--card-shadow);
                    background: var(--card-bg);
                    padding: 1rem;
                    display: flex;
                    flex-direction: column;
                    gap: 0.5rem;
                    box-sizing: border-box;
                    transition: all 0.2s;
                }

                .dive-card-item:hover {
                    border-color: var(--primary-color);
                    background: var(--hover-surface);
                }

                .dive-minimap {
                    height: 150px;
                    width: 100%;
                    border: var(--border-width) solid var(--border-color);
                    border-radius: var(--radius);
                    margin-top: 0.5rem;
                    background: var(--map-bg);
                }
            </style>
            
            <div class="dives-dashboard-container">
                <!-- Header & Filters -->
                <div class="dives-header">
                    <div class="dives-tabs">
                        <button class="dives-tab-btn active" id="tab-dashboard">Dashboard</button>
                        <button class="dives-tab-btn" id="tab-list">Dive List</button>
                    </div>
                    <div class="dives-filters">
                        <div class="dives-filter-group">
                            <label for="filter-country">Country</label>
                            <select id="filter-country" class="select-input"></select>
                        </div>
                        <div class="dives-filter-group">
                            <label for="filter-region">Region</label>
                            <select id="filter-region" class="select-input"></select>
                        </div>
                        <div class="dives-filter-group">
                            <label for="filter-city">City</label>
                            <select id="filter-city" class="select-input"></select>
                        </div>
                        <div class="dives-filter-group">
                            <label for="filter-type">Type</label>
                            <select id="filter-type" class="select-input"></select>
                        </div>
                        <div class="dives-filter-group">
                            <label for="filter-center">Center</label>
                            <select id="filter-center" class="select-input"></select>
                        </div>
                    </div>
                    <div class="dives-header-actions">
                        <button type="button" id="add-dive-btn" class="primary-btn"${dbService.isReadOnlyNewerSchema ? ' hidden' : ''}>+ Add Dive</button>
                    </div>
                </div>
                <div id="dives-status-banner" class="import-log-item import-log-success" role="status" aria-live="polite" hidden></div>
                
                <!-- Panel 1: Dashboard View -->
                <div id="panel-dashboard" class="dives-grid">
                    <!-- Column 1: Stats & Donut & Cumulative Line -->
                    <div class="dives-column">
                        <div class="dives-card">
                            <h3>Key Metrics</h3>
                            <div class="dives-stats-grid">
                                <div class="dives-stat-card-large">
                                    <span class="stat-lbl-lg">Count</span>
                                    <span class="stat-num-lg" id="lbl-count">--</span>
                                </div>
                                <div class="dives-stat-card-small">
                                    <span class="stat-lbl-sm">Total hours</span>
                                    <span class="stat-num-sm" id="lbl-hours">--</span>
                                </div>
                                <div class="dives-stat-card-small">
                                    <span class="stat-lbl-sm">Max depth</span>
                                    <span class="stat-num-sm" id="lbl-max-depth">--</span>
                                </div>
                                <div class="dives-stat-card-small">
                                    <span class="stat-lbl-sm">Average time</span>
                                    <span class="stat-num-sm" id="lbl-avg-time">--</span>
                                </div>
                                <div class="dives-stat-card-small">
                                    <span class="stat-lbl-sm">Average depth</span>
                                    <span class="stat-num-sm" id="lbl-avg-depth">--</span>
                                </div>
                            </div>
                        </div>
                        
                        <div class="dives-card">
                            <h3>Dive Types</h3>
                            <div class="chart-canvas-container" style="height: 180px;">
                                <canvas id="chart-types"></canvas>
                            </div>
                        </div>

                        <div class="dives-card">
                            <h3>Cumulative Dives</h3>
                            <div class="chart-canvas-container" style="height: 180px;">
                                <canvas id="chart-cumulative"></canvas>
                            </div>
                        </div>
                    </div>
                    
                    <!-- Column 2: Leaflet Map & Region Bar Chart -->
                    <div class="dives-column">
                        <div class="dives-card" style="padding: 0.5rem; gap: 0.5rem;">
                            <h3 style="margin: 0.5rem 0.5rem 0 0.5rem;">Dive Sites Map</h3>
                            <div id="dives-map" style="height: 310px; width: 100%; border: var(--border-width) solid var(--border-color); border-radius: var(--radius); background: var(--map-bg);"></div>
                        </div>
                        
                        <div class="dives-card">
                            <h3>Dives by Region</h3>
                            <div class="chart-canvas-container" style="height: 250px;">
                                <canvas id="chart-regions"></canvas>
                            </div>
                        </div>
                    </div>
                    
                    <!-- Column 3: Scatter Plot, Partners, Averages, Centers -->
                    <div class="dives-column">
                        <div class="dives-card">
                            <h3>Depth vs Time</h3>
                            <div class="chart-canvas-container" style="height: 200px;">
                                <canvas id="chart-scatter"></canvas>
                            </div>
                        </div>
                        
                        <div class="dives-card">
                            <h3>Dives by Partner</h3>
                            <div class="chart-canvas-container" style="height: 170px;">
                                <canvas id="chart-partners"></canvas>
                            </div>
                        </div>
                        
                        <div class="dives-card" style="padding: 0.75rem;">
                            <h3 style="font-size: 0.85rem; border-bottom: 1px solid var(--border-color); padding-bottom: 0.3rem;">Avg Time by Region</h3>
                            <table class="mini-table">
                                <thead>
                                    <tr>
                                        <th>Region/Country</th>
                                        <th class="align-right">Avg Time</th>
                                    </tr>
                                </thead>
                                <tbody id="avg-time-table-body">
                                </tbody>
                            </table>
                            <div class="table-pagination">
                                <button class="pagination-btn" id="btn-prev" disabled>&lt;</button>
                                <span id="txt-page">1-5 / 10</span>
                                <button class="pagination-btn" id="btn-next" disabled>&gt;</button>
                            </div>
                        </div>
                        
                        <div class="dives-card">
                            <h3>Dives by Center</h3>
                            <div class="chart-canvas-container" style="height: 210px;">
                                <canvas id="chart-centers"></canvas>
                            </div>
                        </div>
                    </div>
                </div>
                
                <!-- Panel 2: List View (Grid of cards with minimaps) -->
                <div id="panel-list" style="display: none;">
                    <div class="dives-list-grid" id="dives-list-container">
                        <!-- Dive Cards dynamically rendered here -->
                    </div>
                </div>
            </div>

            <dialog id="add-dive-dialog" class="add-dive-dialog" aria-labelledby="add-dive-dialog-title">
                <div class="add-dive-dialog-body">
                    <div class="add-dive-dialog-header">
                        <h1 id="add-dive-dialog-title">Add Dive</h1>
                        <button type="button" id="close-add-dive-btn" class="icon-btn add-dive-close-btn" aria-label="Close add dive dialog">&times;</button>
                    </div>
                    <form id="add-dive-form" class="add-dive-form" aria-labelledby="add-dive-dialog-title" novalidate>
                        <div id="add-dive-error" class="import-log-item import-log-error" role="alert" hidden></div>

                        <div class="add-dive-row add-dive-row-3">
                            <div class="add-dive-field">
                                <label for="dive-field-date">Date <span aria-hidden="true">*</span></label>
                                <input type="date" id="dive-field-date" name="date" class="date-input" required autofocus>
                            </div>
                            <div class="add-dive-field">
                                <label for="dive-field-time">Start time</label>
                                <input type="time" id="dive-field-time" name="time" class="text-input">
                            </div>
                            <div class="add-dive-field">
                                <label for="dive-field-number">Dive #</label>
                                <input type="number" id="dive-field-number" name="dive_number" class="text-input" min="1" step="1">
                            </div>
                        </div>

                        <div class="add-dive-row add-dive-row-2">
                            <div class="add-dive-field">
                                <label for="dive-field-spot">Dive spot</label>
                                <input type="text" id="dive-field-spot" name="spot" class="text-input" list="dive-spots-datalist" placeholder="e.g. Manta Heaven">
                            </div>
                            <div class="add-dive-field">
                                <label for="dive-field-city">City / Island</label>
                                <input type="text" id="dive-field-city" name="city" class="text-input" list="dive-cities-datalist" placeholder="e.g. Kona">
                            </div>
                        </div>

                        <div class="add-dive-row add-dive-row-2">
                            <div class="add-dive-field">
                                <label for="dive-field-region">Region / State</label>
                                <input type="text" id="dive-field-region" name="region" class="text-input" list="dive-regions-datalist" placeholder="e.g. Hawaii">
                            </div>
                            <div class="add-dive-field">
                                <label for="dive-field-country">Country</label>
                                <input type="text" id="dive-field-country" name="country" class="text-input" list="dive-countries-datalist" placeholder="e.g. USA">
                            </div>
                        </div>

                        <div class="add-dive-row add-dive-row-2">
                            <div class="add-dive-field">
                                <label for="dive-field-lat">Latitude (-90 to 90)</label>
                                <input type="number" id="dive-field-lat" name="lat" class="text-input" min="-90" max="90" step="any" placeholder="e.g. 19.6399">
                            </div>
                            <div class="add-dive-field">
                                <label for="dive-field-lng">Longitude (-180 to 180)</label>
                                <input type="number" id="dive-field-lng" name="lng" class="text-input" min="-180" max="180" step="any" placeholder="e.g. -155.9969">
                            </div>
                        </div>

                        <div class="add-dive-row add-dive-row-4">
                            <div class="add-dive-field">
                                <label for="dive-field-depth">Max depth (m)</label>
                                <input type="number" id="dive-field-depth" name="max_depth_meters" class="text-input" min="0" step="0.1" placeholder="18.5">
                            </div>
                            <div class="add-dive-field">
                                <label for="dive-field-duration">Duration (min)</label>
                                <input type="number" id="dive-field-duration" name="duration_minutes" class="text-input" min="0" step="1" placeholder="48">
                            </div>
                            <div class="add-dive-field">
                                <label for="dive-field-bottom-temp">Bottom (°C)</label>
                                <input type="number" id="dive-field-bottom-temp" name="bottom_temp_c" class="text-input" step="0.1" placeholder="22">
                            </div>
                            <div class="add-dive-field">
                                <label for="dive-field-surface-temp">Surface (°C)</label>
                                <input type="number" id="dive-field-surface-temp" name="surface_temp_c" class="text-input" step="0.1" placeholder="24">
                            </div>
                        </div>

                        <div class="add-dive-row add-dive-row-2">
                            <div class="add-dive-field">
                                <label for="dive-field-type">Dive type</label>
                                <input type="text" id="dive-field-type" name="dive_type" class="text-input" list="dive-types-datalist" placeholder="Exploration">
                            </div>
                            <div class="add-dive-field">
                                <label for="dive-field-center">Dive center</label>
                                <input type="text" id="dive-field-center" name="center" class="text-input" list="dive-centers-datalist" placeholder="e.g. Big Island Divers">
                            </div>
                        </div>

                        <div class="add-dive-row add-dive-row-buddies">
                            <div class="add-dive-field">
                                <label for="dive-field-divers">Buddies / Divers</label>
                                <input type="text" id="dive-field-divers" name="divers" class="text-input" placeholder="Comma-separated names, e.g. Anne, Marc">
                            </div>
                            <div class="add-dive-field">
                                <label for="dive-field-total-divers">Total divers</label>
                                <input type="number" id="dive-field-total-divers" name="total_divers" class="text-input" min="1" step="1">
                            </div>
                        </div>

                        <div class="add-dive-field">
                            <label for="dive-field-note">Notes</label>
                            <textarea id="dive-field-note" name="note" rows="2" placeholder="Marine life spotted, conditions, gear notes…"></textarea>
                        </div>

                        <datalist id="dive-spots-datalist"></datalist>
                        <datalist id="dive-cities-datalist"></datalist>
                        <datalist id="dive-regions-datalist"></datalist>
                        <datalist id="dive-countries-datalist"></datalist>
                        <datalist id="dive-types-datalist"></datalist>
                        <datalist id="dive-centers-datalist"></datalist>

                        <div class="add-dive-dialog-footer">
                            <button type="button" id="cancel-add-dive-btn" class="secondary-btn">Cancel</button>
                            <button type="submit" id="save-add-dive-btn" class="primary-btn">Save Dive</button>
                        </div>
                    </form>
                </div>
            </dialog>
        `;
    }

    initMaps() {
        // 1. Dashboard Map
        const mapContainer = this.querySelector('#dives-map');
        if (mapContainer) {
            this.dashboardMap = L.map(mapContainer, {
                center: [20, 0],
                zoom: 2,
                minZoom: 1,
                zoomControl: true
            });
            this.dashboardTileLayer = this._createTileLayer(true).addTo(this.dashboardMap);
            this.dashboardMarkersGroup = L.featureGroup().addTo(this.dashboardMap);
        }

        // 2. List Map
    }

    bindTabEvents() {
        const tabDashboard = this.querySelector('#tab-dashboard');
        const tabList = this.querySelector('#tab-list');
        const panelDashboard = this.querySelector('#panel-dashboard');
        const panelList = this.querySelector('#panel-list');

        tabDashboard.addEventListener('click', () => {
            tabDashboard.classList.add('active');
            tabList.classList.remove('active');
            panelDashboard.style.display = 'grid';
            panelList.style.display = 'none';
            this.activeTab = 'dashboard';
            
            if (this.dashboardMap) {
                this.dashboardMap.invalidateSize();
            }
        });

        tabList.addEventListener('click', () => {
            tabList.classList.add('active');
            tabDashboard.classList.remove('active');
            panelDashboard.style.display = 'none';
            panelList.style.display = 'block';
            this.activeTab = 'list';
        });
    }

    bindFilterEvents() {
        const mappings = [
            ['filter-country', 'selectedCountry'],
            ['filter-region', 'selectedRegion'],
            ['filter-city', 'selectedCity'],
            ['filter-type', 'selectedType'],
            ['filter-center', 'selectedCenter']
        ];
        for (const [id, prop] of mappings) {
            const select = this.querySelector(`#${id}`);
            if (!select) continue;
            select.addEventListener('change', (e) => {
                this[prop] = e.target.value;
                this.tablePage = 1;
                this.updateDashboard();
            });
        }
    }

    populateFilters() {
        const allData = dataRepository.getDiveLogs();

        const getUniqueSorted = (key, extras = []) => {
            const set = new Set(extras);
            allData.forEach(d => {
                if (d[key] && String(d[key]).trim()) {
                    set.add(String(d[key]).trim());
                }
            });
            return Array.from(set).sort((a, b) => a.localeCompare(b));
        };

        const populateSelect = (id, values, allLabel, currentVal) => {
            const select = this.querySelector(`#${id}`);
            if (!select) return;
            select.innerHTML = `<option value="">${escapeHtml(allLabel)}</option>` +
                values.map(v => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join('');
            if (currentVal && values.includes(currentVal)) {
                select.value = currentVal;
            }
        };

        const populateDatalist = (id, values) => {
            const dl = this.querySelector(`#${id}`);
            if (!dl) return;
            dl.innerHTML = values.map(v => `<option value="${escapeHtml(v)}"></option>`).join('');
        };

        const countries = getUniqueSorted('country');
        const regions = getUniqueSorted('region');
        const cities = getUniqueSorted('city');
        const types = getUniqueSorted('dive_type');
        const centers = getUniqueSorted('center');
        const spots = getUniqueSorted('spot');
        const suggestedTypes = getUniqueSorted('dive_type', ['Exploration', 'Training', 'Night', 'Drift', 'Wreck']);

        populateSelect('filter-country', countries, 'All Countries', this.selectedCountry);
        populateSelect('filter-region', regions, 'All Regions', this.selectedRegion);
        populateSelect('filter-city', cities, 'All Cities', this.selectedCity);
        populateSelect('filter-type', types, 'All Types', this.selectedType);
        populateSelect('filter-center', centers, 'All Centers', this.selectedCenter);

        populateDatalist('dive-spots-datalist', spots);
        populateDatalist('dive-cities-datalist', cities);
        populateDatalist('dive-regions-datalist', regions);
        populateDatalist('dive-countries-datalist', countries);
        populateDatalist('dive-types-datalist', suggestedTypes);
        populateDatalist('dive-centers-datalist', centers);
    }

    bindAddDiveEvents() {
        const openBtn = this.querySelector('#add-dive-btn');
        const dialog = this.querySelector('#add-dive-dialog');
        const closeBtn = this.querySelector('#close-add-dive-btn');
        const cancelBtn = this.querySelector('#cancel-add-dive-btn');
        const form = this.querySelector('#add-dive-form');
        const spotInput = this.querySelector('#dive-field-spot');
        const errorEl = this.querySelector('#add-dive-error');

        if (!dialog || !form) return;

        if (openBtn) {
            openBtn.addEventListener('click', () => this.openAddDiveDialog());
        }

        const closeDialog = () => {
            if (dialog.open) dialog.close();
        };
        if (closeBtn) closeBtn.addEventListener('click', closeDialog);
        if (cancelBtn) cancelBtn.addEventListener('click', closeDialog);

        form.addEventListener('input', () => {
            if (errorEl && !errorEl.hidden) {
                errorEl.hidden = true;
                errorEl.textContent = '';
            }
        });

        if (spotInput) {
            spotInput.addEventListener('change', () => {
                const defaults = findRecentSpotDefaults(spotInput.value, dataRepository.getDiveLogs());
                if (defaults) {
                    const fillIfEmpty = (selector, val) => {
                        const el = this.querySelector(selector);
                        if (el && !el.value.trim() && val) {
                            el.value = val;
                        }
                    };
                    fillIfEmpty('#dive-field-city', defaults.city);
                    fillIfEmpty('#dive-field-region', defaults.region);
                    fillIfEmpty('#dive-field-country', defaults.country);
                    fillIfEmpty('#dive-field-center', defaults.center);
                    const latEl = this.querySelector('#dive-field-lat');
                    const lngEl = this.querySelector('#dive-field-lng');
                    if (latEl && lngEl && !latEl.value.trim() && !lngEl.value.trim() &&
                        defaults.lat !== null && defaults.lng !== null) {
                        latEl.value = String(defaults.lat);
                        lngEl.value = String(defaults.lng);
                    }
                }
            });
        }

        form.addEventListener('submit', (e) => {
            e.preventDefault();
            this.handleAddDiveSubmit();
        });
    }

    openAddDiveDialog() {
        if (dbService.isReadOnlyNewerSchema) return;
        const dialog = this.querySelector('#add-dive-dialog');
        const form = this.querySelector('#add-dive-form');
        const errorEl = this.querySelector('#add-dive-error');
        if (!dialog || !form) return;

        form.reset();
        if (errorEl) {
            errorEl.hidden = true;
            errorEl.textContent = '';
        }

        const existingDives = dataRepository.getDiveLogs();
        const dateInput = this.querySelector('#dive-field-date');
        const numInput = this.querySelector('#dive-field-number');
        const typeInput = this.querySelector('#dive-field-type');

        if (dateInput) dateInput.value = formatLocalDate(new Date()) || '';
        if (numInput) numInput.value = String(computeNextDiveNumber(existingDives));
        if (typeInput && !typeInput.value) typeInput.value = this.selectedType || 'Exploration';

        // Pre-fill active dropdown filters if the user already filtered to a Country/Region/City/Center
        if (this.selectedCountry) {
            const el = this.querySelector('#dive-field-country');
            if (el) el.value = this.selectedCountry;
        }
        if (this.selectedRegion) {
            const el = this.querySelector('#dive-field-region');
            if (el) el.value = this.selectedRegion;
        }
        if (this.selectedCity) {
            const el = this.querySelector('#dive-field-city');
            if (el) el.value = this.selectedCity;
        }
        if (this.selectedCenter) {
            const el = this.querySelector('#dive-field-center');
            if (el) el.value = this.selectedCenter;
        }

        if (typeof dialog.showModal === 'function') {
            dialog.showModal();
        } else {
            dialog.setAttribute('open', '');
        }
    }

    handleAddDiveSubmit() {
        const dialog = this.querySelector('#add-dive-dialog');
        const form = this.querySelector('#add-dive-form');
        const errorEl = this.querySelector('#add-dive-error');
        const saveBtn = this.querySelector('#save-add-dive-btn');
        if (!form) return;

        const rawFields = {};
        for (const el of form.querySelectorAll('input[name], textarea[name], select[name]')) {
            rawFields[el.name] = el.value;
        }

        const existingDives = dataRepository.getDiveLogs();
        let record;
        try {
            record = buildDiveRecordFromForm(rawFields, existingDives);
        } catch (err) {
            if (errorEl) {
                errorEl.textContent = err.message;
                errorEl.hidden = false;
            }
            const dateInput = this.querySelector('#dive-field-date');
            if (dateInput && !rawFields.date && typeof dateInput.focus === 'function') {
                dateInput.focus();
            }
            return;
        }

        if (saveBtn) saveBtn.disabled = true;
        try {
            dataRepository.insertRecord('dives', record);
        } catch (err) {
            if (errorEl) {
                errorEl.textContent = `Could not save dive: ${err.message}`;
                errorEl.hidden = false;
            }
            return;
        } finally {
            if (saveBtn) saveBtn.disabled = false;
        }

        if (dialog && dialog.open) {
            dialog.close();
        }

        // Update global date bounds and expand active range if the new dive falls outside it
        const diveDateStr = formatLocalDate(record.timestamp);
        const bounds = dataRepository.getDataDateBounds();
        const picker = typeof document !== 'undefined' ? document.getElementById('global-date-picker') : null;
        if (picker && bounds && typeof picker.setDataBounds === 'function') {
            picker.setDataBounds(bounds.minDate, bounds.maxDate);
        }

        let expandedViaPicker = false;
        if (diveDateStr && this.startDate && this.endDate && (diveDateStr < this.startDate || diveDateStr > this.endDate)) {
            const nextStart = diveDateStr < this.startDate ? diveDateStr : this.startDate;
            const nextEnd = diveDateStr > this.endDate ? diveDateStr : this.endDate;
            if (picker && typeof picker._emitRange === 'function') {
                picker._emitRange(nextStart, nextEnd);
                expandedViaPicker = true;
            } else {
                this.setDateRange(nextStart, nextEnd);
                expandedViaPicker = true;
            }
        }

        this.populateFilters();
        if (!expandedViaPicker) {
            this.updateDashboard();
        }

        const banner = this.querySelector('#dives-status-banner');
        if (banner) {
            const numLabel = record.dive_number ? `Dive #${record.dive_number}` : 'Dive';
            const placeLabel = [record.spot, record.city || record.country].filter(Boolean).join(', ');
            banner.textContent = `Saved ${numLabel}${placeLabel ? ` (${placeLabel})` : ''}${diveDateStr ? ` on ${diveDateStr}` : ''}.`;
            banner.hidden = false;
        }
    }

    updateDashboard() {
        if (!this.isConnected || !this.querySelector('#lbl-count')) return;
        const allLogs = dataRepository.getDiveLogs();

        // Apply dropdown filters across all history first (so Cumulative Dives can carry forward prior dives)
        const allMatchingLogs = allLogs.filter(d => {
            if (this.selectedCountry && d.country !== this.selectedCountry) return false;
            if (this.selectedRegion && d.region !== this.selectedRegion) return false;
            if (this.selectedCity && d.city !== this.selectedCity) return false;
            if (this.selectedType && d.dive_type !== this.selectedType) return false;
            if (this.selectedCenter && d.center !== this.selectedCenter) return false;
            return true;
        });

        let data = allMatchingLogs;
        if (this.startDate && this.endDate) {
            const startTs = dayStartTs(this.startDate);
            const endTs = dayEndTs(this.endDate);
            data = allMatchingLogs.filter(d => d.timestamp >= startTs && d.timestamp <= endTs);
        }

        // Update stats
        this.updateStats(data);
        
        // Update elements depending on active tab
        this.updateDashboardMap(data);
        this.renderCharts(data, allMatchingLogs);
        this.renderAveragesTable(data);
        this.renderDiveScrollList(data);
    }

    updateStats(data) {
        const totalDives = data.length;
        const totalMinutes = data.reduce((acc, d) => acc + (d.duration_minutes || 0), 0);
        const totalHours = Math.round(totalMinutes / 60);

        const depths = data.map(d => d.max_depth_meters).filter(v => v !== null && !isNaN(v));
        const maxDepth = depths.reduce((max, d) => (d > max ? d : max), 0);

        const averageTime = totalDives > 0 ? Math.round(totalMinutes / totalDives) : 0;
        const averageDepth = depths.length > 0 ? Math.round(depths.reduce((sum, v) => sum + v, 0) / depths.length) : 0;

        this.querySelector('#lbl-count').textContent = totalDives;
        this.querySelector('#lbl-hours').textContent = totalHours;
        this.querySelector('#lbl-max-depth').textContent = maxDepth > 0 ? `${maxDepth} m` : '--';
        this.querySelector('#lbl-avg-time').textContent = averageTime > 0 ? `${averageTime} min` : '--';
        this.querySelector('#lbl-avg-depth').textContent = averageDepth > 0 ? `${averageDepth} m` : '--';
    }

    updateDashboardMap(data) {
        if (!this.dashboardMap || !this.dashboardMarkersGroup) return;

        this.dashboardMarkersGroup.clearLayers();

        const locations = {};
        data.forEach(d => {
            const coords = this.getCoordinates(d);
            if (!coords) return;
            const key = `${coords[0]},${coords[1]}`;
            if (!locations[key]) {
                const labelParts = [d.city || d.region || d.spot || 'Unknown site', d.country].filter(Boolean);
                locations[key] = {
                    name: labelParts.join(', '),
                    coords,
                    count: 0
                };
            }
            locations[key].count++;
        });

        const markerFill = getChartColor(ChartColors.Cyan);
        const markerStroke = getThemeColor('--border-color');
        const markers = [];
        Object.values(locations).forEach(loc => {
            const marker = L.circleMarker(loc.coords, {
                radius: Math.min(25, 4 + Math.sqrt(loc.count) * 2.5),
                fillColor: markerFill,
                color: markerStroke,
                weight: 1,
                opacity: 0.9,
                fillOpacity: 0.6
            });
            
            marker.bindPopup(`<strong>${escapeHtml(loc.name)}</strong><br/>${loc.count} dive${loc.count > 1 ? 's' : ''}`);
            marker.addTo(this.dashboardMarkersGroup);
            markers.push(marker);
        });

        if (markers.length > 0) {
            const group = L.featureGroup(markers);
            this.dashboardMap.fitBounds(group.getBounds().pad(0.2));
        } else {
            this.dashboardMap.setView([20, 0], 2);
        }
    }

    renderDiveScrollList(data) {
        const container = this.querySelector('#dives-list-container');
        if (!container) return;

        // Cleanup existing card maps
        if (this.minimapObserver) {
            this.minimapObserver.disconnect();
            this.minimapObserver = null;
        }
        if (this.cardMinimaps) {
            this.cardMinimaps.forEach(m => {
                try { m.remove(); } catch(e) {}
            });
        }
        this.cardMinimaps = [];

        if (data.length === 0) {
            container.innerHTML = `<div class="dives-card" style="text-align: center; padding: 2rem; grid-column: 1 / -1;">No dives found for this period.</div>`;
            return;
        }

        container.innerHTML = data.map(item => {
            const date = formatLocalDate(item.timestamp) || '';
            const depth = item.max_depth_meters ? `${item.max_depth_meters.toFixed(1)} m` : '--';
            const duration = item.duration_minutes ? `${item.duration_minutes} min` : '--';
            const bottomTemp = item.bottom_temp_c ?? null;
            const surfaceTemp = item.surface_temp_c ?? null;
            let temp = '--';
            if (bottomTemp !== null && surfaceTemp !== null) {
                temp = `${bottomTemp} / ${surfaceTemp} °C`;
            } else if (bottomTemp !== null || surfaceTemp !== null) {
                temp = `${bottomTemp ?? surfaceTemp} °C`;
            }
            const location = [item.spot, item.city, item.country].filter(Boolean).join(', ');
            const center = [item.dive_type, item.center].filter(Boolean).join(' @ ');
            let diversList = [];
            try {
                diversList = JSON.parse(item.divers);
            } catch (e) {
                if (typeof item.divers === 'string') {
                    diversList = item.divers.split(/[+,]/).map(d => d.trim());
                }
            }
            const diversStr = diversList.join(' + ');
            const totalDiversStr = item.total_divers ? ` (Total: ${item.total_divers})` : '';
            const note = item.note ? item.note.trim() : '';

            const headingLabel = item.dive_number ? `Dive #${escapeHtml(item.dive_number)}` : 'Dive';
            return `
                <div class="dive-card-item">
                    <div style="display: flex; justify-content: space-between; font-weight: bold; margin-bottom: 0.4rem; font-size: 0.85rem; opacity: 0.8;">
                        <span>${headingLabel}</span>
                        <span>${escapeHtml(date)}</span>
                    </div>
                    <div style="font-size: 1.05rem; font-weight: bold; color: var(--secondary-color); margin-bottom: 0.5rem;">
                        ${escapeHtml(location || 'Unknown site')}
                    </div>
                    <div style="display: flex; gap: 1rem; font-size: 0.85rem; margin-bottom: 0.5rem;">
                        <span>📏 Depth: <strong>${escapeHtml(depth)}</strong></span>
                        <span>⏱️ Time: <strong>${escapeHtml(duration)}</strong></span>
                        <span>🌡️ Temp: <strong>${escapeHtml(temp)}</strong></span>
                    </div>
                    ${diversStr ? `<div style="font-size: 0.8rem; opacity: 0.9; margin-bottom: 0.2rem;">👥 Divers: ${escapeHtml(diversStr)}${escapeHtml(totalDiversStr)}</div>` : ''}
                    ${center ? `<div style="font-size: 0.8rem; opacity: 0.9; margin-bottom: 0.2rem;">⚓ Center: ${escapeHtml(center)}</div>` : ''}
                    ${note ? `<div style="font-style: italic; font-size: 0.8rem; opacity: 0.85; margin-top: 0.5rem; border-top: 1px solid var(--border-color); padding-top: 0.4rem; line-height: 1.3;">${escapeHtml(note)}</div>` : ''}
                    <div class="dive-minimap" data-dive-id="${escapeHtml(item.id ?? '')}" data-dive-num="${escapeHtml(item.dive_number ?? '')}"></div>
                </div>
            `;
        }).join('');

        // Setup IntersectionObserver for lazy-loading minimaps
        this.minimapObserver = new IntersectionObserver((entries, obs) => {
            entries.forEach(entry => {
                if (entry.isIntersecting) {
                    const element = entry.target;
                    const diveId = parseInt(element.dataset.diveId, 10);
                    const diveNum = parseInt(element.dataset.diveNum, 10);
                    const item = data.find(d => (!Number.isNaN(diveId) && d.id === diveId) || (!Number.isNaN(diveNum) && d.dive_number === diveNum));
                    
                    const coords = this.getCoordinates(item);
                    if (coords) {
                        try {
                            const map = L.map(element, {
                                zoomControl: false,
                                dragging: false,
                                scrollWheelZoom: false,
                                doubleClickZoom: false,
                                boxZoom: false,
                                touchZoom: false
                            }).setView(coords, 11);

                            this._createTileLayer(false).addTo(map);

                            L.circleMarker(coords, {
                                radius: 6,
                                fillColor: getChartColor(ChartColors.Cyan),
                                color: getThemeColor('--border-color'),
                                weight: 1,
                                opacity: 0.9,
                                fillOpacity: 0.8
                            }).addTo(map);

                            this.cardMinimaps.push(map);
                        } catch (e) {
                            console.error('Failed to init card minimap', e);
                        }
                    } else {
                        element.style.display = 'none'; // Hide if no coordinates
                    }
                    obs.unobserve(element);
                }
            });
        }, { root: null, rootMargin: '100px' });

        container.querySelectorAll('.dive-minimap').forEach(el => {
            this.minimapObserver.observe(el);
        });
    }

    renderCharts(data, allMatchingLogs = data) {
        try { this.renderTypesDonut(data); } catch (e) { console.error('Donut failed', e); }
        try { this.renderCumulativeLine(allMatchingLogs); } catch (e) { console.error('Cumulative failed', e); }
        try { this.renderRegionsBar(data); } catch (e) { console.error('Regions failed', e); }
        try { this.renderDepthTimeScatter(data); } catch (e) { console.error('Scatter failed', e); }
        try { this.renderPartnersBar(data); } catch (e) { console.error('Partners failed', e); }
        try { this.renderCentersBar(data); } catch (e) { console.error('Centers failed', e); }
    }

    initChartCanvas(canvasId, type, config) {
        if (this.charts[canvasId]) {
            this.charts[canvasId].destroy();
        }

        const canvas = this.querySelector(`#${canvasId}`);
        if (!canvas) return null;

        const ctx = canvas.getContext('2d');
        this.charts[canvasId] = new Chart(ctx, {
            type,
            ...config
        });
        return this.charts[canvasId];
    }

    _tooltipOptions(labelCallback = null) {
        const opts = {
            backgroundColor: getThemeColor('--card-bg'),
            titleColor: getThemeColor('--text-color'),
            bodyColor: getThemeColor('--text-muted') || getThemeColor('--text-color'),
            borderColor: getThemeColor('--border-color'),
            borderWidth: 1
        };
        if (typeof labelCallback === 'function') {
            opts.callbacks = { label: labelCallback };
        }
        return opts;
    }

    renderTypesDonut(data) {
        const counts = {};
        data.forEach(d => {
            const type = d.dive_type || 'Unknown';
            counts[type] = (counts[type] || 0) + 1;
        });

        const labels = Object.keys(counts);
        const values = Object.values(counts);

        const colors = [
            getChartColor(ChartColors.Blue),
            getChartColor(ChartColors.Cyan),
            getChartColor(ChartColors.Accent),
            getChartColor(ChartColors.Yellow),
            getChartColor(ChartColors.Magenta)
        ];

        this.initChartCanvas('chart-types', 'doughnut', {
            data: {
                labels,
                datasets: [{
                    data: values,
                    backgroundColor: colors,
                    borderWidth: 1,
                    borderColor: getThemeColor('--card-bg')
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                plugins: {
                    tooltip: this._tooltipOptions((ctx) => {
                        const n = Number(ctx.parsed || 0);
                        return `${ctx.label}: ${n} ${n === 1 ? 'dive' : 'dives'}`;
                    }),
                    legend: {
                        position: 'right',
                        labels: {
                            color: getThemeColor('--text-color'),
                            font: { size: 10 }
                        }
                    }
                }
            }
        });
    }

    renderCumulativeLine(allMatchingLogs) {
        const series = buildCumulativeDiveSeries(allMatchingLogs, {
            startDate: this.startDate,
            endDate: this.endDate
        });
        const lineColor = getChartColor(ChartColors.Cyan);
        const fillColor = colorWithAlpha(lineColor, 0.16);
        const tickColor = getThemeColor('--text-muted') || getThemeColor('--text-color');
        const gridColor = getThemeColor('--border-color');
        const maxTicks = series.spanDays > 1095 ? 5 : 4;

        const yScale = {
            beginAtZero: series.priorCount === 0,
            grid: { color: gridColor },
            ticks: {
                color: tickColor,
                precision: 0,
                callback: (val) => `${val} dives`
            }
        };
        if (series.priorCount === 0 && series.finalCount === 0) {
            yScale.suggestedMax = 5;
        } else if (series.priorCount > 0) {
            yScale.suggestedMin = Math.max(0, series.priorCount - 1);
            if (series.finalCount === series.priorCount) {
                yScale.suggestedMax = series.finalCount + 1;
            }
        }

        this.initChartCanvas('chart-cumulative', 'line', {
            data: {
                labels: series.labels,
                datasets: [{
                    label: 'Cumulative Dives',
                    data: series.values,
                    borderColor: lineColor,
                    backgroundColor: fillColor,
                    borderWidth: 2,
                    pointRadius: 0,
                    pointHoverRadius: 4,
                    stepped: true,
                    tension: 0,
                    fill: 'origin'
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                interaction: {
                    mode: 'index',
                    intersect: false
                },
                scales: {
                    x: {
                        grid: { color: gridColor },
                        ticks: {
                            color: tickColor,
                            maxTicksLimit: maxTicks,
                            maxRotation: 0,
                            autoSkipPadding: 10,
                            callback(val) {
                                const raw = typeof this.getLabelForValue === 'function'
                                    ? this.getLabelForValue(val)
                                    : series.labels[val];
                                return formatCumulativeTickLabel(raw, series.spanDays);
                            }
                        }
                    },
                    y: yScale
                },
                plugins: {
                    tooltip: this._tooltipOptions((ctx) => {
                        const n = Number(ctx.parsed.y || 0);
                        const added = series.addedCounts[ctx.dataIndex] || 0;
                        const suffix = added > 0 ? ` (+${added})` : '';
                        return `Cumulative: ${n} ${n === 1 ? 'dive' : 'dives'}${suffix}`;
                    }),
                    legend: { display: false }
                }
            }
        });
    }

    renderRegionsBar(data) {
        const counts = {};
        data.forEach(d => {
            const name = d.region || d.country || 'Unknown';
            counts[name] = (counts[name] || 0) + 1;
        });

        const sorted = Object.entries(counts)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 10);

        const labels = sorted.map(x => x[0]);
        const values = sorted.map(x => x[1]);
        const tickColor = getThemeColor('--text-muted') || getThemeColor('--text-color');
        const gridColor = getThemeColor('--border-color');

        this.initChartCanvas('chart-regions', 'bar', {
            data: {
                labels,
                datasets: [{
                    data: values,
                    backgroundColor: getChartColor(ChartColors.Blue),
                    borderWidth: 0
                }]
            },
            options: {
                indexAxis: 'y',
                responsive: true,
                maintainAspectRatio: false,
                scales: {
                    x: {
                        grid: { color: gridColor },
                        ticks: {
                            color: tickColor,
                            precision: 0,
                            callback: (val) => `${val} dives`
                        }
                    },
                    y: {
                        grid: { display: false },
                        ticks: { color: tickColor, font: { size: 10 } }
                    }
                },
                plugins: {
                    tooltip: this._tooltipOptions((ctx) => {
                        const n = Number(ctx.parsed.x || 0);
                        return `${n} ${n === 1 ? 'dive' : 'dives'}`;
                    }),
                    legend: { display: false }
                }
            }
        });
    }

    renderDepthTimeScatter(data) {
        const chartData = data
            .filter(d => d.duration_minutes && d.max_depth_meters)
            .map(d => ({
                x: d.duration_minutes,
                y: d.max_depth_meters,
                tooltip: formatDiveScatterTooltip(d, {
                    partners: this.extractPartners(d.divers)
                })
            }));
        const textColor = getThemeColor('--text-color');
        const tickColor = getThemeColor('--text-muted') || textColor;
        const gridColor = getThemeColor('--border-color');
        const baseTooltip = this._tooltipOptions();

        this.initChartCanvas('chart-scatter', 'scatter', {
            data: {
                datasets: [{
                    data: chartData,
                    backgroundColor: getChartColor(ChartColors.Cyan),
                    pointRadius: 4,
                    pointHoverRadius: 6,
                    pointHitRadius: 8
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                interaction: {
                    mode: 'point',
                    intersect: true
                },
                scales: {
                    x: {
                        title: { display: true, text: 'Time (min)', color: textColor },
                        grid: { color: gridColor },
                        ticks: { color: tickColor, callback: (val) => `${val} min` }
                    },
                    y: {
                        title: { display: true, text: 'Depth (m)', color: textColor },
                        grid: { color: gridColor },
                        ticks: { color: tickColor, callback: (val) => `${val} m` }
                    }
                },
                plugins: {
                    tooltip: {
                        ...baseTooltip,
                        displayColors: false,
                        callbacks: {
                            title: (items) => {
                                if (!items || items.length === 0) return '';
                                if (items.length > 1) {
                                    return `${items.length} dives (${items[0].parsed.y} m · ${items[0].parsed.x} min)`;
                                }
                                return items[0].raw?.tooltip?.header || 'Dive';
                            },
                            label: (ctx) => {
                                const tip = ctx.raw?.tooltip;
                                if (!tip || tip.lines.length === 0) {
                                    return `${ctx.parsed.y} m · ${ctx.parsed.x} min`;
                                }
                                const isMulti = (ctx.chart?.tooltip?.dataPoints?.length || 0) > 1;
                                return isMulti ? tip.header : tip.lines[0];
                            },
                            afterLabel: (ctx) => {
                                const tip = ctx.raw?.tooltip;
                                if (!tip || tip.lines.length === 0) return [];
                                const isMulti = (ctx.chart?.tooltip?.dataPoints?.length || 0) > 1;
                                return isMulti ? tip.lines : tip.lines.slice(1);
                            }
                        }
                    },
                    legend: { display: false }
                }
            }
        });
    }

    renderPartnersBar(data) {
        const partnerCounts = {};
        data.forEach(d => {
            const partners = this.extractPartners(d.divers);
            partners.forEach(p => {
                partnerCounts[p] = (partnerCounts[p] || 0) + 1;
            });
        });

        const sorted = Object.entries(partnerCounts)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 5); // top 5 partners

        const labels = sorted.map(x => x[0]);
        const values = sorted.map(x => x[1]);
        const tickColor = getThemeColor('--text-muted') || getThemeColor('--text-color');
        const gridColor = getThemeColor('--border-color');

        this.initChartCanvas('chart-partners', 'bar', {
            data: {
                labels,
                datasets: [{
                    data: values,
                    backgroundColor: getChartColor(ChartColors.Accent),
                    borderWidth: 0
                }]
            },
            options: {
                indexAxis: 'y',
                responsive: true,
                maintainAspectRatio: false,
                scales: {
                    x: {
                        grid: { color: gridColor },
                        ticks: {
                            color: tickColor,
                            precision: 0,
                            callback: (val) => `${val} dives`
                        }
                    },
                    y: {
                        grid: { display: false },
                        ticks: { color: tickColor, font: { size: 10 } }
                    }
                },
                plugins: {
                    tooltip: this._tooltipOptions((ctx) => {
                        const n = Number(ctx.parsed.x || 0);
                        return `${n} ${n === 1 ? 'dive' : 'dives'}`;
                    }),
                    legend: { display: false }
                }
            }
        });
    }

    renderCentersBar(data) {
        const counts = {};
        data.forEach(d => {
            const name = d.center || 'Self/Buddy';
            counts[name] = (counts[name] || 0) + 1;
        });

        const sorted = Object.entries(counts)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 5);

        const labels = sorted.map(x => x[0]);
        const values = sorted.map(x => x[1]);
        const tickColor = getThemeColor('--text-muted') || getThemeColor('--text-color');
        const gridColor = getThemeColor('--border-color');

        this.initChartCanvas('chart-centers', 'bar', {
            data: {
                labels,
                datasets: [{
                    data: values,
                    backgroundColor: getChartColor(ChartColors.Cyan),
                    borderWidth: 0
                }]
            },
            options: {
                indexAxis: 'y',
                responsive: true,
                maintainAspectRatio: false,
                scales: {
                    x: {
                        grid: { color: gridColor },
                        ticks: { color: tickColor, precision: 0 }
                    },
                    y: {
                        grid: { display: false },
                        ticks: { color: tickColor, font: { size: 9 } }
                    }
                },
                plugins: {
                    tooltip: this._tooltipOptions((ctx) => {
                        const n = Number(ctx.parsed.x || 0);
                        return `${n} ${n === 1 ? 'dive' : 'dives'}`;
                    }),
                    legend: { display: false }
                }
            }
        });
    }

    renderAveragesTable(data) {
        const grouped = {};
        data.forEach(d => {
            const name = d.region || d.country || 'Unknown';
            if (!grouped[name]) {
                grouped[name] = { total: 0, count: 0 };
            }
            if (d.duration_minutes) {
                grouped[name].total += d.duration_minutes;
                grouped[name].count++;
            }
        });

        const tableData = Object.entries(grouped)
            .filter(x => x[1].count > 0)
            .map(x => ({
                name: x[0],
                avgTime: parseFloat((x[1].total / x[1].count).toFixed(2))
            }))
            .sort((a, b) => b.avgTime - a.avgTime);

        const tbody = this.querySelector('#avg-time-table-body');
        const btnPrev = this.querySelector('#btn-prev');
        const btnNext = this.querySelector('#btn-next');
        const txtPage = this.querySelector('#txt-page');

        if (!tbody) return;

        const totalItems = tableData.length;
        const totalPages = Math.ceil(totalItems / this.tablePageSize) || 1;

        if (this.tablePage > totalPages) this.tablePage = totalPages;

        const startIndex = (this.tablePage - 1) * this.tablePageSize;
        const endIndex = Math.min(startIndex + this.tablePageSize, totalItems);
        const pageItems = tableData.slice(startIndex, endIndex);

        tbody.innerHTML = pageItems.map(item => `
            <tr>
                <td>${escapeHtml(item.name)}</td>
                <td class="align-right" style="font-family: var(--font-mono); font-weight: bold;">${escapeHtml(item.avgTime)}</td>
            </tr>
        `).join('');

        if (pageItems.length === 0) {
            tbody.innerHTML = `<tr><td colspan="2" style="text-align: center;">No data</td></tr>`;
        }

        txtPage.textContent = totalItems > 0 ? `${startIndex + 1}-${endIndex} / ${totalItems}` : '0-0 / 0';
        
        btnPrev.disabled = this.tablePage <= 1;
        btnNext.disabled = this.tablePage >= totalPages;

        btnPrev.onclick = () => {
            this.tablePage--;
            this.renderAveragesTable(data);
        };

        btnNext.onclick = () => {
            this.tablePage++;
            this.renderAveragesTable(data);
        };
    }
}

customElements.define('health-dives-view', HealthDivesView);
