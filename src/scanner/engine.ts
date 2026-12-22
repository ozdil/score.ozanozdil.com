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
import { detectWafChallenge } from './detectors.ts';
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
const ROBOTS_TIMEOUT_MS = 5_000;
const FRAME_ANCESTORS_RE = /(?:^|;)\s*frame-ancestors\b/i;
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

async function readSnippet(response: Response): Promise<string> {
  if (!response.body) {
    return '';
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = '';
  try {
    while (total < MAX_SNIPPET_BYTES) {
      const { value, done } = await reader.read();
      if (done || !value) {
        break;
      }
      const slice =
        total + value.byteLength > MAX_SNIPPET_BYTES
          ? value.subarray(0, MAX_SNIPPET_BYTES - total)
          : value;
      text += decoder.decode(slice, { stream: true });
      total += slice.byteLength;
    }
    text += decoder.decode();
  } catch {
    // Ignore stream truncation errors after reading partial snippet.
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
    const text = await res.response.text();
    return isBlockedByRobotsTxt(text, `${targetUrl.pathname}${targetUrl.search}`, 'OzanScoreBot');
  } catch {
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
  } catch {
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
      snippet = await readSnippet(mainResult.response);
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
