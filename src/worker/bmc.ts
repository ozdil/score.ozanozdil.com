// Buy Me a Coffee v1.1 credit requests, idempotent HMAC webhook verification,
// single-flight paid scan queue, and 30-day private TTL cleanup.
// Pure Web APIs only — zero Node built-ins. Zero supporter PII stored.

import {
  deleteSiteById,
  getSiteByDomain,
  getSiteById,
  isOptedOut,
  listSiteScreenshotKeys,
  upsertSite,
} from '../lib/db.ts';
import type { D1LikeDatabase, Grade, SiteRow } from '../lib/types.ts';
import type { BrowserBindingLike } from '../scanner/browser-run.ts';
import type { ScannerEngine } from '../scanner/engine.ts';
import { runSiteScan, type R2LikeBucket } from '../scanner/orchestrator.ts';
import { SsrfBlockedError, assertSafePublicUrl } from '../scanner/ssrf.ts';
import { InvalidUrlError, normalizeTargetUrl } from '../scanner/url.ts';
import {
  InvalidJsonError,
  PayloadTooLargeError,
  apiJson,
  getClientIp,
  isPlainObject,
  readJsonWithLimit,
  type RateLimitBindingLike,
} from './api-public.ts';
import { purgeDomainEdgeCache } from './cache.ts';
import { hashIpAddress, verifyTurnstileToken } from './turnstile.ts';

export const BMC_PROFILE_URL = 'https://buymeacoffee.com/ozdil';
export const SCAN_COOLDOWN_MS = 12 * 60 * 60 * 1000;
export const PRIVATE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const STALE_RUNNING_MS = 10 * 60 * 1000;
const MAX_REQUEST_BODY_BYTES = 8 * 1024;
const MAX_WEBHOOK_BODY_BYTES = 64 * 1024;
const MAX_COFFEE_COUNT = 100;

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const REQUEST_CODE_RE = /\b(OZ-[A-Z0-9]{4,8})\b/i;
const STRICT_HEX_SHA256_RE = /^[0-9a-f]{64}$/;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

export type ScanRequestState =
  | 'awaiting_payment'
  | 'credited'
  | 'queued'
  | 'running'
  | 'done'
  | 'credit_available'
  | 'refunded'
  | 'expired';

export interface ScanRequestRow {
  code: string;
  target_url: string;
  domain: string;
  site_id: number | null;
  state: ScanRequestState;
  credits_total: number;
  credits_used: number;
  attempts: number;
  last_error: string | null;
  result_status: string | null;
  result_score: number | null;
  result_grade: Grade | null;
  scan_group_id: string | null;
  is_private_site: 0 | 1;
  ip_hash: string;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
  expires_at: string | null;
}

export interface BmcEventRow {
  event_id: string;
  bmc_payment_id: string | null;
  event_type: string;
  request_code: string | null;
  coffee_count: number;
  amount: number | null;
  currency: string | null;
  status: 'credited' | 'unmatched' | 'refunded' | 'ignored_test' | 'ignored_type';
  created_at: string;
}

export interface BmcEnv {
  DB: D1LikeDatabase;
  MEDIA: R2LikeBucket;
  BROWSER: BrowserBindingLike;
  API_SINIRI?: RateLimitBindingLike;
  FORM_SINIRI?: RateLimitBindingLike;
  TURNSTILE_SECRET_KEY?: string;
  BMC_WEBHOOK_SECRET?: string;
  IP_HASH_SALT?: string;
  SITE_URL?: string;
  CF_VERSION_METADATA?: { id: string };
}

export interface BmcDeps {
  fetchImpl?: typeof fetch;
  engineFactory?: (env: BmcEnv) => ScannerEngine | Promise<ScannerEngine>;
  now?: () => Date;
  waitUntil?: (promise: Promise<unknown>) => void;
}

export interface ParsedBmcWebhook {
  eventId: string;
  type: string;
  liveMode: boolean;
  paymentId: string | null;
  coffeeCount: number;
  amount: number | null;
  currency: string | null;
  supportNote: string | null;
}

export function generateRequestCode(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let suffix = '';
  for (let i = 0; i < 6; i += 1) {
    suffix += CODE_ALPHABET[bytes[i]! % CODE_ALPHABET.length]!;
  }
  return `OZ-${suffix}`;
}

export function normalizeRequestCode(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toUpperCase();
  return /^OZ-[A-Z0-9]{4,8}$/.test(trimmed) ? trimmed : null;
}

export function extractRequestCode(note: string | null | undefined): string | null {
  if (!note) return null;
  const match = REQUEST_CODE_RE.exec(note);
  return match ? match[1]!.toUpperCase() : null;
}

function bytesToLowerHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

function constantTimeEqualStrings(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/** Verifies Buy Me a Coffee `x-signature-sha256` HMAC-SHA256 hex digest using constant-time compare. */
export async function verifyBmcSignature(
  rawBody: string,
  secret: string,
  signatureHeader: string | null,
): Promise<boolean> {
  const cleanSecret = (secret ?? '').trim();
  const cleanSig = (signatureHeader ?? '').trim().toLowerCase();
  if (!cleanSecret || !STRICT_HEX_SHA256_RE.test(cleanSig)) {
    return false;
  }

  const key = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(cleanSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, textEncoder.encode(rawBody));
  const expectedHex = bytesToLowerHex(new Uint8Array(mac));
  return constantTimeEqualStrings(expectedHex, cleanSig);
}

/** Parses BMC OpenAPI 3.1.0 webhook envelope while discarding supporter PII. */
export function parseBmcWebhook(rawBody: string): ParsedBmcWebhook | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;

  const rawEventId = parsed.event_id;
  const eventId =
    typeof rawEventId === 'number' && Number.isFinite(rawEventId)
      ? String(Math.floor(rawEventId))
      : typeof rawEventId === 'string' && rawEventId.trim()
        ? rawEventId.trim().slice(0, 128)
        : '';
  const type = typeof parsed.type === 'string' ? parsed.type.trim().toLowerCase() : '';
  const liveMode = parsed.live_mode !== false;
  const data = isPlainObject(parsed.data) ? parsed.data : {};

  if (!eventId || !type) return null;

  const rawPaymentId = data.id;
  const paymentId =
    typeof rawPaymentId === 'number' && Number.isFinite(rawPaymentId)
      ? String(Math.floor(rawPaymentId))
      : typeof rawPaymentId === 'string' && rawPaymentId.trim()
        ? rawPaymentId.trim().slice(0, 128)
        : null;

  const rawCount =
    typeof data.coffee_count === 'number'
      ? data.coffee_count
      : typeof data.quantity === 'number'
        ? data.quantity
        : typeof data.coffee_count === 'string'
          ? Number(data.coffee_count)
          : 1;
  const coffeeCount =
    Number.isFinite(rawCount) && rawCount >= 1
      ? Math.min(MAX_COFFEE_COUNT, Math.floor(rawCount))
      : 1;

  const rawAmount = typeof data.amount === 'number' && Number.isFinite(data.amount) ? data.amount : null;
  const currency =
    typeof data.currency === 'string' && data.currency.trim()
      ? data.currency.trim().toUpperCase().slice(0, 12)
      : null;

  // Read only support_note for code matching; never persist supporter_email or supporter_name.
  const supportNote =
    typeof data.support_note === 'string' && data.support_note.trim()
      ? data.support_note.trim().slice(0, 1000)
      : null;

  return {
    eventId,
    type,
    liveMode,
    paymentId,
    coffeeCount,
    amount: rawAmount,
    currency,
    supportNote,
  };
}

async function readRawBodyWithLimit(request: Request, maxBytes: number): Promise<string> {
  const lenHeader = request.headers.get('Content-Length');
  if (lenHeader !== null) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await request.body?.cancel?.().catch(() => undefined);
      throw new PayloadTooLargeError(maxBytes);
    }
  }
  if (!request.body) {
    return '';
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new PayloadTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return textDecoder.decode(out);
  } catch {
    throw new InvalidJsonError('Invalid UTF-8 body');
  }
}

async function checkRateLimit(
  limiter: RateLimitBindingLike | undefined,
  key: string,
): Promise<boolean> {
  if (!limiter) return true;
  const res = await limiter.limit({ key });
  return res.success;
}

function getCooldownRetryAfterIso(site: SiteRow | null, nowMs: number): string | null {
  if (!site || !site.last_scanned_at) return null;
  if (site.status !== 'active' && site.status !== 'stale') return null;
  const lastMs = Date.parse(site.last_scanned_at);
  if (!Number.isFinite(lastMs)) return null;
  const nextAllowedMs = lastMs + SCAN_COOLDOWN_MS;
  return nextAllowedMs > nowMs ? new Date(nextAllowedMs).toISOString() : null;
}

async function parseAndValidatePublicUrl(rawUrl: string): Promise<
  | { ok: true; url: string; domain: string }
  | { ok: false; error: 'invalid_url' | 'ssrf_blocked' }
> {
  const trimmed = rawUrl.trim();
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let normalized;
  try {
    normalized = normalizeTargetUrl(withScheme);
    assertSafePublicUrl(normalized.url);
    return { ok: true, url: normalized.url, domain: normalized.domain };
  } catch (err) {
    if (err instanceof SsrfBlockedError) {
      return { ok: false, error: 'ssrf_blocked' };
    }
    if (err instanceof InvalidUrlError) {
      return { ok: false, error: 'invalid_url' };
    }
    return { ok: false, error: 'invalid_url' };
  }
}

export async function getScanRequestByCode(
  db: D1LikeDatabase,
  rawCode: string,
): Promise<ScanRequestRow | null> {
  const code = normalizeRequestCode(rawCode);
  if (!code) return null;
  return db.prepare('SELECT * FROM scan_requests WHERE code = ?').bind(code).first<ScanRequestRow>();
}

/** Verifies whether a `?code=` token unlocks a private (`is_published = 0`) paid scan report. */
export async function isCodeAuthorizedForPrivateSite(
  db: D1LikeDatabase,
  siteId: number,
  rawCode: string | null | undefined,
  nowIso = new Date().toISOString(),
): Promise<boolean> {
  const code = normalizeRequestCode(rawCode);
  if (!code) return false;
  const row = await db
    .prepare(
      `SELECT code, expires_at FROM scan_requests
       WHERE code = ? AND site_id = ? AND state IN ('done', 'credit_available')`,
    )
    .bind(code, siteId)
    .first<{ code: string; expires_at: string | null }>();
  if (!row) return false;
  if (row.expires_at && row.expires_at <= nowIso) return false;
  return true;
}

function formatPublicRequestStatus(row: ScanRequestRow, site: SiteRow | null) {
  const creditsRemaining = Math.max(0, row.credits_total - row.credits_used);
  const canViewReport =
    row.site_id !== null &&
    row.result_score !== null &&
    (site?.is_published === 1 || row.state === 'done' || row.state === 'credit_available');
  const reportUrl = canViewReport
    ? site?.is_published === 1
      ? `/s/${encodeURIComponent(row.domain)}`
      : `/s/${encodeURIComponent(row.domain)}?code=${encodeURIComponent(row.code)}`
    : null;

  return {
    code: row.code,
    domain: row.domain,
    target_url: row.target_url,
    state: row.state,
    credits_total: row.credits_total,
    credits_used: row.credits_used,
    credits_remaining: creditsRemaining,
    result_status: row.result_status,
    result_score: row.result_score,
    result_grade: row.result_grade,
    is_published: site?.is_published === 1,
    last_error: row.last_error,
    report_url: reportUrl,
    checkout_url: BMC_PROFILE_URL,
    expires_at: row.expires_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
    finished_at: row.finished_at,
  };
}

/** POST /api/scan-request — creates an `OZ-XXXXXX` code before Buy Me a Coffee checkout. */
export async function handleCreateScanRequest(
  request: Request,
  env: BmcEnv,
  deps: BmcDeps = {},
): Promise<Response> {
  if (request.method !== 'POST') {
    return apiJson({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const ip = getClientIp(request);
  if (!(await checkRateLimit(env.FORM_SINIRI, `scan-req:${ip}`))) {
    return apiJson({ error: 'rate_limited' }, 429);
  }

  let body: Record<string, unknown>;
  try {
    body = await readJsonWithLimit(request, MAX_REQUEST_BODY_BYTES);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) return apiJson({ error: 'payload_too_large' }, 413);
    if (err instanceof InvalidJsonError) return apiJson({ error: 'invalid_json' }, 400);
    throw err;
  }

  const rawUrl = typeof body.url === 'string' ? body.url : '';
  const turnstileToken = typeof body.turnstileToken === 'string' ? body.turnstileToken : '';

  const turnstileOk = await verifyTurnstileToken(
    turnstileToken,
    ip === 'unknown' ? null : ip,
    env.TURNSTILE_SECRET_KEY ?? '',
    deps.fetchImpl,
  );
  if (!turnstileOk) {
    return apiJson({ error: 'turnstile_failed' }, 403);
  }

  const validated = await parseAndValidatePublicUrl(rawUrl);
  if (!validated.ok) {
    return apiJson({ error: validated.error }, 400);
  }

  if (await isOptedOut(env.DB, validated.domain)) {
    return apiJson({ error: 'opted_out', domain: validated.domain }, 409);
  }

  const nowDate = deps.now ? deps.now() : new Date();
  const existing = await getSiteByDomain(env.DB, validated.domain);
  if (existing?.status === 'removed') {
    return apiJson({ error: 'opted_out', domain: validated.domain }, 409);
  }
  if (existing?.is_published === 1) {
    const retryAfter = getCooldownRetryAfterIso(existing, nowDate.getTime());
    if (retryAfter) {
      return apiJson(
        {
          error: 'cooldown',
          domain: validated.domain,
          retry_after: retryAfter,
          report_url: `/s/${encodeURIComponent(existing.domain)}`,
        },
        409,
      );
    }
  }

  const ipSalt = (env.IP_HASH_SALT ?? '').trim();
  if (!ipSalt) {
    return apiJson({ error: 'server_unconfigured' }, 503);
  }
  const ipHash = await hashIpAddress(ip, ipSalt);
  const nowIso = nowDate.toISOString();
  let code = '';
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = generateRequestCode();
    const res = await env.DB
      .prepare(
        `INSERT OR IGNORE INTO scan_requests (
           code, target_url, domain, site_id, state, is_private_site, ip_hash, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'awaiting_payment', ?, ?, ?, ?)`,
      )
      .bind(
        candidate,
        validated.url,
        validated.domain,
        existing ? existing.id : null,
        existing ? 0 : 1,
        ipHash,
        nowIso,
        nowIso,
      )
      .run();
    if ((res.meta?.changes ?? 0) > 0) {
      code = candidate;
      break;
    }
  }
  if (!code) {
    return apiJson({ error: 'code_generation_failed' }, 500);
  }

  return apiJson(
    {
      code,
      domain: validated.domain,
      target_url: validated.url,
      state: 'awaiting_payment',
      checkout_url: BMC_PROFILE_URL,
      note_text: code,
      cooldown_hours: 12,
    },
    201,
  );
}

/** POST /api/scan-request/redeem — spends an available credit on a new target URL. */
export async function handleRedeemScanCredit(
  request: Request,
  env: BmcEnv,
  deps: BmcDeps = {},
): Promise<Response> {
  if (request.method !== 'POST') {
    return apiJson({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const ip = getClientIp(request);
  if (!(await checkRateLimit(env.FORM_SINIRI, `scan-redeem:${ip}`))) {
    return apiJson({ error: 'rate_limited' }, 429);
  }

  let body: Record<string, unknown>;
  try {
    body = await readJsonWithLimit(request, MAX_REQUEST_BODY_BYTES);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) return apiJson({ error: 'payload_too_large' }, 413);
    if (err instanceof InvalidJsonError) return apiJson({ error: 'invalid_json' }, 400);
    throw err;
  }

  const code = normalizeRequestCode(typeof body.code === 'string' ? body.code : null);
  const rawUrl = typeof body.url === 'string' ? body.url : '';
  const turnstileToken = typeof body.turnstileToken === 'string' ? body.turnstileToken : '';

  if (!code) {
    return apiJson({ error: 'invalid_code' }, 400);
  }

  const turnstileOk = await verifyTurnstileToken(
    turnstileToken,
    ip === 'unknown' ? null : ip,
    env.TURNSTILE_SECRET_KEY ?? '',
    deps.fetchImpl,
  );
  if (!turnstileOk) {
    return apiJson({ error: 'turnstile_failed' }, 403);
  }

  const row = await getScanRequestByCode(env.DB, code);
  if (!row) {
    return apiJson({ error: 'not_found' }, 404);
  }
  if (row.state !== 'credit_available' || row.credits_total <= row.credits_used) {
    return apiJson({ error: 'no_credit_available' }, 409);
  }

  const validated = await parseAndValidatePublicUrl(rawUrl);
  if (!validated.ok) {
    return apiJson({ error: validated.error }, 400);
  }

  if (await isOptedOut(env.DB, validated.domain)) {
    return apiJson({ error: 'opted_out', domain: validated.domain }, 409);
  }

  const nowDate = deps.now ? deps.now() : new Date();
  const existing = await getSiteByDomain(env.DB, validated.domain);
  if (existing?.status === 'removed') {
    return apiJson({ error: 'opted_out', domain: validated.domain }, 409);
  }
  if (existing?.is_published === 1) {
    const retryAfter = getCooldownRetryAfterIso(existing, nowDate.getTime());
    if (retryAfter) {
      return apiJson(
        {
          error: 'cooldown',
          domain: validated.domain,
          retry_after: retryAfter,
          report_url: `/s/${encodeURIComponent(existing.domain)}`,
        },
        409,
      );
    }
  }

  const nowIso = nowDate.toISOString();
  const update = await env.DB
    .prepare(
      `UPDATE scan_requests
       SET target_url = ?,
           domain = ?,
           site_id = ?,
           is_private_site = ?,
           state = 'queued',
           last_error = NULL,
           result_status = NULL,
           result_score = NULL,
           result_grade = NULL,
           scan_group_id = NULL,
           started_at = NULL,
           finished_at = NULL,
           expires_at = NULL,
           updated_at = ?
       WHERE code = ?
         AND state = 'credit_available'
         AND credits_total > credits_used`,
    )
    .bind(validated.url, validated.domain, existing ? existing.id : null, existing ? 0 : 1, nowIso, code)
    .run();

  if ((update.meta?.changes ?? 0) === 0) {
    return apiJson({ error: 'no_credit_available' }, 409);
  }

  if (deps.waitUntil) {
    deps.waitUntil(
      processNextPaidScan(env, deps).catch((err) => {
        console.error(
          JSON.stringify({
            event: 'paid_scan_error',
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }),
    );
  }

  const updated = await getScanRequestByCode(env.DB, code);
  return apiJson(formatPublicRequestStatus(updated!, existing), 202);
}

/** GET /api/scan-request/<code> — returns status, remaining credits, and report link. */
export async function handleGetScanRequestStatus(
  request: Request,
  rawCode: string,
  env: BmcEnv,
): Promise<Response> {
  if (request.method !== 'GET') {
    return apiJson({ error: 'method_not_allowed' }, 405, { Allow: 'GET' });
  }
  const ip = getClientIp(request);
  if (!(await checkRateLimit(env.API_SINIRI, `scan-status:${ip}`))) {
    return apiJson({ error: 'rate_limited' }, 429);
  }
  const code = normalizeRequestCode(rawCode);
  if (!code) {
    return apiJson({ error: 'invalid_code' }, 400);
  }
  const row = await getScanRequestByCode(env.DB, code);
  if (!row) {
    return apiJson({ error: 'not_found' }, 404);
  }
  const site = row.site_id !== null ? await getSiteById(env.DB, row.site_id) : null;
  return apiJson(formatPublicRequestStatus(row, site), 200);
}

/** POST /api/webhooks/bmc — verified, idempotent Buy Me a Coffee webhook handler. */
export async function handleBmcWebhook(
  request: Request,
  env: BmcEnv,
  deps: BmcDeps = {},
): Promise<Response> {
  if (request.method !== 'POST') {
    return apiJson({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }

  const secret = (env.BMC_WEBHOOK_SECRET ?? '').trim();
  if (!secret) {
    return apiJson({ error: 'webhook_unconfigured' }, 503);
  }

  let rawBody: string;
  try {
    rawBody = await readRawBodyWithLimit(request, MAX_WEBHOOK_BODY_BYTES);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) return apiJson({ error: 'payload_too_large' }, 413);
    if (err instanceof InvalidJsonError) return apiJson({ error: 'invalid_json' }, 400);
    throw err;
  }

  const sig = request.headers.get('x-signature-sha256');
  const validSig = await verifyBmcSignature(rawBody, secret, sig);
  if (!validSig) {
    return apiJson({ error: 'invalid_signature' }, 401);
  }

  const event = parseBmcWebhook(rawBody);
  if (!event) {
    return apiJson({ error: 'invalid_payload' }, 400);
  }

  const nowDate = deps.now ? deps.now() : new Date();
  const nowIso = nowDate.toISOString();

  // Dashboard "Send test event" sends live_mode: false — acknowledge without granting credits.
  if (!event.liveMode) {
    return apiJson({ ok: true, test: true }, 200);
  }

  // Deduplicate retries on event_id (and bmc_payment_id for donation.created).
  const existingEvent = await env.DB
    .prepare('SELECT event_id, status FROM bmc_events WHERE event_id = ?')
    .bind(event.eventId)
    .first<{ event_id: string; status: string }>();
  if (existingEvent) {
    return apiJson({ ok: true, duplicate: true }, 200);
  }

  const isRefundEvent =
    event.type === 'donation.refunded' ||
    event.type === 'support.refunded' ||
    event.type === 'support_refunded';
  const isCreatedEvent =
    event.type === 'donation.created' ||
    event.type === 'support.created' ||
    event.type === 'support_created';

  if (isRefundEvent) {
    return handleDonationRefunded(env, event, nowIso);
  }

  if (!isCreatedEvent) {
    await env.DB
      .prepare(
        `INSERT OR IGNORE INTO bmc_events (
           event_id, bmc_payment_id, event_type, request_code, coffee_count, amount, currency, status, created_at
         ) VALUES (?, NULL, ?, NULL, 0, ?, ?, 'ignored_type', ?)`,
      )
      .bind(event.eventId, event.type, event.amount, event.currency, nowIso)
      .run();
    return apiJson({ ok: true, ignored: true }, 200);
  }

  if (event.paymentId) {
    const dupPayment = await env.DB
      .prepare('SELECT event_id FROM bmc_events WHERE bmc_payment_id = ?')
      .bind(event.paymentId)
      .first<{ event_id: string }>();
    if (dupPayment) {
      return apiJson({ ok: true, duplicate: true }, 200);
    }
  }

  const matchedCode = extractRequestCode(event.supportNote);
  const reqRow = matchedCode ? await getScanRequestByCode(env.DB, matchedCode) : null;

  if (!reqRow) {
    await env.DB
      .prepare(
        `INSERT OR IGNORE INTO bmc_events (
           event_id, bmc_payment_id, event_type, request_code, coffee_count, amount, currency, status, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'unmatched', ?)`,
      )
      .bind(
        event.eventId,
        event.paymentId,
        event.type,
        matchedCode,
        event.coffeeCount,
        event.amount,
        event.currency,
        nowIso,
      )
      .run();
    return apiJson({ ok: true, matched: false }, 200);
  }

  // Record idempotency row first (fails safely if duplicate delivery races).
  const ins = await env.DB
    .prepare(
      `INSERT OR IGNORE INTO bmc_events (
         event_id, bmc_payment_id, event_type, request_code, coffee_count, amount, currency, status, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'credited', ?)`,
    )
    .bind(
      event.eventId,
      event.paymentId,
      event.type,
      reqRow.code,
      event.coffeeCount,
      event.amount,
      event.currency,
      nowIso,
    )
    .run();
  if ((ins.meta?.changes ?? 0) === 0) {
    return apiJson({ ok: true, duplicate: true }, 200);
  }

  const optedOut = await isOptedOut(env.DB, reqRow.domain);
  const existingSite = await getSiteByDomain(env.DB, reqRow.domain);
  const inCooldown =
    existingSite?.is_published === 1 &&
    getCooldownRetryAfterIso(existingSite, nowDate.getTime()) !== null;

  let shouldEnqueue = false;
  if (reqRow.state === 'awaiting_payment' || reqRow.state === 'expired' || reqRow.state === 'refunded') {
    if (optedOut) {
      await env.DB
        .prepare(
          `UPDATE scan_requests
           SET credits_total = credits_total + ?,
               state = 'credit_available',
               last_error = 'opted_out',
               updated_at = ?
           WHERE code = ?`,
        )
        .bind(event.coffeeCount, nowIso, reqRow.code)
        .run();
    } else if (inCooldown) {
      await env.DB
        .prepare(
          `UPDATE scan_requests
           SET credits_total = credits_total + ?,
               state = 'credit_available',
               last_error = 'cooldown',
               updated_at = ?
           WHERE code = ?`,
        )
        .bind(event.coffeeCount, nowIso, reqRow.code)
        .run();
    } else {
      await env.DB
        .prepare(
          `UPDATE scan_requests
           SET credits_total = credits_total + ?,
               state = 'queued',
               last_error = NULL,
               updated_at = ?
           WHERE code = ?`,
        )
        .bind(event.coffeeCount, nowIso, reqRow.code)
        .run();
      shouldEnqueue = true;
    }
  } else {
    // Request already finished/running/queued — just add coffee credits for future scans.
    await env.DB
      .prepare(
        `UPDATE scan_requests
         SET credits_total = credits_total + ?,
             state = CASE WHEN state = 'done' THEN 'credit_available' ELSE state END,
             updated_at = ?
         WHERE code = ?`,
      )
      .bind(event.coffeeCount, nowIso, reqRow.code)
      .run();
  }

  if (shouldEnqueue && deps.waitUntil) {
    deps.waitUntil(
      processNextPaidScan(env, deps).catch((err) => {
        console.error(
          JSON.stringify({
            event: 'paid_scan_error',
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }),
    );
  }

  return apiJson({ ok: true, matched: true, queued: shouldEnqueue, credits_added: event.coffeeCount }, 200);
}

async function handleDonationRefunded(
  env: BmcEnv,
  event: ParsedBmcWebhook,
  nowIso: string,
): Promise<Response> {
  const original = event.paymentId
    ? await env.DB
        .prepare('SELECT * FROM bmc_events WHERE bmc_payment_id = ?')
        .bind(event.paymentId)
        .first<BmcEventRow>()
    : null;

  const targetCode = original?.request_code ?? extractRequestCode(event.supportNote);
  const refundCount = original?.coffee_count ?? event.coffeeCount;

  await env.DB
    .prepare(
      `INSERT OR IGNORE INTO bmc_events (
         event_id, bmc_payment_id, event_type, request_code, coffee_count, amount, currency, status, created_at
       ) VALUES (?, NULL, 'donation.refunded', ?, ?, ?, ?, 'refunded', ?)`,
    )
    .bind(event.eventId, targetCode, refundCount, event.amount, event.currency, nowIso)
    .run();

  if (original && original.status === 'credited') {
    await env.DB
      .prepare(`UPDATE bmc_events SET status = 'refunded' WHERE event_id = ?`)
      .bind(original.event_id)
      .run();
  }

  if (targetCode) {
    await env.DB
      .prepare(
        `UPDATE scan_requests
         SET credits_total = MAX(credits_used, credits_total - ?),
             state = CASE
               WHEN MAX(credits_used, credits_total - ?) <= credits_used
                    AND state IN ('awaiting_payment', 'credited', 'credit_available', 'queued')
                 THEN 'refunded'
               ELSE state
             END,
             updated_at = ?
         WHERE code = ?`,
      )
      .bind(refundCount, refundCount, nowIso, targetCode)
      .run();
  }

  return apiJson({ ok: true, refunded: true }, 200);
}

/** Claims and executes at most 1 queued paid scan at a time (strict concurrency cap = 1). */
export async function processNextPaidScan(
  env: BmcEnv,
  deps: BmcDeps = {},
): Promise<{ ran: boolean; code?: string; outcome?: string; consumedCredit?: boolean }> {
  const nowDate = deps.now ? deps.now() : new Date();
  const nowIso = nowDate.toISOString();
  const staleBeforeIso = new Date(nowDate.getTime() - STALE_RUNNING_MS).toISOString();

  // Reclaim any stuck 'running' row older than 10 minutes so the queue never deadlocks.
  await env.DB
    .prepare(
      `UPDATE scan_requests
       SET state = 'queued',
           started_at = NULL,
           updated_at = ?
       WHERE state = 'running' AND started_at IS NOT NULL AND started_at < ?`,
    )
    .bind(nowIso, staleBeforeIso)
    .run();

  const claimRes = await env.DB
    .prepare(
      `UPDATE scan_requests
       SET state = 'running',
           attempts = attempts + 1,
           started_at = ?,
           updated_at = ?
       WHERE code = (
         SELECT code FROM scan_requests
         WHERE state = 'queued'
         ORDER BY created_at ASC
         LIMIT 1
       )
       AND NOT EXISTS (
         SELECT 1 FROM scan_requests WHERE state = 'running'
       )`,
    )
    .bind(nowIso, nowIso)
    .run();

  if ((claimRes.meta?.changes ?? 0) === 0) {
    return { ran: false };
  }

  const reqRow = await env.DB
    .prepare(`SELECT * FROM scan_requests WHERE state = 'running' AND started_at = ? LIMIT 1`)
    .bind(nowIso)
    .first<ScanRequestRow>();

  if (!reqRow) {
    return { ran: false };
  }

  if (reqRow.credits_total <= reqRow.credits_used) {
    await env.DB
      .prepare(`UPDATE scan_requests SET state = 'done', started_at = NULL, updated_at = ? WHERE code = ?`)
      .bind(nowIso, reqRow.code)
      .run();
    return { ran: false, code: reqRow.code };
  }

  try {
    if (await isOptedOut(env.DB, reqRow.domain)) {
      await markPaidScanUnconsumed(env.DB, reqRow.code, 'opted_out', nowIso);
      return { ran: true, code: reqRow.code, outcome: 'blocked_robots', consumedCredit: false };
    }

    let site = await getSiteByDomain(env.DB, reqRow.domain);
    let isPrivateSite = false;
    if (!site) {
      site = await upsertSite(env.DB, {
        domain: reqRow.domain,
        display_name: reqRow.domain,
        category: 'other',
        country: 'GL',
        homepage_url: reqRow.target_url,
        is_published: false,
        is_featured_top100: false,
        status: 'pending',
      });
      isPrivateSite = true;
    } else if (site.status === 'removed') {
      await markPaidScanUnconsumed(env.DB, reqRow.code, 'opted_out', nowIso);
      return { ran: true, code: reqRow.code, outcome: 'blocked_robots', consumedCredit: false };
    } else {
      isPrivateSite = site.is_published === 0;
    }

    const engineFactory =
      deps.engineFactory ??
      (async (e: BmcEnv) =>
        (await import('../scanner/browser-run.ts')).createBrowserRunEngine(e.BROWSER));
    const engine = await engineFactory(env);

    const summary = await runSiteScan(site, {
      db: env.DB,
      media: env.MEDIA,
      engine,
      now: () => nowDate,
    });

    const consumed =
      !summary.skipped &&
      (summary.outcome === 'ok' ||
        summary.outcome === 'paywall' ||
        summary.outcome === 'login_wall');

    const finishIso = (deps.now ? deps.now() : new Date()).toISOString();

    if (consumed) {
      const nextUsed = reqRow.credits_used + 1;
      const nextState: ScanRequestState =
        reqRow.credits_total > nextUsed ? 'credit_available' : 'done';
      const expiresAt = isPrivateSite
        ? new Date(nowDate.getTime() + PRIVATE_RETENTION_MS).toISOString()
        : null;

      await env.DB
        .prepare(
          `UPDATE scan_requests
           SET site_id = ?,
               is_private_site = ?,
               credits_used = ?,
               state = ?,
               result_status = ?,
               result_score = ?,
               result_grade = ?,
               scan_group_id = ?,
               last_error = NULL,
               started_at = NULL,
               finished_at = ?,
               expires_at = ?,
               updated_at = ?
           WHERE code = ?`,
        )
        .bind(
          site.id,
          isPrivateSite ? 1 : 0,
          nextUsed,
          nextState,
          summary.status,
          summary.overallScore,
          summary.grade,
          summary.scanGroupId,
          finishIso,
          expiresAt,
          finishIso,
          reqRow.code,
        )
        .run();

      if (!isPrivateSite) {
        await purgeDomainEdgeCache(site.domain, {
          siteUrl: env.SITE_URL,
          versionId: env.CF_VERSION_METADATA?.id,
        }).catch(() => undefined);
      }

      return { ran: true, code: reqRow.code, outcome: summary.outcome, consumedCredit: true };
    }

    const reason = summary.skipReason ?? summary.errorReason ?? summary.outcome;
    await env.DB
      .prepare(
        `UPDATE scan_requests
         SET site_id = ?,
             is_private_site = ?,
             state = 'credit_available',
             result_status = ?,
             last_error = ?,
             started_at = NULL,
             finished_at = ?,
             updated_at = ?
         WHERE code = ?`,
      )
      .bind(site.id, isPrivateSite ? 1 : 0, summary.status, reason, finishIso, finishIso, reqRow.code)
      .run();

    return { ran: true, code: reqRow.code, outcome: summary.outcome, consumedCredit: false };
  } catch (err) {
    const reason = err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200);
    await markPaidScanUnconsumed(
      env.DB,
      reqRow.code,
      reason,
      (deps.now ? deps.now() : new Date()).toISOString(),
    );
    return { ran: true, code: reqRow.code, outcome: 'error', consumedCredit: false };
  }
}

async function markPaidScanUnconsumed(
  db: D1LikeDatabase,
  code: string,
  reason: string,
  nowIso: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE scan_requests
       SET state = 'credit_available',
           last_error = ?,
           started_at = NULL,
           finished_at = ?,
           updated_at = ?
       WHERE code = ?`,
    )
    .bind(reason, nowIso, nowIso, code)
    .run();
}

/** Hourly cron cleanup: removes unapproved private paid screenshots & sites past 30-day TTL. */
export async function cleanupExpiredPrivatePaidScans(
  env: Pick<BmcEnv, 'DB' | 'MEDIA'>,
  nowDate = new Date(),
): Promise<{ cleaned: number }> {
  const nowIso = nowDate.toISOString();
  const rows = await env.DB
    .prepare(
      `SELECT code, site_id FROM scan_requests
       WHERE is_private_site = 1
         AND expires_at IS NOT NULL
         AND expires_at <= ?
         AND site_id IS NOT NULL
       LIMIT 20`,
    )
    .bind(nowIso)
    .all<{ code: string; site_id: number }>();

  let cleaned = 0;
  for (const row of rows.results) {
    const site = await getSiteById(env.DB, row.site_id);
    if (!site) {
      await env.DB
        .prepare(
          `UPDATE scan_requests SET state = 'expired', expires_at = NULL, site_id = NULL, updated_at = ? WHERE code = ?`,
        )
        .bind(nowIso, row.code)
        .run();
      cleaned += 1;
      continue;
    }
    if (site.is_published === 1) {
      // Admin promoted this site to the public catalog; keep it permanently.
      await env.DB
        .prepare(
          `UPDATE scan_requests SET is_private_site = 0, expires_at = NULL, updated_at = ? WHERE code = ?`,
        )
        .bind(nowIso, row.code)
        .run();
      continue;
    }

    const newerActive = await env.DB
      .prepare(
        `SELECT code FROM scan_requests
         WHERE site_id = ? AND code != ? AND expires_at IS NOT NULL AND expires_at > ?
         LIMIT 1`,
      )
      .bind(site.id, row.code, nowIso)
      .first<{ code: string }>();

    if (newerActive) {
      await env.DB
        .prepare(
          `UPDATE scan_requests SET state = 'expired', expires_at = NULL, site_id = NULL, updated_at = ? WHERE code = ?`,
        )
        .bind(nowIso, row.code)
        .run();
      cleaned += 1;
      continue;
    }

    const keys = await listSiteScreenshotKeys(env.DB, site.id);
    if (site.og_image_key) keys.push(site.og_image_key);
    if (keys.length > 0) {
      await env.MEDIA.delete(keys).catch(() => undefined);
    }
    await deleteSiteById(env.DB, site.id);
    await env.DB
      .prepare(
        `UPDATE scan_requests SET state = 'expired', expires_at = NULL, site_id = NULL, updated_at = ? WHERE code = ?`,
      )
      .bind(nowIso, row.code)
      .run();
    cleaned += 1;
  }

  return { cleaned };
}

/** Lists recent BMC webhook events and scan requests for admin visibility (zero PII). */
export async function listAdminBmcOverview(db: D1LikeDatabase): Promise<{
  events: BmcEventRow[];
  requests: Omit<ScanRequestRow, 'ip_hash'>[];
}> {
  const [eventsRes, reqRes] = await Promise.all([
    db.prepare('SELECT * FROM bmc_events ORDER BY created_at DESC LIMIT 100').all<BmcEventRow>(),
    db
      .prepare(
        `SELECT code, target_url, domain, site_id, state, credits_total, credits_used,
                attempts, last_error, result_status, result_score, result_grade,
                scan_group_id, is_private_site, created_at, updated_at, started_at,
                finished_at, expires_at
         FROM scan_requests
         ORDER BY created_at DESC
         LIMIT 100`,
      )
      .all<Omit<ScanRequestRow, 'ip_hash'>>(),
  ]);
  return { events: eventsRes.results, requests: reqRes.results };
}
