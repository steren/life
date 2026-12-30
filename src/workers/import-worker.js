import { DataImporter } from '../services/data-importer.js';

/**
 * Background Web Worker that offloads heavy CSV/JSON/ICS text parsing,
 * SHA-256 hashing, format detection, and row mapping off the browser UI thread.
 */
self.onmessage = async (event) => {
    const { id, filename, content, options } = event.data || {};
    try {
        const parsed = await DataImporter.parseAndMap(filename, content, options || {});
        self.postMessage({ id, ok: true, parsed });
    } catch (err) {
        self.postMessage({ id, ok: false, error: err && err.message ? err.message : String(err) });
    }
};
