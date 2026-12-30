export const DEFAULT_MAP_TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';

// 1x1 transparent GIF data URI so offline or failed tiles render cleanly with zero broken icons
export const TRANSPARENT_TILE_URI = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

const STORAGE_MODE_KEY = 'mapTileMode';
const STORAGE_CUSTOM_URL_KEY = 'mapTileCustomUrl';

export function getMapTileConfig() {
    if (typeof localStorage === 'undefined') {
        return { mode: 'osm', customUrl: '' };
    }
    const mode = localStorage.getItem(STORAGE_MODE_KEY) || 'osm';
    const customUrl = localStorage.getItem(STORAGE_CUSTOM_URL_KEY) || '';
    return {
        mode: ['osm', 'offline', 'custom'].includes(mode) ? mode : 'osm',
        customUrl
    };
}

export function setMapTileConfig({ mode = 'osm', customUrl = '' } = {}) {
    if (typeof localStorage === 'undefined') return;
    const validMode = ['osm', 'offline', 'custom'].includes(mode) ? mode : 'osm';
    localStorage.setItem(STORAGE_MODE_KEY, validMode);
    localStorage.setItem(STORAGE_CUSTOM_URL_KEY, customUrl.trim());
    if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('map-tiles-changed', {
            detail: { mode: validMode, customUrl: customUrl.trim() }
        }));
    }
}

/**
 * Creates a Leaflet tile layer honoring the user's configured tile mode
 * ('osm', 'offline', or 'custom' `{z}/{x}/{y}` template) with graceful offline fallback.
 */
export function createMapTileLayer(L, { withAttribution = true } = {}) {
    const { mode, customUrl } = getMapTileConfig();

    if (mode === 'offline') {
        return L.tileLayer(TRANSPARENT_TILE_URI, {
            maxZoom: 19,
            attribution: withAttribution ? 'Offline mode (no remote tiles)' : ''
        });
    }

    if (mode === 'custom' && customUrl && customUrl.includes('{z}') && customUrl.includes('{x}') && customUrl.includes('{y}')) {
        return L.tileLayer(customUrl, {
            maxZoom: 19,
            errorTileUrl: TRANSPARENT_TILE_URI,
            attribution: withAttribution ? 'Custom tile source' : ''
        });
    }

    return L.tileLayer(DEFAULT_MAP_TILE_URL, {
        maxZoom: 19,
        errorTileUrl: TRANSPARENT_TILE_URI,
        attribution: withAttribution
            ? '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
            : ''
    });
}
