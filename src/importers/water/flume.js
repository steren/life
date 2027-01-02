import { BaseImporter } from '../base-importer.js';
import { extractDateKey } from '../../utils/day-range.js';

const GALLONS_TO_LITERS = 3.785411784;

function getFieldCI(row, ...names) {
    for (const n of names) {
        if (n in row) return row[n];
    }
    const lower = new Map(Object.keys(row).map(k => [k.toLowerCase(), row[k]]));
    for (const n of names) {
        const v = lower.get(n.toLowerCase());
        if (v !== undefined) return v;
    }
    return undefined;
}

export class FlumeImporter extends BaseImporter {
    static get source() {
        return 'flume';
    }

    /**
     * @param {Array<Object>} rows
     * @returns {boolean}
     */
    static detect(rows) {
        if (!rows || !Array.isArray(rows) || rows.length === 0) return false;
        const first = rows[0];
        if (!first || typeof first !== 'object') return false;
        const lowerKeys = new Set(Object.keys(first).map(k => k.toLowerCase()));
        const hasDatetime = lowerKeys.has('datetime') || lowerKeys.has('date_time');
        const hasVolume =
            lowerKeys.has('liters') ||
            lowerKeys.has('gallons') ||
            lowerKeys.has('water_usage_l') ||
            lowerKeys.has('water_usage_gal');
        return hasDatetime && hasVolume;
    }

    static detectConfidence(rows, context = {}) {
        return this.detect(rows, context) ? 88 : 0;
    }

    /**
     * @param {Object} row
     * @param {Object} [context]
     * @returns {Object|null}
     */
    static mapRow(row, context = {}) {
        const rawDate = getFieldCI(row, 'datetime', 'date_time');
        if (!rawDate) return null;

        const date = extractDateKey(rawDate);
        if (!date) return null;

        const rawLoc = getFieldCI(row, 'location', 'address', 'service_address', 'site', 'site_name', 'device_location');
        let location = rawLoc !== undefined && rawLoc !== null ? String(rawLoc).trim().replace(/\s+/g, ' ') : '';
        if (!location && context && typeof context === 'object') {
            if ('_cachedPreambleLocation' in context) {
                location = context._cachedPreambleLocation || '';
            } else {
                const preamble = context.rows && Array.isArray(context.rows.preambleRows) ? context.rows.preambleRows : null;
                if (preamble) {
                    for (const pRow of preamble) {
                        if (Array.isArray(pRow) && pRow.length >= 2 &&
                            /^(?:service\s+address|address|location|property|site(?:\s+name)?)$/i.test(String(pRow[0] ?? '').trim())) {
                            const cand = pRow
                                .slice(1)
                                .map(c => String(c ?? '').trim())
                                .filter(Boolean)
                                .join(', ')
                                .replace(/\s+/g, ' ');
                            if (cand) {
                                location = cand;
                                break;
                            }
                        }
                    }
                }
                context._cachedPreambleLocation = location || null;
            }
        }

        const rawLiters = getFieldCI(row, 'liters', 'water_usage_l');
        const rawGallons = getFieldCI(row, 'gallons', 'water_usage_gal');

        let usageLiters = NaN;
        if (rawLiters !== undefined && rawLiters !== null && rawLiters !== '') {
            usageLiters = parseFloat(String(rawLiters).replace(/,/g, ''));
        } else if (rawGallons !== undefined && rawGallons !== null && rawGallons !== '') {
            const gallons = parseFloat(String(rawGallons).replace(/,/g, ''));
            if (!Number.isNaN(gallons)) {
                usageLiters = Math.round(gallons * GALLONS_TO_LITERS * 100) / 100;
            }
        }

        if (Number.isNaN(usageLiters)) return null;

        const data = {
            date,
            usage_liters: usageLiters
        };
        if (location) data.location = location;

        return {
            table: 'water_daily',
            data
        };
    }

    /**
     * Sums intraday rows (hourly or minute Flume exports) sharing the same calendar date.
     */
    static postProcess(itemsByTable) {
        const items = itemsByTable['water_daily'];
        if (!items || items.length < 2) return itemsByTable;

        const grouped = new Map();
        const counts = new Map();
        for (const item of items) {
            const key = `${item.date}|${item.location || ''}|${item.source || ''}`;
            const prev = grouped.get(key);
            if (!prev) {
                grouped.set(key, { ...item });
                counts.set(key, 1);
            } else {
                prev.usage_liters += item.usage_liters;
                counts.set(key, counts.get(key) + 1);
            }
        }

        for (const [key, item] of grouped.entries()) {
            if (counts.get(key) > 1) {
                item.usage_liters = Math.round(item.usage_liters * 100) / 100;
            }
        }

        itemsByTable['water_daily'] = Array.from(grouped.values());
        return itemsByTable;
    }

    static getTable() {
        return 'water_daily';
    }
}
