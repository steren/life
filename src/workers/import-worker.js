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

const pendingLocationResolvers = new Map();
let locationRequestSeq = 0;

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

    let dbModified = false;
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

        let batchPromptedLocation = '';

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

                const skippable = DataImporter.findSkippablePriorBatch(sha256, {
                    ...importOpts,
                    requireEnergyLocation: true
                });
                if (skippable) {
                    result = {
                        success: 0,
                        skipped: 1,
                        skippedUnchanged: true,
                        errors: 0,
                        importerSource: skippable.provider || null,
                        message: `Skipped unchanged file (${skippable.provider || effectiveName}): ${skippable.rows_processed} rows already imported.`
                    };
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
                        let fileOpts = importOpts;
                        if (DataImporter.parsedNeedsEnergyLocation(parsed, fileOpts)) {
                            let chosenLoc = batchPromptedLocation;
                            if (!chosenLoc) {
                                const requestId = `${id}-loc-${++locationRequestSeq}`;
                                const knownLocations = DataImporter.listEnergyLocationsInDb();
                                const reply = await new Promise((resolve) => {
                                    pendingLocationResolvers.set(requestId, resolve);
                                    self.postMessage({
                                        id,
                                        type: 'need-location',
                                        requestId,
                                        filename: item.name,
                                        importerName: parsed.importerName,
                                        importerSource: parsed.importerSource,
                                        knownLocations,
                                        remainingFiles: Math.max(0, totalFiles - i - 1)
                                    });
                                });
                                if (reply.cancelled || !reply.location) {
                                    result = {
                                        batchId: null,
                                        importerName: parsed.importerName,
                                        importerSource: parsed.importerSource,
                                        success: 0,
                                        skipped: 0,
                                        errors: 1,
                                        errorDetails: ['Skipped because no property/meter location was provided.'],
                                        reason: 'location_required',
                                        message: `Not imported — "${effectiveName}" requires a property/meter location.`
                                    };
                                } else {
                                    chosenLoc = reply.location;
                                    if (reply.applyToRemaining) {
                                        batchPromptedLocation = chosenLoc;
                                    }
                                }
                            }
                            if (chosenLoc) {
                                fileOpts = {
                                    ...fileOpts,
                                    location: chosenLoc,
                                    customMapping: fileOpts.customMapping
                                        ? { ...fileOpts.customMapping, defaultLocation: chosenLoc }
                                        : null
                                };
                            }
                        }

                        if (!result) {
                            result = await DataImporter.commitParsedImport(effectiveName, parsed, {
                                ...fileOpts,
                                requireEnergyLocation: true,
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
    if (data.action === 'provide-location') {
        const resolver = pendingLocationResolvers.get(data.requestId);
        if (resolver) {
            pendingLocationResolvers.delete(data.requestId);
            resolver({
                location: DataImporter.normalizeEnergyLocation(data.location),
                applyToRemaining: Boolean(data.applyToRemaining),
                cancelled: Boolean(data.cancelled)
            });
        }
        return;
    }
    if (data.action === 'import-batch') {
        try {
            await handleImportBatch(data);
        } finally {
            const prefix = `${data.id}-loc-`;
            for (const key of pendingLocationResolvers.keys()) {
                if (String(key).startsWith(prefix)) {
                    pendingLocationResolvers.delete(key);
                }
            }
        }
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
