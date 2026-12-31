export class CSVParser {
    /**
     * Auto-detects the field delimiter (`,`, `;`, or `\t`) from the leading lines of a CSV/TSV file,
     * ignoring delimiters that appear inside double-quoted strings.
     *
     * @param {string} text
     * @returns {string} `','` | `';'` | `'\t'`
     */
    static detectDelimiter(text) {
        if (!text) return ',';
        const candidates = [',', ';', '\t'];
        const lineCounts = candidates.map(() => []);

        let pos = text.charCodeAt(0) === 0xfeff ? 1 : 0;
        const len = text.length;
        let inQuotes = false;
        let counts = [0, 0, 0];
        let hasContent = false;

        while (pos < len && lineCounts[0].length < 15) {
            const c = text.charCodeAt(pos);
            if (c === 34) { // '"'
                if (inQuotes && pos + 1 < len && text.charCodeAt(pos + 1) === 34) {
                    pos += 2;
                    continue;
                }
                inQuotes = !inQuotes;
                hasContent = true;
                pos++;
                continue;
            }

            if (!inQuotes && (c === 10 || c === 13)) {
                if (c === 13 && pos + 1 < len && text.charCodeAt(pos + 1) === 10) pos++;
                if (hasContent) {
                    for (let i = 0; i < candidates.length; i++) {
                        lineCounts[i].push(counts[i]);
                    }
                }
                counts = [0, 0, 0];
                hasContent = false;
                pos++;
                continue;
            }

            if (!inQuotes) {
                if (c === 44) counts[0]++;       // ','
                else if (c === 59) counts[1]++;  // ';'
                else if (c === 9) counts[2]++;   // '\t'
                else if (c > 32) hasContent = true;
            }
            pos++;
        }
        if (hasContent && lineCounts[0].length < 15) {
            for (let i = 0; i < candidates.length; i++) {
                lineCounts[i].push(counts[i]);
            }
        }

        let bestIdx = 0;
        let bestScore = -1;
        for (let i = 0; i < candidates.length; i++) {
            const nonZero = lineCounts[i].filter(n => n > 0);
            if (nonZero.length === 0) continue;
            // Score favors delimiters present on most lines with consistent column counts
            const minCols = Math.min(...nonZero);
            const maxCols = Math.max(...nonZero);
            const consistency = maxCols === minCols ? 2.0 : (minCols / maxCols >= 0.5 ? 1.3 : 1.0);
            const total = nonZero.reduce((a, b) => a + b, 0);
            const score = nonZero.length * consistency * Math.log2(total + 2);
            if (score > bestScore) {
                bestScore = score;
                bestIdx = i;
            }
        }

        return candidates[bestIdx];
    }

    /**
     * Parses CSV/TSV headers and rows while returning detected delimiter and header metadata
     * for interactive column mapping previews.
     *
     * @param {string} text
     * @param {object} [options] - { delimiter?: 'auto'|','|';'|'\t', maxSampleRows?: number }
     */
    static parseForMapping(text, options = {}) {
        const delimiter = (!options.delimiter || options.delimiter === 'auto')
            ? CSVParser.detectDelimiter(text)
            : options.delimiter;
        const rawRows = CSVParser.parse(text, { headers: false, delimiter });
        if (!rawRows || rawRows.length === 0) {
            return { delimiter, headers: [], totalRows: 0, sampleRows: [], rows: [] };
        }

        const headerRowIdx = options.skipPreamble !== false
            ? CSVParser._detectHeaderRowIndex(rawRows)
            : 0;
        const rawHeaders = rawRows[headerRowIdx] || [];

        // Trim trailing grid columns that have neither a header name nor any non-empty cell
        // (common when selecting an entire sheet with Ctrl+A in Google Sheets or Excel).
        let effectiveWidth = rawHeaders.length;
        for (let r = headerRowIdx + 1; r < rawRows.length; r++) {
            if (rawRows[r].length > effectiveWidth) {
                effectiveWidth = rawRows[r].length;
            }
        }
        while (effectiveWidth > 0) {
            const colIdx = effectiveWidth - 1;
            const hasHeader = Boolean(rawHeaders[colIdx] && rawHeaders[colIdx].trim() !== '');
            if (hasHeader) break;
            let hasAnyCell = false;
            for (let r = headerRowIdx + 1; r < rawRows.length; r++) {
                if (rawRows[r][colIdx] && rawRows[r][colIdx].trim() !== '') {
                    hasAnyCell = true;
                    break;
                }
            }
            if (hasAnyCell) break;
            effectiveWidth--;
        }

        if (effectiveWidth === 0) {
            return { delimiter, headers: [], totalRows: 0, sampleRows: [], rows: [] };
        }

        // Disambiguate blank or duplicate column headers so every CSV column stays addressable
        const seen = new Map();
        const headers = [];
        for (let idx = 0; idx < effectiveWidth; idx++) {
            const rawH = rawHeaders[idx] || '';
            const base = rawH.trim() || `Column ${idx + 1}`;
            const count = seen.get(base) || 0;
            seen.set(base, count + 1);
            headers.push(count === 0 ? base : `${base} (${count + 1})`);
        }

        const headerLen = headers.length;
        const rows = [];
        for (let r = headerRowIdx + 1; r < rawRows.length; r++) {
            const raw = rawRows[r];
            // Skip trailing completely blank grid rows from Ctrl+A spreadsheet selections
            let rowHasValue = false;
            const limit = raw.length < headerLen ? raw.length : headerLen;
            for (let c = 0; c < limit; c++) {
                if (raw[c] !== undefined && raw[c].trim() !== '') {
                    rowHasValue = true;
                    break;
                }
            }
            if (!rowHasValue) continue;

            const obj = {};
            for (let c = 0; c < limit; c++) {
                obj[headers[c]] = raw[c];
            }
            rows.push(obj);
        }

        const maxSample = options.maxSampleRows || 30;
        return {
            delimiter,
            headers,
            preambleRows: headerRowIdx > 0 ? rawRows.slice(0, headerRowIdx) : [],
            totalRows: rows.length,
            sampleRows: rows.slice(0, maxSample),
            rows
        };
    }

    /**
     * Converts an HTML `<table>...</table>` clipboard fragment into RFC 4180 TSV (`\t`-separated)
     * when copying from a web table whose `text/plain` representation lacks cell delimiters.
     *
     * @param {string} html
     * @returns {string}
     */
    static convertHtmlTableToTsv(html) {
        if (!html || typeof html !== 'string') return '';
        const tableMatch = /<table\b[^>]*>([\s\S]*?)<\/table>/i.exec(html);
        if (!tableMatch) return '';

        const decodeEntities = (s) => s
            .replace(/&nbsp;/gi, ' ')
            .replace(/&quot;/gi, '"')
            .replace(/&#39;|&apos;/gi, "'")
            .replace(/&lt;/gi, '<')
            .replace(/&gt;/gi, '>')
            .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
            .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
            .replace(/&amp;/gi, '&');

        const tsvRows = [];
        const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
        let trMatch;
        while ((trMatch = trRe.exec(tableMatch[1])) !== null) {
            const cells = [];
            const cellRe = /<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi;
            let cellMatch;
            while ((cellMatch = cellRe.exec(trMatch[1])) !== null) {
                const rawInner = cellMatch[1]
                    .replace(/<br\s*\/?>/gi, '\n')
                    .replace(/<\/p>\s*<p\b[^>]*>/gi, '\n')
                    .replace(/<[^>]+>/g, '');
                const clean = decodeEntities(rawInner)
                    .replace(/\r\n?/g, '\n')
                    .split('\n')
                    .map(line => line.replace(/[ \t]+/g, ' ').trim())
                    .join('\n')
                    .trim();
                if (/[\t\n"]/.test(clean)) {
                    cells.push(`"${clean.replace(/"/g, '""')}"`);
                } else {
                    cells.push(clean);
                }
            }
            if (cells.some(c => c !== '')) {
                tsvRows.push(cells.join('\t'));
            }
        }

        return tsvRows.length >= 2 ? tsvRows.join('\n') : '';
    }

    /**
     * Resolves pasted clipboard content (`text/plain` + optional `text/html`), preserving
     * native TSV from Google Sheets / Excel and falling back to HTML `<table>` extraction
     * when `text/plain` lacks tabular delimiters.
     *
     * @param {{ plainText?: string, htmlText?: string }} clip
     * @returns {string}
     */
    static extractPastedText({ plainText = '', htmlText = '' } = {}) {
        const plain = String(plainText || '').replace(/^\uFEFF/, '');
        const trimmed = plain.trim();

        if (trimmed) {
            if (
                trimmed.startsWith('{') ||
                trimmed.startsWith('[') ||
                trimmed.startsWith('BEGIN:VCALENDAR') ||
                trimmed.startsWith('window.YTD.')
            ) {
                return plain;
            }

            const sampleLines = trimmed.split(/\r?\n/).slice(0, 6);
            const hasDelimiters = sampleLines.some(l => l.includes('\t') || l.includes(',') || l.includes(';'));
            if (hasDelimiters) {
                return plain;
            }
        }

        if (htmlText && /<table\b/i.test(htmlText)) {
            const fromHtml = CSVParser.convertHtmlTableToTsv(htmlText);
            if (fromHtml) return fromHtml;
        }

        return plain;
    }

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
        while (headerNames.length > 0 && headerNames[headerNames.length - 1] === '') {
            headerNames.pop();
        }
        const headerLen = headerNames.length;
        if (headerLen === 0 || rows.length - headerRowIdx - 1 <= 0) return [];
        const result = [];

        for (let r = headerRowIdx + 1; r < rows.length; r++) {
            const row = rows[r];
            let hasAnyNonEmpty = false;
            for (let c = 0; c < row.length; c++) {
                if (row[c] !== undefined && row[c].trim() !== '') {
                    hasAnyNonEmpty = true;
                    break;
                }
            }
            if (!hasAnyNonEmpty) continue;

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
            result.push(obj);
        }

        if (headerRowIdx > 0) {
            Object.defineProperty(result, 'preambleRows', {
                value: rows.slice(0, headerRowIdx),
                enumerable: false
            });
        }

        return result;
    }

    /**
     * Detects metadata preambles — either narrow key-value rows (such as PG&E Green Button
     * `Name,...`, `Address,...`) preceding a wider header row, or data-valued bank summary
     * lines (such as Société Générale `<Account>;<Start>;<End>;<Count>;<Date>;<Balance> EUR`)
     * preceding an alphabetic column header row.
     */
    static _detectHeaderRowIndex(rows) {
        if (rows.length < 3) return 0;

        const countNonEmpty = (r) => {
            let n = r.length;
            while (n > 0 && r[n - 1].trim() === '') n--;
            return n;
        };

        const isDataValueCell = (raw) => {
            const s = raw.trim();
            if (!s) return false;
            if (s.startsWith('="')) return true;
            if (/^[+-]?\d+(?:[.,]\d+)?$/.test(s)) return true;
            if (/^\d{1,4}[/.-]\d{1,2}[/.-]\d{1,4}$/.test(s)) return true;
            if (/^[+-]?\d[\d\s.,]*\s*(?:[A-Z]{3}|[$€£¥])$/i.test(s)) return true;
            return false;
        };

        const firstWidth = countNonEmpty(rows[0]);
        const scanLimit = Math.min(rows.length - 1, 20);

        // Case 1: Narrow key-value preamble (1-2 cells) preceding a wider >=4-column table
        if (firstWidth <= 2) {
            for (let i = 1; i < scanLimit; i++) {
                const width = countNonEmpty(rows[i]);
                const nextWidth = countNonEmpty(rows[i + 1]);
                if (width >= Math.max(4, firstWidth + 2) && nextWidth >= Math.max(3, firstWidth + 1, width - 3)) {
                    const candidate = rows[i].slice(0, width);
                    const looksLikeHeader = candidate.every(cell => {
                        const s = cell.trim();
                        return s.length > 0 && !isDataValueCell(s);
                    });
                    if (looksLikeHeader) {
                        return i;
                    }
                }
            }
            return 0;
        }

        // Case 2: Multi-field summary data preamble (e.g. account #, dates, counts, closing balance)
        const firstCells = rows[0].slice(0, firstWidth);
        const firstDataCount = firstCells.filter(isDataValueCell).length;
        if (firstDataCount >= 2) {
            for (let i = 1; i < scanLimit; i++) {
                const width = countNonEmpty(rows[i]);
                const nextWidth = countNonEmpty(rows[i + 1]);
                if (width >= 3 && nextWidth >= Math.max(3, width - 2)) {
                    const candidate = rows[i].slice(0, width);
                    const looksLikeHeader = candidate.every(cell => {
                        const s = cell.trim();
                        return s.length > 0 && !isDataValueCell(s);
                    });
                    if (looksLikeHeader) {
                        return i;
                    }
                }
            }
        }

        return 0;
    }
}
