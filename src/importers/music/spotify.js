import { BaseImporter } from '../base-importer.js';
import { parseFlexibleTimestamp } from '../../utils/date-parser.js';

const MAX_FRAGMENT_PAUSE_MS = 30 * 60 * 1000;
const MANUAL_RESTART_REASONS = new Set(['clickrow', 'playbtn', 'backbtn', 'uriopen']);
const FULL_TRACK_RESTART_MS = 150 * 1000;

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

function normalizeOfflineTimestamp(val) {
    const n = Number(val);
    if (!Number.isFinite(n) || n <= 0) return null;
    // Spotify logs offline_timestamp in epoch seconds in newer exports and epoch ms in older exports
    return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
}

function attachSpotifyMeta(item, meta) {
    Object.defineProperty(item, '_spotifyMeta', {
        value: meta,
        enumerable: false,
        configurable: true,
        writable: true
    });
    return item;
}

function getSpotifyItemKey(item) {
    if (item.media_uri) return `uri:${item.media_uri}`;
    return `meta:${item.content_type || 'track'}|${item.track_name || ''}|${item.artist_name || ''}`;
}

function isInformativePlatform(platform) {
    return Boolean(platform && platform !== 'not_applicable');
}

function appendDistinctNote(notes, note) {
    if (!note) return;
    for (const part of String(note).split('\n')) {
        const trimmed = part.trim();
        if (trimmed && !notes.includes(trimmed)) {
            notes.push(trimmed);
        }
    }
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
            const durationMs = Math.round(Number(row.msPlayed));
            if (!Number.isFinite(durationMs) || durationMs <= 0) return null;

            const stdMeta = {
                isExtended: false,
                reasonStart: null,
                reasonEnd: null,
                offline: false,
                offTs: null
            };

            if (row.episodeName || row.podcastName) {
                return attachSpotifyMeta({
                    timestamp,
                    content_type: 'podcast',
                    track_name: row.episodeName || row.podcastName,
                    artist_name: row.podcastName || null,
                    album_name: null,
                    media_uri: null,
                    duration_ms: durationMs,
                    platform: null,
                    source: 'spotify'
                }, stdMeta);
            }

            if (row.trackName) {
                return attachSpotifyMeta({
                    timestamp,
                    content_type: 'track',
                    track_name: row.trackName,
                    artist_name: row.artistName || null,
                    album_name: row.albumName || null,
                    media_uri: row.spotifyTrackUri || null,
                    duration_ms: durationMs,
                    platform: null,
                    source: 'spotify'
                }, stdMeta);
            }

            return null;
        }

        // 2. Extended Streaming History export
        if (!row.ts) return null;

        const timestamp = parseFlexibleTimestamp(row.ts);
        if (Number.isNaN(timestamp)) return null;

        const durationMs = Math.round(Number(row.ms_played));
        if (!Number.isFinite(durationMs) || durationMs <= 0) return null;

        const extMeta = {
            isExtended: true,
            reasonStart: row.reason_start ?? null,
            reasonEnd: row.reason_end ?? null,
            offline: Boolean(row.offline),
            offTs: normalizeOfflineTimestamp(row.offline_timestamp)
        };

        // Music track
        if (row.master_metadata_track_name) {
            return attachSpotifyMeta({
                timestamp,
                content_type: 'track',
                track_name: row.master_metadata_track_name,
                artist_name: row.master_metadata_album_artist_name,
                album_name: row.master_metadata_album_album_name,
                media_uri: row.spotify_track_uri,
                duration_ms: durationMs,
                platform: row.platform,
                source: 'spotify'
            }, extMeta);
        }

        // Podcast episode (album_name kept null so podcast shows don't pollute Top Albums)
        if (row.episode_name) {
            return attachSpotifyMeta({
                timestamp,
                content_type: 'podcast',
                track_name: row.episode_name,
                artist_name: row.episode_show_name,
                album_name: null,
                media_uri: row.spotify_episode_uri,
                duration_ms: durationMs,
                platform: row.platform,
                source: 'spotify'
            }, extMeta);
        }

        // Audiobook chapter
        if (row.audiobook_title) {
            return attachSpotifyMeta({
                timestamp,
                content_type: 'audiobook',
                track_name: row.audiobook_chapter_title || row.audiobook_title,
                artist_name: row.audiobook_author || row.audiobook_title,
                album_name: row.audiobook_title,
                media_uri: row.audiobook_chapter_uri || row.audiobook_uri,
                duration_ms: durationMs,
                platform: row.platform,
                source: 'spotify'
            }, extMeta);
        }

        return null;
    }

    /**
     * Deduplicates overlapping Spotify telemetry packets (e.g. identical same-second rows,
     * 1-second Cast/Spotify Connect duplicate echoes, and cumulative progress flushes) and
     * coalesces consecutive paused/resumed or device-handoff fragments of an unfinished play
     * (within 30 minutes) into a single listen while preserving genuine repeat plays.
     */
    static postProcess(itemsByTable) {
        const items = itemsByTable?.music;
        if (!Array.isArray(items) || items.length === 0) return itemsByTable;

        const indexed = items.map((item, idx) => ({
            item,
            key: getSpotifyItemKey(item),
            idx
        }));
        indexed.sort((a, b) =>
            (a.item.timestamp - b.item.timestamp) ||
            (a.key < b.key ? -1 : (a.key > b.key ? 1 : (a.idx - b.idx)))
        );

        const coalesced = [];

        for (const { item: currItem, key } of indexed) {
            const currMeta = currItem._spotifyMeta || {
                isExtended: true,
                reasonStart: null,
                reasonEnd: null,
                offline: false,
                offTs: null
            };
            delete currItem._spotifyMeta;

            const prev = coalesced.length > 0 ? coalesced[coalesced.length - 1] : null;
            if (!prev || prev.key !== key) {
                const notes = [];
                appendDistinctNote(notes, currItem.note);
                coalesced.push({
                    record: { ...currItem },
                    key,
                    meta: {
                        isExtended: currMeta.isExtended,
                        reasonEnd: currMeta.reasonEnd,
                        offline: currMeta.offline
                    },
                    segments: [{
                        start: currItem.timestamp - currItem.duration_ms,
                        end: currItem.timestamp,
                        ms: currItem.duration_ms,
                        offTs: currMeta.offTs
                    }],
                    rawTimestamps: new Set([currItem.timestamp]),
                    notes
                });
                continue;
            }

            const lastSeg = prev.segments[prev.segments.length - 1];
            const wallDelta = currItem.timestamp - lastSeg.end;
            const isTrack = !currItem.content_type || currItem.content_type === 'track';

            // Detect offline-buffered plays recorded hours earlier and uploaded later alongside a new play
            const prevDelayedOffline = Boolean(
                lastSeg.offTs && (lastSeg.offTs + lastSeg.ms < lastSeg.end - 60_000)
            );
            const currDelayedOffline = Boolean(
                currMeta.offTs && (currMeta.offTs + currItem.duration_ms < currItem.timestamp - 60_000)
            );
            const hasDistinctOfflineWindows = Boolean(
                (prevDelayedOffline || currDelayedOffline) &&
                lastSeg.offTs &&
                currMeta.offTs &&
                Math.abs(currMeta.offTs - lastSeg.offTs) >= Math.max(30_000, Math.min(lastSeg.ms, currItem.duration_ms) * 0.8)
            );

            // Legacy 2013-2014 clients flushed multiple completed offline repeat plays at the same sync second
            const hasLegacyOfflineRepeat = Boolean(
                wallDelta === 0 &&
                (prev.meta.offline || currMeta.offline) &&
                prev.meta.reasonEnd === 'trackdone' &&
                currMeta.reasonStart === 'trackdone' &&
                Math.abs(currItem.duration_ms - lastSeg.ms) > 2000
            );

            let isOverlappingReport = false;
            if (!hasDistinctOfflineWindows && !hasLegacyOfflineRepeat) {
                if (currMeta.isExtended && prev.meta.isExtended) {
                    const speedFactor = isTrack ? 1.05 : 3.0;
                    const maxPossibleNewMs = wallDelta * speedFactor + 3000;
                    isOverlappingReport = wallDelta === 0 || currItem.duration_ms > maxPossibleNewMs;
                } else {
                    // Standard 1-year exports truncate endTime to whole minutes ("YYYY-MM-DD HH:MM"),
                    // so multiple short fragments can legitimately end within the same clock minute.
                    isOverlappingReport =
                        currItem.duration_ms > wallDelta + 60_000 &&
                        lastSeg.ms > 60_000 &&
                        Math.abs(currItem.duration_ms - lastSeg.ms) <= 5000;
                }
            }

            if (isOverlappingReport) {
                const currStart = currItem.timestamp - currItem.duration_ms;
                const currEnd = currItem.timestamp;

                let overlapIdx = prev.segments.length - 1;
                while (overlapIdx > 0 && currStart < prev.segments[overlapIdx - 1].end - 3000) {
                    overlapIdx--;
                }

                const overlapped = prev.segments.slice(overlapIdx);
                const firstOverlapped = overlapped[0];
                let minStart = currStart;
                let maxEnd = currEnd;
                let sumExistingMs = 0;
                let maxSingleMs = currItem.duration_ms;

                for (const seg of overlapped) {
                    if (seg.start < minStart) minStart = seg.start;
                    if (seg.end > maxEnd) maxEnd = seg.end;
                    sumExistingMs += seg.ms;
                    if (seg.ms > maxSingleMs) maxSingleMs = seg.ms;
                }

                const sameOffTs = Boolean(
                    firstOverlapped.offTs &&
                    currMeta.offTs &&
                    Math.abs(currMeta.offTs - firstOverlapped.offTs) <= 5000 &&
                    Math.abs(currItem.duration_ms - firstOverlapped.ms) <= 2000
                );

                let mergedSegMs;
                if (sameOffTs || (overlapped.length === 1 && (maxEnd - firstOverlapped.end <= 5000 || currStart <= firstOverlapped.start + 5000))) {
                    mergedSegMs = maxSingleMs;
                } else if (maxEnd - firstOverlapped.end <= 5000 || currStart <= firstOverlapped.start + 5000) {
                    mergedSegMs = Math.max(maxSingleMs, Math.min(sumExistingMs, maxEnd - minStart));
                } else {
                    mergedSegMs = Math.min(
                        sumExistingMs + currItem.duration_ms,
                        Math.max(maxSingleMs, maxEnd - minStart)
                    );
                }

                prev.segments.splice(overlapIdx, overlapped.length, {
                    start: minStart,
                    end: maxEnd,
                    ms: mergedSegMs,
                    offTs: currMeta.offTs || firstOverlapped.offTs
                });

                prev.record.duration_ms = prev.segments.reduce((sum, s) => sum + s.ms, 0);
                prev.record.timestamp = maxEnd;
                prev.rawTimestamps.add(currItem.timestamp);
                appendDistinctNote(prev.notes, currItem.note);

                if (!isInformativePlatform(prev.record.platform) && isInformativePlatform(currItem.platform)) {
                    prev.record.platform = currItem.platform;
                }
                if (!prev.record.media_uri && currItem.media_uri) {
                    prev.record.media_uri = currItem.media_uri;
                }
                if (!prev.record.album_name && currItem.album_name) {
                    prev.record.album_name = currItem.album_name;
                }

                if (wallDelta <= 5000 && prev.meta.reasonEnd === 'trackdone') {
                    prev.meta.reasonEnd = 'trackdone';
                } else {
                    prev.meta.reasonEnd = currMeta.reasonEnd;
                }
                prev.meta.offline = prev.meta.offline || currMeta.offline;
                continue;
            }

            // Non-overlapping consecutive plays of the same item: merge if previous fragment
            // did not finish ('trackdone') and playback resumed within MAX_FRAGMENT_PAUSE_MS.
            const currStart = currItem.timestamp - currItem.duration_ms;
            const minuteSlop = (currMeta.isExtended && prev.meta.isExtended) ? 0 : 60_000;
            const pauseMs = Math.max(0, currStart - lastSeg.end - minuteSlop);

            const prevCompleted = (currMeta.isExtended && prev.meta.isExtended)
                ? prev.meta.reasonEnd === 'trackdone'
                : (isTrack && prev.record.duration_ms >= FULL_TRACK_RESTART_MS && currItem.duration_ms >= FULL_TRACK_RESTART_MS);

            const looksLikeTwoFullManualPlays = Boolean(
                isTrack &&
                MANUAL_RESTART_REASONS.has(currMeta.reasonStart) &&
                prev.record.duration_ms >= FULL_TRACK_RESTART_MS &&
                currItem.duration_ms >= FULL_TRACK_RESTART_MS
            );

            if (!prevCompleted && pauseMs <= MAX_FRAGMENT_PAUSE_MS && !looksLikeTwoFullManualPlays) {
                prev.segments.push({
                    start: currStart,
                    end: currItem.timestamp,
                    ms: currItem.duration_ms,
                    offTs: currMeta.offTs
                });
                prev.record.duration_ms += currItem.duration_ms;
                prev.record.timestamp = currItem.timestamp;
                prev.rawTimestamps.add(currItem.timestamp);
                appendDistinctNote(prev.notes, currItem.note);

                if (!isInformativePlatform(prev.record.platform) && isInformativePlatform(currItem.platform)) {
                    prev.record.platform = currItem.platform;
                }
                if (!prev.record.media_uri && currItem.media_uri) {
                    prev.record.media_uri = currItem.media_uri;
                }
                if (!prev.record.album_name && currItem.album_name) {
                    prev.record.album_name = currItem.album_name;
                }

                prev.meta.reasonEnd = currMeta.reasonEnd;
                prev.meta.offline = prev.meta.offline || currMeta.offline;
                continue;
            }

            const notes = [];
            appendDistinctNote(notes, currItem.note);
            coalesced.push({
                record: { ...currItem },
                key,
                meta: {
                    isExtended: currMeta.isExtended,
                    reasonEnd: currMeta.reasonEnd,
                    offline: currMeta.offline
                },
                segments: [{
                    start: currStart,
                    end: currItem.timestamp,
                    ms: currItem.duration_ms,
                    offTs: currMeta.offTs
                }],
                rawTimestamps: new Set([currItem.timestamp]),
                notes
            });
        }

        itemsByTable.music = coalesced.map((entry) => {
            const out = entry.record;
            if (entry.notes.length > 0) {
                out.note = entry.notes.join('\n');
            }
            if (entry.rawTimestamps.size > 1) {
                const mergedTs = [];
                for (const ts of entry.rawTimestamps) {
                    if (ts !== out.timestamp) mergedTs.push(ts);
                }
                if (mergedTs.length > 0) {
                    out._mergedTimestamps = mergedTs;
                }
            }
            return out;
        });

        return itemsByTable;
    }
}
