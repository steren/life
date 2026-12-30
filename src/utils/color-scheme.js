/**
 * Two-state dark mode toggle backed by a three-state data model
 * (`null` = follow system, `'light'`, `'dark'`), implementing
 * https://lea.verou.me/blog/2026/dark-mode-toggles/ :
 *
 * - Default (`null`): no stored override; page follows `prefers-color-scheme`.
 * - User toggles: switches to the opposite of the currently rendered scheme.
 *   If that target differs from the current OS scheme, it is stored as an override;
 *   if it matches the current OS scheme, the stored override is removed so the page
 *   returns to following the OS.
 * - OS `prefers-color-scheme` changes never erase an existing override.
 */

export function normalizeStoredScheme(value) {
    return value === 'light' || value === 'dark' ? value : null;
}

export function resolveActiveScheme({ storedScheme, systemScheme }) {
    const normalized = normalizeStoredScheme(storedScheme);
    return normalized ?? (systemScheme === 'dark' ? 'dark' : 'light');
}

export function computeNextStoredScheme({ storedScheme, systemScheme }) {
    const sys = systemScheme === 'dark' ? 'dark' : 'light';
    const current = resolveActiveScheme({ storedScheme, systemScheme: sys });
    const target = current === 'dark' ? 'light' : 'dark';
    return target === sys ? null : target;
}

export function metaColorSchemeContent(storedScheme) {
    return normalizeStoredScheme(storedScheme) ?? 'light dark';
}
