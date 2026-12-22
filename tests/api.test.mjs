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
  getSiteByDomain,
  markSiteRemoved,
  upsertSite,
} from '../src/lib/db.ts';
import { handleAdminApi } from '../src/worker/api-admin.ts';
import { hashIpAddress } from '../src/worker/turnstile.ts';
const { createWorkerHandler, handleRequest } = await import('../worker.ts');

const MIGRATION_SQL = fs.readFileSync(
  path.resolve('migrations/0001_init.sql'),
  'utf8',
);

const ADMIN_KEY = 'test-admin-api-key-12345';
const IP_SALT = 'test-ip-salt-secret-value';
const TURNSTILE_SECRET = 'test-turnstile-secret';
const ORIGIN = 'https://score.ozanozdil.com';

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

function createMockR2({ failDeleteKey = null } = {}) {
  const store = new Map();
  const deletedKeys = [];

  return {
    store,
    deletedKeys,
    async get(key) {
      const entry = store.get(key);
      if (!entry) return null;
      return {
        body: null,
        etag: '"etag"',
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
          : new TextEncoder().encode(String(value));
      store.set(key, { bytes, httpMetadata: options?.httpMetadata ?? {} });
    },
    async delete(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) {
        deletedKeys.push(k);
        if (failDeleteKey && k === failDeleteKey) {
          throw new Error(`Simulated R2 delete error for ${k}`);
        }
        store.delete(k);
      }
    },
  };
}

function createRateLimiter(allow = true) {
  const calls = [];
  return {
    calls,
    async limit({ key }) {
      calls.push(key);
      return { success: allow };
    },
  };
}

function makeTurnstileFetch(success = true) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: String(url), body: init?.body ? String(init.body) : '' });
    return new Response(JSON.stringify({ success }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  fn.calls = calls;
  return fn;
}

function makeEnv(overrides = {}) {
  const db = overrides.DB ?? createMockD1();
  const media = overrides.MEDIA ?? createMockR2();
  return {
    DB: db,
    MEDIA: media,
    BROWSER: { fetch },
    ADMIN_API_KEY: ADMIN_KEY,
    IP_HASH_SALT: IP_SALT,
    TURNSTILE_SECRET_KEY: TURNSTILE_SECRET,
    API_SINIRI: createRateLimiter(true),
    FORM_SINIRI: createRateLimiter(true),
    ...overrides,
  };
}

function adminHeaders(extra = {}) {
  return {
    Authorization: `Bearer ${ADMIN_KEY}`,
    ...extra,
  };
}

function makeFakeEngine() {
  return {
    async probeHttp(url) {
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
      };
    },
    async scanPage(url, viewport) {
      return {
        viewport,
        targetUrl: url,
        finalUrl: url,
        httpStatus: 200,
        outcome: 'ok',
        errorReason: null,
        wafReason: null,
        scanRegion: 'IST',
        metrics: {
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
          stickyChromeHeightRatio: 0.04,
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
          mixedContentCount: 0,
          thirdPartyCookieCount: 0,
          totalTransferBytes: 250_000,
          totalRequestCount: 15,
          thirdPartyScriptCount: 1,
          lcpMs: 1200,
          cls: 0.02,
          hasPaywall: false,
          isThinOrEmpty: false,
        },
        annotations: [],
        screenshotBytes: new Uint8Array([1, 2, 3, 4]),
        screenshotContentType: 'image/webp',
        durationMs: 120,
      };
    },
    async renderOgPng() {
      return new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    },
  };
}

function assertApiHeaders(res) {
  assert.match(res.headers.get('Content-Type') ?? '', /^application\/json;\s*charset=utf-8$/i);
  assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
}

function makeStreamingJsonRequest(url, payload, contentLengthOverride, extraHeaders = {}) {
  const bytes = new TextEncoder().encode(payload);
  const mid = Math.max(1, Math.floor(bytes.byteLength / 2));
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.subarray(0, mid));
      controller.enqueue(bytes.subarray(mid));
      controller.close();
    },
  });
  const headers = new Headers({ 'Content-Type': 'application/json', ...extraHeaders });
  if (contentLengthOverride !== undefined) {
    headers.set('Content-Length', String(contentLengthOverride));
  }
  return new Request(url, {
    method: 'POST',
    headers,
    body: stream,
    duplex: 'half',
  });
}

test('admin API rejects unauthenticated requests with 401 both via worker and direct call', async () => {
  const env = makeEnv();
  const routes = [
    ['GET', '/api/admin/sites'],
    ['POST', '/api/admin/sites'],
    ['POST', '/api/admin/sites/bulk'],
    ['PATCH', '/api/admin/sites/1'],
    ['DELETE', '/api/admin/sites/1'],
    ['POST', '/api/admin/sites/1/scan'],
    ['POST', '/api/admin/sites/1/remove'],
    ['GET', '/api/admin/jobs'],
    ['GET', '/api/admin/stats'],
    ['GET', '/api/admin/suggestions'],
    ['GET', '/api/admin/suggestions/1'],
    ['PATCH', '/api/admin/suggestions/1'],
    ['GET', '/api/admin/appeals'],
    ['GET', '/api/admin/appeals/1'],
    ['PATCH', '/api/admin/appeals/1'],
  ];

  for (const [method, p] of routes) {
    const req = new Request(`${ORIGIN}${p}`, { method });
    const workerRes = await handleRequest(req, env);
    assert.equal(workerRes.status, 401, `worker ${method} ${p}`);
    assertApiHeaders(workerRes);

    const directRes = await handleAdminApi(new Request(`${ORIGIN}${p}`, { method }), env);
    assert.equal(directRes.status, 401, `direct ${method} ${p}`);
    assertApiHeaders(directRes);
  }

  const badBearer = await handleRequest(
    new Request(`${ORIGIN}/api/admin/stats`, {
      headers: { Authorization: 'Bearer wrong-key' },
    }),
    env,
  );
  assert.equal(badBearer.status, 401);
});

test('GET /api/search returns published non-removed SiteSummary list and enforces API_SINIRI', async () => {
  const env = makeEnv();
  const active = await upsertSite(env.DB, {
    domain: 'alpha.example',
    display_name: 'Alpha News',
    category: 'news',
    country: 'TR',
    homepage_url: 'https://alpha.example/',
  });
  env.DB.sqlite
    .prepare(`UPDATE sites SET status = 'active', overall_score = 88, grade = 'B', score_delta = 3, last_scanned_at = '2026-12-22T09:00:00.000Z' WHERE id = ?`)
    .run(active.id);

  const unpub = await upsertSite(env.DB, {
    domain: 'alpha-hidden.example',
    display_name: 'Alpha Hidden',
    category: 'tech',
    country: 'TR',
    homepage_url: 'https://alpha-hidden.example/',
    is_published: 0,
  });
  env.DB.sqlite
    .prepare(`UPDATE sites SET status = 'active', overall_score = 95, grade = 'A+' WHERE id = ?`)
    .run(unpub.id);

  const gone = await upsertSite(env.DB, {
    domain: 'alpha-gone.example',
    display_name: 'Alpha Gone',
    category: 'news',
    country: 'TR',
    homepage_url: 'https://alpha-gone.example/',
  });
  await markSiteRemoved(env.DB, gone.domain, 'owner_request');

  const res = await handleRequest(
    new Request(`${ORIGIN}/api/search?q=alpha`, {
      headers: { 'CF-Connecting-IP': '198.51.100.5' },
    }),
    env,
  );
  assert.equal(res.status, 200);
  assertApiHeaders(res);
  const data = await res.json();
  assert.equal(data.results.length, 1);
  assert.equal(data.results[0].domain, 'alpha.example');
  assert.equal(data.results[0].display_name, 'Alpha News');
  assert.equal(data.results[0].overall_score, 88);
  assert.equal('og_image_key' in data.results[0], false);
  assert.deepEqual(env.API_SINIRI.calls, ['198.51.100.5']);

  const emptyRes = await handleRequest(new Request(`${ORIGIN}/api/search?q=   `), env);
  assert.equal(emptyRes.status, 200);
  assert.deepEqual(await emptyRes.json(), { results: [] });

  const longQ = await handleRequest(new Request(`${ORIGIN}/api/search?q=${'a'.repeat(201)}`), env);
  assert.equal(longQ.status, 400);

  const limitedEnv = makeEnv({ API_SINIRI: createRateLimiter(false) });
  const limitedRes = await handleRequest(new Request(`${ORIGIN}/api/search?q=alpha`), limitedEnv);
  assert.equal(limitedRes.status, 429);
  assert.deepEqual(await limitedRes.json(), { error: 'rate_limited' });

  const badMethod = await handleRequest(new Request(`${ORIGIN}/api/search`, { method: 'POST' }), env);
  assert.equal(badMethod.status, 405);
});

test('POST /api/suggest enforces rate limit, body limit, Turnstile, SSRF, opt-out, duplicate, salt, and hashes IP', async () => {
  const turnstileOk = makeTurnstileFetch(true);
  const env = makeEnv();

  // Rate limited -> 429
  const limitedEnv = makeEnv({ FORM_SINIRI: createRateLimiter(false) });
  const limitedRes = await handleRequest(
    new Request(`${ORIGIN}/api/suggest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://good.example', turnstileToken: 'tok' }),
    }),
    limitedEnv,
    undefined,
    { fetchImpl: turnstileOk },
  );
  assert.equal(limitedRes.status, 429);
  assert.deepEqual(await limitedRes.json(), { error: 'rate_limited' });

  // Streaming oversized body (> 8 KB) with lying Content-Length -> 413
  const oversized = JSON.stringify({
    url: 'https://good.example',
    turnstileToken: 'tok',
    note: 'x'.repeat(9000),
  });
  const bigRes = await handleRequest(
    makeStreamingJsonRequest(`${ORIGIN}/api/suggest`, oversized, 10),
    env,
    undefined,
    { fetchImpl: turnstileOk },
  );
  assert.equal(bigRes.status, 413);
  assertApiHeaders(bigRes);

  // Invalid JSON -> 400
  const badJsonRes = await handleRequest(
    new Request(`${ORIGIN}/api/suggest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not-json',
    }),
    env,
    undefined,
    { fetchImpl: turnstileOk },
  );
  assert.equal(badJsonRes.status, 400);

  // Missing Turnstile -> 403
  const noTokRes = await handleRequest(
    new Request(`${ORIGIN}/api/suggest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://good.example' }),
    }),
    env,
    undefined,
    { fetchImpl: turnstileOk },
  );
  assert.equal(noTokRes.status, 403);
  assert.deepEqual(await noTokRes.json(), { error: 'turnstile_failed' });

  // Invalid Turnstile -> 403
  const badTokRes = await handleRequest(
    new Request(`${ORIGIN}/api/suggest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://good.example', turnstileToken: 'bad' }),
    }),
    env,
    undefined,
    { fetchImpl: makeTurnstileFetch(false) },
  );
  assert.equal(badTokRes.status, 403);
  assert.deepEqual(await badTokRes.json(), { error: 'turnstile_failed' });

  // SSRF URLs -> 400
  for (const ssrfUrl of [
    'http://127.0.0.1',
    'http://169.254.169.254/latest/meta-data',
    'http://localhost/',
    'http://[::1]/',
  ]) {
    const ssrfRes = await handleRequest(
      new Request(`${ORIGIN}/api/suggest`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: ssrfUrl, turnstileToken: 'tok' }),
      }),
      env,
      undefined,
      { fetchImpl: turnstileOk },
    );
    assert.equal(ssrfRes.status, 400, `Expected 400 for ${ssrfUrl}`);
  }

  // Opted-out domain -> 409 opted_out
  await markSiteRemoved(env.DB, 'optout.example', 'owner_request');
  const optRes = await handleRequest(
    new Request(`${ORIGIN}/api/suggest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://www.optout.example/', turnstileToken: 'tok' }),
    }),
    env,
    undefined,
    { fetchImpl: turnstileOk },
  );
  assert.equal(optRes.status, 409);
  assert.deepEqual(await optRes.json(), { error: 'opted_out' });

  // Duplicate existing non-removed site -> 409 exists
  await upsertSite(env.DB, {
    domain: 'existing.example',
    display_name: 'Existing',
    category: 'tech',
    country: 'US',
    homepage_url: 'https://existing.example/',
  });
  const dupRes = await handleRequest(
    new Request(`${ORIGIN}/api/suggest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://www.existing.example/', turnstileToken: 'tok' }),
    }),
    env,
    undefined,
    { fetchImpl: turnstileOk },
  );
  assert.equal(dupRes.status, 409);
  assert.deepEqual(await dupRes.json(), { error: 'exists', domain: 'existing.example' });

  // Missing IP_HASH_SALT fails closed -> 500
  const noSaltEnv = makeEnv({ IP_HASH_SALT: '' });
  const noSaltRes = await handleRequest(
    new Request(`${ORIGIN}/api/suggest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.9' },
      body: JSON.stringify({ url: 'https://fresh.example', turnstileToken: 'tok' }),
    }),
    noSaltEnv,
    undefined,
    { fetchImpl: turnstileOk },
  );
  assert.equal(noSaltRes.status, 500);

  // Note > 500 chars & invalid category_hint -> 400
  const longNoteRes = await handleRequest(
    new Request(`${ORIGIN}/api/suggest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: 'https://fresh.example',
        turnstileToken: 'tok',
        note: 'n'.repeat(501),
      }),
    }),
    env,
    undefined,
    { fetchImpl: turnstileOk },
  );
  assert.equal(longNoteRes.status, 400);

  const badCatRes = await handleRequest(
    new Request(`${ORIGIN}/api/suggest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: 'https://fresh.example',
        turnstileToken: 'tok',
        category_hint: 'gambling',
      }),
    }),
    env,
    undefined,
    { fetchImpl: turnstileOk },
  );
  assert.equal(badCatRes.status, 400);

  // Valid suggestion stores hashed IP (never raw IP)
  const rawIp = '198.51.100.42';
  const okRes = await handleRequest(
    new Request(`${ORIGIN}/api/suggest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': rawIp },
      body: JSON.stringify({
        url: 'https://www.FreshSite.example/home#top',
        category_hint: 'tech',
        note: '  Worth scanning  ',
        turnstileToken: 'tok',
      }),
    }),
    env,
    undefined,
    { fetchImpl: turnstileOk },
  );
  assert.equal(okRes.status, 201);
  assertApiHeaders(okRes);
  const okBody = await okRes.json();
  assert.equal(okBody.ok, true);
  assert.equal(okBody.domain, 'freshsite.example');

  const row = env.DB.sqlite.prepare('SELECT * FROM suggestions WHERE id = ?').get(okBody.id);
  const expectedHash = await hashIpAddress(rawIp, IP_SALT);
  assert.equal(row.ip_hash, expectedHash);
  assert.equal(row.ip_hash.includes(rawIp), false);
  assert.equal(row.domain, 'freshsite.example');
  assert.equal(row.category_hint, 'tech');
  assert.equal(row.note, 'Worth scanning');
  assert.equal(row.state, 'pending');
});

test('POST /api/appeal validates body size, Turnstile, bare domain, kind, email, message, and hashes IP', async () => {
  const turnstileOk = makeTurnstileFetch(true);
  const env = makeEnv();

  // Streaming oversized (> 16 KB) -> 413
  const big = JSON.stringify({
    domain: 'memurlar.net',
    kind: 'correction',
    message: 'a'.repeat(17_000),
    turnstileToken: 'tok',
  });
  const bigRes = await handleRequest(
    makeStreamingJsonRequest(`${ORIGIN}/api/appeal`, big, 20),
    env,
    undefined,
    { fetchImpl: turnstileOk },
  );
  assert.equal(bigRes.status, 413);

  // Invalid Turnstile -> 403
  const badTok = await handleRequest(
    new Request(`${ORIGIN}/api/appeal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        domain: 'memurlar.net',
        kind: 'rescan',
        message: 'Please rescan our updated homepage.',
        turnstileToken: 'bad',
      }),
    }),
    env,
    undefined,
    { fetchImpl: makeTurnstileFetch(false) },
  );
  assert.equal(badTok.status, 403);

  // Rate limit -> 429
  const limitedEnv = makeEnv({ FORM_SINIRI: createRateLimiter(false) });
  const rateRes = await handleRequest(
    new Request(`${ORIGIN}/api/appeal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        domain: 'memurlar.net',
        kind: 'rescan',
        message: 'Please rescan our updated homepage.',
        turnstileToken: 'tok',
      }),
    }),
    limitedEnv,
    undefined,
    { fetchImpl: turnstileOk },
  );
  assert.equal(rateRes.status, 429);

  // Invalid kind, email, short message -> 400
  for (const payload of [
    { domain: 'memurlar.net', kind: 'invalid', message: 'Valid long message here.', turnstileToken: 'tok' },
    { domain: 'memurlar.net', kind: 'removal', contact_email: 'not-an-email', message: 'Valid long message here.', turnstileToken: 'tok' },
    { domain: 'memurlar.net', kind: 'removal', message: 'short', turnstileToken: 'tok' },
    { domain: 'http://127.0.0.1', kind: 'removal', message: 'Valid long message here.', turnstileToken: 'tok' },
  ]) {
    const r = await handleRequest(
      new Request(`${ORIGIN}/api/appeal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
      env,
      undefined,
      { fetchImpl: turnstileOk },
    );
    assert.equal(r.status, 400, `Expected 400 for ${JSON.stringify(payload)}`);
  }

  // Missing IP_HASH_SALT -> 500
  const noSaltRes = await handleRequest(
    new Request(`${ORIGIN}/api/appeal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.11' },
      body: JSON.stringify({
        domain: 'memurlar.net',
        kind: 'removal',
        message: 'Please remove our domain permanently.',
        turnstileToken: 'tok',
      }),
    }),
    makeEnv({ IP_HASH_SALT: '   ' }),
    undefined,
    { fetchImpl: turnstileOk },
  );
  assert.equal(noSaltRes.status, 500);

  // Valid bare-domain appeal
  const rawIp = '203.0.113.55';
  const okRes = await handleRequest(
    new Request(`${ORIGIN}/api/appeal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': rawIp },
      body: JSON.stringify({
        domain: 'www.memurlar.net',
        kind: 'removal',
        contact_email: 'owner@memurlar.net',
        message: 'We request permanent removal of memurlar.net.',
        turnstileToken: 'tok',
      }),
    }),
    env,
    undefined,
    { fetchImpl: turnstileOk },
  );
  assert.equal(okRes.status, 201);
  const body = await okRes.json();
  assert.equal(body.domain, 'memurlar.net');
  const row = env.DB.sqlite.prepare('SELECT * FROM appeals WHERE id = ?').get(body.id);
  assert.equal(row.ip_hash, await hashIpAddress(rawIp, IP_SALT));
  assert.equal(row.ip_hash.includes(rawIp), false);
  assert.equal(row.contact_email, 'owner@memurlar.net');
  assert.equal(row.state, 'open');
});

test('admin sites CRUD, bulk import, scan (queue & inline), and delete work cleanly', async () => {
  const media = createMockR2();
  const env = makeEnv({ MEDIA: media });

  // Create site
  const createRes = await handleRequest(
    new Request(`${ORIGIN}/api/admin/sites`, {
      method: 'POST',
      headers: adminHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        homepage_url: 'https://www.news-one.example/',
        display_name: 'News One',
        category: 'news',
        country: 'tr',
        sample_url: 'https://news-one.example/article-1',
      }),
    }),
    env,
  );
  assert.equal(createRes.status, 201);
  const { site } = await createRes.json();
  assert.equal(site.domain, 'news-one.example');
  assert.equal(site.country, 'TR');

  // SSRF rejected
  const ssrfCreate = await handleRequest(
    new Request(`${ORIGIN}/api/admin/sites`, {
      method: 'POST',
      headers: adminHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        homepage_url: 'http://10.0.0.1/',
        display_name: 'Internal',
        category: 'other',
      }),
    }),
    env,
  );
  assert.equal(ssrfCreate.status, 400);

  // Domain mismatch rejected
  const mismatch = await handleRequest(
    new Request(`${ORIGIN}/api/admin/sites`, {
      method: 'POST',
      headers: adminHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        domain: 'other.example',
        homepage_url: 'https://news-two.example/',
        display_name: 'Mismatch',
      }),
    }),
    env,
  );
  assert.equal(mismatch.status, 400);

  // GET list
  const listRes = await handleRequest(
    new Request(`${ORIGIN}/api/admin/sites`, { headers: adminHeaders() }),
    env,
  );
  assert.equal(listRes.status, 200);
  assert.equal((await listRes.json()).sites.length, 1);

  // PATCH site (clears sample_url and next_scan_at)
  env.DB.sqlite.prepare(`UPDATE sites SET next_scan_at = '2026-12-30T00:00:00.000Z' WHERE id = ?`).run(site.id);
  const patchRes = await handleRequest(
    new Request(`${ORIGIN}/api/admin/sites/${site.id}`, {
      method: 'PATCH',
      headers: adminHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        display_name: 'News One Updated',
        sample_url: null,
        next_scan_at: null,
        is_published: false,
      }),
    }),
    env,
  );
  assert.equal(patchRes.status, 200);
  const patched = (await patchRes.json()).site;
  assert.equal(patched.display_name, 'News One Updated');
  assert.equal(patched.sample_url, null);
  assert.equal(patched.next_scan_at, null);
  assert.equal(patched.is_published, 0);

  // PATCH status=removed rejected
  const patchRemoved = await handleRequest(
    new Request(`${ORIGIN}/api/admin/sites/${site.id}`, {
      method: 'PATCH',
      headers: adminHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ status: 'removed' }),
    }),
    env,
  );
  assert.equal(patchRemoved.status, 400);

  // Queue scan via ?mode=queue
  const queueRes = await handleRequest(
    new Request(`${ORIGIN}/api/admin/sites/${site.id}/scan?mode=queue`, {
      method: 'POST',
      headers: adminHeaders(),
    }),
    env,
  );
  assert.equal(queueRes.status, 202);
  const queueBody = await queueRes.json();
  assert.equal(queueBody.queued, true);
  assert.equal(queueBody.job.requested_by, 'admin');

  // Inline scan via injected engineFactory
  const handler = createWorkerHandler({
    engineFactory: () => makeFakeEngine(),
  });
  const inlineRes = await handler.fetch(
    new Request(`${ORIGIN}/api/admin/sites/${site.id}/scan`, {
      method: 'POST',
      headers: adminHeaders(),
    }),
    env,
  );
  assert.equal(inlineRes.status, 200);
  const inlineBody = await inlineRes.json();
  assert.equal(inlineBody.queued, false);
  assert.equal(inlineBody.summary.status, 'active');
  assert.ok(inlineBody.summary.overallScore > 0);
  assert.ok(media.store.size > 0);

  // DELETE removes row and deletes its R2 assets
  const delRes = await handleRequest(
    new Request(`${ORIGIN}/api/admin/sites/${site.id}`, {
      method: 'DELETE',
      headers: adminHeaders(),
    }),
    env,
  );
  assert.equal(delRes.status, 200);
  assert.equal(env.DB.sqlite.prepare('SELECT COUNT(*) AS c FROM sites WHERE id = ?').get(site.id).c, 0);
  assert.equal(media.store.size, 0);

  // Bulk import skips opted-out, reports created/updated/errors
  await markSiteRemoved(env.DB, 'blocked.example', 'legal');
  await upsertSite(env.DB, {
    domain: 'already.example',
    display_name: 'Already',
    category: 'tech',
    country: 'US',
    homepage_url: 'https://already.example/',
  });

  const bulkRes = await handleRequest(
    new Request(`${ORIGIN}/api/admin/sites/bulk`, {
      method: 'POST',
      headers: adminHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        sites: [
          { homepage_url: 'https://new-one.example/', display_name: 'New One', category: 'tech', country: 'US' },
          { homepage_url: 'https://already.example/', display_name: 'Already v2', category: 'tech', country: 'US' },
          { homepage_url: 'https://www.blocked.example/', display_name: 'Blocked' },
          { homepage_url: 'http://127.0.0.1/', display_name: 'Bad SSRF' },
        ],
      }),
    }),
    env,
  );
  assert.equal(bulkRes.status, 200);
  const bulkBody = await bulkRes.json();
  assert.deepEqual(bulkBody.created, ['new-one.example']);
  assert.deepEqual(bulkBody.updated, ['already.example']);
  assert.deepEqual(bulkBody.skipped_opted_out, ['blocked.example']);
  assert.equal(bulkBody.errors.length, 1);
  assert.equal(bulkBody.errors[0].index, 3);

  // Bulk > 100 items -> 400
  const tooMany = await handleRequest(
    new Request(`${ORIGIN}/api/admin/sites/bulk`, {
      method: 'POST',
      headers: adminHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        sites: Array.from({ length: 101 }, (_, i) => ({ homepage_url: `https://s${i}.example/` })),
      }),
    }),
    env,
  );
  assert.equal(tooMany.status, 400);

  // Bulk > 128 KB -> 413
  const bulkBig = JSON.stringify({
    sites: [{ homepage_url: 'https://big.example/', display_name: 'z'.repeat(132_000) }],
  });
  const bulkBigRes = await handleRequest(
    makeStreamingJsonRequest(`${ORIGIN}/api/admin/sites/bulk`, bulkBig, 50, adminHeaders()),
    env,
  );
  assert.equal(bulkBigRes.status, 413);
});

test('POST /api/admin/sites/:id/remove deletes R2 keys (best-effort), inserts opt_out_domains, sets status=removed', async () => {
  const media = createMockR2({ failDeleteKey: 'scans/toremove.example/g1/home-desktop.webp' });
  const env = makeEnv({ MEDIA: media });

  const site = await upsertSite(env.DB, {
    domain: 'toremove.example',
    display_name: 'To Remove',
    category: 'news',
    country: 'TR',
    homepage_url: 'https://toremove.example/',
  });

  await media.put('og/toremove.example-abc.png', new Uint8Array([1, 2]));
  await media.put('scans/toremove.example/g1/home-desktop.webp', new Uint8Array([3, 4]));
  await media.put('scans/toremove.example/g1/home-mobile.webp', new Uint8Array([5, 6]));

  env.DB.sqlite
    .prepare(`UPDATE sites SET status = 'active', overall_score = 70, grade = 'B', og_image_key = 'og/toremove.example-abc.png' WHERE id = ?`)
    .run(site.id);
  env.DB.sqlite
    .prepare(`INSERT INTO scans (site_id, scan_group_id, page_kind, viewport, target_url, outcome, screenshot_key, scanned_at) VALUES (?, 'g1', 'home', 'desktop', 'https://toremove.example/', 'ok', 'scans/toremove.example/g1/home-desktop.webp', '2026-12-22T00:00:00.000Z')`)
    .run(site.id);
  env.DB.sqlite
    .prepare(`INSERT INTO scans (site_id, scan_group_id, page_kind, viewport, target_url, outcome, screenshot_key, scanned_at) VALUES (?, 'g1', 'home', 'mobile', 'https://toremove.example/', 'ok', 'scans/toremove.example/g1/home-mobile.webp', '2026-12-22T00:00:00.000Z')`)
    .run(site.id);

  // Empty body defaults reason='owner_request'
  const res = await handleRequest(
    new Request(`${ORIGIN}/api/admin/sites/${site.id}/remove`, {
      method: 'POST',
      headers: adminHeaders(),
    }),
    env,
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.removed, true);
  assert.equal(body.domain, 'toremove.example');
  assert.deepEqual(
    body.deleted_r2_keys.sort(),
    ['og/toremove.example-abc.png', 'scans/toremove.example/g1/home-mobile.webp'].sort(),
  );
  assert.deepEqual(body.failed_r2_keys, ['scans/toremove.example/g1/home-desktop.webp']);

  // Every key was attempted even though one threw
  assert.equal(media.deletedKeys.includes('og/toremove.example-abc.png'), true);
  assert.equal(media.deletedKeys.includes('scans/toremove.example/g1/home-desktop.webp'), true);
  assert.equal(media.deletedKeys.includes('scans/toremove.example/g1/home-mobile.webp'), true);
  assert.equal(media.store.has('og/toremove.example-abc.png'), false);
  assert.equal(media.store.has('scans/toremove.example/g1/home-mobile.webp'), false);

  const updated = await getSiteByDomain(env.DB, 'toremove.example');
  assert.equal(updated.status, 'removed');
  assert.equal(updated.overall_score, null);
  assert.equal(updated.og_image_key, null);

  const optOut = env.DB.sqlite.prepare('SELECT * FROM opt_out_domains WHERE domain = ?').get('toremove.example');
  assert.ok(optOut);
  assert.equal(optOut.reason, 'owner_request');

  // Scanning removed site refused with 409
  const scanRemoved = await handleRequest(
    new Request(`${ORIGIN}/api/admin/sites/${site.id}/scan?mode=queue`, {
      method: 'POST',
      headers: adminHeaders(),
    }),
    env,
  );
  assert.equal(scanRemoved.status, 409);
});

test('PATCH /api/admin/suggestions/:id approves into site + scan job, rejects, marks duplicate, blocks opted-out', async () => {
  const env = makeEnv();
  const turnstileOk = makeTurnstileFetch(true);

  const s1Res = await handleRequest(
    new Request(`${ORIGIN}/api/suggest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.1' },
      body: JSON.stringify({
        url: 'https://approve-me.example/',
        category_hint: 'finance',
        turnstileToken: 'tok',
      }),
    }),
    env,
    undefined,
    { fetchImpl: turnstileOk },
  );
  const s1Id = (await s1Res.json()).id;

  const getRes = await handleRequest(
    new Request(`${ORIGIN}/api/admin/suggestions/${s1Id}`, { headers: adminHeaders() }),
    env,
  );
  assert.equal(getRes.status, 200);
  assert.equal((await getRes.json()).suggestion.domain, 'approve-me.example');

  const approveRes = await handleRequest(
    new Request(`${ORIGIN}/api/admin/suggestions/${s1Id}`, {
      method: 'PATCH',
      headers: adminHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ action: 'approve', display_name: 'Approve Me', country: 'TR' }),
    }),
    env,
  );
  assert.equal(approveRes.status, 200);
  const approveBody = await approveRes.json();
  assert.equal(approveBody.suggestion.state, 'approved');
  assert.equal(approveBody.site.domain, 'approve-me.example');
  assert.equal(approveBody.site.category, 'finance');
  assert.equal(approveBody.job.site_id, approveBody.site.id);
  assert.equal(approveBody.job.requested_by, 'admin');
  assert.equal(approveBody.job.state, 'queued');

  // Verify jobs + stats endpoints
  const jobsRes = await handleRequest(
    new Request(`${ORIGIN}/api/admin/jobs?state=queued`, { headers: adminHeaders() }),
    env,
  );
  assert.equal(jobsRes.status, 200);
  assert.equal((await jobsRes.json()).jobs.length, 1);

  const statsRes = await handleRequest(
    new Request(`${ORIGIN}/api/admin/stats`, { headers: adminHeaders() }),
    env,
  );
  assert.equal(statsRes.status, 200);
  const stats = await statsRes.json();
  assert.equal(stats.totalSites, 1);
  assert.equal(stats.queuedJobs, 1);

  // Reject & duplicate & opted-out approve
  const s2 = env.DB.sqlite
    .prepare(`INSERT INTO suggestions (url, domain, ip_hash, state) VALUES ('https://rej.example/', 'rej.example', 'h', 'pending') RETURNING id`)
    .get();
  const rejRes = await handleRequest(
    new Request(`${ORIGIN}/api/admin/suggestions/${s2.id}`, {
      method: 'PATCH',
      headers: adminHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ action: 'reject' }),
    }),
    env,
  );
  assert.equal(rejRes.status, 200);
  assert.equal((await rejRes.json()).suggestion.state, 'rejected');

  const s3 = env.DB.sqlite
    .prepare(`INSERT INTO suggestions (url, domain, ip_hash, state) VALUES ('https://dup.example/', 'dup.example', 'h', 'pending') RETURNING id`)
    .get();
  const dupRes = await handleRequest(
    new Request(`${ORIGIN}/api/admin/suggestions/${s3.id}`, {
      method: 'PATCH',
      headers: adminHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ action: 'duplicate' }),
    }),
    env,
  );
  assert.equal(dupRes.status, 200);
  assert.equal((await dupRes.json()).suggestion.state, 'duplicate');

  const s4 = env.DB.sqlite
    .prepare(`INSERT INTO suggestions (url, domain, ip_hash, state) VALUES ('https://later-optout.example/', 'later-optout.example', 'h', 'pending') RETURNING id`)
    .get();
  env.DB.sqlite
    .prepare(`INSERT INTO opt_out_domains (domain, reason) VALUES ('later-optout.example', 'legal')`)
    .run();
  const optApprove = await handleRequest(
    new Request(`${ORIGIN}/api/admin/suggestions/${s4.id}`, {
      method: 'PATCH',
      headers: adminHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ action: 'approve' }),
    }),
    env,
  );
  assert.equal(optApprove.status, 409);
  assert.deepEqual(await optApprove.json(), { error: 'opted_out' });
});

test('PATCH /api/admin/appeals/:id resolve_remove removes site, deletes R2, opts out, and clears contact_email', async () => {
  const media = createMockR2();
  const env = makeEnv({ MEDIA: media });

  const site = await upsertSite(env.DB, {
    domain: 'appeal-remove.example',
    display_name: 'Appeal Remove',
    category: 'media',
    country: 'TR',
    homepage_url: 'https://appeal-remove.example/',
  });
  await media.put('og/appeal-remove.example-111.png', new Uint8Array([9, 8]));
  await media.put('scans/appeal-remove.example/g9/home-desktop.webp', new Uint8Array([7, 6]));
  env.DB.sqlite
    .prepare(`UPDATE sites SET status = 'active', overall_score = 45, grade = 'D', og_image_key = 'og/appeal-remove.example-111.png' WHERE id = ?`)
    .run(site.id);
  env.DB.sqlite
    .prepare(`INSERT INTO scans (site_id, scan_group_id, page_kind, viewport, target_url, outcome, screenshot_key, scanned_at) VALUES (?, 'g9', 'home', 'desktop', 'https://appeal-remove.example/', 'ok', 'scans/appeal-remove.example/g9/home-desktop.webp', '2026-12-22T00:00:00.000Z')`)
    .run(site.id);

  const appealRow = env.DB.sqlite
    .prepare(`INSERT INTO appeals (domain, kind, contact_email, message, ip_hash, state) VALUES ('appeal-remove.example', 'removal', 'legal@appeal-remove.example', 'Please remove our domain now.', 'hash123', 'open') RETURNING id`)
    .get();

  const getAppeal = await handleRequest(
    new Request(`${ORIGIN}/api/admin/appeals/${appealRow.id}`, { headers: adminHeaders() }),
    env,
  );
  assert.equal(getAppeal.status, 200);
  assert.equal((await getAppeal.json()).appeal.contact_email, 'legal@appeal-remove.example');

  const resolveRes = await handleRequest(
    new Request(`${ORIGIN}/api/admin/appeals/${appealRow.id}`, {
      method: 'PATCH',
      headers: adminHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        action: 'resolve_remove',
        reason: 'legal',
        admin_note: 'Verified domain owner',
      }),
    }),
    env,
  );
  assert.equal(resolveRes.status, 200);
  const body = await resolveRes.json();
  assert.equal(body.removed, true);
  assert.equal(body.appeal.state, 'resolved');
  assert.equal(body.appeal.contact_email, null);
  assert.equal(body.appeal.admin_note, 'Verified domain owner');

  assert.equal(media.store.has('og/appeal-remove.example-111.png'), false);
  assert.equal(media.store.has('scans/appeal-remove.example/g9/home-desktop.webp'), false);

  const siteAfter = await getSiteByDomain(env.DB, 'appeal-remove.example');
  assert.equal(siteAfter.status, 'removed');

  const optOut = env.DB.sqlite
    .prepare('SELECT * FROM opt_out_domains WHERE domain = ?')
    .get('appeal-remove.example');
  assert.equal(optOut.reason, 'legal');
  assert.equal(optOut.appeal_id, appealRow.id);

  // resolve_rescan + dismiss
  const liveSite = await upsertSite(env.DB, {
    domain: 'rescan-me.example',
    display_name: 'Rescan Me',
    category: 'tech',
    country: 'US',
    homepage_url: 'https://rescan-me.example/',
  });
  const rescanAppeal = env.DB.sqlite
    .prepare(`INSERT INTO appeals (domain, kind, contact_email, message, ip_hash, state) VALUES ('rescan-me.example', 'rescan', 'hi@rescan-me.example', 'We removed the heavy ads.', 'hash456', 'open') RETURNING id`)
    .get();
  const rescanRes = await handleRequest(
    new Request(`${ORIGIN}/api/admin/appeals/${rescanAppeal.id}`, {
      method: 'PATCH',
      headers: adminHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ action: 'resolve_rescan', admin_note: 'Queued rescan' }),
    }),
    env,
  );
  assert.equal(rescanRes.status, 200);
  const rescanBody = await rescanRes.json();
  assert.equal(rescanBody.appeal.state, 'resolved');
  assert.equal(rescanBody.job.site_id, liveSite.id);
  assert.equal(rescanBody.job.requested_by, 'appeal');

  const dismissAppeal = env.DB.sqlite
    .prepare(`INSERT INTO appeals (domain, kind, message, ip_hash, state) VALUES ('other.example', 'other', 'Not a real request here.', 'hash789', 'open') RETURNING id`)
    .get();
  const dismissRes = await handleRequest(
    new Request(`${ORIGIN}/api/admin/appeals/${dismissAppeal.id}`, {
      method: 'PATCH',
      headers: adminHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ action: 'dismiss', admin_note: 'Spam' }),
    }),
    env,
  );
  assert.equal(dismissRes.status, 200);
  assert.equal((await dismissRes.json()).appeal.state, 'dismissed');
});

test('regression: R2 delete failures report failed_r2_keys on DELETE and appeal resolve_remove', async () => {
  const media = createMockR2({ failDeleteKey: 'og/fail-del.example-1.png' });
  const env = makeEnv({ MEDIA: media });

  const site1 = await upsertSite(env.DB, {
    domain: 'fail-del.example',
    display_name: 'Fail Del',
    category: 'tech',
    country: 'US',
    homepage_url: 'https://fail-del.example/',
  });
  await media.put('og/fail-del.example-1.png', new Uint8Array([1]));
  await media.put('scans/fail-del.example/g1/home-desktop.webp', new Uint8Array([2]));
  env.DB.sqlite
    .prepare(`UPDATE sites SET og_image_key = 'og/fail-del.example-1.png' WHERE id = ?`)
    .run(site1.id);
  env.DB.sqlite
    .prepare(`INSERT INTO scans (site_id, scan_group_id, page_kind, viewport, target_url, outcome, screenshot_key, scanned_at) VALUES (?, 'g1', 'home', 'desktop', 'https://fail-del.example/', 'ok', 'scans/fail-del.example/g1/home-desktop.webp', '2026-12-22T00:00:00.000Z')`)
    .run(site1.id);

  const delRes = await handleRequest(
    new Request(`${ORIGIN}/api/admin/sites/${site1.id}`, {
      method: 'DELETE',
      headers: adminHeaders(),
    }),
    env,
  );
  assert.equal(delRes.status, 200);
  const delBody = await delRes.json();
  assert.deepEqual(delBody.deleted_r2_keys, ['scans/fail-del.example/g1/home-desktop.webp']);
  assert.deepEqual(delBody.failed_r2_keys, ['og/fail-del.example-1.png']);

  const media2 = createMockR2({ failDeleteKey: 'og/fail-appeal.example-1.png' });
  const env2 = makeEnv({ MEDIA: media2 });
  const site2 = await upsertSite(env2.DB, {
    domain: 'fail-appeal.example',
    display_name: 'Fail Appeal',
    category: 'news',
    country: 'TR',
    homepage_url: 'https://fail-appeal.example/',
  });
  await media2.put('og/fail-appeal.example-1.png', new Uint8Array([1]));
  await media2.put('scans/fail-appeal.example/g2/home-mobile.webp', new Uint8Array([2]));
  env2.DB.sqlite
    .prepare(`UPDATE sites SET og_image_key = 'og/fail-appeal.example-1.png' WHERE id = ?`)
    .run(site2.id);
  env2.DB.sqlite
    .prepare(`INSERT INTO scans (site_id, scan_group_id, page_kind, viewport, target_url, outcome, screenshot_key, scanned_at) VALUES (?, 'g2', 'home', 'mobile', 'https://fail-appeal.example/', 'ok', 'scans/fail-appeal.example/g2/home-mobile.webp', '2026-12-22T00:00:00.000Z')`)
    .run(site2.id);
  const appeal = env2.DB.sqlite
    .prepare(`INSERT INTO appeals (domain, kind, contact_email, message, ip_hash, state) VALUES ('fail-appeal.example', 'removal', 'a@fail-appeal.example', 'Remove our site please.', 'h1', 'open') RETURNING id`)
    .get();

  const resolveRes = await handleRequest(
    new Request(`${ORIGIN}/api/admin/appeals/${appeal.id}`, {
      method: 'PATCH',
      headers: adminHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ action: 'resolve_remove', reason: 'owner_request' }),
    }),
    env2,
  );
  assert.equal(resolveRes.status, 200);
  const resolveBody = await resolveRes.json();
  assert.deepEqual(resolveBody.deleted_r2_keys, ['scans/fail-appeal.example/g2/home-mobile.webp']);
  assert.deepEqual(resolveBody.failed_r2_keys, ['og/fail-appeal.example-1.png']);
  assert.equal(resolveBody.appeal.contact_email, null);
});

test('regression: partial POST/bulk preserve existing metadata and suggestions reject re-review or clobbering', async () => {
  const env = makeEnv();

  const curated = await upsertSite(env.DB, {
    domain: 'curated.example',
    display_name: 'Curated Newsroom',
    category: 'news',
    country: 'TR',
    homepage_url: 'https://curated.example/tr/',
    sample_url: 'https://curated.example/tr/sample',
    is_published: 0,
    is_featured_top100: 0,
  });

  // Partial POST /api/admin/sites (domain only + one field, omitting others)
  const partialPost = await handleRequest(
    new Request(`${ORIGIN}/api/admin/sites`, {
      method: 'POST',
      headers: adminHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        domain: 'www.curated.example',
        category: 'media',
      }),
    }),
    env,
  );
  assert.equal(partialPost.status, 200);
  const afterPost = (await partialPost.json()).site;
  assert.equal(afterPost.display_name, 'Curated Newsroom');
  assert.equal(afterPost.category, 'media');
  assert.equal(afterPost.country, 'TR');
  assert.equal(afterPost.homepage_url, 'https://curated.example/tr/');
  assert.equal(afterPost.sample_url, 'https://curated.example/tr/sample');
  assert.equal(afterPost.is_published, 0);
  assert.equal(afterPost.is_featured_top100, 0);

  // Partial POST /api/admin/sites/bulk preserves all omitted fields
  const partialBulk = await handleRequest(
    new Request(`${ORIGIN}/api/admin/sites/bulk`, {
      method: 'POST',
      headers: adminHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        sites: [{ homepage_url: 'https://curated.example/tr/' }],
      }),
    }),
    env,
  );
  assert.equal(partialBulk.status, 200);
  const bulkBody = await partialBulk.json();
  assert.deepEqual(bulkBody.updated, ['curated.example']);
  const afterBulk = await getSiteByDomain(env.DB, 'curated.example');
  assert.equal(afterBulk.display_name, 'Curated Newsroom');
  assert.equal(afterBulk.category, 'media');
  assert.equal(afterBulk.country, 'TR');
  assert.equal(afterBulk.sample_url, 'https://curated.example/tr/sample');
  assert.equal(afterBulk.is_published, 0);
  assert.equal(afterBulk.is_featured_top100, 0);

  // Approving a pending suggestion for an existing site does not clobber metadata
  const existingSug = env.DB.sqlite
    .prepare(`INSERT INTO suggestions (url, domain, category_hint, ip_hash, state) VALUES ('https://curated.example/', 'curated.example', 'other', 'h1', 'pending') RETURNING id`)
    .get();
  const approveExisting = await handleRequest(
    new Request(`${ORIGIN}/api/admin/suggestions/${existingSug.id}`, {
      method: 'PATCH',
      headers: adminHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ action: 'approve', display_name: 'Wrong Name', country: 'US', is_published: 1 }),
    }),
    env,
  );
  assert.equal(approveExisting.status, 200);
  const approveBody = await approveExisting.json();
  assert.equal(approveBody.site_existed, true);
  assert.equal(approveBody.suggestion.state, 'approved');
  assert.equal(approveBody.job.site_id, curated.id);
  const afterSug = await getSiteByDomain(env.DB, 'curated.example');
  assert.equal(afterSug.display_name, 'Curated Newsroom');
  assert.equal(afterSug.category, 'media');
  assert.equal(afterSug.country, 'TR');
  assert.equal(afterSug.is_published, 0);
  assert.equal(afterSug.is_featured_top100, 0);

  // Re-reviewing an already-reviewed suggestion returns 409 already_reviewed
  const reReview = await handleRequest(
    new Request(`${ORIGIN}/api/admin/suggestions/${existingSug.id}`, {
      method: 'PATCH',
      headers: adminHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ action: 'reject' }),
    }),
    env,
  );
  assert.equal(reReview.status, 409);
  const reReviewBody = await reReview.json();
  assert.equal(reReviewBody.error, 'already_reviewed');
  assert.equal(reReviewBody.state, 'approved');

  // Non-pending suggestion (rejected) also returns 409
  const rejSug = env.DB.sqlite
    .prepare(`INSERT INTO suggestions (url, domain, ip_hash, state) VALUES ('https://rej2.example/', 'rej2.example', 'h2', 'rejected') RETURNING id`)
    .get();
  const reApprove = await handleRequest(
    new Request(`${ORIGIN}/api/admin/suggestions/${rejSug.id}`, {
      method: 'PATCH',
      headers: adminHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ action: 'approve' }),
    }),
    env,
  );
  assert.equal(reApprove.status, 409);
  assert.equal((await reApprove.json()).error, 'already_reviewed');
});

test('regression: remove, delete, and appeal resolve_remove purge edge cache entries', async () => {
  const deletedUrls = [];
  const originalCaches = globalThis.caches;
  globalThis.caches = {
    default: {
      async match() {
        return undefined;
      },
      async put() {},
      async delete(req) {
        deletedUrls.push(typeof req === 'string' ? req : req.url);
        return true;
      },
    },
  };

  try {
    const env = makeEnv({
      SITE_URL: ORIGIN,
      CF_VERSION_METADATA: { id: 'ver-7' },
    });

    const sRemove = await upsertSite(env.DB, {
      domain: 'purge-remove.example',
      display_name: 'Purge Remove',
      category: 'news',
      country: 'TR',
      homepage_url: 'https://purge-remove.example/',
    });
    const remRes = await handleRequest(
      new Request(`${ORIGIN}/api/admin/sites/${sRemove.id}/remove`, {
        method: 'POST',
        headers: adminHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ reason: 'owner_request' }),
      }),
      env,
    );
    assert.equal(remRes.status, 200);
    for (const expected of [
      `${ORIGIN}/s/purge-remove.example?__locale=en&__v=ver-7`,
      `${ORIGIN}/s/purge-remove.example?__locale=tr&__v=ver-7`,
      `${ORIGIN}/badge/purge-remove.example.svg`,
      `${ORIGIN}/og/purge-remove.example.png`,
    ]) {
      assert.ok(deletedUrls.includes(expected), `Expected purge for ${expected}`);
    }

    deletedUrls.length = 0;
    const sDelete = await upsertSite(env.DB, {
      domain: 'purge-delete.example',
      display_name: 'Purge Delete',
      category: 'tech',
      country: 'US',
      homepage_url: 'https://purge-delete.example/',
    });
    const delRes = await handleRequest(
      new Request(`${ORIGIN}/api/admin/sites/${sDelete.id}`, {
        method: 'DELETE',
        headers: adminHeaders(),
      }),
      env,
    );
    assert.equal(delRes.status, 200);
    assert.ok(deletedUrls.includes(`${ORIGIN}/s/purge-delete.example?__locale=en&__v=ver-7`));
    assert.ok(deletedUrls.includes(`${ORIGIN}/s/purge-delete.example?__locale=tr&__v=ver-7`));
    assert.ok(deletedUrls.includes(`${ORIGIN}/badge/purge-delete.example.svg`));
    assert.ok(deletedUrls.includes(`${ORIGIN}/og/purge-delete.example.png`));

    deletedUrls.length = 0;
    await upsertSite(env.DB, {
      domain: 'purge-appeal.example',
      display_name: 'Purge Appeal',
      category: 'media',
      country: 'TR',
      homepage_url: 'https://purge-appeal.example/',
    });
    const appeal = env.DB.sqlite
      .prepare(`INSERT INTO appeals (domain, kind, contact_email, message, ip_hash, state) VALUES ('purge-appeal.example', 'removal', 'a@purge-appeal.example', 'Remove domain please.', 'h9', 'open') RETURNING id`)
      .get();
    const appRes = await handleRequest(
      new Request(`${ORIGIN}/api/admin/appeals/${appeal.id}`, {
        method: 'PATCH',
        headers: adminHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ action: 'resolve_remove', reason: 'legal' }),
      }),
      env,
    );
    assert.equal(appRes.status, 200);
    assert.ok(deletedUrls.includes(`${ORIGIN}/s/purge-appeal.example?__locale=en&__v=ver-7`));
    assert.ok(deletedUrls.includes(`${ORIGIN}/s/purge-appeal.example?__locale=tr&__v=ver-7`));
    assert.ok(deletedUrls.includes(`${ORIGIN}/badge/purge-appeal.example.svg`));
    assert.ok(deletedUrls.includes(`${ORIGIN}/og/purge-appeal.example.png`));
  } finally {
    globalThis.caches = originalCaches;
  }
});

test('regression: POST /api/csp-rapor enforces method, rate limit, 8 KB cap, and returns 204', async () => {
  const logged = [];
  const origLog = console.log;
  console.log = (...args) => logged.push(args.join(' '));

  try {
    const env = makeEnv();

    const getRes = await handleRequest(new Request(`${ORIGIN}/api/csp-rapor`), env);
    assert.equal(getRes.status, 405);

    // Legacy report-uri object payload
    const legacyRes = await handleRequest(
      new Request(`${ORIGIN}/api/csp-rapor`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/csp-report' },
        body: JSON.stringify({
          'csp-report': {
            'document-uri': 'https://score.ozanozdil.com/',
            'effective-directive': 'script-src-elem',
            'blocked-uri': 'https://evil.example/x.js',
          },
        }),
      }),
      env,
    );
    assert.equal(legacyRes.status, 204);

    // Modern Reporting API array payload
    const arrayRes = await handleRequest(
      new Request(`${ORIGIN}/api/csp-rapor`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/reports+json' },
        body: JSON.stringify([
          {
            type: 'csp-violation',
            body: {
              documentURL: 'https://score.ozanozdil.com/methodology',
              effectiveDirective: 'img-src',
              blockedURL: 'http://insecure.example/a.png',
            },
          },
        ]),
      }),
      env,
    );
    assert.equal(arrayRes.status, 204);
    assert.equal(logged.length, 2);
    assert.equal(JSON.parse(logged[0]).event, 'csp_report');
    assert.equal(JSON.parse(logged[1]).reports[0].effectiveDirective, 'img-src');

    // Oversized > 8 KB rejected with 413
    const tooBig = await handleRequest(
      new Request(`${ORIGIN}/api/csp-rapor`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/csp-report' },
        body: JSON.stringify({ pad: 'x'.repeat(9000) }),
      }),
      env,
    );
    assert.equal(tooBig.status, 413);

    // Rate limit enforced via API_SINIRI
    const limitedEnv = makeEnv({
      API_SINIRI: { async limit() { return { success: false }; } },
    });
    const rlRes = await handleRequest(
      new Request(`${ORIGIN}/api/csp-rapor`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/csp-report' },
        body: '{}',
      }),
      limitedEnv,
    );
    assert.equal(rlRes.status, 429);
    assert.equal(rlRes.headers.get('Retry-After'), '60');
  } finally {
    console.log = origLog;
  }
});

test('regression: appeal resolve_rescan returns 409 opted_out on concurrent opt-out', async () => {
  const env = makeEnv();
  await upsertSite(env.DB, {
    domain: 'race-rescan.example',
    display_name: 'Race Rescan',
    category: 'tech',
    country: 'US',
    homepage_url: 'https://race-rescan.example/',
  });
  const appeal = env.DB.sqlite
    .prepare(`INSERT INTO appeals (domain, kind, message, ip_hash, state) VALUES ('race-rescan.example', 'rescan', 'Please re-scan our updated site.', 'h-race', 'open') RETURNING id`)
    .get();

  let optOutChecks = 0;
  const racingDb = {
    prepare(query) {
      if (query.includes('FROM opt_out_domains')) {
        optOutChecks += 1;
        if (optOutChecks >= 2) {
          env.DB.sqlite
            .prepare(`INSERT OR IGNORE INTO opt_out_domains (domain, reason) VALUES ('race-rescan.example', 'owner_request')`)
            .run();
        }
      }
      return env.DB.prepare(query);
    },
    batch: env.DB.batch.bind(env.DB),
  };

  const res = await handleAdminApi(
    new Request(`${ORIGIN}/api/admin/appeals/${appeal.id}`, {
      method: 'PATCH',
      headers: adminHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ action: 'resolve_rescan' }),
    }),
    { ...env, DB: racingDb },
  );
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: 'opted_out' });
});


