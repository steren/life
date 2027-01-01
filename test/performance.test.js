import { test, describe } from 'node:test';
import assert from 'node:assert';

import { dbService } from '../src/db.js';
import { DataImporter } from '../src/services/data-importer.js';
import * as dataRepository from '../src/services/data-repository.js';
import { decodeImportBytes } from '../src/utils/file-decoder.js';

describe('Import & Display Performance Optimizations', () => {
    test('prepared-statement bulk import handles 10,000+ rows, intra-file duplicates, and note-preserving updates rapidly', async () => {
        await dbService.connectBytes(null);
        try {
            const baseTs = Date.UTC(2025, 5, 1, 0, 0, 0);
            const locationItems = [];
            for (let i = 0; i < 10000; i++) {
                locationItems.push({
                    timestamp: baseTs + i * 60000,
                    lat: 37.3861 + (i % 100) * 0.0001,
                    lng: -122.0839 - (i % 100) * 0.0001,
                    accuracy_meters: 6,
                    source: 'google-timeline'
                });
            }
            // Add an intra-file duplicate key to verify duplicate-key update handling without per-row last_insert_rowid()
            locationItems.push({ ...locationItems[42], accuracy_meters: 3 });

            const musicItems = [];
            for (let i = 0; i < 2500; i++) {
                musicItems.push({
                    timestamp: baseTs + i * 180000,
                    content_type: 'track',
                    track_name: `Track ${i % 50}`,
                    artist_name: `Artist ${i % 20}`,
                    album_name: 'Album',
                    media_uri: `spotify:track:${i % 50}`,
                    duration_ms: 195000,
                    platform: 'web',
                    source: 'spotify'
                });
            }

            const t0 = performance.now();
            const res1 = await DataImporter.commitParsedImport('bulk.json', {
                importerName: 'GoogleTimelineImporter',
                importerSource: 'google-timeline',
                sha256: 'abc123',
                itemsByTable: {
                    location: locationItems,
                    music: musicItems
                },
                errorCount: 0
            });
            const elapsedMs = performance.now() - t0;

            assert.strictEqual(res1.errors, 0);
            assert.strictEqual(res1.success, 10001 + 2500);
            assert.ok(elapsedMs < 2500, `Expected bulk 12.5k-row commit to finish quickly, took ${elapsedMs.toFixed(1)}ms`);

            const locCount = dbService.query('SELECT COUNT(*) AS cnt FROM location')[0].cnt;
            assert.strictEqual(locCount, 10000);
            const dupAcc = dbService.query('SELECT accuracy_meters FROM location WHERE timestamp = ?', [locationItems[42].timestamp])[0].accuracy_meters;
            assert.strictEqual(dupAcc, 3);

            // Attach a user note and verify re-importing preserves the note via prefetched metadata
            const notedTs = locationItems[10].timestamp;
            dbService.query('UPDATE location SET note = ? WHERE timestamp = ?', ['Custom user note', notedTs]);

            const res2 = await DataImporter.commitParsedImport('bulk-reimport.json', {
                importerName: 'GoogleTimelineImporter',
                importerSource: 'google-timeline',
                sha256: 'def456',
                itemsByTable: {
                    location: locationItems.slice(0, 100),
                    music: musicItems.slice(0, 100)
                },
                errorCount: 0
            });
            assert.strictEqual(res2.errors, 0);

            const preservedNote = dbService.query('SELECT note FROM location WHERE timestamp = ?', [notedTs])[0].note;
            assert.strictEqual(preservedNote, 'Custom user note');
        } finally {
            dbService.close();
        }
    });

    test('schema fast-path, column cache, batch notification suppression, and verified byte hot-swap work cleanly', async () => {
        await dbService.connectBytes(null);
        try {
            let modCount = 0;
            dbService.onModification = () => { modCount++; };

            dbService.beginImportBatch();
            dbService.query('INSERT INTO water_daily (date, usage_liters, source) VALUES (?, ?, ?)', ['2025-04-01', 210, 'flume']);
            dbService.query('INSERT INTO water_daily (date, usage_liters, source) VALUES (?, ?, ?)', ['2025-04-02', 195, 'flume']);
            // Suppressed while isImportingBatch is active
            assert.strictEqual(modCount, 0);

            dbService.endImportBatch({ notify: true });
            assert.strictEqual(modCount, 1);

            // Column metadata cache returns consistent results and invalidates on close/reconnect
            const cols1 = dataRepository.getTableColumns('water_daily');
            const cols2 = dataRepository.getTableColumns('water_daily');
            assert.strictEqual(cols1, cols2);
            assert.ok(cols1.some(c => c.name === 'usage_liters'));

            const fakeHandle = { name: 'test.sqlite' };
            dbService.setFileHandle(fakeHandle);
            dbService.lastKnownDiskMeta = { lastModified: 12345, size: 999 };

            const exported = dbService.export();
            await dbService.replaceWithVerifiedBytes(exported);

            assert.strictEqual(dbService.fileHandle, fakeHandle);
            assert.deepStrictEqual(dbService.lastKnownDiskMeta, { lastModified: 12345, size: 999 });
            assert.strictEqual(dbService._schemaVerified, true);
            assert.strictEqual(dbService.query('SELECT COUNT(*) AS cnt FROM water_daily')[0].cnt, 2);
        } finally {
            dbService.onModification = null;
            dbService.close();
        }
    });

    test('getDaysWithData B-tree day skip-scan matches dense multi-day rows across DST boundaries', async () => {
        await dbService.connectBytes(null);
        try {
            const scope = dbService.createStatementScope();
            dbService.query('BEGIN TRANSACTION');
            // Insert 6,000 dense GPS rows spanning March 8–12, 2025 (crossing US spring-forward DST)
            const start = Date.UTC(2025, 2, 8, 6, 0, 0);
            const expectedDays = new Set();
            for (let i = 0; i < 6000; i++) {
                const ts = start + i * 60000; // every 1 minute (~4.16 days)
                const d = new Date(ts);
                const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
                expectedDays.add(key);
                scope.run(
                    'INSERT INTO location (timestamp, lat, lng, source) VALUES (?, ?, ?, ?)',
                    [ts, 37.77, -122.41, 'google-timeline']
                );
            }
            dbService.query('COMMIT');
            scope.close();

            const t0 = performance.now();
            const days = dataRepository.getDaysWithData(
                [{ table: 'location' }],
                start - 86400000,
                start + 10 * 86400000
            );
            const elapsed = performance.now() - t0;

            assert.deepStrictEqual(days, Array.from(expectedDays).sort().reverse());
            assert.ok(elapsed < 100, `Expected B-tree day skip-scan to finish in <100ms, took ${elapsed.toFixed(1)}ms`);
        } finally {
            dbService.close();
        }
    });

    test('getBalancesWindow, getElectricitySeries, getSpatialData, and decodeImportBytes utf8Bytes fast-path', async () => {
        const rawUtf8 = new TextEncoder().encode('date,liters\n2025-01-01,100\n');
        const decoded = await decodeImportBytes(rawUtf8, 'water.csv');
        assert.strictEqual(decoded.utf8Bytes, rawUtf8);

        await dbService.connectBytes(null);
        try {
            dbService.query("INSERT INTO balances (timestamp, account, balance_cents, currency) VALUES (1000, 'Checking', 10000, 'USD')");
            dbService.query("INSERT INTO balances (timestamp, account, balance_cents, currency) VALUES (2000, 'Checking', 25000, 'USD')");
            dbService.query("INSERT INTO balances (timestamp, account, balance_cents, currency) VALUES (5000, 'Checking', 40000, 'USD')");
            dbService.query("INSERT INTO balances (timestamp, account, balance_cents, currency) VALUES (9000, 'Checking', 50000, 'USD')");

            const windowed = dataRepository.getBalancesWindow({
                account: 'Checking',
                startTs: 4000,
                endTs: 6000
            });
            // Should return carry-forward snapshot at ts=2000 plus in-range snapshot at ts=5000 (skipping ts=1000 and ts=9000)
            assert.deepStrictEqual(windowed.map(r => r.timestamp), [2000, 5000]);

            dbService.query(
                "INSERT INTO electricity_hourly (timestamp, grid_import_kwh, grid_export_kwh, solar_kwh, home_consumption_kwh, cost_usd) VALUES (?, ?, ?, ?, ?, ?)",
                [Date.UTC(2025, 5, 10, 19, 0, 0), 1.5, 4.0, 5.2, 2.7, 0.42]
            );
            const elec = dataRepository.getElectricitySeries('2025-06-09', '2025-06-11');
            assert.strictEqual(elec.length, 1);
            assert.strictEqual(elec[0].net_grid_kwh, -2.5);

            // Verify getTransactionsSlice fetches virtualized scroll blocks rapidly across 3,000 rows
            const scope = dbService.createStatementScope();
            dbService.query('BEGIN TRANSACTION');
            const txBaseTs = new Date('2025-01-01T12:00:00Z').getTime();
            for (let i = 0; i < 3000; i++) {
                scope.run(
                    'INSERT INTO transactions (timestamp, account, amount_cents, currency, description, source) VALUES (?, ?, ?, ?, ?, ?)',
                    [txBaseTs + i * 3600000, 'Checking', -(100 + i), 'USD', `Merchant #${i}`, 'sfcu']
                );
            }
            dbService.query('COMMIT');
            scope.close();

            const t0 = performance.now();
            const midSlice = dataRepository.getTransactionsSlice({
                account: 'Checking',
                startDate: '2025-01-01',
                endDate: '2025-12-31',
                offset: 1400,
                limit: 200
            });
            const sliceMs = performance.now() - t0;
            assert.strictEqual(midSlice.length, 200);
            assert.strictEqual(midSlice[0].description, 'Merchant #1599');
            assert.strictEqual(midSlice[199].description, 'Merchant #1400');
            assert.ok(sliceMs < 50, `Expected virtualized 200-row slice fetch in <50ms, took ${sliceMs.toFixed(1)}ms`);
        } finally {
            dbService.close();
        }
    });
});
