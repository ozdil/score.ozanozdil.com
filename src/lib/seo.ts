// Pure Web-compatible SEO, structured data (JSON-LD), robots.txt, sitemap.xml,
// and LLM discovery (llms.txt / llms-full.txt) helpers for score.ozanozdil.com.

import { MAX_GRACE_FAILURES } from './grace.ts';
import type { Locale, SiteRow } from './types.ts';
import {
  STANDARD_CHROME_UA_DESKTOP,
  STANDARD_CHROME_UA_MOBILE,
} from '../scanner/blocklists.ts';
import {
  PENALTY_CAPS,
  SCORING_VERSION,
  WEIGHTS,
  computeGrade,
} from '../scoring/rubric.ts';
import { escapeXml } from '../worker/badges.ts';

const ISO_DATE_RE = /^(\d{4}-\d{2}-\d{2})/;
const PERSON_ID = 'https://ozanozdil.com/#person';

/** Serializes JSON-LD safely for `<script type="application/ld+json">`. */
export function guvenliJsonLd(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function isoDateOnly(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const m = ISO_DATE_RE.exec(raw.trim());
  return m ? m[1]! : null;
}

function roundScore(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.round(value * 10) / 10;
}

function fmtScore(value: number | null | undefined): string {
  const r = roundScore(value);
  if (r === null) return '—';
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

function personEntity() {
  return {
    '@type': 'Person',
    '@id': PERSON_ID,
    name: 'Ozan Özdil',
    url: 'https://ozanozdil.com',
    sameAs: [
      'https://ozanozdil.com',
      'https://github.com/ozdil',
      'https://totaldrop.app',
    ],
  };
}

function websiteRef(siteOrigin: string) {
  return { '@id': `${siteOrigin}/#website` };
}

function websiteEntity(siteOrigin: string, description: string) {
  return {
    '@type': 'WebSite',
    '@id': `${siteOrigin}/#website`,
    name: 'score.ozanozdil.com',
    url: `${siteOrigin}/`,
    description,
    inLanguage: ['tr', 'en'],
    publisher: { '@id': PERSON_ID },
    potentialAction: {
      '@type': 'SearchAction',
      target: {
        '@type': 'EntryPoint',
        urlTemplate: `${siteOrigin}/?q={search_term_string}`,
      },
      'query-input': 'required name=search_term_string',
    },
  };
}

export function buildRobotsTxt(origin: string): string {
  return [
    '# ==============================================================================',
    '# score.ozanozdil.com - robots.txt',
    '# Public web quality leaderboard and methodology are open to search engines and',
    '# AI assistants. Admin, API, and appeal form endpoints are disallowed.',
    '# ==============================================================================',
    '',
    'User-agent: *',
    'Disallow: /admin',
    'Disallow: /api/',
    'Disallow: /itiraz',
    'Disallow: /appeal',
    'Allow: /',
    '',
    '# Major Search Engine Crawlers',
    'User-agent: Googlebot',
    'User-agent: Googlebot-Image',
    'User-agent: Googlebot-News',
    'User-agent: Googlebot-Video',
    'User-agent: Storebot-Google',
    'User-agent: Google-InspectionTool',
    'User-agent: Bingbot',
    'User-agent: AdIdxBot',
    'User-agent: Slurp',
    'User-agent: DuckDuckBot',
    'User-agent: Baiduspider',
    'User-agent: YandexBot',
    'User-agent: Applebot',
    'User-agent: Sogou',
    'User-agent: Exabot',
    'User-agent: Qwantify',
    'Disallow: /admin',
    'Disallow: /api/',
    'Disallow: /itiraz',
    'Disallow: /appeal',
    'Allow: /',
    '',
    '# AI / LLM Crawlers (search, retrieval, and training)',
    'User-agent: GPTBot',
    'User-agent: Google-Extended',
    'User-agent: GoogleOther',
    'User-agent: GoogleOther-Image',
    'User-agent: GoogleOther-Video',
    'User-agent: Google-CloudVertexBot',
    'User-agent: ChatGPT-User',
    'User-agent: OAI-SearchBot',
    'User-agent: ClaudeBot',
    'User-agent: Claude-Web',
    'User-agent: Claude-SearchBot',
    'User-agent: Claude-User',
    'User-agent: anthropic-ai',
    'User-agent: PerplexityBot',
    'User-agent: Perplexity-User',
    'User-agent: Applebot-Extended',
    'User-agent: Meta-ExternalAgent',
    'User-agent: meta-externalfetcher',
    'User-agent: FacebookBot',
    'User-agent: DuckAssistBot',
    'User-agent: MistralAI-User',
    'User-agent: MistralAI-Bot',
    'User-agent: Cohere-ai',
    'User-agent: cohere-training-data-crawler',
    'User-agent: AI2Bot',
    'User-agent: DeepSeekBot',
    'User-agent: GrokBot',
    'User-agent: PhindBot',
    'User-agent: YouBot',
    'User-agent: Amazonbot',
    'User-agent: Bytespider',
    'User-agent: Diffbot',
    'User-agent: CCBot',
    'User-agent: Timpibot',
    'User-agent: IbouBot',
    'Disallow: /admin',
    'Disallow: /api/',
    'Disallow: /itiraz',
    'Disallow: /appeal',
    'Allow: /',
    'Allow: /llms.txt',
    'Allow: /llms-full.txt',
    'Content-Signal: ai-train=yes, search=yes, ai-input=yes',
    '',
    `Sitemap: ${origin}/sitemap.xml`,
    '',
    '# LLM Discovery Directory (https://llmstxt.org)',
    `# llms.txt: ${origin}/llms.txt`,
    `# llms-full.txt: ${origin}/llms-full.txt`,
    '',
  ].join('\n');
}

function xhtmlAlternates(enHref: string, trHref: string, xDefaultHref: string): string {
  return [
    `<xhtml:link rel="alternate" hreflang="en" href="${escapeXml(enHref)}"/>`,
    `<xhtml:link rel="alternate" hreflang="tr" href="${escapeXml(trHref)}"/>`,
    `<xhtml:link rel="alternate" hreflang="x-default" href="${escapeXml(xDefaultHref)}"/>`,
  ].join('');
}

export function buildSitemapXml(
  origin: string,
  activeSites: Array<Pick<SiteRow, 'domain' | 'last_scanned_at'>>,
): string {
  let latestDate: string | null = null;
  for (const site of activeSites) {
    const d = isoDateOnly(site.last_scanned_at);
    if (d && (!latestDate || d > latestDate)) {
      latestDate = d;
    }
  }

  const homeLastmod = latestDate ? `<lastmod>${escapeXml(latestDate)}</lastmod>` : '';
  const homeAlts = xhtmlAlternates(`${origin}/?lang=en`, `${origin}/?lang=tr`, `${origin}/`);
  const methAlts = xhtmlAlternates(
    `${origin}/methodology`,
    `${origin}/metodoloji`,
    `${origin}/methodology`,
  );
  const scanAlts = xhtmlAlternates(`${origin}/scan`, `${origin}/tara`, `${origin}/scan`);

  const urls: string[] = [
    `<url><loc>${escapeXml(`${origin}/`)}</loc>${homeLastmod}${homeAlts}</url>`,
    `<url><loc>${escapeXml(`${origin}/?lang=en`)}</loc>${homeLastmod}${homeAlts}</url>`,
    `<url><loc>${escapeXml(`${origin}/?lang=tr`)}</loc>${homeLastmod}${homeAlts}</url>`,
    `<url><loc>${escapeXml(`${origin}/scan`)}</loc>${scanAlts}</url>`,
    `<url><loc>${escapeXml(`${origin}/tara`)}</loc>${scanAlts}</url>`,
    `<url><loc>${escapeXml(`${origin}/metodoloji`)}</loc>${methAlts}</url>`,
    `<url><loc>${escapeXml(`${origin}/methodology`)}</loc>${methAlts}</url>`,
  ];

  for (const site of activeSites) {
    const base = `${origin}/s/${encodeURIComponent(site.domain)}`;
    const dateStr = isoDateOnly(site.last_scanned_at);
    const lastmod = dateStr ? `<lastmod>${escapeXml(dateStr)}</lastmod>` : '';
    const alts = xhtmlAlternates(`${base}?lang=en`, `${base}?lang=tr`, base);
    urls.push(`<url><loc>${escapeXml(base)}</loc>${lastmod}${alts}</url>`);
  }

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">',
    ...urls,
    '</urlset>',
  ].join('\n');
}

function summarizeSiteLine(origin: string, rank: number, site: SiteRow): string {
  const grade = site.grade ?? (site.overall_score !== null ? computeGrade(site.overall_score) : '—');
  const flags: string[] = [];
  if (site.status === 'stale') flags.push('stale');
  if (site.has_paywall === 1) flags.push('paywall');
  if (site.has_sample_page === 1) flags.push('home+sample');
  const flagSuffix = flags.length ? ` [${flags.join(', ')}]` : '';
  const dateStr = isoDateOnly(site.last_scanned_at) ?? '—';
  const url = `${origin}/s/${encodeURIComponent(site.domain)}`;
  return `- #${rank} [${site.display_name} (${site.domain})](${url}): ${fmtScore(site.overall_score)}/100 (${grade}) — Ads ${fmtScore(site.score_ads)}, Security ${fmtScore(site.score_security)}, Perf ${fmtScore(site.score_perf)}, Layout ${fmtScore(site.score_layout)} | ${site.category}, ${site.country.toUpperCase()} | ${dateStr}${flagSuffix}`;
}

export function buildLlmsTxt(
  origin: string,
  leaderboard: SiteRow[],
  unmeasured: SiteRow[],
): string {
  const scores = leaderboard
    .map((s) => roundScore(s.overall_score))
    .filter((v): v is number => v !== null);
  const avg = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null;

  const lines: string[] = [
    '# score.ozanozdil.com',
    '',
    '> Objective bilingual (EN/TR) web page quality grader and Top 100 leaderboard built by Ozan Özdil. Every site is rendered in headless Chromium on desktop (1440×900) and mobile (390×844) and scored 0–100 on ad clutter & reading comfort (40%), security & privacy (25%), speed & performance (20%), and layout/mobile/accessibility (15%).',
    '',
    `- Rubric version: v${SCORING_VERSION}`,
    `- Measured sites currently listed: ${leaderboard.length} (average: ${fmtScore(avg)}/100)`,
    `- Unmeasured tracked sites (WAF/robots/paywall/error/pending — never assigned 0 or F): ${unmeasured.length}`,
    '- Source code: https://github.com/ozdil/score.ozanozdil.com',
    '- Related sites by Ozan Özdil: [ozanozdil.com](https://ozanozdil.com), [totaldrop.app](https://totaldrop.app)',
    '',
    '## Core Pages',
    `- [Leaderboard / İlk 100](${origin}/): Ranked web quality scores (English & Turkish).`,
    `- [On-demand Scan (EN)](${origin}/scan): 1 Buy Me a Coffee = 1 live scan credit (request-code verified).`,
    `- [Anlık Tarama (TR)](${origin}/tara): 1 kahve = 1 canlı tarama hakkı (kod doğrulamalı).`,
    `- [Methodology (EN)](${origin}/methodology): Scoring rubric v${SCORING_VERSION}, penalty caps, viewports, cookie banner rules, and OzanScoreBot opt-out.`,
    `- [Metodoloji (TR)](${origin}/metodoloji): Puanlama rubriği v${SCORING_VERSION}, ceza tavanları, görünüm alanları ve kapsam dışı bırakma kuralları.`,
    `- [Full Knowledge Base (llms-full.txt)](${origin}/llms-full.txt): Detailed rubric penalty table and per-site metadata.`,
    `- [Sitemap](${origin}/sitemap.xml): XML sitemap with hreflang alternates.`,
    `- [Robots](${origin}/robots.txt): Search engine and AI crawler directives.`,
    '',
    '## Measured Leaderboard (High → Low)',
  ];

  if (leaderboard.length === 0) {
    lines.push('- No measured sites yet.');
  } else {
    leaderboard.forEach((site, idx) => {
      lines.push(summarizeSiteLine(origin, idx + 1, site));
    });
  }

  if (unmeasured.length > 0) {
    lines.push('', '## Unmeasured Sites (Neutral Status, Never 0/F)');
    for (const site of unmeasured) {
      const url = `${origin}/s/${encodeURIComponent(site.domain)}`;
      lines.push(
        `- [${site.display_name} (${site.domain})](${url}): status=${site.status} | ${site.category}, ${site.country.toUpperCase()}`,
      );
    }
  }

  lines.push('');
  return lines.join('\n');
}

export function buildLlmsFullTxt(
  origin: string,
  leaderboard: SiteRow[],
  unmeasured: SiteRow[],
): string {
  const scores = leaderboard
    .map((s) => roundScore(s.overall_score))
    .filter((v): v is number => v !== null);
  const avg = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null;
  const categories = ['ads', 'security', 'perf', 'layout'] as const;

  const lines: string[] = [
    '# score.ozanozdil.com — Full Knowledge Base (llms-full.txt)',
    '',
    '> Structured reference for search engines, LLM assistants (ChatGPT, Claude, Gemini, Perplexity), and autonomous research agents.',
    `> Author: Ozan Özdil (@ozdil) — https://ozanozdil.com`,
    `> Website: ${origin}/`,
    `> Repository: https://github.com/ozdil/score.ozanozdil.com`,
    `> Rubric version: v${SCORING_VERSION}`,
    `> Measured sites: ${leaderboard.length} | Average score: ${fmtScore(avg)}/100 | Unmeasured sites: ${unmeasured.length}`,
    '',
    '## Methodology Summary',
    '- Scanner engine: Cloudflare Browser Run with headless Chromium (`@cloudflare/playwright`).',
    '- Viewports measured per site: Desktop (`1440×900`) and Mobile (`390×844`).',
    '- Score weights: ' +
      categories.map((c) => `${c}=${Math.round(WEIGHTS[c] * 100)}%`).join(', ') +
      '.',
    '- Grade bands: A+ (95–100), A (85–94.9), B (70–84.9), C (55–69.9), D (40–54.9), F (0–39.9).',
    '- Legal KVKK/GDPR cookie banners are isolated from ad clutter: 0–2 pts penalty when an equal-prominence Reject option exists; larger penalty only when dark patterns or missing Reject are detected.',
    `- Transient failures keep the last valid score labeled \`stale\` for up to ${MAX_GRACE_FAILURES} consecutive failures before transitioning to \`blocked_waf\` or \`error\` and leaving the Top 100.`,
    '- WAF/CAPTCHA challenges, explicit `User-agent: OzanScoreBot` `Disallow` opt-outs, and hard paywalls/login walls are never scored as 0 or F.',
    `- Desktop User-Agent: \`${STANDARD_CHROME_UA_DESKTOP}\``,
    `- Mobile User-Agent: \`${STANDARD_CHROME_UA_MOBILE}\``,
    '- Opt-out snippet in target site `/robots.txt`:',
    '  ```',
    '  User-agent: OzanScoreBot',
    '  Disallow: /',
    '  ```',
    '',
    '## Penalty Caps (Rubric v' + SCORING_VERSION + ')',
  ];

  for (const cat of categories) {
    lines.push(`### ${cat.toUpperCase()} (${Math.round(WEIGHTS[cat] * 100)}%)`);
    for (const [key, cap] of Object.entries(PENALTY_CAPS[cat])) {
      lines.push(`- \`${key}\`: max −${cap} pts`);
    }
    lines.push('');
  }

  lines.push('## Measured Leaderboard Details', '');
  if (leaderboard.length === 0) {
    lines.push('No measured sites yet.', '');
  } else {
    leaderboard.forEach((site, idx) => {
      const domainEnc = encodeURIComponent(site.domain);
      const grade =
        site.grade ?? (site.overall_score !== null ? computeGrade(site.overall_score) : '—');
      lines.push(`### #${idx + 1} ${site.display_name} (${site.domain})`);
      lines.push(`- Report URL: ${origin}/s/${domainEnc}`);
      lines.push(`- Badge SVG: ${origin}/badge/${domainEnc}.svg`);
      if (site.og_image_key) {
        lines.push(`- Share Card PNG: ${origin}/og/${domainEnc}.png`);
      }
      lines.push(`- Target URL: ${site.homepage_url}`);
      lines.push(`- Category / Country: ${site.category} / ${site.country.toUpperCase()}`);
      lines.push(`- Status: ${site.status}`);
      lines.push(`- Overall Score: ${fmtScore(site.overall_score)}/100 (${grade})`);
      lines.push(
        `- Sub-scores: Ads ${fmtScore(site.score_ads)}, Security ${fmtScore(site.score_security)}, Performance ${fmtScore(site.score_perf)}, Layout ${fmtScore(site.score_layout)}`,
      );
      lines.push(
        `- Flags: has_paywall=${site.has_paywall === 1}, has_sample_page=${site.has_sample_page === 1}`,
      );
      lines.push(
        `- Last Scanned: ${site.last_scanned_at ?? '—'} | Region: ${site.scan_region ?? '—'} | Rubric: v${site.scoring_version ?? SCORING_VERSION}`,
      );
      lines.push('');
    });
  }

  if (unmeasured.length > 0) {
    lines.push('## Unmeasured Tracked Sites', '');
    for (const site of unmeasured) {
      const domainEnc = encodeURIComponent(site.domain);
      lines.push(
        `- **${site.display_name}** (\`${site.domain}\`) — ${origin}/s/${domainEnc} | status=\`${site.status}\` | category=\`${site.category}\`, country=\`${site.country.toUpperCase()}\``,
      );
    }
    lines.push('');
  }

  return lines.join('\n');
}

export function buildHomeJsonLd(params: {
  siteOrigin: string;
  locale: Locale;
  description: string;
  rows: SiteRow[];
  averageScore: number | null;
  unmeasuredCount: number;
}): Record<string, unknown> {
  const { siteOrigin, locale, description, rows } = params;
  const itemListElement = rows.slice(0, 100).map((row, idx) => {
    const score = fmtScore(row.overall_score);
    const grade = row.grade ?? (row.overall_score !== null ? computeGrade(row.overall_score) : '—');
    return {
      '@type': 'ListItem',
      position: idx + 1,
      name: `${row.display_name} (${row.domain})`,
      url: `${siteOrigin}/s/${encodeURIComponent(row.domain)}`,
      description:
        locale === 'tr'
          ? `${score}/100 (${grade}) — Reklam: ${fmtScore(row.score_ads)}, Güvenlik: ${fmtScore(row.score_security)}, Hız: ${fmtScore(row.score_perf)}, Yerleşim: ${fmtScore(row.score_layout)}`
          : `${score}/100 (${grade}) — Ads: ${fmtScore(row.score_ads)}, Security: ${fmtScore(row.score_security)}, Speed: ${fmtScore(row.score_perf)}, Layout: ${fmtScore(row.score_layout)}`,
    };
  });

  return {
    '@context': 'https://schema.org',
    '@graph': [
      personEntity(),
      websiteEntity(siteOrigin, description),
      {
        '@type': 'WebApplication',
        '@id': `${siteOrigin}/#app`,
        name: 'score.ozanozdil.com',
        url: `${siteOrigin}/`,
        applicationCategory: 'DeveloperApplication',
        operatingSystem: 'Web',
        inLanguage: ['tr', 'en'],
        isAccessibleForFree: true,
        offers: {
          '@type': 'Offer',
          price: '0',
          priceCurrency: 'USD',
        },
        author: { '@id': PERSON_ID },
        description,
      },
      {
        '@type': 'ItemList',
        '@id': `${siteOrigin}/#leaderboard`,
        name: locale === 'tr' ? 'İlk 100 Web Kalite Sıralaması' : 'Top 100 Web Quality Leaderboard',
        itemListOrder: 'https://schema.org/ItemListOrderDescending',
        numberOfItems: itemListElement.length,
        itemListElement,
      },
    ],
  };
}

export function buildMethodologyJsonLd(params: {
  siteOrigin: string;
  locale: Locale;
  title: string;
  description: string;
  currentPath: string;
}): Record<string, unknown> {
  const { siteOrigin, locale, title, description, currentPath } = params;
  const pageUrl = `${siteOrigin}${currentPath}`;
  const faqs =
    locale === 'tr'
      ? [
          {
            q: 'Web sayfaları hangi kriterlere göre puanlanır?',
            a: 'Her site masaüstünde (1440×900) ve mobilde (390×844) başsız Chromium ile işlenir. Ağırlıklar: Reklam/açılır pencere ve okuma konforu %40, Güvenlik ve gizlilik %25, Hız ve performans %20, Yerleşim/mobil/erişilebilirlik %15.',
          },
          {
            q: 'WAF engeli olan veya robots.txt ile reddeden sitelere 0 veya F verilir mi?',
            a: 'Hayır. WAF/CAPTCHA engeli, açık OzanScoreBot robots.txt reddi veya sert ödeme duvarı saptanan siteler tarafsız olarak Ölçülemedi bölümünde listelenir ve asla 0 ya da F notu almaz.',
          },
          {
            q: 'Yasal KVKK/GDPR çerez uyarıları reklam olarak cezalandırılır mı?',
            a: 'Hayır. Eşit görünürlükte Reddet düğmesi sunan yasal çerez bildirimleri reklam yoğunluğundan ayrılır (0–2 puan). Yalnızca karanlık tasarım içeren, aşırı büyük veya Reddet seçeneği sunmayan bannerlar cezalandırılır.',
          },
          {
            q: 'Site sahibi olarak taramadan nasıl çıkabilirim?',
            a: 'robots.txt dosyanıza User-agent: OzanScoreBot ve Disallow: / satırlarını ekleyerek taramayı durdurabilir veya /itiraz formundan kaldırma talebi gönderebilirsiniz.',
          },
        ]
      : [
          {
            q: 'How are web pages scored?',
            a: 'Every site is rendered in headless Chromium on desktop (1440×900) and mobile (390×844). Weights: Ads, pop-ups & reading comfort 40%, Security & privacy 25%, Speed & performance 20%, and Layout/mobile/accessibility 15%.',
          },
          {
            q: 'Do WAF-blocked or robots.txt opted-out sites receive 0 or F?',
            a: 'No. Sites returning WAF/CAPTCHA challenges, explicit OzanScoreBot robots.txt disallow rules, or hard paywalls are listed neutrally under Unmeasured and never receive 0 or F.',
          },
          {
            q: 'Are legal GDPR/KVKK cookie banners penalized as ads?',
            a: 'No. Legal cookie notices with an equal-prominence Reject button are isolated from ad clutter (0–2 pts). Penalties apply only to oversized, missing-reject, or dark-pattern banners.',
          },
          {
            q: 'How can a site owner opt out of scanning?',
            a: 'Add User-agent: OzanScoreBot and Disallow: / to your /robots.txt file, or submit a removal request via the /appeal page.',
          },
        ];

  return {
    '@context': 'https://schema.org',
    '@graph': [
      personEntity(),
      websiteEntity(siteOrigin, description),
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          {
            '@type': 'ListItem',
            position: 1,
            name: 'score.ozanozdil.com',
            item: `${siteOrigin}/`,
          },
          {
            '@type': 'ListItem',
            position: 2,
            name: title,
            item: pageUrl,
          },
        ],
      },
      {
        '@type': 'TechArticle',
        headline: title,
        description,
        url: pageUrl,
        inLanguage: locale,
        version: SCORING_VERSION,
        author: { '@id': PERSON_ID },
        publisher: { '@id': PERSON_ID },
        isPartOf: websiteRef(siteOrigin),
        mainEntityOfPage: pageUrl,
      },
      {
        '@type': 'FAQPage',
        inLanguage: locale,
        mainEntity: faqs.map((item) => ({
          '@type': 'Question',
          name: item.q,
          acceptedAnswer: {
            '@type': 'Answer',
            text: item.a,
          },
        })),
      },
    ],
  };
}

export function buildReportJsonLd(params: {
  siteOrigin: string;
  locale: Locale;
  site: SiteRow;
  title: string;
  description: string;
}): Record<string, unknown> {
  const { siteOrigin, locale, site, title, description } = params;
  const pageUrl = `${siteOrigin}/s/${encodeURIComponent(site.domain)}`;
  const dateModified = site.last_scanned_at ?? undefined;
  const ogImage = site.og_image_key ? `${siteOrigin}/og/${encodeURIComponent(site.domain)}.png` : undefined;

  const graph: Record<string, unknown>[] = [
    personEntity(),
    websiteEntity(siteOrigin, description),
    {
      '@type': 'BreadcrumbList',
      itemListElement: [
        {
          '@type': 'ListItem',
          position: 1,
          name: 'score.ozanozdil.com',
          item: `${siteOrigin}/`,
        },
        {
          '@type': 'ListItem',
          position: 2,
          name: `${site.display_name} (${site.domain})`,
          item: pageUrl,
        },
      ],
    },
    {
      '@type': 'WebPage',
      '@id': `${pageUrl}#webpage`,
      url: pageUrl,
      name: title,
      description,
      inLanguage: locale,
      ...(dateModified ? { dateModified } : {}),
      ...(ogImage ? { primaryImageOfPage: { '@type': 'ImageObject', url: ogImage } } : {}),
      isPartOf: websiteRef(siteOrigin),
      about: {
        '@type': 'WebSite',
        name: site.display_name,
        url: site.homepage_url,
      },
    },
  ];

  const rounded = roundScore(site.overall_score);
  if ((site.status === 'active' || site.status === 'stale') && rounded !== null) {
    const grade = site.grade ?? computeGrade(rounded);
    graph.push({
      '@type': 'Review',
      name: title,
      url: pageUrl,
      inLanguage: locale,
      ...(dateModified ? { datePublished: dateModified, dateModified } : {}),
      author: { '@id': PERSON_ID },
      publisher: { '@id': PERSON_ID },
      itemReviewed: {
        '@type': 'WebSite',
        name: site.display_name,
        url: site.homepage_url,
      },
      reviewRating: {
        '@type': 'Rating',
        ratingValue: rounded,
        bestRating: 100,
        worstRating: 0,
      },
      reviewBody:
        locale === 'tr'
          ? `${site.display_name} (${site.domain}) toplam puanı ${fmtScore(rounded)}/100 (${grade}). Reklam/okuma konforu: ${fmtScore(site.score_ads)}, Güvenlik/gizlilik: ${fmtScore(site.score_security)}, Hız: ${fmtScore(site.score_perf)}, Yerleşim/mobil/erişilebilirlik: ${fmtScore(site.score_layout)}.`
          : `${site.display_name} (${site.domain}) overall score: ${fmtScore(rounded)}/100 (${grade}). Ads & reading comfort: ${fmtScore(site.score_ads)}, Security & privacy: ${fmtScore(site.score_security)}, Speed: ${fmtScore(site.score_perf)}, Layout/mobile/accessibility: ${fmtScore(site.score_layout)}.`,
    });
  }

  return {
    '@context': 'https://schema.org',
    '@graph': graph,
  };
}
