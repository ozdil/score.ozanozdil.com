import type { Grade, Locale, SiteCategory } from './types.ts';

export const SITE_CATEGORIES: readonly SiteCategory[] = [
  'news',
  'ecommerce',
  'gov',
  'tech',
  'finance',
  'media',
  'education',
  'other',
];

export function methodologyPath(locale: Locale): string {
  return locale === 'tr' ? '/metodoloji' : '/methodology';
}

export function appealPath(locale: Locale): string {
  return locale === 'tr' ? '/itiraz' : '/appeal';
}

export function gradeCssVar(grade: Grade | null | undefined): string {
  switch (grade) {
    case 'A+':
    case 'A':
      return 'var(--grade-a)';
    case 'B':
      return 'var(--grade-b)';
    case 'C':
      return 'var(--grade-c)';
    case 'D':
      return 'var(--grade-d)';
    case 'F':
      return 'var(--grade-f)';
    default:
      return 'var(--grade-na)';
  }
}

export function gradeKey(grade: Grade | null | undefined): 'a' | 'b' | 'c' | 'd' | 'f' | 'na' {
  switch (grade) {
    case 'A+':
    case 'A':
      return 'a';
    case 'B':
      return 'b';
    case 'C':
      return 'c';
    case 'D':
      return 'd';
    case 'F':
      return 'f';
    default:
      return 'na';
  }
}

export function formatScore(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return '—';
  }
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

export function formatDelta(value: number | null | undefined): {
  direction: 'up' | 'down' | 'flat';
  text: string;
  absText: string;
} {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return { direction: 'flat', text: '—', absText: '0' };
  }
  const rounded = Math.round(value * 10) / 10;
  if (rounded === 0) {
    return { direction: 'flat', text: '—', absText: '0' };
  }
  const absText = Number.isInteger(Math.abs(rounded))
    ? String(Math.abs(rounded))
    : Math.abs(rounded).toFixed(1);
  if (rounded > 0) {
    return { direction: 'up', text: `▲ +${absText}`, absText };
  }
  return { direction: 'down', text: `▼ -${absText}`, absText };
}

/** Normalizes a user-typed domain or URL into an `http(s)://` URL string for suggestions. */
export function normalizeSuggestUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return '';
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    return trimmed;
  }
  if (trimmed.includes('@') || /\s/.test(trimmed)) {
    return trimmed;
  }
  return `https://${trimmed}`;
}

/** Strips leading `www.` and trailing slashes for loose domain matching in search UI. */
export function normalizeDomainInput(raw: string): string {
  let value = raw.trim().toLowerCase();
  if (!value) return '';
  try {
    if (/^https?:\/\//i.test(value)) {
      value = new URL(value).hostname.toLowerCase();
    }
  } catch {
    // Keep trimmed raw string for substring search fallback
  }
  value = value.split('/')[0] ?? value;
  return value.replace(/\.+$/, '').replace(/^(?:www\.)+/, '');
}

/** Builds a clean locale-switch URL preserving existing query params except internal cache keys. */
export function buildLangSwitchHref(currentUrl: URL, targetLocale: Locale): string {
  const next = new URL(currentUrl.pathname, currentUrl.origin);
  for (const [key, value] of currentUrl.searchParams.entries()) {
    if (key === 'lang' || key === '__locale' || key === '__v') continue;
    next.searchParams.append(key, value);
  }
  next.searchParams.set('lang', targetLocale);
  return `${next.pathname}${next.search}`;
}
