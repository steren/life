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
    it('allows supported Withings physiology raw streams while blocking redundant Group 4 raw streams and orders primary CSVs first', () => {
        assert.strictEqual(isSupportedArchiveEntry('raw_bed_sleep-state.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('raw_tracker_sleep-state.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('raw_bed_snoring.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('raw_bed_hr.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('raw_bed_respiratory-rate.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('raw_bed_Apnea Hypopnea Index.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('raw_heart_rate_variability_HR RMS SD.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('raw_hr_hr.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('raw_spo2_auto_spo2.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('raw_core_body_temperature_Core body temperature.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('signal.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('other.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('pwv.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('manual_spo2.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('aggregates_elevation.csv'), true);
        assert.strictEqual(isSupportedArchiveEntry('aggregates_calories_passive.csv'), true);

        // Group 4 redundant / internal calibration / PII files stay ignored
        assert.strictEqual(isSupportedArchiveEntry('raw_tracker_steps.csv'), false);
        assert.strictEqual(isSupportedArchiveEntry('raw_tracker_distance.csv'), false);
        assert.strictEqual(isSupportedArchiveEntry('raw_location_latitude.csv'), false);
        assert.strictEqual(isSupportedArchiveEntry('raw_bed_Pressure.csv'), false);
        assert.strictEqual(isSupportedArchiveEntry('aggregates_manual_spo2.csv'), false);
        assert.strictEqual(isSupportedArchiveEntry('account.csv'), false);

        const entries = ['other.csv', 'raw_bed_sleep-state.csv', 'raw_tracker_sleep-state.csv', 'sleep.csv'];
        entries.sort(compareArchiveEntryOrder);
        assert.strictEqual(entries[0], 'sleep.csv');

        // Rejects unsupported Group 4 raw_tracker_steps.csv even if passed directly to WithingsImporter
        const trackerStepRows = CSVParser.parse('start,duration,value\n2025-05-01T00:00:00Z,"[60,60]","[12,18]"');
        assert.strictEqual(WithingsImporter.detect(trackerStepRows, { filename: 'raw_tracker_steps.csv' }), false);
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

        // Attach overnight HR curve, snoring intervals, respiratory rate, and AHI
        await DataImporter.import('raw_bed_hr.csv', [
            'start,duration,value',
            '2025-03-10T23:00:00-08:00,"[1800,1800,1800]","[62,55,58]"'
        ].join('\n'));
        await DataImporter.import('raw_bed_snoring.csv', [
            'start,duration,value',
            '2025-03-11T01:00:00-08:00,"[180,120]","[1,1]"'
        ].join('\n'));
        await DataImporter.import('raw_bed_respiratory-rate.csv', [
            'start,duration,value',
            '2025-03-10T23:00:00-08:00,"[600,600,600]","[14,15,13]"'
        ].join('\n'));
        await DataImporter.import('raw_bed_Apnea Hypopnea Index.csv', [
            'start,duration,value',
            '2025-03-10T23:00:00-08:00,"[600,1200,1200]","[-3,2,4]"'
        ].join('\n'));

        // Re-importing sleep.csv must preserve attached `sleep_stages`, `hr_series`, and `snoring_runs`
        await DataImporter.import('sleep.csv', sleepCsv);

        const stored = dbService.query('SELECT * FROM sleep');
        assert.strictEqual(stored.length, 1);
        assert.strictEqual(stored[0].respiratory_rate_bpm, 14);
        assert.strictEqual(stored[0].apnea_hypopnea_index, 3);
        assert.strictEqual('extra_json' in stored[0], false);
        const stages = extractSleepStages(stored[0].sleep_stages);
        assert.ok(stages && stages.length === 9, `Expected 9 stage runs, got ${stages?.length}`);
        assert.deepStrictEqual(stages[0], [0, 240, 0]);
        assert.deepStrictEqual(stages[1], [240, 3600, 1]);
        assert.deepStrictEqual(stages[2], [3840, 4500, 2]);

        // Verify SVG rendering in local recorded timezone (-480 min = UTC-8: 22:51 -> 08:02, 9 h 03)
        assert.strictEqual(formatWallClockHHMM(stored[0].start_timestamp, stored[0].tz_offset_minutes), '22:51');
        assert.strictEqual(formatWallClockHHMM(stored[0].timestamp, stored[0].tz_offset_minutes), '08:02');

        const html = buildSleepNightBreakdownHtml(stored[0]);
        assert.ok(html.includes('<svg class="sleep-hypnogram-svg"'));
        assert.ok(html.includes('sleep-hr-curve'));
        assert.ok(html.includes('sleep-snoring-tick'));
        assert.ok(html.includes('sleep-physiology-strip'));
        assert.ok(html.includes('14.0 br/min'));
        assert.ok(html.includes('3.0 /h'));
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
        const fallbackHtml = buildSleepNightBreakdownHtml({ ...stored[0], sleep_stages: null });
        assert.ok(fallbackHtml.includes('sleep-summary-bar'));
        assert.ok(fallbackHtml.includes('Awake'));
        assert.ok(fallbackHtml.includes('Deep'));
    });
});
