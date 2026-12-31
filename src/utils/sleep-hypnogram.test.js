import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import { dbService } from '../db.js';
import { DataImporter } from '../services/data-importer.js';
import { WithingsImporter } from '../importers/health/withings.js';
import { CSVParser } from './csv-parser.js';
import { isSupportedArchiveEntry, compareArchiveEntryOrder } from './archive-filter.js';
import {
    buildSleepNightBreakdownHtml,
    extractSleepStages,
    formatWallClockHHMM
} from './sleep-hypnogram.js';

after(() => {
    dbService.close();
});

describe('Sleep hypnogram import & Timeline night breakdown', () => {
    it('allows Withings raw_bed_sleep-state.csv and raw_tracker_sleep-state.csv while blocking other raw_* streams and orders sleep.csv first', () => {
        assert.strictEqual(isSupportedArchiveEntry('raw_bed_sleep-state.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('raw_tracker_sleep-state.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('raw_bed_snoring.csv'), false);
        assert.strictEqual(isSupportedArchiveEntry('raw_bed_hr.csv'), false);
        assert.strictEqual(isSupportedArchiveEntry('raw_tracker_hr.csv'), false);

        const entries = ['raw_bed_sleep-state.csv', 'raw_tracker_sleep-state.csv', 'sleep.csv'];
        entries.sort(compareArchiveEntryOrder);
        assert.strictEqual(entries[0], 'sleep.csv');

        // Rejects raw_bed_snoring.csv even if passed directly to WithingsImporter
        const snoringRows = CSVParser.parse('start,duration,value\n2025-05-01T00:00:00Z,"[60,60]","[0,0]"');
        assert.strictEqual(WithingsImporter.detect(snoringRows, { filename: 'raw_bed_snoring.csv' }), false);
    });

    it('attaches coalesced hypnogram stages to sleep rows, picks the matching device stream, and preserves stages across sleep.csv re-imports', async () => {
        await dbService.connectBytes(null);

        const sleepCsv = [
            'from,to,"light (s)","deep (s)","rem (s)","awake (s)","wake up","Duration to sleep (s)","Duration to wake up (s)","Snoring (s)","Snoring episodes","Average heart rate","Heart rate (min)","Heart rate (max)",Notes',
            '2025-03-10T22:51:00-08:00,2025-03-11T08:02:00-08:00,14760,9000,8820,480,1,240,240,0,0,59,49,82,Great recovery night'
        ].join('\n');

        const resSleep = await DataImporter.import('sleep.csv', sleepCsv);
        assert.strictEqual(resSleep.success, 1);

        // Total span = 33060s = 480 (awake:0) + 14760 (light:1) + 9000 (deep:2) + 8820 (rem:3)
        // Simulate duplicated rows in raw_bed_sleep-state.csv as Withings exports them
        const bedStateCsv = [
            'start,duration,value',
            '2025-03-10T22:51:00-08:00,"[240,3600,4500,5400]","[0,1,2,3]"',
            '2025-03-10T22:51:00-08:00,"[240,3600,4500,5400]","[0,1,2,3]"',
            '2025-03-11T02:39:00-08:00,"[3600,4500,240,3420,7560]","[1,2,0,3,1]"'
        ].join('\n');

        const resBed = await DataImporter.import('raw_bed_sleep-state.csv', bedStateCsv);
        assert.strictEqual(resBed.success, 1);
        assert.strictEqual(resBed.errors, 0);

        // Secondary watch stream with mismatched totals should NOT overwrite exact bed stream
        const mismatchedTrackerCsv = [
            'start,duration,value',
            '2025-03-10T23:30:00-08:00,"[10000,10000]","[1,1]"'
        ].join('\n');
        await DataImporter.import('raw_tracker_sleep-state.csv', mismatchedTrackerCsv);

        // Re-importing sleep.csv must preserve attached `stages`
        await DataImporter.import('sleep.csv', sleepCsv);

        const stored = dbService.query('SELECT * FROM sleep');
        assert.strictEqual(stored.length, 1);
        const stages = extractSleepStages(stored[0].extra_json);
        assert.ok(stages && stages.length === 9, `Expected 9 stage runs, got ${stages?.length}`);
        assert.deepStrictEqual(stages[0], [0, 240, 0]);
        assert.deepStrictEqual(stages[1], [240, 3600, 1]);
        assert.deepStrictEqual(stages[2], [3840, 4500, 2]);

        // Verify SVG rendering in local recorded timezone (-480 min = UTC-8: 22:51 -> 08:02, 9 h 03)
        assert.strictEqual(formatWallClockHHMM(stored[0].start_timestamp, stored[0].tz_offset_minutes), '22:51');
        assert.strictEqual(formatWallClockHHMM(stored[0].timestamp, stored[0].tz_offset_minutes), '08:02');

        const html = buildSleepNightBreakdownHtml(stored[0]);
        assert.ok(html.includes('<svg class="sleep-hypnogram-svg"'));
        assert.ok(html.includes('>22:51<'));
        assert.ok(html.includes('>9 h 03<'));
        assert.ok(html.includes('>08:02<'));
        assert.ok(html.includes('>23<'));
        assert.ok(html.includes('>00<'));
        assert.ok(html.includes('>07<'));
        assert.ok(html.includes('var(--sleep-awake)'));
        assert.ok(html.includes('var(--sleep-rem)'));
        assert.ok(html.includes('var(--sleep-light)'));
        assert.ok(html.includes('var(--sleep-deep)'));

        // Verify graceful fallback when stages are absent
        const fallbackHtml = buildSleepNightBreakdownHtml({ ...stored[0], extra_json: null });
        assert.ok(fallbackHtml.includes('sleep-summary-bar'));
        assert.ok(fallbackHtml.includes('Awake'));
        assert.ok(fallbackHtml.includes('Deep'));
    });
});
