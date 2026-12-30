import { BaseImporter } from '../base-importer.js';
import { resolveDiveCoordinates } from '../../utils/dive-coordinates.js';

const MAPPED_DIVE_COLUMNS = new Set([
    'Number', 'Spot', 'City', 'Region', 'Country', 'Date', 'Type',
    'Depth (m)', 'Time (min)', 'Observations', 'Center', '# divers',
    'Divers', 'Température surface', 'Température fond',
    'Latitude', 'Longitude', 'Lat', 'Lng', 'Lon', 'lat', 'lng'
]);

function parseDecimal(raw) {
    if (raw === undefined || raw === null || raw === '') return null;
    const str = raw.toString().replace(',', '.').trim();
    if (!str) return null;
    const num = parseFloat(str);
    return Number.isNaN(num) ? null : num;
}

export class DiveLogImporter extends BaseImporter {
    static get source() {
        return 'divelog';
    }

    static detect(rows) {
        if (!rows || !Array.isArray(rows) || rows.length === 0) return false;
        const keys = Object.keys(rows[0]);
        return keys.includes('Spot') && keys.includes('Depth (m)') && keys.includes('Time (min)');
    }

    static mapRow(row) {
        if (!row.Date) return null;

        // Date format: DD/MM/YYYY
        const parts = row.Date.split('/');
        if (parts.length !== 3) return null;

        const day = parseInt(parts[0], 10);
        const month = parseInt(parts[1], 10) - 1;
        const year = parseInt(parts[2], 10);

        const timestamp = new Date(year, month, day).getTime();
        if (isNaN(timestamp)) return null;

        const spot = row.Spot ? row.Spot.trim() : null;
        const city = row.City ? row.City.trim() : null;
        const region = row.Region ? row.Region.trim() : null;
        const country = row.Country ? row.Country.trim() : null;

        const maxDepth = parseDecimal(row['Depth (m)']);
        const duration = parseDecimal(row['Time (min)']);
        const bottomTemp = parseDecimal(row['Température fond']);
        const surfaceTemp = parseDecimal(row['Température surface']);

        let lat = parseDecimal(row.Latitude ?? row.Lat ?? row.lat);
        let lng = parseDecimal(row.Longitude ?? row.Lng ?? row.Lon ?? row.lng);
        if (lat === null || lng === null) {
            const resolved = resolveDiveCoordinates({ spot, city, region, country });
            if (resolved) {
                lat = resolved[0];
                lng = resolved[1];
            } else {
                lat = null;
                lng = null;
            }
        }

        const number = row.Number ? parseInt(row.Number, 10) : null;
        const totalDivers = row['# divers'] ? parseInt(row['# divers'], 10) : null;
        const diversList = row.Divers ? row.Divers.split('+').map(d => d.trim()).filter(Boolean) : [];
        const diversJson = JSON.stringify(diversList);

        const extra = {};
        for (const [k, v] of Object.entries(row)) {
            if (MAPPED_DIVE_COLUMNS.has(k)) continue;
            if (v === undefined || v === null || String(v).trim() === '') continue;
            extra[k] = String(v).trim();
        }
        const extraJson = Object.keys(extra).length > 0 ? JSON.stringify(extra) : null;

        return {
            table: 'dives',
            data: {
                timestamp,
                dive_number: isNaN(number) ? null : number,
                spot,
                city,
                region,
                country,
                lat,
                lng,
                max_depth_meters: maxDepth,
                duration_minutes: duration,
                bottom_temp_c: bottomTemp,
                surface_temp_c: surfaceTemp,
                dive_type: row.Type ? row.Type.trim() : null,
                center: row.Center ? row.Center.trim() : null,
                divers: diversJson,
                total_divers: isNaN(totalDivers) ? null : totalDivers,
                tz_offset_minutes: null,
                extra_json: extraJson,
                note: row.Observations ? row.Observations.trim() : null
            }
        };
    }

    static getTable() {
        return 'dives';
    }
}
