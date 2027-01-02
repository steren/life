import { DataView } from '../../components/data-view/data-view.js';

export class MediaBooksView extends DataView {
    connectedCallback() {
        super.connectedCallback();
        this.render();
    }

    onDateRangeChanged() {
        // Placeholder view until book sources are added
    }

    render() {
        this.innerHTML = `
            <div class="card media-empty-card">
                <div class="media-empty-icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true">
                        <path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"
                            d="M12 6.2c-1.9-1.3-4.5-1.7-7.5-1.2a1 1 0 0 0-.85 1v11.7a1 1 0 0 0 1.15.99c2.7-.42 5.1-.03 7.2 1.31m0-13.8c1.9-1.3 4.5-1.7 7.5-1.2a1 1 0 0 1 .85 1v11.7a1 1 0 0 1-1.15.99c-2.7-.42-5.1-.03-7.2 1.31m0-13.8v13.8" />
                    </svg>
                </div>
                <h3>Books</h3>
                <p class="media-empty-copy">No books imported yet. Reading history, authors, and notes will appear here once a book data source is added.</p>
                <div class="media-empty-actions">
                    <a href="#/data" class="secondary-btn">Open Data &amp; Imports</a>
                </div>
            </div>
        `;
    }
}

if (typeof customElements !== 'undefined' && !customElements.get('media-books-view')) {
    customElements.define('media-books-view', MediaBooksView);
}
