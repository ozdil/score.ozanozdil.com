// Cloudflare Turnstile server-side verification and salted SHA-256 IP hashing.

const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TURNSTILE_TIMEOUT_MS = 5000;
const textEncoder = new TextEncoder();

export async function verifyTurnstileToken(
  token: string | null,
  remoteIp: string | null,
  secret: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (!token || !token.trim() || !secret || !secret.trim()) {
    return false;
  }

  const body = new URLSearchParams({
    secret: secret.trim(),
    response: token.trim(),
  });
  if (remoteIp && remoteIp.trim()) {
    body.set('remoteip', remoteIp.trim());
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TURNSTILE_TIMEOUT_MS);
  try {
    const response = await fetchImpl(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: controller.signal,
    });
    if (!response.ok) return false;
    const data: unknown = await response.json();
    return (
      data !== null &&
      typeof data === 'object' &&
      (data as { success?: unknown }).success === true
    );
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function hashIpAddress(ip: string | null, salt: string): Promise<string> {
  if (!salt || !salt.trim()) {
    throw new Error('IP hash salt must be non-empty');
  }
  if (!ip || !ip.trim()) {
    return 'unknown';
  }
  const digest = await crypto.subtle.digest(
    'SHA-256',
    textEncoder.encode(`${salt}:${ip.trim().toLowerCase()}`),
  );
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}
