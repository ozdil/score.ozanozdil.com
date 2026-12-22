/**
 * Cloudflare Browser Run implementation of `ScannerEngine` backed by
 * `@cloudflare/playwright` (v1.5.x).
 *
 * Uses one lazily-acquired Browser Run session per engine instance (reusing it
 * across Desktop, Mobile, and OG card PNG renders) while isolating every
 * viewport in a fresh `BrowserContext`. Call `engine.close?.()` in a `finally`
 * block after a scan group finishes to release Browser Run billing immediately.
 */

import { launch, type Browser, type BrowserContext, type Page } from '@cloudflare/playwright';

import type { RawPageMetrics, ViewportKind } from '../scoring/types.ts';
import {
  classifyCookieBanner,
  detectPaywallOrLoginWall,
  detectWafChallenge,
  matchHostClassification,
} from './detectors.ts';
import {
  extractColoFromCfRay,
  parseSecurityHeaders,
  probeHttp,
  VIEWPORT_CONFIGS,
  type HttpSecurityProbe,
  type RawPageProbe,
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
const BROWSER_KEEP_ALIVE_MS = 60_000;

function extractHost(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/\.+$/, '');
  } catch {
    return '';
  }
}

function isSameOrSubdomain(host: string, root: string): boolean {
  return Boolean(host && root && (host === root || host.endsWith(`.${root}`)));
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
  let activeBrowser: Browser | null = null;
  const httpCache = new Map<string, HttpSecurityProbe>();

  const getBrowser = async (): Promise<Browser> => {
    if (activeBrowser && activeBrowser.isConnected()) {
      return activeBrowser;
    }
    activeBrowser = await launch(browserBinding, { keep_alive: BROWSER_KEEP_ALIVE_MS });
    return activeBrowser;
  };

  const cachedProbeHttp = async (url: string): Promise<HttpSecurityProbe> => {
    const validated = assertSafePublicUrl(url).toString();
    const cached = httpCache.get(validated);
    if (cached) {
      return cached;
    }
    const probe = await probeHttp(validated);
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

      const vpConfig = VIEWPORT_CONFIGS[viewport];
      let context: BrowserContext | null = null;

      try {
        const browser = await getBrowser();
        context = await browser.newContext({
          viewport: { width: vpConfig.width, height: vpConfig.height },
          deviceScaleFactor: 1,
          isMobile: vpConfig.isMobile,
          hasTouch: vpConfig.hasTouch,
          userAgent: vpConfig.userAgent,
        });

        // Guard every outbound Browser Run request against SSRF and disallowed schemes.
        await context.route('**/*', (route) => {
          const reqUrl = route.request().url();
          if (
            reqUrl.startsWith('data:') ||
            reqUrl.startsWith('blob:') ||
            reqUrl.startsWith('about:')
          ) {
            return route.continue();
          }
          try {
            assertSafePublicUrl(reqUrl);
            return route.continue();
          } catch {
            return route.abort('blockedbyclient');
          }
        });

        const page = await context.newPage();
        page.setDefaultTimeout(NAV_TIMEOUT_MS);

        const targetHost = extractHost(targetUrl);
        let requestCount = 0;
        let transferBytes = 0;
        let networkAdScriptCount = 0;
        let networkMixedContentCount = 0;
        const trackerDomains = new Set<string>();
        let pageIsHttps = targetUrl.startsWith('https://');
        const sizePromises: Promise<void>[] = [];

        page.on('request', (req) => {
          const reqUrl = req.url();
          if (
            reqUrl.startsWith('data:') ||
            reqUrl.startsWith('blob:') ||
            reqUrl.startsWith('about:')
          ) {
            return;
          }
          requestCount += 1;
          if (pageIsHttps && reqUrl.startsWith('http://')) {
            networkMixedContentCount += 1;
          }
          const reqHost = extractHost(reqUrl);
          if (!reqHost) {
            return;
          }
          const match = matchHostClassification(reqHost);
          if (!match) {
            return;
          }
          if (match.kind === 'ad') {
            networkAdScriptCount += 1;
          } else if (!isSameOrSubdomain(reqHost, targetHost)) {
            trackerDomains.add(match.matchedDomain);
          }
        });

        page.on('response', (res) => {
          const resUrl = res.url();
          if (
            resUrl.startsWith('data:') ||
            resUrl.startsWith('blob:') ||
            resUrl.startsWith('about:')
          ) {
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

        const mainResponse = await page.goto(targetUrl, {
          waitUntil: 'domcontentloaded',
          timeout: NAV_TIMEOUT_MS,
        });

        await Promise.race([
          page.waitForLoadState('load').catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, LOAD_WAIT_MS)),
        ]);
        await page.waitForTimeout(SETTLE_WAIT_MS);
        await Promise.race([
          Promise.allSettled(sizePromises),
          new Promise<void>((resolve) => setTimeout(resolve, 1_500)),
        ]);

        const finalUrl = page.url();
        assertSafePublicUrl(finalUrl);
        pageIsHttps = finalUrl.startsWith('https://');

        const httpStatus = mainResponse ? mainResponse.status() : httpProbe.httpStatus;
        const responseHeaders = mainResponse
          ? toRecordHeaders(mainResponse.headers())
          : null;
        const scanRegion =
          coloHint ??
          (responseHeaders ? extractColoFromCfRay(responseHeaders.get('cf-ray')) : null) ??
          httpProbe.cfRayColo;
        const headers = responseHeaders
          ? parseSecurityHeaders(responseHeaders)
          : httpProbe.headers;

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

        const cookies = await context.cookies();
        const metrics: RawPageMetrics = {
          viewport,
          adCoverageRatio,
          hasInterstitial: dom.interstitialRects.length > 0,
          hasSideGutters: sideGutters.length > 0,
          adIframeCount: dom.adIframeCount,
          adScriptCount: Math.max(networkAdScriptCount, dom.inlineAdScriptCount),
          cookieBanner: dom.cookieBanner.present
            ? {
                present: true,
                hasRejectButton: dom.cookieBanner.hasRejectButton,
                isBlockingOrOversized: cookieClass?.isDarkPattern ?? false,
                coverageRatio: cookieAreaRatio,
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
          redirectsHttpToHttps:
            httpProbe.redirectsHttpToHttps || (targetUrl.startsWith('http://') && pageIsHttps),
          mixedContentCount: Math.max(networkMixedContentCount, dom.domMixedContentCount),
          headers,
          trackerDomainCount: trackerDomains.size,
          preConsentCookieCount: cookies.length,
          lcpMs: dom.lcpMs,
          cls: dom.cls,
          ttfbMs: dom.ttfbMs,
          transferBytes,
          requestCount,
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
      const browser = await getBrowser();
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
      if (activeBrowser) {
        const toClose = activeBrowser;
        activeBrowser = null;
        await toClose.close().catch(() => undefined);
      }
    },
  };
}
