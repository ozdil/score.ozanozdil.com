// Admin request authentication: constant-time Bearer API key comparison or
// Cloudflare Access RS256 JWT assertion verified against the team's JWKS endpoint.
// Uses only Web Crypto / Fetch APIs so it runs identically in Workers and Node 22.

export interface AuthEnv {
  ADMIN_API_KEY?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
}

export type AuthResult =
  | { ok: true; via: 'access' | 'api_key'; email?: string }
  | { ok: false; status: 401 | 403 };

interface JwkKey extends JsonWebKey {
  kid?: string;
  kty?: string;
  alg?: string;
  use?: string;
}

interface JwksResponse {
  keys?: JwkKey[];
}

interface JwtHeader {
  alg?: unknown;
  kid?: unknown;
}

interface JwtPayload {
  iss?: unknown;
  aud?: unknown;
  exp?: unknown;
  nbf?: unknown;
  email?: unknown;
}

const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
const JWKS_REFETCH_COOLDOWN_MS = 30_000;
const FETCH_TIMEOUT_MS = 5000;
const HOSTNAME_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const jwksCache = new Map<
  string,
  { keys: JwkKey[]; expiresAt: number; lastFetchAttemptAt: number }
>();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function decodeBase64Url(input: string): Uint8Array<ArrayBuffer> | null {
  if (!input || !BASE64URL_RE.test(input) || input.length % 4 === 1) {
    return null;
  }
  const padded = input.replace(/-/g, '+').replace(/_/g, '/').padEnd(
    Math.ceil(input.length / 4) * 4,
    '=',
  );
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function parseJsonBase64Url(segment: string): Record<string, unknown> | null {
  const bytes = decodeBase64Url(segment);
  if (!bytes) return null;
  try {
    const parsed: unknown = JSON.parse(textDecoder.decode(bytes));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function timingSafeStringEqual(a: string, b: string): Promise<boolean> {
  const [digestA, digestB] = await Promise.all([
    crypto.subtle.digest('SHA-256', textEncoder.encode(a)),
    crypto.subtle.digest('SHA-256', textEncoder.encode(b)),
  ]);
  const bytesA = new Uint8Array(digestA);
  const bytesB = new Uint8Array(digestB);
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= bytesA[i]! ^ bytesB[i]!;
  }
  return diff === 0;
}

function normalizeTeamDomain(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Reject explicit non-HTTPS schemes before stripping.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) && !/^https:\/\//i.test(trimmed)) {
    return null;
  }
  const stripped = trimmed.replace(/^https:\/\//i, '').replace(/\/+$/, '').toLowerCase();
  if (!HOSTNAME_RE.test(stripped)) {
    return null;
  }
  return stripped;
}

function extractAccessJwt(request: Request): string | null {
  const headerToken = request.headers.get('Cf-Access-Jwt-Assertion')?.trim();
  if (headerToken) return headerToken;

  const cookieHeader = request.headers.get('Cookie');
  if (!cookieHeader) return null;

  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const name = part.slice(0, eqIdx).trim();
    if (name === 'CF_Authorization') {
      const value = part.slice(eqIdx + 1).trim();
      if (value) return value;
    }
  }
  return null;
}

function audMatches(audClaim: unknown, expectedAud: string): boolean {
  if (typeof audClaim === 'string') {
    return audClaim === expectedAud;
  }
  if (Array.isArray(audClaim)) {
    return audClaim.some((entry) => typeof entry === 'string' && entry === expectedAud);
  }
  return false;
}

async function fetchJwks(teamDomain: string, fetchFn: typeof fetch): Promise<JwkKey[] | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetchFn(`https://${teamDomain}/cdn-cgi/access/certs`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const data: unknown = await response.json();
    if (!isPlainObject(data)) return null;
    const keys = (data as JwksResponse).keys;
    if (!Array.isArray(keys)) return null;
    return keys.filter((k): k is JwkKey => isPlainObject(k));
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function findMatchingJwk(keys: JwkKey[], kid: string): JwkKey | null {
  return (
    keys.find(
      (k) =>
        k.kid === kid &&
        k.kty === 'RSA' &&
        (k.alg === undefined || k.alg === 'RS256') &&
        (k.use === undefined || k.use === 'sig') &&
        typeof k.n === 'string' &&
        typeof k.e === 'string',
    ) ?? null
  );
}

async function resolveSigningKey(
  teamDomain: string,
  kid: string,
  fetchImpl: typeof fetch | undefined,
): Promise<JwkKey | null> {
  // Never share the in-isolate cache when a custom fetchImpl is injected (e.g., tests).
  if (fetchImpl !== undefined) {
    const keys = await fetchJwks(teamDomain, fetchImpl);
    return keys ? findMatchingJwk(keys, kid) : null;
  }

  const now = Date.now();
  const cached = jwksCache.get(teamDomain);
  const isFresh = Boolean(cached && cached.expiresAt > now);
  if (isFresh && cached) {
    const hit = findMatchingJwk(cached.keys, kid);
    if (hit) return hit;
  }
  if (cached && now - cached.lastFetchAttemptAt < JWKS_REFETCH_COOLDOWN_MS) {
    return null;
  }

  // Record attempt time before awaiting so concurrent or failing refreshes respect cooldown,
  // while preserving unexpired keys for valid tokens during key rotation or outages.
  jwksCache.set(teamDomain, {
    keys: isFresh && cached ? cached.keys : [],
    expiresAt: isFresh && cached ? cached.expiresAt : 0,
    lastFetchAttemptAt: now,
  });

  const freshKeys = await fetchJwks(teamDomain, fetch);
  if (!freshKeys) return null;
  jwksCache.set(teamDomain, {
    keys: freshKeys,
    expiresAt: now + JWKS_CACHE_TTL_MS,
    lastFetchAttemptAt: now,
  });
  return findMatchingJwk(freshKeys, kid);
}

export async function verifyAdminRequest(
  request: Request,
  env: AuthEnv,
  fetchImpl?: typeof fetch,
): Promise<AuthResult> {
  const authHeader = request.headers.get('Authorization')?.trim();
  if (authHeader && /^bearer(?:\s|$)/i.test(authHeader)) {
    const match = /^bearer\s+(\S+)$/i.exec(authHeader);
    const expectedKey = env.ADMIN_API_KEY?.trim();
    if (!match || !expectedKey) {
      return { ok: false, status: 401 };
    }
    const matches = await timingSafeStringEqual(match[1]!, expectedKey);
    return matches ? { ok: true, via: 'api_key' } : { ok: false, status: 401 };
  }

  const token = extractAccessJwt(request);
  if (!token) {
    return { ok: false, status: 401 };
  }

  const teamDomain = normalizeTeamDomain(env.ACCESS_TEAM_DOMAIN);
  const expectedAud = env.ACCESS_AUD?.trim();
  if (!teamDomain || !expectedAud) {
    return { ok: false, status: 403 };
  }

  const parts = token.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    return { ok: false, status: 403 };
  }
  const [headerB64, payloadB64, sigB64] = parts;

  const header = parseJsonBase64Url(headerB64) as JwtHeader | null;
  const payload = parseJsonBase64Url(payloadB64) as JwtPayload | null;
  const sigBytes = decodeBase64Url(sigB64);
  if (!header || !payload || !sigBytes) {
    return { ok: false, status: 403 };
  }

  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid.trim()) {
    return { ok: false, status: 403 };
  }

  const expectedIssuer = `https://${teamDomain}`;
  if (
    typeof payload.iss !== 'string' ||
    payload.iss.replace(/\/+$/, '') !== expectedIssuer
  ) {
    return { ok: false, status: 403 };
  }

  if (!audMatches(payload.aud, expectedAud)) {
    return { ok: false, status: 403 };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || nowSec >= payload.exp) {
    return { ok: false, status: 403 };
  }
  if (
    payload.nbf !== undefined &&
    (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf) || nowSec < payload.nbf)
  ) {
    return { ok: false, status: 403 };
  }

  const jwk = await resolveSigningKey(teamDomain, header.kid, fetchImpl);
  if (!jwk) {
    return { ok: false, status: 403 };
  }

  try {
    const cryptoKey = await crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    const signingInput = textEncoder.encode(`${headerB64}.${payloadB64}`);
    const verified = await crypto.subtle.verify(
      { name: 'RSASSA-PKCS1-v1_5' },
      cryptoKey,
      sigBytes,
      signingInput,
    );
    if (!verified) {
      return { ok: false, status: 403 };
    }
  } catch {
    return { ok: false, status: 403 };
  }

  const email =
    typeof payload.email === 'string' && payload.email.trim()
      ? payload.email.trim()
      : undefined;
  return email ? { ok: true, via: 'access', email } : { ok: true, via: 'access' };
}
