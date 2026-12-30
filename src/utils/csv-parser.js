export class CSVParser {
    /**
     * Single-pass, slice-based RFC 4180 CSV parser.
     * Avoids full-file regex copies and character-by-character string concatenation
     * so multi-megabyte archives parse rapidly with minimal GC pressure.
     *
     * @param {string} text - The CSV content.
     * @param {object} [options] - { headers: boolean (default true), delimiter: string (default ',') }
     * @returns {Array<Object>|Array<Array<string>>}
     */
    static parse(text, options = {}) {
        if (!text) return [];
        const headers = options.headers !== false;
        const delimiter = options.delimiter || ',';
        const delimCode = delimiter.charCodeAt(0);

        const len = text.length;
        // Skip leading UTF-8 BOM without copying the entire string
        let pos = text.charCodeAt(0) === 0xfeff ? 1 : 0;

        const rows = [];
        let currentRow = [];

        while (pos <= len) {
            if (pos === len) {
                // Trailing delimiter at EOF produces a final empty field on non-empty lines
                if (currentRow.length > 0) {
                    currentRow.push('');
                    rows.push(currentRow);
                }
                break;
            }

            const code = text.charCodeAt(pos);

            // Quoted field
            if (code === 34) { // '"'
                pos++;
                let chunkStart = pos;
                let chunks = null;

                while (pos < len) {
                    const c = text.charCodeAt(pos);
                    if (c === 34) {
                        if (pos + 1 < len && text.charCodeAt(pos + 1) === 34) {
                            // Escaped quote ("")
                            if (!chunks) chunks = [];
                            chunks.push(text.slice(chunkStart, pos), '"');
                            pos += 2;
                            chunkStart = pos;
                            continue;
                        }
                        // Closing quote
                        break;
                    }
                    if (c === 13) { // '\r' inside quoted multiline value -> normalize to '\n'
                        if (!chunks) chunks = [];
                        chunks.push(text.slice(chunkStart, pos), '\n');
                        pos += (pos + 1 < len && text.charCodeAt(pos + 1) === 10) ? 2 : 1;
                        chunkStart = pos;
                        continue;
                    }
                    pos++;
                }

                const tail = text.slice(chunkStart, pos);
                const value = chunks ? (chunks.push(tail), chunks.join('')) : tail;
                currentRow.push(value);

                if (pos < len && text.charCodeAt(pos) === 34) {
                    pos++; // step past closing quote
                }

                // Consume until next delimiter or line break
                while (pos < len) {
                    const next = text.charCodeAt(pos);
                    if (next === delimCode || next === 10 || next === 13) break;
                    pos++;
                }

                if (pos < len && text.charCodeAt(pos) === delimCode) {
                    pos++;
                    if (pos === len) {
                        currentRow.push('');
                        rows.push(currentRow);
                        currentRow = [];
                        break;
                    }
                    continue;
                }

                if (pos < len) {
                    if (text.charCodeAt(pos) === 13 && pos + 1 < len && text.charCodeAt(pos + 1) === 10) {
                        pos += 2;
                    } else {
                        pos += 1;
                    }
                }
                if (currentRow.length > 1 || (currentRow.length === 1 && currentRow[0] !== '')) {
                    rows.push(currentRow);
                }
                currentRow = [];
                if (pos === len) break;
                continue;
            }

            // Unquoted field
            const fieldStart = pos;
            while (pos < len) {
                const c = text.charCodeAt(pos);
                if (c === delimCode || c === 10 || c === 13) break;
                pos++;
            }

            currentRow.push(text.slice(fieldStart, pos));

            if (pos < len && text.charCodeAt(pos) === delimCode) {
                pos++;
                if (pos === len) {
                    currentRow.push('');
                    rows.push(currentRow);
                    currentRow = [];
                    break;
                }
                continue;
            }

            // End of line or EOF
            if (pos < len) {
                if (text.charCodeAt(pos) === 13 && pos + 1 < len && text.charCodeAt(pos + 1) === 10) {
                    pos += 2;
                } else {
                    pos += 1;
                }
            }

            if (currentRow.length > 1 || (currentRow.length === 1 && currentRow[0] !== '')) {
                rows.push(currentRow);
            }
            currentRow = [];
            if (pos === len) break;
        }

        if (!headers) {
            return rows;
        }

        if (rows.length === 0) return [];

        let headerRowIdx = 0;
        if (options.skipPreamble !== false) {
            headerRowIdx = CSVParser._detectHeaderRowIndex(rows);
        }

        const headerNames = rows[headerRowIdx].map(h => h.trim());
        const headerLen = headerNames.length;
        const dataRowCount = rows.length - headerRowIdx - 1;
        if (dataRowCount <= 0) return [];
        const result = new Array(dataRowCount);

        for (let r = headerRowIdx + 1; r < rows.length; r++) {
            const row = rows[r];
            const obj = {};
            const limit = row.length < headerLen ? row.length : headerLen;
            for (let c = 0; c < limit; c++) {
                obj[headerNames[c]] = row[c];
            }
            if (row.length > headerLen) {
                for (let c = headerLen; c < row.length; c++) {
                    if (row[c] !== undefined && row[c].trim() !== '') {
                        obj[`_overflow_${c - headerLen + 1}`] = row[c];
                    }
                }
            }
            result[r - headerRowIdx - 1] = obj;
        }

        return result;
    }

    /**
     * Detects metadata preambles (such as PG&E Green Button `Name,...`, `Address,...`
     * key-value rows) preceding a wider tabular header row.
     */
    static _detectHeaderRowIndex(rows) {
        const countNonEmpty = (r) => {
            let n = r.length;
            while (n > 0 && r[n - 1].trim() === '') n--;
            return n;
        };

        const firstWidth = countNonEmpty(rows[0]);
        if (firstWidth > 2 || rows.length < 3) return 0;

        const scanLimit = Math.min(rows.length - 1, 20);
        for (let i = 1; i < scanLimit; i++) {
            const width = countNonEmpty(rows[i]);
            const nextWidth = countNonEmpty(rows[i + 1]);
            if (width >= Math.max(4, firstWidth + 2) && nextWidth >= Math.max(3, firstWidth + 1, width - 3)) {
                const candidate = rows[i].slice(0, width);
                const looksLikeHeader = candidate.every(cell => {
                    const s = cell.trim();
                    return s.length > 0 && !/^[+-]?\d+(?:\.\d+)?$/.test(s);
                });
                if (looksLikeHeader) {
                    return i;
                }
            }
        }
        return 0;
    }
}
