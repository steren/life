import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

import { TwitterImporter, resolveTcoUrl, resolveTcoLinksInPosts } from './twitter.js';
import { DataImporter } from '../../services/data-importer.js';

const samplePath = path.resolve(import.meta.dirname, '../../../data-samples/social/twitter/tweets.js');
const sampleContent = fs.readFileSync(samplePath, 'utf-8');

// Same prefix stripping DataImporter applies to window.YTD archive files.
const jsonData = JSON.parse(sampleContent.slice(sampleContent.indexOf('=') + 1));

test('detect recognizes a Twitter archive tweet list', () => {
    assert.strictEqual(TwitterImporter.detect(jsonData), true);
    assert.strictEqual(TwitterImporter.detect([]), false);
    assert.strictEqual(TwitterImporter.detect([{ ts: 'x', spotify_track_uri: 'y' }]), false);
    assert.strictEqual(TwitterImporter.detect({ semanticSegments: [] }), false);
});

test('extractItems unwraps the tweet property', () => {
    const items = TwitterImporter.extractItems(jsonData);
    assert.strictEqual(items.length, 8);
    assert.ok(items.every(t => 'full_text' in t && 'created_at' in t));
});

test('mapRow maps a tweet to the posts table', () => {
    const items = TwitterImporter.extractItems(jsonData);
    const mapped = TwitterImporter.mapRow(items[0]);

    assert.strictEqual(mapped.timestamp, Date.UTC(2025, 0, 15, 17, 30, 0));
    assert.strictEqual(mapped.text, 'Started tracking all my life data in a local-first dashboard. Neat!');
    assert.strictEqual(mapped.post_id, '1875000000000000001');
    assert.strictEqual(mapped.likes, 12);
    assert.strictEqual(mapped.reposts, 2);
    assert.strictEqual(mapped.reply_to, null);
    assert.strictEqual(mapped.lang, 'en');
    assert.strictEqual(mapped.source, 'twitter');
});

test('mapRow keeps the replied-to screen name', () => {
    const items = TwitterImporter.extractItems(jsonData);
    const reply = items.find(t => t.in_reply_to_screen_name);
    const mapped = TwitterImporter.mapRow(reply);
    assert.strictEqual(mapped.reply_to, 'afriend');
});

test('mapRow returns null for invalid rows', () => {
    assert.strictEqual(TwitterImporter.mapRow(null), null);
    assert.strictEqual(TwitterImporter.mapRow({}), null);
    assert.strictEqual(TwitterImporter.mapRow({ full_text: 'x', created_at: 'not a date' }), null);
});

test('mapRow expands shortened t.co URLs, decodes HTML entities, and imports note_tweet items', () => {
    const items = TwitterImporter.extractItems(jsonData);
    const linkTweet = items.find(t => t.id_str === '1935000000000000007');
    const mappedLink = TwitterImporter.mapRow(linkTweet);
    assert.strictEqual(mappedLink.text, 'New blog post about data viz: https://example.com/blog');

    const encoded = TwitterImporter.mapRow({
        id_str: '999',
        created_at: 'Wed Oct 10 20:19:24 +0000 2018',
        full_text: 'A &amp; B &lt;3 &quot;quotes&quot;'
    });
    assert.strictEqual(encoded.text, 'A & B <3 "quotes"');

    const noteArchive = [{
        noteTweet: {
            noteTweetId: 'nt-42',
            createdAt: '2025-09-01T12:00:00.000Z',
            core: {
                text: 'Long note: https://t.co/xyz &amp; https://t.co/camel',
                urls: [
                    { url: 'https://t.co/xyz', expanded_url: 'https://example.org/deep-dive' },
                    { shortUrl: 'https://t.co/camel', expandedUrl: 'https://example.org/camel-case' }
                ]
            }
        }
    }];
    assert.strictEqual(TwitterImporter.detect(noteArchive), true);
    const mappedNote = TwitterImporter.mapRow(TwitterImporter.extractItems(noteArchive)[0]);
    assert.strictEqual(mappedNote.post_id, 'nt-42');
    assert.strictEqual(mappedNote.text, 'Long note: https://example.org/deep-dive & https://example.org/camel-case');
});

test('resolveTcoUrl resolves 3xx Location headers, chained t.co hops, and HTML meta-refresh fallbacks', async () => {
    const calls = [];
    const mockFetch = async (url, init = {}) => {
        calls.push({ url, method: init.method, redirect: init.redirect });
        if (url === 'https://t.co/direct' && init.method === 'HEAD') {
            return {
                status: 301,
                headers: new Headers({ location: 'https://example.com/article?a=1&b=2' })
            };
        }
        if (url === 'https://t.co/hop1' && init.method === 'HEAD') {
            return {
                status: 302,
                headers: new Headers({ location: 'https://t.co/hop2' })
            };
        }
        if (url === 'https://t.co/hop2' && init.method === 'HEAD') {
            return {
                status: 301,
                headers: new Headers({ location: 'https://example.org/final' })
            };
        }
        if (url === 'https://t.co/metaRefresh') {
            if (init.method === 'HEAD') {
                return { status: 200, headers: new Headers() };
            }
            return {
                status: 200,
                headers: new Headers({ 'content-type': 'text/html' }),
                text: async () => '<head><noscript><META http-equiv="refresh" content="0;URL=https://example.net/page?x=1&amp;y=2"></noscript></head>'
            };
        }
        if (url === 'https://t.co/jsReplace') {
            if (init.method === 'HEAD') {
                return { status: 405, headers: new Headers() };
            }
            return {
                status: 200,
                headers: new Headers({ 'content-type': 'text/html' }),
                text: async () => '<script>window.opener=null;location.replace("https:\\/\\/example.dev\\/app")</script>'
            };
        }
        if (url === 'https://t.co/dead') {
            return { status: 404, headers: new Headers() };
        }
        throw new Error('network error');
    };

    assert.strictEqual(
        await resolveTcoUrl('https://t.co/direct', { fetchImpl: mockFetch }),
        'https://example.com/article?a=1&b=2'
    );
    assert.strictEqual(
        await resolveTcoUrl('https://t.co/hop1', { fetchImpl: mockFetch }),
        'https://example.org/final'
    );
    assert.strictEqual(
        await resolveTcoUrl('https://t.co/metaRefresh', { fetchImpl: mockFetch }),
        'https://example.net/page?x=1&y=2'
    );
    assert.strictEqual(
        await resolveTcoUrl('https://t.co/jsReplace', { fetchImpl: mockFetch }),
        'https://example.dev/app'
    );
    assert.strictEqual(await resolveTcoUrl('https://t.co/dead', { fetchImpl: mockFetch }), null);
    assert.strictEqual(await resolveTcoUrl('https://t.co/offline', { fetchImpl: mockFetch }), null);
    assert.strictEqual(await resolveTcoUrl('https://example.com/not-tco', { fetchImpl: mockFetch }), null);
    assert.ok(calls.every(c => c.redirect === 'manual'));
});

test('TwitterImporter.postProcess resolves remaining t.co links via DataImporter.parseAndMap with caching and opt-out', async () => {
    const notePayload = `window.YTD.note_tweet.part0 = ${JSON.stringify([
        {
            noteTweet: {
                noteTweetId: 'nt-100',
                createdAt: '2026-11-30T04:30:13.000Z',
                core: {
                    text: 'Ported Inkscape https://t.co/abc and also https://t.co/abc123 and broken https://t.co/broken',
                    urls: []
                }
            }
        },
        {
            noteTweet: {
                noteTweetId: 'nt-101',
                createdAt: '2026-11-30T05:00:00.000Z',
                core: {
                    text: 'Same link again: https://t.co/abc',
                    urls: []
                }
            }
        }
    ])}`;

    const fetchCounts = new Map();
    const mockFetch = async (url) => {
        fetchCounts.set(url, (fetchCounts.get(url) || 0) + 1);
        if (url === 'https://t.co/abc') {
            return { status: 301, headers: new Headers({ location: 'https://inkscape.example/wasm' }) };
        }
        if (url === 'https://t.co/abc123') {
            return { status: 301, headers: new Headers({ location: 'https://blender.example/webgpu' }) };
        }
        return { status: 404, headers: new Headers() };
    };

    const sharedCache = new Map();
    let reportedStats = null;
    const parsed = await DataImporter.parseAndMap('note-tweet.js', notePayload, {
        fetch: mockFetch,
        tcoCache: sharedCache,
        onTcoResolved: (stats) => { reportedStats = stats; }
    });

    assert.strictEqual(parsed.abortedResult, undefined);
    const posts = parsed.itemsByTable.posts;
    assert.strictEqual(posts.length, 2);
    assert.strictEqual(
        posts[0].text,
        'Ported Inkscape https://inkscape.example/wasm and also https://blender.example/webgpu and broken https://t.co/broken'
    );
    assert.strictEqual(posts[1].text, 'Same link again: https://inkscape.example/wasm');
    assert.deepStrictEqual(reportedStats, { total: 3, resolved: 2, failed: 1 });

    // Deduplicated within batch: each unique URL fetched once
    assert.strictEqual(fetchCounts.get('https://t.co/abc'), 1);
    assert.strictEqual(fetchCounts.get('https://t.co/abc123'), 1);
    assert.strictEqual(fetchCounts.get('https://t.co/broken'), 1);

    // Reusing sharedCache avoids any additional network requests
    const cachedPosts = [{ text: 'Cached: https://t.co/abc' }];
    await resolveTcoLinksInPosts(cachedPosts, { fetch: mockFetch, tcoCache: sharedCache });
    assert.strictEqual(cachedPosts[0].text, 'Cached: https://inkscape.example/wasm');
    assert.strictEqual(fetchCounts.get('https://t.co/abc'), 1);

    // Opt-out via resolveTcoLinks: false skips HTTP resolution entirely
    let calledWhenDisabled = false;
    const skipped = await DataImporter.parseAndMap('note-tweet.js', notePayload, {
        resolveTcoLinks: false,
        fetch: async () => {
            calledWhenDisabled = true;
            return { status: 301, headers: new Headers({ location: 'https://should-not-run.example' }) };
        }
    });
    assert.strictEqual(calledWhenDisabled, false);
    assert.match(skipped.itemsByTable.posts[0].text, /https:\/\/t\.co\/abc\b/);
});
