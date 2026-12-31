import { escapeHtml } from './html.js';

const MAX_SEARCH_TOKENS = 8;

/**
 * Splits a search query into normalized lowercase tokens (up to 8),
 * preserving double-quoted phrases as single tokens (e.g. `"whole foods" coffee`).
 *
 * @param {string} query
 * @returns {string[]}
 */
export function tokenizeSearchQuery(query) {
    if (typeof query !== 'string') return [];
    const trimmed = query.trim();
    if (!trimmed) return [];

    const tokens = [];
    const re = /"([^"]+)"|(\S+)/g;
    let match;
    while ((match = re.exec(trimmed)) !== null && tokens.length < MAX_SEARCH_TOKENS) {
        const raw = (match[1] !== undefined ? match[1] : match[2]).trim().toLowerCase();
        if (raw && !tokens.includes(raw)) {
            tokens.push(raw);
        }
    }
    return tokens;
}

/**
 * Escapes `\`, `%`, and `_` so user search input is treated as literal substring
 * text in SQLite `LIKE ? ESCAPE '\'` predicates.
 *
 * @param {string} token
 * @returns {string}
 */
export function escapeLikePattern(token) {
    return String(token ?? '').replace(/[\\%_]/g, '\\$&');
}

function resolveIsoDateTokenBounds(token) {
    const fullMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(token);
    if (fullMatch) {
        const y = Number(fullMatch[1]);
        const m = Number(fullMatch[2]);
        const d = Number(fullMatch[3]);
        const check = new Date(y, m - 1, d);
        if (check.getFullYear() === y && check.getMonth() === m - 1 && check.getDate() === d) {
            return {
                startTs: new Date(y, m - 1, d, 0, 0, 0, 0).getTime(),
                endTs: new Date(y, m - 1, d, 23, 59, 59, 999).getTime()
            };
        }
        return null;
    }

    const monthMatch = /^(\d{4})-(\d{2})$/.exec(token);
    if (monthMatch) {
        const y = Number(monthMatch[1]);
        const m = Number(monthMatch[2]);
        if (m >= 1 && m <= 12) {
            return {
                startTs: new Date(y, m - 1, 1, 0, 0, 0, 0).getTime(),
                endTs: new Date(y, m, 0, 23, 59, 59, 999).getTime()
            };
        }
    }
    return null;
}

/**
 * Builds a parameterized SQLite `AND`-of-`OR`s clause requiring every token
 * to match at least one of `columnExprs` via `LIKE ? ESCAPE '\'` (or an optional
 * Unix-ms timestamp range when the token is `'YYYY-MM-DD'` or `'YYYY-MM'`).
 *
 * @param {string[]} columnExprs SQL expressions (e.g. `['"name"', '"address"']`)
 * @param {string[]} tokens Normalized search tokens from `tokenizeSearchQuery`
 * @param {{ timestampColumns?: string[] }} [options]
 * @returns {{ sql: string, params: Array<string|number> }}
 */
export function buildSqlTokenClause(columnExprs, tokens, { timestampColumns = [] } = {}) {
    if (!Array.isArray(columnExprs) || columnExprs.length === 0 || !Array.isArray(tokens) || tokens.length === 0) {
        return { sql: '', params: [] };
    }

    const params = [];
    const tokenGroups = tokens.map(token => {
        const pattern = `%${escapeLikePattern(token)}%`;
        const colChecks = columnExprs.map(expr => {
            params.push(pattern);
            return `LOWER(CAST(COALESCE(${expr}, '') AS TEXT)) LIKE ? ESCAPE '\\'`;
        });
        if (timestampColumns.length > 0) {
            const bounds = resolveIsoDateTokenBounds(token);
            if (bounds) {
                for (const tsExpr of timestampColumns) {
                    params.push(bounds.startTs, bounds.endTs);
                    colChecks.push(`(${tsExpr} >= ? AND ${tsExpr} <= ?)`);
                }
            }
        }
        return `(${colChecks.join(' OR ')})`;
    });

    return {
        sql: tokenGroups.join(' AND '),
        params
    };
}

/**
 * Case-insensitive in-memory check requiring every token in `tokens`
 * to appear in at least one value of `values`.
 *
 * @param {Array<string|number|null|undefined>} values
 * @param {string[]} tokens
 * @returns {boolean}
 */
export function matchesSearchTokens(values, tokens) {
    if (!Array.isArray(tokens) || tokens.length === 0) return true;
    if (!Array.isArray(values) || values.length === 0) return false;

    const lowered = [];
    for (const v of values) {
        if (v !== null && v !== undefined && v !== '') {
            lowered.push(String(v).toLowerCase());
        }
    }
    if (lowered.length === 0) return false;

    return tokens.every(token => lowered.some(val => val.includes(token)));
}

/**
 * Produces a compact plain-text excerpt centered around the first matching token
 * when `text` exceeds `maxLength`.
 *
 * @param {string} text
 * @param {string|string[]} queryOrTokens
 * @param {number} [maxLength=140]
 * @returns {string}
 */
export function buildSearchSnippet(text, queryOrTokens, maxLength = 140) {
    const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (!clean || clean.length <= maxLength) return clean;

    const tokens = Array.isArray(queryOrTokens)
        ? queryOrTokens
        : tokenizeSearchQuery(queryOrTokens);
    const lower = clean.toLowerCase();

    let firstIdx = -1;
    for (const token of tokens) {
        const idx = lower.indexOf(token.toLowerCase());
        if (idx !== -1 && (firstIdx === -1 || idx < firstIdx)) {
            firstIdx = idx;
        }
    }

    if (firstIdx <= 0) {
        return `${clean.slice(0, maxLength - 1).trimEnd()}…`;
    }

    const lead = Math.floor(maxLength * 0.35);
    const start = Math.max(0, firstIdx - lead);
    const end = Math.min(clean.length, start + maxLength);
    const prefix = start > 0 ? '…' : '';
    const suffix = end < clean.length ? '…' : '';
    return `${prefix}${clean.slice(start, end).trim()}${suffix}`;
}

/**
 * Safely escapes `text` for HTML output while wrapping non-overlapping case-insensitive
 * matches of `queryOrTokens` in `<mark class="search-highlight">...</mark>`.
 * Matching runs on raw unescaped text before `escapeHtml()` is called on each segment,
 * preventing entity corruption and guaranteeing XSS safety.
 *
 * @param {string|number|null|undefined} text
 * @param {string|string[]} queryOrTokens
 * @returns {string}
 */
export function highlightSearchHtml(text, queryOrTokens) {
    const raw = String(text ?? '');
    if (!raw) return '';

    const tokens = (Array.isArray(queryOrTokens)
        ? queryOrTokens
        : tokenizeSearchQuery(queryOrTokens))
        .filter(Boolean)
        .sort((a, b) => b.length - a.length);

    if (tokens.length === 0) {
        return escapeHtml(raw);
    }

    const lower = raw.toLowerCase();
    const out = [];
    let cursor = 0;

    while (cursor < raw.length) {
        let bestStart = -1;
        let bestLen = 0;

        for (const token of tokens) {
            const tLower = token.toLowerCase();
            const idx = lower.indexOf(tLower, cursor);
            if (idx === -1) continue;
            if (bestStart === -1 || idx < bestStart || (idx === bestStart && tLower.length > bestLen)) {
                bestStart = idx;
                bestLen = tLower.length;
            }
        }

        if (bestStart === -1 || bestLen === 0) {
            out.push(escapeHtml(raw.slice(cursor)));
            break;
        }

        if (bestStart > cursor) {
            out.push(escapeHtml(raw.slice(cursor, bestStart)));
        }
        out.push(`<mark class="search-highlight">${escapeHtml(raw.slice(bestStart, bestStart + bestLen))}</mark>`);
        cursor = bestStart + bestLen;
    }

    return out.join('');
}
