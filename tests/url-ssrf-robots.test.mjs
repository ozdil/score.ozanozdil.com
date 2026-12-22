import assert from 'node:assert/strict';
import test from 'node:test';

import { InvalidUrlError, normalizeTargetUrl } from '../src/scanner/url.ts';
import { SsrfBlockedError, assertSafePublicUrl, safeFetchWithRedirects } from '../src/scanner/ssrf.ts';
import { isBlockedByRobotsTxt } from '../src/scanner/robots.ts';

test('normalizeTargetUrl canonicalizes case, www prefix, default port, and fragment', () => {
  const result = normalizeTargetUrl('https://WWW.Memurlar.NET:443/?a=1#top');
  assert.deepEqual(result, {
    url: 'https://memurlar.net/?a=1',
    domain: 'memurlar.net',
    origin: 'https://memurlar.net',
  });
});

test('normalizeTargetUrl strips trailing dot and default http port', () => {
  const result = normalizeTargetUrl('http://memurlar.net.:80/');
  assert.deepEqual(result, {
    url: 'http://memurlar.net/',
    domain: 'memurlar.net',
    origin: 'http://memurlar.net',
  });
});

test('normalizeTargetUrl preserves non-www subdomains and paths', () => {
  assert.deepEqual(normalizeTargetUrl('https://news.ycombinator.com'), {
    url: 'https://news.ycombinator.com/',
    domain: 'news.ycombinator.com',
    origin: 'https://news.ycombinator.com',
  });
  assert.deepEqual(normalizeTargetUrl('https://developer.mozilla.org/en-US/'), {
    url: 'https://developer.mozilla.org/en-US/',
    domain: 'developer.mozilla.org',
    origin: 'https://developer.mozilla.org',
  });
  assert.equal(normalizeTargetUrl('https://www2.example.com/').domain, 'www2.example.com');
});

test('normalizeTargetUrl is idempotent including repeated www prefixes', () => {
  const samples = [
    'https://WWW.Memurlar.NET:443/?a=1#top',
    'http://memurlar.net./',
    'https://www.www.example.com/path#frag',
    'https://news.ycombinator.com',
    'https://example.com/#',
  ];
  for (const input of samples) {
    const first = normalizeTargetUrl(input);
    const second = normalizeTargetUrl(first.url);
    assert.deepEqual(second, first);
  }
});

test('normalizeTargetUrl rejects invalid schemes, credentials, ports, and hosts', () => {
  const rejected = [
    '',
    '   ',
    'memurlar.net',
    'ftp://example.com',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'https://user:pass@example.com',
    'https://user@example.com',
    'https://@example.com',
    'https://example.com:8443/',
    'http://example.com:8080/',
    'http://example.com:443/',
    'https://example.com:80/',
    'https://localhost/',
    'https://www./',
    'https://www.com/',
    'https://-bad.example.com/',
    'https://bad-.example.com/',
    'https://a..b.example.com/',
    'https://memurlar.net../',
  ];
  for (const input of rejected) {
    assert.throws(() => normalizeTargetUrl(input), InvalidUrlError, `expected reject: ${input}`);
  }
});

test('assertSafePublicUrl allows public http/https URLs', () => {
  const allowed = [
    'https://example.com/',
    'http://news.ycombinator.com/news',
    'https://93.184.216.34/',
    'https://[2606:2800:220:1:248:1893:25c8:1946]/',
  ];
  for (const input of allowed) {
    const parsed = assertSafePublicUrl(input);
    assert.ok(parsed instanceof URL);
  }
});

test('assertSafePublicUrl blocks localhost, local/internal names, private/reserved IPv4, IPv6, and obfuscations', () => {
  const blocked = [
    // Brief mandatory cases
    'http://127.0.0.1/',
    'http://169.254.169.254/latest/meta-data',
    'http://10.0.0.1/',
    'http://172.16.0.5/',
    'http://192.168.1.1/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:169.254.169.254]/',
    'http://localhost/',
    'http://service.internal/',
    // Additional host & scheme & port protections
    'http://sub.localhost/',
    'http://printer.local/',
    'http://metadata.google.internal./',
    'http://metadata/',
    'ftp://example.com/',
    'https://user:pass@example.com/',
    'https://@example.com/',
    'https://example.com:8443/',
    // IPv4 edge ranges & obfuscated representations
    'http://0.0.0.0/',
    'http://0.1.2.3/',
    'http://100.64.0.1/',
    'http://100.127.255.254/',
    'http://172.31.255.255/',
    'http://224.0.0.1/',
    'http://240.0.0.1/',
    'http://255.255.255.255/',
    'http://2130706433/',
    'http://0x7f000001/',
    'http://0177.0.0.1/',
    'http://127.1/',
    // IPv6 special ranges & embedded IPv4
    'http://[::]/',
    'http://[::ffff:7f00:1]/',
    'http://[::ffff:a9fe:a9fe]/',
    'http://[::ffff:10.0.0.1]/',
    'http://[fc00::1]/',
    'http://[fd12:3456:789a::1]/',
    'http://[fe80::1]/',
    'http://[ff02::1]/',
    'http://[2001:db8::1]/',
    'http://[64:ff9b::127.0.0.1]/',
    'http://[2002:7f00:0001::]/',
  ];
  for (const input of blocked) {
    assert.throws(() => assertSafePublicUrl(input), SsrfBlockedError, `expected block: ${input}`);
  }
});

test('safeFetchWithRedirects rejects 302 redirect to metadata IP', async () => {
  const seen = [];
  const fakeFetch = async (input, init) => {
    seen.push({ url: String(input), redirect: init?.redirect });
    return new Response(null, {
      status: 302,
      headers: { location: 'http://169.254.169.254/' },
    });
  };

  await assert.rejects(
    () => safeFetchWithRedirects('https://public.example/', {}, fakeFetch),
    SsrfBlockedError,
  );
  assert.equal(seen.length, 1);
  assert.equal(seen[0].redirect, 'manual');
});

test('safeFetchWithRedirects tracks http->https upgrade and allows exactly maxHops redirects', async () => {
  const responses = [
    new Response(null, { status: 301, headers: { location: 'https://public.example/' } }),
    new Response(null, { status: 302, headers: { location: '/hop-2' } }),
    new Response(null, { status: 307, headers: { location: '/hop-3' } }),
    new Response(null, { status: 308, headers: { location: '/hop-4' } }),
    new Response(null, { status: 303, headers: { location: '/final' } }),
    new Response('ok', { status: 200 }),
  ];
  let idx = 0;
  const fakeFetch = async () => responses[idx++];

  const res = await safeFetchWithRedirects('http://public.example/', { redirect: 'follow' }, fakeFetch, 5);
  assert.equal(res.response.status, 200);
  assert.equal(res.finalUrl, 'https://public.example/final');
  assert.equal(res.upgradedToHttps, true);
  assert.deepEqual(res.redirectChain, [
    'https://public.example/',
    'https://public.example/hop-2',
    'https://public.example/hop-3',
    'https://public.example/hop-4',
    'https://public.example/final',
  ]);
});

test('safeFetchWithRedirects rejects redirect chains exceeding maxHops', async () => {
  let step = 0;
  const fakeFetch = async () => {
    step += 1;
    return new Response(null, {
      status: 302,
      headers: { location: `https://public.example/step-${step}` },
    });
  };

  await assert.rejects(
    () => safeFetchWithRedirects('https://public.example/', {}, fakeFetch, 5),
    SsrfBlockedError,
  );
  assert.equal(step, 6);
});

test('isBlockedByRobotsTxt ignores generic wildcard user-agent and honors explicit OzanScoreBot rules', () => {
  assert.equal(isBlockedByRobotsTxt('User-agent: *\nDisallow: /', '/'), false);
  assert.equal(isBlockedByRobotsTxt('User-agent: OzanScoreBot\nDisallow: /', '/'), true);
  assert.equal(isBlockedByRobotsTxt('User-agent: ozanscorebot\r\nDisallow: / # block bot', '/anything'), true);
  assert.equal(isBlockedByRobotsTxt('User-agent: OzanScoreBot\nDisallow: /private/', '/'), false);
  assert.equal(isBlockedByRobotsTxt('User-agent: OzanScoreBot\nDisallow: /private/', '/private/page'), true);
  assert.equal(
    isBlockedByRobotsTxt('User-agent: OzanScoreBot\nDisallow: /\nAllow: /public', '/public/article'),
    false,
  );
  assert.equal(
    isBlockedByRobotsTxt('User-agent: OzanScoreBot\nDisallow: /\nAllow: /public', '/other'),
    true,
  );
});

test('isBlockedByRobotsTxt handles grouped agents, wildcards, end anchors, tie-breaking, and multiple groups', () => {
  const grouped = [
    'User-agent: SomeOtherBot',
    'User-agent: OzanScoreBot',
    'Disallow: /*.pdf$',
    'Disallow: /a*b',
    'Allow: /a/safe/b',
    'Disallow: /exact$',
    '',
    'User-agent: *',
    'Disallow: /',
    '',
    'User-agent: OZANSCOREBOT',
    'Disallow: /second-group/',
    'Allow: /second-group/ok',
  ].join('\n');

  assert.equal(isBlockedByRobotsTxt(grouped, '/doc/report.pdf'), true);
  assert.equal(isBlockedByRobotsTxt(grouped, '/doc/report.pdf?download=1'), false);
  assert.equal(isBlockedByRobotsTxt(grouped, '/axby'), true);
  assert.equal(isBlockedByRobotsTxt(grouped, '/a/safe/b'), false);
  assert.equal(isBlockedByRobotsTxt(grouped, '/exact'), true);
  assert.equal(isBlockedByRobotsTxt(grouped, '/exact/more'), false);
  assert.equal(isBlockedByRobotsTxt(grouped, '/second-group/no'), true);
  assert.equal(isBlockedByRobotsTxt(grouped, '/second-group/ok'), false);
  assert.equal(isBlockedByRobotsTxt(grouped, '/unrelated'), false);

  // Tie between Allow and Disallow of equal length favors Allow
  assert.equal(isBlockedByRobotsTxt('User-agent: OzanScoreBot\nDisallow: /\nAllow: /', '/'), false);
  // Empty Disallow allows everything
  assert.equal(isBlockedByRobotsTxt('User-agent: OzanScoreBot\nDisallow:', '/'), false);
  // Prefix bot name does not match OzanScoreBot
  assert.equal(isBlockedByRobotsTxt('User-agent: OzanScoreBotExtra\nDisallow: /', '/'), false);
  // Custom botToken override
  assert.equal(isBlockedByRobotsTxt('User-agent: CustomBot\nDisallow: /x', '/x', 'CustomBot'), true);
  // Literal $ when not at end
  assert.equal(isBlockedByRobotsTxt('User-agent: OzanScoreBot\nDisallow: /a$b', '/a$bc'), true);
  assert.equal(isBlockedByRobotsTxt('User-agent: OzanScoreBot\nDisallow: /a$b', '/ab'), false);
});

test('isBlockedByRobotsTxt terminates User-agent groups on Crawl-delay and Sitemap directives', () => {
  const crawlDelaySeparated = [
    'User-agent: OzanScoreBot',
    'Crawl-delay: 10',
    '',
    'User-agent: SomeOtherBot',
    'Disallow: /',
  ].join('\n');
  assert.equal(isBlockedByRobotsTxt(crawlDelaySeparated, '/'), false);

  const sitemapSeparated = [
    'User-agent: OzanScoreBot',
    'Sitemap: https://example.com/sitemap.xml',
    '',
    'User-agent: SomeOtherBot',
    'Disallow: /',
  ].join('\n');
  assert.equal(isBlockedByRobotsTxt(sitemapSeparated, '/'), false);

  const sameGroupCrawlDelay = [
    'User-agent: OzanScoreBot',
    'Crawl-delay: 10',
    'Disallow: /',
  ].join('\n');
  assert.equal(isBlockedByRobotsTxt(sameGroupCrawlDelay, '/'), true);
});

