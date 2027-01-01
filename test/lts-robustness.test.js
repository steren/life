import { test, describe, it, after } from 'node:test';
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

import { APP_APPLICATION_ID, APP_SCHEMA_VERSION, DiskConflictError, dbService } from '../src/db.js';
import { runCli } from '../life.js';
import { DataImporter } from '../src/services/data-importer.js';
import {
    deleteRecord,
    getCalendarEventsInRange,
    getDataDateBounds,
    getLatestDataDate,
    getMusicAggregates,
    getSpatialData,
    getTransactionsPage,
    insertRecord,
    optimizeDatabase,
    rollbackImportBatch,
    updateRecord
} from '../src/services/data-repository.js';
import { CSVParser } from '../src/utils/csv-parser.js';
import {
    computeNextStoredScheme,
    metaColorSchemeContent,
    resolveActiveScheme
} from '../src/utils/color-scheme.js';
import { getCurrencyDecimals, minorUnitsToMajor, parseMinorUnits } from '../src/utils/currency.js';
import { parseFlexibleTimestamp } from '../src/utils/date-parser.js';
import { formatLocalDate } from '../src/utils/day-range.js';
import { decodeImportBytes, decodeTextBytes } from '../src/utils/file-decoder.js';
import { escapeHtml } from '../src/utils/html.js';
import { expandRecurringEvent } from '../src/utils/rrule.js';
import { extractIsoOffsetMinutes, recordedStartOfDayMs, resolveZonedDateTime } from '../src/utils/timezone.js';
import { isSupportedArchiveEntry } from '../src/utils/archive-filter.js';

const tempFiles = [];
function makeTempDbPath(prefix = 'lts') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'life-lts-'));
    const p = path.join(dir, `${prefix}.sqlite`);
    tempFiles.push(dir);
    return p;
}

after(() => {
    dbService.close();
    for (const dir of tempFiles) {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

describe('Long-Term Support & Forward Compatibility Guarantees', () => {

    it('stamps SQLite application_id and user_version, verifies integrity, and throws on SQL errors', async () => {
        const dbPath = makeTempDbPath('versioning');
        await dbService.connectNode(dbPath);

        assert.strictEqual(dbService.getApplicationId(), APP_APPLICATION_ID);
        assert.strictEqual(dbService.getUserVersion(), APP_SCHEMA_VERSION);
        assert.strictEqual(dbService.verifyIntegrity(), true);

        // Unique constraint violation must throw rather than silently returning []
        dbService.query('INSERT INTO weight (timestamp, weight_kg, source) VALUES (?, ?, ?)', [1700000000000, 72.1, 'withings']);
        assert.throws(
            () => dbService.query('INSERT INTO weight (timestamp, weight_kg, source) VALUES (?, ?, ?)', [1700000000000, 73.0, 'withings']),
            /UNIQUE constraint failed/i
        );
    });

    it('opens future schema versions (user_version > APP_SCHEMA_VERSION) in read-only mode to prevent corruption', async () => {
        const futureDbPath = makeTempDbPath('future');
        const raw = new DatabaseSync(futureDbPath);
        raw.exec('CREATE TABLE weight (id INTEGER PRIMARY KEY, timestamp INTEGER, weight_kg REAL, source TEXT, note TEXT)');
        raw.exec("INSERT INTO weight (timestamp, weight_kg, source) VALUES (1800000000000, 70.5, 'future-device')");
        raw.exec('PRAGMA user_version = 99');
        raw.close();

        await dbService.connectNode(futureDbPath);
        assert.strictEqual(dbService.isReadOnlyNewerSchema, true);
        assert.strictEqual(dbService.schemaVersion, 99);

        // Reads succeed
        const rows = dbService.query('SELECT * FROM weight');
        assert.strictEqual(rows.length, 1);
        assert.strictEqual(rows[0].weight_kg, 70.5);

        // Writes are strictly blocked
        assert.throws(
            () => dbService.query('INSERT INTO weight (timestamp, weight_kg, source) VALUES (?, ?, ?)', [1800000001000, 71.0, 'manual']),
            /read-only mode/i
        );
    });

    it('migrates legacy heart extra_json ECG fields into dedicated columns on existing v1 databases', async () => {
        const legacyDbPath = makeTempDbPath('legacy-heart-ecg');
        const raw = new DatabaseSync(legacyDbPath);
        raw.exec(`
            CREATE TABLE import_batches (id INTEGER PRIMARY KEY, timestamp INTEGER, filename TEXT, sha256 TEXT, provider TEXT, rows_processed INTEGER, errors_count INTEGER, source TEXT, note TEXT);
            CREATE TABLE heart (
                id INTEGER PRIMARY KEY,
                timestamp INTEGER,
                systolic_mmhg INTEGER,
                diastolic_mmhg INTEGER,
                heart_rate_bpm INTEGER,
                hr_min_bpm INTEGER,
                hr_max_bpm INTEGER,
                hr_resting_bpm INTEGER,
                hrv_rmssd_ms REAL,
                hrv_sdnn_ms REAL,
                spo2_percent REAL,
                pwv_meters_per_second REAL,
                vascular_age_years REAL,
                ecg_afib_result TEXT,
                extra_json TEXT,
                import_batch_id INTEGER REFERENCES import_batches(id) ON DELETE SET NULL,
                source TEXT,
                note TEXT
            );
            PRAGMA application_id = ${APP_APPLICATION_ID};
            PRAGMA user_version = ${APP_SCHEMA_VERSION};
        `);
        raw.prepare('INSERT INTO heart (timestamp, ecg_afib_result, extra_json, source) VALUES (?, ?, ?, ?)').run(
            1765864225000,
            'Sinus Rhythm',
            '{"ecg_leads":"Lead DII, Lead DIII","ecg_frequency_hz":500,"ecg_duration_s":30,"afib_code":0,"qrs_ms":100,"pr_ms":128,"qt_ms":328,"qtc_ms":385}',
            'withings'
        );
        raw.prepare('INSERT INTO heart (timestamp, ecg_afib_result, extra_json, source, note) VALUES (?, ?, ?, ?, ?)').run(
            1765950625000,
            'Sinus Rhythm',
            '{"ecg_leads":"Lead DI","ecg_frequency_hz":300,"ecg_duration_s":30,"wear_position":"left_wrist","checkup_date":"2025-12-17T10:00:00Z","doctor_assessment":"Normal sinus rhythm."}',
            'withings',
            'Normal sinus rhythm.'
        );
        raw.close();

        await dbService.connectNode(legacyDbPath);
        const rows = dbService.query('SELECT * FROM heart ORDER BY timestamp ASC');
        assert.strictEqual(rows.length, 2);

        assert.strictEqual(rows[0].ecg_afib_code, 0);
        assert.strictEqual(rows[0].ecg_leads, 'Lead DII, Lead DIII');
        assert.strictEqual(rows[0].ecg_frequency_hz, 500);
        assert.strictEqual(rows[0].ecg_duration_seconds, 30);
        assert.strictEqual(rows[0].ecg_wear_position, null);
        assert.strictEqual(rows[0].ecg_pr_ms, 128);
        assert.strictEqual(rows[0].ecg_qrs_ms, 100);
        assert.strictEqual(rows[0].ecg_qt_ms, 328);
        assert.strictEqual(rows[0].ecg_qtc_ms, 385);
        assert.strictEqual(rows[0].extra_json, null);

        assert.strictEqual(rows[1].ecg_leads, 'Lead DI');
        assert.strictEqual(rows[1].ecg_frequency_hz, 300);
        assert.strictEqual(rows[1].ecg_duration_seconds, 30);
        assert.strictEqual(rows[1].ecg_wear_position, 'left_wrist');
        assert.strictEqual(rows[1].note, 'Normal sinus rhythm.');
        assert.deepStrictEqual(JSON.parse(rows[1].extra_json), { checkup_date: '2025-12-17T10:00:00Z' });
    });

    it('records SHA-256 import_batches provenance, supports skipUnchangedFiles, and excludes metadata from getLatestDataDate', async () => {
        const dbPath = makeTempDbPath('provenance');
        await dbService.connectNode(dbPath);

        const flumeCsv = 'datetime,liters\n2025-04-10 00:00:00,310.5\n2025-04-11 00:00:00,295.0';
        const first = await DataImporter.import('flume.csv', flumeCsv);
        assert.strictEqual(first.success, 2);

        const batches = dbService.query('SELECT * FROM import_batches');
        assert.strictEqual(batches.length, 1);
        assert.strictEqual(batches[0].filename, 'flume.csv');
        assert.strictEqual(batches[0].provider, 'flume');
        assert.strictEqual(batches[0].rows_processed, 2);
        assert.match(batches[0].sha256, /^[0-9a-f]{64}$/);

        // Latest life data date comes from water_daily (2025-04-11), NOT import_batches.timestamp (today)
        const latestDate = new Date(getLatestDataDate());
        assert.strictEqual(latestDate.getFullYear(), 2025);

        // skipUnchangedFiles short-circuits re-parsing identical content
        const skipped = await DataImporter.import('flume.csv', flumeCsv, { skipUnchangedFiles: true });
        assert.strictEqual(skipped.skippedUnchanged, true);
        assert.strictEqual(skipped.skipped, 1);
    });

    it('resolves historical timezones, EXDATE exceptions, RECURRENCE-ID overrides, and recorded sleep wall-clock offsets', async () => {
        const dbPath = makeTempDbPath('tz-calendar');
        await dbService.connectNode(dbPath);

        // 2024-06-10 09:00 Europe/Paris (CEST = UTC+2) -> 07:00 UTC regardless of host OS TZ
        const paris = resolveZonedDateTime({ year: 2024, month: 6, day: 10, hour: 9, minute: 0, second: 0, tzid: 'Europe/Paris' });
        assert.strictEqual(paris.timestamp, Date.UTC(2024, 5, 10, 7, 0, 0));
        assert.strictEqual(paris.tzOffsetMinutes, 120);

        // Sleep recorded in Paris (+120 min): 23:00 -> 07:30 stays -1.0h and +7.5h from Paris midnight
        const bedUtc = Date.UTC(2024, 5, 9, 21, 0, 0); // 23:00 Paris
        const wakeUtc = Date.UTC(2024, 5, 10, 5, 30, 0); // 07:30 Paris
        const parisMidnight = recordedStartOfDayMs(wakeUtc, 120);
        assert.strictEqual((bedUtc - parisMidnight) / 3600000, -1);
        assert.strictEqual((wakeUtc - parisMidnight) / 3600000, 7.5);
        assert.strictEqual(extractIsoOffsetMinutes('2025-01-07T08:28:43-08:00'), -480);
        assert.strictEqual(extractIsoOffsetMinutes('2025-06-10T09:00:00+02:00'), 120);

        // Recurring series with 4 Mondays, 1 EXDATE (June 9), and 1 RECURRENCE-ID override (June 16 moved to 11:00)
        const ics = [
            'BEGIN:VCALENDAR',
            'VERSION:2.0',
            'BEGIN:VEVENT',
            'UID:team-review@example.com',
            'DTSTART;TZID=Europe/Paris:20250602T090000',
            'DTEND;TZID=Europe/Paris:20250602T093000',
            'RRULE:FREQ=WEEKLY;COUNT=4',
            'EXDATE;TZID=Europe/Paris:20250609T090000',
            'SUMMARY:Team Review',
            'END:VEVENT',
            'BEGIN:VEVENT',
            'UID:team-review@example.com',
            'RECURRENCE-ID;TZID=Europe/Paris:20250616T090000',
            'DTSTART;TZID=Europe/Paris:20250616T110000',
            'DTEND;TZID=Europe/Paris:20250616T113000',
            'SUMMARY:Team Review (Rescheduled)',
            'END:VEVENT',
            'END:VCALENDAR'
        ].join('\r\n');

        await DataImporter.import('calendar.ics', ics);
        const events = getCalendarEventsInRange(
            Date.UTC(2025, 5, 1, 0, 0, 0),
            Date.UTC(2025, 5, 30, 23, 59, 59),
            'ASC'
        );

        // Expected: June 2 09:00 Paris, June 16 11:00 Paris (override), June 23 09:00 Paris (June 9 excluded!)
        assert.strictEqual(events.length, 3);
        assert.strictEqual(events[0].timestamp, Date.UTC(2025, 5, 2, 7, 0, 0));
        assert.strictEqual(events[1].timestamp, Date.UTC(2025, 5, 16, 9, 0, 0));
        assert.strictEqual(events[1].title, 'Team Review (Rescheduled)');
        assert.strictEqual(events[2].timestamp, Date.UTC(2025, 5, 23, 7, 0, 0));
    });

    it('paginates transactions across arbitrarily large histories', async () => {
        const dbPath = makeTempDbPath('tx-pages');
        await dbService.connectNode(dbPath);

        dbService.query('BEGIN TRANSACTION');
        for (let i = 0; i < 65; i++) {
            dbService.query(
                'INSERT INTO transactions (timestamp, account, amount_cents, currency, description, source) VALUES (?, ?, ?, ?, ?, ?)',
                [1735689600000 + i * 86400000, 'Checking', -1000 - i, 'USD', `Purchase #${i}`, 'sfcu']
            );
        }
        dbService.query('COMMIT');

        const p1 = getTransactionsPage({ page: 1, pageSize: 50 });
        assert.strictEqual(p1.totalRows, 65);
        assert.strictEqual(p1.pageCount, 2);
        assert.strictEqual(p1.rows.length, 50);

        const p2 = getTransactionsPage({ page: 2, pageSize: 50 });
        assert.strictEqual(p2.rows.length, 15);
    });

    it('escapes untrusted HTML payloads and filters binary/media files out of .zip imports', () => {
        const malicious = `<img src=x onerror="alert('xss')"> & 'quotes'`;
        const escaped = escapeHtml(malicious);
        assert.ok(!escaped.includes('<img'));
        assert.strictEqual(escaped, '&lt;img src=x onerror=&quot;alert(&#39;xss&#39;)&quot;&gt; &amp; &#39;quotes&#39;');

        assert.strictEqual(isSupportedArchiveEntry('Takeout/Location History/Records.json'), true);
        assert.strictEqual(isSupportedArchiveEntry('twitter/data/tweets.js'), true);
        assert.strictEqual(isSupportedArchiveEntry('energy/tesla/data'), true);
        assert.strictEqual(isSupportedArchiveEntry('calendar/personal.ics'), true);

        assert.strictEqual(isSupportedArchiveEntry('__MACOSX/._Records.json'), false);
        assert.strictEqual(isSupportedArchiveEntry('Takeout/.DS_Store'), false);
        assert.strictEqual(isSupportedArchiveEntry('twitter/data/tweets_media/video.mp4'), false);
        assert.strictEqual(isSupportedArchiveEntry('Photos/IMG_1234.JPG'), false);
        assert.strictEqual(isSupportedArchiveEntry('backup/life.sqlite'), false);
    });

    it('verifies every vendored runtime file matches its documented SHA-256 checksum in vendor/VERSIONS.md', () => {
        const root = path.resolve(import.meta.dirname, '..');
        const versionsDoc = fs.readFileSync(path.join(root, 'vendor/VERSIONS.md'), 'utf-8');
        const rowRegex = /^\|\s*`([^`]+)`\s*\|[^|]+\|[^|]+\|\s*`([0-9a-f]{64})`\s*\|$/gm;

        let checked = 0;
        let match;
        while ((match = rowRegex.exec(versionsDoc)) !== null) {
            const [, fileName, expectedHash] = match;
            const filePath = path.join(root, 'vendor', fileName);
            assert.ok(fs.existsSync(filePath), `Vendored file vendor/${fileName} must exist`);
            const actualHash = crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
            assert.strictEqual(actualHash, expectedHash, `SHA-256 mismatch for vendor/${fileName}`);
            checked++;
        }
        assert.strictEqual(checked, 7, 'All 7 vendored files should be checksum-verified');

        // Also verify index.html CSP importmap SHA-256 stays synchronized with index.html's importmap
        const indexHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf-8');
        const importmapMatch = indexHtml.match(/<script type="importmap">([\s\S]*?)<\/script>/);
        assert.ok(importmapMatch, 'index.html should contain an importmap script');
        const actualImportmapSha = crypto.createHash('sha256').update(importmapMatch[1]).digest('base64');
        assert.ok(
            indexHtml.includes(`'sha256-${actualImportmapSha}'`),
            `index.html CSP must include exact importmap hash 'sha256-${actualImportmapSha}'`
        );
    });

    it('enforces SQLite FOREIGN KEY cascade/integrity and domain CHECK constraints', async () => {
        const dbPath = makeTempDbPath('constraints');
        await dbService.connectNode(dbPath);

        // Non-existent import_batch_id is rejected by PRAGMA foreign_keys = ON
        assert.throws(
            () => dbService.query(
                'INSERT INTO transactions (timestamp, account, amount_cents, currency, description, import_batch_id, source) VALUES (?, ?, ?, ?, ?, ?, ?)',
                [1735689600000, 'Checking', -500, 'USD', 'Orphan Batch Tx', 999, 'sfcu']
            ),
            /FOREIGN KEY constraint failed/i
        );

        // Deleting an import_batches row clears import_batch_id via ON DELETE SET NULL without deleting data rows
        dbService.query(
            'INSERT INTO import_batches (id, timestamp, filename, provider, rows_processed, errors_count, source) VALUES (10, ?, ?, ?, 2, 0, ?)',
            [1735689600000, 'manual.csv', 'manual', 'manual']
        );
        dbService.query(
            'INSERT INTO transactions (timestamp, account, amount_cents, currency, description, import_batch_id, source) VALUES (?, ?, ?, ?, ?, 10, ?)',
            [1735689600000, 'Temp Account', -500, 'USD', 'Coffee', 'manual']
        );
        dbService.query(
            'INSERT INTO balances (timestamp, account, balance_cents, currency, import_batch_id, source) VALUES (?, ?, ?, ?, 10, ?)',
            [1735689600000, 'Temp Account', 4500, 'USD', 'manual']
        );
        dbService.query('DELETE FROM import_batches WHERE id = 10');
        assert.strictEqual(dbService.query('SELECT import_batch_id FROM transactions').at(0).import_batch_id, null);
        assert.strictEqual(dbService.query('SELECT import_batch_id FROM balances').at(0).import_batch_id, null);

        // Domain CHECK constraints
        assert.throws(
            () => dbService.query('INSERT INTO location (timestamp, lat, lng, source) VALUES (?, ?, ?, ?)', [1735689600000, 95.0, 0, 'gps']),
            /CHECK constraint failed/i
        );
        assert.throws(
            () => dbService.query('INSERT INTO location (timestamp, lat, lng, source) VALUES (?, ?, ?, ?)', [1735689600000, 0, -195.0, 'gps']),
            /CHECK constraint failed/i
        );
        assert.throws(
            () => dbService.query('INSERT INTO steps (date, count, source) VALUES (?, ?, ?)', ['2025/04/10', 5000, 'withings']),
            /CHECK constraint failed/i
        );
        assert.throws(
            () => dbService.query('INSERT INTO steps (date, count, source) VALUES (?, ?, ?)', ['2025-04-10', -10, 'withings']),
            /CHECK constraint failed/i
        );
        assert.throws(
            () => dbService.query(
                'INSERT INTO music (timestamp, track_name, artist_name, content_type, source) VALUES (?, ?, ?, ?, ?)',
                [1735689600000, 'Song', 'Artist', 'vinyl', 'spotify']
            ),
            /CHECK constraint failed/i
        );
    });

    it('detects external disk modifications and throws DiskConflictError without overwriting', async (t) => {
        const dbPath = makeTempDbPath('conflict');
        await dbService.connectNode(dbPath);

        let diskState = { lastModified: 1000, size: 4096 };
        let writableCalled = false;
        let conflictNotice = null;

        const mockHandle = {
            name: 'life.sqlite',
            async getFile() {
                return { ...diskState };
            },
            async createWritable() {
                writableCalled = true;
                return { async write() {}, async close() {} };
            }
        };

        t.after(() => {
            dbService.setFileHandle(null);
            dbService.onExternalConflict = null;
        });

        dbService.setFileHandle(mockHandle);
        dbService.onExternalConflict = (info) => { conflictNotice = info; };
        await dbService.recordHandleDiskMeta(mockHandle);

        // Simulate another tab/process writing a newer version to disk
        diskState = { lastModified: 2500, size: 8192 };

        await assert.rejects(
            () => dbService.saveToDisk(),
            (err) => err instanceof DiskConflictError && err.code === 'DISK_CONFLICT'
        );
        assert.strictEqual(writableCalled, false, 'createWritable must not be called on external conflict');
        assert.strictEqual(dbService.hasExternalConflict, true);
        assert.deepStrictEqual(conflictNotice, {
            fileName: 'life.sqlite',
            lastModified: 2500,
            size: 8192
        });
    });

    it('stamps import_batch_id, preserves earlier batch ownership on updates, and rolls back batches cleanly', async () => {
        const dbPath = makeTempDbPath('rollback');
        await dbService.connectNode(dbPath);

        const csv1 = 'datetime,liters\n2025-04-10 00:00:00,300.0\n2025-04-11 00:00:00,280.0';
        const res1 = await DataImporter.import('flume-week1.csv', csv1);
        assert.ok(res1.batchId > 0);

        // Batch 2 overlaps 2025-04-11 and adds 2025-04-12
        const csv2 = 'datetime,liters\n2025-04-11 00:00:00,295.0\n2025-04-12 00:00:00,410.0';
        const res2 = await DataImporter.import('flume-week2.csv', csv2);
        assert.ok(res2.batchId > res1.batchId);

        const beforeRollback = dbService.query('SELECT date, import_batch_id FROM water_daily ORDER BY date ASC');
        assert.strictEqual(beforeRollback.length, 3);
        assert.strictEqual(beforeRollback[0].import_batch_id, res1.batchId);
        assert.strictEqual(beforeRollback[1].import_batch_id, res1.batchId, 'overlapping row retains initial batch ownership');
        assert.strictEqual(beforeRollback[2].import_batch_id, res2.batchId);

        const rolled = rollbackImportBatch(res2.batchId);
        assert.strictEqual(rolled.deletedRows, 1);

        const afterRollback = dbService.query('SELECT date FROM water_daily ORDER BY date ASC');
        assert.deepStrictEqual(afterRollback.map(r => r.date), ['2025-04-10', '2025-04-11']);
        assert.strictEqual(dbService.query('SELECT COUNT(*) AS c FROM import_batches WHERE id = ?', [res2.batchId])[0].c, 0);
    });

    it('supports updateRecord, deleteRecord, optimizeDatabase, and getDataDateBounds', async () => {
        const dbPath = makeTempDbPath('crud');
        await dbService.connectNode(dbPath);

        const t1 = new Date(2020, 0, 15, 8, 0, 0).getTime();
        const t2 = new Date(2025, 11, 20, 8, 0, 0).getTime();
        insertRecord('weight', { timestamp: t1, weight_kg: 74.0, source: 'manual', note: 'Start' });
        insertRecord('weight', { timestamp: t2, weight_kg: 71.5, source: 'manual', note: 'Current' });

        const bounds = getDataDateBounds();
        assert.strictEqual(bounds.minDate, '2020-01-15');
        assert.strictEqual(bounds.maxDate, '2025-12-20');

        const rows = dbService.query('SELECT * FROM weight ORDER BY timestamp ASC');
        updateRecord('weight', rows[0].id, { weight_kg: 73.2, note: 'Adjusted' });
        const updated = dbService.query('SELECT * FROM weight WHERE id = ?', [rows[0].id])[0];
        assert.strictEqual(updated.weight_kg, 73.2);
        assert.strictEqual(updated.note, 'Adjusted');

        deleteRecord('weight', rows[0].id);
        assert.strictEqual(dbService.query('SELECT COUNT(*) AS c FROM weight')[0].c, 1);

        optimizeDatabase();
        assert.strictEqual(dbService.verifyIntegrity({ full: true }), true);
    });

    it('parses RFC 4180 edge cases in the slice-based CSVParser', () => {
        const raw = '\uFEFFid,title,notes,trailing\r\n1,"Hello ""World""","Line 1\r\nLine 2, with comma",\r\n2,Plain,Simple,end';
        const parsed = CSVParser.parse(raw);
        assert.strictEqual(parsed.length, 2);
        assert.deepStrictEqual(parsed[0], {
            id: '1',
            title: 'Hello "World"',
            notes: 'Line 1\nLine 2, with comma',
            trailing: ''
        });
        assert.deepStrictEqual(parsed[1], {
            id: '2',
            title: 'Plain',
            notes: 'Simple',
            trailing: 'end'
        });

        const matrix = CSVParser.parse('a;b\r1;2\r3;', { headers: false, delimiter: ';' });
        assert.deepStrictEqual(matrix, [['a', 'b'], ['1', '2'], ['3', '']]);
    });

    it('supports CLI verify, optimize, export (jsonl & csv), rollback, and non-zero failure exit codes', () => {
        const root = path.resolve(import.meta.dirname, '..');
        const cliPath = path.join(root, 'life.js');
        const dbPath = makeTempDbPath('cli-maint');
        const dir = path.dirname(dbPath);
        const sampleCsv = path.join(dir, 'flume.csv');
        fs.writeFileSync(sampleCsv, 'datetime,liters\n2025-05-01 00:00:00,250.0\n2025-05-02 00:00:00,275.5\n');

        execFileSync(process.execPath, [cliPath, 'import', dbPath, sampleCsv], { stdio: 'pipe' });
        const verifyOut = execFileSync(process.execPath, [cliPath, 'verify', dbPath], { encoding: 'utf-8' });
        assert.match(verifyOut, /SQLite integrity_check\s*:\s*ok/i);

        execFileSync(process.execPath, [cliPath, 'optimize', dbPath], { stdio: 'pipe' });

        const jsonlDir = path.join(dir, 'export-jsonl');
        execFileSync(process.execPath, [cliPath, 'export', dbPath, jsonlDir, '--format', 'jsonl'], { stdio: 'pipe' });
        assert.ok(fs.existsSync(path.join(jsonlDir, 'schema.sql')));
        const jsonlLines = fs.readFileSync(path.join(jsonlDir, 'water_daily.jsonl'), 'utf-8').trim().split('\n');
        assert.strictEqual(jsonlLines.length, 2);
        assert.strictEqual(JSON.parse(jsonlLines[0]).date, '2025-05-01');

        const csvDir = path.join(dir, 'export-csv');
        execFileSync(process.execPath, [cliPath, 'export', dbPath, csvDir, '--format', 'csv'], { stdio: 'pipe' });
        const exportedCsv = CSVParser.parse(fs.readFileSync(path.join(csvDir, 'water_daily.csv'), 'utf-8'));
        assert.strictEqual(exportedCsv.length, 2);
        assert.strictEqual(exportedCsv[1].date, '2025-05-02');

        execFileSync(process.execPath, [cliPath, 'rollback', dbPath, '1'], { stdio: 'pipe' });
        const checkDb = new DatabaseSync(dbPath);
        const remaining = checkDb.prepare('SELECT COUNT(*) AS c FROM water_daily').get().c;
        checkDb.close();
        assert.strictEqual(remaining, 0);

        // Missing file must exit with non-zero code
        assert.throws(
            () => execFileSync(process.execPath, [cliPath, 'verify', path.join(dir, 'missing.sqlite')], { stdio: 'pipe' })
        );
    });

    it('runs runCli purely against an in-memory standard Web Uint8Array host without any OS or Node APIs', async () => {
        const files = new Map();
        const encoder = new TextEncoder();
        const decoder = new TextDecoder();
        files.set('/virtual/flume.csv', encoder.encode('datetime,liters\n2025-06-01 00:00:00,180.5\n'));

        const memoryHost = {
            async exists(p) { return files.has(String(p)); },
            async stat(p) {
                const b = files.get(String(p));
                if (!b) throw new Error(`ENOENT: ${p}`);
                return { isDirectory: false, size: b.byteLength };
            },
            async readDir() { return []; },
            async readBytes(p) {
                // Allow loading vendor/sql-wasm.* from disk while keeping CLI target paths 100% virtual
                if (!String(p).startsWith('/virtual/')) {
                    const buf = fs.readFileSync(p instanceof URL ? p : String(p));
                    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
                }
                return files.get(String(p));
            },
            async readText(p) { return decoder.decode(await this.readBytes(p)); },
            async writeBytes(p, bytes) { files.set(String(p), new Uint8Array(bytes)); },
            async writeBytesAtomic(p, bytes) { files.set(String(p), new Uint8Array(bytes)); },
            async writeText(p, text) { files.set(String(p), encoder.encode(text)); },
            async mkdir() {},
            async copyFile(src, dest) { files.set(String(dest), new Uint8Array(files.get(String(src)))); },
            async remove(p) { files.delete(String(p)); }
        };

        const importCode = await runCli(['import', '/virtual/life.sqlite', '/virtual/flume.csv'], memoryHost);
        assert.strictEqual(importCode, 0);
        assert.ok(files.get('/virtual/life.sqlite') instanceof Uint8Array);
        assert.ok(files.get('/virtual/life.sqlite').byteLength > 4096);

        const verifyCode = await runCli(['verify', '/virtual/life.sqlite'], memoryHost);
        assert.strictEqual(verifyCode, 0);

        const exportCode = await runCli(['export', '/virtual/life.sqlite', '/virtual/out', '--format', 'jsonl'], memoryHost);
        assert.strictEqual(exportCode, 0);
        const exportedWater = decoder.decode(files.get('/virtual/out/water_daily.jsonl')).trim();
        assert.strictEqual(JSON.parse(exportedWater).date, '2025-06-01');
    });

    it('skips real-world CSV metadata preambles, decompresses .gz streams, and decodes UTF-16LE / Windows-1252', async () => {
        await dbService.connectBytes(null);

        const realPgeGreenButton = [
            'Name,JANE DOE',
            'Address,"123 MAIN ST, SAN FRANCISCO CA"',
            'Account Number,9876543210',
            'Service,Electric',
            '',
            'TYPE,DATE,START TIME,END TIME,USAGE (kWh),COST,NOTES',
            'Electric usage,2025-07-01,8:00,8:59,1.25,$0.42,',
            'Electric usage,2025-07-01,13:00,13:59,-2.50,-$0.30,Solar net export'
        ].join('\r\n');

        const pgeRes = await DataImporter.import('pge_electric_interval_data.csv', realPgeGreenButton);
        assert.strictEqual(pgeRes.success, 2);
        const elecRows = dbService.query('SELECT grid_import_kwh, grid_export_kwh, cost_usd FROM electricity_hourly ORDER BY timestamp ASC');
        assert.strictEqual(elecRows.length, 2);
        assert.strictEqual(elecRows[0].grid_import_kwh, 1.25);
        assert.strictEqual(elecRows[0].grid_export_kwh, 0);
        assert.strictEqual(elecRows[1].grid_import_kwh, 0);
        assert.strictEqual(elecRows[1].grid_export_kwh, 2.5);

        // .csv.gz support via DecompressionStream('gzip')
        assert.strictEqual(isSupportedArchiveEntry('Takeout/flume.csv.gz'), true);
        assert.strictEqual(isSupportedArchiveEntry('Photos/IMG_001.jpg.gz'), false);
        assert.strictEqual(isSupportedArchiveEntry('backup.tar.gz'), false);

        const gzBytes = new Uint8Array(zlib.gzipSync('datetime,liters\n2025-08-01 00:00:00,333.0\n'));
        const decodedGz = await decodeImportBytes(gzBytes, 'flume.csv.gz');
        assert.strictEqual(decodedGz.filename, 'flume.csv');
        assert.match(decodedGz.text, /333\.0/);

        // UTF-16LE with BOM (FF FE)
        const utf16Sample = 'Spot,City\nBlue Hole,Belize';
        const utf16LeBytes = new Uint8Array(2 + utf16Sample.length * 2);
        utf16LeBytes[0] = 0xff;
        utf16LeBytes[1] = 0xfe;
        for (let i = 0; i < utf16Sample.length; i++) {
            const code = utf16Sample.charCodeAt(i);
            utf16LeBytes[2 + i * 2] = code & 0xff;
            utf16LeBytes[2 + i * 2 + 1] = code >> 8;
        }
        assert.strictEqual(decodeTextBytes(utf16LeBytes), utf16Sample);

        // Windows-1252 bytes: "Café €12" -> C a f 0xE9 ' ' 0x80 1 2
        const win1252Bytes = new Uint8Array([0x43, 0x61, 0x66, 0xe9, 0x20, 0x80, 0x31, 0x32]);
        assert.strictEqual(decodeTextBytes(win1252Bytes), 'Café €12');
    });

    it('parses deterministic timestamps across engines and rejects impossible calendar dates', () => {
        const singleDigitHour = parseFlexibleTimestamp('2025-04-10 8:05');
        assert.strictEqual(singleDigitHour, new Date(2025, 3, 10, 8, 5, 0, 0).getTime());

        const cronometerZeroAm = parseFlexibleTimestamp('2025-04-10 00:00 AM');
        assert.strictEqual(cronometerZeroAm, new Date(2025, 3, 10, 0, 0, 0, 0).getTime());

        const twelvePm = parseFlexibleTimestamp('2025-04-10 12:30 PM');
        assert.strictEqual(twelvePm, new Date(2025, 3, 10, 12, 30, 0, 0).getTime());

        const usSlash = parseFlexibleTimestamp('04/10/2025');
        assert.strictEqual(usSlash, new Date(2025, 3, 10, 0, 0, 0, 0).getTime());

        const isoOffset = parseFlexibleTimestamp('2025-01-07T08:28:43-08:00');
        assert.strictEqual(isoOffset, Date.UTC(2025, 0, 7, 16, 28, 43));

        assert.ok(Number.isNaN(parseFlexibleTimestamp('2025-02-31')));
        assert.ok(Number.isNaN(parseFlexibleTimestamp('2025-13-01 10:00')));
    });

    it('handles multi-currency ISO 4217 minor-unit exponents, accounting formats, and currency-aware account fallback', async () => {
        assert.strictEqual(getCurrencyDecimals('USD'), 2);
        assert.strictEqual(getCurrencyDecimals('EUR'), 2);
        assert.strictEqual(getCurrencyDecimals('JPY'), 0);
        assert.strictEqual(getCurrencyDecimals('KWD'), 3);

        assert.strictEqual(parseMinorUnits('($1,234.56)', 'USD'), -123456);
        assert.strictEqual(parseMinorUnits('1.234,56-', 'EUR'), -123456);
        assert.strictEqual(parseMinorUnits('¥15,800', 'JPY'), 15800);
        assert.strictEqual(parseMinorUnits('12.345', 'KWD'), 12345);
        assert.strictEqual(minorUnitsToMajor(15800, 'JPY'), 15800);
        assert.strictEqual(minorUnitsToMajor(12345, 'KWD'), 12.345);

        await dbService.connectBytes(null);
        dbService.query(
            'INSERT INTO balances (timestamp, account, balance_cents, currency, source) VALUES (?, ?, ?, ?, ?)',
            [1735689600000, 'US Checking', 50000, 'USD', 'sfcu']
        );

        const eurCsv = [
            'Account Number,Post Date,Description,Debit,Credit,Status,Balance,Currency',
            ',05/12/2025,Boulangerie Paris,(14.50),,Posted,"1.250,00",EUR'
        ].join('\n');

        const res = await DataImporter.import('paris-bank.csv', eurCsv);
        assert.strictEqual(res.success, 1);

        const balances = dbService.query('SELECT account, currency, balance_cents FROM balances ORDER BY id ASC');
        assert.strictEqual(balances.length, 2, 'EUR balance must remain separate from existing USD balance');
        assert.strictEqual(balances[1].account, 'SFCU (EUR)');
        assert.strictEqual(balances[1].currency, 'EUR');
        assert.strictEqual(balances[1].balance_cents, 125000);

        const tx = dbService.query('SELECT account, amount_cents, currency FROM transactions')[0];
        assert.strictEqual(tx.account, 'SFCU (EUR)');
        assert.strictEqual(tx.amount_cents, -1450);
        assert.strictEqual(tx.currency, 'EUR');
    });

    it('computes SQL music aggregates and uniform multi-year spatial stride samples without full-table bias', async () => {
        await dbService.connectBytes(null);

        const baseTs = new Date(2025, 0, 1, 12, 0, 0).getTime();
        dbService.query('BEGIN TRANSACTION');
        for (let i = 0; i < 100; i++) {
            dbService.query(
                'INSERT INTO location (timestamp, lat, lng, source) VALUES (?, ?, ?, ?)',
                [baseTs + i * 86400000, 37.0 + i * 0.01, -122.0, 'gps']
            );
        }
        dbService.query(
            'INSERT INTO music (timestamp, content_type, track_name, artist_name, album_name, duration_ms, source) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [baseTs, 'track', 'Veridis Quo', 'Daft Punk', 'Discovery', 345000, 'spotify']
        );
        dbService.query(
            'INSERT INTO music (timestamp, content_type, track_name, artist_name, album_name, duration_ms, source) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [baseTs + 3600000, 'track', 'Veridis Quo', 'Daft Punk', 'Discovery', 345000, 'spotify']
        );
        dbService.query(
            'INSERT INTO music (timestamp, content_type, track_name, artist_name, album_name, duration_ms, source) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [baseTs + 7200000, 'podcast', 'Ep 42', 'Syntax', null, 1800000, 'spotify']
        );
        dbService.query('COMMIT');

        const sampled = getSpatialData('location', null, null, 10);
        assert.strictEqual(sampled.length, 10);
        const sampledTimestamps = sampled.map(r => r.timestamp).sort((a, b) => a - b);
        assert.strictEqual(sampledTimestamps[0], baseTs, 'Uniform sample includes earliest timestamp');
        assert.strictEqual(sampledTimestamps[sampledTimestamps.length - 1], baseTs + 99 * 86400000, 'Uniform sample includes latest timestamp');

        const musicAgg = getMusicAggregates(null, null, 10);
        assert.strictEqual(musicAgg.totalMs, 2490000);
        assert.deepStrictEqual(musicAgg.topArtists, [['Daft Punk', 2]]);
        assert.deepStrictEqual(musicAgg.topAlbums, [['Discovery', 2]]);
        assert.strictEqual(musicAgg.topTracks[0].name, 'Veridis Quo');
        assert.strictEqual(musicAgg.topTracks[0].count, 2);
        assert.deepStrictEqual(musicAgg.topPodcasts, [['Syntax', 1]]);
        assert.strictEqual(musicAgg.dailyMinutes.length, 1);
    });

    it('expands RFC 5545 ordinal BYDAY rules (2TU, -1FR, yearly 4TH) and exits immediately on unsupported FREQ', () => {
        // 2nd Tuesday of every month starting Jan 14, 2025 10:00 UTC -> Jan 14, Feb 11, Mar 11
        const secondTuesday = expandRecurringEvent(
            {
                timestamp: Date.UTC(2025, 0, 14, 10, 0, 0),
                end_timestamp: Date.UTC(2025, 0, 14, 11, 0, 0),
                rrule: 'FREQ=MONTHLY;BYDAY=2TU;COUNT=3',
                tzid: 'UTC'
            },
            Date.UTC(2025, 0, 1),
            Date.UTC(2025, 3, 1)
        );
        assert.deepStrictEqual(
            secondTuesday.map(e => new Date(e.timestamp).toISOString().slice(0, 10)),
            ['2025-01-14', '2025-02-11', '2025-03-11']
        );

        // Last Friday of every month (-1FR): Jan 31, Feb 28, Mar 28, 2025
        const lastFriday = expandRecurringEvent(
            {
                timestamp: Date.UTC(2025, 0, 31, 9, 0, 0),
                rrule: 'FREQ=MONTHLY;BYDAY=-1FR;COUNT=3',
                tzid: 'UTC'
            },
            Date.UTC(2025, 0, 1),
            Date.UTC(2025, 3, 1)
        );
        assert.deepStrictEqual(
            lastFriday.map(e => new Date(e.timestamp).toISOString().slice(0, 10)),
            ['2025-01-31', '2025-02-28', '2025-03-28']
        );

        // 4th Thursday of November (US Thanksgiving, all-day local midnight per ICSParser): 2025-11-27 and 2026-11-26
        const thanksgiving = expandRecurringEvent(
            {
                timestamp: new Date(2025, 10, 27, 0, 0, 0).getTime(),
                all_day: 1,
                rrule: 'FREQ=YEARLY;BYMONTH=11;BYDAY=4TH;COUNT=2'
            },
            new Date(2025, 0, 1, 0, 0, 0).getTime(),
            new Date(2026, 11, 31, 23, 59, 59).getTime()
        );
        assert.deepStrictEqual(
            thanksgiving.map(e => formatLocalDate(e.timestamp)),
            ['2025-11-27', '2026-11-26']
        );

        // Unsupported FREQ=HOURLY returns fast without spinning
        const unsupported = expandRecurringEvent(
            { timestamp: Date.UTC(2025, 0, 1, 9, 0, 0), rrule: 'FREQ=HOURLY' },
            Date.UTC(2025, 0, 1),
            Date.UTC(2025, 0, 2)
        );
        assert.strictEqual(unsupported.length, 1);
    });

    it('verifies full Service Worker precache coverage', async () => {
        await dbService.connectBytes(null);
        assert.strictEqual(dbService.getUserVersion(), APP_SCHEMA_VERSION);

        // Verify sw.js parses as a valid classic script AND precaches every browser runtime asset
        const root = path.resolve(import.meta.dirname, '..');
        const swSource = fs.readFileSync(path.join(root, 'sw.js'), 'utf-8');
        const extractPrecache = new Function(`${swSource}\nreturn PRECACHE_URLS;`);
        const precacheSet = new Set(extractPrecache());

        for (const topFile of ['./index.html', './manifest.webmanifest', './app.css', './app.js']) {
            assert.ok(precacheSet.has(topFile), `sw.js PRECACHE_URLS must include ${topFile}`);
        }

        const walkBrowserFiles = (relDir) => {
            const absDir = path.join(root, relDir);
            for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
                const childRel = `${relDir}/${entry.name}`;
                if (entry.isDirectory()) {
                    walkBrowserFiles(childRel);
                } else if (
                    !entry.name.endsWith('.test.js') &&
                    !entry.name.endsWith('.md') &&
                    childRel !== 'src/utils/cli-host.js'
                ) {
                    assert.ok(precacheSet.has(`./${childRel}`), `sw.js PRECACHE_URLS missing ./${childRel}`);
                }
            }
        };
        walkBrowserFiles('src');
        walkBrowserFiles('themes');
        walkBrowserFiles('vendor');
    });

    it('implements the two-state dark mode toggle over a three-state system/override model', () => {
        // Scenario 1 from https://lea.verou.me/blog/2026/dark-mode-toggles/ :
        // 1. OS is light, nothing stored -> follows OS (light), meta = "light dark"
        let os = 'light';
        let stored = null;
        assert.strictEqual(resolveActiveScheme({ storedScheme: stored, systemScheme: os }), 'light');
        assert.strictEqual(metaColorSchemeContent(stored), 'light dark');

        // 2. User toggles -> target is dark (!== OS light) -> stores 'dark'
        stored = computeNextStoredScheme({ storedScheme: stored, systemScheme: os });
        assert.strictEqual(stored, 'dark');
        assert.strictEqual(resolveActiveScheme({ storedScheme: stored, systemScheme: os }), 'dark');
        assert.strictEqual(metaColorSchemeContent(stored), 'dark');

        // 3. OS switches to dark -> stored override ('dark') is KEPT (not cleared!)
        os = 'dark';
        assert.strictEqual(stored, 'dark');
        assert.strictEqual(resolveActiveScheme({ storedScheme: stored, systemScheme: os }), 'dark');

        // 4. OS switches back to light -> page stays dark because override was kept
        os = 'light';
        assert.strictEqual(resolveActiveScheme({ storedScheme: stored, systemScheme: os }), 'dark');

        // 5. User toggles -> target is light (=== OS light) -> override removed (null), follows OS again
        stored = computeNextStoredScheme({ storedScheme: stored, systemScheme: os });
        assert.strictEqual(stored, null);
        assert.strictEqual(resolveActiveScheme({ storedScheme: stored, systemScheme: os }), 'light');
        assert.strictEqual(metaColorSchemeContent(stored), 'light dark');
    });
});
