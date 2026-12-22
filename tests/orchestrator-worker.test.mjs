import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { mock } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

mock.module('@astrojs/cloudflare/handler', {
  namedExports: {
    handle: (req, env) =>
      env?.ASSETS
        ? env.ASSETS.fetch(req)
        : new Response('Not Found', { status: 404, headers: { 'Cache-Control': 'no-store' } }),
  },
});

import {
  enqueueScanJob,
  getLatestScansForSite,
  getMeta,
  getScoreHistory,
  getSiteByDomain,
  markSiteRemoved,
  upsertSite,
} from '../src/lib/db.ts';
import { SCORING_VERSION, scoreMetrics } from '../src/scoring/rubric.ts';
import { SsrfBlockedError } from '../src/scanner/ssrf.ts';
import { runCronTick, runSiteScan } from '../src/scanner/orchestrator.ts';
import { renderBadgeSvg } from '../src/worker/badges.ts';
import { isSafeMediaKey, serveMediaFromR2 } from '../src/worker/media.ts';
const { buildEdgeCacheKey, handleRequest } = await import('../worker.ts');

const MIGRATION_SQL = fs.readFileSync(
  path.resolve('migrations/0001_init.sql'),
  'utf8',
);

function createMockD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  sqlite.exec(MIGRATION_SQL);

  function normalizeArgs(args) {
    return args.map((v) => (v === undefined ? null : v));
  }

  function makePrepared(query, bound = []) {
    return {
      _query: query,
      _bound: bound,
      bind(...values) {
        return makePrepared(query, normalizeArgs(values));
      },
      async first(colName) {
        const stmt = sqlite.prepare(query);
        const row = stmt.get(...bound);
        if (!row) return null;
        if (colName !== undefined) {
          return Object.prototype.hasOwnProperty.call(row, colName) ? row[colName] : null;
        }
        return { ...row };
      },
      async all() {
        const stmt = sqlite.prepare(query);
        const rows = stmt.all(...bound).map((r) => ({ ...r }));
        return { results: rows, success: true, meta: {} };
      },
      async run() {
        const stmt = sqlite.prepare(query);
        const info = stmt.run(...bound);
        return {
          success: true,
          meta: {
            changes: Number(info.changes),
            last_row_id: Number(info.lastInsertRowid),
          },
        };
      },
    };
  }

  return {
    sqlite,
    prepare(query) {
      return makePrepared(query);
    },
    async batch(statements) {
      sqlite.exec('BEGIN IMMEDIATE;');
      try {
        const results = [];
        for (const s of statements) {
          const stmt = sqlite.prepare(s._query);
          const info = stmt.run(...s._bound);
          results.push({
            success: true,
            meta: {
              changes: Number(info.changes),
              last_row_id: Number(info.lastInsertRowid),
            },
          });
        }
        sqlite.exec('COMMIT;');
        return results;
      } catch (err) {
        sqlite.exec('ROLLBACK;');
        throw err;
      }
    },
  };
}

function createMockR2() {
  const store = new Map();
  const operations = [];

  return {
    store,
    operations,
    async get(key) {
      const entry = store.get(key);
      if (!entry) return null;
      return {
        body: null,
        etag: entry.etag,
        size: entry.bytes.byteLength,
        httpMetadata: entry.httpMetadata,
        async arrayBuffer() {
          return entry.bytes.slice().buffer;
        },
      };
    },
    async put(key, value, options) {
      const bytes =
        value instanceof Uint8Array
          ? value.slice()
          : value instanceof ArrayBuffer
            ? new Uint8Array(value.slice(0))
            : new TextEncoder().encode(String(value));
      store.set(key, {
        bytes,
        httpMetadata: options?.httpMetadata ?? {},
        etag: `"etag-${key.length}-${bytes.byteLength}"`,
      });
      operations.push({ op: 'put', key });
    },
    async delete(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) {
        store.delete(k);
        operations.push({ op: 'delete', key: k });
      }
    },
  };
}

function makeCleanMetrics(viewport, overrides = {}) {
  return {
    viewport,
    adCoverageRatio: 0,
    hasInterstitial: false,
    hasSideGutters: false,
    adIframeCount: 0,
    adScriptCount: 0,
    cookieBanner: {
      present: false,
      hasRejectButton: false,
      isBlockingOrOversized: false,
    },
    autoplayVideoCount: 0,
    stickyChromeHeightRatio: 0.05,
    hasPaywall: false,
    isHttps: true,
    redirectsHttpToHttps: true,
    mixedContentCount: 0,
    headers: {
      hsts: true,
      csp: true,
      xContentTypeOptions: true,
      xFrameOptions: true,
      referrerPolicy: true,
      permissionsPolicy: true,
    },
    trackerDomainCount: 0,
    preConsentCookieCount: 0,
    lcpMs: 1200,
    cls: 0.02,
    ttfbMs: 250,
    transferBytes: 400_000,
    requestCount: 20,
    domNodeCount: 500,
    hasHorizontalOverflow: false,
    hasViewportMeta: true,
    hasHtmlLang: true,
    totalImageCount: 5,
    imagesMissingAltCount: 0,
    baseFontSizePx: 16,
    bodyContrastRatio: 7,
    smallTapTargetCount: 0,
    contentToAdRatio: null,
    ...overrides,
  };
}

function makeHttpProbe(url, overrides = {}) {
  return {
    requestedUrl: url,
    finalUrl: url,
    httpStatus: 200,
    isHttps: true,
    redirectsHttpToHttps: true,
    headers: {
      hsts: true,
      csp: true,
      xContentTypeOptions: true,
      xFrameOptions: true,
      referrerPolicy: true,
      permissionsPolicy: true,
    },
    redirectChain: [],
    robotsBlocked: false,
    wafReason: null,
    cfRayColo: 'IST',
    errorReason: null,
    ...overrides,
  };
}

function makeOkPageProbe(url, viewport, metricsOverrides = {}, bytesTag = 1) {
  return {
    viewport,
    targetUrl: url,
    finalUrl: url,
    httpStatus: 200,
    outcome: 'ok',
    errorReason: null,
    wafReason: null,
    scanRegion: 'IST',
    metrics: makeCleanMetrics(viewport, metricsOverrides),
    annotations: [
      { x: 10, y: 20, w: 100, h: 50, kind: 'ad', label_key: 'annotation.ad' },
    ],
    screenshotBytes: new Uint8Array([1, 2, 3, bytesTag]),
    screenshotContentType: 'image/webp',
    durationMs: 250,
  };
}

function extractScriptSrcDirective(csp) {
  const match = /(?:^|;\s*)script-src\s+([^;]+)/i.exec(csp ?? '');
  return match ? match[1] : '';
}

test('runSiteScan happy path saves 2 home + 2 sample scans, uploads 4 screenshots + OG card, deletes prior R2 keys after D1 write', async () => {
  const db = createMockD1();
  const media = createMockR2();

  const site = await upsertSite(db, {
    domain: 'example.com',
    display_name: 'Example',
    category: 'tech',
    country: 'US',
    homepage_url: 'https://example.com/',
    sample_url: 'https://example.com/article',
  });

  // Seed prior R2 keys and an initial scan group that will be superseded.
  await media.put('og/example.com-oldhash.png', new Uint8Array([9, 9]));
  await media.put('scans/example.com/old-group/home-desktop.webp', new Uint8Array([8]));
  await media.put('scans/example.com/old-group/home-mobile.webp', new Uint8Array([7]));
  await media.put('scans/example.com/old-group/sample-desktop.webp', new Uint8Array([6]));
  await media.put('scans/example.com/old-group/sample-mobile.webp', new Uint8Array([5]));

  db.sqlite
    .prepare(
      `UPDATE sites SET og_image_key = ?, status = 'active', overall_score = 90, scoring_version = ? WHERE id = ?`,
    )
    .run('og/example.com-oldhash.png', SCORING_VERSION, site.id);
  for (const [pageKind, vp] of [
    ['home', 'desktop'],
    ['home', 'mobile'],
    ['sample', 'desktop'],
    ['sample', 'mobile'],
  ]) {
    db.sqlite
      .prepare(
        `INSERT INTO scans (site_id, scan_group_id, page_kind, viewport, target_url, outcome, scoring_version, total_score, score_ads, score_security, score_perf, score_layout, screenshot_key, scanned_at)
         VALUES (?, 'old-group', ?, ?, 'https://example.com/', 'ok', ?, 90, 90, 90, 90, 90, ?, '2026-12-01T00:00:00.000Z')`,
      )
      .run(site.id, pageKind, vp, SCORING_VERSION, `scans/example.com/old-group/${pageKind}-${vp}.webp`);
  }

  const freshSite = await getSiteByDomain(db, 'example.com');
  const calls = [];
  let closed = false;
  const engine = {
    async probeHttp(url) {
      calls.push(['probeHttp', url]);
      return makeHttpProbe(url);
    },
    async scanPage(url, viewport) {
      calls.push(['scanPage', url, viewport]);
      if (url.includes('article')) {
        return makeOkPageProbe(url, viewport, { adCoverageRatio: 0.35 }, viewport === 'desktop' ? 30 : 40);
      }
      return makeOkPageProbe(url, viewport, {}, viewport === 'desktop' ? 10 : 20);
    },
    async renderOgPng(input) {
      calls.push(['renderOgPng', input]);
      return new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
    },
    async close() {
      closed = true;
    },
  };

  const homeScore = scoreMetrics(makeCleanMetrics('desktop')).total; // 100
  const sampleScore = scoreMetrics(makeCleanMetrics('desktop', { adCoverageRatio: 0.35 })).total; // 82
  const expectedOverall = (homeScore + sampleScore) / 2; // 91

  const summary = await runSiteScan(freshSite, {
    db,
    media,
    engine,
    now: () => new Date('2026-12-22T12:00:00.000Z'),
    scanGroupIdFactory: () => 'grp-1',
  });

  assert.equal(closed, true);
  assert.equal(summary.skipped, false);
  assert.equal(summary.status, 'active');
  assert.equal(summary.outcome, 'ok');
  assert.equal(summary.overallScore, expectedOverall);
  assert.equal(summary.scoreDelta, 1);
  assert.equal(summary.hasSamplePage, true);
  assert.equal(summary.uploadedKeys.length, 5);
  assert.equal(summary.deletedKeys.length, 5);

  const savedSite = await getSiteByDomain(db, 'example.com');
  assert.equal(savedSite.overall_score, expectedOverall);
  assert.equal(savedSite.has_sample_page, 1);
  assert.equal(savedSite.grade, 'A');
  assert.equal(savedSite.next_scan_at, '2026-12-29T12:00:00.000Z');
  assert.match(savedSite.og_image_key, /^og\/example\.com-[0-9a-f]{8,16}\.png$/);

  const latestScans = await getLatestScansForSite(db, site.id);
  assert.equal(latestScans.length, 4);
  for (const scan of latestScans) {
    assert.equal(scan.scan_group_id, 'grp-1');
    assert.equal(scan.outcome, 'ok');
    assert.equal(scan.scoring_version, SCORING_VERSION);
    assert.ok(scan.screenshot_key && media.store.has(scan.screenshot_key));
    const parsedMetrics = JSON.parse(scan.metrics_json);
    assert.equal(parsedMetrics.viewport, scan.viewport);
  }

  // Prior R2 keys must be gone; new 5 keys must exist.
  assert.equal(media.store.has('og/example.com-oldhash.png'), false);
  assert.equal(media.store.has('scans/example.com/old-group/home-desktop.webp'), false);
  assert.equal(media.store.size, 5);

  const history = await getScoreHistory(db, site.id);
  assert.equal(history.length, 1);
  assert.equal(history[0].overall_score, expectedOverall);

  // Confirm sequential probe + scan ordering and OG card rendering.
  assert.deepEqual(
    calls.map((c) => c[0]),
    ['probeHttp', 'scanPage', 'scanPage', 'probeHttp', 'scanPage', 'scanPage', 'renderOgPng'],
  );
  // Ensure delete operations occurred AFTER all puts.
  const lastPutIdx = media.operations.map((o) => o.op).lastIndexOf('put');
  const firstDeleteIdx = media.operations.map((o) => o.op).indexOf('delete');
  assert.ok(firstDeleteIdx > lastPutIdx);
});

test('runSiteScan rolls back newly uploaded R2 objects if domain opts out mid-scan', async () => {
  const db = createMockD1();
  const media = createMockR2();
  const site = await upsertSite(db, {
    domain: 'race-optout.example',
    display_name: 'Race',
    category: 'news',
    country: 'TR',
    homepage_url: 'https://race-optout.example/',
  });

  const engine = {
    async probeHttp(url) {
      return makeHttpProbe(url);
    },
    async scanPage(url, viewport) {
      // Simulate admin marking site removed while scan is running.
      await markSiteRemoved(db, 'race-optout.example', 'owner_request');
      return makeOkPageProbe(url, viewport);
    },
    async renderOgPng() {
      return new Uint8Array([1, 2, 3]);
    },
  };

  const summary = await runSiteScan(site, {
    db,
    media,
    engine,
    scanGroupIdFactory: () => 'grp-race',
  });

  assert.equal(summary.skipped, true);
  assert.equal(summary.skipReason, 'opted_out');
  assert.equal(media.store.size, 0);
});

test('runSiteScan rolls back newly uploaded R2 objects when saveScanGroup throws OptedOutDomainError', async () => {
  const db = createMockD1();
  const media = createMockR2();
  const site = await upsertSite(db, {
    domain: 'late-optout.example',
    display_name: 'Late Optout',
    category: 'news',
    country: 'TR',
    homepage_url: 'https://late-optout.example/',
  });

  const origPut = media.put.bind(media);
  let optedOut = false;
  media.put = async (key, value, options) => {
    await origPut(key, value, options);
    if (!optedOut) {
      optedOut = true;
      await markSiteRemoved(db, 'late-optout.example', 'owner_request');
    }
  };

  const engine = {
    async probeHttp(url) {
      return makeHttpProbe(url);
    },
    async scanPage(url, viewport) {
      return makeOkPageProbe(url, viewport);
    },
    async renderOgPng() {
      return new Uint8Array([1, 2, 3, 4]);
    },
  };

  const summary = await runSiteScan(site, {
    db,
    media,
    engine,
    scanGroupIdFactory: () => 'grp-late',
  });

  assert.equal(summary.skipped, true);
  assert.equal(summary.skipReason, 'opted_out');
  assert.equal(media.store.size, 0);
});

test('runSiteScan handles blocked_waf grace period: stale for 2 attempts keeping score & R2 keys, blocked_waf on attempt 3', async () => {
  const db = createMockD1();
  const media = createMockR2();
  const site = await upsertSite(db, {
    domain: 'wafsite.example',
    display_name: 'WAF Site',
    category: 'news',
    country: 'TR',
    homepage_url: 'https://wafsite.example/',
  });

  const okEngine = {
    async probeHttp(url) {
      return makeHttpProbe(url);
    },
    async scanPage(url, viewport) {
      return makeOkPageProbe(url, viewport);
    },
    async renderOgPng() {
      return new Uint8Array([1, 2, 3, 4]);
    },
  };

  const first = await runSiteScan(site, {
    db,
    media,
    engine: okEngine,
    now: () => new Date('2026-12-01T00:00:00.000Z'),
    scanGroupIdFactory: () => 'grp-ok',
  });
  assert.equal(first.status, 'active');
  assert.equal(first.overallScore, 100);
  const initialKeys = [...media.store.keys()];
  assert.equal(initialKeys.length, 3); // 2 home screenshots + 1 OG

  let wafScanCalls = 0;
  const wafOgInputs = [];
  const wafEngine = {
    async probeHttp(url) {
      return makeHttpProbe(url);
    },
    async scanPage(url, viewport) {
      wafScanCalls += 1;
      return {
        viewport,
        targetUrl: url,
        finalUrl: url,
        httpStatus: 403,
        outcome: 'blocked_waf',
        errorReason: 'cloudflare_challenge',
        wafReason: 'cloudflare_challenge',
        scanRegion: 'IST',
        metrics: null,
        annotations: [],
        screenshotBytes: null,
        screenshotContentType: null,
        durationMs: 120,
      };
    },
    async renderOgPng(input) {
      wafOgInputs.push(input);
      return new Uint8Array([137, 80, 78, 71, 9, 9, 9]);
    },
  };

  // Attempt 1 -> stale, score & keys preserved, no neutral OG rendered
  const s1 = await runSiteScan(await getSiteByDomain(db, 'wafsite.example'), {
    db,
    media,
    engine: wafEngine,
    scanGroupIdFactory: () => 'grp-waf-1',
  });
  assert.equal(s1.status, 'stale');
  assert.equal(s1.keepScore, true);
  assert.equal(s1.deletedKeys.length, 0);
  assert.equal((await getSiteByDomain(db, 'wafsite.example')).overall_score, 100);
  for (const key of initialKeys) assert.equal(media.store.has(key), true);
  assert.equal(wafScanCalls, 1); // Stops after desktop WAF block
  assert.equal(wafOgInputs.length, 0);

  // Attempt 2 -> stale, score & keys preserved, no neutral OG rendered
  const s2 = await runSiteScan(await getSiteByDomain(db, 'wafsite.example'), {
    db,
    media,
    engine: wafEngine,
    scanGroupIdFactory: () => 'grp-waf-2',
  });
  assert.equal(s2.status, 'stale');
  assert.equal(s2.keepScore, true);
  assert.equal(s2.deletedKeys.length, 0);
  assert.equal((await getSiteByDomain(db, 'wafsite.example')).overall_score, 100);
  for (const key of initialKeys) assert.equal(media.store.has(key), true);
  assert.equal(wafOgInputs.length, 0);

  // Attempt 3 -> blocked_waf, old keys removed, neutral N/A OG card stored, mobile row synchronized
  const s3 = await runSiteScan(await getSiteByDomain(db, 'wafsite.example'), {
    db,
    media,
    engine: wafEngine,
    scanGroupIdFactory: () => 'grp-waf-3',
  });
  assert.equal(s3.status, 'blocked_waf');
  assert.equal(s3.keepScore, false);
  const finalSite = await getSiteByDomain(db, 'wafsite.example');
  assert.equal(finalSite.status, 'blocked_waf');
  assert.equal(finalSite.overall_score, null);
  assert.equal(wafOgInputs.length, 1);
  assert.equal(wafOgInputs[0].status, 'blocked_waf');
  assert.equal(wafOgInputs[0].overallScore, null);
  assert.equal(wafOgInputs[0].grade, null);
  assert.equal(wafOgInputs[0].categories, null);
  assert.match(finalSite.og_image_key, /^og\/wafsite\.example-[0-9a-f]{12}\.png$/);
  for (const oldKey of initialKeys) assert.equal(media.store.has(oldKey), false);
  assert.equal(media.store.size, 1);
  assert.equal(media.store.has(finalSite.og_image_key), true);

  const latestAfterWaf = await getLatestScansForSite(db, site.id);
  assert.equal(latestAfterWaf.length, 2);
  for (const row of latestAfterWaf) {
    assert.equal(row.scan_group_id, 'grp-waf-3');
    assert.equal(row.outcome, 'blocked_waf');
    assert.equal(row.screenshot_key, null);
  }
});

test('runSiteScan holds previous sample_url score for 2 transient failures and drops with alert on 3rd', async () => {
  const db = createMockD1();
  const media = createMockR2();
  const site = await upsertSite(db, {
    domain: 'sample-grace.example',
    display_name: 'Sample Grace',
    category: 'media',
    country: 'TR',
    homepage_url: 'https://sample-grace.example/',
    sample_url: 'https://sample-grace.example/post',
  });

  const okEngine = {
    async probeHttp(url) {
      return makeHttpProbe(url);
    },
    async scanPage(url, viewport) {
      if (url.includes('/post')) {
        return makeOkPageProbe(url, viewport, { adCoverageRatio: 0.35 }, viewport === 'desktop' ? 3 : 4);
      }
      return makeOkPageProbe(url, viewport, {}, viewport === 'desktop' ? 1 : 2);
    },
    async renderOgPng() {
      return new Uint8Array([1, 2, 3, 4]);
    },
  };

  const initial = await runSiteScan(site, {
    db,
    media,
    engine: okEngine,
    scanGroupIdFactory: () => 'sg-init',
  });
  assert.equal(initial.overallScore, 91);
  assert.equal(media.store.has('scans/sample-grace.example/sg-init/sample-desktop.webp'), true);
  assert.equal(media.store.has('scans/sample-grace.example/sg-init/sample-mobile.webp'), true);

  const sampleFailEngine = {
    async probeHttp(url) {
      return makeHttpProbe(url);
    },
    async scanPage(url, viewport) {
      if (url.includes('/post')) {
        return {
          viewport,
          targetUrl: url,
          finalUrl: null,
          httpStatus: null,
          outcome: 'timeout',
          errorReason: 'nav_timeout',
          wafReason: null,
          scanRegion: 'IST',
          metrics: null,
          annotations: [],
          screenshotBytes: null,
          screenshotContentType: null,
          durationMs: 20000,
        };
      }
      return makeOkPageProbe(url, viewport, {}, viewport === 'desktop' ? 5 : 6);
    },
    async renderOgPng() {
      return new Uint8Array([1, 2, 3, 5]);
    },
  };

  // Failure 1 -> holds 82 sample score => overall 91, sample screenshots preserved
  const f1 = await runSiteScan(await getSiteByDomain(db, 'sample-grace.example'), {
    db,
    media,
    engine: sampleFailEngine,
    scanGroupIdFactory: () => 'sg-f1',
  });
  assert.equal(f1.overallScore, 91);
  assert.equal(f1.hasSamplePage, true);
  assert.equal(f1.sampleAlert, false);
  assert.equal(media.store.has('scans/sample-grace.example/sg-init/sample-desktop.webp'), true);

  // Failure 2 -> still holds 82 sample score => overall 91
  const f2 = await runSiteScan(await getSiteByDomain(db, 'sample-grace.example'), {
    db,
    media,
    engine: sampleFailEngine,
    scanGroupIdFactory: () => 'sg-f2',
  });
  assert.equal(f2.overallScore, 91);
  assert.equal(f2.hasSamplePage, true);
  assert.equal(f2.sampleAlert, false);
  assert.equal(media.store.has('scans/sample-grace.example/sg-init/sample-desktop.webp'), true);

  // Failure 3 -> stops holding, sets sampleAlert = true, drops to home-only 100
  const f3 = await runSiteScan(await getSiteByDomain(db, 'sample-grace.example'), {
    db,
    media,
    engine: sampleFailEngine,
    scanGroupIdFactory: () => 'sg-f3',
  });
  assert.equal(f3.overallScore, 100);
  assert.equal(f3.hasSamplePage, false);
  assert.equal(f3.sampleAlert, true);
});

test('runSiteScan skips opted-out domain immediately without calling ScannerEngine', async () => {
  const db = createMockD1();
  const media = createMockR2();
  const site = await upsertSite(db, {
    domain: 'optedout.example',
    display_name: 'Opted Out',
    category: 'other',
    country: 'GL',
    homepage_url: 'https://optedout.example/',
  });
  db.sqlite
    .prepare(`INSERT INTO opt_out_domains (domain, reason) VALUES ('optedout.example', 'owner_request')`)
    .run();

  let engineTouched = false;
  const engine = {
    async probeHttp() {
      engineTouched = true;
      throw new Error('should not be called');
    },
    async scanPage() {
      engineTouched = true;
      throw new Error('should not be called');
    },
    async renderOgPng() {
      engineTouched = true;
      throw new Error('should not be called');
    },
  };

  const summary = await runSiteScan(site, { db, media, engine });
  assert.equal(summary.skipped, true);
  assert.equal(summary.skipReason, 'opted_out');
  assert.equal(engineTouched, false);
});

test('runSiteScan honors robots.txt OzanScoreBot disallow without crawling and renders offline neutral OG card', async () => {
  const db = createMockD1();
  const media = createMockR2();
  const site = await upsertSite(db, {
    domain: 'norobots.example',
    display_name: 'No Robots',
    category: 'tech',
    country: 'US',
    homepage_url: 'https://norobots.example/',
  });

  await media.put('og/norobots.example-old.png', new Uint8Array([1, 2]));
  db.sqlite
    .prepare(`UPDATE sites SET og_image_key = 'og/norobots.example-old.png', status = 'active', overall_score = 88 WHERE id = ?`)
    .run(site.id);

  let crawlCalled = false;
  let ogInput = null;
  const engine = {
    async probeHttp(url) {
      return makeHttpProbe(url, { robotsBlocked: true });
    },
    async scanPage() {
      crawlCalled = true;
      throw new Error('Browser Run must not crawl for robots.txt opt-out');
    },
    async renderOgPng(input) {
      ogInput = input;
      return new Uint8Array([137, 80, 78, 71, 9, 9]);
    },
  };

  const summary = await runSiteScan(await getSiteByDomain(db, 'norobots.example'), {
    db,
    media,
    engine,
    scanGroupIdFactory: () => 'grp-robots',
  });

  assert.equal(crawlCalled, false);
  assert.ok(ogInput);
  assert.equal(ogInput.status, 'blocked_robots');
  assert.equal(ogInput.overallScore, null);
  assert.equal(ogInput.grade, null);
  assert.equal(summary.status, 'blocked_robots');
  assert.equal(summary.outcome, 'blocked_robots');
  assert.equal(summary.keepScore, false);
  const updated = await getSiteByDomain(db, 'norobots.example');
  assert.equal(updated.status, 'blocked_robots');
  assert.equal(updated.overall_score, null);
  assert.match(updated.og_image_key, /^og\/norobots\.example-[0-9a-f]{12}\.png$/);
  assert.equal(media.store.has('og/norobots.example-old.png'), false);
  assert.equal(media.store.has(updated.og_image_key), true);
});

test('runSiteScan handles SsrfBlockedError safely without calling Browser Run', async () => {
  const db = createMockD1();
  const media = createMockR2();
  const site = await upsertSite(db, {
    domain: 'ssrf.example',
    display_name: 'SSRF',
    category: 'other',
    country: 'GL',
    homepage_url: 'http://127.0.0.1/',
  });

  let browserCalled = false;
  const engine = {
    async probeHttp() {
      throw new SsrfBlockedError('Blocked IPv4 host: 127.0.0.1');
    },
    async scanPage() {
      browserCalled = true;
      throw new Error('must not call scanPage');
    },
    async renderOgPng() {
      browserCalled = true;
      throw new Error('must not call renderOgPng');
    },
  };

  const summary = await runSiteScan(site, {
    db,
    media,
    engine,
    scanGroupIdFactory: () => 'grp-ssrf',
  });
  assert.equal(browserCalled, false);
  assert.equal(summary.outcome, 'error');
  assert.equal(summary.skipReason, 'ssrf_blocked');
  assert.equal(summary.status, 'error');
});

test('runCronTick claims up to 2 queued jobs first and fills remaining slots from due sites', async () => {
  const db = createMockD1();
  const media = createMockR2();

  const s1 = await upsertSite(db, {
    domain: 'one.example',
    display_name: 'One',
    category: 'tech',
    country: 'US',
    homepage_url: 'https://one.example/',
    next_scan_at: '2026-12-01T00:00:00.000Z',
  });
  await upsertSite(db, {
    domain: 'two.example',
    display_name: 'Two',
    category: 'tech',
    country: 'US',
    homepage_url: 'https://two.example/',
    next_scan_at: '2026-12-02T00:00:00.000Z',
  });
  await upsertSite(db, {
    domain: 'three.example',
    display_name: 'Three',
    category: 'tech',
    country: 'US',
    homepage_url: 'https://three.example/',
    next_scan_at: '2026-12-03T00:00:00.000Z',
  });

  const job = await enqueueScanJob(db, s1.id, 'admin');
  const scannedDomains = [];
  const tickNow = new Date('2026-12-22T12:17:00.000Z');

  const res = await runCronTick(
    { DB: db, MEDIA: media, BROWSER: { fetch } },
    {
      now: tickNow,
      engineFactory: () => ({
        async probeHttp(url) {
          scannedDomains.push(new URL(url).hostname);
          return makeHttpProbe(url);
        },
        async scanPage(url, viewport) {
          return makeOkPageProbe(url, viewport);
        },
        async renderOgPng() {
          return new Uint8Array([1, 2, 3, 4]);
        },
      }),
    },
  );

  assert.equal(res.processed, 2);
  assert.deepEqual(scannedDomains, ['one.example', 'two.example']);

  const jobRow = db.sqlite.prepare('SELECT state FROM scan_jobs WHERE id = ?').get(job.id);
  assert.equal(jobRow.state, 'done');
  assert.equal(await getMeta(db, 'last_cron_at'), tickNow.toISOString());
});

function relativeLuminance(hex) {
  const value = parseInt(hex.slice(1), 16);
  const channels = [(value >> 16) & 255, (value >> 8) & 255, value & 255].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(fgHex, bgHex) {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  const [bright, dark] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (bright + 0.05) / (dark + 0.05);
}

function assertBadgeContrast(svg, label) {
  const rectFills = [...svg.matchAll(/<rect[^>]*fill="(#[0-9a-f]{6})"/gi)].map((m) => m[1]);
  const textFills = [...svg.matchAll(/<text[^>]*fill="(#[0-9a-f]{6})"/gi)].map((m) => m[1]);
  assert.equal(rectFills.length, 2, `${label} expected 2 6-digit rect fills`);
  assert.equal(textFills.length, 2, `${label} expected 2 text fills`);
  const leftBg = rectFills[0];
  const rightBg = rectFills[1];
  const leftFg = textFills[0];
  const rightFg = textFills[1];
  assert.ok(contrastRatio(leftFg, leftBg) >= 4.5, `${label} left contrast below 4.5:1`);
  assert.ok(contrastRatio(rightFg, rightBg) >= 4.5, `${label} right contrast below 4.5:1`);
}

test('renderBadgeSvg escapes XML entities, renders N/A neutral badge, meets WCAG AA contrast, and returns null for removed', () => {
  const xssSvg = renderBadgeSvg({
    domain: 'evil"<script>&\'.example',
    status: 'active',
    overall_score: 96,
    grade: 'A+',
  });
  assert.ok(xssSvg);
  assert.equal(xssSvg.includes('<script>'), false);
  assert.ok(xssSvg.includes('&lt;script&gt;'));
  assert.ok(xssSvg.includes('&quot;'));
  assert.ok(xssSvg.includes('&amp;'));
  assert.ok(xssSvg.includes('&#39;'));
  assert.ok(xssSvg.includes('#2d6a4f'));
  assert.ok(xssSvg.includes('96'));
  assert.ok(xssSvg.includes('A+'));
  assertBadgeContrast(xssSvg, 'A+');

  const gradeColors = [
    ['A', '#2d6a4f'],
    ['B', '#2c5d8a'],
    ['C', '#d4a243'],
    ['D', '#9c431b'],
    ['F', '#963434'],
  ];
  for (const [grade, color] of gradeColors) {
    const svg = renderBadgeSvg({ domain: 'g.example', status: 'active', overall_score: 50, grade });
    assert.ok(svg.includes(color), `Expected color ${color} for grade ${grade}`);
    assertBadgeContrast(svg, `grade ${grade}`);
  }

  for (const st of ['blocked_waf', 'blocked_robots', 'paywall', 'error', 'pending']) {
    const svg = renderBadgeSvg({ domain: 'na.example', status: st, overall_score: null, grade: null });
    assert.ok(svg);
    assert.ok(svg.includes('N/A'));
    assert.ok(svg.includes('#595d66'));
    assertBadgeContrast(svg, `status ${st}`);
  }

  assert.equal(
    renderBadgeSvg({ domain: 'gone.example', status: 'removed', overall_score: null, grade: null }),
    null,
  );
});

test('media.ts validates keys strictly and serves R2 media with immutable caching and nosniff', async () => {
  const media = createMockR2();
  await media.put('scans/example.com/grp-1/home-desktop.webp', new Uint8Array([1, 2, 3]), {
    httpMetadata: { contentType: 'image/webp' },
  });

  for (const bad of [
    '../etc/passwd',
    'scans/../secret.png',
    'scans/example.com/a%00b.png',
    '/scans/example.com/a.webp',
    'scans\\example.com\\a.webp',
    'private/key.pem',
    '',
  ]) {
    assert.equal(isSafeMediaKey(bad), false, `Expected unsafe key rejected: ${bad}`);
    const res = await serveMediaFromR2(media, bad);
    assert.equal(res.status, 404);
  }

  const ok = await serveMediaFromR2(media, 'scans/example.com/grp-1/home-desktop.webp');
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('Content-Type'), 'image/webp');
  assert.equal(ok.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(ok.headers.get('Cache-Control'), 'public, max-age=31536000, immutable');
  assert.deepEqual(new Uint8Array(await ok.arrayBuffer()), new Uint8Array([1, 2, 3]));
});

test('worker.ts security filters, 410 removed routes, dynamic robots/sitemap, admin guard, locale & strict CSP', async () => {
  const db = createMockD1();
  const media = createMockR2();

  const active = await upsertSite(db, {
    domain: 'active.example',
    display_name: 'Active',
    category: 'tech',
    country: 'US',
    homepage_url: 'https://active.example/',
  });
  await media.put('og/active.example-12345678.png', new Uint8Array([137, 80, 78, 71]), {
    httpMetadata: { contentType: 'image/png' },
  });
  db.sqlite
    .prepare(
      `UPDATE sites SET status = 'active', overall_score = 92, grade = 'A', og_image_key = 'og/active.example-12345678.png', last_scanned_at = '2026-12-22T10:00:00.000Z' WHERE id = ?`,
    )
    .run(active.id);

  const stale = await upsertSite(db, {
    domain: 'stale.example',
    display_name: 'Stale',
    category: 'news',
    country: 'TR',
    homepage_url: 'https://stale.example/',
  });
  db.sqlite
    .prepare(`UPDATE sites SET status = 'stale', overall_score = 70, grade = 'B' WHERE id = ?`)
    .run(stale.id);

  const removed = await upsertSite(db, {
    domain: 'removed.example',
    display_name: 'Removed',
    category: 'news',
    country: 'TR',
    homepage_url: 'https://removed.example/',
  });
  await markSiteRemoved(db, removed.domain, 'owner_request');

  const env = {
    DB: db,
    MEDIA: media,
    BROWSER: { fetch },
    ADMIN_API_KEY: 'super-secret-test-key',
    SITE_URL: 'https://score.ozanozdil.com',
    CF_VERSION_METADATA: { id: 'ver-42' },
    ASSETS: {
      async fetch() {
        return new Response('<!doctype html><html><body>ok</body></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      },
    },
  };

  // Raw literal and percent-encoded traversal paths before WHATWG URL normalization
  for (const rawProbe of ['/../etc/passwd', '/%2e%2e/secret', '/media/%2e%2e/secret.png']) {
    const rawTraversalRes = await handleRequest(
      {
        url: `https://score.ozanozdil.com${rawProbe}`,
        method: 'GET',
        headers: new Headers(),
      },
      env,
    );
    assert.equal(rawTraversalRes.status, 404, `Expected 404 for raw ${rawProbe}`);
  }

  // Encoded traversal & exploit probes
  for (const probePath of [
    '/%2e%2e/etc/passwd',
    '/%252e%252e/etc/passwd',
    '/wp-login.php',
    '/.env',
    '/.git/config',
    '/phpmyadmin/index.php',
    '/foo%00bar',
    '/etc/passwd',
    '/media/scans/../../etc/passwd',
  ]) {
    const r = await handleRequest(new Request(`https://score.ozanozdil.com${probePath}`), env);
    assert.equal(r.status, 404, `Expected 404 for ${probePath}`);
  }

  // Malformed percent encoding -> 400
  const badEnc = await handleRequest(new Request('https://score.ozanozdil.com/%E0%A4%A'), env);
  assert.equal(badEnc.status, 400);

  // Removed domain -> 410 on badge and OG
  const remBadge = await handleRequest(new Request('https://score.ozanozdil.com/badge/removed.example.svg'), env);
  assert.equal(remBadge.status, 410);
  const remOg = await handleRequest(new Request('https://score.ozanozdil.com/og/removed.example.png'), env);
  assert.equal(remOg.status, 410);

  // Active badge + ETag 304
  const actBadge = await handleRequest(new Request('https://score.ozanozdil.com/badge/active.example.svg'), env);
  assert.equal(actBadge.status, 200);
  assert.equal(actBadge.headers.get('Content-Type'), 'image/svg+xml; charset=utf-8');
  const etag = actBadge.headers.get('ETag');
  assert.ok(etag);
  const notMod = await handleRequest(
    new Request('https://score.ozanozdil.com/badge/active.example.svg', {
      headers: { 'If-None-Match': etag },
    }),
    env,
  );
  assert.equal(notMod.status, 304);

  // Active OG PNG
  const actOg = await handleRequest(new Request('https://score.ozanozdil.com/og/active.example.png'), env);
  assert.equal(actOg.status, 200);
  assert.equal(actOg.headers.get('Content-Type'), 'image/png');
  assert.equal(actOg.headers.get('X-Content-Type-Options'), 'nosniff');

  // Dynamic robots.txt
  const robots = await handleRequest(new Request('https://score.ozanozdil.com/robots.txt'), env);
  assert.equal(robots.status, 200);
  const robotsText = await robots.text();
  assert.ok(robotsText.includes('Disallow: /admin'));
  assert.ok(robotsText.includes('Disallow: /api/'));
  assert.ok(robotsText.includes('Disallow: /itiraz'));
  assert.ok(robotsText.includes('Disallow: /appeal'));
  assert.ok(robotsText.includes('Sitemap: https://score.ozanozdil.com/sitemap.xml'));

  // Dynamic sitemap.xml: ONLY published active sites + core routes
  const sitemap = await handleRequest(new Request('https://score.ozanozdil.com/sitemap.xml'), env);
  assert.equal(sitemap.status, 200);
  const xml = await sitemap.text();
  assert.ok(xml.includes('https://score.ozanozdil.com/metodoloji'));
  assert.ok(xml.includes('https://score.ozanozdil.com/methodology'));
  assert.ok(xml.includes('https://score.ozanozdil.com/s/active.example'));
  assert.equal(xml.includes('stale.example'), false);
  assert.equal(xml.includes('removed.example'), false);

  // Admin route guard
  const unauthAdmin = await handleRequest(new Request('https://score.ozanozdil.com/admin'), env);
  assert.equal(unauthAdmin.status, 401);
  const unauthAdminApi = await handleRequest(new Request('https://score.ozanozdil.com/api/admin/stats'), env);
  assert.equal(unauthAdminApi.status, 401);
  const authAdmin = await handleRequest(
    new Request('https://score.ozanozdil.com/admin', {
      headers: { Authorization: 'Bearer super-secret-test-key' },
    }),
    env,
  );
  assert.equal(authAdmin.status, 200);

  // API fallback placeholder
  const apiMiss = await handleRequest(new Request('https://score.ozanozdil.com/api/unknown'), env);
  assert.equal(apiMiss.status, 404);
  assert.deepEqual(await apiMiss.json(), { error: 'not_found' });

  // Strict CSP without 'unsafe-inline' in script-src + security headers + locale resolution
  const homeRes = await handleRequest(
    new Request('https://score.ozanozdil.com/?lang=tr', {
      headers: { 'Accept-Language': 'en-US' },
    }),
    env,
  );
  assert.equal(homeRes.status, 200);
  assert.equal(homeRes.headers.get('Content-Language'), 'tr');
  const homeCsp = homeRes.headers.get('Content-Security-Policy');
  const scriptSrc = extractScriptSrcDirective(homeCsp);
  assert.ok(scriptSrc.includes("'nonce-"));
  assert.equal(scriptSrc.includes("'unsafe-inline'"), false);
  assert.ok(homeCsp.includes('https://challenges.cloudflare.com')); // Home includes Turnstile
  assert.equal(homeRes.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(homeRes.headers.get('Referrer-Policy'), 'strict-origin-when-cross-origin');
  assert.equal(
    homeRes.headers.get('Strict-Transport-Security'),
    'max-age=31536000; includeSubDomains; preload',
  );
  assert.equal(homeRes.headers.get('Permissions-Policy'), 'camera=(), microphone=(), geolocation=()');
  assert.equal(homeRes.headers.get('X-Frame-Options'), 'DENY');

  // Non-form route excludes Turnstile origin
  const methodRes = await handleRequest(new Request('https://score.ozanozdil.com/methodology'), env);
  const methodCsp = methodRes.headers.get('Content-Security-Policy');
  assert.equal(methodCsp.includes('challenges.cloudflare.com'), false);

  // Edge cache key includes locale and CF version
  assert.equal(
    buildEdgeCacheKey(new URL('https://score.ozanozdil.com/s/active.example?tab=ads'), 'tr', 'ver-42'),
    'https://score.ozanozdil.com/s/active.example?tab=ads&__locale=tr&__v=ver-42',
  );
});

test('runSiteScan persists hasPaywall when only sample_url hits paywall and writes matching mobile row', async () => {
  const db = createMockD1();
  const media = createMockR2();
  const site = await upsertSite(db, {
    domain: 'sample-paywall.example',
    display_name: 'Sample Paywall',
    category: 'news',
    country: 'US',
    homepage_url: 'https://sample-paywall.example/',
    sample_url: 'https://sample-paywall.example/subscriber-story',
  });

  const engine = {
    async probeHttp(url) {
      return makeHttpProbe(url);
    },
    async scanPage(url, viewport) {
      if (url.includes('subscriber-story')) {
        return {
          viewport,
          targetUrl: url,
          finalUrl: url,
          httpStatus: 200,
          outcome: 'paywall',
          errorReason: null,
          wafReason: null,
          scanRegion: 'IST',
          metrics: makeCleanMetrics(viewport, { hasPaywall: true }),
          annotations: [],
          screenshotBytes: null,
          screenshotContentType: null,
          durationMs: 200,
        };
      }
      return makeOkPageProbe(url, viewport);
    },
    async renderOgPng() {
      return new Uint8Array([137, 80, 78, 71, 4, 5, 6]);
    },
  };

  const summary = await runSiteScan(site, {
    db,
    media,
    engine,
    scanGroupIdFactory: () => 'grp-pw',
  });

  assert.equal(summary.status, 'active');
  assert.equal(summary.hasPaywall, true);
  assert.equal(summary.hasSamplePage, false);

  const saved = await getSiteByDomain(db, 'sample-paywall.example');
  assert.equal(saved.has_paywall, 1);

  const latest = await getLatestScansForSite(db, site.id);
  const sampleRows = latest.filter((r) => r.page_kind === 'sample');
  assert.equal(sampleRows.length, 2);
  for (const row of sampleRows) {
    assert.equal(row.scan_group_id, 'grp-pw');
    assert.equal(row.outcome, 'paywall');
    assert.equal(row.screenshot_key, null);
  }
});

test('worker.ts hides unpublished calibration sites on /badge and /og and forwards POST body with duplex half', async () => {
  const db = createMockD1();
  const media = createMockR2();

  const unpub = await upsertSite(db, {
    domain: 'calibration.example',
    display_name: 'Calibration',
    category: 'tech',
    country: 'TR',
    homepage_url: 'https://calibration.example/',
    is_published: 0,
  });
  await media.put('og/calibration.example-deadbeef1234.png', new Uint8Array([137, 80, 78, 71]), {
    httpMetadata: { contentType: 'image/png' },
  });
  db.sqlite
    .prepare(
      `UPDATE sites SET status = 'active', overall_score = 90, grade = 'A', og_image_key = 'og/calibration.example-deadbeef1234.png' WHERE id = ?`,
    )
    .run(unpub.id);

  let echoedBody = null;
  const env = {
    DB: db,
    MEDIA: media,
    BROWSER: { fetch },
    ADMIN_API_KEY: 'secret-key',
    ASSETS: {
      async fetch(req) {
        echoedBody = await req.text();
        return new Response('ok', { status: 200 });
      },
    },
  };

  const unpubBadge = await handleRequest(
    new Request('https://score.ozanozdil.com/badge/calibration.example.svg'),
    env,
  );
  assert.equal(unpubBadge.status, 404);

  const unpubOg = await handleRequest(
    new Request('https://score.ozanozdil.com/og/calibration.example.png'),
    env,
  );
  assert.equal(unpubOg.status, 404);

  const postRes = await handleRequest(
    new Request('https://score.ozanozdil.com/admin', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer secret-key',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action: 'ping' }),
    }),
    env,
  );
  assert.equal(postRes.status, 200);
  assert.equal(echoedBody, JSON.stringify({ action: 'ping' }));
});

test('worker.ts allows Turnstile CSP on trailing-slash appeal routes and caches public SSR HTML keyed by pathname + locale + version', async () => {
  const db = createMockD1();
  const media = createMockR2();
  const store = new Map();
  const originalCaches = globalThis.caches;

  globalThis.caches = {
    default: {
      async match(req) {
        const key = typeof req === 'string' ? req : req.url;
        const entry = store.get(key);
        return entry ? entry.clone() : undefined;
      },
      async put(req, res) {
        const key = typeof req === 'string' ? req : req.url;
        store.set(key, res.clone());
      },
    },
  };

  let renders = 0;
  const env = {
    DB: db,
    MEDIA: media,
    BROWSER: { fetch },
    ADMIN_API_KEY: 'secret-key',
    CF_VERSION_METADATA: { id: 'ver-99' },
    ASSETS: {
      async fetch(req) {
        renders += 1;
        const u = new URL(req.url);
        if (u.pathname === '/missing') {
          return new Response('<html>not found</html>', {
            status: 404,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          });
        }
        if (u.pathname === '/s/removed.example') {
          return new Response('<html>gone</html>', {
            status: 410,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          });
        }
        if (u.pathname === '/s/unmeasured.example') {
          return new Response('<html>unmeasured</html>', {
            status: 200,
            headers: {
              'Content-Type': 'text/html; charset=utf-8',
              'X-Robots-Tag': 'noindex',
              'Cache-Control': 'public, max-age=60',
            },
          });
        }
        return new Response(`<html>render-${renders}-${u.search}</html>`, {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      },
    },
  };

  try {
    // Trailing-slash /itiraz/ and /appeal/ include Turnstile CSP, noindex/no-store, and are NEVER cached.
    for (const p of ['/itiraz/', '/appeal/']) {
      const r = await handleRequest(new Request(`https://score.ozanozdil.com${p}`), env);
      assert.equal(r.status, 200);
      assert.ok(r.headers.get('Content-Security-Policy')?.includes('https://challenges.cloudflare.com'));
      assert.equal(r.headers.get('X-Robots-Tag'), 'noindex, nofollow');
      assert.equal(r.headers.get('Cache-Control'), 'no-store');
    }
    assert.equal(store.size, 0);

    // /admin is never cached and forces noindex/no-store.
    const adminRes = await handleRequest(
      new Request('https://score.ozanozdil.com/admin', {
        headers: { Authorization: 'Bearer secret-key' },
      }),
      env,
    );
    assert.equal(adminRes.status, 200);
    assert.equal(adminRes.headers.get('X-Robots-Tag'), 'noindex, nofollow');
    assert.equal(adminRes.headers.get('Cache-Control'), 'no-store');
    assert.equal(store.size, 0);

    // Non-200 HTML responses (404 / 410) are never cached and emit noindex, nofollow.
    const missRes = await handleRequest(new Request('https://score.ozanozdil.com/missing'), env);
    assert.equal(missRes.status, 404);
    assert.equal(missRes.headers.get('X-Robots-Tag'), 'noindex, nofollow');
    assert.equal(missRes.headers.get('Cache-Control'), 'no-store');
    assert.equal(store.size, 0);

    const goneRes = await handleRequest(new Request('https://score.ozanozdil.com/s/removed.example'), env);
    assert.equal(goneRes.status, 410);
    assert.equal(goneRes.headers.get('X-Robots-Tag'), 'noindex, nofollow');
    assert.equal(goneRes.headers.get('Cache-Control'), 'no-store');
    assert.equal(store.size, 0);

    // Filtered queries (?cat=...) bypass caches.default (neither read nor poison bare /).
    const before = renders;
    const filteredNews = await handleRequest(
      new Request('https://score.ozanozdil.com/?cat=news', {
        headers: { 'Accept-Language': 'en-US' },
      }),
      env,
    );
    assert.equal(await filteredNews.text(), `<html>render-${before + 1}-?cat=news</html>`);
    assert.equal(store.size, 0);

    const filteredTech = await handleRequest(
      new Request('https://score.ozanozdil.com/?cat=tech', {
        headers: { 'Accept-Language': 'en-US' },
      }),
      env,
    );
    assert.equal(await filteredTech.text(), `<html>render-${before + 2}-?cat=tech</html>`);
    assert.equal(store.size, 0);

    // Bare / caches per locale & version.
    const firstEn = await handleRequest(
      new Request('https://score.ozanozdil.com/', {
        headers: { 'Accept-Language': 'en-US' },
      }),
      env,
    );
    const bodyEn1 = await firstEn.text();
    assert.equal(renders, before + 3);
    assert.equal(store.size, 1);

    // Explicit ?lang=en uses its own cache entry so its self-canonical URL never collides with bare /.
    const firstLangEn = await handleRequest(
      new Request('https://score.ozanozdil.com/?lang=en'),
      env,
    );
    const bodyLangEn = await firstLangEn.text();
    assert.equal(renders, before + 4);
    assert.equal(store.size, 2);
    assert.notEqual(bodyLangEn, bodyEn1);

    const secondLangEn = await handleRequest(
      new Request('https://score.ozanozdil.com/?lang=en'),
      env,
    );
    assert.equal(renders, before + 4, 'Expected edge cache hit for repeated /?lang=en');
    assert.equal(await secondLangEn.text(), bodyLangEn);

    // Filtered request after bare / and ?lang=en are cached must still bypass cache and render fresh.
    const filteredAfterCache = await handleRequest(
      new Request('https://score.ozanozdil.com/?cat=gov&sort=asc', {
        headers: { 'Accept-Language': 'en-US' },
      }),
      env,
    );
    assert.equal(renders, before + 5);
    assert.equal(await filteredAfterCache.text(), `<html>render-${before + 5}-?cat=gov&sort=asc</html>`);
    assert.equal(store.size, 2);

    // Different locale gets distinct cache entry.
    const firstTr = await handleRequest(
      new Request('https://score.ozanozdil.com/?lang=tr'),
      env,
    );
    assert.equal(firstTr.headers.get('Content-Language'), 'tr');
    assert.equal(renders, before + 6);
    assert.equal(store.size, 3);

    // Cache hit still gets a fresh CSP nonce per request.
    const hitA = await handleRequest(new Request('https://score.ozanozdil.com/', { headers: { 'Accept-Language': 'en-US' } }), env);
    const hitB = await handleRequest(new Request('https://score.ozanozdil.com/', { headers: { 'Accept-Language': 'en-US' } }), env);
    assert.notEqual(hitA.headers.get('Content-Security-Policy'), hitB.headers.get('Content-Security-Policy'));

    // Cached 200 SSR response retains X-Robots-Tag and upstream Cache-Control TTL on cache HIT.
    const unmeasuredMiss = await handleRequest(
      new Request('https://score.ozanozdil.com/s/unmeasured.example', {
        headers: { 'Accept-Language': 'en-US' },
      }),
      env,
    );
    assert.equal(unmeasuredMiss.status, 200);
    assert.equal(unmeasuredMiss.headers.get('X-Robots-Tag'), 'noindex');
    assert.equal(unmeasuredMiss.headers.get('Cache-Control'), 'public, max-age=60');
    const rendersBeforeHit = renders;

    const unmeasuredHit = await handleRequest(
      new Request('https://score.ozanozdil.com/s/unmeasured.example', {
        headers: { 'Accept-Language': 'en-US' },
      }),
      env,
    );
    assert.equal(renders, rendersBeforeHit, 'Expected edge cache hit for /s/unmeasured.example');
    assert.equal(unmeasuredHit.headers.get('X-Robots-Tag'), 'noindex');
    assert.equal(unmeasuredHit.headers.get('Cache-Control'), 'public, max-age=60');
    assert.equal(unmeasuredHit.headers.get('Reporting-Endpoints'), 'csp="/api/csp-rapor"');
    assert.equal(unmeasuredMiss.headers.get('Reporting-Endpoints'), 'csp="/api/csp-rapor"');
  } finally {
    globalThis.caches = originalCaches;
  }
});

test('regression: badge CSP is default-src none, partial sample failure skips desktop upload, and runCronTick guards setMeta', async () => {
  // 1. Badge CSP strictly default-src 'none'
  const db = createMockD1();
  const media = createMockR2();
  const site = await upsertSite(db, {
    domain: 'partial-sample.example',
    display_name: 'Partial Sample',
    category: 'news',
    country: 'TR',
    homepage_url: 'https://partial-sample.example/',
    sample_url: 'https://partial-sample.example/post',
  });
  db.sqlite
    .prepare(`UPDATE sites SET status = 'active', overall_score = 90, grade = 'A' WHERE id = ?`)
    .run(site.id);

  const badgeRes = await handleRequest(
    new Request('https://score.ozanozdil.com/badge/partial-sample.example.svg'),
    { DB: db, MEDIA: media, BROWSER: { fetch } },
  );
  assert.equal(badgeRes.status, 200);
  assert.equal(badgeRes.headers.get('Content-Security-Policy'), "default-src 'none'");

  // 2. Partial sample failure (desktop ok, mobile error) skips uploading sample-desktop screenshot and nulls score/breakdown
  const partialEngine = {
    async probeHttp(url) {
      return makeHttpProbe(url);
    },
    async scanPage(url, viewport) {
      if (url.includes('/post') && viewport === 'mobile') {
        return {
          viewport,
          targetUrl: url,
          finalUrl: null,
          httpStatus: null,
          outcome: 'timeout',
          errorReason: 'mobile_timeout',
          wafReason: null,
          scanRegion: 'IST',
          metrics: null,
          annotations: [],
          screenshotBytes: null,
          screenshotContentType: null,
          durationMs: 20000,
        };
      }
      return makeOkPageProbe(url, viewport, {}, viewport === 'desktop' ? 11 : 12);
    },
    async renderOgPng() {
      return new Uint8Array([1, 2, 3, 4]);
    },
  };

  const summary = await runSiteScan(await getSiteByDomain(db, 'partial-sample.example'), {
    db,
    media,
    engine: partialEngine,
    scanGroupIdFactory: () => 'grp-part-sample',
  });
  assert.equal(summary.status, 'active');
  assert.equal(summary.hasSamplePage, false);
  assert.equal(
    media.store.has('scans/partial-sample.example/grp-part-sample/sample-desktop.webp'),
    false,
  );
  const sampleDesktop = db.sqlite
    .prepare(
      `SELECT outcome, total_score, scoring_version, screenshot_key FROM scans WHERE site_id = ? AND page_kind = 'sample' AND viewport = 'desktop'`,
    )
    .get(site.id);
  assert.equal(sampleDesktop.total_score, null);
  assert.equal(sampleDesktop.scoring_version, null);
  assert.equal(sampleDesktop.screenshot_key, null);

  // 3. runCronTick does not throw when setMeta('last_cron_at', ...) fails
  const dueSite = await upsertSite(db, {
    domain: 'meta-fail.example',
    display_name: 'Meta Fail',
    category: 'tech',
    country: 'US',
    homepage_url: 'https://meta-fail.example/',
    next_scan_at: '2026-12-01T00:00:00.000Z',
  });
  await enqueueScanJob(db, dueSite.id, 'admin');
  const flakyDb = {
    prepare(query) {
      if (query.includes('INSERT INTO meta')) {
        return {
          bind() {
            return {
              async run() {
                throw new Error('transient meta write error');
              },
            };
          },
        };
      }
      return db.prepare(query);
    },
    batch: db.batch.bind(db),
  };
  const tickRes = await runCronTick(
    { DB: flakyDb, MEDIA: media, BROWSER: { fetch } },
    {
      now: new Date('2026-12-22T12:00:00.000Z'),
      engineFactory: () => ({
        async probeHttp(url) { return makeHttpProbe(url); },
        async scanPage(url, vp) { return makeOkPageProbe(url, vp); },
        async renderOgPng() { return new Uint8Array([1, 2, 3, 4]); },
      }),
    },
  );
  assert.ok(tickRes.processed >= 1);
});



