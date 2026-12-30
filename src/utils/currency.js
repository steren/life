const currencyDecimalsCache = new Map();

/**
 * Returns the ISO 4217 minor-unit decimal places for a currency code
 * (e.g. 2 for USD/EUR, 0 for JPY/KRW, 3 for KWD/BHD) using `Intl.NumberFormat`.
 */
export function getCurrencyDecimals(currency = 'USD') {
    const code = (currency || 'USD').toString().trim().toUpperCase() || 'USD';
    if (currencyDecimalsCache.has(code)) {
        return currencyDecimalsCache.get(code);
    }
    let decimals = 2;
    try {
        const opts = new Intl.NumberFormat('en-US', { style: 'currency', currency: code }).resolvedOptions();
        if (typeof opts.maximumFractionDigits === 'number') {
            decimals = opts.maximumFractionDigits;
        }
    } catch {
        decimals = 2;
    }
    currencyDecimalsCache.set(code, decimals);
    return decimals;
}

export function getMinorUnitFactor(currency = 'USD') {
    return 10 ** getCurrencyDecimals(currency);
}

export function minorUnitsToMajor(minorUnits, currency = 'USD') {
    return Number(minorUnits || 0) / getMinorUnitFactor(currency);
}

/**
 * Parses a monetary string or number into exact integer minor units without
 * IEEE-754 floating-point drift. Supports US ("1,234.56"), European ("1.234,56"),
 * accounting parenthesized negatives ("($1,234.56)"), and trailing minus ("123.45-").
 */
export function parseMinorUnits(rawValue, currency = 'USD') {
    if (rawValue === undefined || rawValue === null || rawValue === '') return null;
    const decimals = getCurrencyDecimals(currency);
    const factor = 10 ** decimals;

    if (typeof rawValue === 'number') {
        return Number.isFinite(rawValue) ? Math.round(rawValue * factor) : null;
    }

    let str = rawValue.toString().trim();
    if (!str) return null;

    let negative = false;
    if (str.startsWith('(') && str.endsWith(')')) {
        negative = true;
        str = str.slice(1, -1).trim();
    }
    if (str.endsWith('-')) {
        negative = true;
        str = str.slice(0, -1).trim();
    }

    // Strip currency symbols/letters and spaces while keeping digits, signs, '.', and ','
    str = str.replace(/[^0-9.,+-]/g, '');
    if (!str) return null;

    if (str.startsWith('-')) {
        negative = !negative;
        str = str.slice(1);
    } else if (str.startsWith('+')) {
        str = str.slice(1);
    }

    if (!str || !/\d/.test(str)) return null;

    let wholeStr = str;
    let fracStr = '';

    const lastDot = str.lastIndexOf('.');
    const lastComma = str.lastIndexOf(',');

    if (lastDot !== -1 && lastComma !== -1) {
        if (lastDot > lastComma) {
            // US/UK: "1,234.56"
            wholeStr = str.slice(0, lastDot).replace(/,/g, '');
            fracStr = str.slice(lastDot + 1);
        } else {
            // European: "1.234,56"
            wholeStr = str.slice(0, lastComma).replace(/\./g, '');
            fracStr = str.slice(lastComma + 1);
        }
    } else if (lastComma !== -1) {
        const commaCount = (str.match(/,/g) || []).length;
        const afterComma = str.slice(lastComma + 1);
        const isThousands = /^\d{1,3}(,\d{3})+$/.test(str) && (commaCount > 1 || decimals !== 3);
        if (isThousands) {
            wholeStr = str.replace(/,/g, '');
        } else {
            wholeStr = str.slice(0, lastComma).replace(/,/g, '');
            fracStr = afterComma;
        }
    } else if (lastDot !== -1) {
        const dotCount = (str.match(/\./g) || []).length;
        if (dotCount > 1) {
            // Multiple dots are thousands separators (e.g. "1.234.567")
            wholeStr = str.replace(/\./g, '');
        } else {
            wholeStr = str.slice(0, lastDot);
            fracStr = str.slice(lastDot + 1);
        }
    }

    wholeStr = wholeStr || '0';
    if (!/^\d+$/.test(wholeStr) || !/^\d*$/.test(fracStr)) {
        return null;
    }

    let roundedExtraWhole = 0n;
    let paddedFrac = fracStr;
    if (decimals === 0) {
        if (fracStr.length > 0 && Number(fracStr[0]) >= 5) {
            roundedExtraWhole = 1n;
        }
        paddedFrac = '';
    } else if (fracStr.length > decimals) {
        const nextDigit = Number(fracStr[decimals]);
        paddedFrac = fracStr.slice(0, decimals);
        if (nextDigit >= 5) {
            const incremented = BigInt(paddedFrac) + 1n;
            const limit = BigInt(factor);
            if (incremented >= limit) {
                roundedExtraWhole = 1n;
                paddedFrac = '0'.repeat(decimals);
            } else {
                paddedFrac = incremented.toString().padStart(decimals, '0');
            }
        }
    } else {
        paddedFrac = fracStr.padEnd(decimals, '0');
    }

    const minorBig = (BigInt(wholeStr) + roundedExtraWhole) * BigInt(factor) + (paddedFrac ? BigInt(paddedFrac) : 0n);
    const result = Number(negative ? -minorBig : minorBig);
    return result === 0 ? 0 : result;
}
