import { dbService } from '../db.js';
import * as dataRepository from '../services/data-repository.js';
import { showAlertDialog } from '../components/app-dialog/app-dialog.js';
import { DataView } from '../components/data-view/data-view.js';
import { formatLocalDateTime } from '../utils/day-range.js';
import { escapeHtml } from '../utils/html.js';
import { listOpfsCheckpoints, loadOpfsCheckpoint, saveOpfsCheckpoint } from '../utils/opfs-backup.js';
import { highlightSearchHtml, tokenizeSearchQuery } from '../utils/search.js';

const ROWS_PER_PAGE = 100;

function setEnabled(element, enabled) {
    if (!element) return;
    element.disabled = !enabled;
    element.style.opacity = enabled ? '1' : '0.5';
    element.style.cursor = enabled ? 'pointer' : 'not-allowed';
}

function formatDatetimeLocalValue(ts) {
    if (ts === null || ts === undefined || Number.isNaN(Number(ts))) return '';
    const d = new Date(Number(ts));
    if (Number.isNaN(d.getTime())) return '';
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}T${hh}:${mi}`;
}

export class RawDataView extends DataView {
    constructor() {
        super();
        this.currentTable = null;
        this.searchQuery = '';
        this.sortColumn = null;
        this.sortDir = 'DESC';
        this.page = 1;
        this.pageCount = 1;
        this._searchDebounceTimer = null;
    }

    connectedCallback() {
        super.connectedCallback();
        this.render();
    }

    disconnectedCallback() {
        clearTimeout(this._searchDebounceTimer);
        super.disconnectedCallback();
    }

    async render() {
        const template = document.getElementById('raw-data-view-template');
        this.replaceChildren(template.content.cloneNode(true));

        const importContainer = this.querySelector('#import-view-container');
        if (importContainer) {
            const importView = document.createElement('import-view');
            importView.addEventListener('data-imported', () => {
                this.refreshTableOptions();
                this.refreshSnapshotOptions();
                if (this.currentTable) this.loadTableData();
            });
            importContainer.appendChild(importView);
        }

        const style = document.createElement('style');
        style.textContent = `
            .data-view-layout {
                display: flex;
                flex-direction: column;
                gap: 2rem;
            }
            .data-section {
                border: none;
                padding: 1rem 0;
                background: var(--bg-color);
            }
            .data-section h3 {
                border-bottom: none;
                padding-bottom: 0.5rem;
                margin-bottom: 1rem;
                text-transform: var(--label-transform);
                font-size: 1.1rem;
            }
            .section-controls {
                display: flex;
                gap: 0.75rem;
                flex-wrap: wrap;
                align-items: center;
            }
            import-view h1, import-view .card > h2 {
                display: none;
            }
            import-view .card {
                border: none;
                padding: 0;
                margin: 0;
            }
            import-view .import-container {
                padding: 0;
            }
            import-view {
                padding: 0 !important;
            }
            import-view .import-actions {
                display: flex;
                align-items: center;
                gap: 1rem;
                flex-wrap: wrap;
            }
            import-view .file-input-wrapper {
                display: inline-flex;
                align-items: center;
            }
            .note-cell-container {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 0.5rem;
                width: 100%;
                min-width: 150px;
            }
            .note-text {
                flex: 1;
                white-space: normal;
                word-break: break-word;
            }
            .placeholder-note {
                color: var(--text-muted);
                font-style: italic;
                cursor: pointer;
            }
            .edit-note-btn {
                background: none;
                border: none;
                cursor: pointer;
                font-size: 0.85rem;
                padding: 2px 4px;
                opacity: 0.5;
                transition: opacity 0.2s;
            }
            .note-cell-container:hover .edit-note-btn {
                opacity: 1;
            }
            .note-edit-input, .row-inline-input {
                width: 100%;
                min-width: 96px;
                height: 32px;
                min-height: 32px;
                padding: 0 0.5rem;
                font-family: var(--font-ui);
                font-size: 0.85rem;
                border: var(--border-width) solid var(--border-color);
                border-radius: var(--radius);
                background: var(--card-bg);
                color: var(--text-color);
            }
            .row-actions-cell {
                display: flex;
                gap: 0.35rem;
                white-space: nowrap;
            }
            @media (pointer: coarse) {
                .edit-note-btn {
                    opacity: 0.85;
                    min-width: 32px;
                    min-height: 32px;
                }
                .note-edit-input, .row-inline-input {
                    height: 38px;
                    min-height: 38px;
                    font-size: 16px;
                }
            }
        `;
        this.appendChild(style);

        this.loadTableOptions();
        await this.refreshSnapshotOptions();
        if (this.currentTable) {
            await this.loadTableData();
        }
    }

    onDateRangeChanged() {
        this.page = 1;
        this.loadTableData();
    }

    loadTableOptions() {
        const downloadBtn = this.querySelector('#download-db-btn');
        if (downloadBtn) {
            downloadBtn.addEventListener('click', () => this.downloadDatabase());
        }

        const optimizeBtn = this.querySelector('#optimize-db-btn');
        if (optimizeBtn) {
            optimizeBtn.addEventListener('click', () => this.handleOptimizeDatabase());
        }

        const restoreBtn = this.querySelector('#restore-snapshot-btn');
        if (restoreBtn) {
            restoreBtn.addEventListener('click', () => this.handleRestoreSnapshot());
        }

        const select = this.querySelector('#data-table-select');
        const searchInput = this.querySelector('#data-search-input');
        select.addEventListener('change', (e) => {
            this.currentTable = e.target.value;
            this.searchQuery = '';
            this.sortColumn = null;
            this.sortDir = 'DESC';
            if (searchInput) {
                searchInput.value = '';
                searchInput.disabled = !this.currentTable;
            }
            this.page = 1;
            this.resetAddRow();
            this.loadTableData();
        });

        if (searchInput) {
            searchInput.value = this.searchQuery;
            searchInput.disabled = !this.currentTable;
            searchInput.addEventListener('input', () => {
                const next = searchInput.value;
                clearTimeout(this._searchDebounceTimer);
                const apply = () => {
                    if (this.searchQuery === next) return;
                    this.searchQuery = next;
                    this.page = 1;
                    this.loadTableData();
                };
                if (!next.trim()) {
                    apply();
                } else {
                    this._searchDebounceTimer = setTimeout(apply, 120);
                }
            });
        }

        const prevBtn = this.querySelector('#data-page-prev');
        const nextBtn = this.querySelector('#data-page-next');
        if (prevBtn) prevBtn.addEventListener('click', () => this.goToPage(this.page - 1));
        if (nextBtn) nextBtn.addEventListener('click', () => this.goToPage(this.page + 1));

        const addRowBtn = this.querySelector('#add-row-btn');
        const addRowForm = this.querySelector('#add-row-form');
        if (addRowBtn && addRowForm) {
            addRowBtn.addEventListener('click', () => this.toggleAddRowForm());
            addRowForm.addEventListener('submit', (e) => {
                e.preventDefault();
                this.submitAddRow();
            });
        }

        this.refreshTableOptions();
    }

    async refreshSnapshotOptions() {
        const select = this.querySelector('#restore-snapshot-select');
        const btn = this.querySelector('#restore-snapshot-btn');
        if (!select || !btn) return;

        const checkpoints = await listOpfsCheckpoints();
        if (checkpoints.length === 0) {
            select.hidden = true;
            btn.hidden = true;
            return;
        }

        select.innerHTML = checkpoints.map(cp => {
            const when = formatLocalDateTime(cp.timestamp, { omitMidnight: false }) || '';
            const sizeKb = Math.max(1, Math.round((cp.sizeBytes || 0) / 1024));
            return `<option value="${escapeHtml(cp.fileName)}">${escapeHtml(cp.label)} (${escapeHtml(when)} · ${sizeKb} KB)</option>`;
        }).join('');
        select.hidden = false;
        btn.hidden = false;
    }

    async handleOptimizeDatabase() {
        try {
            dataRepository.optimizeDatabase();
            this.setAddRowStatus('success', 'Database optimized (VACUUM + ANALYZE completed).');
        } catch (err) {
            this.setAddRowStatus('error', `Optimize failed: ${err.message}`);
        }
    }

    async handleRestoreSnapshot() {
        const select = this.querySelector('#restore-snapshot-select');
        if (!select || !select.value) return;

        try {
            const bytes = await loadOpfsCheckpoint(select.value);
            if (!bytes) {
                this.setAddRowStatus('error', 'Selected snapshot could not be read.');
                return;
            }
            await dbService.restoreFromBytes(bytes);
            this.refreshTableOptions();
            if (this.currentTable) {
                await this.loadTableData();
            }
            this.setAddRowStatus('success', 'Snapshot restored into memory.');
        } catch (err) {
            this.setAddRowStatus('error', `Restore failed: ${err.message}`);
        }
    }

    refreshTableOptions() {
        const tables = dataRepository.getTables();
        const select = this.querySelector('#data-table-select');
        const downloadBtn = this.querySelector('#download-db-btn');
        const optimizeBtn = this.querySelector('#optimize-db-btn');
        const closeBtn = this.querySelector('#close-db-panel-btn');
        const demoBtn = this.querySelector('#load-demo-btn');

        setEnabled(downloadBtn, tables.length > 0);
        setEnabled(optimizeBtn, tables.length > 0 && !dbService.isReadOnlyNewerSchema);
        setEnabled(closeBtn, Boolean(dbService.db));
        setEnabled(demoBtn, true);
        setEnabled(select, tables.length > 0);
        const searchInput = this.querySelector('#data-search-input');
        if (searchInput) {
            searchInput.disabled = !this.currentTable || tables.length === 0;
        }

        if (tables.length === 0) {
            select.innerHTML = '<option value="" disabled selected>No tables found</option>';
            return;
        }

        const selected = this.currentTable;
        const rowCounts = dataRepository.getTableRowCounts();
        select.innerHTML = '<option value="" disabled selected>Select Table</option>' +
            tables.map(t => {
                const cnt = rowCounts[t];
                const label = typeof cnt === 'number' ? `${t} (${cnt.toLocaleString()})` : t;
                return `<option value="${escapeHtml(t)}">${escapeHtml(label)}</option>`;
            }).join('');
        if (selected && tables.includes(selected)) select.value = selected;
    }

    selectTable(tableName) {
        const tables = dataRepository.getTables();
        if (!tableName || !tables.includes(tableName)) return;
        const select = this.querySelector('#data-table-select');
        const searchInput = this.querySelector('#data-search-input');
        this.currentTable = tableName;
        this.searchQuery = '';
        this.sortColumn = null;
        this.sortDir = 'DESC';
        if (select) select.value = tableName;
        if (searchInput) {
            searchInput.value = '';
            searchInput.disabled = false;
        }
        this.page = 1;
        this.resetAddRow();
        this.loadTableData();
        if (select && typeof select.scrollIntoView === 'function') {
            select.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
    }

    resetAddRow() {
        const btn = this.querySelector('#add-row-btn');
        const form = this.querySelector('#add-row-form');
        const status = this.querySelector('#add-row-status');

        if (btn) {
            btn.hidden = !this.currentTable || dbService.isReadOnlyNewerSchema;
            btn.textContent = 'Add Row';
        }
        if (form) {
            form.replaceChildren();
            form.hidden = true;
        }
        if (status) status.hidden = true;
    }

    toggleAddRowForm() {
        const form = this.querySelector('#add-row-form');
        if (!form || !this.currentTable) return;

        if (!form.hidden) {
            this.resetAddRow();
            return;
        }

        const columns = dataRepository.getTableColumns(this.currentTable)
            .filter(col => col.name !== 'id' && col.name !== 'source' && col.name !== 'import_batch_id');

        form.innerHTML = columns.map(col => {
            const isNumeric = ['INTEGER', 'REAL', 'NUMERIC'].includes((col.type || '').toUpperCase());
            const isTimestamp = col.name === 'timestamp' || col.name.endsWith('_timestamp');
            const isCalendarDate = col.name === 'date';

            let input;
            if (isTimestamp) {
                input = `<input type="datetime-local" id="add-row-field-${escapeHtml(col.name)}" name="${escapeHtml(col.name)}">`;
            } else if (isCalendarDate) {
                input = `<input type="date" id="add-row-field-${escapeHtml(col.name)}" name="${escapeHtml(col.name)}">`;
            } else if (isNumeric) {
                input = `<input type="number" step="any" id="add-row-field-${escapeHtml(col.name)}" name="${escapeHtml(col.name)}">`;
            } else {
                input = `<input type="text" id="add-row-field-${escapeHtml(col.name)}" name="${escapeHtml(col.name)}">`;
            }

            return `
                <label for="add-row-field-${escapeHtml(col.name)}">${escapeHtml(col.name)}</label>
                ${input}
            `;
        }).join('') + `
            <span></span>
            <button type="submit" class="primary-btn">Save Row</button>
        `;

        const btn = this.querySelector('#add-row-btn');
        if (btn) btn.textContent = 'Cancel';
        form.hidden = false;
    }

    async submitAddRow() {
        const form = this.querySelector('#add-row-form');
        if (!form || !this.currentTable) return;

        const data = {};
        for (const input of form.querySelectorAll('input')) {
            const value = input.value.trim();
            if (value === '') continue;

            if (input.type === 'datetime-local') {
                const ts = new Date(value).getTime();
                if (isNaN(ts)) continue;
                data[input.name] = ts;
            } else if (input.type === 'number') {
                data[input.name] = Number(value);
            } else {
                data[input.name] = value;
            }
        }

        if (Object.keys(data).length === 0) {
            this.setAddRowStatus('warning', 'Fill in at least one field.');
            return;
        }
        data.source = 'manual';

        try {
            dataRepository.insertRecord(this.currentTable, data);
            this.resetAddRow();
            this.refreshTableOptions();
            this.setAddRowStatus('success', `Row added to ${this.currentTable}.`);
            await this.loadTableData();
        } catch (err) {
            console.error('Add row failed', err);
            this.setAddRowStatus('error', `Error: ${err.message}`);
        }
    }

    setAddRowStatus(kind, text) {
        const status = this.querySelector('#add-row-status');
        if (!status) return;
        status.className = `import-log-item import-log-${kind}`;
        status.textContent = text;
        status.hidden = false;
    }

    async downloadDatabase() {
        try {
            const data = dataRepository.exportDatabase();
            const blob = new Blob([data], { type: 'application/octet-stream' });
            const url = URL.createObjectURL(blob);

            const a = document.createElement('a');
            a.href = url;
            a.download = 'life-dashboard.sqlite';
            document.body.appendChild(a);
            a.click();

            document.body.removeChild(a);
            URL.revokeObjectURL(url);
        } catch (error) {
            console.error('Failed to export database:', error);
            await showAlertDialog({
                title: 'Export failed',
                message: 'Failed to export database.'
            });
        }
    }

    goToPage(page) {
        if (page < 1 || page > this.pageCount) return;
        this.page = page;
        this.loadTableData();
    }

    async handleDeleteRow(row) {
        try {
            dataRepository.deleteRecord(this.currentTable, row.id);
            this.refreshTableOptions();
            this.setAddRowStatus('success', `Deleted row #${row.id} from ${this.currentTable}.`);
            await this.loadTableData();
        } catch (err) {
            this.setAddRowStatus('error', `Delete failed: ${err.message}`);
        }
    }

    async handleRollbackBatch(row) {
        try {
            if (dbService.driver && !dbService.isNode) {
                await saveOpfsCheckpoint(dataRepository.exportDatabase(), `Before rollback #${row.id}`);
                await this.refreshSnapshotOptions();
            }
            const res = dataRepository.rollbackImportBatch(row.id);
            this.refreshTableOptions();
            this.setAddRowStatus('success', `Rolled back batch #${res.batchId} (${res.filename}): removed ${res.deletedRows} rows.`);
            await this.loadTableData();
        } catch (err) {
            this.setAddRowStatus('error', `Rollback failed: ${err.message}`);
        }
    }

    startInlineRowEdit(tr, row, columns, colMetaMap) {
        tr.replaceChildren();
        const inputsByCol = new Map();

        columns.forEach(col => {
            const td = document.createElement('td');
            if (col === 'id') {
                td.textContent = row[col];
            } else {
                const colMeta = colMetaMap.get(col);
                const isNumeric = ['INTEGER', 'REAL', 'NUMERIC'].includes((colMeta?.type || '').toUpperCase());
                const isTimestamp = col === 'timestamp' || col.endsWith('_timestamp');
                const isCalendarDate = col === 'date';

                const input = document.createElement('input');
                input.className = 'row-inline-input';
                input.name = col;
                if (isTimestamp) {
                    input.type = 'datetime-local';
                    input.value = formatDatetimeLocalValue(row[col]);
                } else if (isCalendarDate) {
                    input.type = 'date';
                    input.value = row[col] || '';
                } else if (isNumeric) {
                    input.type = 'number';
                    input.step = 'any';
                    input.value = row[col] ?? '';
                } else {
                    input.type = 'text';
                    input.value = row[col] ?? '';
                }
                inputsByCol.set(col, { input, isTimestamp, isNumeric });
                td.appendChild(input);
            }
            tr.appendChild(td);
        });

        const actionTd = document.createElement('td');
        actionTd.className = 'row-actions-cell';
        const saveBtn = document.createElement('button');
        saveBtn.type = 'button';
        saveBtn.className = 'btn-small';
        saveBtn.textContent = 'Save';

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'btn-small';
        cancelBtn.textContent = 'Cancel';

        saveBtn.addEventListener('click', async () => {
            const updates = {};
            for (const [col, { input, isTimestamp, isNumeric }] of inputsByCol.entries()) {
                const raw = input.value.trim();
                if (raw === '') {
                    updates[col] = null;
                } else if (isTimestamp) {
                    const ts = new Date(raw).getTime();
                    if (Number.isNaN(ts)) continue;
                    updates[col] = ts;
                } else if (isNumeric) {
                    updates[col] = Number(raw);
                } else {
                    updates[col] = raw;
                }
            }
            try {
                dataRepository.updateRecord(this.currentTable, row.id, updates);
                this.setAddRowStatus('success', `Updated row #${row.id}.`);
                await this.loadTableData();
            } catch (err) {
                this.setAddRowStatus('error', `Update failed: ${err.message}`);
            }
        });

        cancelBtn.addEventListener('click', () => {
            this.loadTableData();
        });

        actionTd.append(saveBtn, cancelBtn);
        tr.appendChild(actionTd);
    }

    async loadTableData() {
        if (!this.currentTable) return;

        await this.showLoading();

        try {
            const colMetaList = dataRepository.getTableColumns(this.currentTable);
            const colMetaMap = new Map(colMetaList.map(c => [c.name, c]));
            const hasIdPk = colMetaMap.has('id') && !dbService.isReadOnlyNewerSchema;

            const {
                rows: data,
                dateColumn,
                sortColumn,
                sortDir,
                totalRows,
                allTimeRows = totalRows,
                allTimeMinDate = null,
                allTimeMaxDate = null,
                page,
                pageCount,
                offset
            } = dataRepository.getTablePage(
                this.currentTable,
                {
                    startDate: this.startDate,
                    endDate: this.endDate,
                    search: this.searchQuery,
                    page: this.page,
                    pageSize: ROWS_PER_PAGE,
                    sortBy: this.sortColumn,
                    sortDir: this.sortDir
                }
            );

            this.page = page;
            this.pageCount = pageCount;
            this.sortColumn = sortColumn;
            this.sortDir = sortDir;

            const table = this.querySelector('#data-table');
            const thead = table.querySelector('thead');
            const tbody = table.querySelector('tbody');
            const countSpan = this.querySelector('#data-count');
            const searchTokens = tokenizeSearchQuery(this.searchQuery);

            thead.replaceChildren();
            tbody.replaceChildren();
            countSpan.textContent = '';

            if (data.length === 0) {
                if (allTimeRows > 0 && this.startDate && this.endDate) {
                    const spanHint = allTimeMinDate && allTimeMaxDate
                        ? ` from ${allTimeMinDate === allTimeMaxDate ? allTimeMinDate : `${allTimeMinDate} to ${allTimeMaxDate}`}`
                        : '';
                    const noun = searchTokens.length > 0 ? 'matching row' : 'row';
                    const activeRangeText = this.startDate === this.endDate
                        ? `on ${escapeHtml(this.startDate)}`
                        : `in ${escapeHtml(this.startDate)} – ${escapeHtml(this.endDate)}`;
                    tbody.innerHTML = `
                        <tr>
                            <td class="table-empty-message">
                                <span>No ${searchTokens.length > 0 ? 'matching ' : ''}rows ${activeRangeText} (${allTimeRows.toLocaleString()} ${noun}${allTimeRows === 1 ? '' : 's'}${escapeHtml(spanHint)} outside this selection).</span>
                                <button type="button" class="secondary-btn text-small empty-range-action-btn" data-action="show-all-time">Show All Time</button>
                            </td>
                        </tr>
                    `;
                    countSpan.innerHTML = `${escapeHtml(`0 in date range (${allTimeRows.toLocaleString()} all time)`)} <button type="button" class="link-action-btn" data-action="show-all-time">Show all time</button>`;
                } else {
                    const emptyText = searchTokens.length > 0 ? 'No matching rows found' : 'No data found';
                    tbody.innerHTML = `<tr><td class="table-empty-message">${escapeHtml(emptyText)}</td></tr>`;
                    if (searchTokens.length > 0) {
                        countSpan.textContent = '0 matching rows';
                    }
                }
                this.renderPagination(1);
                return;
            }

            const firstRow = offset + 1;
            const lastRow = offset + data.length;
            const rowNoun = searchTokens.length > 0 ? ' matching' : '';
            if (allTimeRows > totalRows) {
                const rangeText = `Showing rows ${firstRow}-${lastRow} of ${totalRows.toLocaleString()}${rowNoun} in date range (${allTimeRows.toLocaleString()} all time)` +
                    (sortColumn ? ` (sorted by ${sortColumn} ${sortDir.toLowerCase()})` : '');
                countSpan.innerHTML = `${escapeHtml(rangeText)} <button type="button" class="link-action-btn" data-action="show-all-time">Show all time</button>`;
            } else {
                countSpan.textContent = `Showing rows ${firstRow}-${lastRow} of ${totalRows.toLocaleString()}${rowNoun}` +
                    (sortColumn ? ` (sorted by ${sortColumn} ${sortDir.toLowerCase()})` : '');
            }
            this.renderPagination(pageCount);

            const columns = Object.keys(data[0]);
            const headerRow = document.createElement('tr');
            columns.forEach(col => {
                const th = document.createElement('th');
                th.scope = 'col';
                const isSorted = sortColumn === col;
                th.setAttribute('aria-sort', isSorted ? (sortDir === 'ASC' ? 'ascending' : 'descending') : 'none');

                const sortBtn = document.createElement('button');
                sortBtn.type = 'button';
                sortBtn.className = `table-sort-btn${isSorted ? ' is-sorted' : ''}`;
                const arrow = isSorted ? (sortDir === 'ASC' ? '↑' : '↓') : '↕';
                sortBtn.innerHTML = `<span>${escapeHtml(col)}</span><span class="table-sort-icon" aria-hidden="true">${arrow}</span>`;
                sortBtn.addEventListener('click', () => {
                    if (this.sortColumn === col) {
                        this.sortDir = this.sortDir === 'DESC' ? 'ASC' : 'DESC';
                    } else {
                        const meta = colMetaMap.get(col);
                        const isTextCol = col !== 'date' && String(meta?.type || '').toUpperCase() === 'TEXT';
                        this.sortColumn = col;
                        this.sortDir = isTextCol ? 'ASC' : 'DESC';
                    }
                    this.page = 1;
                    this.loadTableData();
                });

                th.appendChild(sortBtn);
                headerRow.appendChild(th);
            });
            if (hasIdPk) {
                const actionTh = document.createElement('th');
                actionTh.scope = 'col';
                actionTh.textContent = 'actions';
                headerRow.appendChild(actionTh);
            }
            thead.appendChild(headerRow);

            data.forEach(row => {
                const tr = document.createElement('tr');
                columns.forEach(col => {
                    const td = document.createElement('td');
                    if (col === 'note' && !dbService.isReadOnlyNewerSchema) {
                        let noteVal = row[col] || '';
                        const renderStatic = () => {
                            const noteDisplay = noteVal
                                ? highlightSearchHtml(noteVal, searchTokens)
                                : 'Add note...';
                            td.innerHTML = `
                                <div class="note-cell-container ${!noteVal ? 'empty' : ''}">
                                    <span class="note-text ${!noteVal ? 'placeholder-note' : ''}">${noteDisplay}</span>
                                    <button class="edit-note-btn" aria-label="Edit note">✏️</button>
                                </div>
                            `;

                            const editBtn = td.querySelector('.edit-note-btn');
                            const noteText = td.querySelector('.note-text');

                            const startEdit = (e) => {
                                e.stopPropagation();
                                const input = document.createElement('input');
                                input.type = 'text';
                                input.value = noteVal;
                                input.className = 'note-edit-input';
                                td.replaceChildren(input);
                                input.focus();

                                let saved = false;
                                const saveNote = async () => {
                                    if (saved) return;
                                    saved = true;
                                    const newVal = input.value.trim();
                                    try {
                                        dataRepository.executeQuery(
                                            `UPDATE "${this.currentTable}" SET note = ? WHERE id = ?`,
                                            [newVal || null, row.id]
                                        );
                                        row[col] = newVal;
                                        noteVal = newVal;
                                        renderStatic();
                                    } catch (err) {
                                        console.error('Failed to save note:', err);
                                        renderStatic();
                                    }
                                };

                                input.addEventListener('blur', saveNote);
                                input.addEventListener('keydown', (e) => {
                                    if (e.key === 'Enter') {
                                        e.preventDefault();
                                        if (e.isComposing || e.keyCode === 229) return;
                                        saveNote();
                                    } else if (e.key === 'Escape') {
                                        if (e.isComposing || e.keyCode === 229) return;
                                        saved = true;
                                        renderStatic();
                                    }
                                });
                            };

                            editBtn.addEventListener('click', startEdit);
                            noteText.addEventListener('click', startEdit);
                        };
                        renderStatic();
                    } else if (
                        (col === dateColumn || col === 'timestamp' || col.endsWith('_timestamp') || col === 'imported_at') &&
                        typeof row[col] === 'number'
                    ) {
                        const formattedTs = formatLocalDateTime(row[col]) ?? String(row[col]);
                        td.className = 'tabular-date';
                        if (searchTokens.length > 0) {
                            td.innerHTML = highlightSearchHtml(formattedTs, searchTokens);
                        } else {
                            td.textContent = formattedTs;
                        }
                    } else if (col === 'date' && typeof row[col] === 'string') {
                        td.className = 'tabular-date';
                        if (searchTokens.length > 0) {
                            td.innerHTML = highlightSearchHtml(row[col], searchTokens);
                        } else {
                            td.textContent = row[col];
                        }
                    } else if (searchTokens.length > 0 && row[col] !== null && row[col] !== undefined && row[col] !== '') {
                        td.innerHTML = highlightSearchHtml(row[col], searchTokens);
                    } else {
                        td.textContent = row[col];
                    }
                    tr.appendChild(td);
                });

                if (hasIdPk) {
                    const actionTd = document.createElement('td');
                    actionTd.className = 'row-actions-cell';

                    if (this.currentTable === 'import_batches') {
                        const rollbackBtn = document.createElement('button');
                        rollbackBtn.type = 'button';
                        rollbackBtn.className = 'btn-small';
                        rollbackBtn.textContent = 'Rollback';
                        rollbackBtn.addEventListener('click', () => this.handleRollbackBatch(row));
                        actionTd.appendChild(rollbackBtn);
                    } else {
                        const editBtn = document.createElement('button');
                        editBtn.type = 'button';
                        editBtn.className = 'btn-small';
                        editBtn.textContent = 'Edit';
                        editBtn.addEventListener('click', () => this.startInlineRowEdit(tr, row, columns, colMetaMap));
                        actionTd.appendChild(editBtn);
                    }

                    const delBtn = document.createElement('button');
                    delBtn.type = 'button';
                    delBtn.className = 'btn-small';
                    delBtn.textContent = 'Delete';
                    delBtn.addEventListener('click', () => this.handleDeleteRow(row));
                    actionTd.appendChild(delBtn);

                    tr.appendChild(actionTd);
                }

                tbody.appendChild(tr);
            });
        } finally {
            this.hideLoading();
        }
    }

    renderPagination(pageCount) {
        const pagination = this.querySelector('#data-pagination');
        const prevBtn = this.querySelector('#data-page-prev');
        const nextBtn = this.querySelector('#data-page-next');
        const label = this.querySelector('#data-page-label');
        if (!pagination || !prevBtn || !nextBtn || !label) return;

        pagination.hidden = pageCount <= 1;
        label.textContent = `Page ${this.page} of ${pageCount}`;
        prevBtn.disabled = this.page <= 1;
        nextBtn.disabled = this.page >= pageCount;
    }
}

customElements.define('raw-data-view', RawDataView);
