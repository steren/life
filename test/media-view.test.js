import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { dbService } from '../src/db.js';
import { getTweetsPage, getTweetsSummary } from '../src/services/data-repository.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const tempDirs = [];

function makeTempDbPath(prefix = 'media') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'life-media-'));
    tempDirs.push(dir);
    return path.join(dir, `${prefix}.sqlite`);
}

after(() => {
    dbService.close();
    for (const dir of tempDirs) {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// Minimal DOM custom-element shim so MediaView & subviews load cleanly in Node.js.
if (typeof globalThis.HTMLElement === 'undefined') {
    globalThis.HTMLElement = class HTMLElement {
        constructor() {
            this.isConnected = true;
            this._attrs = new Map();
            this.innerHTML = '';
        }
        setAttribute(k, v) { this._attrs.set(k, String(v)); }
        getAttribute(k) { return this._attrs.has(k) ? this._attrs.get(k) : null; }
        removeAttribute(k) { this._attrs.delete(k); }
        hasAttribute(k) { return this._attrs.has(k); }
        addEventListener() {}
        removeEventListener() {}
        querySelector() { return null; }
        querySelectorAll() { return []; }
        closest() { return null; }
        replaceChildren() { this.innerHTML = ''; }
    };
}
if (typeof globalThis.MutationObserver === 'undefined') {
    globalThis.MutationObserver = class MutationObserver {
        observe() {}
        disconnect() {}
    };
}
if (typeof globalThis.customElements === 'undefined') {
    const registry = new Map();
    globalThis.customElements = {
        define(name, ctor) { registry.set(name, ctor); },
        get(name) { return registry.get(name); }
    };
}

const { MEDIA_SUBVIEWS, MediaView } = await import('../src/views/media-view.js');
const { MediaMoviesView } = await import('../src/views/media/movies-view.js');
const { MediaBooksView } = await import('../src/views/media/books-view.js');
const { MediaTweetsView } = await import('../src/views/media/tweets-view.js');

describe('Media top-bar navigation & sub-tab views (Music, Movies, Books, Tweets)', () => {
    it('replaces Music with Media in index.html top navigation and declares Music, Movies, Books, Tweets sub-tabs', () => {
        const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf-8');

        const mainNavMatch = indexHtml.match(/<nav class="main-nav"[^>]*>([\s\S]*?)<\/nav>/);
        assert.ok(mainNavMatch, 'index.html must contain .main-nav');
        const mainNavHtml = mainNavMatch[1];
        assert.ok(mainNavHtml.includes('href="#/media"'), 'Top bar must include #/media link');
        assert.ok(/>Media<\/a>/.test(mainNavHtml), 'Top bar link must display Media');
        assert.ok(!mainNavHtml.includes('href="#/music"'), 'Top bar must no longer display #/music');

        assert.deepStrictEqual(MEDIA_SUBVIEWS, ['music', 'movies', 'books', 'tweets']);

        const mediaTemplateMatch = indexHtml.match(/<template id="media-view-template">([\s\S]*?)<\/template>/);
        assert.ok(mediaTemplateMatch, 'index.html must define #media-view-template');
        const subviewMatches = [...mediaTemplateMatch[1].matchAll(/data-subview="([^"]+)"[^>]*>([^<]+)<\/a>/g)];
        assert.deepStrictEqual(
            subviewMatches.map(m => ({ id: m[1], label: m[2].trim() })),
            [
                { id: 'music', label: 'Music' },
                { id: 'movies', label: 'Movies' },
                { id: 'books', label: 'Books' },
                { id: 'tweets', label: 'Tweets' }
            ]
        );
    });

    it('switches MediaView active sub-tabs, updates aria-current="page", and renders Movies & Books empty states', async () => {
        const makeLink = (subview) => {
            const attrs = new Map([['data-subview', subview]]);
            const classes = new Set();
            return {
                dataset: { subview },
                classList: {
                    toggle(name, force) {
                        if (force) classes.add(name);
                        else classes.delete(name);
                    },
                    contains(name) { return classes.has(name); }
                },
                setAttribute(k, v) { attrs.set(k, String(v)); },
                removeAttribute(k) { attrs.delete(k); },
                getAttribute(k) { return attrs.get(k) ?? null; },
                scrollIntoView() {}
            };
        };

        const links = MEDIA_SUBVIEWS.map(makeLink);
        let mountedChild = null;
        const contentBox = {
            get firstElementChild() { return mountedChild; },
            set innerHTML(val) {
                if (val === '') mountedChild = null;
            },
            replaceChildren(...nodes) {
                mountedChild = nodes[0] ?? null;
            },
            appendChild(el) { mountedChild = el; }
        };

        const origDoc = globalThis.document;
        globalThis.document = {
            getElementById() { return null; },
            createElement(tag) {
                const el = {
                    tagName: tag.toUpperCase(),
                    attrs: new Map(),
                    setAttribute(k, v) { this.attrs.set(k, String(v)); },
                    setDateRange(s, e) {
                        this.startDate = s;
                        this.endDate = e;
                    },
                    applyExternalSearch(opts) {
                        this.appliedSearch = opts;
                    }
                };
                return el;
            }
        };

        try {
            const view = new MediaView();
            view._startDate = '2025-01-01';
            view._endDate = '2025-12-31';
            view.querySelectorAll = (sel) => (sel === '.media-nav a' ? links : []);
            view.querySelector = (sel) => (sel === '#media-content' ? contentBox : null);

            // Default subview is Music
            await view.loadSubView(null);
            assert.strictEqual(mountedChild.tagName, 'MUSIC-VIEW');
            assert.strictEqual(links[0].getAttribute('aria-current'), 'page');
            assert.strictEqual(links[3].getAttribute('aria-current'), null);

            // Switch to Movies, Books, and Tweets
            await view.loadSubView('movies');
            assert.strictEqual(mountedChild.tagName, 'MEDIA-MOVIES-VIEW');
            assert.strictEqual(links[1].getAttribute('aria-current'), 'page');
            assert.strictEqual(links[0].getAttribute('aria-current'), null);

            await view.loadSubView('books');
            assert.strictEqual(mountedChild.tagName, 'MEDIA-BOOKS-VIEW');
            assert.strictEqual(links[2].getAttribute('aria-current'), 'page');

            // External search automatically activates Tweets sub-tab and forwards query
            view.applyExternalSearch({ query: '#scuba' });
            await Promise.resolve();
            assert.strictEqual(mountedChild.tagName, 'MEDIA-TWEETS-VIEW');
            assert.strictEqual(links[3].getAttribute('aria-current'), 'page');
            assert.deepStrictEqual(mountedChild.appliedSearch, { query: '#scuba' });

            // Date range updates propagate atomically to active subview
            view._startDate = '2025-07-18';
            view._endDate = '2025-07-18';
            view.onDateRangeChanged();
            assert.strictEqual(mountedChild.startDate, '2025-07-18');
            assert.strictEqual(mountedChild.endDate, '2025-07-18');

            // Movies & Books placeholder views render semantic cards without errors
            const moviesView = new MediaMoviesView();
            moviesView.render();
            assert.ok(moviesView.innerHTML.includes('<h3>Movies</h3>'));

            const booksView = new MediaBooksView();
            booksView.render();
            assert.ok(booksView.innerHTML.includes('<h3>Books</h3>'));
            assert.ok(typeof MediaTweetsView === 'function');
        } finally {
            globalThis.document = origDoc;
        }
    });

    it('computes SQLite tweet summaries, filters posts/replies/reposts, merges Note Tweets, and paginates searches', async () => {
        const dbPath = makeTempDbPath('tweets');
        await dbService.connectNode(dbPath);

        const t1 = new Date(2025, 4, 10, 9, 30, 0).getTime();   // 2025-05-10 original post
        const t2 = new Date(2025, 4, 10, 14, 15, 0).getTime();  // 2025-05-10 reply
        const t3 = new Date(2025, 4, 12, 18, 0, 0).getTime();   // 2025-05-12 repost (RT @...)
        const t4 = new Date(2024, 10, 5, 12, 0, 0).getTime();   // 2024-11-05 out-of-range post

        dbService.query(
            `INSERT INTO posts (timestamp, text, post_id, likes, reposts, reply_to, source, note)
             VALUES (?, ?, ?, ?, ?, ?, 'twitter', ?)`,
            [t1, 'Shipped local-first SQLite charts today! #sqlite https://x.com/steren/status/101/photo/1', '101', 35, 8, null, 'Launch thread']
        );
        dbService.query(
            `INSERT INTO posts (timestamp, text, post_id, likes, reposts, reply_to, source)
             VALUES (?, ?, ?, ?, ?, ?, 'twitter')`,
            [t2, '@alice Totally agree — 100% offline works great.', '102', 5, 1, 'alice']
        );
        dbService.query(
            `INSERT INTO posts (timestamp, text, post_id, likes, reposts, reply_to, source)
             VALUES (?, ?, ?, ?, ?, ?, 'twitter')`,
            [t3, 'RT @sqlite_org: SQLite 3.50 released with faster queries.', '103', 9000, 1500, null]
        );
        dbService.query(
            `INSERT INTO posts (timestamp, text, post_id, likes, reposts, reply_to, source)
             VALUES (?, ?, ?, ?, ?, ?, 'twitter')`,
            [t4, 'Autumn hike in the redwoods.', '100', 12, 2, null]
        );

        const summary = getTweetsSummary('2025-05-01', '2025-05-31');
        assert.strictEqual(summary.totalPosts, 3);
        assert.strictEqual(summary.allTimePosts, 4);
        assert.strictEqual(summary.originalCount, 1);
        assert.strictEqual(summary.replyCount, 1);
        assert.strictEqual(summary.repostCount, 1);
        // Likes & reposts received count own posts/replies (35+5=40, 8+1=9), excluding RT'd viral posts (9000)
        assert.strictEqual(summary.totalLikes, 40);
        assert.strictEqual(summary.totalReposts, 9);
        assert.strictEqual(summary.dailyCounts.length, 2); // May 10 (2 tweets) and May 12 (1 tweet)

        // Filter by type
        const originals = getTweetsPage({ startDate: '2025-05-01', endDate: '2025-05-31', filter: 'original' });
        assert.strictEqual(originals.totalRows, 1);
        assert.strictEqual(originals.rows[0].post_id, '101');
        assert.strictEqual(originals.ownerHandle, 'steren');

        const replies = getTweetsPage({ startDate: '2025-05-01', endDate: '2025-05-31', filter: 'replies' });
        assert.strictEqual(replies.totalRows, 1);
        assert.strictEqual(replies.rows[0].reply_to, 'alice');

        const reposts = getTweetsPage({ startDate: '2025-05-01', endDate: '2025-05-31', filter: 'reposts' });
        assert.strictEqual(reposts.totalRows, 1);
        assert.strictEqual(reposts.rows[0].post_id, '103');

        // Literal '%' wildcard safety & note search
        const pctSearch = getTweetsPage({ search: '100%' });
        assert.strictEqual(pctSearch.totalRows, 1);
        assert.strictEqual(pctSearch.rows[0].post_id, '102');

        const noteSearch = getTweetsPage({ search: '"Launch thread"' });
        assert.strictEqual(noteSearch.totalRows, 1);
        assert.strictEqual(noteSearch.rows[0].post_id, '101');

        // Pagination
        const page1 = getTweetsPage({ page: 1, pageSize: 2 });
        assert.strictEqual(page1.totalRows, 4);
        assert.strictEqual(page1.pageCount, 2);
        assert.strictEqual(page1.rows.length, 2);
        assert.strictEqual(page1.rows[0].post_id, '103'); // Newest first
    });
});
