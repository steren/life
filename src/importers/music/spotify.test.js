import { describe, it } from 'node:test';
import assert from 'node:assert';
import { SpotifyImporter } from './spotify.js';
import { dbService } from '../../db.js';
import { DataImporter } from '../../services/data-importer.js';

describe('SpotifyImporter', () => {
    const sampleData = [
        {
            "ts": "2023-06-17T18:28:50Z",
            "platform": "android",
            "ms_played": 160768,
            "conn_country": "US",
            "ip_addr": "172.102.8.5",
            "master_metadata_track_name": "A Friend Like You",
            "master_metadata_album_artist_name": "Gabby's Dollhouse",
            "master_metadata_album_album_name": "A Friend Like You",
            "spotify_track_uri": "spotify:track:1V9uZoVhNlFAhV8uS0gC4l",
            "episode_name": null,
            "episode_show_name": null,
            "spotify_episode_uri": null,
            "audiobook_title": null,
            "audiobook_uri": null,
            "audiobook_chapter_uri": null,
            "audiobook_chapter_title": null,
            "reason_start": "trackdone",
            "reason_end": "trackdone",
            "shuffle": false,
            "skipped": false,
            "offline": false,
            "offline_timestamp": 1687026369,
            "incognito_mode": false
        }
    ];

    it('detects spotify data', () => {
        assert.strictEqual(SpotifyImporter.detect(sampleData), true);
        assert.strictEqual(SpotifyImporter.detect([]), false);
        assert.strictEqual(SpotifyImporter.detect([{ foo: 'bar' }]), false);
    });

    it('maps music track row correctly', () => {
        const mapped = SpotifyImporter.mapRow(sampleData[0]);
        assert.ok(mapped);
        assert.strictEqual(mapped.timestamp, new Date("2023-06-17T18:28:50Z").getTime());
        assert.strictEqual(mapped.content_type, 'track');
        assert.strictEqual(mapped.track_name, "A Friend Like You");
        assert.strictEqual(mapped.artist_name, "Gabby's Dollhouse");
        assert.strictEqual(mapped.album_name, "A Friend Like You");
        assert.strictEqual(mapped.media_uri, "spotify:track:1V9uZoVhNlFAhV8uS0gC4l");
        assert.strictEqual(mapped.duration_ms, 160768);
        assert.strictEqual(mapped.platform, 'android');
        assert.strictEqual(mapped.source, 'spotify');
    });

    it('returns null for invalid row', () => {
        const invalidRow = { ...sampleData[0] };
        delete invalidRow.ts;
        const mapped = SpotifyImporter.mapRow(invalidRow);
        assert.strictEqual(mapped, null);
    });

    it('maps podcast episodes with content_type="podcast" and album_name=null', () => {
        const podcastRow = {
            ...sampleData[0],
            master_metadata_track_name: null,
            master_metadata_album_artist_name: null,
            master_metadata_album_album_name: null,
            spotify_track_uri: null,
            episode_name: 'Episode 42',
            episode_show_name: 'My Favorite Show',
            spotify_episode_uri: 'spotify:episode:abc123'
        };
        const mapped = SpotifyImporter.mapRow(podcastRow);
        assert.ok(mapped, 'Podcast play should be imported');
        assert.strictEqual(mapped.content_type, 'podcast');
        assert.strictEqual(mapped.track_name, 'Episode 42');
        assert.strictEqual(mapped.artist_name, 'My Favorite Show');
        assert.strictEqual(mapped.album_name, null);
        assert.strictEqual(mapped.media_uri, 'spotify:episode:abc123');
        assert.strictEqual(mapped.duration_ms, 160768);
    });

    it('maps audiobook chapters with content_type="audiobook"', () => {
        const audiobookRow = {
            ...sampleData[0],
            master_metadata_track_name: null,
            spotify_track_uri: null,
            audiobook_title: 'A Great Book',
            audiobook_uri: 'spotify:show:book1',
            audiobook_chapter_title: 'Chapter 3',
            audiobook_chapter_uri: 'spotify:episode:chap3'
        };
        const mapped = SpotifyImporter.mapRow(audiobookRow);
        assert.ok(mapped, 'Audiobook play should be imported');
        assert.strictEqual(mapped.content_type, 'audiobook');
        assert.strictEqual(mapped.track_name, 'Chapter 3');
        assert.strictEqual(mapped.artist_name, 'A Great Book');
        assert.strictEqual(mapped.album_name, 'A Great Book');
        assert.strictEqual(mapped.media_uri, 'spotify:episode:chap3');
    });

    it('supports standard 1-year Spotify account exports (StreamingHistory_music / podcast) and skips 0ms rows', () => {
        const standardMusic = [
            { endTime: '2025-05-14 18:22', artistName: 'Parcels', trackName: 'Tieduprightnow', msPlayed: 250078 }
        ];
        assert.strictEqual(SpotifyImporter.detect(standardMusic), true);
        const mappedMusic = SpotifyImporter.mapRow(standardMusic[0]);
        assert.strictEqual(mappedMusic.content_type, 'track');
        assert.strictEqual(mappedMusic.track_name, 'Tieduprightnow');
        assert.strictEqual(mappedMusic.artist_name, 'Parcels');
        assert.strictEqual(mappedMusic.duration_ms, 250078);

        const standardPodcast = [
            { endTime: '2025-05-14 19:00', podcastName: 'Syntax', episodeName: 'Local-First Web', msPlayed: 1800000 }
        ];
        assert.strictEqual(SpotifyImporter.detect(standardPodcast), true);
        const mappedPod = SpotifyImporter.mapRow(standardPodcast[0]);
        assert.strictEqual(mappedPod.content_type, 'podcast');
        assert.strictEqual(mappedPod.track_name, 'Local-First Web');
        assert.strictEqual(mappedPod.artist_name, 'Syntax');

        assert.strictEqual(SpotifyImporter.mapRow({ ...sampleData[0], ms_played: 0 }), null);
    });

    it('coalesces fragmented Spotify Connect / paused plays while keeping >=30m separate sessions and repeat-one plays distinct', async () => {
        await dbService.connectBytes(null);
        await dbService.ensureInitialized();

        const makeTrack = (ts, msPlayed, track, artist, uri, reasonStart, reasonEnd, platform = 'not_applicable', offlineTimestamp = null) => ({
            ts,
            platform,
            ms_played: msPlayed,
            master_metadata_track_name: track,
            master_metadata_album_artist_name: artist,
            master_metadata_album_album_name: track,
            spotify_track_uri: uri,
            reason_start: reasonStart,
            reason_end: reasonEnd,
            offline: false,
            offline_timestamp: offlineTimestamp
        });

        const exportRows = [
            // 1. 4 fragments of "Idea 25" paused/resumed within <10m -> 1 play of 175,320 ms
            makeTrack('2025-06-05T15:37:13Z', 71750, 'Idea 25', 'Gibran Alcocer', 'spotify:track:idea25', 'trackdone', 'endplay', 'not_applicable', 1749137760),
            makeTrack('2025-06-05T15:37:30Z', 7429, 'Idea 25', 'Gibran Alcocer', 'spotify:track:idea25', 'remote', 'endplay', 'not_applicable', 1749137842),
            makeTrack('2025-06-05T15:37:53Z', 17602, 'Idea 25', 'Gibran Alcocer', 'spotify:track:idea25', 'remote', 'endplay', 'not_applicable', 1749137855),
            makeTrack('2025-06-05T15:47:23Z', 78539, 'Idea 25', 'Gibran Alcocer', 'spotify:track:idea25', 'remote', 'logout', 'not_applicable', 1749138364),

            // 2. "I Don't Want to Talk About It" paused for 2h 45m (>30m) -> stays 2 distinct sessions
            makeTrack('2025-06-05T21:03:46Z', 110790, "I Don't Want to Talk About It", 'Everything But The Girl', 'spotify:track:ebtg', 'remote', 'logout', 'cast', 1749156769),
            makeTrack('2025-06-05T23:49:38Z', 65999, "I Don't Want to Talk About It", 'Everything But The Girl', 'spotify:track:ebtg', 'remote', 'fwdbtn', 'not_applicable', 1749167312),

            // 3. 3 fragments of "Protection" summing to exact 471,559 ms track length -> 1 play
            makeTrack('2025-06-05T23:49:52Z', 12148, 'Protection', 'Massive Attack', 'spotify:track:protection', 'fwdbtn', 'endplay', 'android', 1749167379),
            makeTrack('2025-06-05T23:57:32Z', 50019, 'Protection', 'Massive Attack', 'spotify:track:protection', 'remote', 'unknown', 'not_applicable', 1749167801),
            makeTrack('2025-06-06T00:04:29Z', 409392, 'Protection', 'Massive Attack', 'spotify:track:protection', 'unknown', 'trackdone', 'not_applicable', 1749167859),

            // 4. Intervening play of "I Don't Want to Talk About It"
            makeTrack('2025-06-06T00:06:33Z', 123012, "I Don't Want to Talk About It", 'Everything But The Girl', 'spotify:track:ebtg', 'trackdone', 'fwdbtn', 'not_applicable', 1749168270),

            // 5. 5 fragments of "Let's Go Out Tonight" (notice last offline_timestamp points to 00:16:00Z while actual pause was 15m) -> 1 play of 221,690 ms
            makeTrack('2025-06-06T00:09:00Z', 144263, "Let's Go Out Tonight", 'The Blue Nile', 'spotify:track:bluenile', 'fwdbtn', 'endplay', 'not_applicable', 1749168395),
            makeTrack('2025-06-06T00:09:21Z', 13977, "Let's Go Out Tonight", 'The Blue Nile', 'spotify:track:bluenile', 'remote', 'endplay', 'not_applicable', 1749168547),
            makeTrack('2025-06-06T00:15:30Z', 36735, "Let's Go Out Tonight", 'The Blue Nile', 'spotify:track:bluenile', 'remote', 'unknown', 'not_applicable', 1749168893),
            makeTrack('2025-06-06T00:15:56Z', 19622, "Let's Go Out Tonight", 'The Blue Nile', 'spotify:track:bluenile', 'unknown', 'unknown', 'not_applicable', 1749168936),
            makeTrack('2025-06-06T00:31:09Z', 7093, "Let's Go Out Tonight", 'The Blue Nile', 'spotify:track:bluenile', 'unknown', 'unknown', 'not_applicable', 1749168960),

            // 6. Genuine Repeat-One plays (trackdone -> trackdone) must remain 3 distinct plays
            makeTrack('2025-06-06T01:00:00Z', 208500, 'Lucy In The Sky With Diamonds', 'The Beatles', 'spotify:track:lucy', 'clickrow', 'trackdone', 'cast'),
            makeTrack('2025-06-06T01:03:30Z', 208500, 'Lucy In The Sky With Diamonds', 'The Beatles', 'spotify:track:lucy', 'trackdone', 'trackdone', 'cast'),
            makeTrack('2025-06-06T01:07:00Z', 208500, 'Lucy In The Sky With Diamonds', 'The Beatles', 'spotify:track:lucy', 'trackdone', 'trackdone', 'cast')
        ];

        const res = await DataImporter.import('Streaming_History_Audio_2025.json', JSON.stringify(exportRows));
        assert.strictEqual(res.errors, 0);
        assert.strictEqual(res.success, 9);

        const rows = dbService.query('SELECT timestamp, track_name, duration_ms, platform FROM music ORDER BY timestamp ASC');
        assert.strictEqual(rows.length, 9);

        assert.strictEqual(rows[0].track_name, 'Idea 25');
        assert.strictEqual(rows[0].duration_ms, 175320);
        assert.strictEqual(rows[0].timestamp, Date.parse('2025-06-05T15:47:23Z'));

        assert.strictEqual(rows[1].track_name, "I Don't Want to Talk About It");
        assert.strictEqual(rows[1].duration_ms, 110790);
        assert.strictEqual(rows[2].track_name, "I Don't Want to Talk About It");
        assert.strictEqual(rows[2].duration_ms, 65999);

        assert.strictEqual(rows[3].track_name, 'Protection');
        assert.strictEqual(rows[3].duration_ms, 471559);
        assert.strictEqual(rows[3].platform, 'android', 'Preserves informative platform over not_applicable');
        assert.strictEqual(rows[3].timestamp, Date.parse('2025-06-06T00:04:29Z'));

        assert.strictEqual(rows[4].track_name, "I Don't Want to Talk About It");
        assert.strictEqual(rows[4].duration_ms, 123012);

        assert.strictEqual(rows[5].track_name, "Let's Go Out Tonight");
        assert.strictEqual(rows[5].duration_ms, 221690);
        assert.strictEqual(rows[5].timestamp, Date.parse('2025-06-06T00:31:09Z'));

        const lucyPlays = rows.filter(r => r.track_name === 'Lucy In The Sky With Diamonds');
        assert.strictEqual(lucyPlays.length, 3);
        assert.ok(lucyPlays.every(r => r.duration_ms === 208500));

        dbService.close();
    });

    it('collapses duplicate telemetry echoes without double-counting listening duration and heals pre-existing DB fragments on re-import', async () => {
        await dbService.connectBytes(null);
        await dbService.ensureInitialized();

        // Simulate a database previously populated before fragment coalescing & echo deduplication
        dbService.query(
            `INSERT INTO music (timestamp, content_type, track_name, artist_name, album_name, media_uri, duration_ms, platform, source, note)
             VALUES (?, 'track', 'Protection', 'Massive Attack', 'Protection', 'spotify:track:protection', 12148, 'not_applicable', 'spotify', 'Trip-hop classic'),
                    (?, 'track', 'Protection', 'Massive Attack', 'Protection', 'spotify:track:protection', 50019, 'not_applicable', 'spotify', NULL),
                    (?, 'track', 'Protection', 'Massive Attack', 'Protection', 'spotify:track:protection', 409392, 'not_applicable', 'spotify', 'Great vocals'),
                    (?, 'track', 'Young And Beautiful', 'Lana Del Rey', 'Gatsby', 'spotify:track:yab', 236426, 'osx', 'spotify', NULL),
                    (?, 'track', 'Young And Beautiful', 'Lana Del Rey', 'Gatsby', 'spotify:track:yab', 236426, 'osx', 'spotify', 'Duplicate row note')`,
            [
                Date.parse('2025-06-05T23:49:52Z'),
                Date.parse('2025-06-05T23:57:32Z'),
                Date.parse('2025-06-06T00:04:29Z'),
                Date.parse('2014-08-03T02:49:59Z'),
                Date.parse('2014-08-03T02:49:59Z')
            ]
        );

        const reimportRows = [
            // Exact same-second duplicate telemetry rows
            {
                ts: '2014-08-03T02:49:59Z',
                platform: 'osx',
                ms_played: 236426,
                master_metadata_track_name: 'Young And Beautiful',
                master_metadata_album_artist_name: 'Lana Del Rey',
                master_metadata_album_album_name: 'Gatsby',
                spotify_track_uri: 'spotify:track:yab',
                reason_start: 'fwdbtn',
                reason_end: 'trackdone'
            },
            {
                ts: '2014-08-03T02:49:59Z',
                platform: 'osx',
                ms_played: 236426,
                master_metadata_track_name: 'Young And Beautiful',
                master_metadata_album_artist_name: 'Lana Del Rey',
                master_metadata_album_album_name: 'Gatsby',
                spotify_track_uri: 'spotify:track:yab',
                reason_start: 'fwdbtn',
                reason_end: 'trackdone'
            },
            // Phone -> Google Nest handoff (9.7s) + 1-second duplicate Nest echo (304.1s reported twice 1s apart)
            {
                ts: '2019-12-01T19:37:32Z',
                platform: 'android',
                ms_played: 9765,
                master_metadata_track_name: 'Teenage Birdsong',
                master_metadata_album_artist_name: 'Four Tet',
                master_metadata_album_album_name: 'Teenage Birdsong',
                spotify_track_uri: 'spotify:track:birdsong',
                reason_start: 'clickrow',
                reason_end: 'remote'
            },
            {
                ts: '2019-12-01T19:42:37Z',
                platform: 'cast',
                ms_played: 304102,
                master_metadata_track_name: 'Teenage Birdsong',
                master_metadata_album_artist_name: 'Four Tet',
                master_metadata_album_album_name: 'Teenage Birdsong',
                spotify_track_uri: 'spotify:track:birdsong',
                reason_start: 'remote',
                reason_end: 'trackdone'
            },
            {
                ts: '2019-12-01T19:42:38Z',
                platform: 'cast',
                ms_played: 304102,
                master_metadata_track_name: 'Teenage Birdsong',
                master_metadata_album_artist_name: 'Four Tet',
                master_metadata_album_album_name: 'Teenage Birdsong',
                spotify_track_uri: 'spotify:track:birdsong',
                reason_start: 'remote',
                reason_end: 'trackdone'
            },
            // 3 fragments of Protection that already existed un-coalesced in the DB
            {
                ts: '2025-06-05T23:49:52Z',
                platform: 'not_applicable',
                ms_played: 12148,
                master_metadata_track_name: 'Protection',
                master_metadata_album_artist_name: 'Massive Attack',
                master_metadata_album_album_name: 'Protection',
                spotify_track_uri: 'spotify:track:protection',
                reason_start: 'fwdbtn',
                reason_end: 'endplay'
            },
            {
                ts: '2025-06-05T23:57:32Z',
                platform: 'not_applicable',
                ms_played: 50019,
                master_metadata_track_name: 'Protection',
                master_metadata_album_artist_name: 'Massive Attack',
                master_metadata_album_album_name: 'Protection',
                spotify_track_uri: 'spotify:track:protection',
                reason_start: 'remote',
                reason_end: 'unknown'
            },
            {
                ts: '2025-06-06T00:04:29Z',
                platform: 'not_applicable',
                ms_played: 409392,
                master_metadata_track_name: 'Protection',
                master_metadata_album_artist_name: 'Massive Attack',
                master_metadata_album_album_name: 'Protection',
                spotify_track_uri: 'spotify:track:protection',
                reason_start: 'unknown',
                reason_end: 'trackdone'
            }
        ];

        const res = await DataImporter.import('Streaming_History_Reimport.json', JSON.stringify(reimportRows));
        assert.strictEqual(res.errors, 0);

        const rows = dbService.query('SELECT timestamp, track_name, duration_ms, note FROM music ORDER BY timestamp ASC');
        assert.strictEqual(rows.length, 3, 'Pre-existing duplicate and absorbed fragment rows should be cleaned up');

        assert.strictEqual(rows[0].track_name, 'Young And Beautiful');
        assert.strictEqual(rows[0].duration_ms, 236426);
        assert.strictEqual(rows[0].note, 'Duplicate row note');

        assert.strictEqual(rows[1].track_name, 'Teenage Birdsong');
        assert.strictEqual(rows[1].duration_ms, 9765 + 304102, '1-second Nest echo must not double-count 304,102 ms');

        assert.strictEqual(rows[2].track_name, 'Protection');
        assert.strictEqual(rows[2].duration_ms, 471559);
        assert.strictEqual(rows[2].note, 'Great vocals\nTrip-hop classic', 'Notes from absorbed fragments and final row are preserved');

        dbService.close();
    });

    it('coalesces minute-precision standard 1-year exports while keeping two full back-to-back plays separate', async () => {
        await dbService.connectBytes(null);
        await dbService.ensureInitialized();

        const standardRows = [
            // 3 short fragments in the same and adjacent clock minutes -> 1 play
            { endTime: '2025-06-05 15:37', artistName: 'Gibran Alcocer', trackName: 'Idea 25', msPlayed: 71750 },
            { endTime: '2025-06-05 15:37', artistName: 'Gibran Alcocer', trackName: 'Idea 25', msPlayed: 25031 },
            { endTime: '2025-06-05 15:47', artistName: 'Gibran Alcocer', trackName: 'Idea 25', msPlayed: 78539 },
            // 2 full >=2.5m plays back to back -> 2 distinct repeat plays
            { endTime: '2025-06-05 16:00', artistName: 'The Beatles', trackName: 'Lucy In The Sky With Diamonds', msPlayed: 208500 },
            { endTime: '2025-06-05 16:04', artistName: 'The Beatles', trackName: 'Lucy In The Sky With Diamonds', msPlayed: 208500 }
        ];

        await DataImporter.import('StreamingHistory_music_0.json', JSON.stringify(standardRows));
        const rows = dbService.query('SELECT track_name, duration_ms FROM music ORDER BY timestamp ASC, id ASC');
        assert.strictEqual(rows.length, 3);
        assert.strictEqual(rows[0].track_name, 'Idea 25');
        assert.strictEqual(rows[0].duration_ms, 175320);
        assert.strictEqual(rows[1].duration_ms, 208500);
        assert.strictEqual(rows[2].duration_ms, 208500);

        dbService.close();
    });
});
