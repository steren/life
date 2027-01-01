import { BaseImporter } from '../base-importer.js';
import { parseFlexibleTimestamp } from '../../utils/date-parser.js';

const TESLA_ENERGY_COLUMNS = [
    'Solar Energy (kWh)',
    'Solar (kWh)',
    'Home (kWh)',
    'Home Usage (kWh)',
    'From Powerwall (kWh)',
    'To Powerwall (kWh)',
    'Powerwall (kWh)',
    'Vehicle (kWh)',
    'Wall Connector (kWh)',
    'From Grid (kWh)',
    'To Grid (kWh)',
    'Grid (kWh)'
];

const TESLA_TIME_COLUMNS = [
    'Date time',
    'Date Time',
    'Date/Time',
    'DateTime',
    'Timestamp',
    'Date'
];

function round4(n) {
    return Math.round(n * 10000) / 10000;
}

function getFieldCI(row, ...names) {
    for (const name of names) {
        if (name in row) return row[name];
    }
    const lowerMap = new Map(Object.keys(row).map(k => [k.trim().toLowerCase(), row[k]]));
    for (const name of names) {
        const val = lowerMap.get(name.toLowerCase());
        if (val !== undefined) return val;
    }
    return undefined;
}

function extractOptionalLocation(row, context) {
    const rawLoc = getFieldCI(row, 'Location', 'Address', 'Service Address', 'Site', 'Site Name', 'Property');
    if (rawLoc !== undefined && rawLoc !== null) {
        const cleaned = String(rawLoc).trim().replace(/\s+/g, ' ');
        if (cleaned) return cleaned;
    }
    if (context && typeof context === 'object') {
        if ('_cachedPreambleLocation' in context) return context._cachedPreambleLocation;
        let found = null;
        const preamble = context.rows && Array.isArray(context.rows.preambleRows) ? context.rows.preambleRows : null;
        if (preamble) {
            for (const pRow of preamble) {
                if (!Array.isArray(pRow) || pRow.length < 2) continue;
                if (/^(?:service\s+address|address|location|property|site(?:\s+name)?)$/i.test(String(pRow[0] ?? '').trim())) {
                    const candidate = pRow
                        .slice(1)
                        .map(c => String(c ?? '').trim())
                        .filter(Boolean)
                        .join(', ')
                        .replace(/\s+/g, ' ');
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
        if (getFieldCI(first, ...TESLA_TIME_COLUMNS) === undefined) return false;

        const lowerKeys = Object.keys(first).map(k => k.trim().toLowerCase());
        if (lowerKeys.some(k => k.includes('solar energy'))) return true;

        if (getFieldCI(first, 'Date time', 'Date/Time', 'DateTime') === undefined) return false;
        const lowerSet = new Set(lowerKeys);
        const matchedCols = TESLA_ENERGY_COLUMNS.filter(col => lowerSet.has(col.toLowerCase()));
        return matchedCols.length >= 2;
    }

    static detectConfidence(rows, context = {}) {
        if (!this.detect(rows, context)) return 0;
        const first = rows[0];
        const hasDateTime = getFieldCI(first, 'Date time', 'Date/Time', 'DateTime') !== undefined;
        return hasDateTime ? 88 : 78;
    }

    static mapRow(row, context = {}) {
        const timeStr = getFieldCI(row, ...TESLA_TIME_COLUMNS);
        if (!timeStr) return null;

        const isoTime = parseFlexibleTimestamp(timeStr);
        if (Number.isNaN(isoTime)) return null;
        const location = extractOptionalLocation(row, context);

        let batteryKwh = 0;
        const fromPw = getFieldCI(row, 'From Powerwall (kWh)');
        const pw = getFieldCI(row, 'Powerwall (kWh)');
        if (fromPw !== undefined && fromPw !== '') {
            batteryKwh = parseFloat(fromPw) || 0;
        } else if (pw !== undefined && pw !== '') {
            batteryKwh = parseFloat(pw) || 0;
        }

        const solarRaw = getFieldCI(row, 'Solar Energy (kWh)', 'Solar (kWh)');
        const homeRaw = getFieldCI(row, 'Home (kWh)', 'Home Usage (kWh)');
        const vehicleRaw = getFieldCI(row, 'Vehicle (kWh)', 'Wall Connector (kWh)');

        const data = {
            timestamp: isoTime,
            solar_kwh: parseFloat(solarRaw) || 0,
            home_consumption_kwh: parseFloat(homeRaw) || 0,
            vehicle_kwh: parseFloat(vehicleRaw) || 0,
            battery_kwh: batteryKwh
        };
        if (location) data.location = location;

        const fromGrid = getFieldCI(row, 'From Grid (kWh)');
        const toGrid = getFieldCI(row, 'To Grid (kWh)');
        const netGridRaw = getFieldCI(row, 'Grid (kWh)');

        if (fromGrid !== undefined && fromGrid !== '') {
            data.grid_import_kwh = parseFloat(fromGrid) || 0;
        }
        if (toGrid !== undefined && toGrid !== '') {
            data.grid_export_kwh = parseFloat(toGrid) || 0;
        }
        if (!('grid_import_kwh' in data) && !('grid_export_kwh' in data) && netGridRaw !== undefined && netGridRaw !== '') {
            const netGrid = parseFloat(netGridRaw) || 0;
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
