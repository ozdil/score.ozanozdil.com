// Content Security Policy builder for score.ozanozdil.com (mirrors ozanozdil.com conventions).
// Inline scripts are never granted blanket 'unsafe-inline': static inline scripts are allowlisted
// by sha256 hash (generated before build by scripts/csp-ozetleri.mjs), and injected scripts use a
// per-request nonce. Turnstile origins are added only when includeTurnstile is true.
import ozetler from './csp-ozetleri.json' with { type: 'json' };

export const CSP_RAPOR_YOLU = '/api/csp-rapor';
const TURNSTILE_ORIGIN = 'https://challenges.cloudflare.com';

const tirnakla = (liste: string[]) => liste.map((o) => `'${o}'`).join(' ');

export function yeniNonce(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b));
}

export function cspBasligi(nonce: string, includeTurnstile = false): string {
  const betik = [
    "'self'",
    `'nonce-${nonce}'`,
    "'report-sample'",
    ...(includeTurnstile ? [TURNSTILE_ORIGIN] : []),
    ...(ozetler.betik.length > 0 ? [tirnakla(ozetler.betik)] : []),
    ...(ozetler.olay.length > 0 ? ["'unsafe-hashes'", tirnakla(ozetler.olay)] : []),
  ].join(' ');
  const connectSrc = includeTurnstile ? `'self' ${TURNSTILE_ORIGIN}` : "'self'";
  const frameSrc = includeTurnstile ? `'self' ${TURNSTILE_ORIGIN}` : "'self'";
  return (
    [
      "default-src 'self'",
      `script-src ${betik}`,
      "style-src 'self' 'unsafe-inline'",
      "font-src 'self' data:",
      "img-src 'self' data: https:",
      `connect-src ${connectSrc}`,
      `frame-src ${frameSrc}`,
      "media-src 'self' data: https:",
      "object-src 'none'",
      "frame-ancestors 'none'",
      'upgrade-insecure-requests',
      "base-uri 'none'",
      "form-action 'self' mailto:",
      `report-uri ${CSP_RAPOR_YOLU}`,
      'report-to csp',
    ].join('; ') + ';'
  );
}

export const TRUSTED_TYPES_RAPOR_BASLIGI = "require-trusted-types-for 'script'; report-to csp;";
