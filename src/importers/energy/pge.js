import { BaseImporter } from '../base-importer.js';
import { extractDateKey } from '../../utils/day-range.js';
import { parseFlexibleTimestamp } from '../../utils/date-parser.js';

export class PgeImporter extends BaseImporter {
    static get source() {
        return 'pge';
    }

    static detect(rows) {
        if (!rows || !Array.isArray(rows) || rows.length === 0) return false;
        const keys = Object.keys(rows[0]);
        if (keys.includes('TYPE') && keys.includes('START TIME')) return true;
        if (keys.some(k => k === 'Electric usage')) return true;
        return false;
    }

    static mapRow(row) {
        const type = row['TYPE'] || row['Type'];

        if (type === 'Electric usage') {
            const dateStr = row['DATE'] || row['Date'];
            const timeStr = row['START TIME'] || row['Start Time'];
            if (!dateStr || !timeStr) return null;

            const isoTime = parseFlexibleTimestamp(`${dateStr} ${timeStr}`);
            if (Number.isNaN(isoTime)) return null;
            const costStr = (row['COST'] || row['Cost'] || '').replace(/[$,]/g, '');

            let importKwh = 0;
            let exportKwh = 0;
            if ('IMPORT (kWh)' in row || 'EXPORT (kWh)' in row) {
                importKwh = parseFloat(row['IMPORT (kWh)']) || 0;
                exportKwh = parseFloat(row['EXPORT (kWh)']) || 0;
            } else if ('USAGE (kWh)' in row || 'USAGE' in row) {
                const net = parseFloat(row['USAGE (kWh)'] ?? row['USAGE']) || 0;
                if (net >= 0) importKwh = net;
                else exportKwh = Math.abs(net);
            }

            return {
                table: 'electricity_hourly',
                data: {
                    timestamp: isoTime,
                    grid_import_kwh: importKwh,
                    grid_export_kwh: exportKwh,
                    cost_usd: parseFloat(costStr) || 0
                }
            };
        } else if (type === 'Natural gas usage') {
            const dateStr = row['Date'] || row['DATE'];
            if (!dateStr) return null;

            const date = extractDateKey(dateStr);
            if (!date) return null;

            const usage = parseFloat(row['Usage']) || parseFloat(row['USAGE (therms)']) || 0;
            const costStr = (row['Cost'] || row['COST'] || '').replace(/[$,]/g, '');
            return {
                table: 'gas_daily',
                data: {
                    date,
                    usage_therms: usage,
                    cost_usd: parseFloat(costStr) || 0
                }
            };
        }
        return null;
    }

    static getTable() {
        return null; // Dynamic
    }
}
