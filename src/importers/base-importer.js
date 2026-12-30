/**
 * Abstract Base Importer
 */
export class BaseImporter {
    /**
     * @param {Array<Object>|Object} rows - Parsed CSV/ICS rows or JSON payload
     * @param {{filename?: string, isJson?: boolean, isIcs?: boolean}} [context]
     * @returns {boolean} - True if this importer can handle the data
     */
    static detect(rows, context = {}) {
        void rows;
        void context;
        throw new Error("method 'detect' must be implemented");
    }

    /**
     * Specificity score (0..100) used to disambiguate overlapping file shapes.
     * Higher scores win when multiple importers match.
     * @param {Array<Object>|Object} rows
     * @param {{filename?: string, isJson?: boolean, isIcs?: boolean}} [context]
     * @returns {number}
     */
    static detectConfidence(rows, context = {}) {
        return this.detect(rows, context) ? 50 : 0;
    }

    /**
     * @param {Object} row - Single CSV row object
     * @returns {Object|null} - Mapped data object or null if row is invalid
     */
    static mapRow(row) {
        throw new Error("method 'mapRow' must be implemented");
    }

    /**
     * @returns {string} - The name of the table to insert into ('electricity', 'transactions', etc.)
     */
    static getTable() {
        return 'electricity';
    }

    /**
     * @returns {string|null} - The source identifier (e.g. 'withings', 'pge')
     */
    static get source() {
        return null;
    }
    /**
     * Optional hook to process items after mapping but before insertion.
     * Useful for aggregation or cross-table logic.
     * @param {Object} itemsByTable - Map of table name to array of data objects
     * @returns {Object} - Updated itemsByTable
     */
    static postProcess(itemsByTable) {
        return itemsByTable;
    }
}
