import { dbService } from '../db.js';
import { DataImporter } from '../services/data-importer.js';
import JSZip from 'jszip';
import * as dataRepository from '../services/data-repository.js';
import { escapeHtml } from '../utils/html.js';
import { isSupportedArchiveEntry, MAX_ARCHIVE_ENTRY_BYTES } from '../utils/archive-filter.js';
import { decodeImportBytes } from '../utils/file-decoder.js';
import { saveOpfsCheckpoint } from '../utils/opfs-backup.js';

function createImportWorkerBridge() {
    if (typeof Worker === 'undefined') return null;
    try {
        const worker = new Worker(new URL('../workers/import-worker.js', import.meta.url), { type: 'module' });
        let seq = 0;
        const pending = new Map();

        worker.onmessage = (e) => {
            const { id, ok, parsed, error } = e.data || {};
            const entry = pending.get(id);
            if (!entry) return;
            pending.delete(id);
            if (ok) entry.resolve(parsed);
            else entry.reject(new Error(error || 'Worker parse failed'));
        };

        worker.onerror = (err) => {
            for (const entry of pending.values()) {
                entry.reject(new Error(err.message || 'Import worker failed'));
            }
            pending.clear();
        };

        return {
            parse(filename, content, options) {
                return new Promise((resolve, reject) => {
                    const id = ++seq;
                    pending.set(id, { resolve, reject });
                    worker.postMessage({ id, filename, content, options });
                });
            },
            terminate() {
                worker.terminate();
                pending.clear();
            }
        };
    } catch {
        return null;
    }
}

export class ImportView extends HTMLElement {
    constructor() {
        super();
    }

    connectedCallback() {
        this.render();
    }

    render() {
        const supportsFileSystem = 'showDirectoryPicker' in window;

        this.innerHTML = `
            <div class="import-container">
                <h1>Import Data</h1>
                <div class="card">
                    <h2>Import Data</h2>
                    <p>Select CSV, JSON or ICS files or a folder to import data from.</p>
                    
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
                            <button id="folder-btn" class="secondary-btn">Select Folder</button>
                        ` : ''}
                    </div>

                    <div id="status-area" class="import-status-area"></div>
                </div>
            </div>
        `;

        const input = this.querySelector('#csv-input');
        const folderBtn = this.querySelector('#folder-btn');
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
            status.innerHTML = '<div class="import-loading-container">Scanning directory...</div>';

            await this.scanDirectory(dirHandle, files);

            if (files.length === 0) {
                status.innerHTML = '<div class="import-log-warning import-log-item">No files found in selected folder.</div>';
                return;
            }

            await this.processFiles(files);
        } catch (err) {
            if (err.name !== 'AbortError') {
                console.error('Folder selection failed:', err);
                const status = this.querySelector('#status-area');
                status.innerHTML = `<div class="import-log-error import-log-item">Folder selection failed: ${escapeHtml(err.message)}</div>`;
            }
        }
    }

    async scanDirectory(dirHandle, fileList) {
        for await (const entry of dirHandle.values()) {
            if (entry.kind === 'file') {
                if (!isSupportedArchiveEntry(entry.name) && !entry.name.toLowerCase().endsWith('.zip')) {
                    continue;
                }
                try {
                    const file = await entry.getFile();
                    fileList.push(file);
                } catch (e) {
                    console.warn(`Failed to access file ${entry.name}`, e);
                }
            } else if (entry.kind === 'directory') {
                await this.scanDirectory(entry, fileList);
            }
        }
    }

    async processFiles(files) {
        const status = this.querySelector('#status-area');
        const typeSelect = this.querySelector('#type-select');
        const providerSelect = this.querySelector('#provider-select');
        const skipCheckbox = this.querySelector('#skip-unchanged-checkbox');

        const waitFrame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));

        status.innerHTML = `
            <div id="import-loading-indicator" class="import-loading-container">
                <svg width="20" height="20" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" class="spin-animation">
                    <path d="M12 2A10 10 0 1 0 22 12A10 10 0 0 0 12 2Zm0 18a8 8 0 1 1 8-8A8 8 0 0 1 12 20Z" opacity="0.25" fill="currentColor"/>
                    <path d="M12 2V4A8 8 0 0 1 20 12H22A10 10 0 0 0 12 2Z" fill="currentColor"/>
                </svg>
                <span>Starting import of ${files.length} file(s)...</span>
            </div>
        `;

        await waitFrame();

        // Save a rolling OPFS pre-import snapshot whenever an active database already exists
        if (dbService.driver && !dbService.isNode && dataRepository.getTables().length > 0) {
            await saveOpfsCheckpoint(
                dataRepository.exportDatabase(),
                `Pre-import (${files.length} file${files.length === 1 ? '' : 's'})`
            );
        }

        const options = {
            type: typeSelect.value,
            provider: providerSelect.value,
            skipUnchangedFiles: Boolean(skipCheckbox && skipCheckbox.checked)
        };

        let totalSuccess = 0;
        let totalErrors = 0;
        const filesToProcess = [];

        for (const file of files) {
            if (file.name.toLowerCase().endsWith('.zip')) {
                const logItem = document.createElement('div');
                logItem.className = 'import-log-pending';
                logItem.innerHTML = `Extracting <strong>${escapeHtml(file.name)}</strong>...`;
                status.appendChild(logItem);

                try {
                    const zip = await JSZip.loadAsync(file);
                    let extractedCount = 0;
                    let skippedBinaryCount = 0;

                    const entries = Object.values(zip.files).filter(entry => !entry.dir);
                    for (const entry of entries) {
                        if (!isSupportedArchiveEntry(entry.name)) {
                            skippedBinaryCount++;
                            continue;
                        }
                        const uncompressedSize = entry._data && typeof entry._data.uncompressedSize === 'number'
                            ? entry._data.uncompressedSize
                            : 0;
                        if (uncompressedSize > MAX_ARCHIVE_ENTRY_BYTES) {
                            logItem.insertAdjacentHTML(
                                'beforeend',
                                `<div class="import-log-warning import-log-item">Skipped oversized entry ${escapeHtml(entry.name)} (&gt; 100 MB).</div>`
                            );
                            continue;
                        }

                        filesToProcess.push({
                            name: entry.name,
                            bytes: () => entry.async('uint8array')
                        });
                        extractedCount++;
                    }

                    const skipNote = skippedBinaryCount > 0 ? ` (${skippedBinaryCount} non-data files ignored)` : '';
                    logItem.insertAdjacentHTML('beforeend', `<div class="import-log-success import-log-item">Extracted ${extractedCount} data files${skipNote}.</div>`);
                } catch (err) {
                    console.error('Zip extraction error', err);
                    logItem.insertAdjacentHTML('beforeend', `<div class="import-log-error import-log-item">Failed to unzip: ${escapeHtml(err.message)}</div>`);
                    totalErrors++;
                }
            } else {
                filesToProcess.push(file);
            }
        }

        if (filesToProcess.length !== files.length) {
            const spinner = status.querySelector('#import-loading-indicator span');
            if (spinner) spinner.textContent = `Processing ${filesToProcess.length} file(s) (after extraction)...`;
        }

        const workerBridge = createImportWorkerBridge();
        let lastYieldTime = Date.now();

        try {
            for (const file of filesToProcess) {
                const logItem = document.createElement('div');
                logItem.innerHTML = `Processing <strong>${escapeHtml(file.name)}</strong>...`;
                logItem.className = 'import-log-pending';
                status.appendChild(logItem);

                const now = Date.now();
                if (now - lastYieldTime > 50) {
                    status.scrollTop = status.scrollHeight;
                    await waitFrame();
                    lastYieldTime = Date.now();
                }

                try {
                    const rawBytes = typeof file.bytes === 'function'
                        ? await file.bytes()
                        : new Uint8Array(await file.arrayBuffer());
                    const { filename: effectiveName, text } = await decodeImportBytes(rawBytes, file.name);
                    let result;
                    if (workerBridge) {
                        try {
                            const parsed = await workerBridge.parse(effectiveName, text, options);
                            result = parsed.abortedResult
                                ? parsed.abortedResult
                                : await DataImporter.commitParsedImport(effectiveName, parsed, options);
                        } catch {
                            result = await DataImporter.import(effectiveName, text, options);
                        }
                    } else {
                        result = await DataImporter.import(effectiveName, text, options);
                    }

                    logItem.insertAdjacentHTML('beforeend', `<div class="${result.success > 0 ? 'import-log-success' : 'import-log-warning'} import-log-item">
                        ${escapeHtml(result.message)}
                    </div>`);

                    if (result.success > 0) totalSuccess++;
                    if (result.errors > 0) totalErrors++;
                } catch (err) {
                    console.error(err);
                    logItem.insertAdjacentHTML('beforeend', `<div class="import-log-error import-log-item">Error: ${escapeHtml(err.message)}</div>`);
                    totalErrors++;
                }
            }
        } finally {
            if (workerBridge) {
                workerBridge.terminate();
            }
        }

        const spinner = status.querySelector('#import-loading-indicator');
        if (spinner) spinner.remove();

        const doneMsg = document.createElement('div');
        doneMsg.className = 'import-done-message';
        doneMsg.innerHTML = `<strong>Batch Completed.</strong> Files with success: ${totalSuccess}, Files with errors: ${totalErrors}`;
        status.appendChild(doneMsg);
        status.scrollTop = status.scrollHeight;

        if (totalSuccess > 0) {
            this.dispatchEvent(new CustomEvent('data-imported', { bubbles: true }));

            if (dataRepository.hasFileHandle()) {
                const savingMsg = document.createElement('div');
                savingMsg.textContent = 'Saving changes to database file...';
                status.appendChild(savingMsg);
                status.scrollTop = status.scrollHeight;

                try {
                    await dataRepository.saveDatabase();
                    savingMsg.textContent = 'Changes saved to database file successfully.';
                    savingMsg.className = 'import-log-success';
                } catch (e) {
                    savingMsg.textContent = 'Failed to auto-save changes: ' + e.message;
                    savingMsg.className = 'import-log-error';
                }
            } else {
                const unsavedMsg = document.createElement('div');
                unsavedMsg.className = 'import-log-warning import-log-item';
                unsavedMsg.textContent = 'Imported data is not saved to a file yet. Use the Save button at the top of the page to save the database.';
                status.appendChild(unsavedMsg);
                status.scrollTop = status.scrollHeight;
            }
        }
    }
}

customElements.define('import-view', ImportView);
