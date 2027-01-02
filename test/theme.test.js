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

function stripRootTokenBlocks(cssText) {
    return cssText.replace(/:root\s*\{[^}]*\}/g, block => block.replace(/[^\n]/g, ' '));
}

describe('Design token & system dark mode compliance', () => {
    const checkedFiles = [
        path.join(ROOT, 'index.html'),
        path.join(ROOT, 'app.css'),
        path.join(ROOT, 'app.js'),
        ...collectFiles(path.join(ROOT, 'src'), f => f.endsWith('.js') && !f.endsWith('.test.js'))
    ];

    it('contains no hard-coded hex or rgb/hsl color literals outside app.css :root token blocks', () => {
        const violations = [];

        // Matches CSS/JS hex colors (#rgb, #rgba, #rrggbb, #rrggbbaa) that are not
        // CSS ID selectors or URL hashes (e.g. '#add-row-btn', '#/map').
        const hexColorRe = /(?:[:,\s'"`])(#[0-9a-fA-F]{3,8})(?![0-9a-zA-Z_-])/g;
        // Matches static rgb()/rgba()/hsl()/hsla() color literals (excludes `${...}` interpolation).
        const fnColorRe = /\b(?:rgba?|hsla?)\(\s*\d/g;

        for (const filePath of checkedFiles) {
            const rel = path.relative(ROOT, filePath);
            const rawText = fs.readFileSync(filePath, 'utf-8');
            const scannedText = rel === 'app.css' ? stripRootTokenBlocks(rawText) : rawText;
            const lines = scannedText.split('\n');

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

    it('defines every referenced CSS custom property in app.css', () => {
        const appCss = fs.readFileSync(path.join(ROOT, 'app.css'), 'utf-8');
        const definedProps = definedCustomProperties(appCss);

        const missing = [];

        for (const filePath of checkedFiles) {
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

                const hasPrimary = definedProps.has(token);
                const hasFallback = fallbackVarMatch && definedProps.has(fallbackVarMatch[1]);
                if (!hasPrimary && !hasFallback) {
                    missing.push(`${rel}: ${token} is not defined in app.css :root`);
                }
            }

            // Check JS lookups: getThemeColor('--token') and ChartColors values ('--token')
            for (const m of content.matchAll(/['"](--[a-z0-9-]+)['"]/gi)) {
                const token = m[1];
                if (token === '--') continue;
                if (!definedProps.has(token)) {
                    missing.push(`${rel}: JS token ${token} is not defined in app.css :root`);
                }
            }
        }

        assert.deepStrictEqual(missing, []);
    });

    it('follows OS light/dark mode natively without JS-dependent theme attributes or extra theme stylesheets', () => {
        const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf-8');
        const headMatch = indexHtml.match(/<head>([\s\S]*?)<\/head>/i);
        assert.ok(headMatch, 'index.html must have a <head> section');
        assert.match(
            headMatch[1],
            /<meta\s+name="color-scheme"\s+content="light dark"\s*>/i,
            '<head> must declare <meta name="color-scheme" content="light dark">'
        );
        assert.ok(!indexHtml.includes('theme-stylesheet'), 'index.html must not load separate theme stylesheets');
        assert.ok(!indexHtml.includes('theme-toggle-btn'), 'index.html must not render a manual light/dark toggle button');
        assert.ok(!indexHtml.includes('theme-select'), 'index.html must not render a visual theme selector');

        const appCss = fs.readFileSync(path.join(ROOT, 'app.css'), 'utf-8');
        assert.match(appCss, /:root\s*\{[\s\S]*?color-scheme\s*:\s*light dark\s*;/);
        assert.match(appCss, /--bg-color\s*:\s*light-dark\(/);
        assert.match(appCss, /scrollbar-color\s*:\s*var\(--scrollbar-thumb\)\s+var\(--scrollbar-track\)\s*;/);
        assert.match(appCss, /@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)\s*\{\s*:root\s*\{/);
        assert.ok(!appCss.includes('data-theme'), 'app.css must not depend on JS-applied data-theme attributes');
        assert.strictEqual(fs.existsSync(path.join(ROOT, 'themes')), false, 'themes/ directory should be removed');
    });

    it('resolves light-dark() CSS token values for Canvas and SVG chart consumers', async () => {
        const { resolveLightDarkColor } = await import('../src/utils/style.js');
        assert.strictEqual(resolveLightDarkColor('light-dark(#4f7f8f, #7fb6c9)', false), '#4f7f8f');
        assert.strictEqual(resolveLightDarkColor('light-dark(#4f7f8f, #7fb6c9)', true), '#7fb6c9');
        assert.strictEqual(
            resolveLightDarkColor('light-dark(rgba(31, 46, 51, 0.4), rgba(0, 0, 0, 0.6))', false),
            'rgba(31, 46, 51, 0.4)'
        );
        assert.strictEqual(
            resolveLightDarkColor('light-dark(rgba(31, 46, 51, 0.4), rgba(0, 0, 0, 0.6))', true),
            'rgba(0, 0, 0, 0.6)'
        );
        assert.strictEqual(resolveLightDarkColor('#487280', true), '#487280');
    });

    it('preserves mobile viewport, safe-area, coarse-pointer touch targets, and accessible scroll regions', () => {
        const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf-8');
        assert.match(
            indexHtml,
            /<meta\s+name="viewport"\s+content="[^"]*viewport-fit=cover[^"]*"\s*>/i,
            'index.html must include viewport-fit=cover for notched mobile screens'
        );
        assert.match(
            indexHtml,
            /class="table-wrapper"[^>]*tabindex="0"[^>]*role="region"/i,
            'Data Explorer .table-wrapper must be keyboard-scrollable (tabindex="0" role="region")'
        );

        const appCss = fs.readFileSync(path.join(ROOT, 'app.css'), 'utf-8');
        assert.match(appCss, /100dvh/, 'app.css must use dynamic viewport height (100dvh) for mobile browsers');
        assert.match(appCss, /env\(\s*safe-area-inset-/, 'app.css must respect safe-area-inset-* on mobile');
        assert.match(
            appCss,
            /@media\s*\(\s*pointer\s*:\s*coarse\s*\)[\s\S]*?font-size\s*:\s*16px/,
            'app.css must enforce 16px input font-size on coarse pointers to prevent iOS auto-zoom'
        );

        assert.match(
            indexHtml,
            /<title>Life<\/title>/,
            'Document <title> should be "Life"'
        );
        assert.match(
            indexHtml,
            /<div\s+class="header-left">\s*<h1>Life<\/h1>\s*<\/div>/,
            'Dashboard header title should be "Life"'
        );
        assert.match(
            appCss,
            /@media\s*\(\s*max-width\s*:\s*640px\s*\)\s*\{[^}]*\.header-left\s*\{\s*display\s*:\s*none\s*;/,
            'Dashboard header title (.header-left) should disappear on mobile (<= 640px)'
        );
        const desktop1220Block = appCss.match(/@media\s*\(\s*max-width\s*:\s*1220px\s*\)\s*\{([\s\S]*?)\n\}/);
        assert.ok(desktop1220Block, 'app.css should contain @media (max-width: 1220px)');
        assert.ok(
            !desktop1220Block[1].includes('.header-left'),
            '.header-left must remain visible on medium desktop/laptop viewports (<= 1220px)'
        );
    });
});

