import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

mock.module('@astrojs/cloudflare/handler', {
  namedExports: {
    handle: () => new Response('Not Found', { status: 404, headers: { 'Cache-Control': 'no-store' } }),
  },
});

import {
  cleanupExpiredPrivatePaidScans,
  extractRequestCode,
  handleBmcWebhook,
  handleCreateScanRequest,
  handleGetScanRequestStatus,
  handleRedeemScanCredit,
  isCodeAuthorizedForPrivateSite,
  parseBmcWebhook,
  processNextPaidScan,
  verifyBmcSignature,
} from '../src/worker/bmc.ts';
import { getSiteByDomain, saveScanGroup, upsertSite } from '../src/lib/db.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIG_1 = readFileSync(join(__dirname, '../migrations/0001_init.sql'), 'utf8');
const MIG_2 = readFileSync(join(__dirname, '../migrations/0002_bmc_credits.sql'), 'utf8');

function createMockDb() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  sqlite.exec(MIG_1);
  sqlite.exec(MIG_2);

  function wrap(sql, bound = []) {
    return {
      sql,
      bound: bound.map((v) => (v === undefined ? null : v)),
      bind(...params) {
        return wrap(sql, params);
      },
      async first() {
        return sqlite.prepare(sql).get(...this.bound) ?? null;
      },
      async all() {
        return { results: sqlite.prepare(sql).all(...this.bound) };
      },
      async run() {
        const res = sqlite.prepare(sql).run(...this.bound);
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

function createMockR2() {
  const store = new Map();
  return {
    store,
    deleted: [],
    async put(key, bytes) {
      store.set(key, bytes);
    },
    async get(key) {
      const val = store.get(key);
      return val ? { arrayBuffer: async () => val.buffer } : null;
    },
    async delete(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) {
        this.deleted.push(k);
        store.delete(k);
      }
    },
  };
}

async function signHmacHex(rawBody, secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(rawBody));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function okTurnstileFetch() {
  return async () =>
    new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
}

function makeFakeEngine(outcome = 'ok') {
  const png = new Uint8Array([137, 80, 78, 71]);
  const cleanHeaders = {
    hsts: true,
    csp: true,
    xContentTypeOptions: true,
    xFrameOptions: true,
    referrerPolicy: true,
    permissionsPolicy: true,
  };
  const makeProbe = (targetUrl, viewport) => ({
    viewport,
    targetUrl,
    finalUrl: targetUrl,
    httpStatus: outcome === 'ok' ? 200 : 403,
    outcome,
    errorReason: outcome === 'ok' ? null : 'cloudflare_waf',
    wafReason: outcome === 'blocked_waf' ? 'cloudflare_waf' : null,
    scanRegion: 'AMS',
    metrics:
      outcome === 'ok'
        ? {
            viewport,
            adCoverageRatio: 0,
            hasInterstitial: false,
            hasSideGutters: false,
            adIframeCount: 0,
            adScriptCount: 0,
            cookieBanner: {
              present: false,
              hasRejectButton: true,
              isBlockingOrOversized: false,
              coverageRatio: 0,
            },
            autoplayVideoCount: 0,
            stickyChromeHeightRatio: 0,
            hasPaywall: false,
            isHttps: true,
            redirectsHttpToHttps: true,
            mixedContentCount: 0,
            headers: cleanHeaders,
            trackerDomainCount: 0,
            preConsentCookieCount: 0,
            lcpMs: 800,
            cls: 0.01,
            ttfbMs: 120,
            transferBytes: 120_000,
            requestCount: 8,
            domNodeCount: 150,
            hasHorizontalOverflow: false,
            hasViewportMeta: true,
            hasHtmlLang: true,
            totalImageCount: 2,
            imagesMissingAltCount: 0,
            baseFontSizePx: 16,
            bodyContrastRatio: 7.2,
            smallTapTargetCount: 0,
            contentToAdRatio: null,
          }
        : null,
    annotations: [],
    screenshotBytes: outcome === 'ok' ? png : null,
    screenshotContentType: outcome === 'ok' ? 'image/png' : null,
    durationMs: 250,
  });

  return {
    async probeHttp(targetUrl) {
      return {
        requestedUrl: targetUrl,
        finalUrl: targetUrl,
        httpStatus: outcome === 'ok' ? 200 : 403,
        isHttps: true,
        redirectsHttpToHttps: true,
        headers: cleanHeaders,
        redirectChain: [targetUrl],
        robotsBlocked: outcome === 'blocked_robots',
        wafReason: outcome === 'blocked_waf' ? 'cloudflare_waf' : null,
        cfRayColo: 'AMS',
        errorReason: outcome === 'ok' ? null : 'cloudflare_waf',
      };
    },
    async scanPage(targetUrl, viewport) {
      return makeProbe(targetUrl, viewport);
    },
    async renderOgPng() {
      return png;
    },
    async close() {},
  };
}

test('verifyBmcSignature validates HMAC-SHA256 hex digest and rejects tampering or bad format', async () => {
  const body = '{"event_id":1,"type":"donation.created"}';
  const secret = 'test-signing-secret-123';
  const sig = await signHmacHex(body, secret);

  assert.equal(await verifyBmcSignature(body, secret, sig), true);
  assert.equal(await verifyBmcSignature(body, secret, sig.toUpperCase()), true);
  assert.equal(await verifyBmcSignature(body + ' ', secret, sig), false);
  assert.equal(await verifyBmcSignature(body, 'wrong-secret', sig), false);
  assert.equal(await verifyBmcSignature(body, secret, null), false);
  assert.equal(await verifyBmcSignature(body, secret, 'not-hex'), false);
  assert.equal(await verifyBmcSignature(body, '', sig), false);
});

test('parseBmcWebhook parses OpenAPI 3.1.0 donation.created and drops supporter PII', () => {
  const raw = JSON.stringify({
    event_id: 1234,
    type: 'donation.created',
    live_mode: true,
    created: 1719825600,
    attempt: 1,
    data: {
      id: 98765,
      coffee_count: 3,
      amount: 15,
      currency: 'usd',
      supporter_name: 'Secret Name',
      supporter_email: 'secret@example.com',
      support_note: 'please scan OZ-8k3m7p thanks!',
    },
  });
  const parsed = parseBmcWebhook(raw);
  assert.ok(parsed);
  assert.equal(parsed.eventId, '1234');
  assert.equal(parsed.paymentId, '98765');
  assert.equal(parsed.coffeeCount, 3);
  assert.equal(parsed.currency, 'USD');
  assert.equal(extractRequestCode(parsed.supportNote), 'OZ-8K3M7P');
  assert.equal('supporter_email' in parsed, false);
  assert.equal('supporter_name' in parsed, false);
});

test('full v1.1 BMC flow: create -> webhook idempotency -> multi-credit scan -> WAF no-credit -> redeem -> refund -> TTL cleanup', async () => {
  const db = createMockDb();
  const media = createMockR2();
  const secret = 'bmc-test-secret';
  const baseNow = new Date('2026-12-22T14:00:00.000Z');
  const env = {
    DB: db,
    MEDIA: media,
    BROWSER: {},
    TURNSTILE_SECRET_KEY: 'ts-secret',
    BMC_WEBHOOK_SECRET: secret,
    IP_HASH_SALT: 'salt-1',
    SITE_URL: 'https://score.ozanozdil.com',
  };
  const deps = {
    fetchImpl: okTurnstileFetch(),
    now: () => baseNow,
    engineFactory: () => makeFakeEngine('ok'),
  };

  // Fail closed when BMC_WEBHOOK_SECRET is missing.
  const unconf = await handleBmcWebhook(
    new Request('https://score.ozanozdil.com/api/webhooks/bmc', { method: 'POST', body: '{}' }),
    { ...env, BMC_WEBHOOK_SECRET: '' },
  );
  assert.equal(unconf.status, 503);

  // Cooldown check on an already-published site scanned 1 hour ago.
  const existing = await upsertSite(db, {
    domain: 'ozanozdil.com',
    display_name: 'Ozan Özdil',
    category: 'tech',
    country: 'TR',
    homepage_url: 'https://ozanozdil.com/',
    is_published: true,
    is_featured_top100: true,
  });
  await saveScanGroup(db, {
    siteId: existing.id,
    scanGroupId: 'recent-1',
    scannedAt: '2026-12-22T13:00:00.000Z',
    nextScanAt: '2026-12-29T13:00:00.000Z',
    scoringVersion: '1.0.0',
    scanRegion: 'AMS',
    status: 'active',
    consecutiveFailures: 0,
    sampleConsecutiveFailures: 0,
    keepScore: false,
    overallScore: 99,
    grade: 'A+',
    scoreAds: 100,
    scoreSecurity: 100,
    scorePerf: 96,
    scoreLayout: 100,
    hasPaywall: false,
    hasSamplePage: false,
    scans: [],
  });
  const cooldownRes = await handleCreateScanRequest(
    new Request('https://score.ozanozdil.com/api/scan-request', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://ozanozdil.com', turnstileToken: 'ok' }),
    }),
    env,
    deps,
  );
  assert.equal(cooldownRes.status, 409);
  assert.equal((await cooldownRes.json()).error, 'cooldown');

  // Create request for a brand-new private site.
  const createRes = await handleCreateScanRequest(
    new Request('https://score.ozanozdil.com/api/scan-request', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://private-news.example', turnstileToken: 'ok' }),
    }),
    env,
    deps,
  );
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  assert.match(created.code, /^OZ-[A-Z0-9]{6}$/);

  // Test event (live_mode: false) returns 200 without crediting.
  const testPayload = JSON.stringify({
    event_id: 1,
    type: 'donation.created',
    live_mode: false,
    data: { id: 1, coffee_count: 5, support_note: created.code },
  });
  const testSig = await signHmacHex(testPayload, secret);
  const testHook = await handleBmcWebhook(
    new Request('https://score.ozanozdil.com/api/webhooks/bmc', {
      method: 'POST',
      headers: { 'x-signature-sha256': testSig },
      body: testPayload,
    }),
    env,
    deps,
  );
  assert.equal(testHook.status, 200);
  assert.equal((await testHook.json()).test, true);

  // Invalid signature rejected with 401.
  const badHook = await handleBmcWebhook(
    new Request('https://score.ozanozdil.com/api/webhooks/bmc', {
      method: 'POST',
      headers: { 'x-signature-sha256': '0'.repeat(64) },
      body: testPayload,
    }),
    env,
    deps,
  );
  assert.equal(badHook.status, 401);

  // Real donation.created with 3 coffees grants 3 credits and queues scan.
  const livePayload = JSON.stringify({
    event_id: 5001,
    type: 'donation.created',
    live_mode: true,
    data: {
      id: 9001,
      coffee_count: 3,
      amount: 15,
      currency: 'USD',
      supporter_email: 'donor@example.com',
      support_note: `For ${created.code}`,
    },
  });
  const liveSig = await signHmacHex(livePayload, secret);
  const liveHook = await handleBmcWebhook(
    new Request('https://score.ozanozdil.com/api/webhooks/bmc', {
      method: 'POST',
      headers: { 'x-signature-sha256': liveSig },
      body: livePayload,
    }),
    env,
    deps,
  );
  assert.equal(liveHook.status, 200);
  const hookJson = await liveHook.json();
  assert.equal(hookJson.credits_added, 3);
  assert.equal(hookJson.queued, true);

  // Duplicate webhook retry (same event_id or same payment_id) must NOT double-credit.
  const dupHook = await handleBmcWebhook(
    new Request('https://score.ozanozdil.com/api/webhooks/bmc', {
      method: 'POST',
      headers: { 'x-signature-sha256': liveSig },
      body: livePayload,
    }),
    env,
    deps,
  );
  assert.equal((await dupHook.json()).duplicate, true);

  // Run the queued scan -> creates private unpublished site, consumes 1 credit (2 remaining!).
  const run1 = await processNextPaidScan(env, deps);
  assert.equal(run1.ran, true);
  assert.equal(run1.consumedCredit, true);

  const privateSite = await getSiteByDomain(db, 'private-news.example');
  assert.ok(privateSite);
  assert.equal(privateSite.is_published, 0);
  assert.equal(privateSite.is_featured_top100, 0);
  assert.equal(await isCodeAuthorizedForPrivateSite(db, privateSite.id, created.code, baseNow.toISOString()), true);
  assert.equal(await isCodeAuthorizedForPrivateSite(db, privateSite.id, 'OZ-WRONG1', baseNow.toISOString()), false);

  const status1Res = await handleGetScanRequestStatus(
    new Request(`https://score.ozanozdil.com/api/scan-request/${created.code}`),
    created.code,
    env,
  );
  const status1 = await status1Res.json();
  assert.equal(status1.state, 'credit_available');
  assert.equal(status1.credits_remaining, 2);
  assert.equal(status1.report_url, `/s/private-news.example?code=${created.code}`);
  assert.equal(status1.is_published, false);

  // Redeem credit #2 on a WAF-blocked site -> credit MUST NOT be consumed (still 2 remaining!).
  const redeemWaf = await handleRedeemScanCredit(
    new Request('https://score.ozanozdil.com/api/scan-request/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: created.code,
        url: 'https://waf-blocked.example',
        turnstileToken: 'ok',
      }),
    }),
    env,
    { ...deps, engineFactory: () => makeFakeEngine('blocked_waf') },
  );
  assert.equal(redeemWaf.status, 202);
  const run2 = await processNextPaidScan(env, { ...deps, engineFactory: () => makeFakeEngine('blocked_waf') });
  assert.equal(run2.ran, true);
  assert.equal(run2.consumedCredit, false);

  const status2 = await (
    await handleGetScanRequestStatus(
      new Request(`https://score.ozanozdil.com/api/scan-request/${created.code}`),
      created.code,
      env,
    )
  ).json();
  assert.equal(status2.credits_remaining, 2);
  assert.equal(status2.state, 'credit_available');

  // Refund revokes unspent credits without erasing already-used count.
  const refundPayload = JSON.stringify({
    event_id: 5002,
    type: 'donation.refunded',
    live_mode: true,
    data: { id: 9001, coffee_count: 3, support_note: created.code },
  });
  const refundSig = await signHmacHex(refundPayload, secret);
  const refundHook = await handleBmcWebhook(
    new Request('https://score.ozanozdil.com/api/webhooks/bmc', {
      method: 'POST',
      headers: { 'x-signature-sha256': refundSig },
      body: refundPayload,
    }),
    env,
    deps,
  );
  assert.equal(refundHook.status, 200);
  const status3 = await (
    await handleGetScanRequestStatus(
      new Request(`https://score.ozanozdil.com/api/scan-request/${created.code}`),
      created.code,
      env,
    )
  ).json();
  assert.equal(status3.credits_remaining, 0);
  assert.equal(status3.state, 'refunded');

  // Ensure TTL cleanup deletes expired unapproved private sites and R2 objects.
  db.sqlite
    .prepare(`UPDATE scan_requests SET site_id = ?, is_private_site = 1, expires_at = ? WHERE code = ?`)
    .run(privateSite.id, '2026-12-01T00:00:00.000Z', created.code);
  const cleaned = await cleanupExpiredPrivatePaidScans({ DB: db, MEDIA: media }, baseNow);
  assert.equal(cleaned.cleaned, 1);
  assert.equal(await getSiteByDomain(db, 'private-news.example'), null);
  assert.ok(media.deleted.length >= 1);
});
