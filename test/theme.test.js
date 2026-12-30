import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');

function collectFiles(dir, predicate) {
    const results = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            results.push(...collectFiles(fullPath, predicate));
        } else if (predicate(fullPath)) {
            results.push(fullPath);
        }
    }
    return results;
}

function definedCustomProperties(cssText) {
    const props = new Set();
    for (const match of cssText.matchAll(/(--[a-z0-9-]+)\s*:/gi)) {
        props.add(match[1]);
    }
    return props;
}

describe('Theme token compliance', () => {
    const nonThemeFiles = [
        path.join(ROOT, 'index.html'),
        path.join(ROOT, 'app.css'),
        path.join(ROOT, 'app.js'),
        ...collectFiles(path.join(ROOT, 'src'), f => f.endsWith('.js') && !f.endsWith('.test.js'))
    ];

    it('contains no hard-coded hex or rgb/hsl color literals outside themes/', () => {
        const violations = [];

        // Matches CSS/JS hex colors (#rgb, #rgba, #rrggbb, #rrggbbaa) that are not
        // CSS ID selectors or URL hashes (e.g. '#add-row-btn', '#/map').
        const hexColorRe = /(?:[:,\s'"`])(#[0-9a-fA-F]{3,8})(?![0-9a-zA-Z_-])/g;
        // Matches static rgb()/rgba()/hsl()/hsla() color literals (excludes `${...}` interpolation).
        const fnColorRe = /\b(?:rgba?|hsla?)\(\s*\d/g;

        for (const filePath of nonThemeFiles) {
            const rel = path.relative(ROOT, filePath);
            const lines = fs.readFileSync(filePath, 'utf-8').split('\n');

            lines.forEach((line, idx) => {
                // Skip querySelector / getElementById / href='#...' ID selectors
                const stripped = line
                    .replace(/(?:querySelector(?:All)?|getElementById|closest)\(\s*['"`][^'"`]*['"`]\s*\)/g, '')
                    .replace(/href="#[^"]*"/g, '');

                for (const m of stripped.matchAll(hexColorRe)) {
                    violations.push(`${rel}:${idx + 1}: hard-coded hex color "${m[1]}"`);
                }
                for (const m of stripped.matchAll(fnColorRe)) {
                    violations.push(`${rel}:${idx + 1}: hard-coded color function "${line.trim()}"`);
                }
            });
        }

        assert.deepStrictEqual(violations, []);
    });

    it('every referenced CSS custom property is defined by every theme (or app.css :root / fallback token)', () => {
        const appCss = fs.readFileSync(path.join(ROOT, 'app.css'), 'utf-8');
        const sharedProps = definedCustomProperties(appCss);

        const themeFiles = fs.readdirSync(path.join(ROOT, 'themes')).filter(f => f.endsWith('.css'));
        assert.ok(themeFiles.length >= 2, 'expected at least two theme stylesheets');

        const themeProps = new Map();
        for (const file of themeFiles) {
            const content = fs.readFileSync(path.join(ROOT, 'themes', file), 'utf-8');
            themeProps.set(file, definedCustomProperties(content));
        }

        const missing = [];

        for (const filePath of nonThemeFiles) {
            const rel = path.relative(ROOT, filePath);
            const content = fs.readFileSync(filePath, 'utf-8');

            // Check var(--token) and var(--token, var(--fallback))
            for (const m of content.matchAll(/var\(\s*(--[a-z0-9-]+)(?:\s*,\s*(var\(\s*--[a-z0-9-]+\s*\)|[^)]+))?\)/gi)) {
                const token = m[1];
                const fallback = m[2] ? m[2].trim() : null;
                const fallbackVarMatch = fallback ? fallback.match(/^var\(\s*(--[a-z0-9-]+)\s*\)$/i) : null;

                if (fallback && !fallbackVarMatch) {
                    missing.push(`${rel}: var(${token}) uses non-token fallback "${fallback}"`);
                    continue;
                }

                if (sharedProps.has(token)) continue;

                for (const [themeFile, props] of themeProps.entries()) {
                    const hasPrimary = props.has(token);
                    const hasFallback = fallbackVarMatch && (props.has(fallbackVarMatch[1]) || sharedProps.has(fallbackVarMatch[1]));
                    if (!hasPrimary && !hasFallback) {
                        missing.push(`${rel}: ${token} is not defined in themes/${themeFile}`);
                    }
                }
            }

            // Check JS lookups: getThemeColor('--token') and ChartColors values ('--token')
            for (const m of content.matchAll(/['"](--[a-z0-9-]+)['"]/gi)) {
                const token = m[1];
                if (token === '--') continue;
                if (sharedProps.has(token)) continue;
                for (const [themeFile, props] of themeProps.entries()) {
                    if (!props.has(token)) {
                        missing.push(`${rel}: JS token ${token} is not defined in themes/${themeFile}`);
                    }
                }
            }
        }

        assert.deepStrictEqual(missing, []);
    });
});
