import type {
  Grade,
  PenaltyItem,
  RawPageMetrics,
  ScoreBreakdown,
  ScoreCategory,
} from './types.ts';

export type {
  CookieBannerMetrics,
  Grade,
  PenaltyItem,
  RawPageMetrics,
  ScoreBreakdown,
  ScoreCategory,
  SecurityHeadersMetrics,
  ViewportKind,
} from './types.ts';

export const SCORING_VERSION = '1.1.0' as const;

export const WEIGHTS: Readonly<Record<ScoreCategory, number>> = {
  ads: 0.4,
  security: 0.25,
  perf: 0.2,
  layout: 0.15,
};

/** Exact Spec §8 penalty caps per rule, exported for `/metodoloji` transparency. */
export const PENALTY_CAPS = {
  ads: {
    ad_coverage: 45,
    interstitial: 25,
    side_gutters: 15,
    ad_iframes: 20,
    ad_scripts: 15,
    cookie_banner: 12,
    autoplay_video: 10,
    sticky_chrome: 10,
  },
  security: {
    no_https: 40,
    mixed_content: 15,
    header_hsts: 10,
    header_csp: 10,
    header_x_content_type_options: 5,
    header_x_frame_options: 5,
    header_referrer_policy: 4,
    header_permissions_policy: 4,
    trackers: 20,
    pre_consent_cookies: 10,
  },
  perf: {
    lcp: 30,
    cls: 20,
    ttfb: 15,
    transfer_size: 20,
    request_count: 15,
    dom_nodes: 10,
  },
  layout: {
    horizontal_overflow: 25,
    missing_viewport_meta: 20,
    missing_html_lang: 8,
    images_missing_alt: 12,
    small_font_size: 15,
    low_contrast: 20,
    small_tap_targets: 15,
    low_content_to_ad_ratio: 15,
  },
} as const;

const BYTES_PER_MB = 1024 * 1024;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, value));
}

function nonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function round1(value: number): number {
  const adjusted = value + Math.sign(value) * Number.EPSILON;
  const rounded = Math.round(adjusted * 10) / 10;
  return rounded === 0 ? 0 : rounded;
}

function addPenalty(
  penalties: PenaltyItem[],
  category: ScoreCategory,
  code: string,
  rawDeduction: number,
  cap: number,
  measured: number | boolean,
  unit?: PenaltyItem['unit'],
): number {
  const pointsDeducted = round1(clamp(rawDeduction, 0, cap));
  if (pointsDeducted <= 0) {
    return 0;
  }
  penalties.push({
    category,
    code,
    labelKey: `penalty.${category}.${code}`,
    pointsDeducted,
    cap,
    measured,
    ...(unit ? { unit } : {}),
  });
  return pointsDeducted;
}

function scoreAds(metrics: RawPageMetrics, penalties: PenaltyItem[]): number {
  let deducted = 0;

  // Above-the-fold non-consent ad coverage: 0% -> 0, linear steep ramp to -45 at >= 35%.
  const coverage = clamp(metrics.adCoverageRatio, 0, 1);
  if (coverage > 0) {
    deducted += addPenalty(
      penalties,
      'ads',
      'ad_coverage',
      (coverage / 0.35) * PENALTY_CAPS.ads.ad_coverage,
      PENALTY_CAPS.ads.ad_coverage,
      round1(coverage * 100) / 100,
      'ratio',
    );
  }

  if (metrics.hasInterstitial) {
    deducted += addPenalty(
      penalties,
      'ads',
      'interstitial',
      PENALTY_CAPS.ads.interstitial,
      PENALTY_CAPS.ads.interstitial,
      true,
      'bool',
    );
  }

  if (metrics.hasSideGutters) {
    deducted += addPenalty(
      penalties,
      'ads',
      'side_gutters',
      PENALTY_CAPS.ads.side_gutters,
      PENALTY_CAPS.ads.side_gutters,
      true,
      'bool',
    );
  }

  const adIframes = nonNegative(metrics.adIframeCount);
  if (adIframes > 0) {
    deducted += addPenalty(
      penalties,
      'ads',
      'ad_iframes',
      adIframes * 2.5,
      PENALTY_CAPS.ads.ad_iframes,
      adIframes,
      'count',
    );
  }

  const adScripts = nonNegative(metrics.adScriptCount);
  if (adScripts > 0) {
    deducted += addPenalty(
      penalties,
      'ads',
      'ad_scripts',
      adScripts * 1.5,
      PENALTY_CAPS.ads.ad_scripts,
      adScripts,
      'count',
    );
  }

  // Isolated KVKK/GDPR cookie banner rule (never double-counted in coverage/interstitial).
  const cookie = metrics.cookieBanner;
  if (cookie.present) {
    const isZeroTrackingNotice =
      cookie.hasCloseButton === true &&
      cookie.blocksScroll !== true &&
      (cookie.coverageRatio ?? 0) <= 0.3 &&
      metrics.trackerDomainCount === 0 &&
      metrics.preConsentCookieCount === 0 &&
      metrics.adScriptCount === 0 &&
      metrics.adIframeCount === 0;
    let cookiePenalty = 0;
    if ((cookie.isBlockingOrOversized || !cookie.hasRejectButton) && !isZeroTrackingNotice) {
      cookiePenalty = PENALTY_CAPS.ads.cookie_banner;
    } else if (cookie.coverageRatio === undefined) {
      cookiePenalty = 1;
    } else {
      const ratio = clamp(cookie.coverageRatio, 0, 1);
      cookiePenalty = ratio <= 0.05 ? 0 : ratio <= 0.12 ? 1 : 2;
    }
    if (cookiePenalty > 0) {
      deducted += addPenalty(
        penalties,
        'ads',
        'cookie_banner',
        cookiePenalty,
        PENALTY_CAPS.ads.cookie_banner,
        cookie.coverageRatio !== undefined
          ? round1(clamp(cookie.coverageRatio, 0, 1) * 100) / 100
          : !cookie.hasRejectButton || cookie.isBlockingOrOversized,
        cookie.coverageRatio !== undefined ? 'ratio' : 'bool',
      );
    }
  }

  const autoplayVideos = nonNegative(metrics.autoplayVideoCount);
  if (autoplayVideos > 0) {
    deducted += addPenalty(
      penalties,
      'ads',
      'autoplay_video',
      PENALTY_CAPS.ads.autoplay_video,
      PENALTY_CAPS.ads.autoplay_video,
      autoplayVideos,
      'count',
    );
  }

  const stickyRatio = clamp(metrics.stickyChromeHeightRatio, 0, 1);
  if (stickyRatio > 0.18) {
    deducted += addPenalty(
      penalties,
      'ads',
      'sticky_chrome',
      PENALTY_CAPS.ads.sticky_chrome,
      PENALTY_CAPS.ads.sticky_chrome,
      round1(stickyRatio * 100) / 100,
      'ratio',
    );
  }

  return round1(clamp(100 - deducted, 0, 100));
}

function scoreSecurity(metrics: RawPageMetrics, penalties: PenaltyItem[]): number {
  let deducted = 0;

  if (!metrics.isHttps || !metrics.redirectsHttpToHttps) {
    deducted += addPenalty(
      penalties,
      'security',
      'no_https',
      PENALTY_CAPS.security.no_https,
      PENALTY_CAPS.security.no_https,
      false,
      'bool',
    );
  }

  const mixedContent = nonNegative(metrics.mixedContentCount);
  if (mixedContent > 0) {
    deducted += addPenalty(
      penalties,
      'security',
      'mixed_content',
      PENALTY_CAPS.security.mixed_content,
      PENALTY_CAPS.security.mixed_content,
      mixedContent,
      'count',
    );
  }

  const headerChecks: ReadonlyArray<
    readonly [keyof RawPageMetrics['headers'], keyof typeof PENALTY_CAPS.security]
  > = [
    ['hsts', 'header_hsts'],
    ['csp', 'header_csp'],
    ['xContentTypeOptions', 'header_x_content_type_options'],
    ['xFrameOptions', 'header_x_frame_options'],
    ['referrerPolicy', 'header_referrer_policy'],
    ['permissionsPolicy', 'header_permissions_policy'],
  ];

  for (const [headerKey, capKey] of headerChecks) {
    if (!metrics.headers[headerKey]) {
      deducted += addPenalty(
        penalties,
        'security',
        capKey,
        PENALTY_CAPS.security[capKey],
        PENALTY_CAPS.security[capKey],
        false,
        'bool',
      );
    }
  }

  const trackers = nonNegative(metrics.trackerDomainCount);
  if (trackers > 0) {
    deducted += addPenalty(
      penalties,
      'security',
      'trackers',
      trackers * 2,
      PENALTY_CAPS.security.trackers,
      trackers,
      'count',
    );
  }

  const cookies = nonNegative(metrics.preConsentCookieCount);
  if (cookies > 0) {
    deducted += addPenalty(
      penalties,
      'security',
      'pre_consent_cookies',
      cookies,
      PENALTY_CAPS.security.pre_consent_cookies,
      cookies,
      'count',
    );
  }

  return round1(clamp(100 - deducted, 0, 100));
}

function scorePerf(metrics: RawPageMetrics, penalties: PenaltyItem[]): number {
  let deducted = 0;

  if (metrics.lcpMs !== null && Number.isFinite(metrics.lcpMs) && metrics.lcpMs > 2500) {
    const lcp = metrics.lcpMs;
    const raw =
      lcp <= 4000
        ? ((lcp - 2500) / 1500) * 15
        : 15 + ((lcp - 4000) / 4000) * 15;
    deducted += addPenalty(
      penalties,
      'perf',
      'lcp',
      raw,
      PENALTY_CAPS.perf.lcp,
      Math.round(lcp),
      'ms',
    );
  }

  if (metrics.cls !== null && Number.isFinite(metrics.cls) && metrics.cls > 0.1) {
    const cls = metrics.cls;
    const raw =
      cls <= 0.25
        ? ((cls - 0.1) / 0.15) * 10
        : 10 + ((cls - 0.25) / 0.25) * 10;
    deducted += addPenalty(
      penalties,
      'perf',
      'cls',
      raw,
      PENALTY_CAPS.perf.cls,
      Math.round(cls * 1000) / 1000,
      'score',
    );
  }

  if (metrics.ttfbMs !== null && Number.isFinite(metrics.ttfbMs) && metrics.ttfbMs > 800) {
    const ttfb = metrics.ttfbMs;
    deducted += addPenalty(
      penalties,
      'perf',
      'ttfb',
      ((ttfb - 800) / 2200) * PENALTY_CAPS.perf.ttfb,
      PENALTY_CAPS.perf.ttfb,
      Math.round(ttfb),
      'ms',
    );
  }

  const transferBytes = nonNegative(metrics.transferBytes);
  const transferFloor = 1.5 * BYTES_PER_MB;
  if (transferBytes > transferFloor) {
    deducted += addPenalty(
      penalties,
      'perf',
      'transfer_size',
      ((transferBytes - transferFloor) / (6.5 * BYTES_PER_MB)) * PENALTY_CAPS.perf.transfer_size,
      PENALTY_CAPS.perf.transfer_size,
      Math.round(transferBytes),
      'bytes',
    );
  }

  const requests = nonNegative(metrics.requestCount);
  if (requests > 50) {
    deducted += addPenalty(
      penalties,
      'perf',
      'request_count',
      ((requests - 50) / 130) * PENALTY_CAPS.perf.request_count,
      PENALTY_CAPS.perf.request_count,
      requests,
      'count',
    );
  }

  const domNodes = nonNegative(metrics.domNodeCount);
  if (domNodes > 1500) {
    deducted += addPenalty(
      penalties,
      'perf',
      'dom_nodes',
      ((domNodes - 1500) / 2500) * PENALTY_CAPS.perf.dom_nodes,
      PENALTY_CAPS.perf.dom_nodes,
      domNodes,
      'count',
    );
  }

  return round1(clamp(100 - deducted, 0, 100));
}

function scoreLayout(metrics: RawPageMetrics, penalties: PenaltyItem[]): number {
  let deducted = 0;

  if (metrics.hasHorizontalOverflow) {
    deducted += addPenalty(
      penalties,
      'layout',
      'horizontal_overflow',
      PENALTY_CAPS.layout.horizontal_overflow,
      PENALTY_CAPS.layout.horizontal_overflow,
      true,
      'bool',
    );
  }

  if (!metrics.hasViewportMeta) {
    deducted += addPenalty(
      penalties,
      'layout',
      'missing_viewport_meta',
      PENALTY_CAPS.layout.missing_viewport_meta,
      PENALTY_CAPS.layout.missing_viewport_meta,
      false,
      'bool',
    );
  }

  if (!metrics.hasHtmlLang) {
    deducted += addPenalty(
      penalties,
      'layout',
      'missing_html_lang',
      PENALTY_CAPS.layout.missing_html_lang,
      PENALTY_CAPS.layout.missing_html_lang,
      false,
      'bool',
    );
  }

  const totalImages = nonNegative(metrics.totalImageCount);
  const missingAlt = nonNegative(metrics.imagesMissingAltCount);
  if (totalImages > 0 && missingAlt > 0) {
    const ratio = clamp(missingAlt / totalImages, 0, 1);
    deducted += addPenalty(
      penalties,
      'layout',
      'images_missing_alt',
      ratio * PENALTY_CAPS.layout.images_missing_alt,
      PENALTY_CAPS.layout.images_missing_alt,
      round1(ratio * 100) / 100,
      'ratio',
    );
  }

  if (
    metrics.baseFontSizePx !== null &&
    Number.isFinite(metrics.baseFontSizePx) &&
    metrics.baseFontSizePx > 0 &&
    metrics.baseFontSizePx < 14
  ) {
    deducted += addPenalty(
      penalties,
      'layout',
      'small_font_size',
      PENALTY_CAPS.layout.small_font_size,
      PENALTY_CAPS.layout.small_font_size,
      round1(metrics.baseFontSizePx),
      'px',
    );
  }

  if (
    metrics.bodyContrastRatio !== null &&
    Number.isFinite(metrics.bodyContrastRatio) &&
    metrics.bodyContrastRatio < 4.5
  ) {
    deducted += addPenalty(
      penalties,
      'layout',
      'low_contrast',
      ((4.5 - metrics.bodyContrastRatio) / 3.0) * PENALTY_CAPS.layout.low_contrast,
      PENALTY_CAPS.layout.low_contrast,
      round1(metrics.bodyContrastRatio),
      'ratio',
    );
  }

  // Spec §8: undersized interactive tap targets (< 24px) are evaluated on mobile viewports.
  if (metrics.viewport === 'mobile') {
    const smallTargets = nonNegative(metrics.smallTapTargetCount);
    if (smallTargets > 0) {
      deducted += addPenalty(
        penalties,
        'layout',
        'small_tap_targets',
        smallTargets * 1.5,
        PENALTY_CAPS.layout.small_tap_targets,
        smallTargets,
        'count',
      );
    }
  }

  if (
    metrics.contentToAdRatio !== null &&
    Number.isFinite(metrics.contentToAdRatio) &&
    metrics.contentToAdRatio < 3
  ) {
    const ratio = nonNegative(metrics.contentToAdRatio);
    deducted += addPenalty(
      penalties,
      'layout',
      'low_content_to_ad_ratio',
      ((3 - ratio) / 2.5) * PENALTY_CAPS.layout.low_content_to_ad_ratio,
      PENALTY_CAPS.layout.low_content_to_ad_ratio,
      round1(ratio),
      'ratio',
    );
  }

  return round1(clamp(100 - deducted, 0, 100));
}

export function computeGrade(score: number): Grade {
  if (!Number.isFinite(score)) {
    return 'F';
  }
  if (score >= 95) return 'A+';
  if (score >= 85) return 'A';
  if (score >= 70) return 'B';
  if (score >= 55) return 'C';
  if (score >= 40) return 'D';
  return 'F';
}

/**
 * Pure deterministic scoring function matching Spec §8 (`scoring_version = '1.0.0'`).
 * Each category starts at `100`, subtracts the rounded positive `pointsDeducted`
 * items so `100 - sum(category penalties) === category score`, and clamps to `[0, 100]`.
 */
export function scoreMetrics(metrics: RawPageMetrics): ScoreBreakdown {
  const penalties: PenaltyItem[] = [];
  const categories: Record<ScoreCategory, number> = {
    ads: scoreAds(metrics, penalties),
    security: scoreSecurity(metrics, penalties),
    perf: scorePerf(metrics, penalties),
    layout: scoreLayout(metrics, penalties),
  };

  const weighted =
    WEIGHTS.ads * categories.ads +
    WEIGHTS.security * categories.security +
    WEIGHTS.perf * categories.perf +
    WEIGHTS.layout * categories.layout;

  const total = round1(clamp(weighted, 0, 100));

  return {
    scoringVersion: SCORING_VERSION,
    total,
    grade: computeGrade(total),
    categories,
    penalties,
    hasPaywall: Boolean(metrics.hasPaywall),
  };
}

/** Averages desktop and mobile scores 50/50 when both are present, else `null`. */
export function aggregateViewportScores(
  desktop: number | null,
  mobile: number | null,
): number | null {
  if (
    desktop === null ||
    mobile === null ||
    !Number.isFinite(desktop) ||
    !Number.isFinite(mobile)
  ) {
    return null;
  }
  return round1(clamp((desktop + mobile) / 2, 0, 100));
}

/** Averages homepage and optional sample content page scores 50/50 when both are valid. */
export function aggregateSiteScore(
  homeScore: number,
  sampleScore: number | null,
): { overallScore: number; hasSamplePage: boolean } {
  if (sampleScore === null || !Number.isFinite(sampleScore)) {
    return {
      overallScore: round1(clamp(homeScore, 0, 100)),
      hasSamplePage: false,
    };
  }
  return {
    overallScore: round1(clamp((homeScore + sampleScore) / 2, 0, 100)),
    hasSamplePage: true,
  };
}

/**
 * Computes score delta strictly within the same `scoring_version`.
 * Returns `null` when there is no previous scan or the rubric version changed.
 */
export function computeScoreDelta(
  currentScore: number,
  currentVersion: string,
  previous: { overall_score: number; scoring_version: string } | null,
): number | null {
  if (
    !previous ||
    previous.scoring_version !== currentVersion ||
    !Number.isFinite(currentScore) ||
    !Number.isFinite(previous.overall_score)
  ) {
    return null;
  }
  return round1(currentScore - previous.overall_score);
}
