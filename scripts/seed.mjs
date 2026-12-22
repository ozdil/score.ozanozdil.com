#!/usr/bin/env node
// CLI seed loader calling POST /api/admin/sites/bulk.
// Usage: ADMIN_API_KEY=... node scripts/seed.mjs [--base-url=https://score.ozanozdil.com] [--file=data/seed-sites.json] [--enqueue]
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const args = process.argv.slice(2);
const baseUrlArg = args.find((a) => a.startsWith('--base-url='));
const fileArg = args.find((a) => a.startsWith('--file='));
const shouldEnqueue = args.includes('--enqueue');

const baseUrl = (baseUrlArg ? baseUrlArg.slice('--base-url='.length) : process.env.SCORE_BASE_URL || 'https://score.ozanozdil.com').replace(/\/+$/, '');
const filePath = resolve(fileArg ? fileArg.slice('--file='.length) : 'data/seed-sites.json');
const apiKey = (process.env.ADMIN_API_KEY || '').trim();

if (!apiKey) {
  console.error('Error: ADMIN_API_KEY environment variable is required.');
  process.exit(1);
}

const raw = await readFile(filePath, 'utf8');
const sites = JSON.parse(raw);
if (!Array.isArray(sites) || sites.length === 0) {
  console.error('Error: seed file must contain a non-empty JSON array.');
  process.exit(1);
}

const headers = {
  Authorization: `Bearer ${apiKey}`,
  'Content-Type': 'application/json',
};

const bulkRes = await fetch(`${baseUrl}/api/admin/sites/bulk`, {
  method: 'POST',
  headers,
  body: JSON.stringify({ sites }),
});

if (!bulkRes.ok) {
  console.error(`Bulk import failed: HTTP ${bulkRes.status} ${await bulkRes.text()}`);
  process.exit(1);
}

const bulkJson = await bulkRes.json();
console.log('Bulk import result:', JSON.stringify(bulkJson, null, 2));

if (shouldEnqueue) {
  const listRes = await fetch(`${baseUrl}/api/admin/sites`, { headers });
  if (!listRes.ok) {
    console.error(`Failed to list sites for enqueue: HTTP ${listRes.status}`);
    process.exit(1);
  }
  const listJson = await listRes.json();
  const rows = Array.isArray(listJson.sites) ? listJson.sites : [];
  let queued = 0;
  for (const site of rows) {
    if (site.status === 'removed' || site.status === 'paused') continue;
    const scanRes = await fetch(`${baseUrl}/api/admin/sites/${site.id}/scan?mode=queue`, {
      method: 'POST',
      headers,
    });
    if (scanRes.ok) {
      queued++;
    } else {
      console.error(`Queue failed for ${site.domain}: HTTP ${scanRes.status}`);
    }
  }
  console.log(`Enqueued ${queued} site(s).`);
}
