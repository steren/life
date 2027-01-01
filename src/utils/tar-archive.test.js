import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { runCli } from '../../life.js';
import { dbService } from '../db.js';
import {
    isArchiveFilename,
    isSupportedArchiveEntry,
    isTarArchiveFilename,
    isZipArchiveFilename
} from './archive-filter.js';
import { extractSingleTarEntry, extractTarArchive } from './tar-archive.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const tempDirs = [];

function makeTempDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'life-tar-test-'));
    tempDirs.push(dir);
    return dir;
}

after(() => {
    dbService.close();
    for (const dir of tempDirs) {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

function writeAscii(buf, offset, maxLen, str) {
    const bytes = encoder.encode(str);
    buf.set(bytes.subarray(0, maxLen), offset);
}

function writeOctal(buf, offset, fieldLen, value) {
    const oct = value.toString(8).padStart(fieldLen - 1, '0');
    writeAscii(buf, offset, fieldLen - 1, oct);
    buf[offset + fieldLen - 1] = 0;
}

function makeTarHeader({
    name = '',
    prefix = '',
    size = 0,
    typeFlag = '0',
    ustar = true,
    base256Size = false
}) {
    const header = new Uint8Array(512);
    writeAscii(header, 0, 100, name);
    writeOctal(header, 100, 8, 0o644);
    writeOctal(header, 108, 8, 1000);
    writeOctal(header, 116, 8, 1000);

    if (base256Size) {
        header[124] = 0x80;
        let rem = size;
        for (let i = 135; i >= 125; i--) {
            header[i] = rem % 256;
            rem = Math.floor(rem / 256);
        }
    } else {
        writeOctal(header, 124, 12, size);
    }

    writeOctal(header, 136, 12, 1735689600);
    // Fill checksum bytes with spaces first
    for (let i = 148; i < 156; i++) header[i] = 0x20;
    header[156] = typeFlag === '\0' ? 0 : typeFlag.charCodeAt(0);

    if (ustar) {
        writeAscii(header, 257, 6, 'ustar\0');
        writeAscii(header, 263, 2, '00');
        if (prefix) {
            writeAscii(header, 345, 155, prefix);
        }
    }

    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i];
    const chk = sum.toString(8).padStart(6, '0');
    writeAscii(header, 148, 6, chk);
    header[154] = 0;
    header[155] = 0x20;
    return header;
}

function pad512(bytes) {
    const rem = bytes.byteLength % 512;
    if (rem === 0) return bytes;
    const out = new Uint8Array(bytes.byteLength + (512 - rem));
    out.set(bytes, 0);
    return out;
}

function makePaxRecord(key, value) {
    const body = `${key}=${value}\n`;
    const bodyLen = encoder.encode(body).byteLength;
    let totalLen = String(bodyLen + 3).length + 1 + bodyLen;
    while (String(totalLen).length + 1 + bodyLen !== totalLen) {
        totalLen = String(totalLen).length + 1 + bodyLen;
    }
    return encoder.encode(`${totalLen} ${body}`);
}

function concatChunks(chunks) {
    const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
        out.set(c, offset);
        offset += c.byteLength;
    }
    return out;
}

describe('Streaming TAR / TAR.GZ / TGZ Archive Support', () => {
    it('identifies .tar.gz, .tgz, .tar, and .zip archive filenames while keeping nested archive entries filtered', () => {
        assert.strictEqual(isTarArchiveFilename('Takeout.tgz'), true);
        assert.strictEqual(isTarArchiveFilename('Location History takeout-2023.tar.gz'), true);
        assert.strictEqual(isTarArchiveFilename('export.TAR'), true);
        assert.strictEqual(isTarArchiveFilename('flume.csv.gz'), false);
        assert.strictEqual(isTarArchiveFilename('archive.zip'), false);

        assert.strictEqual(isZipArchiveFilename('archive.ZIP'), true);
        assert.strictEqual(isArchiveFilename('Takeout.tgz'), true);
        assert.strictEqual(isArchiveFilename('Takeout.tar.gz'), true);
        assert.strictEqual(isArchiveFilename('Takeout.zip'), true);
        assert.strictEqual(isArchiveFilename('flume.csv.gz'), false);

        // Nested archives inside an archive remain skipped as binary entries
        assert.strictEqual(isSupportedArchiveEntry('nested/backup.tar.gz'), false);
        assert.strictEqual(isSupportedArchiveEntry('nested/backup.tgz'), false);
        assert.strictEqual(isSupportedArchiveEntry('nested/backup.tar'), false);
    });

    it('extracts USTAR, PAX extended headers, GNU LongLink paths, and GNU base-256 sizes while skipping binary & oversized entries', async () => {
        const csvBytes = encoder.encode('datetime,liters\n2025-05-01 00:00:00,210.5\n');
        const jsonBytes = encoder.encode('{"semanticSegments":[]}');
        const oversizedBytes = new Uint8Array(2048);
        oversizedBytes.fill(0x41);
        const imgBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

        // 1. Directory entry ('5')
        const dirHdr = makeTarHeader({ name: 'Takeout/', size: 0, typeFlag: '5' });

        // 2. USTAR prefix + name
        const ustarPrefix = 'Takeout/Location History/Semantic Location History/2025';
        const ustarHdr = makeTarHeader({
            prefix: ustarPrefix,
            name: '2025_MAY.json',
            size: jsonBytes.byteLength
        });

        // 3. PAX extended header ('x') with UTF-8 accented >100-char path
        const paxPath = 'Takeout/Historique des positions/Données détaillées/2025_Été_flume_export_très_long_nom_de_fichier_1234567890.csv';
        const paxPayload = concatChunks([
            makePaxRecord('path', paxPath),
            makePaxRecord('size', String(csvBytes.byteLength))
        ]);
        const paxHdr = makeTarHeader({ name: 'PaxHeaders.0/flume.csv', size: paxPayload.byteLength, typeFlag: 'x' });
        const paxFileHdr = makeTarHeader({ name: 'truncated.csv', size: 0 }); // Overridden by PAX size & path

        // 4. GNU LongLink ('L') + GNU base-256 binary size
        const gnuLongPath = './Takeout/' + 'deep_folder/'.repeat(10) + 'notes.json';
        const gnuNameBytes = encoder.encode(gnuLongPath + '\0');
        const gnuLHdr = makeTarHeader({ name: '././@LongLink', size: gnuNameBytes.byteLength, typeFlag: 'L' });
        const gnuFileHdr = makeTarHeader({
            name: 'short.json',
            size: jsonBytes.byteLength,
            base256Size: true
        });

        // 5. Binary image entry (filtered out)
        const imgHdr = makeTarHeader({ name: 'Takeout/photo.png', size: imgBytes.byteLength });

        // 6. Oversized entry (> custom maxEntryBytes = 1024)
        const bigHdr = makeTarHeader({ name: 'Takeout/Records.json', size: oversizedBytes.byteLength });

        // GNU tar 10 KB trailing zero padding (20 blocks)
        const eofBlocks = new Uint8Array(512 * 20);

        const rawTar = concatChunks([
            dirHdr,
            ustarHdr, pad512(jsonBytes),
            paxHdr, pad512(paxPayload), paxFileHdr, pad512(csvBytes),
            gnuLHdr, pad512(gnuNameBytes), gnuFileHdr, pad512(jsonBytes),
            imgHdr, pad512(imgBytes),
            bigHdr, pad512(oversizedBytes),
            eofBlocks
        ]);

        const tgzBytes = new Uint8Array(zlib.gzipSync(rawTar));

        // Feed in tiny 137-byte chunks to exercise chunk boundary reassembly & streaming skips
        let pos = 0;
        const chunkedStream = new ReadableStream({
            pull(controller) {
                if (pos >= tgzBytes.byteLength) {
                    controller.close();
                    return;
                }
                const next = Math.min(tgzBytes.byteLength, pos + 137);
                controller.enqueue(tgzBytes.subarray(pos, next));
                pos = next;
            }
        });

        const oversizedSeen = [];
        const result = await extractTarArchive(chunkedStream, {
            maxEntryBytes: 1024,
            filterEntry: (name) => isSupportedArchiveEntry(name),
            onOversizedEntry: (name, size) => oversizedSeen.push({ name, size })
        });

        assert.strictEqual(result.extractedCount, 3);
        assert.strictEqual(result.skippedBinaryCount, 1);
        assert.strictEqual(result.oversizedCount, 1);
        assert.deepStrictEqual(oversizedSeen, [{ name: 'Takeout/Records.json', size: 2048 }]);

        assert.strictEqual(result.entries[0].name, `${ustarPrefix}/2025_MAY.json`);
        assert.strictEqual(decoder.decode(result.entries[0].bytes), '{"semanticSegments":[]}');

        assert.strictEqual(result.entries[1].name, paxPath);
        assert.strictEqual(decoder.decode(result.entries[1].bytes), 'datetime,liters\n2025-05-01 00:00:00,210.5\n');

        assert.strictEqual(result.entries[2].name, gnuLongPath.slice(2));
        assert.strictEqual(decoder.decode(result.entries[2].bytes), '{"semanticSegments":[]}');

        // Also test extractSingleTarEntry on uncompressed .tar bytes
        const single = await extractSingleTarEntry(rawTar, paxPath);
        assert.ok(single instanceof Uint8Array);
        assert.strictEqual(decoder.decode(single), 'datetime,liters\n2025-05-01 00:00:00,210.5\n');
    });

    it('rejects corrupt or non-tar inputs cleanly', async () => {
        const notTar = encoder.encode('this is definitely not a 512-byte tar header'.repeat(20));
        await assert.rejects(
            () => extractTarArchive(notTar),
            /Invalid tar archive header checksum/i
        );
    });

    it('imports .tgz, .tar.gz, and folders containing .tgz archives end-to-end via life.js CLI', async () => {
        const dir = makeTempDir();
        const flumeCsv = encoder.encode('datetime,liters\n2025-07-10 00:00:00,320.0\n2025-07-11 00:00:00,290.0\n');
        const timelineJson = encoder.encode(JSON.stringify({
            timelineObjects: [
                {
                    placeVisit: {
                        location: {
                            latitudeE7: 377955000,
                            longitudeE7: -1223937000,
                            placeId: 'ChIJFerryBuilding',
                            name: 'Ferry Building',
                            address: 'San Francisco, CA'
                        },
                        duration: {
                            startTimestamp: '2025-07-10T17:00:00Z',
                            endTimestamp: '2025-07-10T18:00:00Z'
                        }
                    }
                }
            ]
        }));
        const htmlBrowser = encoder.encode('<html><body>Archive Browser</body></html>');

        const rawTar = concatChunks([
            makeTarHeader({ name: 'Takeout/archive_browser.html', size: htmlBrowser.byteLength }),
            pad512(htmlBrowser),
            makeTarHeader({ name: 'Takeout/Location History/2025_JULY.json', size: timelineJson.byteLength }),
            pad512(timelineJson),
            makeTarHeader({ name: 'Takeout/Water/flume.csv', size: flumeCsv.byteLength }),
            pad512(flumeCsv),
            new Uint8Array(1024)
        ]);

        const archivesSubdir = path.join(dir, 'exports');
        fs.mkdirSync(archivesSubdir);
        const tgzPath = path.join(archivesSubdir, 'takeout-2025.tgz');
        fs.writeFileSync(tgzPath, zlib.gzipSync(rawTar));

        // 1. Direct .tgz import
        const dbPath1 = path.join(dir, 'direct.sqlite');
        const code1 = await runCli(['import', dbPath1, tgzPath, '--location', '123 Main St']);
        assert.strictEqual(code1, 0);

        await dbService.connectNode(dbPath1, { skipSchemaInit: true });
        assert.strictEqual(dbService.query('SELECT COUNT(*) AS c FROM place_visits')[0].c, 1);
        assert.strictEqual(dbService.query('SELECT name FROM place_visits')[0].name, 'Ferry Building');
        assert.strictEqual(dbService.query('SELECT COUNT(*) AS c FROM water_daily')[0].c, 2);
        dbService.close();

        // 2. Directory import containing .tgz archive + .tar.gz copy with --skip-unchanged
        const tarGzPath = path.join(archivesSubdir, 'takeout-copy.tar.gz');
        fs.copyFileSync(tgzPath, tarGzPath);
        const dbPath2 = path.join(dir, 'folder.sqlite');
        const code2 = await runCli(['import', dbPath2, archivesSubdir, '--location', '123 Main St', '--skip-unchanged']);
        assert.strictEqual(code2, 0);

        await dbService.connectNode(dbPath2, { skipSchemaInit: true });
        assert.strictEqual(dbService.query('SELECT COUNT(*) AS c FROM place_visits')[0].c, 1);
        assert.strictEqual(dbService.query('SELECT COUNT(*) AS c FROM water_daily')[0].c, 2);
        // Only 2 batches committed (second identical archive's files skipped via SHA-256)
        assert.strictEqual(dbService.query('SELECT COUNT(*) AS c FROM import_batches')[0].c, 2);
        dbService.close();
    });
});
