/**
 * Pure Web-Standard `.zip` (PKZIP + ZIP64) archive reader.
 *
 * - Zero external dependencies; uses standard `Uint8Array`, `DataView`, `Blob`, `ReadableStream`,
 *   `Response`, `DecompressionStream('deflate-raw')`, and `TextDecoder`.
 * - Random-access Central Directory parsing: reads only the trailing EOCD / ZIP64 EOCD + Central
 *   Directory from `Blob`s or CLI file handles, so multi-gigabyte archives never load into RAM
 *   and skipped binary / oversized (`> 100 MB`) entries are never read or decompressed.
 * - Supports Store (`0`) and Deflate (`8`), data-descriptor archives (`bit 3`), UTF-8 (`bit 11`),
 *   Info-ZIP Unicode Path extra fields (`0x7075`), Windows-1252 legacy filenames, ZIP64 (`> 4 GiB`
 *   sizes/offsets and `> 65,535` entries), and IEEE 802.3 CRC-32 integrity verification.
 */

const SIG_LOCAL_FILE_HEADER = 0x04034b50;
const SIG_CENTRAL_DIR_HEADER = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;

const EXTRA_ID_ZIP64 = 0x0001;
const EXTRA_ID_UNICODE_PATH = 0x7075;

const MAX_EOCD_COMMENT = 0xffff;
const EOCD_MIN_BYTES = 22;
const ZIP64_LOCATOR_BYTES = 20;
const ZIP64_EOCD_MIN_BYTES = 56;
const LOCAL_HEADER_FIXED_BYTES = 30;
const CENTRAL_HEADER_FIXED_BYTES = 46;

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });
const utf8FallbackDecoder = new TextDecoder('utf-8');

const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) {
            c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
        table[i] = c >>> 0;
    }
    return table;
})();

export function computeCrc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.byteLength; i++) {
        crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function toRandomAccessSource(input) {
    if (!input) {
        throw new Error('ZIP input is empty');
    }
    if (
        typeof input === 'object' &&
        typeof input.size === 'number' &&
        typeof input.readSlice === 'function'
    ) {
        return {
            size: input.size,
            readSlice: (offset, length) => input.readSlice(offset, length),
            streamSlice: typeof input.streamSlice === 'function'
                ? (offset, length) => input.streamSlice(offset, length)
                : null
        };
    }
    if (typeof Blob !== 'undefined' && input instanceof Blob) {
        return {
            size: input.size,
            async readSlice(offset, length) {
                if (length <= 0) return new Uint8Array(0);
                const ab = await input.slice(offset, offset + length).arrayBuffer();
                return new Uint8Array(ab);
            },
            streamSlice(offset, length) {
                return input.slice(offset, offset + length).stream();
            }
        };
    }
    if (input instanceof Uint8Array) {
        return {
            size: input.byteLength,
            async readSlice(offset, length) {
                if (length <= 0) return new Uint8Array(0);
                return input.subarray(offset, offset + length);
            },
            streamSlice: null
        };
    }
    if (input instanceof ArrayBuffer) {
        const view = new Uint8Array(input);
        return {
            size: view.byteLength,
            async readSlice(offset, length) {
                if (length <= 0) return new Uint8Array(0);
                return view.subarray(offset, offset + length);
            },
            streamSlice: null
        };
    }
    throw new Error('Unsupported ZIP archive input source');
}

function readUint64AsSafeNumber(view, byteOffset) {
    const lo = view.getUint32(byteOffset, true);
    const hi = view.getUint32(byteOffset + 4, true);
    const combined = hi * 0x100000000 + lo;
    if (!Number.isSafeInteger(combined)) {
        throw new Error('ZIP64 offset or size exceeds JavaScript safe integer range');
    }
    return combined;
}

function decodeZipFilename(rawNameBytes, isUtf8Flag, extraBytes) {
    // Check Info-ZIP Unicode Path Extra Field (0x7075) first when present
    if (extraBytes && extraBytes.byteLength >= 9) {
        const view = new DataView(extraBytes.buffer, extraBytes.byteOffset, extraBytes.byteLength);
        let pos = 0;
        while (pos + 4 <= extraBytes.byteLength) {
            const headerId = view.getUint16(pos, true);
            const dataSize = view.getUint16(pos + 2, true);
            const dataStart = pos + 4;
            const dataEnd = dataStart + dataSize;
            if (dataEnd > extraBytes.byteLength) break;

            if (headerId === EXTRA_ID_UNICODE_PATH && dataSize >= 5) {
                const version = extraBytes[dataStart];
                const expectedNameCrc = view.getUint32(dataStart + 1, true);
                if (version === 1 && computeCrc32(rawNameBytes) === expectedNameCrc) {
                    return utf8FallbackDecoder.decode(extraBytes.subarray(dataStart + 5, dataEnd));
                }
            }
            pos = dataEnd;
        }
    }

    if (isUtf8Flag) {
        return utf8FallbackDecoder.decode(rawNameBytes);
    }

    try {
        return utf8FatalDecoder.decode(rawNameBytes);
    } catch {
        try {
            return new TextDecoder('windows-1252').decode(rawNameBytes);
        } catch {
            return utf8FallbackDecoder.decode(rawNameBytes);
        }
    }
}

function normalizeZipPath(rawPath) {
    return String(rawPath || '')
        .replace(/\\/g, '/')
        .replace(/^\/+/, '');
}

function parseZip64Extra(extraBytes, { needUncompressed, needCompressed, needOffset }) {
    if (!extraBytes || extraBytes.byteLength < 4) return null;
    const view = new DataView(extraBytes.buffer, extraBytes.byteOffset, extraBytes.byteLength);
    let pos = 0;

    while (pos + 4 <= extraBytes.byteLength) {
        const headerId = view.getUint16(pos, true);
        const dataSize = view.getUint16(pos + 2, true);
        const dataStart = pos + 4;
        const dataEnd = dataStart + dataSize;
        if (dataEnd > extraBytes.byteLength) break;

        if (headerId === EXTRA_ID_ZIP64) {
            let cursor = dataStart;
            const out = {};
            if (needUncompressed && cursor + 8 <= dataEnd) {
                out.uncompressedSize = readUint64AsSafeNumber(view, cursor);
                cursor += 8;
            }
            if (needCompressed && cursor + 8 <= dataEnd) {
                out.compressedSize = readUint64AsSafeNumber(view, cursor);
                cursor += 8;
            }
            if (needOffset && cursor + 8 <= dataEnd) {
                out.localHeaderOffset = readUint64AsSafeNumber(view, cursor);
                cursor += 8;
            }
            return out;
        }
        pos = dataEnd;
    }
    return null;
}

async function inflateRawDeflateStream(byteStream, expectedSize) {
    if (typeof DecompressionStream === 'undefined') {
        throw new Error('Deflate decompression is not supported in this runtime');
    }
    const decompressedStream = byteStream.pipeThrough(new DecompressionStream('deflate-raw'));
    const reader = decompressedStream.getReader();

    if (expectedSize >= 0 && expectedSize <= 128 * 1024 * 1024) {
        const out = new Uint8Array(expectedSize);
        let offset = 0;
        const overflow = [];
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
            if (overflow.length === 0 && offset + chunk.byteLength <= out.byteLength) {
                out.set(chunk, offset);
                offset += chunk.byteLength;
            } else {
                if (overflow.length === 0 && offset > 0) {
                    overflow.push(out.subarray(0, offset));
                }
                overflow.push(chunk);
                offset += chunk.byteLength;
            }
        }
        if (overflow.length === 0) {
            return offset === out.byteLength ? out : out.slice(0, offset);
        }
        const merged = new Uint8Array(offset);
        let writePos = 0;
        for (const c of overflow) {
            merged.set(c, writePos);
            writePos += c.byteLength;
        }
        return merged;
    }

    const ab = await new Response(decompressedStream).arrayBuffer();
    return new Uint8Array(ab);
}

/**
 * Opens a `.zip` (or ZIP64) archive from a `Blob`, `File`, `Uint8Array`, `ArrayBuffer`, or
 * random-access reader (`{ size, readSlice(offset, length) }`) and parses its Central Directory.
 *
 * @param {Blob|Uint8Array|ArrayBuffer|{size: number, readSlice: Function}} input
 * @returns {Promise<{
 *   entries: Array<{
 *     name: string,
 *     dir: boolean,
 *     compressedSize: number,
 *     uncompressedSize: number,
 *     compressionMethod: number,
 *     crc32: number,
 *     extract: () => Promise<Uint8Array>
 *   }>,
 *   getEntry: (name: string) => object|null
 * }>}
 */
export async function openZipArchive(input) {
    const source = toRandomAccessSource(input);
    const totalSize = source.size;
    if (totalSize < EOCD_MIN_BYTES) {
        throw new Error('Invalid ZIP archive: file is too small');
    }

    const tailSize = Math.min(totalSize, EOCD_MIN_BYTES + MAX_EOCD_COMMENT + ZIP64_LOCATOR_BYTES);
    const tailOffset = totalSize - tailSize;
    const tailBytes = await source.readSlice(tailOffset, tailSize);
    const tailView = new DataView(tailBytes.buffer, tailBytes.byteOffset, tailBytes.byteLength);

    let eocdRelPos = -1;
    let fallbackEocdRelPos = -1;
    for (let pos = tailBytes.byteLength - EOCD_MIN_BYTES; pos >= 0; pos--) {
        if (tailView.getUint32(pos, true) === SIG_EOCD) {
            const commentLen = tailView.getUint16(pos + 20, true);
            if (pos + EOCD_MIN_BYTES + commentLen === tailBytes.byteLength) {
                eocdRelPos = pos;
                break;
            }
            if (fallbackEocdRelPos === -1) {
                fallbackEocdRelPos = pos;
            }
        }
    }
    if (eocdRelPos === -1) {
        eocdRelPos = fallbackEocdRelPos;
    }
    if (eocdRelPos === -1) {
        throw new Error('Invalid ZIP archive: End of Central Directory record not found');
    }

    const diskNum = tailView.getUint16(eocdRelPos + 4, true);
    const cdDiskNum = tailView.getUint16(eocdRelPos + 6, true);
    if (diskNum !== cdDiskNum && diskNum !== 0xffff && cdDiskNum !== 0xffff) {
        throw new Error('Multi-disk split ZIP archives are not supported');
    }

    let expectedEntries = tailView.getUint16(eocdRelPos + 10, true);
    let cdSize = tailView.getUint32(eocdRelPos + 12, true);
    let cdOffset = tailView.getUint32(eocdRelPos + 16, true);

    const eocdAbsOffset = tailOffset + eocdRelPos;
    let cdEndBound = eocdAbsOffset;

    // Check for ZIP64 End of Central Directory Locator 20 bytes immediately preceding EOCD
    if (eocdAbsOffset >= ZIP64_LOCATOR_BYTES) {
        let locView = null;
        let locPos = 0;
        if (eocdRelPos >= ZIP64_LOCATOR_BYTES) {
            locView = tailView;
            locPos = eocdRelPos - ZIP64_LOCATOR_BYTES;
        } else {
            const locBytes = await source.readSlice(eocdAbsOffset - ZIP64_LOCATOR_BYTES, ZIP64_LOCATOR_BYTES);
            locView = new DataView(locBytes.buffer, locBytes.byteOffset, locBytes.byteLength);
            locPos = 0;
        }

        if (locView.getUint32(locPos, true) === SIG_ZIP64_LOCATOR) {
            const totalDisks = locView.getUint32(locPos + 16, true);
            if (totalDisks > 1) {
                throw new Error('Multi-disk split ZIP64 archives are not supported');
            }
            const zip64EocdOffset = readUint64AsSafeNumber(locView, locPos + 8);
            if (zip64EocdOffset + ZIP64_EOCD_MIN_BYTES > totalSize) {
                throw new Error('Invalid ZIP64 archive: EOCD offset out of bounds');
            }
            const z64Bytes = await source.readSlice(zip64EocdOffset, ZIP64_EOCD_MIN_BYTES);
            const z64View = new DataView(z64Bytes.buffer, z64Bytes.byteOffset, z64Bytes.byteLength);
            if (z64View.getUint32(0, true) !== SIG_ZIP64_EOCD) {
                throw new Error('Invalid ZIP64 archive: missing ZIP64 EOCD signature');
            }
            const z64Disk = z64View.getUint32(16, true);
            const z64CdDisk = z64View.getUint32(20, true);
            if (z64Disk !== z64CdDisk) {
                throw new Error('Multi-disk split ZIP64 archives are not supported');
            }
            expectedEntries = readUint64AsSafeNumber(z64View, 32);
            cdSize = readUint64AsSafeNumber(z64View, 40);
            cdOffset = readUint64AsSafeNumber(z64View, 48);
            cdEndBound = zip64EocdOffset;
        }
    }

    if (cdSize < 0 || cdOffset < 0 || cdOffset + cdSize > totalSize) {
        throw new Error('Invalid ZIP archive: Central Directory bounds exceed file size');
    }

    // Detect optional archive preamble / SFX byte skew when cdOffset + cdSize != cdEndBound
    let archiveSkew = 0;
    if (cdSize > 0 && cdOffset + cdSize < cdEndBound) {
        const probe = await source.readSlice(cdOffset, Math.min(4, cdSize));
        const probeSig = probe.byteLength === 4
            ? new DataView(probe.buffer, probe.byteOffset, 4).getUint32(0, true)
            : 0;
        if (probeSig !== SIG_CENTRAL_DIR_HEADER) {
            const candidateSkew = cdEndBound - (cdOffset + cdSize);
            if (candidateSkew > 0 && cdOffset + candidateSkew + cdSize <= totalSize) {
                archiveSkew = candidateSkew;
            }
        }
    }

    const cdBytes = cdSize > 0 ? await source.readSlice(cdOffset + archiveSkew, cdSize) : new Uint8Array(0);
    const cdView = new DataView(cdBytes.buffer, cdBytes.byteOffset, cdBytes.byteLength);

    const entries = [];
    const byName = new Map();
    let pos = 0;

    while (pos + CENTRAL_HEADER_FIXED_BYTES <= cdBytes.byteLength) {
        const sig = cdView.getUint32(pos, true);
        if (sig !== SIG_CENTRAL_DIR_HEADER) {
            throw new Error('Invalid ZIP archive: corrupt Central Directory entry signature');
        }

        const versionMadeBy = cdView.getUint16(pos + 4, true);
        const flags = cdView.getUint16(pos + 8, true);
        const compressionMethod = cdView.getUint16(pos + 10, true);
        const crc32 = cdView.getUint32(pos + 16, true);
        let compressedSize = cdView.getUint32(pos + 20, true);
        let uncompressedSize = cdView.getUint32(pos + 24, true);
        const nameLen = cdView.getUint16(pos + 28, true);
        const extraLen = cdView.getUint16(pos + 30, true);
        const commentLen = cdView.getUint16(pos + 32, true);
        const externalAttrs = cdView.getUint32(pos + 38, true);
        let localHeaderOffset = cdView.getUint32(pos + 42, true);

        const nameStart = pos + CENTRAL_HEADER_FIXED_BYTES;
        const extraStart = nameStart + nameLen;
        const commentStart = extraStart + extraLen;
        const nextPos = commentStart + commentLen;
        if (nextPos > cdBytes.byteLength) {
            throw new Error('Invalid ZIP archive: truncated Central Directory entry');
        }

        const rawNameBytes = cdBytes.subarray(nameStart, extraStart);
        const extraBytes = extraLen > 0 ? cdBytes.subarray(extraStart, commentStart) : null;

        const needUncompressed = uncompressedSize === 0xffffffff;
        const needCompressed = compressedSize === 0xffffffff;
        const needOffset = localHeaderOffset === 0xffffffff;
        if (needUncompressed || needCompressed || needOffset) {
            const z64 = parseZip64Extra(extraBytes, { needUncompressed, needCompressed, needOffset });
            if (!z64) {
                throw new Error('Invalid ZIP64 entry: missing ZIP64 extended information extra field');
            }
            if (needUncompressed && z64.uncompressedSize !== undefined) uncompressedSize = z64.uncompressedSize;
            if (needCompressed && z64.compressedSize !== undefined) compressedSize = z64.compressedSize;
            if (needOffset && z64.localHeaderOffset !== undefined) localHeaderOffset = z64.localHeaderOffset;
        }

        localHeaderOffset += archiveSkew;

        const isUtf8 = (flags & 0x0800) !== 0;
        const isEncrypted = (flags & 0x0001) !== 0;
        const decodedName = normalizeZipPath(decodeZipFilename(rawNameBytes, isUtf8, extraBytes));

        const hostOs = versionMadeBy >>> 8;
        const unixMode = (externalAttrs >>> 16) & 0xffff;
        const isUnixDir = hostOs === 3 && (unixMode & 0xf000) === 0x4000;
        const isUnixSymlink = hostOs === 3 && (unixMode & 0xf000) === 0xa000;
        const isDosDir = (externalAttrs & 0x10) !== 0 && uncompressedSize === 0;
        const isDir = decodedName.endsWith('/') || isUnixDir || isDosDir;

        if (!isUnixSymlink) {
            const entry = {
                name: decodedName,
                dir: isDir,
                compressedSize,
                uncompressedSize,
                compressionMethod,
                crc32,
                async extract() {
                    if (isDir) return new Uint8Array(0);
                    if (isEncrypted) {
                        throw new Error(`Encrypted ZIP entry "${decodedName}" is not supported`);
                    }
                    if (localHeaderOffset + LOCAL_HEADER_FIXED_BYTES > totalSize) {
                        throw new Error(`Invalid ZIP local header offset for "${decodedName}"`);
                    }

                    const localHdr = await source.readSlice(localHeaderOffset, LOCAL_HEADER_FIXED_BYTES);
                    if (localHdr.byteLength < LOCAL_HEADER_FIXED_BYTES) {
                        throw new Error(`Truncated ZIP local header for "${decodedName}"`);
                    }
                    const localView = new DataView(localHdr.buffer, localHdr.byteOffset, LOCAL_HEADER_FIXED_BYTES);
                    if (localView.getUint32(0, true) !== SIG_LOCAL_FILE_HEADER) {
                        throw new Error(`Invalid ZIP local file header signature for "${decodedName}"`);
                    }

                    const localNameLen = localView.getUint16(26, true);
                    const localExtraLen = localView.getUint16(28, true);
                    const dataOffset = localHeaderOffset + LOCAL_HEADER_FIXED_BYTES + localNameLen + localExtraLen;
                    if (dataOffset + compressedSize > totalSize) {
                        throw new Error(`Truncated ZIP entry payload for "${decodedName}"`);
                    }

                    let out;
                    if (uncompressedSize === 0 && compressedSize === 0) {
                        out = new Uint8Array(0);
                    } else if (compressionMethod === 0) {
                        const raw = await source.readSlice(dataOffset, compressedSize);
                        out = new Uint8Array(raw.byteLength);
                        out.set(raw);
                    } else if (compressionMethod === 8) {
                        const compStream = source.streamSlice
                            ? source.streamSlice(dataOffset, compressedSize)
                            : new Blob([await source.readSlice(dataOffset, compressedSize)]).stream();
                        out = await inflateRawDeflateStream(compStream, uncompressedSize);
                    } else {
                        throw new Error(`Unsupported ZIP compression method (${compressionMethod}) for "${decodedName}"`);
                    }

                    if (out.byteLength !== uncompressedSize) {
                        throw new Error(
                            `ZIP entry size mismatch for "${decodedName}" (expected ${uncompressedSize} bytes, got ${out.byteLength})`
                        );
                    }
                    const actualCrc = computeCrc32(out);
                    if (actualCrc !== crc32) {
                        throw new Error(
                            `ZIP CRC-32 integrity check failed for "${decodedName}" (expected 0x${crc32.toString(16)}, got 0x${actualCrc.toString(16)})`
                        );
                    }
                    return out;
                }
            };

            entries.push(entry);
            byName.set(decodedName, entry);
        }

        pos = nextPos;
    }

    if (cdSize === 0 && expectedEntries > 0) {
        throw new Error('Invalid ZIP archive: Central Directory is empty');
    }

    return {
        entries,
        getEntry(targetName) {
            return byName.get(normalizeZipPath(targetName)) || null;
        }
    };
}
