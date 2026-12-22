import assert from 'node:assert/strict';
import test from 'node:test';

import { nextSiteFailureState, nextSampleFailureState } from '../src/lib/grace.ts';
import { resolveLocale, t, getPenaltyLabel } from '../src/i18n/index.ts';
import { PENALTY_CAPS } from '../src/scoring/rubric.ts';

function collectLeaves(obj, prefix = '') {
  const entries = [];
  for (const [key, value] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      entries.push(...collectLeaves(value, path));
    } else {
      entries.push([path, value]);
    }
  }
  return entries;
}

test('nextSiteFailureState keeps valid score as stale for 2 transient failures then transitions on 3rd', () => {
  const f1 = nextSiteFailureState(
    { status: 'active', consecutiveFailures: 0, hasValidScore: true },
    'blocked_waf',
  );
  assert.deepEqual(f1, {
    status: 'stale',
    consecutiveFailures: 1,
    keepScore: true,
  });

  const f2 = nextSiteFailureState(
    { status: f1.status, consecutiveFailures: f1.consecutiveFailures, hasValidScore: true },
    'timeout',
  );
  assert.deepEqual(f2, {
    status: 'stale',
    consecutiveFailures: 2,
    keepScore: true,
  });

  const f3Waf = nextSiteFailureState(
    { status: f2.status, consecutiveFailures: f2.consecutiveFailures, hasValidScore: true },
    'blocked_waf',
  );
  assert.deepEqual(f3Waf, {
    status: 'blocked_waf',
    consecutiveFailures: 3,
    keepScore: false,
  });

  const f3Err = nextSiteFailureState(
    { status: f2.status, consecutiveFailures: f2.consecutiveFailures, hasValidScore: true },
    'error',
  );
  assert.deepEqual(f3Err, {
    status: 'error',
    consecutiveFailures: 3,
    keepScore: false,
  });

  const f3Timeout = nextSiteFailureState(
    { status: f2.status, consecutiveFailures: f2.consecutiveFailures, hasValidScore: true },
    'timeout',
  );
  assert.deepEqual(f3Timeout, {
    status: 'error',
    consecutiveFailures: 3,
    keepScore: false,
  });

  const recovered = nextSiteFailureState(
    { status: f3Waf.status, consecutiveFailures: f3Waf.consecutiveFailures, hasValidScore: false },
    'ok',
  );
  assert.deepEqual(recovered, {
    status: 'active',
    consecutiveFailures: 0,
    keepScore: false,
  });
});

test('nextSiteFailureState transitions immediately for non-transient or unscored outcomes', () => {
  const robots = nextSiteFailureState(
    { status: 'active', consecutiveFailures: 0, hasValidScore: true },
    'blocked_robots',
  );
  assert.deepEqual(robots, {
    status: 'blocked_robots',
    consecutiveFailures: 0,
    keepScore: false,
  });

  const paywall = nextSiteFailureState(
    { status: 'active', consecutiveFailures: 1, hasValidScore: true },
    'paywall',
  );
  assert.deepEqual(paywall, {
    status: 'paywall',
    consecutiveFailures: 0,
    keepScore: false,
  });

  const loginWall = nextSiteFailureState(
    { status: 'active', consecutiveFailures: 0, hasValidScore: true },
    'login_wall',
  );
  assert.deepEqual(loginWall, {
    status: 'paywall',
    consecutiveFailures: 0,
    keepScore: false,
  });

  const pendingWaf = nextSiteFailureState(
    { status: 'pending', consecutiveFailures: 0, hasValidScore: false },
    'blocked_waf',
  );
  assert.deepEqual(pendingWaf, {
    status: 'blocked_waf',
    consecutiveFailures: 1,
    keepScore: false,
  });

  const removedStaysRemoved = nextSiteFailureState(
    { status: 'removed', consecutiveFailures: 0, hasValidScore: false },
    'ok',
  );
  assert.deepEqual(removedStaysRemoved, {
    status: 'removed',
    consecutiveFailures: 0,
    keepScore: false,
  });
});

test('nextSampleFailureState holds previous sample score for 2 transient failures then stops and alerts', () => {
  const f1 = nextSampleFailureState(0, 'error');
  assert.deepEqual(f1, {
    sampleFailures: 1,
    holdPreviousSampleScore: true,
    shouldAlert: false,
  });

  const f2 = nextSampleFailureState(f1.sampleFailures, 'blocked_waf');
  assert.deepEqual(f2, {
    sampleFailures: 2,
    holdPreviousSampleScore: true,
    shouldAlert: false,
  });

  const f3 = nextSampleFailureState(f2.sampleFailures, 'timeout');
  assert.deepEqual(f3, {
    sampleFailures: 3,
    holdPreviousSampleScore: false,
    shouldAlert: true,
  });

  const ok = nextSampleFailureState(f3.sampleFailures, 'ok');
  assert.deepEqual(ok, {
    sampleFailures: 0,
    holdPreviousSampleScore: false,
    shouldAlert: false,
  });

  const robots = nextSampleFailureState(1, 'blocked_robots');
  assert.deepEqual(robots, {
    sampleFailures: 0,
    holdPreviousSampleScore: false,
    shouldAlert: false,
  });
});

test('resolveLocale applies query param > cookie > Accept-Language > en precedence', () => {
  assert.equal(
    resolveLocale(
      new URL('https://score.ozanozdil.com/?lang=tr'),
      'lang=en',
      'en-US,en;q=0.9',
    ),
    'tr',
  );
  assert.equal(
    resolveLocale(
      new URL('https://score.ozanozdil.com/?lang=en'),
      'lang=tr',
      'tr-TR,tr;q=0.9',
    ),
    'en',
  );
  assert.equal(
    resolveLocale(
      new URL('https://score.ozanozdil.com/?lang=de'),
      'foo=1; lang=tr; bar=2',
      'en-US',
    ),
    'tr',
  );
  assert.equal(
    resolveLocale(
      new URL('https://score.ozanozdil.com/'),
      'lang=en',
      'tr-TR,tr;q=0.9',
    ),
    'en',
  );
  assert.equal(
    resolveLocale(
      new URL('https://score.ozanozdil.com/'),
      'lang=invalid',
      'tr-TR,tr;q=0.9',
    ),
    'tr',
  );
  assert.equal(
    resolveLocale(new URL('https://score.ozanozdil.com/'), null, 'tr-TR,tr;q=0.9'),
    'tr',
  );
  assert.equal(
    resolveLocale(new URL('https://score.ozanozdil.com/'), null, 'fr-FR'),
    'en',
  );
  assert.equal(
    resolveLocale(
      new URL('https://score.ozanozdil.com/'),
      null,
      'en-US;q=0.5,tr;q=0.9',
    ),
    'tr',
  );
  assert.equal(
    resolveLocale(
      new URL('https://score.ozanozdil.com/'),
      null,
      'tr;q=0,en;q=0.8',
    ),
    'en',
  );
  assert.equal(
    resolveLocale(new URL('https://score.ozanozdil.com/'), null, null),
    'en',
  );
});

test('EN and TR dictionaries have identical non-empty keys and cover all rubric penalties', () => {
  const enDict = t('en');
  const trDict = t('tr');

  const enLeaves = collectLeaves(enDict);
  const trLeaves = collectLeaves(trDict);

  assert.deepEqual(
    enLeaves.map(([k]) => k).sort(),
    trLeaves.map(([k]) => k).sort(),
  );

  for (const [key, value] of [...enLeaves, ...trLeaves]) {
    assert.equal(typeof value, 'string', `Expected string at ${key}`);
    assert.ok(value.trim().length > 0, `Expected non-empty translation at ${key}`);
  }

  for (const [category, codes] of Object.entries(PENALTY_CAPS)) {
    for (const code of Object.keys(codes)) {
      const labelKey = `penalty.${category}.${code}`;
      assert.notEqual(getPenaltyLabel(enDict, labelKey), labelKey, `Missing EN ${labelKey}`);
      assert.notEqual(getPenaltyLabel(trDict, labelKey), labelKey, `Missing TR ${labelKey}`);
    }
  }

  assert.equal(getPenaltyLabel(enDict, 'penalty.unknown.missing'), 'penalty.unknown.missing');
  assert.equal(trDict.theme.toLight, 'Açık temaya geç');
  assert.equal(trDict.theme.toDark, 'Koyu temaya geç');
  assert.equal(trDict.theme.toggle, 'Tema değiştir');
});
