import { MAX_ARCHIVE_ENTRY_BYTES } from './archive-filter.js';

/**
 * Pure Web-Standard streaming `.tar`, `.tar.gz`, and `.tgz` archive reader.
 *
 * - Zero Node.js or DOM dependencies (`ReadableStream`, `DecompressionStream`, `Blob`, `Uint8Array`, `TextDecoder`).
 * - Streams 512-byte TAR blocks directly off `DecompressionStream('gzip')` so multi-gigabyte
 *   skipped or oversized entries (such as 1.8 GB Google Takeout `Records.json` or media files)
 *   are discarded in O(1) memory without buffering the uncompressed archive.
 * - Supports POSIX.1-1988 USTAR (`name` + `prefix`), POSIX.1-2001 PAX extended headers (`x` / `g`
 *   for long UTF-8 paths and >8 GiB `size`), GNU `L` LongLink filenames, and GNU base-256 sizes.
 */

const TAR_BLOCK_SIZE = 512;
const utf8Decoder = new TextDecoder('utf-8');

function toReadableByteStream(input) {
    if (!input) {
        throw new Error('Archive input is empty');
    }
    if (typeof ReadableStream !== 'undefined' && input instanceof ReadableStream) {
        return input;
    }
    if (typeof Blob !== 'undefined' && input instanceof Blob) {
        return input.stream();
    }
    if (input instanceof Uint8Array) {
        return new Blob([input]).stream();
    }
    if (input instanceof ArrayBuffer) {
        return new Blob([new Uint8Array(input)]).stream();
    }
    if (typeof input.stream === 'function') {
        return input.stream();
    }
    throw new Error('Unsupported tar archive input source');
}

/**
 * Peeks the first 2 bytes of `rawStream`; if gzip magic bytes (`0x1f 0x8b`) are present,
 * transparently pipes the reconstructed stream through `DecompressionStream('gzip')`.
 */
async function unwrapOptionalGzipStream(rawStream) {
    const reader = rawStream.getReader();
    const headChunks = [];
    let headLen = 0;

    while (headLen < 2) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
            const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
            headChunks.push(bytes);
            headLen += bytes.byteLength;
        }
    }

    const b0 = headLen >= 1 ? headChunks[0][0] : -1;
    const b1 = headLen >= 2
        ? (headChunks[0].byteLength >= 2 ? headChunks[0][1] : headChunks[1][0])
        : -1;
    const isGzip = b0 === 0x1f && b1 === 0x8b;

    let headIdx = 0;
    const replayStream = new ReadableStream({
        async pull(controller) {
            if (headIdx < headChunks.length) {
                controller.enqueue(headChunks[headIdx++]);
                return;
            }
            const { value, done } = await reader.read();
            if (done) {
                controller.close();
                return;
            }
            if (value && value.byteLength > 0) {
                controller.enqueue(value instanceof Uint8Array ? value : new Uint8Array(value));
            }
        },
        async cancel(reason) {
            try {
                await reader.cancel(reason);
            } catch {}
        }
    });

    if (!isGzip) {
        return replayStream;
    }
    if (typeof DecompressionStream === 'undefined') {
        throw new Error('Gzip decompression is not supported in this runtime');
    }
    return replayStream.pipeThrough(new DecompressionStream('gzip'));
}

/**
 * Incremental byte reader over a `ReadableStreamDefaultReader` supporting both
 * exact byte extraction (`readExact`) and zero-allocation byte skipping (`skipExact`).
 */
class StreamByteReader {
    constructor(reader) {
        this.reader = reader;
        this.chunks = [];
        this.chunkOffset = 0;
        this.bufferedBytes = 0;
        this.done = false;
    }

    async _pullChunk() {
        if (this.done) return false;
        while (true) {
            const { value, done } = await this.reader.read();
            if (done) {
                this.done = true;
                return false;
            }
            if (value && value.byteLength > 0) {
                const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
                this.chunks.push(bytes);
                this.bufferedBytes += bytes.byteLength;
                return true;
            }
        }
    }

    /**
     * Reads up to `length` bytes. Returns `null` only on clean EOF with 0 bytes remaining;
     * throws if EOF occurs mid-record (`0 < available < length`).
     */
    async readExact(length, { allowCleanEof = false } = {}) {
        if (length === 0) return new Uint8Array(0);

        while (this.bufferedBytes < length) {
            const pulled = await this._pullChunk();
            if (!pulled) {
                if (allowCleanEof && this.bufferedBytes === 0) {
                    return null;
                }
                throw new Error('Unexpected end of tar archive');
            }
        }

        // Fast path when the requested slice sits entirely inside the front chunk
        const first = this.chunks[0];
        const firstAvail = first.byteLength - this.chunkOffset;
        if (firstAvail >= length) {
            const slice = first.slice(this.chunkOffset, this.chunkOffset + length);
            this.chunkOffset += length;
            this.bufferedBytes -= length;
            if (this.chunkOffset >= first.byteLength) {
                this.chunks.shift();
                this.chunkOffset = 0;
            }
            return slice;
        }

        const out = new Uint8Array(length);
        let written = 0;
        while (written < length) {
            const head = this.chunks[0];
            const avail = head.byteLength - this.chunkOffset;
            const take = Math.min(avail, length - written);
            out.set(head.subarray(this.chunkOffset, this.chunkOffset + take), written);
            written += take;
            this.chunkOffset += take;
            this.bufferedBytes -= take;
            if (this.chunkOffset >= head.byteLength) {
                this.chunks.shift();
                this.chunkOffset = 0;
            }
        }
        return out;
    }

    /**
     * Discards `length` bytes from the stream without allocating a destination buffer.
     */
    async skipExact(length) {
        let remaining = length;
        while (remaining > 0) {
            if (this.bufferedBytes === 0) {
                const pulled = await this._pullChunk();
                if (!pulled) {
                    throw new Error('Unexpected end of tar archive while skipping entry');
                }
            }
            const head = this.chunks[0];
            const avail = head.byteLength - this.chunkOffset;
            if (avail <= remaining) {
                remaining -= avail;
                this.bufferedBytes -= avail;
                this.chunks.shift();
                this.chunkOffset = 0;
            } else {
                this.chunkOffset += remaining;
                this.bufferedBytes -= remaining;
                remaining = 0;
            }
        }
    }

    async cancel() {
        try {
            await this.reader.cancel();
        } catch {}
    }
}

function isZeroBlock(block) {
    for (let i = 0; i < block.byteLength; i++) {
        if (block[i] !== 0) return false;
    }
    return true;
}

function decodeCString(bytes, start, length) {
    const endLimit = start + length;
    let end = start;
    while (end < endLimit && bytes[end] !== 0) {
        end++;
    }
    return utf8Decoder.decode(bytes.subarray(start, end));
}

function parseOctalField(bytes, start, length) {
    const raw = decodeCString(bytes, start, length).trim();
    if (!raw) return 0;
    const val = Number.parseInt(raw, 8);
    return Number.isFinite(val) ? val : NaN;
}

/**
 * Parses TAR 12-byte size field (`124..136`), supporting both standard ASCII octal
 * (up to 8 GiB) and GNU/STAR base-256 big-endian binary sizes (`header[124] & 0x80`).
 */
function parseTarSize(header) {
    const firstByte = header[124];
    if ((firstByte & 0x80) !== 0) {
        if ((firstByte & 0x40) !== 0) {
            return NaN; // Negative two's-complement size is invalid
        }
        let size = firstByte & 0x3f;
        for (let i = 125; i < 136; i++) {
            size = size * 256 + header[i];
        }
        return size;
    }
    return parseOctalField(header, 124, 12);
}

/**
 * Verifies the 512-byte TAR header checksum (`148..156`), accepting both unsigned
 * POSIX sums and legacy signed byte sums (SunOS / early tar implementations).
 */
function verifyHeaderChecksum(header) {
    const expected = parseOctalField(header, 148, 8);
    if (!Number.isFinite(expected)) return false;

    let unsignedSum = 0;
    let signedSum = 0;
    for (let i = 0; i < TAR_BLOCK_SIZE; i++) {
        const b = (i >= 148 && i < 156) ? 0x20 : header[i];
        unsignedSum += b;
        signedSum += b > 127 ? b - 256 : b;
    }
    return expected === unsignedSum || expected === signedSum;
}

/**
 * Parses POSIX.1-2001 PAX extended header records (`"<len> <key>=<value>\n"`).
 * Note: `<len>` in PAX specifies total byte length of the record including `<len>`, space, and `\n`.
 */
function parsePaxRecords(bytes) {
    const attrs = {};
    let pos = 0;
    const total = bytes.byteLength;

    while (pos < total) {
        // Find space separating decimal byte length from "key=value\n"
        let spaceIdx = pos;
        while (spaceIdx < total && bytes[spaceIdx] !== 0x20 && bytes[spaceIdx] !== 0x0a) {
            spaceIdx++;
        }
        if (spaceIdx >= total || bytes[spaceIdx] !== 0x20) break;

        const lenStr = utf8Decoder.decode(bytes.subarray(pos, spaceIdx)).trim();
        const recLen = Number.parseInt(lenStr, 10);
        if (!Number.isFinite(recLen) || recLen <= (spaceIdx - pos + 1) || pos + recLen > total) {
            break;
        }

        let recEnd = pos + recLen;
        const bodyEnd = bytes[recEnd - 1] === 0x0a ? recEnd - 1 : recEnd;
        const body = utf8Decoder.decode(bytes.subarray(spaceIdx + 1, bodyEnd));
        const eqIdx = body.indexOf('=');
        if (eqIdx > 0) {
            const key = body.slice(0, eqIdx);
            const val = body.slice(eqIdx + 1);
            attrs[key] = val;
        }
        pos = recEnd;
    }
    return attrs;
}

function normalizeTarEntryName(rawName) {
    return String(rawName || '')
        .replace(/\\/g, '/')
        .replace(/^(?:\.\/)+/, '')
        .replace(/^\/+/, '');
}

/**
 * Streams a `.tar`, `.tar.gz`, or `.tgz` archive and extracts matching regular files
 * whose uncompressed byte size is `<= maxEntryBytes`.
 *
 * @param {ReadableStream<Uint8Array>|Blob|Uint8Array|ArrayBuffer} input
 * @param {object} [options]
 * @param {(entryName: string) => boolean} [options.filterEntry]
 * @param {number} [options.maxEntryBytes=MAX_ARCHIVE_ENTRY_BYTES]
 * @param {(entryName: string, uncompressedSize: number) => void} [options.onOversizedEntry]
 * @param {boolean} [options.stopAfterFirstMatch=false]
 * @returns {Promise<{
 *   entries: Array<{ name: string, bytes: Uint8Array, size: number }>,
 *   extractedCount: number,
 *   skippedBinaryCount: number,
 *   oversizedCount: number
 * }>}
 */
export async function extractTarArchive(input, {
    filterEntry = null,
    maxEntryBytes = MAX_ARCHIVE_ENTRY_BYTES,
    onOversizedEntry = null,
    stopAfterFirstMatch = false
} = {}) {
    const rawStream = toReadableByteStream(input);
    const tarStream = await unwrapOptionalGzipStream(rawStream);
    const reader = new StreamByteReader(tarStream.getReader());

    const entries = [];
    let extractedCount = 0;
    let skippedBinaryCount = 0;
    let oversizedCount = 0;

    let globalPax = {};
    let nextPax = null;
    let nextGnuLongName = null;

    try {
        while (true) {
            const header = await reader.readExact(TAR_BLOCK_SIZE, { allowCleanEof: true });
            if (header === null) break;

            if (isZeroBlock(header)) {
                // Standard TAR archives end with two consecutive 512-byte zero blocks.
                // Drain/check the second zero block if present, then stop cleanly.
                const second = await reader.readExact(TAR_BLOCK_SIZE, { allowCleanEof: true });
                if (second === null || isZeroBlock(second)) {
                    break;
                }
                // Non-zero block after single zero block: fall through and validate it
                throw new Error('Invalid tar archive: unexpected data after zero block');
            }

            if (!verifyHeaderChecksum(header)) {
                throw new Error('Invalid tar archive header checksum');
            }

            const typeByte = header[156];
            const typeFlag = typeByte === 0 ? '0' : String.fromCharCode(typeByte);

            let size = parseTarSize(header);
            if (!Number.isFinite(size) || size < 0) {
                throw new Error('Invalid tar archive entry size');
            }

            const padBytes = (TAR_BLOCK_SIZE - (size % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;

            // POSIX PAX global ('g') or per-entry ('x') extended headers
            if (typeFlag === 'x' || typeFlag === 'g') {
                const paxPayload = await reader.readExact(size);
                if (padBytes > 0) await reader.skipExact(padBytes);
                const parsed = parsePaxRecords(paxPayload);
                if (typeFlag === 'g') {
                    globalPax = { ...globalPax, ...parsed };
                } else {
                    nextPax = { ...(nextPax || {}), ...parsed };
                }
                continue;
            }

            // GNU tar LongLink filename ('L') or symlink target ('K')
            if (typeFlag === 'L') {
                const nameBytes = await reader.readExact(size);
                if (padBytes > 0) await reader.skipExact(padBytes);
                nextGnuLongName = decodeCString(nameBytes, 0, nameBytes.byteLength);
                continue;
            }
            if (typeFlag === 'K') {
                await reader.skipExact(size + padBytes);
                continue;
            }

            // Apply PAX size override if present
            const effectivePaxSize = nextPax?.size ?? globalPax.size;
            if (effectivePaxSize !== undefined) {
                const parsedPaxSize = Number.parseInt(String(effectivePaxSize).trim(), 10);
                if (Number.isFinite(parsedPaxSize) && parsedPaxSize >= 0) {
                    size = parsedPaxSize;
                }
            }
            const effectivePadBytes = (TAR_BLOCK_SIZE - (size % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;

            // Resolve full entry path: PAX `path` > GNU `L` > USTAR `prefix/name`
            let rawName = nextPax?.path ?? nextGnuLongName ?? globalPax.path ?? null;
            if (!rawName) {
                const nameField = decodeCString(header, 0, 100);
                const magic = decodeCString(header, 257, 6);
                const prefixField = magic.startsWith('ustar') ? decodeCString(header, 345, 155) : '';
                rawName = prefixField ? `${prefixField}/${nameField}` : nameField;
            }

            // Consume per-entry overrides before handling the entry
            nextPax = null;
            nextGnuLongName = null;

            const entryName = normalizeTarEntryName(rawName);
            const isRegularFile = (typeFlag === '0' || typeFlag === '7') && !entryName.endsWith('/');

            if (!isRegularFile || !entryName) {
                if (size + effectivePadBytes > 0) {
                    await reader.skipExact(size + effectivePadBytes);
                }
                continue;
            }

            if (typeof filterEntry === 'function' && !filterEntry(entryName)) {
                skippedBinaryCount++;
                if (size + effectivePadBytes > 0) {
                    await reader.skipExact(size + effectivePadBytes);
                }
                continue;
            }

            if (maxEntryBytes > 0 && size > maxEntryBytes) {
                oversizedCount++;
                if (typeof onOversizedEntry === 'function') {
                    onOversizedEntry(entryName, size);
                }
                await reader.skipExact(size + effectivePadBytes);
                continue;
            }

            const entryBytes = await reader.readExact(size);
            if (effectivePadBytes > 0) {
                await reader.skipExact(effectivePadBytes);
            }

            entries.push({
                name: entryName,
                bytes: entryBytes,
                size
            });
            extractedCount++;

            if (stopAfterFirstMatch) {
                break;
            }
        }
    } finally {
        await reader.cancel();
    }

    return {
        entries,
        extractedCount,
        skippedBinaryCount,
        oversizedCount
    };
}

/**
 * Extracts a single named entry from a `.tar`, `.tar.gz`, or `.tgz` archive (stopping as soon
 * as the entry is read so remaining blocks are not decompressed).
 */
export async function extractSingleTarEntry(input, targetName, { maxEntryBytes = MAX_ARCHIVE_ENTRY_BYTES } = {}) {
    const normalizedTarget = normalizeTarEntryName(targetName);
    const { entries } = await extractTarArchive(input, {
        filterEntry: (name) => name === normalizedTarget,
        maxEntryBytes,
        stopAfterFirstMatch: true
    });
    return entries.length > 0 ? entries[0].bytes : null;
}
