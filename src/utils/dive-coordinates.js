/**
 * Fallback coordinate lookup for known dive cities, regions, spots, and countries
 * when a dive log export does not carry explicit Latitude / Longitude columns.
 */
export const DIVE_COORDINATE_LOOKUP = {
    'argelès': [42.5481, 3.0229],
    'argelès-sur-mer': [42.5481, 3.0229],
    'banyuls': [42.4828, 3.1293],
    'banyuls-sur-mer': [42.4828, 3.1293],
    'carry-le-rouet': [43.3298, 5.1524],
    'el quseir': [26.1085, 34.2755],
    'key largo': [25.0865, -80.4473],
    'kona': [19.6399, -155.9969],
    'la ciotat': [43.1748, 5.6045],
    'lavezzi': [41.3411, 9.2536],
    'maddalena': [41.2132, 9.4079],
    'maui': [20.7984, -156.3319],
    'monterey': [36.6002, -121.8947],
    'half moon bay': [37.4636, -122.4286],
    'théoule': [43.5074, 6.9407],
    'théoule-sur-mer': [43.5074, 6.9407],
    'tignes': [45.4683, 6.9066],
    'roses': [42.2618, 3.1782],
    'praslin': [-4.3218, 55.7420],
    'hurghada': [27.2579, 33.8116],
    'corse': [42.0396, 9.0129],
    'vosges': [48.0802, 6.9463],
    'sardaigne': [40.1209, 9.0129],
    'belize': [17.1899, -88.4976],
    'blue hole': [17.3160, -87.5351],
    'egypt': [26.8206, 30.8025],
    'france': [46.2276, 2.2137],
    'italy': [41.8719, 12.5674],
    'seychelles': [-4.6796, 55.4920],
    'usa': [37.0902, -95.7129],
    'spain': [40.4637, -3.7492]
};

/**
 * Resolves [lat, lng] for a dive record: prefers explicit numeric `lat`/`lng`
 * fields on the record, falling back to city/region/spot/country gazetteer lookup.
 * @param {{lat?: number|null, lng?: number|null, city?: string|null, region?: string|null, spot?: string|null, country?: string|null}} dive
 * @returns {[number, number]|null}
 */
export function resolveDiveCoordinates(dive) {
    if (!dive) return null;
    if (typeof dive.lat === 'number' && !Number.isNaN(dive.lat) &&
        typeof dive.lng === 'number' && !Number.isNaN(dive.lng)) {
        return [dive.lat, dive.lng];
    }

    const city = (dive.city || '').toLowerCase().trim();
    const region = (dive.region || '').toLowerCase().trim();
    const country = (dive.country || '').toLowerCase().trim();
    const spot = (dive.spot || '').toLowerCase().trim();

    if (city && DIVE_COORDINATE_LOOKUP[city]) return DIVE_COORDINATE_LOOKUP[city];
    if (spot && DIVE_COORDINATE_LOOKUP[spot]) return DIVE_COORDINATE_LOOKUP[spot];
    if (region && DIVE_COORDINATE_LOOKUP[region]) return DIVE_COORDINATE_LOOKUP[region];

    const combinedCity = `${city}, ${country}`;
    if (DIVE_COORDINATE_LOOKUP[combinedCity]) return DIVE_COORDINATE_LOOKUP[combinedCity];

    const combinedRegion = `${region}, ${country}`;
    if (DIVE_COORDINATE_LOOKUP[combinedRegion]) return DIVE_COORDINATE_LOOKUP[combinedRegion];

    if (country && DIVE_COORDINATE_LOOKUP[country]) return DIVE_COORDINATE_LOOKUP[country];

    return null;
}
