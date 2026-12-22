/**
 * Scan orchestrator and hourly cron runner for `score.ozanozdil.com`.
 *
 * Coordinates opt-out checks, `robots.txt` / SSRF pre-probes, sequential
 * Browser Run captures (Desktop + Mobile Home, plus optional Sample page),
 * rubric scoring, grace-period transitions, atomic D1 persistence, OG PNG
 * upload, and post-commit R2 garbage collection.
 */

import {
  OptedOutDomainError,
  claimNextQueuedJobs,
  finishScanJob,
  getLastValidSampleScans,
  getSiteById,
  isOptedOut,
  listDueSitesForCron,
  listSiteScreenshotKeys,
  saveScanGroup,
  setMeta,
} from '../lib/db.ts';
import { nextSampleFailureState, nextSiteFailureState } from '../lib/grace.ts';
import type {
  D1LikeDatabase,
  Grade,
  PageKind,
  SaveScanItemInput,
  ScanOutcome,
  ScoreBreakdown,
  SiteRow,
  SiteStatus,
} from '../lib/types.ts';
import {
  SCORING_VERSION,
  aggregateSiteScore,
  aggregateViewportScores,
  computeGrade,
  computeScoreDelta,
  scoreMetrics,
} from '../scoring/rubric.ts';
import type { BrowserBindingLike } from './browser-run.ts';
import type {
  HttpSecurityProbe,
  RawPageProbe,
  ScannerEngine,
  ViewportKind,
} from './engine.ts';
import type { OgCardInput, OgCardStatus } from './og-card.ts';
import { SsrfBlockedError } from './ssrf.ts';

export interface R2LikeObject {
  body?: ReadableStream | null;
  etag?: string;
  size?: number;
  httpMetadata?: { contentType?: string };
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface R2LikeBucket {
  get?(key: string): Promise<R2LikeObject | null>;
  put(
    key: string,
    value: Uint8Array,
    options?: { httpMetadata?: { contentType?: string; cacheControl?: string } },
  ): Promise<unknown>;
  delete(keys: string | string[]): Promise<void>;
}

export interface OrchestratorDeps {
  db: D1LikeDatabase;
  media: R2LikeBucket;
  engine: ScannerEngine;
  now?: () => Date;
  scanGroupIdFactory?: () => string;
  nextScanIntervalMs?: number;
}

export interface SiteScanSummary {
  siteId: number;
  domain: string;
  scanGroupId: string | null;
  status: SiteStatus;
  skipped: boolean;
  skipReason?: 'opted_out' | 'removed' | 'ssrf_blocked';
  outcome: ScanOutcome;
  overallScore: number | null;
  grade: Grade | null;
  scoreDelta: number | null;
  hasSamplePage: boolean;
  hasPaywall: boolean;
  keepScore: boolean;
  uploadedKeys: string[];
  deletedKeys: string[];
  sampleAlert: boolean;
  errorReason?: string | null;
}

export interface CronEnv {
  DB: D1LikeDatabase;
  MEDIA: R2LikeBucket;
  BROWSER: BrowserBindingLike;
}

export interface CronDeps {
  engineFactory?: (env: CronEnv) => ScannerEngine | Promise<ScannerEngine>;
  now?: Date;
  scanGroupIdFactory?: () => string;
}

interface PageAggregate {
  total: number;
  ads: number;
  security: number;
  perf: number;
  layout: number;
}

interface PreparedScanEntry {
  item: SaveScanItemInput;
  screenshotBytes: Uint8Array | null;
  screenshotContentType: 'image/webp' | 'image/jpeg' | 'image/png' | null;
}

const DEFAULT_SCAN_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SITES_PER_CRON_TICK = 2;

function extForContentType(contentType: 'image/webp' | 'image/jpeg' | 'image/png' | null): string {
  switch (contentType) {
    case 'image/webp':
      return 'webp';
    case 'image/jpeg':
      return 'jpg';
    case 'image/png':
      return 'png';
    default:
      return 'webp';
  }
}

function buildScreenshotKey(
  domain: string,
  scanGroupId: string,
  pageKind: PageKind,
  viewport: ViewportKind,
  contentType: 'image/webp' | 'image/jpeg' | 'image/png' | null,
): string {
  return `scans/${domain}/${scanGroupId}/${pageKind}-${viewport}.${extForContentType(contentType)}`;
}

async function shortSha256Hex(bytes: Uint8Array, length = 12): Promise<string> {
  const copy = bytes.slice();
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  const view = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < view.length && hex.length < length; i += 1) {
    hex += view[i]!.toString(16).padStart(2, '0');
  }
  return hex.slice(0, length);
}

async function safeDeleteKeys(media: R2LikeBucket, keys: string[]): Promise<string[]> {
  if (keys.length === 0) {
    return [];
  }
  try {
    await media.delete(keys);
    return keys;
  } catch {
    const deleted: string[] = [];
    for (const key of keys) {
      try {
        await media.delete(key);
        deleted.push(key);
      } catch {
        // Best-effort cleanup; avoid masking scan outcome or leaving rollback incomplete.
      }
    }
    return deleted;
  }
}

function buildEmptyScanItem(
  pageKind: PageKind,
  viewport: ViewportKind,
  targetUrl: string,
  outcome: ScanOutcome,
  errorReason: string | null,
  scanRegion: string | null,
  scannedAt: string,
): PreparedScanEntry {
  return {
    item: {
      page_kind: pageKind,
      viewport,
      target_url: targetUrl,
      final_url: null,
      http_status: null,
      outcome,
      error_reason: errorReason,
      scoring_version: null,
      scan_region: scanRegion,
      total_score: null,
      score_ads: null,
      score_security: null,
      score_perf: null,
      score_layout: null,
      metrics_json: null,
      annotations_json: '[]',
      screenshot_key: null,
      scanned_at: scannedAt,
    },
    screenshotBytes: null,
    screenshotContentType: null,
  };
}

function toPreparedScanEntry(
  pageKind: PageKind,
  probe: RawPageProbe,
  breakdown: ScoreBreakdown | null,
  scannedAt: string,
): PreparedScanEntry {
  return {
    item: {
      page_kind: pageKind,
      viewport: probe.viewport,
      target_url: probe.targetUrl,
      final_url: probe.finalUrl,
      http_status: probe.httpStatus,
      outcome: probe.outcome,
      error_reason: probe.errorReason ?? probe.wafReason ?? null,
      scoring_version: breakdown ? breakdown.scoringVersion : null,
      scan_region: probe.scanRegion,
      total_score: breakdown ? breakdown.total : null,
      score_ads: breakdown ? breakdown.categories.ads : null,
      score_security: breakdown ? breakdown.categories.security : null,
      score_perf: breakdown ? breakdown.categories.perf : null,
      score_layout: breakdown ? breakdown.categories.layout : null,
      metrics_json: probe.metrics ? JSON.stringify(probe.metrics) : null,
      annotations_json: JSON.stringify(probe.annotations ?? []),
      screenshot_key: null,
      scanned_at: scannedAt,
    },
    screenshotBytes: breakdown ? probe.screenshotBytes : null,
    screenshotContentType: breakdown ? probe.screenshotContentType : null,
  };
}

function aggregatePair(desktop: ScoreBreakdown, mobile: ScoreBreakdown): PageAggregate {
  return {
    total: aggregateViewportScores(desktop.total, mobile.total) ?? 0,
    ads: aggregateViewportScores(desktop.categories.ads, mobile.categories.ads) ?? 0,
    security: aggregateViewportScores(desktop.categories.security, mobile.categories.security) ?? 0,
    perf: aggregateViewportScores(desktop.categories.perf, mobile.categories.perf) ?? 0,
    layout: aggregateViewportScores(desktop.categories.layout, mobile.categories.layout) ?? 0,
  };
}

function combinePageAggregates(home: PageAggregate, sample: PageAggregate | null): {
  overallScore: number;
  hasSamplePage: boolean;
  ads: number;
  security: number;
  perf: number;
  layout: number;
} {
  if (!sample) {
    return {
      overallScore: aggregateSiteScore(home.total, null).overallScore,
      hasSamplePage: false,
      ads: aggregateSiteScore(home.ads, null).overallScore,
      security: aggregateSiteScore(home.security, null).overallScore,
      perf: aggregateSiteScore(home.perf, null).overallScore,
      layout: aggregateSiteScore(home.layout, null).overallScore,
    };
  }
  return {
    overallScore: aggregateSiteScore(home.total, sample.total).overallScore,
    hasSamplePage: true,
    ads: aggregateSiteScore(home.ads, sample.ads).overallScore,
    security: aggregateSiteScore(home.security, sample.security).overallScore,
    perf: aggregateSiteScore(home.perf, sample.perf).overallScore,
    layout: aggregateSiteScore(home.layout, sample.layout).overallScore,
  };
}

function resolveCombinedOutcome(desktop: ScanOutcome, mobile: ScanOutcome): ScanOutcome {
  if (desktop === 'ok' && mobile === 'ok') return 'ok';
  if (desktop === 'blocked_robots' || mobile === 'blocked_robots') return 'blocked_robots';
  if (desktop === 'blocked_waf' || mobile === 'blocked_waf') return 'blocked_waf';
  if (desktop === 'paywall' || mobile === 'paywall') return 'paywall';
  if (desktop === 'login_wall' || mobile === 'login_wall') return 'login_wall';
  if (desktop === 'timeout' || mobile === 'timeout') return 'timeout';
  return 'error';
}

function skippedSummary(
  site: SiteRow,
  skipReason: 'opted_out' | 'removed',
): SiteScanSummary {
  return {
    siteId: site.id,
    domain: site.domain,
    scanGroupId: null,
    status: site.status,
    skipped: true,
    skipReason,
    outcome: 'error',
    overallScore: site.overall_score,
    grade: site.grade,
    scoreDelta: site.score_delta,
    hasSamplePage: site.has_sample_page === 1,
    hasPaywall: site.has_paywall === 1,
    keepScore: true,
    uploadedKeys: [],
    deletedKeys: [],
    sampleAlert: false,
  };
}

async function safeScanViewport(
  engine: ScannerEngine,
  url: string,
  viewport: ViewportKind,
  fallbackRegion: string | null,
): Promise<{ probe: RawPageProbe; ssrfBlocked: boolean }> {
  try {
    return { probe: await engine.scanPage(url, viewport), ssrfBlocked: false };
  } catch (err) {
    const isSsrf = err instanceof SsrfBlockedError;
    const message = err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300);
    return {
      ssrfBlocked: isSsrf,
      probe: {
        viewport,
        targetUrl: url,
        finalUrl: null,
        httpStatus: null,
        outcome: 'error',
        errorReason: isSsrf ? 'ssrf_blocked' : message,
        wafReason: null,
        scanRegion: fallbackRegion,
        metrics: null,
        annotations: [],
        screenshotBytes: null,
        screenshotContentType: null,
        durationMs: 0,
      },
    };
  }
}

function computeAggregateFromSampleRows(
  rows: Awaited<ReturnType<typeof getLastValidSampleScans>>,
): { aggregate: PageAggregate; screenshotKeys: string[] } | null {
  const desktop = rows.find((r) => r.viewport === 'desktop');
  const mobile = rows.find((r) => r.viewport === 'mobile');
  if (
    !desktop ||
    !mobile ||
    desktop.total_score === null ||
    mobile.total_score === null ||
    desktop.score_ads === null ||
    mobile.score_ads === null ||
    desktop.score_security === null ||
    mobile.score_security === null ||
    desktop.score_perf === null ||
    mobile.score_perf === null ||
    desktop.score_layout === null ||
    mobile.score_layout === null
  ) {
    return null;
  }

  const screenshotKeys: string[] = [];
  if (desktop.screenshot_key) screenshotKeys.push(desktop.screenshot_key);
  if (mobile.screenshot_key) screenshotKeys.push(mobile.screenshot_key);

  return {
    aggregate: {
      total: aggregateViewportScores(desktop.total_score, mobile.total_score) ?? 0,
      ads: aggregateViewportScores(desktop.score_ads, mobile.score_ads) ?? 0,
      security: aggregateViewportScores(desktop.score_security, mobile.score_security) ?? 0,
      perf: aggregateViewportScores(desktop.score_perf, mobile.score_perf) ?? 0,
      layout: aggregateViewportScores(desktop.score_layout, mobile.score_layout) ?? 0,
    },
    screenshotKeys,
  };
}

function buildOgCardInput(
  site: SiteRow,
  status: OgCardStatus,
  overallScore: number | null,
  grade: Grade | null,
  categories: { ads: number; security: number; perf: number; layout: number } | null,
  scannedAt: string,
  scanRegion: string | null,
): OgCardInput {
  return {
    domain: site.domain,
    displayName: site.display_name,
    overallScore,
    grade,
    categories,
    status,
    scannedAt,
    scanRegion,
    scoringVersion: status === 'active' ? SCORING_VERSION : null,
  };
}

/**
 * Executes a full single-site scan pipeline with opt-out protection, SSRF &
 * `robots.txt` pre-checks, single-flight Browser Run reuse, grace-period state
 * transitions, D1 persistence, and post-commit R2 garbage collection.
 */
export async function runSiteScan(
  site: SiteRow,
  deps: OrchestratorDeps,
): Promise<SiteScanSummary> {
  const { db, media, engine } = deps;

  if (site.status === 'removed') {
    return skippedSummary(site, 'removed');
  }
  if (await isOptedOut(db, site.domain)) {
    return skippedSummary(site, 'opted_out');
  }

  const nowDate = deps.now ? deps.now() : new Date();
  const scannedAt = nowDate.toISOString();
  const intervalMs = deps.nextScanIntervalMs ?? DEFAULT_SCAN_INTERVAL_MS;
  const nextScanAt = new Date(nowDate.getTime() + intervalMs).toISOString();
  const scanGroupId = deps.scanGroupIdFactory?.() ?? crypto.randomUUID();
  const hasValidScore = site.overall_score !== null && Number.isFinite(site.overall_score);

  const entries: PreparedScanEntry[] = [];
  let uploadedKeys: string[] = [];
  let scanRegion: string | null = site.scan_region;
  let overallOutcome: ScanOutcome = 'error';
  let skipReason: 'ssrf_blocked' | undefined;
  let errorReason: string | null = null;
  let homeAggregate: PageAggregate | null = null;
  let sampleAggregate: PageAggregate | null = null;
  let sampleConsecutiveFailures = site.sample_consecutive_failures;
  let sampleAlert = false;
  let holdSampleKeys: string[] = [];
  let hasPaywall = false;

  try {
    let homeHttp: HttpSecurityProbe;
    try {
      homeHttp = await engine.probeHttp(site.homepage_url);
      scanRegion = homeHttp.cfRayColo ?? scanRegion;
    } catch (err) {
      if (err instanceof SsrfBlockedError) {
        skipReason = 'ssrf_blocked';
        errorReason = 'ssrf_blocked';
      } else {
        errorReason = err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300);
      }
      overallOutcome = 'error';
      entries.push(
        buildEmptyScanItem('home', 'desktop', site.homepage_url, 'error', errorReason, scanRegion, scannedAt),
        buildEmptyScanItem('home', 'mobile', site.homepage_url, 'error', errorReason, scanRegion, scannedAt),
      );
      homeHttp = {
        requestedUrl: site.homepage_url,
        finalUrl: site.homepage_url,
        httpStatus: 0,
        isHttps: site.homepage_url.startsWith('https://'),
        redirectsHttpToHttps: false,
        headers: {
          hsts: false,
          csp: false,
          xContentTypeOptions: false,
          xFrameOptions: false,
          referrerPolicy: false,
          permissionsPolicy: false,
        },
        redirectChain: [],
        robotsBlocked: false,
        wafReason: null,
        cfRayColo: scanRegion,
        errorReason,
      };
    }

    if (entries.length === 0 && homeHttp.robotsBlocked) {
      overallOutcome = 'blocked_robots';
      errorReason = 'robots_txt_disallow';
      sampleConsecutiveFailures = 0;
      entries.push(
        buildEmptyScanItem('home', 'desktop', site.homepage_url, 'blocked_robots', errorReason, scanRegion, scannedAt),
        buildEmptyScanItem('home', 'mobile', site.homepage_url, 'blocked_robots', errorReason, scanRegion, scannedAt),
      );
    } else if (entries.length === 0) {
      const desktopRes = await safeScanViewport(engine, site.homepage_url, 'desktop', scanRegion);
      const homeDesktop = desktopRes.probe;
      scanRegion = homeDesktop.scanRegion ?? scanRegion;
      const homeDesktopBreakdown =
        homeDesktop.outcome === 'ok' && homeDesktop.metrics ? scoreMetrics(homeDesktop.metrics) : null;
      entries.push(toPreparedScanEntry('home', homeDesktop, homeDesktopBreakdown, scannedAt));

      if (desktopRes.ssrfBlocked) {
        skipReason = 'ssrf_blocked';
      }

      if (homeDesktop.outcome === 'blocked_waf' || homeDesktop.outcome === 'blocked_robots') {
        overallOutcome = homeDesktop.outcome;
        errorReason = homeDesktop.errorReason ?? homeDesktop.wafReason ?? null;
        if (homeDesktop.outcome === 'blocked_robots') {
          sampleConsecutiveFailures = 0;
        }
        // Emit matching mobile row under the same scan_group_id so latest scans never mix groups or keep dangling R2 keys.
        entries.push(
          buildEmptyScanItem(
            'home',
            'mobile',
            site.homepage_url,
            homeDesktop.outcome,
            errorReason,
            scanRegion,
            scannedAt,
          ),
        );
      } else {
        const mobileRes = await safeScanViewport(engine, site.homepage_url, 'mobile', scanRegion);
        const homeMobile = mobileRes.probe;
        scanRegion = homeMobile.scanRegion ?? scanRegion;
        const homeMobileBreakdown =
          homeMobile.outcome === 'ok' && homeMobile.metrics ? scoreMetrics(homeMobile.metrics) : null;
        entries.push(toPreparedScanEntry('home', homeMobile, homeMobileBreakdown, scannedAt));

        if (mobileRes.ssrfBlocked) {
          skipReason = 'ssrf_blocked';
        }

        overallOutcome = resolveCombinedOutcome(homeDesktop.outcome, homeMobile.outcome);
        errorReason =
          overallOutcome === 'ok'
            ? null
            : homeDesktop.errorReason ??
              homeDesktop.wafReason ??
              homeMobile.errorReason ??
              homeMobile.wafReason ??
              null;

        if (overallOutcome === 'blocked_robots') {
          sampleConsecutiveFailures = 0;
        }

        if (overallOutcome === 'ok' && homeDesktopBreakdown && homeMobileBreakdown) {
          homeAggregate = aggregatePair(homeDesktopBreakdown, homeMobileBreakdown);
          hasPaywall = Boolean(homeDesktop.metrics?.hasPaywall || homeMobile.metrics?.hasPaywall);

          // Probe & capture optional sample content page only after homepage succeeds cleanly.
          if (site.sample_url) {
            let sampleOutcome: ScanOutcome = 'error';
            let sampleDesktopBreakdown: ScoreBreakdown | null = null;
            let sampleMobileBreakdown: ScoreBreakdown | null = null;
            let samplePaywall = false;
            let sampleBlockedByPrecheck = false;

            try {
              const sampleHttp = await engine.probeHttp(site.sample_url);
              if (sampleHttp.robotsBlocked) {
                sampleBlockedByPrecheck = true;
                sampleOutcome = 'blocked_robots';
                entries.push(
                  buildEmptyScanItem('sample', 'desktop', site.sample_url, 'blocked_robots', 'robots_txt_disallow', scanRegion, scannedAt),
                  buildEmptyScanItem('sample', 'mobile', site.sample_url, 'blocked_robots', 'robots_txt_disallow', scanRegion, scannedAt),
                );
              }
            } catch (err) {
              sampleBlockedByPrecheck = true;
              const reason = err instanceof SsrfBlockedError
                ? 'ssrf_blocked'
                : err instanceof Error
                  ? err.message.slice(0, 300)
                  : String(err).slice(0, 300);
              sampleOutcome = 'error';
              entries.push(
                buildEmptyScanItem('sample', 'desktop', site.sample_url, 'error', reason, scanRegion, scannedAt),
                buildEmptyScanItem('sample', 'mobile', site.sample_url, 'error', reason, scanRegion, scannedAt),
              );
            }

            if (!sampleBlockedByPrecheck) {
              const sdRes = await safeScanViewport(engine, site.sample_url, 'desktop', scanRegion);
              const sdProbe = sdRes.probe;
              sampleDesktopBreakdown =
                sdProbe.outcome === 'ok' && sdProbe.metrics ? scoreMetrics(sdProbe.metrics) : null;
              const sdEntry = toPreparedScanEntry('sample', sdProbe, sampleDesktopBreakdown, scannedAt);
              entries.push(sdEntry);

              if (sdProbe.outcome === 'ok' && sampleDesktopBreakdown) {
                const smRes = await safeScanViewport(engine, site.sample_url, 'mobile', scanRegion);
                const smProbe = smRes.probe;
                sampleMobileBreakdown =
                  smProbe.outcome === 'ok' && smProbe.metrics ? scoreMetrics(smProbe.metrics) : null;
                entries.push(toPreparedScanEntry('sample', smProbe, sampleMobileBreakdown, scannedAt));

                sampleOutcome = resolveCombinedOutcome(sdProbe.outcome, smProbe.outcome);
                if (sampleOutcome !== 'ok') {
                  // Discard partial sample/desktop capture so no orphan screenshot or un-paired score is written.
                  sampleDesktopBreakdown = null;
                  sdEntry.screenshotBytes = null;
                  sdEntry.screenshotContentType = null;
                  sdEntry.item.screenshot_key = null;
                  sdEntry.item.scoring_version = null;
                  sdEntry.item.total_score = null;
                  sdEntry.item.score_ads = null;
                  sdEntry.item.score_security = null;
                  sdEntry.item.score_perf = null;
                  sdEntry.item.score_layout = null;
                }
                samplePaywall =
                  sampleOutcome === 'paywall' ||
                  sampleOutcome === 'login_wall' ||
                  Boolean(sdProbe.metrics?.hasPaywall || smProbe.metrics?.hasPaywall);
              } else {
                sampleOutcome = sdProbe.outcome;
                samplePaywall =
                  sampleOutcome === 'paywall' ||
                  sampleOutcome === 'login_wall' ||
                  Boolean(sdProbe.metrics?.hasPaywall);
                entries.push(
                  buildEmptyScanItem(
                    'sample',
                    'mobile',
                    site.sample_url,
                    sdProbe.outcome,
                    sdProbe.errorReason ?? sdProbe.wafReason ?? null,
                    scanRegion,
                    scannedAt,
                  ),
                );
              }
            }

            const sampleState = nextSampleFailureState(site.sample_consecutive_failures, sampleOutcome);
            sampleConsecutiveFailures = sampleState.sampleFailures;
            sampleAlert = sampleState.shouldAlert;
            hasPaywall = hasPaywall || samplePaywall;

            if (sampleOutcome === 'ok' && sampleDesktopBreakdown && sampleMobileBreakdown) {
              sampleAggregate = aggregatePair(sampleDesktopBreakdown, sampleMobileBreakdown);
            } else if (sampleState.holdPreviousSampleScore) {
              const prevSampleRows = await getLastValidSampleScans(
                db,
                site.id,
                SCORING_VERSION,
                site.sample_url,
              );
              const held = computeAggregateFromSampleRows(prevSampleRows);
              if (held) {
                sampleAggregate = held.aggregate;
                holdSampleKeys = held.screenshotKeys;
              }
            }
          } else {
            sampleConsecutiveFailures = 0;
          }
        }
      }
    }

    // Re-check opt-out before uploading any objects to R2 or mutating D1.
    if (await isOptedOut(db, site.domain)) {
      return skippedSummary(site, 'opted_out');
    }

    const nextState = nextSiteFailureState(
      {
        status: site.status,
        consecutiveFailures: site.consecutive_failures,
        hasValidScore,
      },
      overallOutcome,
    );

    const priorKeys = new Set<string>();
    if (!nextState.keepScore) {
      if (site.og_image_key) {
        priorKeys.add(site.og_image_key);
      }
      const existingScreenshotKeys = await listSiteScreenshotKeys(db, site.id);
      const heldSet = new Set(holdSampleKeys);
      for (const key of existingScreenshotKeys) {
        if (!heldSet.has(key)) {
          priorKeys.add(key);
        }
      }
    }

    let finalOverallScore: number | null = null;
    let finalGrade: Grade | null = null;
    let finalScoreDelta: number | null = null;
    let finalScoringVersion: string | null = null;
    let finalHasSamplePage = false;
    let finalAds: number | null = null;
    let finalSecurity: number | null = null;
    let finalPerf: number | null = null;
    let finalLayout: number | null = null;
    let ogImageKey: string | null = null;

    const uploadOgCard = async (ogInput: OgCardInput): Promise<string | null> => {
      try {
        const ogBytes = await engine.renderOgPng(ogInput);
        if (!ogBytes || ogBytes.byteLength === 0) {
          return null;
        }
        const hash = await shortSha256Hex(ogBytes, 12);
        const key = `og/${site.domain}-${hash}.png`;
        await media.put(key, ogBytes, {
          httpMetadata: {
            contentType: 'image/png',
            cacheControl: 'public, max-age=31536000, immutable',
          },
        });
        uploadedKeys.push(key);
        return key;
      } catch {
        // Keep scan results even if OG card rendering hits a transient failure.
        return null;
      }
    };

    if (nextState.status === 'active' && homeAggregate) {
      const combined = combinePageAggregates(homeAggregate, sampleAggregate);
      finalOverallScore = combined.overallScore;
      finalHasSamplePage = combined.hasSamplePage;
      finalAds = combined.ads;
      finalSecurity = combined.security;
      finalPerf = combined.perf;
      finalLayout = combined.layout;
      finalGrade = computeGrade(combined.overallScore);
      finalScoringVersion = SCORING_VERSION;
      finalScoreDelta = computeScoreDelta(
        combined.overallScore,
        SCORING_VERSION,
        site.overall_score !== null && site.scoring_version !== null
          ? { overall_score: site.overall_score, scoring_version: site.scoring_version }
          : null,
      );

      // Upload viewport screenshots first.
      try {
        for (const entry of entries) {
          if (entry.screenshotBytes && entry.screenshotBytes.byteLength > 0) {
            const key = buildScreenshotKey(
              site.domain,
              scanGroupId,
              entry.item.page_kind,
              entry.item.viewport,
              entry.screenshotContentType,
            );
            await media.put(key, entry.screenshotBytes, {
              httpMetadata: {
                contentType: entry.screenshotContentType ?? 'image/webp',
                cacheControl: 'public, max-age=31536000, immutable',
              },
            });
            uploadedKeys.push(key);
            entry.item.screenshot_key = key;
          }
        }

        // Render and upload the language-neutral content-hashed OG PNG card.
        ogImageKey = await uploadOgCard(
          buildOgCardInput(
            site,
            'active',
            finalOverallScore,
            finalGrade,
            {
              ads: finalAds,
              security: finalSecurity,
              perf: finalPerf,
              layout: finalLayout,
            },
            scannedAt,
            scanRegion,
          ),
        );
      } catch (uploadErr) {
        await safeDeleteKeys(media, uploadedKeys);
        uploadedKeys = [];
        throw uploadErr;
      }
    } else if (
      !nextState.keepScore &&
      skipReason !== 'ssrf_blocked' &&
      (nextState.status === 'blocked_waf' ||
        nextState.status === 'blocked_robots' ||
        nextState.status === 'paywall' ||
        nextState.status === 'error')
    ) {
      // Render offline neutral N/A OG PNG for unmeasured terminal states (never crawls the target site).
      ogImageKey = await uploadOgCard(
        buildOgCardInput(site, nextState.status, null, null, null, scannedAt, scanRegion),
      );
    }

    const uploadedSet = new Set(uploadedKeys);
    let savedSite: SiteRow;
    try {
      savedSite = await saveScanGroup(db, {
        siteId: site.id,
        scanGroupId,
        scannedAt,
        nextScanAt,
        scanRegion,
        ogImageKey,
        scoringVersion: finalScoringVersion,
        status: nextState.status,
        consecutiveFailures: nextState.consecutiveFailures,
        sampleConsecutiveFailures,
        keepScore: nextState.keepScore,
        overallScore: finalOverallScore,
        grade: finalGrade,
        scoreDelta: finalScoreDelta,
        hasSamplePage: finalHasSamplePage,
        hasPaywall: nextState.status === 'paywall' || hasPaywall,
        scoreAds: finalAds,
        scoreSecurity: finalSecurity,
        scorePerf: finalPerf,
        scoreLayout: finalLayout,
        scans: entries.map((e) => e.item),
      });
    } catch (err) {
      if (uploadedKeys.length > 0) {
        await safeDeleteKeys(media, uploadedKeys);
        uploadedKeys = [];
      }
      if (err instanceof OptedOutDomainError) {
        return skippedSummary(site, 'opted_out');
      }
      throw err;
    }

    // Delete superseded R2 objects strictly after D1 write succeeds.
    let deletedKeys: string[] = [];
    if (!nextState.keepScore) {
      const keysToDelete = Array.from(priorKeys).filter((key) => !uploadedSet.has(key));
      deletedKeys = await safeDeleteKeys(media, keysToDelete);
    }

    return {
      siteId: savedSite.id,
      domain: savedSite.domain,
      scanGroupId,
      status: savedSite.status,
      skipped: skipReason !== undefined,
      ...(skipReason ? { skipReason } : {}),
      outcome: overallOutcome,
      overallScore: savedSite.overall_score,
      grade: savedSite.grade,
      scoreDelta: savedSite.score_delta,
      hasSamplePage: savedSite.has_sample_page === 1,
      hasPaywall: savedSite.has_paywall === 1,
      keepScore: nextState.keepScore,
      uploadedKeys,
      deletedKeys,
      sampleAlert,
      errorReason,
    };
  } finally {
    await engine.close?.().catch(() => undefined);
  }
}

/**
 * Hourly cron entrypoint: claims up to 2 queued `scan_jobs` first, then fills
 * remaining slots (up to 2 total) from due sites ordered by oldest `next_scan_at`.
 */
export async function runCronTick(
  env: CronEnv,
  depsOrNow?: Date | CronDeps,
): Promise<{ processed: number; results: SiteScanSummary[] }> {
  const deps: CronDeps = depsOrNow instanceof Date ? { now: depsOrNow } : (depsOrNow ?? {});
  const nowDate = deps.now ?? new Date();
  const nowIso = nowDate.toISOString();
  const engineFactory =
    deps.engineFactory ??
    (async (e: CronEnv) => (await import('./browser-run.ts')).createBrowserRunEngine(e.BROWSER));
  const results: SiteScanSummary[] = [];

  try {
    const claimedJobs = await claimNextQueuedJobs(env.DB, MAX_SITES_PER_CRON_TICK);

    for (const job of claimedJobs) {
      const site = await getSiteById(env.DB, job.site_id);
      if (!site) {
        await finishScanJob(env.DB, job.id, 'failed', 'site_not_found');
        continue;
      }
      if (site.status === 'removed') {
        await finishScanJob(env.DB, job.id, 'failed', 'opted_out');
        continue;
      }

      try {
        const engine = await engineFactory(env);
        const summary = await runSiteScan(site, {
          db: env.DB,
          media: env.MEDIA,
          engine,
          now: () => nowDate,
          scanGroupIdFactory: deps.scanGroupIdFactory,
        });
        results.push(summary);

        if (summary.skipReason === 'opted_out' || summary.skipReason === 'removed') {
          await finishScanJob(env.DB, job.id, 'failed', summary.skipReason);
        } else if (
          summary.outcome === 'ok' ||
          summary.outcome === 'blocked_robots' ||
          summary.outcome === 'paywall' ||
          summary.outcome === 'login_wall'
        ) {
          await finishScanJob(env.DB, job.id, 'done', null);
        } else {
          await finishScanJob(env.DB, job.id, 'failed', summary.errorReason ?? summary.outcome);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300);
        await finishScanJob(env.DB, job.id, 'failed', message);
      }
    }

    const remaining = Math.max(0, MAX_SITES_PER_CRON_TICK - claimedJobs.length);
    if (remaining > 0) {
      const dueSites = await listDueSitesForCron(env.DB, remaining, nowIso);
      for (const site of dueSites) {
        try {
          const engine = await engineFactory(env);
          const summary = await runSiteScan(site, {
            db: env.DB,
            media: env.MEDIA,
            engine,
            now: () => nowDate,
            scanGroupIdFactory: deps.scanGroupIdFactory,
          });
          results.push(summary);
        } catch (err) {
          const message = err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300);
          results.push({
            siteId: site.id,
            domain: site.domain,
            scanGroupId: null,
            status: site.status,
            skipped: false,
            outcome: 'error',
            overallScore: site.overall_score,
            grade: site.grade,
            scoreDelta: site.score_delta,
            hasSamplePage: site.has_sample_page === 1,
            hasPaywall: site.has_paywall === 1,
            keepScore: true,
            uploadedKeys: [],
            deletedKeys: [],
            sampleAlert: false,
            errorReason: message,
          });
        }
      }
    }
  } finally {
    try {
      await setMeta(env.DB, 'last_cron_at', nowIso);
    } catch {
      // Best-effort metadata update; avoid masking scan results on transient D1 errors.
    }
  }

  return { processed: results.length, results };
}
