import { describe, it } from 'node:test';
import assert from 'node:assert';
import { GoogleTimelineImporter } from './google-timeline.js';

describe('GoogleTimelineImporter', () => {

    it('should detect valid timeline JSON', () => {
        assert.strictEqual(GoogleTimelineImporter.detect({ semanticSegments: [] }), true);
        assert.strictEqual(GoogleTimelineImporter.detect({ timelineObjects: [] }), true);
    });

    it('should not detect invalid data', () => {
        assert.strictEqual(GoogleTimelineImporter.detect({ foo: 'bar' }), false);
        assert.strictEqual(GoogleTimelineImporter.detect([]), false);
    });

    it('should extract GPS points to location and semantic visits to place_visits', () => {
        const data = {
            semanticSegments: [
                {
                    timelinePath: [
                        { point: "45.0, 4.0", time: "2023-01-01T12:00:00Z" }
                    ]
                },
                {
                    visit: {
                        topCandidate: {
                            placeId: "ChIJ123",
                            name: "Cafe Lyon",
                            address: "1 Rue de la Republique",
                            semanticType: "TYPE_SEARCHED_ADDRESS",
                            placeLocation: { latLng: "46.0, 5.0" }
                        }
                    },
                    startTime: "2023-01-01T13:00:00Z",
                    endTime: "2023-01-03T11:00:00Z"
                }
            ]
        };

        const items = GoogleTimelineImporter.extractItems(data);
        assert.strictEqual(items.length, 2);

        const mappedPoint = GoogleTimelineImporter.mapRow(items[0]);
        assert.strictEqual(mappedPoint.table, 'location');
        assert.strictEqual(mappedPoint.data.lat, 45.0);
        assert.strictEqual(mappedPoint.data.lng, 4.0);

        const mappedVisit = GoogleTimelineImporter.mapRow(items[1]);
        assert.strictEqual(mappedVisit.table, 'place_visits');
        assert.strictEqual(mappedVisit.data.lat, 46.0);
        assert.strictEqual(mappedVisit.data.lng, 5.0);
        assert.strictEqual(mappedVisit.data.timestamp, new Date("2023-01-01T13:00:00Z").getTime());
        assert.strictEqual(mappedVisit.data.end_timestamp, new Date("2023-01-03T11:00:00Z").getTime());
        assert.strictEqual(mappedVisit.data.place_id, "ChIJ123");
        assert.strictEqual(mappedVisit.data.name, "Cafe Lyon");
        assert.strictEqual(mappedVisit.data.semantic_type, "TYPE_SEARCHED_ADDRESS");
    });

    it('should map items with degree symbols to location rows', () => {
        const item = { point: "45.75211°, 4.832149°", time: "2009-11-14T08:48:00.000-08:00" };
        const mapped = GoogleTimelineImporter.mapRow(item);

        assert.strictEqual(mapped.table, 'location');
        assert.strictEqual(mapped.data.lat, 45.75211);
        assert.strictEqual(mapped.data.lng, 4.832149);
        assert.ok(mapped.data.timestamp > 0);
    });

    it('should extract activity start/end with activity_type when no timelinePath exists', () => {
        const data = {
            semanticSegments: [
                {
                    startTime: "2023-01-01T10:00:00Z",
                    endTime: "2023-01-01T10:30:00Z",
                    activity: {
                        topCandidate: { type: "CYCLING" },
                        start: { latLng: "45.0, 4.0" },
                        end: { latLng: "45.1, 4.1" }
                    }
                }
            ]
        };
        const items = GoogleTimelineImporter.extractItems(data);
        assert.strictEqual(items.length, 2);
        const startRow = GoogleTimelineImporter.mapRow(items[0]);
        assert.strictEqual(startRow.table, 'location');
        assert.strictEqual(startRow.data.activity_type, 'CYCLING');
    });

    it('should extract items from the legacy timelineObjects format into place_visits and location', () => {
        const data = {
            timelineObjects: [
                {
                    placeVisit: {
                        location: {
                            latitudeE7: 457521100,
                            longitudeE7: 48321490,
                            placeId: 'place-abc',
                            name: 'Hotel Bellecour',
                            address: 'Lyon, France',
                            semanticType: 'TYPE_WORK'
                        },
                        duration: {
                            startTimestamp: "2021-05-01T09:00:00Z",
                            endTimestamp: "2021-05-01T10:00:00Z"
                        }
                    }
                },
                {
                    activitySegment: {
                        activityType: 'IN_PASSENGER_VEHICLE',
                        startLocation: { latitudeE7: 377490000, longitudeE7: -1224194000 },
                        endLocation: { latitudeE7: 378490000, longitudeE7: -1224094000 },
                        duration: {
                            startTimestamp: "2021-05-01T10:00:00Z",
                            endTimestamp: "2021-05-01T10:30:00Z"
                        },
                        simplifiedRawPath: {
                            points: [
                                { latE7: 377500000, lngE7: -1224150000, timestamp: "2021-05-01T10:15:00Z", accuracyMeters: 12 }
                            ]
                        }
                    }
                }
            ]
        };

        const items = GoogleTimelineImporter.extractItems(data);
        assert.strictEqual(items.length, 4, '1 placeVisit interval + 1 raw path point + activity start & end');

        const visitRow = GoogleTimelineImporter.mapRow(items[0]);
        assert.strictEqual(visitRow.table, 'place_visits');
        assert.strictEqual(visitRow.data.lat, 45.75211);
        assert.strictEqual(visitRow.data.lng, 4.832149);
        assert.strictEqual(visitRow.data.name, 'Hotel Bellecour');
        assert.strictEqual(visitRow.data.timestamp, new Date("2021-05-01T09:00:00Z").getTime());
        assert.strictEqual(visitRow.data.end_timestamp, new Date("2021-05-01T10:00:00Z").getTime());

        const pathRow = GoogleTimelineImporter.mapRow(items[1]);
        assert.strictEqual(pathRow.table, 'location');
        assert.strictEqual(pathRow.data.lat, 37.75);
        assert.strictEqual(pathRow.data.lng, -122.415);
        assert.strictEqual(pathRow.data.accuracy_meters, 12);
        assert.strictEqual(pathRow.data.activity_type, 'IN_PASSENGER_VEHICLE');
    });

    it('should handle synthetic data format (no degrees)', () => {
        const item = { point: "37.7749,-122.4194", time: "2023-10-27T08:15:00.000-07:00" };
        const mapped = GoogleTimelineImporter.mapRow(item);

        assert.strictEqual(mapped.table, 'location');
        assert.strictEqual(mapped.data.lat, 37.7749);
        assert.strictEqual(mapped.data.lng, -122.4194);
    });

    it('should extract combined timelinePath + activity segments and on-device rawSignals', () => {
        const data = {
            semanticSegments: [
                {
                    startTime: '2025-05-01T08:00:00Z',
                    endTime: '2025-05-01T08:30:00Z',
                    timelinePath: [
                        { point: '37.38,-122.08', time: '2025-05-01T08:15:00Z' }
                    ],
                    activity: {
                        topCandidate: { type: 'CYCLING' },
                        start: { latLng: '37.37,-122.09' },
                        end: { latLng: '37.40,-122.05' }
                    }
                }
            ],
            rawSignals: [
                {
                    position: {
                        LatLng: '37.401°, -122.049°',
                        accuracyMm: 8450,
                        altitudeMeters: 18.5,
                        timestamp: '2025-05-01T08:35:00Z'
                    }
                }
            ]
        };

        assert.strictEqual(GoogleTimelineImporter.detect({ rawSignals: data.rawSignals }), true);
        const items = GoogleTimelineImporter.extractItems(data);
        assert.strictEqual(items.length, 4, '1 intermediate path point + start + end + 1 rawSignal');
        assert.strictEqual(items[0].activity_type, 'CYCLING');

        const rawMapped = GoogleTimelineImporter.mapRow(items[3]);
        assert.strictEqual(rawMapped.table, 'location');
        assert.strictEqual(rawMapped.data.accuracy_meters, 8.45);
        assert.strictEqual(rawMapped.data.altitude_meters, 18.5);
    });

    it('should extract 200,000+ timeline points without exceeding the JS call stack', () => {
        const pointCount = 200000;
        const timelinePath = new Array(pointCount);
        for (let i = 0; i < pointCount; i++) {
            timelinePath[i] = { point: '37.38,-122.08', time: '2025-05-01T08:15:00Z' };
        }
        const items = GoogleTimelineImporter.extractItems({
            semanticSegments: [{ timelinePath }],
            rawSignals: [{ position: { LatLng: '37.38,-122.08', timestamp: '2025-05-01T08:16:00Z' } }]
        });
        assert.strictEqual(items.length, pointCount + 1);
    });
});
