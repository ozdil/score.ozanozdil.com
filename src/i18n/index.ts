import type { Locale } from '../lib/types.ts';
import { en } from './en.ts';
import type { TranslationDict } from './en.ts';
import { tr } from './tr.ts';

export type { Locale, TranslationDict };
export { en, tr };

function parseLocaleToken(raw: string | null | undefined): Locale | null {
  if (!raw) {
    return null;
  }
  const normalized = raw.trim().toLowerCase().replace(/^"|"$/g, '');
  if (normalized === 'tr' || normalized === 'en') {
    return normalized;
  }
  return null;
}

function readLangCookie(cookieHeader: string | null): Locale | null {
  if (!cookieHeader) {
    return null;
  }
  for (const part of cookieHeader.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex === -1) {
      continue;
    }
    const key = part.slice(0, eqIndex).trim();
    if (key === 'lang') {
      return parseLocaleToken(part.slice(eqIndex + 1));
    }
  }
  return null;
}

function readAcceptLanguage(acceptLanguage: string | null): Locale | null {
  if (!acceptLanguage) {
    return null;
  }

  const candidates: Array<{ locale: Locale; q: number; index: number }> = [];
  const parts = acceptLanguage.split(',');

  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i]?.trim();
    if (!entry) {
      continue;
    }
    const segments = entry.split(';').map((s) => s.trim());
    const tag = segments[0]?.toLowerCase() ?? '';
    let q = 1;

    for (let j = 1; j < segments.length; j += 1) {
      const seg = segments[j] ?? '';
      if (seg.toLowerCase().startsWith('q=')) {
        const parsed = Number(seg.slice(2));
        q = Number.isFinite(parsed) ? parsed : 0;
        break;
      }
    }

    if (q <= 0) {
      continue;
    }
    if (tag === 'tr' || tag.startsWith('tr-')) {
      candidates.push({ locale: 'tr', q, index: i });
    } else if (tag === 'en' || tag.startsWith('en-')) {
      candidates.push({ locale: 'en', q, index: i });
    }
  }

  if (candidates.length === 0) {
    return null;
  }
  candidates.sort((a, b) => (b.q !== a.q ? b.q - a.q : a.index - b.index));
  return candidates[0]?.locale ?? null;
}

/**
 * Resolves active locale in precedence order:
 * `?lang=en|tr` query param → `lang` cookie → `Accept-Language` header → `'en'`.
 */
export function resolveLocale(
  url: URL,
  cookieHeader: string | null,
  acceptLanguage: string | null,
): Locale {
  const fromQuery = parseLocaleToken(url.searchParams.get('lang'));
  if (fromQuery) {
    return fromQuery;
  }
  const fromCookie = readLangCookie(cookieHeader);
  if (fromCookie) {
    return fromCookie;
  }
  return readAcceptLanguage(acceptLanguage) ?? 'en';
}

export function t(locale: Locale): TranslationDict {
  return locale === 'tr' ? tr : en;
}

/** Resolves a `penalty.<category>.<code>` key emitted by `scoreMetrics`, falling back to `labelKey`. */
export function getPenaltyLabel(dict: TranslationDict, labelKey: string): string {
  const [root, category, code] = labelKey.split('.');
  if (root !== 'penalty' || !category || !code) {
    return labelKey;
  }
  if (!Object.prototype.hasOwnProperty.call(dict.penalty, category)) {
    return labelKey;
  }
  const categoryDict = dict.penalty[category as keyof TranslationDict['penalty']];
  if (!categoryDict || !Object.prototype.hasOwnProperty.call(categoryDict, code)) {
    return labelKey;
  }
  return categoryDict[code as keyof typeof categoryDict] ?? labelKey;
}
