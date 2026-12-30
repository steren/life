import { BaseImporter } from '../base-importer.js';
import { parseFlexibleTimestamp } from '../../utils/date-parser.js';
import { parseMinorUnits } from '../../utils/currency.js';

export class SfcuImporter extends BaseImporter {
    static get source() {
        return 'sfcu';
    }

    static detect(rows) {
        if (!rows || !Array.isArray(rows) || rows.length === 0) return false;
        const keys = Object.keys(rows[0]);
        return keys.includes('Account Number') && keys.includes('Post Date') && keys.includes('Description');
    }

    static mapRow(row) {
        const dateStr = row['Post Date'];
        if (!dateStr) return null;

        const isoDate = parseFlexibleTimestamp(dateStr);
        if (Number.isNaN(isoDate)) return null;

        const description = row['Description'];
        const currency = ((row['Currency'] && row['Currency'].toString().trim()) || 'USD').toUpperCase();

        let amountCents = 0;
        if (row['Debit']) {
            const debit = parseMinorUnits(row['Debit'], currency);
            if (debit === null) return null;
            amountCents = -Math.abs(debit);
        } else if (row['Credit']) {
            const credit = parseMinorUnits(row['Credit'], currency);
            if (credit === null) return null;
            amountCents = credit;
        } else if (row['Amount']) {
            const amt = parseMinorUnits(row['Amount'], currency);
            if (amt === null) return null;
            amountCents = amt;
        }

        const balanceCents = parseMinorUnits(row['Balance'], currency);
        const accountNumber = row['Account Number'] ? row['Account Number'].toString().trim() || null : null;
        const checkId = row['Check'] ? row['Check'].toString().trim() || null : null;
        const status = row['Status'] ? row['Status'].toString().trim() || null : null;
        const category = row['Category'] ? row['Category'].toString().trim() || null : null;

        return {
            table: 'transactions',
            data: {
                timestamp: isoDate,
                account_number: accountNumber,
                description,
                amount_cents: amountCents,
                currency,
                category,
                status,
                transaction_id: checkId,
                balance_cents: balanceCents
            }
        };
    }

    static getTable() {
        return 'transactions';
    }
}
