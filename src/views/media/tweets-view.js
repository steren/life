import * as dataRepository from '../../services/data-repository.js';
import { DataView } from '../../components/data-view/data-view.js';
import { ChartColors } from '../../utils/style.js';
import { toDayKey } from '../../utils/day-range.js';
import { escapeHtml } from '../../utils/html.js';
import { renderTweetCardHtml } from '../../utils/tweet-format.js';

const TWEETS_PER_PAGE = 50;

export class MediaTweetsView extends DataView {
    constructor() {
        super();
        this.filter = 'all';
        this.searchQuery = '';
        this.page = 1;
        this._searchDebounceTimer = null;
    }

    connectedCallback() {
        super.connectedCallback();
        this.renderShell();
        this.bindEvents();
        this.loadData();
    }

    disconnectedCallback() {
        if (this._searchDebounceTimer) {
            clearTimeout(this._searchDebounceTimer);
            this._searchDebounceTimer = null;
        }
        super.disconnectedCallback();
    }

    onDateRangeChanged() {
        this.page = 1;
        this.loadData();
    }

    applyExternalSearch({ query = '', filter = 'all' } = {}) {
        this.searchQuery = String(query || '');
        this.filter = filter || 'all';
        this.page = 1;

        const searchInput = this.querySelector('#tweets-search-input');
        if (searchInput && searchInput.value !== this.searchQuery) {
            searchInput.value = this.searchQuery;
        }
        const filterSelect = this.querySelector('#tweets-filter-select');
        if (filterSelect && filterSelect.value !== this.filter) {
            filterSelect.value = this.filter;
        }
        this.loadData();
    }

    renderShell() {
        this.innerHTML = `
            <div class="tweets-dashboard">
                <div class="stats-row" id="tweets-stats"></div>
                <div class="chart-row" id="tweets-chart-row">
                    <chart-card title="Posting History" chart-id="tweets-chart" y-min="0"></chart-card>
                </div>
                <div class="tweets-controls">
                    <label for="tweets-filter-select" class="sr-only">Tweet type</label>
                    <select id="tweets-filter-select" class="select-input tweets-filter-select" aria-label="Filter by tweet type">
                        <option value="all">All Tweets</option>
                        <option value="original">Posts</option>
                        <option value="replies">Replies</option>
                        <option value="reposts">Reposts</option>
                    </select>
                    <search class="inline-search tweets-search-bar">
                        <span class="icon icon-search inline-search-icon" aria-hidden="true"></span>
                        <input type="search" id="tweets-search-input" class="inline-search-input"
                            placeholder="Search tweets, @mentions, #hashtags, notes…"
                            aria-label="Search tweets" autocomplete="off" spellcheck="false">
                    </search>
                    <span id="tweets-count-summary" class="search-count-summary" aria-live="polite"></span>
                </div>
                <div id="tweets-feed" class="tweets-feed"></div>
                <nav id="tweets-pagination" class="table-pagination" aria-label="Tweet pages" hidden>
                    <button id="tweets-page-prev" class="pagination-btn" type="button" aria-label="Previous page">&lt;</button>
                    <span id="tweets-page-label"></span>
                    <button id="tweets-page-next" class="pagination-btn" type="button" aria-label="Next page">&gt;</button>
                </nav>
            </div>
        `;
    }

    bindEvents() {
        const filterSelect = this.querySelector('#tweets-filter-select');
        const searchInput = this.querySelector('#tweets-search-input');
        const prevBtn = this.querySelector('#tweets-page-prev');
        const nextBtn = this.querySelector('#tweets-page-next');

        if (filterSelect) {
            filterSelect.addEventListener('change', () => {
                this.filter = filterSelect.value || 'all';
                this.page = 1;
                this.renderFeedPage();
            });
        }

        if (searchInput) {
            searchInput.addEventListener('input', () => {
                if (this._searchDebounceTimer) clearTimeout(this._searchDebounceTimer);
                this._searchDebounceTimer = setTimeout(() => {
                    this._searchDebounceTimer = null;
                    this.searchQuery = searchInput.value || '';
                    this.page = 1;
                    this.renderFeedPage();
                }, 120);
            });
        }

        if (prevBtn) {
            prevBtn.addEventListener('click', () => {
                if (this.page > 1) {
                    this.page -= 1;
                    this.renderFeedPage({ scrollToFeed: true });
                }
            });
        }

        if (nextBtn) {
            nextBtn.addEventListener('click', () => {
                this.page += 1;
                this.renderFeedPage({ scrollToFeed: true });
            });
        }
    }

    async loadData() {
        const summary = dataRepository.getTweetsSummary(this.startDate, this.endDate);
        this.renderStats(summary);
        this.renderChart(summary);
        this.renderFeedPage();
    }

    renderStats({ totalPosts, originalCount, replyCount, repostCount, totalLikes, totalReposts }) {
        const statsEl = this.querySelector('#tweets-stats');
        if (!statsEl) return;

        const breakdownParts = [];
        if (originalCount > 0 || totalPosts === 0) {
            breakdownParts.push(`${originalCount.toLocaleString('en-US')} ${originalCount === 1 ? 'post' : 'posts'}`);
        }
        if (replyCount > 0) {
            breakdownParts.push(`${replyCount.toLocaleString('en-US')} ${replyCount === 1 ? 'reply' : 'replies'}`);
        }
        if (repostCount > 0) {
            breakdownParts.push(`${repostCount.toLocaleString('en-US')} ${repostCount === 1 ? 'repost' : 'reposts'}`);
        }

        statsEl.innerHTML = `
            <div class="stat-card">
                <h3>Tweets</h3>
                <p class="stat-value">${escapeHtml(totalPosts.toLocaleString('en-US'))}</p>
                <p class="stat-sub">${escapeHtml(breakdownParts.join(' · '))}</p>
            </div>
            <div class="stat-card">
                <h3>Likes Received</h3>
                <p class="stat-value">${escapeHtml(totalLikes.toLocaleString('en-US'))}</p>
            </div>
            <div class="stat-card">
                <h3>Reposts Received</h3>
                <p class="stat-value">${escapeHtml(totalReposts.toLocaleString('en-US'))}</p>
            </div>
        `;
    }

    renderChart({ totalPosts, dailyCounts }) {
        const chartRow = this.querySelector('#tweets-chart-row');
        const chartCard = this.querySelector('chart-card[chart-id="tweets-chart"]');
        if (!chartCard || !chartRow) return;

        chartRow.hidden = totalPosts === 0;
        if (totalPosts === 0) return;

        chartCard.setDateRange(this.startDate, this.endDate);
        chartCard.setTimeSeriesData(dailyCounts, {
            series: [{ label: 'Tweets', key: 'count', color: ChartColors.Blue, aggregation: 'sum' }],
            unit: 'tweets',
            interval: 'daily',
            aggregation: 'sum',
            startDate: this.startDate,
            endDate: this.endDate,
            fill: true
        });
    }

    renderFeedPage({ scrollToFeed = false } = {}) {
        const feedEl = this.querySelector('#tweets-feed');
        const countEl = this.querySelector('#tweets-count-summary');
        const paginationEl = this.querySelector('#tweets-pagination');
        const prevBtn = this.querySelector('#tweets-page-prev');
        const nextBtn = this.querySelector('#tweets-page-next');
        const pageLabel = this.querySelector('#tweets-page-label');
        if (!feedEl) return;

        const pageRes = dataRepository.getTweetsPage({
            startDate: this.startDate,
            endDate: this.endDate,
            search: this.searchQuery,
            filter: this.filter,
            page: this.page,
            pageSize: TWEETS_PER_PAGE
        });
        this.page = pageRes.page;

        const hasSearchOrFilter = pageRes.tokens.length > 0 || this.filter !== 'all';

        if (countEl) {
            if (pageRes.totalRows === 0) {
                countEl.textContent = '';
            } else {
                const noun = pageRes.totalRows === 1 ? 'tweet' : 'tweets';
                countEl.textContent = `${pageRes.totalRows.toLocaleString('en-US')} ${hasSearchOrFilter ? `matching ${noun}` : noun}`;
            }
        }

        if (pageRes.rows.length === 0) {
            if (paginationEl) paginationEl.hidden = true;
            if (pageRes.allTimeRows > 0 && !hasSearchOrFilter && this.startDate && this.endDate) {
                const rangeText = this.startDate === this.endDate
                    ? `on ${escapeHtml(this.startDate)}`
                    : `in ${escapeHtml(this.startDate)} – ${escapeHtml(this.endDate)}`;
                feedEl.innerHTML = `
                    <div class="card media-empty-card">
                        <p class="media-empty-copy">No tweets ${rangeText} (${escapeHtml(pageRes.allTimeRows.toLocaleString('en-US'))} across all time).</p>
                        <div class="media-empty-actions">
                            <button type="button" class="secondary-btn" data-action="show-all-time">Show All Time</button>
                        </div>
                    </div>
                `;
            } else if (pageRes.allTimeRows === 0) {
                feedEl.innerHTML = `
                    <div class="card media-empty-card">
                        <h3>Tweets</h3>
                        <p class="media-empty-copy">No tweets imported yet. Import a Twitter / X archive (<code>tweets.js</code> or <code>.zip</code>) to browse your posts here.</p>
                        <div class="media-empty-actions">
                            <a href="#/data" class="secondary-btn">Open Data &amp; Imports</a>
                        </div>
                    </div>
                `;
            } else {
                feedEl.innerHTML = `
                    <div class="card media-empty-card">
                        <p class="media-empty-copy">No matching tweets found for the current filter.</p>
                    </div>
                `;
            }
            return;
        }

        // Group consecutive tweets by local calendar day with a link to that day on the Timeline
        const dayGroups = [];
        for (const post of pageRes.rows) {
            const dayKey = post.timestamp ? toDayKey(post.timestamp) : '';
            const lastGroup = dayGroups[dayGroups.length - 1];
            if (!lastGroup || lastGroup.dayKey !== dayKey) {
                dayGroups.push({ dayKey, posts: [post] });
            } else {
                lastGroup.posts.push(post);
            }
        }

        feedEl.innerHTML = dayGroups.map(group => {
            const headingHtml = group.dayKey
                ? `<div class="tweets-day-heading">
                    <a class="tweets-day-link" href="#/timeline/day/${escapeHtml(group.dayKey)}" title="View ${escapeHtml(group.dayKey)} on Timeline">${escapeHtml(group.dayKey)}</a>
                   </div>`
                : '';
            const cardsHtml = group.posts
                .map(post => renderTweetCardHtml(post, {
                    searchTokens: pageRes.tokens,
                    fallbackHandle: pageRes.ownerHandle
                }))
                .join('');
            return `<section class="tweets-day-group">
                ${headingHtml}
                <div class="day-tweets-list">${cardsHtml}</div>
            </section>`;
        }).join('');

        if (paginationEl) {
            paginationEl.hidden = pageRes.pageCount <= 1;
            if (prevBtn) prevBtn.disabled = pageRes.page <= 1;
            if (nextBtn) nextBtn.disabled = pageRes.page >= pageRes.pageCount;
            if (pageLabel) {
                pageLabel.textContent = `Page ${pageRes.page.toLocaleString('en-US')} of ${pageRes.pageCount.toLocaleString('en-US')}`;
            }
        }

        if (scrollToFeed && typeof feedEl.scrollIntoView === 'function') {
            feedEl.scrollIntoView({ block: 'start', behavior: 'smooth' });
        }
    }
}

if (typeof customElements !== 'undefined' && !customElements.get('media-tweets-view')) {
    customElements.define('media-tweets-view', MediaTweetsView);
}
