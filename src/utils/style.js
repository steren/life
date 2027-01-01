export function getThemeColor(variableName, computedStyle = null) {
    const doc = globalThis.document;
    const target = doc?.body || doc?.documentElement;
    const style = computedStyle || (target && typeof globalThis.getComputedStyle === 'function'
        ? globalThis.getComputedStyle(target)
        : null);
    return style ? style.getPropertyValue(variableName).trim() : '';
}

export const ChartColors = {
    Primary: '--primary-color',
    Secondary: '--secondary-color',
    Accent: '--accent-color',
    Red: '--chart-red',
    Green: '--chart-green',
    Blue: '--chart-blue',
    Cyan: '--chart-cyan',
    Magenta: '--chart-magenta',
    Yellow: '--chart-yellow',
    Orange: '--chart-orange',
    PrimaryText: '--primary-text'
};

export function getChartColor(colorKey) {
    const varName = ChartColors[colorKey] || colorKey;
    return getThemeColor(varName);
}
