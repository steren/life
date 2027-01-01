import { dbService } from '../db.js';
import { computeSha256Hex, DataImporter } from '../services/data-importer.js';
import * as dataRepository from '../services/data-repository.js';
import { escapeHtml } from '../utils/html.js';
import {
    compareArchiveEntryOrder,
    isArchiveFilename,
    isSupportedArchiveEntry,
    isTarArchiveFilename,
    isZipArchiveFilename,
    MAX_ARCHIVE_ENTRY_BYTES
} from '../utils/archive-filter.js';
import { extractSingleTarEntry, extractTarArchive } from '../utils/tar-archive.js';
import { openZipArchive } from '../utils/zip-archive.js';
import { CSVParser } from '../utils/csv-parser.js';
import { decodeImportBytes } from '../utils/file-decoder.js';
import { formatLocalDateTime } from '../utils/day-range.js';
import { minorUnitsToMajor } from '../utils/currency.js';
import {
    CUSTOM_CSV_TABLES,
    analyzeCustomCsv,
    getCustomCsvTableMeta,
    mapCustomCsvRows,
    suggestColumnMapping,
    validateCustomCsvMapping
} from '../utils/custom-csv-mapper.js';
import { saveOpfsCheckpoint } from '../utils/opfs-backup.js';
import { SUPPORTED_SOURCE_GROUPS } from '../utils/supported-sources.js';

const SAVED_MAPPINGS_KEY = 'life_csv_mappings_v2';

function buildHeaderSignature(headers) {
    return (headers || []).map(h => String(h).trim().toLowerCase()).join('|');
}

function loadSavedCsvMapping(headers) {
    if (!headers || headers.length === 0) return null;
    try {
        const raw = localStorage.getItem(SAVED_MAPPINGS_KEY);
        if (!raw) return null;
        const map = JSON.parse(raw);
        const sig = buildHeaderSignature(headers);
        return (map && typeof map === 'object' && map[sig]) ? map[sig] : null;
    } catch {
        return null;
    }
}

function saveCsvMappingTemplate(headers, config) {
    if (!headers || headers.length === 0 || !config) return;
    try {
        const raw = localStorage.getItem(SAVED_MAPPINGS_KEY);
        const store = raw ? JSON.parse(raw) : {};
        const sig = buildHeaderSignature(headers);
        store[sig] = {
            table: config.table,
            dateOrder: config.dateOrder,
            defaultCurrency: config.defaultCurrency,
            accountName: config.accountName,
            defaultLocation: config.defaultLocation,
            columnMap: config.columnMap,
            savedAt: Date.now()
        };
        // Cap stored templates to the 40 most recent signatures
        const entries = Object.entries(store).sort((a, b) => (b[1]?.savedAt || 0) - (a[1]?.savedAt || 0)).slice(0, 40);
        localStorage.setItem(SAVED_MAPPINGS_KEY, JSON.stringify(Object.fromEntries(entries)));
    } catch {
        // Ignore private-browsing / quota restrictions
    }
}

function isMappableTabularFilename(name) {
    const lower = String(name || '').toLowerCase().replace(/\.gz$/, '');
    return lower.endsWith('.csv') || lower.endsWith('.tsv') || lower.endsWith('.txt');
}

const PROVIDER_LABELS = {
    pge: 'PG&E',
    tesla: 'Tesla',
    sfcu: 'SFCU',
    amex: 'American Express',
    sg: 'Société Générale',
    cronometer: 'Cronometer',
    withings: 'Withings',
    spotify: 'Spotify',
    'google-timeline': 'Google Timeline',
    google_timeline: 'Google Timeline',
    google_calendar: 'Google Calendar',
    'google-calendar': 'Google Calendar',
    twitter: 'Twitter / X',
    flume: 'Flume',
    PgeImporter: 'PG&E',
    TeslaImporter: 'Tesla',
    SfcuImporter: 'SFCU',
    AmexImporter: 'American Express',
    SgImporter: 'Société Générale',
    CronometerImporter: 'Cronometer',
    WithingsImporter: 'Withings',
    SpotifyImporter: 'Spotify',
    GoogleTimelineImporter: 'Google Timeline',
    GoogleCalendarImporter: 'Google Calendar',
    TwitterImporter: 'Twitter / X',
    FlumeImporter: 'Flume',
    CustomCsvMapper: 'Custom CSV'
};

function formatProviderLabel(sourceOrName) {
    if (!sourceOrName) return '';
    return PROVIDER_LABELS[sourceOrName] || sourceOrName;
}

function splitFilePath(fullPath) {
    const normalized = String(fullPath || '').replace(/\\/g, '/');
    const idx = normalized.lastIndexOf('/');
    if (idx === -1) {
        return { dir: '', base: normalized };
    }
    return {
        dir: normalized.slice(0, idx),
        base: normalized.slice(idx + 1) || normalized
    };
}

function renderRowErrorListHtml(errorDetails = [], totalErrors = 0, { inlineLimit = 3, skippedMode = false } = {}) {
    if (!Array.isArray(errorDetails) || errorDetails.length === 0) return '';

    const visible = errorDetails.slice(0, inlineLimit);
    const overflow = errorDetails.slice(inlineLimit);
    const uncapturedCount = Math.max(0, Number(totalErrors || 0) - errorDetails.length);
    const noun = skippedMode ? 'skipped invalid row' : 'row error';
    const moreWord = visible.length > 0 ? ' more' : '';

    const visibleListHtml = visible.length > 0
        ? `
        <ul class="import-row-errors">
            ${visible.map(msg => `<li>${escapeHtml(msg)}</li>`).join('')}
        </ul>
    `
        : '';

    let moreHtml = '';
    if (overflow.length > 0 || uncapturedCount > 0) {
        const extraTotal = overflow.length + uncapturedCount;
        moreHtml = overflow.length > 0
            ? `
                <details class="import-row-errors-more">
                    <summary>Show ${extraTotal.toLocaleString()}${moreWord} ${noun}${extraTotal === 1 ? '' : 's'}</summary>
                    <ul class="import-row-errors">
                        ${overflow.map(msg => `<li>${escapeHtml(msg)}</li>`).join('')}
                        ${uncapturedCount > 0 ? `<li class="text-muted">…and ${uncapturedCount.toLocaleString()} additional ${noun}${uncapturedCount === 1 ? '' : 's'}.</li>` : ''}
                    </ul>
                </details>
            `
            : `<div class="import-row-errors-cap">…and ${uncapturedCount.toLocaleString()} additional ${noun}${uncapturedCount === 1 ? '' : 's'}.</div>`;
    }

    return `<div class="import-row-errors-block${skippedMode ? ' is-skipped' : ''}">${visibleListHtml}${moreHtml}</div>`;
}

function classifyImportResult(result) {
    if (!result) {
        return {
            kind: 'error',
            badge: 'Error',
            provider: '',
            rows: 0,
            detail: 'Unknown import failure.',
            errorDetails: []
        };
    }

    const errorDetails = Array.isArray(result.errorDetails) ? result.errorDetails : [];

    let provider = formatProviderLabel(result.importerSource || result.importerName);
    if (!provider && typeof result.message === 'string') {
        const typeMatch = /^Type:\s*([A-Za-z0-9_-]+)\./.exec(result.message);
        if (typeMatch) provider = formatProviderLabel(typeMatch[1]);
    }

    if (result.skippedUnchanged || result.benignEmpty) {
        return {
            kind: 'skipped',
            badge: result.benignEmpty ? 'No Readings' : 'Unchanged',
            provider,
            rows: 0,
            detail: result.message || (result.benignEmpty ? 'No active measurements recorded.' : 'Skipped unchanged file.')
        };
    }

    if (result.errors > 0) {
        const validRows = Number(result.validRows || 0);
        const isAbortedRowErrors = result.reason === 'row_errors_aborted';
        const detail = result.reason === 'parse_error'
            ? result.message
            : (isAbortedRowErrors
                ? `Not imported (0 rows written) — ${result.errors.toLocaleString()} row${result.errors === 1 ? ' has an error' : 's have errors'}${validRows > 0 ? ` (${validRows.toLocaleString()} valid row${validRows === 1 ? '' : 's'} ready)` : ''}`
                : (result.success > 0
                    ? `${result.errors.toLocaleString()} row error${result.errors === 1 ? '' : 's'} (${result.success.toLocaleString()} rows imported)`
                    : (result.message || `${result.errors.toLocaleString()} error${result.errors === 1 ? '' : 's'}`)));
        return {
            kind: 'error',
            badge: isAbortedRowErrors ? 'Not Imported' : (result.success > 0 ? 'Partial Error' : 'Error'),
            provider,
            rows: result.success || 0,
            validRows,
            canImportValid: isAbortedRowErrors && validRows > 0,
            detail,
            errorDetails
        };
    }

    if (result.success > 0) {
        const skippedInvalid = Number(result.skippedInvalidRows || 0);
        const importedTables = Array.isArray(result.importedTables) ? result.importedTables : [];
        const accountNames = Array.isArray(result.accountNames) ? result.accountNames : [];
        const energyLocations = Array.isArray(result.energyLocations) ? result.energyLocations : [];
        const scopeLabels = [...accountNames, ...energyLocations];
        const detailParts = [];
        if (importedTables.length > 0) {
            const tableLabel = importedTables.map(t => t.table).join(', ');
            const scopeSuffix = scopeLabels.length > 0 ? ` (${scopeLabels.join(', ')})` : '';
            detailParts.push(`→ ${tableLabel}${scopeSuffix}`);
        }
        if (result.minDate && result.maxDate) {
            detailParts.push(result.minDate === result.maxDate ? result.minDate : `${result.minDate} – ${result.maxDate}`);
        }
        if (skippedInvalid > 0) {
            detailParts.push(`${skippedInvalid.toLocaleString()} invalid row${skippedInvalid === 1 ? '' : 's'} skipped`);
        }
        return {
            kind: 'success',
            badge: 'Imported',
            provider,
            rows: result.success,
            skippedInvalidRows: skippedInvalid,
            primaryTable: importedTables.length > 0 ? importedTables[0].table : '',
            minDate: result.minDate || null,
            maxDate: result.maxDate || null,
            detail: detailParts.join(' · '),
            errorDetails: skippedInvalid > 0 ? errorDetails : []
        };
    }

    // 0 rows and 0 hard errors -> unsupported format, empty file, or no matching rows
    let badge = 'Skipped';
    if (result.reason === 'unknown_format' || /unknown file format/i.test(result.message || '')) {
        badge = 'Unsupported';
    } else if (result.reason === 'empty' || /empty/i.test(result.message || '')) {
        badge = 'Empty';
    } else if (result.reason === 'no_items' || /no valid items/i.test(result.message || '')) {
        badge = 'No Rows';
    }

    return {
        kind: 'warning',
        badge,
        provider,
        rows: 0,
        detail: result.message || 'No rows imported.'
    };
}

function createImportBatchWorker() {
    if (typeof Worker === 'undefined') return null;
    try {
        const worker = new Worker(new URL('../workers/import-worker.js', import.meta.url), { type: 'module' });
        let seq = 0;

        return {
            runBatch({ dbBytes, files, options, onEvent }) {
                return new Promise((resolve, reject) => {
                    const id = ++seq;
                    const transferables = [];
                    if (dbBytes && dbBytes.buffer instanceof ArrayBuffer && dbBytes.byteOffset === 0 && dbBytes.byteLength === dbBytes.buffer.byteLength) {
                        transferables.push(dbBytes.buffer);
                    }
                    for (const f of files) {
                        if (f.bytes instanceof Uint8Array && f.bytes.byteOffset === 0 && f.bytes.byteLength === f.bytes.buffer.byteLength) {
                            transferables.push(f.bytes.buffer);
                        }
                    }

                    const handleMessage = (e) => {
                        const msg = e.data || {};
                        if (msg.id !== id) return;
                        if (msg.type === 'batch-done') {
                            worker.removeEventListener('message', handleMessage);
                            worker.removeEventListener('error', handleError);
                            if (msg.ok) {
                                resolve(msg);
                            } else {
                                reject(new Error(msg.error || 'Worker batch import failed'));
                            }
                            return;
                        }
                        if (typeof onEvent === 'function') {
                            onEvent(msg, {
                                replyLocation(requestId, payload = {}) {
                                    worker.postMessage({
                                        id,
                                        action: 'provide-location',
                                        requestId,
                                        ...payload
                                    });
                                }
                            });
                        }
                    };

                    const handleError = (err) => {
                        worker.removeEventListener('message', handleMessage);
                        worker.removeEventListener('error', handleError);
                        reject(new Error(err && err.message ? err.message : 'Import worker failed'));
                    };

                    worker.addEventListener('message', handleMessage);
                    worker.addEventListener('error', handleError);
                    worker.postMessage({ id, action: 'import-batch', dbBytes, files, options }, transferables);
                });
            },
            terminate() {
                worker.terminate();
            }
        };
    } catch {
        return null;
    }
}

async function toWorkerFileDescriptors(files) {
    const descriptors = [];
    for (const file of files) {
        if (typeof Blob !== 'undefined' && file instanceof Blob) {
            descriptors.push({ name: file.name || 'file', blob: file });
        } else if (typeof Blob !== 'undefined' && file && file.blob instanceof Blob) {
            descriptors.push({ name: file.name || file.blob.name || 'file', blob: file.blob });
        } else if (file && typeof file.bytes === 'function') {
            descriptors.push({ name: file.name || 'file', bytes: await file.bytes() });
        } else if (file && typeof file.arrayBuffer === 'function') {
            descriptors.push({ name: file.name || 'file', bytes: new Uint8Array(await file.arrayBuffer()) });
        }
    }
    return descriptors;
}

export class ImportView extends HTMLElement {
    constructor() {
        super();
        this._activeFilter = 'all';
        this._unrecognizedFiles = new Map();
        this._retryableFiles = new Map();
        this._batchZipFiles = [];
        this._mapperState = null;
        this._onDocumentPaste = (e) => this.handleDocumentPaste(e);
    }

    connectedCallback() {
        document.addEventListener('paste', this._onDocumentPaste);
        this.render();
    }

    disconnectedCallback() {
        document.removeEventListener('paste', this._onDocumentPaste);
    }

    render() {
        const supportsFileSystem = 'showDirectoryPicker' in window;
        const isStandalone = !this.closest('raw-data-view');

        const supportedListHtml = `
            <details class="supported-sources-details" ${isStandalone ? 'open' : ''}>
                <summary class="supported-sources-summary">Supported data sources &amp; file formats</summary>
                <div class="supported-sources-list">
                    ${SUPPORTED_SOURCE_GROUPS.map(group => `
                        <div class="supported-source-block">
                            <h4>${escapeHtml(group.category)}</h4>
                            <ul>
                                ${group.sources.map(src => `
                                    <li><strong>${escapeHtml(src.name)}</strong> — <span>${escapeHtml(src.detail)}</span></li>
                                `).join('')}
                            </ul>
                        </div>
                    `).join('')}
                </div>
            </details>
        `;

        this.innerHTML = `
            <div class="import-container">
                <h1>Import Data</h1>
                <div class="card">
                    <h2>Import Data</h2>

                    <div id="import-dropzone" class="import-dropzone">
                        <div class="import-filter-container">
                            <label for="type-select">Type:</label>
                            <select id="type-select" class="select-input">
                                <option value="">(Auto-detect)</option>
                                <option value="energy">Energy</option>
                                <option value="finance">Finance</option>
                                <option value="health">Health</option>
                                <option value="music">Music</option>
                                <option value="calendar">Calendar</option>
                                <option value="location">Location</option>
                                <option value="social">Social</option>
                                <option value="water">Water</option>
                            </select>

                            <label for="provider-select">Provider:</label>
                            <select id="provider-select" class="select-input">
                                <option value="">(Auto-detect)</option>
                            </select>

                            <label for="skip-unchanged-checkbox" class="checkbox-label">
                                <input type="checkbox" id="skip-unchanged-checkbox">
                                Skip unchanged files
                            </label>
                        </div>

                        <div class="import-actions">
                            <div class="file-input-wrapper">
                                <input type="file" id="csv-input" multiple accesskey="f" class="file-input">
                            </div>
                            ${supportsFileSystem ? `
                                <span class="separator">or</span>
                                <button id="folder-btn" type="button" class="secondary-btn">Select Folder</button>
                            ` : ''}
                            <span class="separator">or</span>
                            <button id="map-custom-csv-btn" type="button" class="secondary-btn">Map Custom CSV…</button>
                            <input type="file" id="custom-csv-input" accept=".csv,.tsv,.txt,.gz" hidden>
                            <span class="separator">or</span>
                            <button id="paste-csv-btn" type="button" class="secondary-btn">Paste Sheet / CSV…</button>
                        </div>

                        <p class="import-drop-hint">Drop CSV, JSON, ICS, <code>.gz</code>, <code>.zip</code>, <code>.tar.gz</code> / <code>.tgz</code> archives, or folders — or copy cells from Google Sheets / CSV and press <kbd class="inline-kbd">${/Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '') ? '⌘V' : 'Ctrl+V'}</kbd> anywhere here.</p>
                    </div>

                    <div id="paste-csv-area" class="paste-csv-area" hidden></div>
                    <div id="custom-mapper-area" class="custom-mapper-area" hidden></div>

                    ${supportedListHtml}

                    <div id="status-area" class="import-status-area"></div>
                </div>
            </div>
        `;

        const input = this.querySelector('#csv-input');
        const customCsvBtn = this.querySelector('#map-custom-csv-btn');
        const customCsvInput = this.querySelector('#custom-csv-input');
        const folderBtn = this.querySelector('#folder-btn');
        const dropzone = this.querySelector('#import-dropzone');
        const typeSelect = this.querySelector('#type-select');
        const providerSelect = this.querySelector('#provider-select');

        const providers = {
            energy: [
                { value: 'pge', label: 'PG&E' },
                { value: 'tesla', label: 'Tesla' }
            ],
            finance: [
                { value: 'sfcu', label: 'SFCU' },
                { value: 'amex', label: 'American Express' },
                { value: 'sg', label: 'Société Générale' }
            ],
            health: [
                { value: 'cronometer', label: 'Cronometer' },
                { value: 'withings', label: 'Withings' }
            ],
            music: [
                { value: 'spotify', label: 'Spotify' }
            ],
            location: [
                { value: 'google_timeline', label: 'Google Timeline' }
            ],
            calendar: [
                { value: 'google_calendar', label: 'Google Calendar' }
            ],
            social: [
                { value: 'twitter', label: 'Twitter / X' }
            ],
            water: [
                { value: 'flume', label: 'Flume' }
            ]
        };

        const updateProviders = () => {
            const type = typeSelect.value;
            const currentProvider = providerSelect.value;

            providerSelect.innerHTML = '<option value="">(Auto-detect)</option>';

            const list = (type && providers[type]) ? [...providers[type]] : Object.values(providers).flat();
            list.push({ value: 'custom_csv', label: 'Custom CSV (Map columns…)' });
            list.forEach(p => {
                const option = document.createElement('option');
                option.value = p.value;
                option.textContent = p.label;
                providerSelect.appendChild(option);
            });

            if (currentProvider && list.some(p => p.value === currentProvider)) {
                providerSelect.value = currentProvider;
            }
        };

        updateProviders();
        typeSelect.addEventListener('change', updateProviders);
        input.addEventListener('change', (e) => {
            const selected = Array.from(e.target.files || []);
            e.target.value = '';
            this.handleFileSelection(selected);
        });

        if (customCsvBtn && customCsvInput) {
            customCsvBtn.addEventListener('click', () => customCsvInput.click());
            customCsvInput.addEventListener('change', (e) => {
                const file = e.target.files && e.target.files[0];
                e.target.value = '';
                if (file) {
                    this.closePastePanel();
                    this.openCustomCsvMapper(file);
                }
            });
        }

        const pasteCsvBtn = this.querySelector('#paste-csv-btn');
        if (pasteCsvBtn) {
            pasteCsvBtn.addEventListener('click', () => this.openPastePanel());
        }

        const statusArea = this.querySelector('#status-area');
        if (statusArea) {
            statusArea.addEventListener('click', (e) => {
                const validBtn = e.target.closest('[data-import-valid-file]');
                if (validBtn) {
                    const key = validBtn.dataset.importValidFile;
                    validBtn.disabled = true;
                    this.retryImportValidRows(key);
                    return;
                }
                const exploreBtn = e.target.closest('[data-explore-table]');
                if (exploreBtn) {
                    const targetTable = exploreBtn.dataset.exploreTable;
                    const minD = exploreBtn.dataset.minDate || '';
                    const maxD = exploreBtn.dataset.maxDate || '';
                    const picker = document.getElementById('global-date-picker');
                    if (picker && typeof picker.applyPreset === 'function' && picker.startDate && picker.endDate) {
                        if ((minD && minD < picker.startDate) || (maxD && maxD > picker.endDate)) {
                            const bounds = dataRepository.getDataDateBounds();
                            if (bounds && bounds.minDate && bounds.maxDate) {
                                picker.setDataBounds(bounds.minDate, bounds.maxDate);
                            }
                            picker.applyPreset('all');
                        }
                    }
                    const hostRawView = this.closest('raw-data-view');
                    if (hostRawView && typeof hostRawView.selectTable === 'function') {
                        hostRawView.selectTable(targetTable);
                    }
                    return;
                }
                const mapBtn = e.target.closest('[data-map-file]');
                if (!mapBtn) return;
                const key = mapBtn.dataset.mapFile;
                const fileObj = this._unrecognizedFiles.get(key);
                if (fileObj) {
                    this.openCustomCsvMapper(fileObj);
                }
            });
        }

        if (folderBtn) {
            folderBtn.addEventListener('click', () => this.handleFolderSelection());
        }

        if (dropzone) {
            this.setupDropzone(dropzone);
        }
    }

    setupDropzone(dropzone) {
        let dragDepth = 0;

        dropzone.addEventListener('dragenter', (e) => {
            e.preventDefault();
            dragDepth++;
            dropzone.classList.add('is-dragover');
        });

        dropzone.addEventListener('dragover', (e) => {
            e.preventDefault();
            if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
        });

        dropzone.addEventListener('dragleave', () => {
            dragDepth = Math.max(0, dragDepth - 1);
            if (dragDepth === 0) {
                dropzone.classList.remove('is-dragover');
            }
        });

        dropzone.addEventListener('drop', async (e) => {
            e.preventDefault();
            dragDepth = 0;
            dropzone.classList.remove('is-dragover');

            const dt = e.dataTransfer;
            if (!dt) return;

            const collected = [];
            if (dt.items && dt.items.length > 0 && typeof dt.items[0].webkitGetAsEntry === 'function') {
                const entries = [];
                for (let i = 0; i < dt.items.length; i++) {
                    const entry = dt.items[i].webkitGetAsEntry();
                    if (entry) entries.push(entry);
                }
                for (const entry of entries) {
                    await this.scanDroppedEntry(entry, '', collected);
                }
            } else if (dt.files && dt.files.length > 0) {
                for (const f of Array.from(dt.files)) {
                    collected.push(f);
                }
            }

            if (collected.length > 0) {
                collected.sort((a, b) => compareArchiveEntryOrder(a.name, b.name));
                const providerSelect = this.querySelector('#provider-select');
                if (providerSelect && providerSelect.value === 'custom_csv') {
                    await this.openCustomCsvMapper(collected[0]);
                } else {
                    await this.processFiles(collected);
                }
            }
        });
    }

    async scanDroppedEntry(entry, prefix, fileList) {
        const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isFile) {
            if (!isSupportedArchiveEntry(relPath) && !isArchiveFilename(relPath)) {
                return;
            }
            const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
            fileList.push({
                name: relPath,
                blob: file,
                arrayBuffer: () => file.arrayBuffer()
            });
        } else if (entry.isDirectory) {
            const reader = entry.createReader();
            while (true) {
                const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
                if (!batch || batch.length === 0) break;
                for (const child of batch) {
                    await this.scanDroppedEntry(child, relPath, fileList);
                }
            }
        }
    }

    async handleFileSelection(fileList) {
        if (!fileList || fileList.length === 0) return;
        this.closePastePanel();
        const arr = Array.from(fileList);
        const providerSelect = this.querySelector('#provider-select');
        if (providerSelect && providerSelect.value === 'custom_csv') {
            await this.openCustomCsvMapper(arr[0]);
            return;
        }
        await this.processFiles(arr);
    }

    handleDocumentPaste(e) {
        if (!this.isConnected) return;
        if (document.querySelector('dialog[open]')) return;
        const modal = document.getElementById('modal-overlay');
        if (modal && !modal.classList.contains('hidden')) return;

        const active = document.activeElement;
        if (active && active.id === 'paste-csv-textarea') return;
        if (active && (
            active.tagName === 'INPUT' ||
            active.tagName === 'TEXTAREA' ||
            active.tagName === 'SELECT' ||
            active.isContentEditable
        )) {
            return;
        }

        const clip = e.clipboardData;
        if (!clip) return;

        const plainText = clip.getData('text/plain') || '';
        const htmlText = clip.getData('text/html') || '';

        if (!plainText.trim() && !htmlText.trim() && clip.files && clip.files.length > 0) {
            e.preventDefault();
            this.handleFileSelection(clip.files);
            return;
        }

        const extracted = CSVParser.extractPastedText({ plainText, htmlText });
        if (!extracted || !extracted.trim()) return;

        e.preventDefault();
        const providerSelect = this.querySelector('#provider-select');
        const hasExplicitBuiltin = Boolean(
            providerSelect &&
            providerSelect.value &&
            providerSelect.value !== 'custom_csv'
        );
        this.submitPastedContent(extracted, {
            mode: hasExplicitBuiltin ? 'auto' : 'map'
        });
    }

    _buildPastedFile(rawText, labelName = '') {
        const trimmed = String(rawText || '').trim();
        let ext = '.csv';
        if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('window.YTD.')) {
            ext = '.json';
        } else if (trimmed.startsWith('BEGIN:VCALENDAR')) {
            ext = '.ics';
        }

        const cleanLabel = String(labelName || '').trim().replace(/[/\\]+/g, '-');
        let fileName;
        if (cleanLabel) {
            fileName = /\.(?:csv|tsv|txt|json|ics)$/i.test(cleanLabel) ? cleanLabel : `${cleanLabel}${ext}`;
        } else {
            fileName = ext === '.json'
                ? 'pasted-data.json'
                : (ext === '.ics' ? 'pasted-calendar.ics' : 'pasted.csv');
        }

        const file = new File([rawText], fileName, { type: 'text/plain' });
        file._pastedText = rawText;
        file._pastedLabel = cleanLabel;
        return file;
    }

    openPastePanel({ initialText = '', initialLabel = '' } = {}) {
        const pasteArea = this.querySelector('#paste-csv-area');
        if (!pasteArea) return;

        this.closeCustomCsvMapper();
        pasteArea.hidden = false;

        const canReadClipboard = Boolean(
            typeof navigator !== 'undefined' &&
            navigator.clipboard &&
            typeof navigator.clipboard.readText === 'function'
        );

        pasteArea.innerHTML = `
            <div class="custom-mapper-card paste-csv-card">
                <div class="custom-mapper-header">
                    <div class="custom-mapper-title-group">
                        <h3>Paste Google Sheet or CSV</h3>
                        <span class="custom-mapper-sub">
                            Select cells in Google Sheets or Excel (including the header row), copy, and paste below — or paste raw CSV / TSV text.
                        </span>
                    </div>
                    <div class="custom-mapper-header-actions">
                        ${canReadClipboard ? '<button type="button" id="paste-read-clipboard-btn" class="secondary-btn text-small">Paste from Clipboard</button>' : ''}
                        <button type="button" id="paste-cancel-btn" class="secondary-btn text-small">Cancel</button>
                    </div>
                </div>

                <div class="paste-name-row">
                    <label for="paste-name-input">Name / Source (optional)</label>
                    <input type="text" id="paste-name-input" class="text-input"
                        value="${escapeHtml(initialLabel)}"
                        placeholder="e.g. dive-log, hilo-solar">
                </div>

                <textarea id="paste-csv-textarea" class="paste-csv-textarea" rows="8"
                    aria-label="Google Sheet or CSV content"
                    placeholder="Date&#9;Spot&#9;Depth (m)&#9;Time (min)&#10;2025-08-18&#9;Blue Corner&#9;28.4&#9;48"
                    spellcheck="false">${escapeHtml(initialText)}</textarea>

                <div class="custom-mapper-footer">
                    <span id="paste-status-hint" class="mapper-validation-msg"></span>
                    <div class="paste-footer-actions">
                        <button type="button" id="paste-auto-import-btn" class="secondary-btn">Auto-Detect &amp; Import</button>
                        <button type="button" id="paste-map-btn" class="primary-btn">Map Columns &amp; Preview</button>
                    </div>
                </div>
            </div>
        `;

        const textarea = pasteArea.querySelector('#paste-csv-textarea');
        const nameInput = pasteArea.querySelector('#paste-name-input');
        const statusHint = pasteArea.querySelector('#paste-status-hint');
        const autoBtn = pasteArea.querySelector('#paste-auto-import-btn');
        const mapBtn = pasteArea.querySelector('#paste-map-btn');
        const cancelBtn = pasteArea.querySelector('#paste-cancel-btn');
        const clipBtn = pasteArea.querySelector('#paste-read-clipboard-btn');

        const updatePasteStatus = () => {
            const val = textarea.value;
            const trimmed = val.trim();
            if (!trimmed) {
                statusHint.className = 'mapper-validation-msg';
                statusHint.textContent = 'Waiting for pasted spreadsheet cells or CSV text…';
                autoBtn.disabled = true;
                mapBtn.disabled = true;
                return;
            }

            const lines = trimmed.split(/\r?\n/).filter(l => l.trim() !== '');
            const isJsonOrIcs = trimmed.startsWith('{') || trimmed.startsWith('[') ||
                trimmed.startsWith('window.YTD.') || trimmed.startsWith('BEGIN:VCALENDAR');
            const delim = isJsonOrIcs ? null : CSVParser.detectDelimiter(trimmed);
            const formatDesc = isJsonOrIcs
                ? (trimmed.startsWith('BEGIN:VCALENDAR') ? 'iCalendar (.ics)' : 'JSON')
                : (delim === '\t'
                    ? 'Google Sheets / TSV (tab-separated)'
                    : (delim === ';' ? 'CSV (semicolon-separated)' : 'CSV (comma-separated)'));

            if (!isJsonOrIcs && lines.length < 2) {
                statusHint.className = 'mapper-validation-msg is-warning';
                statusHint.textContent = 'Include both a header row and at least 1 data row.';
                autoBtn.disabled = true;
                mapBtn.disabled = true;
                return;
            }

            statusHint.className = 'mapper-validation-msg is-ready';
            statusHint.textContent = `${lines.length.toLocaleString()} lines ready · ${formatDesc}`;
            autoBtn.disabled = false;
            mapBtn.disabled = isJsonOrIcs;
        };

        textarea.addEventListener('input', updatePasteStatus);
        textarea.addEventListener('paste', (e) => {
            const clip = e.clipboardData;
            if (!clip) return;
            const plainText = clip.getData('text/plain') || '';
            const htmlText = clip.getData('text/html') || '';
            const extracted = CSVParser.extractPastedText({ plainText, htmlText });
            if (extracted && extracted !== plainText) {
                e.preventDefault();
                textarea.value = extracted;
                updatePasteStatus();
            }
        });

        if (clipBtn) {
            clipBtn.addEventListener('click', async () => {
                try {
                    const clipText = await navigator.clipboard.readText();
                    if (clipText) {
                        textarea.value = clipText;
                        updatePasteStatus();
                    }
                } catch {
                    statusHint.className = 'mapper-validation-msg is-warning';
                    statusHint.textContent = 'Clipboard permission blocked — press Ctrl+V / ⌘V inside the text box.';
                    textarea.focus();
                }
            });
        }

        cancelBtn.addEventListener('click', () => this.closePastePanel());
        mapBtn.addEventListener('click', () => {
            this.submitPastedContent(textarea.value, {
                labelName: nameInput ? nameInput.value : '',
                mode: 'map'
            });
        });
        autoBtn.addEventListener('click', () => {
            this.submitPastedContent(textarea.value, {
                labelName: nameInput ? nameInput.value : '',
                mode: 'auto'
            });
        });

        updatePasteStatus();
        requestAnimationFrame(() => textarea.focus());
    }

    closePastePanel() {
        const pasteArea = this.querySelector('#paste-csv-area');
        if (pasteArea) {
            pasteArea.hidden = true;
            pasteArea.innerHTML = '';
        }
    }

    async submitPastedContent(rawText, { labelName = '', mode = 'map' } = {}) {
        const text = String(rawText || '');
        if (!text.trim()) return;

        const file = this._buildPastedFile(text, labelName);
        this.closePastePanel();

        if (file.name.endsWith('.json') || file.name.endsWith('.ics')) {
            await this.processFiles([file]);
            return;
        }

        if (mode === 'auto') {
            const providerSelect = this.querySelector('#provider-select');
            const chosenProvider = (providerSelect && providerSelect.value !== 'custom_csv')
                ? providerSelect.value
                : '';
            const probe = await DataImporter.parseAndMap(file.name, text, { provider: chosenProvider });
            if (probe && !probe.abortedResult) {
                await this.processFiles([file]);
                return;
            }
            // Fall through directly into interactive Column Mapper if no built-in provider matched
        }

        await this.openCustomCsvMapper(file, { fromPaste: true });
    }

    async _readRawFileBytes(file) {
        if (file instanceof Uint8Array) return file;
        if (typeof file.bytes === 'function') return await file.bytes();
        if (file.blob && typeof file.blob.arrayBuffer === 'function') {
            return new Uint8Array(await file.blob.arrayBuffer());
        }
        if (typeof file.arrayBuffer === 'function') {
            return new Uint8Array(await file.arrayBuffer());
        }
        throw new Error('Could not read selected CSV file.');
    }

    async openCustomCsvMapper(file, { delimiter = 'auto', fromPaste = false } = {}) {
        const mapperArea = this.querySelector('#custom-mapper-area');
        const typeSelect = this.querySelector('#type-select');
        if (!mapperArea || !file) return;

        this.closePastePanel();
        mapperArea.hidden = false;
        mapperArea.innerHTML = '<div class="import-loading-container">Analyzing CSV columns and types…</div>';

        try {
            const rawBytes = await this._readRawFileBytes(file);
            const { filename: effectiveName, text } = await decodeImportBytes(rawBytes, file.name || 'custom.csv');
            const preferredType = typeSelect ? typeSelect.value : '';
            const analysis = analyzeCustomCsv(text, {
                filename: effectiveName,
                preferredType,
                delimiter
            });

            if (analysis.headers.length === 0 || analysis.totalRows === 0) {
                mapperArea.innerHTML = `
                    <div class="import-callout is-error" role="alert">
                        <div class="import-callout-header">Could not map ${escapeHtml(file.name || effectiveName)}</div>
                        <p>No tabular headers or data rows were found in this file.</p>
                    </div>
                `;
                return;
            }

            const savedTemplate = loadSavedCsvMapping(analysis.headers);
            const useSaved = Boolean(
                savedTemplate &&
                getCustomCsvTableMeta(savedTemplate.table) &&
                (!preferredType || getCustomCsvTableMeta(savedTemplate.table)?.category === preferredType)
            );

            const activeTable = useSaved ? savedTemplate.table : analysis.bestTable;
            const initialMap = useSaved
                ? { ...suggestColumnMapping(activeTable, analysis.columns), ...savedTemplate.columnMap }
                : analysis.suggestedColumnMap;

            this._mapperState = {
                file,
                fromPaste: Boolean(fromPaste || (file && file._pastedText !== undefined)),
                rawText: text,
                filename: file.name || effectiveName,
                delimiterMode: delimiter,
                detectedDelimiter: analysis.delimiter,
                headers: analysis.headers,
                totalRows: analysis.totalRows,
                sampleRows: analysis.sampleRows,
                columns: analysis.columns,
                detectedDateOrder: analysis.detectedDateOrder,
                table: activeTable,
                isAutoDetectedTable: !useSaved && analysis.isAutoConfident,
                restoredFromSaved: useSaved,
                dateOrder: useSaved ? (savedTemplate.dateOrder || 'auto') : 'auto',
                defaultCurrency: useSaved ? (savedTemplate.defaultCurrency || analysis.detectedCurrency) : analysis.detectedCurrency,
                accountName: useSaved ? (savedTemplate.accountName || '') : '',
                defaultLocation: useSaved ? (savedTemplate.defaultLocation || '') : '',
                source: analysis.suggestedSource,
                columnMap: initialMap
            };

            this.renderCustomCsvMapper();
            if (typeof mapperArea.scrollIntoView === 'function') {
                mapperArea.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            }
        } catch (err) {
            mapperArea.innerHTML = `
                <div class="import-callout is-error" role="alert">
                    <div class="import-callout-header">Failed to analyze CSV</div>
                    <p>${escapeHtml(err.message || String(err))}</p>
                </div>
            `;
        }
    }

    closeCustomCsvMapper() {
        this._mapperState = null;
        const mapperArea = this.querySelector('#custom-mapper-area');
        if (mapperArea) {
            mapperArea.hidden = true;
            mapperArea.innerHTML = '';
        }
    }

    renderCustomCsvMapper() {
        const mapperArea = this.querySelector('#custom-mapper-area');
        const st = this._mapperState;
        if (!mapperArea || !st) return;

        const meta = getCustomCsvTableMeta(st.table);
        const groupsMap = new Map();
        for (const tbl of CUSTOM_CSV_TABLES) {
            if (!groupsMap.has(tbl.group)) groupsMap.set(tbl.group, []);
            groupsMap.get(tbl.group).push(tbl);
        }

        const tableOptionsHtml = Array.from(groupsMap.entries()).map(([groupName, tables]) => `
            <optgroup label="${escapeHtml(groupName)}">
                ${tables.map(t => `<option value="${escapeHtml(t.table)}"${t.table === st.table ? ' selected' : ''}>${escapeHtml(t.label)}</option>`).join('')}
            </optgroup>
        `).join('');

        const delimLabel = st.detectedDelimiter === ';'
            ? 'Semicolon (;)'
            : (st.detectedDelimiter === '\t' ? 'Tab (TSV)' : 'Comma (,)');
        const autoDateHint = st.detectedDateOrder === 'dmy'
            ? 'Auto (detected DD/MM/YYYY)'
            : (st.detectedDateOrder === 'mdy' ? 'Auto (detected MM/DD/YYYY)' : 'Auto (ISO / US)');

        const isFinance = st.table === 'transactions' || st.table === 'balances';
        const isEnergy = st.table === 'electricity_hourly' || st.table === 'gas_daily' || st.table === 'water_daily';
        const existingAccounts = (isFinance && dbService.driver && typeof dataRepository.getFinanceAccounts === 'function')
            ? dataRepository.getFinanceAccounts()
            : [];
        const existingEnergyLocations = (isEnergy && dbService.driver && typeof dataRepository.getEnergyLocations === 'function')
            ? dataRepository.getEnergyLocations()
            : [];
        const hasOverflow = Boolean(meta && meta.overflowCol);
        const allUnmappedAreExtra = hasOverflow && st.columns.some(c => st.columnMap[c.header] === '_extra');

        const statusBadge = st.restoredFromSaved
            ? '<span class="mapper-detect-badge is-saved">Restored saved mapping</span>'
            : (st.isAutoDetectedTable
                ? '<span class="mapper-detect-badge is-auto">Auto-detected type</span>'
                : '<span class="mapper-detect-badge">Manual selection</span>');

        const columnRowsHtml = st.columns.map((col, idx) => {
            const selectedKey = st.columnMap[col.header] || '';
            const samplePills = col.samples.length > 0
                ? col.samples.map(s => `<code class="mapper-sample-pill" title="${escapeHtml(s)}">${escapeHtml(s.length > 34 ? s.slice(0, 33) + '…' : s)}</code>`).join(' ')
                : '<span class="text-muted"><em>(all empty)</em></span>';

            const fieldOpts = (meta ? meta.fields : [])
                .filter(f => !f.schemaOnly || selectedKey === f.key)
                .map(f => {
                    const reqMark = f.required ? ' *' : '';
                    return `<option value="${escapeHtml(f.key)}"${selectedKey === f.key ? ' selected' : ''}>${escapeHtml(f.label + reqMark)}</option>`;
                }).join('');

            return `
                <tr>
                    <td class="mapper-col-name">${escapeHtml(col.header)}</td>
                    <td><span class="mapper-type-badge is-${escapeHtml(col.inferredType)}">${escapeHtml(col.typeLabel)}</span></td>
                    <td class="mapper-samples-cell"><div class="mapper-samples-list">${samplePills}</div></td>
                    <td class="mapper-target-cell">
                        <select class="select-input mapper-field-select" data-col-index="${idx}" aria-label="Map column ${escapeHtml(col.header)}">
                            <option value=""${selectedKey === '' ? ' selected' : ''}>(Do not import)</option>
                            ${fieldOpts}
                        </select>
                    </td>
                </tr>
            `;
        }).join('');

        mapperArea.innerHTML = `
            <div class="custom-mapper-card">
                <div class="custom-mapper-header">
                    <div class="custom-mapper-title-group">
                        <h3>Map CSV Columns — ${escapeHtml(splitFilePath(st.filename).base)}</h3>
                        <span class="custom-mapper-sub">
                            ${st.totalRows.toLocaleString()} row${st.totalRows === 1 ? '' : 's'} · ${st.headers.length} columns · ${escapeHtml(delimLabel)}
                        </span>
                    </div>
                    <div class="custom-mapper-header-actions">
                        ${st.fromPaste ? '<button type="button" id="mapper-edit-paste-btn" class="secondary-btn text-small">Edit Pasted Text</button>' : ''}
                        ${st.restoredFromSaved ? '<button type="button" id="mapper-reset-auto-btn" class="secondary-btn text-small">Reset to Auto</button>' : ''}
                        <button type="button" id="mapper-cancel-btn" class="secondary-btn text-small">Cancel</button>
                    </div>
                </div>

                <div class="custom-mapper-config">
                    <div class="mapper-config-field mapper-config-wide">
                        <label for="mapper-table-select">
                            Target Data Type ${statusBadge}
                        </label>
                        <select id="mapper-table-select" class="select-input">${tableOptionsHtml}</select>
                    </div>

                    <div class="mapper-config-field">
                        <label for="mapper-date-order">Date Format</label>
                        <select id="mapper-date-order" class="select-input">
                            <option value="auto"${st.dateOrder === 'auto' ? ' selected' : ''}>${escapeHtml(autoDateHint)}</option>
                            <option value="ymd"${st.dateOrder === 'ymd' ? ' selected' : ''}>YYYY-MM-DD</option>
                            <option value="mdy"${st.dateOrder === 'mdy' ? ' selected' : ''}>MM/DD/YYYY (US)</option>
                            <option value="dmy"${st.dateOrder === 'dmy' ? ' selected' : ''}>DD/MM/YYYY (EU)</option>
                        </select>
                    </div>

                    <div class="mapper-config-field">
                        <label for="mapper-delimiter-select">Delimiter</label>
                        <select id="mapper-delimiter-select" class="select-input">
                            <option value="auto"${st.delimiterMode === 'auto' ? ' selected' : ''}>Auto (${escapeHtml(delimLabel)})</option>
                            <option value=","${st.delimiterMode === ',' ? ' selected' : ''}>Comma (,)</option>
                            <option value=";"${st.delimiterMode === ';' ? ' selected' : ''}>Semicolon (;)</option>
                            <option value="\t"${st.delimiterMode === '\t' ? ' selected' : ''}>Tab (TSV)</option>
                        </select>
                    </div>

                    <div class="mapper-config-field">
                        <label for="mapper-source-input">Source Tag</label>
                        <input type="text" id="mapper-source-input" class="text-input" value="${escapeHtml(st.source)}" placeholder="custom_csv">
                    </div>

                    ${isFinance ? `
                        <div class="mapper-config-field">
                            <label for="mapper-currency-input">Default Currency</label>
                            <input type="text" id="mapper-currency-input" class="text-input" maxlength="3" value="${escapeHtml(st.defaultCurrency)}" placeholder="USD">
                        </div>
                        <div class="mapper-config-field">
                            <label for="mapper-account-input">Account Name</label>
                            <input type="text" id="mapper-account-input" class="text-input" list="mapper-accounts-datalist"
                                value="${escapeHtml(st.accountName)}" placeholder="e.g. Amex, SG Checking">
                            <datalist id="mapper-accounts-datalist">
                                ${existingAccounts.map(name => `<option value="${escapeHtml(name)}"></option>`).join('')}
                            </datalist>
                        </div>
                    ` : ''}

                    ${isEnergy ? `
                        <div class="mapper-config-field">
                            <label for="mapper-location-input">Location / Address</label>
                            <input type="text" id="mapper-location-input" class="text-input" list="mapper-locations-datalist"
                                value="${escapeHtml(st.defaultLocation || '')}" placeholder="e.g. 123 Main St (prompts if blank)">
                            <datalist id="mapper-locations-datalist">
                                ${existingEnergyLocations.map(loc => `<option value="${escapeHtml(loc)}"></option>`).join('')}
                            </datalist>
                        </div>
                    ` : ''}
                </div>

                ${hasOverflow ? `
                    <div class="custom-mapper-extra-toggle">
                        <label class="checkbox-label">
                            <input type="checkbox" id="mapper-preserve-extra-cb"${allUnmappedAreExtra ? ' checked' : ''}>
                            Preserve unmapped columns in <code>${escapeHtml(meta.overflowCol)}</code>
                        </label>
                    </div>
                ` : ''}

                <div class="table-wrapper custom-mapper-table-wrap">
                    <table class="data-table custom-mapper-table">
                        <thead>
                            <tr>
                                <th scope="col" width="22%">CSV Column</th>
                                <th scope="col" width="14%">Detected Type</th>
                                <th scope="col" width="32%">Sample Values</th>
                                <th scope="col" width="32%">Map To Field</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${columnRowsHtml}
                        </tbody>
                    </table>
                </div>

                <div id="mapper-preview-box" class="custom-mapper-preview"></div>

                <div class="custom-mapper-footer">
                    <span id="mapper-validation-msg" class="mapper-validation-msg"></span>
                    <button type="button" id="mapper-import-btn" class="primary-btn">Import Mapped Rows</button>
                </div>
            </div>
        `;

        this._bindCustomCsvMapperEvents();
        this._updateCustomCsvPreview();
    }

    _bindCustomCsvMapperEvents() {
        const mapperArea = this.querySelector('#custom-mapper-area');
        const st = this._mapperState;
        if (!mapperArea || !st) return;

        const cancelBtn = mapperArea.querySelector('#mapper-cancel-btn');
        if (cancelBtn) cancelBtn.addEventListener('click', () => this.closeCustomCsvMapper());

        const editPasteBtn = mapperArea.querySelector('#mapper-edit-paste-btn');
        if (editPasteBtn) {
            editPasteBtn.addEventListener('click', () => {
                this.openPastePanel({
                    initialText: st.rawText,
                    initialLabel: (st.file && st.file._pastedLabel) || ''
                });
            });
        }

        const resetBtn = mapperArea.querySelector('#mapper-reset-auto-btn');
        if (resetBtn) {
            resetBtn.addEventListener('click', () => {
                const fresh = analyzeCustomCsv(st.rawText, {
                    filename: st.filename,
                    delimiter: st.delimiterMode
                });
                st.table = fresh.bestTable;
                st.isAutoDetectedTable = fresh.isAutoConfident;
                st.restoredFromSaved = false;
                st.dateOrder = 'auto';
                st.defaultCurrency = fresh.detectedCurrency;
                st.source = fresh.suggestedSource;
                st.columnMap = fresh.suggestedColumnMap;
                this.renderCustomCsvMapper();
            });
        }

        const tableSelect = mapperArea.querySelector('#mapper-table-select');
        if (tableSelect) {
            tableSelect.addEventListener('change', (e) => {
                st.table = e.target.value;
                st.isAutoDetectedTable = false;
                st.restoredFromSaved = false;
                st.columnMap = suggestColumnMapping(st.table, st.columns);
                this.renderCustomCsvMapper();
            });
        }

        const delimSelect = mapperArea.querySelector('#mapper-delimiter-select');
        if (delimSelect) {
            delimSelect.addEventListener('change', (e) => {
                this.openCustomCsvMapper(st.file, { delimiter: e.target.value });
            });
        }

        const dateOrderSelect = mapperArea.querySelector('#mapper-date-order');
        if (dateOrderSelect) {
            dateOrderSelect.addEventListener('change', (e) => {
                st.dateOrder = e.target.value;
                this._updateCustomCsvPreview();
            });
        }

        const sourceInput = mapperArea.querySelector('#mapper-source-input');
        if (sourceInput) {
            sourceInput.addEventListener('input', (e) => {
                st.source = e.target.value;
                this._updateCustomCsvPreview();
            });
        }

        const curInput = mapperArea.querySelector('#mapper-currency-input');
        if (curInput) {
            curInput.addEventListener('input', (e) => {
                st.defaultCurrency = e.target.value.toUpperCase();
                this._updateCustomCsvPreview();
            });
        }

        const acctInput = mapperArea.querySelector('#mapper-account-input');
        if (acctInput) {
            acctInput.addEventListener('input', (e) => {
                st.accountName = e.target.value;
                this._updateCustomCsvPreview();
            });
        }

        const locInput = mapperArea.querySelector('#mapper-location-input');
        if (locInput) {
            locInput.addEventListener('input', (e) => {
                st.defaultLocation = e.target.value;
                this._updateCustomCsvPreview();
            });
        }

        const extraCb = mapperArea.querySelector('#mapper-preserve-extra-cb');
        if (extraCb) {
            extraCb.addEventListener('change', (e) => {
                const keepExtra = e.target.checked;
                st.columns.forEach((col, idx) => {
                    const current = st.columnMap[col.header] || '';
                    if (keepExtra && current === '' && col.inferredType !== 'empty') {
                        st.columnMap[col.header] = '_extra';
                    } else if (!keepExtra && current === '_extra') {
                        st.columnMap[col.header] = '';
                    }
                    const sel = mapperArea.querySelector(`.mapper-field-select[data-col-index="${idx}"]`);
                    if (sel) sel.value = st.columnMap[col.header] || '';
                });
                this._updateCustomCsvPreview();
            });
        }

        mapperArea.querySelectorAll('.mapper-field-select').forEach(sel => {
            sel.addEventListener('change', (e) => {
                const idx = Number(sel.dataset.colIndex);
                const col = st.columns[idx];
                if (!col) return;
                st.columnMap[col.header] = e.target.value;
                this._updateCustomCsvPreview();
            });
        });

        const importBtn = mapperArea.querySelector('#mapper-import-btn');
        if (importBtn) {
            importBtn.addEventListener('click', async () => {
                const config = this._buildCurrentMappingConfig();
                const check = validateCustomCsvMapping(config);
                if (!check.valid) return;

                saveCsvMappingTemplate(st.headers, config);
                const targetFile = st.file;
                this.closeCustomCsvMapper();

                const providerSelect = this.querySelector('#provider-select');
                if (providerSelect && providerSelect.value === 'custom_csv') {
                    providerSelect.value = '';
                }
                await this.processFiles([targetFile], { customMapping: config });
            });
        }
    }

    _buildCurrentMappingConfig() {
        const st = this._mapperState;
        return {
            table: st.table,
            delimiter: st.delimiterMode || 'auto',
            dateOrder: st.dateOrder || 'auto',
            defaultCurrency: (st.defaultCurrency || 'USD').trim().toUpperCase() || 'USD',
            accountName: (st.accountName || '').trim(),
            defaultLocation: (st.defaultLocation || '').trim(),
            source: (st.source || 'custom_csv').trim() || 'custom_csv',
            columnMap: { ...st.columnMap }
        };
    }

    _updateCustomCsvPreview() {
        const mapperArea = this.querySelector('#custom-mapper-area');
        const st = this._mapperState;
        if (!mapperArea || !st) return;

        const previewBox = mapperArea.querySelector('#mapper-preview-box');
        const msgEl = mapperArea.querySelector('#mapper-validation-msg');
        const importBtn = mapperArea.querySelector('#mapper-import-btn');
        if (!previewBox || !msgEl || !importBtn) return;

        const config = this._buildCurrentMappingConfig();
        const check = validateCustomCsvMapping(config);

        if (!check.valid) {
            importBtn.disabled = true;
            msgEl.className = 'mapper-validation-msg is-warning';
            msgEl.textContent = check.reason;
            previewBox.innerHTML = '';
            return;
        }

        const previewMapped = mapCustomCsvRows(st.sampleRows, config);
        if (previewMapped.items.length === 0) {
            importBtn.disabled = true;
            msgEl.className = 'mapper-validation-msg is-error';
            msgEl.textContent = 'No sample rows produced valid records — check your Date Format or mapped columns.';
            previewBox.innerHTML = '';
            return;
        }

        importBtn.disabled = false;
        const meta = getCustomCsvTableMeta(config.table);
        msgEl.className = 'mapper-validation-msg is-ready';
        msgEl.textContent = `Ready to import into ${meta ? meta.table : config.table} (source: "${config.source}")`;

        const previewItems = previewMapped.items.slice(0, 4);
        const displayCols = [];
        const seenCols = new Set();
        for (const item of previewItems) {
            for (const k of Object.keys(item)) {
                if (k === 'source' || k.startsWith('_') || seenCols.has(k)) continue;
                seenCols.add(k);
                displayCols.push(k);
            }
        }

        const formatPreviewCell = (col, val, row) => {
            if (val === null || val === undefined) return '';
            if (col === 'timestamp' || col.endsWith('_timestamp')) {
                return formatLocalDateTime(Number(val)) ?? String(val);
            }
            if ((col === 'amount_cents' || col === 'balance_cents') && typeof val === 'number') {
                const cur = (row.currency || config.defaultCurrency || 'USD').toUpperCase();
                return `${minorUnitsToMajor(val, cur)} (${val} minor)`;
            }
            const s = String(val);
            return s.length > 48 ? s.slice(0, 47) + '…' : s;
        };

        previewBox.innerHTML = `
            <div class="mapper-preview-header">
                Preview (${previewItems.length} of ${st.totalRows.toLocaleString()} rows${previewMapped.errorCount > 0 ? ` · ${previewMapped.errorCount} sample row${previewMapped.errorCount === 1 ? '' : 's'} skipped` : ''})
            </div>
            ${previewMapped.errorDetails && previewMapped.errorDetails.length > 0
                ? renderRowErrorListHtml(previewMapped.errorDetails, previewMapped.errorCount, { inlineLimit: 2 })
                : ''}
            <div class="table-wrapper">
                <table class="generic-table mapper-preview-table">
                    <thead>
                        <tr>${displayCols.map(c => `<th>${escapeHtml(c)}</th>`).join('')}</tr>
                    </thead>
                    <tbody>
                        ${previewItems.map(row => `
                            <tr>
                                ${displayCols.map(c => `<td>${escapeHtml(formatPreviewCell(c, row[c], row))}</td>`).join('')}
                            </tr>
                        `).join('')}
                    </tbody>
                </table>
            </div>
        `;
    }

    async handleFolderSelection() {
        try {
            const dirHandle = await window.showDirectoryPicker();
            const files = [];

            const status = this.querySelector('#status-area');
            status.innerHTML = '<div class="import-loading-container">Scanning directory…</div>';

            await this.scanDirectory(dirHandle, '', files);

            if (files.length === 0) {
                status.innerHTML = '<div class="import-log-warning import-log-item">No supported data files found in selected folder.</div>';
                return;
            }

            files.sort((a, b) => compareArchiveEntryOrder(a.name, b.name));
            await this.processFiles(files);
        } catch (err) {
            if (err.name !== 'AbortError') {
                console.error('Folder selection failed:', err);
                const status = this.querySelector('#status-area');
                status.innerHTML = `<div class="import-log-error import-log-item" role="alert">Folder selection failed: ${escapeHtml(err.message)}</div>`;
            }
        }
    }

    async scanDirectory(dirHandle, prefix, fileList) {
        for await (const entry of dirHandle.values()) {
            const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
            if (entry.kind === 'file') {
                if (!isSupportedArchiveEntry(relPath) && !isArchiveFilename(relPath)) {
                    continue;
                }
                try {
                    const file = await entry.getFile();
                    fileList.push({
                        name: relPath,
                        blob: file,
                        arrayBuffer: () => file.arrayBuffer()
                    });
                } catch (e) {
                    console.warn(`Failed to access file ${relPath}`, e);
                }
            } else if (entry.kind === 'directory') {
                await this.scanDirectory(entry, relPath, fileList);
            }
        }
    }

    /**
     * Prompts the user with a modal `<dialog>` when an energy or water export (e.g. Tesla, Flume,
     * or custom CSV) has no embedded service address. Offers quick-pick chips for any existing
     * property locations in the database plus free-text entry for a new address/site name.
     */
    promptForEnergyLocation({
        filename = '',
        importerName = '',
        importerSource = '',
        detectedLocation = '',
        knownLocations = [],
        remainingFiles = 0
    } = {}) {
        return new Promise((resolve) => {
            const { dir, base } = splitFilePath(filename || 'file');
            const providerLabel = formatProviderLabel(importerSource || importerName);
            const fileLoc = DataImporter.normalizeEnergyLocation(detectedLocation);
            const cleanKnown = Array.isArray(knownLocations)
                ? knownLocations.map(l => DataImporter.normalizeEnergyLocation(l)).filter(Boolean)
                : [];
            const defaultLoc = (!fileLoc && cleanKnown.length > 0) ? cleanKnown[0] : '';
            const descBodyHtml = fileLoc
                ? (cleanKnown.length > 0
                    ? `contains location <code>${escapeHtml(fileLoc)}</code>, which did not match any existing location. Select an existing property location or enter a new address so energy and water charts group it accurately.`
                    : `contains location <code>${escapeHtml(fileLoc)}</code>. Enter the property address or location name to save it under so energy and water charts group it accurately.`)
                : 'does not include a service address. Select an existing property location or enter a new address so energy and water charts group it accurately.';

            const dialog = document.createElement('dialog');
            dialog.className = 'import-location-dialog';
            dialog.setAttribute('aria-labelledby', 'import-loc-dialog-title');

            dialog.innerHTML = `
                <form id="import-loc-form" class="import-location-dialog-body" novalidate>
                    <div class="import-location-dialog-header">
                        <h3 id="import-loc-dialog-title">Property Location Required</h3>
                    </div>
                    <p class="import-location-dialog-desc">
                        <strong>${escapeHtml(base)}</strong>${dir ? ` <span class="text-muted">(${escapeHtml(dir)})</span>` : ''}${providerLabel ? ` · <span class="import-provider-badge">${escapeHtml(providerLabel)}</span>` : ''}
                        ${descBodyHtml}
                    </p>

                    ${cleanKnown.length > 0 ? `
                        <div class="import-location-known-group">
                            <span class="import-location-known-label">Existing locations in database</span>
                            <div class="import-location-chips" role="group" aria-label="Existing property locations">
                                ${cleanKnown.map((loc, idx) => `
                                    <button type="button"
                                        class="import-location-chip${loc === defaultLoc ? ' is-selected' : ''}"
                                        data-loc-index="${idx}">${escapeHtml(loc)}</button>
                                `).join('')}
                            </div>
                        </div>
                    ` : ''}

                    <div class="import-location-field">
                        <label for="import-loc-input">Property address or location name</label>
                        <input type="text" id="import-loc-input" class="text-input"
                            value="${escapeHtml(defaultLoc)}"
                            placeholder="e.g. 1234 Main St, Mountain View CA"
                            autocomplete="street-address">
                        <span id="import-loc-error" class="mapper-validation-msg is-warning" hidden>
                            Enter or select a property location to continue.
                        </span>
                    </div>

                    ${remainingFiles > 0 ? `
                        <label class="checkbox-label import-location-apply-all">
                            <input type="checkbox" id="import-loc-apply-all-cb" checked>
                            Use this location for other matching or locationless energy/water files in this import
                        </label>
                    ` : ''}

                    <div class="import-location-dialog-footer">
                        <button type="button" id="import-loc-skip-btn" class="secondary-btn">Skip File</button>
                        <button type="submit" id="import-loc-confirm-btn" class="primary-btn">Continue Import</button>
                    </div>
                </form>
            `;

            document.body.appendChild(dialog);

            const form = dialog.querySelector('#import-loc-form');
            const input = dialog.querySelector('#import-loc-input');
            const errEl = dialog.querySelector('#import-loc-error');
            const applyAllCb = dialog.querySelector('#import-loc-apply-all-cb');
            const skipBtn = dialog.querySelector('#import-loc-skip-btn');
            const chipBtns = Array.from(dialog.querySelectorAll('.import-location-chip'));

            let settled = false;
            const finish = (outcome) => {
                if (settled) return;
                settled = true;
                try {
                    if (dialog.open) dialog.close();
                } catch {}
                dialog.remove();
                resolve(outcome);
            };

            const syncChipHighlight = () => {
                const normalized = DataImporter.normalizeEnergyLocation(input.value);
                for (let idx = 0; idx < chipBtns.length; idx++) {
                    chipBtns[idx].classList.toggle('is-selected', cleanKnown[idx] === normalized);
                }
                if (normalized && errEl) {
                    errEl.hidden = true;
                }
            };

            for (const btn of chipBtns) {
                btn.addEventListener('click', () => {
                    const idx = Number(btn.dataset.locIndex);
                    if (idx >= 0 && idx < cleanKnown.length) {
                        input.value = cleanKnown[idx];
                        syncChipHighlight();
                        input.focus();
                    }
                });
            }

            input.addEventListener('input', syncChipHighlight);

            form.addEventListener('submit', (e) => {
                e.preventDefault();
                const chosen = DataImporter.normalizeEnergyLocation(input.value);
                if (!chosen) {
                    if (errEl) errEl.hidden = false;
                    input.focus();
                    return;
                }
                finish({
                    location: chosen,
                    applyToRemaining: applyAllCb ? Boolean(applyAllCb.checked) : true,
                    cancelled: false
                });
            });

            skipBtn.addEventListener('click', () => {
                finish({ location: '', applyToRemaining: false, cancelled: true });
            });

            dialog.addEventListener('cancel', (e) => {
                e.preventDefault();
                finish({ location: '', applyToRemaining: false, cancelled: true });
            });

            dialog.addEventListener('close', () => {
                finish({ location: '', applyToRemaining: false, cancelled: true });
            });

            if (typeof dialog.showModal === 'function') {
                dialog.showModal();
            } else {
                dialog.setAttribute('open', '');
            }
            requestAnimationFrame(() => {
                input.focus();
                input.select();
            });
        });
    }

    async retryImportValidRows(filename) {
        const saved = this._retryableFiles.get(filename);
        if (saved && saved.file) {
            await this.processFiles([saved.file], {
                customMapping: saved.customMapping || null,
                skipInvalidRows: true
            });
            return;
        }

        // Support retrying an individual file entry extracted from a .zip or .tar.gz / .tgz / .tar archive
        for (const archiveFile of this._batchZipFiles) {
            try {
                if (isTarArchiveFilename(archiveFile.name)) {
                    const tarSource = archiveFile.blob
                        ? archiveFile.blob
                        : (typeof archiveFile.bytes === 'function'
                            ? await archiveFile.bytes()
                            : (typeof archiveFile.arrayBuffer === 'function' ? await archiveFile.arrayBuffer() : archiveFile));
                    const bytes = await extractSingleTarEntry(tarSource, filename);
                    if (bytes) {
                        await this.processFiles(
                            [{ name: filename, bytes: () => Promise.resolve(bytes) }],
                            { skipInvalidRows: true }
                        );
                        return;
                    }
                    continue;
                }

                const zipInput = archiveFile.blob
                    ? archiveFile.blob
                    : (typeof archiveFile.bytes === 'function'
                        ? await archiveFile.bytes()
                        : (typeof archiveFile.arrayBuffer === 'function' ? await archiveFile.arrayBuffer() : archiveFile));
                const zip = await openZipArchive(zipInput);
                const entry = zip.getEntry(filename);
                if (entry && !entry.dir) {
                    const bytes = await entry.extract();
                    await this.processFiles(
                        [{ name: filename, bytes: () => Promise.resolve(bytes) }],
                        { skipInvalidRows: true }
                    );
                    return;
                }
            } catch (err) {
                console.warn('Could not extract archive entry for retry:', err);
            }
        }
    }

    async processFiles(files, extraOptions = {}) {
        const status = this.querySelector('#status-area');
        const typeSelect = this.querySelector('#type-select');
        const providerSelect = this.querySelector('#provider-select');
        const skipCheckbox = this.querySelector('#skip-unchanged-checkbox');

        const waitFrame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        this._activeFilter = 'all';
        this._unrecognizedFiles.clear();
        this._retryableFiles.clear();
        this._batchZipFiles = [];
        for (const f of files) {
            if (!f || !f.name) continue;
            if (isArchiveFilename(f.name)) {
                this._batchZipFiles.push(f);
            } else {
                this._retryableFiles.set(f.name, {
                    file: f,
                    customMapping: extraOptions.customMapping || null
                });
                if (isMappableTabularFilename(f.name)) {
                    this._unrecognizedFiles.set(f.name, f);
                }
            }
        }

        status.innerHTML = `
            <div id="import-summary-card" class="import-summary-card" aria-live="polite">
                <div class="import-summary-header">
                    <div class="import-summary-title">
                        <svg id="import-spinner" width="18" height="18" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" class="spin-animation" aria-hidden="true">
                            <path d="M12 2A10 10 0 1 0 22 12A10 10 0 0 0 12 2Zm0 18a8 8 0 1 1 8-8A8 8 0 0 1 12 20Z" opacity="0.25" fill="currentColor"/>
                            <path d="M12 2V4A8 8 0 0 1 20 12H22A10 10 0 0 0 12 2Z" fill="currentColor"/>
                        </svg>
                        <span id="import-summary-heading">Preparing ${files.length} file${files.length === 1 ? '' : 's'}…</span>
                    </div>
                    <span id="import-progress-count" class="import-progress-count"></span>
                </div>
                <div class="import-progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
                    <div id="import-progress-fill" class="import-progress-fill" style="width: 0%"></div>
                </div>
                <div id="import-kpi-grid" class="import-kpi-grid"></div>
                <div id="import-save-banner" class="import-save-banner" hidden></div>
                <div id="import-range-banner" class="import-save-banner import-range-banner is-warning" hidden></div>
            </div>

            <div id="import-issues-stack" class="import-issues-stack"></div>

            <div id="import-results-card" class="import-results-card" hidden>
                <div class="import-results-toolbar">
                    <div id="import-filter-bar" class="import-filter-bar" role="tablist" aria-label="Filter imported files"></div>
                </div>
                <ul id="import-file-list" class="import-file-list"></ul>
            </div>
        `;

        const summaryCard = status.querySelector('#import-summary-card');
        const summaryHeading = status.querySelector('#import-summary-heading');
        const progressCountEl = status.querySelector('#import-progress-count');
        const progressTrack = status.querySelector('.import-progress-track');
        const progressFill = status.querySelector('#import-progress-fill');
        const kpiGrid = status.querySelector('#import-kpi-grid');
        const saveBanner = status.querySelector('#import-save-banner');
        const rangeBanner = status.querySelector('#import-range-banner');
        const issuesStack = status.querySelector('#import-issues-stack');
        const resultsCard = status.querySelector('#import-results-card');
        const filterBar = status.querySelector('#import-filter-bar');
        const fileListEl = status.querySelector('#import-file-list');

        await waitFrame();

        const options = {
            type: typeSelect.value,
            provider: extraOptions.customMapping ? '' : providerSelect.value,
            skipUnchangedFiles: Boolean(skipCheckbox && skipCheckbox.checked),
            customMapping: extraOptions.customMapping || null,
            skipInvalidRows: Boolean(extraOptions.skipInvalidRows)
        };

        let successFiles = 0;
        let importedRows = 0;
        let errorFiles = 0;
        let warningFiles = 0;
        let skippedFiles = 0;
        let totalFiles = files.length;
        let processedFiles = 0;
        let currentHeading = '';
        let batchMinDate = null;
        let batchMaxDate = null;
        const canExploreInRawView = Boolean(this.closest('raw-data-view'));

        const errorRecords = [];
        const warningRecords = [];
        const pendingRowFragment = document.createDocumentFragment();
        let hasPendingRows = false;
        let issuesDirty = false;
        let uiRafId = null;

        const renderKpis = () => {
            const pills = [
                `<span class="import-kpi ${successFiles > 0 ? 'is-success' : ''}">
                    <strong>${successFiles}</strong> imported${importedRows > 0 ? ` (${importedRows.toLocaleString()} rows)` : ''}
                </span>`,
                `<span class="import-kpi ${errorFiles > 0 ? 'is-error' : ''}">
                    <strong>${errorFiles}</strong> ${errorFiles > 0 ? `not imported (error${errorFiles === 1 ? '' : 's'})` : 'errors'}
                </span>`,
                `<span class="import-kpi ${warningFiles > 0 ? 'is-warning' : ''}">
                    <strong>${warningFiles}</strong> warning${warningFiles === 1 ? '' : 's'}
                </span>`
            ];
            if (skippedFiles > 0 || options.skipUnchangedFiles) {
                pills.push(`<span class="import-kpi"><strong>${skippedFiles}</strong> unchanged</span>`);
            }
            kpiGrid.innerHTML = pills.join('');
            summaryCard.classList.toggle('has-errors', errorFiles > 0);
        };

        const renderIssuesCallouts = () => {
            const sections = [];

            if (errorRecords.length > 0) {
                sections.push(`
                    <div class="import-callout is-error" role="alert">
                        <div class="import-callout-header">
                            <span aria-hidden="true">⚠</span>
                            <span>${errorRecords.length} File${errorRecords.length === 1 ? '' : 's'} Not Imported Due to Errors</span>
                        </div>
                        <ul class="import-issue-list">
                            ${errorRecords.map(rec => `
                                <li class="import-issue-item">
                                    <div class="import-issue-file-group">
                                        <span class="import-issue-file">${escapeHtml(rec.base)}</span>
                                        ${rec.dir ? `<span class="import-issue-path">${escapeHtml(rec.dir)}</span>` : ''}
                                    </div>
                                    <div class="import-issue-actions">
                                        <span class="import-issue-reason">${escapeHtml(rec.detail)}</span>
                                        ${rec.canMapCsv ? `<button type="button" class="secondary-btn text-small" data-map-file="${escapeHtml(rec.fullName)}">Edit Mapping…</button>` : ''}
                                        ${rec.canImportValid ? `<button type="button" class="primary-btn text-small" data-import-valid-file="${escapeHtml(rec.fullName)}">Import ${rec.validRows.toLocaleString()} valid row${rec.validRows === 1 ? '' : 's'}</button>` : ''}
                                    </div>
                                    ${renderRowErrorListHtml(rec.errorDetails, rec.totalErrors, { inlineLimit: 3 })}
                                </li>
                            `).join('')}
                        </ul>
                    </div>
                `);
            }

            if (warningRecords.length > 0) {
                sections.push(`
                    <div class="import-callout is-warning">
                        <div class="import-callout-header">
                            <span aria-hidden="true">!</span>
                            <span>${warningRecords.length} File${warningRecords.length === 1 ? '' : 's'} Skipped (Unsupported or Empty)</span>
                        </div>
                        <ul class="import-issue-list">
                            ${warningRecords.map(rec => `
                                <li class="import-issue-item">
                                    <div class="import-issue-file-group">
                                        <span class="import-issue-file">${escapeHtml(rec.base)}</span>
                                        ${rec.dir ? `<span class="import-issue-path">${escapeHtml(rec.dir)}</span>` : ''}
                                    </div>
                                    <div class="import-issue-actions">
                                        <span class="import-issue-reason">${escapeHtml(rec.detail)}</span>
                                        ${rec.canMapCsv ? `<button type="button" class="secondary-btn text-small" data-map-file="${escapeHtml(rec.fullName)}">Map Columns…</button>` : ''}
                                    </div>
                                </li>
                            `).join('')}
                        </ul>
                    </div>
                `);
            }

            issuesStack.innerHTML = sections.join('');
            issuesDirty = false;
        };

        const applyRowFilter = (filterKey) => {
            this._activeFilter = filterKey;
            for (const chip of filterBar.querySelectorAll('.import-filter-chip')) {
                const active = chip.dataset.filter === filterKey;
                chip.classList.toggle('is-active', active);
                chip.setAttribute('aria-selected', active ? 'true' : 'false');
            }
            for (const row of fileListEl.querySelectorAll('.import-file-row')) {
                const kind = row.dataset.kind;
                row.hidden = filterKey !== 'all' && kind !== filterKey;
            }
        };

        const renderFilterBar = (totalRowsCount) => {
            const filters = [
                { key: 'all', label: `All (${totalRowsCount})`, cls: '' }
            ];
            if (errorFiles > 0) filters.push({ key: 'error', label: `Errors (${errorFiles})`, cls: 'is-error' });
            if (warningFiles > 0) filters.push({ key: 'warning', label: `Warnings (${warningFiles})`, cls: 'is-warning' });
            if (successFiles > 0) filters.push({ key: 'success', label: `Imported (${successFiles})`, cls: '' });
            if (skippedFiles > 0) filters.push({ key: 'skipped', label: `Unchanged (${skippedFiles})`, cls: '' });

            filterBar.innerHTML = filters.map(f => `
                <button type="button" role="tab"
                    class="import-filter-chip ${f.cls} ${this._activeFilter === f.key ? 'is-active' : ''}"
                    aria-selected="${this._activeFilter === f.key ? 'true' : 'false'}"
                    data-filter="${f.key}">${escapeHtml(f.label)}</button>
            `).join('');

            for (const btn of filterBar.querySelectorAll('.import-filter-chip')) {
                btn.addEventListener('click', () => applyRowFilter(btn.dataset.filter));
            }
        };

        const flushUi = () => {
            if (uiRafId !== null) {
                cancelAnimationFrame(uiRafId);
                uiRafId = null;
            }
            const pct = totalFiles > 0 ? Math.min(100, Math.round((processedFiles / totalFiles) * 100)) : 100;
            progressFill.style.width = `${pct}%`;
            progressTrack.setAttribute('aria-valuenow', String(pct));
            progressCountEl.textContent = totalFiles > 0 ? `${processedFiles} / ${totalFiles}` : '';
            if (currentHeading) {
                summaryHeading.textContent = currentHeading;
            }
            if (hasPendingRows) {
                resultsCard.hidden = false;
                fileListEl.appendChild(pendingRowFragment);
                hasPendingRows = false;
            }
            renderKpis();
            if (issuesDirty) {
                renderIssuesCallouts();
            }
        };

        const scheduleUiFlush = () => {
            if (uiRafId !== null) return;
            uiRafId = requestAnimationFrame(() => {
                uiRafId = null;
                flushUi();
            });
        };

        const queueFileRow = ({
            kind,
            badge,
            base,
            dir,
            fullName,
            canMapCsv,
            canImportValid,
            validRows = 0,
            primaryTable = '',
            minDate = '',
            maxDate = '',
            skippedMode = false,
            provider,
            rows,
            detail,
            errorDetails = [],
            totalErrors = 0
        }) => {
            const li = document.createElement('li');
            li.className = `import-file-row is-${kind}`;
            li.dataset.kind = kind;
            if (this._activeFilter !== 'all' && this._activeFilter !== kind) {
                li.hidden = true;
            }

            const rowCountText = rows > 0 ? `${rows.toLocaleString()} row${rows === 1 ? '' : 's'}` : '';
            const inlineErrLimit = kind === 'success' ? 0 : 2;
            const showExploreBtn = Boolean(kind === 'success' && primaryTable && canExploreInRawView);
            li.innerHTML = `
                <span class="import-status-badge is-${kind}">${escapeHtml(badge)}</span>
                <div class="import-file-main">
                    <span class="import-file-name" title="${escapeHtml(dir ? `${dir}/${base}` : base)}">${escapeHtml(base)}</span>
                    ${dir ? `<span class="import-file-dir" title="${escapeHtml(dir)}">${escapeHtml(dir)}</span>` : ''}
                    ${detail ? `<span class="import-file-detail">${escapeHtml(detail)}</span>` : ''}
                    ${renderRowErrorListHtml(errorDetails, totalErrors, { inlineLimit: inlineErrLimit, skippedMode })}
                </div>
                <div class="import-file-meta">
                    ${canMapCsv ? `<button type="button" class="secondary-btn text-small" data-map-file="${escapeHtml(fullName)}">${kind === 'error' ? 'Edit Mapping…' : 'Map Columns…'}</button>` : ''}
                    ${canImportValid ? `<button type="button" class="primary-btn text-small" data-import-valid-file="${escapeHtml(fullName)}">Import ${validRows.toLocaleString()} valid row${validRows === 1 ? '' : 's'}</button>` : ''}
                    ${showExploreBtn ? `<button type="button" class="btn-small" data-explore-table="${escapeHtml(primaryTable)}" data-min-date="${escapeHtml(minDate || '')}" data-max-date="${escapeHtml(maxDate || '')}">View rows</button>` : ''}
                    ${provider ? `<span class="import-provider-badge">${escapeHtml(provider)}</span>` : ''}
                    ${rowCountText ? `<span class="import-row-count">${escapeHtml(rowCountText)}</span>` : ''}
                </div>
            `;
            pendingRowFragment.appendChild(li);
            hasPendingRows = true;
        };

        const recordFileResult = (filename, result) => {
            const { dir, base } = splitFilePath(filename);
            const classified = classifyImportResult(result);
            const hasMappableFile = this._unrecognizedFiles.has(filename);
            const canMapCsv = Boolean(
                hasMappableFile && (
                    (classified.kind === 'warning' && result && result.reason === 'unknown_format') ||
                    (classified.kind === 'error' && result && result.reason === 'row_errors_aborted')
                )
            );
            const canImportValid = Boolean(classified.canImportValid && (this._retryableFiles.has(filename) || this._batchZipFiles.length > 0));
            if (classified.kind === 'error') {
                errorFiles++;
                importedRows += classified.rows;
                errorRecords.push({
                    base,
                    dir,
                    fullName: filename,
                    canMapCsv,
                    canImportValid,
                    validRows: classified.validRows || 0,
                    detail: classified.detail,
                    errorDetails: classified.errorDetails || [],
                    totalErrors: result?.errors || 0
                });
                issuesDirty = true;
            } else if (classified.kind === 'warning') {
                warningFiles++;
                warningRecords.push({ base, dir, fullName: filename, canMapCsv, detail: classified.detail });
                issuesDirty = true;
            } else if (classified.kind === 'skipped') {
                skippedFiles++;
            } else {
                successFiles++;
                importedRows += classified.rows;
                if (classified.minDate && (!batchMinDate || classified.minDate < batchMinDate)) {
                    batchMinDate = classified.minDate;
                }
                if (classified.maxDate && (!batchMaxDate || classified.maxDate > batchMaxDate)) {
                    batchMaxDate = classified.maxDate;
                }
            }

            queueFileRow({
                kind: classified.kind,
                badge: classified.badge,
                base,
                dir,
                fullName: filename,
                canMapCsv,
                canImportValid,
                validRows: classified.validRows || 0,
                primaryTable: classified.primaryTable || '',
                minDate: classified.minDate || '',
                maxDate: classified.maxDate || '',
                skippedMode: classified.kind === 'success' && (classified.skippedInvalidRows || 0) > 0,
                provider: classified.provider,
                rows: classified.rows,
                detail: classified.detail,
                errorDetails: classified.errorDetails || [],
                totalErrors: (result?.errors || result?.skippedInvalidRows || 0)
            });
        };

        renderKpis();

        // Suppress mid-batch auto-saves so we export & save once at the end of the entire batch
        dbService.beginImportBatch();
        let exportedFinalBytes = null;
        let dbWasMutated = false;

        try {
            // Export existing DB once (shared between pre-import OPFS snapshot and worker transfer)
            const hasExistingDb = Boolean(dbService.driver && !dbService.isNode && dataRepository.getTables().length > 0);
            const existingDbSnapshot = hasExistingDb ? dataRepository.exportDatabase() : null;
            if (existingDbSnapshot) {
                // Save OPFS pre-import checkpoint from a copy if transferring buffer to worker
                const workerBridgeProbe = typeof Worker !== 'undefined';
                const checkpointCopy = workerBridgeProbe ? existingDbSnapshot.slice() : existingDbSnapshot;
                await saveOpfsCheckpoint(
                    checkpointCopy,
                    `Pre-import (${files.length} file${files.length === 1 ? '' : 's'})`
                );
            }

            const batchWorker = createImportBatchWorker();
            let completedInWorker = false;

            if (batchWorker) {
                try {
                    const descriptors = await toWorkerFileDescriptors(files);
                    const batchOutcome = await batchWorker.runBatch({
                        dbBytes: existingDbSnapshot,
                        files: descriptors,
                        options,
                        onEvent: (msg, controls) => {
                            if (msg.type === 'need-location') {
                                flushUi();
                                Promise.resolve(this.promptForEnergyLocation(msg)).then(
                                    (reply) => controls.replyLocation(msg.requestId, reply),
                                    () => controls.replyLocation(msg.requestId, { cancelled: true })
                                );
                            } else if (msg.type === 'zip-start') {
                                const { base } = splitFilePath(msg.filename);
                                currentHeading = `Extracting ${base}…`;
                                scheduleUiFlush();
                            } else if (msg.type === 'zip-entry-oversized') {
                                const entryParts = splitFilePath(msg.filename);
                                warningFiles++;
                                warningRecords.push({
                                    ...entryParts,
                                    detail: 'Skipped oversized archive entry (> 100 MB)'
                                });
                                issuesDirty = true;
                                queueFileRow({
                                    kind: 'warning',
                                    badge: 'Oversized',
                                    ...entryParts,
                                    provider: '',
                                    rows: 0,
                                    detail: 'Skipped oversized archive entry (> 100 MB)'
                                });
                                scheduleUiFlush();
                            } else if (msg.type === 'zip-done') {
                                const { dir, base } = splitFilePath(msg.filename);
                                const archiveProvider = msg.archiveType || 'ZIP';
                                const skipNote = msg.skippedBinaryCount > 0
                                    ? ` (${msg.skippedBinaryCount} non-data files ignored)`
                                    : '';
                                queueFileRow({
                                    kind: 'neutral',
                                    badge: 'Archive',
                                    base,
                                    dir,
                                    provider: archiveProvider,
                                    rows: 0,
                                    detail: `Extracted ${msg.extractedCount} data file${msg.extractedCount === 1 ? '' : 's'}${skipNote}`
                                });
                                scheduleUiFlush();
                            } else if (msg.type === 'zip-error') {
                                const { dir, base } = splitFilePath(msg.filename);
                                const archiveProvider = msg.archiveType || 'ZIP';
                                const isZip = archiveProvider === 'ZIP';
                                const detail = isZip
                                    ? `Failed to unzip: ${msg.error}`
                                    : `Failed to extract archive: ${msg.error}`;
                                errorFiles++;
                                errorRecords.push({ base, dir, detail });
                                issuesDirty = true;
                                queueFileRow({
                                    kind: 'error',
                                    badge: isZip ? 'Unzip Error' : 'Archive Error',
                                    base,
                                    dir,
                                    provider: archiveProvider,
                                    rows: 0,
                                    detail
                                });
                                scheduleUiFlush();
                            } else if (msg.type === 'queue-ready') {
                                totalFiles = msg.totalFiles;
                                scheduleUiFlush();
                            } else if (msg.type === 'file-start') {
                                const { base } = splitFilePath(msg.filename);
                                totalFiles = msg.totalFiles;
                                processedFiles = msg.index;
                                currentHeading = `Importing ${base}…`;
                                scheduleUiFlush();
                            } else if (msg.type === 'row-progress') {
                                const { base } = splitFilePath(msg.filename);
                                currentHeading = `Importing ${base} (${msg.rowsDone.toLocaleString()} / ${msg.rowsTotal.toLocaleString()} rows)…`;
                                scheduleUiFlush();
                            } else if (msg.type === 'file-done') {
                                processedFiles = msg.index;
                                totalFiles = msg.totalFiles;
                                recordFileResult(msg.filename, msg.result);
                                scheduleUiFlush();
                            } else if (msg.type === 'file-error') {
                                const { dir, base } = splitFilePath(msg.filename);
                                processedFiles = msg.index;
                                totalFiles = msg.totalFiles;
                                errorFiles++;
                                errorRecords.push({ base, dir, detail: msg.error });
                                issuesDirty = true;
                                queueFileRow({
                                    kind: 'error',
                                    badge: 'Error',
                                    base,
                                    dir,
                                    provider: '',
                                    rows: 0,
                                    detail: msg.error
                                });
                                scheduleUiFlush();
                            } else if (msg.type === 'status' && msg.heading) {
                                currentHeading = msg.heading;
                                scheduleUiFlush();
                            }
                        }
                    });

                    if (batchOutcome.dbModified && batchOutcome.exportedBytes) {
                        exportedFinalBytes = batchOutcome.exportedBytes;
                        await dbService.replaceWithVerifiedBytes(exportedFinalBytes);
                        dbWasMutated = true;
                    }
                    completedInWorker = true;
                } catch (workerErr) {
                    console.warn('Worker batch import unavailable, falling back to main thread:', workerErr);
                } finally {
                    batchWorker.terminate();
                }
            }

            if (!completedInWorker) {
                // Main-thread fallback (e.g. non-Worker test runtimes), yielding regularly to keep UI responsive
                const filesToProcess = [];
                for (const file of files) {
                    if (isZipArchiveFilename(file.name)) {
                        const { dir, base } = splitFilePath(file.name);
                        currentHeading = `Extracting ${base}…`;
                        flushUi();
                        await waitFrame();

                        try {
                            const zipInput = file.blob
                                ? file.blob
                                : (typeof file.bytes === 'function'
                                    ? await file.bytes()
                                    : (typeof file.arrayBuffer === 'function' ? await file.arrayBuffer() : file));
                            const zip = await openZipArchive(zipInput);
                            let extractedCount = 0;
                            let skippedBinaryCount = 0;

                            const entries = zip.entries
                                .filter(entry => !entry.dir)
                                .sort((a, b) => compareArchiveEntryOrder(a.name, b.name));
                            for (const entry of entries) {
                                if (!isSupportedArchiveEntry(entry.name)) {
                                    skippedBinaryCount++;
                                    continue;
                                }
                                if (entry.uncompressedSize > MAX_ARCHIVE_ENTRY_BYTES) {
                                    const entryParts = splitFilePath(entry.name);
                                    warningFiles++;
                                    warningRecords.push({
                                        ...entryParts,
                                        detail: 'Skipped oversized archive entry (> 100 MB)'
                                    });
                                    issuesDirty = true;
                                    queueFileRow({
                                        kind: 'warning',
                                        badge: 'Oversized',
                                        ...entryParts,
                                        provider: '',
                                        rows: 0,
                                        detail: 'Skipped oversized archive entry (> 100 MB)'
                                    });
                                    continue;
                                }

                                filesToProcess.push({
                                    name: entry.name,
                                    bytes: () => entry.extract()
                                });
                                extractedCount++;
                            }

                            const skipNote = skippedBinaryCount > 0 ? ` (${skippedBinaryCount} non-data files ignored)` : '';
                            queueFileRow({
                                kind: 'neutral',
                                badge: 'Archive',
                                base,
                                dir,
                                provider: 'ZIP',
                                rows: 0,
                                detail: `Extracted ${extractedCount} data file${extractedCount === 1 ? '' : 's'}${skipNote}`
                            });
                            flushUi();
                        } catch (err) {
                            console.error('Zip extraction error', err);
                            const detail = `Failed to unzip: ${err.message}`;
                            errorFiles++;
                            errorRecords.push({ base, dir, detail });
                            issuesDirty = true;
                            queueFileRow({
                                kind: 'error',
                                badge: 'Unzip Error',
                                base,
                                dir,
                                provider: 'ZIP',
                                rows: 0,
                                detail
                            });
                            flushUi();
                        }
                    } else if (isTarArchiveFilename(file.name)) {
                        const { dir, base } = splitFilePath(file.name);
                        const archiveProvider = /\.tar$/i.test(file.name) ? 'TAR' : 'TAR.GZ';
                        currentHeading = `Extracting ${base}…`;
                        flushUi();
                        await waitFrame();

                        try {
                            const tarSource = file.blob
                                ? file.blob
                                : (typeof file.bytes === 'function'
                                    ? await file.bytes()
                                    : (typeof file.arrayBuffer === 'function' ? await file.arrayBuffer() : file));
                            const extracted = await extractTarArchive(tarSource, {
                                maxEntryBytes: MAX_ARCHIVE_ENTRY_BYTES,
                                filterEntry: (entryName) => isSupportedArchiveEntry(entryName),
                                onOversizedEntry: (entryName) => {
                                    const entryParts = splitFilePath(entryName);
                                    warningFiles++;
                                    warningRecords.push({
                                        ...entryParts,
                                        detail: 'Skipped oversized archive entry (> 100 MB)'
                                    });
                                    issuesDirty = true;
                                    queueFileRow({
                                        kind: 'warning',
                                        badge: 'Oversized',
                                        ...entryParts,
                                        provider: '',
                                        rows: 0,
                                        detail: 'Skipped oversized archive entry (> 100 MB)'
                                    });
                                }
                            });

                            extracted.entries.sort((a, b) => compareArchiveEntryOrder(a.name, b.name));
                            for (const entry of extracted.entries) {
                                const entryBytes = entry.bytes;
                                filesToProcess.push({
                                    name: entry.name,
                                    bytes: () => Promise.resolve(entryBytes)
                                });
                            }

                            const skipNote = extracted.skippedBinaryCount > 0
                                ? ` (${extracted.skippedBinaryCount} non-data files ignored)`
                                : '';
                            queueFileRow({
                                kind: 'neutral',
                                badge: 'Archive',
                                base,
                                dir,
                                provider: archiveProvider,
                                rows: 0,
                                detail: `Extracted ${extracted.extractedCount} data file${extracted.extractedCount === 1 ? '' : 's'}${skipNote}`
                            });
                            flushUi();
                        } catch (err) {
                            console.error('Tar extraction error', err);
                            const detail = `Failed to extract archive: ${err.message}`;
                            errorFiles++;
                            errorRecords.push({ base, dir, detail });
                            issuesDirty = true;
                            queueFileRow({
                                kind: 'error',
                                badge: 'Archive Error',
                                base,
                                dir,
                                provider: archiveProvider,
                                rows: 0,
                                detail
                            });
                            flushUi();
                        }
                    } else {
                        filesToProcess.push(file);
                    }
                }

                totalFiles = filesToProcess.length;
                let lastYieldTime = Date.now();
                let fallbackPromptedLocation = '';
                const fallbackPromptedByFileLocation = new Map();

                for (let fileIdx = 0; fileIdx < filesToProcess.length; fileIdx++) {
                    const file = filesToProcess[fileIdx];
                    const { dir, base } = splitFilePath(file.name);
                    currentHeading = `Importing ${base}…`;
                    scheduleUiFlush();

                    const now = Date.now();
                    if (now - lastYieldTime > 32) {
                        flushUi();
                        await waitFrame();
                        lastYieldTime = Date.now();
                    }

                    try {
                        const rawBytes = typeof file.bytes === 'function'
                            ? await file.bytes()
                            : (file.blob
                                ? new Uint8Array(await file.blob.arrayBuffer())
                                : new Uint8Array(await file.arrayBuffer()));
                        const { filename: effectiveName, text, utf8Bytes } = await decodeImportBytes(rawBytes, file.name);
                        const sha256 = await computeSha256Hex(utf8Bytes || text);

                        let result = null;
                        const skippable = DataImporter.findSkippablePriorBatch(sha256, {
                            ...options,
                            requireEnergyLocation: true
                        });
                        if (skippable) {
                            result = {
                                success: 0,
                                skipped: 1,
                                skippedUnchanged: true,
                                errors: 0,
                                importerSource: skippable.provider || null,
                                message: `Skipped unchanged file (${skippable.provider || effectiveName}): ${skippable.rows_processed} rows already imported.`
                            };
                        }

                        if (!result) {
                            const parsed = await DataImporter.parseAndMap(effectiveName, text, {
                                ...options,
                                precomputedSha256: sha256,
                                utf8Bytes
                            });
                            if (parsed.abortedResult) {
                                result = parsed.abortedResult;
                            } else {
                                let fileOpts = options;
                                if (DataImporter.parsedNeedsEnergyLocation(parsed, fileOpts)) {
                                    const fileLocations = DataImporter.extractParsedEnergyFileLocations(parsed);
                                    const detectedLocation = fileLocations[0] || '';
                                    let chosenLoc = '';
                                    if (fileLocations.length === 0) {
                                        chosenLoc = fallbackPromptedLocation;
                                    } else if (fileLocations.length === 1 && fallbackPromptedByFileLocation.has(detectedLocation)) {
                                        chosenLoc = fallbackPromptedByFileLocation.get(detectedLocation);
                                    }
                                    if (!chosenLoc) {
                                        flushUi();
                                        const reply = await this.promptForEnergyLocation({
                                            filename: file.name,
                                            importerName: parsed.importerName,
                                            importerSource: parsed.importerSource,
                                            detectedLocation,
                                            knownLocations: DataImporter.listEnergyLocationsInDb(),
                                            remainingFiles: Math.max(0, totalFiles - fileIdx - 1)
                                        });
                                        if (reply.cancelled || !reply.location) {
                                            result = {
                                                batchId: null,
                                                importerName: parsed.importerName,
                                                importerSource: parsed.importerSource,
                                                success: 0,
                                                skipped: 0,
                                                errors: 1,
                                                errorDetails: ['Skipped because no property/meter location was provided.'],
                                                reason: 'location_required',
                                                message: `Not imported — "${effectiveName}" requires a property/meter location.`
                                            };
                                        } else {
                                            chosenLoc = reply.location;
                                            if (reply.applyToRemaining) {
                                                fallbackPromptedLocation = chosenLoc;
                                                if (detectedLocation) {
                                                    fallbackPromptedByFileLocation.set(detectedLocation, chosenLoc);
                                                }
                                            }
                                        }
                                    }
                                    if (chosenLoc) {
                                        fileOpts = {
                                            ...fileOpts,
                                            location: chosenLoc,
                                            customMapping: fileOpts.customMapping
                                                ? { ...fileOpts.customMapping, defaultLocation: chosenLoc }
                                                : null
                                        };
                                    }
                                }

                                if (!result) {
                                    result = await DataImporter.commitParsedImport(effectiveName, parsed, {
                                        ...fileOpts,
                                        requireEnergyLocation: true,
                                        suppressNotify: true,
                                        yieldEveryRows: 3000,
                                        onRowProgress: (rowsDone, rowsTotal) => {
                                            if (rowsTotal >= 5000) {
                                                currentHeading = `Importing ${base} (${rowsDone.toLocaleString()} / ${rowsTotal.toLocaleString()} rows)…`;
                                                scheduleUiFlush();
                                            }
                                        }
                                    });
                                }
                            }
                        }

                        if (result.batchId !== null || result.success > 0) {
                            dbWasMutated = true;
                        }
                        recordFileResult(file.name, result);
                    } catch (err) {
                        console.error(err);
                        const detail = err && err.message ? err.message : String(err);
                        errorFiles++;
                        errorRecords.push({ base, dir, detail });
                        issuesDirty = true;
                        queueFileRow({
                            kind: 'error',
                            badge: 'Error',
                            base,
                            dir,
                            provider: '',
                            rows: 0,
                            detail
                        });
                    }

                    processedFiles++;
                    scheduleUiFlush();
                }
            }
        } finally {
            // If a file handle is attached and we already have verified worker bytes, we save directly below
            // so we only trigger auto-save / working-draft notification when NOT immediately writing to disk.
            const willSaveDirectlyToDisk = Boolean((successFiles > 0 || importedRows > 0 || dbWasMutated) && dataRepository.hasFileHandle());
            dbService.endImportBatch({ notify: dbWasMutated && !willSaveDirectlyToDisk });
        }

        currentHeading = '';
        flushUi();
        renderIssuesCallouts();

        const spinner = status.querySelector('#import-spinner');
        if (spinner) spinner.remove();

        if (errorFiles > 0 && successFiles === 0) {
            summaryHeading.textContent = `Not imported — ${errorFiles} file${errorFiles === 1 ? '' : 's'} had errors (0 rows written)`;
        } else if (errorFiles > 0) {
            summaryHeading.textContent = `Import finished — ${errorFiles} file${errorFiles === 1 ? '' : 's'} not imported due to errors`;
        } else if (warningFiles > 0 && successFiles === 0) {
            summaryHeading.textContent = 'No supported records imported';
        } else if (warningFiles > 0) {
            summaryHeading.textContent = `Import finished (${warningFiles} file${warningFiles === 1 ? '' : 's'} skipped)`;
        } else {
            summaryHeading.textContent = 'Import completed successfully';
        }

        renderFilterBar(fileListEl.querySelectorAll('.import-file-row').length);

        if (successFiles > 0 || importedRows > 0 || dbWasMutated) {
            this.dispatchEvent(new CustomEvent('data-imported', { bubbles: true }));

            const globalPicker = document.getElementById('global-date-picker');
            if (
                rangeBanner &&
                globalPicker &&
                globalPicker.startDate &&
                globalPicker.endDate &&
                batchMinDate &&
                batchMaxDate &&
                (batchMinDate < globalPicker.startDate || batchMaxDate > globalPicker.endDate)
            ) {
                const allOutside = batchMaxDate < globalPicker.startDate || batchMinDate > globalPicker.endDate;
                const spanLabel = batchMinDate === batchMaxDate ? batchMinDate : `${batchMinDate} – ${batchMaxDate}`;
                const filterLabel = `${globalPicker.startDate} – ${globalPicker.endDate}`;
                const msg = allOutside
                    ? `All imported rows (${spanLabel}) fall outside the active date filter (${filterLabel}).`
                    : `Some imported rows (${spanLabel}) fall outside the active date filter (${filterLabel}).`;
                rangeBanner.innerHTML = `
                    <span>${escapeHtml(msg)}</span>
                    <button type="button" class="${allOutside ? 'primary-btn' : 'secondary-btn'} text-small" data-action="show-all-time">Show All Time</button>
                `;
                rangeBanner.hidden = false;
            }

            saveBanner.hidden = false;
            if (dataRepository.hasFileHandle()) {
                saveBanner.className = 'import-save-banner';
                saveBanner.textContent = 'Saving changes to database file…';

                try {
                    if (exportedFinalBytes) {
                        await dbService.saveExportedBytesToDisk(exportedFinalBytes);
                    } else {
                        await dataRepository.saveDatabase();
                    }
                    saveBanner.className = 'import-save-banner is-success';
                    saveBanner.textContent = 'Changes saved to database file.';
                } catch (e) {
                    dbService.notifyModification();
                    saveBanner.className = 'import-save-banner is-error';
                    saveBanner.setAttribute('role', 'alert');
                    saveBanner.textContent = 'Failed to auto-save changes: ' + e.message;
                }
            } else {
                saveBanner.className = 'import-save-banner is-warning';
                saveBanner.textContent = 'Imported into memory — click Save in the top bar to write to a .sqlite file.';
            }
        }
    }
}

customElements.define('import-view', ImportView);
