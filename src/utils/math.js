
/**
 * Calculates a trailing moving average over `windowSize` buckets, averaging only
 * observed (non-null / non-NaN) values in the window rather than treating missing
 * days as zero or invalidating 7 days of averages after a single unlogged day.
 *
 * Emits `null` before the first observation, after the last observation, and across
 * gaps wider than `windowSize` buckets so charts break cleanly across long unlogged
 * periods instead of extrapolating flat tails.
 *
 * @param {Array<number|null|undefined>} data - The bucketed input series.
 * @param {number} windowSize - The trailing window length in buckets.
 * @returns {Array<number|null>} The moving average series.
 */
export function calculateMovingAverage(data, windowSize) {
    if (!Array.isArray(data) || data.length === 0 || windowSize <= 0) {
        return [];
    }

    const isValid = (v) => v !== null && v !== undefined && !Number.isNaN(Number(v));

    const nextValidIdx = new Int32Array(data.length);
    let next = -1;
    for (let i = data.length - 1; i >= 0; i--) {
        if (isValid(data[i])) next = i;
        nextValidIdx[i] = next;
    }

    const avgData = new Array(data.length);
    let lastValid = -1;

    for (let i = 0; i < data.length; i++) {
        const currentValid = isValid(data[i]);
        if (currentValid) lastValid = i;

        if (!currentValid) {
            const upcoming = nextValidIdx[i];
            if (lastValid === -1 || upcoming === -1 || (upcoming - lastValid) > windowSize) {
                avgData[i] = null;
                continue;
            }
        }

        let sum = 0;
        let count = 0;
        const start = Math.max(0, i - windowSize + 1);
        for (let idx = start; idx <= i; idx++) {
            if (isValid(data[idx])) {
                sum += Number(data[idx]);
                count++;
            }
        }

        avgData[i] = count > 0 ? sum / count : null;
    }

    return avgData;
}
