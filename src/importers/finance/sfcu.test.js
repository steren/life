import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { SfcuImporter } from './sfcu.js';
import { CSVParser } from '../../utils/csv-parser.js';

test('SfcuImporter with Real Data', async (t) => {
    const samplePath = path.resolve(import.meta.dirname, '../../../data-samples/finance/sfcu/AccountHistory.csv');
    const content = fs.readFileSync(samplePath, 'utf-8');
    const rows = CSVParser.parse(content);

    await t.test('detects SFCU data from file content', () => {
        assert.ok(SfcuImporter.detect(rows));
    });

    await t.test('maps transaction rows to integer cents and preserves account/balance metadata', () => {
        // "******3444",12/1/2025,,"ACH Debit Property Mgmt - RENT",1800.00,,Posted,37583.29
        const debitRow = rows.find(r => r['Description'] === 'ACH Debit Property Mgmt - RENT' && r['Post Date'] === '12/1/2025');
        assert.ok(debitRow, 'Should find the debit row');

        const mappedDebit = SfcuImporter.mapRow(debitRow);
        assert.strictEqual(mappedDebit.data.amount_cents, -180000);
        assert.strictEqual(mappedDebit.data._balance_cents, 3758329);
        assert.strictEqual(mappedDebit.data.account, 'SFCU ******3444');
        assert.strictEqual(mappedDebit.data.status, 'Posted');
        assert.strictEqual(mappedDebit.data.currency, 'USD');
        assert.strictEqual(mappedDebit.data.description, 'ACH Debit Property Mgmt - RENT');

        // "******3444",12/1/2025,,"ACH Credit Tech Corp Inc - PAYROLL",,2500.00,Posted,39383.29
        const creditRow = rows.find(r => r['Description'] === 'ACH Credit Tech Corp Inc - PAYROLL' && r['Post Date'] === '12/1/2025');
        assert.ok(creditRow, 'Should find the credit row');

        const mappedCredit = SfcuImporter.mapRow(creditRow);
        assert.strictEqual(mappedCredit.data.amount_cents, 250000);
        assert.strictEqual(mappedCredit.data._balance_cents, 3938329);
    });

    await t.test('parses amounts with thousands separators and currency symbols into exact cents', () => {
        const debit = SfcuImporter.mapRow({
            'Post Date': '12/1/2025',
            'Description': 'Wire Transfer',
            'Debit': '1,234.56',
            'Credit': ''
        });
        assert.strictEqual(debit.data.amount_cents, -123456);

        const credit = SfcuImporter.mapRow({
            'Post Date': '12/1/2025',
            'Description': 'Payroll',
            'Debit': '',
            'Credit': '$2,500.00'
        });
        assert.strictEqual(credit.data.amount_cents, 250000);
    });

    await t.test('detects and maps standard bank CSV variants (Posting Date / Transaction Date + Amount + Balance)', () => {
        const bankRows = [{
            'Posting Date': '12/15/2025',
            'Description': 'Coffee Roasters',
            'Amount': '-6.75',
            'Balance': '1420.25',
            'Transaction ID': 'TX-991'
        }];
        assert.strictEqual(SfcuImporter.detect(bankRows), true);
        const mapped = SfcuImporter.mapRow(bankRows[0]);
        assert.strictEqual(mapped.data.amount_cents, -675);
        assert.strictEqual(mapped.data._balance_cents, 142025);
        assert.strictEqual(mapped.data.account, 'SFCU');
        assert.strictEqual(mapped.data.transaction_id, 'TX-991');
    });
});
