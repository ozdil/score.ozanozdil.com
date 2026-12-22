<script lang="ts">
  import { onDestroy } from 'svelte';
  import Check from '@lucide/svelte/icons/check';
  import Copy from '@lucide/svelte/icons/copy';
  import { t, type Locale } from '../../i18n/index.ts';

  interface Props {
    domain: string;
    siteOrigin: string;
    locale: Locale;
  }

  let { domain, siteOrigin, locale }: Props = $props();
  let dict = $derived(t(locale));

  let format = $state<'markdown' | 'html'>('markdown');
  let copyState = $state<'idle' | 'copied' | 'failed'>('idle');
  let resetTimer: ReturnType<typeof setTimeout> | null = null;

  onDestroy(() => {
    if (resetTimer !== null) {
      clearTimeout(resetTimer);
      resetTimer = null;
    }
  });

  let cleanOrigin = $derived(siteOrigin.replace(/\/+$/, ''));
  let encodedDomain = $derived(encodeURIComponent(domain));
  let badgePath = $derived(`/badge/${encodedDomain}.svg`);
  let badgeUrl = $derived(`${cleanOrigin}${badgePath}`);
  let reportUrl = $derived(`${cleanOrigin}/s/${encodedDomain}`);

  function escapeAttr(val: string): string {
    return val
      .replaceAll('&', '&amp;')
      .replaceAll('"', '&quot;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;');
  }

  let snippet = $derived(
    format === 'markdown'
      ? `[![${domain} score](${badgeUrl})](${reportUrl})`
      : `<a href="${escapeAttr(reportUrl)}"><img src="${escapeAttr(badgeUrl)}" alt="${escapeAttr(`${domain} score`)}" /></a>`,
  );

  async function copySnippet() {
    if (resetTimer !== null) {
      clearTimeout(resetTimer);
      resetTimer = null;
    }
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(snippet);
      } else {
        const ta = document.createElement('textarea');
        ta.value = snippet;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        if (!ok) throw new Error('copy_failed');
      }
      copyState = 'copied';
    } catch {
      copyState = 'failed';
    }
    resetTimer = setTimeout(() => {
      copyState = 'idle';
      resetTimer = null;
    }, 2500);
  }
</script>

<div class="badge-embed">
  <div class="badge-head">
    <div>
      <h3 class="badge-title">{dict.report.badgeTitle}</h3>
      <p class="badge-desc">{dict.report.badgeDescription}</p>
    </div>
    <img src={badgePath} alt={`${domain} badge`} class="badge-preview" loading="lazy" decoding="async" />
  </div>

  <div class="badge-controls">
    <div class="badge-tabs" role="group" aria-label={dict.report.badgeTitle}>
      <button
        type="button"
        class="badge-tab"
        aria-pressed={format === 'markdown'}
        onclick={() => {
          format = 'markdown';
          copyState = 'idle';
        }}
      >{dict.report.badgeMarkdown}</button>
      <button
        type="button"
        class="badge-tab"
        aria-pressed={format === 'html'}
        onclick={() => {
          format = 'html';
          copyState = 'idle';
        }}
      >{dict.report.badgeHtml}</button>
    </div>

    <button type="button" class="badge-copy-btn" onclick={copySnippet}>
      {#if copyState === 'copied'}
        <Check size={14} aria-hidden="true" />
        <span>{dict.report.badgeCopied}</span>
      {:else}
        <Copy size={14} aria-hidden="true" />
        <span>{dict.report.badgeCopy}</span>
      {/if}
    </button>
  </div>

  <pre class="badge-code"><code>{snippet}</code></pre>

  {#if copyState === 'failed'}
    <p class="badge-err" role="status">{dict.report.badgeCopyFailed}</p>
  {/if}
</div>

<style>
  .badge-embed {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    padding: 1rem 1.15rem;
    border: 1px solid var(--border-color);
    border-radius: 0.75rem;
    background: var(--surface-bg);
  }

  .badge-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem 1rem;
  }

  .badge-title {
    margin: 0;
    font-size: 0.95rem;
    font-weight: 600;
    color: var(--text-title);
  }

  .badge-desc {
    margin: 0.2rem 0 0;
    font-size: 0.78rem;
    color: var(--text-muted);
  }

  .badge-preview {
    height: 22px;
    width: auto;
    max-width: 100%;
    flex-shrink: 0;
  }

  .badge-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }

  .badge-tabs {
    display: inline-flex;
    border: 1px solid var(--control-border);
    border-radius: 0.5rem;
    overflow: hidden;
  }

  .badge-tab {
    min-block-size: max(var(--target-size, 24px), 30px);
    padding: 0.25rem 0.7rem;
    border: 0;
    background: var(--canvas-bg);
    color: var(--text-muted);
    font-family: var(--font-ui);
    font-size: 0.76rem;
    cursor: pointer;
  }

  .badge-tab + .badge-tab {
    border-left: 1px solid var(--control-border);
  }

  .badge-tab[aria-pressed='true'] {
    background: var(--accent-subtle);
    color: var(--text-title);
    font-weight: 600;
  }

  .badge-copy-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    min-block-size: max(var(--target-size, 24px), 32px);
    padding: 0.25rem 0.75rem;
    border: 1px solid var(--control-border);
    border-radius: 0.5rem;
    background: var(--canvas-bg);
    color: var(--text-main);
    font-family: var(--font-ui);
    font-size: 0.76rem;
    cursor: pointer;
  }

  .badge-copy-btn:hover {
    border-color: var(--accent-color);
    color: var(--text-title);
  }

  .badge-tab:focus-visible,
  .badge-copy-btn:focus-visible {
    outline: 2px solid var(--accent-color);
    outline-offset: 2px;
  }

  .badge-code {
    margin: 0;
    padding: 0.7rem 0.85rem;
    border: 1px solid var(--border-color);
    border-radius: 0.5rem;
    background: var(--surface-subtle);
    color: var(--text-main);
    font-family: var(--font-code);
    font-size: 0.75rem;
    overflow-x: auto;
    white-space: pre-wrap;
    word-break: break-all;
  }

  .badge-err {
    margin: 0;
    font-size: 0.75rem;
    color: var(--grade-f);
  }
</style>
