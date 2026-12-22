/**
 * Cloudflare Browser Run implementation of `ScannerEngine` backed by
 * `@cloudflare/playwright` (v1.5.x).
 *
 * Uses one lazily-acquired single-flight Browser Run session per engine instance
 * (reusing it across Desktop, Mobile, and OG card PNG renders) while isolating
 * every viewport in a fresh `BrowserContext`. Call `engine.close?.()` in a
 * `finally` block after a scan group finishes to release Browser Run billing immediately.
 */

import {
  launch,
  type APIResponse,
  type Browser,
  type BrowserContext,
  type Page,
} from '@cloudflare/playwright';

import type { RawPageMetrics, ViewportKind } from '../scoring/types.ts';
import {
  classifyCookieBanner,
  detectPaywallOrLoginWall,
  detectWafChallenge,
} from './detectors.ts';
import {
  classifyObservedRequests,
  createSingleFlightBrowserGetter,
  extractColoFromCfRay,
  getHeaderCaseInsensitive,
  handleGuardedRoute,
  isAllowedInlineScheme,
  MAX_REDIRECT_HOPS,
  probeHttp,
  REDIRECT_STATUSES,
  resolveEffectiveSecurityHeaders,
  VIEWPORT_CONFIGS,
  type BrowserLifecycleLike,
  type ClassifiedNetworkMetrics,
  type HttpSecurityProbe,
  type ObservedRequest,
  type RawPageProbe,
  type RouteGuardState,
  type RouteLike,
  type RouteRequestLike,
  type RouteResponseLike,
  type ScannerEngine,
} from './engine.ts';
import {
  computeUnionArea,
  computeUnionCoverageRatio,
  detectSideGutters,
} from './geometry.ts';
import { renderOgCardHtml, type OgCardInput } from './og-card.ts';
import {
  buildAnnotationsFromProbe,
  buildProbeScript,
  type DomProbeResult,
} from './probe-script.ts';
import { SsrfBlockedError, assertSafePublicUrl } from './ssrf.ts';

export {
  classifyObservedRequests,
  createSingleFlightBrowserGetter,
  handleGuardedRoute,
  resolveEffectiveSecurityHeaders,
  type BrowserLifecycleLike,
  type ClassifiedNetworkMetrics,
  type ObservedRequest,
  type RouteGuardState,
  type RouteLike,
  type RouteRequestLike,
  type RouteResponseLike,
};

/**
 * Minimal structural subset of Cloudflare's Browser Run `Fetcher` binding so
 * this module type-checks cleanly both with and without generated `wrangler types`.
 */
export interface BrowserBindingLike {
  fetch: typeof fetch;
}

const NAV_TIMEOUT_MS = 20_000;
const LOAD_WAIT_MS = 8_000;
const SETTLE_WAIT_MS = 3_500;
const SCREENSHOT_TIMEOUT_MS = 10_000;
const HTTP_UPGRADE_TIMEOUT_MS = 6_000;
const BROWSER_KEEP_ALIVE_MS = 60_000;

function extractHost(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/\.+$/, '');
  } catch {
    return '';
  }
}

function isTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  return err.name === 'TimeoutError' || /timeout/i.test(err.message);
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function toUint8Array(buf: Uint8Array): Uint8Array {
  return new Uint8Array(buf);
}

async function captureViewportScreenshot(page: Page): Promise<{
  bytes: Uint8Array | null;
  contentType: 'image/webp' | 'image/jpeg' | null;
}> {
  try {
    const webp = await page.screenshot({
      type: 'webp',
      quality: 75,
      fullPage: false,
      animations: 'disabled',
      timeout: SCREENSHOT_TIMEOUT_MS,
    });
    return { bytes: toUint8Array(webp), contentType: 'image/webp' };
  } catch {
    // Fall back to JPEG if WebP encoding is unavailable in the runtime build.
  }

  try {
    const jpeg = await page.screenshot({
      type: 'jpeg',
      quality: 75,
      fullPage: false,
      animations: 'disabled',
      timeout: SCREENSHOT_TIMEOUT_MS,
    });
    return { bytes: toUint8Array(jpeg), contentType: 'image/jpeg' };
  } catch {
    return { bytes: null, contentType: null };
  }
}

function toRecordHeaders(headers: Record<string, string>): Headers {
  const out = new Headers();
  for (const [key, value] of Object.entries(headers)) {
    out.set(key, value);
  }
  return out;
}

function hasAnyHeader(
  headers: Record<string, string> | null | undefined,
): headers is Record<string, string> {
  return Boolean(headers && Object.keys(headers).length > 0);
}

/**
 * Fallback `http:// -> https://` check executed via Browser Run's container
 * (`context.request`) rather than the Worker's fetcher so same-zone targets
 * (e.g. `ozanozdil.com`) are not penalized by Worker zone-loop limitations.
 */
async function checkHttpToHttpsRedirectViaContext(
  context: BrowserContext,
  targetUrl: string,
): Promise<boolean> {
  const httpStart = new URL(targetUrl);
  httpStart.protocol = 'http:';
  let currentUrl = assertSafePublicUrl(httpStart.toString()).toString();
  let method: 'HEAD' | 'GET' = 'HEAD';
  let retriedWithGet = false;

  for (let hops = 0; hops <= MAX_REDIRECT_HOPS; ) {
    let res: APIResponse | null = null;
    try {
      res = await context.request.fetch(currentUrl, {
        method,
        maxRedirects: 0,
        timeout: HTTP_UPGRADE_TIMEOUT_MS,
        headers: { 'User-Agent': VIEWPORT_CONFIGS.desktop.userAgent },
      });
    } catch (err) {
      if (err instanceof SsrfBlockedError) {
        throw err;
      }
      return false;
    }

    try {
      const status = res.status();
      const headers = res.headers();

      if (method === 'HEAD' && !retriedWithGet && (status === 405 || status === 501)) {
        retriedWithGet = true;
        method = 'GET';
        continue;
      }

      if (REDIRECT_STATUSES.has(status)) {
        const location = getHeaderCaseInsensitive(headers, 'location');
        if (!location) {
          return false;
        }
        if (hops >= MAX_REDIRECT_HOPS) {
          throw new SsrfBlockedError(`Too many redirects (max ${MAX_REDIRECT_HOPS})`);
        }
        let nextUrl: string;
        try {
          nextUrl = new URL(location, currentUrl).toString();
        } catch {
          throw new SsrfBlockedError('Invalid redirect Location header');
        }
        currentUrl = assertSafePublicUrl(nextUrl).toString();
        if (currentUrl.startsWith('https://')) {
          return true;
        }
        hops += 1;
        method = 'HEAD';
        retriedWithGet = false;
        continue;
      }

      const finalResUrl = typeof res.url === 'function' ? res.url() : '';
      if (currentUrl.startsWith('https://') || finalResUrl.startsWith('https://')) {
        return true;
      }
      console.warn(
        JSON.stringify({
          event: 'http_upgrade_false',
          target: currentUrl,
          status,
          resUrl: finalResUrl,
        }),
      );
      return false;
    } finally {
      await res.dispose().catch(() => undefined);
    }
  }

  return false;
}

function buildEmptyProbeFailure(
  viewport: ViewportKind,
  targetUrl: string,
  outcome: 'blocked_robots' | 'timeout' | 'error',
  durationMs: number,
  scanRegion: string | null,
  errorReason: string | null,
): RawPageProbe {
  return {
    viewport,
    targetUrl,
    finalUrl: null,
    httpStatus: null,
    outcome,
    errorReason,
    wafReason: null,
    scanRegion,
    metrics: null,
    annotations: [],
    screenshotBytes: null,
    screenshotContentType: null,
    durationMs,
  };
}

/**
 * Creates a `ScannerEngine` powered by Cloudflare Browser Run.
 *
 * @param browserBinding - `env.BROWSER` binding (`Fetcher` / `BrowserWorker`).
 * @param coloHint - Optional observed Worker edge colo (e.g. `request.cf.colo`).
 */
export function createBrowserRunEngine(
  browserBinding: BrowserBindingLike,
  coloHint?: string,
): ScannerEngine {
  const browserManager = createSingleFlightBrowserGetter<Browser>(() =>
    launch(browserBinding, { keep_alive: BROWSER_KEEP_ALIVE_MS }),
  );
  const httpCache = new Map<string, HttpSecurityProbe>();
  const httpUpgradeCache = new Map<string, boolean>();

  const cachedProbeHttp = async (url: string): Promise<HttpSecurityProbe> => {
    const validated = assertSafePublicUrl(url).toString();
    const cached = httpCache.get(validated);
    if (cached) {
      return cached;
    }
    const probe = await probeHttp(validated);
    if (probe.errorReason) {
      console.warn('[scanner] probeHttp error', {
        url: validated,
        errorReason: probe.errorReason,
      });
    }
    httpCache.set(validated, probe);
    return probe;
  };

  return {
    probeHttp: cachedProbeHttp,

    async scanPage(url: string, viewport: ViewportKind): Promise<RawPageProbe> {
      const startedAt = Date.now();
      const targetUrl = assertSafePublicUrl(url).toString();
      const httpProbe = await cachedProbeHttp(targetUrl);

      if (httpProbe.robotsBlocked) {
        return buildEmptyProbeFailure(
          viewport,
          targetUrl,
          'blocked_robots',
          Date.now() - startedAt,
          coloHint ?? httpProbe.cfRayColo,
          'robots_txt_disallow',
        );
      }

      let startUrl = targetUrl;
      if (!httpProbe.errorReason && httpProbe.finalUrl) {
        try {
          startUrl = assertSafePublicUrl(httpProbe.finalUrl).toString();
        } catch (err) {
          if (err instanceof SsrfBlockedError) {
            throw err;
          }
          startUrl = targetUrl;
        }
      }

      const vpConfig = VIEWPORT_CONFIGS[viewport];
      let context: BrowserContext | null = null;
      const routeState: RouteGuardState = {
        maxRedirects: MAX_REDIRECT_HOPS,
        hopCounts: new Map<string, number>(),
        mainFrameSsrfError: null,
        mainFrameFinalUrl: null,
        mainFrameStatus: null,
        mainFrameHeaders: null,
      };

      try {
        const browser = await browserManager.get();
        context = await browser.newContext({
          viewport: { width: vpConfig.width, height: vpConfig.height },
          deviceScaleFactor: 1,
          isMobile: vpConfig.isMobile,
          hasTouch: vpConfig.hasTouch,
          userAgent: vpConfig.userAgent,
        });

        const page = await context.newPage();
        page.setDefaultTimeout(NAV_TIMEOUT_MS);
        const mainFrame = page.mainFrame();

        routeState.isMainFrameRequest = (req) => {
          const pwReq = req as { frame?: () => unknown };
          return (
            req.isNavigationRequest() &&
            req.resourceType() === 'document' &&
            (typeof pwReq.frame !== 'function' || pwReq.frame() === mainFrame)
          );
        };

        // Guard every outbound request and every 3xx redirect hop against SSRF.
        await context.route('**/*', (route) => handleGuardedRoute<APIResponse>(route, routeState));

        const targetHost = extractHost(targetUrl);
        let transferBytes = 0;
        const observedRequests: ObservedRequest[] = [];
        const sizePromises: Promise<void>[] = [];

        page.on('request', (req) => {
          const reqUrl = req.url();
          if (isAllowedInlineScheme(reqUrl)) {
            return;
          }
          observedRequests.push({
            url: reqUrl,
            resourceType: req.resourceType(),
            isNavigationMainFrame:
              req.isNavigationRequest() && req.frame() === mainFrame,
          });
        });

        page.on('response', (res) => {
          const resUrl = res.url();
          if (isAllowedInlineScheme(resUrl)) {
            return;
          }
          const req = res.request();
          sizePromises.push(
            req
              .sizes()
              .then((sizes) => {
                const body = sizes.responseBodySize > 0 ? sizes.responseBodySize : 0;
                const hdr = sizes.responseHeadersSize > 0 ? sizes.responseHeadersSize : 0;
                transferBytes += body + hdr;
              })
              .catch(() => {
                const cl = Number(res.headers()['content-length'] ?? '0');
                if (Number.isFinite(cl) && cl > 0) {
                  transferBytes += cl;
                }
              }),
          );
        });

        const mainResponse = await page.goto(startUrl, {
          waitUntil: 'domcontentloaded',
          timeout: NAV_TIMEOUT_MS,
        });

        if (routeState.mainFrameSsrfError) {
          throw routeState.mainFrameSsrfError;
        }

        await Promise.race([
          page.waitForLoadState('load').catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, LOAD_WAIT_MS)),
        ]);
        await page.waitForTimeout(SETTLE_WAIT_MS);
        await Promise.race([
          Promise.allSettled(sizePromises),
          new Promise<void>((resolve) => setTimeout(resolve, 1_500)),
        ]);

        if (routeState.mainFrameSsrfError) {
          throw routeState.mainFrameSsrfError;
        }

        const finalUrl = routeState.mainFrameFinalUrl ?? page.url();
        assertSafePublicUrl(finalUrl);
        const pageIsHttps = finalUrl.startsWith('https://');
        const networkMetrics = classifyObservedRequests(observedRequests, finalUrl);

        const mainHeadersRecord = mainResponse ? mainResponse.headers() : null;
        const effectiveHeadersRecord = hasAnyHeader(routeState.mainFrameHeaders)
          ? routeState.mainFrameHeaders
          : hasAnyHeader(mainHeadersRecord)
            ? mainHeadersRecord
            : null;
        const httpStatus =
          routeState.mainFrameStatus ??
          (mainResponse ? mainResponse.status() : httpProbe.httpStatus);
        const responseHeaders = effectiveHeadersRecord
          ? toRecordHeaders(effectiveHeadersRecord)
          : null;
        const scanRegion =
          coloHint ??
          (responseHeaders ? extractColoFromCfRay(responseHeaders.get('cf-ray')) : null) ??
          httpProbe.cfRayColo;
        const headers = resolveEffectiveSecurityHeaders(
          routeState.mainFrameHeaders,
          mainHeadersRecord,
          httpProbe.headers,
        );

        const probeScript = buildProbeScript({
          viewport,
          viewportWidth: vpConfig.width,
          viewportHeight: vpConfig.height,
          pageHost: extractHost(finalUrl) || targetHost,
        });
        const dom = (await page.evaluate(probeScript)) as DomProbeResult;

        const wafReason = detectWafChallenge({
          status: httpStatus,
          title: dom.title,
          bodySnippet: dom.bodySnippet,
          hasChallengeDom: dom.hasChallengeDom,
        });

        if (wafReason) {
          return {
            viewport,
            targetUrl,
            finalUrl,
            httpStatus,
            outcome: 'blocked_waf',
            errorReason: wafReason,
            wafReason,
            scanRegion,
            metrics: null,
            annotations: [],
            screenshotBytes: null,
            screenshotContentType: null,
            durationMs: Date.now() - startedAt,
          };
        }

        if (httpStatus >= 300 && httpStatus < 400) {
          return {
            viewport,
            targetUrl,
            finalUrl,
            httpStatus,
            outcome: httpProbe.wafReason ? 'blocked_waf' : 'error',
            errorReason: httpProbe.wafReason ?? `unfollowed_redirect_${httpStatus}`,
            wafReason: httpProbe.wafReason,
            scanRegion,
            metrics: null,
            annotations: [],
            screenshotBytes: null,
            screenshotContentType: null,
            durationMs: Date.now() - startedAt,
          };
        }

        const vpSize = { width: vpConfig.width, height: vpConfig.height };
        const sideGutters = detectSideGutters(dom.fixedCandidates, vpSize.width, vpSize.height);

        // Strictly exclude cookie/consent banners from non-consent ad coverage union.
        const adUnionRects = [
          ...dom.adRects,
          ...dom.stickyBannerRects,
          ...dom.interstitialRects,
          ...sideGutters,
        ];
        const adCoverageRatio = computeUnionCoverageRatio(adUnionRects, vpSize);
        const adArea = computeUnionArea(adUnionRects, vpSize);
        const contentToAdRatio = adArea > 0 ? round2(dom.readableContentArea / adArea) : null;

        const cookies = await context.cookies();
        const adScriptCount = Math.max(networkMetrics.networkAdScriptCount, dom.inlineAdScriptCount);
        const isZeroTrackingSite =
          networkMetrics.trackerDomains.length === 0 &&
          cookies.length === 0 &&
          adScriptCount === 0 &&
          dom.adIframeCount === 0;

        const cookieAreaRatio = dom.cookieBanner.present
          ? computeUnionCoverageRatio(dom.cookieBanner.rects, vpSize)
          : 0;
        const cookieClass = dom.cookieBanner.present
          ? classifyCookieBanner({
              text: dom.cookieBanner.text,
              areaRatio: cookieAreaRatio,
              hasRejectButton: dom.cookieBanner.hasRejectButton,
              rejectProminenceOk: dom.cookieBanner.rejectProminenceOk,
              hasCloseButton: dom.cookieBanner.hasCloseButton,
              blocksScroll: dom.cookieBanner.blocksScroll,
              isZeroTrackingSite,
            })
          : null;

        const paywallOverlayCoverage = computeUnionCoverageRatio(dom.paywall.overlayRects, vpSize);
        const paywallKind = detectPaywallOrLoginWall({
          jsonLdAccessible: dom.paywall.jsonLdAccessible,
          overlayCoverage: paywallOverlayCoverage,
          visibleWordCount: dom.paywall.visibleWordCount,
          hasPaywallMarkers: dom.paywall.hasPaywallMarkers,
          hasLoginForm: dom.paywall.hasLoginForm,
        });

        let redirectsHttpToHttps =
          httpProbe.redirectsHttpToHttps || (targetUrl.startsWith('http://') && pageIsHttps);
        if (!redirectsHttpToHttps && pageIsHttps) {
          const cachedUpgrade = httpUpgradeCache.get(targetUrl);
          if (cachedUpgrade !== undefined) {
            redirectsHttpToHttps = cachedUpgrade;
          } else {
            redirectsHttpToHttps = await checkHttpToHttpsRedirectViaContext(context, targetUrl);
            httpUpgradeCache.set(targetUrl, redirectsHttpToHttps);
          }
        }
        const metrics: RawPageMetrics = {
          viewport,
          adCoverageRatio,
          hasInterstitial: dom.interstitialRects.length > 0,
          hasSideGutters: sideGutters.length > 0,
          adIframeCount: dom.adIframeCount,
          adScriptCount,
          cookieBanner: dom.cookieBanner.present
            ? {
                present: true,
                hasRejectButton: dom.cookieBanner.hasRejectButton,
                isBlockingOrOversized: cookieClass?.isDarkPattern ?? false,
                coverageRatio: cookieAreaRatio,
                hasCloseButton: dom.cookieBanner.hasCloseButton,
                blocksScroll: dom.cookieBanner.blocksScroll,
              }
            : {
                present: false,
                hasRejectButton: false,
                isBlockingOrOversized: false,
              },
          autoplayVideoCount: dom.autoplayRects.length,
          stickyChromeHeightRatio: dom.stickyChromeHeightRatio,
          hasPaywall: paywallKind !== null,
          isHttps: pageIsHttps,
          redirectsHttpToHttps,
          mixedContentCount: Math.max(
            networkMetrics.networkMixedContentCount,
            dom.domMixedContentCount,
          ),
          headers,
          trackerDomainCount: networkMetrics.trackerDomains.length,
          preConsentCookieCount: cookies.length,
          lcpMs: dom.lcpMs,
          cls: dom.cls,
          ttfbMs: dom.ttfbMs,
          transferBytes,
          requestCount: networkMetrics.requestCount,
          domNodeCount: dom.domNodeCount,
          hasHorizontalOverflow: dom.hasHorizontalOverflow,
          hasViewportMeta: dom.hasViewportMeta,
          hasHtmlLang: dom.hasHtmlLang,
          totalImageCount: dom.totalImageCount,
          imagesMissingAltCount: dom.imagesMissingAltCount,
          baseFontSizePx: dom.baseFontSizePx,
          bodyContrastRatio: dom.bodyContrastRatio,
          smallTapTargetCount: dom.smallTapTargetCount,
          contentToAdRatio,
        };

        const annotations = buildAnnotationsFromProbe(
          {
            sideGutters,
            adRects: dom.adRects,
            stickyBannerRects: dom.stickyBannerRects,
            interstitialRects: dom.interstitialRects,
            cookieRects: dom.cookieBanner.rects,
            autoplayRects: dom.autoplayRects,
          },
          vpSize,
        );

        const screenshot = await captureViewportScreenshot(page);

        return {
          viewport,
          targetUrl,
          finalUrl,
          httpStatus,
          outcome: paywallKind ?? 'ok',
          errorReason: null,
          wafReason: null,
          scanRegion,
          metrics,
          annotations,
          screenshotBytes: screenshot.bytes,
          screenshotContentType: screenshot.contentType,
          durationMs: Date.now() - startedAt,
        };
      } catch (err) {
        if (routeState.mainFrameSsrfError) {
          throw routeState.mainFrameSsrfError;
        }
        if (err instanceof SsrfBlockedError) {
          throw err;
        }
        const message = err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300);
        return buildEmptyProbeFailure(
          viewport,
          targetUrl,
          isTimeoutError(err) ? 'timeout' : 'error',
          Date.now() - startedAt,
          coloHint ?? httpProbe.cfRayColo,
          message,
        );
      } finally {
        if (context) {
          await context.close().catch(() => undefined);
        }
      }
    },

    async renderOgPng(input: OgCardInput): Promise<Uint8Array> {
      const browser = await browserManager.get();
      let context: BrowserContext | null = null;
      try {
        context = await browser.newContext({
          viewport: { width: 1200, height: 630 },
          deviceScaleFactor: 1,
        });
        await context.route('**/*', (route) => route.abort('blockedbyclient'));
        const page = await context.newPage();
        await page.setContent(renderOgCardHtml(input), {
          waitUntil: 'load',
          timeout: SCREENSHOT_TIMEOUT_MS,
        });
        const png = await page.screenshot({
          type: 'png',
          fullPage: false,
          animations: 'disabled',
          timeout: SCREENSHOT_TIMEOUT_MS,
        });
        return toUint8Array(png);
      } finally {
        if (context) {
          await context.close().catch(() => undefined);
        }
      }
    },

    async close(): Promise<void> {
      await browserManager.close();
    },
  };
}
