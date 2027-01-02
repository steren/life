export function resolveLightDarkColor(rawValue, isDark = false) {
    const trimmed = typeof rawValue === 'string' ? rawValue.trim() : '';
    if (!trimmed.toLowerCase().startsWith('light-dark(') || !trimmed.endsWith(')')) {
        return trimmed;
    }
    const inner = trimmed.slice('light-dark('.length, -1);
    let depth = 0;
    let splitIdx = -1;
    for (let i = 0; i < inner.length; i++) {
        const ch = inner[i];
        if (ch === '(') depth++;
        else if (ch === ')') depth--;
        else if (ch === ',' && depth === 0) {
            splitIdx = i;
            break;
        }
    }
    if (splitIdx === -1) return trimmed;
    const lightVal = inner.slice(0, splitIdx).trim();
    const darkVal = inner.slice(splitIdx + 1).trim();
    return isDark ? darkVal : lightVal;
}

export function getThemeColor(variableName, computedStyle = null) {
    const doc = globalThis.document;
    const target = doc?.body || doc?.documentElement;
    const style = computedStyle || (target && typeof globalThis.getComputedStyle === 'function'
        ? globalThis.getComputedStyle(target)
        : null);
    const raw = style ? style.getPropertyValue(variableName).trim() : '';
    if (!raw) return '';
    const isDark = Boolean(globalThis.matchMedia?.('(prefers-color-scheme: dark)')?.matches);
    return resolveLightDarkColor(raw, isDark);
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
