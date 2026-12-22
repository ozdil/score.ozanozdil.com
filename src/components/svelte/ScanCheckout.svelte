<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import Copy from '@lucide/svelte/icons/copy';
  import Check from '@lucide/svelte/icons/check';
  import Coffee from '@lucide/svelte/icons/coffee';
  import ArrowUpRight from '@lucide/svelte/icons/arrow-up-right';
  import Search from '@lucide/svelte/icons/search';
  import { t, type Locale } from '../../i18n/index.ts';
  import { formatScore, gradeCssVar, normalizeSuggestUrl } from '../../lib/format.ts';
  import type { Grade } from '../../lib/types.ts';

  type RequestState =
    | 'awaiting_payment'
    | 'credited'
    | 'queued'
    | 'running'
    | 'done'
    | 'credit_available'
    | 'refunded'
    | 'expired';

  interface StatusPayload {
    code: string;
    domain: string;
    target_url: string;
    state: RequestState;
    credits_total: number;
    credits_used: number;
    credits_remaining: number;
    result_status: string | null;
    result_score: number | null;
    result_grade: Grade | null;
    is_published: boolean;
    last_error: string | null;
    report_url: string | null;
    checkout_url: string;
    expires_at: string | null;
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
    initialCode?: string;
    initialUrl?: string;
  }

  let { locale, turnstileSiteKey = '', initialCode = '', initialUrl = '' }: Props = $props();
  let dict = $derived(t(locale));

  const BMC_URL = 'https://buymeacoffee.com/ozdil';
  const trimmedSiteKey = $derived(turnstileSiteKey.trim());

  let urlInput = $state('');
  let redeemUrlInput = $state('');
  let lookupCodeInput = $state('');

  let activeRequest = $state<StatusPayload | null>(null);
  let copied = $state(false);
  let submittingCreate = $state(false);
  let submittingRedeem = $state(false);
  let checkingCode = $state(false);
  let feedbackKind = $state<'none' | 'error' | 'warn'>('none');
  let feedbackMessage = $state('');
  let feedbackReportUrl = $state('');

  let turnstileEl = $state<HTMLDivElement | null>(null);
  let turnstileToken = $state('');
  let turnstileStatus = $state<'idle' | 'loading' | 'ready' | 'failed' | 'unconfigured'>('idle');
  let turnstileWidgetId = $state<string | null>(null);
  let turnstilePollTimer: ReturnType<typeof setInterval> | null = null;
  let statusPollTimer: ReturnType<typeof setInterval> | null = null;
  let copyTimer: ReturnType<typeof setTimeout> | null = null;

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

  function stopStatusPolling() {
    if (statusPollTimer !== null) {
      clearInterval(statusPollTimer);
      statusPollTimer = null;
    }
  }

  function shouldPoll(state: RequestState | undefined): boolean {
    return (
      state === 'awaiting_payment' ||
      state === 'credited' ||
      state === 'queued' ||
      state === 'running'
    );
  }

  function syncStatusPolling() {
    stopStatusPolling();
    if (!activeRequest || !shouldPoll(activeRequest.state)) return;
    const code = activeRequest.code;
    statusPollTimer = setInterval(() => {
      void fetchStatus(code, true);
    }, 4000);
  }

  function resetTurnstile() {
    turnstileToken = '';
    const api = getTurnstile();
    if (api && turnstileWidgetId) {
      try {
        api.reset(turnstileWidgetId);
      } catch {
        // Ignore reset failures during unmount
      }
    }
  }

  function mountTurnstile() {
    if (!trimmedSiteKey) {
      turnstileStatus = 'unconfigured';
      return;
    }
    if (!turnstileEl) return;

    const tryRender = () => {
      const api = getTurnstile();
      if (!api || !turnstileEl) return false;
      if (turnstileWidgetId) {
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
      if (tryRender() || attempts >= 40) {
        clearTurnstilePoll();
        if (attempts >= 40 && turnstileStatus === 'loading') {
          turnstileStatus = 'failed';
        }
      }
    }, 250);
  }

  function mapError(code: string | undefined, status: number): string {
    if (status === 429 || code === 'rate_limited') return dict.scanPage.errors.rateLimited;
    switch (code) {
      case 'invalid_url':
        return dict.scanPage.errors.invalidUrl;
      case 'ssrf_blocked':
        return dict.scanPage.errors.ssrfBlocked;
      case 'opted_out':
        return dict.scanPage.errors.optedOut;
      case 'cooldown':
        return dict.scanPage.errors.cooldown;
      case 'turnstile_failed':
        return dict.scanPage.errors.turnstileFailed;
      case 'invalid_code':
        return dict.scanPage.errors.invalidCode;
      case 'no_credit_available':
        return dict.scanPage.errors.noCredit;
      case 'not_found':
        return dict.scanPage.errors.notFound;
      default:
        return dict.scanPage.errors.generic;
    }
  }

  async function fetchStatus(rawCode: string, silent = false) {
    const clean = rawCode.trim().toUpperCase();
    if (!/^OZ-[A-Z0-9]{4,8}$/.test(clean)) {
      if (!silent) {
        feedbackKind = 'error';
        feedbackMessage = dict.scanPage.errors.invalidCode;
      }
      return;
    }
    if (!silent) {
      checkingCode = true;
      feedbackKind = 'none';
      feedbackMessage = '';
      feedbackReportUrl = '';
    }
    try {
      const res = await fetch(`/api/scan-request/${encodeURIComponent(clean)}`, {
        headers: { Accept: 'application/json' },
      });
      const data = (await res.json().catch(() => ({}))) as Partial<StatusPayload> & { error?: string };
      if (!res.ok) {
        if (!silent) {
          feedbackKind = 'error';
          feedbackMessage = mapError(data.error, res.status);
        }
        return;
      }
      activeRequest = data as StatusPayload;
      lookupCodeInput = clean;
      syncStatusPolling();
    } catch {
      if (!silent) {
        feedbackKind = 'error';
        feedbackMessage = dict.scanPage.errors.generic;
      }
    } finally {
      if (!silent) checkingCode = false;
    }
  }

  async function onCreateSubmit(event: SubmitEvent) {
    event.preventDefault();
    feedbackKind = 'none';
    feedbackMessage = '';
    feedbackReportUrl = '';

    const normalized = normalizeSuggestUrl(urlInput);
    if (!normalized) {
      feedbackKind = 'error';
      feedbackMessage = dict.scanPage.errors.invalidUrl;
      return;
    }
    if (!trimmedSiteKey) {
      feedbackKind = 'error';
      feedbackMessage = dict.scanPage.errors.turnstileUnconfigured;
      return;
    }
    if (!turnstileToken) {
      feedbackKind = 'error';
      feedbackMessage = dict.scanPage.errors.turnstileFailed;
      return;
    }

    submittingCreate = true;
    try {
      const res = await fetch('/api/scan-request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ url: normalized, turnstileToken }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        code?: string;
        domain?: string;
        target_url?: string;
        checkout_url?: string;
        report_url?: string;
        error?: string;
      };
      resetTurnstile();

      if (!res.ok || !data.code) {
        feedbackKind = data.error === 'cooldown' ? 'warn' : 'error';
        feedbackMessage = mapError(data.error, res.status);
        feedbackReportUrl = data.report_url ?? '';
        return;
      }

      activeRequest = {
        code: data.code,
        domain: data.domain ?? '',
        target_url: data.target_url ?? normalized,
        state: 'awaiting_payment',
        credits_total: 0,
        credits_used: 0,
        credits_remaining: 0,
        result_status: null,
        result_score: null,
        result_grade: null,
        is_published: false,
        last_error: null,
        report_url: null,
        checkout_url: data.checkout_url ?? BMC_URL,
        expires_at: null,
      };
      lookupCodeInput = data.code;
      urlInput = '';
      syncStatusPolling();
      try {
        const next = new URL(window.location.href);
        next.searchParams.set('code', data.code);
        window.history.replaceState({}, '', next.pathname + next.search);
      } catch {
        // Ignore history restrictions
      }
    } catch {
      resetTurnstile();
      feedbackKind = 'error';
      feedbackMessage = dict.scanPage.errors.generic;
    } finally {
      submittingCreate = false;
    }
  }

  async function onRedeemSubmit(event: SubmitEvent) {
    event.preventDefault();
    if (!activeRequest) return;
    feedbackKind = 'none';
    feedbackMessage = '';
    feedbackReportUrl = '';

    const normalized = normalizeSuggestUrl(redeemUrlInput);
    if (!normalized) {
      feedbackKind = 'error';
      feedbackMessage = dict.scanPage.errors.invalidUrl;
      return;
    }
    if (!turnstileToken) {
      feedbackKind = 'error';
      feedbackMessage = dict.scanPage.errors.turnstileFailed;
      return;
    }

    submittingRedeem = true;
    try {
      const res = await fetch('/api/scan-request/redeem', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          code: activeRequest.code,
          url: normalized,
          turnstileToken,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as Partial<StatusPayload> & {
        error?: string;
      };
      resetTurnstile();

      if (!res.ok) {
        feedbackKind = data.error === 'cooldown' ? 'warn' : 'error';
        feedbackMessage = mapError(data.error, res.status);
        feedbackReportUrl = data.report_url ?? '';
        return;
      }

      activeRequest = data as StatusPayload;
      redeemUrlInput = '';
      syncStatusPolling();
    } catch {
      resetTurnstile();
      feedbackKind = 'error';
      feedbackMessage = dict.scanPage.errors.generic;
    } finally {
      submittingRedeem = false;
    }
  }

  async function copyCode() {
    if (!activeRequest) return;
    try {
      await navigator.clipboard.writeText(activeRequest.code);
      copied = true;
      if (copyTimer !== null) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copied = false;
      }, 2000);
    } catch {
      copied = false;
    }
  }

  onMount(() => {
    if (initialUrl.trim()) {
      urlInput = initialUrl.trim();
    }
    mountTurnstile();
    if (initialCode.trim()) {
      void fetchStatus(initialCode.trim());
    }
  });

  onDestroy(() => {
    clearTurnstilePoll();
    stopStatusPolling();
    if (copyTimer !== null) clearTimeout(copyTimer);
    const api = getTurnstile();
    if (api && turnstileWidgetId) {
      try {
        api.remove(turnstileWidgetId);
      } catch {
        // Ignore teardown failures
      }
    }
  });
</script>

<div class="scan-shell">
  <p class="scan-rules">{dict.scanPage.rulesNote}</p>

  <section class="scan-card" aria-labelledby="scan-create-title">
    <h2 id="scan-create-title" class="scan-card-title">{dict.scanPage.step1Title}</h2>
    <form class="scan-form" onsubmit={onCreateSubmit} novalidate>
      <div class="scan-field">
        <label for="scan-url-input">{dict.scanPage.urlLabel}</label>
        <input
          id="scan-url-input"
          type="text"
          inputmode="url"
          autocomplete="url"
          placeholder={dict.scanPage.urlPlaceholder}
          bind:value={urlInput}
          class="scan-input"
          required
        />
      </div>

      <div class="scan-turnstile-wrap">
        {#if !trimmedSiteKey}
          <p class="scan-hint" role="status">{dict.scanPage.errors.turnstileUnconfigured}</p>
        {:else}
          <div bind:this={turnstileEl} class="turnstile-slot"></div>
          {#if turnstileStatus === 'loading'}
            <p class="scan-hint">{dict.scanPage.errors.turnstileLoading}</p>
          {:else if turnstileStatus === 'failed'}
            <p class="scan-feedback scan-feedback-err" role="alert">
              {dict.scanPage.errors.turnstileLoadFailed}
            </p>
          {/if}
        {/if}
      </div>

      <button
        type="submit"
        class="dugme scan-submit"
        disabled={submittingCreate || !trimmedSiteKey || !turnstileToken}
      >
        {submittingCreate ? dict.scanPage.creatingBtn : dict.scanPage.createBtn}
      </button>
    </form>
  </section>

  {#if feedbackKind !== 'none'}
    <div
      class={['scan-feedback', feedbackKind === 'warn' ? 'scan-feedback-warn' : 'scan-feedback-err']}
      role="alert"
    >
      <p>{feedbackMessage}</p>
      {#if feedbackReportUrl}
        <a href={feedbackReportUrl} class="scan-inline-link">
          {dict.scanPage.viewReportBtn} <ArrowUpRight class="w-3.5 h-3.5 inline" aria-hidden="true" />
        </a>
      {/if}
    </div>
  {/if}

  {#if activeRequest}
    <section class="scan-card scan-card-active" aria-live="polite">
      <div class="scan-status-head">
        <div>
          <p class="ust-satir">{dict.scanPage.statusLabel}</p>
          <h2 class="scan-card-title">{dict.scanPage.states[activeRequest.state]}</h2>
        </div>
        <span class="scan-credit-pill tabular-nums">
          {dict.scanPage.creditsLabel}: {activeRequest.credits_remaining} / {activeRequest.credits_total}
        </span>
      </div>

      <dl class="scan-meta">
        <div>
          <dt>{dict.scanPage.codeLabel}</dt>
          <dd class="scan-code-row">
            <code class="scan-code">{activeRequest.code}</code>
            <button type="button" class="dugme dugme-ikincil scan-copy-btn" onclick={copyCode}>
              {#if copied}
                <Check class="w-4 h-4" aria-hidden="true" />
                <span>{dict.scanPage.copiedCode}</span>
              {:else}
                <Copy class="w-4 h-4" aria-hidden="true" />
                <span>{dict.scanPage.copyCode}</span>
              {/if}
            </button>
          </dd>
        </div>
        <div>
          <dt>{dict.scanPage.domainLabel}</dt>
          <dd class="scan-domain">{activeRequest.domain}</dd>
        </div>
        {#if activeRequest.result_score !== null}
          <div>
            <dt>{dict.scanPage.scoreLabel}</dt>
            <dd
              class="scan-score tabular-nums"
              style={`color:${gradeCssVar(activeRequest.result_grade)}`}
            >
              {formatScore(activeRequest.result_score)}{activeRequest.result_grade
                ? ` (${activeRequest.result_grade})`
                : ''}
            </dd>
          </div>
        {/if}
      </dl>

      {#if activeRequest.last_error}
        <p class="scan-last-error" role="status">
          {mapError(activeRequest.last_error, 409) !== dict.scanPage.errors.generic
            ? mapError(activeRequest.last_error, 409)
            : activeRequest.last_error}
        </p>
      {/if}

      {#if activeRequest.state === 'awaiting_payment'}
        <div class="scan-step2">
          <h3>{dict.scanPage.step2Title}</h3>
          <p>{dict.scanPage.step2Body}</p>
          <a
            href={activeRequest.checkout_url || BMC_URL}
            target="_blank"
            rel="noopener noreferrer"
            class="dugme scan-bmc-btn"
          >
            <Coffee class="w-4 h-4" aria-hidden="true" />
            <span>{dict.scanPage.openBmcBtn}</span>
            <ArrowUpRight class="w-4 h-4" aria-hidden="true" />
          </a>
        </div>
      {/if}

      {#if shouldPoll(activeRequest.state)}
        <p class="scan-hint">{dict.scanPage.pollingNote}</p>
      {/if}

      {#if activeRequest.report_url}
        <div class="scan-report-cta">
          <a href={activeRequest.report_url} class="dugme">
            <span>{dict.scanPage.viewReportBtn}: {activeRequest.domain}</span>
            <ArrowUpRight class="w-4 h-4" aria-hidden="true" />
          </a>
          {#if !activeRequest.is_published}
            <span class="scan-private-note">{dict.scanPage.privateBadge}</span>
          {/if}
        </div>
      {/if}

      {#if activeRequest.state === 'credit_available' && activeRequest.credits_remaining > 0}
        <form class="scan-redeem-form" onsubmit={onRedeemSubmit} novalidate>
          <h3>{dict.scanPage.redeemTitle}</h3>
          <div class="scan-redeem-row">
            <input
              type="text"
              inputmode="url"
              placeholder={dict.scanPage.urlPlaceholder}
              bind:value={redeemUrlInput}
              class="scan-input"
              required
            />
            <button
              type="submit"
              class="dugme"
              disabled={submittingRedeem || !turnstileToken}
            >
              {submittingRedeem ? dict.scanPage.redeemingBtn : dict.scanPage.redeemBtn}
            </button>
          </div>
        </form>
      {/if}
    </section>
  {/if}

  <section class="scan-card" aria-labelledby="scan-lookup-title">
    <h2 id="scan-lookup-title" class="scan-card-title">{dict.scanPage.checkCodeTitle}</h2>
    <form
      class="scan-redeem-row"
      onsubmit={(e) => {
        e.preventDefault();
        void fetchStatus(lookupCodeInput);
      }}
    >
      <input
        type="text"
        placeholder={dict.scanPage.checkCodePlaceholder}
        bind:value={lookupCodeInput}
        class="scan-input scan-code-input"
        aria-label={dict.scanPage.checkCodeTitle}
      />
      <button type="submit" class="dugme dugme-ikincil" disabled={checkingCode}>
        <Search class="w-4 h-4" aria-hidden="true" />
        <span>{checkingCode ? dict.scanPage.checkingBtn : dict.scanPage.checkCodeBtn}</span>
      </button>
    </form>
  </section>
</div>

<style>
  .scan-shell {
    display: flex;
    flex-direction: column;
    gap: 1.5rem;
  }

  .scan-rules {
    margin: 0;
    padding: 0.85rem 1rem;
    border-left: 3px solid var(--accent-color);
    border-radius: 0.45rem;
    background: var(--surface-subtle);
    font-size: 0.84rem;
    line-height: 1.55;
    color: var(--text-muted);
  }

  .scan-card {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    padding: 1.25rem;
    border: 1px solid var(--border-color);
    border-radius: 0.85rem;
    background: var(--surface-bg);
  }

  .scan-card-active {
    border-color: color-mix(in oklab, var(--accent-color) 45%, var(--border-color));
  }

  .scan-card-title {
    margin: 0;
    font-size: 1.05rem;
    font-weight: 600;
    color: var(--text-title);
  }

  .scan-form {
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
  }

  .scan-field {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    font-size: 0.82rem;
    color: var(--text-muted);
  }

  .scan-input {
    width: 100%;
    min-block-size: max(2.65rem, var(--target-size, 24px));
    padding: 0.6rem 0.85rem;
    border: 1px solid var(--control-border);
    border-radius: 0.55rem;
    background: var(--canvas-bg);
    color: var(--text-title);
    font-family: var(--font-ui);
    font-size: 0.875rem;
  }

  .scan-code-input {
    text-transform: uppercase;
    letter-spacing: 0.06em;
  }

  .scan-input:focus-visible {
    outline: 2px solid var(--accent-color);
    outline-offset: 2px;
    border-color: var(--accent-color);
  }

  .scan-submit {
    align-self: flex-start;
    cursor: pointer;
  }

  .scan-status-head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: flex-start;
    gap: 0.75rem;
  }

  .scan-credit-pill {
    padding: 0.3rem 0.7rem;
    border: 1px solid var(--border-color);
    border-radius: 999px;
    background: var(--surface-subtle);
    font-size: 0.78rem;
    color: var(--text-title);
  }

  .scan-meta {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr));
    gap: 1rem;
    margin: 0;
  }

  .scan-meta dt {
    font-size: 0.72rem;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--text-subtle);
  }

  .scan-meta dd {
    margin: 0.25rem 0 0;
    color: var(--text-title);
  }

  .scan-code-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
  }

  .scan-code {
    padding: 0.3rem 0.65rem;
    border: 1px dashed var(--accent-color);
    border-radius: 0.45rem;
    background: var(--canvas-bg);
    font-size: 1rem;
    font-weight: 700;
    letter-spacing: 0.08em;
    color: var(--accent-color);
  }

  .scan-copy-btn {
    padding-inline: 0.75rem;
    font-size: 0.78rem;
    cursor: pointer;
  }

  .scan-domain {
    font-weight: 500;
    overflow-wrap: anywhere;
  }

  .scan-score {
    font-size: 1.25rem;
    font-weight: 700;
  }

  .scan-step2 {
    padding-top: 0.9rem;
    border-top: 1px solid var(--border-color);
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
  }

  .scan-step2 h3,
  .scan-redeem-form h3 {
    margin: 0;
    font-size: 0.92rem;
    color: var(--text-title);
  }

  .scan-step2 p {
    margin: 0;
    font-size: 0.85rem;
    line-height: 1.55;
    color: var(--text-muted);
  }

  .scan-bmc-btn {
    align-self: flex-start;
    text-decoration: none;
  }

  .scan-report-cta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.75rem;
  }

  .scan-report-cta a {
    text-decoration: none;
  }

  .scan-private-note {
    font-size: 0.76rem;
    color: var(--text-subtle);
  }

  .scan-redeem-form {
    padding-top: 0.9rem;
    border-top: 1px solid var(--border-color);
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
  }

  .scan-redeem-row {
    display: flex;
    flex-wrap: wrap;
    gap: 0.6rem;
    align-items: stretch;
  }

  .scan-redeem-row .scan-input {
    flex: 1 1 14rem;
    width: auto;
  }

  .scan-hint {
    margin: 0;
    font-size: 0.78rem;
    color: var(--text-subtle);
  }

  .scan-feedback,
  .scan-last-error {
    margin: 0;
    padding: 0.75rem 0.95rem;
    border-radius: 0.55rem;
    font-size: 0.84rem;
    border: 1px solid var(--border-color);
    background: var(--surface-subtle);
  }

  .scan-feedback p {
    margin: 0;
  }

  .scan-feedback-err {
    border-color: color-mix(in oklab, var(--grade-f) 50%, var(--border-color));
    color: var(--grade-f);
  }

  .scan-feedback-warn {
    border-color: color-mix(in oklab, var(--accent-color) 50%, var(--border-color));
    color: var(--text-title);
  }

  .scan-inline-link {
    display: inline-block;
    margin-top: 0.4rem;
    color: var(--accent-color);
    text-decoration: underline;
    text-underline-offset: 3px;
  }

  .turnstile-slot {
    min-height: 65px;
  }
</style>
