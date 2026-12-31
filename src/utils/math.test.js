import { describe, it } from 'node:test';
import assert from 'node:assert';
import { calculateMovingAverage } from './math.js';

describe('calculateMovingAverage', () => {
    it('averages observed values across short unlogged gaps without treating nulls as zero', () => {
        // 2100 logged, two unlogged days (null), then 2300 logged
        const series = [null, null, 2100, null, null, 2300, null, null];
        const avg = calculateMovingAverage(series, 7);

        // Leading nulls before first observation stay null (no ramp from 0)
        assert.strictEqual(avg[0], null);
        assert.strictEqual(avg[1], null);

        // First logged day starts at 2100 (not 2100 / 3 = 700)
        assert.strictEqual(avg[2], 2100);

        // Bridged 2-day gap (< 7) stays at 2100 rather than dropping toward 0 or turning null
        assert.strictEqual(avg[3], 2100);
        assert.strictEqual(avg[4], 2100);

        // Second logged day averages the two real observations: (2100 + 2300) / 2 = 2200
        assert.strictEqual(avg[5], 2200);

        // Trailing nulls after last observation stay null (no overhang past end of dataset)
        assert.strictEqual(avg[6], null);
        assert.strictEqual(avg[7], null);
    });

    it('breaks cleanly across long unlogged gaps wider than windowSize', () => {
        // 100 on day 0, 10 consecutive unlogged days (> windowSize 7), then 200 on day 11
        const series = [100, null, null, null, null, null, null, null, null, null, null, 200];
        const avg = calculateMovingAverage(series, 7);

        assert.strictEqual(avg[0], 100);
        for (let i = 1; i <= 10; i++) {
            assert.strictEqual(avg[i], null, `index ${i} inside 10-day gap must be null`);
        }
        assert.strictEqual(avg[11], 200);
    });

    it('preserves genuine explicit zeros when 0 was actually recorded', () => {
        const series = [10, 0, 20];
        const avg = calculateMovingAverage(series, 7);
        assert.deepStrictEqual(avg, [10, 5, 10]);
    });
});
