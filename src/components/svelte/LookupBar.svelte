<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import Search from '@lucide/svelte/icons/search';
  import Plus from '@lucide/svelte/icons/plus';
  import X from '@lucide/svelte/icons/x';
  import ArrowUpRight from '@lucide/svelte/icons/arrow-up-right';
  import { t, type Locale } from '../../i18n/index.ts';
  import {
    SITE_CATEGORIES,
    formatScore,
    gradeCssVar,
    normalizeDomainInput,
    normalizeSuggestUrl,
  } from '../../lib/format.ts';
  import type { Grade, SiteCategory, SiteStatus } from '../../lib/types.ts';

  interface SearchResult {
    domain: string;
    display_name: string;
    category: SiteCategory;
    country: string;
    status: SiteStatus;
    overall_score: number | null;
    grade: Grade | null;
    score_delta: number | null;
    last_scanned_at: string | null;
  }

  interface TurnstileApi {
    render(
      container: HTMLElement,
      options: {
        sitekey: string;
        theme?: 'light' | 'dark' | 'auto';
        callback?: (token: string) => void;
        'expired-callback'?: () => void;
        'error-callback'?: () => void;
      },
    ): string;
    reset(widgetId?: string): void;
    remove(widgetId?: string): void;
  }

  interface Props {
    locale: Locale;
    turnstileSiteKey?: string;
    initialQuery?: string;
  }

  let { locale, turnstileSiteKey = '', initialQuery = '' }: Props = $props();
  let dict = $derived(t(locale));

  let query = $state('');
  let results = $state<SearchResult[]>([]);
  let isSearching = $state(false);
  let hasSearched = $state(false);
  let searchError = $state('');
  let dropdownOpen = $state(false);
  let activeIndex = $state(-1);

  let rootEl = $state<HTMLDivElement | null>(null);
  let dialogEl = $state<HTMLDialogElement | null>(null);
  let suggestUrlInputEl = $state<HTMLInputElement | null>(null);
  let turnstileEl = $state<HTMLDivElement | null>(null);

  // Suggest dialog state
  let suggestUrl = $state('');
  let suggestCategory = $state<SiteCategory | ''>('');
  let suggestNote = $state('');
  let turnstileToken = $state('');
  let turnstileStatus = $state<'idle' | 'loading' | 'ready' | 'failed' | 'unconfigured'>('idle');
  let turnstileWidgetId = $state<string | null>(null);
  let submitting = $state(false);
  let feedbackKind = $state<'none' | 'success' | 'exists' | 'error'>('none');
  let feedbackMessage = $state('');
  let existingDomain = $state('');

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let searchController: AbortController | null = null;
  let turnstilePollTimer: ReturnType<typeof setInterval> | null = null;
  let cleanupFallbackDismiss: (() => void) | null = null;

  const trimmedSiteKey = $derived(turnstileSiteKey.trim());
  const dialogExtraAttrs = { closedby: 'any' } as Record<string, unknown>;

  function getTurnstile(): TurnstileApi | undefined {
    if (typeof window === 'undefined') return undefined;
    return (window as Window & { turnstile?: TurnstileApi }).turnstile;
  }

  function currentTheme(): 'light' | 'dark' {
    if (typeof document === 'undefined') return 'dark';
    return document.documentElement.classList.contains('light') ? 'light' : 'dark';
  }

  function clearTurnstilePoll() {
    if (turnstilePollTimer !== null) {
      clearInterval(turnstilePollTimer);
      turnstilePollTimer = null;
    }
  }

  function unmountTurnstile() {
    clearTurnstilePoll();
    const api = getTurnstile();
    if (api && turnstileWidgetId) {
      try {
        api.remove(turnstileWidgetId);
      } catch {
        // Ignore widget teardown errors after DOM removal
      }
    }
    turnstileWidgetId = null;
    turnstileToken = '';
  }

  function resetTurnstile() {
    turnstileToken = '';
    const api = getTurnstile();
    if (api && turnstileWidgetId) {
      try {
        api.reset(turnstileWidgetId);
      } catch {
        // Re-render cleanly on next open if reset fails
      }
    }
  }

  function mountTurnstileWidget() {
    if (!trimmedSiteKey) {
      turnstileStatus = 'unconfigured';
      return;
    }
    if (!turnstileEl) return;

    const tryRender = () => {
      const api = getTurnstile();
      if (!api || !turnstileEl) return false;
      if (turnstileWidgetId) {
        resetTurnstile();
        turnstileStatus = 'ready';
        return true;
      }
      try {
        turnstileEl.replaceChildren();
        turnstileWidgetId = api.render(turnstileEl, {
          sitekey: trimmedSiteKey,
          theme: currentTheme(),
          callback: (tok: string) => {
            turnstileToken = tok;
          },
          'expired-callback': () => {
            turnstileToken = '';
          },
          'error-callback': () => {
            turnstileToken = '';
            turnstileStatus = 'failed';
          },
        });
        turnstileStatus = 'ready';
        return true;
      } catch {
        turnstileStatus = 'failed';
        return true;
      }
    };

    clearTurnstilePoll();
    turnstileStatus = 'loading';
    if (tryRender()) return;

    let attempts = 0;
    turnstilePollTimer = setInterval(() => {
      attempts += 1;
      if (tryRender()) {
        clearTurnstilePoll();
      } else if (attempts >= 40) {
        clearTurnstilePoll();
        turnstileStatus = 'failed';
      }
    }, 250);
  }

  async function runSearch(rawQuery: string) {
    const q = rawQuery.trim();
    if (searchController) {
      searchController.abort();
      searchController = null;
    }
    if (!q) {
      results = [];
      hasSearched = false;
      searchError = '';
      isSearching = false;
      activeIndex = -1;
      return;
    }

    const controller = new AbortController();
    searchController = controller;
    isSearching = true;
    searchError = '';

    try {
      const res = await fetch(`/api/search?q=${encodeURIComponent(q)}&limit=8`, {
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) {
        if (res.status === 429) {
          searchError = dict.suggestModal.rateLimited;
        } else {
          searchError = dict.suggestModal.error;
        }
        results = [];
        hasSearched = true;
        return;
      }
      const data = (await res.json()) as { results?: SearchResult[] };
      results = Array.isArray(data.results) ? data.results : [];
      hasSearched = true;
      activeIndex = -1;
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      searchError = dict.suggestModal.error;
      results = [];
      hasSearched = true;
    } finally {
      if (searchController === controller) {
        searchController = null;
        isSearching = false;
      }
    }
  }

  function onQueryInput(event: Event) {
    const target = event.currentTarget as HTMLInputElement;
    query = target.value;
    dropdownOpen = query.trim().length > 0;
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      void runSearch(query);
    }, 200);
  }

  function onSearchFocus() {
    if (query.trim().length > 0) {
      dropdownOpen = true;
    }
  }

  function onSearchKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      dropdownOpen = false;
      activeIndex = -1;
      return;
    }
    if (!dropdownOpen || results.length === 0) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      activeIndex = activeIndex < results.length - 1 ? activeIndex + 1 : 0;
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      activeIndex = activeIndex > 0 ? activeIndex - 1 : results.length - 1;
    } else if (event.key === 'Enter' && activeIndex >= 0 && results[activeIndex]) {
      event.preventDefault();
      window.location.assign(`/s/${encodeURIComponent(results[activeIndex].domain)}`);
    }
  }

  async function onSearchSubmit(event: SubmitEvent) {
    event.preventDefault();
    const q = query.trim();
    if (!q) return;
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    const normalized = normalizeDomainInput(q);
    const exactMatch = results.find((r) => r.domain === normalized);
    if (exactMatch) {
      window.location.assign(`/s/${encodeURIComponent(exactMatch.domain)}`);
      return;
    }
    dropdownOpen = true;
    await runSearch(q);
    const postExact = results.find((r) => r.domain === normalized);
    if (postExact) {
      window.location.assign(`/s/${encodeURIComponent(postExact.domain)}`);
      return;
    }
    if (hasSearched && !searchError && results.length === 0) {
      openSuggestDialog(q);
    }
  }

  function openSuggestDialog(prefill = '') {
    dropdownOpen = false;
    feedbackKind = 'none';
    feedbackMessage = '';
    existingDomain = '';
    if (prefill.trim()) {
      suggestUrl = normalizeSuggestUrl(prefill);
    }
    if (dialogEl && !dialogEl.open) {
      dialogEl.showModal();
      queueMicrotask(() => {
        suggestUrlInputEl?.focus();
        mountTurnstileWidget();
      });
    }
  }

  function closeSuggestDialog() {
    if (dialogEl?.open) {
      dialogEl.close();
    }
  }

  function onDialogClose() {
    if (dialogEl) {
      dialogEl.returnValue = '';
    }
    clearTurnstilePoll();
  }

  async function onSuggestSubmit(event: SubmitEvent) {
    event.preventDefault();
    feedbackKind = 'none';
    feedbackMessage = '';
    existingDomain = '';

    const normalizedUrl = normalizeSuggestUrl(suggestUrl);
    if (!normalizedUrl) {
      feedbackKind = 'error';
      feedbackMessage = dict.suggestModal.invalidUrl;
      return;
    }

    if (!trimmedSiteKey) {
      feedbackKind = 'error';
      feedbackMessage = dict.suggestModal.turnstileUnconfigured;
      return;
    }

    if (!turnstileToken) {
      feedbackKind = 'error';
      feedbackMessage = dict.suggestModal.turnstileRequired;
      return;
    }

    submitting = true;
    try {
      const res = await fetch('/api/suggest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          url: normalizedUrl,
          category_hint: suggestCategory || null,
          note: suggestNote.trim() || null,
          turnstileToken,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        domain?: string;
      };

      if (res.status === 200 || res.status === 201) {
        feedbackKind = 'success';
        feedbackMessage = dict.suggestModal.success;
        suggestUrl = '';
        suggestCategory = '';
        suggestNote = '';
        resetTurnstile();
        return;
      }

      if (res.status === 409 && data.error === 'exists') {
        feedbackKind = 'exists';
        feedbackMessage = dict.suggestModal.duplicate;
        existingDomain = data.domain || '';
        resetTurnstile();
        return;
      }

      if (res.status === 409 && data.error === 'opted_out') {
        feedbackKind = 'error';
        feedbackMessage = dict.suggestModal.optedOut;
        resetTurnstile();
        return;
      }

      if (res.status === 403 && data.error === 'turnstile_failed') {
        feedbackKind = 'error';
        feedbackMessage = dict.suggestModal.turnstileRequired;
        resetTurnstile();
        return;
      }

      if (res.status === 429) {
        feedbackKind = 'error';
        feedbackMessage = dict.suggestModal.rateLimited;
        resetTurnstile();
        return;
      }

      if (res.status === 400 && (data.error === 'invalid_url' || data.error === 'ssrf_blocked')) {
        feedbackKind = 'error';
        feedbackMessage = dict.suggestModal.invalidUrl;
        resetTurnstile();
        return;
      }

      feedbackKind = 'error';
      feedbackMessage = dict.suggestModal.error;
      resetTurnstile();
    } catch {
      feedbackKind = 'error';
      feedbackMessage = dict.suggestModal.error;
      resetTurnstile();
    } finally {
      submitting = false;
    }
  }

  function hasValidScore(item: SearchResult): boolean {
    return (item.status === 'active' || item.status === 'stale') && item.overall_score !== null;
  }

  function handleWindowClick(event: MouseEvent) {
    if (dropdownOpen && rootEl && !rootEl.contains(event.target as Node)) {
      dropdownOpen = false;
    }
  }

  onMount(() => {
    // Fallback light-dismiss for browsers without native <dialog closedby="any"> (e.g. Safari).
    if (dialogEl && !('closedBy' in HTMLDialogElement.prototype)) {
      const dialog = dialogEl;
      const isOutside = (e: PointerEvent) => {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      let pressedOutside = false;
      const onPointerDown = (e: PointerEvent) => {
        pressedOutside = isOutside(e);
      };
      const onPointerUp = (e: PointerEvent) => {
        if (pressedOutside && isOutside(e)) dialog.close();
        pressedOutside = false;
      };
      dialog.addEventListener('pointerdown', onPointerDown);
      dialog.addEventListener('pointerup', onPointerUp);
      cleanupFallbackDismiss = () => {
        dialog.removeEventListener('pointerdown', onPointerDown);
        dialog.removeEventListener('pointerup', onPointerUp);
      };
    }

    const seeded = initialQuery.trim();
    if (seeded) {
      query = seeded;
      dropdownOpen = true;
      void runSearch(seeded);
    }
  });

  onDestroy(() => {
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    searchController?.abort();
    unmountTurnstile();
    cleanupFallbackDismiss?.();
  });
</script>

<svelte:window onclick={handleWindowClick} />

<div class="lookup-wrap" bind:this={rootEl}>
  <form class="lookup-form" onsubmit={onSearchSubmit} role="search">
    <div class="lookup-input-box">
      <Search class="lookup-icon" aria-hidden="true" />
      <input
        type="search"
        value={query}
        oninput={onQueryInput}
        onfocus={onSearchFocus}
        onkeydown={onSearchKeydown}
        placeholder={dict.hero.searchPlaceholder}
        aria-label={dict.hero.searchPlaceholder}
        autocomplete="off"
        spellcheck="false"
        enterkeyhint="search"
        class="lookup-input"
      />
    </div>
    <div class="lookup-actions">
      <button type="submit" class="dugme lookup-submit">
        {dict.hero.searchButton}
      </button>
      <button
        type="button"
        class="dugme dugme-ikincil lookup-suggest-trigger"
        onclick={() => openSuggestDialog(query)}
      >
        <Plus class="w-4 h-4" aria-hidden="true" />
        <span>{dict.hero.suggestCta}</span>
      </button>
    </div>
  </form>

  {#if dropdownOpen}
    <div class="lookup-dropdown" role="region" aria-live="polite" aria-label={dict.hero.searchButton}>
      {#if isSearching}
        <p class="lookup-state">{dict.hero.searching}</p>
      {:else if searchError}
        <p class="lookup-state lookup-error">{searchError}</p>
      {:else if results.length > 0}
        <ul class="lookup-results" role="list">
          {#each results as item, i (item.domain)}
            <li>
              <a
                href={`/s/${encodeURIComponent(item.domain)}`}
                class={['lookup-result-row', i === activeIndex && 'active']}
              >
                <div class="lookup-result-main">
                  <span class="lookup-result-name">{item.display_name}</span>
                  <span class="lookup-result-domain">{item.domain}</span>
                </div>
                <div class="lookup-result-meta">
                  {#if hasValidScore(item)}
                    <span
                      class="grade-chip"
                      style={`color:${gradeCssVar(item.grade)};border-color:color-mix(in oklab, ${gradeCssVar(item.grade)} 42%, var(--border-color))`}
                    >
                      <span class="tabular-nums">{formatScore(item.overall_score)}</span>
                      {#if item.grade}
                        <span class="grade-letter">{item.grade}</span>
                      {/if}
                    </span>
                    {#if item.status === 'stale'}
                      <span class="status-chip">{dict.leaderboard.badges.stale}</span>
                    {/if}
                  {:else}
                    <span class="status-chip">{dict.status[item.status]}</span>
                  {/if}
                  <ArrowUpRight class="lookup-arrow" aria-hidden="true" />
                </div>
              </a>
            </li>
          {/each}
        </ul>
      {:else if hasSearched}
        <div class="lookup-empty">
          <p>{dict.hero.searchNoResults}</p>
          <div class="lookup-empty-actions">
            <a href={locale === 'tr' ? '/tara' : '/scan'} class="dugme lookup-empty-cta">
              {dict.scanPage.ctaShort}
            </a>
            <button
              type="button"
              class="dugme dugme-ikincil lookup-empty-cta"
              onclick={() => openSuggestDialog(query)}
            >
              {dict.hero.openSuggest}
            </button>
          </div>
        </div>
      {/if}
    </div>
  {/if}
</div>

<dialog
  bind:this={dialogEl}
  {...dialogExtraAttrs}
  aria-labelledby="suggest-dialog-title"
  class="suggest-dialog ust-katman-diyalog"
  onclose={onDialogClose}
>
  <div class="suggest-panel">
    <div class="suggest-header">
      <div>
        <h2 id="suggest-dialog-title" class="suggest-title">{dict.suggestModal.title}</h2>
        <p class="suggest-desc">{dict.suggestModal.description}</p>
      </div>
      <button
        type="button"
        class="suggest-close-btn"
        aria-label={dict.suggestModal.close}
        onclick={closeSuggestDialog}
      >
        <X class="w-4 h-4" aria-hidden="true" />
      </button>
    </div>

    <form class="suggest-form" onsubmit={onSuggestSubmit} novalidate>
      <div class="suggest-field">
        <label for="suggest-url-input">{dict.suggestModal.urlLabel}</label>
        <input
          id="suggest-url-input"
          bind:this={suggestUrlInputEl}
          type="text"
          inputmode="url"
          autocomplete="url"
          placeholder={dict.suggestModal.urlPlaceholder}
          bind:value={suggestUrl}
          required
          class="suggest-control"
        />
      </div>

      <div class="suggest-field">
        <label for="suggest-category-select">{dict.suggestModal.categoryLabel}</label>
        <select
          id="suggest-category-select"
          bind:value={suggestCategory}
          class="suggest-control ozel-secim"
        >
          <option value="">{dict.categories.other} / —</option>
          {#each SITE_CATEGORIES as cat}
            <option value={cat}>{dict.categories[cat]}</option>
          {/each}
        </select>
      </div>

      <div class="suggest-field">
        <label for="suggest-note-input">{dict.suggestModal.noteLabel}</label>
        <textarea
          id="suggest-note-input"
          rows="3"
          maxlength="500"
          placeholder={dict.suggestModal.notePlaceholder}
          bind:value={suggestNote}
          class="suggest-control suggest-textarea"
        ></textarea>
      </div>

      <div class="suggest-field">
        {#if !trimmedSiteKey}
          <p class="suggest-notice" role="status">{dict.suggestModal.turnstileUnconfigured}</p>
        {:else}
          <div bind:this={turnstileEl} class="turnstile-slot"></div>
          {#if turnstileStatus === 'loading'}
            <p class="suggest-hint">{dict.suggestModal.turnstileLoading}</p>
          {:else if turnstileStatus === 'failed'}
            <p class="suggest-notice suggest-notice-error" role="alert">
              {dict.suggestModal.turnstileLoadFailed}
            </p>
          {/if}
        {/if}
      </div>

      {#if feedbackKind !== 'none'}
        <div
          class={[
            'suggest-feedback',
            feedbackKind === 'success' && 'suggest-feedback-ok',
            feedbackKind === 'exists' && 'suggest-feedback-warn',
            feedbackKind === 'error' && 'suggest-feedback-err',
          ]}
          role={feedbackKind === 'error' ? 'alert' : 'status'}
        >
          <p>{feedbackMessage}</p>
          {#if feedbackKind === 'exists' && existingDomain}
            <a href={`/s/${encodeURIComponent(existingDomain)}`} class="suggest-existing-link">
              {dict.suggestModal.viewReport}: {existingDomain} →
            </a>
          {/if}
        </div>
      {/if}

      <div class="suggest-footer">
        <button type="button" class="dugme dugme-ikincil" onclick={closeSuggestDialog}>
          {dict.suggestModal.cancel}
        </button>
        <button
          type="submit"
          class="dugme"
          disabled={submitting || !trimmedSiteKey || !turnstileToken}
        >
          {submitting ? dict.suggestModal.submitting : dict.suggestModal.submit}
        </button>
      </div>
    </form>
  </div>
</dialog>

<style>
  .lookup-wrap {
    position: relative;
    width: 100%;
    max-width: 48rem;
  }

  .lookup-form {
    display: flex;
    flex-wrap: wrap;
    gap: 0.625rem;
    align-items: stretch;
  }

  .lookup-input-box {
    position: relative;
    flex: 1 1 16rem;
    min-width: 0;
    display: flex;
    align-items: center;
  }

  .lookup-input-box :global(.lookup-icon) {
    position: absolute;
    inset-inline-start: 0.875rem;
    width: 1rem;
    height: 1rem;
    color: var(--text-subtle);
    pointer-events: none;
  }

  .lookup-input {
    width: 100%;
    min-block-size: max(2.75rem, var(--target-size, 24px));
    padding: 0.65rem 0.9rem 0.65rem 2.5rem;
    border: 1px solid var(--control-border);
    border-radius: 0.625rem;
    background: var(--surface-bg);
    color: var(--text-title);
    font-family: var(--font-ui);
    font-size: 0.875rem;
    transition: border-color 0.15s ease, background-color 0.15s ease;
  }

  .lookup-input::placeholder {
    color: var(--text-subtle);
  }

  .lookup-input:hover {
    border-color: var(--border-hover);
  }

  .lookup-input:focus-visible {
    outline: 2px solid var(--accent-color);
    outline-offset: 2px;
    border-color: var(--accent-color);
  }

  .lookup-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }

  .lookup-submit,
  .lookup-suggest-trigger {
    min-block-size: max(2.75rem, var(--target-size, 24px));
    padding-inline: 1.05rem;
    white-space: nowrap;
    cursor: pointer;
  }

  .lookup-dropdown {
    position: absolute;
    inset-inline: 0;
    inset-block-start: calc(100% + 0.5rem);
    z-index: 40;
    border: 1px solid var(--border-hover);
    border-radius: 0.75rem;
    background: var(--surface-bg);
    box-shadow: 0 18px 40px -16px rgb(0 0 0 / 0.45);
    overflow: hidden;
  }

  .lookup-state {
    margin: 0;
    padding: 0.9rem 1rem;
    font-size: 0.8125rem;
    color: var(--text-muted);
  }

  .lookup-error {
    color: var(--grade-f);
  }

  .lookup-results {
    list-style: none;
    margin: 0;
    padding: 0.3rem;
    display: grid;
    gap: 0.125rem;
    max-block-size: min(22rem, 60dvh);
    overflow-y: auto;
  }

  .lookup-result-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.65rem 0.75rem;
    border-radius: 0.5rem;
    color: var(--text-main);
    text-decoration: none;
    min-block-size: max(2.75rem, var(--target-size, 24px));
    transition: background-color 0.12s ease;
  }

  .lookup-result-row:hover,
  .lookup-result-row.active,
  .lookup-result-row:focus-visible {
    background: var(--surface-hover);
  }

  .lookup-result-row:focus-visible {
    outline: 2px solid var(--accent-color);
    outline-offset: -2px;
  }

  .lookup-result-main {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }

  .lookup-result-name {
    font-size: 0.875rem;
    font-weight: 600;
    color: var(--text-title);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .lookup-result-domain {
    font-size: 0.75rem;
    color: var(--text-subtle);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .lookup-result-meta {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    flex-shrink: 0;
  }

  .grade-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.18rem 0.5rem;
    border: 1px solid var(--border-color);
    border-radius: 999px;
    background: var(--surface-subtle);
    font-size: 0.75rem;
    font-weight: 600;
    white-space: nowrap;
  }

  .grade-letter {
    opacity: 0.9;
  }

  .status-chip {
    display: inline-flex;
    align-items: center;
    padding: 0.18rem 0.5rem;
    border: 1px solid var(--border-color);
    border-radius: 999px;
    background: var(--surface-subtle);
    color: var(--grade-na);
    font-size: 0.72rem;
    font-weight: 500;
    white-space: nowrap;
  }

  .lookup-result-meta :global(.lookup-arrow) {
    width: 0.95rem;
    height: 0.95rem;
    color: var(--text-subtle);
  }

  .lookup-empty {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.9rem 1rem;
    font-size: 0.8125rem;
    color: var(--text-muted);
  }

  .lookup-empty p {
    margin: 0;
  }

  .lookup-empty-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    align-items: center;
  }

  .lookup-empty-cta {
    cursor: pointer;
    text-decoration: none;
  }

  /* Native modal <dialog> */
  .suggest-dialog {
    padding: 0;
    border: 1px solid var(--border-hover);
    border-radius: 0.875rem;
    background: var(--surface-bg);
    color: var(--text-main);
    inline-size: min(32rem, calc(100vw - 2rem));
    max-block-size: min(90dvh, 46rem);
    margin: auto;
    box-shadow: 0 28px 60px -20px rgb(0 0 0 / 0.55);
  }

  .suggest-dialog::backdrop {
    background: rgb(0 0 0 / 0.58);
    backdrop-filter: blur(2px);
  }

  .suggest-panel {
    display: flex;
    flex-direction: column;
    gap: 1.25rem;
    padding: 1.25rem 1.25rem 1.35rem;
    overflow-y: auto;
  }

  @media (min-width: 640px) {
    .suggest-panel {
      padding: 1.5rem;
    }
  }

  .suggest-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 1rem;
  }

  .suggest-title {
    margin: 0;
    font-family: var(--font-prose);
    font-size: var(--step-1);
    font-weight: 600;
    color: var(--text-title);
  }

  .suggest-desc {
    margin: 0.35rem 0 0;
    font-size: 0.8125rem;
    line-height: 1.5;
    color: var(--text-muted);
  }

  .suggest-close-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    min-inline-size: max(2.25rem, var(--target-size, 24px));
    min-block-size: max(2.25rem, var(--target-size, 24px));
    border: 1px solid var(--border-color);
    border-radius: 0.5rem;
    background: transparent;
    color: var(--text-muted);
    cursor: pointer;
    transition: color 0.15s ease, border-color 0.15s ease, background-color 0.15s ease;
  }

  .suggest-close-btn:hover {
    color: var(--text-title);
    border-color: var(--border-hover);
    background: var(--surface-hover);
  }

  .suggest-form {
    display: grid;
    gap: 1rem;
  }

  .suggest-field {
    display: grid;
    gap: 0.4rem;
  }

  .suggest-field label {
    font-size: 0.78rem;
    font-weight: 600;
    color: var(--text-title);
  }

  .suggest-control {
    width: 100%;
    min-block-size: max(2.5rem, var(--target-size, 24px));
    padding: 0.55rem 0.75rem;
    border: 1px solid var(--control-border);
    border-radius: 0.5rem;
    background: var(--canvas-bg);
    color: var(--text-title);
    font-family: var(--font-ui);
    font-size: 0.875rem;
  }

  .suggest-control:focus-visible {
    outline: 2px solid var(--accent-color);
    outline-offset: 2px;
    border-color: var(--accent-color);
  }

  .suggest-textarea {
    resize: vertical;
    min-block-size: 5rem;
    line-height: 1.5;
  }

  .turnstile-slot {
    min-block-size: 4.1rem;
    display: flex;
    align-items: center;
  }

  .suggest-hint {
    margin: 0;
    font-size: 0.75rem;
    color: var(--text-subtle);
  }

  .suggest-notice {
    margin: 0;
    padding: 0.65rem 0.75rem;
    border: 1px solid var(--border-color);
    border-radius: 0.5rem;
    background: var(--surface-subtle);
    color: var(--text-muted);
    font-size: 0.78rem;
    line-height: 1.45;
  }

  .suggest-notice-error {
    color: var(--grade-f);
    border-color: color-mix(in oklab, var(--grade-f) 40%, var(--border-color));
  }

  .suggest-feedback {
    padding: 0.7rem 0.85rem;
    border: 1px solid var(--border-color);
    border-radius: 0.5rem;
    background: var(--surface-subtle);
    font-size: 0.8125rem;
    line-height: 1.45;
  }

  .suggest-feedback p {
    margin: 0;
  }

  .suggest-feedback-ok {
    color: var(--grade-a);
    border-color: color-mix(in oklab, var(--grade-a) 45%, var(--border-color));
  }

  .suggest-feedback-warn {
    color: var(--grade-c);
    border-color: color-mix(in oklab, var(--grade-c) 45%, var(--border-color));
  }

  .suggest-feedback-err {
    color: var(--grade-f);
    border-color: color-mix(in oklab, var(--grade-f) 45%, var(--border-color));
  }

  .suggest-existing-link {
    display: inline-block;
    margin-top: 0.4rem;
    color: var(--text-title);
    font-weight: 600;
    text-decoration: underline;
    text-underline-offset: 3px;
  }

  .suggest-footer {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 0.5rem;
    padding-top: 0.25rem;
  }

  .suggest-footer button {
    cursor: pointer;
  }

  .suggest-footer button:disabled {
    opacity: 0.48;
    cursor: not-allowed;
  }

  @media (max-width: 639px) {
    .lookup-actions {
      width: 100%;
    }
    .lookup-submit,
    .lookup-suggest-trigger {
      flex: 1 1 auto;
    }
    .lookup-result-row {
      flex-wrap: wrap;
      align-items: flex-start;
    }
    .lookup-result-meta {
      width: 100%;
      justify-content: flex-start;
    }
    .lookup-result-meta :global(.lookup-arrow) {
      margin-inline-start: auto;
    }
  }
</style>
