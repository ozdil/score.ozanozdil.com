// Admin API routes for score.ozanozdil.com (all guarded by verifyAdminRequest).
// Pure Web APIs only — zero Node built-ins.

import {
  OptedOutDomainError,
  deleteSiteById,
  enqueueScanJob,
  getAdminStats,
  getAppealById,
  getSiteByDomain,
  getSiteById,
  getSuggestionById,
  isOptedOut,
  listAllSites,
  listAppeals,
  listRecentJobs,
  listSuggestions,
  markSiteRemoved,
  normalizeDomainKey,
  resolveAppeal,
  updateSiteById,
  updateSuggestionState,
  upsertSite,
  type UpdateSitePatch,
} from '../lib/db.ts';
import type {
  AppealState,
  D1LikeDatabase,
  OptOutReason,
  ScanJobState,
  SiteCategory,
  SiteStatus,
  SuggestionState,
  UpsertSiteInput,
} from '../lib/types.ts';
import type { BrowserBindingLike } from '../scanner/browser-run.ts';
import type { ScannerEngine } from '../scanner/engine.ts';
import {
  runSiteScan,
  type CronEnv,
  type R2LikeBucket,
} from '../scanner/orchestrator.ts';
import { SsrfBlockedError, assertSafePublicUrl } from '../scanner/ssrf.ts';
import { InvalidUrlError, normalizeTargetUrl } from '../scanner/url.ts';
import {
  InvalidJsonError,
  PayloadTooLargeError,
  VALID_SITE_CATEGORIES,
  apiJson,
  normalizeApiPathname,
  readJsonWithLimit,
} from './api-public.ts';
import { purgeDomainEdgeCache } from './cache.ts';
import { verifyAdminRequest, type AuthEnv } from './auth.ts';

export interface AdminApiEnv extends AuthEnv {
  DB: D1LikeDatabase;
  MEDIA: R2LikeBucket;
  BROWSER: BrowserBindingLike;
  SITE_URL?: string;
  CF_VERSION_METADATA?: { id: string };
}

export interface AdminApiOptions {
  fetchImpl?: typeof fetch;
  engineFactory?: (env: CronEnv) => ScannerEngine | Promise<ScannerEngine>;
  now?: () => Date;
  scanGroupIdFactory?: () => string;
}

const ADMIN_MAX_BYTES = 16 * 1024;
const ADMIN_BULK_MAX_BYTES = 128 * 1024;
const MAX_BULK_SITES = 100;
const MAX_DISPLAY_NAME_LEN = 200;
const MAX_ADMIN_NOTE_LEN = 2000;
const COUNTRY_CODE_RE = /^[A-Za-z]{2}$/;

const ADMIN_HEADERS: Record<string, string> = {
  'X-Robots-Tag': 'noindex, nofollow',
};

const VALID_OPT_OUT_REASONS: ReadonlySet<OptOutReason> = new Set([
  'owner_request',
  'legal',
  'abuse',
]);

const VALID_SITE_STATUSES: ReadonlySet<SiteStatus> = new Set([
  'pending',
  'active',
  'stale',
  'blocked_waf',
  'blocked_robots',
  'paywall',
  'error',
  'paused',
  'removed',
]);

const VALID_JOB_STATES: ReadonlySet<ScanJobState> = new Set([
  'queued',
  'running',
  'done',
  'failed',
]);

const VALID_SUGGESTION_STATES: ReadonlySet<SuggestionState> = new Set([
  'pending',
  'approved',
  'rejected',
  'duplicate',
  'opted_out',
]);

const VALID_APPEAL_STATES: ReadonlySet<AppealState> = new Set([
  'open',
  'resolved',
  'dismissed',
]);

function adminJson(
  body: unknown,
  status: number,
  extraHeaders: Record<string, string> = {},
): Response {
  return apiJson(body, status, { ...ADMIN_HEADERS, ...extraHeaders });
}

function parsePositiveIntId(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num <= 0) return null;
  return num;
}

function parseListLimit(raw: string | null, fallback: number, max: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(1, Math.floor(parsed)));
}

function parseBooleanFlag(value: unknown): (0 | 1) | null {
  if (value === true || value === 1) return 1;
  if (value === false || value === 0) return 0;
  return null;
}

function validateSafeUrl(raw: unknown): { url: string; domain: string } | { error: string } {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { error: 'invalid_url' };
  }
  try {
    const normalized = normalizeTargetUrl(raw);
    assertSafePublicUrl(normalized.url);
    return { url: normalized.url, domain: normalized.domain };
  } catch (err) {
    if (err instanceof SsrfBlockedError) return { error: 'ssrf_blocked' };
    if (err instanceof InvalidUrlError) return { error: 'invalid_url' };
    return { error: 'invalid_url' };
  }
}

function parseNextScanAt(raw: unknown): { ok: true; value: string | null } | { ok: false } {
  if (raw === null || raw === '') {
    return { ok: true, value: null };
  }
  if (typeof raw !== 'string') {
    return { ok: false };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  if (Number.isNaN(Date.parse(trimmed))) {
    return { ok: false };
  }
  return { ok: true, value: trimmed };
}

function parseOptOutReason(raw: unknown): OptOutReason | null {
  if (raw === undefined || raw === null || raw === '') {
    return 'owner_request';
  }
  if (typeof raw === 'string' && VALID_OPT_OUT_REASONS.has(raw as OptOutReason)) {
    return raw as OptOutReason;
  }
  return null;
}

async function deleteR2KeysBestEffort(
  media: R2LikeBucket | undefined,
  keys: string[],
): Promise<{ deleted: string[]; failed: string[] }> {
  if (keys.length === 0) {
    return { deleted: [], failed: [] };
  }
  if (!media) {
    console.error(
      JSON.stringify({
        event: 'r2_delete_failed',
        reason: 'missing_media_binding',
        keys,
      }),
    );
    return { deleted: [], failed: [...keys] };
  }
  const results = await Promise.allSettled(keys.map((key) => media.delete(key)));
  const deleted: string[] = [];
  const failed: string[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    const res = results[i]!;
    if (res.status === 'fulfilled') {
      deleted.push(key);
    } else {
      failed.push(key);
      console.error(
        JSON.stringify({
          event: 'r2_delete_failed',
          key,
          error: res.reason instanceof Error ? res.reason.message : String(res.reason),
        }),
      );
    }
  }
  return { deleted, failed };
}

interface ParsedSitePayload {
  domain: string;
  homepage_url?: string;
  display_name?: string;
  category?: SiteCategory;
  country?: string;
  sample_url?: string | null;
  is_published?: 0 | 1;
  is_featured_top100?: 0 | 1;
  status?: SiteStatus;
  next_scan_at?: string | null;
}

function parseSitePayload(
  raw: unknown,
  requireDisplayName = false,
): { ok: true; fields: ParsedSitePayload } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'invalid_item' };
  }
  const body = raw as Record<string, unknown>;

  const hasUrlField = body.homepage_url !== undefined || body.url !== undefined;
  let homepageUrl: string | undefined;
  let urlDomain: string | undefined;
  if (hasUrlField) {
    const urlSource = body.homepage_url !== undefined ? body.homepage_url : body.url;
    const validatedHome = validateSafeUrl(urlSource);
    if ('error' in validatedHome) {
      return { ok: false, error: validatedHome.error };
    }
    homepageUrl = validatedHome.url;
    urlDomain = validatedHome.domain;
  }

  let explicitDomain: string | undefined;
  if (body.domain !== undefined && body.domain !== null && body.domain !== '') {
    if (typeof body.domain !== 'string') {
      return { ok: false, error: 'invalid_domain' };
    }
    const normalizedDom = normalizeDomainKey(body.domain);
    if (!normalizedDom) {
      return { ok: false, error: 'invalid_domain' };
    }
    explicitDomain = normalizedDom;
  }

  if (urlDomain && explicitDomain && explicitDomain !== urlDomain) {
    return { ok: false, error: 'domain_mismatch' };
  }

  const domain = urlDomain ?? explicitDomain;
  if (!domain) {
    return { ok: false, error: 'invalid_url' };
  }
  if (!urlDomain && explicitDomain) {
    const check = validateSafeUrl(`https://${explicitDomain}/`);
    if ('error' in check) {
      return { ok: false, error: check.error };
    }
  }

  let displayName: string | undefined;
  if (body.display_name !== undefined && body.display_name !== null && body.display_name !== '') {
    if (typeof body.display_name !== 'string') {
      return { ok: false, error: 'invalid_display_name' };
    }
    const trimmed = body.display_name.trim();
    if (!trimmed || trimmed.length > MAX_DISPLAY_NAME_LEN) {
      return { ok: false, error: 'invalid_display_name' };
    }
    displayName = trimmed;
  } else if (requireDisplayName) {
    return { ok: false, error: 'invalid_display_name' };
  }

  let category: SiteCategory | undefined;
  if (body.category !== undefined && body.category !== null && body.category !== '') {
    if (
      typeof body.category !== 'string' ||
      !VALID_SITE_CATEGORIES.has(body.category as SiteCategory)
    ) {
      return { ok: false, error: 'invalid_category' };
    }
    category = body.category as SiteCategory;
  }

  let country: string | undefined;
  if (body.country !== undefined && body.country !== null && body.country !== '') {
    if (typeof body.country !== 'string' || !COUNTRY_CODE_RE.test(body.country.trim())) {
      return { ok: false, error: 'invalid_country' };
    }
    country = body.country.trim().toUpperCase();
  }

  let sampleUrl: string | null | undefined;
  if (body.sample_url !== undefined) {
    if (body.sample_url === null || body.sample_url === '') {
      sampleUrl = null;
    } else {
      const validatedSample = validateSafeUrl(body.sample_url);
      if ('error' in validatedSample) {
        return { ok: false, error: 'invalid_sample_url' };
      }
      sampleUrl = validatedSample.url;
    }
  }

  let isPublished: (0 | 1) | undefined;
  if (body.is_published !== undefined) {
    const parsed = parseBooleanFlag(body.is_published);
    if (parsed === null) {
      return { ok: false, error: 'invalid_is_published' };
    }
    isPublished = parsed;
  }

  let isFeatured: (0 | 1) | undefined;
  if (body.is_featured_top100 !== undefined) {
    const parsed = parseBooleanFlag(body.is_featured_top100);
    if (parsed === null) {
      return { ok: false, error: 'invalid_is_featured_top100' };
    }
    isFeatured = parsed;
  }

  let status: SiteStatus | undefined;
  if (body.status !== undefined) {
    if (typeof body.status !== 'string' || !VALID_SITE_STATUSES.has(body.status as SiteStatus)) {
      return { ok: false, error: 'invalid_status' };
    }
    if (body.status === 'removed') {
      return { ok: false, error: 'use_remove_endpoint' };
    }
    status = body.status as SiteStatus;
  }

  let nextScanAt: string | null | undefined;
  if (body.next_scan_at !== undefined) {
    const parsed = parseNextScanAt(body.next_scan_at);
    if (!parsed.ok) {
      return { ok: false, error: 'invalid_next_scan_at' };
    }
    nextScanAt = parsed.value;
  }

  return {
    ok: true,
    fields: {
      domain,
      ...(homepageUrl !== undefined ? { homepage_url: homepageUrl } : {}),
      ...(displayName !== undefined ? { display_name: displayName } : {}),
      ...(category !== undefined ? { category } : {}),
      ...(country !== undefined ? { country } : {}),
      ...(sampleUrl !== undefined ? { sample_url: sampleUrl } : {}),
      ...(isPublished !== undefined ? { is_published: isPublished } : {}),
      ...(isFeatured !== undefined ? { is_featured_top100: isFeatured } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(nextScanAt !== undefined ? { next_scan_at: nextScanAt } : {}),
    },
  };
}

function buildSiteUpdatePatch(fields: ParsedSitePayload): UpdateSitePatch {
  const patch: UpdateSitePatch = {};
  if (fields.display_name !== undefined) patch.display_name = fields.display_name;
  if (fields.category !== undefined) patch.category = fields.category;
  if (fields.country !== undefined) patch.country = fields.country;
  if (fields.homepage_url !== undefined) patch.homepage_url = fields.homepage_url;
  if (fields.sample_url !== undefined) patch.sample_url = fields.sample_url;
  if (fields.is_published !== undefined) patch.is_published = fields.is_published;
  if (fields.is_featured_top100 !== undefined) patch.is_featured_top100 = fields.is_featured_top100;
  if (fields.status !== undefined) patch.status = fields.status;
  if (fields.next_scan_at !== undefined) patch.next_scan_at = fields.next_scan_at;
  return patch;
}

function buildNewSiteInput(
  fields: ParsedSitePayload,
  defaults: { category?: SiteCategory } = {},
): UpsertSiteInput | null {
  if (!fields.homepage_url) {
    return null;
  }
  return {
    domain: fields.domain,
    display_name: fields.display_name ?? fields.domain,
    category: fields.category ?? defaults.category ?? 'other',
    country: fields.country ?? 'GL',
    homepage_url: fields.homepage_url,
    ...(fields.sample_url !== undefined ? { sample_url: fields.sample_url } : {}),
    ...(fields.is_published !== undefined ? { is_published: fields.is_published } : {}),
    ...(fields.is_featured_top100 !== undefined
      ? { is_featured_top100: fields.is_featured_top100 }
      : {}),
    ...(fields.status !== undefined ? { status: fields.status } : {}),
    ...(fields.next_scan_at !== undefined ? { next_scan_at: fields.next_scan_at } : {}),
  };
}

async function readBodyOrError(
  request: Request,
  maxBytes: number,
  options: { allowEmpty?: boolean } = {},
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: Response }> {
  try {
    const body = await readJsonWithLimit(request, maxBytes, options);
    return { ok: true, body };
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return { ok: false, response: adminJson({ error: 'payload_too_large' }, 413) };
    }
    if (err instanceof InvalidJsonError) {
      return { ok: false, response: adminJson({ error: 'invalid_json' }, 400) };
    }
    return { ok: false, response: adminJson({ error: 'invalid_json' }, 400) };
  }
}

async function handleListSites(url: URL, env: AdminApiEnv): Promise<Response> {
  const statusParam = url.searchParams.get('status');
  const categoryParam = url.searchParams.get('category');

  let status: SiteStatus | undefined;
  if (statusParam) {
    if (!VALID_SITE_STATUSES.has(statusParam as SiteStatus)) {
      return adminJson({ error: 'invalid_status' }, 400);
    }
    status = statusParam as SiteStatus;
  }

  let category: SiteCategory | undefined;
  if (categoryParam) {
    if (!VALID_SITE_CATEGORIES.has(categoryParam as SiteCategory)) {
      return adminJson({ error: 'invalid_category' }, 400);
    }
    category = categoryParam as SiteCategory;
  }

  const limit = parseListLimit(url.searchParams.get('limit'), 500, 1000);
  const sites = await listAllSites(env.DB, { status, category, limit });
  return adminJson({ sites }, 200);
}

async function handleCreateSite(request: Request, env: AdminApiEnv): Promise<Response> {
  const bodyRes = await readBodyOrError(request, ADMIN_MAX_BYTES);
  if (!bodyRes.ok) return bodyRes.response;

  const parsed = parseSitePayload(bodyRes.body, false);
  if (!parsed.ok) {
    return adminJson({ error: parsed.error }, 400);
  }

  if (await isOptedOut(env.DB, parsed.fields.domain)) {
    return adminJson({ error: 'opted_out' }, 409);
  }

  const existing = await getSiteByDomain(env.DB, parsed.fields.domain);
  if (existing && existing.status === 'removed') {
    return adminJson({ error: 'opted_out' }, 409);
  }

  try {
    if (existing) {
      const site = await updateSiteById(env.DB, existing.id, buildSiteUpdatePatch(parsed.fields));
      return adminJson({ site: site ?? existing }, 200);
    }
    const newInput = buildNewSiteInput(parsed.fields);
    if (!newInput) {
      return adminJson({ error: 'invalid_url' }, 400);
    }
    const site = await upsertSite(env.DB, newInput);
    return adminJson({ site }, 201);
  } catch (err) {
    if (err instanceof OptedOutDomainError) {
      return adminJson({ error: 'opted_out' }, 409);
    }
    throw err;
  }
}

async function handleBulkSites(request: Request, env: AdminApiEnv): Promise<Response> {
  const bodyRes = await readBodyOrError(request, ADMIN_BULK_MAX_BYTES);
  if (!bodyRes.ok) return bodyRes.response;

  const rawSites = bodyRes.body.sites;
  if (!Array.isArray(rawSites)) {
    return adminJson({ error: 'invalid_sites_array' }, 400);
  }
  if (rawSites.length > MAX_BULK_SITES) {
    return adminJson({ error: 'too_many_sites', max: MAX_BULK_SITES }, 400);
  }

  const created: string[] = [];
  const updated: string[] = [];
  const skipped_opted_out: string[] = [];
  const errors: Array<{ index: number; url?: string; error: string }> = [];

  for (let i = 0; i < rawSites.length; i += 1) {
    const item = rawSites[i];
    const parsed = parseSitePayload(item, false);
    if (!parsed.ok) {
      const candidateUrl =
        item && typeof item === 'object' && !Array.isArray(item)
          ? String((item as Record<string, unknown>).homepage_url ?? (item as Record<string, unknown>).url ?? '')
          : '';
      errors.push({
        index: i,
        ...(candidateUrl ? { url: candidateUrl.slice(0, 200) } : {}),
        error: parsed.error,
      });
      continue;
    }

    if (await isOptedOut(env.DB, parsed.fields.domain)) {
      skipped_opted_out.push(parsed.fields.domain);
      continue;
    }

    const existing = await getSiteByDomain(env.DB, parsed.fields.domain);
    if (existing && existing.status === 'removed') {
      skipped_opted_out.push(parsed.fields.domain);
      continue;
    }

    try {
      if (existing) {
        await updateSiteById(env.DB, existing.id, buildSiteUpdatePatch(parsed.fields));
        updated.push(parsed.fields.domain);
      } else {
        const newInput = buildNewSiteInput(parsed.fields);
        if (!newInput) {
          errors.push({ index: i, error: 'invalid_url' });
          continue;
        }
        await upsertSite(env.DB, newInput);
        created.push(parsed.fields.domain);
      }
    } catch (err) {
      if (err instanceof OptedOutDomainError) {
        skipped_opted_out.push(parsed.fields.domain);
      } else {
        errors.push({
          index: i,
          ...(parsed.fields.homepage_url ? { url: parsed.fields.homepage_url } : {}),
          error: 'db_error',
        });
      }
    }
  }

  return adminJson({ created, updated, skipped_opted_out, errors }, 200);
}

async function handlePatchSite(
  request: Request,
  id: number,
  env: AdminApiEnv,
): Promise<Response> {
  const existing = await getSiteById(env.DB, id);
  if (!existing) {
    return adminJson({ error: 'not_found' }, 404);
  }
  if (existing.status === 'removed' || (await isOptedOut(env.DB, existing.domain))) {
    return adminJson({ error: 'opted_out' }, 409);
  }

  const bodyRes = await readBodyOrError(request, ADMIN_MAX_BYTES);
  if (!bodyRes.ok) return bodyRes.response;
  const body = bodyRes.body;

  const patch: UpdateSitePatch = {};

  if (body.display_name !== undefined) {
    if (typeof body.display_name !== 'string') {
      return adminJson({ error: 'invalid_display_name' }, 400);
    }
    const trimmed = body.display_name.trim();
    if (!trimmed || trimmed.length > MAX_DISPLAY_NAME_LEN) {
      return adminJson({ error: 'invalid_display_name' }, 400);
    }
    patch.display_name = trimmed;
  }

  if (body.category !== undefined) {
    if (
      typeof body.category !== 'string' ||
      !VALID_SITE_CATEGORIES.has(body.category as SiteCategory)
    ) {
      return adminJson({ error: 'invalid_category' }, 400);
    }
    patch.category = body.category as SiteCategory;
  }

  if (body.country !== undefined) {
    if (typeof body.country !== 'string' || !COUNTRY_CODE_RE.test(body.country.trim())) {
      return adminJson({ error: 'invalid_country' }, 400);
    }
    patch.country = body.country.trim().toUpperCase();
  }

  if (body.homepage_url !== undefined) {
    const validatedHome = validateSafeUrl(body.homepage_url);
    if ('error' in validatedHome) {
      return adminJson({ error: validatedHome.error }, 400);
    }
    if (validatedHome.domain !== existing.domain) {
      return adminJson({ error: 'domain_mismatch' }, 400);
    }
    patch.homepage_url = validatedHome.url;
  }

  if (body.sample_url !== undefined) {
    if (body.sample_url === null || body.sample_url === '') {
      patch.sample_url = null;
    } else {
      const validatedSample = validateSafeUrl(body.sample_url);
      if ('error' in validatedSample) {
        return adminJson({ error: 'invalid_sample_url' }, 400);
      }
      patch.sample_url = validatedSample.url;
    }
  }

  if (body.is_published !== undefined) {
    const parsed = parseBooleanFlag(body.is_published);
    if (parsed === null) {
      return adminJson({ error: 'invalid_is_published' }, 400);
    }
    patch.is_published = parsed;
  }

  if (body.is_featured_top100 !== undefined) {
    const parsed = parseBooleanFlag(body.is_featured_top100);
    if (parsed === null) {
      return adminJson({ error: 'invalid_is_featured_top100' }, 400);
    }
    patch.is_featured_top100 = parsed;
  }

  if (body.status !== undefined) {
    if (typeof body.status !== 'string' || !VALID_SITE_STATUSES.has(body.status as SiteStatus)) {
      return adminJson({ error: 'invalid_status' }, 400);
    }
    if (body.status === 'removed') {
      return adminJson({ error: 'use_remove_endpoint' }, 400);
    }
    patch.status = body.status as SiteStatus;
  }

  if (body.next_scan_at !== undefined) {
    const parsed = parseNextScanAt(body.next_scan_at);
    if (!parsed.ok) {
      return adminJson({ error: 'invalid_next_scan_at' }, 400);
    }
    patch.next_scan_at = parsed.value;
  }

  try {
    const site = await updateSiteById(env.DB, id, patch);
    if (!site) {
      return adminJson({ error: 'not_found' }, 404);
    }
    return adminJson({ site }, 200);
  } catch (err) {
    if (err instanceof OptedOutDomainError) {
      return adminJson({ error: 'opted_out' }, 409);
    }
    throw err;
  }
}

async function handleDeleteSite(
  id: number,
  env: AdminApiEnv,
  requestOrigin: string,
): Promise<Response> {
  const result = await deleteSiteById(env.DB, id);
  if (!result.deleted) {
    return adminJson({ error: 'not_found' }, 404);
  }
  const r2Cleanup = await deleteR2KeysBestEffort(env.MEDIA, result.r2KeysToDelete);
  if (result.domain) {
    await purgeDomainEdgeCache(result.domain, {
      requestOrigin,
      siteUrl: env.SITE_URL,
      versionId: env.CF_VERSION_METADATA?.id,
    });
  }
  return adminJson(
    {
      deleted: true,
      id,
      domain: result.domain,
      deleted_r2_keys: r2Cleanup.deleted,
      failed_r2_keys: r2Cleanup.failed,
    },
    200,
  );
}

async function handleScanSite(
  id: number,
  url: URL,
  env: AdminApiEnv,
  options: AdminApiOptions,
): Promise<Response> {
  const mode = url.searchParams.get('mode');
  if (mode !== null && mode !== 'queue' && mode !== 'inline') {
    return adminJson({ error: 'invalid_mode' }, 400);
  }

  const site = await getSiteById(env.DB, id);
  if (!site) {
    return adminJson({ error: 'not_found' }, 404);
  }
  if (site.status === 'removed' || (await isOptedOut(env.DB, site.domain))) {
    return adminJson({ error: 'opted_out' }, 409);
  }

  if (mode === 'queue') {
    try {
      const job = await enqueueScanJob(env.DB, site.id, 'admin');
      return adminJson({ queued: true, job }, 202);
    } catch (err) {
      if (err instanceof OptedOutDomainError) {
        return adminJson({ error: 'opted_out' }, 409);
      }
      throw err;
    }
  }

  const engine = options.engineFactory
    ? await options.engineFactory(env)
    : (await import('../scanner/browser-run.ts')).createBrowserRunEngine(env.BROWSER);

  const summary = await runSiteScan(site, {
    db: env.DB,
    media: env.MEDIA,
    engine,
    now: options.now,
    scanGroupIdFactory: options.scanGroupIdFactory,
  });

  if (summary.skipReason === 'opted_out' || summary.skipReason === 'removed') {
    return adminJson({ error: 'opted_out', summary }, 409);
  }

  return adminJson({ queued: false, summary }, 200);
}

async function handleRemoveSite(
  request: Request,
  id: number,
  env: AdminApiEnv,
  requestOrigin: string,
): Promise<Response> {
  const bodyRes = await readBodyOrError(request, ADMIN_MAX_BYTES, { allowEmpty: true });
  if (!bodyRes.ok) return bodyRes.response;

  const reason = parseOptOutReason(bodyRes.body.reason);
  if (!reason) {
    return adminJson({ error: 'invalid_reason' }, 400);
  }

  let appealId: number | null = null;
  if (bodyRes.body.appeal_id !== undefined && bodyRes.body.appeal_id !== null) {
    if (
      typeof bodyRes.body.appeal_id !== 'number' ||
      !Number.isSafeInteger(bodyRes.body.appeal_id) ||
      bodyRes.body.appeal_id <= 0
    ) {
      return adminJson({ error: 'invalid_appeal_id' }, 400);
    }
    const appeal = await getAppealById(env.DB, bodyRes.body.appeal_id);
    if (!appeal) {
      return adminJson({ error: 'appeal_not_found' }, 404);
    }
    appealId = appeal.id;
  }

  const site = await getSiteById(env.DB, id);
  if (!site) {
    return adminJson({ error: 'not_found' }, 404);
  }

  const removed = await markSiteRemoved(env.DB, site.domain, reason, appealId);
  const r2Cleanup = await deleteR2KeysBestEffort(env.MEDIA, removed.r2KeysToDelete);
  await purgeDomainEdgeCache(removed.domain, {
    requestOrigin,
    siteUrl: env.SITE_URL,
    versionId: env.CF_VERSION_METADATA?.id,
  });

  return adminJson(
    {
      removed: true,
      domain: removed.domain,
      site_id: removed.siteId,
      deleted_r2_keys: r2Cleanup.deleted,
      failed_r2_keys: r2Cleanup.failed,
    },
    200,
  );
}

async function handlePatchSuggestion(
  request: Request,
  id: number,
  env: AdminApiEnv,
): Promise<Response> {
  const bodyRes = await readBodyOrError(request, ADMIN_MAX_BYTES);
  if (!bodyRes.ok) return bodyRes.response;
  const body = bodyRes.body;

  const action = body.action;
  if (action !== 'approve' && action !== 'reject' && action !== 'duplicate') {
    return adminJson({ error: 'invalid_action' }, 400);
  }

  const suggestion = await getSuggestionById(env.DB, id);
  if (!suggestion) {
    return adminJson({ error: 'not_found' }, 404);
  }
  if (suggestion.state !== 'pending') {
    return adminJson({ error: 'already_reviewed', state: suggestion.state }, 409);
  }

  if (action === 'reject') {
    const updated = await updateSuggestionState(env.DB, id, 'rejected');
    return adminJson({ suggestion: updated }, 200);
  }
  if (action === 'duplicate') {
    const updated = await updateSuggestionState(env.DB, id, 'duplicate');
    return adminJson({ suggestion: updated }, 200);
  }

  const validated = validateSafeUrl(suggestion.url);
  if ('error' in validated) {
    return adminJson({ error: validated.error }, 400);
  }
  if (await isOptedOut(env.DB, validated.domain)) {
    return adminJson({ error: 'opted_out' }, 409);
  }

  const existing = await getSiteByDomain(env.DB, validated.domain);
  if (existing && existing.status === 'removed') {
    return adminJson({ error: 'opted_out' }, 409);
  }
  if (existing) {
    try {
      const job = await enqueueScanJob(env.DB, existing.id, 'admin');
      const updated = await updateSuggestionState(env.DB, id, 'approved');
      return adminJson({ suggestion: updated, site: existing, job, site_existed: true }, 200);
    } catch (err) {
      if (err instanceof OptedOutDomainError) {
        return adminJson({ error: 'opted_out' }, 409);
      }
      throw err;
    }
  }

  const sitePayload = parseSitePayload(
    {
      homepage_url: validated.url,
      display_name: body.display_name,
      category: body.category,
      country: body.country,
      sample_url: body.sample_url,
      is_published: body.is_published,
      is_featured_top100: body.is_featured_top100,
    },
    false,
  );
  if (!sitePayload.ok) {
    return adminJson({ error: sitePayload.error }, 400);
  }

  const newInput = buildNewSiteInput(sitePayload.fields, {
    category: suggestion.category_hint ?? 'other',
  });
  if (!newInput) {
    return adminJson({ error: 'invalid_url' }, 400);
  }

  try {
    const site = await upsertSite(env.DB, newInput);
    const job = await enqueueScanJob(env.DB, site.id, 'admin');
    const updated = await updateSuggestionState(env.DB, id, 'approved');
    return adminJson({ suggestion: updated, site, job, site_existed: false }, 200);
  } catch (err) {
    if (err instanceof OptedOutDomainError) {
      return adminJson({ error: 'opted_out' }, 409);
    }
    throw err;
  }
}

async function handlePatchAppeal(
  request: Request,
  id: number,
  env: AdminApiEnv,
  requestOrigin: string,
): Promise<Response> {
  const bodyRes = await readBodyOrError(request, ADMIN_MAX_BYTES);
  if (!bodyRes.ok) return bodyRes.response;
  const body = bodyRes.body;

  const action = body.action;
  if (
    action !== 'resolve_remove' &&
    action !== 'resolve_rescan' &&
    action !== 'resolve' &&
    action !== 'dismiss'
  ) {
    return adminJson({ error: 'invalid_action' }, 400);
  }

  const appeal = await getAppealById(env.DB, id);
  if (!appeal) {
    return adminJson({ error: 'not_found' }, 404);
  }

  let adminNote: string | null = null;
  if (body.admin_note !== undefined && body.admin_note !== null) {
    if (typeof body.admin_note !== 'string') {
      return adminJson({ error: 'invalid_admin_note' }, 400);
    }
    const trimmed = body.admin_note.trim();
    if (trimmed.length > MAX_ADMIN_NOTE_LEN) {
      return adminJson({ error: 'admin_note_too_long' }, 400);
    }
    adminNote = trimmed || null;
  }

  const clearEmailFlag = body.clear_email === true;

  if (action === 'resolve_remove') {
    const reason = parseOptOutReason(body.reason);
    if (!reason) {
      return adminJson({ error: 'invalid_reason' }, 400);
    }
    const removed = await markSiteRemoved(env.DB, appeal.domain, reason, appeal.id);
    const r2Cleanup = await deleteR2KeysBestEffort(env.MEDIA, removed.r2KeysToDelete);
    await purgeDomainEdgeCache(removed.domain, {
      requestOrigin,
      siteUrl: env.SITE_URL,
      versionId: env.CF_VERSION_METADATA?.id,
    });
    // Always clear contact email upon permanent removal resolution.
    const updated = await resolveAppeal(env.DB, appeal.id, 'resolved', adminNote, true);
    return adminJson(
      {
        appeal: updated,
        removed: true,
        domain: removed.domain,
        site_id: removed.siteId,
        deleted_r2_keys: r2Cleanup.deleted,
        failed_r2_keys: r2Cleanup.failed,
      },
      200,
    );
  }

  if (action === 'resolve_rescan') {
    const site = await getSiteByDomain(env.DB, appeal.domain);
    if (!site) {
      return adminJson({ error: 'site_not_found' }, 404);
    }
    if (site.status === 'removed' || (await isOptedOut(env.DB, site.domain))) {
      return adminJson({ error: 'opted_out' }, 409);
    }
    try {
      const job = await enqueueScanJob(env.DB, site.id, 'appeal');
      const updated = await resolveAppeal(
        env.DB,
        appeal.id,
        'resolved',
        adminNote,
        clearEmailFlag,
      );
      return adminJson({ appeal: updated, job }, 200);
    } catch (err) {
      if (err instanceof OptedOutDomainError) {
        return adminJson({ error: 'opted_out' }, 409);
      }
      throw err;
    }
  }

  const nextState: AppealState = action === 'dismiss' ? 'dismissed' : 'resolved';
  const updated = await resolveAppeal(env.DB, appeal.id, nextState, adminNote, clearEmailFlag);
  return adminJson({ appeal: updated }, 200);
}

/**
 * Dispatches authenticated `/api/admin/*` endpoints.
 * Re-verifies admin auth fail-closed so direct calls are also protected.
 */
export async function handleAdminApi(
  request: Request,
  env: AdminApiEnv,
  options: AdminApiOptions = {},
): Promise<Response | null> {
  const auth = await verifyAdminRequest(request, env, options.fetchImpl);
  if (!auth.ok) {
    return adminJson(
      { error: auth.status === 401 ? 'unauthorized' : 'forbidden' },
      auth.status,
    );
  }

  const url = new URL(request.url);
  let pathname: string;
  try {
    pathname = normalizeApiPathname(url.pathname).toLowerCase();
  } catch {
    return adminJson({ error: 'bad_request' }, 400);
  }

  if (pathname !== '/api/admin' && !pathname.startsWith('/api/admin/')) {
    return null;
  }

  if (pathname === '/api/admin/stats') {
    if (request.method !== 'GET') {
      return adminJson({ error: 'method_not_allowed' }, 405, { Allow: 'GET' });
    }
    const stats = await getAdminStats(env.DB);
    return adminJson(stats, 200);
  }

  if (pathname === '/api/admin/jobs') {
    if (request.method !== 'GET') {
      return adminJson({ error: 'method_not_allowed' }, 405, { Allow: 'GET' });
    }
    const stateParam = url.searchParams.get('state');
    let state: ScanJobState | undefined;
    if (stateParam) {
      if (!VALID_JOB_STATES.has(stateParam as ScanJobState)) {
        return adminJson({ error: 'invalid_state' }, 400);
      }
      state = stateParam as ScanJobState;
    }
    const limit = parseListLimit(url.searchParams.get('limit'), 100, 500);
    const jobs = await listRecentJobs(env.DB, state, limit);
    return adminJson({ jobs }, 200);
  }

  if (pathname === '/api/admin/sites') {
    if (request.method === 'GET') {
      return handleListSites(url, env);
    }
    if (request.method === 'POST') {
      return handleCreateSite(request, env);
    }
    return adminJson({ error: 'method_not_allowed' }, 405, { Allow: 'GET, POST' });
  }

  if (pathname === '/api/admin/sites/bulk') {
    if (request.method !== 'POST') {
      return adminJson({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
    }
    return handleBulkSites(request, env);
  }

  const siteActionMatch = /^\/api\/admin\/sites\/([^/]+)\/(scan|remove)$/.exec(pathname);
  if (siteActionMatch) {
    const id = parsePositiveIntId(siteActionMatch[1]!);
    if (id === null) {
      return adminJson({ error: 'invalid_id' }, 400);
    }
    if (request.method !== 'POST') {
      return adminJson({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
    }
    if (siteActionMatch[2] === 'scan') {
      return handleScanSite(id, url, env, options);
    }
    return handleRemoveSite(request, id, env, url.origin);
  }

  const siteIdMatch = /^\/api\/admin\/sites\/([^/]+)$/.exec(pathname);
  if (siteIdMatch) {
    const id = parsePositiveIntId(siteIdMatch[1]!);
    if (id === null) {
      return adminJson({ error: 'invalid_id' }, 400);
    }
    if (request.method === 'GET') {
      const site = await getSiteById(env.DB, id);
      if (!site) return adminJson({ error: 'not_found' }, 404);
      return adminJson({ site }, 200);
    }
    if (request.method === 'PATCH') {
      return handlePatchSite(request, id, env);
    }
    if (request.method === 'DELETE') {
      return handleDeleteSite(id, env, url.origin);
    }
    return adminJson({ error: 'method_not_allowed' }, 405, { Allow: 'GET, PATCH, DELETE' });
  }

  if (pathname === '/api/admin/suggestions') {
    if (request.method !== 'GET') {
      return adminJson({ error: 'method_not_allowed' }, 405, { Allow: 'GET' });
    }
    const stateParam = url.searchParams.get('state');
    let state: SuggestionState | undefined;
    if (stateParam) {
      if (!VALID_SUGGESTION_STATES.has(stateParam as SuggestionState)) {
        return adminJson({ error: 'invalid_state' }, 400);
      }
      state = stateParam as SuggestionState;
    }
    const limit = parseListLimit(url.searchParams.get('limit'), 200, 500);
    const suggestions = await listSuggestions(env.DB, state, limit);
    return adminJson({ suggestions }, 200);
  }

  const suggestionIdMatch = /^\/api\/admin\/suggestions\/([^/]+)$/.exec(pathname);
  if (suggestionIdMatch) {
    const id = parsePositiveIntId(suggestionIdMatch[1]!);
    if (id === null) {
      return adminJson({ error: 'invalid_id' }, 400);
    }
    if (request.method === 'GET') {
      const suggestion = await getSuggestionById(env.DB, id);
      if (!suggestion) return adminJson({ error: 'not_found' }, 404);
      return adminJson({ suggestion }, 200);
    }
    if (request.method === 'PATCH') {
      return handlePatchSuggestion(request, id, env);
    }
    return adminJson({ error: 'method_not_allowed' }, 405, { Allow: 'GET, PATCH' });
  }

  if (pathname === '/api/admin/appeals') {
    if (request.method !== 'GET') {
      return adminJson({ error: 'method_not_allowed' }, 405, { Allow: 'GET' });
    }
    const stateParam = url.searchParams.get('state');
    let state: AppealState | undefined;
    if (stateParam) {
      if (!VALID_APPEAL_STATES.has(stateParam as AppealState)) {
        return adminJson({ error: 'invalid_state' }, 400);
      }
      state = stateParam as AppealState;
    }
    const limit = parseListLimit(url.searchParams.get('limit'), 200, 500);
    const appeals = await listAppeals(env.DB, state, limit);
    return adminJson({ appeals }, 200);
  }

  const appealIdMatch = /^\/api\/admin\/appeals\/([^/]+)$/.exec(pathname);
  if (appealIdMatch) {
    const id = parsePositiveIntId(appealIdMatch[1]!);
    if (id === null) {
      return adminJson({ error: 'invalid_id' }, 400);
    }
    if (request.method === 'GET') {
      const appeal = await getAppealById(env.DB, id);
      if (!appeal) return adminJson({ error: 'not_found' }, 404);
      return adminJson({ appeal }, 200);
    }
    if (request.method === 'PATCH') {
      return handlePatchAppeal(request, id, env, url.origin);
    }
    return adminJson({ error: 'method_not_allowed' }, 405, { Allow: 'GET, PATCH' });
  }

  if (pathname === '/api/admin/bmc') {
    if (request.method !== 'GET') {
      return adminJson({ error: 'method_not_allowed' }, 405, { Allow: 'GET' });
    }
    const { listAdminBmcOverview } = await import('./bmc.ts');
    const overview = await listAdminBmcOverview(env.DB);
    return adminJson(overview, 200);
  }

  return adminJson({ error: 'not_found' }, 404);
}
