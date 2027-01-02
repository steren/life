import { test } from 'node:test';
import assert from 'node:assert';

import {
    formatDisplayUrl,
    formatTweetRichTextHtml,
    inferAuthorHandleFromPosts,
    mergeNoteTweetDuplicates,
    parseTweetForDisplay,
    renderTweetCardHtml
} from './tweet-format.js';

test('mergeNoteTweetDuplicates unifies truncated tweets.js preview with full note-tweet.js text', () => {
    const ts = Date.UTC(2026, 10, 30, 4, 30, 12);
    const truncatedPreview = {
        timestamp: ts,
        post_id: '2127258987771076760',
        likes: 76,
        reposts: 7,
        reply_to: null,
        source: 'twitter',
        text: 'I was curious to see how existing desktop software could be ported to the client-side web without emulating the whole Linux kernel.\n\n3 different approaches:\n- Inkscape: compiled headless C++ core and graphics stack to WebAssembly, GTK4 UI replaced by a pure vanilla JS canvas UI.... https://x.com/steren/status/2127258987771076760/photo/1'
    };
    const fullNoteTweet = {
        timestamp: ts + 1000,
        post_id: '2127258987700000099',
        likes: null,
        reposts: null,
        reply_to: null,
        source: 'twitter',
        text: 'I was curious to see how existing desktop software could be ported to the client-side web without emulating the whole Linux kernel.\n\n3 different approaches:\n- Inkscape: compiled headless C++ core and graphics stack to WebAssembly, GTK4 UI replaced by a pure vanilla JS canvas UI. https://t.co/C17wtMvPhE\n- Blender: adapted native C++ desktop app to WebAssembly with WebGPU.\n- TrenchBroom: C++/Qt 6/OpenGL compiled to WebAssembly / WebGL.'
    };
    const distinctReply = {
        timestamp: ts + 3000,
        post_id: '2127258999999999999',
        likes: 2,
        reposts: 0,
        reply_to: 'steren',
        source: 'twitter',
        text: 'Links to all three WebAssembly demos below...'
    };

    const merged = mergeNoteTweetDuplicates([fullNoteTweet, truncatedPreview, distinctReply]);
    assert.strictEqual(merged.length, 2);

    assert.strictEqual(merged[0].post_id, '2127258987771076760');
    assert.strictEqual(merged[0].likes, 76);
    assert.strictEqual(merged[0].reposts, 7);
    assert.match(merged[0].text, /- Blender:/);
    assert.match(merged[0].text, /- TrenchBroom:/);
    assert.match(merged[0].text, /https:\/\/x\.com\/steren\/status\/2127258987771076760\/photo\/1/);

    assert.strictEqual(merged[1].post_id, '2127258999999999999');
});

test('inferAuthorHandleFromPosts detects owner handle only from self-authored status URLs', () => {
    const quotedOnly = {
        post_id: '100',
        text: 'Great thread https://x.com/otheruser/status/999'
    };
    const retweet = {
        post_id: '200',
        text: 'RT @someone: Check https://x.com/someone/status/200/photo/1'
    };
    const ownMediaTweet = {
        post_id: '2127282221769687269',
        text: '@SinkingStarGame 167 Gold HxB: ✔️ https://x.com/steren/status/2127282221769687269/photo/1'
    };

    assert.strictEqual(inferAuthorHandleFromPosts([quotedOnly, retweet]), null);
    assert.strictEqual(inferAuthorHandleFromPosts([quotedOnly, retweet, ownMediaTweet]), 'steren');
});

test('parseTweetForDisplay extracts multi-handle replies, retweets, media attachments, and quote links', () => {
    const multiReply = parseTweetForDisplay({
        timestamp: Date.UTC(2026, 10, 29, 18, 53, 0),
        post_id: '2127100000000000001',
        reply_to: 'kodejeet',
        likes: 2,
        reposts: 0,
        source: 'twitter',
        author_handle: 'steren',
        text: '@kodejeet @ladybirdbrowser PRs are disabled for non contributors.\n1. out of scope\n2. slop'
    });
    assert.deepStrictEqual(multiReply.replyHandles, ['kodejeet', 'ladybirdbrowser']);
    assert.strictEqual(multiReply.bodyText, 'PRs are disabled for non contributors.\n1. out of scope\n2. slop');
    assert.strictEqual(multiReply.permalinkUrl, 'https://x.com/steren/status/2127100000000000001');

    const mediaReply = parseTweetForDisplay({
        timestamp: Date.UTC(2026, 10, 30, 6, 2, 0),
        post_id: '2127282221769687269',
        reply_to: 'SinkingStarGame',
        source: 'twitter',
        text: '@SinkingStarGame 167 Gold HxB: ✔️ https://x.com/steren/status/2127282221769687269/photo/1'
    });
    assert.strictEqual(mediaReply.authorHandle, 'steren');
    assert.deepStrictEqual(mediaReply.replyHandles, ['SinkingStarGame']);
    assert.strictEqual(mediaReply.bodyText, '167 Gold HxB: ✔️');
    assert.strictEqual(mediaReply.attachments.length, 1);
    assert.strictEqual(mediaReply.attachments[0].type, 'photo');

    const repost = parseTweetForDisplay({
        text: 'RT @ladybirdbrowser: Pure vanilla WebAssembly!',
        source: 'twitter'
    });
    assert.strictEqual(repost.repostOf, 'ladybirdbrowser');
    assert.strictEqual(repost.bodyText, 'Pure vanilla WebAssembly!');

    const quoteTweet = parseTweetForDisplay({
        post_id: '555',
        source: 'twitter',
        text: 'Worth reading on local-first SQLite:\nhttps://x.com/afriend/status/1895000000000000000'
    });
    assert.strictEqual(quoteTweet.bodyText, 'Worth reading on local-first SQLite:');
    assert.strictEqual(quoteTweet.attachments.length, 1);
    assert.strictEqual(quoteTweet.attachments[0].type, 'quote');
    assert.strictEqual(quoteTweet.attachments[0].handle, 'afriend');
});

test('formatTweetRichTextHtml links mentions, hashtags, and URLs safely while ignoring emails and numbers', () => {
    assert.strictEqual(formatDisplayUrl('https://www.example.com/'), 'example.com');

    const html = formatTweetRichTextHtml(
        'Ping @afriend (#opensource, #1 priority, mail dev@example.com) at (https://en.wikipedia.org/wiki/C_(programming_language)). <script>alert(1)</script>',
        ['opensource', 'wikipedia']
    );

    assert.ok(!html.includes('<script>'));
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(html.includes('href="https://x.com/afriend"'));
    assert.ok(html.includes('href="https://x.com/hashtag/opensource"'));
    assert.ok(html.includes('#<mark class="search-highlight">opensource</mark>'));
    // '#1' and 'dev@example.com' must remain plain text
    assert.ok(!html.includes('hashtag/1'));
    assert.ok(!html.includes('x.com/example'));
    // Balanced Wikipedia parentheses kept in href, outer closing ').' kept outside
    assert.ok(html.includes('href="https://en.wikipedia.org/wiki/C_(programming_language)"'));
    assert.ok(html.includes('). &lt;script&gt;'));
});

test('renderTweetCardHtml produces semantic <article class="tweet-card"> with metrics and search highlights', () => {
    const cardHtml = renderTweetCardHtml(
        {
            timestamp: Date.UTC(2025, 0, 15, 17, 30, 0),
            post_id: '1875000000000000001',
            author_handle: 'steren',
            text: 'Started tracking all my life data in a local-first dashboard. #sqlite',
            likes: 12,
            reposts: 2,
            note: 'Pinned post',
            source: 'twitter'
        },
        { searchTokens: ['sqlite', 'pinned'] }
    );

    assert.ok(cardHtml.startsWith('<article class="tweet-card">'));
    assert.ok(cardHtml.includes('@steren'));
    assert.ok(cardHtml.includes('https://x.com/steren/status/1875000000000000001'));
    assert.ok(cardHtml.includes('#<mark class="search-highlight">sqlite</mark>'));
    assert.ok(cardHtml.includes('<mark class="search-highlight">Pinned</mark> post'));
    assert.ok(cardHtml.includes('tweet-metric is-repost'));
    assert.ok(cardHtml.includes('tweet-metric is-like'));
});
