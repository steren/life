import { BaseImporter } from '../base-importer.js';
import { parseMinorUnits } from '../../utils/currency.js';
import { parseMappedTimestamp } from '../../utils/custom-csv-mapper.js';

const SLASH_DATE_PARTS_RE = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/;
const FOREIGN_SPEND_RE = /Foreign Spend Amount:\s*([0-9][0-9.,]*)\s+([A-Za-z][A-Za-z\s()]*?)(?:\s+Commission Amount:|\r|\n|$)/i;
const rowsDateOrderCache = new WeakMap();

function hasAmexSignatureHeaders(first) {
    if (!first || typeof first !== 'object') return false;
    return (
        'Card Member' in first ||
        'Cardmember' in first ||
        'Appears On Your Statement As' in first ||
        'Extended Details' in first ||
        ('Account #' in first && 'Reference' in first)
    );
}

function inferDateOrderForRows(rows) {
    if (!Array.isArray(rows)) return 'auto';
    const cached = rowsDateOrderCache.get(rows);
    if (cached) return cached;

    let sawDmy = false;
    let sawMdy = false;
    for (const r of rows) {
        const raw = r && r['Date'];
        if (!raw) continue;
        const m = SLASH_DATE_PARTS_RE.exec(String(raw).trim());
        if (!m) continue;
        const p1 = Number(m[1]);
        const p2 = Number(m[2]);
        if (p1 > 12 && p2 <= 12) sawDmy = true;
        else if (p2 > 12 && p1 <= 12) sawMdy = true;
    }

    const order = sawDmy && !sawMdy ? 'dmy' : (sawMdy && !sawDmy ? 'mdy' : 'auto');
    rowsDateOrderCache.set(rows, order);
    return order;
}

function inferCurrency(row) {
    const explicit = row['Currency'] ? String(row['Currency']).trim().toUpperCase() : '';
    if (explicit) return explicit;
    const amt = String(row['Amount'] ?? '');
    if (amt.includes('€')) return 'EUR';
    if (amt.includes('£')) return 'GBP';
    if (amt.includes('¥')) return 'JPY';
    return 'USD';
}

function extractForeignSpendNote(row) {
    if (row['Foreign Spend Amount']) {
        const val = String(row['Foreign Spend Amount']).trim().replace(/\s+/g, ' ');
        if (val) return `Foreign spend: ${val}`;
    }
    const ext = row['Extended Details'];
    if (!ext) return null;
    const match = FOREIGN_SPEND_RE.exec(String(ext));
    if (!match) return null;
    const amount = match[1].trim();
    const currencyLabel = match[2].trim().replace(/\s+/g, ' ');
    return amount && currencyLabel ? `Foreign spend: ${amount} ${currencyLabel}` : null;
}

export class AmexImporter extends BaseImporter {
    static get source() {
        return 'amex';
    }

    static getTable() {
        return 'transactions';
    }

    static detect(rows, context = {}) {
        if (context?.isJson || context?.isIcs) return false;
        if (!rows || !Array.isArray(rows) || rows.length === 0) return false;
        const first = rows[0];
        if (!first || typeof first !== 'object') return false;

        if (!('Date' in first) || !('Description' in first) || !('Amount' in first)) {
            return false;
        }
        if ('Post Date' in first || 'Posting Date' in first || 'Transaction Date' in first || 'Debit' in first || 'Credit' in first) {
            return false;
        }

        if (hasAmexSignatureHeaders(first)) {
            return true;
        }

        const filename = String(context?.filename || '');
        if (/\bamex\b|american[\s_-]*express/i.test(filename)) {
            return true;
        }

        return 'Reference' in first && !('Balance' in first);
    }

    static detectConfidence(rows, context = {}) {
        if (!this.detect(rows, context)) return 0;
        return hasAmexSignatureHeaders(rows[0]) ? 96 : 86;
    }

    static mapRow(row, context = {}) {
        if (!row || typeof row !== 'object') return null;

        const dateStr = row['Date'];
        if (!dateStr) return null;

        const dateOrder = context?.rows ? inferDateOrderForRows(context.rows) : 'auto';
        const timestamp = parseMappedTimestamp(dateStr, { dateOrder });
        if (Number.isNaN(timestamp)) return null;

        const rawDesc = row['Description'] || row['Appears On Your Statement As'] || '';
        const description = String(rawDesc).trim().replace(/[ \t]{2,}/g, ' ');
        if (!description) return null;

        const currency = inferCurrency(row);
        const parsedCents = parseMinorUnits(row['Amount'], currency);
        if (parsedCents === null) return null;

        // Amex statements record charges as positive and payments/refunds as negative.
        const amountCents = parsedCents === 0 ? 0 : -parsedCents;

        const rawAcct = row['Account #'] ?? row['Account Number'] ?? row['Card Number'] ?? '';
        const accountNumber = String(rawAcct).trim() || null;

        const rawRef = row['Reference'] ?? row['Transaction ID'] ?? '';
        const transactionId = String(rawRef).trim().replace(/^'+|'+$/g, '') || null;

        const category = row['Category'] ? String(row['Category']).trim() || null : null;

        const noteParts = [];
        const explicitMemo = row['Memo'] ?? row['Note'];
        if (explicitMemo && String(explicitMemo).trim()) {
            noteParts.push(String(explicitMemo).trim());
        }
        const foreignNote = extractForeignSpendNote(row);
        if (foreignNote) {
            noteParts.push(foreignNote);
        }

        const data = {
            timestamp,
            account_name: 'American Express',
            account_number: accountNumber,
            account_type: 'credit',
            description,
            amount_cents: amountCents,
            currency,
            category,
            status: null,
            transaction_id: transactionId,
            balance_cents: null
        };
        if (noteParts.length > 0) {
            data.note = noteParts.join(' · ');
        }

        return {
            table: 'transactions',
            data
        };
    }
}
