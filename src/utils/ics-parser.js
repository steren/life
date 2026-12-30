import { resolveZonedDateTime } from './timezone.js';

/**
 * Minimal iCalendar (RFC 5545) parser supporting VEVENTs, IANA TZID resolution,
 * RECURRENCE-ID overrides, and multi-line / comma-separated EXDATE lists.
 */
export class ICSParser {
    static parse(content) {
        const lines = this.unfoldLines(content);
        const events = [];
        let current = null;
        let inVTimezone = false;
        let calendarTzid = null;

        for (const line of lines) {
            if (line === 'BEGIN:VTIMEZONE') {
                inVTimezone = true;
                continue;
            }
            if (line === 'END:VTIMEZONE') {
                inVTimezone = false;
                continue;
            }
            if (line === 'BEGIN:VEVENT') {
                current = {};
                continue;
            }
            if (line === 'END:VEVENT') {
                if (current) {
                    if (calendarTzid) {
                        Object.defineProperty(current, '_calendarTzid', {
                            value: calendarTzid,
                            enumerable: false,
                            configurable: true
                        });
                    }
                    events.push(current);
                }
                current = null;
                continue;
            }
            if (!current) {
                const headerProp = this.parseProperty(line);
                if (headerProp) {
                    if (headerProp.name === 'X-WR-TIMEZONE' && headerProp.value) {
                        calendarTzid = headerProp.value.trim();
                    } else if (inVTimezone && headerProp.name === 'TZID' && headerProp.value && !calendarTzid) {
                        calendarTzid = headerProp.value.trim();
                    }
                }
                continue;
            }

            const prop = this.parseProperty(line);
            if (!prop) continue;

            // Accumulate all EXDATE lines so recurring series preserve every exception date
            if (prop.name === 'EXDATE') {
                if (!current.EXDATE_LIST) current.EXDATE_LIST = [];
                current.EXDATE_LIST.push({ value: prop.value, params: prop.params });
            }

            if (!(prop.name in current)) {
                current[prop.name] = { value: prop.value, params: prop.params };
            }
        }

        return events;
    }

    /**
     * Joins folded lines: a line starting with a space or tab continues the
     * previous one (RFC 5545 section 3.1).
     */
    static unfoldLines(content) {
        const rawLines = content.split(/\r\n|\n|\r/);
        const lines = [];
        for (const raw of rawLines) {
            if ((raw.startsWith(' ') || raw.startsWith('\t')) && lines.length > 0) {
                lines[lines.length - 1] += raw.slice(1);
            } else if (raw.length > 0) {
                lines.push(raw);
            }
        }
        return lines;
    }

    /**
     * Parses 'NAME;PARAM=VALUE:value' into { name, params, value }.
     */
    static parseProperty(line) {
        let colonIndex = -1;
        let inQuotes = false;
        for (let i = 0; i < line.length; i++) {
            const c = line[i];
            if (c === '"') inQuotes = !inQuotes;
            else if (c === ':' && !inQuotes) { colonIndex = i; break; }
        }
        if (colonIndex === -1) return null;

        const nameAndParams = line.slice(0, colonIndex).split(';');
        const name = nameAndParams[0].toUpperCase();
        if (!name) return null;

        const params = {};
        for (const paramStr of nameAndParams.slice(1)) {
            const eq = paramStr.indexOf('=');
            if (eq === -1) continue;
            params[paramStr.slice(0, eq).toUpperCase()] = paramStr.slice(eq + 1).replace(/^"|"$/g, '');
        }

        return { name, params, value: this.unescapeText(line.slice(colonIndex + 1)) };
    }

    /**
     * Unescapes TEXT values: \\n -> newline, \\, \\; \\\\ -> literal char.
     */
    static unescapeText(value) {
        return value.replace(/\\(n|N|,|;|\\)/g, (m, c) => (c === 'n' || c === 'N') ? '\n' : c);
    }

    /**
     * Converts an iCalendar DATE or DATE-TIME value to a Unix timestamp (ms):
     * - DATE (YYYYMMDD): local midnight, flagged as all-day.
     * - DATE-TIME ending in 'Z': exact UTC.
     * - DATE-TIME with params.TZID: resolved against that IANA timezone via Intl.
     * - Floating DATE-TIME (no 'Z' and no TZID): interpreted in local time.
     * @returns {{timestamp: number, allDay: boolean}|null}
     */
    static parseDate(value, params = {}) {
        if (!value) return null;

        const dateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
        if (dateOnly || params.VALUE === 'DATE') {
            const m = dateOnly || /^(\d{4})(\d{2})(\d{2})/.exec(value);
            if (!m) return null;
            const ts = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
            return Number.isNaN(ts) ? null : { timestamp: ts, allDay: true };
        }

        const dateTime = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(value);
        if (!dateTime) return null;

        const [, y, mo, d, h, mi, s, z] = dateTime;
        let ts;
        if (z === 'Z') {
            ts = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
        } else if (params.TZID) {
            ts = resolveZonedDateTime({
                year: Number(y),
                month: Number(mo),
                day: Number(d),
                hour: Number(h),
                minute: Number(mi),
                second: Number(s),
                tzid: params.TZID
            }).timestamp;
        } else {
            ts = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)).getTime();
        }

        return Number.isNaN(ts) ? null : { timestamp: ts, allDay: false };
    }

    /**
     * Parses an RFC 5545 DURATION value (e.g. 'PT1H30M', 'P2D', 'P1W') into milliseconds.
     * @param {string} value
     * @returns {number|null}
     */
    static parseDurationMs(value) {
        if (!value || typeof value !== 'string') return null;
        const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(value.trim());
        if (!m) return null;
        const [, signChar, weeks, days, hours, minutes, seconds] = m;
        if (!weeks && !days && !hours && !minutes && !seconds) return null;
        const sign = signChar === '-' ? -1 : 1;
        const totalSeconds =
            (Number(weeks || 0) * 7 * 86400) +
            (Number(days || 0) * 86400) +
            (Number(hours || 0) * 3600) +
            (Number(minutes || 0) * 60) +
            Number(seconds || 0);
        return sign * totalSeconds * 1000;
    }
}
