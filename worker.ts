// Cloudflare Worker entrypoint for score.ozanozdil.com.
// Pure Web APIs only — zero Node built-ins.

import { handle as astroHandle } from '@astrojs/cloudflare/handler';
import { resolveLocale } from './src/i18n/index.ts';
import {
  getSiteByDomain,
  listLeaderboard,
  listPublishedActiveSites,
  listUnmeasuredSites,
} from './src/lib/db.ts';
import {
  buildLlmsFullTxt,
  buildLlmsTxt,
  buildRobotsTxt,
  buildSitemapXml,
} from './src/lib/seo.ts';
import type { D1LikeDatabase } from './src/lib/types.ts';
import type { BrowserBindingLike } from './src/scanner/browser-run.ts';
import type { ScannerEngine } from './src/scanner/engine.ts';
import {
  runCronTick,
  type CronEnv,
  type R2LikeBucket,
} from './src/scanner/orchestrator.ts';
import { handleAdminApi } from './src/worker/api-admin.ts';
import { handlePublicApi } from './src/worker/api-public.ts';
import { verifyAdminRequest, type AuthEnv } from './src/worker/auth.ts';
import { renderBadgeSvg } from './src/worker/badges.ts';
import {
  cleanupExpiredPrivatePaidScans,
  handleBmcWebhook,
  handleCreateScanRequest,
  handleGetScanRequestStatus,
  handleRedeemScanCredit,
  processNextPaidScan,
} from './src/worker/bmc.ts';
import { buildEdgeCacheKey, getEdgeCache } from './src/worker/cache.ts';
import { cspBasligi, CSP_RAPOR_YOLU, TRUSTED_TYPES_RAPOR_BASLIGI, yeniNonce } from './src/worker/csp.ts';
import { serveMediaFromR2 } from './src/worker/media.ts';

export { buildEdgeCacheKey };

export interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface AssetsBinding {
  fetch(request: Request | string): Promise<Response>;
}

export interface Env extends AuthEnv {
  ASSETS?: AssetsBinding;
  DB: D1LikeDatabase;
  MEDIA: R2LikeBucket;
  BROWSER: BrowserBindingLike;
  API_SINIRI?: RateLimitBinding;
  FORM_SINIRI?: RateLimitBinding;
  CF_VERSION_METADATA?: { id: string };
  SITE_URL?: string;
  TURNSTILE_SITE_KEY?: string;
  CONTACT_EMAIL?: string;
  TURNSTILE_SECRET_KEY?: string;
  BMC_WEBHOOK_SECRET?: string;
  IP_HASH_SALT?: string;
}

export interface WorkerContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

export interface ScheduledEventLike {
  cron: string;
  scheduledTime?: number;
}

export interface WorkerDeps {
  astroHandler?: (request: Request, env: Env, ctx?: WorkerContext) => Promise<Response>;
  apiHandler?: (
    request: Request,
    env: Env,
    ctx?: WorkerContext,
  ) => Promise<Response> | Response | null;
  fetchImpl?: typeof fetch;
  engineFactory?: (env: CronEnv) => ScannerEngine | Promise<ScannerEngine>;
}

const DEFAULT_SITE_URL = 'https://score.ozanozdil.com';
const HSTS = 'max-age=31536000; includeSubDomains; preload';
const PERMISSIONS_POLICY = 'camera=(), microphone=(), geolocation=()';

const BASE_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Strict-Transport-Security': HSTS,
  'Permissions-Policy': PERMISSIONS_POLICY,
  'X-Frame-Options': 'DENY',
};

function getSiteOrigin(env: Env): string {
  return (env.SITE_URL || DEFAULT_SITE_URL).trim().replace(/\/+$/, '') || DEFAULT_SITE_URL;
}

function applyBaseSecurityHeaders(headers: Headers): void {
  for (const [key, value] of Object.entries(BASE_SECURITY_HEADERS)) {
    if (!headers.has(key)) {
      headers.set(key, value);
    }
  }
}

function plainTextResponse(
  body: string,
  status: number,
  extraHeaders: Record<string, string> = {},
): Response {
  const headers = new Headers(BASE_SECURITY_HEADERS);
  headers.set('Content-Type', 'text/plain; charset=utf-8');
  for (const [k, v] of Object.entries(extraHeaders)) {
    headers.set(k, v);
  }
  return new Response(body, { status, headers });
}

function jsonResponse(
  body: unknown,
  status: number,
  extraHeaders: Record<string, string> = {},
): Response {
  const headers = new Headers(BASE_SECURITY_HEADERS);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  for (const [k, v] of Object.entries(extraHeaders)) {
    headers.set(k, v);
  }
  return new Response(JSON.stringify(body), { status, headers });
}

/** Extracts the raw path segment from a URL string before `new URL()` collapses `..`. */
function extractRawPath(rawUrl: string): string {
  const schemeIdx = rawUrl.indexOf('://');
  const startSearch = schemeIdx === -1 ? 0 : schemeIdx + 3;
  const pathStart = rawUrl.indexOf('/', startSearch);
  if (pathStart === -1) {
    return '/';
  }
  const rest = rawUrl.slice(pathStart);
  const queryIdx = rest.search(/[?#]/);
  return queryIdx === -1 ? rest : rest.slice(0, queryIdx);
}

function isMalformedOrExploitPath(rawPath: string, decodedNormalized: string): boolean {
  const rawLower = rawPath.toLowerCase();
  const normLower = decodedNormalized.toLowerCase();

  if (
    rawLower.includes('..') ||
    rawLower.includes('%2e') ||
    rawLower.includes('%00') ||
    rawLower.includes('%5c') ||
    rawLower.includes('\\')
  ) {
    return true;
  }

  if (
    normLower.includes('..') ||
    normLower.includes('%2e') ||
    normLower.includes('%00') ||
    normLower.includes('\\') ||
    normLower.includes('\0')
  ) {
    return true;
  }

  return (
    normLower.startsWith('/wp-') ||
    normLower.includes('/.env') ||
    normLower.endsWith('.env') ||
    normLower.includes('/.git') ||
    normLower.startsWith('/.aws') ||
    normLower.startsWith('/.ssh') ||
    normLower === '/etc' ||
    normLower.startsWith('/etc/') ||
    normLower === '/proc' ||
    normLower.startsWith('/proc/') ||
    normLower.startsWith('/cgi-bin/') ||
    normLower.includes('/phpmyadmin')
  );
}

async function computeWeakEtag(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < 8; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return `W/"badge-${hex}"`;
}

function etagMatches(ifNoneMatch: string | null, currentEtag: string): boolean {
  if (!ifNoneMatch) {
    return false;
  }
  const cleanCurrent = currentEtag.replace(/^W\//, '');
  return ifNoneMatch
    .split(',')
    .map((entry) => entry.trim())
    .some((entry) => entry === '*' || entry === currentEtag || entry.replace(/^W\//, '') === cleanCurrent);
}

const HTML_CACHE_TTL = 300;

function trimTrailingSlash(pLower: string): string {
  return pLower.length > 1 ? pLower.replace(/\/+$/, '') || '/' : pLower;
}

function isAppealPageRoute(pLower: string): boolean {
  const trimmed = trimTrailingSlash(pLower);
  return trimmed === '/itiraz' || trimmed === '/appeal';
}

function isTurnstileRoute(pLower: string): boolean {
  const trimmed = trimTrailingSlash(pLower);
  return (
    trimmed === '/' ||
    trimmed === '/itiraz' ||
    trimmed === '/appeal' ||
    trimmed === '/tara' ||
    trimmed === '/scan'
  );
}

function isCacheableHtmlRoute(pLower: string): boolean {
  const trimmed = trimTrailingSlash(pLower);
  if (
    trimmed === '/admin' ||
    trimmed.startsWith('/admin/') ||
    trimmed === '/api' ||
    trimmed.startsWith('/api/') ||
    trimmed === '/itiraz' ||
    trimmed === '/appeal' ||
    trimmed === '/tara' ||
    trimmed === '/scan'
  ) {
    return false;
  }
  return true;
}

function cloneRequestWithHeaders(request: Request, extra: Record<string, string>): Request {
  const headers = new Headers(request.headers);
  for (const [k, v] of Object.entries(extra)) {
    headers.set(k, v);
  }
  const init: RequestInit & { duplex?: 'half' } = {
    method: request.method,
    headers,
  };
  if (
    request.method !== 'GET' &&
    request.method !== 'HEAD' &&
    request.body !== null &&
    request.body !== undefined
  ) {
    init.body = request.body;
    init.duplex = 'half';
  }
  if (request.redirect !== undefined) {
    init.redirect = request.redirect;
  }
  return new Request(request.url, init);
}

export async function handleRequest(
  request: Request,
  env: Env,
  ctx?: WorkerContext,
  deps: WorkerDeps = {},
): Promise<Response> {
  try {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return plainTextResponse('Bad Request', 400, { 'Cache-Control': 'no-store' });
    }

    const rawPath = extractRawPath(request.url);
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(url.pathname);
    } catch {
      return plainTextResponse('Bad Request', 400, { 'Cache-Control': 'no-store' });
    }

    const normalizedPath = decodedPath.replace(/\/{2,}/g, '/');
    if (isMalformedOrExploitPath(rawPath, normalizedPath)) {
      return plainTextResponse('Not Found', 404, { 'Cache-Control': 'public, max-age=86400' });
    }

    const pLower = normalizedPath.toLowerCase();
    const isReadMethod = request.method === 'GET' || request.method === 'HEAD';

    // Fail-closed admin authentication guard on /admin and /api/admin/*.
    const isAdminPage = pLower === '/admin' || pLower.startsWith('/admin/');
    const isAdminApi = pLower === '/api/admin' || pLower.startsWith('/api/admin/');
    if (isAdminPage || isAdminApi) {
      const auth = await verifyAdminRequest(request, env, deps.fetchImpl);
      if (!auth.ok) {
        const extra = {
          'Cache-Control': 'no-store',
          'X-Robots-Tag': 'noindex, nofollow',
        };
        if (isAdminApi) {
          return jsonResponse(
            { error: auth.status === 401 ? 'unauthorized' : 'forbidden' },
            auth.status,
            extra,
          );
        }
        return plainTextResponse(
          auth.status === 401 ? 'Unauthorized' : 'Forbidden',
          auth.status,
          extra,
        );
      }
    }

    // Dynamic SVG badge: /badge/<domain>.svg
    const badgeMatch = isReadMethod ? /^\/badge\/([^/]+)\.svg$/i.exec(normalizedPath) : null;
    if (badgeMatch) {
      const site = await getSiteByDomain(env.DB, badgeMatch[1]!);
      if (!site) {
        return plainTextResponse('Not Found', 404, { 'Cache-Control': 'public, max-age=60' });
      }
      if (site.status === 'removed') {
        return plainTextResponse('Gone', 410, {
          'Cache-Control': 'public, max-age=3600',
          'X-Robots-Tag': 'noindex',
        });
      }
      if (site.is_published !== 1) {
        return plainTextResponse('Not Found', 404, { 'Cache-Control': 'public, max-age=60' });
      }
      const svg = renderBadgeSvg(site);
      if (!svg) {
        return plainTextResponse('Gone', 410, {
          'Cache-Control': 'public, max-age=3600',
          'X-Robots-Tag': 'noindex',
        });
      }

      const etag = await computeWeakEtag(svg);
      const headers = new Headers({
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Cache-Control': 'public, max-age=300',
        ETag: etag,
        'Access-Control-Allow-Origin': '*',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'Content-Security-Policy': "default-src 'none'",
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
        'Strict-Transport-Security': HSTS,
      });
      if (etagMatches(request.headers.get('If-None-Match'), etag)) {
        return new Response(null, { status: 304, headers });
      }
      return new Response(request.method === 'HEAD' ? null : svg, { status: 200, headers });
    }

    // Dynamic OG PNG card: /og/<domain>.png
    const ogMatch = isReadMethod ? /^\/og\/([^/]+)\.png$/i.exec(normalizedPath) : null;
    if (ogMatch) {
      const site = await getSiteByDomain(env.DB, ogMatch[1]!);
      if (!site) {
        return plainTextResponse('Not Found', 404, { 'Cache-Control': 'public, max-age=60' });
      }
      if (site.status === 'removed') {
        return plainTextResponse('Gone', 410, {
          'Cache-Control': 'public, max-age=3600',
          'X-Robots-Tag': 'noindex',
        });
      }
      if (site.is_published !== 1) {
        return plainTextResponse('Not Found', 404, { 'Cache-Control': 'public, max-age=60' });
      }
      if (!site.og_image_key) {
        return plainTextResponse('Not Found', 404, { 'Cache-Control': 'public, max-age=60' });
      }
      const res = await serveMediaFromR2(
        env.MEDIA,
        site.og_image_key,
        request.method,
        'public, max-age=300',
      );
      const headers = new Headers(res.headers);
      applyBaseSecurityHeaders(headers);
      return new Response(res.body, { status: res.status, headers });
    }

    // Versioned R2 media proxy: /media/<key>
    const mediaMatch = isReadMethod ? /^\/media\/(.+)$/.exec(normalizedPath) : null;
    if (mediaMatch) {
      const res = await serveMediaFromR2(env.MEDIA, mediaMatch[1]!, request.method);
      const headers = new Headers(res.headers);
      applyBaseSecurityHeaders(headers);
      return new Response(res.body, { status: res.status, headers });
    }

    // Dynamic robots.txt (search engines + AI crawlers + Content-Signal + llms.txt pointers)
    if (isReadMethod && pLower === '/robots.txt') {
      const origin = getSiteOrigin(env);
      const body = buildRobotsTxt(origin);
      return plainTextResponse(request.method === 'HEAD' ? '' : body, 200, {
        'Cache-Control': 'public, max-age=3600',
      });
    }

    // Dynamic LLM discovery documents: /llms.txt, /.well-known/llms.txt, /llms-full.txt
    if (
      isReadMethod &&
      (pLower === '/llms.txt' || pLower === '/.well-known/llms.txt' || pLower === '/llms-full.txt')
    ) {
      const origin = getSiteOrigin(env);
      const [leaderboard, unmeasured] = await Promise.all([
        listLeaderboard(env.DB, { order: 'desc', limit: 100 }),
        listUnmeasuredSites(env.DB),
      ]);
      const body =
        pLower === '/llms-full.txt'
          ? buildLlmsFullTxt(origin, leaderboard, unmeasured)
          : buildLlmsTxt(origin, leaderboard, unmeasured);
      return plainTextResponse(request.method === 'HEAD' ? '' : body, 200, {
        'Cache-Control': 'public, max-age=3600',
        'x-markdown-tokens': String(Math.ceil(body.length / 4)),
      });
    }

    // Dynamic sitemap.xml (core routes with hreflang alternates + published active sites only)
    if (isReadMethod && pLower === '/sitemap.xml') {
      const origin = getSiteOrigin(env);
      const activeSites = await listPublishedActiveSites(env.DB);
      const xml = buildSitemapXml(origin, activeSites);
      const headers = new Headers(BASE_SECURITY_HEADERS);
      headers.set('Content-Type', 'application/xml; charset=utf-8');
      headers.set('Cache-Control', 'public, max-age=3600');
      return new Response(request.method === 'HEAD' ? null : xml, { status: 200, headers });
    }

    // API dispatch (custom apiHandler takes precedence for tests/overrides)
    if (pLower === '/api' || pLower.startsWith('/api/')) {
      const apiPath = trimTrailingSlash(pLower);
      const bmcDeps = {
        fetchImpl: deps.fetchImpl,
        engineFactory: deps.engineFactory,
        waitUntil: ctx?.waitUntil ? (p: Promise<unknown>) => ctx.waitUntil(p) : undefined,
      };
      let apiRes: Response | null;
      if (deps.apiHandler) {
        apiRes = await deps.apiHandler(request, env, ctx);
      } else if (isAdminApi) {
        apiRes = await handleAdminApi(request, env, {
          fetchImpl: deps.fetchImpl,
          engineFactory: deps.engineFactory,
        });
      } else if (apiPath === '/api/webhooks/bmc') {
        apiRes = await handleBmcWebhook(request, env, bmcDeps);
      } else if (apiPath === '/api/scan-request') {
        apiRes = await handleCreateScanRequest(request, env, bmcDeps);
      } else if (apiPath === '/api/scan-request/redeem') {
        apiRes = await handleRedeemScanCredit(request, env, bmcDeps);
      } else if (/^\/api\/scan-request\/([^/]+)$/.test(apiPath)) {
        const codeMatch = /^\/api\/scan-request\/([^/]+)$/.exec(apiPath)!;
        apiRes = await handleGetScanRequestStatus(request, codeMatch[1]!, env);
      } else {
        apiRes = await handlePublicApi(request, env, {
          fetchImpl: deps.fetchImpl,
        });
      }
      if (apiRes) {
        const headers = new Headers(apiRes.headers);
        applyBaseSecurityHeaders(headers);
        if (!headers.has('Cache-Control')) {
          headers.set('Cache-Control', 'no-store');
        }
        return new Response(apiRes.body, {
          status: apiRes.status,
          statusText: apiRes.statusText,
          headers,
        });
      }
      return jsonResponse({ error: 'not_found' }, 404);
    }

    // Pages / Astro SSR with locale resolution, strict CSP, and edge HTML caching.
    const locale = resolveLocale(
      url,
      request.headers.get('Cookie'),
      request.headers.get('Accept-Language'),
    );
    const nonce = yeniNonce();
    const includeTurnstile = isTurnstileRoute(pLower);
    const csp = cspBasligi(nonce, includeTurnstile);
    const cacheKey = buildEdgeCacheKey(url, locale, env.CF_VERSION_METADATA?.id);

    const hasNonLangParams = [...url.searchParams.keys()].some((key) => key !== 'lang');
    const canUseEdgeCache = isReadMethod && isCacheableHtmlRoute(pLower) && !hasNonLangParams;
    const edgeCache = canUseEdgeCache ? getEdgeCache() : undefined;
    const explicitLang = url.searchParams.get('lang');
    const edgeCacheUrl = new URL(trimTrailingSlash(pLower), url.origin);
    if (explicitLang === 'en' || explicitLang === 'tr') {
      edgeCacheUrl.searchParams.set('lang', explicitLang);
    }
    const edgeCacheReq = edgeCache
      ? new Request(
          buildEdgeCacheKey(
            edgeCacheUrl,
            locale,
            env.CF_VERSION_METADATA?.id,
          ),
        )
      : undefined;

    if (edgeCache && edgeCacheReq) {
      const hit = await edgeCache.match(edgeCacheReq).catch(() => undefined);
      if (hit) {
        const hitHeaders = new Headers(hit.headers);
        applyBaseSecurityHeaders(hitHeaders);
        hitHeaders.set('Content-Security-Policy', csp);
        hitHeaders.set('Content-Security-Policy-Report-Only', TRUSTED_TYPES_RAPOR_BASLIGI);
        hitHeaders.set('Reporting-Endpoints', `csp="${CSP_RAPOR_YOLU}"`);
        hitHeaders.set('Content-Language', locale);
        hitHeaders.set('Vary', 'Accept-Language, Cookie');
        if (request.method === 'HEAD') {
          await hit.body?.cancel?.().catch(() => {});
          return new Response(null, { status: hit.status, headers: hitHeaders });
        }
        return new Response(hit.body, { status: hit.status, headers: hitHeaders });
      }
    }

    const forwarded = cloneRequestWithHeaders(request, {
      'x-score-locale': locale,
      'x-csp-nonce': nonce,
      'x-edge-cache-key': cacheKey,
    });

    const safeCtx: WorkerContext = ctx ?? {
      waitUntil: () => {},
      passThroughOnException: () => {},
    };

    const upstream = deps.astroHandler
      ? await deps.astroHandler(forwarded, env, ctx)
      : await astroHandle(forwarded, env as never, safeCtx as never);

    const headers = new Headers(upstream.headers);
    applyBaseSecurityHeaders(headers);
    const isAppealPage = isAppealPageRoute(pLower);
    if (isAdminPage || isAppealPage) {
      headers.set('Cache-Control', 'no-store');
      headers.set('X-Robots-Tag', 'noindex, nofollow');
    } else if (upstream.status === 404 || upstream.status === 410) {
      headers.set('Cache-Control', 'no-store');
      if (!headers.has('X-Robots-Tag')) {
        headers.set('X-Robots-Tag', 'noindex, nofollow');
      }
    }

    const contentType = (headers.get('Content-Type') ?? '').toLowerCase();
    if (contentType.includes('text/html')) {
      headers.set('Content-Security-Policy', csp);
      headers.set('Content-Security-Policy-Report-Only', TRUSTED_TYPES_RAPOR_BASLIGI);
      headers.set('Reporting-Endpoints', `csp="${CSP_RAPOR_YOLU}"`);
      headers.set('Content-Language', locale);
      headers.set('Vary', 'Accept-Language, Cookie');
    }

    const upstreamCc = (headers.get('Cache-Control') ?? '').toLowerCase();
    const shouldStoreInEdgeCache =
      edgeCache !== undefined &&
      edgeCacheReq !== undefined &&
      request.method === 'GET' &&
      upstream.status === 200 &&
      contentType.includes('text/html') &&
      !headers.has('Set-Cookie') &&
      !upstreamCc.includes('no-store') &&
      !upstreamCc.includes('private');

    if (shouldStoreInEdgeCache && edgeCache && edgeCacheReq) {
      const effectiveCacheControl =
        headers.get('Cache-Control')?.trim() || `public, max-age=${HTML_CACHE_TTL}`;
      headers.set('Cache-Control', effectiveCacheControl);
      const cacheHeaders = new Headers({
        'Content-Type': headers.get('Content-Type') || 'text/html; charset=utf-8',
        'Cache-Control': effectiveCacheControl,
        'Content-Language': locale,
      });
      const xRobotsTag = headers.get('X-Robots-Tag');
      if (xRobotsTag) {
        cacheHeaders.set('X-Robots-Tag', xRobotsTag);
      }
      if (ctx && upstream.body) {
        const [cacheStream, clientStream] = upstream.body.tee();
        ctx.waitUntil(
          edgeCache
            .put(edgeCacheReq, new Response(cacheStream, { status: 200, headers: cacheHeaders }))
            .catch(() => {}),
        );
        return new Response(clientStream, {
          status: upstream.status,
          statusText: upstream.statusText,
          headers,
        });
      }
      if (upstream.body) {
        const bodyBytes = await upstream.arrayBuffer();
        await edgeCache
          .put(edgeCacheReq, new Response(bodyBytes, { status: 200, headers: cacheHeaders }))
          .catch(() => {});
        return new Response(bodyBytes, {
          status: upstream.status,
          statusText: upstream.statusText,
          headers,
        });
      }
    }

    if (request.method === 'HEAD') {
      await upstream.body?.cancel?.().catch(() => {});
    }
    return new Response(request.method === 'HEAD' ? null : upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers,
    });
  } catch (err) {
    console.error(
      JSON.stringify({
        event: 'worker_error',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return plainTextResponse('Internal Server Error', 500, { 'Cache-Control': 'no-store' });
  }
}

export function createWorkerHandler(deps: WorkerDeps = {}) {
  return {
    fetch(request: Request, env: Env, ctx?: WorkerContext): Promise<Response> {
      return handleRequest(request, env, ctx, deps);
    },
    async scheduled(
      _event: ScheduledEventLike,
      env: Env,
    ): Promise<void> {
      try {
        const summary = await runCronTick(env, { engineFactory: deps.engineFactory });
        let paidRan = false;
        let cleaned = 0;
        try {
          const paid = await processNextPaidScan(env, { engineFactory: deps.engineFactory });
          paidRan = paid.ran;
          const ttl = await cleanupExpiredPrivatePaidScans(env);
          cleaned = ttl.cleaned;
        } catch (bmcErr: unknown) {
          // Safe fallback if a test database only applied migration 0001.
          console.warn(
            JSON.stringify({
              event: 'cron_bmc_skip',
              error: bmcErr instanceof Error ? bmcErr.message : String(bmcErr),
            }),
          );
        }
        console.log(
          JSON.stringify({
            event: 'cron_complete',
            processed: summary.processed,
            paidRan,
            privateCleaned: cleaned,
          }),
        );
      } catch (err: unknown) {
        console.error(
          JSON.stringify({
            event: 'cron_error',
            error: err instanceof Error ? err.message : String(err),
          }),
        );
        throw err;
      }
    },
  };
}

export default createWorkerHandler();
