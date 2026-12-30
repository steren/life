/**
 * Describes what the header database status indicator should show.
 *
 * Conflict, read-only, saving, and unsaved states take priority over `fileName`
 * so a pending, conflicted, or failed disk write never falsely shows "Saved".
 *
 * @param {Object} params
 * @param {boolean} params.hasDatabase Whether a database is available in memory.
 * @param {string|null} [params.fileName] Name of the file changes are written to, if any.
 * @param {boolean} [params.isDirty] Whether there are changes not yet written to disk.
 * @param {boolean} [params.isSaving] Whether an automatic disk write is currently in flight.
 * @param {boolean} [params.isReadOnlyNewer] Whether opened read-only due to newer schema version.
 * @param {boolean} [params.hasConflict] Whether another tab/process modified the file on disk.
 * @returns {{state: 'hidden'|'conflict'|'readonly'|'saving'|'unsaved'|'saved'|'idle', showSaveButton: boolean, fileName: string|null}}
 */
export function describeDbStatus({
    hasDatabase,
    fileName = null,
    isDirty = false,
    isSaving = false,
    isReadOnlyNewer = false,
    hasConflict = false
}) {
    if (!hasDatabase) {
        return { state: 'hidden', showSaveButton: false, fileName: null };
    }

    if (hasConflict) {
        return { state: 'conflict', showSaveButton: true, fileName };
    }

    if (isReadOnlyNewer) {
        return { state: 'readonly', showSaveButton: false, fileName };
    }

    if (isSaving) {
        return { state: 'saving', showSaveButton: false, fileName };
    }

    if (isDirty) {
        return { state: 'unsaved', showSaveButton: true, fileName };
    }

    if (fileName) {
        return { state: 'saved', showSaveButton: false, fileName };
    }

    return { state: 'idle', showSaveButton: false, fileName: null };
}
