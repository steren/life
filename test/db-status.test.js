import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { dbService } from '../src/db.js';
import { describeDbStatus } from '../src/utils/db-status.js';

function connectToDemoCopy() {
    const source = path.resolve(import.meta.dirname, '../demo.sqlite');
    const copy = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'life-dashboard-')), 'demo.sqlite');
    fs.copyFileSync(source, copy);
    return dbService.connectNode(copy);
}

test('no indicator without a database', () => {
    assert.deepStrictEqual(describeDbStatus({ hasDatabase: false, isDirty: true }), {
        state: 'hidden',
        showSaveButton: false,
        fileName: null
    });
});

test('a database created without a file offers a save button once modified', () => {
    const status = describeDbStatus({ hasDatabase: true, fileName: null, isDirty: true });
    assert.strictEqual(status.state, 'unsaved');
    assert.strictEqual(status.showSaveButton, true);
});

test('a database backed by a file shows saved when clean and unsaved while dirty', () => {
    const clean = describeDbStatus({ hasDatabase: true, fileName: 'life.sqlite', isDirty: false });
    assert.strictEqual(clean.state, 'saved');
    assert.strictEqual(clean.fileName, 'life.sqlite');
    assert.strictEqual(clean.showSaveButton, false);

    const dirty = describeDbStatus({ hasDatabase: true, fileName: 'life.sqlite', isDirty: true });
    assert.strictEqual(dirty.state, 'unsaved');
    assert.strictEqual(dirty.fileName, 'life.sqlite');
    assert.strictEqual(dirty.showSaveButton, true);

    const saving = describeDbStatus({ hasDatabase: true, fileName: 'life.sqlite', isDirty: true, isSaving: true });
    assert.strictEqual(saving.state, 'saving');
    assert.strictEqual(saving.showSaveButton, false);

    const readonly = describeDbStatus({ hasDatabase: true, fileName: 'future.sqlite', isReadOnlyNewer: true });
    assert.strictEqual(readonly.state, 'readonly');
    assert.strictEqual(readonly.showSaveButton, false);

    const conflict = describeDbStatus({ hasDatabase: true, fileName: 'life.sqlite', isDirty: true, hasConflict: true });
    assert.deepStrictEqual(conflict, {
        state: 'conflict',
        showSaveButton: true,
        fileName: 'life.sqlite'
    });
});

test('an unmodified database without a file shows nothing', () => {
    const status = describeDbStatus({ hasDatabase: true, fileName: null, isDirty: false });
    assert.strictEqual(status.state, 'idle');
    assert.strictEqual(status.showSaveButton, false);
});

test('opening a database does not report a modification, inserting does', async (t) => {
    let modifications = 0;
    dbService.onModification = () => { modifications++; };
    t.after(() => { dbService.onModification = null; });

    await connectToDemoCopy();
    assert.strictEqual(modifications, 0, 'schema setup must not mark the database as modified');

    dbService.query('INSERT INTO weight (timestamp, weight_kg, source) VALUES (?, ?, ?)', [1, 70, 'manual']);
    assert.strictEqual(modifications, 1);
});
