import { DataView } from '../components/data-view/data-view.js';
import './music-view.js';
import './media/movies-view.js';
import './media/books-view.js';
import './media/tweets-view.js';

export const MEDIA_SUBVIEWS = ['music', 'movies', 'books', 'tweets'];

const SUBVIEW_TAGS = {
    music: 'music-view',
    movies: 'media-movies-view',
    books: 'media-books-view',
    tweets: 'media-tweets-view'
};

export class MediaView extends DataView {
    constructor() {
        super();
        this._activeSubView = null;
        this._pendingExternalSearch = null;
    }

    connectedCallback() {
        super.connectedCallback();
        this.render();
    }

    render() {
        const template = document.getElementById('media-view-template');
        if (template) {
            this.replaceChildren(template.content.cloneNode(true));
        } else {
            this.replaceChildren();
        }

        this.querySelectorAll('.media-nav a').forEach(link => {
            const subview = link.dataset.subview;
            link.setAttribute('href', `#/media/${subview}`);
        });
    }

    onDateRangeChanged() {
        const content = this.querySelector('#media-content');
        if (content && content.firstElementChild) {
            const currentView = content.firstElementChild;
            if (typeof currentView.setDateRange === 'function') {
                currentView.setDateRange(this.startDate, this.endDate);
            } else if (typeof currentView.startDate !== 'undefined') {
                currentView.startDate = this.startDate;
                currentView.endDate = this.endDate;
            }
        }
    }

    applyExternalSearch(opts = {}) {
        const content = this.querySelector('#media-content');
        const currentView = content ? content.firstElementChild : null;
        if (this._activeSubView === 'tweets' && currentView && typeof currentView.applyExternalSearch === 'function') {
            currentView.applyExternalSearch(opts);
            return;
        }
        this._pendingExternalSearch = opts;
        this.loadSubView('tweets');
    }

    async loadSubView(subview) {
        const targetSubView = MEDIA_SUBVIEWS.includes(subview) ? subview : 'music';

        this.querySelectorAll('.media-nav a').forEach(link => {
            const isMatch = link.dataset.subview === targetSubView;
            link.classList.toggle('active', isMatch);
            if (isMatch) {
                link.setAttribute('aria-current', 'page');
                if (typeof link.scrollIntoView === 'function') {
                    link.scrollIntoView({ block: 'nearest', inline: 'nearest' });
                }
            } else {
                link.removeAttribute('aria-current');
            }
        });

        const content = this.querySelector('#media-content');
        if (!content) return;

        if (this._activeSubView === targetSubView && content.firstElementChild) {
            if (this._pendingExternalSearch && typeof content.firstElementChild.applyExternalSearch === 'function') {
                const pending = this._pendingExternalSearch;
                this._pendingExternalSearch = null;
                content.firstElementChild.applyExternalSearch(pending);
            }
            return;
        }

        await this.showLoading();
        try {
            this._activeSubView = targetSubView;
            content.replaceChildren();

            const tagName = SUBVIEW_TAGS[targetSubView] || 'music-view';
            const viewElement = document.createElement(tagName);
            if (this.startDate) viewElement.setAttribute('start-date', this.startDate);
            if (this.endDate) viewElement.setAttribute('end-date', this.endDate);
            content.appendChild(viewElement);

            if (this._pendingExternalSearch && typeof viewElement.applyExternalSearch === 'function') {
                const pending = this._pendingExternalSearch;
                this._pendingExternalSearch = null;
                viewElement.applyExternalSearch(pending);
            }
        } finally {
            this.hideLoading();
        }
    }
}

if (typeof customElements !== 'undefined' && !customElements.get('media-view')) {
    customElements.define('media-view', MediaView);
}
