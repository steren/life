import { test, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AmexImporter } from './amex.js';
import { SfcuImporter } from './sfcu.js';
import { CSVParser } from '../../utils/csv-parser.js';
import { dbService } from '../../db.js';
import { DataImporter } from '../../services/data-importer.js';

const tempDirs = [];
after(() => {
    dbService.close();
    for (const d of tempDirs) {
        fs.rmSync(d, { recursive: true, force: true });
    }
});

test('AmexImporter', async (t) => {
    const samplePath = path.resolve(import.meta.dirname, '../../../data-samples/finance/amex/activity.csv');
    const content = fs.readFileSync(samplePath, 'utf-8');
    const rows = CSVParser.parse(content);

    await t.test('detects expanded 13-column and compact Amex CSV exports while rejecting generic bank CSVs', () => {
        assert.strictEqual(AmexImporter.detect(rows), true);
        assert.strictEqual(AmexImporter.detectConfidence(rows), 96);

        // Compact 5-column US Amex export ("Include all additional transaction details" unchecked)
        const compact5 = [{
            Date: '12/18/2025',
            Description: 'SUNRISE BAKERY',
            'Card Member': 'ALEX RIVERA',
            'Account #': '-21004',
            Amount: '18.45'
        }];
        assert.strictEqual(AmexImporter.detect(compact5), true);
        assert.strictEqual(AmexImporter.detectConfidence(compact5), 96);

        // Compact 3-column Amex export with Amex filename
        const compact3 = [{ Date: '12/18/2025', Description: 'SUNRISE BAKERY', Amount: '18.45' }];
        assert.strictEqual(AmexImporter.detect(compact3, { filename: '2025-12 amex.csv' }), true);
        assert.strictEqual(AmexImporter.detect(compact3, { filename: 'expenses.csv' }), false);

        // SFCU / bank CSV with Post Date + Debit/Credit is not detected as Amex
        const sfcuRow = [{
            'Account Number': '******3444',
            'Post Date': '12/01/2025',
            Description: 'ACH Debit',
            Debit: '100.00',
            Credit: '',
            Balance: '900.00'
        }];
        assert.strictEqual(AmexImporter.detect(sfcuRow), false);
        assert.strictEqual(SfcuImporter.detect(rows), false);
    });

    await t.test('inverts charge/payment signs, cleans fixed-width descriptions and Reference quotes, and extracts foreign spend', () => {
        // Charge row: positive 18.45 -> -1845 cents
        const chargeRow = rows.find(r => r['Reference'] === "'320253520100001011'");
        assert.ok(chargeRow);
        const mappedCharge = AmexImporter.mapRow(chargeRow, { rows });
        assert.strictEqual(mappedCharge.data.amount_cents, -1845);
        assert.strictEqual(mappedCharge.data.description, 'SUNRISE BAKERY SAN FRANCISCO CA');
        assert.strictEqual(mappedCharge.data.account_number, '-21004');
        assert.strictEqual(mappedCharge.data.account_name, 'American Express');
        assert.strictEqual(mappedCharge.data.account_type, 'credit');
        assert.strictEqual(mappedCharge.data.transaction_id, '320253520100001011');
        assert.strictEqual(mappedCharge.data.category, 'Restaurant-Bar & Café');
        assert.strictEqual(mappedCharge.data.note, undefined);

        // Payment row: negative -642.80 -> +64280 cents
        const paymentRow = rows.find(r => r['Reference'] === "'320253320100001009'");
        const mappedPayment = AmexImporter.mapRow(paymentRow, { rows });
        assert.strictEqual(mappedPayment.data.amount_cents, 64280);
        assert.strictEqual(mappedPayment.data.category, null);

        // Foreign currency row: extracts Foreign Spend Amount into note
        const foreignRow = rows.find(r => r['Reference'] === "'320252820100001007'");
        const mappedForeign = AmexImporter.mapRow(foreignRow, { rows });
        assert.strictEqual(mappedForeign.data.amount_cents, -6850);
        assert.strictEqual(mappedForeign.data.note, 'Foreign spend: 62.00 EURO');
    });

    await t.test('auto-detects international DD/MM/YYYY Amex exports across the file', () => {
        const ukRows = [
            { Date: '18/10/2025', Description: 'TRANSPORT FOR LONDON', 'Card Member': 'A RIVERA', Amount: '£8.50', Reference: "'9001'" },
            { Date: '05/10/2025', Description: 'BOROUGH MARKET', 'Card Member': 'A RIVERA', Amount: '£24.10', Reference: "'9002'" }
        ];
        const m1 = AmexImporter.mapRow(ukRows[0], { rows: ukRows });
        const m2 = AmexImporter.mapRow(ukRows[1], { rows: ukRows });
        assert.strictEqual(m1.data.currency, 'GBP');
        assert.strictEqual(m1.data.amount_cents, -850);

        const d2 = new Date(m2.data.timestamp);
        assert.strictEqual(d2.getFullYear(), 2025);
        assert.strictEqual(d2.getMonth(), 9); // October (not May)
        assert.strictEqual(d2.getDate(), 5);
    });

    await t.test('imports into SQLite creating credit accounts per card suffix and deduplicating on re-import', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'life-amex-'));
        tempDirs.push(dir);
        await dbService.connectNode(path.join(dir, 'amex.sqlite'));

        const res1 = await DataImporter.import('activity.csv', content);
        assert.strictEqual(res1.importerName, 'AmexImporter');
        assert.strictEqual(res1.success, 11);
        assert.strictEqual(res1.errors, 0);

        // Re-importing the exact same statement updates in place without duplicating rows
        const res2 = await DataImporter.import('activity.csv', content);
        assert.strictEqual(res2.success, 11);
        assert.strictEqual(dbService.query('SELECT COUNT(*) AS c FROM transactions')[0].c, 11);

        const accounts = dbService.query('SELECT * FROM accounts ORDER BY account_number ASC');
        assert.strictEqual(accounts.length, 2);
        assert.strictEqual(accounts[0].name, 'American Express');
        assert.strictEqual(accounts[0].account_number, '-21004');
        assert.strictEqual(accounts[0].type, 'credit');
        assert.strictEqual(accounts[1].account_number, '-21012');
        assert.strictEqual(accounts[1].type, 'credit');
    });
});
