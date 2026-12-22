// Language-neutral shields-style darkroom SVG badge renderer and XML escaper.

import type { Grade, SiteStatus } from '../lib/types.ts';

export interface BadgeSiteInput {
  domain: string;
  status: SiteStatus;
  overall_score: number | null;
  grade: Grade | null;
}

const MAX_DOMAIN_CHARS = 42;
const LEFT_BG = '#16171a';
const BORDER_COLOR = '#26282d';
const LEFT_TEXT_COLOR = '#f4f4f2';
const LIGHT_TEXT_COLOR = '#f4f4f2';
const DARK_TEXT_COLOR = '#101113';
const NEUTRAL_BG = '#595d66';

export function escapeXml(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function truncateLabel(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  return `${value.slice(0, maxChars - 1)}…`;
}

function gradeBadgeStyle(grade: Grade | null): { bg: string; fg: string } {
  switch (grade) {
    case 'A+':
    case 'A':
      return { bg: '#2d6a4f', fg: LIGHT_TEXT_COLOR };
    case 'B':
      return { bg: '#2c5d8a', fg: LIGHT_TEXT_COLOR };
    case 'C':
      return { bg: '#d4a243', fg: DARK_TEXT_COLOR };
    case 'D':
      return { bg: '#9c431b', fg: LIGHT_TEXT_COLOR };
    case 'F':
      return { bg: '#963434', fg: LIGHT_TEXT_COLOR };
    default:
      return { bg: NEUTRAL_BG, fg: LIGHT_TEXT_COLOR };
  }
}

function formatScoreValue(score: number): string {
  const clamped = Math.min(100, Math.max(0, Math.round(score * 10) / 10));
  return Number.isInteger(clamped) ? String(clamped) : clamped.toFixed(1);
}

function estimateSegmentWidth(label: string): number {
  let units = 0;
  for (const ch of label) {
    if (ch === 'i' || ch === 'l' || ch === '.' || ch === ':' || ch === ' ') {
      units += 4.2;
    } else if (ch === 'm' || ch === 'w' || ch === 'M' || ch === 'W' || ch === '…') {
      units += 8.2;
    } else if (ch >= 'A' && ch <= 'Z') {
      units += 7.2;
    } else {
      units += 6.6;
    }
  }
  return Math.max(40, Math.ceil(units) + 18);
}

/**
 * Renders a deterministic language-neutral darkroom SVG badge for a site.
 * Returns `null` when `status === 'removed'`.
 */
export function renderBadgeSvg(site: BadgeSiteInput): string | null {
  if (site.status === 'removed') {
    return null;
  }

  const labelText = truncateLabel(String(site.domain || '').trim() || 'site', MAX_DOMAIN_CHARS);
  const hasPublishedScore =
    (site.status === 'active' || site.status === 'stale') &&
    site.overall_score !== null &&
    Number.isFinite(site.overall_score);

  const valueText = hasPublishedScore
    ? site.grade
      ? `${formatScoreValue(site.overall_score!)} · ${site.grade}`
      : formatScoreValue(site.overall_score!)
    : 'N/A';

  const badgeStyle = hasPublishedScore
    ? gradeBadgeStyle(site.grade)
    : { bg: NEUTRAL_BG, fg: LIGHT_TEXT_COLOR };
  const leftWidth = estimateSegmentWidth(labelText);
  const rightWidth = estimateSegmentWidth(valueText);
  const totalWidth = leftWidth + rightWidth;
  const height = 22;
  const leftCenter = leftWidth / 2;
  const rightCenter = leftWidth + rightWidth / 2;

  const safeLabel = escapeXml(labelText);
  const safeValue = escapeXml(valueText);
  const safeAria = escapeXml(`${site.domain}: ${valueText}`);

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="${height}" viewBox="0 0 ${totalWidth} ${height}" role="img" aria-label="${safeAria}">`,
    `<title>${safeAria}</title>`,
    `<clipPath id="b"><rect width="${totalWidth}" height="${height}" rx="3" fill="#fff"/></clipPath>`,
    `<g clip-path="url(#b)">`,
    `<rect width="${leftWidth}" height="${height}" fill="${LEFT_BG}"/>`,
    `<rect x="${leftWidth}" width="${rightWidth}" height="${height}" fill="${badgeStyle.bg}"/>`,
    `</g>`,
    `<rect x="0.5" y="0.5" width="${totalWidth - 1}" height="${height - 1}" rx="3" fill="none" stroke="${BORDER_COLOR}"/>`,
    `<g font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,monospace" font-size="11" text-anchor="middle" dominant-baseline="central">`,
    `<text x="${leftCenter}" y="${height / 2}" fill="${LEFT_TEXT_COLOR}">${safeLabel}</text>`,
    `<text x="${rightCenter}" y="${height / 2}" fill="${badgeStyle.fg}" font-weight="600">${safeValue}</text>`,
    `</g>`,
    `</svg>`,
  ].join('');
}
