import { test, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SgImporter, normalizeSgAccountNumber } from './sg.js';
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

test('SgImporter (Société Générale)', async (t) => {
    const samplePath = path.resolve(import.meta.dirname, '../../../data-samples/finance/sg/releve.csv');
    const content = fs.readFileSync(samplePath, 'utf-8');
    const rows = CSVParser.parse(content, { delimiter: ';' });

    await t.test('normalizes 11-digit, 16-digit Guichet+Compte, 21/23-digit RIB, and 27-char French IBAN account numbers', () => {
        assert.strictEqual(normalizeSgAccountNumber('00050987654'), '00050987654');
        assert.strictEqual(normalizeSgAccountNumber('="0123400050987654"'), '00050987654');
        assert.strictEqual(normalizeSgAccountNumber('300030123400050987654'), '00050987654');
        assert.strictEqual(normalizeSgAccountNumber('30003012340005098765489'), '00050987654');
        assert.strictEqual(normalizeSgAccountNumber('FR76 3000 3012 3400 0509 8765 489'), '00050987654');
    });

    await t.test('skips and captures the 6-field SG preamble and detects Société Générale headers', () => {
        assert.strictEqual(rows.length, 8);
        assert.ok(Array.isArray(rows.preambleRows) && rows.preambleRows.length === 1);
        assert.strictEqual(SgImporter.detect(rows), true);
        assert.strictEqual(SgImporter.detectConfidence(rows), 96);
    });

    await t.test('maps French DD/MM/YYYY dates, decimal-comma EUR amounts, untruncated Détail descriptions, and operation categories', () => {
        const feeMapped = SgImporter.mapRow(rows[0], { rows });
        assert.strictEqual(feeMapped.data.amount_cents, -860);
        assert.strictEqual(feeMapped.data.currency, 'EUR');
        assert.strictEqual(feeMapped.data.account_number, '00050987654');
        assert.strictEqual(feeMapped.data.account_name, 'Société Générale');
        assert.strictEqual(feeMapped.data.description, 'COTISATION MENSUELLE SOBRIO');
        assert.strictEqual(feeMapped.data.category, 'Bank Fee');

        const cardMapped = SgImporter.mapRow(rows[1], { rows });
        assert.strictEqual(cardMapped.data.amount_cents, -1420);
        assert.strictEqual(cardMapped.data.description, 'CARTE X4410 14/11 BOULANGERIE SAINT GERMAIN PARIS');
        assert.strictEqual(cardMapped.data.category, 'Card');

        const wireMapped = SgImporter.mapRow(rows[2], { rows });
        assert.strictEqual(wireMapped.data.amount_cents, 265000);
        assert.strictEqual(wireMapped.data.category, 'Transfer');

        const sepaMapped = SgImporter.mapRow(rows[4], { rows });
        assert.strictEqual(sepaMapped.data.amount_cents, -6890);
        assert.strictEqual(sepaMapped.data.category, 'Direct Debit');

        // Uses "Détail de l'écriture" directly as description even when it doesn't start with "Libellé",
        // and detects Google Sheets SG CSV exports using "Date" + "Détail de l'écriture"
        const sheetRows = CSVParser.parse([
            "Date,Libellé,Détail de l'écriture,Montant de l'opération,Devise",
            '2025-10-14,VIREMENT RECU,EMPLOYEUR PAIE OCTOBRE,2800.00,EUR'
        ].join('\n'));
        assert.strictEqual(SgImporter.detect(sheetRows), true);
        const sheetMapped = SgImporter.mapRow(sheetRows[0], { rows: sheetRows });
        assert.strictEqual(sheetMapped.data.description, 'EMPLOYEUR PAIE OCTOBRE');
    });

    await t.test('merges overlapping SG exports across 16-digit and 11-digit account formats with exact EUR running balances', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'life-sg-'));
        tempDirs.push(dir);
        await dbService.connectNode(path.join(dir, 'sg.sqlite'));

        // Export 1 (July): 16-digit `="Guichet+Compte"`, comma balance, trailing padding spaces on Détail
        const julyExport = [
            '="0123400050987654";01/07/2025;25/07/2025;2;22/07/2025;1000,00 EUR',
            '',
            "Date de l'opération;Libellé;Détail de l'écriture;Montant de l'opération;Devise",
            '22/07/2025;CARTE X4410 21/07 ;CARTE X4410 21/07 INTERMARCHE PARIS   ;-50,00;EUR',
            '10/07/2025;VIR RECU;VIR RECU SALAIRE JUILLET   ;2000,00;EUR'
        ].join('\n');

        // Export 2 (October): 11-digit `Compte`, dot balance (1000.00 - 20.00 = 980.00), trimmed spaces, balance date 16/10 > newest tx 12/10
        const octExport = [
            '00050987654;01/07/2025;17/10/2025;3;16/10/2025;980.00 EUR',
            '',
            "Date de l'opération;Libellé;Détail de l'écriture;Montant de l'opération;Devise",
            '12/10/2025;COTISATION MENSUEL;COTISATION MENSUELLE SOBRIO;-20,00;EUR',
            '22/07/2025;CARTE X4410 21/07 ;CARTE X4410 21/07 INTERMARCHE PARIS;-50,00;EUR',
            '10/07/2025;VIR RECU;VIR RECU SALAIRE JUILLET;2000,00;EUR'
        ].join('\n');

        const r1 = await DataImporter.import('2025-07-26 sg.csv', julyExport);
        assert.strictEqual(r1.importerName, 'SgImporter');
        assert.strictEqual(r1.success, 2);
        assert.strictEqual(r1.errors, 0);

        const r2 = await DataImporter.import('2025-10-15 sg.csv', octExport);
        assert.strictEqual(r2.importerName, 'SgImporter');
        assert.strictEqual(r2.success, 3);
        assert.strictEqual(r2.errors, 0);

        const accounts = dbService.query('SELECT * FROM accounts');
        assert.strictEqual(accounts.length, 1);
        assert.strictEqual(accounts[0].name, 'Société Générale');
        assert.strictEqual(accounts[0].account_number, '00050987654');
        assert.strictEqual(accounts[0].currency, 'EUR');
        assert.strictEqual(accounts[0].balance_cents, 98000);

        const txs = dbService.query('SELECT * FROM transactions ORDER BY timestamp DESC');
        assert.strictEqual(txs.length, 3);
        assert.strictEqual(txs[0].balance_cents, 98000);  // after -20.00 on 12/10
        assert.strictEqual(txs[1].balance_cents, 100000); // after -50.00 on 22/07
        assert.strictEqual(txs[2].balance_cents, 105000); // after +2000.00 on 10/07

        // Closing snapshot as-of 16/10/2025 was also recorded
        const snaps = dbService.query('SELECT * FROM account_balances ORDER BY timestamp DESC');
        assert.strictEqual(snaps.length, 4);
        assert.strictEqual(snaps[0].balance_cents, 98000);
    });
});
