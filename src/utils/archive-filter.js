export const MAX_ARCHIVE_ENTRY_BYTES = 100 * 1024 * 1024; // 100 MB per single text file inside a .zip

const BINARY_EXTENSIONS = new Set([
    '.jpg', '.jpeg', '.png', '.gif', '.webp', '.heic', '.heif', '.bmp', '.ico', '.svg',
    '.mp4', '.mov', '.avi', '.mkv', '.webm', '.m4v',
    '.mp3', '.m4a', '.wav', '.flac', '.ogg', '.aac',
    '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
    '.txt', '.md', '.rtf',
    '.zip', '.tar', '.tgz', '.bz2', '.7z', '.rar',
    '.sqlite', '.sqlite3', '.db', '.wasm', '.exe', '.dll', '.so', '.dylib', '.dmg', '.apk', '.ipa',
    '.ttf', '.otf', '.woff', '.woff2', '.html', '.htm', '.css'
]);

const IGNORED_PROVIDER_ARCHIVE_BASENAMES = new Set([
    // Withings Health Mate export account/profile/order/device metadata & raw ECG/BIA dumps
    'account.csv',
    'user.csv',
    'devices.csv',
    'orders.csv',
    'user_survey.csv',
    'health_assistant_conversations.csv',
    'signal.csv',
    'other.csv',
    'note.csv',
    'pwv.csv',
    'manual_spo2.csv',
    'aggregates_manual_spo2.csv',
    'aggregates_calories_passive.csv',
    'aggregates_elevation.csv'
]);

const WITHINGS_RAW_STREAM_RE = /^raw_(?:apnea|bed|core_body_temperature|elevation|heart_rate_variability|hr|import|location|pause|spo2|swim|tracker)_.*\.csv$/i;
const WITHINGS_SLEEP_STATE_RE = /^raw_(?:bed|tracker)_sleep[-_]state\.csv$/i;

/**
 * Filters archive or folder file entries to text-based data files (.csv, .json, .ics, .js,
 * `.csv.gz` / `.json.gz`, or extensionless exports like Tesla's `data`), skipping media/binary
 * assets, plain-text READMEs, and unimported high-frequency raw waveform streams (while keeping
 * `raw_bed_sleep-state.csv` and `raw_tracker_sleep-state.csv` for sleep hypnograms).
 */
export function isSupportedArchiveEntry(entryName) {
    if (!entryName) return false;
    const normalized = entryName.replace(/\\/g, '/');
    let base = normalized.split('/').pop() || '';
    if (!base || base.startsWith('.') || normalized.startsWith('__MACOSX/')) return false;

    const lowerBase = base.toLowerCase();
    if (lowerBase.endsWith('.tar.gz')) return false;
    if (lowerBase.endsWith('.gz')) {
        base = base.slice(0, -3);
        if (!base) return false;
    }

    const effectiveLowerBase = base.toLowerCase();
    if (IGNORED_PROVIDER_ARCHIVE_BASENAMES.has(effectiveLowerBase)) return false;
    if (WITHINGS_RAW_STREAM_RE.test(effectiveLowerBase) && !WITHINGS_SLEEP_STATE_RE.test(effectiveLowerBase)) {
        return false;
    }

    const dotIdx = base.lastIndexOf('.');
    if (dotIdx === -1) {
        return true;
    }
    const ext = base.slice(dotIdx).toLowerCase();
    return !BINARY_EXTENSIONS.has(ext);
}

function archiveEntryPriority(name) {
    const norm = String(name || '').replace(/\\/g, '/').toLowerCase();
    const base = norm.split('/').pop() || '';
    // Ensure primary daily steps create the `steps` row (and own `import_batch_id`)
    // before auxiliary distance / active-calories aggregates enrich it, and ensure
    // `sleep.csv` creates `sleep` rows before `raw_*_sleep-state.csv` attaches hypnograms.
    if (base === 'aggregates_steps.csv' || base === 'sleep.csv') return 0;
    if (base === 'aggregates_distance.csv' || base === 'aggregates_calories_earned.csv') return 2;
    if (WITHINGS_SLEEP_STATE_RE.test(base.replace(/\.gz$/, ''))) return 2;
    // Import location-bearing providers (Google Timeline, PG&E with service Address preamble)
    // before locationless energy/water exports (Tesla, Flume) so the latest-location heuristic
    // resolves immediately in a single pass.
    if (/\b(?:location|timeline|pge)\b|pg&e/.test(norm)) return 0;
    if (/\b(?:tesla|flume)\b/.test(norm)) return 2;
    return 1;
}

export function compareArchiveEntryOrder(aName, bName) {
    const pa = archiveEntryPriority(aName);
    const pb = archiveEntryPriority(bName);
    if (pa !== pb) return pa - pb;
    return String(aName || '').localeCompare(String(bName || ''));
}
