import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

mock.module('@astrojs/cloudflare/handler', {
  namedExports: {
    handle: () => new Response('Not Found', { status: 404, headers: { 'Cache-Control': 'no-store' } }),
  },
});

import {
  buildHomeJsonLd,
  buildLlmsFullTxt,
  buildLlmsTxt,
  buildMethodologyJsonLd,
  buildReportJsonLd,
  buildRobotsTxt,
  buildSitemapXml,
  guvenliJsonLd,
} from '../src/lib/seo.ts';
import { saveScanGroup, upsertSite, markSiteRemoved, updateSiteById } from '../src/lib/db.ts';
const { handleRequest } = await import('../worker.ts');

const __dirname = dirname(fileURLToPath(import.meta.url));
const INIT_SQL = readFileSync(join(__dirname, '../migrations/0001_init.sql'), 'utf8');

function createMockDb() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  sqlite.exec(INIT_SQL);

  function wrap(sql, bound = []) {
    return {
      sql,
      bound,
      bind(...params) {
        return wrap(sql, params);
      },
      async first() {
        return sqlite.prepare(sql).get(...bound) ?? null;
      },
      async all() {
        return { results: sqlite.prepare(sql).all(...bound) };
      },
      async run() {
        const res = sqlite.prepare(sql).run(...bound);
        return {
          success: true,
          meta: {
            changes: Number(res.changes),
            last_row_id: Number(res.lastInsertRowid),
          },
        };
      },
    };
  }

  return {
    sqlite,
    prepare(sql) {
      return wrap(sql);
    },
    async batch(stmts) {
      const out = [];
      sqlite.exec('BEGIN');
      try {
        for (const s of stmts) {
          if (/^\s*SELECT/i.test(s.sql)) out.push(await s.all());
          else out.push(await s.run());
        }
        sqlite.exec('COMMIT');
        return out;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
  };
}

function makeFakeSite(overrides = {}) {
  return {
    id: 1,
    domain: 'ozanozdil.com',
    display_name: 'Ozan Özdil',
    category: 'tech',
    country: 'TR',
    homepage_url: 'https://ozanozdil.com/',
    sample_url: null,
    is_published: 1,
    is_featured_top100: 1,
    status: 'active',
    overall_score: 99.5,
    grade: 'A+',
    score_ads: 100,
    score_security: 100,
    score_perf: 98,
    score_layout: 99.3,
    prev_overall_score: 98.0,
    prev_scoring_version: '1.0.0',
    score_delta: 1.5,
    has_paywall: 0,
    has_sample_page: 0,
    consecutive_failures: 0,
    sample_consecutive_failures: 0,
    error_reason: null,
    scoring_version: '1.0.0',
    scan_region: 'AMS',
    og_image_key: 'og/ozanozdil.com-1.png',
    last_scanned_at: '2026-12-22T12:00:00.000Z',
    last_valid_scan_at: '2026-12-22T12:00:00.000Z',
    next_scan_at: null,
    created_at: '2026-12-22T10:00:00.000Z',
    updated_at: '2026-12-22T12:00:00.000Z',
    ...overrides,
  };
}

test('guvenliJsonLd escapes script-breaking characters and line separators', () => {
  const encoded = guvenliJsonLd({ text: '</script>\u2028\u2029<b>ok</b>' });
  assert.equal(encoded.includes('</script>'), false);
  assert.equal(encoded.includes('<'), false);
  assert.ok(encoded.includes('\\u003c/script>'));
  assert.ok(encoded.includes('\\u2028'));
  assert.ok(encoded.includes('\\u2029'));
});

test('buildRobotsTxt includes search engines, AI crawlers, Content-Signal, and llms.txt references', () => {
  const txt = buildRobotsTxt('https://score.ozanozdil.com');
  for (const needle of [
    'User-agent: Googlebot',
    'User-agent: Bingbot',
    'User-agent: GPTBot',
    'User-agent: OAI-SearchBot',
    'User-agent: ChatGPT-User',
    'User-agent: ClaudeBot',
    'User-agent: Claude-SearchBot',
    'User-agent: PerplexityBot',
    'User-agent: Google-Extended',
    'User-agent: Applebot-Extended',
    'User-agent: DeepSeekBot',
    'Disallow: /admin',
    'Disallow: /api/',
    'Disallow: /itiraz',
    'Disallow: /appeal',
    'Allow: /llms.txt',
    'Allow: /llms-full.txt',
    'Content-Signal: ai-train=yes, search=yes, ai-input=yes',
    'Sitemap: https://score.ozanozdil.com/sitemap.xml',
    'https://score.ozanozdil.com/llms.txt',
    'https://score.ozanozdil.com/llms-full.txt',
  ]) {
    assert.ok(txt.includes(needle), `Missing ${needle} in robots.txt`);
  }
});

test('buildSitemapXml emits hreflang alternates and lastmod for home, methodology, and active sites', () => {
  const xml = buildSitemapXml('https://score.ozanozdil.com', [makeFakeSite()]);
  assert.ok(xml.includes('xmlns:xhtml="http://www.w3.org/1999/xhtml"'));
  assert.ok(xml.includes('<loc>https://score.ozanozdil.com/</loc><lastmod>2026-12-22</lastmod>'));
  assert.ok(xml.includes('<loc>https://score.ozanozdil.com/?lang=en</loc>'));
  assert.ok(xml.includes('<loc>https://score.ozanozdil.com/?lang=tr</loc>'));
  assert.ok(xml.includes('hreflang="en" href="https://score.ozanozdil.com/methodology"'));
  assert.ok(xml.includes('hreflang="tr" href="https://score.ozanozdil.com/metodoloji"'));
  assert.ok(
    xml.includes(
      '<loc>https://score.ozanozdil.com/s/ozanozdil.com</loc><lastmod>2026-12-22</lastmod>',
    ),
  );
  assert.ok(xml.includes('hreflang="tr" href="https://score.ozanozdil.com/s/ozanozdil.com?lang=tr"'));
});

test('JSON-LD builders emit valid graphs for home, methodology, and scored/unmeasured reports', () => {
  const site = makeFakeSite();
  const home = buildHomeJsonLd({
    siteOrigin: 'https://score.ozanozdil.com',
    locale: 'tr',
    description: 'desc',
    rows: [site],
    averageScore: 99.5,
    unmeasuredCount: 2,
  });
  const homeTypes = home['@graph'].map((n) => n['@type']);
  assert.deepEqual(homeTypes, ['Person', 'WebSite', 'WebApplication', 'ItemList']);
  assert.equal(
    home['@graph'][1].potentialAction.target.urlTemplate,
    'https://score.ozanozdil.com/?q={search_term_string}',
  );
  assert.equal(home['@graph'][3].numberOfItems, 1);

  const meth = buildMethodologyJsonLd({
    siteOrigin: 'https://score.ozanozdil.com',
    locale: 'en',
    title: 'Methodology',
    description: 'How scores work',
    currentPath: '/methodology',
  });
  const methTypes = meth['@graph'].map((n) => n['@type']);
  assert.deepEqual(methTypes, ['Person', 'WebSite', 'BreadcrumbList', 'TechArticle', 'FAQPage']);

  const scoredReport = buildReportJsonLd({
    siteOrigin: 'https://score.ozanozdil.com',
    locale: 'tr',
    site,
    title: 'Ozan Özdil — 99.5 (A+)',
    description: 'Score report',
  });
  assert.ok(scoredReport['@graph'].some((n) => n['@type'] === 'Review'));
  assert.equal(
    scoredReport['@graph'].find((n) => n['@type'] === 'Review').reviewRating.ratingValue,
    99.5,
  );

  const blockedReport = buildReportJsonLd({
    siteOrigin: 'https://score.ozanozdil.com',
    locale: 'en',
    site: makeFakeSite({ status: 'blocked_waf', overall_score: null, grade: null }),
    title: 'Blocked',
    description: 'WAF blocked',
  });
  assert.equal(blockedReport['@graph'].some((n) => n['@type'] === 'Review'), false);
});

test('llms.txt and llms-full.txt helpers include rubric rules and public site records', () => {
  const active = makeFakeSite();
  const waf = makeFakeSite({
    id: 2,
    domain: 'memurlar.net',
    display_name: 'Memurlar.net',
    category: 'news',
    status: 'blocked_waf',
    overall_score: null,
    grade: null,
  });

  const llms = buildLlmsTxt('https://score.ozanozdil.com', [active], [waf]);
  assert.ok(llms.includes('# score.ozanozdil.com'));
  assert.ok(llms.includes('ozanozdil.com'));
  assert.ok(llms.includes('99.5/100 (A+)'));
  assert.ok(llms.includes('memurlar.net'));
  assert.ok(llms.includes('status=blocked_waf'));
  assert.ok(llms.includes('https://totaldrop.app'));

  const full = buildLlmsFullTxt('https://score.ozanozdil.com', [active], [waf]);
  assert.ok(full.includes('Penalty Caps (Rubric v1.1.0)'));
  assert.ok(full.includes('User-agent: OzanScoreBot'));
  assert.ok(full.includes('/badge/ozanozdil.com.svg'));
  assert.ok(full.includes('/og/ozanozdil.com.png'));
  assert.ok(full.includes('status=`blocked_waf`'));
});

test('worker serves /llms.txt, /.well-known/llms.txt, and /llms-full.txt without leaking removed/paused/unpublished sites', async () => {
  const db = createMockDb();
  const env = {
    DB: db,
    SITE_URL: 'https://score.ozanozdil.com',
  };

  const active = await upsertSite(db, {
    domain: 'totaldrop.app',
    display_name: 'TotalDrop',
    category: 'tech',
    country: 'GL',
    homepage_url: 'https://totaldrop.app/',
    is_published: true,
    is_featured_top100: true,
  });
  await saveScanGroup(db, {
    siteId: active.id,
    scanGroupId: 'grp-1',
    scannedAt: '2026-12-22T12:00:00.000Z',
    nextScanAt: '2026-12-29T12:00:00.000Z',
    scoringVersion: '1.0.0',
    scanRegion: 'AMS',
    status: 'active',
    consecutiveFailures: 0,
    sampleConsecutiveFailures: 0,
    keepScore: false,
    overallScore: 100,
    grade: 'A+',
    scoreAds: 100,
    scoreSecurity: 100,
    scorePerf: 100,
    scoreLayout: 100,
    hasPaywall: false,
    hasSamplePage: false,
    scans: [],
  });

  const removed = await upsertSite(db, {
    domain: 'removed-secret.example',
    display_name: 'Removed',
    category: 'other',
    country: 'GL',
    homepage_url: 'https://removed-secret.example/',
    is_published: true,
    is_featured_top100: true,
  });
  await markSiteRemoved(db, removed.domain, 'owner_request');

  const paused = await upsertSite(db, {
    domain: 'paused-secret.example',
    display_name: 'Paused',
    category: 'other',
    country: 'GL',
    homepage_url: 'https://paused-secret.example/',
    is_published: true,
    is_featured_top100: true,
  });
  await updateSiteById(db, paused.id, { status: 'paused' });

  await upsertSite(db, {
    domain: 'draft-secret.example',
    display_name: 'Draft',
    category: 'other',
    country: 'GL',
    homepage_url: 'https://draft-secret.example/',
    is_published: false,
    is_featured_top100: true,
  });

  for (const path of ['/llms.txt', '/.well-known/llms.txt', '/llms-full.txt']) {
    const res = await handleRequest(new Request(`https://score.ozanozdil.com${path}`), env);
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get('Content-Type'), 'text/plain; charset=utf-8', path);
    assert.ok(Number(res.headers.get('x-markdown-tokens')) > 0, `${path} missing token header`);
    const body = await res.text();
    assert.ok(body.includes('totaldrop.app'), `${path} missing active site`);
    assert.equal(body.includes('removed-secret.example'), false, `${path} leaked removed site`);
    assert.equal(body.includes('paused-secret.example'), false, `${path} leaked paused site`);
    assert.equal(body.includes('draft-secret.example'), false, `${path} leaked unpublished site`);

    const headRes = await handleRequest(
      new Request(`https://score.ozanozdil.com${path}`, { method: 'HEAD' }),
      env,
    );
    assert.equal(headRes.status, 200, `HEAD ${path}`);
    assert.equal(await headRes.text(), '', `HEAD ${path} must have empty body`);
  }
});

test('worker separates edge cache keys for bare / and explicit /?lang=en', async () => {
  const store = new Map();
  const prevCaches = globalThis.caches;
  globalThis.caches = {
    default: {
      async match(req) {
        const hit = store.get(req.url);
        return hit ? hit.clone() : undefined;
      },
      async put(req, res) {
        store.set(req.url, res.clone());
      },
      async delete(req) {
        return store.delete(req.url);
      },
    },
  };

  try {
    const db = createMockDb();
    const env = {
      DB: db,
      SITE_URL: 'https://score.ozanozdil.com',
      CF_VERSION_METADATA: { id: 'v-seo-test' },
    };
    const deps = {
      astroHandler: async (req) => {
        const u = new URL(req.url);
        return new Response(`<link rel="canonical" href="${u.pathname}${u.search}">`, {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      },
    };

    const bare = await handleRequest(new Request('https://score.ozanozdil.com/'), env, undefined, deps);
    const bareBody = await bare.text();
    const en = await handleRequest(
      new Request('https://score.ozanozdil.com/?lang=en'),
      env,
      undefined,
      deps,
    );
    const enBody = await en.text();

    assert.equal(bareBody, '<link rel="canonical" href="/">');
    assert.equal(enBody, '<link rel="canonical" href="/?lang=en">');
    assert.equal(store.size, 2);
  } finally {
    globalThis.caches = prevCaches;
  }
});
