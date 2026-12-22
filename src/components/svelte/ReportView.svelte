<script lang="ts">
  import Clock from '@lucide/svelte/icons/clock';
  import Lock from '@lucide/svelte/icons/lock';
  import Globe from '@lucide/svelte/icons/globe';
  import Monitor from '@lucide/svelte/icons/monitor';
  import Smartphone from '@lucide/svelte/icons/smartphone';
  import ExternalLink from '@lucide/svelte/icons/external-link';
  import AnnotatedShot from './AnnotatedShot.svelte';
  import Sparkline from './Sparkline.svelte';
  import BadgeEmbed from './BadgeEmbed.svelte';
  import { getPenaltyLabel, t, type Locale } from '../../i18n/index.ts';
  import {
    appealPath,
    formatDelta,
    formatPenaltyMeasured,
    formatScore,
    formatUtcDateTime,
    gradeCssVar,
    safeHttpHref,
  } from '../../lib/format.ts';
  import { SCORING_VERSION, WEIGHTS, computeGrade, scoreMetrics } from '../../scoring/rubric.ts';
  import type {
    PageKind,
    PenaltyItem,
    RawPageMetrics,
    ScanAnnotation,
    ScanRow,
    ScoreCategory,
    ScoreHistoryRow,
    SiteRow,
    ViewportKind,
  } from '../../lib/types.ts';

  interface Props {
    site: SiteRow;
    scans: ScanRow[];
    history: ScoreHistoryRow[];
    locale: Locale;
    siteOrigin: string;
  }

  let { site, scans, history, locale, siteOrigin }: Props = $props();
  let dict = $derived(t(locale));

  const CATEGORIES: readonly ScoreCategory[] = ['ads', 'security', 'perf', 'layout'];

  let homeScans = $derived(scans.filter((s) => s.page_kind === 'home'));
  let sampleScans = $derived(scans.filter((s) => s.page_kind === 'sample'));
  let hasSampleTab = $derived(sampleScans.length > 0);

  let selectedPage = $state<PageKind>('home');
  let selectedViewport = $state<ViewportKind>('desktop');

  // Ensure initial/fallback selections always point to an existing valid scan row.
  let effectivePage = $derived<PageKind>(
    selectedPage === 'sample' && hasSampleTab ? 'sample' : 'home',
  );
  let pageScans = $derived(effectivePage === 'sample' ? sampleScans : homeScans);
  let hasDesktop = $derived(pageScans.some((s) => s.viewport === 'desktop'));
  let hasMobile = $derived(pageScans.some((s) => s.viewport === 'mobile'));
  let effectiveViewport = $derived.by<ViewportKind>(() => {
    if (selectedViewport === 'mobile' && hasMobile) return 'mobile';
    if (selectedViewport === 'desktop' && hasDesktop) return 'desktop';
    return hasDesktop ? 'desktop' : 'mobile';
  });

  let activeScan = $derived(
    pageScans.find((s) => s.viewport === effectiveViewport) ?? pageScans[0] ?? scans[0] ?? null,
  );

  function parseMetrics(raw: string | null | undefined): RawPageMetrics | null {
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      const obj = parsed as Record<string, unknown>;
      if (obj.viewport !== 'desktop' && obj.viewport !== 'mobile') return null;
      if (!obj.cookieBanner || typeof obj.cookieBanner !== 'object') return null;
      if (!obj.headers || typeof obj.headers !== 'object') return null;
      if (typeof obj.adCoverageRatio !== 'number') return null;
      return parsed as RawPageMetrics;
    } catch {
      return null;
    }
  }

  function parseAnnotations(raw: string | null | undefined): ScanAnnotation[] {
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (item): item is ScanAnnotation =>
          item !== null &&
          typeof item === 'object' &&
          !Array.isArray(item) &&
          typeof (item as ScanAnnotation).x === 'number' &&
          typeof (item as ScanAnnotation).y === 'number' &&
          typeof (item as ScanAnnotation).w === 'number' &&
          typeof (item as ScanAnnotation).h === 'number',
      );
    } catch {
      return [];
    }
  }

  let parsedMetrics = $derived(parseMetrics(activeScan?.metrics_json));
  let computedBreakdown = $derived(
    parsedMetrics && activeScan?.scoring_version === SCORING_VERSION
      ? scoreMetrics(parsedMetrics)
      : null,
  );
  let annotations = $derived(parseAnnotations(activeScan?.annotations_json));

  let overallScore = $derived(site.overall_score ?? activeScan?.total_score ?? null);
  let overallGrade = $derived(
    site.grade ?? (overallScore !== null ? computeGrade(overallScore) : null),
  );
  let gColor = $derived(gradeCssVar(overallGrade));
  let delta = $derived(formatDelta(site.score_delta));

  let hasVersionChangeInHistory = $derived.by(() => {
    if (history.length < 2) return false;
    const prev = history[history.length - 2]!;
    const curr = history[history.length - 1]!;
    return prev.scoring_version !== curr.scoring_version;
  });

  // Ring geometry (r = 52 -> circumference = 2πr ≈ 326.726)
  const RING_R = 52;
  const RING_C = 2 * Math.PI * RING_R;
  let ringOffset = $derived(
    overallScore !== null && Number.isFinite(overallScore)
      ? RING_C * (1 - Math.min(100, Math.max(0, overallScore)) / 100)
      : RING_C,
  );

  function categoryScore(cat: ScoreCategory): number | null {
    if (computedBreakdown) return computedBreakdown.categories[cat];
    if (activeScan) {
      if (cat === 'ads') return activeScan.score_ads;
      if (cat === 'security') return activeScan.score_security;
      if (cat === 'perf') return activeScan.score_perf;
      return activeScan.score_layout;
    }
    if (cat === 'ads') return site.score_ads;
    if (cat === 'security') return site.score_security;
    if (cat === 'perf') return site.score_perf;
    return site.score_layout;
  }

  function categoryPenalties(cat: ScoreCategory): PenaltyItem[] {
    if (!computedBreakdown) return [];
    return computedBreakdown.penalties.filter((p) => p.category === cat);
  }

  function weightPct(cat: ScoreCategory): string {
    const pct = Math.round(WEIGHTS[cat] * 100);
    return locale === 'tr' ? `%${pct}` : `${pct}%`;
  }

  function scoreBarColor(val: number | null): string {
    if (val === null || !Number.isFinite(val)) return 'var(--grade-na)';
    return gradeCssVar(computeGrade(val));
  }

  let categoryCards = $derived(
    CATEGORIES.map((cat) => {
      const score = categoryScore(cat);
      return {
        cat,
        score,
        color: scoreBarColor(score),
        items: categoryPenalties(cat),
        pctWidth: score !== null ? Math.min(100, Math.max(0, score)) : 0,
      };
    }),
  );

  let targetHref = $derived(safeHttpHref(activeScan?.target_url));
  let finalHref = $derived(safeHttpHref(activeScan?.final_url));
  let homeHref = $derived(safeHttpHref(site.homepage_url));
  let appealHref = $derived(`${appealPath(locale)}?domain=${encodeURIComponent(site.domain)}`);
  let categoryLabel = $derived(
    (dict.categories as Record<string, string>)[site.category] ?? site.category,
  );
  let countryLabel = $derived(
    (dict.countries as Record<string, string>)[site.country.toUpperCase()] ?? site.country,
  );
</script>

<div class="report-shell">
  <a href="/" class="geri-baglanti report-back">← {dict.report.backToLeaderboard}</a>

  {#if site.status === 'stale'}
    <div class="stale-banner" role="status">
      <Clock size={18} aria-hidden="true" class="stale-icon" />
      <div class="stale-copy">
        <p class="stale-title">{dict.report.staleBannerTitle}</p>
        <p class="stale-body">
          {dict.report.staleBannerBody}
          {#if site.last_scanned_at}
            <span class="stale-dates tabular-nums">
              {dict.report.lastAttemptAt}: {formatUtcDateTime(site.last_scanned_at)}
              {#if activeScan?.scanned_at}
                · {dict.report.validCaptureAt}: {formatUtcDateTime(activeScan.scanned_at)}
              {/if}
            </span>
          {/if}
        </p>
      </div>
    </div>
  {/if}

  <header class="report-hero">
    <div class="report-identity">
      <p class="ust-satir">
        {categoryLabel} · {countryLabel}
        {#if site.scoring_version}
          · v{site.scoring_version}
        {/if}
      </p>
      <h1 class="sayfa-basligi report-title">{site.display_name}</h1>
      <div class="report-domain-row">
        {#if homeHref}
          <a href={homeHref} target="_blank" rel="noopener noreferrer" class="report-domain">
            <span>{site.domain}</span>
            <ExternalLink size={13} aria-hidden="true" />
          </a>
        {:else}
          <span class="report-domain">{site.domain}</span>
        {/if}

        {#if site.status === 'stale'}
          <span class="flag-badge flag-stale">{dict.leaderboard.badges.stale}</span>
        {/if}
        {#if site.has_paywall === 1 || computedBreakdown?.hasPaywall}
          <span class="flag-badge flag-paywall" title={dict.leaderboard.paywallTooltip}>
            <Lock size={12} aria-hidden="true" />
            <span>{dict.leaderboard.badges.paywall}</span>
          </span>
        {/if}
        {#if site.has_sample_page === 1}
          <span class="flag-badge">{dict.leaderboard.badges.hasSamplePage}</span>
        {/if}
      </div>

      <dl class="report-meta-strip">
        <div>
          <dt>{dict.report.scannedAt}</dt>
          <dd class="tabular-nums">{formatUtcDateTime(activeScan?.scanned_at ?? site.last_scanned_at)}</dd>
        </div>
        <div>
          <dt>{dict.report.scanRegion}</dt>
          <dd>
            <Globe size={12} aria-hidden="true" class="inline-icon" />
            <span>{activeScan?.scan_region ?? site.scan_region ?? '—'}</span>
          </dd>
        </div>
        <div>
          <dt>{dict.report.scoringVersion}</dt>
          <dd class="tabular-nums">
            {#if activeScan?.scoring_version ?? site.scoring_version}
              v{activeScan?.scoring_version ?? site.scoring_version}
            {:else}
              —
            {/if}
          </dd>
        </div>
      </dl>
    </div>

    <div class="score-card" style={`--active-grade-color: ${gColor};`}>
      <div class="score-ring-wrap">
        <svg viewBox="0 0 120 120" class="score-ring" aria-hidden="true">
          <circle cx="60" cy="60" r={RING_R} class="score-ring-track" />
          <circle
            cx="60"
            cy="60"
            r={RING_R}
            class="score-ring-fill"
            stroke-dasharray={RING_C}
            stroke-dashoffset={ringOffset}
          />
        </svg>
        <div class="score-ring-center">
          <span class="score-value tabular-nums">{formatScore(overallScore)}</span>
          <span class="score-grade">{overallGrade ?? '—'}</span>
        </div>
      </div>

      <div class="score-card-meta">
        <span class="score-card-label">{dict.report.overallScore}</span>
        {#if site.score_delta !== null && site.score_delta !== undefined}
          <span
            class={[
              'delta-chip tabular-nums',
              delta.direction === 'up' && 'delta-up',
              delta.direction === 'down' && 'delta-down',
            ]}
            title={dict.report.deltaSameVersion}
          >{delta.text}</span>
        {:else if hasVersionChangeInHistory}
          <span class="delta-note">{dict.report.deltaVersionReset}</span>
        {/if}
      </div>
    </div>
  </header>

  <section class="report-controls" aria-label={dict.report.viewReport}>
    {#if hasSampleTab}
      <div class="seg-group" role="tablist" aria-label={dict.report.pages.home}>
        <button
          type="button"
          role="tab"
          aria-selected={effectivePage === 'home'}
          class="seg-btn"
          onclick={() => (selectedPage = 'home')}
        >{dict.report.pages.home}</button>
        <button
          type="button"
          role="tab"
          aria-selected={effectivePage === 'sample'}
          class="seg-btn"
          onclick={() => (selectedPage = 'sample')}
        >{dict.report.pages.sample}</button>
      </div>
    {/if}

    <div class="seg-group" role="group" aria-label={dict.report.viewports.desktop}>
      <button
        type="button"
        aria-pressed={effectiveViewport === 'desktop'}
        disabled={!hasDesktop}
        class="seg-btn"
        onclick={() => (selectedViewport = 'desktop')}
      >
        <Monitor size={14} aria-hidden="true" />
        <span>{dict.report.viewports.desktop}</span>
      </button>
      <button
        type="button"
        aria-pressed={effectiveViewport === 'mobile'}
        disabled={!hasMobile}
        class="seg-btn"
        onclick={() => (selectedViewport = 'mobile')}
      >
        <Smartphone size={14} aria-hidden="true" />
        <span>{dict.report.viewports.mobile}</span>
      </button>
    </div>
  </section>

  <section class="report-section" aria-labelledby="categories-heading">
    <div class="bolum-bas">
      <div>
        <h2 id="categories-heading">{dict.report.penaltiesTitle}</h2>
        <p>{dict.report.penaltiesFormula}</p>
      </div>
      {#if activeScan && activeScan.total_score !== null}
        <span class="capture-score tabular-nums">
          {formatScore(activeScan.total_score)} · {computeGrade(activeScan.total_score)}
        </span>
      {/if}
    </div>

    <div class="cat-grid">
      {#each categoryCards as card (card.cat)}
        <article class="cat-card" style={`--cat-color: ${card.color};`}>
          <div class="cat-top">
            <div>
              <h3 class="cat-name">{dict.report.scoreCategories[card.cat]}</h3>
              <span class="cat-weight">{weightPct(card.cat)}</span>
            </div>
            <span class="cat-score tabular-nums">{formatScore(card.score)}</span>
          </div>

          <div class="cat-bar-track" aria-hidden="true">
            <div class="cat-bar-fill" style={`width: ${card.pctWidth}%;`}></div>
          </div>

          {#if computedBreakdown}
            <details class="cat-details" open={card.items.length > 0 && card.items.length <= 4}>
              <summary>
                <span>{dict.report.penaltiesTitle}</span>
                <span class="tabular-nums">({card.items.length})</span>
              </summary>
              {#if card.items.length === 0}
                <p class="cat-empty">{dict.report.penaltiesEmpty}</p>
              {:else}
                <div class="penalty-table-wrap">
                  <table class="penalty-table">
                    <thead>
                      <tr>
                        <th>{dict.report.penaltyColRule}</th>
                        <th>{dict.report.penaltyColMeasured}</th>
                        <th>{dict.report.penaltyColDeduction}</th>
                        <th>{dict.report.penaltyColCap}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {#each card.items as item (`${item.category}-${item.code}`)}
                        <tr>
                          <td>{getPenaltyLabel(dict, item.labelKey)}</td>
                          <td class="tabular-nums">
                            {formatPenaltyMeasured(
                              item.measured,
                              item.unit,
                              dict.report.metaInfo.yes,
                              dict.report.metaInfo.no,
                              item.code,
                            )}
                          </td>
                          <td class="tabular-nums penalty-pts">−{formatScore(item.pointsDeducted)}</td>
                          <td class="tabular-nums penalty-cap">/{item.cap}</td>
                        </tr>
                      {/each}
                    </tbody>
                  </table>
                </div>
              {/if}
            </details>
          {:else}
            <p class="cat-empty">{dict.report.penaltyFallbackNote}</p>
          {/if}
        </article>
      {/each}
    </div>
  </section>

  {#if activeScan}
    <section class="report-section" aria-labelledby="capture-heading">
      <div class="bolum-bas">
        <div>
          <h2 id="capture-heading">
            {effectivePage === 'sample' ? dict.report.pages.sample : dict.report.pages.home}
            — {effectiveViewport === 'mobile' ? dict.report.viewports.mobile : dict.report.viewports.desktop}
          </h2>
        </div>
      </div>

      <AnnotatedShot
        screenshotKey={activeScan.screenshot_key}
        annotations={annotations}
        viewport={effectiveViewport}
        locale={locale}
        domain={site.domain}
      />

      <dl class="capture-meta">
        <div>
          <dt>{dict.report.metaInfo.targetUrl}</dt>
          <dd class="wrap-url">
            {#if targetHref}
              <a href={targetHref} target="_blank" rel="noopener noreferrer">{activeScan.target_url}</a>
            {:else}
              {activeScan.target_url}
            {/if}
          </dd>
        </div>
        {#if activeScan.final_url}
          <div>
            <dt>{dict.report.metaInfo.finalUrl}</dt>
            <dd class="wrap-url">
              {#if finalHref}
                <a href={finalHref} target="_blank" rel="noopener noreferrer">{activeScan.final_url}</a>
              {:else}
                {activeScan.final_url}
              {/if}
            </dd>
          </div>
        {/if}
        <div>
          <dt>{dict.report.metaInfo.httpStatus}</dt>
          <dd class="tabular-nums">{activeScan.http_status ?? '—'}</dd>
        </div>
        <div>
          <dt>{dict.report.metaInfo.hasPaywall}</dt>
          <dd>{site.has_paywall === 1 || computedBreakdown?.hasPaywall ? dict.report.metaInfo.yes : dict.report.metaInfo.no}</dd>
        </div>
      </dl>
    </section>
  {/if}

  <section class="report-section" aria-labelledby="history-heading">
    <div class="bolum-bas">
      <div>
        <h2 id="history-heading">{dict.report.historyTitle}</h2>
      </div>
    </div>
    <Sparkline history={history} locale={locale} />
  </section>

  <section class="report-section" aria-label={dict.report.badgeTitle}>
    <BadgeEmbed domain={site.domain} siteOrigin={siteOrigin} locale={locale} />
  </section>

  <div class="report-footer-cta">
    <a href={appealHref} class="appeal-cta">{dict.report.appealLink} →</a>
  </div>
</div>

<style>
  .report-shell {
    display: flex;
    flex-direction: column;
    gap: 2.25rem;
    padding-block: var(--bosluk-sayfa-ust);
  }

  .report-back {
    font-size: 0.84rem;
    color: var(--text-subtle);
    text-decoration: none;
    align-self: flex-start;
  }

  .report-back:hover {
    color: var(--text-title);
  }

  .stale-banner {
    display: flex;
    align-items: flex-start;
    gap: 0.75rem;
    padding: 0.9rem 1.1rem;
    border: 1px solid var(--grade-c);
    border-radius: 0.75rem;
    background: var(--surface-bg);
    color: var(--text-main);
  }

  .stale-banner :global(.stale-icon) {
    color: var(--grade-c);
    flex-shrink: 0;
    margin-top: 0.15rem;
  }

  .stale-copy {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    min-width: 0;
  }

  .stale-title {
    margin: 0;
    font-weight: 600;
    font-size: 0.9rem;
    color: var(--text-title);
  }

  .stale-body {
    margin: 0;
    font-size: 0.82rem;
    color: var(--text-muted);
  }

  .stale-dates {
    display: block;
    margin-top: 0.2rem;
    font-size: 0.76rem;
    color: var(--text-subtle);
  }

  .report-hero {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 1.5rem 2.5rem;
    align-items: center;
  }

  @media (max-width: 720px) {
    .report-hero {
      grid-template-columns: 1fr;
    }
  }

  .report-identity {
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
    min-width: 0;
  }

  .report-title {
    margin: 0;
    overflow-wrap: anywhere;
  }

  .report-domain-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem 0.75rem;
  }

  .report-domain {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    font-size: 0.9rem;
    color: var(--text-muted);
    text-decoration: underline;
    text-underline-offset: 3px;
    text-decoration-color: var(--border-hover);
    overflow-wrap: anywhere;
  }

  .report-domain:hover {
    color: var(--text-title);
  }

  .flag-badge {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    padding: 0.15rem 0.5rem;
    border: 1px solid var(--border-color);
    border-radius: 999px;
    background: var(--surface-subtle);
    color: var(--text-main);
    font-size: 0.72rem;
    font-weight: 500;
  }

  .flag-stale {
    border-color: var(--grade-c);
    color: var(--grade-c);
  }

  .flag-paywall {
    border-color: var(--grade-na);
  }

  .report-meta-strip {
    display: flex;
    flex-wrap: wrap;
    gap: 0.9rem 1.75rem;
    margin: 0.5rem 0 0;
    padding-top: 0.9rem;
    border-top: 1px solid var(--border-color);
  }

  .report-meta-strip dt {
    font-size: 0.7rem;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    color: var(--text-subtle);
  }

  .report-meta-strip dd {
    margin: 0.15rem 0 0;
    font-size: 0.82rem;
    color: var(--text-title);
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
  }

  .report-meta-strip :global(.inline-icon) {
    color: var(--text-subtle);
  }

  .score-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.75rem;
    padding: 1.25rem 1.5rem;
    border: 1px solid var(--border-color);
    border-radius: 1rem;
    background: var(--surface-bg);
    min-width: 11.5rem;
  }

  .score-ring-wrap {
    position: relative;
    width: 7.5rem;
    height: 7.5rem;
  }

  .score-ring {
    width: 100%;
    height: 100%;
    transform: rotate(-90deg);
  }

  .score-ring-track {
    fill: none;
    stroke: var(--border-color);
    stroke-width: 8;
  }

  .score-ring-fill {
    fill: none;
    stroke: var(--active-grade-color);
    stroke-width: 8;
    stroke-linecap: round;
    transition: stroke-dashoffset 0.35s ease;
  }

  .score-ring-center {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.1rem;
  }

  .score-value {
    font-size: 1.65rem;
    font-weight: 700;
    line-height: 1.1;
    color: var(--text-title);
  }

  .score-grade {
    font-size: 0.9rem;
    font-weight: 700;
    color: var(--active-grade-color);
  }

  .score-card-meta {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.25rem;
    text-align: center;
  }

  .score-card-label {
    font-size: 0.72rem;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--text-subtle);
  }

  .delta-chip {
    font-size: 0.8rem;
    font-weight: 600;
    color: var(--text-muted);
  }

  .delta-up {
    color: var(--grade-a);
  }

  .delta-down {
    color: var(--grade-f);
  }

  .delta-note {
    font-size: 0.72rem;
    color: var(--text-subtle);
    max-width: 14rem;
  }

  .report-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
  }

  .seg-group {
    display: inline-flex;
    flex-wrap: wrap;
    border: 1px solid var(--control-border);
    border-radius: 0.6rem;
    overflow: hidden;
    background: var(--surface-bg);
  }

  .seg-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    min-block-size: max(var(--target-size, 24px), 36px);
    padding: 0.35rem 0.85rem;
    border: 0;
    background: transparent;
    color: var(--text-muted);
    font-family: var(--font-ui);
    font-size: 0.8rem;
    cursor: pointer;
  }

  .seg-btn + .seg-btn {
    border-left: 1px solid var(--control-border);
  }

  .seg-btn[aria-selected='true'],
  .seg-btn[aria-pressed='true'] {
    background: var(--accent-subtle);
    color: var(--text-title);
    font-weight: 600;
  }

  .seg-btn:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  .seg-btn:focus-visible,
  .report-back:focus-visible,
  .report-domain:focus-visible,
  .appeal-cta:focus-visible,
  .cat-details summary:focus-visible {
    outline: 2px solid var(--accent-color);
    outline-offset: 2px;
  }

  .report-section {
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }

  .capture-score {
    font-size: 0.9rem;
    font-weight: 600;
    color: var(--text-title);
    white-space: nowrap;
  }

  .cat-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 1rem;
  }

  @media (max-width: 820px) {
    .cat-grid {
      grid-template-columns: minmax(0, 1fr);
    }
  }

  .cat-card {
    display: flex;
    flex-direction: column;
    gap: 0.7rem;
    padding: 1rem 1.15rem;
    border: 1px solid var(--border-color);
    border-radius: 0.75rem;
    background: var(--surface-bg);
    min-width: 0;
  }

  .cat-top {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 0.75rem;
  }

  .cat-name {
    margin: 0;
    font-size: 0.95rem;
    font-weight: 600;
    color: var(--text-title);
  }

  .cat-weight {
    font-size: 0.72rem;
    color: var(--text-subtle);
  }

  .cat-score {
    font-size: 1.35rem;
    font-weight: 700;
    color: var(--cat-color);
    flex-shrink: 0;
  }

  .cat-bar-track {
    height: 6px;
    border-radius: 999px;
    background: var(--surface-subtle);
    overflow: hidden;
  }

  .cat-bar-fill {
    height: 100%;
    border-radius: 999px;
    background: var(--cat-color);
    transition: width 0.25s ease;
  }

  .cat-details summary {
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    min-block-size: var(--target-size, 24px);
    font-size: 0.78rem;
    color: var(--text-muted);
  }

  .cat-details summary:hover {
    color: var(--text-title);
  }

  .cat-empty {
    margin: 0.4rem 0 0;
    font-size: 0.78rem;
    color: var(--text-subtle);
  }

  .penalty-table-wrap {
    margin-top: 0.55rem;
    overflow-x: auto;
    border: 1px solid var(--border-color);
    border-radius: 0.5rem;
  }

  .penalty-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.76rem;
  }

  .penalty-table th,
  .penalty-table td {
    padding: 0.45rem 0.6rem;
    text-align: left;
    border-bottom: 1px solid var(--border-color);
    vertical-align: top;
  }

  .penalty-table th {
    background: var(--surface-subtle);
    color: var(--text-title);
    font-weight: 600;
    white-space: nowrap;
  }

  .penalty-table tbody tr:last-child td {
    border-bottom: none;
  }

  .penalty-pts {
    color: var(--grade-f);
    font-weight: 600;
    white-space: nowrap;
  }

  .penalty-cap {
    color: var(--text-subtle);
    white-space: nowrap;
  }

  .capture-meta {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr));
    gap: 0.75rem 1.25rem;
    margin: 0.5rem 0 0;
    padding: 0.9rem 1.1rem;
    border: 1px solid var(--border-color);
    border-radius: 0.75rem;
    background: var(--surface-bg);
    font-size: 0.78rem;
  }

  .capture-meta dt {
    font-size: 0.68rem;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--text-subtle);
  }

  .capture-meta dd {
    margin: 0.2rem 0 0;
    color: var(--text-main);
  }

  .wrap-url {
    overflow-wrap: anywhere;
  }

  .wrap-url a {
    color: var(--accent-color);
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  .report-footer-cta {
    padding-top: 0.5rem;
    border-top: 1px solid var(--border-color);
  }

  .appeal-cta {
    display: inline-flex;
    align-items: center;
    min-block-size: max(var(--target-size, 24px), 36px);
    font-size: 0.85rem;
    color: var(--accent-color);
    text-decoration: underline;
    text-underline-offset: 4px;
  }

  .appeal-cta:hover {
    color: var(--text-title);
  }
</style>
