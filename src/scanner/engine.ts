/**
 * Scanner engine interface, shared probe types, and pure Web-API HTTP header
 * / `robots.txt` / HTTPS-redirect probe helpers.
 */

import type { AnnotationKind, ScanAnnotation, ScanOutcome } from '../lib/types.ts';
import type {
  RawPageMetrics,
  SecurityHeadersMetrics,
  ViewportKind,
} from '../scoring/types.ts';
import {
  STANDARD_CHROME_UA_DESKTOP,
  STANDARD_CHROME_UA_MOBILE,
} from './blocklists.ts';
import { detectWafChallenge, matchHostClassification } from './detectors.ts';
import type { OgCardInput } from './og-card.ts';
import { isBlockedByRobotsTxt } from './robots.ts';
import { SsrfBlockedError, assertSafePublicUrl, safeFetchWithRedirects } from './ssrf.ts';

export type {
  AnnotationKind,
  OgCardInput,
  RawPageMetrics,
  ScanOutcome,
  SecurityHeadersMetrics,
  ViewportKind,
};

export type Annotation = ScanAnnotation;

export interface ViewportConfig {
  width: number;
  height: number;
  userAgent: string;
  isMobile: boolean;
  hasTouch: boolean;
}

export const VIEWPORT_CONFIGS: Readonly<Record<ViewportKind, ViewportConfig>> = {
  desktop: {
    width: 1440,
    height: 900,
    userAgent: STANDARD_CHROME_UA_DESKTOP,
    isMobile: false,
    hasTouch: false,
  },
  mobile: {
    width: 390,
    height: 844,
    userAgent: STANDARD_CHROME_UA_MOBILE,
    isMobile: true,
    hasTouch: true,
  },
};

export interface HttpSecurityProbe {
  requestedUrl: string;
  finalUrl: string;
  httpStatus: number;
  isHttps: boolean;
  redirectsHttpToHttps: boolean;
  headers: SecurityHeadersMetrics;
  redirectChain: string[];
  robotsBlocked: boolean;
  wafReason: string | null;
  cfRayColo: string | null;
  errorReason: string | null;
}

export interface RawPageProbe {
  viewport: ViewportKind;
  targetUrl: string;
  finalUrl: string | null;
  httpStatus: number | null;
  outcome: ScanOutcome;
  errorReason: string | null;
  wafReason: string | null;
  scanRegion: string | null;
  metrics: RawPageMetrics | null;
  annotations: Annotation[];
  screenshotBytes: Uint8Array | null;
  screenshotContentType: 'image/webp' | 'image/jpeg' | 'image/png' | null;
  durationMs: number;
}

export interface ScannerEngine {
  probeHttp(url: string): Promise<HttpSecurityProbe>;
  scanPage(url: string, viewport: ViewportKind): Promise<RawPageProbe>;
  renderOgPng(input: OgCardInput): Promise<Uint8Array>;
  close?(): Promise<void>;
}

const MAX_SNIPPET_BYTES = 16 * 1024;
const MAX_ROBOTS_BYTES = 64 * 1024;
const ROBOTS_TIMEOUT_MS = 5_000;
const FRAME_ANCESTORS_RE = /(?:^|[;,])\s*frame-ancestors\b/i;
const NOSNIFF_RE = /\bnosniff\b/i;
const TITLE_RE = /<title[^>]*>([\s\S]*?)<\/title>/i;
const CF_RAY_COLO_RE = /-([A-Za-z]{3})$/;

function emptySecurityHeaders(): SecurityHeadersMetrics {
  return {
    hsts: false,
    csp: false,
    xContentTypeOptions: false,
    xFrameOptions: false,
    referrerPolicy: false,
    permissionsPolicy: false,
  };
}

/** Parses the six evaluated HTTP security headers from a `Headers` instance. */
export function parseSecurityHeaders(headers: Headers): SecurityHeadersMetrics {
  const hsts = (headers.get('strict-transport-security') ?? '').trim();
  const csp = (headers.get('content-security-policy') ?? '').trim();
  const xcto = (headers.get('x-content-type-options') ?? '').trim();
  const xfo = (headers.get('x-frame-options') ?? '').trim();
  const referrer = (headers.get('referrer-policy') ?? '').trim();
  const permissions = (headers.get('permissions-policy') ?? '').trim();

  return {
    hsts: hsts.length > 0,
    csp: csp.length > 0,
    xContentTypeOptions: NOSNIFF_RE.test(xcto),
    xFrameOptions: xfo.length > 0 || FRAME_ANCESTORS_RE.test(csp),
    referrerPolicy: referrer.length > 0,
    permissionsPolicy: permissions.length > 0,
  };
}

/** Extracts the 3-letter Cloudflare edge colo code from a `cf-ray` header. */
export function extractColoFromCfRay(cfRay: string | null): string | null {
  if (!cfRay) {
    return null;
  }
  const match = CF_RAY_COLO_RE.exec(cfRay.trim());
  return match ? match[1].toUpperCase() : null;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    return '';
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = '';
  try {
    while (total < maxBytes) {
      const { value, done } = await reader.read();
      if (done || !value) {
        break;
      }
      const slice =
        total + value.byteLength > maxBytes
          ? value.subarray(0, maxBytes - total)
          : value;
      text += decoder.decode(slice, { stream: true });
      total += slice.byteLength;
    }
    text += decoder.decode();
  } catch {
    // Ignore stream truncation errors after reading partial text.
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore cancel errors.
    }
  }
  return text;
}

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Ignore body cancellation failures.
  }
}

async function checkRobotsOptOut(
  targetUrl: URL,
  fetchImpl: typeof fetch,
): Promise<boolean> {
  const robotsUrl = new URL('/robots.txt', targetUrl.origin).toString();
  try {
    const res = await safeFetchWithRedirects(
      robotsUrl,
      {
        method: 'GET',
        headers: { 'User-Agent': 'OzanScoreBot' },
        signal: AbortSignal.timeout(ROBOTS_TIMEOUT_MS),
      },
      fetchImpl,
    );
    if (res.response.status !== 200) {
      await cancelBody(res.response);
      return false;
    }
    const text = await readBoundedText(res.response, MAX_ROBOTS_BYTES);
    return isBlockedByRobotsTxt(text, `${targetUrl.pathname}${targetUrl.search}`, 'OzanScoreBot');
  } catch (err) {
    if (err instanceof SsrfBlockedError) {
      throw err;
    }
    return false;
  }
}

async function checkHttpToHttpsRedirect(
  targetUrl: URL,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<boolean> {
  const httpUrl = new URL(targetUrl.toString());
  httpUrl.protocol = 'http:';
  try {
    const headRes = await safeFetchWithRedirects(
      httpUrl.toString(),
      {
        method: 'HEAD',
        headers: { 'User-Agent': STANDARD_CHROME_UA_DESKTOP },
        signal: AbortSignal.timeout(timeoutMs),
      },
      fetchImpl,
    );
    await cancelBody(headRes.response);
    if (headRes.response.status === 405 || headRes.response.status === 501) {
      const getRes = await safeFetchWithRedirects(
        httpUrl.toString(),
        {
          method: 'GET',
          headers: { 'User-Agent': STANDARD_CHROME_UA_DESKTOP },
          signal: AbortSignal.timeout(timeoutMs),
        },
        fetchImpl,
      );
      await cancelBody(getRes.response);
      return getRes.upgradedToHttps;
    }
    return headRes.upgradedToHttps;
  } catch (err) {
    if (err instanceof SsrfBlockedError) {
      throw err;
    }
    return false;
  }
}

function formatErrorReason(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.slice(0, 300);
}

/**
 * Probes `robots.txt` opt-out (`OzanScoreBot`), HTTP security headers,
 * `http:// → https://` redirect enforcement, `cf-ray` colo, and WAF hints.
 *
 * Always rethrows `SsrfBlockedError` so disallowed targets never advance to Browser Run.
 */
export async function probeHttp(
  url: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 10_000,
): Promise<HttpSecurityProbe> {
  const parsed = assertSafePublicUrl(url);
  const robotsBlocked = await checkRobotsOptOut(parsed, fetchImpl);

  if (robotsBlocked) {
    return {
      requestedUrl: parsed.toString(),
      finalUrl: parsed.toString(),
      httpStatus: 0,
      isHttps: parsed.protocol === 'https:',
      redirectsHttpToHttps: false,
      headers: emptySecurityHeaders(),
      redirectChain: [],
      robotsBlocked: true,
      wafReason: null,
      cfRayColo: null,
      errorReason: null,
    };
  }

  try {
    const mainResult = await safeFetchWithRedirects(
      parsed.toString(),
      {
        method: 'GET',
        headers: {
          'User-Agent': STANDARD_CHROME_UA_DESKTOP,
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        },
        signal: AbortSignal.timeout(timeoutMs),
      },
      fetchImpl,
    );

    const status = mainResult.response.status;
    const isHttps = mainResult.finalUrl.startsWith('https://');
    const contentType = (mainResult.response.headers.get('content-type') ?? '').toLowerCase();
    const shouldReadSnippet =
      status === 403 || status === 429 || status === 503 || contentType.includes('html');

    let snippet = '';
    if (shouldReadSnippet) {
      snippet = await readBoundedText(mainResult.response, MAX_SNIPPET_BYTES);
    } else {
      await cancelBody(mainResult.response);
    }

    const titleMatch = TITLE_RE.exec(snippet);
    const title = titleMatch ? titleMatch[1].trim() : '';
    const hasChallengeDom =
      /cf-challenge|challenge-platform|px-captcha|geo\.captcha-delivery\.com/i.test(snippet);
    const wafReason = detectWafChallenge({
      status,
      title,
      bodySnippet: snippet,
      hasChallengeDom,
    });

    const redirectsHttpToHttps = isHttps
      ? parsed.protocol === 'http:'
        ? mainResult.upgradedToHttps
        : await checkHttpToHttpsRedirect(parsed, fetchImpl, timeoutMs)
      : false;

    return {
      requestedUrl: parsed.toString(),
      finalUrl: mainResult.finalUrl,
      httpStatus: status,
      isHttps,
      redirectsHttpToHttps,
      headers: parseSecurityHeaders(mainResult.response.headers),
      redirectChain: mainResult.redirectChain,
      robotsBlocked: false,
      wafReason,
      cfRayColo: extractColoFromCfRay(mainResult.response.headers.get('cf-ray')),
      errorReason: null,
    };
  } catch (err) {
    if (err instanceof SsrfBlockedError) {
      throw err;
    }
    return {
      requestedUrl: parsed.toString(),
      finalUrl: parsed.toString(),
      httpStatus: 0,
      isHttps: parsed.protocol === 'https:',
      redirectsHttpToHttps: false,
      headers: emptySecurityHeaders(),
      redirectChain: [],
      robotsBlocked: false,
      wafReason: null,
      cfRayColo: null,
      errorReason: formatErrorReason(err),
    };
  }
}

export interface BrowserLifecycleLike {
  isConnected(): boolean;
  close(): Promise<void>;
}

export interface RouteResponseLike {
  status(): number;
  headers(): Record<string, string>;
  dispose?: () => Promise<void>;
}

export interface RouteRequestLike {
  url(): string;
  resourceType(): string;
  isNavigationRequest(): boolean;
  redirectedFrom(): RouteRequestLike | null;
  method?: () => string;
  headers?: () => Record<string, string>;
}

export interface RouteFetchOptions {
  url?: string;
  maxRedirects?: number;
  method?: string;
  headers?: Record<string, string>;
}

export interface RouteLike<TResponse extends RouteResponseLike = RouteResponseLike> {
  request(): RouteRequestLike;
  continue(): Promise<void>;
  abort(errorCode?: string): Promise<void>;
  fetch(options?: RouteFetchOptions): Promise<TResponse>;
  fulfill(options: { response: TResponse }): Promise<void>;
}

export interface RouteGuardState {
  maxRedirects: number;
  hopCounts: Map<string, number>;
  mainFrameSsrfError: SsrfBlockedError | null;
  isMainFrameRequest?: (request: RouteRequestLike) => boolean;
  mainFrameFinalUrl?: string | null;
  mainFrameStatus?: number | null;
  mainFrameHeaders?: Record<string, string> | null;
}

export interface ObservedRequest {
  url: string;
  resourceType: string;
  isNavigationMainFrame: boolean;
}

export interface ClassifiedNetworkMetrics {
  requestCount: number;
  networkAdScriptCount: number;
  networkMixedContentCount: number;
  trackerDomains: string[];
}

export const MAX_REDIRECT_HOPS = 5;
export const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const REDIRECT_GET_STRIPPED_HEADERS = new Set([
  'content-encoding',
  'content-language',
  'content-length',
  'content-location',
  'content-type',
]);

export function isAllowedInlineScheme(url: string): boolean {
  return url.startsWith('data:') || url.startsWith('blob:') || url.startsWith('about:');
}

function hasAnyHeader(
  headers: Record<string, string> | null | undefined,
): headers is Record<string, string> {
  return Boolean(headers && Object.keys(headers).length > 0);
}

/**
 * Selects the highest-priority non-empty header map (`routeHeaders`, then
 * `mainHeaders`), parses its security headers, and falls back to `probeHeaders`
 * when neither Browser Run response object provided any headers.
 */
export function resolveEffectiveSecurityHeaders(
  routeHeaders: Record<string, string> | null | undefined,
  mainHeaders: Record<string, string> | null | undefined,
  probeHeaders: SecurityHeadersMetrics,
): SecurityHeadersMetrics {
  const effective = hasAnyHeader(routeHeaders)
    ? routeHeaders
    : hasAnyHeader(mainHeaders)
      ? mainHeaders
      : null;
  if (!effective) {
    return probeHeaders;
  }
  const parsed = new Headers();
  for (const [key, value] of Object.entries(effective)) {
    parsed.set(key, value);
  }
  return parseSecurityHeaders(parsed);
}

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

export function getHeaderCaseInsensitive(
  headers: Record<string, string>,
  targetName: string,
): string | null {
  const lowerTarget = targetName.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lowerTarget) {
      return value;
    }
  }
  return null;
}

function countRedirectChainHops(request: RouteRequestLike): number {
  let hops = 0;
  let current = request.redirectedFrom();
  const seen = new Set<RouteRequestLike>();
  while (current && !seen.has(current) && hops <= MAX_REDIRECT_HOPS + 2) {
    seen.add(current);
    hops += 1;
    current = current.redirectedFrom();
  }
  return hops;
}

async function safeAbort<TResponse extends RouteResponseLike>(
  route: RouteLike<TResponse>,
  errorCode: string,
): Promise<void> {
  try {
    await route.abort(errorCode);
  } catch {
    // Ignore errors when the context/page closes while a route is in flight.
  }
}

async function safeContinue<TResponse extends RouteResponseLike>(
  route: RouteLike<TResponse>,
): Promise<void> {
  try {
    await route.continue();
  } catch {
    // Ignore errors when the context/page closes while a route is in flight.
  }
}

async function safeFulfill<TResponse extends RouteResponseLike>(
  route: RouteLike<TResponse>,
  response: TResponse,
): Promise<void> {
  try {
    await route.fulfill({ response });
  } catch {
    // Ignore errors when the context/page closes while a route is in flight.
  }
}

async function safeDispose(response: RouteResponseLike | null): Promise<void> {
  if (!response?.dispose) {
    return;
  }
  try {
    await response.dispose();
  } catch {
    // Ignore disposal errors.
  }
}

function resolveRedirectMethod(status: number, currentMethod: string | undefined): string | undefined {
  if (!currentMethod) {
    return undefined;
  }
  if (status === 303 && currentMethod !== 'GET' && currentMethod !== 'HEAD') {
    return 'GET';
  }
  if ((status === 301 || status === 302) && currentMethod === 'POST') {
    return 'GET';
  }
  return currentMethod;
}

function buildRedirectHeaders(
  rawHeaders: Record<string, string>,
  stripAuthorization: boolean,
  methodChangedToGet: boolean,
): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  let changed = false;
  for (const [key, value] of Object.entries(rawHeaders)) {
    const lower = key.toLowerCase();
    if (lower === 'host' || lower === 'cookie') {
      changed = true;
      continue;
    }
    if (stripAuthorization && lower === 'authorization') {
      changed = true;
      continue;
    }
    if (methodChangedToGet && REDIRECT_GET_STRIPPED_HEADERS.has(lower)) {
      changed = true;
      continue;
    }
    out[key] = value;
  }
  return changed ? out : undefined;
}

function getOrigin(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * Intercepts a Browser Run request with manual redirect validation (`maxRedirects: 0`),
 * enforcing `assertSafePublicUrl` on both the initial target and every 3xx `Location`
 * hop up to `state.maxRedirects`. Follows validated redirects inside the route handler
 * rather than passing raw 3xx responses to `route.fulfill({ response })`, which avoids
 * Chromium CDP rendering redirect bodies verbatim, and captures main-frame final URL,
 * status, and headers before fulfilling the final response.
 */
export async function handleGuardedRoute<
  TResponse extends RouteResponseLike = RouteResponseLike,
>(route: RouteLike<TResponse>, state: RouteGuardState): Promise<void> {
  const req = route.request();
  const reqUrl = req.url();
  if (isAllowedInlineScheme(reqUrl)) {
    await safeContinue(route);
    return;
  }

  const isMainFrame = state.isMainFrameRequest
    ? state.isMainFrameRequest(req)
    : req.isNavigationRequest() && req.resourceType() === 'document';

  const blockWithSsrf = async (err: SsrfBlockedError): Promise<void> => {
    if (isMainFrame && !state.mainFrameSsrfError) {
      state.mainFrameSsrfError = err;
    }
    await safeAbort(route, 'blockedbyclient');
  };

  try {
    assertSafePublicUrl(reqUrl);
  } catch (err) {
    const ssrfErr =
      err instanceof SsrfBlockedError ? err : new SsrfBlockedError(String(err));
    await blockWithSsrf(ssrfErr);
    return;
  }

  const resourceType = req.resourceType();
  // Proxy only document/main-frame navigations through route.fetch to avoid
  // exhausting Worker CPU (Error 1102) on heavy news portals with 200+ ad/media subresources.
  if (!isMainFrame && resourceType !== 'document') {
    await safeContinue(route);
    return;
  }

  const initialOrigin = getOrigin(reqUrl);
  let leftInitialOrigin = false;
  let currentUrl = reqUrl;
  let currentMethod = typeof req.method === 'function' ? req.method().toUpperCase() : undefined;
  let hops = Math.max(
    countRedirectChainHops(req),
    state.hopCounts.get(`${resourceType}:${currentUrl}`) ?? 0,
  );

  let response: TResponse | null = null;
  try {
    response = await route.fetch({ maxRedirects: 0 });
  } catch {
    await safeAbort(route, 'failed');
    return;
  }

  try {
    while (true) {
      const status = response.status();
      const headers = response.headers();
      if (REDIRECT_STATUSES.has(status)) {
        const location = getHeaderCaseInsensitive(headers, 'location');
        if (location) {
          if (hops >= state.maxRedirects) {
            await blockWithSsrf(
              new SsrfBlockedError(`Too many redirects (max ${state.maxRedirects})`),
            );
            return;
          }

          let nextUrl: string;
          try {
            nextUrl = new URL(location, currentUrl).toString();
          } catch {
            await blockWithSsrf(new SsrfBlockedError('Invalid redirect Location header'));
            return;
          }

          try {
            assertSafePublicUrl(nextUrl);
          } catch (err) {
            const ssrfErr =
              err instanceof SsrfBlockedError ? err : new SsrfBlockedError(String(err));
            await blockWithSsrf(ssrfErr);
            return;
          }

          hops += 1;
          state.hopCounts.set(`${resourceType}:${nextUrl}`, hops);

          const nextOrigin = getOrigin(nextUrl);
          if (!initialOrigin || !nextOrigin || nextOrigin !== initialOrigin) {
            leftInitialOrigin = true;
          }
          const nextMethod = resolveRedirectMethod(status, currentMethod);
          const methodChangedToGet = Boolean(
            nextMethod && currentMethod && nextMethod !== currentMethod,
          );
          const fetchOpts: RouteFetchOptions = {
            url: nextUrl,
            maxRedirects: 0,
          };
          if (methodChangedToGet && nextMethod) {
            fetchOpts.method = nextMethod;
          }
          if (typeof req.headers === 'function') {
            const sanitized = buildRedirectHeaders(
              req.headers(),
              leftInitialOrigin,
              methodChangedToGet,
            );
            if (sanitized) {
              fetchOpts.headers = sanitized;
            }
          }

          const prevResponse = response;
          response = null;
          await safeDispose(prevResponse);

          currentUrl = nextUrl;
          currentMethod = nextMethod;
          try {
            response = await route.fetch(fetchOpts);
          } catch {
            await safeAbort(route, 'failed');
            return;
          }
          continue;
        }
      }

      if (isMainFrame) {
        state.mainFrameFinalUrl = currentUrl;
        state.mainFrameStatus = status;
        state.mainFrameHeaders = { ...headers };
      }

      await safeFulfill(route, response);
      return;
    }
  } finally {
    await safeDispose(response);
  }
}

/**
 * Classifies raw observed page requests against the resolved `finalUrl` so
 * pre-redirect `http://` hops and host changes never pollute mixed-content or
 * third-party tracker metrics.
 */
export function classifyObservedRequests(
  requests: readonly ObservedRequest[],
  finalUrl: string,
): ClassifiedNetworkMetrics {
  const finalIsHttps = finalUrl.startsWith('https://');
  const finalHost = extractHost(finalUrl);
  let requestCount = 0;
  let networkAdScriptCount = 0;
  let networkMixedContentCount = 0;
  const trackerDomains = new Set<string>();

  for (const req of requests) {
    if (isAllowedInlineScheme(req.url)) {
      continue;
    }
    requestCount += 1;
    const isTopLevelDocNav = req.resourceType === 'document' && req.isNavigationMainFrame;
    if (finalIsHttps && req.url.startsWith('http://') && !isTopLevelDocNav) {
      networkMixedContentCount += 1;
    }
    const reqHost = extractHost(req.url);
    if (!reqHost) {
      continue;
    }
    const match = matchHostClassification(reqHost);
    if (!match) {
      continue;
    }
    if (match.kind === 'ad') {
      networkAdScriptCount += 1;
    } else if (!isSameOrSubdomain(reqHost, finalHost)) {
      trackerDomains.add(match.matchedDomain);
    }
  }

  return {
    requestCount,
    networkAdScriptCount,
    networkMixedContentCount,
    trackerDomains: Array.from(trackerDomains),
  };
}

/**
 * Single-flight browser session manager preventing concurrent `scanPage` calls
 * from launching duplicate billed Browser Run sessions.
 */
export function createSingleFlightBrowserGetter<T extends BrowserLifecycleLike>(
  launchFn: () => Promise<T>,
): {
  get(): Promise<T>;
  close(): Promise<void>;
} {
  let active: T | null = null;
  let inFlight: Promise<T> | null = null;
  let generation = 0;

  return {
    async get(): Promise<T> {
      if (active && active.isConnected()) {
        return active;
      }
      if (inFlight) {
        return inFlight;
      }
      const myGen = generation;
      const pending = launchFn()
        .then((browser) => {
          if (generation !== myGen) {
            void browser.close().catch(() => undefined);
            throw new Error('Browser session closed while launching');
          }
          active = browser;
          return browser;
        })
        .finally(() => {
          if (inFlight === pending) {
            inFlight = null;
          }
        });
      inFlight = pending;
      return pending;
    },

    async close(): Promise<void> {
      generation += 1;
      const pending = inFlight;
      const current = active;
      inFlight = null;
      active = null;
      if (current) {
        await current.close().catch(() => undefined);
      }
      if (pending) {
        try {
          const resolved = await pending;
          await resolved.close().catch(() => undefined);
        } catch {
          // Ignore launch failure or close-race errors.
        }
      }
    },
  };
}
