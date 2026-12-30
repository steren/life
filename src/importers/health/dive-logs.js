import { BaseImporter } from '../base-importer.js';
import { resolveDiveCoordinates } from '../../utils/dive-coordinates.js';
import { resolveZonedDateTime } from '../../utils/timezone.js';

const MAPPED_DIVE_COLUMNS = new Set([
    'Number', 'Spot', 'Dive Site', 'City', 'Region', 'Country', 'Date', 'Time', 'Heure', 'Timezone',
    'Type', 'Depth (m)', 'Max Depth (m)', 'Time (min)', 'Duration (min)', 'Observations', 'Notes',
    'Center', '# divers', 'Divers',
    'Température surface', 'Surface Temp (°C)', 'Surface Temp (C)',
    'Température fond', 'Bottom Temp (°C)', 'Bottom Temp (C)',
    'Latitude', 'Longitude', 'Lat', 'Lng', 'Lon', 'lat', 'lng'
]);

function parseDecimal(raw) {
    if (raw === undefined || raw === null || raw === '') return null;
    const str = raw.toString().replace(',', '.').trim();
    if (!str) return null;
    const num = parseFloat(str);
    return Number.isNaN(num) ? null : num;
}

function parseDiveDateParts(dateRaw) {
    if (!dateRaw || typeof dateRaw !== 'string') return null;
    const trimmed = dateRaw.trim();
    // DD/MM/YYYY
    const dmy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(trimmed);
    if (dmy) {
        return { day: Number(dmy[1]), month: Number(dmy[2]), year: Number(dmy[3]) };
    }
    // YYYY-MM-DD
    const ymd = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(trimmed);
    if (ymd) {
        return { year: Number(ymd[1]), month: Number(ymd[2]), day: Number(ymd[3]) };
    }
    return null;
}

function parseDiveTimeParts(timeRaw) {
    if (!timeRaw || typeof timeRaw !== 'string') return { hour: 0, minute: 0, second: 0 };
    const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(timeRaw.trim());
    if (!m) return { hour: 0, minute: 0, second: 0 };
    return { hour: Number(m[1]), minute: Number(m[2]), second: Number(m[3] || 0) };
}

export class DiveLogImporter extends BaseImporter {
    static get source() {
        return 'divelog';
    }

    static detect(rows) {
        if (!rows || !Array.isArray(rows) || rows.length === 0) return false;
        const first = rows[0];
        if (!first || typeof first !== 'object') return false;
        const keys = Object.keys(first);
        const hasSpot = keys.includes('Spot') || keys.includes('Dive Site');
        const hasDepth = keys.includes('Depth (m)') || keys.includes('Max Depth (m)');
        const hasDuration = keys.includes('Time (min)') || keys.includes('Duration (min)');
        return hasSpot && hasDepth && hasDuration;
    }

    static detectConfidence(rows, context = {}) {
        return this.detect(rows, context) ? 95 : 0;
    }

    static mapRow(row) {
        if (!row.Date) return null;

        const dateParts = parseDiveDateParts(row.Date);
        if (!dateParts) return null;
        const { year, month, day } = dateParts;
        if (month < 1 || month > 12 || day < 1 || day > 31) return null;

        const { hour, minute, second } = parseDiveTimeParts(row.Time ?? row.Heure);
        const tzid = row.Timezone ? String(row.Timezone).trim() : '';

        let timestamp;
        let tzOffsetMinutes = null;
        if (tzid) {
            const resolved = resolveZonedDateTime({ year, month, day, hour, minute, second, tzid });
            timestamp = resolved.timestamp;
            tzOffsetMinutes = resolved.tzOffsetMinutes;
        } else {
            const d = new Date(year, month - 1, day, hour, minute, second);
            if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) {
                return null;
            }
            timestamp = d.getTime();
        }
        if (Number.isNaN(timestamp)) return null;

        const rawSpot = row.Spot ?? row['Dive Site'];
        const spot = rawSpot ? rawSpot.trim() : null;
        const city = row.City ? row.City.trim() : null;
        const region = row.Region ? row.Region.trim() : null;
        const country = row.Country ? row.Country.trim() : null;

        const maxDepth = parseDecimal(row['Depth (m)'] ?? row['Max Depth (m)']);
        const duration = parseDecimal(row['Time (min)'] ?? row['Duration (min)']);
        const bottomTemp = parseDecimal(row['Température fond'] ?? row['Bottom Temp (°C)'] ?? row['Bottom Temp (C)']);
        const surfaceTemp = parseDecimal(row['Température surface'] ?? row['Surface Temp (°C)'] ?? row['Surface Temp (C)']);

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
        const rawNote = row.Observations ?? row.Notes;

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
                tz_offset_minutes: tzOffsetMinutes,
                extra_json: extraJson,
                note: rawNote ? rawNote.trim() : null
            }
        };
    }

    static getTable() {
        return 'dives';
    }
}
