import L from 'leaflet';
import { getChartColor, getThemeColor, ChartColors } from '../utils/style.js';
import { minorUnitsToMajor } from '../utils/currency.js';
import { parseLocalDate } from '../utils/day-range.js';
import { escapeHtml } from '../utils/html.js';
import { createMapTileLayer } from '../utils/map-tiles.js';
import { highlightSearchHtml, matchesSearchTokens, tokenizeSearchQuery } from '../utils/search.js';
import { buildSleepNightBreakdownHtml } from '../utils/sleep-hypnogram.js';
import { inferAuthorHandleFromPosts, mergeNoteTweetDuplicates, renderTweetCardHtml } from '../utils/tweet-format.js';
import { formatSemanticPlaceType, formatTravelActivityType } from '../services/data-repository.js';

export class TimelineDay extends HTMLElement {
    constructor() {
        super();
        this._data = null;
        this.map = null;
        this.observer = null;
    }

    connectedCallback() {
        // No-op for now, render is called by setter
    }

    disconnectedCallback() {
        if (this.map) {
            this.map.remove();
            this.map = null;
        }
        if (this.observer) {
            this.observer.disconnect();
            this.observer = null;
        }
    }

    set data({ date, events, searchQuery = '' }) {
        this._data = { date, events, searchQuery };
        this.render();
    }

    setHighlightQuery(query) {
        if (!this._data) return;
        const next = String(query || '');
        if (this._data.searchQuery === next) return;
        this._data.searchQuery = next;
        this.render();
    }

    updateTheme(theme) {
        // Re-render to update map styles
        this.render();
    }

    render() {
        if (!this._data) return;

        // Cleanup previous map/observer
        if (this.map) {
            this.map.remove();
            this.map = null;
        }
        if (this.observer) {
            this.observer.disconnect();
            this.observer = null;
        }

        const { date, events, searchQuery = '' } = this._data;
        const searchTokens = tokenizeSearchQuery(searchQuery);
        const hl = (val) => highlightSearchHtml(val, searchTokens);

        // Categorize events
        const locationEvents = events.filter(e => e.type === 'location');
        const placeVisitEvents = events.filter(e => e.type === 'visit' || e.type === 'place_visit');
        const travelEvents = events.filter(e => e.type === 'travel');
        const hasMapData = locationEvents.length > 0 ||
            placeVisitEvents.length > 0 ||
            travelEvents.some(t => (t.start_lat != null && t.start_lng != null) || (t.end_lat != null && t.end_lng != null));
        const activityEvents = events.filter(e => e.type === 'activity');
        const workoutEvents = events.filter(e => e.type === 'workout');
        const ecgEvents = events.filter(e => e.type === 'ecg');
        const weightEvents = events.filter(e => e.type === 'weight');
        const sleepEvents = events.filter(e => e.type === 'sleep');
        const nutritionEvents = events.filter(e => e.type === 'nutrition');
        const musicEvents = events.filter(e => e.type === 'music');
        const diveEvents = events.filter(e => e.type === 'dive');
        const orderEvents = events.filter(e => e.type === 'order');
        const postEvents = mergeNoteTweetDuplicates(events.filter(e => e.type === 'post'));
        const calendarEvents = events.filter(e => e.type === 'calendar');

        // Calculate Stats
        let stats = [];

        // Named Place Visits
        if (placeVisitEvents.length > 0) {
            const orderedVisits = placeVisitEvents.toSorted((a, b) => a.timestamp - b.timestamp);
            const namedLabels = [];
            const seenLabels = new Set();
            for (const v of orderedVisits) {
                const label = (v.name || v.address || formatSemanticPlaceType(v.semantic_type) || '').trim();
                if (label && !seenLabels.has(label.toLowerCase())) {
                    seenLabels.add(label.toLowerCase());
                    namedLabels.push(label);
                }
            }
            if (namedLabels.length > 0) {
                const inlineSummary = namedLabels.length <= 3
                    ? namedLabels.join(' · ')
                    : `${namedLabels.slice(0, 2).join(' · ')} +${namedLabels.length - 2} more`;
                const hasDetails = orderedVisits.some(v => (v.name && v.address) || v.note) || namedLabels.length > 3;
                const autoOpenPlaces = searchTokens.length > 0 && orderedVisits.some(v =>
                    matchesSearchTokens([v.name, v.address, v.semantic_type, v.note], searchTokens)
                ) && hasDetails;

                stats.push({
                    icon: 'place',
                    label: namedLabels.length === 1 ? 'Place' : 'Places',
                    value: inlineSummary,
                    linkId: hasDetails ? `places-toggle-${date}` : undefined,
                    expandHtml: hasDetails ? `<div class="stat-details-collapsible" id="places-toggle-${date}"${autoOpenPlaces ? '' : ' hidden'}>
                        <ul class="nutrition-foods">
                            ${orderedVisits.map(v => {
                                const title = v.name || v.address || formatSemanticPlaceType(v.semantic_type) || 'Place Visit';
                                const addr = v.name && v.address ? ` — ${hl(v.address)}` : '';
                                const noteHtml = v.note ? ` — <span class="timeline-inline-note">${hl(v.note)}</span>` : '';
                                return `<li><strong>${hl(title)}</strong>${addr}${noteHtml}</li>`;
                            }).join('')}
                        </ul>
                    </div>` : undefined
                });
            }
        }

        // Travel & Transit Journeys
        if (travelEvents.length > 0) {
            const orderedTravels = travelEvents.toSorted((a, b) => a.timestamp - b.timestamp);
            let totalTravelMeters = 0;
            const modeLabels = [];
            const seenModes = new Set();

            for (const tr of orderedTravels) {
                if (tr.distance_meters > 0) totalTravelMeters += Number(tr.distance_meters);
                const mode = formatTravelActivityType(tr.activity_type);
                const badge = tr.transit_line ? `${mode} (${tr.transit_line})` : mode;
                const key = badge.toLowerCase();
                if (!seenModes.has(key)) {
                    seenModes.add(key);
                    modeLabels.push(badge);
                }
            }

            const summaryValue = orderedTravels.length === 1 && orderedTravels[0].from_stop && orderedTravels[0].to_stop
                ? `${modeLabels[0]} · ${orderedTravels[0].from_stop} → ${orderedTravels[0].to_stop}`
                : (modeLabels.length <= 3
                    ? modeLabels.join(' · ')
                    : `${modeLabels.slice(0, 2).join(' · ')} +${modeLabels.length - 2} more`);

            const travelSubParts = [];
            if (totalTravelMeters >= 100) {
                const km = totalTravelMeters / 1000;
                travelSubParts.push(`${km >= 100 ? Math.round(km).toLocaleString() : km.toFixed(1)} km`);
            }
            if (orderedTravels.length > 1) {
                travelSubParts.push(`${orderedTravels.length} trips`);
            } else if (orderedTravels[0].end_timestamp && orderedTravels[0].end_timestamp > orderedTravels[0].timestamp) {
                const mins = Math.round((orderedTravels[0].end_timestamp - orderedTravels[0].timestamp) / 60000);
                if (mins > 0) {
                    travelSubParts.push(mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`);
                }
            }

            const autoOpenTravels = searchTokens.length > 0 && orderedTravels.some(tr =>
                matchesSearchTokens([
                    tr.activity_type,
                    formatTravelActivityType(tr.activity_type),
                    tr.transit_line,
                    tr.from_stop,
                    tr.to_stop,
                    tr.note
                ], searchTokens)
            );

            stats.push({
                icon: 'place',
                label: 'Travel',
                value: summaryValue,
                sub: travelSubParts.length > 0 ? travelSubParts.join(' · ') : null,
                linkId: `travels-toggle-${date}`,
                expandHtml: `<div class="stat-details-collapsible" id="travels-toggle-${date}"${autoOpenTravels ? '' : ' hidden'}>
                    <ul class="nutrition-foods">
                        ${orderedTravels.map(tr => {
                            const mode = formatTravelActivityType(tr.activity_type);
                            const title = tr.transit_line ? `${mode} · ${tr.transit_line}` : mode;
                            const stops = [tr.from_stop, tr.to_stop].filter(Boolean).join(' → ');
                            const meta = [];
                            if (tr.timestamp) {
                                meta.push(new Date(tr.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
                            }
                            if (tr.distance_meters >= 100) {
                                const km = tr.distance_meters / 1000;
                                meta.push(`${km >= 100 ? Math.round(km).toLocaleString() : km.toFixed(1)} km`);
                            }
                            if (tr.end_timestamp && tr.end_timestamp > tr.timestamp) {
                                const mins = Math.round((tr.end_timestamp - tr.timestamp) / 60000);
                                if (mins > 0) {
                                    meta.push(mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`);
                                }
                            }
                            const stopsHtml = stops ? ` — ${hl(stops)}` : '';
                            const metaHtml = meta.length > 0 ? ` (${escapeHtml(meta.join(' · '))})` : '';
                            const noteHtml = tr.note ? ` — <span class="timeline-inline-note">${hl(tr.note)}</span>` : '';
                            return `<li><strong>${hl(title)}</strong>${stopsHtml}${metaHtml}${noteHtml}</li>`;
                        }).join('')}
                    </ul>
                </div>`
            });
        }

        // Steps
        let totalSteps = 0;
        let totalDist = 0;
        let totalElevation = 0;
        const stepNotes = [];
        activityEvents.forEach(e => {
            const steps = e.count != null
                ? Number(e.count)
                : parseInt(e.details?.match(/(\d+) steps/)?.[1] || 0, 10);
            totalSteps += steps;

            if (e.distance_meters != null) {
                totalDist += e.distance_meters / 1000;
            } else {
                const distMatch = e.details?.match(/([\d.]+)km/);
                if (distMatch) {
                    totalDist += parseFloat(distMatch[1]);
                }
            }
            if (e.elevation_meters > 0) {
                totalElevation += Number(e.elevation_meters);
            }
            if (e.note) {
                stepNotes.push(e.note);
            }
        });

        if (totalSteps > 0) {
            const stepSubParts = [];
            if (totalDist > 0) stepSubParts.push(`${totalDist.toFixed(1)} km`);
            if (totalElevation >= 5) stepSubParts.push(`+${Math.round(totalElevation)} m`);
            stats.push({
                icon: 'steps',
                label: 'Steps',
                value: totalSteps.toLocaleString(),
                sub: stepSubParts.length > 0 ? stepSubParts.join(' · ') : null,
                note: stepNotes.length > 0 ? stepNotes.join('; ') : null
            });
        }

        // Workouts (any activity that isn't walking). The icon is named after
        // the activity type, lowercased and without spaces ('Multi Sport' ->
        // icons/multisport.svg); types without a file use the generic one.
        const activityIcons = new Set(['running', 'cycling', 'swimming', 'hiking', 'ski', 'multisport']);

        workoutEvents.toSorted((a, b) => a.timestamp - b.timestamp).forEach(e => {
            const durationMinutes = e.end_timestamp
                ? Math.round((e.end_timestamp - e.timestamp) / 60000)
                : null;
            const durationStr = durationMinutes
                ? (durationMinutes >= 60
                    ? `${Math.floor(durationMinutes / 60)}h ${durationMinutes % 60}m`
                    : `${durationMinutes}m`)
                : null;

            const activityIcon = (e.activity_type || '').toLowerCase().replace(/\s/g, '');

            const subParts = [];
            if (e.distance_meters) subParts.push(`${(e.distance_meters / 1000).toFixed(2)} km`);
            if (e.calories_kcal) subParts.push(`${Math.round(e.calories_kcal)} kcal`);
            if (e.hr_average_bpm) subParts.push(`${e.hr_average_bpm} bpm avg`);
            if (e.vo2_max > 0) subParts.push(`VO2 ${e.vo2_max}`);

            stats.push({
                icon: activityIcons.has(activityIcon) ? activityIcon : 'workout',
                label: e.activity_type,
                value: durationStr || new Date(e.timestamp).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }),
                sub: subParts.length > 0 ? subParts.join(' · ') : null,
                note: e.note || null
            });
        });

        // ECG Checkups
        ecgEvents.toSorted((a, b) => a.timestamp - b.timestamp).forEach(e => {
            const subParts = [];
            if (e.heart_rate_bpm > 0) subParts.push(`${e.heart_rate_bpm} bpm`);
            if (e.ecg_qtc_ms > 0) subParts.push(`QTc ${Math.round(e.ecg_qtc_ms)} ms`);
            if (e.ecg_leads) subParts.push(String(e.ecg_leads));
            stats.push({
                icon: 'heart',
                label: 'ECG',
                value: e.ecg_afib_result || 'Recorded',
                sub: subParts.length > 0 ? subParts.join(' · ') : null,
                note: e.note || null
            });
        });

        // Sleep (use max record to avoid double-counting segments)
        let sleepDuration = 0;
        let bestSleep = null;
        sleepEvents.forEach(e => {
            if ((e.duration_hours || 0) > sleepDuration) {
                sleepDuration = e.duration_hours;
                bestSleep = e;
            }
        });

        if (sleepDuration > 0) {
            const formatTime = (ts, tzOffsetMinutes) => {
                if (!ts) return '';
                if (typeof tzOffsetMinutes === 'number' && !Number.isNaN(tzOffsetMinutes)) {
                    const shifted = new Date(ts + tzOffsetMinutes * 60000);
                    return shifted.toLocaleTimeString(undefined, {
                        hour: 'numeric',
                        minute: '2-digit',
                        timeZone: 'UTC'
                    });
                }
                return new Date(ts).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
            };

            const sleepRange = bestSleep.start_timestamp && bestSleep.timestamp
                ? `from ${formatTime(bestSleep.start_timestamp, bestSleep.tz_offset_minutes)} to ${formatTime(bestSleep.timestamp, bestSleep.tz_offset_minutes)}`
                : null;

            stats.push({
                icon: 'sleep',
                label: 'Sleep',
                value: `${sleepDuration.toFixed(1)}h`,
                sub: sleepRange,
                note: bestSleep.note || null,
                linkId: `sleep-toggle-${date}`,
                expandHtml: `<div class="stat-details-collapsible sleep-details-collapsible" id="sleep-toggle-${date}" hidden>
                    ${buildSleepNightBreakdownHtml(bestSleep)}
                </div>`
            });
        }

        // Nutrition (Daily Totals + Per-Meal Food Items)
        if (nutritionEvents.length > 0) {
            const dailyTotals = nutritionEvents.find(e => e.dailyTotals)?.dailyTotals || null;
            const hasMealCalories = nutritionEvents.some(e => e.calories !== null && e.calories !== undefined && e.calories > 0);
            const totalFoodCount = nutritionEvents.reduce((sum, e) => sum + (e.foods ? e.foods.length : 0), 0);

            let totalCals = null;
            let totalFat = 0;
            let totalCarbs = 0;
            let totalProtein = 0;

            if (dailyTotals) {
                totalCals = dailyTotals.calories;
                totalFat = dailyTotals.fat_g || 0;
                totalCarbs = dailyTotals.carbs_g || 0;
                totalProtein = dailyTotals.protein_g || 0;
            } else if (hasMealCalories) {
                totalCals = 0;
                nutritionEvents.forEach(e => {
                    totalCals += e.calories || 0;
                    totalFat += e.fat_g || 0;
                    totalCarbs += e.carbs_g || 0;
                    totalProtein += e.protein_g || 0;
                });
            }

            // Sort meals: Breakfast, Lunch, Snacks, Dinner, Uncategorized
            const mealOrder = { 'Breakfast': 0, 'Lunch': 1, 'Snacks': 2, 'Dinner': 3, 'Uncategorized': 98 };
            const mealsWithContent = nutritionEvents.filter(e => e.meal_group || (e.foods && e.foods.length > 0));
            const sorted = mealsWithContent.toSorted((a, b) =>
                (mealOrder[a.meal_group] ?? 50) - (mealOrder[b.meal_group] ?? 50)
            );

            const formatAmount = (amount) => {
                if (!amount) return '';
                const mulMatch = amount.match(/^([\d.]+)\s*x\s*([\d.]+)\s*(.+)$/);
                if (mulMatch) {
                    const qty = parseFloat(mulMatch[1]) * parseFloat(mulMatch[2]);
                    const unit = mulMatch[3].trim();
                    const rounded = parseFloat(qty.toFixed(1));
                    return rounded === 1 ? unit : `${rounded} ${unit}`;
                }
                const simpleMatch = amount.match(/^([\d.]+)\s+(.+)$/);
                if (simpleMatch) {
                    const qty = parseFloat(simpleMatch[1]);
                    const unit = simpleMatch[2].trim();
                    const rounded = parseFloat(qty.toFixed(1));
                    return rounded === 1 ? unit : `${rounded} ${unit}`;
                }
                return amount;
            };

            const summaryLabel = totalCals !== null
                ? `${Math.round(totalCals)} kcal`
                : `${totalFoodCount} item${totalFoodCount === 1 ? '' : 's'}`;
            const hasMacros = totalCals !== null && (totalFat > 0 || totalCarbs > 0 || totalProtein > 0 || dailyTotals !== null);
            const nutritionNote = (dailyTotals && dailyTotals.note) || nutritionEvents.find(e => e.note)?.note || null;

            const autoOpenNutrition = searchTokens.length > 0 && sorted.some(meal =>
                matchesSearchTokens([meal.meal_group], searchTokens) ||
                (meal.foods && meal.foods.some(f => matchesSearchTokens([f.name, f.amount, f.note], searchTokens)))
            );

            stats.push({
                icon: 'nutrition',
                label: 'Nutrition',
                value: summaryLabel,
                note: sorted.length === 0 && !hasMacros ? nutritionNote : null,
                linkId: (hasMacros || sorted.length > 0) ? `nutrition-toggle-${date}` : undefined,
                expandHtml: (hasMacros || sorted.length > 0) ? `<div class="stat-details-collapsible" id="nutrition-toggle-${date}"${autoOpenNutrition ? '' : ' hidden'}>
                    ${hasMacros ? `<div class="nutrition-macros">Fat: ${Math.round(totalFat)}g · Carbs: ${Math.round(totalCarbs)}g · Protein: ${Math.round(totalProtein)}g</div>` : ''}
                    ${sorted.map(meal => {
                        const mealCalSuffix = meal.calories !== null && meal.calories !== undefined
                            ? ` (${Math.round(meal.calories)} kcal)`
                            : '';
                        return `
                        <div class="nutrition-meal">
                            ${meal.meal_group ? `<strong>${hl(meal.meal_group)}${escapeHtml(mealCalSuffix)}</strong>` : ''}
                            ${meal.foods && meal.foods.length > 0 ? `<ul class="nutrition-foods">${meal.foods.map(f => {
                                const amt = formatAmount(f.amount);
                                const amtText = amt ? ` (${hl(amt)})` : '';
                                return `<li>${hl(f.name)}${amtText}${f.note ? ` — <span class="timeline-inline-note">${hl(f.note)}</span>` : ''}</li>`;
                            }).join('')}</ul>` : ''}
                        </div>`;
                    }).join('')}
                </div>` : undefined
            });
        }

        // Weight (Take the last measurement of the day)
        if (weightEvents.length > 0) {
            const w = weightEvents[0];
            const weightSubs = [];
            if (w.visceral_fat_index !== null && w.visceral_fat_index !== undefined) {
                weightSubs.push(`visceral ${w.visceral_fat_index}`);
            }
            if (w.bmr_kcal > 0) {
                weightSubs.push(`BMR ${Math.round(w.bmr_kcal)} kcal`);
            }
            stats.push({
                icon: 'weight',
                label: 'Weight',
                value: w.details,
                sub: weightSubs.length > 0 ? weightSubs.join(' · ') : null,
                note: w.note || null
            });
        }

        // Music (Spotify tracks play log)
        if (musicEvents.length > 0) {
            const totalDurationMs = musicEvents.reduce((acc, e) => acc + (e.duration_ms || 0), 0);
            const hours = Math.floor(totalDurationMs / 3600000);
            const minutes = Math.floor((totalDurationMs % 3600000) / 60000);
            const timeStr = hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
            const autoOpenMusic = searchTokens.length > 0 && musicEvents.some(t =>
                matchesSearchTokens([t.track_name, t.artist_name, t.note], searchTokens)
            );

            stats.push({
                icon: 'music',
                label: 'Music',
                value: `${musicEvents.length} track${musicEvents.length === 1 ? '' : 's'}`,
                sub: timeStr,
                linkId: `music-toggle-${date}`,
                expandHtml: `<div class="stat-details-collapsible" id="music-toggle-${date}"${autoOpenMusic ? '' : ' hidden'}>
                    <ul class="music-tracks">
                        ${musicEvents.map(t => {
                            const time = new Date(t.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                            return `<li><span class="track-time">${escapeHtml(time)}</span> <strong>${hl(t.track_name)}</strong> <span class="track-artist">by ${hl(t.artist_name)}</span>${t.note ? ` — <span class="timeline-inline-note">${hl(t.note)}</span>` : ''}</li>`;
                        }).join('')}
                    </ul>
                </div>`
            });
        }

        // Scuba Diving Logs
        if (diveEvents.length > 0) {
            const totalDuration = diveEvents.reduce((acc, e) => acc + (e.duration_minutes || 0), 0);
            const maxDepth = diveEvents.reduce((max, e) => Math.max(max, e.max_depth_meters || 0), 0);
            const autoOpenDives = searchTokens.length > 0 && diveEvents.some(d =>
                matchesSearchTokens([d.spot, d.city, d.region, d.country, d.center, d.divers, d.dive_type, d.note], searchTokens)
            );

            stats.push({
                icon: 'dive',
                label: 'Diving',
                value: `${diveEvents.length} dive${diveEvents.length > 1 ? 's' : ''}`,
                sub: `${maxDepth.toFixed(1)}m max depth · ${totalDuration} min`,
                linkId: `dives-toggle-${date}`,
                expandHtml: `<div class="stat-details-collapsible" id="dives-toggle-${date}"${autoOpenDives ? '' : ' hidden'}>
                    <ul class="dive-logs" style="margin: 0; padding-left: 1.25rem; list-style: disc; opacity: 0.8;">
                        ${diveEvents.map(d => {
                            const loc = [d.spot, d.city, d.country].filter(Boolean).join(', ');
                            const tempVal = d.bottom_temp_c ?? d.surface_temp_c ?? '--';
                            return `<li><strong>${hl(loc || 'Unknown site')}</strong> (Depth: ${escapeHtml(d.max_depth_meters)}m, Dur: ${escapeHtml(d.duration_minutes)} min, Temp: ${escapeHtml(tempVal)}°C)${d.note ? ` — <span class="timeline-inline-note">${hl(d.note)}</span>` : ''}</li>`;
                        }).join('')}
                    </ul>
                </div>`
            });
        }

        // Calendar Events
        calendarEvents.toSorted((a, b) => a.timestamp - b.timestamp).forEach(e => {
            const formatTime = (ts) => new Date(ts).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
            const timeStr = e.all_day
                ? 'All day'
                : (e.end_timestamp ? `${formatTime(e.timestamp)} – ${formatTime(e.end_timestamp)}` : formatTime(e.timestamp));

            stats.push({
                icon: 'calendar',
                label: e.title,
                value: timeStr,
                sub: e.location || null,
                note: e.note || null
            });
        });

        // Orders (Amazon & retail/digital purchases)
        if (orderEvents.length > 0) {
            const orderedItems = orderEvents.toSorted((a, b) => a.timestamp - b.timestamp);
            const formatMoney = (cents, curCode) => {
                const cur = (curCode || 'USD').toUpperCase();
                const major = minorUnitsToMajor(Number(cents || 0), cur);
                try {
                    return new Intl.NumberFormat('en-US', { style: 'currency', currency: cur }).format(major);
                } catch {
                    return `${major.toFixed(2)} ${cur}`;
                }
            };
            const shortenTitle = (str, maxLen = 52) => {
                const clean = String(str || 'Order Item').trim().replace(/\s+/g, ' ');
                if (clean.length <= maxLen) return clean;
                return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
            };

            const totalsByCur = new Map();
            const orderIds = new Set();
            const websites = new Set();
            for (let i = 0; i < orderedItems.length; i++) {
                const item = orderedItems[i];
                const cur = (item.currency || 'USD').toUpperCase();
                totalsByCur.set(cur, (totalsByCur.get(cur) || 0) + Number(item.total_amount_cents || 0));
                orderIds.add(item.order_id || `item-${i}`);
                if (item.website) websites.add(item.website);
            }

            const totalLabel = Array.from(totalsByCur.keys())
                .sort((a, b) => (a === 'USD' ? -1 : b === 'USD' ? 1 : a.localeCompare(b)))
                .map(cur => formatMoney(totalsByCur.get(cur), cur))
                .join(' + ');

            let summaryValue;
            if (orderedItems.length === 1) {
                const first = orderedItems[0];
                const qtySuffix = first.quantity > 1 ? ` ×${first.quantity}` : '';
                summaryValue = `${shortenTitle(first.product_name, 54)}${qtySuffix}`;
            } else if (orderedItems.length === 2) {
                summaryValue = `${shortenTitle(orderedItems[0].product_name, 30)} · ${shortenTitle(orderedItems[1].product_name, 30)}`;
            } else {
                summaryValue = `${shortenTitle(orderedItems[0].product_name, 40)} +${orderedItems.length - 1} more`;
            }

            const subParts = [];
            if (websites.size === 1) {
                subParts.push(Array.from(websites)[0]);
            } else if (orderIds.size > 1) {
                subParts.push(`${orderIds.size} orders`);
            }
            if (totalLabel) {
                subParts.push(totalLabel);
            }

            const autoOpenOrders = searchTokens.length > 0 && orderedItems.some(o =>
                matchesSearchTokens([o.product_name, o.order_id, o.asin, o.category, o.website, o.note], searchTokens)
            );

            stats.push({
                icon: 'order',
                label: orderIds.size === 1 ? 'Order' : 'Orders',
                value: summaryValue,
                sub: subParts.length > 0 ? subParts.join(' · ') : null,
                linkId: `orders-toggle-${date}`,
                expandHtml: `<div class="stat-details-collapsible" id="orders-toggle-${date}"${autoOpenOrders ? '' : ' hidden'}>
                    <ul class="nutrition-foods">
                        ${orderedItems.map(o => {
                            const qtyText = o.quantity > 1 ? ` ×${o.quantity}` : '';
                            const itemMoney = formatMoney(o.total_amount_cents, o.currency);
                            const meta = [o.website, o.category, itemMoney].filter(Boolean).join(' · ');
                            const noteHtml = o.note ? ` — <span class="timeline-inline-note">${hl(o.note)}</span>` : '';
                            return `<li><strong>${hl(o.product_name || 'Order Item')}</strong>${escapeHtml(qtyText)} (${hl(meta)})${noteHtml}</li>`;
                        }).join('')}
                    </ul>
                </div>`
            });
        }

        // Social Posts (rendered as dedicated tweet cards below summary stats)
        const fallbackTweetHandle = inferAuthorHandleFromPosts(postEvents);
        const tweetsHtml = postEvents.length > 0 ? `
            <div class="day-tweets-list">
                ${postEvents.map(p => renderTweetCardHtml(p, { searchTokens, fallbackHandle: fallbackTweetHandle })).join('')}
            </div>
        ` : '';

        // Consolidated Daily Notes
        const dailyNotesList = [];
        if (weightEvents.length > 0 && weightEvents[0].note) {
            dailyNotesList.push({ type: 'Weight', note: weightEvents[0].note });
        }
        sleepEvents.forEach(e => { if (e.note) dailyNotesList.push({ type: 'Sleep', note: e.note }); });
        activityEvents.forEach(e => { if (e.note) dailyNotesList.push({ type: 'Activity', note: e.note }); });
        workoutEvents.forEach(e => { if (e.note) dailyNotesList.push({ type: e.activity_type || 'Workout', note: e.note }); });
        ecgEvents.forEach(e => { if (e.note) dailyNotesList.push({ type: 'ECG', note: e.note }); });
        nutritionEvents.forEach(e => {
            e.foods.forEach(f => {
                if (f.note) dailyNotesList.push({ type: `Food (${e.meal_group})`, note: `${f.name}: ${f.note}` });
            });
        });
        musicEvents.forEach(e => { if (e.note) dailyNotesList.push({ type: 'Music', note: `${e.track_name} by ${e.artist_name}: ${e.note}` }); });
        locationEvents.forEach(e => { if (e.note) dailyNotesList.push({ type: 'Location', note: e.note }); });
        placeVisitEvents.forEach(e => {
            if (e.note) {
                const label = e.name || e.address || 'Visit';
                dailyNotesList.push({ type: label, note: e.note });
            }
        });
        travelEvents.forEach(e => {
            if (e.note) {
                const label = e.transit_line
                    ? `${formatTravelActivityType(e.activity_type)} (${e.transit_line})`
                    : formatTravelActivityType(e.activity_type);
                dailyNotesList.push({ type: label, note: e.note });
            }
        });
        calendarEvents.forEach(e => { if (e.note) dailyNotesList.push({ type: 'Calendar', note: `${e.title}: ${e.note}` }); });
        orderEvents.forEach(e => { if (e.note) dailyNotesList.push({ type: 'Order', note: `${e.product_name ? e.product_name + ': ' : ''}${e.note}` }); });
        postEvents.forEach(e => { if (e.note) dailyNotesList.push({ type: 'Post', note: e.note }); });
        diveEvents.forEach(e => {
            if (e.note) {
                const loc = [e.spot, e.city, e.country].filter(Boolean).join(', ');
                dailyNotesList.push({ type: 'Dive', note: `${loc ? loc + ': ' : ''}${e.note}` });
            }
        });

        const dailyNotesHtml = dailyNotesList.length > 0 ? `
            <div class="day-notes-section">
                <div class="day-notes-header">Daily Notes</div>
                <ul class="day-notes-list">
                    ${dailyNotesList.map(n => `
                        <li><span class="day-note-type">${hl(n.type)}:</span> <span class="day-note-content">${hl(n.note)}</span></li>
                    `).join('')}
                </ul>
            </div>
        ` : '';

        this.innerHTML = `
            <div class="day-card">
                <div class="day-header">
                    <span class="day-date">${hl(date)} (${escapeHtml(parseLocalDate(date).toLocaleDateString(undefined, { weekday: 'long' }))})</span>
                </div>

                <div class="day-body">
                ${hasMapData ? `<div class="day-map-container" id="map-${date}"></div>` : ''}

                <div class="day-content">
                     ${stats.length > 0 ? `
                        <div class="day-stats-list">
                            ${stats.map(s => `
                                <div class="stat-item">
                                    <span class="stat-icon icon icon-${escapeHtml(s.icon)}"></span>
                                    ${s.linkId
                                        ? `<a href="#" class="stat-label stat-toggle" data-target="${escapeHtml(s.linkId)}">${hl(s.label)}:</a>`
                                        : `<span class="stat-label">${hl(s.label)}:</span>`
                                    }
                                    <span class="stat-value">${hl(s.value)}</span>
                                    ${s.sub ? `<span class="stat-sub">(${hl(s.sub)})</span>` : ''}
                                    ${s.note ? ` — <span class="timeline-inline-note">${hl(s.note)}</span>` : ''}
                                </div>
                                ${s.expandHtml || ''}
                            `).join('')}
                        </div>
                     ` : ''}
                     ${tweetsHtml}
                     ${stats.length === 0 && postEvents.length === 0 ? '<div class="day-empty">No activity data recorded</div>' : ''}
                     ${dailyNotesHtml}
                </div>
                </div>
            </div>
        `;

        if (hasMapData) {
            // Lazy load map using IntersectionObserver
            this.observer = new IntersectionObserver((entries, observer) => {
                entries.forEach(entry => {
                    if (entry.isIntersecting) {
                        this.initMap(locationEvents, placeVisitEvents, `map-${date}`, travelEvents);
                        observer.unobserve(entry.target);
                        observer.disconnect();
                        this.observer = null;
                    }
                });
            }, { rootMargin: '50px' });

            const mapContainer = this.querySelector(`#map-${date}`);
            if (mapContainer) {
                this.observer.observe(mapContainer);
            }
        }

        // Stat toggles (sleep, nutrition)
        this.querySelectorAll('.stat-toggle').forEach(link => {
            link.addEventListener('click', (e) => {
                e.preventDefault();
                const target = this.querySelector(`#${link.dataset.target}`);
                if (target) target.hidden = !target.hidden;
            });
        });
    }

    initMap(locations, placeVisits, elementId, travels = []) {
        const element = this.querySelector(`#${elementId}`);
        if (!element || this.map) return;

        const parseCoords = (item) => {
            if (typeof item.lat === 'number' && typeof item.lng === 'number' && !isNaN(item.lat) && !isNaN(item.lng)) {
                return [item.lat, item.lng];
            }
            if (item.details) {
                const parts = item.details.split(',').map(s => parseFloat(s.trim()));
                if (!isNaN(parts[0]) && !isNaN(parts[1])) return parts;
            }
            return null;
        };

        let sortedLocations = locations
            .toSorted((a, b) => a.timestamp - b.timestamp)
            .map(l => ({ ...l, coords: parseCoords(l) }))
            .filter(l => l.coords !== null);

        if (sortedLocations.length === 0 && Array.isArray(travels) && travels.length > 0) {
            const fallbackPts = [];
            for (const tr of travels.toSorted((a, b) => a.timestamp - b.timestamp)) {
                if (typeof tr.start_lat === 'number' && typeof tr.start_lng === 'number') {
                    fallbackPts.push({ timestamp: tr.timestamp, coords: [tr.start_lat, tr.start_lng] });
                }
                if (typeof tr.end_lat === 'number' && typeof tr.end_lng === 'number') {
                    fallbackPts.push({ timestamp: tr.end_timestamp || tr.timestamp, coords: [tr.end_lat, tr.end_lng] });
                }
            }
            sortedLocations = fallbackPts;
        }

        const validVisits = placeVisits
            .toSorted((a, b) => a.timestamp - b.timestamp)
            .map(v => ({ ...v, coords: parseCoords(v) }))
            .filter(v => v.coords !== null);

        if (sortedLocations.length === 0 && validVisits.length === 0) return;

        const map = L.map(element, {
            zoomControl: false,
            scrollWheelZoom: false,
            attributionControl: false,
            dragging: false
        });

        createMapTileLayer(L, { withAttribution: false }).addTo(map);

        const textColor = getThemeColor('--text-color');
        const cardBg = getThemeColor('--card-bg');
        const bounds = L.latLngBounds();

        // Break polylines across time gaps larger than 6 hours
        const MAX_SEGMENT_GAP_MS = 6 * 3600 * 1000;
        const segments = [];
        let currentSeg = [];
        let prevTs = null;
        for (const loc of sortedLocations) {
            if (prevTs !== null && loc.timestamp - prevTs > MAX_SEGMENT_GAP_MS && currentSeg.length > 0) {
                segments.push(currentSeg);
                currentSeg = [];
            }
            currentSeg.push(loc.coords);
            bounds.extend(loc.coords);
            prevTs = loc.timestamp;
        }
        if (currentSeg.length > 0) segments.push(currentSeg);

        segments.forEach(seg => {
            if (seg.length >= 2) {
                L.polyline(seg, { color: textColor, weight: 2 }).addTo(map);
            }
        });

        if (sortedLocations.length > 0) {
            L.circleMarker(sortedLocations[0].coords, {
                radius: 4,
                color: getChartColor(ChartColors.Green),
                fillOpacity: 1,
                stroke: true,
                weight: 1,
                fillColor: cardBg
            }).addTo(map);
            L.circleMarker(sortedLocations[sortedLocations.length - 1].coords, {
                radius: 4,
                color: getChartColor(ChartColors.Red),
                fillOpacity: 1,
                stroke: true,
                weight: 1,
                fillColor: cardBg
            }).addTo(map);
        }

        // Render semantic place visit markers
        const visitColor = getThemeColor('--secondary-color');
        validVisits.forEach(v => {
            bounds.extend(v.coords);
            const marker = L.circleMarker(v.coords, {
                radius: 5,
                color: visitColor,
                fillColor: cardBg,
                fillOpacity: 1,
                weight: 2
            }).addTo(map);
            const title = v.name || v.address || formatSemanticPlaceType(v.semantic_type);
            if (title || v.note) {
                const lines = [];
                if (title) lines.push(`<strong>${escapeHtml(title)}</strong>`);
                if (v.note) lines.push(escapeHtml(v.note));
                marker.bindPopup(lines.join('<br>'));
            }
        });

        // Add custom markers with popups for GPS points with notes
        const noteColor = getThemeColor('--note-color');
        const noteBg = getThemeColor('--note-bg');
        sortedLocations.forEach(l => {
            if (l.note) {
                const marker = L.circleMarker(l.coords, {
                    radius: 6,
                    color: noteColor,
                    fillColor: noteBg,
                    fillOpacity: 1,
                    weight: 2
                }).addTo(map);
                marker.bindPopup(`<strong>Note:</strong><br>${escapeHtml(l.note)}`);
            }
        });

        if (bounds.isValid()) {
            map.fitBounds(bounds, { padding: [20, 20], maxZoom: 14 });
        }

        this.map = map;
    }
}

customElements.define('timeline-day', TimelineDay);
