import { BaseImporter } from '../base-importer.js';
import { parseFlexibleTimestamp } from '../../utils/date-parser.js';
import { parseMinorUnits } from '../../utils/currency.js';

export class SfcuImporter extends BaseImporter {
    static get source() {
        return 'sfcu';
    }

    static detect(rows) {
        if (!rows || !Array.isArray(rows) || rows.length === 0) return false;
        const first = rows[0];
        if (!first || typeof first !== 'object') return false;
        const keys = Object.keys(first);
        if (keys.includes('Account Number') && keys.includes('Post Date') && keys.includes('Description')) {
            return true;
        }
        const hasBankDate = 'Post Date' in first || 'Posting Date' in first || 'Transaction Date' in first;
        const hasAmount = 'Debit' in first || 'Credit' in first || ('Amount' in first && ('Balance' in first || 'Account Number' in first || 'Status' in first));
        return hasBankDate && 'Description' in first && hasAmount;
    }

    static detectConfidence(rows, context = {}) {
        if (!this.detect(rows, context)) return 0;
        const first = rows[0];
        return ('Account Number' in first && 'Post Date' in first) ? 92 : 80;
    }

    static mapRow(row) {
        const dateStr = row['Post Date'] ?? row['Posting Date'] ?? row['Transaction Date'];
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
        const txRef = row['Transaction ID'] || row['Reference'] || row['Check'];
        const transactionId = txRef ? txRef.toString().trim() || null : null;
        const status = row['Status'] ? row['Status'].toString().trim() || null : null;
        const category = row['Category'] ? row['Category'].toString().trim() || null : null;
        const memo = row['Memo'] || row['Note'];
        const note = memo ? memo.toString().trim() || undefined : undefined;

        const account = accountNumber
            ? `SFCU ${accountNumber}`
            : (currency === 'USD' ? 'SFCU' : `SFCU (${currency})`);

        const data = {
            timestamp: isoDate,
            account,
            description,
            amount_cents: amountCents,
            currency,
            category,
            status,
            transaction_id: transactionId
        };
        if (balanceCents !== null) data._balance_cents = balanceCents;
        if (note) data.note = note;

        return {
            table: 'transactions',
            data
        };
    }

    static getTable() {
        return 'transactions';
    }
}
