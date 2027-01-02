import { escapeHtml } from './html.js';
import { highlightSearchHtml } from './search.js';
import { formatCompactCount } from './timeline-aggregation.js';

const MAX_NOTE_TWEET_PAIR_GAP_MS = 15_000;
const MIN_TRUNCATED_PREFIX_CHARS = 80;

const SELF_STATUS_URL_RE = /https?:\/\/(?:mobile\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/status\/(\d+)/i;
const TRAILING_MEDIA_URL_RE = /(?:^|[\s\n]+)(https?:\/\/(?:mobile\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/status\/(\d+)\/(photo|video)\/\d+\/?)\s*$/i;
const TRAILING_QUOTE_URL_RE = /^([\s\S]*\S)[\s\n]+(https?:\/\/(?:mobile\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/status\/(\d+)\/?)\s*$/i;
const ALL_STATUS_MEDIA_URLS_RE = /https?:\/\/(?:mobile\.)?(?:x|twitter)\.com\/[A-Za-z0-9_]{1,15}\/status\/\d+\/(?:photo|video)\/\d+\/?/gi;

// Classic Twitter bird, speech bubble, repost, heart, media, and external-link SVGs using currentColor.
const TWITTER_BIRD_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M22.16 5.65c-.75.33-1.55.55-2.4.66a4.18 4.18 0 0 0 1.84-2.31 8.34 8.34 0 0 1-2.65 1.01 4.17 4.17 0 0 0-7.1 3.8A11.83 11.83 0 0 1 3.26 4.45a4.17 4.17 0 0 0 1.29 5.57 4.14 4.14 0 0 1-1.89-.52v.05a4.17 4.17 0 0 0 3.35 4.09c-.61.17-1.26.2-1.88.07a4.18 4.18 0 0 0 3.9 2.9A8.37 8.37 0 0 1 1.84 18.3a11.8 11.8 0 0 0 6.39 1.87c7.67 0 11.86-6.35 11.86-11.86 0-.18 0-.36-.01-.54a8.47 8.47 0 0 0 2.08-2.12Z"/></svg>';
const POST_BUBBLE_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M21 14a3 3 0 0 1-3 3H8l-5 4V6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v8Z"/></svg>';
const REPOST_SVG = '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" d="m17 2 4 4-4 4"/><path fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" d="M3 11V9a3 3 0 0 1 3-3h15"/><path fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" d="m7 22-4-4 4-4"/><path fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" d="M21 13v2a3 3 0 0 1-3 3H3"/></svg>';
const LIKE_HEART_SVG = '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" d="M19.5 12.57 12 20l-7.5-7.43A4.85 4.85 0 0 1 12 6.32a4.85 4.85 0 0 1 7.5 6.25Z"/></svg>';
const PHOTO_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.9"/><circle cx="8.5" cy="9.5" r="1.6" fill="currentColor"/><path fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" d="m21 15-4.5-4.5L7 20"/></svg>';
const VIDEO_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.9"/><polygon points="10,8.5 16,12 10,15.5" fill="currentColor"/></svg>';
const QUOTE_POST_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" d="M21 14a3 3 0 0 1-3 3H8l-5 4V6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v8Z"/></svg>';
const EXTERNAL_ARROW_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M7 17 17 7"/><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M8 7h9v9"/></svg>';

/**
 * Infers the archive owner's @handle from any post whose text contains a self-status URL
 * (`x.com/<handle>/status/<post_id>/...`) matching that row's own `post_id`.
 *
 * @param {Array<Object>} posts
 * @returns {string|null}
 */
export function inferAuthorHandleFromPosts(posts) {
    if (!Array.isArray(posts)) return null;
    for (const p of posts) {
        if (!p || !p.post_id || !p.text) continue;
        const text = String(p.text);
        if (text.startsWith('RT @')) continue;
        const m = SELF_STATUS_URL_RE.exec(text);
        if (m && m[2] === String(p.post_id)) {
            return m[1];
        }
    }
    return null;
}

function extractTruncatedPrefix(rawText) {
    const withoutTrailingUrls = String(rawText || '')
        .replace(/(?:[\s\n]+https?:\/\/\S+)+\s*$/i, '')
        .trimEnd();
    if (!/(?:\.{2,}|…)$/.test(withoutTrailingUrls)) {
        return null;
    }
    const stripped = withoutTrailingUrls
        .replace(/https?:\/\/\S+/gi, ' ')
        .replace(/[.…]+$/, '')
        .replace(/\s+/g, ' ')
        .trim();
    return stripped.length >= MIN_TRUNCATED_PREFIX_CHARS ? stripped : null;
}

function normalizeTextWithoutUrls(rawText) {
    return String(rawText || '')
        .replace(/https?:\/\/\S+/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function mergeTwoPostRecords(truncatedPost, fullPost) {
    let mergedText = String(fullPost.text || '');
    const statusMediaMatches = String(truncatedPost.text || '').match(ALL_STATUS_MEDIA_URLS_RE) || [];
    for (const mediaUrl of statusMediaMatches) {
        if (!mergedText.includes(mediaUrl)) {
            mergedText = `${mergedText.trimEnd()}\n${mediaUrl}`;
        }
    }

    const noteA = truncatedPost.note ? String(truncatedPost.note).trim() : '';
    const noteB = fullPost.note ? String(fullPost.note).trim() : '';
    const mergedNote = noteA && noteB && noteA !== noteB
        ? `${noteA}; ${noteB}`
        : (noteA || noteB || null);

    return {
        ...fullPost,
        ...truncatedPost,
        timestamp: truncatedPost.timestamp ?? fullPost.timestamp,
        post_id: truncatedPost.post_id || fullPost.post_id || null,
        text: mergedText,
        likes: truncatedPost.likes ?? fullPost.likes ?? null,
        reposts: truncatedPost.reposts ?? fullPost.reposts ?? null,
        reply_to: truncatedPost.reply_to || fullPost.reply_to || null,
        author_handle: truncatedPost.author_handle || fullPost.author_handle || null,
        source: truncatedPost.source || fullPost.source || null,
        note: mergedNote
    };
}

/**
 * Merges duplicate X/Twitter archive pairs where `tweets.js` stores a 280-char
 * truncated preview (`...`) with likes/reposts/status ID and `note-tweet.js`
 * stores the full long-form text at the same timestamp under a separate `noteTweetId`.
 *
 * @param {Array<Object>} posts
 * @returns {Array<Object>} Chronologically ordered posts with Note Tweet pairs unified
 */
export function mergeNoteTweetDuplicates(posts) {
    if (!Array.isArray(posts) || posts.length === 0) return [];
    const sorted = [...posts].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
    if (sorted.length < 2) return sorted;

    const consumed = new Set();
    const out = [];

    for (let i = 0; i < sorted.length; i++) {
        if (consumed.has(i)) continue;
        let current = sorted[i];
        const curText = String(current.text || '');
        const curTruncPrefix = extractTruncatedPrefix(curText);
        const curSource = current.source || 'twitter';

        for (let j = i + 1; j < sorted.length; j++) {
            if (consumed.has(j)) continue;
            const candidate = sorted[j];
            if ((candidate.timestamp || 0) - (current.timestamp || 0) > MAX_NOTE_TWEET_PAIR_GAP_MS) {
                break;
            }
            if ((candidate.source || 'twitter') !== curSource) continue;

            const candText = String(candidate.text || '');
            if (curTruncPrefix && candText.length > curText.length) {
                const candNorm = normalizeTextWithoutUrls(candText);
                if (candNorm.startsWith(curTruncPrefix)) {
                    current = mergeTwoPostRecords(current, candidate);
                    consumed.add(j);
                    break;
                }
            }

            const candTruncPrefix = extractTruncatedPrefix(candText);
            if (candTruncPrefix && curText.length > candText.length) {
                const curNorm = normalizeTextWithoutUrls(curText);
                if (curNorm.startsWith(candTruncPrefix)) {
                    current = mergeTwoPostRecords(candidate, current);
                    consumed.add(j);
                    break;
                }
            }
        }

        out.push(current);
    }

    return out;
}

/**
 * Formats a compact human-readable URL label (`example.com/blog`) like Twitter/X cards.
 *
 * @param {string} rawUrl
 * @param {number} [maxLength=38]
 * @returns {string}
 */
export function formatDisplayUrl(rawUrl, maxLength = 38) {
    const cleaned = String(rawUrl || '')
        .replace(/^https?:\/\/(?:www\.)?/i, '')
        .replace(/\/$/, '');
    if (cleaned.length <= maxLength) return cleaned;
    return `${cleaned.slice(0, maxLength - 1)}…`;
}

function countChar(str, ch) {
    let n = 0;
    for (let i = 0; i < str.length; i++) {
        if (str[i] === ch) n++;
    }
    return n;
}

function splitUrlTrailingPunctuation(rawUrl) {
    let url = rawUrl;
    let trailing = '';

    while (url.length > 0) {
        const last = url[url.length - 1];
        if (/[.,;:!?'"]/.test(last)) {
            trailing = last + trailing;
            url = url.slice(0, -1);
            continue;
        }
        if (last === ')' && countChar(url, ')') > countChar(url, '(')) {
            trailing = last + trailing;
            url = url.slice(0, -1);
            continue;
        }
        if (last === ']' && countChar(url, ']') > countChar(url, '[')) {
            trailing = last + trailing;
            url = url.slice(0, -1);
            continue;
        }
        break;
    }

    return { url, trailing };
}

/**
 * Escapes tweet body prose and converts URLs, `@mentions`, and `#hashtags` into clickable
 * entity links while preserving `<mark class="search-highlight">` matches across all tokens.
 *
 * @param {string} text
 * @param {string[]} [searchTokens=[]]
 * @returns {string}
 */
export function formatTweetRichTextHtml(text, searchTokens = []) {
    const raw = String(text ?? '');
    if (!raw) return '';

    const hl = (seg) => highlightSearchHtml(seg, searchTokens);
    const entityRe = /(https?:\/\/[^\s<>"]+)|((?:^|[^\w@])@([A-Za-z0-9_]{1,15})(?![A-Za-z0-9_]))|((?:^|[\s([{"'“‘])#([A-Za-z_\u00C0-\u024F][A-Za-z0-9_\u00C0-\u024F]*|[0-9]+[A-Za-z_\u00C0-\u024F][A-Za-z0-9_\u00C0-\u024F]*))/g;

    const out = [];
    let cursor = 0;
    let match;

    while ((match = entityRe.exec(raw)) !== null) {
        const matchStart = match.index;
        if (matchStart > cursor) {
            out.push(hl(raw.slice(cursor, matchStart)));
        }

        if (match[1] !== undefined) {
            const { url, trailing } = splitUrlTrailingPunctuation(match[1]);
            if (url) {
                const display = formatDisplayUrl(url);
                out.push(`<a class="tweet-link" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${hl(display)}</a>`);
            }
            if (trailing) {
                out.push(hl(trailing));
            }
        } else if (match[2] !== undefined) {
            const full = match[2];
            const handle = match[3];
            const atIdx = full.lastIndexOf('@');
            if (atIdx > 0) {
                out.push(hl(full.slice(0, atIdx)));
            }
            out.push(`<a class="tweet-entity" href="https://x.com/${escapeHtml(handle)}" target="_blank" rel="noopener noreferrer">@${hl(handle)}</a>`);
        } else if (match[4] !== undefined) {
            const full = match[4];
            const tag = match[5];
            const hashIdx = full.lastIndexOf('#');
            if (hashIdx > 0) {
                out.push(hl(full.slice(0, hashIdx)));
            }
            out.push(`<a class="tweet-entity" href="https://x.com/hashtag/${encodeURIComponent(tag)}" target="_blank" rel="noopener noreferrer">#${hl(tag)}</a>`);
        }

        cursor = matchStart + match[0].length;
    }

    if (cursor < raw.length) {
        out.push(hl(raw.slice(cursor)));
    }

    return out.join('');
}

/**
 * Parses a raw `posts` record into structured tweet presentation metadata:
 * author handle, status permalink, retweet attribution, reply-to handles (stripping
 * redundant leading `@mention` prefixes on replies), clean body text, and media/quote attachments.
 *
 * @param {Object} post
 * @param {{ fallbackHandle?: string|null }} [options]
 */
export function parseTweetForDisplay(post, { fallbackHandle = null } = {}) {
    const p = post || {};
    const isTwitter = !p.source || p.source === 'twitter';
    const rawHandle = p.author_handle || fallbackHandle || inferAuthorHandleFromPosts([p]);
    const authorHandle = rawHandle ? String(rawHandle).replace(/^@/, '').trim() || null : null;

    const cleanPostId = p.post_id != null ? String(p.post_id).trim() : '';
    const permalinkUrl = isTwitter && /^\d+$/.test(cleanPostId)
        ? (authorHandle
            ? `https://x.com/${authorHandle}/status/${cleanPostId}`
            : `https://x.com/i/web/status/${cleanPostId}`)
        : null;

    let workingText = String(p.text || '').replace(/\r\n?/g, '\n');
    let repostOf = null;
    const rtMatch = /^RT\s+@([A-Za-z0-9_]{1,15}):\s*([\s\S]+)$/.exec(workingText);
    if (rtMatch) {
        repostOf = rtMatch[1];
        workingText = rtMatch[2];
    }

    const replyHandles = [];
    const primaryReply = !repostOf && p.reply_to
        ? String(p.reply_to).replace(/^@/, '').trim()
        : '';

    if (primaryReply) {
        const leadMatch = /^((?:@[A-Za-z0-9_]{1,15}[\s\u00A0]+)+)([\s\S]*)$/.exec(workingText);
        if (leadMatch && leadMatch[2].trim().length > 0) {
            const mentioned = Array.from(leadMatch[1].matchAll(/@([A-Za-z0-9_]{1,15})/g), m => m[1]);
            if (mentioned.some(h => h.toLowerCase() === primaryReply.toLowerCase())) {
                const seen = new Set();
                for (const h of [primaryReply, ...mentioned]) {
                    const lower = h.toLowerCase();
                    if (!seen.has(lower)) {
                        seen.add(lower);
                        replyHandles.push(mentioned.find(m => m.toLowerCase() === lower) || h);
                    }
                }
                workingText = leadMatch[2];
            } else {
                replyHandles.push(primaryReply);
            }
        } else {
            replyHandles.push(primaryReply);
        }
    }

    const attachments = [];
    const seenMediaKeys = new Set();

    while (true) {
        const mediaMatch = TRAILING_MEDIA_URL_RE.exec(workingText);
        if (!mediaMatch) break;
        const [fullMatch, url, handle, statusId, mediaKind] = mediaMatch;
        const kind = mediaKind.toLowerCase();
        const dedupKey = `${statusId}:${kind}`;
        if (!seenMediaKeys.has(dedupKey)) {
            seenMediaKeys.add(dedupKey);
            attachments.unshift({ type: kind, url, handle, statusId });
        }
        workingText = workingText.slice(0, workingText.length - fullMatch.length);
    }

    const quoteMatch = TRAILING_QUOTE_URL_RE.exec(workingText);
    if (quoteMatch) {
        const [, beforeText, url, handle, statusId] = quoteMatch;
        workingText = beforeText;
        attachments.unshift({ type: 'quote', url, handle, statusId });
    }

    const bodyText = workingText.replace(/\n{3,}/g, '\n\n').trim();
    const likes = Number(p.likes || 0);
    const reposts = Number(p.reposts || 0);

    return {
        isTwitter,
        authorHandle,
        permalinkUrl,
        repostOf,
        replyHandles,
        bodyText,
        attachments,
        likes: Number.isFinite(likes) && likes > 0 ? likes : 0,
        reposts: Number.isFinite(reposts) && reposts > 0 ? reposts : 0,
        note: p.note ? String(p.note) : null,
        timestamp: p.timestamp,
        sourceLabel: isTwitter ? 'Tweet' : String(p.source || 'Post')
    };
}

function formatReplyHandlesHtml(handles, hl) {
    const links = handles.map(h =>
        `<a class="tweet-entity" href="https://x.com/${escapeHtml(h)}" target="_blank" rel="noopener noreferrer">@${hl(h)}</a>`
    );
    if (links.length === 1) return links[0];
    if (links.length === 2) return `${links[0]} and ${links[1]}`;
    return `${links.slice(0, -1).join(', ')}, and ${links[links.length - 1]}`;
}

/**
 * Renders a social post as an `<article class="tweet-card">` HTML fragment.
 *
 * @param {Object} post
 * @param {{ searchTokens?: string[], fallbackHandle?: string|null }} [options]
 * @returns {string}
 */
export function renderTweetCardHtml(post, { searchTokens = [], fallbackHandle = null } = {}) {
    const parsed = parseTweetForDisplay(post, { fallbackHandle });
    const hl = (val) => highlightSearchHtml(val, searchTokens);

    const tsObj = parsed.timestamp ? new Date(parsed.timestamp) : null;
    const validTs = tsObj && !Number.isNaN(tsObj.getTime());
    const timeStr = validTs
        ? tsObj.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
        : '';
    const isoStr = validTs ? tsObj.toISOString() : '';

    const authorHtml = parsed.authorHandle
        ? `<a class="tweet-author" href="https://x.com/${escapeHtml(parsed.authorHandle)}" target="_blank" rel="noopener noreferrer">@${hl(parsed.authorHandle)}</a>`
        : `<span class="tweet-author">${escapeHtml(parsed.sourceLabel)}</span>`;

    const timeInnerHtml = validTs
        ? `<time datetime="${escapeHtml(isoStr)}">${escapeHtml(timeStr)}</time>`
        : '';
    const timeHtml = timeInnerHtml
        ? (parsed.permalinkUrl
            ? `<span class="tweet-sep" aria-hidden="true">·</span><a class="tweet-time" href="${escapeHtml(parsed.permalinkUrl)}" target="_blank" rel="noopener noreferrer">${timeInnerHtml}</a>`
            : `<span class="tweet-sep" aria-hidden="true">·</span><span class="tweet-time">${timeInnerHtml}</span>`)
        : '';

    const permalinkIconHtml = parsed.permalinkUrl
        ? `<a class="tweet-permalink" href="${escapeHtml(parsed.permalinkUrl)}" target="_blank" rel="noopener noreferrer" aria-label="View tweet on X${timeStr ? ` (${escapeHtml(timeStr)})` : ''}" title="View on X">${EXTERNAL_ARROW_SVG}</a>`
        : '';

    const repostContextHtml = parsed.repostOf
        ? `<div class="tweet-context is-repost">${REPOST_SVG}<span>Reposted <a class="tweet-entity" href="https://x.com/${escapeHtml(parsed.repostOf)}" target="_blank" rel="noopener noreferrer">@${hl(parsed.repostOf)}</a></span></div>`
        : '';

    const replyContextHtml = parsed.replyHandles.length > 0
        ? `<div class="tweet-context">Replying to ${formatReplyHandlesHtml(parsed.replyHandles, hl)}</div>`
        : '';

    const bodyHtml = parsed.bodyText
        ? `<p class="tweet-text">${formatTweetRichTextHtml(parsed.bodyText, searchTokens)}</p>`
        : '';

    const attachmentsHtml = parsed.attachments.length > 0
        ? `<div class="tweet-attachments">${parsed.attachments.map(att => {
            if (att.type === 'video') {
                return `<a class="tweet-attachment" href="${escapeHtml(att.url)}" target="_blank" rel="noopener noreferrer">${VIDEO_SVG}<span>Video on X</span>${EXTERNAL_ARROW_SVG}</a>`;
            }
            if (att.type === 'quote') {
                return `<a class="tweet-attachment" href="${escapeHtml(att.url)}" target="_blank" rel="noopener noreferrer">${QUOTE_POST_SVG}<span>Quoted post by @${hl(att.handle)}</span>${EXTERNAL_ARROW_SVG}</a>`;
            }
            return `<a class="tweet-attachment" href="${escapeHtml(att.url)}" target="_blank" rel="noopener noreferrer">${PHOTO_SVG}<span>Photo on X</span>${EXTERNAL_ARROW_SVG}</a>`;
        }).join('')}</div>`
        : '';

    const hasFooter = parsed.reposts > 0 || parsed.likes > 0 || Boolean(parsed.note);
    const footerHtml = hasFooter
        ? `<footer class="tweet-footer">
            ${parsed.reposts > 0 ? `<span class="tweet-metric is-repost" title="${escapeHtml(`${parsed.reposts.toLocaleString('en-US')} repost${parsed.reposts === 1 ? '' : 's'}`)}">${REPOST_SVG}<span>${escapeHtml(formatCompactCount(parsed.reposts))}</span></span>` : ''}
            ${parsed.likes > 0 ? `<span class="tweet-metric is-like" title="${escapeHtml(`${parsed.likes.toLocaleString('en-US')} like${parsed.likes === 1 ? '' : 's'}`)}">${LIKE_HEART_SVG}<span>${escapeHtml(formatCompactCount(parsed.likes))}</span></span>` : ''}
            ${parsed.note ? `<span class="timeline-inline-note tweet-note">${hl(parsed.note)}</span>` : ''}
        </footer>`
        : '';

    const avatarSvg = parsed.isTwitter ? TWITTER_BIRD_SVG : POST_BUBBLE_SVG;

    return `<article class="tweet-card">
        <div class="tweet-avatar" aria-hidden="true">${avatarSvg}</div>
        <header class="tweet-header">
            <div class="tweet-meta">${authorHtml}${timeHtml}</div>
            ${permalinkIconHtml}
        </header>
        ${repostContextHtml}
        ${replyContextHtml}
        ${bodyHtml}
        ${attachmentsHtml}
        ${footerHtml}
    </article>`;
}
