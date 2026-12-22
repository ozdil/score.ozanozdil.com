import { defineConfig } from 'astro/config';
import tailwindcss from '@tailwindcss/vite';
import svelte from '@astrojs/svelte';
import cloudflare from '@astrojs/cloudflare';

export default defineConfig({
  site: 'https://score.ozanozdil.com',
  adapter: cloudflare({ imageService: 'passthrough', prerenderEnvironment: 'node' }),
  session: false,
  vite: {
    plugins: [tailwindcss()],
    // Processed <script> tags are never inlined and emit under /_astro/: strict CSP omits 'unsafe-inline',
    // and hashes of inlined scripts cannot be known before the build completes.
    build: {
      assetsInlineLimit: (dosya) => (/\.(m?js|ts)$/.test(dosya) ? false : undefined),
    },
  },
  integrations: [
    svelte(),
  ],
});
