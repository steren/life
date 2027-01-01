import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { runCli } from '../../life.js';
import { dbService } from '../db.js';
import { computeCrc32, openZipArchive } from './zip-archive.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const tempDirs = [];

function makeTempDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'life-zip-test-'));
    tempDirs.push(dir);
    return dir;
}

after(() => {
    dbService.close();
    for (const dir of tempDirs) {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

function concatBytes(parts) {
    const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
        out.set(p, offset);
        offset += p.byteLength;
    }
    return out;
}

/**
 * Builds a custom PKZIP or ZIP64 byte buffer from entry specs to test Store (0),
 * Deflate (8), bit-3 data descriptors, differing local vs central extra lengths,
 * Info-ZIP 0x7075 Unicode Path, Windows-1252 names, archive comments, and ZIP64 records.
 */
function buildSyntheticZip(specs, { zip64 = false, comment = '' } = {}) {
    const localChunks = [];
    const centralChunks = [];
    let offset = 0;

    for (const spec of specs) {
        const rawPayload = spec.bytes instanceof Uint8Array
            ? spec.bytes
            : encoder.encode(spec.text || '');
        const isDir = Boolean(spec.dir);
        const method = isDir ? 0 : (spec.method ?? 8);
        const compressed = method === 8
            ? new Uint8Array(zlib.deflateRawSync(rawPayload))
            : rawPayload;
        const crc = spec.corruptCrc ? ((computeCrc32(rawPayload) ^ 0xdeadbeef) >>> 0) : computeCrc32(rawPayload);
        const flags = spec.flags ?? 0x0800; // UTF-8 by default
        const useDataDescriptor = (flags & 0x0008) !== 0;

        const nameBytes = spec.rawNameBytes || encoder.encode(spec.name);
        const localExtra = spec.localExtra || new Uint8Array(0);
        let cdExtra = spec.cdExtra || new Uint8Array(0);

        if (zip64) {
            const z64Extra = new Uint8Array(4 + 24);
            const zv = new DataView(z64Extra.buffer);
            zv.setUint16(0, 0x0001, true);
            zv.setUint16(2, 24, true);
            zv.setBigUint64(4, BigInt(rawPayload.byteLength), true);
            zv.setBigUint64(12, BigInt(compressed.byteLength), true);
            zv.setBigUint64(20, BigInt(offset), true);
            cdExtra = concatBytes([cdExtra, z64Extra]);
        }

        // Local File Header (30 bytes + name + localExtra)
        const lfh = new Uint8Array(30 + nameBytes.byteLength + localExtra.byteLength);
        const lv = new DataView(lfh.buffer);
        lv.setUint32(0, 0x04034b50, true);
        lv.setUint16(4, zip64 ? 45 : 20, true);
        lv.setUint16(6, flags, true);
        lv.setUint16(8, method, true);
        lv.setUint32(14, useDataDescriptor ? 0 : crc, true);
        lv.setUint32(18, useDataDescriptor ? 0 : compressed.byteLength, true);
        lv.setUint32(22, useDataDescriptor ? 0 : rawPayload.byteLength, true);
        lv.setUint16(26, nameBytes.byteLength, true);
        lv.setUint16(28, localExtra.byteLength, true);
        lfh.set(nameBytes, 30);
        lfh.set(localExtra, 30 + nameBytes.byteLength);

        localChunks.push(lfh, compressed);

        let ddBytes = 0;
        if (useDataDescriptor) {
            const dd = new Uint8Array(16);
            const dv = new DataView(dd.buffer);
            dv.setUint32(0, 0x08074b50, true);
            dv.setUint32(4, crc, true);
            dv.setUint32(8, compressed.byteLength, true);
            dv.setUint32(12, rawPayload.byteLength, true);
            localChunks.push(dd);
            ddBytes = 16;
        }

        // Central Directory Header (46 bytes + name + cdExtra)
        const cdh = new Uint8Array(46 + nameBytes.byteLength + cdExtra.byteLength);
        const cv = new DataView(cdh.buffer);
        cv.setUint32(0, 0x02014b50, true);
        cv.setUint16(4, (3 << 8) | (zip64 ? 45 : 20), true); // UNIX host OS
        cv.setUint16(6, zip64 ? 45 : 20, true);
        cv.setUint16(8, flags, true);
        cv.setUint16(10, method, true);
        cv.setUint32(16, crc, true);
        cv.setUint32(20, zip64 ? 0xffffffff : compressed.byteLength, true);
        cv.setUint32(24, zip64 ? 0xffffffff : rawPayload.byteLength, true);
        cv.setUint16(28, nameBytes.byteLength, true);
        cv.setUint16(30, cdExtra.byteLength, true);
        cv.setUint16(32, 0, true);
        cv.setUint32(38, isDir ? ((0o040755 << 16) >>> 0) : ((0o100644 << 16) >>> 0), true);
        cv.setUint32(42, zip64 ? 0xffffffff : offset, true);
        cdh.set(nameBytes, 46);
        cdh.set(cdExtra, 46 + nameBytes.byteLength);
        centralChunks.push(cdh);

        offset += lfh.byteLength + compressed.byteLength + ddBytes;
    }

    const cdStart = offset;
    const cdBuf = concatBytes(centralChunks);
    const tailChunks = [cdBuf];

    if (zip64) {
        const z64EocdOffset = cdStart + cdBuf.byteLength;
        const z64Eocd = new Uint8Array(56);
        const zev = new DataView(z64Eocd.buffer);
        zev.setUint32(0, 0x06064b50, true);
        zev.setBigUint64(4, 44n, true);
        zev.setUint16(12, 45, true);
        zev.setUint16(14, 45, true);
        zev.setUint32(16, 0, true);
        zev.setUint32(20, 0, true);
        zev.setBigUint64(24, BigInt(specs.length), true);
        zev.setBigUint64(32, BigInt(specs.length), true);
        zev.setBigUint64(40, BigInt(cdBuf.byteLength), true);
        zev.setBigUint64(48, BigInt(cdStart), true);

        const z64Loc = new Uint8Array(20);
        const zlv = new DataView(z64Loc.buffer);
        zlv.setUint32(0, 0x07064b50, true);
        zlv.setUint32(4, 0, true);
        zlv.setBigUint64(8, BigInt(z64EocdOffset), true);
        zlv.setUint32(16, 1, true);

        tailChunks.push(z64Eocd, z64Loc);
    }

    const commentBytes = encoder.encode(comment);
    const eocd = new Uint8Array(22 + commentBytes.byteLength);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, zip64 ? 0xffff : specs.length, true);
    ev.setUint16(10, zip64 ? 0xffff : specs.length, true);
    ev.setUint32(12, zip64 ? 0xffffffff : cdBuf.byteLength, true);
    ev.setUint32(16, zip64 ? 0xffffffff : cdStart, true);
    ev.setUint16(20, commentBytes.byteLength, true);
    eocd.set(commentBytes, 22);
    tailChunks.push(eocd);

    return concatBytes([...localChunks, ...tailChunks]);
}

describe('Zero-Dependency ZIP & ZIP64 Archive Reader', () => {
    it('reads Store (0), Deflate (8), bit-3 data descriptors, differing extra lengths, Unicode 0x7075, and Windows-1252 names', async () => {
        // Info-ZIP 0x7075 Unicode Path extra field overriding ASCII fallback name
        const fallbackAscii = encoder.encode('Takeout/releve_fallback.csv');
        const unicodeReal = encoder.encode('Takeout/Société Générale/relevé_été.csv');
        const unicodeExtra = new Uint8Array(4 + 5 + unicodeReal.byteLength);
        const uv = new DataView(unicodeExtra.buffer);
        uv.setUint16(0, 0x7075, true);
        uv.setUint16(2, 5 + unicodeReal.byteLength, true);
        unicodeExtra[4] = 1;
        uv.setUint32(5, computeCrc32(fallbackAscii), true);
        unicodeExtra.set(unicodeReal, 9);

        // Windows-1252 filename without bit 11: "Takeout/café.json" (0xe9 = 'é')
        const win1252Name = new Uint8Array([
            ...encoder.encode('Takeout/caf'),
            0xe9,
            ...encoder.encode('.json')
        ]);

        const zipBytes = buildSyntheticZip([
            { name: 'Takeout/', dir: true },
            {
                name: 'Takeout/Timeline/Timeline.json',
                text: '{"semanticSegments":[]}',
                method: 8,
                flags: 0x0808, // UTF-8 + Data Descriptor (Spotify / Google Takeout style)
                localExtra: new Uint8Array(28),
                cdExtra: new Uint8Array(84) // Differing local vs CD extra lengths
            },
            {
                name: 'Takeout/empty.csv',
                text: '',
                method: 0,
                flags: 0
            },
            {
                rawNameBytes: fallbackAscii,
                text: 'date;montant\n2025-07-01;-12,50\n',
                method: 8,
                flags: 0,
                cdExtra: unicodeExtra
            },
            {
                rawNameBytes: win1252Name,
                text: '{"ok":true}',
                method: 0,
                flags: 0
            }
        ], { comment: 'Exported archive comment with PK\x05\x06 decoy inside text' });

        // Read via Blob to exercise random-access blob.slice() + streamSlice()
        const zip = await openZipArchive(new Blob([zipBytes]));
        assert.strictEqual(zip.entries.length, 5);
        assert.strictEqual(zip.entries[0].dir, true);

        const timeline = zip.getEntry('Takeout/Timeline/Timeline.json');
        assert.ok(timeline);
        assert.strictEqual(decoder.decode(await timeline.extract()), '{"semanticSegments":[]}');

        const empty = zip.getEntry('Takeout/empty.csv');
        assert.strictEqual((await empty.extract()).byteLength, 0);

        const unicodeEntry = zip.getEntry('Takeout/Société Générale/relevé_été.csv');
        assert.ok(unicodeEntry);
        assert.match(decoder.decode(await unicodeEntry.extract()), /-12,50/);

        const winEntry = zip.getEntry('Takeout/café.json');
        assert.ok(winEntry);
        assert.strictEqual(decoder.decode(await winEntry.extract()), '{"ok":true}');
    });

    it('supports ZIP64 Central Directory records and skips unread entries without touching their byte ranges', async () => {
        const zipBytes = buildSyntheticZip([
            { name: 'Takeout/huge_skipped.bin', bytes: new Uint8Array(120000), method: 0 },
            { name: 'Takeout/small.csv', text: 'datetime,liters\n2025-08-01 00:00:00,195.0\n', method: 8 }
        ], { zip64: true });

        const readRanges = [];
        const trackedReader = {
            size: zipBytes.byteLength,
            async readSlice(offset, length) {
                readRanges.push([offset, offset + length]);
                return zipBytes.subarray(offset, offset + length);
            }
        };

        const zip = await openZipArchive(trackedReader);
        assert.strictEqual(zip.entries.length, 2);
        assert.strictEqual(zip.entries[0].uncompressedSize, 120000);

        // Extract only small.csv; huge_skipped.bin's leading bytes (outside the 65 KB EOCD tail window) are never read
        const smallBytes = await zip.entries[1].extract();
        assert.match(decoder.decode(smallBytes), /195\.0/);

        const untouchedOffset = 10000;
        const touchedLeadingSkippedPayload = readRanges.some(([s, e]) => s <= untouchedOffset && e > untouchedOffset);
        assert.strictEqual(touchedLeadingSkippedPayload, false);
    });

    it('detects CRC-32 corruption, encrypted entries, and non-ZIP files', async () => {
        const badCrcZip = buildSyntheticZip([
            { name: 'corrupt.csv', text: 'a,b\n1,2\n', method: 8, corruptCrc: true }
        ]);
        const parsedBad = await openZipArchive(badCrcZip);
        await assert.rejects(
            () => parsedBad.entries[0].extract(),
            /CRC-32 integrity check failed/i
        );

        const encryptedZip = buildSyntheticZip([
            { name: 'secret.csv', text: 'a,b\n1,2\n', method: 0, flags: 0x0001 }
        ]);
        const parsedEnc = await openZipArchive(encryptedZip);
        await assert.rejects(
            () => parsedEnc.entries[0].extract(),
            /Encrypted ZIP entry/i
        );

        await assert.rejects(
            () => openZipArchive(encoder.encode('not a zip file at all — plain text payload')),
            /End of Central Directory record not found/i
        );
    });

    it('imports .zip archives end-to-end via life.js CLI without JSZip', async () => {
        const dir = makeTempDir();
        const zipBytes = buildSyntheticZip([
            { name: 'Takeout/archive_browser.html', text: '<html></html>', method: 8 },
            { name: 'Takeout/flume.csv', text: 'datetime,liters\n2025-09-01 00:00:00,410.25\n', method: 8, flags: 0x0808 }
        ]);

        const zipPath = path.join(dir, 'export.zip');
        fs.writeFileSync(zipPath, zipBytes);
        const dbPath = path.join(dir, 'life.sqlite');

        const code = await runCli(['import', dbPath, zipPath, '--location', '456 Oak Ave']);
        assert.strictEqual(code, 0);

        await dbService.connectNode(dbPath, { skipSchemaInit: true });
        const rows = dbService.query('SELECT date, location, usage_liters FROM water_daily');
        assert.strictEqual(rows.length, 1);
        assert.strictEqual(rows[0].date, '2025-09-01');
        assert.strictEqual(rows[0].location, '456 Oak Ave');
        assert.strictEqual(rows[0].usage_liters, 410.25);
        dbService.close();
    });
});
