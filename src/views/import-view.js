import { dbService } from '../db.js';
import { DataImporter } from '../services/data-importer.js';
import JSZip from 'jszip';
import * as dataRepository from '../services/data-repository.js';
import { escapeHtml } from '../utils/html.js';
import { compareArchiveEntryOrder, isSupportedArchiveEntry, MAX_ARCHIVE_ENTRY_BYTES } from '../utils/archive-filter.js';
import { decodeImportBytes } from '../utils/file-decoder.js';
import { saveOpfsCheckpoint } from '../utils/opfs-backup.js';
import { SUPPORTED_SOURCE_GROUPS } from '../utils/supported-sources.js';

const PROVIDER_LABELS = {
    pge: 'PG&E',
    tesla: 'Tesla',
    sfcu: 'SFCU',
    cronometer: 'Cronometer',
    withings: 'Withings',
    divelog: 'Dive Log',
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
    CronometerImporter: 'Cronometer',
    WithingsImporter: 'Withings',
    DiveLogImporter: 'Dive Log',
    SpotifyImporter: 'Spotify',
    GoogleTimelineImporter: 'Google Timeline',
    GoogleCalendarImporter: 'Google Calendar',
    TwitterImporter: 'Twitter / X',
    FlumeImporter: 'Flume'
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

function classifyImportResult(result) {
    if (!result) {
        return {
            kind: 'error',
            badge: 'Error',
            provider: '',
            rows: 0,
            detail: 'Unknown import failure.'
        };
    }

    let provider = formatProviderLabel(result.importerSource || result.importerName);
    if (!provider && typeof result.message === 'string') {
        const typeMatch = /^Type:\s*([A-Za-z0-9_-]+)\./.exec(result.message);
        if (typeMatch) provider = formatProviderLabel(typeMatch[1]);
    }

    if (result.skippedUnchanged) {
        return {
            kind: 'skipped',
            badge: 'Unchanged',
            provider,
            rows: 0,
            detail: result.message || 'Skipped unchanged file.'
        };
    }

    if (result.errors > 0) {
        const detail = result.reason === 'parse_error'
            ? result.message
            : (result.success > 0
                ? `${result.errors.toLocaleString()} row error${result.errors === 1 ? '' : 's'} (${result.success.toLocaleString()} rows imported)`
                : (result.message || `${result.errors.toLocaleString()} error${result.errors === 1 ? '' : 's'}`));
        return {
            kind: 'error',
            badge: result.success > 0 ? 'Partial Error' : 'Error',
            provider,
            rows: result.success || 0,
            detail
        };
    }

    if (result.success > 0) {
        return {
            kind: 'success',
            badge: 'Imported',
            provider,
            rows: result.success,
            detail: ''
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
                            onEvent(msg);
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
    }

    connectedCallback() {
        this.render();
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
                        </div>

                        <p class="import-drop-hint">Drop CSV, JSON, ICS, <code>.gz</code>, <code>.zip</code> archives, or folders anywhere in this box.</p>
                    </div>

                    ${supportedListHtml}

                    <div id="status-area" class="import-status-area"></div>
                </div>
            </div>
        `;

        const input = this.querySelector('#csv-input');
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
                { value: 'sfcu', label: 'SFCU' }
            ],
            health: [
                { value: 'cronometer', label: 'Cronometer' },
                { value: 'withings', label: 'Withings' },
                { value: 'divelog', label: 'Dive Log' }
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

            const list = (type && providers[type]) ? providers[type] : Object.values(providers).flat();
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
        input.addEventListener('change', (e) => this.handleFileSelection(e.target.files));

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
                await this.processFiles(collected);
            }
        });
    }

    async scanDroppedEntry(entry, prefix, fileList) {
        const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isFile) {
            if (!isSupportedArchiveEntry(relPath) && !relPath.toLowerCase().endsWith('.zip')) {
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
        await this.processFiles(Array.from(fileList));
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
                if (!isSupportedArchiveEntry(relPath) && !relPath.toLowerCase().endsWith('.zip')) {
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

    async processFiles(files) {
        const status = this.querySelector('#status-area');
        const typeSelect = this.querySelector('#type-select');
        const providerSelect = this.querySelector('#provider-select');
        const skipCheckbox = this.querySelector('#skip-unchanged-checkbox');

        const waitFrame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        this._activeFilter = 'all';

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
        const issuesStack = status.querySelector('#import-issues-stack');
        const resultsCard = status.querySelector('#import-results-card');
        const filterBar = status.querySelector('#import-filter-bar');
        const fileListEl = status.querySelector('#import-file-list');

        await waitFrame();

        const options = {
            type: typeSelect.value,
            provider: providerSelect.value,
            skipUnchangedFiles: Boolean(skipCheckbox && skipCheckbox.checked)
        };

        let successFiles = 0;
        let importedRows = 0;
        let errorFiles = 0;
        let warningFiles = 0;
        let skippedFiles = 0;
        let totalFiles = files.length;
        let processedFiles = 0;
        let currentHeading = '';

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
                    <strong>${errorFiles}</strong> error${errorFiles === 1 ? '' : 's'}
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
                            <span>${errorRecords.length} Error${errorRecords.length === 1 ? '' : 's'} During Import</span>
                        </div>
                        <ul class="import-issue-list">
                            ${errorRecords.map(rec => `
                                <li class="import-issue-item">
                                    <div class="import-issue-file-group">
                                        <span class="import-issue-file">${escapeHtml(rec.base)}</span>
                                        ${rec.dir ? `<span class="import-issue-path">${escapeHtml(rec.dir)}</span>` : ''}
                                    </div>
                                    <span class="import-issue-reason">${escapeHtml(rec.detail)}</span>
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
                                    <span class="import-issue-reason">${escapeHtml(rec.detail)}</span>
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

        const queueFileRow = ({ kind, badge, base, dir, provider, rows, detail }) => {
            const li = document.createElement('li');
            li.className = `import-file-row is-${kind}`;
            li.dataset.kind = kind;
            if (this._activeFilter !== 'all' && this._activeFilter !== kind) {
                li.hidden = true;
            }

            const rowCountText = rows > 0 ? `${rows.toLocaleString()} row${rows === 1 ? '' : 's'}` : '';
            li.innerHTML = `
                <span class="import-status-badge is-${kind}">${escapeHtml(badge)}</span>
                <div class="import-file-main">
                    <span class="import-file-name" title="${escapeHtml(dir ? `${dir}/${base}` : base)}">${escapeHtml(base)}</span>
                    ${dir ? `<span class="import-file-dir" title="${escapeHtml(dir)}">${escapeHtml(dir)}</span>` : ''}
                    ${detail ? `<span class="import-file-detail">${escapeHtml(detail)}</span>` : ''}
                </div>
                <div class="import-file-meta">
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
            if (classified.kind === 'error') {
                errorFiles++;
                importedRows += classified.rows;
                errorRecords.push({ base, dir, detail: classified.detail });
                issuesDirty = true;
            } else if (classified.kind === 'warning') {
                warningFiles++;
                warningRecords.push({ base, dir, detail: classified.detail });
                issuesDirty = true;
            } else if (classified.kind === 'skipped') {
                skippedFiles++;
            } else {
                successFiles++;
                importedRows += classified.rows;
            }

            queueFileRow({
                kind: classified.kind,
                badge: classified.badge,
                base,
                dir,
                provider: classified.provider,
                rows: classified.rows,
                detail: classified.detail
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
                        onEvent: (msg) => {
                            if (msg.type === 'zip-start') {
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
                                const skipNote = msg.skippedBinaryCount > 0
                                    ? ` (${msg.skippedBinaryCount} non-data files ignored)`
                                    : '';
                                queueFileRow({
                                    kind: 'neutral',
                                    badge: 'Archive',
                                    base,
                                    dir,
                                    provider: 'ZIP',
                                    rows: 0,
                                    detail: `Extracted ${msg.extractedCount} data file${msg.extractedCount === 1 ? '' : 's'}${skipNote}`
                                });
                                scheduleUiFlush();
                            } else if (msg.type === 'zip-error') {
                                const { dir, base } = splitFilePath(msg.filename);
                                const detail = `Failed to unzip: ${msg.error}`;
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
                    if (file.name.toLowerCase().endsWith('.zip')) {
                        const { dir, base } = splitFilePath(file.name);
                        currentHeading = `Extracting ${base}…`;
                        flushUi();
                        await waitFrame();

                        try {
                            const zipInput = file.blob
                                ? await file.blob.arrayBuffer()
                                : (typeof file.arrayBuffer === 'function' ? await file.arrayBuffer() : file);
                            const zip = await JSZip.loadAsync(zipInput);
                            let extractedCount = 0;
                            let skippedBinaryCount = 0;

                            const entries = Object.values(zip.files)
                                .filter(entry => !entry.dir)
                                .sort((a, b) => compareArchiveEntryOrder(a.name, b.name));
                            for (const entry of entries) {
                                if (!isSupportedArchiveEntry(entry.name)) {
                                    skippedBinaryCount++;
                                    continue;
                                }
                                const uncompressedSize = entry._data && typeof entry._data.uncompressedSize === 'number'
                                    ? entry._data.uncompressedSize
                                    : 0;
                                if (uncompressedSize > MAX_ARCHIVE_ENTRY_BYTES) {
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
                                    bytes: () => entry.async('uint8array')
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
                    } else {
                        filesToProcess.push(file);
                    }
                }

                totalFiles = filesToProcess.length;
                let lastYieldTime = Date.now();

                for (const file of filesToProcess) {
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
                        const result = await DataImporter.import(effectiveName, text, {
                            ...options,
                            utf8Bytes,
                            suppressNotify: true,
                            yieldEveryRows: 3000,
                            onRowProgress: (rowsDone, rowsTotal) => {
                                if (rowsTotal >= 5000) {
                                    currentHeading = `Importing ${base} (${rowsDone.toLocaleString()} / ${rowsTotal.toLocaleString()} rows)…`;
                                    scheduleUiFlush();
                                }
                            }
                        });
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

        if (errorFiles > 0) {
            summaryHeading.textContent = `Import finished with ${errorFiles} error${errorFiles === 1 ? '' : 's'}`;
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
