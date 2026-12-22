<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import Mail from '@lucide/svelte/icons/mail';
  import { t, type Locale } from '../../i18n/index.ts';
  import { normalizeDomainInput } from '../../lib/format.ts';
  import type { AppealKind } from '../../lib/types.ts';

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
    initialDomain?: string;
    turnstileSiteKey?: string;
    contactEmail?: string;
  }

  let {
    locale,
    initialDomain = '',
    turnstileSiteKey = '',
    contactEmail = '',
  }: Props = $props();
  let dict = $derived(t(locale));

  const APPEAL_KINDS: readonly AppealKind[] = ['rescan', 'correction', 'removal', 'other'];

  let domainOverride = $state<string | null>(null);
  let domain = $derived(domainOverride ?? normalizeDomainInput(initialDomain));
  let kind = $state<AppealKind>('rescan');
  let email = $state('');
  let message = $state('');
  let submitting = $state(false);
  let feedbackKind = $state<'none' | 'success' | 'error'>('none');
  let feedbackMessage = $state('');

  let turnstileEl = $state<HTMLDivElement | null>(null);
  let turnstileToken = $state('');
  let turnstileWidgetId = $state<string | null>(null);
  let turnstileStatus = $state<'idle' | 'loading' | 'ready' | 'failed' | 'unconfigured'>('idle');
  let turnstilePollTimer: ReturnType<typeof setInterval> | null = null;

  let trimmedSiteKey = $derived(turnstileSiteKey.trim());
  let messageLen = $derived(message.trim().length);
  let trimmedContactEmail = $derived(contactEmail.trim());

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

  function resetTurnstile() {
    turnstileToken = '';
    const api = getTurnstile();
    if (api && turnstileWidgetId) {
      try {
        api.reset(turnstileWidgetId);
      } catch {
        // Ignore widget reset failures
      }
    }
  }

  function unmountTurnstile() {
    clearTurnstilePoll();
    const api = getTurnstile();
    if (api && turnstileWidgetId) {
      try {
        api.remove(turnstileWidgetId);
      } catch {
        // Ignore widget teardown errors
      }
    }
    turnstileWidgetId = null;
    turnstileToken = '';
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
        turnstileStatus = 'ready';
        return true;
      }
      try {
        turnstileEl.textContent = '';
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

  onMount(() => {
    const queryDomain = new URLSearchParams(window.location.search).get('domain');
    if (queryDomain && !domain) {
      domainOverride = normalizeDomainInput(queryDomain);
    }
    mountTurnstileWidget();
  });

  onDestroy(() => {
    unmountTurnstile();
  });

  async function onSubmit(event: SubmitEvent) {
    event.preventDefault();
    feedbackKind = 'none';
    feedbackMessage = '';

    const normalizedDomain = normalizeDomainInput(domain);
    if (!normalizedDomain) {
      feedbackKind = 'error';
      feedbackMessage = dict.appeal.invalidDomain;
      return;
    }

    const trimmedMsg = message.trim();
    if (trimmedMsg.length < 10 || trimmedMsg.length > 2000) {
      feedbackKind = 'error';
      feedbackMessage = dict.appeal.invalidMessage;
      return;
    }

    const trimmedEmail = email.trim();
    if (trimmedEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      feedbackKind = 'error';
      feedbackMessage = dict.appeal.invalidEmail;
      return;
    }

    if (!trimmedSiteKey) {
      feedbackKind = 'error';
      feedbackMessage = dict.appeal.turnstileUnconfigured;
      return;
    }

    if (!turnstileToken) {
      feedbackKind = 'error';
      feedbackMessage = dict.appeal.turnstileRequired;
      return;
    }

    submitting = true;
    try {
      const res = await fetch('/api/appeal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          domain: normalizedDomain,
          kind,
          contact_email: trimmedEmail || null,
          message: trimmedMsg,
          turnstileToken,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };

      if (res.status === 200 || res.status === 201) {
        feedbackKind = 'success';
        feedbackMessage = dict.appeal.success;
        message = '';
        resetTurnstile();
        return;
      }

      if (res.status === 403 || data.error === 'turnstile_failed') {
        feedbackKind = 'error';
        feedbackMessage = dict.appeal.turnstileFailed;
      } else if (res.status === 429) {
        feedbackKind = 'error';
        feedbackMessage = dict.appeal.rateLimited;
      } else if (data.error === 'invalid_domain') {
        feedbackKind = 'error';
        feedbackMessage = dict.appeal.invalidDomain;
      } else if (data.error === 'invalid_email') {
        feedbackKind = 'error';
        feedbackMessage = dict.appeal.invalidEmail;
      } else if (data.error === 'invalid_message') {
        feedbackKind = 'error';
        feedbackMessage = dict.appeal.invalidMessage;
      } else {
        feedbackKind = 'error';
        feedbackMessage = dict.appeal.error;
      }
      resetTurnstile();
    } catch {
      feedbackKind = 'error';
      feedbackMessage = dict.appeal.error;
      resetTurnstile();
    } finally {
      submitting = false;
    }
  }
</script>

<div class="appeal-layout">
  <form class="appeal-form" onsubmit={onSubmit} novalidate>
    <div class="field">
      <label for="appeal-domain">{dict.appeal.domainLabel}</label>
      <input
        id="appeal-domain"
        name="domain"
        type="text"
        required
        autocomplete="off"
        spellcheck="false"
        placeholder={dict.appeal.domainPlaceholder}
        value={domain}
        oninput={(e) => {
          domainOverride = (e.currentTarget as HTMLInputElement).value;
        }}
        disabled={submitting}
      />
    </div>

    <div class="field">
      <label for="appeal-kind">{dict.appeal.kindLabel}</label>
      <select id="appeal-kind" name="kind" class="ozel-secim" bind:value={kind} disabled={submitting}>
        {#each APPEAL_KINDS as item (item)}
          <option value={item}>{dict.appeal.kinds[item]}</option>
        {/each}
      </select>
    </div>

    <div class="field">
      <label for="appeal-email">{dict.appeal.emailLabel}</label>
      <input
        id="appeal-email"
        name="contact_email"
        type="email"
        autocomplete="email"
        placeholder={dict.appeal.emailPlaceholder}
        bind:value={email}
        disabled={submitting}
      />
      <p class="field-hint">{dict.appeal.emailHint}</p>
    </div>

    <div class="field">
      <div class="label-row">
        <label for="appeal-message">{dict.appeal.messageLabel}</label>
        <span class="char-count tabular-nums">{messageLen} / 2000</span>
      </div>
      <textarea
        id="appeal-message"
        name="message"
        rows="6"
        minlength="10"
        maxlength="2000"
        required
        placeholder={dict.appeal.messagePlaceholder}
        bind:value={message}
        disabled={submitting}
      ></textarea>
      <p class="field-hint">{dict.appeal.messageHint}</p>
    </div>

    <div class="turnstile-wrap">
      {#if !trimmedSiteKey}
        <p class="turnstile-msg">{dict.appeal.turnstileUnconfigured}</p>
      {:else}
        <div bind:this={turnstileEl}></div>
        {#if turnstileStatus === 'loading'}
          <p class="turnstile-msg">{dict.appeal.turnstileLoading}</p>
        {:else if turnstileStatus === 'failed'}
          <p class="turnstile-msg turnstile-err">{dict.appeal.turnstileLoadFailed}</p>
        {/if}
      {/if}
    </div>

    {#if feedbackKind !== 'none'}
      <p
        class={[
          'form-feedback',
          feedbackKind === 'success' && 'feedback-ok',
          feedbackKind === 'error' && 'feedback-err',
        ]}
        role={feedbackKind === 'error' ? 'alert' : 'status'}
      >
        {feedbackMessage}
      </p>
    {/if}

    <div class="form-actions">
      <button
        type="submit"
        class="submit-btn"
        disabled={submitting || !trimmedSiteKey}
      >
        {submitting ? dict.appeal.submitting : dict.appeal.submit}
      </button>
    </div>
  </form>

  {#if trimmedContactEmail}
    <aside class="direct-box">
      <Mail size={16} aria-hidden="true" class="direct-icon" />
      <div>
        <span class="direct-label">{dict.appeal.contactDirect}</span>
        <a href={`mailto:${trimmedContactEmail}`} class="direct-link">{trimmedContactEmail}</a>
      </div>
    </aside>
  {/if}
</div>

<style>
  .appeal-layout {
    display: flex;
    flex-direction: column;
    gap: 1.5rem;
    max-width: 40rem;
  }

  .appeal-form {
    display: flex;
    flex-direction: column;
    gap: 1.15rem;
    padding: 1.5rem;
    border: 1px solid var(--border-color);
    border-radius: 0.9rem;
    background: var(--surface-bg);
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }

  .label-row {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 0.75rem;
  }

  label {
    font-size: 0.8rem;
    font-weight: 600;
    color: var(--text-title);
  }

  .char-count {
    font-size: 0.72rem;
    color: var(--text-subtle);
  }

  input,
  select,
  textarea {
    width: 100%;
    min-block-size: max(var(--target-size, 24px), 40px);
    padding: 0.55rem 0.75rem;
    border: 1px solid var(--control-border);
    border-radius: 0.5rem;
    background: var(--canvas-bg);
    color: var(--text-main);
    font-family: var(--font-ui);
    font-size: 0.85rem;
  }

  textarea {
    resize: vertical;
    min-height: 8.5rem;
    line-height: 1.5;
  }

  input:focus-visible,
  select:focus-visible,
  textarea:focus-visible,
  .submit-btn:focus-visible,
  .direct-link:focus-visible {
    outline: 2px solid var(--accent-color);
    outline-offset: 2px;
  }

  .field-hint {
    margin: 0;
    font-size: 0.74rem;
    color: var(--text-subtle);
  }

  .turnstile-wrap {
    min-height: 2rem;
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }

  .turnstile-msg {
    margin: 0;
    padding: 0.6rem 0.8rem;
    border: 1px dashed var(--border-color);
    border-radius: 0.5rem;
    font-size: 0.78rem;
    color: var(--text-muted);
  }

  .turnstile-err {
    border-color: var(--grade-f);
    color: var(--grade-f);
  }

  .form-feedback {
    margin: 0;
    padding: 0.7rem 0.9rem;
    border-radius: 0.5rem;
    font-size: 0.82rem;
    border: 1px solid var(--border-color);
  }

  .feedback-ok {
    border-color: var(--grade-a);
    color: var(--grade-a);
    background: var(--surface-subtle);
  }

  .feedback-err {
    border-color: var(--grade-f);
    color: var(--grade-f);
    background: var(--surface-subtle);
  }

  .form-actions {
    display: flex;
    justify-content: flex-end;
  }

  .submit-btn {
    min-block-size: max(var(--target-size, 24px), 42px);
    padding: 0.55rem 1.35rem;
    border: 1px solid var(--accent-color);
    border-radius: 0.5rem;
    background: var(--accent-color);
    color: var(--canvas-bg);
    font-family: var(--font-ui);
    font-size: 0.84rem;
    font-weight: 600;
    cursor: pointer;
    transition: opacity 0.15s ease;
  }

  .submit-btn:hover:not(:disabled) {
    opacity: 0.9;
  }

  .submit-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .direct-box {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.9rem 1.15rem;
    border: 1px solid var(--border-color);
    border-radius: 0.75rem;
    background: var(--surface-bg);
  }

  .direct-box :global(.direct-icon) {
    color: var(--accent-color);
    flex-shrink: 0;
  }

  .direct-box > div {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    min-width: 0;
  }

  .direct-label {
    font-size: 0.72rem;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--text-subtle);
  }

  .direct-link {
    font-size: 0.86rem;
    color: var(--accent-color);
    text-decoration: underline;
    text-underline-offset: 3px;
    overflow-wrap: anywhere;
  }
</style>
