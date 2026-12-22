// CSP script hash generator (sha256) for score.ozanozdil.com.
// Scans (1) static `<script is:inline>` blocks inside `.astro` files under `src/`, and
// (2) Astro island/hydration directive prebuilt scripts (@astrojs/runtime or astro).
// Runs before build ("prebuild") and outputs src/worker/csp-ozetleri.json.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const KOK = fileURLToPath(new URL('..', import.meta.url));
const CALISMAYAN = /type\s*=\s*["'](application\/(ld\+)?json|text\/plain)["']/i;

// Normalize line endings to LF so hashes stay identical across CRLF/LF checkouts.
export const ozet = (metin) =>
  'sha256-' + createHash('sha256').update(metin.replace(/\r\n?/g, '\n'), 'utf8').digest('base64');

function dosyalariBul(dizin, uzanti) {
  if (!existsSync(dizin)) return [];
  const sonuc = [];
  for (const ad of readdirSync(dizin)) {
    const yol = join(dizin, ad);
    if (statSync(yol).isDirectory()) sonuc.push(...dosyalariBul(yol, uzanti));
    else if (ad.endsWith(uzanti)) sonuc.push(yol);
  }
  return sonuc.sort();
}

export function satirIciBetikler(hamKaynak, dosya = '') {
  const kaynak = hamKaynak
    .replace(/\r\n?/g, '\n')
    .replace(/^\s*---\n[\s\S]*?\n---\n/, (m) => ' '.repeat(m.length))
    .replace(/<!--[\s\S]*?-->/g, (m) => ' '.repeat(m.length));
  const betikler = [];
  const hatalar = [];
  let i = 0;
  while ((i = kaynak.indexOf('<script', i)) !== -1) {
    let j = i + 7;
    let derinlik = 0;
    let tirnak = '';
    for (; j < kaynak.length; j++) {
      const c = kaynak[j];
      if (tirnak) {
        if (c === tirnak) tirnak = '';
        continue;
      }
      if (c === '"' || c === "'") tirnak = c;
      else if (c === '{') derinlik++;
      else if (c === '}') derinlik--;
      else if (c === '>' && derinlik === 0) break;
    }
    const nitelik = kaynak.slice(i + 7, j);
    if (nitelik.trimEnd().endsWith('/')) {
      i = j + 1;
      continue;
    }
    const son = kaynak.indexOf('</script>', j);
    if (son === -1) break;
    const govde = kaynak.slice(j + 1, son);
    i = son + 9;
    if (!/^\s/.test(nitelik) && nitelik !== '') continue;
    if (!/\bis:inline\b/.test(nitelik) || /\bsrc\s*=/.test(nitelik) || CALISMAYAN.test(nitelik)) continue;
    if (!govde.trim()) continue;
    const degisken = nitelik.replace(/\{\.\.\.\{\s*blocking:\s*'render'\s*\}\s*\}/g, '');
    if (/[{}]/.test(degisken)) {
      hatalar.push(`${dosya}: dynamic attribute in inline script (${nitelik.trim()})`);
      continue;
    }
    betikler.push(govde);
  }
  return { betikler, hatalar };
}

export const SVELTE_OLAY = 'this.__e=event';
const SVELTE_OLAY_DESENI = /\son(?:load|error|abort|canplay|ended|loadeddata|loadedmetadata)\s*=\s*\{/;

export async function astroBetikleri() {
  const adlar = [
    'server/astro-island',
    'client/idle',
    'client/load',
    'client/media',
    'client/only',
    'client/visible',
  ];
  const metinler = [];
  for (const ad of adlar) {
    const yeniYol = join(KOK, 'node_modules/@astrojs/runtime/dist/internal', ad + '.prebuilt.js');
    const eskiYol = join(KOK, 'node_modules/astro/dist/runtime', ad + '.prebuilt.js');
    const yol = existsSync(yeniYol) ? yeniYol : eskiYol;
    if (existsSync(yol)) {
      metinler.push((await import(pathToFileURL(yol).href)).default);
    }
  }
  return metinler;
}

export async function ozetleriUret() {
  const tum = new Set();
  const hatalar = [];
  const srcDir = join(KOK, 'src');
  for (const dosya of dosyalariBul(srcDir, '.astro')) {
    const s = satirIciBetikler(readFileSync(dosya, 'utf8'), relative(KOK, dosya));
    s.betikler.forEach((b) => tum.add(ozet(b)));
    hatalar.push(...s.hatalar);
  }
  for (const b of await astroBetikleri()) tum.add(ozet(b));
  const olayGerekli = dosyalariBul(srcDir, '.svelte').some((f) =>
    SVELTE_OLAY_DESENI.test(readFileSync(f, 'utf8')),
  );
  return { ozetler: [...tum].sort(), olaylar: olayGerekli ? [ozet(SVELTE_OLAY)] : [], hatalar };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { ozetler, olaylar, hatalar } = await ozetleriUret();
  if (hatalar.length) {
    console.error(hatalar.join('\n'));
    process.exit(1);
  }
  writeFileSync(
    join(KOK, 'src/worker/csp-ozetleri.json'),
    JSON.stringify({ betik: ozetler, olay: olaylar }, null, 2) + '\n',
  );
  console.log(`csp-ozetleri: ${ozetler.length} hashes written`);
}
