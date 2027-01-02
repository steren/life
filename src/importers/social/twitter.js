import { BaseImporter } from '../base-importer.js';

const TCO_URL_RE = /https?:\/\/t\.co\/[A-Za-z0-9]+/gi;
const TCO_PREFIX_RE = /^https?:\/\/t\.co\/[A-Za-z0-9]+(?:[/?#]|$)/i;
const DEFAULT_TCO_TIMEOUT_MS = 5000;
const DEFAULT_TCO_CONCURRENCY = 8;
const DEFAULT_TCO_MAX_REDIRECTS = 3;

function decodeHtmlEntities(text) {
    if (!text || !text.includes('&')) return text;
    return text
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&#x27;/gi, "'")
        .replace(/&amp;/g, '&');
}

function isTcoUrl(url) {
    return typeof url === 'string' && TCO_PREFIX_RE.test(url);
}

function normalizeHttpUrl(candidate, baseUrl) {
    if (!candidate || typeof candidate !== 'string') return null;
    try {
        const parsed = new URL(decodeHtmlEntities(candidate.trim()), baseUrl);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
            return parsed.toString();
        }
    } catch {
        // Ignore malformed redirect targets
    }
    return null;
}

function extractHtmlRedirectUrl(html, baseUrl) {
    if (!html || typeof html !== 'string') return null;

    // Twitter/X t.co interstitials commonly emit <META http-equiv="refresh" content="0;URL=https://...">
    const metaMatches = html.match(/<meta\b[^>]*>/gi) || [];
    for (const tag of metaMatches) {
        if (!/http-equiv\s*=\s*["']?refresh["']?/i.test(tag)) continue;
        const contentMatch = /content\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
        const content = contentMatch && (contentMatch[1] || contentMatch[2]);
        if (!content) continue;
        const urlMatch = /\burl\s*=\s*['"]?([^'">\s]+)['"]?/i.exec(content);
        if (urlMatch && urlMatch[1]) {
            const resolved = normalizeHttpUrl(urlMatch[1], baseUrl);
            if (resolved) return resolved;
        }
    }

    // Fallback: JS location.replace("https:\/\/...")
    const jsMatch = /location\.replace\(\s*["']([^"']+)["']\s*\)/i.exec(html);
    if (jsMatch && jsMatch[1]) {
        const unescaped = jsMatch[1].replace(/\\\//g, '/');
        const resolved = normalizeHttpUrl(unescaped, baseUrl);
        if (resolved) return resolved;
    }

    // Fallback: <title>https://...</title>
    const titleMatch = /<title>\s*(https?:\/\/[^<\s]+)\s*<\/title>/i.exec(html);
    if (titleMatch && titleMatch[1]) {
        const resolved = normalizeHttpUrl(titleMatch[1], baseUrl);
        if (resolved) return resolved;
    }

    return null;
}

async function fetchWithTimeout(fetchImpl, url, method, timeoutMs) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller && timeoutMs > 0
        ? setTimeout(() => controller.abort(), timeoutMs)
        : null;
    try {
        const init = { method, redirect: 'manual' };
        if (controller) init.signal = controller.signal;
        return await fetchImpl(url, init);
    } finally {
        if (timer !== null) clearTimeout(timer);
    }
}

function cancelResponseBody(res) {
    if (res && res.body && typeof res.body.cancel === 'function') {
        res.body.cancel().catch(() => {});
    }
}

async function resolveSingleTcoHop(url, fetchImpl, timeoutMs) {
    let res = await fetchWithTimeout(fetchImpl, url, 'HEAD', timeoutMs);
    if (res && res.status >= 300 && res.status < 400) {
        const loc = res.headers && typeof res.headers.get === 'function'
            ? res.headers.get('location')
            : null;
        cancelResponseBody(res);
        return normalizeHttpUrl(loc, url);
    }

    // Some endpoints/interstitials reject HEAD or return a 200 HTML meta-refresh page.
    if (res && (res.status === 200 || res.status === 403 || res.status === 405 || res.status === 501)) {
        cancelResponseBody(res);
        res = await fetchWithTimeout(fetchImpl, url, 'GET', timeoutMs);
        if (res && res.status >= 300 && res.status < 400) {
            const loc = res.headers && typeof res.headers.get === 'function'
                ? res.headers.get('location')
                : null;
            cancelResponseBody(res);
            return normalizeHttpUrl(loc, url);
        }
        if (res && res.status === 200 && typeof res.text === 'function') {
            const html = await res.text();
            return extractHtmlRedirectUrl(html, url);
        }
    }

    cancelResponseBody(res);
    return null;
}

/**
 * Resolves a single `t.co` shortened URL by following `t.co` HTTP redirects
 * (and HTML meta-refresh interstitials) without fetching the final destination.
 *
 * @param {string} url
 * @param {{ fetchImpl?: Function, timeoutMs?: number, maxRedirects?: number }} [options]
 * @returns {Promise<string|null>} Expanded destination URL, or null if unresolved
 */
export async function resolveTcoUrl(url, options = {}) {
    const {
        fetchImpl = globalThis.fetch,
        timeoutMs = DEFAULT_TCO_TIMEOUT_MS,
        maxRedirects = DEFAULT_TCO_MAX_REDIRECTS
    } = options;

    if (!isTcoUrl(url) || typeof fetchImpl !== 'function') return null;

    let current = url;
    for (let hop = 0; hop < maxRedirects; hop++) {
        let next = null;
        try {
            next = await resolveSingleTcoHop(current, fetchImpl, timeoutMs);
        } catch {
            break;
        }
        if (!next || next === current) break;
        current = next;
        if (!isTcoUrl(current)) {
            return current;
        }
    }

    return current !== url ? current : null;
}

/**
 * Resolves all remaining `t.co` links across an array of mapped `posts` rows in place,
 * deduplicating URLs and bounding concurrent network requests.
 *
 * @param {Array<Object>} posts
 * @param {{
 *   fetch?: Function,
 *   resolveTcoUrl?: Function,
 *   tcoCache?: Map<string, string|null>,
 *   tcoConcurrency?: number,
 *   tcoTimeoutMs?: number,
 *   tcoMaxRedirects?: number
 * }} [options]
 * @returns {Promise<{ total: number, resolved: number, failed: number }>}
 */
export async function resolveTcoLinksInPosts(posts, options = {}) {
    if (!Array.isArray(posts) || posts.length === 0) {
        return { total: 0, resolved: 0, failed: 0 };
    }

    const uniqueUrls = new Set();
    for (const post of posts) {
        if (!post || typeof post.text !== 'string' || !post.text.includes('t.co/')) continue;
        const matches = post.text.match(TCO_URL_RE);
        if (matches) {
            for (const m of matches) uniqueUrls.add(m);
        }
    }

    if (uniqueUrls.size === 0) {
        return { total: 0, resolved: 0, failed: 0 };
    }

    const cache = options.tcoCache instanceof Map ? options.tcoCache : new Map();
    const toResolve = [];
    for (const u of uniqueUrls) {
        if (!cache.has(u)) toResolve.push(u);
    }

    if (toResolve.length > 0) {
        const concurrency = Math.max(1, Number(options.tcoConcurrency) || DEFAULT_TCO_CONCURRENCY);
        const customResolver = typeof options.resolveTcoUrl === 'function' ? options.resolveTcoUrl : null;
        const fetchImpl = typeof options.fetch === 'function' ? options.fetch : globalThis.fetch;
        const timeoutMs = options.tcoTimeoutMs ?? DEFAULT_TCO_TIMEOUT_MS;
        const maxRedirects = options.tcoMaxRedirects ?? DEFAULT_TCO_MAX_REDIRECTS;

        let cursor = 0;
        const worker = async () => {
            while (cursor < toResolve.length) {
                const shortUrl = toResolve[cursor++];
                let expanded = null;
                try {
                    expanded = customResolver
                        ? await customResolver(shortUrl)
                        : await resolveTcoUrl(shortUrl, { fetchImpl, timeoutMs, maxRedirects });
                } catch {
                    expanded = null;
                }
                const valid = typeof expanded === 'string' && expanded.length > 0 && expanded !== shortUrl
                    ? expanded
                    : null;
                cache.set(shortUrl, valid);
            }
        };

        const workerCount = Math.min(concurrency, toResolve.length);
        await Promise.all(Array.from({ length: workerCount }, () => worker()));
    }

    let resolved = 0;
    let failed = 0;
    for (const u of uniqueUrls) {
        if (cache.get(u)) resolved++;
        else failed++;
    }

    if (resolved > 0) {
        for (const post of posts) {
            if (!post || typeof post.text !== 'string' || !post.text.includes('t.co/')) continue;
            post.text = post.text.replace(TCO_URL_RE, (match) => cache.get(match) || match);
        }
    }

    return { total: uniqueUrls.size, resolved, failed };
}

function expandTweetUrls(fullText, tweet) {
    let result = fullText;
    const urlGroups = [
        tweet.entities && tweet.entities.urls,
        tweet.entities && tweet.entities.media,
        tweet.extended_entities && tweet.extended_entities.media,
        tweet.entitySet && tweet.entitySet.urls,
        tweet.entitySet && tweet.entitySet.media
    ];
    for (const list of urlGroups) {
        if (!Array.isArray(list)) continue;
        for (const entry of list) {
            const shortUrl = entry && (entry.url || entry.shortUrl);
            const expandedUrl = entry && (entry.expanded_url || entry.expandedUrl);
            if (shortUrl && expandedUrl && expandedUrl !== shortUrl) {
                result = result.split(shortUrl).join(expandedUrl);
            }
        }
    }
    return result;
}

/**
 * Imports tweets and long-form Note Tweets from a Twitter/X archive (`tweets.js`,
 * `tweets-part*.js`, `note-tweet.js`). Expands shortened `t.co` links from archive
 * entities, resolves any remaining `t.co` links over HTTP in CLI runtimes, and
 * unescapes HTML entities (`&amp;`, `&lt;`, `&gt;`) so posts remain self-contained
 * and readable offline.
 */
export class TwitterImporter extends BaseImporter {
    static get source() {
        return 'twitter';
    }

    static detect(jsonData) {
        if (!Array.isArray(jsonData) || jsonData.length === 0) return false;
        const first = jsonData[0];
        if (!first || typeof first !== 'object') return false;
        if (first.noteTweet && first.noteTweet.core && 'text' in first.noteTweet.core && 'createdAt' in first.noteTweet) {
            return true;
        }
        const tweet = first.tweet || first;
        return !!(tweet && typeof tweet === 'object' && 'full_text' in tweet && 'created_at' in tweet);
    }

    static detectConfidence(jsonData, context = {}) {
        return this.detect(jsonData, context) ? 95 : 0;
    }

    static getTable() {
        return 'posts';
    }

    static extractItems(jsonData) {
        if (!Array.isArray(jsonData)) return [];
        return jsonData.map(item => {
            if (item && item.noteTweet) return { _noteTweet: item.noteTweet };
            return (item && item.tweet) || item;
        });
    }

    static mapRow(tweet) {
        if (!tweet) return null;

        if (tweet._noteTweet) {
            const nt = tweet._noteTweet;
            const rawText = nt.core && nt.core.text;
            if (!nt.createdAt || !rawText) return null;
            const ts = Date.parse(nt.createdAt);
            if (Number.isNaN(ts)) return null;
            const expanded = expandTweetUrls(rawText, { entities: nt.core, entitySet: nt.entitySet });
            return {
                timestamp: ts,
                text: decodeHtmlEntities(expanded),
                post_id: nt.noteTweetId || null,
                likes: null,
                reposts: null,
                reply_to: null,
                lang: null,
                source: 'twitter'
            };
        }

        if (!tweet.created_at || !tweet.full_text) return null;

        // Twitter dates look like 'Wed Oct 10 20:19:24 +0000 2018'.
        const timestamp = Date.parse(tweet.created_at);
        if (Number.isNaN(timestamp)) return null;

        const expandedText = expandTweetUrls(tweet.full_text, tweet);

        return {
            timestamp,
            text: decodeHtmlEntities(expandedText),
            post_id: tweet.id_str || (tweet.id ? String(tweet.id) : null),
            likes: tweet.favorite_count != null ? Number(tweet.favorite_count) : null,
            reposts: tweet.retweet_count != null ? Number(tweet.retweet_count) : null,
            reply_to: tweet.in_reply_to_screen_name || null,
            lang: tweet.lang || null,
            source: 'twitter'
        };
    }

    static async postProcess(itemsByTable, context = {}, options = {}) {
        void context;
        if (!itemsByTable || !Array.isArray(itemsByTable.posts) || itemsByTable.posts.length === 0) {
            return itemsByTable;
        }
        if (options.resolveTcoLinks === false) {
            return itemsByTable;
        }

        const hasCustomResolver = typeof options.resolveTcoUrl === 'function' || typeof options.fetch === 'function';
        const isCliRuntime = Boolean(globalThis.process || globalThis.Deno || globalThis.Bun);
        const shouldResolve = hasCustomResolver
            || options.resolveTcoLinks === true
            || (isCliRuntime && typeof globalThis.fetch === 'function');

        if (!shouldResolve) {
            return itemsByTable;
        }

        const stats = await resolveTcoLinksInPosts(itemsByTable.posts, options);
        if (typeof options.onTcoResolved === 'function' && stats.total > 0) {
            options.onTcoResolved(stats);
        }
        return itemsByTable;
    }
}
