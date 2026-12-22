export class InvalidUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidUrlError';
  }
}

export interface NormalizedTargetUrl {
  url: string;
  domain: string;
  origin: string;
}

const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function isValidIpv4(host: string): boolean {
  if (!IPV4_RE.test(host)) {
    return false;
  }
  const octets = host.split('.');
  return octets.every((part) => {
    const value = Number(part);
    return Number.isInteger(value) && value >= 0 && value <= 255;
  });
}

function isValidHost(host: string): boolean {
  if (!host) {
    return false;
  }
  if (host.startsWith('[') && host.endsWith(']')) {
    return host.length > 2;
  }
  if (isValidIpv4(host)) {
    return true;
  }
  if (host.length > 253 || !host.includes('.')) {
    return false;
  }
  const labels = host.split('.');
  return labels.every((label) => DNS_LABEL_RE.test(label));
}

function authorityContainsAt(raw: string): boolean {
  const schemeEnd = raw.indexOf('://');
  if (schemeEnd === -1) {
    return false;
  }
  const authority = raw.slice(schemeEnd + 3).split(/[/?#]/, 1)[0] ?? '';
  return authority.includes('@');
}

export function normalizeTargetUrl(input: string): NormalizedTargetUrl {
  if (typeof input !== 'string') {
    throw new InvalidUrlError('URL must be a string');
  }
  const trimmed = input.trim();
  if (!trimmed) {
    throw new InvalidUrlError('URL must not be empty');
  }
  if (authorityContainsAt(trimmed)) {
    throw new InvalidUrlError('URL credentials are not allowed');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new InvalidUrlError('Invalid URL syntax');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new InvalidUrlError(`Unsupported URL scheme: ${parsed.protocol}`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new InvalidUrlError('URL credentials are not allowed');
  }
  if (parsed.port !== '') {
    throw new InvalidUrlError(`Non-default port is not allowed: ${parsed.port}`);
  }

  let hostname = parsed.hostname.toLowerCase();
  if (!hostname.startsWith('[')) {
    if (hostname.endsWith('.')) {
      hostname = hostname.slice(0, -1);
    }
    // Strip repeated leading www. prefixes so normalization stays idempotent.
    hostname = hostname.replace(/^(?:www\.)+/, '');
  }

  if (!isValidHost(hostname)) {
    throw new InvalidUrlError(`Invalid host: ${parsed.hostname}`);
  }

  parsed.hostname = hostname;
  parsed.hash = '';

  return {
    url: parsed.toString(),
    domain: hostname,
    origin: parsed.origin,
  };
}
