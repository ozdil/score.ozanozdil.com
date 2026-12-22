// Safe R2 media serving for versioned scan screenshots (`scans/...`) and OG cards (`og/...`).

import type { R2LikeBucket } from '../scanner/orchestrator.ts';

const ALLOWED_MEDIA_PREFIXES = ['scans/', 'og/'] as const;
const SAFE_KEY_CHAR_RE = /^[a-z0-9._/-]+$/i;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_KEY_LENGTH = 512;

export function isSafeMediaKey(rawKey: string): boolean {
  if (typeof rawKey !== 'string') {
    return false;
  }
  if (!rawKey || rawKey.length > MAX_KEY_LENGTH) {
    return false;
  }
  if (rawKey.startsWith('/') || rawKey.includes('\\') || rawKey.includes('..')) {
    return false;
  }
  const lower = rawKey.toLowerCase();
  if (lower.includes('%00') || lower.includes('%2e') || lower.includes('%5c')) {
    return false;
  }
  if (CONTROL_CHAR_RE.test(rawKey)) {
    return false;
  }
  if (!ALLOWED_MEDIA_PREFIXES.some((prefix) => rawKey.startsWith(prefix))) {
    return false;
  }
  if (!SAFE_KEY_CHAR_RE.test(rawKey)) {
    return false;
  }
  const segments = rawKey.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    return false;
  }
  return true;
}

export function inferMediaContentType(key: string): string {
  const lower = key.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  return 'application/octet-stream';
}

function mediaNotFound(): Response {
  return new Response('Not Found', {
    status: 404,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export async function serveMediaFromR2(
  media: R2LikeBucket | undefined,
  rawKey: string,
  method = 'GET',
  cacheControl = 'public, max-age=31536000, immutable',
): Promise<Response> {
  if (!isSafeMediaKey(rawKey) || !media || typeof media.get !== 'function') {
    return mediaNotFound();
  }

  const obj = await media.get(rawKey);
  if (!obj) {
    return mediaNotFound();
  }

  const headers = new Headers({
    'Content-Type': obj.httpMetadata?.contentType || inferMediaContentType(rawKey),
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': cacheControl,
  });
  if (obj.etag) {
    headers.set('ETag', obj.etag);
  }

  if (method === 'HEAD') {
    await obj.body?.cancel?.().catch(() => undefined);
    return new Response(null, { status: 200, headers });
  }

  if (obj.body) {
    return new Response(obj.body, { status: 200, headers });
  }

  const bytes = await obj.arrayBuffer();
  return new Response(bytes, { status: 200, headers });
}
