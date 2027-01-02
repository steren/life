import { BaseImporter } from '../base-importer.js';

function decodeHtmlEntities(text) {
    if (!text || !text.includes('&')) return text;
    return text
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&#x27;/gi, "'")
        .replace(/&amp;/g, '&');
}

function expandTweetUrls(fullText, tweet) {
    let result = fullText;
    const urlGroups = [
        tweet.entities && tweet.entities.urls,
        tweet.entities && tweet.entities.media,
        tweet.extended_entities && tweet.extended_entities.media
    ];
    for (const list of urlGroups) {
        if (!Array.isArray(list)) continue;
        for (const entry of list) {
            const shortUrl = entry && (entry.url || entry.shortUrl);
            const expandedUrl = entry && (entry.expanded_url || entry.expandedUrl);
            if (shortUrl && expandedUrl) {
                result = result.split(shortUrl).join(expandedUrl);
            }
        }
    }
    return result;
}

/**
 * Imports tweets and long-form Note Tweets from a Twitter/X archive (`tweets.js`,
 * `tweets-part*.js`, `note-tweet.js`). Expands shortened `t.co` links from archive
 * entities and unescapes HTML entities (`&amp;`, `&lt;`, `&gt;`) so posts remain
 * self-contained and readable offline.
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
            const expanded = expandTweetUrls(rawText, { entities: nt.core });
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
}
