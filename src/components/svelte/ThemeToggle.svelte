<script lang="ts">
  // Açık / koyu tema düğmesi. İlk tema BaseLayout'taki satır içi betikle
  // uygulanır; bu ada seçimi <meta name="color-scheme">, sekmeler arası storage
  // olayı ve cihazın sistem tercihiyle eşzamanlı tutar.
  import { onMount } from 'svelte';
  import Sun from '@lucide/svelte/icons/sun';
  import Moon from '@lucide/svelte/icons/moon';

  type Mode = 'light' | 'dark';

  interface Props {
    ariaLabel?: string;
    toLightLabel?: string;
    toDarkLabel?: string;
  }

  let {
    ariaLabel = 'Toggle theme',
    toLightLabel = 'Switch to light theme',
    toDarkLabel = 'Switch to dark theme',
  }: Props = $props();

  const COLORS: Record<Mode, string> = { dark: '#101113', light: '#f8f7f4' };

  let mode = $state<Mode>('dark');
  let hazir = $state(false);

  let currentLabel = $derived(hazir ? (mode === 'dark' ? toLightLabel : toDarkLabel) : ariaLabel);

  function systemMode(): Mode {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }

  function readSaved(): Mode | null {
    try {
      const v = localStorage.getItem('color-mode');
      return v === 'light' || v === 'dark' ? v : null;
    } catch {
      return null;
    }
  }

  function apply(next: Mode, schemeMeta: 'light' | 'dark' | 'light dark') {
    mode = next;
    const root = document.documentElement;
    root.classList.toggle('dark', next === 'dark');
    root.classList.toggle('light', next === 'light');
    document.querySelector('meta[name="color-scheme"]')?.setAttribute('content', schemeMeta);
    document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]').forEach((m) => {
      if (schemeMeta === 'light dark') {
        m.setAttribute('content', m.media.includes('light') ? COLORS.light : COLORS.dark);
      } else {
        m.setAttribute('content', COLORS[next]);
      }
    });
  }

  function syncFromStorage() {
    const saved = readSaved();
    apply(saved ?? systemMode(), saved ?? 'light dark');
  }

  function toggle() {
    const next: Mode = mode === 'dark' ? 'light' : 'dark';
    const matchesSystem = next === systemMode();
    const schemeMeta: 'light' | 'dark' | 'light dark' = matchesSystem ? 'light dark' : next;
    try {
      if (matchesSystem) localStorage.removeItem('color-mode');
      else localStorage.setItem('color-mode', next);
    } catch {
      // Gizli modda kaydedilemeyebilir; tema yine de değişir
    }
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!reduced && typeof document.startViewTransition === 'function') {
      try {
        const root = document.documentElement;
        root.classList.add('tema-gecis');
        const vt = document.startViewTransition(() => apply(next, schemeMeta));
        vt.finished.finally(() => root.classList.remove('tema-gecis'));
        return;
      } catch {
        document.documentElement.classList.remove('tema-gecis');
        // Geçiş başlatılamazsa anında uygula
      }
    }
    apply(next, schemeMeta);
  }

  onMount(() => {
    syncFromStorage();
    hazir = true;

    // Kullanıcı seçim yapmadıysa cihaz ayarı değişince ona uy; kayıtlı seçimi silme
    const media = window.matchMedia('(prefers-color-scheme: light)');
    const onSystem = (e: MediaQueryListEvent) => {
      if (!readSaved()) apply(e.matches ? 'light' : 'dark', 'light dark');
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === 'color-mode' || e.key === null) syncFromStorage();
    };
    media.addEventListener('change', onSystem);
    window.addEventListener('storage', onStorage);
    window.addEventListener('toggle-color-mode', toggle);
    return () => {
      media.removeEventListener('change', onSystem);
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('toggle-color-mode', toggle);
    };
  });
</script>

<button
  type="button"
  class="header-icon-btn"
  title={currentLabel}
  aria-label={currentLabel}
  onclick={toggle}
>
  <span class="tema-simge-koyu">
    <Sun class="w-4 h-4" aria-hidden="true" />
    <span class="sr-only">{toLightLabel}</span>
  </span>
  <span class="tema-simge-acik">
    <Moon class="w-4 h-4" aria-hidden="true" />
    <span class="sr-only">{toDarkLabel}</span>
  </span>
</button>

<style>
  .tema-simge-koyu,
  .tema-simge-acik {
    display: inline-flex;
  }
  :global(html.light) .tema-simge-koyu {
    display: none;
  }
  :global(html.dark) .tema-simge-acik {
    display: none;
  }
  @media (prefers-color-scheme: light) {
    :global(:root:not(.dark)) .tema-simge-koyu {
      display: none;
    }
  }
  @media (prefers-color-scheme: dark) {
    :global(:root:not(.light)) .tema-simge-acik {
      display: none;
    }
  }
</style>
