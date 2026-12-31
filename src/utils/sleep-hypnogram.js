import { escapeHtml } from './html.js';

const STAGE_META = {
    0: { key: 'awake', label: 'Awake', level: 4, fillVar: 'var(--sleep-awake)' },
    3: { key: 'rem', label: 'REM', level: 3, fillVar: 'var(--sleep-rem)' },
    1: { key: 'light', label: 'Light', level: 2, fillVar: 'var(--sleep-light)' },
    2: { key: 'deep', label: 'Deep', level: 1, fillVar: 'var(--sleep-deep)' }
};

const LEGEND_ORDER = [0, 3, 1, 2]; // Awake, REM, Light, Deep

function resolveEffectiveOffsetMinutes(epochMs, tzOffsetMinutes) {
    if (typeof tzOffsetMinutes === 'number' && Number.isFinite(tzOffsetMinutes)) {
        return tzOffsetMinutes;
    }
    return -new Date(epochMs).getTimezoneOffset();
}

export function formatWallClockHHMM(epochMs, tzOffsetMinutes) {
    if (!Number.isFinite(epochMs)) return '';
    const offsetMin = resolveEffectiveOffsetMinutes(epochMs, tzOffsetMinutes);
    const d = new Date(epochMs + offsetMin * 60000);
    const hh = String(d.getUTCHours()).padStart(2, '0');
    const mm = String(d.getUTCMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
}

export function formatSleepHeaderDuration(totalSeconds) {
    const safeMin = Math.max(0, Math.round((Number(totalSeconds) || 0) / 60));
    const h = Math.floor(safeMin / 60);
    const m = safeMin % 60;
    return `${h} h ${String(m).padStart(2, '0')}`;
}

export function formatStageShortDuration(seconds) {
    const safeMin = Math.max(0, Math.round((Number(seconds) || 0) / 60));
    if (safeMin === 0) return '0m';
    const h = Math.floor(safeMin / 60);
    const m = safeMin % 60;
    if (h === 0) return `${m}m`;
    return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

export function extractSleepStages(extraJson) {
    if (!extraJson) return null;
    let parsed = extraJson;
    if (typeof extraJson === 'string') {
        if (!extraJson.includes('"stages"')) return null;
        try {
            parsed = JSON.parse(extraJson);
        } catch {
            return null;
        }
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.stages) || parsed.stages.length === 0) {
        return null;
    }
    const valid = [];
    for (const seg of parsed.stages) {
        if (!Array.isArray(seg) || seg.length < 3) continue;
        const off = Number(seg[0]);
        const dur = Number(seg[1]);
        const st = Number(seg[2]);
        if (Number.isFinite(off) && Number.isFinite(dur) && dur > 0 && STAGE_META[st]) {
            valid.push([off, dur, st]);
        }
    }
    return valid.length > 0 ? valid : null;
}

/**
 * Renders the sleep night breakdown panel (full time-resolved hypnogram SVG when
 * minute-level `stages` are present on `sleep.extra_json`, or a clean proportional
 * stage summary bar + legend otherwise).
 */
export function buildSleepNightBreakdownHtml(sleep) {
    if (!sleep) return '';

    const awakeSec = Math.max(0, Number(sleep.awake_seconds) || 0);
    const remSec = Math.max(0, Number(sleep.rem_seconds) || 0);
    const lightSec = Math.max(0, Number(sleep.light_seconds) || 0);
    const deepSec = Math.max(0, Number(sleep.deep_seconds) || 0);
    const stageSleepSec = lightSec + deepSec + remSec;
    const totalSleepSec = stageSleepSec > 0
        ? stageSleepSec
        : Math.max(0, Math.round((Number(sleep.duration_hours) || 0) * 3600));

    const endTs = Number(sleep.timestamp);
    const startTs = Number.isFinite(Number(sleep.start_timestamp)) && Number(sleep.start_timestamp) > 0
        ? Number(sleep.start_timestamp)
        : (Number.isFinite(endTs) ? endTs - (totalSleepSec + awakeSec) * 1000 : NaN);

    const tzOff = sleep.tz_offset_minutes;
    const startClock = Number.isFinite(startTs) ? formatWallClockHHMM(startTs, tzOff) : '';
    const endClock = Number.isFinite(endTs) ? formatWallClockHHMM(endTs, tzOff) : '';
    const centerDuration = formatSleepHeaderDuration(totalSleepSec);

    const totalsByState = {
        0: awakeSec,
        3: remSec,
        1: lightSec,
        2: deepSec
    };

    const stages = extractSleepStages(sleep.extra_json);
    const legendHtml = `
        <div class="sleep-hypnogram-legend">
            ${LEGEND_ORDER.map(st => {
                const meta = STAGE_META[st];
                const durStr = formatStageShortDuration(totalsByState[st]);
                return `<span class="sleep-legend-item">
                    <span class="sleep-legend-swatch is-${meta.key}" aria-hidden="true"></span>
                    <span class="sleep-legend-label">${escapeHtml(meta.label)}</span>
                    <span class="sleep-legend-dur">${escapeHtml(durStr)}</span>
                </span>`;
            }).join('')}
        </div>
    `;

    if (stages && Number.isFinite(startTs) && Number.isFinite(endTs) && endTs > startTs) {
        const W = 600;
        const H = 170;
        const yTop = 28;
        const yBase = 143;
        const stepH = 23; // 5 levels * 23 = 115px (yTop=28 .. yBase=143)

        const rawSpanSec = Math.max(60, Math.round((endTs - startTs) / 1000));
        const maxStageEnd = stages.reduce((m, s) => Math.max(m, s[0] + s[1]), 0);
        const spanSec = Math.max(rawSpanSec, maxStageEnd);

        const padSec = Math.max(1800, Math.round(spanSec * 0.055));
        const domainStartSec = -padSec;
        const domainEndSec = spanSec + padSec;
        const domainSpanSec = domainEndSec - domainStartSec;

        const xOfSec = (sec) => ((sec - domainStartSec) / domainSpanSec) * W;
        const fmtX = (n) => (Math.round(n * 100) / 100).toFixed(2);

        const xStart = xOfSec(0);
        const xEnd = xOfSec(spanSec);

        // Horizontal reference lines (baseline + 5 grid levels, matching Withings hypnogram)
        const hLines = [];
        for (let lvl = 0; lvl <= 5; lvl++) {
            const y = yBase - lvl * stepH;
            hLines.push(
                `<line x1="0" y1="${y}" x2="${W}" y2="${y}" class="sleep-grid-hline" />`
            );
        }

        // Hourly vertical gridlines & 24-hour clock labels in recorded local wall-clock time
        const effOffMin = resolveEffectiveOffsetMinutes(endTs, tzOff);
        const wallStartMs = startTs + effOffMin * 60000;
        const wallDomainStartMs = wallStartMs + domainStartSec * 1000;
        const wallDomainEndMs = wallStartMs + domainEndSec * 1000;

        const hourStep = spanSec > 14 * 3600 ? 2 : 1;
        const stepMs = hourStep * 3600000;
        const firstHourWallMs = Math.ceil(wallDomainStartMs / 3600000) * 3600000;

        const vHourLines = [];
        const hourLabels = [];
        let hourIdx = 0;
        for (let wMs = firstHourWallMs; wMs <= wallDomainEndMs; wMs += 3600000, hourIdx++) {
            const relSec = (wMs - wallStartMs) / 1000;
            const x = xOfSec(relSec);
            if (x >= 0 && x <= W) {
                vHourLines.push(
                    `<line x1="${fmtX(x)}" y1="${yTop}" x2="${fmtX(x)}" y2="${yBase}" class="sleep-grid-vline" />`
                );
            }
            if (hourStep === 1 || (new Date(wMs).getUTCHours() % stepMs === 0) || (hourIdx % hourStep === 0)) {
                const hh = String(new Date(wMs).getUTCHours()).padStart(2, '0');
                const labelX = x + 4;
                if (labelX >= 1 && labelX <= W - 16) {
                    hourLabels.push(
                        `<text x="${fmtX(labelX)}" y="161" class="sleep-axis-hour">${hh}</text>`
                    );
                }
            }
        }

        // Vertical stage bars rising from yBase to stage height
        const rects = [];
        for (let i = 0; i < stages.length; i++) {
            const [off, dur, st] = stages[i];
            const meta = STAGE_META[st];
            const barH = meta.level * stepH;
            const y = yBase - barH;
            const x1 = xOfSec(off);
            const x2 = xOfSec(off + dur);
            const next = i + 1 < stages.length ? stages[i + 1] : null;
            const touchesNext = Boolean(next && Math.abs(next[0] - (off + dur)) <= 5);
            const w = Math.max(0.75, (x2 - x1) + (touchesNext ? 0.35 : 0));

            const segStartClock = formatWallClockHHMM(startTs + off * 1000, tzOff);
            const segEndClock = formatWallClockHHMM(startTs + (off + dur) * 1000, tzOff);
            const tip = `${segStartClock} – ${segEndClock} · ${meta.label} (${formatStageShortDuration(dur)})`;

            rects.push(
                `<rect x="${fmtX(x1)}" y="${y}" width="${fmtX(w)}" height="${barH}" fill="${meta.fillVar}"><title>${escapeHtml(tip)}</title></rect>`
            );
        }

        const ariaDesc = `Sleep stages from ${startClock} to ${endClock} (${centerDuration})`;

        return `
            <div class="sleep-hypnogram-card">
                <svg class="sleep-hypnogram-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeHtml(ariaDesc)}">
                    ${hLines.join('')}
                    ${vHourLines.join('')}
                    ${rects.join('')}
                    <line x1="${fmtX(xStart)}" y1="20" x2="${fmtX(xStart)}" y2="150" class="sleep-bound-line" />
                    <line x1="${fmtX(xEnd)}" y1="20" x2="${fmtX(xEnd)}" y2="150" class="sleep-bound-line" />
                    <text x="${fmtX(Math.max(22, xStart))}" y="14" text-anchor="middle" class="sleep-bound-time">${escapeHtml(startClock)}</text>
                    <text x="${W / 2}" y="14" text-anchor="middle" class="sleep-total-label">${escapeHtml(centerDuration)}</text>
                    <text x="${fmtX(Math.min(W - 22, xEnd))}" y="14" text-anchor="middle" class="sleep-bound-time">${escapeHtml(endClock)}</text>
                    ${hourLabels.join('')}
                </svg>
                ${legendHtml}
            </div>
        `;
    }

    // Fallback when minute-by-minute stages are absent (summary totals only)
    const sumAll = awakeSec + remSec + lightSec + deepSec;
    const summarySegmentsHtml = sumAll > 0
        ? `<div class="sleep-summary-bar" role="img" aria-label="Sleep stage proportions">
            ${LEGEND_ORDER.filter(st => totalsByState[st] > 0).map(st => {
                const meta = STAGE_META[st];
                const pct = ((totalsByState[st] / sumAll) * 100).toFixed(2);
                const tip = `${meta.label}: ${formatStageShortDuration(totalsByState[st])}`;
                return `<span class="sleep-summary-seg is-${meta.key}" style="width:${pct}%" title="${escapeHtml(tip)}"></span>`;
            }).join('')}
        </div>`
        : '';

    const headerRowHtml = (startClock && endClock)
        ? `<div class="sleep-summary-header">
            <span>${escapeHtml(startClock)}</span>
            <strong>${escapeHtml(centerDuration)}</strong>
            <span>${escapeHtml(endClock)}</span>
        </div>`
        : '';

    return `
        <div class="sleep-hypnogram-card is-summary-only">
            ${headerRowHtml}
            ${summarySegmentsHtml}
            ${legendHtml}
        </div>
    `;
}
