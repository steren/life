import { BaseImporter } from '../base-importer.js';
import { parseFlexibleTimestamp } from '../../utils/date-parser.js';

function parsePoint(pointStr) {
    if (!pointStr || typeof pointStr !== 'string') return null;
    const parts = pointStr.replace(/°/g, '').split(',');
    if (parts.length !== 2) return null;
    const lat = parseFloat(parts[0].trim());
    const lng = parseFloat(parts[1].trim());
    if (Number.isNaN(lat) || Number.isNaN(lng)) return null;
    return { lat, lng };
}

export class GoogleTimelineImporter extends BaseImporter {
    static get source() {
        return 'google-timeline';
    }

    static detect(data) {
        return !!(
            data &&
            typeof data === 'object' &&
            !Array.isArray(data) &&
            (Array.isArray(data.semanticSegments) || Array.isArray(data.timelineObjects) || Array.isArray(data.rawSignals))
        );
    }

    static detectConfidence(data, context = {}) {
        return this.detect(data, context) ? 96 : 0;
    }

    static getTable() {
        return null; // Dynamic: emits both 'location' GPS points and 'place_visits' intervals
    }

    static extractItems(data) {
        const items = [];
        if (Array.isArray(data.semanticSegments)) {
            items.push(...this.extractSemanticSegments(data.semanticSegments));
        }
        if (Array.isArray(data.timelineObjects)) {
            items.push(...this.extractTimelineObjects(data.timelineObjects));
        }
        if (Array.isArray(data.rawSignals)) {
            items.push(...this.extractRawSignals(data.rawSignals));
        }
        return items;
    }

    /**
     * Modern "semantic segments" export format (handles combined timelinePath + activity segments).
     */
    static extractSemanticSegments(segments) {
        const items = [];

        for (const segment of segments) {
            const activityType = (segment.activity && segment.activity.topCandidate && segment.activity.topCandidate.type) || null;
            const pathTimes = new Set();

            if (segment.timelinePath && Array.isArray(segment.timelinePath)) {
                for (const p of segment.timelinePath) {
                    if (p.time) pathTimes.add(p.time);
                    items.push({
                        kind: 'point',
                        point: p.point,
                        time: p.time,
                        activity_type: activityType
                    });
                }
            }

            if (segment.visit && segment.visit.topCandidate && segment.visit.topCandidate.placeLocation) {
                const top = segment.visit.topCandidate;
                const latLng = top.placeLocation.latLng;
                if (latLng && segment.startTime) {
                    items.push({
                        kind: 'visit',
                        point: latLng,
                        startTime: segment.startTime,
                        endTime: segment.endTime || null,
                        place_id: top.placeId || null,
                        name: top.name || null,
                        address: top.address || null,
                        semantic_type: top.semanticType || null
                    });
                }
            }

            if (segment.activity) {
                if (segment.activity.start && segment.activity.start.latLng && segment.startTime && !pathTimes.has(segment.startTime)) {
                    items.push({
                        kind: 'point',
                        point: segment.activity.start.latLng,
                        time: segment.startTime,
                        activity_type: activityType
                    });
                }
                if (segment.activity.end && segment.activity.end.latLng && segment.endTime && !pathTimes.has(segment.endTime)) {
                    items.push({
                        kind: 'point',
                        point: segment.activity.end.latLng,
                        time: segment.endTime,
                        activity_type: activityType
                    });
                }
            }
        }
        return items;
    }

    /**
     * Newer on-device Android/iOS rawSignals array (GPS fixes with accuracyMm & altitudeMeters).
     */
    static extractRawSignals(rawSignals) {
        const items = [];
        for (const sig of rawSignals) {
            const pos = sig && sig.position;
            if (!pos) continue;
            const point = pos.LatLng || pos.latLng || pos.point;
            const time = pos.timestamp;
            if (!point || !time) continue;
            const accuracyMeters = pos.accuracyMm != null
                ? Math.round((Number(pos.accuracyMm) / 1000) * 100) / 100
                : (pos.accuracyMeters ?? null);
            items.push({
                kind: 'point',
                point,
                time,
                altitude_meters: pos.altitudeMeters ?? null,
                accuracy_meters: Number.isFinite(accuracyMeters) ? accuracyMeters : null,
                activity_type: null
            });
        }
        return items;
    }

    /**
     * Legacy "Semantic Location History" export format (timelineObjects with
     * placeVisit / activitySegment and E7 integer coordinates).
     */
    static extractTimelineObjects(objects) {
        const items = [];
        const e7Point = (loc) => {
            if (!loc || loc.latitudeE7 === undefined || loc.longitudeE7 === undefined) return null;
            return `${loc.latitudeE7 / 1e7},${loc.longitudeE7 / 1e7}`;
        };

        for (const obj of objects) {
            if (obj.placeVisit) {
                const loc = obj.placeVisit.location || {};
                const point = e7Point(loc);
                const duration = obj.placeVisit.duration || {};
                if (point && duration.startTimestamp) {
                    items.push({
                        kind: 'visit',
                        point,
                        startTime: duration.startTimestamp,
                        endTime: duration.endTimestamp || null,
                        place_id: loc.placeId || null,
                        name: loc.name || null,
                        address: loc.address || null,
                        semantic_type: loc.semanticType || null
                    });
                }
            } else if (obj.activitySegment) {
                const segment = obj.activitySegment;
                const duration = segment.duration || {};
                const activityType = segment.activityType || null;

                const rawPoints = segment.simplifiedRawPath && Array.isArray(segment.simplifiedRawPath.points)
                    ? segment.simplifiedRawPath.points
                    : [];
                for (const p of rawPoints) {
                    const point = e7Point({ latitudeE7: p.latE7, longitudeE7: p.lngE7 });
                    const time = p.timestamp || (p.timestampMs ? new Date(parseInt(p.timestampMs, 10)).toISOString() : null);
                    if (point && time) {
                        items.push({
                            kind: 'point',
                            point,
                            time,
                            altitude_meters: p.altitudeMeters ?? null,
                            accuracy_meters: p.accuracyMeters ?? null,
                            activity_type: activityType
                        });
                    }
                }

                const start = e7Point(segment.startLocation);
                if (start && duration.startTimestamp) {
                    items.push({
                        kind: 'point',
                        point: start,
                        time: duration.startTimestamp,
                        altitude_meters: segment.startLocation?.altitudeMeters ?? null,
                        accuracy_meters: segment.startLocation?.accuracyMeters ?? null,
                        activity_type: activityType
                    });
                }
                const end = e7Point(segment.endLocation);
                if (end && duration.endTimestamp) {
                    items.push({
                        kind: 'point',
                        point: end,
                        time: duration.endTimestamp,
                        altitude_meters: segment.endLocation?.altitudeMeters ?? null,
                        accuracy_meters: segment.endLocation?.accuracyMeters ?? null,
                        activity_type: activityType
                    });
                }
            }
        }
        return items;
    }

    static mapRow(item) {
        if (!item || !item.point) return null;

        const coords = parsePoint(item.point);
        if (!coords) return null;

        if (item.kind === 'visit') {
            if (!item.startTime) return null;
            const timestamp = parseFlexibleTimestamp(item.startTime);
            if (Number.isNaN(timestamp)) return null;
            const endTs = item.endTime ? parseFlexibleTimestamp(item.endTime) : null;

            return {
                table: 'place_visits',
                data: {
                    timestamp,
                    end_timestamp: (endTs !== null && !Number.isNaN(endTs)) ? endTs : null,
                    lat: coords.lat,
                    lng: coords.lng,
                    place_id: item.place_id || null,
                    name: item.name || null,
                    address: item.address || null,
                    semantic_type: item.semantic_type || null
                }
            };
        }

        if (!item.time) return null;
        const timestamp = parseFlexibleTimestamp(item.time);
        if (Number.isNaN(timestamp)) return null;

        return {
            table: 'location',
            data: {
                timestamp,
                lat: coords.lat,
                lng: coords.lng,
                altitude_meters: item.altitude_meters ?? null,
                accuracy_meters: item.accuracy_meters ?? null,
                activity_type: item.activity_type || null
            }
        };
    }
}
