/**
 * Self-contained 1200×630 language-neutral OG share card HTML renderer.
 *
 * Matches `ozanozdil.com` darkroom aesthetic (`#101113` canvas, `#16171a` surface,
 * `#f4f4f2` title, `#f0a35e` warm amber accent). Uses zero external requests and
 * strictly escapes every dynamic field before HTML interpolation.
 */

import type { Grade } from '../scoring/types.ts';

export type OgCardStatus =
  | 'active'
  | 'stale'
  | 'blocked_waf'
  | 'blocked_robots'
  | 'paywall'
  | 'error'
  | 'pending'
  | 'paused';

export interface OgCardInput {
  domain: string;
  displayName: string;
  overallScore: number | null;
  grade: Grade | null;
  categories: {
    ads: number;
    security: number;
    perf: number;
    layout: number;
  } | null;
  status: OgCardStatus;
  scannedAt: string;
  scanRegion?: string | null;
  scoringVersion?: string | null;
}

const ISO_DATE_RE = /^(\d{4}-\d{2}-\d{2})/;

const STATUS_BADGE_MAP: Readonly<Record<OgCardStatus, string | null>> = {
  active: null,
  stale: 'STALE',
  blocked_waf: 'WAF',
  blocked_robots: 'ROBOTS',
  paywall: 'PAYWALL',
  error: 'ERROR',
  pending: 'PENDING',
  paused: 'PAUSED',
};

export function escapeHtml(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function clampScore(value: number | null): number | null {
  if (value === null || !Number.isFinite(value)) {
    return null;
  }
  return Math.min(100, Math.max(0, Math.round(value * 10) / 10));
}

function formatScore(value: number | null): string {
  if (value === null) {
    return '—';
  }
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function formatIsoDate(raw: string): string {
  const match = ISO_DATE_RE.exec((raw || '').trim());
  return match ? match[1] : '—';
}

function gradeColor(grade: Grade | null): string {
  switch (grade) {
    case 'A+':
    case 'A':
      return '#6fcf97';
    case 'B':
      return '#64b5f6';
    case 'C':
      return '#f0a35e';
    case 'D':
      return '#e07a5f';
    case 'F':
      return '#e57373';
    default:
      return '#a2a5ab';
  }
}

function renderBarRow(code: string, value: number | null): string {
  const clamped = clampScore(value);
  const pct = clamped ?? 0;
  const display = clamped === null ? '—' : String(Math.round(clamped));
  const fill =
    clamped === null
      ? '#3a3d45'
      : clamped >= 85
        ? '#6fcf97'
        : clamped >= 70
          ? '#64b5f6'
          : clamped >= 55
            ? '#f0a35e'
            : clamped >= 40
              ? '#e07a5f'
              : '#e57373';

  return `
      <div class="bar-row">
        <span class="bar-code">${escapeHtml(code)}</span>
        <div class="bar-track">
          <div class="bar-fill" style="width: ${pct}%; background: ${fill};"></div>
        </div>
        <span class="bar-val">${escapeHtml(display)}</span>
      </div>`;
}

/**
 * Generates a self-contained `1200×630` HTML document suitable for PNG capture
 * in Browser Run via `page.setContent(html)` + `page.screenshot({ type: 'png' })`.
 */
export function renderOgCardHtml(input: OgCardInput): string {
  const score = clampScore(input.overallScore);
  const isUnmeasured = score === null;
  const gradeText = isUnmeasured ? 'N/A' : input.grade ?? 'N/A';
  const accent = isUnmeasured ? '#a2a5ab' : gradeColor(input.grade);
  const radius = 104;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = isUnmeasured
    ? circumference
    : circumference * (1 - Math.min(100, Math.max(0, score)) / 100);

  const safeDisplayName = escapeHtml(input.displayName);
  const safeDomain = escapeHtml(input.domain);
  const safeGrade = escapeHtml(gradeText);
  const safeDate = escapeHtml(formatIsoDate(input.scannedAt));
  const safeRegion = input.scanRegion ? escapeHtml(input.scanRegion) : '';
  const safeVersion = input.scoringVersion ? escapeHtml(`v${input.scoringVersion}`) : '';
  const statusBadge = STATUS_BADGE_MAP[input.status];

  const categories = input.categories;
  const barsHtml = [
    renderBarRow('ADS', categories ? categories.ads : null),
    renderBarRow('SEC', categories ? categories.security : null),
    renderBarRow('SPD', categories ? categories.perf : null),
    renderBarRow('UX', categories ? categories.layout : null),
  ].join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=1200, initial-scale=1" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1200px;
    height: 630px;
    overflow: hidden;
    background: #101113;
    color: #d5d6d9;
    font-family: "JetBrainsMono Nerd Font", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    -webkit-font-smoothing: antialiased;
  }
  .frame {
    width: 1200px;
    height: 630px;
    padding: 40px 48px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    background:
      radial-gradient(circle at 86% 18%, rgba(240, 163, 94, 0.08), transparent 44%),
      #101113;
  }
  .top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    border-bottom: 1px solid #26282d;
    padding-bottom: 20px;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 12px;
    font-size: 22px;
    font-weight: 600;
    color: #f4f4f2;
    letter-spacing: -0.02em;
  }
  .brand-dot {
    width: 12px;
    height: 12px;
    border-radius: 999px;
    background: #f0a35e;
    display: inline-block;
  }
  .meta-right {
    display: flex;
    align-items: center;
    gap: 12px;
    font-size: 16px;
    color: #a2a5ab;
  }
  .chip {
    padding: 5px 12px;
    border: 1px solid #26282d;
    background: #16171a;
    border-radius: 6px;
    font-size: 14px;
    font-weight: 600;
    color: #f0a35e;
    letter-spacing: 0.06em;
  }
  .chip-neutral {
    color: #a2a5ab;
  }
  .card {
    background: #16171a;
    border: 1px solid #26282d;
    border-radius: 16px;
    padding: 40px 44px;
    display: flex;
    align-items: center;
    gap: 56px;
    height: 392px;
  }
  .ring-wrap {
    position: relative;
    width: 248px;
    height: 248px;
    flex: 0 0 248px;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .ring-svg {
    width: 248px;
    height: 248px;
    transform: rotate(-90deg);
  }
  .ring-center {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
  }
  .score-num {
    font-size: 62px;
    font-weight: 700;
    line-height: 1;
    color: #f4f4f2;
    letter-spacing: -0.04em;
  }
  .grade-pill {
    font-size: 20px;
    font-weight: 700;
    letter-spacing: 0.08em;
    color: ${accent};
  }
  .details {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 28px;
  }
  .identity {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .title {
    font-family: "Source Serif 4", Georgia, "Times New Roman", serif;
    font-size: 48px;
    font-weight: 700;
    line-height: 1.08;
    color: #f4f4f2;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .domain-line {
    display: flex;
    align-items: center;
    gap: 14px;
    font-size: 20px;
    color: #a2a5ab;
  }
  .domain {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .bars {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .bar-row {
    display: grid;
    grid-template-columns: 58px 1fr 54px;
    align-items: center;
    gap: 16px;
  }
  .bar-code {
    font-size: 16px;
    font-weight: 700;
    letter-spacing: 0.1em;
    color: #a2a5ab;
  }
  .bar-track {
    height: 12px;
    border-radius: 999px;
    background: #1b1c20;
    border: 1px solid #26282d;
    overflow: hidden;
  }
  .bar-fill {
    height: 100%;
    border-radius: 999px;
  }
  .bar-val {
    text-align: right;
    font-size: 18px;
    font-weight: 600;
    color: #f4f4f2;
  }
  .footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 16px;
    color: #a2a5ab;
  }
  .footer-left {
    display: flex;
    align-items: center;
    gap: 16px;
  }
  .accent-rule {
    width: 48px;
    height: 2px;
    background: #f0a35e;
    display: inline-block;
  }
</style>
</head>
<body>
  <main class="frame">
    <header class="top">
      <div class="brand">
        <span class="brand-dot"></span>
        <span>score.ozanozdil.com</span>
      </div>
      <div class="meta-right">
        ${safeRegion ? `<span class="chip chip-neutral">${safeRegion}</span>` : ''}
        <span>${safeDate}</span>
      </div>
    </header>

    <section class="card">
      <div class="ring-wrap">
        <svg class="ring-svg" viewBox="0 0 248 248" width="248" height="248" aria-hidden="true">
          <circle cx="124" cy="124" r="${radius}" fill="none" stroke="#1b1c20" stroke-width="16" />
          <circle
            cx="124"
            cy="124"
            r="${radius}"
            fill="none"
            stroke="${accent}"
            stroke-width="16"
            stroke-linecap="round"
            stroke-dasharray="${circumference.toFixed(2)}"
            stroke-dashoffset="${dashOffset.toFixed(2)}"
          />
        </svg>
        <div class="ring-center">
          <span class="score-num">${isUnmeasured ? '—' : escapeHtml(formatScore(score))}</span>
          <span class="grade-pill">${safeGrade}</span>
        </div>
      </div>

      <div class="details">
        <div class="identity">
          <div class="title">${safeDisplayName}</div>
          <div class="domain-line">
            <span class="domain">${safeDomain}</span>
            ${statusBadge ? `<span class="chip">${escapeHtml(statusBadge)}</span>` : ''}
          </div>
        </div>
        <div class="bars">${barsHtml}
        </div>
      </div>
    </section>

    <footer class="footer">
      <div class="footer-left">
        <span class="accent-rule"></span>
        <span>score.ozanozdil.com</span>
      </div>
      <div>${safeVersion}</div>
    </footer>
  </main>
</body>
</html>`;
}
