import { BaseImporter } from '../base-importer.js';
import { parseFlexibleTimestamp } from '../../utils/date-parser.js';

const WAYPOINT_TRAVEL_MODE_MAP = {
    DRIVE: 'IN_PASSENGER_VEHICLE',
    WALK: 'WALKING',
    BICYCLE: 'CYCLING',
    TRANSIT: 'IN_TRANSIT_VEHICLE',
    TWO_WHEELER: 'MOTORCYCLING',
    FLY: 'FLYING'
};

function normalizeActivityType(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const cleaned = raw.trim();
    if (!cleaned || /^UNKNOWN(?:_ACTIVITY_TYPE|_TRAVEL_MODE)?$/i.test(cleaned)) {
        return null;
    }
    return WAYPOINT_TRAVEL_MODE_MAP[cleaned.toUpperCase()] || cleaned;
}

function normalizeSemanticType(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const cleaned = raw.trim();
    if (!cleaned || /^UNKNOWN$/i.test(cleaned)) return null;
    return cleaned;
}

function roundMetric(val, factor = 100) {
    if (val === null || val === undefined || val === '') return null;
    const n = Number(val);
    if (!Number.isFinite(n)) return null;
    return Math.round(n * factor) / factor;
}

function roundNonNegativeMetric(val, factor = 100) {
    const n = roundMetric(val, factor);
    return n !== null && n >= 0 ? n : null;
}

/**
 * Parses coordinates across every Google Location History / Timeline representation:
 * - Degree or plain strings: `"37.3705171°, -122.0740467°"` / `"37.7749,-122.4194"`
 * - E7 objects: `{ latE7, lngE7 }` / `{ latitudeE7, longitudeE7 }`
 * - Nested location wrappers: `{ latLng }`, `{ LatLng }`, `{ point }`
 * - Direct numeric `{ lat, lng }`
 */
function parseCoords(input) {
    if (!input) return null;

    if (typeof input === 'string') {
        const parts = input.replace(/°/g, '').split(',');
        if (parts.length !== 2) return null;
        const lat = parseFloat(parts[0].trim());
        const lng = parseFloat(parts[1].trim());
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
        if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
        return { lat, lng };
    }

    if (typeof input === 'object') {
        if (typeof input.lat === 'number' && typeof input.lng === 'number') {
            if (!Number.isFinite(input.lat) || !Number.isFinite(input.lng)) return null;
            if (input.lat < -90 || input.lat > 90 || input.lng < -180 || input.lng > 180) return null;
            return { lat: input.lat, lng: input.lng };
        }
        if (input.latitudeE7 !== undefined && input.longitudeE7 !== undefined) {
            const lat = Number(input.latitudeE7) / 1e7;
            const lng = Number(input.longitudeE7) / 1e7;
            if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
            if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
            return { lat, lng };
        }
        if (input.latE7 !== undefined && input.lngE7 !== undefined) {
            const lat = Number(input.latE7) / 1e7;
            const lng = Number(input.lngE7) / 1e7;
            if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
            if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
            return { lat, lng };
        }
        if (input.latLng) return parseCoords(input.latLng);
        if (input.LatLng) return parseCoords(input.LatLng);
        if (input.point) return parseCoords(input.point);
        if (input.placeLocation) return parseCoords(input.placeLocation);
        if (input.location) return parseCoords(input.location);
    }

    return null;
}

function parseTimestampValue(raw) {
    if (raw === null || raw === undefined || raw === '') return NaN;
    if (typeof raw === 'number') {
        return Number.isFinite(raw) ? raw : NaN;
    }
    if (typeof raw === 'string' && /^\d{10,14}$/.test(raw.trim())) {
        const n = Number(raw.trim());
        return n < 1e11 ? n * 1000 : n;
    }
    return parseFlexibleTimestamp(raw);
}

function isLegacyLocationRecord(item) {
    return Boolean(
        item &&
        typeof item === 'object' &&
        (item.latitudeE7 !== undefined || item.latE7 !== undefined) &&
        (item.timestamp !== undefined || item.timestampMs !== undefined)
    );
}

function isTimelineSettingsPayload(data) {
    return Boolean(
        data &&
        typeof data === 'object' &&
        !Array.isArray(data) &&
        Array.isArray(data.deviceSettings) &&
        ('hasReportedLocations' in data || 'timelineEnabled' in data || 'historyEnabled' in data)
    );
}

/**
 * Binary-searches sorted `[startTs, endTs]` activity intervals to find the travel mode
 * active at `ts` (resolving 2-hour bucketed `timelinePath` and `rawSignals` points in O(log M)).
 */
function findActivityAtTimestamp(intervals, ts) {
    if (!intervals || intervals.length === 0 || !Number.isFinite(ts)) return null;
    let lo = 0;
    let hi = intervals.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (intervals[mid].startTs <= ts) lo = mid + 1;
        else hi = mid;
    }
    // Activity intervals in Timeline rarely overlap; scan back a small bounded window
    const minIdx = Math.max(0, lo - 4);
    for (let i = lo - 1; i >= minIdx; i--) {
        const iv = intervals[i];
        if (ts >= iv.startTs && ts <= iv.endTs) {
            return iv.activityType;
        }
    }
    return null;
}

function resolveLegacyActivityType(segment) {
    if (!segment) return null;
    const rawDirect = typeof segment.activityType === 'string' ? segment.activityType.trim() : '';
    const isExplicitUnknown = /^UNKNOWN(?:_ACTIVITY_TYPE|_TRAVEL_MODE)?$/i.test(rawDirect);
    const direct = normalizeActivityType(rawDirect);
    if (direct) return direct;

    let firstRankedZeroProbType = null;
    if (Array.isArray(segment.activities) && segment.activities.length > 0) {
        let bestType = null;
        let bestProb = 0;
        for (const cand of segment.activities) {
            const t = normalizeActivityType(cand && (cand.activityType || cand.type));
            if (!t) continue;
            if (!firstRankedZeroProbType) {
                firstRankedZeroProbType = t;
            }
            const p = Number(cand.probability ?? cand.confidence ?? 0);
            const prob = Number.isFinite(p) ? p : 0;
            if (prob > bestProb) {
                bestProb = prob;
                bestType = t;
            }
        }
        if (bestType) return bestType;
    }

    if (segment.waypointPath && segment.waypointPath.travelMode) {
        const wpMode = normalizeActivityType(segment.waypointPath.travelMode);
        if (wpMode) return wpMode;
    }

    if (segment.transitPath) {
        return 'IN_TRANSIT_VEHICLE';
    }

    // Pre-2014 Takeout files serialize all `activities[].probability` values as 0 in rank order
    // (e.g. flights without a road `waypointPath`), whereas gap-bridge placeholders mark
    // `activityType` or `activities[0].activityType` as `UNKNOWN_ACTIVITY_TYPE`.
    if (!isExplicitUnknown && firstRankedZeroProbType) {
        return firstRankedZeroProbType;
    }

    return null;
}

function resolveLegacyVisitCoords(pv) {
    if (!pv) return null;
    const direct = parseCoords(pv.location);
    if (direct) return direct;

    if (pv.centerLatE7 !== undefined && pv.centerLngE7 !== undefined) {
        const center = parseCoords({ latitudeE7: pv.centerLatE7, longitudeE7: pv.centerLngE7 });
        if (center) return center;
    }

    const checkinLoc = parseCoords(pv.checkin?.latestKnownLocation?.location);
    if (checkinLoc) return checkinLoc;

    if (Array.isArray(pv.otherCandidateLocations) && pv.otherCandidateLocations.length > 0) {
        const targetPid = pv.location?.placeId;
        if (targetPid) {
            const exactCand = pv.otherCandidateLocations.find(c => c && c.placeId === targetPid);
            const exactCoords = parseCoords(exactCand);
            if (exactCoords) return exactCoords;
        }
        const firstCand = parseCoords(pv.otherCandidateLocations[0]);
        if (firstCand) return firstCand;
    }

    return null;
}

function appendNote(existingNote, incomingNote) {
    const clean = incomingNote ? String(incomingNote).trim() : '';
    if (!clean) return existingNote || null;
    if (!existingNote) return clean;
    if (existingNote.includes(clean)) return existingNote;
    return `${existingNote}\n${clean}`;
}

export class GoogleTimelineImporter extends BaseImporter {
    static get source() {
        return 'google-timeline';
    }

    static detect(data) {
        if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
        if (
            Array.isArray(data.semanticSegments) ||
            Array.isArray(data.timelineObjects) ||
            Array.isArray(data.rawSignals) ||
            Array.isArray(data.timelineEdits)
        ) {
            return true;
        }
        if (Array.isArray(data.locations) && (data.locations.length === 0 || isLegacyLocationRecord(data.locations[0]))) {
            return true;
        }
        if (isTimelineSettingsPayload(data)) {
            return true;
        }
        return false;
    }

    static detectConfidence(data, context = {}) {
        return this.detect(data, context) ? 96 : 0;
    }

    static isBenignEmptyStream(context = {}) {
        return /(?:^|[/\\])settings\.json$/i.test(String(context.filename || ''));
    }

    static getTable() {
        return null; // Dynamic: emits 'location', 'visits', and 'travels'
    }

    static extractItems(data) {
        if (isTimelineSettingsPayload(data)) {
            return [];
        }

        const items = [];
        const frequentPlaceTypes = new Map();
        const activityIntervals = [];

        if (data.userLocationProfile && Array.isArray(data.userLocationProfile.frequentPlaces)) {
            for (const fp of data.userLocationProfile.frequentPlaces) {
                if (fp && fp.placeId && fp.label) {
                    const label = String(fp.label).trim().toUpperCase();
                    if (label) {
                        frequentPlaceTypes.set(fp.placeId, label.startsWith('TYPE_') ? label : `TYPE_${label}`);
                    }
                }
            }
        }

        if (Array.isArray(data.semanticSegments)) {
            this.extractSemanticSegments(data.semanticSegments, items, { frequentPlaceTypes, activityIntervals });
        }
        if (Array.isArray(data.timelineObjects)) {
            this.extractTimelineObjects(data.timelineObjects, items);
        }
        if (Array.isArray(data.rawSignals)) {
            this.extractRawSignals(data.rawSignals, items, { activityIntervals });
        }
        if (Array.isArray(data.timelineEdits)) {
            this.extractTimelineEdits(data.timelineEdits, items);
        }
        if (Array.isArray(data.locations)) {
            this.extractLegacyLocationRecords(data.locations, items);
        }

        return items;
    }

    /**
     * Modern on-device `Timeline.json` `semanticSegments` format.
     * Pre-indexes `activity` intervals first so separate 2-hour `timelinePath` buckets
     * and `rawSignals` inherit the active travel mode (`activity_type`).
     */
    static extractSemanticSegments(segments, items = [], { frequentPlaceTypes = new Map(), activityIntervals = [] } = {}) {
        for (const segment of segments) {
            if (segment && segment.activity) {
                const actType = normalizeActivityType(segment.activity.topCandidate && segment.activity.topCandidate.type);
                if (actType && segment.startTime && segment.endTime) {
                    const sTs = parseTimestampValue(segment.startTime);
                    const eTs = parseTimestampValue(segment.endTime);
                    if (Number.isFinite(sTs) && Number.isFinite(eTs) && eTs >= sTs) {
                        activityIntervals.push({ startTs: sTs, endTs: eTs, activityType: actType });
                    }
                }
            }
        }
        if (activityIntervals.length > 1) {
            activityIntervals.sort((a, b) => a.startTs - b.startTs || a.endTs - b.endTs);
        }

        for (const segment of segments) {
            if (!segment) continue;
            const inlineActType = normalizeActivityType(segment.activity?.topCandidate?.type);
            const pathTimes = new Set();

            if (Array.isArray(segment.timelinePath)) {
                for (const p of segment.timelinePath) {
                    if (!p || !p.point || !p.time) continue;
                    pathTimes.add(p.time);
                    const ts = parseTimestampValue(p.time);
                    if (!Number.isFinite(ts)) continue;
                    const resolvedAct = inlineActType || findActivityAtTimestamp(activityIntervals, ts);
                    items.push({
                        kind: 'point',
                        coords: parseCoords(p.point),
                        timestamp: ts,
                        activity_type: resolvedAct
                    });
                }
            }

            if (segment.visit && segment.visit.topCandidate) {
                const top = segment.visit.topCandidate;
                const coords = parseCoords(top.placeLocation);
                const startTs = parseTimestampValue(segment.startTime);
                if (coords && Number.isFinite(startTs)) {
                    const endTs = segment.endTime ? parseTimestampValue(segment.endTime) : NaN;
                    const placeId = top.placeId || null;
                    const semType = normalizeSemanticType(top.semanticType)
                        || (placeId ? frequentPlaceTypes.get(placeId) || null : null);
                    items.push({
                        kind: 'visit',
                        coords,
                        timestamp: startTs,
                        end_timestamp: Number.isFinite(endTs) ? endTs : null,
                        place_id: placeId,
                        name: top.name || null,
                        address: top.address || null,
                        semantic_type: semType
                    });
                }
            }

            if (segment.activity) {
                const act = segment.activity;
                const startTs = parseTimestampValue(segment.startTime);
                const endTs = segment.endTime ? parseTimestampValue(segment.endTime) : NaN;
                const startCoords = parseCoords(act.start);
                const endCoords = parseCoords(act.end);

                // Skip `UNKNOWN_ACTIVITY_TYPE` gap-bridge placeholders that Google inserts across
                // multi-day tracking blackouts so empty gap days are not filled with phantom travels.
                if (inlineActType) {
                    if (Number.isFinite(startTs)) {
                        items.push({
                            kind: 'travel',
                            timestamp: startTs,
                            end_timestamp: Number.isFinite(endTs) ? endTs : null,
                            activity_type: inlineActType,
                            distance_meters: roundNonNegativeMetric(act.distanceMeters, 100),
                            startCoords,
                            endCoords
                        });
                    }

                    if (startCoords && segment.startTime && !pathTimes.has(segment.startTime) && Number.isFinite(startTs)) {
                        items.push({
                            kind: 'point',
                            coords: startCoords,
                            timestamp: startTs,
                            activity_type: inlineActType
                        });
                    }
                    if (endCoords && segment.endTime && !pathTimes.has(segment.endTime) && Number.isFinite(endTs)) {
                        items.push({
                            kind: 'point',
                            coords: endCoords,
                            timestamp: endTs,
                            activity_type: inlineActType
                        });
                    }
                }

                if (act.parking && act.parking.location && act.parking.startTime) {
                    const parkCoords = parseCoords(act.parking.location);
                    const parkTs = parseTimestampValue(act.parking.startTime);
                    if (parkCoords && Number.isFinite(parkTs)) {
                        items.push({
                            kind: 'point',
                            coords: parkCoords,
                            timestamp: parkTs,
                            activity_type: 'PARKING'
                        });
                    }
                }
            }

            const memNote = segment.timelineMemory?.note?.note;
            if (typeof memNote === 'string' && memNote.trim()) {
                const sTs = parseTimestampValue(segment.startTime);
                const eTs = segment.endTime ? parseTimestampValue(segment.endTime) : sTs;
                if (Number.isFinite(sTs)) {
                    items.push({
                        kind: 'memory_note',
                        startTs: sTs,
                        endTs: Number.isFinite(eTs) && eTs >= sTs ? eTs : sTs,
                        note: memNote.trim()
                    });
                }
            }
        }
        return items;
    }

    /**
     * On-device Android/iOS `rawSignals` array (GPS fixes with accuracyMm/accuracyMeters,
     * altitudeMeters, and speedMetersPerSecond).
     */
    static extractRawSignals(rawSignals, items = [], { activityIntervals = [] } = {}) {
        for (const sig of rawSignals) {
            const pos = sig && sig.position;
            if (!pos) continue;
            const coords = parseCoords(pos.LatLng || pos.latLng || pos.point);
            const ts = parseTimestampValue(pos.timestamp);
            if (!coords || !Number.isFinite(ts)) continue;

            const accuracyMeters = pos.accuracyMm != null
                ? roundNonNegativeMetric(Number(pos.accuracyMm) / 1000, 100)
                : roundNonNegativeMetric(pos.accuracyMeters, 100);

            items.push({
                kind: 'point',
                coords,
                timestamp: ts,
                altitude_meters: roundMetric(pos.altitudeMeters, 100),
                accuracy_meters: accuracyMeters,
                speed_meters_per_second: roundNonNegativeMetric(pos.speedMetersPerSecond, 100),
                activity_type: findActivityAtTimestamp(activityIntervals, ts)
            });
        }
        return items;
    }

    /**
     * Post-migration Google Takeout `Takeout/Timeline/Timeline Edits.json` (`timelineEdits`).
     * Extracts `userEditedSemanticSegment`, `inferredSemanticSegment`, and `rawSignal.signal.position`.
     */
    static extractTimelineEdits(timelineEdits, items = []) {
        const editActivityIntervals = [];

        for (const entry of timelineEdits) {
            if (!entry) continue;
            const isUserEdited = Boolean(entry.userEditedSemanticSegment);
            const wrapper = entry.userEditedSemanticSegment || entry.inferredSemanticSegment;
            if (!wrapper || !wrapper.segment) continue;

            const seg = wrapper.segment;
            const startTs = parseTimestampValue(wrapper.startTime);
            const endTs = wrapper.endTime ? parseTimestampValue(wrapper.endTime) : NaN;
            if (!Number.isFinite(startTs)) continue;

            if (seg.visit && seg.visit.topCandidate) {
                const top = seg.visit.topCandidate;
                const coords = parseCoords(top.placeLocation);
                if (coords) {
                    items.push({
                        kind: 'visit',
                        coords,
                        timestamp: startTs,
                        end_timestamp: Number.isFinite(endTs) ? endTs : null,
                        place_id: top.placeId || null,
                        name: top.name || null,
                        address: top.address || null,
                        semantic_type: normalizeSemanticType(top.semanticType),
                        userEdited: isUserEdited
                    });
                }
            }

            if (seg.activity) {
                const act = seg.activity;
                const actType = normalizeActivityType(act.topCandidate && act.topCandidate.type);
                const startCoords = parseCoords(act.start);
                const endCoords = parseCoords(act.end);

                if (actType && Number.isFinite(endTs) && endTs >= startTs) {
                    editActivityIntervals.push({ startTs, endTs, activityType: actType });
                }

                if (actType || isUserEdited) {
                    items.push({
                        kind: 'travel',
                        timestamp: startTs,
                        end_timestamp: Number.isFinite(endTs) ? endTs : null,
                        activity_type: actType,
                        distance_meters: roundNonNegativeMetric(act.distanceMeters, 100),
                        startCoords,
                        endCoords,
                        userEdited: isUserEdited
                    });

                    if (startCoords) {
                        items.push({
                            kind: 'point',
                            coords: startCoords,
                            timestamp: startTs,
                            activity_type: actType
                        });
                    }
                    if (endCoords && Number.isFinite(endTs)) {
                        items.push({
                            kind: 'point',
                            coords: endCoords,
                            timestamp: endTs,
                            activity_type: actType
                        });
                    }
                }
            }
        }

        if (editActivityIntervals.length > 1) {
            editActivityIntervals.sort((a, b) => a.startTs - b.startTs || a.endTs - b.endTs);
        }

        for (const entry of timelineEdits) {
            const pos = entry?.rawSignal?.signal?.position;
            if (!pos) continue;
            const coords = parseCoords(pos.point || pos.LatLng || pos.latLng);
            const ts = parseTimestampValue(pos.timestamp);
            if (!coords || !Number.isFinite(ts)) continue;

            const accuracyMeters = pos.accuracyMm != null
                ? roundNonNegativeMetric(Number(pos.accuracyMm) / 1000, 100)
                : roundNonNegativeMetric(pos.accuracyMeters, 100);

            items.push({
                kind: 'point',
                coords,
                timestamp: ts,
                altitude_meters: roundMetric(pos.altitudeMeters, 100),
                accuracy_meters: accuracyMeters,
                speed_meters_per_second: roundNonNegativeMetric(pos.speedMetersPerSecond, 100),
                activity_type: findActivityAtTimestamp(editActivityIntervals, ts)
            });
        }

        return items;
    }

    /**
     * Legacy Google Takeout `Semantic Location History` (`timelineObjects`).
     * Extracts `placeVisit` + nested `childVisits`, `activitySegment` -> `travels` + `location`,
     * `simplifiedRawPath`, `waypointPath` road-snapped fallback routes, `transitPath` lines/stops,
     * `parkingEvent` fixes, and place-ID name/address catalog entries.
     */
    static extractTimelineObjects(objects, items = []) {
        const recordCatalogPlace = (loc) => {
            if (!loc || !loc.placeId) return;
            const nm = loc.name ? String(loc.name).trim() : '';
            const addr = loc.address ? String(loc.address).trim() : '';
            if (nm || addr) {
                items.push({
                    kind: 'place_catalog',
                    place_id: loc.placeId,
                    name: nm || null,
                    address: addr || null
                });
            }
        };

        const extractRawPathPoints = (rawPath, actType) => {
            const pts = rawPath && Array.isArray(rawPath.points) ? rawPath.points : [];
            let count = 0;
            for (const p of pts) {
                const coords = parseCoords(p);
                const ts = parseTimestampValue(p.timestamp ?? p.timestampMs);
                if (coords && Number.isFinite(ts)) {
                    items.push({
                        kind: 'point',
                        coords,
                        timestamp: ts,
                        altitude_meters: roundMetric(p.altitudeMeters, 100),
                        accuracy_meters: roundNonNegativeMetric(p.accuracyMeters ?? p.accuracyMetres, 100),
                        activity_type: actType
                    });
                    count++;
                }
            }
            return count;
        };

        const extractVisitNode = (pv, parentDuration = null) => {
            if (!pv) return;
            const loc = pv.location || {};
            recordCatalogPlace(loc);
            if (Array.isArray(pv.otherCandidateLocations)) {
                for (const cand of pv.otherCandidateLocations) {
                    recordCatalogPlace(cand);
                }
            }

            const coords = resolveLegacyVisitCoords(pv);
            const dur = pv.duration || {};
            const startTs = parseTimestampValue(dur.startTimestamp ?? pv.checkin?.atTime ?? parentDuration?.startTimestamp);
            const endTs = parseTimestampValue(dur.endTimestamp ?? parentDuration?.endTimestamp);

            if (coords && Number.isFinite(startTs)) {
                items.push({
                    kind: 'visit',
                    coords,
                    timestamp: startTs,
                    end_timestamp: Number.isFinite(endTs) ? endTs : null,
                    place_id: loc.placeId || null,
                    name: loc.name || null,
                    address: loc.address || null,
                    semantic_type: normalizeSemanticType(loc.semanticType)
                });
            }

            if (pv.simplifiedRawPath) {
                extractRawPathPoints(pv.simplifiedRawPath, null);
            }

            if (Array.isArray(pv.childVisits)) {
                for (const child of pv.childVisits) {
                    extractVisitNode(child, dur);
                }
            }
        };

        for (const obj of objects) {
            if (!obj) continue;
            if (obj.placeVisit) {
                extractVisitNode(obj.placeVisit, null);
            } else if (obj.activitySegment) {
                const segment = obj.activitySegment;
                const duration = segment.duration || {};
                const startTs = parseTimestampValue(duration.startTimestamp);
                const endTs = duration.endTimestamp ? parseTimestampValue(duration.endTimestamp) : NaN;
                const activityType = resolveLegacyActivityType(segment);

                recordCatalogPlace(segment.startLocation);
                recordCatalogPlace(segment.endLocation);

                const transit = segment.transitPath || null;
                const transitStops = transit && Array.isArray(transit.transitStops) ? transit.transitStops : [];
                for (const stop of transitStops) {
                    recordCatalogPlace(stop);
                }

                const transitLine = transit && transit.name ? String(transit.name).trim() || null : null;
                const fromStop = transitStops.length > 0
                    ? (transitStops[0].name || transitStops[0].address || null)
                    : null;
                const toStop = transitStops.length > 1
                    ? (transitStops[transitStops.length - 1].name || transitStops[transitStops.length - 1].address || null)
                    : null;

                const rawPts = segment.simplifiedRawPath && Array.isArray(segment.simplifiedRawPath.points)
                    ? segment.simplifiedRawPath.points
                    : [];
                const wpPts = segment.waypointPath && Array.isArray(segment.waypointPath.waypoints)
                    ? segment.waypointPath.waypoints
                    : [];

                let startCoords = parseCoords(segment.startLocation);
                if (!startCoords) {
                    startCoords = parseCoords(rawPts[0]) || parseCoords(wpPts[0]) || parseCoords(transitStops[0]);
                }
                let endCoords = parseCoords(segment.endLocation);
                if (!endCoords) {
                    endCoords = parseCoords(rawPts[rawPts.length - 1])
                        || parseCoords(wpPts[wpPts.length - 1])
                        || parseCoords(transitStops[transitStops.length - 1]);
                }

                const rawDist = segment.distance
                    ?? segment.waypointPath?.distanceMeters
                    ?? segment.transitPath?.distanceMeters
                    ?? segment.simplifiedRawPath?.distanceMeters
                    ?? null;

                const emittedRawCount = extractRawPathPoints(segment.simplifiedRawPath, activityType);

                // Skip `UNKNOWN_ACTIVITY_TYPE` gap-bridge placeholders for `travels` while preserving
                // any real `simplifiedRawPath` GPS fixes captured inside them above.
                if (activityType) {
                    if (Number.isFinite(startTs)) {
                        items.push({
                            kind: 'travel',
                            timestamp: startTs,
                            end_timestamp: Number.isFinite(endTs) ? endTs : null,
                            activity_type: activityType,
                            distance_meters: roundNonNegativeMetric(rawDist, 100),
                            startCoords,
                            endCoords,
                            transit_line: transitLine,
                            from_stop: fromStop,
                            to_stop: toStop
                        });
                    }

                    // When simplifiedRawPath is absent, reconstruct path geometry from waypointPath or transitStops
                    if (emittedRawCount === 0 && Number.isFinite(startTs) && Number.isFinite(endTs) && endTs >= startTs) {
                        if (wpPts.length >= 2) {
                            const span = endTs - startTs;
                            const denom = wpPts.length - 1;
                            for (let i = 0; i < wpPts.length; i++) {
                                const c = parseCoords(wpPts[i]);
                                if (!c) continue;
                                const interpTs = Math.round(startTs + (span * i) / denom);
                                items.push({
                                    kind: 'point',
                                    coords: c,
                                    timestamp: interpTs,
                                    activity_type: activityType
                                });
                            }
                        } else if (transitStops.length >= 2) {
                            const stopTimes = Array.isArray(transit?.stopTimesInfo) ? transit.stopTimesInfo : [];
                            const span = endTs - startTs;
                            const denom = transitStops.length - 1;
                            for (let i = 0; i < transitStops.length; i++) {
                                const c = parseCoords(transitStops[i]);
                                if (!c) continue;
                                const stInfo = stopTimes[i];
                                const schedTs = stInfo
                                    ? parseTimestampValue(
                                        stInfo.realtimeArrivalTimestamp
                                        ?? stInfo.realtimeDepartureTimestamp
                                        ?? stInfo.scheduleArrivalTimestamp
                                        ?? stInfo.scheduledDepartureTimestamp
                                    )
                                    : NaN;
                                const ptTs = Number.isFinite(schedTs) ? schedTs : Math.round(startTs + (span * i) / denom);
                                items.push({
                                    kind: 'point',
                                    coords: c,
                                    timestamp: ptTs,
                                    activity_type: activityType
                                });
                            }
                        }
                    }

                    const directStart = parseCoords(segment.startLocation);
                    if (directStart && Number.isFinite(startTs)) {
                        items.push({
                            kind: 'point',
                            coords: directStart,
                            timestamp: startTs,
                            altitude_meters: roundMetric(segment.startLocation?.altitudeMeters, 100),
                            accuracy_meters: roundNonNegativeMetric(segment.startLocation?.accuracyMeters, 100),
                            activity_type: activityType
                        });
                    }
                    const directEnd = parseCoords(segment.endLocation);
                    if (directEnd && Number.isFinite(endTs)) {
                        items.push({
                            kind: 'point',
                            coords: directEnd,
                            timestamp: endTs,
                            altitude_meters: roundMetric(segment.endLocation?.altitudeMeters, 100),
                            accuracy_meters: roundNonNegativeMetric(segment.endLocation?.accuracyMeters, 100),
                            activity_type: activityType
                        });
                    }
                }

                if (segment.parkingEvent && segment.parkingEvent.location && segment.parkingEvent.timestamp) {
                    const parkCoords = parseCoords(segment.parkingEvent.location);
                    const parkTs = parseTimestampValue(segment.parkingEvent.timestamp);
                    if (parkCoords && Number.isFinite(parkTs)) {
                        items.push({
                            kind: 'point',
                            coords: parkCoords,
                            timestamp: parkTs,
                            accuracy_meters: roundNonNegativeMetric(
                                segment.parkingEvent.location.accuracyMetres ?? segment.parkingEvent.location.accuracyMeters,
                                100
                            ),
                            activity_type: 'PARKING'
                        });
                    }
                }
            }
        }
        return items;
    }

    /**
     * Legacy Google Takeout `Records.json` (`{ "locations": [...] }`) for `< 100 MB` exports.
     */
    static extractLegacyLocationRecords(locations, items = []) {
        for (const rec of locations) {
            if (!rec) continue;
            const coords = parseCoords(rec);
            const ts = parseTimestampValue(rec.timestamp ?? rec.timestampMs);
            if (!coords || !Number.isFinite(ts)) continue;

            let actType = null;
            if (Array.isArray(rec.activity) && rec.activity.length > 0) {
                const sub = rec.activity[0] && Array.isArray(rec.activity[0].activity)
                    ? rec.activity[0].activity
                    : null;
                if (sub && sub.length > 0) {
                    actType = normalizeActivityType(sub[0].type);
                }
            }

            items.push({
                kind: 'point',
                coords,
                timestamp: ts,
                altitude_meters: roundMetric(rec.altitude, 100),
                accuracy_meters: roundNonNegativeMetric(rec.accuracy, 100),
                speed_meters_per_second: roundNonNegativeMetric(rec.velocity, 100),
                activity_type: actType
            });
        }
        return items;
    }

    static mapRow(item) {
        if (!item) return null;

        if (item.kind === 'memory_note') {
            if (!item.note || !Number.isFinite(item.startTs)) return null;
            return {
                table: '_timeline_notes',
                data: {
                    startTs: item.startTs,
                    endTs: item.endTs ?? item.startTs,
                    note: item.note
                }
            };
        }

        if (item.kind === 'place_catalog') {
            if (!item.place_id || (!item.name && !item.address)) return null;
            return {
                table: '_place_catalog',
                data: {
                    place_id: item.place_id,
                    name: item.name || null,
                    address: item.address || null
                }
            };
        }

        if (item.kind === 'travel') {
            const timestamp = item.timestamp !== undefined
                ? item.timestamp
                : parseTimestampValue(item.startTime);
            if (!Number.isFinite(timestamp)) return null;

            const rawEnd = item.end_timestamp !== undefined
                ? item.end_timestamp
                : (item.endTime ? parseTimestampValue(item.endTime) : null);
            const endTs = rawEnd !== null && Number.isFinite(rawEnd) ? rawEnd : null;

            const sCoords = item.startCoords || parseCoords(item.startPoint);
            const eCoords = item.endCoords || parseCoords(item.endPoint);

            return {
                table: 'travels',
                data: {
                    timestamp,
                    end_timestamp: endTs,
                    activity_type: normalizeActivityType(item.activity_type),
                    distance_meters: item.distance_meters ?? null,
                    start_lat: sCoords ? sCoords.lat : null,
                    start_lng: sCoords ? sCoords.lng : null,
                    end_lat: eCoords ? eCoords.lat : null,
                    end_lng: eCoords ? eCoords.lng : null,
                    transit_line: item.transit_line || null,
                    from_stop: item.from_stop || null,
                    to_stop: item.to_stop || null,
                    _userEdited: Boolean(item.userEdited)
                }
            };
        }

        const coords = item.coords || parseCoords(item.point);
        if (!coords) return null;

        if (item.kind === 'visit') {
            const timestamp = item.timestamp !== undefined
                ? item.timestamp
                : parseTimestampValue(item.startTime);
            if (!Number.isFinite(timestamp)) return null;
            const rawEnd = item.end_timestamp !== undefined
                ? item.end_timestamp
                : (item.endTime ? parseTimestampValue(item.endTime) : null);

            return {
                table: 'visits',
                data: {
                    timestamp,
                    end_timestamp: rawEnd !== null && Number.isFinite(rawEnd) ? rawEnd : null,
                    lat: coords.lat,
                    lng: coords.lng,
                    place_id: item.place_id || null,
                    name: item.name || null,
                    address: item.address || null,
                    semantic_type: normalizeSemanticType(item.semantic_type),
                    _userEdited: Boolean(item.userEdited)
                }
            };
        }

        const timestamp = item.timestamp !== undefined
            ? item.timestamp
            : parseTimestampValue(item.time);
        if (!Number.isFinite(timestamp)) return null;

        return {
            table: 'location',
            data: {
                timestamp,
                lat: coords.lat,
                lng: coords.lng,
                altitude_meters: item.altitude_meters ?? null,
                accuracy_meters: item.accuracy_meters ?? null,
                speed_meters_per_second: item.speed_meters_per_second ?? null,
                activity_type: normalizeActivityType(item.activity_type)
            }
        };
    }

    /**
     * Intra-file consolidation:
     * 1. Merges duplicate `(timestamp, lat, lng)` GPS rows so `timelinePath` `activity_type`
     *    and `rawSignals` `altitude_meters` / `accuracy_meters` / `speed_meters_per_second` combine.
     * 2. Deduplicates same-second `visits` and `travels` (preferring `_userEdited` segments in
     *    `Timeline Edits.json`) and propagates `place_id -> name/address`.
     * 3. Attaches `timelineMemory.note` annotations onto overlapping `visits` / `travels` / `location`.
     */
    static postProcess(itemsByTable) {
        // 1. Consolidate place catalog
        const placeCatalog = new Map();
        if (Array.isArray(itemsByTable._place_catalog)) {
            for (const entry of itemsByTable._place_catalog) {
                if (!entry || !entry.place_id) continue;
                const prev = placeCatalog.get(entry.place_id) || { name: null, address: null };
                if (!prev.name && entry.name) prev.name = entry.name;
                if (!prev.address && entry.address) prev.address = entry.address;
                placeCatalog.set(entry.place_id, prev);
            }
        }
        if (Array.isArray(itemsByTable.visits)) {
            for (const v of itemsByTable.visits) {
                if (v.place_id && (v.name || v.address)) {
                    const prev = placeCatalog.get(v.place_id) || { name: null, address: null };
                    if (!prev.name && v.name) prev.name = v.name;
                    if (!prev.address && v.address) prev.address = v.address;
                    placeCatalog.set(v.place_id, prev);
                }
            }
        }
        if (placeCatalog.size > 0) {
            itemsByTable._place_catalog = Array.from(placeCatalog.entries()).map(([place_id, info]) => ({
                place_id,
                name: info.name,
                address: info.address
            }));
        } else {
            delete itemsByTable._place_catalog;
        }

        // 2. Deduplicate & backfill visits within the file
        if (Array.isArray(itemsByTable.visits) && itemsByTable.visits.length > 0) {
            const byVisitSec = new Map();
            const dedupedVisits = [];

            for (const v of itemsByTable.visits) {
                if (v.place_id) {
                    const cat = placeCatalog.get(v.place_id);
                    if (cat) {
                        if (!v.name && cat.name) v.name = cat.name;
                        if (!v.address && cat.address) v.address = cat.address;
                    }
                }

                const startSec = Math.floor(v.timestamp / 1000);
                const endSec = v.end_timestamp != null ? Math.floor(v.end_timestamp / 1000) : -1;
                const secKey = `${startSec}|${endSec}`;
                let bucket = byVisitSec.get(secKey);
                let matched = null;
                if (bucket) {
                    matched = bucket.find(prev =>
                        (prev.place_id && v.place_id && prev.place_id === v.place_id) ||
                        (Math.abs(prev.lat - v.lat) <= 0.002 && Math.abs(prev.lng - v.lng) <= 0.002)
                    );
                }

                if (matched) {
                    const preferIncoming = Boolean(v._userEdited && !matched._userEdited);
                    if (preferIncoming) {
                        matched.lat = v.lat;
                        matched.lng = v.lng;
                        if (v.place_id) matched.place_id = v.place_id;
                        if (v.semantic_type) matched.semantic_type = v.semantic_type;
                        matched._userEdited = true;
                    } else {
                        if (!matched.place_id && v.place_id) matched.place_id = v.place_id;
                        if (!matched.semantic_type && v.semantic_type) matched.semantic_type = v.semantic_type;
                    }
                    if (!matched.name && v.name) matched.name = v.name;
                    if (!matched.address && v.address) matched.address = v.address;
                    matched.note = appendNote(matched.note, v.note);
                } else {
                    if (!bucket) {
                        bucket = [];
                        byVisitSec.set(secKey, bucket);
                    }
                    bucket.push(v);
                    dedupedVisits.push(v);
                }
            }

            for (const v of dedupedVisits) delete v._userEdited;
            itemsByTable.visits = dedupedVisits;
        }

        // 3. Deduplicate travels within the file (e.g. userEdited overriding inferred in Timeline Edits.json)
        if (Array.isArray(itemsByTable.travels) && itemsByTable.travels.length > 0) {
            const byTravelSec = new Map();
            const dedupedTravels = [];

            for (const tr of itemsByTable.travels) {
                const startSec = Math.floor(tr.timestamp / 1000);
                const endSec = tr.end_timestamp != null ? Math.floor(tr.end_timestamp / 1000) : -1;
                const secKey = `${startSec}|${endSec}`;
                const existing = byTravelSec.get(secKey);

                if (existing) {
                    const preferIncoming = Boolean(tr._userEdited && !existing._userEdited);
                    if (preferIncoming) {
                        if (tr.activity_type) existing.activity_type = tr.activity_type;
                        if (tr.distance_meters != null) existing.distance_meters = tr.distance_meters;
                        if (tr.start_lat != null) { existing.start_lat = tr.start_lat; existing.start_lng = tr.start_lng; }
                        if (tr.end_lat != null) { existing.end_lat = tr.end_lat; existing.end_lng = tr.end_lng; }
                        existing._userEdited = true;
                    } else {
                        if (!existing.activity_type && tr.activity_type) existing.activity_type = tr.activity_type;
                        if (existing.distance_meters == null && tr.distance_meters != null) existing.distance_meters = tr.distance_meters;
                        if (existing.start_lat == null && tr.start_lat != null) { existing.start_lat = tr.start_lat; existing.start_lng = tr.start_lng; }
                        if (existing.end_lat == null && tr.end_lat != null) { existing.end_lat = tr.end_lat; existing.end_lng = tr.end_lng; }
                    }
                    if (!existing.transit_line && tr.transit_line) existing.transit_line = tr.transit_line;
                    if (!existing.from_stop && tr.from_stop) existing.from_stop = tr.from_stop;
                    if (!existing.to_stop && tr.to_stop) existing.to_stop = tr.to_stop;
                    existing.note = appendNote(existing.note, tr.note);
                } else {
                    byTravelSec.set(secKey, tr);
                    dedupedTravels.push(tr);
                }
            }

            for (const tr of dedupedTravels) delete tr._userEdited;
            itemsByTable.travels = dedupedTravels;
        }

        // 4. Merge identical `(timestamp, lat, lng)` GPS points within the file
        if (Array.isArray(itemsByTable.location) && itemsByTable.location.length > 1) {
            const pointMap = new Map();
            const mergedPoints = [];
            for (const pt of itemsByTable.location) {
                const key = `${pt.timestamp}|${pt.lat}|${pt.lng}`;
                const prev = pointMap.get(key);
                if (prev) {
                    if (prev.altitude_meters == null && pt.altitude_meters != null) prev.altitude_meters = pt.altitude_meters;
                    if (prev.accuracy_meters == null && pt.accuracy_meters != null) prev.accuracy_meters = pt.accuracy_meters;
                    if (prev.speed_meters_per_second == null && pt.speed_meters_per_second != null) prev.speed_meters_per_second = pt.speed_meters_per_second;
                    if (!prev.activity_type && pt.activity_type) prev.activity_type = pt.activity_type;
                    prev.note = appendNote(prev.note, pt.note);
                } else {
                    pointMap.set(key, pt);
                    mergedPoints.push(pt);
                }
            }
            itemsByTable.location = mergedPoints;
        }

        // 5. Attach `timelineMemory.note` entries onto overlapping visits, travels, or location points
        if (Array.isArray(itemsByTable._timeline_notes)) {
            const unmatchedNotes = [];
            const visits = itemsByTable.visits || [];
            const travels = itemsByTable.travels || [];
            const locs = itemsByTable.location || [];

            for (const mem of itemsByTable._timeline_notes) {
                const { startTs, endTs, note } = mem;
                let bestVisit = null;
                let bestVisitSpan = -1;
                for (const v of visits) {
                    const vEnd = v.end_timestamp ?? v.timestamp;
                    if (v.timestamp <= endTs && vEnd >= startTs) {
                        const overlap = Math.min(endTs, vEnd) - Math.max(startTs, v.timestamp);
                        if (overlap > bestVisitSpan) {
                            bestVisitSpan = overlap;
                            bestVisit = v;
                        }
                    }
                }
                if (bestVisit) {
                    bestVisit.note = appendNote(bestVisit.note, note);
                    continue;
                }

                const hitTravel = travels.find(tr => tr.timestamp <= endTs && (tr.end_timestamp ?? tr.timestamp) >= startTs);
                if (hitTravel) {
                    hitTravel.note = appendNote(hitTravel.note, note);
                    continue;
                }

                const hitLoc = locs.find(pt => pt.timestamp >= startTs && pt.timestamp <= endTs);
                if (hitLoc) {
                    hitLoc.note = appendNote(hitLoc.note, note);
                    continue;
                }

                unmatchedNotes.push(mem);
            }

            if (unmatchedNotes.length > 0) {
                itemsByTable._timeline_notes = unmatchedNotes;
            } else {
                delete itemsByTable._timeline_notes;
            }
        }

        return itemsByTable;
    }
}
