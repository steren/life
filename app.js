import { dbService } from './src/db.js';
import * as dataRepository from './src/services/data-repository.js';
import { FileStorage } from './src/utils/file-storage.js';
import { describeDbStatus } from './src/utils/db-status.js';
import { escapeHtml } from './src/utils/html.js';
import { SUPPORTED_SOURCE_GROUPS } from './src/utils/supported-sources.js';
import {
    computeNextStoredScheme,
    metaColorSchemeContent,
    normalizeStoredScheme,
    resolveActiveScheme
} from './src/utils/color-scheme.js';
import { formatLocalDate, formatLocalDateTime, parseLocalDate, shiftLocalDays } from './src/utils/day-range.js';
import { getMapTileConfig, setMapTileConfig } from './src/utils/map-tiles.js';
import {
    clearOpfsWorkingDraft,
    getOpfsWorkingDraftInfo,
    loadOpfsWorkingDraft,
    saveOpfsWorkingDraft
} from './src/utils/opfs-backup.js';
import { MapView } from './src/views/map-view.js';
import { TimelineView } from './src/views/timeline-view.js';
import { HealthView } from './src/views/health-view.js';
import { FinanceView } from './src/views/finance-view.js';
import { EnergyView } from './src/views/energy-view.js';
import { MusicView } from './src/views/music-view.js';

import { RawDataView } from './src/views/raw-data-view.js';
import { ImportView } from './src/views/import-view.js';
import './src/components/chart-card/chart-card.js';
import './src/components/date-range-picker/date-range-picker.js';
import './src/components/data-view/data-view.js';
import './src/components/global-search/global-search.js';

// Main App Entry Point

// Visual themes in themes/*.css. The first one is the default.
const SKINS = ['cozy', 'pixel'];

function systemTheme() {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function readStoredScheme() {
    try {
        return normalizeStoredScheme(localStorage.getItem('theme'));
    } catch {
        return null;
    }
}

const initialStoredScheme = readStoredScheme();

const state = {
    // db is now managed by dbService, but we might keep track of loaded status here
    isDbLoaded: false,
    loadedFileName: null,
    isDemo: false,
    currentView: null,
    storedScheme: initialStoredScheme,
    theme: resolveActiveScheme({ storedScheme: initialStoredScheme, systemScheme: systemTheme() }),
    skin: SKINS.includes(localStorage.getItem('skin')) ? localStorage.getItem('skin') : SKINS[0],
    isDirty: false,
    isSaving: false,
    lastSavedTime: null,
    pendingDraft: null,
    startDate: new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString().split('T')[0], // Default 1 year
    endDate: new Date().toISOString().split('T')[0]
};


// DOM Elements
const elements = {
    viewContainer: document.getElementById('view-container'),
    navButtons: document.querySelectorAll('.nav-btn'),
    statusIndicator: document.getElementById('db-status'),
    datePicker: document.getElementById('global-date-picker'),
    searchBtn: document.getElementById('global-search-btn'),
    globalSearch: document.getElementById('global-search'),
    settingsPanel: document.getElementById('settings-panel'),
    themeSelect: document.getElementById('theme-select'),
    themeToggleBtn: document.getElementById('theme-toggle-btn'),
    colorSchemeMeta: document.querySelector('meta[name="color-scheme"]'),
    mapTileSelect: document.getElementById('map-tile-select'),
    mapTileCustomInput: document.getElementById('map-tile-custom-url'),
    themeStylesheet: document.getElementById('theme-stylesheet')
};

let autoSaveTimer = null;
let draftSaveTimer = null;

function scheduleWorkingDraftSave(delayMs = 1200) {
    if (dbService.fileHandle || dbService.isReadOnlyNewerSchema || dbService.isImportingBatch) return;
    if (draftSaveTimer) clearTimeout(draftSaveTimer);
    draftSaveTimer = setTimeout(async () => {
        draftSaveTimer = null;
        if (!state.isDirty || dbService.fileHandle || !dbService.driver || dbService.isImportingBatch) return;
        try {
            await saveOpfsWorkingDraft(dbService.export());
        } catch (err) {
            console.warn('OPFS draft checkpoint failed:', err);
        }
    }, delayMs);
}

function scheduleAutoSave(delayMs = 400) {
    if (dbService.isImportingBatch) return;
    if (!dbService.fileHandle) {
        scheduleWorkingDraftSave();
        return;
    }
    if (dbService.isReadOnlyNewerSchema || dbService.hasExternalConflict) return;
    if (autoSaveTimer) clearTimeout(autoSaveTimer);
    autoSaveTimer = setTimeout(async () => {
        autoSaveTimer = null;
        if (!state.isDirty || !dbService.fileHandle || dbService.isImportingBatch) return;
        state.isSaving = true;
        updateStatus();
        try {
            const saved = await dbService.saveToDisk();
            if (saved) {
                state.isDirty = false;
                state.lastSavedTime = Date.now();
            }
        } catch (err) {
            console.error('Background auto-save failed:', err);
        } finally {
            state.isSaving = false;
            updateStatus();
        }
    }, delayMs);
}

// Initialization
async function init() {
    applySkin(state.skin);
    syncColorScheme(state.storedScheme);

    // Initialize Date Picker & Global Search button
    if (elements.datePicker) {
        elements.datePicker.startDate = state.startDate;
        elements.datePicker.endDate = state.endDate;
        elements.datePicker.hidden = !state.isDbLoaded;
    }
    if (elements.searchBtn) {
        elements.searchBtn.hidden = !state.isDbLoaded;
        const isApple = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');
        const shortcutLabel = isApple ? '⌘K' : 'Ctrl+K';
        const kbdEl = elements.searchBtn.querySelector('.search-trigger-kbd');
        if (kbdEl) kbdEl.textContent = shortcutLabel;
        elements.searchBtn.title = `Search archive (${shortcutLabel})`;
        elements.searchBtn.setAttribute('aria-label', `Search archive (${shortcutLabel})`);
    }

    setupEventListeners();
    // Check for stored DB handle
    // Check for stored DB handle
    await checkStoredDatabase();

    // Listen for DB modifications
    dbService.onModification = () => {
        state.isDbLoaded = !!dbService.db;
        state.isDirty = true;
        updateStatus();
        scheduleAutoSave();
    };

    // Keep dirty/save timers synchronized when ImportView or RawDataView writes directly to disk
    dbService.onSaved = () => {
        if (autoSaveTimer) {
            clearTimeout(autoSaveTimer);
            autoSaveTimer = null;
        }
        if (draftSaveTimer) {
            clearTimeout(draftSaveTimer);
            draftSaveTimer = null;
        }
        state.isDbLoaded = !!dbService.db;
        state.isDirty = false;
        state.lastSavedTime = Date.now();
        updateStatus();
    };

    // Listen for multi-tab / external disk modification conflicts
    dbService.onExternalConflict = () => {
        if (autoSaveTimer) {
            clearTimeout(autoSaveTimer);
            autoSaveTimer = null;
        }
        updateStatus();
    };

    // Register Service Worker for offline shell caching
    if ('serviceWorker' in navigator && window.location.protocol.startsWith('http')) {
        navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
}

function updateStatus() {
    if (elements.datePicker) {
        elements.datePicker.hidden = !state.isDbLoaded;
    }
    if (elements.searchBtn) {
        elements.searchBtn.hidden = !state.isDbLoaded;
    }
    const statusEl = elements.statusIndicator;
    const status = describeDbStatus({
        hasDatabase: !!dbService.db,
        fileName: dbService.fileHandle ? dbService.fileHandle.name : null,
        isDirty: state.isDirty,
        isSaving: state.isSaving,
        isReadOnlyNewer: dbService.isReadOnlyNewerSchema,
        hasConflict: dbService.hasExternalConflict
    });

    statusEl.innerHTML = '';

    const appendCloseBtn = () => {
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'status-close-btn';
        closeBtn.dataset.action = 'close-db';
        const targetName = status.fileName || (state.isDemo ? 'demo database' : (state.loadedFileName || 'database'));
        closeBtn.setAttribute('aria-label', `Close ${targetName}`);
        closeBtn.title = `Close ${targetName}`;
        closeBtn.textContent = '×';
        statusEl.appendChild(closeBtn);
    };

    if (status.state === 'conflict') {
        statusEl.className = 'status-indicator status-unsaved';
        const label = document.createElement('span');
        label.textContent = `File changed externally (${status.fileName || 'database'})`;
        const button = document.createElement('button');
        button.id = 'manual-save-btn';
        button.className = 'btn-small';
        button.textContent = 'Save As';
        statusEl.append(label, button);
        appendCloseBtn();
        return;
    }

    if (status.state === 'readonly') {
        statusEl.className = 'status-indicator status-unsaved';
        const label = document.createElement('span');
        label.textContent = `Read-only (newer schema v${dbService.schemaVersion})`;
        statusEl.appendChild(label);
        appendCloseBtn();
        return;
    }

    if (status.state === 'saving') {
        statusEl.className = 'status-indicator status-autosaved';
        const label = document.createElement('span');
        label.textContent = `Saving to ${status.fileName}…`;
        statusEl.appendChild(label);
        return;
    }

    if (status.state === 'saved') {
        statusEl.className = 'status-indicator status-autosaved';
        const label = document.createElement('span');
        label.textContent = `Saved to ${status.fileName}`;
        statusEl.appendChild(label);
        appendCloseBtn();
        return;
    }

    if (status.state === 'unsaved') {
        statusEl.className = 'status-indicator status-unsaved';
        const label = document.createElement('span');
        label.textContent = status.fileName ? `Unsaved changes (${status.fileName})` : 'Unsaved changes';
        const button = document.createElement('button');
        button.id = 'manual-save-btn';
        button.className = 'btn-small';
        button.textContent = 'Save';
        statusEl.append(label, button);
        appendCloseBtn();
        return;
    }

    if (status.state === 'idle') {
        statusEl.className = 'status-indicator status-autosaved';
        const label = document.createElement('span');
        label.textContent = state.isDemo
            ? 'Demo database'
            : (state.loadedFileName ? `${state.loadedFileName} (read-only)` : 'Database loaded');
        statusEl.appendChild(label);
        appendCloseBtn();
        return;
    }

    statusEl.className = 'status-indicator';
}

function databaseFileName() {
    return `life-dashboard-${new Date().toISOString().slice(0, 10)}.sqlite`;
}

async function handleManualSave() {
    // Saving to a file the user picks keeps a handle around, so later changes
    // are written back to that file instead of downloading a new copy.
    if ('showSaveFilePicker' in window) {
        try {
            const handle = await window.showSaveFilePicker({
                suggestedName: databaseFileName(),
                types: [{
                    description: 'SQLite Database',
                    accept: { 'application/x-sqlite3': ['.sqlite', '.db', '.sqlite3'] }
                }]
            });

            await dbService.saveToDisk(handle, { forceOverwrite: true });
            dbService.setFileHandle(handle);
            await dbService.recordHandleDiskMeta(handle);
            state.isDemo = false;
            state.loadedFileName = handle.name || state.loadedFileName;
            state.isDirty = false;
            state.pendingDraft = null;
            await clearOpfsWorkingDraft();
            updateStatus();

            // Remembering the file only affects the next session, so a failure
            // here must not look like a failed save.
            try {
                await FileStorage.set(handle);
            } catch (err) {
                console.warn('Could not remember the database file for next time:', err);
            }
            return;
        } catch (err) {
            if (err.name === 'AbortError') return;
            console.error('Failed to save to file, falling back to download:', err);
        }
    }

    downloadDatabase();
}

function downloadDatabase() {
    const data = dbService.export();
    const blob = new Blob([data], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = databaseFileName();
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);

    state.isDirty = false;
    state.pendingDraft = null;
    clearOpfsWorkingDraft();
    updateStatus();
}

async function checkStoredDatabase() {
    try {
        state.pendingDraft = await getOpfsWorkingDraftInfo();
        const handle = await FileStorage.get();
        if (!handle) {
            if (state.pendingDraft) {
                renderView(state.currentView);
            }
            return;
        }

        console.log('Found stored database handle');

        // Check permission
        const opts = { mode: 'readwrite' };
        if ((await handle.queryPermission(opts)) === 'granted') {
            await loadDatabaseFromHandle(handle);
        } else {
            console.log('Permission needed for stored handle');
            state.pendingHandle = handle;
            // The view will render a "Resume" button if state.pendingHandle is set
            renderView(state.currentView);
        }
    } catch (e) {
        console.error('Error checking stored DB', e);
    }
}

async function loadDatabaseFromHandle(handle) {
    try {
        const file = await handle.getFile();
        await loadDatabase(file);
        dbService.setFileHandle(handle);
        await dbService.recordHandleDiskMeta(handle);
        state.loadedFileName = handle.name || file.name || null;
        state.isDemo = false;
        state.isDirty = false;
        updateStatus();
        // Ensure it's stored (refresh expiry if handled differently in other browsers, but mainly essentially)
        await FileStorage.set(handle);
        state.pendingHandle = null;
    } catch (e) {
        console.error('Failed to load from handle:', e);
        await FileStorage.clear(); // Clear bad handle
        alert('Failed to load stored database. Please open it again.');
    }
}

async function handleAutoSaveOpen() {
    try {
        const [handle] = await window.showOpenFilePicker({
            types: [{
                description: 'SQLite Database',
                accept: { 'application/x-sqlite3': ['.sqlite', '.db', '.sqlite3'] }
            }],
            multiple: false
        });

        if (handle) {
            await loadDatabaseFromHandle(handle);
        }
    } catch (err) {
        if (err.name !== 'AbortError') {
            console.error('Auto-save open error:', err);
            alert('Failed to open database: ' + err.message);
        }
    }
}


function setupEventListeners() {
    // Settings: theme (skin) selection
    if (elements.themeSelect) {
        elements.themeSelect.addEventListener('change', (e) => {
            const skin = SKINS.includes(e.target.value) ? e.target.value : SKINS[0];
            state.skin = skin;
            localStorage.setItem('skin', skin);
            applySkin(skin);
        });
    }

    // Two-state light/dark toggle backed by a 3-state model (null = system, 'light', 'dark').
    // Divergence against OS preference is checked ONLY on user click, never when OS shifts.
    if (elements.themeToggleBtn) {
        elements.themeToggleBtn.addEventListener('click', () => {
            const nextStored = computeNextStoredScheme({
                storedScheme: state.storedScheme,
                systemScheme: systemTheme()
            });
            try {
                if (nextStored === null) {
                    localStorage.removeItem('theme');
                } else {
                    localStorage.setItem('theme', nextStored);
                }
            } catch {
                // Ignore storage restrictions; apply in-memory scheme regardless
            }
            syncColorScheme(nextStored);
        });
    }

    // Settings: map tile provider / offline mode
    if (elements.mapTileSelect) {
        const tileCfg = getMapTileConfig();
        elements.mapTileSelect.value = tileCfg.mode;
        if (elements.mapTileCustomInput) {
            elements.mapTileCustomInput.value = tileCfg.customUrl;
            elements.mapTileCustomInput.hidden = tileCfg.mode !== 'custom';
        }

        const applyTileConfig = () => {
            const mode = elements.mapTileSelect.value;
            const customUrl = elements.mapTileCustomInput ? elements.mapTileCustomInput.value : '';
            if (elements.mapTileCustomInput) {
                elements.mapTileCustomInput.hidden = mode !== 'custom';
            }
            setMapTileConfig({ mode, customUrl });
        };

        elements.mapTileSelect.addEventListener('change', applyTileConfig);
        if (elements.mapTileCustomInput) {
            elements.mapTileCustomInput.addEventListener('change', applyTileConfig);
        }
    }

    // Warn before closing tab if unsaved changes exist in memory
    window.addEventListener('beforeunload', (e) => {
        if (state.isDirty || state.isSaving) {
            e.preventDefault();
            e.returnValue = '';
        }
    });

    // OS color-scheme listener: never clear a stored override when the OS changes
    // (users with day/night OS schedules keep their explicit override until they toggle back).
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
        if (state.storedScheme === null) {
            syncColorScheme(null);
        }
    });

    // Cross-tab sync for theme override and visual skin
    window.addEventListener('storage', (e) => {
        if (e.key === 'theme' || e.key === null) {
            syncColorScheme(readStoredScheme());
        }
        if ((e.key === 'skin' || e.key === null) && e.newValue && SKINS.includes(e.newValue)) {
            state.skin = e.newValue;
            applySkin(e.newValue);
        }
    });

    // Routing
    window.addEventListener('hashchange', handleRouting);
    window.addEventListener('load', handleRouting);

    // Refresh global date picker bounds when data is imported into a new or existing session
    document.addEventListener('data-imported', () => {
        const wasLoaded = state.isDbLoaded;
        state.isDbLoaded = !!dbService.db;
        const bounds = dataRepository.getDataDateBounds();
        if (bounds && bounds.maxTimestamp) {
            if (elements.datePicker && typeof elements.datePicker.setDataBounds === 'function') {
                elements.datePicker.setDataBounds(bounds.minDate, bounds.maxDate);
            }
            if (!wasLoaded) {
                const startDateObj = new Date(bounds.maxTimestamp);
                startDateObj.setFullYear(startDateObj.getFullYear() - 1);
                state.endDate = bounds.maxDate;
                state.startDate = `${startDateObj.getFullYear()}-${String(startDateObj.getMonth() + 1).padStart(2, '0')}-${String(startDateObj.getDate()).padStart(2, '0')}`;
                if (elements.datePicker) {
                    elements.datePicker.startDate = state.startDate;
                    elements.datePicker.endDate = state.endDate;
                }
            }
        }
        updateStatus();
    });

    // DB Selection (Event Delegation)
    document.addEventListener('change', async (e) => {
        if (e.target && e.target.id === 'start-db-input') {
            const file = e.target.files[0];
            e.target.value = '';
            if (file) {
                console.log('File selected:', file.name);
                await loadDatabase(file);
            }
        }
    });

    document.addEventListener('click', async (e) => {
        if (e.target) {
            if (e.target.closest('[data-action="close-db"]')) {
                e.preventDefault();
                await closeDatabase();
            } else if (e.target.closest('[data-action="show-all-time"]')) {
                e.preventDefault();
                if (elements.datePicker && typeof elements.datePicker.applyPreset === 'function') {
                    const bounds = dataRepository.getDataDateBounds();
                    if (bounds && bounds.minDate && bounds.maxDate) {
                        elements.datePicker.setDataBounds(bounds.minDate, bounds.maxDate);
                    }
                    elements.datePicker.applyPreset('all');
                }
                const rangeBanner = document.getElementById('import-range-banner');
                if (rangeBanner) {
                    rangeBanner.hidden = true;
                }
            } else if (e.target.id === 'load-demo-btn') {
                e.preventDefault();
                await loadDemoDatabase();
            } else if (e.target.closest('#auto-save-btn') || e.target.closest('#open-db-btn')) {
                e.preventDefault();
                if ('showOpenFilePicker' in window) {
                    await handleAutoSaveOpen();
                } else {
                    const fallbackInput = document.getElementById('start-db-input');
                    if (fallbackInput) fallbackInput.click();
                }
            } else if (e.target.id === 'retry-db-btn') {
                e.preventDefault();
                await renderView(state.currentView);
            } else if (e.target.closest('#resume-db-btn')) {
                e.preventDefault();
                if (state.pendingHandle) {
                    // Need to request permission here, inside user gesture
                    if ((await state.pendingHandle.requestPermission({ mode: 'readwrite' })) === 'granted') {
                        await loadDatabaseFromHandle(state.pendingHandle);
                    } else {
                        alert('Permission denied. Cannot load database.');
                    }
                }
            } else if (e.target.closest('#forget-db-btn')) {
                e.preventDefault();
                await FileStorage.clear();
                state.pendingHandle = null;
                await renderView(state.currentView);
            } else if (e.target.id === 'manual-save-btn') {
                e.preventDefault();
                await handleManualSave();
            } else if (e.target.id === 'recover-draft-btn') {
                e.preventDefault();
                await recoverWorkingDraft();
            } else if (e.target.id === 'discard-draft-btn') {
                e.preventDefault();
                await clearOpfsWorkingDraft();
                state.pendingDraft = null;
                await renderView(state.currentView);
            } else if (e.target.id === 'reload-app-btn') {
                e.preventDefault();
                window.location.reload();
            }
        }
    });


    // Global Search trigger, keyboard shortcuts (Ctrl/Cmd+K or '/'), and navigation
    const openGlobalSearch = (opts = {}) => {
        if (!state.isDbLoaded || !elements.globalSearch) return;
        elements.globalSearch.open({
            startDate: state.startDate,
            endDate: state.endDate,
            ...opts
        });
    };

    if (elements.searchBtn) {
        elements.searchBtn.addEventListener('click', () => openGlobalSearch());
    }

    document.addEventListener('open-global-search', (e) => {
        const detail = e.detail || {};
        openGlobalSearch({
            initialQuery: typeof detail.query === 'string' ? detail.query : null,
            scope: detail.scope || 'all'
        });
    });

    if (elements.globalSearch) {
        elements.globalSearch.addEventListener('search-navigate', (e) => {
            navigateToSearchResult(e.detail);
        });
    }

    document.addEventListener('keydown', (e) => {
        if (!state.isDbLoaded || !elements.globalSearch) return;

        if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k') {
            e.preventDefault();
            if (elements.globalSearch.isOpen) {
                elements.globalSearch.close();
            } else {
                openGlobalSearch();
            }
            return;
        }

        if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !elements.globalSearch.isOpen) {
            const modal = document.getElementById('modal-overlay');
            if (modal && !modal.classList.contains('hidden')) return;
            const active = document.activeElement;
            const tag = active ? active.tagName : '';
            if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || active?.isContentEditable) {
                return;
            }
            e.preventDefault();
            openGlobalSearch();
        }
    });

    // Modal keyboard support
    document.addEventListener('keydown', (e) => {
        const modal = document.getElementById('modal-overlay');
        if (!modal || modal.classList.contains('hidden')) return;

        if (e.key === 'Escape') {
            modal.classList.add('hidden');
            return;
        }

        // Focus trap
        if (e.key === 'Tab') {
            const focusable = modal.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
            if (focusable.length === 0) return;
            const first = focusable[0];
            const last = focusable[focusable.length - 1];

            if (e.shiftKey && document.activeElement === first) {
                e.preventDefault();
                last.focus();
            } else if (!e.shiftKey && document.activeElement === last) {
                e.preventDefault();
                first.focus();
            }
        }
    });

    // Global Date Picker
    if (elements.datePicker) {
        elements.datePicker.addEventListener('date-change', (e) => {
            const { startDate, endDate } = e.detail;
            state.startDate = startDate;
            state.endDate = endDate;

            // Update current view if it exists
            if (state.currentViewInstance) {
                state.currentViewInstance.setAttribute('start-date', startDate);
                state.currentViewInstance.setAttribute('end-date', endDate);
            }
        });
    }
}

// Swaps the themes/*.css stylesheet. Charts read their palette from CSS
// variables at draw time, so the view is re-rendered once the new one is live.
function applySkin(skin) {
    document.documentElement.setAttribute('data-skin', skin);

    if (elements.themeSelect) {
        elements.themeSelect.value = skin;
    }

    const href = `themes/${skin}.css`;
    if (!elements.themeStylesheet || elements.themeStylesheet.getAttribute('href') === href) {
        return;
    }

    elements.themeStylesheet.addEventListener('load', () => {
        applyTheme(state.theme);
        // Re-run routing so the view and its subview redraw with the new palette
        state.currentView = null;
        handleRouting();
    }, { once: true });
    elements.themeStylesheet.setAttribute('href', href);
}

// Applies a stored color-scheme override ('light' | 'dark') or null (follow OS).
function syncColorScheme(storedScheme) {
    state.storedScheme = normalizeStoredScheme(storedScheme);
    state.theme = resolveActiveScheme({
        storedScheme: state.storedScheme,
        systemScheme: systemTheme()
    });

    if (elements.colorSchemeMeta) {
        elements.colorSchemeMeta.setAttribute('content', metaColorSchemeContent(state.storedScheme));
    }

    applyTheme(state.theme);
}

function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);

    if (elements.themeToggleBtn) {
        const nextLabel = theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme';
        elements.themeToggleBtn.setAttribute('aria-label', nextLabel);
        elements.themeToggleBtn.setAttribute('title', nextLabel);
    }

    // Notify current view if it supports theme updates
    if (state.currentViewInstance && typeof state.currentViewInstance.updateTheme === 'function') {
        state.currentViewInstance.updateTheme(theme);
    }
}

function parseHashRoute(hashStr = window.location.hash) {
    const raw = String(hashStr || '#/map').replace(/^#/, '');
    const qIdx = raw.indexOf('?');
    const pathPart = qIdx === -1 ? raw : raw.slice(0, qIdx);
    const queryPart = qIdx === -1 ? '' : raw.slice(qIdx + 1);
    const parts = pathPart.split('/').filter(Boolean);
    return {
        parts,
        viewName: parts[0] || null,
        subViewName: parts[1] || null,
        restParts: parts.slice(2),
        queryPart
    };
}

function syncCurrentSubViewFromHash() {
    if (!state.currentViewInstance || typeof state.currentViewInstance.loadSubView !== 'function') {
        return;
    }
    const { viewName, subViewName, restParts, queryPart } = parseHashRoute(window.location.hash);
    if (viewName && viewName === state.currentView) {
        state.currentViewInstance.loadSubView(subViewName, restParts, queryPart);
    }
}

async function handleRouting() {
    const { parts, viewName, subViewName, restParts, queryPart } = parseHashRoute(window.location.hash);

    // Default to map if empty
    if (parts.length === 0 || !viewName) {
        window.location.hash = '#/map';
        return;
    }

    if (state.currentView !== viewName || (!state.currentViewInstance && state.isDbLoaded)) {
        state.currentView = viewName;
        await renderView(viewName);
    }

    // Update Nav Activity
    elements.navButtons.forEach(btn => {
        const btnHash = btn.getAttribute('href');
        if (btnHash === `#/${viewName}`) {
            btn.classList.add('active');
            btn.setAttribute('aria-current', 'page');
        } else {
            btn.classList.remove('active');
            btn.removeAttribute('aria-current');
        }
    });

    // Handle Subview (including multi-segment targets like #/timeline/year/2025 or #/timeline/day/2025-08-18)
    if (state.currentViewInstance && typeof state.currentViewInstance.loadSubView === 'function') {
        state.currentViewInstance.loadSubView(subViewName, restParts, queryPart);
    }
}

// Deprecated in favor of direct hash manipulation, but kept for compatibility if needed
function switchView(viewName) {
    window.location.hash = `#/${viewName}`;
}

function ensureDateInActiveRange(dateStr) {
    if (!dateStr) return false;
    if (state.startDate && state.endDate && dateStr >= state.startDate && dateStr <= state.endDate) {
        return false;
    }

    const targetDate = parseLocalDate(dateStr);
    if (Number.isNaN(targetDate.getTime())) return false;

    const bounds = dataRepository.getDataDateBounds();
    let nextStart = formatLocalDate(shiftLocalDays(targetDate.getTime(), -90));
    let nextEnd = formatLocalDate(shiftLocalDays(targetDate.getTime(), 30));

    if (bounds?.minDate && nextStart < bounds.minDate) nextStart = bounds.minDate;
    if (bounds?.maxDate && nextEnd > bounds.maxDate) nextEnd = bounds.maxDate;
    if (nextStart > dateStr) nextStart = dateStr;
    if (nextEnd < dateStr) nextEnd = dateStr;

    state.startDate = nextStart;
    state.endDate = nextEnd;

    if (elements.datePicker) {
        elements.datePicker.startDate = nextStart;
        elements.datePicker.endDate = nextEnd;
    }
    if (state.currentViewInstance) {
        state.currentViewInstance.setAttribute('start-date', nextStart);
        state.currentViewInstance.setAttribute('end-date', nextEnd);
    }
    return true;
}

async function navigateToRoute(routePath) {
    const cleanInput = String(routePath || 'map').replace(/^#?\/?/, '');
    const { parts, subViewName, restParts, queryPart } = parseHashRoute(`#/${cleanInput}`);
    const viewName = parts[0] || 'map';
    const targetHash = `#/${parts.join('/')}${queryPart ? `?${queryPart}` : ''}`;

    if (state.currentView !== viewName || !state.currentViewInstance) {
        state.currentView = viewName;
        await renderView(viewName);
    }

    if (window.location.hash !== targetHash) {
        window.location.hash = targetHash;
    }

    elements.navButtons.forEach(btn => {
        const btnHash = btn.getAttribute('href');
        if (btnHash === `#/${viewName}`) {
            btn.classList.add('active');
            btn.setAttribute('aria-current', 'page');
        } else {
            btn.classList.remove('active');
            btn.removeAttribute('aria-current');
        }
    });

    if (state.currentViewInstance && typeof state.currentViewInstance.loadSubView === 'function') {
        state.currentViewInstance.loadSubView(subViewName, restParts, queryPart);
    }
}

async function navigateToSearchResult({ item, action, query } = {}) {
    if (!item) return;
    const targetAction = action || item.targetView || 'timeline';

    if (item.date) {
        ensureDateInActiveRange(item.date);
    }

    if (targetAction === 'map') {
        await navigateToRoute('map');
        if (state.currentViewInstance && typeof state.currentViewInstance.focusLocation === 'function') {
            state.currentViewInstance.focusLocation({
                lat: item.lat,
                lng: item.lng,
                title: item.title,
                subtitle: item.subtitle,
                date: item.date,
                note: item.note
            });
        }
        return;
    }

    if (targetAction === 'finance') {
        await navigateToRoute('finance');
        if (state.currentViewInstance && typeof state.currentViewInstance.applyExternalSearch === 'function') {
            state.currentViewInstance.applyExternalSearch({
                query: query || item.title || '',
                accountId: item.accountId ?? null
            });
        }
        return;
    }

    if (targetAction !== 'timeline') {
        await navigateToRoute(targetAction);
        return;
    }

    const timelineRoute = item.date ? `timeline/day/${item.date}` : 'timeline';
    await navigateToRoute(timelineRoute);
    if (item.date && state.currentViewInstance && typeof state.currentViewInstance.focusDate === 'function') {
        await state.currentViewInstance.focusDate(item.date, { highlightQuery: query || '', updateHash: false });
    }
}

async function renderView(viewName) {
    elements.viewContainer.innerHTML = ''; // Clear container

    // Optional: Destroy previous view instance
    if (state.currentViewInstance && state.currentViewInstance.destroy) {
        state.currentViewInstance.destroy();
    }
    state.currentViewInstance = null;

    if (!state.isDbLoaded && viewName !== 'data' && viewName !== 'import') {
        if (dbService.db === null) {
            const supportsFileSystem = 'showOpenFilePicker' in window;
            const hasResume = Boolean(state.pendingHandle);
            const resumeName = hasResume && state.pendingHandle.name
                ? state.pendingHandle.name
                : 'Previous Session';

            const resumeSection = hasResume ? `
                <div class="resume-row">
                    <button id="resume-db-btn" type="button" class="primary-btn resume-btn"
                        title="Resume ${escapeHtml(resumeName)}">
                        <span class="resume-btn-label">Resume ${escapeHtml(resumeName)}</span>
                    </button>
                    <button id="forget-db-btn" type="button" class="icon-btn resume-forget-btn"
                        aria-label="Forget ${escapeHtml(resumeName)}"
                        title="Forget ${escapeHtml(resumeName)}">&times;</button>
                </div>
                <span class="separator">or</span>
            ` : '';

            const autoSaveBtnLabel = hasResume ? 'Open Another Database' : 'Open Existing Database';
            const fileInputLabelText = supportsFileSystem
                ? 'Open Read-Only'
                : (hasResume ? 'Open Another Database' : 'Open Existing Database');
            const importBtnClass = hasResume ? 'secondary-btn' : 'primary-btn';

            const actionButtons = `
                ${resumeSection}
                <a href="#/import" id="start-import-btn" class="${importBtnClass}">Import Your Data</a>
                ${supportsFileSystem ? `
                    <button id="auto-save-btn" type="button" class="secondary-btn">${autoSaveBtnLabel}</button>
                ` : ''}
                <div class="file-input-wrapper">
                    <input type="file" id="start-db-input" accept=".sqlite,.db,.sqlite3" class="file-input">
                    <label for="start-db-input" class="secondary-btn">${fileInputLabelText}</label>
                </div>
                <div class="welcome-actions">
                    <button id="load-demo-btn" type="button" class="secondary-btn">Load Demo Database</button>
                </div>
            `;

            const draftBanner = state.pendingDraft ? `
                <div class="resume-container">
                    <button id="recover-draft-btn" class="primary-btn">Recover Unsaved Session (${escapeHtml(formatLocalDateTime(state.pendingDraft.timestamp, { omitMidnight: false }) || '')})</button>
                    <button id="discard-draft-btn" class="secondary-btn text-small">Discard Draft</button>
                </div>
            ` : '';

            const supportedHtml = `
                <div class="welcome-sources">
                    <h3 class="welcome-sources-heading">Supported Data Sources</h3>
                    <div class="welcome-sources-grid">
                        ${SUPPORTED_SOURCE_GROUPS.map(group => `
                            <div class="welcome-source-group">
                                <span class="welcome-source-cat">${escapeHtml(group.category)}</span>
                                <div class="welcome-source-tags">
                                    ${group.sources.map(src => `<span class="welcome-source-tag" title="${escapeHtml(src.detail)}">${escapeHtml(src.name)}</span>`).join('')}
                                </div>
                            </div>
                        `).join('')}
                    </div>
                </div>
            `;

            elements.viewContainer.innerHTML = `
                <div class="welcome-screen">
                    <div class="placeholder-message">
                        <h2>Welcome to Life Dashboard</h2>
                        <p>Start by importing your exported data to build a local SQLite database, open an existing file, or explore the demo.</p>
                        <div class="welcome-controls">
                            ${draftBanner}
                            ${actionButtons}
                        </div>
                        ${supportedHtml}
                    </div>
                </div>
            `;

            // Event listener is handled via delegation in setupEventListeners
            return;
        }
    }

    let tagName;

    switch (viewName) {
        case 'map':
            tagName = 'map-view';
            break;
        case 'timeline':
            tagName = 'timeline-view';
            break;
        case 'health':
            tagName = 'health-view';
            break;
        case 'finance':
            tagName = 'finance-view';
            break;
        case 'energy':
            tagName = 'energy-view';
            break;
        case 'music':
            tagName = 'music-view';
            break;
        case 'data':
            tagName = 'raw-data-view';
            break;
        case 'import':
            tagName = 'import-view';
            break;
        default:
            tagName = null;
    }

    if (tagName) {
        const element = document.createElement(tagName);
        // Set dates immediately
        element.setAttribute('start-date', state.startDate);
        element.setAttribute('end-date', state.endDate);

        elements.viewContainer.appendChild(element);
        state.currentViewInstance = element;

        // Focus management: move focus to new content
        requestAnimationFrame(() => {
            const heading = element.querySelector('h2, h3');
            if (heading) {
                heading.setAttribute('tabindex', '-1');
                heading.focus();
            } else {
                elements.viewContainer.setAttribute('tabindex', '-1');
                elements.viewContainer.focus();
            }
        });
    } else {
        elements.viewContainer.innerHTML = `
            <div class="view-placeholder">
                <h2>${viewName.charAt(0).toUpperCase() + viewName.slice(1)} View</h2>
                <p>This view is under construction.</p>
            </div>
        `;
    }
}

async function closeDatabase() {
    if (!dbService.db || state.isSaving) return;

    if (autoSaveTimer) {
        clearTimeout(autoSaveTimer);
        autoSaveTimer = null;
    }
    if (draftSaveTimer) {
        clearTimeout(draftSaveTimer);
        draftSaveTimer = null;
    }

    if (state.isDirty && dbService.fileHandle && !dbService.isReadOnlyNewerSchema && !dbService.hasExternalConflict) {
        state.isSaving = true;
        updateStatus();
        try {
            const saved = await dbService.saveToDisk();
            if (saved) {
                state.isDirty = false;
                state.lastSavedTime = Date.now();
            }
        } catch (err) {
            console.error('Failed to flush pending changes before close:', err);
            state.isSaving = false;
            updateStatus();
            if (!window.confirm('Could not save pending changes to disk. Close anyway and discard unsaved changes?')) {
                return;
            }
        } finally {
            state.isSaving = false;
        }
    } else if (state.isDirty) {
        if (!window.confirm('Close database and discard unsaved changes?')) {
            return;
        }
        await clearOpfsWorkingDraft();
        state.pendingDraft = null;
    }

    let rememberedHandle = dbService.fileHandle || state.pendingHandle || null;
    if (!rememberedHandle) {
        try {
            rememberedHandle = await FileStorage.get();
        } catch {
            rememberedHandle = null;
        }
    }

    dbService.setFileHandle(null);
    dbService.close();
    if (elements.globalSearch && elements.globalSearch.isOpen) {
        elements.globalSearch.close();
    }

    state.isDbLoaded = false;
    state.isDirty = false;
    state.isSaving = false;
    state.loadedFileName = null;
    state.isDemo = false;
    state.pendingHandle = rememberedHandle || null;

    updateStatus();
    await renderView(state.currentView || 'map');
}

async function loadDatabase(file, { isDemo = false } = {}) {
    try {
        if (autoSaveTimer) {
            clearTimeout(autoSaveTimer);
            autoSaveTimer = null;
        }
        if (draftSaveTimer) {
            clearTimeout(draftSaveTimer);
            draftSaveTimer = null;
        }

        const placeholder = document.querySelector('.placeholder-message');
        if (placeholder) placeholder.innerHTML = '<p>Loading database...</p>';

        dbService.setFileHandle(null);
        await dbService.connect(file);
        state.isDbLoaded = true;
        state.isDemo = Boolean(isDemo);
        state.loadedFileName = file && file.name ? file.name : null;
        state.isDirty = false;
        state.pendingDraft = null;
        await clearOpfsWorkingDraft();
        updateStatus(); // Update status on load

        console.log('Database loaded successfully');

        // Update Date Range based on earliest & latest data bounds
        const bounds = dataRepository.getDataDateBounds();
        if (bounds && bounds.maxTimestamp) {
            const endDateObj = new Date(bounds.maxTimestamp);
            const startDateObj = new Date(bounds.maxTimestamp);
            startDateObj.setFullYear(startDateObj.getFullYear() - 1);

            state.endDate = bounds.maxDate || endDateObj.toISOString().split('T')[0];
            state.startDate = `${startDateObj.getFullYear()}-${String(startDateObj.getMonth() + 1).padStart(2, '0')}-${String(startDateObj.getDate()).padStart(2, '0')}`;

            if (elements.datePicker) {
                if (typeof elements.datePicker.setDataBounds === 'function') {
                    elements.datePicker.setDataBounds(bounds.minDate, bounds.maxDate);
                }
                elements.datePicker.startDate = state.startDate;
                elements.datePicker.endDate = state.endDate;
            }
        }

        // Refresh current view and apply any sub-route from URL hash
        await renderView(state.currentView);
        syncCurrentSubViewFromHash();

    } catch (err) {
        console.error('Failed to load database:', err);
        const placeholder = document.querySelector('.placeholder-message');
        if (placeholder) {
            placeholder.innerHTML = `
                <h2>Error</h2>
                <p>Failed to load database. Please ensure it is a valid SQLite file.</p>
                <button id="retry-db-btn" class="primary-btn">Try Again</button>
            `;
        }
    }
}

async function recoverWorkingDraft() {
    try {
        const bytes = await loadOpfsWorkingDraft();
        if (!bytes || bytes.byteLength === 0) {
            await clearOpfsWorkingDraft();
            state.pendingDraft = null;
            await renderView(state.currentView);
            return;
        }
        await dbService.connectBytes(bytes);
        state.isDbLoaded = true;
        state.isDirty = true;
        state.pendingDraft = null;
        updateStatus();

        const bounds = dataRepository.getDataDateBounds();
        if (bounds && bounds.maxTimestamp) {
            const startDateObj = new Date(bounds.maxTimestamp);
            startDateObj.setFullYear(startDateObj.getFullYear() - 1);
            state.endDate = bounds.maxDate;
            state.startDate = `${startDateObj.getFullYear()}-${String(startDateObj.getMonth() + 1).padStart(2, '0')}-${String(startDateObj.getDate()).padStart(2, '0')}`;
            if (elements.datePicker) {
                if (typeof elements.datePicker.setDataBounds === 'function') {
                    elements.datePicker.setDataBounds(bounds.minDate, bounds.maxDate);
                }
                elements.datePicker.startDate = state.startDate;
                elements.datePicker.endDate = state.endDate;
            }
        }
        await renderView(state.currentView);
        syncCurrentSubViewFromHash();
    } catch (err) {
        console.error('Failed to recover working draft:', err);
        await clearOpfsWorkingDraft();
        state.pendingDraft = null;
        await renderView(state.currentView);
    }
}

async function loadDemoDatabase() {
    try {
        const placeholder = document.querySelector('.placeholder-message');
        if (placeholder) placeholder.innerHTML = '<p>Loading demo database...</p>';

        const response = await fetch(`demo.sqlite?v=${Date.now()}`);
        if (!response.ok) throw new Error('Failed to fetch demo database');

        const blob = await response.blob();
        const file = new File([blob], 'demo.sqlite', { type: 'application/x-sqlite3' });

        await loadDatabase(file, { isDemo: true });
    } catch (err) {
        console.error('Failed to load demo database:', err);
        const placeholder = document.querySelector('.placeholder-message');
        if (placeholder) {
            placeholder.innerHTML = `
                <h2>Error</h2>
                <p>Failed to load demo database. Please ensure 'demo.sqlite' is in the root directory.</p>
                <button id="reload-app-btn" class="primary-btn">Reload</button>
            `;
        }
    }
}

init();
