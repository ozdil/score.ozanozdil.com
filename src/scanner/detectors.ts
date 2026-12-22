/**
 * Pure classification detectors for ad/tracker hosts, CMP consent buttons,
 * WAF/bot challenges, paywalls/login walls, and cookie banner dark patterns.
 *
 * Strictly obeys `src/scanner/blocklists.ts` matching contracts:
 * - DNS suffix matching (`host === entry || host.endsWith('.' + entry)`).
 * - Turkish lists normalized with `toLocaleLowerCase('tr-TR')`; English lists
 *   with invariant `toLowerCase()` so ASCII `'I AGREE'` never folds to `'ı'`.
 * - Reject keywords evaluated BEFORE accept keywords with Unicode word boundaries.
 * - `'disagree'` explicitly excluded when checking `'agree'`.
 */

import {
  ACCEPT_KEYWORDS_EN,
  ACCEPT_KEYWORDS_TR,
  AD_DOMAINS,
  COOKIE_BANNER_KEYWORDS_EN,
  COOKIE_BANNER_KEYWORDS_TR,
  REJECT_KEYWORDS_EN,
  REJECT_KEYWORDS_TR,
  TRACKER_DOMAINS,
} from './blocklists.ts';

export interface WafChallengeInput {
  status: number;
  title: string;
  bodySnippet: string;
  hasChallengeDom: boolean;
}

export interface PaywallCheckInput {
  jsonLdAccessible: boolean | null;
  overlayCoverage: number;
  visibleWordCount: number;
  hasPaywallMarkers: boolean;
  hasLoginForm: boolean;
}

export interface CookieBannerInput {
  text: string;
  areaRatio: number;
  hasRejectButton: boolean;
  rejectProminenceOk: boolean;
  hasCloseButton: boolean;
  blocksScroll: boolean;
  /** True only when 0 trackers, 0 pre-consent cookies, 0 ad scripts, and 0 ad iframes were observed. */
  isZeroTrackingSite?: boolean;
}

export interface CookieBannerClassification {
  isDarkPattern: boolean;
  penalty: number;
  reason: string;
}

const REGEX_CACHE = new Map<string, RegExp>();

const STRONG_CHALLENGE_TITLE_PATTERNS: readonly (readonly [string, string])[] = [
  ['just a moment', 'cloudflare_challenge'],
  ['attention required! | cloudflare', 'cloudflare_waf'],
  ['checking your browser', 'browser_check'],
  ['checking if the site connection is secure', 'cloudflare_challenge'],
  ['verify you are human', 'human_verification'],
  ['verifying you are human', 'human_verification'],
  ['pardon our interruption', 'bot_challenge'],
  ['ddos-guard', 'ddos_guard'],
  ['bot verification', 'bot_challenge'],
  ['sucuri website firewall', 'sucuri_waf'],
];

const STRONG_CHALLENGE_BODY_PATTERNS: readonly (readonly [string, string])[] = [
  ['cf-challenge', 'cloudflare_challenge'],
  ['challenge-platform', 'cloudflare_challenge'],
  ['checking your browser before accessing', 'browser_check'],
  ['checking if the site connection is secure', 'cloudflare_challenge'],
  ['enable javascript and cookies to continue', 'cloudflare_challenge'],
  ['verifying you are human', 'human_verification'],
  ['please verify you are a human', 'human_verification'],
  ['px-captcha', 'perimeterx_challenge'],
  ['geo.captcha-delivery.com', 'datadome_challenge'],
  ['incapsula incident', 'incapsula_waf'],
  ['sucuri website firewall', 'sucuri_waf'],
  ['ddos-guard', 'ddos_guard'],
  ['pardon our interruption', 'bot_challenge'],
];

const STATUS_ERROR_WAF_PATTERNS: readonly (readonly [string, string])[] = [
  ['cf-challenge', 'cloudflare_challenge'],
  ['challenge-platform', 'cloudflare_challenge'],
  ['cf-turnstile', 'turnstile_challenge'],
  ['g-recaptcha', 'recaptcha_challenge'],
  ['h-captcha', 'hcaptcha_challenge'],
  ['cloudflare', 'cloudflare_waf'],
  ['perimeterx', 'perimeterx_challenge'],
  ['datadome', 'datadome_challenge'],
  ['akamai', 'akamai_waf'],
  ['edgesuite', 'akamai_waf'],
  ['incapsula', 'incapsula_waf'],
  ['imperva', 'imperva_waf'],
  ['sucuri', 'sucuri_waf'],
  ['ddos-guard', 'ddos_guard'],
  ['access denied', 'access_denied'],
  ['forbidden', 'http_403_forbidden'],
  ['request blocked', 'waf_block'],
  ['too many requests', 'rate_limit'],
  ['rate limit', 'rate_limit'],
  ['captcha', 'captcha_challenge'],
  ['verify you are human', 'human_verification'],
  ['are you a robot', 'human_verification'],
  ['bot verification', 'bot_challenge'],
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function matchesPhrase(normalizedText: string, phrase: string): boolean {
  let re = REGEX_CACHE.get(phrase);
  if (!re) {
    re = new RegExp(`(?:^|[^\\p{L}\\p{N}])${escapeRegExp(phrase)}(?:$|[^\\p{L}\\p{N}])`, 'u');
    REGEX_CACHE.set(phrase, re);
  }
  return re.test(normalizedText);
}

function extractHostname(hostnameOrUrl: string): string | null {
  const raw = hostnameOrUrl.trim().toLowerCase();
  if (!raw) {
    return null;
  }
  let host = raw;
  if (raw.includes('://')) {
    try {
      host = new URL(raw).hostname.toLowerCase();
    } catch {
      return null;
    }
  } else {
    host = raw.split(/[/?#:]/, 1)[0] ?? '';
  }
  host = host.replace(/\.+$/, '');
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  return host || null;
}

function longestMatchingEntry(
  host: string,
  list: readonly string[],
): string | null {
  let best: string | null = null;
  for (const entry of list) {
    const normalized = entry.toLowerCase();
    if (host === normalized || host.endsWith(`.${normalized}`)) {
      if (!best || normalized.length > best.length) {
        best = normalized;
      }
    }
  }
  return best;
}

/** Returns `true` if `hostnameOrUrl` matches any DNS suffix in `list`. */
export function matchesDomainList(hostnameOrUrl: string, list: readonly string[]): boolean {
  const host = extractHostname(hostnameOrUrl);
  if (!host) {
    return false;
  }
  return longestMatchingEntry(host, list) !== null;
}

/**
 * Classifies a hostname or URL against `AD_DOMAINS` and `TRACKER_DOMAINS` using
 * longest DNS suffix matching and returns the matched suffix entry.
 */
export function matchHostClassification(
  hostnameOrUrl: string,
): { kind: 'ad' | 'tracker'; matchedDomain: string } | null {
  const host = extractHostname(hostnameOrUrl);
  if (!host) {
    return null;
  }
  const adEntry = longestMatchingEntry(host, AD_DOMAINS);
  const trackerEntry = longestMatchingEntry(host, TRACKER_DOMAINS);
  if (!adEntry && !trackerEntry) {
    return null;
  }
  if (adEntry && (!trackerEntry || adEntry.length >= trackerEntry.length)) {
    return { kind: 'ad', matchedDomain: adEntry };
  }
  return { kind: 'tracker', matchedDomain: trackerEntry as string };
}

/**
 * Classifies a hostname or URL against `AD_DOMAINS` and `TRACKER_DOMAINS` using
 * longest DNS suffix matching so no host is double-counted.
 */
export function classifyHost(hostnameOrUrl: string): 'ad' | 'tracker' | null {
  return matchHostClassification(hostnameOrUrl)?.kind ?? null;
}

/**
 * Classifies a consent dialog button/link label as `'reject'`, `'accept'`, or `null`.
 * Evaluates reject keywords BEFORE accept keywords and excludes `'disagree'`.
 */
export function classifyConsentButtonText(rawText: string): 'reject' | 'accept' | null {
  if (!rawText) {
    return null;
  }
  const trText = normalizeWhitespace(rawText.toLocaleLowerCase('tr-TR'));
  const enText = normalizeWhitespace(rawText.toLowerCase());

  for (const phrase of REJECT_KEYWORDS_TR) {
    if (matchesPhrase(trText, phrase)) {
      return 'reject';
    }
  }
  for (const phrase of REJECT_KEYWORDS_EN) {
    if (matchesPhrase(enText, phrase)) {
      return 'reject';
    }
  }

  const containsDisagree = matchesPhrase(enText, 'disagree');

  for (const phrase of ACCEPT_KEYWORDS_TR) {
    if (matchesPhrase(trText, phrase)) {
      return 'accept';
    }
  }
  for (const phrase of ACCEPT_KEYWORDS_EN) {
    if (phrase === 'agree' && containsDisagree) {
      continue;
    }
    if (matchesPhrase(enText, phrase)) {
      return 'accept';
    }
  }

  return null;
}

/** Returns `true` if text strongly indicates a cookie / KVKK / GDPR consent notice. */
export function isCookieBannerText(rawText: string): boolean {
  if (!rawText) {
    return false;
  }
  const trText = normalizeWhitespace(rawText.toLocaleLowerCase('tr-TR'));
  const enText = normalizeWhitespace(rawText.toLowerCase());

  for (const phrase of COOKIE_BANNER_KEYWORDS_TR) {
    if (matchesPhrase(trText, phrase)) {
      return true;
    }
  }
  for (const phrase of COOKIE_BANNER_KEYWORDS_EN) {
    if (matchesPhrase(enText, phrase)) {
      return true;
    }
  }
  return false;
}

/**
 * Detects WAF, rate-limit, and bot-challenge interstitial pages.
 * Returns a short machine-readable reason string, or `null` for normal pages.
 */
export function detectWafChallenge(input: WafChallengeInput): string | null {
  if (input.hasChallengeDom) {
    return 'challenge_dom';
  }

  const title = normalizeWhitespace((input.title || '').toLowerCase());
  const body = normalizeWhitespace((input.bodySnippet || '').toLowerCase());

  if (title === 'access denied' || title.startsWith('access denied |') || title.startsWith('access denied -')) {
    return 'access_denied';
  }

  for (const [pattern, reason] of STRONG_CHALLENGE_TITLE_PATTERNS) {
    if (title.includes(pattern)) {
      return reason;
    }
  }

  for (const [pattern, reason] of STRONG_CHALLENGE_BODY_PATTERNS) {
    if (body.includes(pattern)) {
      return reason;
    }
  }

  if (input.status === 403 || input.status === 429 || input.status === 503) {
    const combined = `${title} ${body}`;
    for (const [pattern, reason] of STATUS_ERROR_WAF_PATTERNS) {
      if (combined.includes(pattern)) {
        return reason;
      }
    }
    if (input.status === 429) {
      return 'http_429';
    }
  }

  return null;
}

/**
 * Distinguishes hard paywalls and blocking login walls from regular pages.
 * Flagged neutrally so they are never penalized as ad clutter.
 */
export function detectPaywallOrLoginWall(
  input: PaywallCheckInput,
): 'paywall' | 'login_wall' | null {
  if (input.jsonLdAccessible === false) {
    return 'paywall';
  }

  if (
    input.hasPaywallMarkers &&
    (input.overlayCoverage >= 0.25 || input.visibleWordCount < 250)
  ) {
    return 'paywall';
  }

  if (input.hasLoginForm && input.overlayCoverage > 0.5 && input.visibleWordCount < 200) {
    return 'login_wall';
  }

  return null;
}

/**
 * Evaluates a cookie/consent banner in isolation (strictly excluded from ad union).
 * Thresholds mirror `src/scoring/rubric.ts` (`cookie_banner`):
 * - Compliant with equal-prominence Reject button (or non-blocking dismissible notice on a
 *   zero-tracker, zero-pre-consent-cookie, zero-ad page): `0` (<= 5%), `1` (<= 12%), `2` (<= 30%).
 * - Scroll-blocked, missing Reject (when tracking/ads exist or no dismiss button), asymmetric
 *   Reject, or oversized (> 30%): `12`.
 */
export function classifyCookieBanner(input: CookieBannerInput): CookieBannerClassification {
  const ratio = Number.isFinite(input.areaRatio)
    ? Math.min(1, Math.max(0, input.areaRatio))
    : 0;

  if (input.blocksScroll) {
    return { isDarkPattern: true, penalty: 12, reason: 'blocks_scroll' };
  }
  if (ratio > 0.3) {
    return { isDarkPattern: true, penalty: 12, reason: 'oversized_banner' };
  }
  if (!input.hasRejectButton) {
    if (input.isZeroTrackingSite && input.hasCloseButton) {
      if (ratio <= 0.05) {
        return { isDarkPattern: false, penalty: 0, reason: 'informational_compact' };
      }
      if (ratio <= 0.12) {
        return { isDarkPattern: false, penalty: 1, reason: 'informational_small' };
      }
      return { isDarkPattern: false, penalty: 2, reason: 'informational_moderate' };
    }
    return { isDarkPattern: true, penalty: 12, reason: 'missing_reject_button' };
  }
  if (!input.rejectProminenceOk) {
    return { isDarkPattern: true, penalty: 12, reason: 'asymmetric_reject_prominence' };
  }

  if (ratio <= 0.05) {
    return { isDarkPattern: false, penalty: 0, reason: 'compliant_compact' };
  }
  if (ratio <= 0.12) {
    return { isDarkPattern: false, penalty: 1, reason: 'compliant_small' };
  }
  return { isDarkPattern: false, penalty: 2, reason: 'compliant_moderate' };
}
