import { BaseImporter } from '../base-importer.js';
import { parseFlexibleTimestamp } from '../../utils/date-parser.js';

function isExtendedHistoryRow(r) {
    if (!r || typeof r !== 'object' || !('ms_played' in r)) return false;
    return (
        'spotify_track_uri' in r ||
        'spotify_episode_uri' in r ||
        'audiobook_uri' in r ||
        'master_metadata_track_name' in r ||
        'episode_name' in r ||
        'audiobook_title' in r
    );
}

function isStandardHistoryRow(r) {
    if (!r || typeof r !== 'object') return false;
    return 'endTime' in r && 'msPlayed' in r && ('trackName' in r || 'episodeName' in r || 'podcastName' in r);
}

export class SpotifyImporter extends BaseImporter {
    static get source() {
        return 'spotify';
    }

    static detect(rows) {
        if (!rows || !Array.isArray(rows) || rows.length === 0) return false;
        const limit = Math.min(rows.length, 5);
        for (let i = 0; i < limit; i++) {
            if (isExtendedHistoryRow(rows[i]) || isStandardHistoryRow(rows[i])) {
                return true;
            }
        }
        return false;
    }

    static detectConfidence(rows, context = {}) {
        return this.detect(rows, context) ? 95 : 0;
    }

    static getTable() {
        return 'music';
    }

    static mapRow(row) {
        if (!row || typeof row !== 'object') return null;

        // 1. Standard 1-year GDPR account export (StreamingHistory_music_*.json / StreamingHistory_podcast_*.json)
        if ('endTime' in row && 'msPlayed' in row && !('ts' in row)) {
            if (!row.endTime) return null;
            const timestamp = parseFlexibleTimestamp(row.endTime);
            if (Number.isNaN(timestamp)) return null;
            const durationMs = Number(row.msPlayed);
            if (!Number.isFinite(durationMs) || durationMs <= 0) return null;

            if (row.episodeName || row.podcastName) {
                return {
                    timestamp,
                    content_type: 'podcast',
                    track_name: row.episodeName || row.podcastName,
                    artist_name: row.podcastName || null,
                    album_name: null,
                    media_uri: null,
                    duration_ms: Math.round(durationMs),
                    platform: null,
                    source: 'spotify'
                };
            }

            if (row.trackName) {
                return {
                    timestamp,
                    content_type: 'track',
                    track_name: row.trackName,
                    artist_name: row.artistName || null,
                    album_name: row.albumName || null,
                    media_uri: row.spotifyTrackUri || null,
                    duration_ms: Math.round(durationMs),
                    platform: null,
                    source: 'spotify'
                };
            }

            return null;
        }

        // 2. Extended Streaming History export
        if (!row.ts) return null;

        const timestamp = parseFlexibleTimestamp(row.ts);
        if (Number.isNaN(timestamp)) return null;

        const durationMs = Number(row.ms_played);
        if (!Number.isFinite(durationMs) || durationMs <= 0) return null;

        // Music track
        if (row.master_metadata_track_name) {
            return {
                timestamp,
                content_type: 'track',
                track_name: row.master_metadata_track_name,
                artist_name: row.master_metadata_album_artist_name,
                album_name: row.master_metadata_album_album_name,
                media_uri: row.spotify_track_uri,
                duration_ms: durationMs,
                platform: row.platform,
                source: 'spotify'
            };
        }

        // Podcast episode (album_name kept null so podcast shows don't pollute Top Albums)
        if (row.episode_name) {
            return {
                timestamp,
                content_type: 'podcast',
                track_name: row.episode_name,
                artist_name: row.episode_show_name,
                album_name: null,
                media_uri: row.spotify_episode_uri,
                duration_ms: durationMs,
                platform: row.platform,
                source: 'spotify'
            };
        }

        // Audiobook chapter
        if (row.audiobook_title) {
            return {
                timestamp,
                content_type: 'audiobook',
                track_name: row.audiobook_chapter_title || row.audiobook_title,
                artist_name: row.audiobook_author || row.audiobook_title,
                album_name: row.audiobook_title,
                media_uri: row.audiobook_chapter_uri || row.audiobook_uri,
                duration_ms: durationMs,
                platform: row.platform,
                source: 'spotify'
            };
        }

        return null;
    }
}
