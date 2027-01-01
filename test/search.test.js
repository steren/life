import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { dbService } from '../src/db.js';
import {
    getTablePage,
    getTimelineMatchingDays,
    getTransactionCategories,
    getTransactionsPage,
    searchArchive
} from '../src/services/data-repository.js';
import { localNoonTs } from '../src/utils/day-range.js';
import {
    buildSearchSnippet,
    escapeLikePattern,
    highlightSearchHtml,
    matchesSearchTokens,
    tokenizeSearchQuery
} from '../src/utils/search.js';

const tempDirs = [];
function makeTempDbPath(name = 'search') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'life-search-'));
    tempDirs.push(dir);
    return path.join(dir, `${name}.sqlite`);
}

after(() => {
    dbService.close();
    for (const dir of tempDirs) {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

describe('Search utilities (src/utils/search.js)', () => {
    it('tokenizes multi-word queries and preserves quoted exact phrases', () => {
        assert.deepStrictEqual(tokenizeSearchQuery('  Tokyo   Ramen  '), ['tokyo', 'ramen']);
        assert.deepStrictEqual(
            tokenizeSearchQuery('"Whole Foods" organic coffee "whole foods"'),
            ['whole foods', 'organic', 'coffee']
        );
        assert.deepStrictEqual(tokenizeSearchQuery(''), []);
        assert.deepStrictEqual(tokenizeSearchQuery(null), []);
    });

    it('escapes SQLite LIKE wildcards literally', () => {
        assert.strictEqual(escapeLikePattern('100%_off\\deal'), '100\\%\\_off\\\\deal');
        assert.strictEqual(matchesSearchTokens(['Blue Bottle', 'San Francisco'], ['bottle', 'francisco']), true);
        assert.strictEqual(matchesSearchTokens(['Blue Bottle'], ['bottle', 'tokyo']), false);
    });

    it('highlights raw matches safely without XSS or HTML-entity corruption', () => {
        // Must NOT match "amp" inside "&amp;" after escaping
        assert.strictEqual(
            highlightSearchHtml('AT&T & Sons', 'amp'),
            'AT&amp;T &amp; Sons'
        );

        // Escapes untrusted HTML in both text and matched slice
        assert.strictEqual(
            highlightSearchHtml('<script>alert("xss")</script>', 'alert("xss")'),
            '&lt;script&gt;<mark class="search-highlight">alert(&quot;xss&quot;)</mark>&lt;/script&gt;'
        );

        // Longest phrase wins over shorter sub-token at the same index
        assert.strictEqual(
            highlightSearchHtml('Trip to New York City', '"new york" new'),
            'Trip to <mark class="search-highlight">New York</mark> City'
        );
    });

    it('centers long text snippets around the first matched token', () => {
        const longText = 'A'.repeat(120) + ' HiddenTreasureKeyword ' + 'B'.repeat(120);
        const snippet = buildSearchSnippet(longText, 'hiddentreasurekeyword', 80);
        assert.ok(snippet.includes('HiddenTreasureKeyword'));
        assert.ok(snippet.startsWith('…'));
        assert.ok(snippet.endsWith('…'));
    });
});

describe('Cross-archive, Timeline, Finance, and Data Explorer SQLite searches', () => {
    it('searches across all domains, collapses repeated songs/foods/recurrences, and respects wildcards', async () => {
        const dbPath = makeTempDbPath('archive');
        await dbService.connectNode(dbPath);

        const july10 = localNoonTs('2025-07-10');
        const july11 = localNoonTs('2025-07-11');
        const july12 = localNoonTs('2025-07-12');
        const aug05 = localNoonTs('2025-08-05');

        // 1. Multi-day place visit (July 10 -> July 12) + transit travel
        dbService.query(
            `INSERT INTO visits (timestamp, end_timestamp, lat, lng, name, address, semantic_type, source, note)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [july10, july12, 35.6762, 139.6503, 'Shibuya Hotel', 'Tokyo, Japan', 'TYPE_HOTEL', 'google-timeline', 'Great rooftop view']
        );
        dbService.query(
            `INSERT INTO travels (timestamp, end_timestamp, activity_type, distance_meters, transit_line, from_stop, to_stop, source)
             VALUES (?, ?, 'IN_TRAIN', 3100, 'Yamanote', 'Shinjuku', 'Harajuku', 'google-timeline')`,
            [july11, july11 + 600000]
        );

        // 2. Recurring calendar event + single event
        dbService.query(
            `INSERT INTO calendar_events (timestamp, end_timestamp, uid, title, location, rrule, source)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [localNoonTs('2025-07-01'), localNoonTs('2025-07-01') + 3600000, 'uid-standup', 'Tokyo Trip Planning', 'Zoom', 'FREQ=WEEKLY;COUNT=4', 'google_calendar']
        );

        // 3. Multi-currency transactions
        dbService.query(
            `INSERT INTO transactions (timestamp, account, amount_cents, currency, description, category, source, note) VALUES
             (?, 'SFCU Checking', -4250, 'USD', 'TOKYO RAMEN BAR', 'Dining', 'sfcu', 'Spicy miso'),
             (?, 'SFCU Checking', -1800, 'USD', '100% PURE COFFEE', 'Dining', 'sfcu', NULL),
             (?, 'SG Checking', -3500, 'EUR', 'TOKYO METRO PASS', 'Transit', 'sg', NULL)`,
            [july11, july12, july11]
        );

        // 4. Scuba dive + workout
        dbService.query(
            `INSERT INTO dives (timestamp, dive_number, spot, city, country, lat, lng, max_depth_meters, duration_minutes, source, note)
             VALUES (?, 42, 'Blue Corner', 'Koror', 'Palau', 7.136, 134.222, 28.4, 48, 'divelog', 'Sharks everywhere in Tokyo group')`,
            [aug05]
        );
        dbService.query(
            `INSERT INTO activities (timestamp, end_timestamp, type, distance_meters, calories_kcal, source)
             VALUES (?, ?, 'Running', 10200, 620, 'withings')`,
            [july11, july11 + 3100000]
        );

        // 5. Repeated food entries (3 logs of Matcha Latte)
        for (const ts of [july10, july11, july12]) {
            dbService.query(
                `INSERT INTO nutrition_servings (timestamp, meal_group, food_name, amount, energy_kcal, source)
                 VALUES (?, 'Breakfast', 'Tokyo Matcha Latte', '1 cup', 140, 'cronometer')`,
                [ts]
            );
        }

        // 6. Repeated music plays (4 plays of same track)
        for (let i = 0; i < 4; i++) {
            dbService.query(
                `INSERT INTO music (timestamp, content_type, track_name, artist_name, album_name, duration_ms, source)
                 VALUES (?, 'track', 'Tokyo Drift', 'Teriyaki Boyz', 'Fast & Furious', 255000, 'spotify')`,
                [july10 + i * 600000]
            );
        }

        // 7. Social post
        dbService.query(
            `INSERT INTO posts (timestamp, text, post_id, likes, source)
             VALUES (?, 'Landed in Tokyo for ramen and diving!', 'p-1', 19, 'twitter')`,
            [july10]
        );

        // 8. Standalone sensor note on `weight` (not one of the 7 primary tables)
        dbService.query(
            `INSERT INTO weight (timestamp, weight_kg, source, note)
             VALUES (?, 73.4, 'withings', 'Back from Tokyo trip')`,
            [aug05]
        );

        // Global search for "Tokyo" hits ALL 8 categories!
        const allRes = searchArchive('Tokyo');
        assert.strictEqual(allRes.countsByCategory.places, 1);

        // Transit travel search hits `travels` under places category
        const transitRes = searchArchive('Yamanote');
        assert.strictEqual(transitRes.countsByCategory.places, 1);
        assert.ok(transitRes.results[0].subtitle.includes('Shinjuku → Harajuku'));
        assert.strictEqual(allRes.countsByCategory.calendar, 1);
        assert.strictEqual(allRes.countsByCategory.finance, 2);
        assert.strictEqual(allRes.countsByCategory.health, 1);
        assert.strictEqual(allRes.countsByCategory.nutrition, 1); // 3 logs collapsed into 1 item
        assert.strictEqual(allRes.countsByCategory.music, 1); // 4 plays collapsed into 1 item
        assert.strictEqual(allRes.countsByCategory.social, 1);
        assert.strictEqual(allRes.countsByCategory.notes, 2); // weight note + dive note mentioning Tokyo

        // Multi-word context + note search ("Tokyo miso" -> merchant "TOKYO RAMEN BAR" + note "Spicy miso")
        const contextNoteRes = searchArchive('Tokyo miso', { category: 'notes' });
        assert.strictEqual(contextNoteRes.results.length, 1);
        assert.strictEqual(contextNoteRes.results[0].title, 'Spicy miso');

        const musicHit = allRes.results.find(r => r.category === 'music');
        assert.ok(musicHit);
        assert.strictEqual(musicHit.meta, '4 plays');

        const foodHit = allRes.results.find(r => r.category === 'nutrition');
        assert.ok(foodHit);
        assert.ok(foodHit.meta.includes('3 logs'));

        const calHit = allRes.results.find(r => r.category === 'calendar');
        assert.ok(calHit);
        assert.ok(calHit.meta.startsWith('Recurring'));

        // Category filtering preserves countsByCategory across all tabs so UI chips stay populated
        const financeOnly = searchArchive('Tokyo', { category: 'finance' });
        assert.strictEqual(financeOnly.results.length, 2);
        assert.strictEqual(financeOnly.countsByCategory.places, 1);
        assert.strictEqual(financeOnly.countsByCategory.music, 1);

        // Literal '%' wildcard safety: searching "100%" matches ONLY "100% PURE COFFEE", not every row
        const literalPct = searchArchive('100%');
        assert.strictEqual(literalPct.totalMatches, 1);
        assert.strictEqual(literalPct.results[0].title, '100% PURE COFFEE');

        // Searching transactions by decimal major-unit amount ("42.50")
        const amountSearch = searchArchive('42.50');
        assert.strictEqual(amountSearch.countsByCategory.finance, 1);
        assert.strictEqual(amountSearch.results[0].title, 'TOKYO RAMEN BAR');

        // Timeline day filter expands multi-day place visits (July 10, 11, 12) & recurring calendar occurrences
        const rangeStart = new Date('2025-07-01T00:00:00').getTime();
        const rangeEnd = new Date('2025-08-31T23:59:59.999').getTime();
        const hotelDays = getTimelineMatchingDays('Shibuya Hotel', rangeStart, rangeEnd);
        assert.deepStrictEqual(hotelDays, ['2025-07-12', '2025-07-11', '2025-07-10']);

        const planningDays = getTimelineMatchingDays('"Trip Planning"', rangeStart, rangeEnd);
        assert.strictEqual(planningDays.length, 4);

        // Finance transaction search, category list, and multi-currency net totals
        assert.deepStrictEqual(getTransactionCategories(), ['Dining', 'Transit']);
        const txTokyo = getTransactionsPage({ search: 'Tokyo' });
        assert.strictEqual(txTokyo.totalRows, 2);
        assert.strictEqual(txTokyo.netByCurrency.length, 2);
        const usdNet = txTokyo.netByCurrency.find(c => c.currency === 'USD');
        const eurNet = txTokyo.netByCurrency.find(c => c.currency === 'EUR');
        assert.strictEqual(usdNet.netCents, -4250);
        assert.strictEqual(eurNet.netCents, -3500);

        const txDining = getTransactionsPage({ category: 'Dining' });
        assert.strictEqual(txDining.totalRows, 2);

        // Data Explorer getTablePage search filtering
        const filteredTable = getTablePage('transactions', { search: 'miso' });
        assert.strictEqual(filteredTable.totalRows, 1);
        assert.strictEqual(filteredTable.rows[0].description, 'TOKYO RAMEN BAR');
    });
});
