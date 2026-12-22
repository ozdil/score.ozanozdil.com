// Post-build CSP audit (npm run test:istemci): verifies every emitted inline script in
// dist/client/**/*.html and dist/server/chunks/**/*.mjs has a matching sha256 hash in
// src/worker/csp-ozetleri.json, and flags unexpected inline Svelte event handlers.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ozet } from './csp-ozetleri.mjs';

const KOK = fileURLToPath(new URL('..', import.meta.url));
const kayitli = JSON.parse(readFileSync(join(KOK, 'src/worker/csp-ozetleri.json'), 'utf8'));
const izinli = new Set(kayitli.betik);
const CALISMAYAN = /type\s*=\s*\\?["'](application\/(ld\+)?json|text\/plain)\\?["']/i;

function dosyalar(dizin, uzanti) {
  if (!existsSync(dizin)) return [];
  const s = [];
  for (const ad of readdirSync(dizin)) {
    const y = join(dizin, ad);
    if (statSync(y).isDirectory()) s.push(...dosyalar(y, uzanti));
    else if (ad.endsWith(uzanti)) s.push(y);
  }
  return s;
}

const eksik = [];
let sayi = 0;
function denetle(govde, nitelik, yer) {
  if (/\bsrc\s*=/.test(nitelik) || CALISMAYAN.test(nitelik) || !govde.trim()) return;
  sayi++;
  if (!izinli.has(ozet(govde))) {
    eksik.push(`${yer}: ${govde.trim().slice(0, 60).replace(/\s+/g, ' ')}`);
  }
}

const clientHtml = dosyalar(join(KOK, 'dist/client'), '.html');
const serverChunks = dosyalar(join(KOK, 'dist/server/chunks'), '.mjs');

for (const f of clientHtml) {
  for (const m of readFileSync(f, 'utf8').matchAll(/<script(\s[^>]*)?>([\s\S]*?)<\/script>/g)) {
    denetle(m[2], m[1] || '', f.replace(KOK, ''));
  }
}

for (const f of serverChunks) {
  const metin = readFileSync(f, 'utf8');
  for (const m of metin.matchAll(/<script([\s$][^>]*)?>([\s\S]*?)<\\\/script>/g)) {
    if (m[2].includes('${')) continue;
    const satirBasi = metin.slice(metin.lastIndexOf('\n', m.index) + 1, m.index);
    if (/^\s*(\*|\/\/)/.test(satirBasi)) continue;
    const govde = m[2].replace(/\\([`$\\])/g, '$1');
    denetle(govde, m[1] || '', f.replace(KOK, ''));
  }
}

if (kayitli.olay.length === 0) {
  for (const f of [...clientHtml, ...serverChunks]) {
    if (readFileSync(f, 'utf8').includes('this.__e=event')) {
      eksik.push(`${f.replace(KOK, '')}: unexpected inline event handler (this.__e=event)`);
    }
  }
}

if (eksik.length) {
  console.error(
    `${eksik.length} inline script(s) missing from CSP hash list (run node scripts/csp-ozetleri.mjs):`,
  );
  for (const e of eksik) console.error('- ' + e);
  process.exit(1);
}
console.log(`csp: ${sayi} inline script(s) verified against hash list`);
