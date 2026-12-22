export class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfBlockedError';
  }
}

export interface SafeFetchResult {
  response: Response;
  finalUrl: string;
  redirectChain: string[];
  upgradedToHttps: boolean;
}

const IPV4_QUAD_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const HEX_GROUP_RE = /^[0-9a-f]{1,4}$/i;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function authorityContainsAt(raw: string): boolean {
  const schemeEnd = raw.indexOf('://');
  if (schemeEnd === -1) {
    return false;
  }
  const authority = raw.slice(schemeEnd + 3).split(/[/?#]/, 1)[0] ?? '';
  return authority.includes('@');
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const match = IPV4_QUAD_RE.exec(host);
  if (!match) {
    return null;
  }
  const a = Number(match[1]);
  const b = Number(match[2]);
  const c = Number(match[3]);
  const d = Number(match[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) {
    return null;
  }
  return [a, b, c, d];
}

function isBlockedIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8 (unspecified / "this network")
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved & broadcast
  return false;
}

function parseIpv6Segment(segment: string, allowTrailingIpv4: boolean): number[] | null {
  if (!segment) {
    return [];
  }
  const parts = segment.split(':');
  const groups: number[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part.includes('.')) {
      if (!allowTrailingIpv4 || i !== parts.length - 1) {
        return null;
      }
      const ipv4 = parseIpv4Octets(part);
      if (!ipv4) {
        return null;
      }
      groups.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
    } else if (HEX_GROUP_RE.test(part)) {
      groups.push(parseInt(part, 16));
    } else {
      return null;
    }
  }
  return groups;
}

function parseIpv6Hextets(addr: string): number[] | null {
  if (!addr || addr.includes('%')) {
    return null;
  }
  const halves = addr.split('::');
  if (halves.length > 2) {
    return null;
  }
  if (halves.length === 1) {
    const full = parseIpv6Segment(halves[0], true);
    return full && full.length === 8 ? full : null;
  }
  const left = parseIpv6Segment(halves[0], false);
  const right = parseIpv6Segment(halves[1], true);
  if (!left || !right || left.length + right.length >= 8) {
    return null;
  }
  const zeros = new Array<number>(8 - left.length - right.length).fill(0);
  return [...left, ...zeros, ...right];
}

function isEmbeddedIpv4Blocked(hi: number, lo: number): boolean {
  return isBlockedIpv4([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
}

function isBlockedIpv6(h: readonly number[]): boolean {
  const firstFiveZero = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;
  const firstFourZero = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0;

  // ::/96 covers :: (unspecified), ::1 (loopback), and deprecated IPv4-compatible addresses.
  if (firstFiveZero && h[5] === 0) return true;

  // ::ffff:0:0/96 (IPv4-mapped IPv6; WHATWG URL normalizes dotted form to hex).
  if (firstFiveZero && h[5] === 0xffff) {
    return isEmbeddedIpv4Blocked(h[6], h[7]);
  }

  // ::ffff:0:0:0/96 (RFC 2765 IPv4-translated).
  if (firstFourZero && h[4] === 0xffff && h[5] === 0) {
    return isEmbeddedIpv4Blocked(h[6], h[7]);
  }

  // 64:ff9b::/96 (NAT64 well-known prefix).
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    return isEmbeddedIpv4Blocked(h[6], h[7]);
  }

  // 2002::/16 (6to4 embedding IPv4 in hextets 1 and 2).
  if (h[0] === 0x2002) {
    return isEmbeddedIpv4Blocked(h[1], h[2]);
  }

  // 2001:db8::/32 (documentation).
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true;

  // fc00::/7 (unique local addresses).
  if ((h[0] & 0xfe00) === 0xfc00) return true;

  // fe80::/10 (link-local).
  if ((h[0] & 0xffc0) === 0xfe80) return true;

  // fec0::/10 (deprecated site-local).
  if ((h[0] & 0xffc0) === 0xfec0) return true;

  // ff00::/8 (multicast).
  if ((h[0] & 0xff00) === 0xff00) return true;

  return false;
}

function isBlockedHostname(host: string): boolean {
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa')) {
    return true;
  }
  return !host.includes('.');
}

export function assertSafePublicUrl(rawUrl: string): URL {
  if (typeof rawUrl !== 'string') {
    throw new SsrfBlockedError('URL must be a string');
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new SsrfBlockedError('URL must not be empty');
  }
  if (authorityContainsAt(trimmed)) {
    throw new SsrfBlockedError('URL credentials are not allowed');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SsrfBlockedError('Invalid URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SsrfBlockedError(`Blocked URL scheme: ${parsed.protocol}`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new SsrfBlockedError('URL credentials are not allowed');
  }
  if (parsed.port !== '') {
    throw new SsrfBlockedError(`Blocked non-default port: ${parsed.port}`);
  }

  const rawHost = parsed.hostname.toLowerCase();
  if (rawHost.startsWith('[') && rawHost.endsWith(']')) {
    const hextets = parseIpv6Hextets(rawHost.slice(1, -1));
    if (!hextets || isBlockedIpv6(hextets)) {
      throw new SsrfBlockedError(`Blocked IPv6 host: ${rawHost}`);
    }
    return parsed;
  }

  const host = rawHost.replace(/\.+$/, '');
  const ipv4 = parseIpv4Octets(host);
  if (ipv4) {
    if (isBlockedIpv4(ipv4)) {
      throw new SsrfBlockedError(`Blocked IPv4 host: ${host}`);
    }
    return parsed;
  }

  if (isBlockedHostname(host)) {
    throw new SsrfBlockedError(`Blocked host: ${rawHost}`);
  }

  return parsed;
}

async function cancelResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Ignore cancellation failures on redirected intermediate responses.
  }
}

export async function safeFetchWithRedirects(
  url: string,
  init: RequestInit = {},
  fetchImpl: typeof fetch = fetch,
  maxHops = 5,
): Promise<SafeFetchResult> {
  if (!Number.isInteger(maxHops) || maxHops < 0) {
    throw new RangeError('maxHops must be a non-negative integer');
  }

  const initialUrl = assertSafePublicUrl(url);
  let currentUrl = initialUrl;
  const redirectChain: string[] = [];

  while (true) {
    // Force manual redirect handling so every Location hop is re-validated.
    const response = await fetchImpl(currentUrl.toString(), {
      ...init,
      redirect: 'manual',
    });

    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get('location');
      if (!location) {
        return {
          response,
          finalUrl: currentUrl.toString(),
          redirectChain,
          upgradedToHttps: initialUrl.protocol === 'http:' && currentUrl.protocol === 'https:',
        };
      }

      if (redirectChain.length >= maxHops) {
        await cancelResponseBody(response);
        throw new SsrfBlockedError(`Too many redirects (max ${maxHops})`);
      }

      let resolvedNext: string;
      try {
        resolvedNext = new URL(location, currentUrl).toString();
      } catch {
        await cancelResponseBody(response);
        throw new SsrfBlockedError('Invalid redirect Location header');
      }

      let nextUrl: URL;
      try {
        nextUrl = assertSafePublicUrl(resolvedNext);
      } catch (err) {
        await cancelResponseBody(response);
        throw err;
      }

      await cancelResponseBody(response);
      redirectChain.push(nextUrl.toString());
      currentUrl = nextUrl;
      continue;
    }

    return {
      response,
      finalUrl: currentUrl.toString(),
      redirectChain,
      upgradedToHttps: initialUrl.protocol === 'http:' && currentUrl.protocol === 'https:',
    };
  }
}
