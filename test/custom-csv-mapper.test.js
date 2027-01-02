import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { dbService } from '../src/db.js';
import { DataImporter } from '../src/services/data-importer.js';
import { rollbackImportBatch } from '../src/services/data-repository.js';
import { CSVParser } from '../src/utils/csv-parser.js';
import {
    analyzeCustomCsv,
    buildTableMappingConfigForCsv,
    CUSTOM_CSV_TABLES,
    mapCustomCsvRows,
    slugifySourceName,
    suggestColumnMapping,
    validateCustomCsvMapping
} from '../src/utils/custom-csv-mapper.js';

const tempDirs = [];
function makeTempDbPath(name = 'mapper') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'life-mapper-'));
    tempDirs.push(dir);
    return path.join(dir, `${name}.sqlite`);
}

after(() => {
    dbService.close();
    for (const dir of tempDirs) {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

describe('Custom CSV Delimiter Detection, Type Analysis & Column Mapping', () => {
    it('detects comma, semicolon (with decimal commas), and tab delimiters accurately', () => {
        const semiCsv = 'Date;Libellé;Montant (EUR)\n18/10/2025;BOULANGERIE;-12,50\n19/10/2025;SALAIRE;2450,00';
        assert.strictEqual(CSVParser.detectDelimiter(semiCsv), ';');

        const tabTsv = 'Date\tSolar (kWh)\tHome (kWh)\n2025-06-01\t28.4\t19.1\n2025-06-02\t31.0\t20.5';
        assert.strictEqual(CSVParser.detectDelimiter(tabTsv), '\t');

        const commaWithQuotedSemi = 'Date,Spot,Notes\n2025-08-18,Blue Corner,"Sharks; turtles; rays"';
        assert.strictEqual(CSVParser.detectDelimiter(commaWithQuotedSemi), ',');

        const parsed = CSVParser.parseForMapping('Val,Val,\n1,2,3');
        assert.deepStrictEqual(parsed.headers, ['Val', 'Val (2)', 'Column 3']);
    });

    it('auto-detects a custom dive log CSV (EU dates, imperial units, extra columns) and imports into dives', async () => {
        const dbPath = makeTempDbPath('dives');
        await dbService.connectNode(dbPath);

        const customDiveCsv = [
            'Dive #,Date,Heure,Site,Ville,Pays,Max Depth (ft),Bottom Time,Water Temp (F),Buddy,Tank Bar,Remarks',
            '101,18/08/2025,09:30,Blue Corner,Koror,Palau,100,48,82.4,"Alice, Bob",205,Reef sharks on incoming current',
            '102,19/08/2025,14:15,Breakwater,Monterey,USA,75,52,84.2,Alice,200,Kelp forest'
        ].join('\n');

        const analysis = analyzeCustomCsv(customDiveCsv, { filename: 'my-personal-dives.csv' });
        assert.strictEqual(analysis.bestTable, 'dives');
        assert.strictEqual(analysis.isAutoConfident, true);
        assert.strictEqual(analysis.detectedDateOrder, 'dmy');
        assert.strictEqual(analysis.suggestedSource, 'my_personal_dives_csv');
        assert.strictEqual(
            slugifySourceName('Comptes Société Générale - Societe Generale - Compte Courant.csv'),
            'comptes_societe_generale_societe_generale_compte_courant_csv'
        );
        assert.strictEqual(slugifySourceName('2025-10 sg.csv'), '2025_10_sg_csv');
        assert.strictEqual(slugifySourceName('hilo-solar.csv.gz'), 'hilo_solar_csv');
        assert.strictEqual(slugifySourceName('-'), 'custom_csv');
        assert.strictEqual(slugifySourceName(''), 'custom_csv');

        const map = analysis.suggestedColumnMap;
        assert.strictEqual(map['Date'], 'timestamp');
        assert.strictEqual(map['Heure'], '_time_of_day');
        assert.strictEqual(map['Dive #'], 'dive_number');
        assert.strictEqual(map['Site'], 'spot');
        assert.strictEqual(map['Max Depth (ft)'], '_max_depth_feet');
        assert.strictEqual(map['Water Temp (F)'], '_bottom_temp_f');
        assert.strictEqual(map['Tank Bar'], '');

        const config = {
            table: analysis.bestTable,
            delimiter: 'auto',
            dateOrder: 'auto',
            source: 'personal_divelog',
            columnMap: map
        };
        assert.strictEqual(validateCustomCsvMapping(config).valid, true);

        const importRes = await DataImporter.import('my-personal-dives.csv', customDiveCsv, {
            customMapping: config
        });
        assert.strictEqual(importRes.success, 2);
        assert.strictEqual(importRes.errors, 0);

        const rows = dbService.query('SELECT * FROM dives ORDER BY dive_number ASC');
        assert.strictEqual(rows.length, 2);
        assert.strictEqual(rows[0].dive_number, 101);
        assert.strictEqual(rows[0].spot, 'Blue Corner');
        assert.strictEqual(rows[0].max_depth_meters, 30.48); // 100 ft -> 30.48 m
        assert.strictEqual(rows[0].bottom_temp_c, 28); // 82.4 °F -> 28 °C
        assert.strictEqual(rows[0].source, 'personal_divelog');
        assert.strictEqual(rows[0].note, 'Reef sharks on incoming current');
        assert.deepStrictEqual(JSON.parse(rows[0].divers), ['Alice', 'Bob']);
        assert.strictEqual('extra_json' in rows[0], false);
        assert.strictEqual(rows[0].lat, null);
        assert.strictEqual(rows[0].lng, null);
        assert.strictEqual(rows[1].lat, null);
        assert.strictEqual(rows[1].lng, null);

        const d0 = new Date(rows[0].timestamp);
        assert.strictEqual(d0.getFullYear(), 2025);
        assert.strictEqual(d0.getMonth(), 7); // August
        assert.strictEqual(d0.getDate(), 18);
        assert.strictEqual(d0.getHours(), 9);
        assert.strictEqual(d0.getMinutes(), 30);

        // Batch provenance & rollback work identically to built-in importers
        const rolled = rollbackImportBatch(importRes.batchId);
        assert.strictEqual(rolled.deletedRows, 2);
        assert.strictEqual(dbService.query('SELECT COUNT(*) AS c FROM dives')[0].c, 0);
    });

    it('auto-detects custom sub-hourly energy & water spreadsheets, converts units, and buckets cleanly', async () => {
        const dbPath = makeTempDbPath('energy');
        await dbService.connectNode(dbPath);

        const customEnergyCsv = [
            'Date,Start Time,Solar (Wh),Net Grid (kWh),Home (kWh),Cost ($)',
            '2025-06-15,12:00,1200,-0.80,0.40,0.00',
            '2025-06-15,12:30,1300,-0.90,0.40,0.00',
            '2025-06-15,19:00,0,1.75,1.75,0.62'
        ].join('\n');

        const energyAnalysis = analyzeCustomCsv(customEnergyCsv, { filename: 'hilo-solar.csv' });
        assert.strictEqual(energyAnalysis.bestTable, 'electricity_hourly');
        assert.strictEqual(energyAnalysis.isAutoConfident, true);
        assert.strictEqual(energyAnalysis.suggestedColumnMap['Solar (Wh)'], '_solar_wh');
        assert.strictEqual(energyAnalysis.suggestedColumnMap['Net Grid (kWh)'], '_net_grid_kwh');

        const eRes = await DataImporter.import('hilo-solar.csv', customEnergyCsv, {
            customMapping: {
                table: energyAnalysis.bestTable,
                source: 'hilo_solar',
                columnMap: energyAnalysis.suggestedColumnMap
            }
        });
        assert.strictEqual(eRes.success, 2); // 12:00 and 12:30 bucketed into 12:00 hour + 19:00 hour

        const eRows = dbService.query('SELECT * FROM electricity_hourly ORDER BY timestamp ASC');
        assert.strictEqual(eRows.length, 2);
        assert.strictEqual(eRows[0].solar_kwh, 2.5); // (1200 + 1300) Wh -> 2.5 kWh
        assert.strictEqual(eRows[0].grid_export_kwh, 1.7); // (-0.80 + -0.90) -> 1.7 kWh export
        assert.strictEqual(eRows[0].grid_import_kwh, 0);
        assert.strictEqual(eRows[1].grid_import_kwh, 1.75);
        assert.strictEqual(eRows[1].cost_usd, 0.62);

        // Intraday US gallon water spreadsheet sums per calendar day into Liters
        const waterCsv = 'Date,Gallons\n2025-06-15 08:00,50\n2025-06-15 20:00,50';
        const wAnalysis = analyzeCustomCsv(waterCsv, { filename: 'hilo-water.csv' });
        assert.strictEqual(wAnalysis.bestTable, 'water_daily');
        assert.strictEqual(wAnalysis.suggestedColumnMap['Gallons'], '_usage_gallons');

        const wRes = await DataImporter.import('hilo-water.csv', waterCsv, {
            customMapping: {
                table: 'water_daily',
                source: 'hilo_water',
                columnMap: wAnalysis.suggestedColumnMap
            }
        });
        assert.strictEqual(wRes.success, 1);
        const wRow = dbService.query('SELECT * FROM water_daily')[0];
        assert.strictEqual(wRow.date, '2025-06-15');
        assert.ok(Math.abs(wRow.usage_liters - 378.54) < 0.05);
    });

    it('supports European semicolon EUR bank CSVs, inverted credit-card amounts, and manual type switching', async () => {
        const dbPath = makeTempDbPath('finance');
        await dbService.connectNode(dbPath);

        const sgCsv = [
            'Date;Libellé;Montant (EUR);Catégorie',
            '21/10/2025;CARREFOUR MARKET;-48,35;Alimentation',
            '25/10/2025;VIREMENT SALAIRE;3200,00;Revenus'
        ].join('\n');

        const sgAnalysis = analyzeCustomCsv(sgCsv, { filename: '2025-10 sg.csv' });
        assert.strictEqual(sgAnalysis.bestTable, 'transactions');
        assert.strictEqual(sgAnalysis.detectedCurrency, 'EUR');
        assert.strictEqual(sgAnalysis.detectedDateOrder, 'dmy');

        const sgRes = await DataImporter.import('2025-10 sg.csv', sgCsv, {
            customMapping: {
                table: 'transactions',
                defaultCurrency: sgAnalysis.detectedCurrency,
                accountName: 'SG Compte Courant',
                source: 'sg',
                columnMap: sgAnalysis.suggestedColumnMap
            }
        });
        assert.strictEqual(sgRes.success, 2);

        // Inverted credit card CSV (positive charge = outflow, negative = payment/refund)
        const amexCsv = [
            'Date,Description,Amount',
            '10/22/2025,BLUE BOTTLE COFFEE,6.75',
            '10/24/2025,AUTOPAY PAYMENT,-250.00'
        ].join('\n');
        const amexAnalysis = analyzeCustomCsv(amexCsv, { filename: 'amex.csv', preferredType: 'finance' });
        assert.strictEqual(amexAnalysis.bestTable, 'transactions');

        const amexMap = {
            ...amexAnalysis.suggestedColumnMap,
            Amount: '_amount_major_inverted'
        };
        const amexRes = await DataImporter.import('amex.csv', amexCsv, {
            customMapping: {
                table: 'transactions',
                defaultCurrency: 'USD',
                accountName: 'Amex Card',
                source: 'amex',
                columnMap: amexMap
            }
        });
        assert.strictEqual(amexRes.success, 2);

        const txs = dbService.query('SELECT * FROM transactions ORDER BY timestamp ASC');
        assert.strictEqual(txs.length, 4);
        assert.strictEqual(txs[0].account, 'SG Compte Courant');
        assert.strictEqual(txs[0].amount_cents, -4835);
        assert.strictEqual(txs[0].currency, 'EUR');
        assert.strictEqual(txs[1].account, 'Amex Card');
        assert.strictEqual(txs[1].amount_cents, -675); // Inverted +6.75 -> -675 cents
        assert.strictEqual(txs[1].currency, 'USD');

        // Switching target type re-maps columns and validates required fields
        const switchedMap = suggestColumnMapping('weight', amexAnalysis.columns);
        assert.strictEqual(switchedMap['Date'], 'timestamp');
        assert.strictEqual(validateCustomCsvMapping({ table: 'weight', columnMap: switchedMap }).valid, false);
    });

    it('handles direct Google Sheets Ctrl+A TSV pastes (title row, multiline cells, trailing blank grid) and HTML table fallbacks', async () => {
        const dbPath = makeTempDbPath('gsheets-paste');
        await dbService.connectNode(dbPath);

        // Simulates Ctrl+A -> Ctrl+C in Google Sheets:
        // - Row 1 title preamble ("My Dive Log")
        // - Row 2 real headers + 4 empty trailing sheet columns (\t\t\t\t)
        // - Multiline quoted cell inside TSV
        // - Trailing blank grid rows (\t\t\t...)
        const googleSheetsPaste = [
            'My Dive Log\t\t\t\t\t\t\t\t\t\t',
            'Number\tSpot\tCity\tCountry\tDate\tDepth (m)\tTime (min)\tObservations\t\t\t\t',
            '201\tManta Point\tNusa Penida\tIndonesia\t20/09/2025\t24.5\t51\t"3 reef mantas\ncleaning station"\t\t\t\t',
            '202\tCrystal Bay\tNusa Penida\tIndonesia\t21/09/2025\t31.2\t44\tMola mola sighted!\t\t\t\t',
            '\t\t\t\t\t\t\t\t\t\t\t',
            '\t\t\t\t\t\t\t\t\t\t\t'
        ].join('\r\n');

        // 1. Custom CSV Mapper trims trailing empty columns & blank grid rows cleanly
        const sheetAnalysis = analyzeCustomCsv(googleSheetsPaste, { filename: 'pasted-sheet.csv' });
        assert.strictEqual(sheetAnalysis.delimiter, '\t');
        assert.strictEqual(sheetAnalysis.headers.length, 8);
        assert.strictEqual(sheetAnalysis.totalRows, 2);
        assert.strictEqual(sheetAnalysis.bestTable, 'dives');

        // 2. Generic CSV mapper imports pasted Google Sheets dive log TSV into `dives`
        const mappedBuild = buildTableMappingConfigForCsv(googleSheetsPaste, 'dives', {
            filename: 'pasted-sheet.csv',
            source: 'divelog'
        });
        assert.strictEqual(mappedBuild.ok, true);
        const directRes = await DataImporter.import('pasted-sheet.csv', googleSheetsPaste, {
            customMapping: mappedBuild.config
        });
        assert.strictEqual(directRes.importerName, 'CustomCsvMapper');
        assert.strictEqual(directRes.success, 2);
        assert.strictEqual(directRes.errors, 0);

        const dives = dbService.query('SELECT * FROM dives ORDER BY dive_number ASC');
        assert.strictEqual(dives.length, 2);
        assert.strictEqual(dives[0].spot, 'Manta Point');
        assert.strictEqual(dives[0].note, '3 reef mantas\ncleaning station');

        // 3. HTML <table> clipboard fallback when text/plain lacks cell delimiters
        const htmlClip = `
            <table>
                <tr><th>Date</th><th>Solar (kWh)</th><th>Note</th></tr>
                <tr><td>2025-07-01</td><td>34.8</td><td>Sunny &amp; clear<br>Zero clouds</td></tr>
                <tr><td>2025-07-02</td><td>29.2</td><td>&nbsp;Afternoon breeze&nbsp;</td></tr>
            </table>
        `;
        const degradedPlain = 'Date\nSolar (kWh)\nNote\n2025-07-01\n34.8\nSunny & clear';
        const extractedTsv = CSVParser.extractPastedText({ plainText: degradedPlain, htmlText: htmlClip });
        assert.strictEqual(CSVParser.detectDelimiter(extractedTsv), '\t');

        // Native Google Sheets TSV in text/plain is preserved directly over htmlText
        assert.strictEqual(
            CSVParser.extractPastedText({ plainText: 'A\tB\n1\t2', htmlText: htmlClip }),
            'A\tB\n1\t2'
        );

        const htmlAnalysis = analyzeCustomCsv(extractedTsv, { filename: 'pasted-solar.csv' });
        assert.strictEqual(htmlAnalysis.bestTable, 'electricity_hourly');
        const solarRes = await DataImporter.import('pasted-solar.csv', extractedTsv, {
            customMapping: {
                table: htmlAnalysis.bestTable,
                source: 'pasted_solar',
                columnMap: htmlAnalysis.suggestedColumnMap
            }
        });
        assert.strictEqual(solarRes.success, 2);
        const solarRows = dbService.query('SELECT * FROM electricity_hourly ORDER BY timestamp ASC');
        assert.strictEqual(solarRows[0].solar_kwh, 34.8);
        assert.strictEqual(solarRows[0].note, 'Sunny & clear\nZero clouds');
    });

    it('covers every non-system SQLite column across all user data tables in src/db.js', async () => {
        const dbPath = makeTempDbPath('schema-coverage');
        await dbService.connectNode(dbPath);

        const dbTables = dbService.getTables().filter(t => t !== 'import_batches').sort();
        const mapperTables = CUSTOM_CSV_TABLES.map(t => t.table).sort();
        assert.deepStrictEqual(mapperTables, dbTables);

        for (const table of dbTables) {
            const meta = CUSTOM_CSV_TABLES.find(t => t.table === table);
            const fieldKeys = new Set(meta.fields.map(f => f.key));
            const cols = dbService.query(`PRAGMA table_info("${table}")`).map(c => c.name);
            for (const col of cols) {
                if (col === 'id' || col === 'import_batch_id') continue;
                assert.ok(fieldKeys.has(col), `CUSTOM_CSV_TABLES["${table}"] should expose exact SQLite schema column "${col}"`);
            }
        }
    });

    it('treats 0 daily step counts as null in custom CSV imports while preserving passive-calorie/noted days and rejecting invalid counts', async () => {
        const dbPath = makeTempDbPath('steps-null');
        await dbService.connectNode(dbPath);

        const stepsCsv = [
            'date,count,passive_calories_kcal,note',
            '2025-04-01,8120,1750.0,',
            '2025-04-02,0,,',
            '2025-04-03,0,1742.5,',
            '2025-04-04,,1748.0,Rest day without watch'
        ].join('\n');

        const build = buildTableMappingConfigForCsv(stepsCsv, 'steps', { source: 'pedometer_csv' });
        assert.strictEqual(build.ok, true);

        const res = await DataImporter.import('steps.csv', stepsCsv, { customMapping: build.config });
        assert.strictEqual(res.errors, 0);
        assert.strictEqual(res.success, 3);

        const rows = dbService.query('SELECT date, count, passive_calories_kcal, note FROM steps ORDER BY date ASC');
        assert.strictEqual(rows.length, 3);
        assert.strictEqual(rows[0].date, '2025-04-01');
        assert.strictEqual(rows[0].count, 8120);
        assert.strictEqual(rows[1].date, '2025-04-03');
        assert.strictEqual(rows[1].count, null);
        assert.strictEqual(rows[1].passive_calories_kcal, 1742.5);
        assert.strictEqual(rows[2].date, '2025-04-04');
        assert.strictEqual(rows[2].count, null);
        assert.strictEqual(rows[2].note, 'Rest day without watch');

        const badCsv = 'date,count\n2025-04-05,not_a_number\n2025-04-06,-100';
        const badBuild = buildTableMappingConfigForCsv(badCsv, 'steps', { source: 'pedometer_csv' });
        const badRes = await DataImporter.import('bad-steps.csv', badCsv, { customMapping: badBuild.config });
        assert.strictEqual(badRes.success, 0);
        assert.strictEqual(badRes.errors, 2);
    });

    it('detects columns beyond 400+ leading empty date-spine rows, selects populated preview samples, and skips blank spine rows cleanly', async () => {
        const dbPath = makeTempDbPath('water-leading-empty');
        await dbService.connectNode(dbPath);

        const lines = ['Date time,Liters,Notes'];
        // 425 leading pre-filled calendar rows with blank Liters & Notes (exceeding the 35-row preview window)
        const start = new Date(2022, 10, 11);
        for (let i = 0; i < 425; i++) {
            const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
            const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
            lines.push(`${ymd},,`);
        }
        lines.push(
            '2024-01-10,354,',
            '2024-01-11,426,',
            '2024-01-26,0,',
            '2024-02-09,"1,081",',
            '2024-02-13,,',
            '2025-07-03,"27,358",Pool top-up'
        );
        const waterCsv = lines.join('\n');

        const analysis = analyzeCustomCsv(waterCsv, { filename: 'water.csv' });
        assert.strictEqual(analysis.bestTable, 'water_daily');
        assert.strictEqual(analysis.isAutoConfident, true);

        const litersCol = analysis.columns.find(c => c.header === 'Liters');
        assert.ok(litersCol);
        assert.notStrictEqual(litersCol.inferredType, 'empty', 'Liters must not be classified as Empty due to leading blank rows');
        assert.ok(litersCol.samples.includes('354'));
        assert.strictEqual(analysis.suggestedColumnMap['Date time'], 'date');
        assert.strictEqual(analysis.suggestedColumnMap['Liters'], 'usage_liters');
        assert.strictEqual(analysis.suggestedColumnMap['Notes'], 'note');

        const config = {
            table: analysis.bestTable,
            delimiter: 'auto',
            dateOrder: 'auto',
            defaultLocation: 'Home',
            source: 'water_sheet',
            columnMap: analysis.suggestedColumnMap
        };

        // UI preview maps analysis.sampleRows — must contain populated records with 0 errors
        const preview = mapCustomCsvRows(analysis.sampleRows, config);
        assert.strictEqual(preview.errorCount, 0);
        assert.strictEqual(preview.items.length, 5);

        // Full import skips all 426 blank date-spine rows cleanly without errors
        const res = await DataImporter.import('water.csv', waterCsv, { customMapping: config });
        assert.strictEqual(res.errors, 0);
        assert.strictEqual(res.success, 5);

        const stored = dbService.query('SELECT date, location, usage_liters, note FROM water_daily ORDER BY date ASC');
        assert.deepStrictEqual(
            stored.map(r => ({ date: r.date, location: r.location, usage_liters: r.usage_liters, note: r.note })),
            [
                { date: '2024-01-10', location: 'Home', usage_liters: 354, note: null },
                { date: '2024-01-11', location: 'Home', usage_liters: 426, note: null },
                { date: '2024-01-26', location: 'Home', usage_liters: 0, note: null },
                { date: '2024-02-09', location: 'Home', usage_liters: 1081, note: null },
                { date: '2025-07-03', location: 'Home', usage_liters: 27358, note: 'Pool top-up' }
            ]
        );
    });
});
