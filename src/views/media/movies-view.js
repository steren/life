import { DataView } from '../../components/data-view/data-view.js';

export class MediaMoviesView extends DataView {
    connectedCallback() {
        super.connectedCallback();
        this.render();
    }

    onDateRangeChanged() {
        // Placeholder view until movie sources are added
    }

    render() {
        this.innerHTML = `
            <div class="card media-empty-card">
                <div class="media-empty-icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true">
                        <rect x="2.5" y="4.5" width="19" height="15" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.8" />
                        <path fill="none" stroke="currentColor" stroke-width="1.8" d="M7 4.5v15M17 4.5v15M2.5 9.5H7M2.5 14.5H7M17 9.5h4.5M17 14.5h4.5" />
                    </svg>
                </div>
                <h3>Movies</h3>
                <p class="media-empty-copy">No movies imported yet. Watch history, ratings, and reviews will appear here once a movie data source is added.</p>
                <div class="media-empty-actions">
                    <a href="#/data" class="secondary-btn">Open Data &amp; Imports</a>
                </div>
            </div>
        `;
    }
}

if (typeof customElements !== 'undefined' && !customElements.get('media-movies-view')) {
    customElements.define('media-movies-view', MediaMoviesView);
}
