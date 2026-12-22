// Public API routes for score.ozanozdil.com:
//   GET  /api/search?q=<str>
//   POST /api/suggest
//   POST /api/appeal
//   POST /api/csp-rapor
// Pure Web APIs only — zero Node built-ins.

import {
  createAppeal,
  createSuggestion,
  getSiteByDomain,
  isOptedOut,
  searchSites,
} from '../lib/db.ts';
import type {
  AppealKind,
  D1LikeDatabase,
  Grade,
  SiteCategory,
  SiteRow,
  SiteStatus,
} from '../lib/types.ts';
import { SsrfBlockedError, assertSafePublicUrl } from '../scanner/ssrf.ts';
import { InvalidUrlError, normalizeTargetUrl } from '../scanner/url.ts';
import { CSP_RAPOR_YOLU } from './csp.ts';
import { hashIpAddress, verifyTurnstileToken } from './turnstile.ts';

export interface RateLimitBindingLike {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface PublicApiEnv {
  DB: D1LikeDatabase;
  API_SINIRI?: RateLimitBindingLike;
  FORM_SINIRI?: RateLimitBindingLike;
  TURNSTILE_SECRET_KEY?: string;
  IP_HASH_SALT?: string;
}

export interface PublicApiOptions {
  fetchImpl?: typeof fetch;
}

export interface SiteSummary {
  domain: string;
  display_name: string;
  category: SiteCategory;
  country: string;
  status: SiteStatus;
  overall_score: number | null;
  grade: Grade | null;
  score_delta: number | null;
  last_scanned_at: string | null;
}

export class PayloadTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Request body exceeds ${maxBytes} bytes`);
    this.name = 'PayloadTooLargeError';
  }
}

export class InvalidJsonError extends Error {
  constructor(message = 'Invalid JSON body') {
    super(message);
    this.name = 'InvalidJsonError';
  }
}

export const VALID_SITE_CATEGORIES: ReadonlySet<SiteCategory> = new Set([
  'news',
  'ecommerce',
  'gov',
  'tech',
  'finance',
  'media',
  'education',
  'other',
]);

const VALID_APPEAL_KINDS: ReadonlySet<AppealKind> = new Set([
  'rescan',
  'correction',
  'removal',
  'other',
]);

const SUGGEST_MAX_BYTES = 8 * 1024;
const APPEAL_MAX_BYTES = 16 * 1024;
const MAX_SEARCH_QUERY_LEN = 200;
const MAX_SUGGEST_NOTE_LEN = 500;
const MIN_APPEAL_MESSAGE_LEN = 10;
const MAX_APPEAL_MESSAGE_LEN = 2000;
const MAX_EMAIL_LEN = 254;
const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const textDecoder = new TextDecoder('utf-8', { fatal: true });

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function apiJson(
  body: unknown,
  status: number,
  extraHeaders: Record<string, string> = {},
): Response {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  });
  for (const [key, value] of Object.entries(extraHeaders)) {
    headers.set(key, value);
  }
  return new Response(JSON.stringify(body), { status, headers });
}

export function normalizeApiPathname(rawPathname: string): string {
  const decoded = decodeURIComponent(rawPathname).replace(/\/{2,}/g, '/');
  if (decoded.length > 1 && decoded.endsWith('/')) {
    return decoded.slice(0, -1);
  }
  return decoded;
}

export function getClientIp(request: Request): string {
  return request.headers.get('CF-Connecting-IP')?.trim() || 'unknown';
}

export async function readJsonWithLimit(
  request: Request,
  maxBytes: number,
  options: { allowEmpty?: boolean } = {},
): Promise<Record<string, unknown>> {
  const contentLengthHeader = request.headers.get('Content-Length');
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await request.body?.cancel?.().catch(() => undefined);
      throw new PayloadTooLargeError(maxBytes);
    }
  }

  if (request.body === null) {
    if (options.allowEmpty) {
      return {};
    }
    throw new InvalidJsonError('Request body is required');
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new PayloadTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (totalBytes === 0) {
    if (options.allowEmpty) {
      return {};
    }
    throw new InvalidJsonError('Request body is empty');
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let text: string;
  try {
    text = textDecoder.decode(combined);
  } catch {
    throw new InvalidJsonError('Invalid UTF-8 body');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new InvalidJsonError('Invalid JSON body');
  }

  if (!isPlainObject(parsed)) {
    throw new InvalidJsonError('JSON body must be an object');
  }

  return parsed;
}

async function checkRateLimit(
  limiter: RateLimitBindingLike | undefined,
  key: string,
): Promise<boolean> {
  if (!limiter) {
    return true;
  }
  const result = await limiter.limit({ key });
  return result.success;
}

function toSiteSummary(site: SiteRow): SiteSummary {
  return {
    domain: site.domain,
    display_name: site.display_name,
    category: site.category,
    country: site.country,
    status: site.status,
    overall_score: site.overall_score,
    grade: site.grade,
    score_delta: site.score_delta,
    last_scanned_at: site.last_scanned_at,
  };
}

function parseSearchLimit(raw: string | null): number {
  if (!raw) return 25;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 25;
  return Math.min(50, Math.max(1, Math.floor(parsed)));
}

async function handleSearch(
  request: Request,
  url: URL,
  env: PublicApiEnv,
): Promise<Response> {
  if (request.method !== 'GET') {
    return apiJson({ error: 'method_not_allowed' }, 405, { Allow: 'GET' });
  }

  const ip = getClientIp(request);
  if (!(await checkRateLimit(env.API_SINIRI, ip))) {
    return apiJson({ error: 'rate_limited' }, 429);
  }

  const q = (url.searchParams.get('q') ?? '').trim();
  if (q.length > MAX_SEARCH_QUERY_LEN) {
    return apiJson({ error: 'query_too_long' }, 400);
  }
  if (!q) {
    return apiJson({ results: [] }, 200);
  }

  const limit = parseSearchLimit(url.searchParams.get('limit'));
  const rows = await searchSites(env.DB, q, 100);
  const results = rows
    .filter((row) => row.status !== 'removed' && row.is_published === 1)
    .slice(0, limit)
    .map(toSiteSummary);

  return apiJson({ results }, 200);
}

async function handleSuggest(
  request: Request,
  env: PublicApiEnv,
  options: PublicApiOptions,
): Promise<Response> {
  if (request.method !== 'POST') {
    return apiJson({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }

  const ip = getClientIp(request);
  if (!(await checkRateLimit(env.FORM_SINIRI, ip))) {
    return apiJson({ error: 'rate_limited' }, 429);
  }

  let body: Record<string, unknown>;
  try {
    body = await readJsonWithLimit(request, SUGGEST_MAX_BYTES);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return apiJson({ error: 'payload_too_large' }, 413);
    }
    return apiJson({ error: 'invalid_json' }, 400);
  }

  const turnstileToken =
    typeof body.turnstileToken === 'string' ? body.turnstileToken : null;
  const turnstileOk = await verifyTurnstileToken(
    turnstileToken,
    ip === 'unknown' ? null : ip,
    env.TURNSTILE_SECRET_KEY ?? '',
    options.fetchImpl,
  );
  if (!turnstileOk) {
    return apiJson({ error: 'turnstile_failed' }, 403);
  }

  const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
  if (!rawUrl) {
    return apiJson({ error: 'invalid_url' }, 400);
  }

  let normalizedUrl: string;
  let domain: string;
  try {
    const normalized = normalizeTargetUrl(rawUrl);
    assertSafePublicUrl(normalized.url);
    normalizedUrl = normalized.url;
    domain = normalized.domain;
  } catch (err) {
    if (err instanceof SsrfBlockedError) {
      return apiJson({ error: 'ssrf_blocked' }, 400);
    }
    if (err instanceof InvalidUrlError) {
      return apiJson({ error: 'invalid_url' }, 400);
    }
    return apiJson({ error: 'invalid_url' }, 400);
  }

  let categoryHint: SiteCategory | null = null;
  if (
    body.category_hint !== undefined &&
    body.category_hint !== null &&
    body.category_hint !== ''
  ) {
    if (
      typeof body.category_hint !== 'string' ||
      !VALID_SITE_CATEGORIES.has(body.category_hint as SiteCategory)
    ) {
      return apiJson({ error: 'invalid_category' }, 400);
    }
    categoryHint = body.category_hint as SiteCategory;
  }

  let note: string | null = null;
  if (body.note !== undefined && body.note !== null) {
    if (typeof body.note !== 'string') {
      return apiJson({ error: 'invalid_note' }, 400);
    }
    const trimmedNote = body.note.trim();
    if (trimmedNote.length > MAX_SUGGEST_NOTE_LEN) {
      return apiJson({ error: 'note_too_long' }, 400);
    }
    note = trimmedNote || null;
  }

  if (await isOptedOut(env.DB, domain)) {
    return apiJson({ error: 'opted_out' }, 409);
  }

  const existing = await getSiteByDomain(env.DB, domain);
  if (existing && existing.status !== 'removed') {
    return apiJson({ error: 'exists', domain: existing.domain }, 409);
  }

  const salt = env.IP_HASH_SALT?.trim();
  if (!salt) {
    return apiJson({ error: 'server_misconfigured' }, 500);
  }
  const ipHash = await hashIpAddress(ip === 'unknown' ? null : ip, salt);

  const created = await createSuggestion(env.DB, {
    url: normalizedUrl,
    domain,
    category_hint: categoryHint,
    note,
    ip_hash: ipHash,
  });

  if (created.state === 'opted_out') {
    return apiJson({ error: 'opted_out' }, 409);
  }
  if (created.state === 'duplicate') {
    return apiJson({ error: 'exists', domain: created.domain }, 409);
  }

  return apiJson(
    {
      ok: true,
      id: created.id,
      domain: created.domain,
      state: created.state,
    },
    201,
  );
}

async function handleAppeal(
  request: Request,
  env: PublicApiEnv,
  options: PublicApiOptions,
): Promise<Response> {
  if (request.method !== 'POST') {
    return apiJson({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }

  const ip = getClientIp(request);
  if (!(await checkRateLimit(env.FORM_SINIRI, ip))) {
    return apiJson({ error: 'rate_limited' }, 429);
  }

  let body: Record<string, unknown>;
  try {
    body = await readJsonWithLimit(request, APPEAL_MAX_BYTES);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return apiJson({ error: 'payload_too_large' }, 413);
    }
    return apiJson({ error: 'invalid_json' }, 400);
  }

  const turnstileToken =
    typeof body.turnstileToken === 'string' ? body.turnstileToken : null;
  const turnstileOk = await verifyTurnstileToken(
    turnstileToken,
    ip === 'unknown' ? null : ip,
    env.TURNSTILE_SECRET_KEY ?? '',
    options.fetchImpl,
  );
  if (!turnstileOk) {
    return apiJson({ error: 'turnstile_failed' }, 403);
  }

  const rawDomain = typeof body.domain === 'string' ? body.domain.trim() : '';
  if (!rawDomain) {
    return apiJson({ error: 'invalid_domain' }, 400);
  }
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(rawDomain);
  let domain: string;
  try {
    const normalized = normalizeTargetUrl(hasScheme ? rawDomain : `https://${rawDomain}`);
    assertSafePublicUrl(normalized.url);
    domain = normalized.domain;
  } catch {
    return apiJson({ error: 'invalid_domain' }, 400);
  }

  if (
    typeof body.kind !== 'string' ||
    !VALID_APPEAL_KINDS.has(body.kind as AppealKind)
  ) {
    return apiJson({ error: 'invalid_kind' }, 400);
  }
  const kind = body.kind as AppealKind;

  let contactEmail: string | null = null;
  if (
    body.contact_email !== undefined &&
    body.contact_email !== null &&
    body.contact_email !== ''
  ) {
    if (typeof body.contact_email !== 'string') {
      return apiJson({ error: 'invalid_email' }, 400);
    }
    const trimmedEmail = body.contact_email.trim();
    if (trimmedEmail.length > 0) {
      if (trimmedEmail.length > MAX_EMAIL_LEN || !SIMPLE_EMAIL_RE.test(trimmedEmail)) {
        return apiJson({ error: 'invalid_email' }, 400);
      }
      contactEmail = trimmedEmail;
    }
  }

  if (typeof body.message !== 'string') {
    return apiJson({ error: 'invalid_message' }, 400);
  }
  const message = body.message.trim();
  if (message.length < MIN_APPEAL_MESSAGE_LEN || message.length > MAX_APPEAL_MESSAGE_LEN) {
    return apiJson({ error: 'invalid_message' }, 400);
  }

  const salt = env.IP_HASH_SALT?.trim();
  if (!salt) {
    return apiJson({ error: 'server_misconfigured' }, 500);
  }
  const ipHash = await hashIpAddress(ip === 'unknown' ? null : ip, salt);

  const created = await createAppeal(env.DB, {
    domain,
    kind,
    contact_email: contactEmail,
    message,
    ip_hash: ipHash,
  });

  return apiJson(
    {
      ok: true,
      id: created.id,
      domain: created.domain,
      kind: created.kind,
      state: created.state,
    },
    201,
  );
}

const CSP_REPORT_MAX_BYTES = 8 * 1024;
const MAX_CSP_REPORTS_LOGGED = 10;
const MAX_CSP_FIELD_LEN = 300;

async function readTextWithLimit(request: Request, maxBytes: number): Promise<string> {
  const contentLengthHeader = request.headers.get('Content-Length');
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await request.body?.cancel?.().catch(() => undefined);
      throw new PayloadTooLargeError(maxBytes);
    }
  }
  if (request.body === null) {
    return '';
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new PayloadTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (totalBytes === 0) {
    return '';
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return textDecoder.decode(combined);
  } catch {
    throw new InvalidJsonError('Invalid UTF-8 body');
  }
}

function truncateCspField(value: unknown): string | number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? trimmed.slice(0, MAX_CSP_FIELD_LEN) : undefined;
  }
  return undefined;
}

function summarizeCspReport(raw: unknown): Record<string, string | number>[] {
  const out: Record<string, string | number>[] = [];

  const pushLegacy = (reportObj: Record<string, unknown>) => {
    const entry: Record<string, string | number> = {};
    for (const key of [
      'document-uri',
      'effective-directive',
      'violated-directive',
      'blocked-uri',
      'source-file',
      'line-number',
      'column-number',
      'disposition',
    ]) {
      const val = truncateCspField(reportObj[key]);
      if (val !== undefined) entry[key] = val;
    }
    if (Object.keys(entry).length > 0) out.push(entry);
  };

  if (Array.isArray(raw)) {
    for (const item of raw.slice(0, MAX_CSP_REPORTS_LOGGED)) {
      if (!isPlainObject(item)) continue;
      const body = isPlainObject(item.body) ? item.body : item;
      const entry: Record<string, string | number> = {};
      const typeVal = truncateCspField(item.type);
      if (typeVal !== undefined) entry.type = typeVal;
      for (const key of [
        'documentURL',
        'effectiveDirective',
        'blockedURL',
        'sourceFile',
        'lineNumber',
        'columnNumber',
        'disposition',
      ]) {
        const val = truncateCspField(body[key]);
        if (val !== undefined) entry[key] = val;
      }
      if (Object.keys(entry).length > 0) out.push(entry);
    }
    return out;
  }

  if (isPlainObject(raw)) {
    if (isPlainObject(raw['csp-report'])) {
      pushLegacy(raw['csp-report']);
    } else {
      pushLegacy(raw);
    }
  }
  return out;
}

async function handleCspReport(request: Request, env: PublicApiEnv): Promise<Response> {
  if (request.method !== 'POST') {
    return apiJson({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }

  const ip = getClientIp(request);
  if (!(await checkRateLimit(env.API_SINIRI, ip))) {
    return apiJson({ error: 'rate_limited' }, 429, {
      'Retry-After': '60',
      'X-Robots-Tag': 'noindex, nofollow',
    });
  }

  let rawText: string;
  try {
    rawText = await readTextWithLimit(request, CSP_REPORT_MAX_BYTES);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return apiJson({ error: 'payload_too_large' }, 413);
    }
    return apiJson({ error: 'invalid_json' }, 400);
  }

  if (!rawText.trim()) {
    return new Response(null, {
      status: 204,
      headers: {
        'Cache-Control': 'no-store',
        'X-Robots-Tag': 'noindex, nofollow',
      },
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return apiJson({ error: 'invalid_json' }, 400);
  }

  const reports = summarizeCspReport(parsed);
  console.log(
    JSON.stringify({
      event: 'csp_report',
      count: reports.length,
      reports,
    }),
  );

  return new Response(null, {
    status: 204,
    headers: {
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow',
    },
  });
}

/**
 * Dispatches public `/api/*` endpoints (`search`, `suggest`, `appeal`, `csp-rapor`).
 * Returns `null` when the pathname does not match a public API route.
 */
export async function handlePublicApi(
  request: Request,
  env: PublicApiEnv,
  options: PublicApiOptions = {},
): Promise<Response | null> {
  const url = new URL(request.url);
  let pathname: string;
  try {
    pathname = normalizeApiPathname(url.pathname).toLowerCase();
  } catch {
    return apiJson({ error: 'bad_request' }, 400);
  }

  if (pathname === '/api/search') {
    return handleSearch(request, url, env);
  }
  if (pathname === '/api/suggest') {
    return handleSuggest(request, env, options);
  }
  if (pathname === '/api/appeal') {
    return handleAppeal(request, env, options);
  }
  if (pathname === CSP_RAPOR_YOLU) {
    return handleCspReport(request, env);
  }

  return null;
}
