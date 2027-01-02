export const MAX_ARCHIVE_ENTRY_BYTES = 100 * 1024 * 1024; // 100 MB per single text file inside an archive

export function isZipArchiveFilename(name) {
    return /\.zip$/i.test(String(name || ''));
}

export function isTarArchiveFilename(name) {
    return /(?:\.tar\.gz|\.tgz|\.tar)$/i.test(String(name || ''));
}

export function isArchiveFilename(name) {
    return isZipArchiveFilename(name) || isTarArchiveFilename(name);
}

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
    // Withings Health Mate export account/profile/order/device metadata & unnormalized daily SpO2 sum
    'account.csv',
    'user.csv',
    'devices.csv',
    'orders.csv',
    'user_survey.csv',
    'health_assistant_conversations.csv',
    'aggregates_manual_spo2.csv',
    // Google Takeout Location History deletion log metadata
    'tombstones.csv',
    // Amazon Privacy Central Your_Orders.zip auxiliary non-order metadata & return request logs
    'cart history.csv',
    'delivery photos.csv',
    'digital returns.csv',
    'refund details.csv',
    'return requests.csv',
    'returns status.csv',
    'replacement orders.csv',
    'communication preferences.csv',
    'sustainability.value.metrics.1.csv',
    'globalstore.customerreviews.csv',
    'customerreviews.csv'
]);

const WITHINGS_RAW_STREAM_RE = /^raw_(?:apnea|bed|core_body_temperature|elevation|heart_rate_variability|hr|import|location|pause|spo2|swim|tracker)_.*\.csv$/i;
const WITHINGS_SUPPORTED_RAW_STREAM_RE = /^raw_(?:(?:bed|tracker)_sleep[-_]state|(?:heart_rate_variability|bed)_hr (?:rms sd|sd nn)|hr_hr|bed_respiratory-rate|import_respiratory rate|(?:bed|apnea)_apnea hypopnea index|spo2_auto_spo2|bed_(?:hr|snoring)|core_body_temperature_core body temperature|hr_skin temperature)\.csv$/i;

const WITHINGS_PRIMARY_BASENAMES = new Set([
    'aggregates_steps.csv',
    'sleep.csv',
    'weight.csv',
    'bp.csv',
    'activities.csv',
    'body_temperature.csv',
    'height.csv',
    'signal.csv'
]);

const WITHINGS_ENRICHMENT_BASENAMES = new Set([
    'aggregates_distance.csv',
    'aggregates_calories_earned.csv',
    'aggregates_calories_passive.csv',
    'aggregates_elevation.csv',
    'pwv.csv',
    'manual_spo2.csv',
    'note.csv',
    'other.csv'
]);

/**
 * Filters archive or folder file entries to text-based data files (.csv, .json, .ics, .js,
 * `.csv.gz` / `.json.gz`, or extensionless exports like Tesla's `data`), skipping media/binary
 * assets, plain-text READMEs, and redundant/internal raw sensor streams while allowing supported
 * Withings cardiovascular, sleep physiology, SpO2, HRV, and core-temperature raw streams.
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
    if (WITHINGS_RAW_STREAM_RE.test(effectiveLowerBase) && !WITHINGS_SUPPORTED_RAW_STREAM_RE.test(effectiveLowerBase)) {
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
    const base = (norm.split('/').pop() || '').replace(/\.gz$/, '');
    // Ensure primary Withings tables (`steps`, `sleep`, `weight`, `heart`, `activities`,
    // `body_temperature`) are created before enrichment CSVs (`other.csv`, `pwv.csv`,
    // `aggregates_distance/elevation/calories_*`, `raw_*` physiology streams) attach to them.
    if (WITHINGS_PRIMARY_BASENAMES.has(base)) return 0;
    if (WITHINGS_ENRICHMENT_BASENAMES.has(base) || WITHINGS_SUPPORTED_RAW_STREAM_RE.test(base)) return 2;
    // Import utility exports with embedded service Address preambles (e.g. PG&E) before
    // locationless energy/water exports (Tesla, Flume) so known DB property addresses can
    // be suggested immediately when prompting the user for a location.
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
