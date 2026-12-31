import JSZip from '../../vendor/jszip.js';
import { dbService } from '../db.js';
import { DataImporter, computeSha256Hex } from '../services/data-importer.js';
import {
    compareArchiveEntryOrder,
    isSupportedArchiveEntry,
    MAX_ARCHIVE_ENTRY_BYTES
} from '../utils/archive-filter.js';
import { decodeImportBytes } from '../utils/file-decoder.js';

/**
 * Background Web Worker that offloads the entire import pipeline off the UI thread:
 * - `.zip` extraction & binary entry filtering (`JSZip`)
 * - `.gz` decompression & UTF-8 / UTF-16 / Windows-1252 text decoding
 * - SHA-256 hashing, CSV/JSON/ICS parsing, format detection, and row mapping
 * - Full WebAssembly SQLite transaction commits, integrity verification, and DB export
 */

async function readDescriptorBytes(desc) {
    if (desc.bytes instanceof Uint8Array) return desc.bytes;
    if (desc.buffer instanceof ArrayBuffer) return new Uint8Array(desc.buffer);
    if (desc.blob && typeof desc.blob.arrayBuffer === 'function') {
        return new Uint8Array(await desc.blob.arrayBuffer());
    }
    throw new Error(`Unable to read bytes for ${desc.name || 'file'}`);
}

async function handleImportBatch({ id, dbBytes, files, options }) {
    const importOpts = options || {};
    const initialBytes = dbBytes && dbBytes.byteLength > 0 ? dbBytes : null;
    await dbService.connectBytes(initialBytes);
    await dbService.ensureInitialized();

    let dbModified = !initialBytes;
    const workQueue = [];

    try {
        for (const desc of files || []) {
            const rawName = desc.name || 'unknown';
            if (rawName.toLowerCase().endsWith('.zip')) {
                self.postMessage({ id, type: 'zip-start', filename: rawName });
                try {
                    const zipBytes = await readDescriptorBytes(desc);
                    const zip = await JSZip.loadAsync(zipBytes);
                    let extractedCount = 0;
                    let skippedBinaryCount = 0;

                    const entries = Object.values(zip.files)
                        .filter(entry => !entry.dir)
                        .sort((a, b) => compareArchiveEntryOrder(a.name, b.name));

                    for (const entry of entries) {
                        if (!isSupportedArchiveEntry(entry.name)) {
                            skippedBinaryCount++;
                            continue;
                        }
                        const uncompressedSize = entry._data && typeof entry._data.uncompressedSize === 'number'
                            ? entry._data.uncompressedSize
                            : 0;
                        if (uncompressedSize > MAX_ARCHIVE_ENTRY_BYTES) {
                            self.postMessage({
                                id,
                                type: 'zip-entry-oversized',
                                filename: entry.name
                            });
                            continue;
                        }
                        workQueue.push({
                            name: entry.name,
                            getBytes: () => entry.async('uint8array')
                        });
                        extractedCount++;
                    }

                    self.postMessage({
                        id,
                        type: 'zip-done',
                        filename: rawName,
                        extractedCount,
                        skippedBinaryCount
                    });
                } catch (err) {
                    self.postMessage({
                        id,
                        type: 'zip-error',
                        filename: rawName,
                        error: err && err.message ? err.message : String(err)
                    });
                }
            } else {
                workQueue.push({
                    name: rawName,
                    getBytes: () => readDescriptorBytes(desc)
                });
            }
        }

        workQueue.sort((a, b) => compareArchiveEntryOrder(a.name, b.name));
        const totalFiles = workQueue.length;
        self.postMessage({ id, type: 'queue-ready', totalFiles });

        for (let i = 0; i < totalFiles; i++) {
            const item = workQueue[i];
            workQueue[i] = null; // Release closure reference promptly after consumption

            self.postMessage({
                id,
                type: 'file-start',
                index: i,
                totalFiles,
                filename: item.name
            });

            try {
                const rawBytes = await item.getBytes();
                const { filename: effectiveName, text, utf8Bytes } = await decodeImportBytes(rawBytes, item.name);

                let result = null;
                const sha256 = await computeSha256Hex(utf8Bytes || text);

                if (importOpts.skipUnchangedFiles && !importOpts.demo && sha256 && dbService.getTables().includes('import_batches')) {
                    const prior = dbService.query(
                        'SELECT id, provider, rows_processed FROM import_batches WHERE sha256 = ? AND errors_count = 0 LIMIT 1',
                        [sha256]
                    );
                    const forcedSource = importOpts.customMapping
                        ? (String(importOpts.customMapping.source || 'custom_csv').trim() || 'custom_csv')
                        : (importOpts.provider
                            ? DataImporter.resolveProvider(importOpts.provider)?.source
                            : null);
                    if (prior.length > 0 && (!forcedSource || prior[0].provider === forcedSource)) {
                        result = {
                            success: 0,
                            skipped: 1,
                            skippedUnchanged: true,
                            errors: 0,
                            importerSource: prior[0].provider || null,
                            message: `Skipped unchanged file (${prior[0].provider || effectiveName}): ${prior[0].rows_processed} rows already imported.`
                        };
                    }
                }

                if (!result) {
                    const parsed = await DataImporter.parseAndMap(effectiveName, text, {
                        ...importOpts,
                        precomputedSha256: sha256,
                        utf8Bytes
                    });
                    if (parsed.abortedResult) {
                        result = parsed.abortedResult;
                    } else {
                        result = await DataImporter.commitParsedImport(effectiveName, parsed, {
                            ...importOpts,
                            suppressNotify: true,
                            onRowProgress: (rowsDone, rowsTotal) => {
                                if (rowsTotal >= 5000) {
                                    self.postMessage({
                                        id,
                                        type: 'row-progress',
                                        index: i,
                                        totalFiles,
                                        filename: item.name,
                                        rowsDone,
                                        rowsTotal
                                    });
                                }
                            }
                        });
                        if (result.batchId !== null || result.success > 0) {
                            dbModified = true;
                        }
                    }
                }

                self.postMessage({
                    id,
                    type: 'file-done',
                    index: i + 1,
                    totalFiles,
                    filename: item.name,
                    result
                });
            } catch (err) {
                self.postMessage({
                    id,
                    type: 'file-error',
                    index: i + 1,
                    totalFiles,
                    filename: item.name,
                    error: err && err.message ? err.message : String(err)
                });
            }
        }

        let exportedBytes = null;
        if (dbModified) {
            self.postMessage({ id, type: 'status', heading: 'Verifying & finalizing database…' });
            dbService.verifyIntegrity();
            exportedBytes = dbService.export();
        }
        dbService.close();

        if (exportedBytes) {
            self.postMessage(
                { id, type: 'batch-done', ok: true, dbModified: true, exportedBytes },
                [exportedBytes.buffer]
            );
        } else {
            self.postMessage({ id, type: 'batch-done', ok: true, dbModified: false, exportedBytes: null });
        }
    } catch (err) {
        try { dbService.close(); } catch {}
        self.postMessage({
            id,
            type: 'batch-done',
            ok: false,
            error: err && err.message ? err.message : String(err)
        });
    }
}

self.onmessage = async (event) => {
    const data = event.data || {};
    if (data.action === 'import-batch') {
        await handleImportBatch(data);
        return;
    }

    const { id, filename, content, options } = data;
    try {
        const parsed = await DataImporter.parseAndMap(filename, content, options || {});
        self.postMessage({ id, ok: true, parsed });
    } catch (err) {
        self.postMessage({ id, ok: false, error: err && err.message ? err.message : String(err) });
    }
};
