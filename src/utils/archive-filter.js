export const MAX_ARCHIVE_ENTRY_BYTES = 100 * 1024 * 1024; // 100 MB per single text file inside a .zip

const BINARY_EXTENSIONS = new Set([
    '.jpg', '.jpeg', '.png', '.gif', '.webp', '.heic', '.heif', '.bmp', '.ico', '.svg',
    '.mp4', '.mov', '.avi', '.mkv', '.webm', '.m4v',
    '.mp3', '.m4a', '.wav', '.flac', '.ogg', '.aac',
    '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
    '.zip', '.gz', '.tar', '.tgz', '.bz2', '.7z', '.rar',
    '.sqlite', '.sqlite3', '.db', '.wasm', '.exe', '.dll', '.so', '.dylib', '.dmg', '.apk', '.ipa',
    '.ttf', '.otf', '.woff', '.woff2', '.html', '.htm', '.css'
]);

/**
 * Filters archive or folder file entries to text-based data files (.csv, .json, .ics, .js,
 * or extensionless exports like Tesla's `data`), skipping gigabytes of media/binary assets.
 */
export function isSupportedArchiveEntry(entryName) {
    if (!entryName) return false;
    const normalized = entryName.replace(/\\/g, '/');
    const base = normalized.split('/').pop() || '';
    if (!base || base.startsWith('.') || normalized.startsWith('__MACOSX/')) return false;

    const dotIdx = base.lastIndexOf('.');
    if (dotIdx === -1) {
        return true;
    }
    const ext = base.slice(dotIdx).toLowerCase();
    return !BINARY_EXTENSIONS.has(ext);
}
