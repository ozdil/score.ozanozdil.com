import assert from 'node:assert/strict';
import test from 'node:test';

import { verifyAdminRequest } from '../src/worker/auth.ts';
import { verifyTurnstileToken, hashIpAddress } from '../src/worker/turnstile.ts';
import { yeniNonce, cspBasligi } from '../src/worker/csp.ts';
import { satirIciBetikler } from '../scripts/csp-ozetleri.mjs';

const TEAM_DOMAIN = 'ozdil.cloudflareaccess.com';
const AUD = 'test-access-aud-12345';
const KID = 'test-kid-1';
const ADMIN_KEY = 'super-secret-admin-api-key-v1';

function toBase64Url(input) {
  const bytes = input instanceof Uint8Array ? input : new TextEncoder().encode(input);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const keyPair = await crypto.subtle.generateKey(
  {
    name: 'RSASSA-PKCS1-v1_5',
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: 'SHA-256',
  },
  true,
  ['sign', 'verify'],
);

const publicJwk = {
  ...(await crypto.subtle.exportKey('jwk', keyPair.publicKey)),
  kid: KID,
  use: 'sig',
  alg: 'RS256',
};

async function signJwt(payload, headerOverrides = {}) {
  const header = { alg: 'RS256', typ: 'JWT', kid: KID, ...headerOverrides };
  const encodedHeader = toBase64Url(JSON.stringify(header));
  const encodedPayload = toBase64Url(JSON.stringify(payload));
  const signingInput = new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`);
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: 'RSASSA-PKCS1-v1_5' }, keyPair.privateKey, signingInput),
  );
  return `${encodedHeader}.${encodedPayload}.${toBase64Url(signature)}`;
}

function makeJwksFetch(keys = [publicJwk], status = 200) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: String(url), init });
    if (status !== 200) {
      return new Response('error', { status });
    }
    return new Response(JSON.stringify({ keys }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { fn, calls };
}

function basePayload(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: `https://${TEAM_DOMAIN}`,
    aud: [AUD],
    email: 'ozan@ozanozdil.com',
    iat: now - 30,
    nbf: now - 30,
    exp: now + 300,
    ...overrides,
  };
}

function parseCspDirectives(csp) {
  const map = new Map();
  for (const part of csp.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const spaceIdx = trimmed.indexOf(' ');
    if (spaceIdx === -1) {
      map.set(trimmed, '');
    } else {
      map.set(trimmed.slice(0, spaceIdx), trimmed.slice(spaceIdx + 1).trim());
    }
  }
  return map;
}

test('verifyAdminRequest: valid Cloudflare Access JWT passes and normalizes team domain', async () => {
  const jwt = await signJwt(basePayload());
  const jwks = makeJwksFetch();
  const req = new Request('https://score.ozanozdil.com/api/admin/stats', {
    headers: { 'Cf-Access-Jwt-Assertion': jwt },
  });
  const res = await verifyAdminRequest(
    req,
    {
      ACCESS_TEAM_DOMAIN: `https://${TEAM_DOMAIN}/`,
      ACCESS_AUD: AUD,
    },
    jwks.fn,
  );
  assert.deepEqual(res, { ok: true, via: 'access', email: 'ozan@ozanozdil.com' });
  assert.equal(jwks.calls.length, 1);
  assert.equal(jwks.calls[0].url, `https://${TEAM_DOMAIN}/cdn-cgi/access/certs`);
});

test('verifyAdminRequest: accepts CF_Authorization cookie and string aud claim', async () => {
  const jwt = await signJwt(basePayload({ aud: AUD, email: undefined }));
  const jwks = makeJwksFetch();
  const req = new Request('https://score.ozanozdil.com/admin', {
    headers: { Cookie: `lang=tr; CF_Authorization=${jwt}; theme=dark` },
  });
  const res = await verifyAdminRequest(
    req,
    { ACCESS_TEAM_DOMAIN: TEAM_DOMAIN, ACCESS_AUD: AUD },
    jwks.fn,
  );
  assert.deepEqual(res, { ok: true, via: 'access' });
});

test('verifyAdminRequest: expired, not-yet-valid, wrong aud, wrong iss, tampered JWT return 403', async () => {
  const now = Math.floor(Date.now() / 1000);
  const env = { ACCESS_TEAM_DOMAIN: TEAM_DOMAIN, ACCESS_AUD: AUD };
  const jwks = makeJwksFetch();

  const expired = await signJwt(basePayload({ exp: now - 10 }));
  assert.deepEqual(
    await verifyAdminRequest(
      new Request('https://score.ozanozdil.com/api/admin', {
        headers: { 'Cf-Access-Jwt-Assertion': expired },
      }),
      env,
      jwks.fn,
    ),
    { ok: false, status: 403 },
  );

  const futureNbf = await signJwt(basePayload({ nbf: now + 60 }));
  assert.deepEqual(
    await verifyAdminRequest(
      new Request('https://score.ozanozdil.com/api/admin', {
        headers: { 'Cf-Access-Jwt-Assertion': futureNbf },
      }),
      env,
      jwks.fn,
    ),
    { ok: false, status: 403 },
  );

  const wrongAud = await signJwt(basePayload({ aud: ['other-aud'] }));
  assert.deepEqual(
    await verifyAdminRequest(
      new Request('https://score.ozanozdil.com/api/admin', {
        headers: { 'Cf-Access-Jwt-Assertion': wrongAud },
      }),
      env,
      jwks.fn,
    ),
    { ok: false, status: 403 },
  );

  const wrongIss = await signJwt(basePayload({ iss: 'https://evil.cloudflareaccess.com' }));
  assert.deepEqual(
    await verifyAdminRequest(
      new Request('https://score.ozanozdil.com/api/admin', {
        headers: { 'Cf-Access-Jwt-Assertion': wrongIss },
      }),
      env,
      jwks.fn,
    ),
    { ok: false, status: 403 },
  );

  const validJwt = await signJwt(basePayload({ email: 'ozan@ozanozdil.com' }));
  const [h, , s] = validJwt.split('.');
  const tamperedPayload = toBase64Url(JSON.stringify(basePayload({ email: 'attacker@evil.test' })));
  const tamperedJwt = `${h}.${tamperedPayload}.${s}`;
  assert.deepEqual(
    await verifyAdminRequest(
      new Request('https://score.ozanozdil.com/api/admin', {
        headers: { 'Cf-Access-Jwt-Assertion': tamperedJwt },
      }),
      env,
      jwks.fn,
    ),
    { ok: false, status: 403 },
  );

  const badAlg = await signJwt(basePayload(), { alg: 'HS256' });
  assert.deepEqual(
    await verifyAdminRequest(
      new Request('https://score.ozanozdil.com/api/admin', {
        headers: { 'Cf-Access-Jwt-Assertion': badAlg },
      }),
      env,
      jwks.fn,
    ),
    { ok: false, status: 403 },
  );
});

test('verifyAdminRequest: fails closed (403) on missing config, invalid team domain, unknown kid, or JWKS failure', async () => {
  const jwt = await signJwt(basePayload());
  const makeReq = () =>
    new Request('https://score.ozanozdil.com/api/admin', {
      headers: { 'Cf-Access-Jwt-Assertion': jwt },
    });

  const jwksOk = makeJwksFetch();
  assert.deepEqual(await verifyAdminRequest(makeReq(), { ACCESS_AUD: AUD }, jwksOk.fn), {
    ok: false,
    status: 403,
  });
  assert.deepEqual(
    await verifyAdminRequest(makeReq(), { ACCESS_TEAM_DOMAIN: TEAM_DOMAIN }, jwksOk.fn),
    { ok: false, status: 403 },
  );
  assert.deepEqual(
    await verifyAdminRequest(
      makeReq(),
      { ACCESS_TEAM_DOMAIN: `http://${TEAM_DOMAIN}`, ACCESS_AUD: AUD },
      jwksOk.fn,
    ),
    { ok: false, status: 403 },
  );
  assert.deepEqual(
    await verifyAdminRequest(
      makeReq(),
      { ACCESS_TEAM_DOMAIN: `${TEAM_DOMAIN}/path`, ACCESS_AUD: AUD },
      jwksOk.fn,
    ),
    { ok: false, status: 403 },
  );
  assert.equal(jwksOk.calls.length, 0);

  const unknownKid = await signJwt(basePayload(), { kid: 'unknown-kid' });
  assert.deepEqual(
    await verifyAdminRequest(
      new Request('https://score.ozanozdil.com/api/admin', {
        headers: { 'Cf-Access-Jwt-Assertion': unknownKid },
      }),
      { ACCESS_TEAM_DOMAIN: TEAM_DOMAIN, ACCESS_AUD: AUD },
      makeJwksFetch().fn,
    ),
    { ok: false, status: 403 },
  );

  assert.deepEqual(
    await verifyAdminRequest(
      makeReq(),
      { ACCESS_TEAM_DOMAIN: TEAM_DOMAIN, ACCESS_AUD: AUD },
      makeJwksFetch([], 500).fn,
    ),
    { ok: false, status: 403 },
  );

  assert.deepEqual(
    await verifyAdminRequest(
      makeReq(),
      { ACCESS_TEAM_DOMAIN: TEAM_DOMAIN, ACCESS_AUD: AUD },
      async () => {
        throw new Error('network down');
      },
    ),
    { ok: false, status: 403 },
  );
});

test('verifyAdminRequest: ADMIN_API_KEY Bearer handling and missing credentials', async () => {
  const validJwt = await signJwt(basePayload());
  let fetchCalled = false;
  const noFetch = async () => {
    fetchCalled = true;
    throw new Error('fetch should not be called');
  };
  const env = {
    ADMIN_API_KEY: ADMIN_KEY,
    ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
    ACCESS_AUD: AUD,
  };

  assert.deepEqual(
    await verifyAdminRequest(
      new Request('https://score.ozanozdil.com/api/admin', {
        headers: { Authorization: `Bearer ${ADMIN_KEY}` },
      }),
      env,
      noFetch,
    ),
    { ok: true, via: 'api_key' },
  );
  assert.deepEqual(
    await verifyAdminRequest(
      new Request('https://score.ozanozdil.com/api/admin', {
        headers: { Authorization: `bearer ${ADMIN_KEY}` },
      }),
      env,
      noFetch,
    ),
    { ok: true, via: 'api_key' },
  );

  // Wrong key returns 401 immediately even when a valid Access JWT is present.
  assert.deepEqual(
    await verifyAdminRequest(
      new Request('https://score.ozanozdil.com/api/admin', {
        headers: {
          Authorization: 'Bearer wrong-key',
          'Cf-Access-Jwt-Assertion': validJwt,
        },
      }),
      env,
      noFetch,
    ),
    { ok: false, status: 401 },
  );

  // Empty Bearer token returns 401 without falling through.
  assert.deepEqual(
    await verifyAdminRequest(
      new Request('https://score.ozanozdil.com/api/admin', {
        headers: {
          Authorization: 'Bearer ',
          'Cf-Access-Jwt-Assertion': validJwt,
        },
      }),
      env,
      noFetch,
    ),
    { ok: false, status: 401 },
  );

  // Missing both Bearer and Access JWT returns 401.
  assert.deepEqual(
    await verifyAdminRequest(new Request('https://score.ozanozdil.com/api/admin'), env, noFetch),
    { ok: false, status: 401 },
  );
  assert.equal(fetchCalled, false);
});

test('verifyTurnstileToken: skips network for empty inputs and fails closed on errors', async () => {
  let called = false;
  const neverFetch = async () => {
    called = true;
    throw new Error('must not call fetch');
  };

  assert.equal(await verifyTurnstileToken(null, '1.2.3.4', 'secret', neverFetch), false);
  assert.equal(await verifyTurnstileToken('', '1.2.3.4', 'secret', neverFetch), false);
  assert.equal(await verifyTurnstileToken('   ', '1.2.3.4', 'secret', neverFetch), false);
  assert.equal(await verifyTurnstileToken('tok', '1.2.3.4', '', neverFetch), false);
  assert.equal(called, false);

  let captured;
  const okFetch = async (url, init) => {
    captured = { url: String(url), init };
    return new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  assert.equal(await verifyTurnstileToken('tok-123', '203.0.113.5', 'sec-456', okFetch), true);
  assert.equal(captured.url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
  assert.equal(captured.init.method, 'POST');
  const sent = new URLSearchParams(String(captured.init.body));
  assert.equal(sent.get('secret'), 'sec-456');
  assert.equal(sent.get('response'), 'tok-123');
  assert.equal(sent.get('remoteip'), '203.0.113.5');

  const failFetch = async () =>
    new Response(JSON.stringify({ success: false, 'error-codes': ['invalid-input-response'] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  assert.equal(await verifyTurnstileToken('bad-tok', null, 'sec-456', failFetch), false);

  const errFetch = async () => new Response('boom', { status: 502 });
  assert.equal(await verifyTurnstileToken('tok', null, 'sec-456', errFetch), false);

  const throwFetch = async () => {
    throw new Error('timeout');
  };
  assert.equal(await verifyTurnstileToken('tok', null, 'sec-456', throwFetch), false);
});

test('hashIpAddress: returns unknown for empty inputs, hashes canonically, and separates salts', async () => {
  assert.equal(await hashIpAddress(null, 'salt-a'), 'unknown');
  assert.equal(await hashIpAddress('', 'salt-a'), 'unknown');
  assert.equal(await hashIpAddress('   ', 'salt-a'), 'unknown');

  const ip = '203.0.113.42';
  const h1 = await hashIpAddress(ip, 'salt-a');
  const h2 = await hashIpAddress(ip, 'salt-b');
  const h3 = await hashIpAddress(' 2001:DB8::1 ', 'salt-a');
  const h4 = await hashIpAddress('2001:db8::1', 'salt-a');

  assert.match(h1, /^[0-9a-f]{64}$/);
  assert.ok(!h1.includes(ip));
  assert.notEqual(h1, h2);
  assert.equal(h3, h4);
});

test('yeniNonce and cspBasligi: strict CSP without unsafe-inline and opt-in Turnstile origins', () => {
  const n1 = yeniNonce();
  const n2 = yeniNonce();
  assert.ok(n1.length >= 16);
  assert.notEqual(n1, n2);

  const baseCsp = cspBasligi(n1);
  const base = parseCspDirectives(baseCsp);
  assert.ok(base.get('script-src')?.includes(`'nonce-${n1}'`));
  assert.ok(!base.get('script-src')?.includes("'unsafe-inline'"));
  assert.ok(!baseCsp.includes('challenges.cloudflare.com'));
  assert.ok(!baseCsp.includes('youtube-nocookie.com'));
  assert.equal(base.get('frame-ancestors'), "'none'");
  assert.equal(base.get('object-src'), "'none'");
  assert.equal(base.get('base-uri'), "'none'");
  assert.equal(base.get('form-action'), "'self' mailto:");
  assert.ok(base.has('upgrade-insecure-requests'));

  const turnstileCsp = cspBasligi(n2, true);
  const withTs = parseCspDirectives(turnstileCsp);
  assert.ok(withTs.get('script-src')?.includes(`'nonce-${n2}'`));
  assert.ok(!withTs.get('script-src')?.includes("'unsafe-inline'"));
  assert.ok(withTs.get('script-src')?.includes('https://challenges.cloudflare.com'));
  assert.ok(withTs.get('frame-src')?.includes('https://challenges.cloudflare.com'));
  assert.ok(withTs.get('connect-src')?.includes('https://challenges.cloudflare.com'));
});

test('hashIpAddress: throws on empty or whitespace salt', async () => {
  await assert.rejects(() => hashIpAddress('203.0.113.42', ''), /IP hash salt must be non-empty/);
  await assert.rejects(
    () => hashIpAddress('203.0.113.42', '   '),
    /IP hash salt must be non-empty/,
  );
  await assert.rejects(() => hashIpAddress(null, ''), /IP hash salt must be non-empty/);
});

test('verifyAdminRequest: throttles outbound JWKS refreshes per domain on unknown kid and failures', async () => {
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  let fakeNow = originalNow();
  Date.now = () => fakeNow;

  try {
    const unknownDomain = 'cooldown-unknown.cloudflareaccess.com';
    const failDomain = 'cooldown-fail.cloudflareaccess.com';
    let rotated = false;
    let unknownCalls = 0;
    let failCalls = 0;

    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes(unknownDomain)) {
        unknownCalls++;
        const keys = rotated ? [publicJwk, { ...publicJwk, kid: 'rotated-kid' }] : [publicJwk];
        return new Response(JSON.stringify({ keys }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (target.includes(failDomain)) {
        failCalls++;
        return new Response('unavailable', { status: 503 });
      }
      throw new Error(`unexpected fetch: ${target}`);
    };

    const rotatedJwt = await signJwt(
      basePayload({ iss: `https://${unknownDomain}` }),
      { kid: 'rotated-kid' },
    );
    const makeReq = (jwt) =>
      new Request('https://score.ozanozdil.com/api/admin', {
        headers: { 'Cf-Access-Jwt-Assertion': jwt },
      });

    // First unknown kid fetches JWKS once.
    assert.deepEqual(
      await verifyAdminRequest(makeReq(rotatedJwt), {
        ACCESS_TEAM_DOMAIN: unknownDomain,
        ACCESS_AUD: AUD,
      }),
      { ok: false, status: 403 },
    );
    assert.equal(unknownCalls, 1);

    // Repeated unknown kid within 30s cooldown does not refetch.
    assert.deepEqual(
      await verifyAdminRequest(makeReq(rotatedJwt), {
        ACCESS_TEAM_DOMAIN: unknownDomain,
        ACCESS_AUD: AUD,
      }),
      { ok: false, status: 403 },
    );
    assert.equal(unknownCalls, 1);

    // After 30s cooldown elapses, JWKS refreshes and picks up rotated kid.
    rotated = true;
    fakeNow += 31_000;
    assert.deepEqual(
      await verifyAdminRequest(makeReq(rotatedJwt), {
        ACCESS_TEAM_DOMAIN: unknownDomain,
        ACCESS_AUD: AUD,
      }),
      { ok: true, via: 'access', email: 'ozan@ozanozdil.com' },
    );
    assert.equal(unknownCalls, 2);

    // Failed fetch also honors the 30s cooldown.
    const failJwt = await signJwt(basePayload({ iss: `https://${failDomain}` }));
    assert.deepEqual(
      await verifyAdminRequest(makeReq(failJwt), {
        ACCESS_TEAM_DOMAIN: failDomain,
        ACCESS_AUD: AUD,
      }),
      { ok: false, status: 403 },
    );
    assert.deepEqual(
      await verifyAdminRequest(makeReq(failJwt), {
        ACCESS_TEAM_DOMAIN: failDomain,
        ACCESS_AUD: AUD,
      }),
      { ok: false, status: 403 },
    );
    assert.equal(failCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
    Date.now = originalNow;
  }
});

test('satirIciBetikler: skips external src scripts and empty inline script bodies', () => {
  const source = [
    '<script is:inline src="/vendor/widget.js"></script>',
    '<script is:inline>   \n\t  </script>',
    '<script is:inline></script>',
    '<script is:inline>console.log("ok");</script>',
  ].join('\n');
  const result = satirIciBetikler(source, 'test.astro');
  assert.deepEqual(result.hatalar, []);
  assert.deepEqual(result.betikler, ['console.log("ok");']);
});
