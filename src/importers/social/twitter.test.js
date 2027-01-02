import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

import { TwitterImporter } from './twitter.js';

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
