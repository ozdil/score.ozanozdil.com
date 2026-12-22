<script lang="ts">
  import Eye from '@lucide/svelte/icons/eye';
  import EyeOff from '@lucide/svelte/icons/eye-off';
  import X from '@lucide/svelte/icons/x';
  import { t, type Locale } from '../../i18n/index.ts';
  import { safeMediaUrl } from '../../lib/format.ts';
  import type { AnnotationKind, ScanAnnotation, ViewportKind } from '../../lib/types.ts';

  interface Props {
    screenshotKey: string | null;
    annotations: ScanAnnotation[];
    viewport: ViewportKind;
    locale: Locale;
    domain: string;
  }

  let { screenshotKey, annotations, viewport, locale, domain }: Props = $props();
  let dict = $derived(t(locale));

  let showOverlay = $state(true);
  let selectedIndex = $state<number | null>(null);
  let imageFailed = $state(false);
  let imgEl = $state<HTMLImageElement | null>(null);

  let dims = $derived(
    viewport === 'mobile' ? { width: 390, height: 844 } : { width: 1440, height: 900 },
  );
  let mediaUrl = $derived(safeMediaUrl(screenshotKey));

  // Filter strictly finite, positive boxes and clamp percentage coordinates to [0, 100].
  let safeBoxes = $derived.by(() => {
    const vw = dims.width;
    const vh = dims.height;
    return annotations
      .filter(
        (a) =>
          a &&
          typeof a === 'object' &&
          Number.isFinite(a.x) &&
          Number.isFinite(a.y) &&
          Number.isFinite(a.w) &&
          Number.isFinite(a.h) &&
          a.w > 0 &&
          a.h > 0,
      )
      .map((a, idx) => {
        const leftRaw = (a.x / vw) * 100;
        const topRaw = (a.y / vh) * 100;
        const rightRaw = ((a.x + a.w) / vw) * 100;
        const bottomRaw = ((a.y + a.h) / vh) * 100;
        const left = Math.min(100, Math.max(0, leftRaw));
        const top = Math.min(100, Math.max(0, topRaw));
        const right = Math.min(100, Math.max(left, rightRaw));
        const bottom = Math.min(100, Math.max(top, bottomRaw));
        return {
          idx,
          kind: a.kind,
          labelKey: typeof a.label_key === 'string' ? a.label_key : '',
          detail: typeof a.detail === 'string' ? a.detail : '',
          x: Math.round(a.x),
          y: Math.round(a.y),
          w: Math.round(a.w),
          h: Math.round(a.h),
          leftPct: left,
          topPct: top,
          bottomPct: bottom,
          widthPct: right - left,
          heightPct: bottom - top,
          label: kindLabel(a.kind),
        };
      })
      .filter((b) => b.widthPct > 0.2 && b.heightPct > 0.2);
  });

  let selectedBox = $derived(
    selectedIndex !== null ? safeBoxes.find((b) => b.idx === selectedIndex) ?? null : null,
  );

  function kindLabel(kind: AnnotationKind): string {
    const map = dict.report.annotations as Record<string, string>;
    return Object.prototype.hasOwnProperty.call(map, kind) ? map[kind]! : String(kind);
  }

  function resetSelectionOnContextChange() {
    selectedIndex = null;
    imageFailed = false;
  }

  // Track media/viewport switches without relying on inline event handler attributes.
  $effect(() => {
    void mediaUrl;
    void viewport;
    resetSelectionOnContextChange();
  });

  $effect(() => {
    const el = imgEl;
    if (!el || !mediaUrl) return;
    const onLoad = () => {
      imageFailed = false;
    };
    const onError = () => {
      imageFailed = true;
    };
    el.addEventListener('load', onLoad);
    el.addEventListener('error', onError);
    if (el.complete && el.naturalWidth === 0) {
      imageFailed = true;
    }
    return () => {
      el.removeEventListener('load', onLoad);
      el.removeEventListener('error', onError);
    };
  });

  function selectBox(idx: number) {
    selectedIndex = selectedIndex === idx ? null : idx;
  }
</script>

<div class="shot-shell">
  <div class="shot-toolbar">
    <span class="shot-meta tabular-nums">
      {dims.width}×{dims.height}
      {#if safeBoxes.length > 0}
        <span aria-hidden="true">·</span>
        <span>{safeBoxes.length} {dict.report.annotationCount}</span>
      {/if}
    </span>

    {#if safeBoxes.length > 0}
      <button
        type="button"
        class="shot-toggle"
        aria-pressed={showOverlay}
        onclick={() => {
          showOverlay = !showOverlay;
          if (!showOverlay) selectedIndex = null;
        }}
      >
        {#if showOverlay}
          <Eye size={14} aria-hidden="true" />
        {:else}
          <EyeOff size={14} aria-hidden="true" />
        {/if}
        <span>{dict.report.screenshotToggleOverlay}</span>
      </button>
    {/if}
  </div>

  <div
    class={['shot-frame', viewport === 'mobile' && 'shot-frame-mobile']}
    style={`aspect-ratio: ${dims.width} / ${dims.height};`}
  >
    {#if mediaUrl && !imageFailed}
      <img
        bind:this={imgEl}
        src={mediaUrl}
        alt={`${dict.report.screenshotAlt}: ${domain} (${dims.width}×${dims.height})`}
        width={dims.width}
        height={dims.height}
        loading="eager"
        decoding="async"
        class="shot-img"
      />

      {#if showOverlay && safeBoxes.length > 0}
        <div class="shot-overlay" role="group" aria-label={dict.report.screenshotToggleOverlay}>
          {#each safeBoxes as box (box.idx)}
            <button
              type="button"
              class={['shot-box', selectedIndex === box.idx && 'shot-box-selected']}
              style={`left: ${box.leftPct}%; top: ${box.topPct}%; width: ${box.widthPct}%; height: ${box.heightPct}%;`}
              aria-label={`${box.label} (${box.w}×${box.h}px)`}
              aria-pressed={selectedIndex === box.idx}
              onclick={() => selectBox(box.idx)}
              onfocus={() => (selectedIndex = box.idx)}
            >
              <span class="shot-box-tag">{box.label}</span>
            </button>
          {/each}
        </div>
      {/if}
    {:else}
      <div class="shot-empty">
        <p>{imageFailed ? dict.report.screenshotLoadError : dict.report.screenshotEmpty}</p>
      </div>
    {/if}
  </div>

  {#if safeBoxes.length > 0}
    <div class="shot-chips" role="group" aria-label={dict.report.screenshotToggleOverlay}>
      {#each safeBoxes as box (box.idx)}
        <button
          type="button"
          class="shot-chip"
          aria-pressed={selectedIndex === box.idx}
          onclick={() => {
            if (!showOverlay) showOverlay = true;
            selectBox(box.idx);
          }}
        >
          <span class="shot-chip-dot" aria-hidden="true"></span>
          <span>{box.label}</span>
          <span class="shot-chip-size tabular-nums">{box.w}×{box.h}</span>
        </button>
      {/each}
    </div>
  {:else if mediaUrl && !imageFailed}
    <p class="shot-note">{dict.report.annotationNone}</p>
  {/if}

  {#if selectedBox}
    <div class="shot-detail" role="status" aria-live="polite">
      <div class="shot-detail-main">
        <span class="shot-detail-kind">{kindLabel(selectedBox.kind)}</span>
        <span class="shot-detail-geom tabular-nums">
          {dict.report.annotationPosition}: ({selectedBox.x}, {selectedBox.y}) · {dict.report.annotationSize}: {selectedBox.w}×{selectedBox.h}px
        </span>
        {#if selectedBox.detail}
          <span class="shot-detail-text">{selectedBox.detail}</span>
        {/if}
      </div>
      <button
        type="button"
        class="shot-detail-close"
        aria-label={dict.report.annotationClose}
        onclick={() => (selectedIndex = null)}
      >
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  {/if}

  <p class="shot-note">{dict.report.evidenceNote}</p>
</div>

<style>
  .shot-shell {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .shot-toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem 1rem;
  }

  .shot-meta {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    font-size: 0.78rem;
    color: var(--text-subtle);
  }

  .shot-toggle {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    min-block-size: max(var(--target-size, 24px), 32px);
    padding: 0.25rem 0.7rem;
    border: 1px solid var(--control-border);
    border-radius: 0.5rem;
    background: var(--surface-bg);
    color: var(--text-main);
    font-family: var(--font-ui);
    font-size: 0.78rem;
    cursor: pointer;
    transition: border-color 0.15s ease, color 0.15s ease, background-color 0.15s ease;
  }

  .shot-toggle:hover {
    border-color: var(--border-hover);
    color: var(--text-title);
  }

  .shot-toggle[aria-pressed='true'] {
    border-color: var(--accent-color);
    background: var(--accent-subtle);
    color: var(--text-title);
  }

  .shot-toggle:focus-visible,
  .shot-box:focus-visible,
  .shot-chip:focus-visible,
  .shot-detail-close:focus-visible {
    outline: 2px solid var(--accent-color);
    outline-offset: 2px;
  }

  .shot-frame {
    position: relative;
    width: 100%;
    max-width: 100%;
    overflow: hidden;
    border: 1px solid var(--border-color);
    border-radius: 0.75rem;
    background: var(--surface-subtle);
  }

  .shot-frame-mobile {
    max-width: 24rem;
    margin-inline: auto;
  }

  .shot-img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
    object-position: top center;
  }

  .shot-overlay {
    position: absolute;
    inset: 0;
  }

  .shot-box {
    --shot-red: light-dark(#c92a2a, #ff6b6b);
    position: absolute;
    padding: 0;
    margin: 0;
    border: 2px solid var(--shot-red);
    background: light-dark(rgba(201, 42, 42, 0.14), rgba(255, 107, 107, 0.16));
    cursor: pointer;
    transition: background-color 0.12s ease, border-width 0.12s ease;
    text-align: left;
    overflow: hidden;
  }

  .shot-box:hover,
  .shot-box-selected {
    background: light-dark(rgba(201, 42, 42, 0.28), rgba(255, 107, 107, 0.3));
    z-index: 3;
  }

  .shot-box-tag {
    position: absolute;
    top: 0;
    left: 0;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    padding: 0.08rem 0.3rem;
    background: light-dark(#9c2b35, #c92a2a);
    color: #ffffff;
    font-family: var(--font-ui);
    font-size: 0.65rem;
    font-weight: 600;
    line-height: 1.3;
    pointer-events: none;
  }

  .shot-empty {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    height: 100%;
    padding: 1.5rem;
    text-align: center;
    color: var(--text-muted);
    font-size: 0.85rem;
  }

  .shot-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 0.4rem;
  }

  .shot-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    min-block-size: max(var(--target-size, 24px), 28px);
    padding: 0.18rem 0.55rem;
    border: 1px solid var(--border-color);
    border-radius: 999px;
    background: var(--surface-bg);
    color: var(--text-muted);
    font-family: var(--font-ui);
    font-size: 0.72rem;
    cursor: pointer;
  }

  .shot-chip:hover,
  .shot-chip[aria-pressed='true'] {
    border-color: var(--grade-f);
    color: var(--text-title);
  }

  .shot-chip-dot {
    width: 0.5rem;
    height: 0.5rem;
    border-radius: 999px;
    background: light-dark(#c92a2a, #ff6b6b);
    flex-shrink: 0;
  }

  .shot-chip-size {
    color: var(--text-subtle);
  }

  .shot-detail {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.7rem 0.85rem;
    border: 1px solid var(--border-color);
    border-left: 3px solid light-dark(#c92a2a, #ff6b6b);
    border-radius: 0.5rem;
    background: var(--surface-bg);
    font-size: 0.8rem;
  }

  .shot-detail-main {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 0.25rem 0.75rem;
    min-width: 0;
  }

  .shot-detail-kind {
    font-weight: 600;
    color: var(--text-title);
  }

  .shot-detail-geom {
    font-size: 0.75rem;
    color: var(--text-subtle);
  }

  .shot-detail-text {
    flex-basis: 100%;
    color: var(--text-main);
    overflow-wrap: anywhere;
  }

  .shot-detail-close {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: max(var(--target-size, 24px), 28px);
    min-height: max(var(--target-size, 24px), 28px);
    border: 1px solid transparent;
    border-radius: 0.375rem;
    background: transparent;
    color: var(--text-subtle);
    cursor: pointer;
    flex-shrink: 0;
  }

  .shot-detail-close:hover {
    color: var(--text-title);
    border-color: var(--border-color);
  }

  .shot-note {
    margin: 0;
    font-size: 0.75rem;
    color: var(--text-subtle);
  }
</style>
