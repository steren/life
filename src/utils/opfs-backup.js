const CHECKPOINT_DIR = 'life-checkpoints';
const MANIFEST_FILE = 'manifest.json';
const MAX_CHECKPOINTS = 3;

export function isOpfsSupported() {
    return typeof navigator !== 'undefined' &&
        Boolean(navigator.storage) &&
        typeof navigator.storage.getDirectory === 'function';
}

async function getCheckpointDir() {
    const root = await navigator.storage.getDirectory();
    return root.getDirectoryHandle(CHECKPOINT_DIR, { create: true });
}

async function readManifest(dir) {
    try {
        const handle = await dir.getFileHandle(MANIFEST_FILE);
        const file = await handle.getFile();
        const parsed = JSON.parse(await file.text());
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

async function writeManifest(dir, entries) {
    const handle = await dir.getFileHandle(MANIFEST_FILE, { create: true });
    const writable = await handle.createWritable();
    await writable.write(JSON.stringify(entries));
    await writable.close();
}

/**
 * Saves a rolling binary SQLite checkpoint in Origin Private File System (OPFS),
 * keeping the most recent MAX_CHECKPOINTS snapshots for instant undo/recovery.
 */
export async function saveOpfsCheckpoint(uint8Array, label = 'Pre-import') {
    if (!isOpfsSupported() || !uint8Array || uint8Array.byteLength === 0) return null;
    try {
        const dir = await getCheckpointDir();
        const now = Date.now();
        const fileName = `checkpoint-${now}.sqlite`;

        const fileHandle = await dir.getFileHandle(fileName, { create: true });
        const writable = await fileHandle.createWritable();
        await writable.write(uint8Array);
        await writable.close();

        const manifest = await readManifest(dir);
        const entry = {
            fileName,
            timestamp: now,
            label,
            sizeBytes: uint8Array.byteLength
        };
        const updated = [entry, ...manifest];

        // Prune older checkpoints beyond MAX_CHECKPOINTS
        while (updated.length > MAX_CHECKPOINTS) {
            const removed = updated.pop();
            if (removed && removed.fileName) {
                try {
                    await dir.removeEntry(removed.fileName);
                } catch {
                    // Ignore missing old checkpoint
                }
            }
        }

        await writeManifest(dir, updated);
        return entry;
    } catch (err) {
        console.warn('Could not write OPFS checkpoint:', err);
        return null;
    }
}

export async function listOpfsCheckpoints() {
    if (!isOpfsSupported()) return [];
    try {
        const dir = await getCheckpointDir();
        return await readManifest(dir);
    } catch {
        return [];
    }
}

export async function loadOpfsCheckpoint(fileName) {
    if (!isOpfsSupported() || !fileName) return null;
    const dir = await getCheckpointDir();
    const handle = await dir.getFileHandle(fileName);
    const file = await handle.getFile();
    return new Uint8Array(await file.arrayBuffer());
}
