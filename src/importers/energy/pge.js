import { BaseImporter } from '../base-importer.js';
import { extractDateKey } from '../../utils/day-range.js';
import { parseFlexibleTimestamp } from '../../utils/date-parser.js';

function getField(row, ...candidates) {
    for (const key of candidates) {
        if (key in row) return row[key];
    }
    const lowerMap = new Map(Object.keys(row).map(k => [k.toLowerCase(), row[k]]));
    for (const key of candidates) {
        const found = lowerMap.get(key.toLowerCase());
        if (found !== undefined) return found;
    }
    return undefined;
}

function round4(n) {
    return Math.round(n * 10000) / 10000;
}

function normalizeLocationText(raw) {
    if (raw === undefined || raw === null) return null;
    const cleaned = String(raw).trim().replace(/\s+/g, ' ');
    return cleaned || null;
}

function extractPreambleLocation(context) {
    if (!context || typeof context !== 'object') return null;
    if ('_cachedPreambleLocation' in context) return context._cachedPreambleLocation;

    let found = null;
    const preamble = context.rows && Array.isArray(context.rows.preambleRows)
        ? context.rows.preambleRows
        : null;
    if (preamble) {
        for (const pRow of preamble) {
            if (!Array.isArray(pRow) || pRow.length < 2) continue;
            const label = String(pRow[0] ?? '').trim();
            if (/^(?:service\s+address|address|location|property|site(?:\s+name)?)$/i.test(label)) {
                const candidate = normalizeLocationText(pRow.slice(1).filter(c => String(c ?? '').trim() !== '').join(', '));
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

export class PgeImporter extends BaseImporter {
    static get source() {
        return 'pge';
    }

    static detect(rows) {
        if (!rows || !Array.isArray(rows) || rows.length === 0) return false;
        const first = rows[0];
        if (!first || typeof first !== 'object') return false;
        const upperKeys = new Set(Object.keys(first).map(k => k.toUpperCase()));
        if (!upperKeys.has('TYPE') || !upperKeys.has('DATE')) return false;
        return (
            upperKeys.has('START TIME') ||
            upperKeys.has('IMPORT (KWH)') ||
            upperKeys.has('EXPORT (KWH)') ||
            upperKeys.has('USAGE (KWH)') ||
            upperKeys.has('USAGE (THERMS)') ||
            upperKeys.has('USAGE')
        );
    }

    static detectConfidence(rows, context = {}) {
        return this.detect(rows, context) ? 90 : 0;
    }

    static mapRow(row, context = {}) {
        const rawType = getField(row, 'TYPE', 'Type');
        const type = typeof rawType === 'string' ? rawType.trim() : '';
        const rawNote = getField(row, 'NOTES', 'Notes');
        const note = typeof rawNote === 'string' && rawNote.trim() !== '' ? rawNote.trim() : undefined;
        const rowLoc = normalizeLocationText(
            getField(row, 'LOCATION', 'Location', 'SERVICE ADDRESS', 'Service Address', 'ADDRESS', 'Address', 'SITE', 'Site')
        );
        const location = rowLoc || extractPreambleLocation(context);

        if (/^electric usage$/i.test(type)) {
            const dateStr = getField(row, 'DATE', 'Date');
            const timeStr = getField(row, 'START TIME', 'Start Time');
            if (!dateStr || !timeStr) return null;

            const isoTime = parseFlexibleTimestamp(`${dateStr} ${timeStr}`);
            if (Number.isNaN(isoTime)) return null;
            const costStr = String(getField(row, 'COST', 'Cost') || '').replace(/[$,]/g, '');

            let importKwh = 0;
            let exportKwh = 0;
            const importRaw = getField(row, 'IMPORT (kWh)');
            const exportRaw = getField(row, 'EXPORT (kWh)');
            if (importRaw !== undefined || exportRaw !== undefined) {
                importKwh = parseFloat(importRaw) || 0;
                exportKwh = parseFloat(exportRaw) || 0;
            } else {
                const usageRaw = getField(row, 'USAGE (kWh)', 'USAGE', 'Usage');
                if (usageRaw !== undefined) {
                    const net = parseFloat(usageRaw) || 0;
                    if (net >= 0) importKwh = net;
                    else exportKwh = Math.abs(net);
                }
            }

            const data = {
                timestamp: isoTime,
                grid_import_kwh: importKwh,
                grid_export_kwh: exportKwh,
                cost_usd: parseFloat(costStr) || 0
            };
            if (location) data.location = location;
            if (note) data.note = note;

            return {
                table: 'electricity_hourly',
                data
            };
        } else if (/^natural gas usage$/i.test(type)) {
            const dateStr = getField(row, 'DATE', 'Date');
            if (!dateStr) return null;

            const date = extractDateKey(dateStr);
            if (!date) return null;

            const usageRaw = getField(row, 'USAGE (therms)', 'Usage', 'USAGE');
            const usage = parseFloat(usageRaw) || 0;
            const costStr = String(getField(row, 'COST', 'Cost') || '').replace(/[$,]/g, '');
            const data = {
                date,
                usage_therms: usage,
                cost_usd: parseFloat(costStr) || 0
            };
            if (location) data.location = location;
            if (note) data.note = note;

            return {
                table: 'gas_daily',
                data
            };
        }
        return null;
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

        // Aggregate sub-hourly (e.g. 15-minute PG&E Green Button) rows into hourly buckets
        if (medianGap < 3600 * 1000) {
            const buckets = new Map();
            for (const item of sorted) {
                const hourTs = Math.floor(item.timestamp / 3600000) * 3600000;
                const bucketKey = `${hourTs}|${item.location || ''}`;
                let acc = buckets.get(bucketKey);
                if (!acc) {
                    acc = {
                        timestamp: hourTs,
                        grid_import_kwh: 0,
                        grid_export_kwh: 0,
                        cost_usd: 0
                    };
                    if (item.location) acc.location = item.location;
                    if (item.source) acc.source = item.source;
                    buckets.set(bucketKey, acc);
                }
                acc.grid_import_kwh = round4(acc.grid_import_kwh + (item.grid_import_kwh || 0));
                acc.grid_export_kwh = round4(acc.grid_export_kwh + (item.grid_export_kwh || 0));
                acc.cost_usd = round4(acc.cost_usd + (item.cost_usd || 0));
                if (item.note && !acc.note) {
                    acc.note = item.note;
                }
            }
            itemsByTable['electricity_hourly'] = Array.from(buckets.values());
        }

        return itemsByTable;
    }

    static getTable() {
        return null; // Dynamic
    }
}
