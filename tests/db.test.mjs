import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import {
  OptedOutDomainError,
  listLeaderboard,
  listUnmeasuredSites,
  getSiteByDomain,
  getLatestScansForSite,
  getLatestValidScansForSite,
  getLastValidSampleScans,
  getScoreHistory,
  searchSites,
  upsertSite,
  saveScanGroup,
  markSiteRemoved,
  isOptedOut,
  enqueueScanJob,
  claimNextQueuedJobs,
  finishScanJob,
  listDueSitesForCron,
  createSuggestion,
  createAppeal,
  listSuggestions,
  listAppeals,
  updateSuggestionState,
  resolveAppeal,
  getAdminStats,
} from '../src/lib/db.ts';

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

test('upsertSite normalizes domain and country while preserving subdomains', async () => {
  const db = createMockD1();

  const hn = await upsertSite(db, {
    domain: 'WWW.News.YCombinator.COM.',
    display_name: 'Hacker News',
    category: 'tech',
    country: 'us',
    homepage_url: 'https://news.ycombinator.com/',
  });
  assert.equal(hn.domain, 'news.ycombinator.com');
  assert.equal(hn.country, 'US');
  assert.equal(hn.status, 'pending');

  const fallbackCountry = await upsertSite(db, {
    domain: 'example.com',
    display_name: 'Example',
    category: 'other',
    country: 'global',
    homepage_url: 'https://example.com/',
  });
  assert.equal(fallbackCountry.country, 'GL');

  const fetched = await getSiteByDomain(db, 'www.news.ycombinator.com');
  assert.equal(fetched?.id, hn.id);
});

test('saveScanGroup updates site, keeps idempotent score_history, and respects keepScore', async () => {
  const db = createMockD1();
  const site = await upsertSite(db, {
    domain: 'memurlar.net',
    display_name: 'Memurlar.net',
    category: 'news',
    country: 'TR',
    homepage_url: 'https://www.memurlar.net/',
  });

  await saveScanGroup(db, {
    siteId: site.id,
    scanGroupId: 'grp-1',
    scannedAt: '2026-12-01T10:00:00.000Z',
    nextScanAt: '2026-12-08T10:00:00.000Z',
    scanRegion: 'IST / TR',
    ogImageKey: 'og/memurlar.net-1.png',
    scoringVersion: '1.0.0',
    status: 'active',
    consecutiveFailures: 0,
    sampleConsecutiveFailures: 0,
    keepScore: false,
    overallScore: 42.5,
    grade: 'D',
    scoreDelta: null,
    hasSamplePage: false,
    hasPaywall: false,
    scoreAds: 25,
    scoreSecurity: 60,
    scorePerf: 45,
    scoreLayout: 55,
    scans: [
      {
        page_kind: 'home',
        viewport: 'desktop',
        target_url: 'https://www.memurlar.net/',
        final_url: 'https://www.memurlar.net/',
        http_status: 200,
        outcome: 'ok',
        scoring_version: '1.0.0',
        scan_region: 'IST / TR',
        total_score: 40,
        score_ads: 20,
        score_security: 60,
        score_perf: 45,
        score_layout: 50,
        metrics_json: '{}',
        annotations_json: '[]',
        screenshot_key: 'scans/memurlar.net/grp-1-home-desktop.webp',
        scanned_at: '2026-12-01T10:00:00.000Z',
      },
      {
        page_kind: 'home',
        viewport: 'mobile',
        target_url: 'https://www.memurlar.net/',
        final_url: 'https://www.memurlar.net/',
        http_status: 200,
        outcome: 'ok',
        scoring_version: '1.0.0',
        scan_region: 'IST / TR',
        total_score: 45,
        score_ads: 30,
        score_security: 60,
        score_perf: 45,
        score_layout: 60,
        metrics_json: '{}',
        annotations_json: '[]',
        screenshot_key: 'scans/memurlar.net/grp-1-home-mobile.webp',
        scanned_at: '2026-12-01T10:00:00.000Z',
      },
    ],
  });

  // Duplicate retry of grp-1 must not duplicate score_history rows.
  await saveScanGroup(db, {
    siteId: site.id,
    scanGroupId: 'grp-1',
    scannedAt: '2026-12-01T10:00:00.000Z',
    nextScanAt: '2026-12-08T10:00:00.000Z',
    scanRegion: 'IST / TR',
    ogImageKey: 'og/memurlar.net-1.png',
    scoringVersion: '1.0.0',
    status: 'active',
    consecutiveFailures: 0,
    sampleConsecutiveFailures: 0,
    keepScore: false,
    overallScore: 42.5,
    grade: 'D',
    scoreDelta: null,
    hasSamplePage: false,
    hasPaywall: false,
    scoreAds: 25,
    scoreSecurity: 60,
    scorePerf: 45,
    scoreLayout: 55,
    scans: [],
  });

  // Transient failure keeps score and og key intact.
  await saveScanGroup(db, {
    siteId: site.id,
    scanGroupId: 'grp-2',
    scannedAt: '2026-12-08T10:00:00.000Z',
    nextScanAt: '2026-12-15T10:00:00.000Z',
    status: 'stale',
    consecutiveFailures: 1,
    sampleConsecutiveFailures: 0,
    keepScore: true,
    scans: [
      {
        page_kind: 'home',
        viewport: 'desktop',
        target_url: 'https://www.memurlar.net/',
        http_status: 403,
        outcome: 'blocked_waf',
        error_reason: 'cf-challenge',
        screenshot_key: null,
        scanned_at: '2026-12-08T10:00:00.000Z',
      },
    ],
  });

  const updated = await getSiteByDomain(db, 'memurlar.net');
  assert.equal(updated?.status, 'stale');
  assert.equal(updated?.consecutive_failures, 1);
  assert.equal(updated?.overall_score, 42.5);
  assert.equal(updated?.grade, 'D');
  assert.equal(updated?.og_image_key, 'og/memurlar.net-1.png');

  const history = await getScoreHistory(db, site.id);
  assert.equal(history.length, 1);
  assert.equal(history[0].scan_group_id, 'grp-1');

  const latest = await getLatestScansForSite(db, site.id);
  assert.equal(latest.length, 2);
  assert.equal(latest[0].viewport, 'desktop');
  assert.equal(latest[0].scan_group_id, 'grp-2');
  assert.equal(latest[1].viewport, 'mobile');
  assert.equal(latest[1].scan_group_id, 'grp-1');
  assert.equal('rn' in latest[0], false);

  const latestValid = await getLatestValidScansForSite(db, site.id);
  assert.equal(latestValid.length, 2);
  assert.equal(latestValid[0].viewport, 'desktop');
  assert.equal(latestValid[0].scan_group_id, 'grp-1');
  assert.equal(latestValid[0].outcome, 'ok');
  assert.equal(latestValid[0].screenshot_key, 'scans/memurlar.net/grp-1-home-desktop.webp');
  assert.equal(latestValid[1].viewport, 'mobile');
  assert.equal(latestValid[1].scan_group_id, 'grp-1');
  assert.equal('rn' in latestValid[0], false);
});

test('listLeaderboard, listUnmeasuredSites, and searchSites enforce visibility and escaping', async () => {
  const db = createMockD1();

  const make = async (domain, name, category, country, status, score, opts = {}) => {
    const row = await upsertSite(db, {
      domain,
      display_name: name,
      category,
      country,
      homepage_url: `https://${domain}/`,
      is_published: opts.is_published ?? true,
      is_featured_top100: opts.is_featured_top100 ?? true,
    });
    if (status !== 'pending') {
      await saveScanGroup(db, {
        siteId: row.id,
        scanGroupId: `grp-${domain}`,
        scannedAt: '2026-12-20T00:00:00.000Z',
        nextScanAt: '2026-12-27T00:00:00.000Z',
        scoringVersion: score !== null ? '1.0.0' : null,
        status,
        consecutiveFailures: 0,
        sampleConsecutiveFailures: 0,
        keepScore: false,
        overallScore: score,
        grade: score !== null ? (score >= 95 ? 'A+' : score >= 85 ? 'A' : 'D') : null,
        scoreAds: score,
        scoreSecurity: score,
        scorePerf: score,
        scoreLayout: score,
        scans: [],
      });
    }
    return row;
  };

  await make('gov.uk', 'GOV.UK', 'gov', 'GB', 'active', 96);
  await make('stale.example', 'Stale News', 'news', 'TR', 'stale', 86);
  await make('heavy.tr', 'Heavy Portal', 'news', 'TR', 'active', 40);
  await make('hidden-unfeatured.com', 'Calibration Hold', 'tech', 'US', 'active', 99, {
    is_featured_top100: false,
  });
  await make('unpublished.com', 'Unpublished', 'tech', 'US', 'active', 99, {
    is_published: false,
  });
  await make('waf.example', 'WAF Blocked', 'news', 'TR', 'blocked_waf', null);
  await make('paywall.example', 'Paywall Times', 'news', 'US', 'paywall', null);
  await make('pending.example', 'Pending Site', 'other', 'GL', 'pending', null);
  await make('literal_100%.test', 'Percent 100%_Name', 'tech', 'GL', 'pending', null);
  const removed = await make('gone.example', 'Gone Site', 'news', 'TR', 'active', 50);
  await markSiteRemoved(db, removed.domain, 'owner_request');

  const top = await listLeaderboard(db);
  assert.deepEqual(
    top.map((s) => s.domain),
    ['gov.uk', 'stale.example', 'heavy.tr'],
  );

  const asc = await listLeaderboard(db, { order: 'asc', limit: 2 });
  assert.deepEqual(
    asc.map((s) => s.domain),
    ['heavy.tr', 'stale.example'],
  );

  const trNews = await listLeaderboard(db, { category: 'news', country: 'tr' });
  assert.deepEqual(
    trNews.map((s) => s.domain),
    ['stale.example', 'heavy.tr'],
  );

  const unmeasured = await listUnmeasuredSites(db);
  assert.deepEqual(
    unmeasured.map((s) => s.domain),
    ['literal_100%.test', 'paywall.example', 'pending.example', 'waf.example'],
  );

  const searchWaf = await searchSites(db, 'waf');
  assert.deepEqual(searchWaf.map((s) => s.domain), ['waf.example']);

  const searchPending = await searchSites(db, 'pending');
  assert.deepEqual(searchPending.map((s) => s.domain), ['pending.example']);

  const searchRemoved = await searchSites(db, 'gone');
  assert.equal(searchRemoved.length, 0);

  const searchWildcard = await searchSites(db, '100%');
  assert.deepEqual(searchWildcard.map((s) => s.domain), ['literal_100%.test']);
});

test('searchSites prevents empty-canonical wildcard leaks and escapes %, _, and \\ literally', async () => {
  const db = createMockD1();
  await upsertSite(db, {
    domain: 'alpha.example',
    display_name: 'Alpha Site',
    category: 'tech',
    country: 'GL',
    homepage_url: 'https://alpha.example/',
  });
  await upsertSite(db, {
    domain: 'a_b.example',
    display_name: 'A_B Literal',
    category: 'tech',
    country: 'GL',
    homepage_url: 'https://a_b.example/',
  });
  await upsertSite(db, {
    domain: 'axb.example',
    display_name: 'AXB Decoy',
    category: 'tech',
    country: 'GL',
    homepage_url: 'https://axb.example/',
  });
  await upsertSite(db, {
    domain: 'slash.example',
    display_name: 'Back\\Slash',
    category: 'tech',
    country: 'GL',
    homepage_url: 'https://slash.example/',
  });

  assert.deepEqual(await searchSites(db, 'www.'), []);
  assert.deepEqual(await searchSites(db, '.'), []);
  assert.deepEqual(await searchSites(db, '...'), []);
  assert.deepEqual(await searchSites(db, 'WWW.www.'), []);

  const underscore = await searchSites(db, 'a_b');
  assert.deepEqual(underscore.map((s) => s.domain), ['a_b.example']);

  const backslash = await searchSites(db, '\\');
  assert.deepEqual(backslash.map((s) => s.domain), ['slash.example']);
});

test('markSiteRemoved opts out domain, clears keys/scores/metrics/history, cancels jobs, and blocks re-adds', async () => {
  const db = createMockD1();
  const site = await upsertSite(db, {
    domain: 'remove-me.com',
    display_name: 'Remove Me',
    category: 'news',
    country: 'TR',
    homepage_url: 'https://remove-me.com/',
  });

  await saveScanGroup(db, {
    siteId: site.id,
    scanGroupId: 'grp-rm',
    scannedAt: '2026-12-20T00:00:00.000Z',
    nextScanAt: '2026-12-27T00:00:00.000Z',
    scoringVersion: '1.0.0',
    ogImageKey: 'og/remove-me.com-abc.png',
    status: 'active',
    consecutiveFailures: 0,
    sampleConsecutiveFailures: 0,
    keepScore: false,
    overallScore: 55,
    grade: 'C',
    scoreAds: 50,
    scoreSecurity: 60,
    scorePerf: 55,
    scoreLayout: 55,
    scans: [
      {
        page_kind: 'home',
        viewport: 'desktop',
        target_url: 'https://remove-me.com/',
        http_status: 200,
        outcome: 'ok',
        total_score: 54,
        score_ads: 48,
        score_security: 60,
        score_perf: 55,
        score_layout: 55,
        metrics_json: '{"adCoverageRatio":0.2}',
        annotations_json: '[{"x":1,"y":2,"w":3,"h":4,"kind":"ad","label_key":"ad"}]',
        screenshot_key: 'scans/remove-me.com/desktop.webp',
        scanned_at: '2026-12-20T00:00:00.000Z',
      },
      {
        page_kind: 'home',
        viewport: 'mobile',
        target_url: 'https://remove-me.com/',
        http_status: 200,
        outcome: 'ok',
        total_score: 56,
        score_ads: 52,
        score_security: 60,
        score_perf: 55,
        score_layout: 55,
        metrics_json: '{"adCoverageRatio":0.15}',
        annotations_json: '[{"x":2,"y":3,"w":4,"h":5,"kind":"sticky","label_key":"sticky"}]',
        screenshot_key: 'scans/remove-me.com/mobile.webp',
        scanned_at: '2026-12-20T00:00:00.000Z',
      },
    ],
  });

  assert.equal((await getScoreHistory(db, site.id)).length, 1);

  const appeal = await createAppeal(db, {
    domain: 'www.remove-me.com',
    kind: 'removal',
    contact_email: 'owner@remove-me.com',
    message: 'Please remove our domain.',
    ip_hash: 'hash-1',
  });
  await enqueueScanJob(db, site.id, 'cron');
  const pendingBeforeRemoval = await createSuggestion(db, {
    url: 'https://remove-me.com/news',
    domain: 'remove-me.com',
    ip_hash: 'hash-2',
    state: 'pending',
  });
  assert.equal(pendingBeforeRemoval.state, 'pending');

  const result = await markSiteRemoved(db, 'WWW.Remove-Me.COM', 'owner_request', appeal.id);
  assert.equal(result.domain, 'remove-me.com');
  assert.equal(result.siteId, site.id);
  assert.deepEqual(
    result.r2KeysToDelete.sort(),
    [
      'og/remove-me.com-abc.png',
      'scans/remove-me.com/desktop.webp',
      'scans/remove-me.com/mobile.webp',
    ].sort(),
  );

  const suggestionsAfterRemoval = await listSuggestions(db, 'opted_out');
  assert.equal(suggestionsAfterRemoval.length, 1);
  assert.equal(suggestionsAfterRemoval[0].id, pendingBeforeRemoval.id);

  assert.equal(await isOptedOut(db, 'www.remove-me.com'), true);
  assert.equal(await isOptedOut(db, 'safe.example'), false);

  const preventive = await markSiteRemoved(db, 'never-added.example', 'legal');
  assert.deepEqual(preventive, {
    domain: 'never-added.example',
    siteId: null,
    r2KeysToDelete: [],
  });
  assert.equal(await isOptedOut(db, 'never-added.example'), true);

  const after = await getSiteByDomain(db, 'remove-me.com');
  assert.equal(after?.status, 'removed');
  assert.equal(after?.is_published, 0);
  assert.equal(after?.overall_score, null);
  assert.equal(after?.grade, null);
  assert.equal(after?.og_image_key, null);

  const scansAfter = await getLatestScansForSite(db, site.id);
  assert.equal(scansAfter.length, 2);
  for (const scan of scansAfter) {
    assert.equal(scan.screenshot_key, null);
    assert.equal(scan.total_score, null);
    assert.equal(scan.score_ads, null);
    assert.equal(scan.score_security, null);
    assert.equal(scan.score_perf, null);
    assert.equal(scan.score_layout, null);
    assert.equal(scan.metrics_json, '{}');
    assert.equal(scan.annotations_json, '[]');
  }

  assert.deepEqual(await getScoreHistory(db, site.id), []);

  await assert.rejects(
    () =>
      upsertSite(db, {
        domain: 'remove-me.com',
        display_name: 'Re-add',
        category: 'news',
        country: 'TR',
        homepage_url: 'https://remove-me.com/',
      }),
    OptedOutDomainError,
  );
  await assert.rejects(() => enqueueScanJob(db, site.id, 'admin'), OptedOutDomainError);

  const optedOutSuggestion = await createSuggestion(db, {
    url: 'https://remove-me.com/',
    domain: 'www.remove-me.com',
    ip_hash: 'hash-3',
  });
  assert.equal(optedOutSuggestion.state, 'opted_out');
});

test('saveScanGroup guards INSERT INTO scans against concurrent markSiteRemoved', async () => {
  const baseDb = createMockD1();
  const site = await upsertSite(baseDb, {
    domain: 'race.example',
    display_name: 'Race Site',
    category: 'news',
    country: 'TR',
    homepage_url: 'https://race.example/',
  });

  const racingDb = {
    prepare: baseDb.prepare.bind(baseDb),
    async batch(statements) {
      await markSiteRemoved(baseDb, 'race.example', 'owner_request');
      return baseDb.batch(statements);
    },
  };

  const afterRace = await saveScanGroup(racingDb, {
    siteId: site.id,
    scanGroupId: 'grp-race',
    scannedAt: '2026-12-22T10:00:00.000Z',
    nextScanAt: '2026-12-29T10:00:00.000Z',
    scoringVersion: '1.0.0',
    ogImageKey: 'og/race.example-1.png',
    status: 'active',
    consecutiveFailures: 0,
    sampleConsecutiveFailures: 0,
    keepScore: false,
    overallScore: 60,
    grade: 'C',
    scoreAds: 60,
    scoreSecurity: 60,
    scorePerf: 60,
    scoreLayout: 60,
    scans: [
      {
        page_kind: 'home',
        viewport: 'desktop',
        target_url: 'https://race.example/',
        http_status: 200,
        outcome: 'ok',
        total_score: 60,
        screenshot_key: 'scans/race.example/desktop.webp',
        scanned_at: '2026-12-22T10:00:00.000Z',
      },
    ],
  });

  assert.equal(afterRace.status, 'removed');
  assert.equal(afterRace.overall_score, null);
  assert.equal(afterRace.og_image_key, null);
  assert.deepEqual(await getLatestScansForSite(baseDb, site.id), []);
  assert.deepEqual(await getScoreHistory(baseDb, site.id), []);
});

test('scan jobs, cron scheduling, suggestions, appeals, and getAdminStats work end-to-end', async () => {
  const db = createMockD1();

  const emptyStats = await getAdminStats(db);
  assert.equal(emptyStats.totalSites, 0);
  assert.equal(emptyStats.wafBlockRate, 0);

  const s1 = await upsertSite(db, {
    domain: 'due-null.example',
    display_name: 'Due Null',
    category: 'tech',
    country: 'GL',
    homepage_url: 'https://due-null.example/',
  });
  const s2 = await upsertSite(db, {
    domain: 'due-past.example',
    display_name: 'Due Past',
    category: 'news',
    country: 'TR',
    homepage_url: 'https://due-past.example/',
    next_scan_at: '2026-12-01T00:00:00.000Z',
  });
  const s3 = await upsertSite(db, {
    domain: 'not-due.example',
    display_name: 'Not Due',
    category: 'news',
    country: 'TR',
    homepage_url: 'https://not-due.example/',
    next_scan_at: '2026-12-30T00:00:00.000Z',
  });
  const s4 = await upsertSite(db, {
    domain: 'waf-hit.example',
    display_name: 'WAF Hit',
    category: 'news',
    country: 'TR',
    homepage_url: 'https://waf-hit.example/',
  });

  await saveScanGroup(db, {
    siteId: s2.id,
    scanGroupId: 'grp-s2',
    scannedAt: '2026-11-24T00:00:00.000Z',
    nextScanAt: '2026-12-01T00:00:00.000Z',
    scoringVersion: '1.0.0',
    status: 'active',
    consecutiveFailures: 0,
    sampleConsecutiveFailures: 1,
    keepScore: false,
    overallScore: 80,
    grade: 'B',
    scoreAds: 80,
    scoreSecurity: 80,
    scorePerf: 80,
    scoreLayout: 80,
    scans: [],
  });
  await saveScanGroup(db, {
    siteId: s3.id,
    scanGroupId: 'grp-s3',
    scannedAt: '2026-12-22T00:00:00.000Z',
    nextScanAt: '2026-12-30T00:00:00.000Z',
    scoringVersion: '1.0.0',
    status: 'active',
    consecutiveFailures: 0,
    sampleConsecutiveFailures: 2,
    keepScore: false,
    overallScore: 90,
    grade: 'A',
    scoreAds: 90,
    scoreSecurity: 90,
    scorePerf: 90,
    scoreLayout: 90,
    scans: [],
  });
  await saveScanGroup(db, {
    siteId: s4.id,
    scanGroupId: 'grp-s4',
    scannedAt: '2026-12-22T00:00:00.000Z',
    nextScanAt: '2026-12-30T00:00:00.000Z',
    status: 'blocked_waf',
    consecutiveFailures: 3,
    sampleConsecutiveFailures: 0,
    keepScore: false,
    overallScore: null,
    grade: null,
    scans: [],
  });

  const due = await listDueSitesForCron(db, 5, '2026-12-22T12:00:00.000Z');
  assert.deepEqual(
    due.map((s) => s.domain),
    ['due-null.example', 'due-past.example'],
  );

  const jobA = await enqueueScanJob(db, s1.id, 'cron');
  const jobADup = await enqueueScanJob(db, s1.id, 'admin');
  assert.equal(jobA.id, jobADup.id);

  // s1 now has a queued job so listDueSitesForCron skips it.
  const dueAfterEnqueue = await listDueSitesForCron(db, 5, '2026-12-22T12:00:00.000Z');
  assert.deepEqual(
    dueAfterEnqueue.map((s) => s.domain),
    ['due-past.example'],
  );

  const claimed = await claimNextQueuedJobs(db, 2);
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0].state, 'running');
  assert.equal(claimed[0].attempts, 1);

  const finished = await finishScanJob(db, claimed[0].id, 'done');
  assert.equal(finished?.state, 'done');
  assert.ok(finished?.finished_at);

  const dupSuggestion = await createSuggestion(db, {
    url: 'https://due-past.example/',
    domain: 'www.due-past.example',
    ip_hash: 'h1',
  });
  assert.equal(dupSuggestion.state, 'duplicate');

  const pendingSuggestion = await createSuggestion(db, {
    url: 'https://new-candidate.example/',
    domain: 'new-candidate.example',
    category_hint: 'tech',
    note: 'Clean site',
    ip_hash: 'h2',
  });
  assert.equal(pendingSuggestion.state, 'pending');
  const listedSuggestions = await listSuggestions(db);
  assert.equal(listedSuggestions.length, 2);
  const approved = await updateSuggestionState(db, pendingSuggestion.id, 'approved');
  assert.equal(approved?.state, 'approved');

  const appeal = await createAppeal(db, {
    domain: 'due-past.example',
    kind: 'rescan',
    contact_email: 'editor@due-past.example',
    message: 'We removed the side gutters.',
    ip_hash: 'h3',
  });
  const openAppeals = await listAppeals(db, 'open');
  assert.equal(openAppeals.length, 1);

  const resolved = await resolveAppeal(db, appeal.id, 'resolved', 'Re-scanned', true);
  assert.equal(resolved?.state, 'resolved');
  assert.equal(resolved?.admin_note, 'Re-scanned');
  assert.equal(resolved?.contact_email, null);
  assert.ok(resolved?.resolved_at);

  const statsGrace = await getAdminStats(db);
  assert.equal(statsGrace.sampleFailureAlerts, 0);

  await saveScanGroup(db, {
    siteId: s2.id,
    scanGroupId: 'grp-s2-alert',
    scannedAt: '2026-12-01T00:00:00.000Z',
    nextScanAt: '2026-12-08T00:00:00.000Z',
    scoringVersion: '1.0.0',
    status: 'active',
    consecutiveFailures: 0,
    sampleConsecutiveFailures: 3,
    keepScore: true,
    scans: [],
  });

  const stats = await getAdminStats(db);
  assert.equal(stats.totalSites, 4);
  assert.equal(stats.statusCounts.active, 2);
  assert.equal(stats.statusCounts.blocked_waf, 1);
  assert.equal(stats.statusCounts.pending, 1);
  assert.equal(stats.measuredOrWafCount, 3);
  assert.equal(stats.wafBlockRate, 0.3333);
  assert.equal(stats.sampleFailureAlerts, 1);
  assert.equal(stats.pendingSuggestions, 0);
  assert.equal(stats.openAppeals, 0);
  assert.equal(stats.queuedJobs, 0);
  assert.equal(stats.runningJobs, 0);
  assert.equal(stats.optOutCount, 0);
});

test('regression: getLatestValidScansForSite requires complete (desktop+mobile) pair sharing one scan_group_id', async () => {
  const db = createMockD1();
  const site = await upsertSite(db, {
    domain: 'paired.example',
    display_name: 'Paired Example',
    category: 'news',
    country: 'TR',
    homepage_url: 'https://paired.example/',
    sample_url: 'https://paired.example/a',
  });

  await saveScanGroup(db, {
    siteId: site.id,
    scanGroupId: 'grp-complete',
    scannedAt: '2026-12-01T10:00:00.000Z',
    nextScanAt: '2026-12-08T10:00:00.000Z',
    scoringVersion: '1.0.0',
    status: 'active',
    consecutiveFailures: 0,
    sampleConsecutiveFailures: 0,
    keepScore: false,
    overallScore: 80,
    grade: 'B',
    scoreAds: 80,
    scoreSecurity: 80,
    scorePerf: 80,
    scoreLayout: 80,
    scans: [
      {
        page_kind: 'home',
        viewport: 'desktop',
        target_url: 'https://paired.example/',
        outcome: 'ok',
        scoring_version: '1.0.0',
        total_score: 78,
        screenshot_key: 'scans/paired.example/grp-complete/home-desktop.webp',
        scanned_at: '2026-12-01T10:00:00.000Z',
      },
      {
        page_kind: 'home',
        viewport: 'mobile',
        target_url: 'https://paired.example/',
        outcome: 'ok',
        scoring_version: '1.0.0',
        total_score: 82,
        screenshot_key: 'scans/paired.example/grp-complete/home-mobile.webp',
        scanned_at: '2026-12-01T10:00:00.000Z',
      },
      {
        page_kind: 'sample',
        viewport: 'desktop',
        target_url: 'https://paired.example/a',
        outcome: 'ok',
        scoring_version: '1.0.0',
        total_score: 70,
        screenshot_key: 'scans/paired.example/grp-complete/sample-desktop.webp',
        scanned_at: '2026-12-01T10:00:00.000Z',
      },
      {
        page_kind: 'sample',
        viewport: 'mobile',
        target_url: 'https://paired.example/a',
        outcome: 'ok',
        scoring_version: '1.0.0',
        total_score: 74,
        screenshot_key: 'scans/paired.example/grp-complete/sample-mobile.webp',
        scanned_at: '2026-12-01T10:00:00.000Z',
      },
    ],
  });

  // Newer partial group: desktop ok, mobile error -> must NOT mix desktop from grp-partial with mobile from grp-complete.
  await saveScanGroup(db, {
    siteId: site.id,
    scanGroupId: 'grp-partial',
    scannedAt: '2026-12-08T10:00:00.000Z',
    nextScanAt: '2026-12-15T10:00:00.000Z',
    status: 'stale',
    consecutiveFailures: 1,
    sampleConsecutiveFailures: 0,
    keepScore: true,
    scans: [
      {
        page_kind: 'home',
        viewport: 'desktop',
        target_url: 'https://paired.example/',
        outcome: 'ok',
        scoring_version: '1.0.0',
        total_score: 99,
        screenshot_key: 'scans/paired.example/grp-partial/home-desktop.webp',
        scanned_at: '2026-12-08T10:00:00.000Z',
      },
      {
        page_kind: 'home',
        viewport: 'mobile',
        target_url: 'https://paired.example/',
        outcome: 'error',
        error_reason: 'timeout',
        screenshot_key: null,
        scanned_at: '2026-12-08T10:00:00.000Z',
      },
    ],
  });

  const valid = await getLatestValidScansForSite(db, site.id);
  const homeRows = valid.filter((r) => r.page_kind === 'home');
  assert.equal(homeRows.length, 2);
  assert.deepEqual(
    homeRows.map((r) => r.scan_group_id),
    ['grp-complete', 'grp-complete'],
  );

  // Item 6: getLastValidSampleScans filters by target_url so editing sample_url never holds old article score.
  const sameUrl = await getLastValidSampleScans(db, site.id, '1.0.0', 'https://paired.example/a');
  assert.equal(sameUrl.length, 2);
  const differentUrl = await getLastValidSampleScans(db, site.id, '1.0.0', 'https://paired.example/b');
  assert.equal(differentUrl.length, 0);
});

