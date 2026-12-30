import { BaseImporter } from '../base-importer.js';
import { parseFlexibleTimestamp } from '../../utils/date-parser.js';

export class TeslaImporter extends BaseImporter {
    static get source() {
        return 'tesla';
    }

    static detect(rows) {
        if (!rows || !Array.isArray(rows) || rows.length === 0) return false;
        const keys = Object.keys(rows[0]);
        return keys.some(k => k.includes('Solar Energy'));
    }

    static mapRow(row) {
        const timeStr = row['Date time'];
        if (!timeStr) return null;

        const isoTime = parseFlexibleTimestamp(timeStr);
        if (Number.isNaN(isoTime)) return null;

        const data = {
            timestamp: isoTime,
            solar_kwh: parseFloat(row['Solar Energy (kWh)']) || 0,
            home_consumption_kwh: parseFloat(row['Home (kWh)']) || 0,
            vehicle_kwh: parseFloat(row['Vehicle (kWh)']) || 0,
            battery_kwh: parseFloat(row['From Powerwall (kWh)']) || 0
        };

        if ('From Grid (kWh)' in row && row['From Grid (kWh)'] !== '') {
            data.grid_import_kwh = parseFloat(row['From Grid (kWh)']) || 0;
        }
        if ('To Grid (kWh)' in row && row['To Grid (kWh)'] !== '') {
            data.grid_export_kwh = parseFloat(row['To Grid (kWh)']) || 0;
        }

        return {
            table: 'electricity_hourly',
            data
        };
    }

    static getTable() {
        return 'electricity_hourly';
    }
}
