/**
 * Core scoring types for score.ozanozdil.com (rubric v1.0.0).
 *
 * Pure TypeScript definitions with zero Node-only or runtime dependencies so
 * they execute identically in Cloudflare Workers, Astro SSR, and Node 22 tests.
 * Downstream Task 6 (`src/scanner/browser-run.ts`) populates `RawPageMetrics`
 * and persists it as `metrics_json` in D1 for deterministic re-scoring.
 */

export type Grade = 'A+' | 'A' | 'B' | 'C' | 'D' | 'F';

export type ScoreCategory = 'ads' | 'security' | 'perf' | 'layout';

export type ViewportKind = 'desktop' | 'mobile';

/** Presence checks for the six evaluated HTTP security headers. */
export interface SecurityHeadersMetrics {
  /** `Strict-Transport-Security` header present. */
  hsts: boolean;
  /** `Content-Security-Policy` header present. */
  csp: boolean;
  /** `X-Content-Type-Options` header present (e.g. `nosniff`). */
  xContentTypeOptions: boolean;
  /** `X-Frame-Options` header or CSP `frame-ancestors` directive present. */
  xFrameOptions: boolean;
  /** `Referrer-Policy` header present. */
  referrerPolicy: boolean;
  /** `Permissions-Policy` header present. */
  permissionsPolicy: boolean;
}

/**
 * Isolated KVKK/GDPR/CMP cookie consent banner evaluation.
 * Cookie banners MUST be excluded from `adCoverageRatio` and `hasInterstitial`
 * so mandatory legal notices are never double-counted as ad clutter.
 */
export interface CookieBannerMetrics {
  /** Whether a cookie/consent banner or dialog is visible on initial load. */
  present: boolean;
  /** Whether a visible, dismissible, equal-prominence "Reject / Reddet" control exists. */
  hasRejectButton: boolean;
  /** Whether the banner is oversized/blocking or uses deceptive/dark-pattern layout. */
  isBlockingOrOversized: boolean;
  /**
   * Optional viewport area fraction `[0, 1]` occupied by the cookie banner alone.
   * Used only to differentiate 0 vs 1 vs 2 pt deductions on compliant banners.
   */
  coverageRatio?: number;
  /** Whether a visible close/dismiss button exists on the banner. */
  hasCloseButton?: boolean;
  /** Whether the banner locks page scroll (`overflow: hidden` on html/body). */
  blocksScroll?: boolean;
}

/**
 * Version-stable raw page metrics captured per `(page_kind, viewport)` scan.
 * Stored verbatim in `scans.metrics_json` so pure re-scoring stays reproducible.
 */
export interface RawPageMetrics {
  viewport: ViewportKind;

  // --- Ads, Pop-ups & Reading Comfort (weight: 0.40) ---
  /** Above-the-fold union viewport fraction `[0, 1]` covered by non-consent ads, sticky banners, and overlays. */
  adCoverageRatio: number;
  /** Non-consent interstitial or full-screen modal blocking initial reading. */
  hasInterstitial: boolean;
  /** Side-gutter / skin ad strips flanking centered page content. */
  hasSideGutters: boolean;
  /** Number of detected ad iframes or ad container slots (`adsbygoogle`, `data-ad*`, etc.). */
  adIframeCount: number;
  /** Number of requests or scripts matching known ad-network / RTB hosts. */
  adScriptCount: number;
  /** Isolated KVKK/GDPR/CMP cookie banner evaluation. */
  cookieBanner: CookieBannerMetrics;
  /** Number of auto-playing video elements started without user gesture. */
  autoplayVideoCount: number;
  /** Fraction `[0, 1]` of viewport height eaten by non-consent sticky/fixed header and footer chrome. */
  stickyChromeHeightRatio: number;
  /** Hard paywall or login wall detected; flagged neutrally and NOT penalized as ad clutter. */
  hasPaywall: boolean;

  // --- Security & Privacy (weight: 0.25) ---
  /** Final page loaded over HTTPS. */
  isHttps: boolean;
  /** Plain `http://` request redirects cleanly to `https://`. */
  redirectsHttpToHttps: boolean;
  /** Number of insecure HTTP subresources loaded on an HTTPS page. */
  mixedContentCount: number;
  /** Security response header flags. */
  headers: SecurityHeadersMetrics;
  /** Unique third-party tracker domains matched on initial load. */
  trackerDomainCount: number;
  /** Cookies dropped before any user interaction / consent. */
  preConsentCookieCount: number;

  // --- Speed & Performance (weight: 0.20) ---
  /** Largest Contentful Paint in milliseconds, or `null` if not observed. */
  lcpMs: number | null;
  /** Cumulative Layout Shift score, or `null` if not observed. */
  cls: number | null;
  /** Time to First Byte in milliseconds, or `null` if not observed. */
  ttfbMs: number | null;
  /** Total initial-load network transfer size in bytes. */
  transferBytes: number;
  /** Total initial-load HTTP request count. */
  requestCount: number;
  /** Total DOM node count after page settle. */
  domNodeCount: number;

  // --- Layout, Mobile & Accessibility (weight: 0.15) ---
  /** Viewport overflows horizontally (`scrollWidth > innerWidth + 2`). */
  hasHorizontalOverflow: boolean;
  /** `<meta name="viewport">` tag is present. */
  hasViewportMeta: boolean;
  /** `<html lang="...">` attribute is present and non-empty. */
  hasHtmlLang: boolean;
  /** Total `<img>` elements inspected. */
  totalImageCount: number;
  /** Count of `<img>` elements missing an `alt` attribute. */
  imagesMissingAltCount: number;
  /** Computed base body font size in pixels, or `null` if unavailable. */
  baseFontSizePx: number | null;
  /** Approximate body text WCAG contrast ratio (e.g. `4.5`), or `null` if unavailable. */
  bodyContrastRatio: number | null;
  /** Count of interactive tap targets smaller than `24px` (penalized on `mobile` viewport only). */
  smallTapTargetCount: number;
  /** Readable content area divided by ad visual area, or `null` if no ads / unavailable. */
  contentToAdRatio: number | null;
}

/**
 * Single transparent penalty deduction emitted by `scoreMetrics`.
 * `pointsDeducted` is always a positive number in `(0, cap]` so UI formulas
 * (`100 - sum(pointsDeducted)`) stay unambiguous across EN and TR locales.
 */
export interface PenaltyItem {
  category: ScoreCategory;
  /** Stable machine-readable penalty identifier. */
  code: string;
  /** Localization key matching `src/i18n/{en,tr}.ts` (e.g. `penalty.ads.ad_coverage`). */
  labelKey: string;
  /** Positive points deducted from the category base score of `100` (rounded to 1 decimal). */
  pointsDeducted: number;
  /** Maximum possible positive deduction for this rule. */
  cap: number;
  /** Measured input value that triggered this penalty. */
  measured: number | boolean;
  /** Unit descriptor for transparent rendering on `/s/[domain]` and `/metodoloji`. */
  unit?: 'ratio' | 'count' | 'ms' | 'bytes' | 'px' | 'bool' | 'score';
}

export interface ScoreBreakdown {
  scoringVersion: string;
  total: number;
  grade: Grade;
  categories: Record<ScoreCategory, number>;
  penalties: PenaltyItem[];
  hasPaywall: boolean;
}
