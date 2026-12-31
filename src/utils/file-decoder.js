/**
 * Standard Web API decompression & character-encoding decoder for imported files.
 *
 * - Decompresses `.gz` files (or gzip magic-byte streams) via `DecompressionStream('gzip')`.
 * - Decodes UTF-8 (with or without BOM), UTF-16LE, UTF-16BE, and falls back to
 *   Windows-1252 (`windows-1252`) when non-UTF-8 8-bit bytes are encountered
 *   (preserving accented merchant, place, and track names from legacy Excel/bank exports).
 */

export function stripCompressionExt(filename) {
    if (!filename) return '';
    return filename.toLowerCase().endsWith('.gz') ? filename.slice(0, -3) : filename;
}

function isGzipBytes(bytes) {
    return bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

async function gunzipBytes(bytes) {
    if (typeof DecompressionStream === 'undefined') {
        throw new Error('Gzip decompression is not supported in this runtime');
    }
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    const ab = await new Response(stream).arrayBuffer();
    return new Uint8Array(ab);
}

function detectBomOrUtf16(bytes) {
    const len = bytes.byteLength;
    if (len >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
        return { encoding: 'utf-8', offset: 3 };
    }
    if (len >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
        return { encoding: 'utf-16le', offset: 2 };
    }
    if (len >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
        return { encoding: 'utf-16be', offset: 2 };
    }

    // Heuristic for BOM-less UTF-16 ASCII-heavy CSV/JSON
    const samplePairs = Math.min(32, Math.floor(len / 2));
    if (samplePairs >= 4) {
        let evenNulls = 0;
        let oddNulls = 0;
        for (let i = 0; i < samplePairs; i++) {
            if (bytes[i * 2] === 0) evenNulls++;
            if (bytes[i * 2 + 1] === 0) oddNulls++;
        }
        if (oddNulls >= samplePairs * 0.75 && evenNulls === 0) {
            return { encoding: 'utf-16le', offset: 0 };
        }
        if (evenNulls >= samplePairs * 0.75 && oddNulls === 0) {
            return { encoding: 'utf-16be', offset: 0 };
        }
    }

    return null;
}

function decodeTextWithFastUtf8(uint8Array) {
    const bytes = uint8Array instanceof Uint8Array ? uint8Array : new Uint8Array(uint8Array);
    if (bytes.byteLength === 0) return { text: '', utf8Bytes: bytes };

    const detected = detectBomOrUtf16(bytes);
    if (detected) {
        const sub = bytes.subarray(detected.offset);
        return {
            text: new TextDecoder(detected.encoding).decode(sub),
            utf8Bytes: detected.encoding === 'utf-8' ? sub : null
        };
    }

    try {
        return {
            text: new TextDecoder('utf-8', { fatal: true }).decode(bytes),
            utf8Bytes: bytes
        };
    } catch {
        // Legacy single-byte Western European exports (Excel / European banks / dive logs)
        try {
            return {
                text: new TextDecoder('windows-1252').decode(bytes),
                utf8Bytes: null
            };
        } catch {
            return {
                text: new TextDecoder('utf-8').decode(bytes),
                utf8Bytes: null
            };
        }
    }
}

export function decodeTextBytes(uint8Array) {
    return decodeTextWithFastUtf8(uint8Array).text;
}

export async function decodeImportBytes(uint8Array, filename = '') {
    let bytes = uint8Array instanceof Uint8Array ? uint8Array : new Uint8Array(uint8Array);
    const looksGzipped = filename.toLowerCase().endsWith('.gz') || isGzipBytes(bytes);
    if (looksGzipped && isGzipBytes(bytes)) {
        bytes = await gunzipBytes(bytes);
    }
    const { text, utf8Bytes } = decodeTextWithFastUtf8(bytes);
    return {
        filename: stripCompressionExt(filename),
        text,
        utf8Bytes
    };
}
