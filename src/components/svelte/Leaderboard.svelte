<script lang="ts">
  import { onMount } from 'svelte';
  import ArrowDownWideNarrow from '@lucide/svelte/icons/arrow-down-wide-narrow';
  import ArrowUpNarrowWide from '@lucide/svelte/icons/arrow-up-narrow-wide';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import Layers from '@lucide/svelte/icons/layers';
  import Lock from '@lucide/svelte/icons/lock';
  import Clock from '@lucide/svelte/icons/clock';
  import { t, type Locale } from '../../i18n/index.ts';
  import {
    SITE_CATEGORIES,
    formatDelta,
    formatScore,
    gradeCssVar,
  } from '../../lib/format.ts';
  import type { SiteCategory, SiteRow } from '../../lib/types.ts';

  interface Props {
    locale: Locale;
    rows: SiteRow[];
    unmeasured: SiteRow[];
    initialCategory?: string;
    initialCountry?: string;
    initialSort?: 'desc' | 'asc';
  }

  let {
    locale,
    rows,
    unmeasured,
    initialCategory = '',
    initialCountry = '',
    initialSort = 'desc',
  }: Props = $props();

  let dict = $derived(t(locale));

  const validCategorySet = new Set<string>(SITE_CATEGORIES);

  function sanitizeCategory(raw: string | null | undefined): SiteCategory | '' {
    if (!raw) return '';
    const v = raw.trim().toLowerCase();
    return validCategorySet.has(v) ? (v as SiteCategory) : '';
  }

  function sanitizeCountry(raw: string | null | undefined): string {
    if (!raw) return '';
    const v = raw.trim().toUpperCase();
    return /^[A-Z]{2}$/.test(v) ? v : '';
  }

  function sanitizeSort(raw: string | null | undefined): 'desc' | 'asc' {
    return raw === 'asc' ? 'asc' : 'desc';
  }

  let selectedCategoryOverride = $state<SiteCategory | '' | null>(null);
  let selectedCountryOverride = $state<string | null>(null);
  let sortOrderOverride = $state<'desc' | 'asc' | null>(null);

  let selectedCategory = $derived(selectedCategoryOverride ?? sanitizeCategory(initialCategory));
  let selectedCountry = $derived(selectedCountryOverride ?? sanitizeCountry(initialCountry));
  let sortOrder = $derived(sortOrderOverride ?? sanitizeSort(initialSort));
  let statusMessage = $state('');

  // Overall rank is anchored to high -> low order across the full dataset so reversing remains meaningful.
  let overallRankMap = $derived.by(() => {
    const sorted = [...rows].sort((a, b) => {
      const diff = (b.overall_score ?? -1) - (a.overall_score ?? -1);
      if (diff !== 0) return diff;
      return a.domain.localeCompare(b.domain);
    });
    const map = new Map<string, number>();
    sorted.forEach((row, idx) => {
      map.set(row.domain, idx + 1);
    });
    return map;
  });

  let availableCategories = $derived.by(() => {
    const counts = new Map<SiteCategory, number>();
    for (const row of rows) {
      counts.set(row.category, (counts.get(row.category) ?? 0) + 1);
    }
    return SITE_CATEGORIES.filter((cat) => (counts.get(cat) ?? 0) > 0).map((cat) => ({
      id: cat,
      count: counts.get(cat) ?? 0,
    }));
  });

  let availableCountries = $derived.by(() => {
    const set = new Set<string>();
    for (const row of rows) {
      if (row.country) set.add(row.country.toUpperCase());
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  });

  let filteredRows = $derived.by(() => {
    const filtered = rows.filter((row) => {
      if (selectedCategory && row.category !== selectedCategory) return false;
      if (selectedCountry && row.country.toUpperCase() !== selectedCountry) return false;
      return true;
    });
    return [...filtered].sort((a, b) => {
      const sa = a.overall_score ?? -1;
      const sb = b.overall_score ?? -1;
      const diff = sortOrder === 'asc' ? sa - sb : sb - sa;
      if (diff !== 0) return diff;
      return a.domain.localeCompare(b.domain);
    });
  });

  let displayRows = $derived.by(() =>
    filteredRows.map((row) => ({
      row,
      rank: overallRankMap.get(row.domain) ?? 0,
      gColor: gradeCssVar(row.grade),
      delta: formatDelta(row.score_delta),
    })),
  );

  function countryLabel(code: string): string {
    const countries = dict.countries as Record<string, string>;
    return countries[code] ?? code;
  }

  function syncUrl(cat: SiteCategory | '', country: string, sort: 'desc' | 'asc') {
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    if (cat) url.searchParams.set('cat', cat);
    else url.searchParams.delete('cat');
    if (country) url.searchParams.set('country', country);
    else url.searchParams.delete('country');
    if (sort === 'asc') url.searchParams.set('sort', 'asc');
    else url.searchParams.delete('sort');
    const next = `${url.pathname}${url.search}${url.hash}`;
    window.history.replaceState(null, '', next);
  }

  function announce(sort: 'desc' | 'asc') {
    const orderText = sort === 'desc' ? dict.leaderboard.sortHighToLow : dict.leaderboard.sortLowToHigh;
    statusMessage = `${filteredRows.length} — ${orderText}`;
  }

  function setCategory(cat: SiteCategory | '') {
    selectedCategoryOverride = cat;
    syncUrl(cat, selectedCountry, sortOrder);
    announce(sortOrder);
  }

  function onCountryChange(event: Event) {
    const nextCountry = sanitizeCountry((event.currentTarget as HTMLSelectElement).value);
    selectedCountryOverride = nextCountry;
    syncUrl(selectedCategory, nextCountry, sortOrder);
    announce(sortOrder);
  }

  function toggleSort() {
    const nextSort: 'desc' | 'asc' = sortOrder === 'desc' ? 'asc' : 'desc';
    sortOrderOverride = nextSort;
    syncUrl(selectedCategory, selectedCountry, nextSort);
    announce(nextSort);
  }

  onMount(() => {
    // Re-sync live query params on mount so edge-cached HTML respects ?cat=&country=&sort= accurately.
    const params = new URLSearchParams(window.location.search);
    if (params.has('cat')) selectedCategoryOverride = sanitizeCategory(params.get('cat'));
    if (params.has('country')) selectedCountryOverride = sanitizeCountry(params.get('country'));
    if (params.has('sort')) sortOrderOverride = sanitizeSort(params.get('sort'));
  });
</script>

<div class="lb-shell">
  <div class="lb-controls">
    {#if availableCategories.length > 0}
      <div class="lb-pills etiket-dengeli" role="group" aria-label={dict.leaderboard.filterCategory}>
        <button
          type="button"
          class="lb-pill"
          aria-pressed={selectedCategory === ''}
          onclick={() => setCategory('')}
        >
          {dict.categories.all}
          <span class="lb-pill-count tabular-nums">{rows.length}</span>
        </button>
        {#each availableCategories as cat (cat.id)}
          <button
            type="button"
            class="lb-pill"
            aria-pressed={selectedCategory === cat.id}
            onclick={() => setCategory(cat.id)}
          >
            {dict.categories[cat.id]}
            <span class="lb-pill-count tabular-nums">{cat.count}</span>
          </button>
        {/each}
      </div>
    {/if}

    <div class="lb-right-controls">
      <div class="lb-select-wrap">
        <label for="lb-country-filter" class="sr-only">{dict.leaderboard.filterCountry}</label>
        <select
          id="lb-country-filter"
          class="lb-select ozel-secim"
          value={selectedCountry}
          onchange={onCountryChange}
        >
          <option value="">{dict.countries.all}</option>
          {#each availableCountries as code (code)}
            <option value={code}>{countryLabel(code)}</option>
          {/each}
        </select>
      </div>

      <button
        type="button"
        class="lb-sort-btn"
        aria-pressed={sortOrder === 'asc'}
        onclick={toggleSort}
      >
        {#if sortOrder === 'desc'}
          <ArrowDownWideNarrow class="w-4 h-4" aria-hidden="true" />
          <span>{dict.leaderboard.sortHighToLow}</span>
        {:else}
          <ArrowUpNarrowWide class="w-4 h-4" aria-hidden="true" />
          <span>{dict.leaderboard.sortLowToHigh}</span>
        {/if}
      </button>
    </div>
  </div>

  <p role="status" class="sr-only">{statusMessage}</p>

  {#if filteredRows.length === 0}
    <div class="lb-empty">
      <p>{dict.leaderboard.empty}</p>
      <p class="lb-calibration-note">{dict.leaderboard.calibrationNote}</p>
    </div>
  {:else}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div
      class="lb-table-wrapper"
      tabindex="0"
      role="region"
      aria-labelledby="leaderboard-caption"
    >
      <span id="lb-sort-hint" class="sr-only">
        {dict.leaderboard.sortHighToLow} / {dict.leaderboard.sortLowToHigh}
      </span>
      <table
        class="lb-table"
        style={`--label-category:"${dict.leaderboard.columns.category}";--label-country:"${dict.leaderboard.columns.country}";--label-delta:"${dict.leaderboard.columns.delta}";--label-flags:"${dict.leaderboard.columns.flags}";`}
      >
        <caption id="leaderboard-caption" class="sr-only">
          {dict.leaderboard.title}
        </caption>
        <thead>
          <tr>
            <th scope="col" class="col-rank">{dict.leaderboard.columns.rank}</th>
            <th
              scope="col"
              class="col-score"
              aria-sort={sortOrder === 'asc' ? 'ascending' : 'descending'}
            >
              <button
                type="button"
                class="th-sort-btn"
                aria-describedby="lb-sort-hint"
                onclick={toggleSort}
              >
                <span>{dict.leaderboard.columns.score}</span>
                <span class="th-sort-arrow" aria-hidden="true">
                  {sortOrder === 'desc' ? '↓' : '↑'}
                </span>
              </button>
            </th>
            <th scope="col" class="col-site">{dict.leaderboard.columns.site}</th>
            <th scope="col" class="col-cat">{dict.leaderboard.columns.category}</th>
            <th scope="col" class="col-country">{dict.leaderboard.columns.country}</th>
            <th scope="col" class="col-delta">{dict.leaderboard.columns.delta}</th>
            <th scope="col" class="col-flags">{dict.leaderboard.columns.flags}</th>
          </tr>
        </thead>
        <tbody>
          {#each displayRows as { row, rank, gColor, delta } (row.domain)}
            <tr class="lb-row">
              <td class="cell-rank tabular-nums">
                <span class="rank-hash" aria-hidden="true">#</span>{rank}
              </td>
              <td class="cell-score">
                <a href={`/s/${encodeURIComponent(row.domain)}`} class="score-link">
                  <span
                    class="score-pill"
                    style={`color:${gColor};border-color:color-mix(in oklab, ${gColor} 45%, var(--border-color))`}
                  >
                    <span class="score-num tabular-nums">{formatScore(row.overall_score)}</span>
                    {#if row.grade}
                      <span class="score-grade">{row.grade}</span>
                    {/if}
                  </span>
                </a>
              </td>
              <th scope="row" class="cell-site">
                <a href={`/s/${encodeURIComponent(row.domain)}`} class="site-link">
                  <span class="site-name">{row.display_name}</span>
                  <span class="site-domain">{row.domain}</span>
                </a>
              </th>
              <td class="cell-cat">
                <span class="meta-text">{dict.categories[row.category]}</span>
              </td>
              <td class="cell-country">
                <span class="meta-text" title={countryLabel(row.country.toUpperCase())}>
                  {row.country.toUpperCase()}
                </span>
              </td>
              <td class="cell-delta tabular-nums">
                {#if delta.direction === 'up'}
                  <span class="delta-up" aria-label={`+${delta.absText}`}>{delta.text}</span>
                {:else if delta.direction === 'down'}
                  <span class="delta-down" aria-label={`-${delta.absText}`}>{delta.text}</span>
                {:else}
                  <span class="delta-flat" aria-label={dict.leaderboard.deltaFlat}>—</span>
                {/if}
              </td>
              <td class="cell-flags">
                <div class="flags-wrap">
                  {#if row.has_sample_page === 1}
                    <span
                      class="flag-badge"
                      title={dict.leaderboard.samplePageTooltip}
                    >
                      <Layers class="w-3 h-3" aria-hidden="true" />
                      <span>{dict.leaderboard.badges.hasSamplePage}</span>
                    </span>
                  {/if}
                  {#if row.has_paywall === 1}
                    <span
                      class="flag-badge flag-neutral"
                      title={dict.leaderboard.paywallTooltip}
                    >
                      <Lock class="w-3 h-3" aria-hidden="true" />
                      <span>{dict.leaderboard.badges.paywall}</span>
                    </span>
                  {/if}
                  {#if row.status === 'stale'}
                    <span
                      class="flag-badge flag-stale"
                      title={dict.leaderboard.staleTooltip}
                    >
                      <Clock class="w-3 h-3" aria-hidden="true" />
                      <span>{dict.leaderboard.badges.stale}</span>
                    </span>
                  {/if}
                  {#if row.has_sample_page !== 1 && row.has_paywall !== 1 && row.status !== 'stale'}
                    <span class="flag-none" aria-hidden="true">—</span>
                  {/if}
                </div>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
    <p class="lb-calibration-note">{dict.leaderboard.calibrationNote}</p>
  {/if}

  <details class="unmeasured-details">
    <summary class="unmeasured-summary">
      <span class="unmeasured-summary-title">
        {dict.leaderboard.unmeasuredTitle}
        <span class="unmeasured-count tabular-nums">
          ({unmeasured.length} {dict.leaderboard.unmeasuredCountLabel})
        </span>
      </span>
      <ChevronDown class="unmeasured-chevron w-4 h-4" aria-hidden="true" />
    </summary>
    <div class="unmeasured-body">
      <p class="unmeasured-subtitle">{dict.leaderboard.unmeasuredSubtitle}</p>
      {#if unmeasured.length === 0}
        <p class="unmeasured-empty">{dict.leaderboard.unmeasuredEmpty}</p>
      {:else}
        <ul class="unmeasured-list" role="list">
          {#each unmeasured as site (site.domain)}
            <li>
              <a href={`/s/${encodeURIComponent(site.domain)}`} class="unmeasured-row">
                <div class="unmeasured-site">
                  <span class="site-name">{site.display_name}</span>
                  <span class="site-domain">{site.domain}</span>
                </div>
                <span class="flag-badge flag-neutral">
                  {dict.status[site.status]}
                </span>
              </a>
            </li>
          {/each}
        </ul>
      {/if}
    </div>
  </details>
</div>

<style>
  .lb-shell {
    display: flex;
    flex-direction: column;
    gap: 1.25rem;
  }

  .lb-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem 1rem;
  }

  .lb-pills {
    gap: 0.4rem;
    min-width: 0;
  }

  .lb-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    min-block-size: max(2rem, var(--target-size, 24px));
    padding: 0.3rem 0.7rem;
    border: 1px solid var(--border-color);
    border-radius: 999px;
    background: var(--surface-bg);
    color: var(--text-muted);
    font-family: var(--font-ui);
    font-size: 0.75rem;
    cursor: pointer;
    transition: color 0.15s ease, border-color 0.15s ease, background-color 0.15s ease;
  }

  .lb-pill:hover {
    color: var(--text-title);
    border-color: var(--border-hover);
  }

  .lb-pill[aria-pressed='true'] {
    color: var(--canvas-bg);
    background: var(--text-title);
    border-color: var(--text-title);
    font-weight: 600;
  }

  .lb-pill-count {
    opacity: 0.7;
    font-size: 0.6875rem;
  }

  .lb-right-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
  }

  .lb-select {
    min-block-size: max(2.25rem, var(--target-size, 24px));
    padding: 0.35rem 0.7rem;
    border: 1px solid var(--control-border);
    border-radius: 0.5rem;
    background: var(--surface-bg);
    color: var(--text-title);
    font-family: var(--font-ui);
    font-size: 0.78rem;
    cursor: pointer;
  }

  .lb-sort-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    min-block-size: max(2.25rem, var(--target-size, 24px));
    padding: 0.35rem 0.75rem;
    border: 1px solid var(--control-border);
    border-radius: 0.5rem;
    background: var(--surface-bg);
    color: var(--text-title);
    font-family: var(--font-ui);
    font-size: 0.78rem;
    white-space: nowrap;
    cursor: pointer;
    transition: border-color 0.15s ease, background-color 0.15s ease;
  }

  .lb-sort-btn:hover,
  .lb-select:hover {
    border-color: var(--text-title);
    background: var(--surface-hover);
  }

  .lb-table-wrapper {
    inline-size: 100%;
    max-inline-size: 100%;
    border: 1px solid var(--border-color);
    border-radius: 0.75rem;
    background: var(--surface-bg);
    container-type: inline-size;
    overflow-x: auto;
  }

  .lb-table-wrapper:focus-visible {
    outline: 2px solid var(--accent-color);
    outline-offset: 2px;
  }

  .lb-table {
    width: 100%;
    border-collapse: separate;
    border-spacing: 0;
    font-family: var(--font-ui);
    font-size: 0.8125rem;
  }

  .lb-table thead th {
    position: sticky;
    inset-block-start: 0;
    z-index: 1;
    padding: 0.75rem 0.85rem;
    border-bottom: 1px solid var(--border-color);
    background: var(--surface-subtle);
    color: var(--text-muted);
    font-size: 0.72rem;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    text-align: left;
    white-space: nowrap;
  }

  .lb-table thead th.col-score {
    padding: 0;
  }

  .th-sort-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    width: 100%;
    min-block-size: max(2.25rem, var(--target-size, 24px));
    padding: 0.75rem 0.85rem;
    border: 0;
    background: transparent;
    color: var(--text-title);
    font: inherit;
    letter-spacing: inherit;
    text-transform: inherit;
    cursor: pointer;
  }

  .th-sort-btn:hover {
    color: var(--accent-color);
  }

  .th-sort-arrow {
    color: var(--accent-color);
  }

  .lb-row th,
  .lb-row td {
    padding: 0.75rem 0.85rem;
    border-bottom: 1px solid var(--border-color);
    vertical-align: middle;
    text-align: left;
    font-weight: 400;
  }

  .lb-row:last-child th,
  .lb-row:last-child td {
    border-bottom: 0;
  }

  .lb-row:hover th,
  .lb-row:hover td {
    background: var(--surface-hover);
  }

  .cell-rank {
    width: 3.5rem;
    color: var(--text-subtle);
    font-size: 0.78rem;
    white-space: nowrap;
  }

  .rank-hash {
    opacity: 0.5;
    margin-inline-end: 0.05rem;
  }

  .cell-score {
    width: 7.25rem;
    white-space: nowrap;
  }

  .score-link {
    display: inline-flex;
    text-decoration: none;
  }

  .score-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.25rem 0.6rem;
    border: 1px solid var(--border-color);
    border-radius: 999px;
    background: var(--surface-subtle);
    font-weight: 700;
    font-size: 0.8125rem;
    line-height: 1.2;
  }

  .score-grade {
    font-size: 0.75rem;
    padding-inline-start: 0.35rem;
    border-inline-start: 1px solid var(--border-hover);
  }

  .cell-site {
    min-width: 12rem;
  }

  .site-link {
    display: flex;
    flex-direction: column;
    gap: 0.1rem;
    min-width: 0;
    text-decoration: none;
  }

  .site-name {
    color: var(--text-title);
    font-weight: 600;
    font-size: 0.875rem;
    overflow-wrap: anywhere;
  }

  .site-link:hover .site-name {
    color: var(--accent-color);
    text-decoration: underline;
    text-underline-offset: 3px;
  }

  .site-domain {
    color: var(--text-subtle);
    font-size: 0.75rem;
    overflow-wrap: anywhere;
  }

  .meta-text {
    color: var(--text-muted);
    font-size: 0.78rem;
    white-space: nowrap;
  }

  .cell-delta {
    white-space: nowrap;
    font-size: 0.78rem;
    font-weight: 600;
  }

  .delta-up {
    color: var(--grade-a);
  }

  .delta-down {
    color: var(--grade-f);
  }

  .delta-flat,
  .flag-none {
    color: var(--text-subtle);
    font-weight: 400;
  }

  .flags-wrap {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
    align-items: center;
  }

  .flag-badge {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    padding: 0.18rem 0.5rem;
    border: 1px solid var(--border-color);
    border-radius: 999px;
    background: var(--surface-subtle);
    color: var(--text-muted);
    font-size: 0.6875rem;
    font-weight: 500;
    white-space: nowrap;
  }

  .flag-neutral {
    color: var(--grade-na);
  }

  .flag-stale {
    color: var(--grade-c);
    border-color: color-mix(in oklab, var(--grade-c) 42%, var(--border-color));
  }

  .lb-empty {
    padding: 2rem 1.25rem;
    border: 1px solid var(--border-color);
    border-radius: 0.75rem;
    background: var(--surface-bg);
    color: var(--text-muted);
    font-size: 0.875rem;
  }

  .lb-empty p {
    margin: 0;
  }

  .lb-calibration-note {
    margin: 0;
    font-size: 0.75rem;
    color: var(--text-subtle);
    line-height: 1.5;
  }

  .lb-empty .lb-calibration-note {
    margin-top: 0.5rem;
  }

  /* Responsive stacked cards for narrow screens (zero horizontal overflow at 390px) */
  @container (width < 680px) {
    .lb-table-wrapper {
      border: 0;
      border-radius: 0;
      background: transparent;
      overflow: visible;
    }

    .lb-table,
    .lb-table tbody {
      display: block;
      width: 100%;
    }

    .lb-table thead {
      display: none;
    }

    .lb-row {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr) auto;
      grid-template-areas:
        'rank site score'
        'cat country delta'
        'flags flags flags';
      gap: 0.5rem 0.75rem;
      align-items: center;
      margin-block-end: 0.75rem;
      padding: 0.9rem;
      border: 1px solid var(--border-color);
      border-radius: 0.75rem;
      background: var(--surface-bg);
    }

    .lb-row:hover th,
    .lb-row:hover td {
      background: transparent;
    }

    .lb-row th,
    .lb-row td {
      padding: 0;
      border: 0;
      width: auto;
      min-width: 0;
    }

    .cell-rank {
      grid-area: rank;
      align-self: start;
      padding-top: 0.15rem;
    }

    .cell-site {
      grid-area: site;
      min-width: 0;
    }

    .cell-score {
      grid-area: score;
      justify-self: end;
      align-self: start;
    }

    .cell-cat {
      grid-area: cat;
      font-size: 0.75rem;
    }

    .cell-country {
      grid-area: country;
      font-size: 0.75rem;
    }

    .cell-delta {
      grid-area: delta;
      justify-self: end;
      font-size: 0.75rem;
    }

    .cell-flags {
      grid-area: flags;
    }

    .cell-cat::before,
    .cell-country::before {
      display: block;
      font-size: 0.625rem;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      color: var(--text-subtle);
      margin-bottom: 0.05rem;
    }

    .cell-cat::before {
      content: var(--label-category);
    }

    .cell-country::before {
      content: var(--label-country);
    }

    .cell-flags:has(.flag-none) {
      display: none;
    }
  }

  /* Collapsible Unmeasured section */
  .unmeasured-details {
    margin-top: 0.75rem;
    border: 1px solid var(--border-color);
    border-radius: 0.75rem;
    background: var(--surface-bg);
    overflow: hidden;
  }

  .unmeasured-summary {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    min-block-size: max(3rem, var(--target-size, 24px));
    padding: 0.85rem 1.1rem;
    list-style: none;
    cursor: pointer;
    font-size: 0.875rem;
    font-weight: 600;
    color: var(--text-title);
  }

  .unmeasured-summary::-webkit-details-marker {
    display: none;
  }

  .unmeasured-summary:hover {
    background: var(--surface-subtle);
  }

  .unmeasured-summary:focus-visible {
    outline: 2px solid var(--accent-color);
    outline-offset: -2px;
  }

  .unmeasured-summary-title {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 0.45rem;
  }

  .unmeasured-count {
    font-size: 0.78rem;
    font-weight: 400;
    color: var(--text-subtle);
  }

  .unmeasured-summary :global(.unmeasured-chevron) {
    color: var(--text-subtle);
    flex-shrink: 0;
    transition: rotate 0.2s ease;
  }

  .unmeasured-details[open] .unmeasured-summary :global(.unmeasured-chevron) {
    rotate: 180deg;
  }

  .unmeasured-body {
    padding: 0 1.1rem 1.1rem;
    border-top: 1px solid var(--border-color);
  }

  .unmeasured-subtitle {
    margin: 0.9rem 0 0.85rem;
    font-size: 0.8rem;
    line-height: 1.55;
    color: var(--text-muted);
  }

  .unmeasured-empty {
    margin: 0;
    font-size: 0.8rem;
    color: var(--text-subtle);
  }

  .unmeasured-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 17rem), 1fr));
    gap: 0.5rem;
  }

  .unmeasured-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.65rem 0.75rem;
    border: 1px solid var(--border-color);
    border-radius: 0.5rem;
    background: var(--canvas-bg);
    text-decoration: none;
    min-block-size: max(2.75rem, var(--target-size, 24px));
    transition: border-color 0.15s ease, background-color 0.15s ease;
  }

  .unmeasured-row:hover {
    border-color: var(--border-hover);
    background: var(--surface-hover);
  }

  .unmeasured-site {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
</style>
