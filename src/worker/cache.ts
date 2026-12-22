// Shared edge-cache key builder and best-effort invalidation helpers.
// Pure Web APIs only — zero Node built-ins.

import { normalizeDomainKey } from '../lib/db.ts';
import type { Locale } from '../lib/types.ts';

const LOCALES: readonly Locale[] = ['en', 'tr'];
const DEFAULT_SITE_URL = 'https://score.ozanozdil.com';

/** Builds a deterministic edge cache key incorporating locale and deploy version metadata. */
export function buildEdgeCacheKey(
  url: URL,
  locale: Locale,
  versionId?: string | null,
): string {
  const keyed = new URL(url.toString());
  keyed.searchParams.set('__locale', locale);
  if (versionId && versionId.trim()) {
    keyed.searchParams.set('__v', versionId.trim());
  }
  return keyed.toString();
}

export function getEdgeCache(): Cache | undefined {
  return (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;
}

/**
 * Best-effort removes cached `/s/<domain>` HTML entries (for both `en` and `tr`)
 * plus `/badge/<domain>.svg` and `/og/<domain>.png` from local `caches.default`.
 */
export async function purgeDomainEdgeCache(
  domain: string,
  options: {
    requestOrigin?: string;
    siteUrl?: string;
    versionId?: string | null;
  } = {},
): Promise<void> {
  const edgeCache = getEdgeCache();
  if (!edgeCache || typeof edgeCache.delete !== 'function') {
    return;
  }
  const canonical = normalizeDomainKey(domain);
  if (!canonical) {
    return;
  }

  const origins = new Set<string>();
  const siteOrigin = (options.siteUrl || DEFAULT_SITE_URL).trim().replace(/\/+$/, '') || DEFAULT_SITE_URL;
  origins.add(siteOrigin);
  if (options.requestOrigin) {
    const reqOrigin = options.requestOrigin.trim().replace(/\/+$/, '');
    if (reqOrigin) {
      origins.add(reqOrigin);
    }
  }

  const encoded = encodeURIComponent(canonical);
  const targets: string[] = [];
  for (const origin of origins) {
    const reportUrl = new URL(`/s/${encoded}`, origin);
    for (const locale of LOCALES) {
      targets.push(buildEdgeCacheKey(reportUrl, locale, options.versionId));
      const langUrl = new URL(`/s/${encoded}`, origin);
      langUrl.searchParams.set('lang', locale);
      targets.push(buildEdgeCacheKey(langUrl, locale, options.versionId));
    }
    targets.push(`${origin}/badge/${encoded}.svg`);
    targets.push(`${origin}/og/${encoded}.png`);
  }

  await Promise.allSettled(
    targets.map((urlStr) => edgeCache.delete(new Request(urlStr))),
  );
}
