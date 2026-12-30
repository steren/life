import { BaseImporter } from '../base-importer.js';

function parseCents(value) {
    if (value === undefined || value === null || value === '') return null;
    const cleaned = value.toString().replace(/[$,\s]/g, '');
    if (!cleaned) return null;
    const parsed = parseFloat(cleaned);
    return Number.isNaN(parsed) ? null : Math.round(parsed * 100);
}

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

        const isoDate = new Date(dateStr).getTime();
        if (Number.isNaN(isoDate)) return null;

        const description = row['Description'];

        let amountCents = 0;
        if (row['Debit']) {
            const debit = parseCents(row['Debit']);
            if (debit === null) return null;
            amountCents = -debit;
        } else if (row['Credit']) {
            const credit = parseCents(row['Credit']);
            if (credit === null) return null;
            amountCents = credit;
        }

        const balanceCents = parseCents(row['Balance']);
        const accountNumber = row['Account Number'] ? row['Account Number'].toString().trim() || null : null;
        const checkId = row['Check'] ? row['Check'].toString().trim() || null : null;
        const status = row['Status'] ? row['Status'].toString().trim() || null : null;
        const category = row['Category'] ? row['Category'].toString().trim() || null : null;
        const currency = (row['Currency'] && row['Currency'].toString().trim()) || 'USD';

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
