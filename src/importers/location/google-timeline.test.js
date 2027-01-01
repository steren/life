import { describe, it } from 'node:test';
import assert from 'node:assert';
import { GoogleTimelineImporter } from './google-timeline.js';

function mapAndPostProcess(data) {
    const items = GoogleTimelineImporter.extractItems(data);
    let byTable = {};
    for (const item of items) {
        const mapped = GoogleTimelineImporter.mapRow(item);
        if (!mapped) continue;
        if (!byTable[mapped.table]) byTable[mapped.table] = [];
        byTable[mapped.table].push(mapped.data);
    }
    return GoogleTimelineImporter.postProcess(byTable);
}

describe('GoogleTimelineImporter', () => {
    it('detects all Google Timeline & Location History JSON formats and rejects unrelated payloads', () => {
        assert.strictEqual(GoogleTimelineImporter.detect({ semanticSegments: [] }), true);
        assert.strictEqual(GoogleTimelineImporter.detect({ timelineObjects: [] }), true);
        assert.strictEqual(GoogleTimelineImporter.detect({ rawSignals: [] }), true);
        assert.strictEqual(GoogleTimelineImporter.detect({ timelineEdits: [] }), true);
        assert.strictEqual(GoogleTimelineImporter.detect({
            locations: [{ latitudeE7: 377749000, longitudeE7: -1224194000, timestamp: '2020-01-01T00:00:00Z' }]
        }), true);
        assert.strictEqual(GoogleTimelineImporter.detect({
            deviceSettings: [],
            hasReportedLocations: true,
            timelineEnabled: true
        }), true);

        assert.strictEqual(GoogleTimelineImporter.isBenignEmptyStream({ filename: 'Takeout/Timeline/Settings.json' }), true);
        assert.strictEqual(GoogleTimelineImporter.isBenignEmptyStream({ filename: 'Timeline.json' }), false);

        assert.strictEqual(GoogleTimelineImporter.detect({ foo: 'bar' }), false);
        assert.strictEqual(GoogleTimelineImporter.detect({ locations: [{ city: 'Paris' }] }), false);
        assert.strictEqual(GoogleTimelineImporter.detect([]), false);
    });

    it('extracts GPS points to location, semantic visits to visits, and movement intervals to travels', () => {
        const data = {
            userLocationProfile: {
                frequentPlaces: [
                    { placeId: 'ChIJHome999', placeLocation: '37.3705°, -122.0740°', label: 'HOME' }
                ]
            },
            semanticSegments: [
                {
                    // Separate 2-hour timelinePath bucket overlapping the CYCLING activity below
                    startTime: '2025-05-01T08:00:00Z',
                    endTime: '2025-05-01T10:00:00Z',
                    timelinePath: [
                        { point: '45.0, 4.0', time: '2025-05-01T08:15:00Z' }
                    ]
                },
                {
                    startTime: '2025-05-01T08:05:00Z',
                    endTime: '2025-05-01T08:35:00Z',
                    activity: {
                        topCandidate: { type: 'CYCLING', probability: 0.94 },
                        distanceMeters: 6420.5,
                        start: { latLng: '44.99°, 3.99°' },
                        end: { latLng: '45.02°, 4.02°' },
                        parking: {
                            location: { latLng: '45.0205°, 4.0205°' },
                            startTime: '2025-05-01T08:36:00Z'
                        }
                    }
                },
                {
                    visit: {
                        topCandidate: {
                            placeId: 'ChIJHome999',
                            semanticType: 'UNKNOWN',
                            placeLocation: { latLng: '37.3705°, -122.0740°' }
                        }
                    },
                    startTime: '2025-05-01T13:00:00Z',
                    endTime: '2025-05-03T11:00:00Z'
                },
                {
                    startTime: '2025-05-01T00:00:00Z',
                    endTime: '2025-05-02T00:00:00Z',
                    timelineMemory: {
                        note: { note: 'Lyon spring ride' }
                    }
                }
            ],
            rawSignals: [
                {
                    position: {
                        LatLng: '45.01°, 4.01°',
                        accuracyMm: 8450,
                        altitudeMeters: 18.5,
                        speedMetersPerSecond: 6.25,
                        timestamp: '2025-05-01T08:20:00Z'
                    }
                }
            ]
        };

        const out = mapAndPostProcess(data);

        // 1. visits: inherits TYPE_HOME from userLocationProfile.frequentPlaces and timelineMemory.note
        assert.strictEqual(out.visits.length, 1);
        assert.strictEqual(out.visits[0].place_id, 'ChIJHome999');
        assert.strictEqual(out.visits[0].semantic_type, 'TYPE_HOME');
        assert.strictEqual(out.visits[0].note, 'Lyon spring ride');
        assert.strictEqual(out.visits[0].timestamp, Date.parse('2025-05-01T13:00:00Z'));
        assert.strictEqual(out.visits[0].end_timestamp, Date.parse('2025-05-03T11:00:00Z'));

        // 2. travels: captures interval, mode, distance_meters, and start/end coords
        assert.strictEqual(out.travels.length, 1);
        assert.strictEqual(out.travels[0].activity_type, 'CYCLING');
        assert.strictEqual(out.travels[0].distance_meters, 6420.5);
        assert.strictEqual(out.travels[0].start_lat, 44.99);
        assert.strictEqual(out.travels[0].end_lng, 4.02);

        // 3. location: separate timelinePath point & rawSignals point both inherit CYCLING, plus PARKING point
        assert.strictEqual(out.location.length, 5);
        const midPathPt = out.location.find(p => p.lat === 45.0 && p.lng === 4.0);
        assert.strictEqual(midPathPt.activity_type, 'CYCLING');

        const rawPt = out.location.find(p => p.lat === 45.01);
        assert.strictEqual(rawPt.accuracy_meters, 8.45);
        assert.strictEqual(rawPt.altitude_meters, 18.5);
        assert.strictEqual(rawPt.speed_meters_per_second, 6.25);
        assert.strictEqual(rawPt.activity_type, 'CYCLING');

        const parkingPt = out.location.find(p => p.activity_type === 'PARKING');
        assert.ok(parkingPt);
        assert.strictEqual(parkingPt.lat, 45.0205);
    });

    it('extracts legacy 2023 Takeout timelineObjects richness (childVisits, missing-coord fallback, activities[], waypointPath, transitPath, parkingEvent)', () => {
        const data = {
            timelineObjects: [
                {
                    placeVisit: {
                        // Missing location.latitudeE7 (rescued from checkin.latestKnownLocation)
                        location: {
                            placeId: 'ChIJMijita',
                            name: 'Mijita Cocina Mexicana',
                            address: 'One Ferry Building, San Francisco, CA'
                        },
                        duration: {
                            startTimestamp: '2021-05-01T09:00:00Z',
                            endTimestamp: '2021-05-01T11:00:00Z'
                        },
                        checkin: {
                            atTime: '2021-05-01T09:05:00Z',
                            latestKnownLocation: {
                                location: { latitudeE7: 377954921, longitudeE7: -1223931152 }
                            }
                        },
                        childVisits: [
                            {
                                location: {
                                    latitudeE7: 377955100,
                                    longitudeE7: -1223935000,
                                    placeId: 'ChIJBlueBottleFerry',
                                    name: 'Blue Bottle Coffee',
                                    address: 'Ferry Building, San Francisco, CA'
                                },
                                duration: {
                                    startTimestamp: '2021-05-01T10:15:00Z',
                                    endTimestamp: '2021-05-01T10:40:00Z'
                                }
                            }
                        ]
                    }
                },
                {
                    // Legacy activitySegment WITHOUT top-level activityType, WITH transitPath & parkingEvent
                    activitySegment: {
                        startLocation: {},
                        endLocation: {},
                        duration: {
                            startTimestamp: '2021-05-01T11:00:00Z',
                            endTimestamp: '2021-05-01T11:20:00Z'
                        },
                        distance: 2450,
                        activities: [
                            { activityType: 'IN_TRAM', probability: 88.5 },
                            { activityType: 'WALKING', probability: 8.0 }
                        ],
                        transitPath: {
                            name: 'T',
                            transitStops: [
                                {
                                    latitudeE7: 377733145,
                                    longitudeE7: -1223896725,
                                    placeId: 'ChIJMissionRock',
                                    name: 'Mission Rock',
                                    address: 'San Francisco, CA 94158'
                                },
                                {
                                    latitudeE7: 377931790,
                                    longitudeE7: -1223964650,
                                    placeId: 'ChIJEmbarcadero',
                                    name: 'Metro Embarcadero Station',
                                    address: 'San Francisco, CA 94111'
                                }
                            ]
                        }
                    }
                },
                {
                    // Legacy activitySegment with waypointPath (no simplifiedRawPath) + parkingEvent
                    activitySegment: {
                        startLocation: { latitudeE7: 377000000, longitudeE7: -1224000000 },
                        endLocation: { latitudeE7: 377400000, longitudeE7: -1224200000 },
                        duration: {
                            startTimestamp: '2021-05-01T14:00:00Z',
                            endTimestamp: '2021-05-01T14:20:00Z'
                        },
                        waypointPath: {
                            travelMode: 'DRIVE',
                            distanceMeters: 5300,
                            waypoints: [
                                { latE7: 377000000, lngE7: -1224000000 },
                                { latE7: 377200000, lngE7: -1224100000 },
                                { latE7: 377400000, lngE7: -1224200000 }
                            ]
                        },
                        parkingEvent: {
                            timestamp: '2021-05-01T14:21:00Z',
                            location: {
                                latitudeE7: 377401000,
                                longitudeE7: -1224201000,
                                accuracyMetres: 14
                            }
                        }
                    }
                }
            ]
        };

        const out = mapAndPostProcess(data);

        // Parent visit rescued via checkin coords + nested childVisit imported
        assert.strictEqual(out.visits.length, 2);
        assert.strictEqual(out.visits[0].name, 'Mijita Cocina Mexicana');
        assert.strictEqual(out.visits[0].lat, 37.7954921);
        assert.strictEqual(out.visits[1].name, 'Blue Bottle Coffee');

        // 2 travel rows: transit ride (with line + from_stop + to_stop + fallback IN_TRAM) & drive (waypointPath DRIVE -> IN_PASSENGER_VEHICLE)
        assert.strictEqual(out.travels.length, 2);
        assert.strictEqual(out.travels[0].activity_type, 'IN_TRAM');
        assert.strictEqual(out.travels[0].distance_meters, 2450);
        assert.strictEqual(out.travels[0].transit_line, 'T');
        assert.strictEqual(out.travels[0].from_stop, 'Mission Rock');
        assert.strictEqual(out.travels[0].to_stop, 'Metro Embarcadero Station');
        assert.strictEqual(out.travels[0].start_lat, 37.7733145);
        assert.strictEqual(out.travels[0].end_lat, 37.793179);

        assert.strictEqual(out.travels[1].activity_type, 'IN_PASSENGER_VEHICLE');
        assert.strictEqual(out.travels[1].distance_meters, 5300);

        // Interpolated transitStops + waypointPath + parkingEvent points in location
        assert.ok(out.location.some(p => p.lat === 37.72 && p.activity_type === 'IN_PASSENGER_VEHICLE'));
        assert.ok(out.location.some(p => p.activity_type === 'PARKING' && p.accuracy_meters === 14));
        // Transit stop placeIds captured in _place_catalog for cross-export visit name backfill
        assert.ok(out._place_catalog.some(c => c.place_id === 'ChIJEmbarcadero' && c.name === 'Metro Embarcadero Station'));
    });

    it('extracts 2025 Takeout Timeline Edits.json (timelineEdits with userEdited overriding inferred + E7 rawSignal)', () => {
        const data = {
            timelineEdits: [
                {
                    deviceId: '1',
                    inferredSemanticSegment: {
                        startTime: '2025-02-10T18:00:00Z',
                        endTime: '2025-02-10T19:00:00Z',
                        segment: {
                            visit: {
                                topCandidate: {
                                    placeId: 'ChIJWrongGuess',
                                    semanticType: 'INFERRED_WORK',
                                    placeLocation: { latE7: 377700000, lngE7: -1224100000 }
                                }
                            }
                        }
                    }
                },
                {
                    deviceId: '1',
                    userEditedSemanticSegment: {
                        startTime: '2025-02-10T18:00:00Z',
                        endTime: '2025-02-10T19:00:00Z',
                        segment: {
                            visit: {
                                topCandidate: {
                                    placeId: 'ChIJConfirmedCafe',
                                    semanticType: 'SEARCHED_ADDRESS',
                                    placeLocation: { latE7: 377701000, lngE7: -1224101000 }
                                }
                            }
                        }
                    }
                },
                {
                    deviceId: '1',
                    inferredSemanticSegment: {
                        startTime: '2025-02-10T19:00:00Z',
                        endTime: '2025-02-10T19:25:00Z',
                        segment: {
                            activity: {
                                distanceMeters: 8120,
                                start: { latE7: 377701000, lngE7: -1224101000 },
                                end: { latE7: 378000000, lngE7: -1224300000 },
                                topCandidate: { type: 'IN_PASSENGER_VEHICLE', probability: 0.96 }
                            }
                        }
                    }
                },
                {
                    deviceId: '1',
                    rawSignal: {
                        signal: {
                            position: {
                                point: { latE7: 377850000, lngE7: -1224200000 },
                                accuracyMm: 3790,
                                altitudeMeters: 24.1,
                                speedMetersPerSecond: 11.4,
                                timestamp: '2025-02-10T19:12:00Z'
                            }
                        }
                    }
                }
            ]
        };

        const out = mapAndPostProcess(data);
        assert.strictEqual(out.visits.length, 1, 'userEditedSemanticSegment overrides same-second inferredSemanticSegment');
        assert.strictEqual(out.visits[0].place_id, 'ChIJConfirmedCafe');

        assert.strictEqual(out.travels.length, 1);
        assert.strictEqual(out.travels[0].distance_meters, 8120);
        assert.strictEqual(out.travels[0].activity_type, 'IN_PASSENGER_VEHICLE');

        const rawFix = out.location.find(p => p.lat === 37.785);
        assert.ok(rawFix);
        assert.strictEqual(rawFix.accuracy_meters, 3.79);
        assert.strictEqual(rawFix.altitude_meters, 24.1);
        assert.strictEqual(rawFix.speed_meters_per_second, 11.4);
        assert.strictEqual(rawFix.activity_type, 'IN_PASSENGER_VEHICLE');
    });

    it('skips UNKNOWN_ACTIVITY_TYPE gap-bridge placeholders from travels while keeping simplifiedRawPath fixes and pre-2014 modes', () => {
        const out = mapAndPostProcess({
            semanticSegments: [
                {
                    startTime: '2010-12-21T23:30:24.000-08:00',
                    endTime: '2011-01-10T03:57:18.000-08:00',
                    activity: {
                        start: { latLng: '48.8775925°, 2.3607388°' },
                        end: { latLng: '48.859575°, 2.347055°' },
                        distanceMeters: 0,
                        topCandidate: { type: 'UNKNOWN_ACTIVITY_TYPE', probability: 0 }
                    }
                }
            ],
            timelineObjects: [
                {
                    // 19-day gap-bridge with 1 real simplifiedRawPath fix on arrival morning
                    activitySegment: {
                        startLocation: { latitudeE7: 488775925, longitudeE7: 23607388 },
                        endLocation: { latitudeE7: 488595750, longitudeE7: 23470550 },
                        duration: {
                            startTimestamp: '2010-12-22T07:30:24.981Z',
                            endTimestamp: '2011-01-10T11:57:18.169Z'
                        },
                        activityType: 'UNKNOWN_ACTIVITY_TYPE',
                        activities: [{ activityType: 'UNKNOWN_ACTIVITY_TYPE', probability: 0 }],
                        simplifiedRawPath: {
                            points: [
                                {
                                    latE7: 488565640,
                                    lngE7: 22888040,
                                    accuracyMeters: 500,
                                    timestamp: '2011-01-10T08:28:12.322Z'
                                }
                            ],
                            distanceMeters: 11606.9
                        }
                    }
                },
                {
                    // Pre-2014 Takeout segment with probability: 0 on all activities[] + waypointPath.travelMode
                    activitySegment: {
                        startLocation: {},
                        endLocation: {},
                        duration: {
                            startTimestamp: '2010-12-22T06:28:43.305Z',
                            endTimestamp: '2010-12-22T06:52:53.851Z'
                        },
                        distance: 6751,
                        activities: [
                            { activityType: 'WALKING', probability: 0 },
                            { activityType: 'IN_VEHICLE', probability: 0 }
                        ],
                        waypointPath: {
                            waypoints: [
                                { latE7: 488472061, lngE7: 22786850 },
                                { latE7: 488762550, lngE7: 23589704 }
                            ],
                            travelMode: 'DRIVE',
                            confidence: 1
                        }
                    }
                },
                {
                    // Pre-2014 flight without waypointPath where ranked activities[0] is FLYING (probability: 0)
                    activitySegment: {
                        startLocation: { latitudeE7: 488566000, longitudeE7: 23522000 },
                        endLocation: { latitudeE7: 377749000, longitudeE7: -1224194000 },
                        duration: {
                            startTimestamp: '2010-09-14T19:15:31.645Z',
                            endTimestamp: '2010-09-15T07:27:00.000Z'
                        },
                        distance: 8950000,
                        activities: [
                            { activityType: 'FLYING', probability: 0 },
                            { activityType: 'IN_VEHICLE', probability: 0 }
                        ]
                    }
                }
            ]
        });

        // Only the 2 real trips (Paris drive + transatlantic flight) become `travels`; both 19-day gap bridges are dropped
        assert.strictEqual(out.travels.length, 2);
        assert.strictEqual(out.travels[0].activity_type, 'IN_PASSENGER_VEHICLE');
        assert.strictEqual(out.travels[1].activity_type, 'FLYING');

        // The real simplifiedRawPath fix on 2011-01-10 IS preserved in `location`
        assert.ok(out.location.some(p => p.lat === 48.856564 && p.accuracy_meters === 500));
        // Synthetic gap-bridge startLocation (2010-12-22T07:30:24.981Z) is NOT emitted as a standalone point
        assert.ok(!out.location.some(p => p.lat === 48.8775925));
    });

    it('extracts legacy Records.json locations array and handles 200,000+ points without call-stack overflow', () => {
        const recOut = mapAndPostProcess({
            locations: [
                {
                    latitudeE7: 457498610,
                    longitudeE7: 48325400,
                    accuracy: 14,
                    altitude: 172,
                    velocity: 3.5,
                    timestamp: '2022-06-01T12:00:00Z',
                    activity: [{ activity: [{ type: 'ON_BICYCLE', confidence: 90 }] }]
                }
            ]
        });
        assert.strictEqual(recOut.location.length, 1);
        assert.strictEqual(recOut.location[0].lat, 45.749861);
        assert.strictEqual(recOut.location[0].speed_meters_per_second, 3.5);
        assert.strictEqual(recOut.location[0].activity_type, 'ON_BICYCLE');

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
