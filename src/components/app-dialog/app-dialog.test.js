import { describe, it } from 'node:test';
import assert from 'node:assert';
import { showAlertDialog, showConfirmDialog } from './app-dialog.js';

function createMockDialogEnvironment() {
    const elementsById = new Map();
    let focusedElement = null;

    function makeNode(tag) {
        const attrs = new Map();
        const listeners = new Map();
        const children = [];
        const node = {
            tagName: tag.toUpperCase(),
            id: '',
            className: '',
            textContent: '',
            method: '',
            type: '',
            value: '',
            autofocus: false,
            returnValue: '',
            open: false,
            children,
            setAttribute(k, v) { attrs.set(k, String(v)); },
            getAttribute(k) { return attrs.get(k) ?? null; },
            hasAttribute(k) { return attrs.has(k); },
            append(...nodes) {
                for (const child of nodes) {
                    children.push(child);
                    registerIds(child);
                }
            },
            replaceChildren(...nodes) {
                children.length = 0;
                for (const child of nodes) {
                    children.push(child);
                    registerIds(child);
                }
            },
            querySelector(sel) {
                return findDescendant(node, sel);
            },
            addEventListener(type, fn, opts = {}) {
                if (!listeners.has(type)) listeners.set(type, []);
                listeners.get(type).push({ fn, once: Boolean(opts.once) });
            },
            dispatchEvent(evt) {
                const list = listeners.get(evt.type) || [];
                const remaining = [];
                for (const entry of list) {
                    entry.fn(evt);
                    if (!entry.once) remaining.push(entry);
                }
                listeners.set(evt.type, remaining);
            },
            focus() {
                focusedElement = node;
            },
            showModal() {
                node.open = true;
            },
            close(retVal) {
                if (retVal !== undefined) node.returnValue = retVal;
                node.open = false;
                node.dispatchEvent({ type: 'close' });
            }
        };
        return node;
    }

    function registerIds(root) {
        if (root.id) elementsById.set(root.id, root);
        for (const child of root.children || []) {
            registerIds(child);
        }
    }

    function matches(el, sel) {
        if (sel.startsWith('#')) return el.id === sel.slice(1);
        if (sel.startsWith('.')) return el.className.split(/\s+/).includes(sel.slice(1));
        return el.tagName === sel.toUpperCase();
    }

    function findDescendant(root, sel) {
        for (const child of root.children || []) {
            if (matches(child, sel)) return child;
            const nested = findDescendant(child, sel);
            if (nested) return nested;
        }
        return null;
    }

    const body = makeNode('body');
    const doc = {
        body,
        createElement: makeNode,
        getElementById(id) {
            return elementsById.get(id) || findDescendant(body, `#${id}`);
        }
    };

    return {
        doc,
        getFocused: () => focusedElement
    };
}

describe('app-dialog native <dialog> modal helpers', () => {
    it('renders native modal <dialog> without redundant ARIA role, focuses safe cancel action, and resets returnValue', async () => {
        const origDoc = globalThis.document;
        const env = createMockDialogEnvironment();
        globalThis.document = env.doc;

        try {
            const pConfirm = showConfirmDialog({
                title: 'Discard unsaved changes?',
                message: 'Close database and discard unsaved changes?',
                confirmLabel: 'Discard & Close',
                cancelLabel: 'Keep Open'
            });

            await Promise.resolve();
            const dialog = env.doc.getElementById('app-dialog');
            assert.ok(dialog, '#app-dialog should be mounted');
            assert.strictEqual(dialog.open, true);
            assert.strictEqual(dialog.hasAttribute('role'), false, 'native <dialog> must not set role="dialog"');
            assert.strictEqual(dialog.hasAttribute('aria-modal'), false, 'native <dialog> must not set aria-modal');
            assert.strictEqual(dialog.getAttribute('aria-labelledby'), 'app-dialog-title');

            const titleEl = dialog.querySelector('#app-dialog-title');
            assert.strictEqual(titleEl.tagName, 'H1');
            assert.strictEqual(titleEl.textContent, 'Discard unsaved changes?');
            assert.strictEqual(env.getFocused()?.value, 'cancel', 'safe Cancel button must receive initial focus');

            // User clicks Confirm
            dialog.close('confirm');
            assert.strictEqual(await pConfirm, true);
            assert.strictEqual(dialog.returnValue, '', 'returnValue must reset after close so Esc never leaks stale state');

            // Second confirm dismissed with Esc (no returnValue argument)
            const pEsc = showConfirmDialog({
                title: 'Discard?',
                message: 'Unsaved edits remain.'
            });
            await Promise.resolve();
            dialog.close();
            assert.strictEqual(await pEsc, false);

            // Alert dialog focuses OK and resolves undefined
            const pAlert = showAlertDialog({
                title: 'Export failed',
                message: 'Failed to export database.'
            });
            await Promise.resolve();
            assert.strictEqual(env.getFocused()?.value, 'ok');
            dialog.close('ok');
            assert.strictEqual(await pAlert, undefined);
        } finally {
            globalThis.document = origDoc;
        }
    });
});
