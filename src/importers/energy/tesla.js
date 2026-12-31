import { BaseImporter } from '../base-importer.js';
import { parseFlexibleTimestamp } from '../../utils/date-parser.js';

const TESLA_ENERGY_COLUMNS = [
    'Solar Energy (kWh)',
    'Home (kWh)',
    'From Powerwall (kWh)',
    'To Powerwall (kWh)',
    'Powerwall (kWh)',
    'Vehicle (kWh)',
    'From Grid (kWh)',
    'To Grid (kWh)',
    'Grid (kWh)'
];

function round4(n) {
    return Math.round(n * 10000) / 10000;
}

function extractOptionalLocation(row, context) {
    for (const key of ['Location', 'location', 'Address', 'address', 'Site', 'site', 'Site Name', 'site_name']) {
        if (key in row && row[key] !== undefined && row[key] !== null) {
            const cleaned = String(row[key]).trim().replace(/\s+/g, ' ');
            if (cleaned) return cleaned;
        }
    }
    if (context && typeof context === 'object') {
        if ('_cachedPreambleLocation' in context) return context._cachedPreambleLocation;
        let found = null;
        const preamble = context.rows && Array.isArray(context.rows.preambleRows) ? context.rows.preambleRows : null;
        if (preamble) {
            for (const pRow of preamble) {
                if (!Array.isArray(pRow) || pRow.length < 2) continue;
                if (/^(?:service\s+address|address|location|property|site(?:\s+name)?)$/i.test(String(pRow[0] ?? '').trim())) {
                    const candidate = String(pRow[1] ?? '').trim().replace(/\s+/g, ' ');
                    if (candidate) {
                        found = candidate;
                        break;
                    }
                }
            }
        }
        context._cachedPreambleLocation = found;
        return found;
    }
    return null;
}

export class TeslaImporter extends BaseImporter {
    static get source() {
        return 'tesla';
    }

    static detect(rows) {
        if (!rows || !Array.isArray(rows) || rows.length === 0) return false;
        const first = rows[0];
        if (!first || typeof first !== 'object') return false;
        const keys = Object.keys(first);
        if (keys.some(k => k.includes('Solar Energy'))) return true;
        const hasDateTime = 'Date time' in first || 'Date Time' in first;
        if (!hasDateTime) return false;
        const matchedCols = TESLA_ENERGY_COLUMNS.filter(col => col in first);
        return matchedCols.length >= 2;
    }

    static detectConfidence(rows, context = {}) {
        if (!this.detect(rows, context)) return 0;
        const first = rows[0];
        const hasDateTime = 'Date time' in first || 'Date Time' in first;
        return hasDateTime ? 88 : 75;
    }

    static mapRow(row, context = {}) {
        const timeStr = row['Date time'] ?? row['Date Time'];
        if (!timeStr) return null;

        const isoTime = parseFlexibleTimestamp(timeStr);
        if (Number.isNaN(isoTime)) return null;
        const location = extractOptionalLocation(row, context);

        let batteryKwh = 0;
        if ('From Powerwall (kWh)' in row && row['From Powerwall (kWh)'] !== '') {
            batteryKwh = parseFloat(row['From Powerwall (kWh)']) || 0;
        } else if ('Powerwall (kWh)' in row && row['Powerwall (kWh)'] !== '') {
            batteryKwh = parseFloat(row['Powerwall (kWh)']) || 0;
        }

        const data = {
            timestamp: isoTime,
            solar_kwh: parseFloat(row['Solar Energy (kWh)']) || 0,
            home_consumption_kwh: parseFloat(row['Home (kWh)']) || 0,
            vehicle_kwh: parseFloat(row['Vehicle (kWh)']) || 0,
            battery_kwh: batteryKwh
        };
        if (location) data.location = location;

        if ('From Grid (kWh)' in row && row['From Grid (kWh)'] !== '') {
            data.grid_import_kwh = parseFloat(row['From Grid (kWh)']) || 0;
        }
        if ('To Grid (kWh)' in row && row['To Grid (kWh)'] !== '') {
            data.grid_export_kwh = parseFloat(row['To Grid (kWh)']) || 0;
        }
        if (!('grid_import_kwh' in data) && !('grid_export_kwh' in data) && 'Grid (kWh)' in row && row['Grid (kWh)'] !== '') {
            const netGrid = parseFloat(row['Grid (kWh)']) || 0;
            if (netGrid >= 0) {
                data.grid_import_kwh = netGrid;
                data.grid_export_kwh = 0;
            } else {
                data.grid_import_kwh = 0;
                data.grid_export_kwh = Math.abs(netGrid);
            }
        }

        return {
            table: 'electricity_hourly',
            data
        };
    }

    static postProcess(itemsByTable) {
        const items = itemsByTable['electricity_hourly'];
        if (!items || items.length < 2) return itemsByTable;

        const sorted = [...items].sort((a, b) => a.timestamp - b.timestamp);
        const gaps = [];
        for (let i = 1; i < sorted.length; i++) {
            const dt = sorted[i].timestamp - sorted[i - 1].timestamp;
            if (dt > 0) gaps.push(dt);
        }
        if (gaps.length === 0) return itemsByTable;
        gaps.sort((a, b) => a - b);
        const medianGap = gaps[Math.floor(gaps.length / 2)];

        // Sub-hourly export (5-min or 15-min intervals): sum into 1-hour buckets
        if (medianGap < 3600 * 1000) {
            const buckets = new Map();
            for (const item of sorted) {
                const hourTs = Math.floor(item.timestamp / 3600000) * 3600000;
                const bucketKey = `${hourTs}|${item.location || ''}`;
                let acc = buckets.get(bucketKey);
                if (!acc) {
                    acc = {
                        timestamp: hourTs,
                        solar_kwh: 0,
                        home_consumption_kwh: 0,
                        vehicle_kwh: 0,
                        battery_kwh: 0
                    };
                    if (item.location) acc.location = item.location;
                    if (item.source) acc.source = item.source;
                    if (item.note) acc.note = item.note;
                    buckets.set(bucketKey, acc);
                }
                acc.solar_kwh = round4(acc.solar_kwh + (item.solar_kwh || 0));
                acc.home_consumption_kwh = round4(acc.home_consumption_kwh + (item.home_consumption_kwh || 0));
                acc.vehicle_kwh = round4(acc.vehicle_kwh + (item.vehicle_kwh || 0));
                acc.battery_kwh = round4(acc.battery_kwh + (item.battery_kwh || 0));
                if ('grid_import_kwh' in item) {
                    acc.grid_import_kwh = round4((acc.grid_import_kwh || 0) + (item.grid_import_kwh || 0));
                }
                if ('grid_export_kwh' in item) {
                    acc.grid_export_kwh = round4((acc.grid_export_kwh || 0) + (item.grid_export_kwh || 0));
                }
            }
            itemsByTable['electricity_hourly'] = Array.from(buckets.values());
            return itemsByTable;
        }

        // Daily export (1 row per 24h, e.g. Tesla year CSV): flag so DataImporter
        // does not overwrite a single hour's utility-metered grid_import/export with a 24h total.
        if (medianGap >= 20 * 3600 * 1000) {
            for (const item of items) {
                item._isDailyAggregate = true;
            }
        }

        return itemsByTable;
    }

    static getTable() {
        return 'electricity_hourly';
    }
}
