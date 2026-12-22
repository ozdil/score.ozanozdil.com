<script lang="ts">
  import { onDestroy } from 'svelte';
  import AlertTriangle from '@lucide/svelte/icons/alert-triangle';
  import CheckCircle2 from '@lucide/svelte/icons/check-circle-2';
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import { t, type Locale } from '../../i18n/index.ts';
  import { SITE_CATEGORIES, formatScore, formatUtcDateTime, normalizeSuggestUrl } from '../../lib/format.ts';
  import type {
    AdminStats,
    AppealRow,
    AppealState,
    OptOutReason,
    ScanJobRow,
    ScanJobState,
    SiteCategory,
    SiteRow,
    SiteStatus,
    SuggestionRow,
    SuggestionState,
  } from '../../lib/types.ts';

  interface Props {
    locale: Locale;
    initialStats: AdminStats;
    initialSites: SiteRow[];
    initialJobs: ScanJobRow[];
    initialSuggestions: SuggestionRow[];
    initialAppeals: AppealRow[];
  }

  let {
    locale,
    initialStats,
    initialSites,
    initialJobs,
    initialSuggestions,
    initialAppeals,
  }: Props = $props();
  let dict = $derived(t(locale));

  type AdminTab = 'sites' | 'import' | 'jobs' | 'suggestions' | 'appeals';
  const ALL_STATUSES: readonly SiteStatus[] = [
    'pending',
    'active',
    'stale',
    'blocked_waf',
    'blocked_robots',
    'paywall',
    'error',
    'paused',
    'removed',
  ];
  const EDITABLE_STATUSES: readonly SiteStatus[] = ALL_STATUSES.filter((s) => s !== 'removed');
  const OPT_OUT_REASONS: readonly OptOutReason[] = ['owner_request', 'legal', 'abuse'];
  const JOB_STATES: readonly ScanJobState[] = ['queued', 'running', 'done', 'failed'];
  const SUGGESTION_STATES: readonly SuggestionState[] = [
    'pending',
    'approved',
    'rejected',
    'duplicate',
    'opted_out',
  ];
  const APPEAL_STATES: readonly AppealState[] = ['open', 'resolved', 'dismissed'];

  let activeTab = $state<AdminTab>('sites');
  let statsOverride = $state<AdminStats | null>(null);
  let sitesOverride = $state<SiteRow[] | null>(null);
  let jobsOverride = $state<ScanJobRow[] | null>(null);
  let suggestionsOverride = $state<SuggestionRow[] | null>(null);
  let appealsOverride = $state<AppealRow[] | null>(null);

  let stats = $derived(statsOverride ?? initialStats);
  let sites = $derived(sitesOverride ?? initialSites);
  let jobs = $derived(jobsOverride ?? initialJobs);
  let suggestions = $derived(suggestionsOverride ?? initialSuggestions);
  let appeals = $derived(appealsOverride ?? initialAppeals);

  let noticeKind = $state<'none' | 'ok' | 'warn' | 'err'>('none');
  let noticeText = $state('');
  let failedR2Keys = $state<string[]>([]);
  let busyKey = $state<string | null>(null);

  // Filters
  let siteSearch = $state('');
  let siteStatusFilter = $state<SiteStatus | ''>('');
  let siteCategoryFilter = $state<SiteCategory | ''>('');
  let jobStateFilter = $state<ScanJobState | ''>('');
  let suggestionStateFilter = $state<SuggestionState | ''>('pending');
  let appealStateFilter = $state<AppealState | ''>('open');

  // Inline edit state for Sites
  let editingSiteId = $state<number | null>(null);
  let editDisplayName = $state('');
  let editCategory = $state<SiteCategory>('other');
  let editCountry = $state('TR');
  let editHomepageUrl = $state('');
  let editSampleUrl = $state('');
  let editStatus = $state<SiteStatus>('pending');
  let editPublished = $state(true);
  let editFeatured = $state(true);

  // Single add form state
  let addUrl = $state('');
  let addDisplayName = $state('');
  let addCategory = $state<SiteCategory>('news');
  let addCountry = $state('TR');
  let addSampleUrl = $state('');
  let addPublished = $state(true);
  let addFeatured = $state(true);

  // Bulk import state
  let bulkText = $state('');
  let bulkDefaultCategory = $state<SiteCategory>('news');
  let bulkDefaultCountry = $state('TR');
  let bulkDefaultFeatured = $state(true);
  let bulkResult = $state<{
    created: string[];
    updated: string[];
    skipped_opted_out: string[];
    errors: Array<{ index: number; url?: string; error: string }>;
  } | null>(null);

  // Per-appeal form drafts
  let appealNotes = $state<Record<number, string>>({});
  let appealClearEmail = $state<Record<number, boolean>>({});
  let appealReasons = $state<Record<number, OptOutReason>>({});

  // Jobs auto-refresh timer
  let autoRefreshJobs = $state(false);
  let jobsTimer: ReturnType<typeof setInterval> | null = null;

  // Accessible confirmation <dialog> state
  let confirmDialogEl = $state<HTMLDialogElement | null>(null);
  let pendingConfirm = $state<
    | { kind: 'remove_site'; site: SiteRow }
    | { kind: 'delete_site'; site: SiteRow }
    | { kind: 'remove_appeal'; appeal: AppealRow; reason: OptOutReason; note: string }
    | null
  >(null);
  let removeReason = $state<OptOutReason>('owner_request');

  let siteDomainById = $derived.by(() => {
    const map = new Map<number, string>();
    for (const s of sites) map.set(s.id, s.domain);
    return map;
  });

  let wafPercent = $derived((stats.wafBlockRate * 100).toFixed(1));
  let wafExceeded = $derived(stats.wafBlockRate > 0.3);
  let unmeasuredTotal = $derived(
    stats.statusCounts.blocked_waf +
      stats.statusCounts.blocked_robots +
      stats.statusCounts.paywall +
      stats.statusCounts.error +
      stats.statusCounts.pending,
  );

  let filteredSites = $derived.by(() => {
    const q = siteSearch.trim().toLowerCase();
    return sites.filter((s) => {
      if (siteStatusFilter && s.status !== siteStatusFilter) return false;
      if (siteCategoryFilter && s.category !== siteCategoryFilter) return false;
      if (q && !s.domain.toLowerCase().includes(q) && !s.display_name.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  });

  let filteredJobs = $derived(
    jobStateFilter ? jobs.filter((j) => j.state === jobStateFilter) : jobs,
  );
  let filteredSuggestions = $derived(
    suggestionStateFilter ? suggestions.filter((s) => s.state === suggestionStateFilter) : suggestions,
  );
  let filteredAppeals = $derived(
    appealStateFilter ? appeals.filter((a) => a.state === appealStateFilter) : appeals,
  );

  function setNotice(kind: 'ok' | 'warn' | 'err', text: string, r2Failed?: string[]) {
    noticeKind = kind;
    noticeText = text;
    if (r2Failed !== undefined) {
      failedR2Keys = r2Failed;
    }
  }

  function clearNotice() {
    noticeKind = 'none';
    noticeText = '';
    failedR2Keys = [];
  }

  function statusLabel(status: SiteStatus): string {
    return (dict.status as Record<string, string>)[status] ?? status;
  }

  function stateLabel(state: string): string {
    return (dict.admin.states as Record<string, string>)[state] ?? state;
  }

  function categoryLabel(cat: SiteCategory | null): string {
    if (!cat) return '—';
    return (dict.categories as Record<string, string>)[cat] ?? cat;
  }

  async function apiFetch(url: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (!headers.has('Accept')) headers.set('Accept', 'application/json');
    if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    return fetch(url, {
      ...init,
      headers,
      credentials: 'same-origin',
    });
  }

  function handleRefreshFailures(responses: Response[]): boolean {
    const failed = responses.filter((r) => !r.ok);
    if (failed.length === 0) return false;
    const authFail = failed.find((r) => r.status === 401 || r.status === 403);
    if (authFail) {
      autoRefreshJobs = false;
      stopJobsTimer();
      setNotice('err', `${dict.admin.unauthorized} (${authFail.status})`);
      return true;
    }
    const statuses = [...new Set(failed.map((r) => r.status))].join(', ');
    setNotice('err', `${dict.admin.messages.errorGeneric} (${statuses})`);
    return true;
  }

  async function refreshAll() {
    busyKey = 'refresh-all';
    try {
      const [sRes, sitesRes, jobsRes, sugRes, appRes] = await Promise.all([
        apiFetch('/api/admin/stats'),
        apiFetch('/api/admin/sites?limit=1000'),
        apiFetch('/api/admin/jobs?limit=200'),
        apiFetch('/api/admin/suggestions?limit=300'),
        apiFetch('/api/admin/appeals?limit=300'),
      ]);
      if (sRes.ok) statsOverride = (await sRes.json()) as AdminStats;
      if (sitesRes.ok) {
        const d = (await sitesRes.json()) as { sites?: SiteRow[] };
        if (Array.isArray(d.sites)) sitesOverride = d.sites;
      }
      if (jobsRes.ok) {
        const d = (await jobsRes.json()) as { jobs?: ScanJobRow[] };
        if (Array.isArray(d.jobs)) jobsOverride = d.jobs;
      }
      if (sugRes.ok) {
        const d = (await sugRes.json()) as { suggestions?: SuggestionRow[] };
        if (Array.isArray(d.suggestions)) suggestionsOverride = d.suggestions;
      }
      if (appRes.ok) {
        const d = (await appRes.json()) as { appeals?: AppealRow[] };
        if (Array.isArray(d.appeals)) appealsOverride = d.appeals;
      }
      handleRefreshFailures([sRes, sitesRes, jobsRes, sugRes, appRes]);
    } catch {
      setNotice('err', dict.admin.messages.errorGeneric);
    } finally {
      busyKey = null;
    }
  }

  async function refreshStats() {
    try {
      const res = await apiFetch('/api/admin/stats');
      if (res.ok) {
        statsOverride = (await res.json()) as AdminStats;
      } else {
        handleRefreshFailures([res]);
      }
    } catch {
      setNotice('err', dict.admin.messages.errorGeneric);
    }
  }

  async function refreshJobs() {
    busyKey = 'refresh-jobs';
    try {
      const [jRes, sRes] = await Promise.all([
        apiFetch('/api/admin/jobs?limit=200'),
        apiFetch('/api/admin/stats'),
      ]);
      if (jRes.ok) {
        const d = (await jRes.json()) as { jobs?: ScanJobRow[] };
        if (Array.isArray(d.jobs)) jobsOverride = d.jobs;
      }
      if (sRes.ok) statsOverride = (await sRes.json()) as AdminStats;
      handleRefreshFailures([jRes, sRes]);
    } catch {
      setNotice('err', dict.admin.messages.errorGeneric);
    } finally {
      busyKey = null;
    }
  }

  function stopJobsTimer() {
    if (jobsTimer !== null) {
      clearInterval(jobsTimer);
      jobsTimer = null;
    }
  }

  $effect(() => {
    stopJobsTimer();
    if (autoRefreshJobs && activeTab === 'jobs') {
      jobsTimer = setInterval(() => {
        void refreshJobs();
      }, 5000);
    }
    return stopJobsTimer;
  });

  onDestroy(() => {
    stopJobsTimer();
  });

  function startEdit(site: SiteRow) {
    clearNotice();
    editingSiteId = site.id;
    editDisplayName = site.display_name;
    editCategory = site.category;
    editCountry = site.country;
    editHomepageUrl = site.homepage_url;
    editSampleUrl = site.sample_url ?? '';
    editStatus = site.status;
    editPublished = site.is_published === 1;
    editFeatured = site.is_featured_top100 === 1;
  }

  function cancelEdit() {
    editingSiteId = null;
  }

  async function saveEdit(siteId: number) {
    busyKey = `save-${siteId}`;
    clearNotice();
    try {
      const res = await apiFetch(`/api/admin/sites/${siteId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          display_name: editDisplayName.trim(),
          category: editCategory,
          country: editCountry.trim().toUpperCase(),
          homepage_url: editHomepageUrl.trim(),
          sample_url: editSampleUrl.trim() || null,
          status: editStatus === 'removed' ? undefined : editStatus,
          is_published: editPublished ? 1 : 0,
          is_featured_top100: editFeatured ? 1 : 0,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { site?: SiteRow; error?: string };
      if (!res.ok || !data.site) {
        setNotice('err', `${dict.admin.messages.errorGeneric} (${data.error ?? res.status})`);
        return;
      }
      sitesOverride = sites.map((s) => (s.id === siteId ? data.site! : s));
      editingSiteId = null;
      setNotice('ok', dict.admin.messages.saved);
      await refreshStats();
    } catch {
      setNotice('err', dict.admin.messages.errorGeneric);
    } finally {
      busyKey = null;
    }
  }

  async function triggerScan(site: SiteRow, mode: 'inline' | 'queue') {
    busyKey = `scan-${mode}-${site.id}`;
    clearNotice();
    try {
      const suffix = mode === 'queue' ? '?mode=queue' : '';
      const res = await apiFetch(`/api/admin/sites/${site.id}/scan${suffix}`, { method: 'POST' });
      const data = (await res.json().catch(() => ({}))) as { error?: string; summary?: { status?: string } };
      if (!res.ok) {
        setNotice('err', `${dict.admin.messages.errorGeneric} (${data.error ?? res.status})`);
        return;
      }
      setNotice(
        'ok',
        mode === 'queue'
          ? `${dict.admin.messages.queued} (${site.domain})`
          : `${dict.admin.messages.scanned} (${site.domain}: ${data.summary?.status ?? 'ok'})`,
      );
      await refreshAll();
    } catch {
      setNotice('err', dict.admin.messages.errorGeneric);
    } finally {
      busyKey = null;
    }
  }

  function openConfirm(target: typeof pendingConfirm) {
    pendingConfirm = target;
    removeReason = target?.kind === 'remove_appeal' ? target.reason : 'owner_request';
    if (confirmDialogEl && !confirmDialogEl.open) {
      confirmDialogEl.showModal();
    }
  }

  function closeConfirm() {
    if (confirmDialogEl?.open) confirmDialogEl.close();
    pendingConfirm = null;
  }

  async function executePendingConfirm() {
    const action = pendingConfirm;
    if (!action) return;
    closeConfirm();
    clearNotice();

    if (action.kind === 'remove_site') {
      busyKey = `remove-${action.site.id}`;
      try {
        const res = await apiFetch(`/api/admin/sites/${action.site.id}/remove`, {
          method: 'POST',
          body: JSON.stringify({ reason: removeReason }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          error?: string;
          failed_r2_keys?: string[];
        };
        if (!res.ok) {
          setNotice('err', `${dict.admin.messages.errorGeneric} (${data.error ?? res.status})`);
          return;
        }
        const failed = Array.isArray(data.failed_r2_keys) ? data.failed_r2_keys : [];
        if (failed.length > 0) {
          setNotice('warn', dict.admin.messages.removed, failed);
        } else {
          setNotice('ok', `${dict.admin.messages.removed} (${action.site.domain})`);
        }
        await refreshAll();
      } catch {
        setNotice('err', dict.admin.messages.errorGeneric);
      } finally {
        busyKey = null;
      }
      return;
    }

    if (action.kind === 'delete_site') {
      busyKey = `delete-${action.site.id}`;
      try {
        const res = await apiFetch(`/api/admin/sites/${action.site.id}`, { method: 'DELETE' });
        const data = (await res.json().catch(() => ({}))) as {
          error?: string;
          failed_r2_keys?: string[];
        };
        if (!res.ok) {
          setNotice('err', `${dict.admin.messages.errorGeneric} (${data.error ?? res.status})`);
          return;
        }
        const failed = Array.isArray(data.failed_r2_keys) ? data.failed_r2_keys : [];
        if (failed.length > 0) {
          setNotice('warn', dict.admin.messages.deleted, failed);
        } else {
          setNotice('ok', `${dict.admin.messages.deleted} (${action.site.domain})`);
        }
        await refreshAll();
      } catch {
        setNotice('err', dict.admin.messages.errorGeneric);
      } finally {
        busyKey = null;
      }
      return;
    }

    if (action.kind === 'remove_appeal') {
      await patchAppeal(action.appeal.id, 'resolve_remove', action.reason, action.note, true);
    }
  }

  async function onAddSiteSubmit(event: SubmitEvent) {
    event.preventDefault();
    busyKey = 'add-site';
    clearNotice();
    try {
      const normalizedHome = normalizeSuggestUrl(addUrl);
      const res = await apiFetch('/api/admin/sites', {
        method: 'POST',
        body: JSON.stringify({
          homepage_url: normalizedHome,
          display_name: addDisplayName.trim() || undefined,
          category: addCategory,
          country: addCountry.trim().toUpperCase() || 'GL',
          sample_url: addSampleUrl.trim() ? normalizeSuggestUrl(addSampleUrl) : null,
          is_published: addPublished ? 1 : 0,
          is_featured_top100: addFeatured ? 1 : 0,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { site?: SiteRow; error?: string };
      if (!res.ok || !data.site) {
        setNotice('err', `${dict.admin.messages.errorGeneric} (${data.error ?? res.status})`);
        return;
      }
      addUrl = '';
      addDisplayName = '';
      addSampleUrl = '';
      setNotice('ok', `${dict.admin.messages.added} (${data.site.domain})`);
      await refreshAll();
    } catch {
      setNotice('err', dict.admin.messages.errorGeneric);
    } finally {
      busyKey = null;
    }
  }

  async function onBulkSubmit(event: SubmitEvent) {
    event.preventDefault();
    clearNotice();
    bulkResult = null;
    const raw = bulkText.trim();
    if (!raw) {
      setNotice('err', dict.admin.messages.bulkEmpty);
      return;
    }

    let payloadSites: unknown[];
    if (raw.startsWith('[') || raw.startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          payloadSites = parsed;
        } else if (
          parsed &&
          typeof parsed === 'object' &&
          Array.isArray((parsed as { sites?: unknown[] }).sites)
        ) {
          payloadSites = (parsed as { sites: unknown[] }).sites;
        } else {
          setNotice('err', dict.admin.messages.bulkInvalidJson);
          return;
        }
      } catch {
        setNotice('err', dict.admin.messages.bulkInvalidJson);
        return;
      }
    } else {
      const lines = raw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith('#'));
      if (lines.length === 0) {
        setNotice('err', dict.admin.messages.bulkEmpty);
        return;
      }
      payloadSites = lines.map((line) => ({
        homepage_url: normalizeSuggestUrl(line),
        category: bulkDefaultCategory,
        country: bulkDefaultCountry.trim().toUpperCase() || 'GL',
        is_featured_top100: bulkDefaultFeatured ? 1 : 0,
      }));
    }

    busyKey = 'bulk-import';
    try {
      const res = await apiFetch('/api/admin/sites/bulk', {
        method: 'POST',
        body: JSON.stringify({ sites: payloadSites }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        created?: string[];
        updated?: string[];
        skipped_opted_out?: string[];
        errors?: Array<{ index: number; url?: string; error: string }>;
        error?: string;
      };
      if (!res.ok) {
        setNotice('err', `${dict.admin.messages.errorGeneric} (${data.error ?? res.status})`);
        return;
      }
      bulkResult = {
        created: Array.isArray(data.created) ? data.created : [],
        updated: Array.isArray(data.updated) ? data.updated : [],
        skipped_opted_out: Array.isArray(data.skipped_opted_out) ? data.skipped_opted_out : [],
        errors: Array.isArray(data.errors) ? data.errors : [],
      };
      await refreshAll();
    } catch {
      setNotice('err', dict.admin.messages.errorGeneric);
    } finally {
      busyKey = null;
    }
  }

  async function patchSuggestion(id: number, action: 'approve' | 'reject' | 'duplicate') {
    busyKey = `sug-${id}-${action}`;
    clearNotice();
    try {
      const res = await apiFetch(`/api/admin/suggestions/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ action }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setNotice('err', `${dict.admin.messages.errorGeneric} (${data.error ?? res.status})`);
        return;
      }
      setNotice('ok', dict.admin.messages.saved);
      await refreshAll();
    } catch {
      setNotice('err', dict.admin.messages.errorGeneric);
    } finally {
      busyKey = null;
    }
  }

  async function patchAppeal(
    id: number,
    action: 'resolve_rescan' | 'resolve_remove' | 'resolve' | 'dismiss',
    reason: OptOutReason,
    adminNote: string,
    clearEmail: boolean,
  ) {
    busyKey = `app-${id}-${action}`;
    clearNotice();
    try {
      const res = await apiFetch(`/api/admin/appeals/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          action,
          ...(action === 'resolve_remove' ? { reason } : {}),
          admin_note: adminNote.trim() || null,
          clear_email: clearEmail,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        failed_r2_keys?: string[];
      };
      if (!res.ok) {
        setNotice('err', `${dict.admin.messages.errorGeneric} (${data.error ?? res.status})`);
        return;
      }
      const failed = Array.isArray(data.failed_r2_keys) ? data.failed_r2_keys : [];
      if (failed.length > 0) {
        setNotice('warn', dict.admin.messages.removed, failed);
      } else {
        setNotice('ok', dict.admin.messages.saved);
      }
      await refreshAll();
    } catch {
      setNotice('err', dict.admin.messages.errorGeneric);
    } finally {
      busyKey = null;
    }
  }
</script>

<div class="adm-shell">
  <div class={['waf-banner', wafExceeded && 'waf-warn']} role="status">
    {#if wafExceeded}
      <AlertTriangle size={18} aria-hidden="true" class="waf-icon-warn" />
    {:else}
      <CheckCircle2 size={18} aria-hidden="true" class="waf-icon-ok" />
    {/if}
    <div class="waf-copy">
      <strong class="tabular-nums">
        {dict.admin.stats.wafBlockRate}: {wafPercent}% ({stats.statusCounts.blocked_waf}/{stats.measuredOrWafCount})
      </strong>
      <span>{wafExceeded ? dict.admin.wafGateWarning : dict.admin.wafGateHealthy}</span>
    </div>
    <button
      type="button"
      class="adm-btn adm-btn-sm"
      disabled={busyKey === 'refresh-all'}
      onclick={refreshAll}
    >
      <RefreshCw size={14} aria-hidden="true" />
      <span>{dict.admin.actions.refresh}</span>
    </button>
  </div>

  {#if stats.sampleFailureAlerts > 0}
    <div class="alert-banner" role="alert">
      <AlertTriangle size={16} aria-hidden="true" />
      <span class="tabular-nums">
        {stats.sampleFailureAlerts} {dict.admin.messages.sampleAlertBanner}
      </span>
    </div>
  {/if}

  <dl class="stats-grid">
    <div class="stat-card">
      <dt>{dict.admin.stats.totalSites}</dt>
      <dd class="tabular-nums">{stats.totalSites}</dd>
    </div>
    <div class="stat-card">
      <dt>{dict.admin.stats.activeSites}</dt>
      <dd class="tabular-nums stat-ok">{stats.statusCounts.active}</dd>
    </div>
    <div class="stat-card">
      <dt>{dict.admin.stats.staleSites}</dt>
      <dd class="tabular-nums stat-warn">{stats.statusCounts.stale}</dd>
    </div>
    <div class="stat-card">
      <dt>{dict.admin.stats.unmeasuredSites}</dt>
      <dd class="tabular-nums">{unmeasuredTotal}</dd>
    </div>
    <div class="stat-card">
      <dt>{dict.admin.stats.publishedSites}</dt>
      <dd class="tabular-nums">{stats.publishedSites}</dd>
    </div>
    <div class="stat-card">
      <dt>{dict.admin.stats.pendingSuggestions}</dt>
      <dd class="tabular-nums">{stats.pendingSuggestions}</dd>
    </div>
    <div class="stat-card">
      <dt>{dict.admin.stats.openAppeals}</dt>
      <dd class="tabular-nums">{stats.openAppeals}</dd>
    </div>
    <div class="stat-card">
      <dt>{dict.admin.stats.queuedJobs} / {dict.admin.stats.runningJobs}</dt>
      <dd class="tabular-nums">{stats.queuedJobs} / {stats.runningJobs}</dd>
    </div>
    <div class="stat-card">
      <dt>{dict.admin.stats.optOutCount}</dt>
      <dd class="tabular-nums">{stats.optOutCount}</dd>
    </div>
    <div class={['stat-card', stats.sampleFailureAlerts > 0 && 'stat-card-alert']}>
      <dt>{dict.admin.stats.sampleFailureAlerts}</dt>
      <dd class="tabular-nums">{stats.sampleFailureAlerts}</dd>
    </div>
  </dl>

  {#if noticeKind !== 'none'}
    <div
      class={[
        'adm-notice',
        noticeKind === 'ok' && 'adm-notice-ok',
        noticeKind === 'warn' && 'adm-notice-warn',
        noticeKind === 'err' && 'adm-notice-err',
      ]}
      role={noticeKind === 'err' ? 'alert' : 'status'}
    >
      <p>{noticeText}</p>
      {#if failedR2Keys.length > 0}
        <p class="r2-warn">
          {dict.admin.messages.r2DeleteWarning}
          <code>{failedR2Keys.join(', ')}</code>
        </p>
      {/if}
    </div>
  {/if}

  <div class="adm-tabs" role="tablist" aria-label={dict.admin.title}>
    <button type="button" role="tab" aria-selected={activeTab === 'sites'} class="adm-tab" onclick={() => (activeTab = 'sites')}>
      {dict.admin.sections.sites} ({sites.length})
    </button>
    <button type="button" role="tab" aria-selected={activeTab === 'import'} class="adm-tab" onclick={() => (activeTab = 'import')}>
      {dict.admin.sections.addSite} / {dict.admin.sections.bulkImport}
    </button>
    <button type="button" role="tab" aria-selected={activeTab === 'jobs'} class="adm-tab" onclick={() => (activeTab = 'jobs')}>
      {dict.admin.sections.jobs} ({stats.queuedJobs + stats.runningJobs})
    </button>
    <button type="button" role="tab" aria-selected={activeTab === 'suggestions'} class="adm-tab" onclick={() => (activeTab = 'suggestions')}>
      {dict.admin.sections.suggestions} ({stats.pendingSuggestions})
    </button>
    <button type="button" role="tab" aria-selected={activeTab === 'appeals'} class="adm-tab" onclick={() => (activeTab = 'appeals')}>
      {dict.admin.sections.appeals} ({stats.openAppeals})
    </button>
  </div>

  {#if activeTab === 'sites'}
    <section class="adm-panel" aria-label={dict.admin.sections.sites}>
      <div class="filter-bar">
        <input
          type="search"
          aria-label={dict.admin.fields.search}
          placeholder={dict.admin.fields.search}
          bind:value={siteSearch}
        />
        <select aria-label={dict.admin.fields.status} class="ozel-secim" bind:value={siteStatusFilter}>
          <option value="">{dict.admin.states.all}</option>
          {#each ALL_STATUSES as st (st)}
            <option value={st}>{statusLabel(st)}</option>
          {/each}
        </select>
        <select aria-label={dict.admin.fields.category} class="ozel-secim" bind:value={siteCategoryFilter}>
          <option value="">{dict.categories.all}</option>
          {#each SITE_CATEGORIES as cat (cat)}
            <option value={cat}>{categoryLabel(cat)}</option>
          {/each}
        </select>
      </div>

      {#if filteredSites.length === 0}
        <p class="adm-empty">{dict.admin.messages.empty}</p>
      {:else}
        <div class="adm-table-wrap">
          <table class="adm-table">
            <thead>
              <tr>
                <th>{dict.admin.fields.domain}</th>
                <th>{dict.admin.fields.status}</th>
                <th>{dict.leaderboard.columns.score}</th>
                <th>{dict.admin.fields.category}</th>
                <th>{dict.admin.fields.country}</th>
                <th>{dict.admin.fields.published}</th>
                <th>{dict.admin.fields.actions}</th>
              </tr>
            </thead>
            <tbody>
              {#each filteredSites as site (site.id)}
                <tr>
                  <td>
                    <div class="site-cell">
                      <a href={`/s/${encodeURIComponent(site.domain)}`} class="site-domain-link">
                        {site.domain}
                      </a>
                      <span class="site-sub">{site.display_name}</span>
                      {#if site.sample_consecutive_failures > 2}
                        <span class="badge-danger tabular-nums">
                          {dict.admin.messages.sampleFailLabel} ×{site.sample_consecutive_failures}
                        </span>
                      {/if}
                    </div>
                  </td>
                  <td>
                    <span class="status-pill">{statusLabel(site.status)}</span>
                  </td>
                  <td class="tabular-nums">
                    {formatScore(site.overall_score)}
                    {#if site.grade}
                      <span class="site-sub">{site.grade}</span>
                    {/if}
                  </td>
                  <td>{categoryLabel(site.category)}</td>
                  <td class="tabular-nums">{site.country}</td>
                  <td>{site.is_published === 1 ? dict.report.metaInfo.yes : dict.report.metaInfo.no}</td>
                  <td>
                    {#if site.status !== 'removed'}
                      <div class="row-actions">
                        <button type="button" class="adm-btn adm-btn-sm" onclick={() => startEdit(site)}>
                          {dict.admin.actions.edit}
                        </button>
                        <button
                          type="button"
                          class="adm-btn adm-btn-sm"
                          disabled={busyKey === `scan-inline-${site.id}`}
                          onclick={() => triggerScan(site, 'inline')}
                        >
                          {dict.admin.actions.rescan}
                        </button>
                        <button
                          type="button"
                          class="adm-btn adm-btn-sm"
                          disabled={busyKey === `scan-queue-${site.id}`}
                          onclick={() => triggerScan(site, 'queue')}
                        >
                          {dict.admin.actions.queue}
                        </button>
                        <button
                          type="button"
                          class="adm-btn adm-btn-sm adm-btn-danger"
                          onclick={() => openConfirm({ kind: 'remove_site', site })}
                        >
                          {dict.admin.actions.remove}
                        </button>
                        <button
                          type="button"
                          class="adm-btn adm-btn-sm adm-btn-danger"
                          onclick={() => openConfirm({ kind: 'delete_site', site })}
                        >
                          {dict.admin.actions.delete}
                        </button>
                      </div>
                    {:else}
                      <span class="site-sub">{dict.status.removed}</span>
                    {/if}
                  </td>
                </tr>

                {#if editingSiteId === site.id}
                  <tr class="edit-row">
                    <td colspan="7">
                      <form
                        class="edit-grid"
                        onsubmit={(e) => {
                          e.preventDefault();
                          void saveEdit(site.id);
                        }}
                      >
                        <label>
                          <span>{dict.admin.fields.displayName}</span>
                          <input type="text" required bind:value={editDisplayName} />
                        </label>
                        <label>
                          <span>{dict.admin.fields.category}</span>
                          <select class="ozel-secim" bind:value={editCategory}>
                            {#each SITE_CATEGORIES as cat (cat)}
                              <option value={cat}>{categoryLabel(cat)}</option>
                            {/each}
                          </select>
                        </label>
                        <label>
                          <span>{dict.admin.fields.country}</span>
                          <input type="text" maxlength="2" minlength="2" pattern={'[A-Za-z]{2}'} bind:value={editCountry} />
                        </label>
                        <label>
                          <span>{dict.admin.fields.status}</span>
                          <select class="ozel-secim" bind:value={editStatus}>
                            {#each EDITABLE_STATUSES as st (st)}
                              <option value={st}>{statusLabel(st)}</option>
                            {/each}
                          </select>
                        </label>
                        <label class="span-2">
                          <span>{dict.admin.fields.homepageUrl}</span>
                          <input type="url" required bind:value={editHomepageUrl} />
                        </label>
                        <label class="span-2">
                          <span>{dict.admin.fields.sampleUrl}</span>
                          <input type="url" bind:value={editSampleUrl} />
                        </label>
                        <label class="check-label">
                          <input type="checkbox" bind:checked={editPublished} />
                          <span>{dict.admin.fields.published}</span>
                        </label>
                        <label class="check-label">
                          <input type="checkbox" bind:checked={editFeatured} />
                          <span>{dict.admin.fields.featuredTop100}</span>
                        </label>
                        <div class="edit-actions span-2">
                          <button type="submit" class="adm-btn adm-btn-primary" disabled={busyKey === `save-${site.id}`}>
                            {dict.admin.actions.save}
                          </button>
                          <button type="button" class="adm-btn" onclick={cancelEdit}>
                            {dict.admin.actions.cancel}
                          </button>
                        </div>
                      </form>
                    </td>
                  </tr>
                {/if}
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </section>
  {:else if activeTab === 'import'}
    <section class="adm-panel import-grid" aria-label={dict.admin.sections.bulkImport}>
      <form class="adm-card" onsubmit={onAddSiteSubmit}>
        <h2>{dict.admin.sections.addSite}</h2>
        <label>
          <span>{dict.admin.fields.homepageUrl}</span>
          <input type="url" required placeholder="https://example.com" bind:value={addUrl} />
        </label>
        <label>
          <span>{dict.admin.fields.displayName}</span>
          <input type="text" placeholder="Example" bind:value={addDisplayName} />
        </label>
        <div class="two-col">
          <label>
            <span>{dict.admin.fields.category}</span>
            <select class="ozel-secim" bind:value={addCategory}>
              {#each SITE_CATEGORIES as cat (cat)}
                <option value={cat}>{categoryLabel(cat)}</option>
              {/each}
            </select>
          </label>
          <label>
            <span>{dict.admin.fields.country}</span>
            <input type="text" maxlength="2" minlength="2" pattern={'[A-Za-z]{2}'} bind:value={addCountry} />
          </label>
        </div>
        <label>
          <span>{dict.admin.fields.sampleUrl}</span>
          <input type="url" placeholder="https://example.com/article" bind:value={addSampleUrl} />
        </label>
        <div class="check-row">
          <label class="check-label">
            <input type="checkbox" bind:checked={addPublished} />
            <span>{dict.admin.fields.published}</span>
          </label>
          <label class="check-label">
            <input type="checkbox" bind:checked={addFeatured} />
            <span>{dict.admin.fields.featuredTop100}</span>
          </label>
        </div>
        <button type="submit" class="adm-btn adm-btn-primary" disabled={busyKey === 'add-site'}>
          {dict.admin.actions.add}
        </button>
      </form>

      <form class="adm-card" onsubmit={onBulkSubmit}>
        <h2>{dict.admin.sections.bulkImport}</h2>
        <p class="card-hint">{dict.admin.fields.bulkHint}</p>
        <div class="two-col">
          <label>
            <span>{dict.admin.fields.defaultCategory}</span>
            <select class="ozel-secim" bind:value={bulkDefaultCategory}>
              {#each SITE_CATEGORIES as cat (cat)}
                <option value={cat}>{categoryLabel(cat)}</option>
              {/each}
            </select>
          </label>
          <label>
            <span>{dict.admin.fields.defaultCountry}</span>
            <input type="text" maxlength="2" minlength="2" pattern={'[A-Za-z]{2}'} bind:value={bulkDefaultCountry} />
          </label>
        </div>
        <label class="check-label">
          <input type="checkbox" bind:checked={bulkDefaultFeatured} />
          <span>{dict.admin.fields.featuredTop100}</span>
        </label>
        <label>
          <span>{dict.admin.fields.bulkInput}</span>
          <textarea
            rows="10"
            placeholder={'https://example.com\nhttps://example.org'}
            bind:value={bulkText}
          ></textarea>
        </label>
        <button type="submit" class="adm-btn adm-btn-primary" disabled={busyKey === 'bulk-import'}>
          {dict.admin.actions.importSubmit}
        </button>

        {#if bulkResult}
          <div class="bulk-summary" role="status">
            <p class="tabular-nums">
              {dict.admin.messages.createdLabel}: {bulkResult.created.length} ·
              {dict.admin.messages.updatedLabel}: {bulkResult.updated.length} ·
              {dict.admin.messages.skippedLabel}: {bulkResult.skipped_opted_out.length} ·
              {dict.admin.messages.errorsLabel}: {bulkResult.errors.length}
            </p>
            {#if bulkResult.skipped_opted_out.length > 0}
              <p class="site-sub">{dict.admin.messages.skippedLabel}: {bulkResult.skipped_opted_out.join(', ')}</p>
            {/if}
            {#if bulkResult.errors.length > 0}
              <ul class="bulk-errors">
                {#each bulkResult.errors as err (`${err.index}-${err.error}`)}
                  <li>#{err.index}: {err.url ?? ''} — {err.error}</li>
                {/each}
              </ul>
            {/if}
          </div>
        {/if}
      </form>
    </section>
  {:else if activeTab === 'jobs'}
    <section class="adm-panel" aria-label={dict.admin.sections.jobs}>
      <div class="filter-bar">
        <select aria-label={dict.admin.fields.state} class="ozel-secim" bind:value={jobStateFilter}>
          <option value="">{dict.admin.states.all}</option>
          {#each JOB_STATES as st (st)}
            <option value={st}>{stateLabel(st)}</option>
          {/each}
        </select>
        <button type="button" class="adm-btn adm-btn-sm" disabled={busyKey === 'refresh-jobs'} onclick={refreshJobs}>
          <RefreshCw size={14} aria-hidden="true" />
          <span>{dict.admin.actions.refresh}</span>
        </button>
        <label class="check-label">
          <input type="checkbox" bind:checked={autoRefreshJobs} />
          <span>{dict.admin.actions.autoRefresh}</span>
        </label>
      </div>

      {#if filteredJobs.length === 0}
        <p class="adm-empty">{dict.admin.messages.empty}</p>
      {:else}
        <div class="adm-table-wrap">
          <table class="adm-table">
            <thead>
              <tr>
                <th>#</th>
                <th>{dict.admin.fields.siteId}</th>
                <th>{dict.admin.fields.requestedBy}</th>
                <th>{dict.admin.fields.state}</th>
                <th>{dict.admin.fields.attempts}</th>
                <th>{dict.admin.fields.lastError}</th>
                <th>{dict.admin.fields.createdAt}</th>
              </tr>
            </thead>
            <tbody>
              {#each filteredJobs as job (job.id)}
                <tr>
                  <td class="tabular-nums">{job.id}</td>
                  <td>{siteDomainById.get(job.site_id) ?? `#${job.site_id}`}</td>
                  <td>{job.requested_by}</td>
                  <td><span class="status-pill">{stateLabel(job.state)}</span></td>
                  <td class="tabular-nums">{job.attempts}</td>
                  <td class="wrap-cell">{job.last_error ?? '—'}</td>
                  <td class="tabular-nums">{formatUtcDateTime(job.created_at)}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </section>
  {:else if activeTab === 'suggestions'}
    <section class="adm-panel" aria-label={dict.admin.sections.suggestions}>
      <div class="filter-bar">
        <select aria-label={dict.admin.fields.state} class="ozel-secim" bind:value={suggestionStateFilter}>
          <option value="">{dict.admin.states.all}</option>
          {#each SUGGESTION_STATES as st (st)}
            <option value={st}>{stateLabel(st)}</option>
          {/each}
        </select>
      </div>

      {#if filteredSuggestions.length === 0}
        <p class="adm-empty">{dict.admin.messages.empty}</p>
      {:else}
        <div class="card-stack">
          {#each filteredSuggestions as sug (sug.id)}
            <article class="adm-card">
              <div class="item-head">
                <div>
                  <strong>{sug.domain}</strong>
                  <span class="site-sub wrap-cell">{sug.url}</span>
                </div>
                <span class="status-pill">{stateLabel(sug.state)}</span>
              </div>
              <p class="item-meta">
                {dict.admin.fields.category}: {categoryLabel(sug.category_hint)} ·
                <span class="tabular-nums">{formatUtcDateTime(sug.created_at)}</span>
              </p>
              {#if sug.note}
                <p class="item-body">{sug.note}</p>
              {/if}
              {#if sug.state === 'pending'}
                <div class="row-actions">
                  <button
                    type="button"
                    class="adm-btn adm-btn-sm adm-btn-primary"
                    disabled={busyKey === `sug-${sug.id}-approve`}
                    onclick={() => patchSuggestion(sug.id, 'approve')}
                  >
                    {dict.admin.actions.approve}
                  </button>
                  <button
                    type="button"
                    class="adm-btn adm-btn-sm"
                    disabled={busyKey === `sug-${sug.id}-duplicate`}
                    onclick={() => patchSuggestion(sug.id, 'duplicate')}
                  >
                    {dict.admin.actions.duplicate}
                  </button>
                  <button
                    type="button"
                    class="adm-btn adm-btn-sm adm-btn-danger"
                    disabled={busyKey === `sug-${sug.id}-reject`}
                    onclick={() => patchSuggestion(sug.id, 'reject')}
                  >
                    {dict.admin.actions.reject}
                  </button>
                </div>
              {/if}
            </article>
          {/each}
        </div>
      {/if}
    </section>
  {:else if activeTab === 'appeals'}
    <section class="adm-panel" aria-label={dict.admin.sections.appeals}>
      <div class="filter-bar">
        <select aria-label={dict.admin.fields.state} class="ozel-secim" bind:value={appealStateFilter}>
          <option value="">{dict.admin.states.all}</option>
          {#each APPEAL_STATES as st (st)}
            <option value={st}>{stateLabel(st)}</option>
          {/each}
        </select>
      </div>

      {#if filteredAppeals.length === 0}
        <p class="adm-empty">{dict.admin.messages.empty}</p>
      {:else}
        <div class="card-stack">
          {#each filteredAppeals as app (app.id)}
            <article class="adm-card">
              <div class="item-head">
                <div>
                  <strong>{app.domain}</strong>
                  <span class="site-sub">{dict.appeal.kinds[app.kind]}</span>
                </div>
                <span class="status-pill">{stateLabel(app.state)}</span>
              </div>
              <p class="item-meta">
                {dict.admin.fields.contactEmail}: {app.contact_email ?? '—'} ·
                <span class="tabular-nums">{formatUtcDateTime(app.created_at)}</span>
              </p>
              <p class="item-body">{app.message}</p>
              {#if app.admin_note}
                <p class="site-sub">{dict.admin.fields.adminNote}: {app.admin_note}</p>
              {/if}

              {#if app.state === 'open'}
                <div class="appeal-controls">
                  <label>
                    <span>{dict.admin.fields.adminNote}</span>
                    <input
                      type="text"
                      value={appealNotes[app.id] ?? ''}
                      oninput={(e) => {
                        appealNotes[app.id] = (e.currentTarget as HTMLInputElement).value;
                      }}
                    />
                  </label>
                  <label>
                    <span>{dict.admin.fields.reason}</span>
                    <select
                      class="ozel-secim"
                      value={appealReasons[app.id] ?? 'owner_request'}
                      onchange={(e) => {
                        appealReasons[app.id] = (e.currentTarget as HTMLSelectElement).value as OptOutReason;
                      }}
                    >
                      {#each OPT_OUT_REASONS as r (r)}
                        <option value={r}>{dict.admin.optOutReasons[r]}</option>
                      {/each}
                    </select>
                  </label>
                  <label class="check-label">
                    <input
                      type="checkbox"
                      checked={appealClearEmail[app.id] ?? false}
                      onchange={(e) => {
                        appealClearEmail[app.id] = (e.currentTarget as HTMLInputElement).checked;
                      }}
                    />
                    <span>{dict.admin.actions.clearEmail}</span>
                  </label>
                </div>

                <div class="row-actions">
                  <button
                    type="button"
                    class="adm-btn adm-btn-sm adm-btn-primary"
                    disabled={busyKey === `app-${app.id}-resolve_rescan`}
                    onclick={() =>
                      patchAppeal(
                        app.id,
                        'resolve_rescan',
                        appealReasons[app.id] ?? 'owner_request',
                        appealNotes[app.id] ?? '',
                        appealClearEmail[app.id] ?? false,
                      )}
                  >
                    {dict.admin.actions.resolveRescan}
                  </button>
                  <button
                    type="button"
                    class="adm-btn adm-btn-sm adm-btn-danger"
                    onclick={() =>
                      openConfirm({
                        kind: 'remove_appeal',
                        appeal: app,
                        reason: appealReasons[app.id] ?? 'owner_request',
                        note: appealNotes[app.id] ?? '',
                      })}
                  >
                    {dict.admin.actions.resolveRemove}
                  </button>
                  <button
                    type="button"
                    class="adm-btn adm-btn-sm"
                    disabled={busyKey === `app-${app.id}-resolve`}
                    onclick={() =>
                      patchAppeal(
                        app.id,
                        'resolve',
                        appealReasons[app.id] ?? 'owner_request',
                        appealNotes[app.id] ?? '',
                        appealClearEmail[app.id] ?? false,
                      )}
                  >
                    {dict.admin.actions.resolve}
                  </button>
                  <button
                    type="button"
                    class="adm-btn adm-btn-sm"
                    disabled={busyKey === `app-${app.id}-dismiss`}
                    onclick={() =>
                      patchAppeal(
                        app.id,
                        'dismiss',
                        appealReasons[app.id] ?? 'owner_request',
                        appealNotes[app.id] ?? '',
                        appealClearEmail[app.id] ?? false,
                      )}
                  >
                    {dict.admin.actions.dismiss}
                  </button>
                </div>
              {/if}
            </article>
          {/each}
        </div>
      {/if}
    </section>
  {/if}
</div>

<dialog
  bind:this={confirmDialogEl}
  class="ust-katman-diyalog adm-dialog"
  aria-modal="true"
  onclose={() => (pendingConfirm = null)}
>
  {#if pendingConfirm}
    <div class="dialog-body">
      <h2>
        {#if pendingConfirm.kind === 'delete_site'}
          {dict.admin.actions.delete}: {pendingConfirm.site.domain}
        {:else if pendingConfirm.kind === 'remove_site'}
          {dict.admin.actions.remove}: {pendingConfirm.site.domain}
        {:else}
          {dict.admin.actions.resolveRemove}: {pendingConfirm.appeal.domain}
        {/if}
      </h2>
      <p>
        {pendingConfirm.kind === 'delete_site'
          ? dict.admin.messages.confirmDelete
          : dict.admin.confirmRemove}
      </p>

      {#if pendingConfirm.kind === 'remove_site'}
        <label>
          <span>{dict.admin.fields.reason}</span>
          <select class="ozel-secim" bind:value={removeReason}>
            {#each OPT_OUT_REASONS as r (r)}
              <option value={r}>{dict.admin.optOutReasons[r]}</option>
            {/each}
          </select>
        </label>
      {/if}

      <div class="dialog-actions">
        <button type="button" class="adm-btn" onclick={closeConfirm}>
          {dict.admin.actions.cancel}
        </button>
        <button type="button" class="adm-btn adm-btn-danger" onclick={executePendingConfirm}>
          {dict.admin.actions.confirm}
        </button>
      </div>
    </div>
  {/if}
</dialog>

<style>
  .adm-shell {
    display: flex;
    flex-direction: column;
    gap: 1.25rem;
  }

  .waf-banner {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.75rem 1rem;
    padding: 0.9rem 1.1rem;
    border: 1px solid var(--grade-a);
    border-radius: 0.75rem;
    background: var(--surface-bg);
  }

  .waf-warn {
    border-color: var(--grade-f);
  }

  .waf-banner :global(.waf-icon-ok) {
    color: var(--grade-a);
    flex-shrink: 0;
  }

  .waf-banner :global(.waf-icon-warn) {
    color: var(--grade-f);
    flex-shrink: 0;
  }

  .waf-copy {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    flex: 1 1 16rem;
    font-size: 0.82rem;
    color: var(--text-main);
  }

  .alert-banner {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    padding: 0.75rem 1rem;
    border: 1px solid var(--grade-c);
    border-radius: 0.6rem;
    background: var(--surface-bg);
    color: var(--grade-c);
    font-size: 0.82rem;
    font-weight: 500;
  }

  .stats-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(9.5rem, 1fr));
    gap: 0.65rem;
    margin: 0;
  }

  .stat-card {
    padding: 0.75rem 0.9rem;
    border: 1px solid var(--border-color);
    border-radius: 0.65rem;
    background: var(--surface-bg);
  }

  .stat-card-alert {
    border-color: var(--grade-c);
  }

  .stat-card dt {
    font-size: 0.68rem;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--text-subtle);
  }

  .stat-card dd {
    margin: 0.25rem 0 0;
    font-size: 1.25rem;
    font-weight: 700;
    color: var(--text-title);
  }

  .stat-ok {
    color: var(--grade-a);
  }

  .stat-warn {
    color: var(--grade-c);
  }

  .adm-notice {
    padding: 0.75rem 1rem;
    border: 1px solid var(--border-color);
    border-radius: 0.6rem;
    background: var(--surface-bg);
    font-size: 0.82rem;
  }

  .adm-notice p {
    margin: 0;
  }

  .adm-notice-ok {
    border-color: var(--grade-a);
    color: var(--grade-a);
  }

  .adm-notice-warn {
    border-color: var(--grade-c);
    color: var(--grade-c);
  }

  .adm-notice-err {
    border-color: var(--grade-f);
    color: var(--grade-f);
  }

  .r2-warn {
    margin-top: 0.35rem !important;
    overflow-wrap: anywhere;
  }

  .adm-tabs {
    display: flex;
    flex-wrap: wrap;
    gap: 0.45rem;
    border-bottom: 1px solid var(--border-color);
    padding-bottom: 0.75rem;
  }

  .adm-tab {
    min-block-size: max(var(--target-size, 24px), 36px);
    padding: 0.35rem 0.85rem;
    border: 1px solid var(--border-color);
    border-radius: 0.5rem;
    background: var(--surface-bg);
    color: var(--text-muted);
    font-family: var(--font-ui);
    font-size: 0.8rem;
    cursor: pointer;
  }

  .adm-tab[aria-selected='true'] {
    border-color: var(--accent-color);
    background: var(--accent-subtle);
    color: var(--text-title);
    font-weight: 600;
  }

  .adm-panel {
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }

  .filter-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.6rem;
  }

  input,
  select,
  textarea {
    min-block-size: max(var(--target-size, 24px), 36px);
    padding: 0.4rem 0.65rem;
    border: 1px solid var(--control-border);
    border-radius: 0.45rem;
    background: var(--canvas-bg);
    color: var(--text-main);
    font-family: var(--font-ui);
    font-size: 0.8rem;
  }

  input[type='search'] {
    flex: 1 1 14rem;
    min-width: 0;
  }

  textarea {
    width: 100%;
    resize: vertical;
  }

  .adm-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.35rem;
    min-block-size: max(var(--target-size, 24px), 34px);
    padding: 0.3rem 0.75rem;
    border: 1px solid var(--control-border);
    border-radius: 0.45rem;
    background: var(--canvas-bg);
    color: var(--text-main);
    font-family: var(--font-ui);
    font-size: 0.76rem;
    cursor: pointer;
    white-space: nowrap;
  }

  .adm-btn-sm {
    padding: 0.25rem 0.6rem;
    font-size: 0.72rem;
  }

  .adm-btn-primary {
    border-color: var(--accent-color);
    background: var(--accent-color);
    color: var(--canvas-bg);
    font-weight: 600;
  }

  .adm-btn-danger {
    border-color: var(--grade-f);
    color: var(--grade-f);
  }

  .adm-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .adm-btn:focus-visible,
  .adm-tab:focus-visible,
  input:focus-visible,
  select:focus-visible,
  textarea:focus-visible,
  .site-domain-link:focus-visible {
    outline: 2px solid var(--accent-color);
    outline-offset: 2px;
  }

  .adm-table-wrap {
    overflow-x: auto;
    border: 1px solid var(--border-color);
    border-radius: 0.75rem;
    background: var(--surface-bg);
  }

  .adm-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.78rem;
  }

  .adm-table th,
  .adm-table td {
    padding: 0.6rem 0.75rem;
    text-align: left;
    border-bottom: 1px solid var(--border-color);
    vertical-align: top;
  }

  .adm-table th {
    background: var(--surface-subtle);
    color: var(--text-title);
    font-weight: 600;
    white-space: nowrap;
  }

  .adm-table tbody tr:last-child td {
    border-bottom: none;
  }

  .site-cell {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    min-width: 9rem;
  }

  .site-domain-link {
    font-weight: 600;
    color: var(--accent-color);
    text-decoration: none;
    overflow-wrap: anywhere;
  }

  .site-domain-link:hover {
    text-decoration: underline;
  }

  .site-sub {
    font-size: 0.72rem;
    color: var(--text-subtle);
    overflow-wrap: anywhere;
  }

  .badge-danger {
    display: inline-block;
    align-self: flex-start;
    padding: 0.1rem 0.35rem;
    border: 1px solid var(--grade-f);
    border-radius: 4px;
    color: var(--grade-f);
    font-size: 0.68rem;
    font-weight: 600;
  }

  .status-pill {
    display: inline-block;
    padding: 0.15rem 0.45rem;
    border: 1px solid var(--border-color);
    border-radius: 999px;
    background: var(--surface-subtle);
    font-size: 0.7rem;
    white-space: nowrap;
  }

  .row-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
  }

  .edit-row td {
    background: var(--surface-subtle);
  }

  .edit-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.75rem;
  }

  @media (max-width: 640px) {
    .edit-grid {
      grid-template-columns: 1fr;
    }
    .span-2 {
      grid-column: span 1 !important;
    }
  }

  .span-2 {
    grid-column: span 2;
  }

  .edit-grid label,
  .adm-card label,
  .appeal-controls label,
  .dialog-body label {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    font-size: 0.74rem;
    color: var(--text-muted);
  }

  .check-label {
    flex-direction: row !important;
    align-items: center;
    gap: 0.45rem !important;
    cursor: pointer;
    min-block-size: max(var(--target-size, 24px), 32px);
  }

  .check-label input[type='checkbox'] {
    min-block-size: auto;
    width: 1rem;
    height: 1rem;
    padding: 0;
  }

  .check-row {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem 1.25rem;
  }

  .edit-actions {
    display: flex;
    gap: 0.5rem;
  }

  .import-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 1rem;
  }

  @media (max-width: 820px) {
    .import-grid {
      grid-template-columns: minmax(0, 1fr);
    }
  }

  .adm-card {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    padding: 1.15rem;
    border: 1px solid var(--border-color);
    border-radius: 0.75rem;
    background: var(--surface-bg);
    min-width: 0;
  }

  .adm-card h2 {
    margin: 0;
    font-size: 1.15rem;
    color: var(--text-title);
  }

  .card-hint {
    margin: 0;
    font-size: 0.76rem;
    color: var(--text-subtle);
  }

  .two-col {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.65rem;
  }

  @media (max-width: 480px) {
    .two-col {
      grid-template-columns: 1fr;
    }
  }

  .bulk-summary {
    padding: 0.7rem 0.85rem;
    border: 1px solid var(--border-color);
    border-radius: 0.5rem;
    background: var(--surface-subtle);
    font-size: 0.78rem;
  }

  .bulk-summary p {
    margin: 0;
  }

  .bulk-errors {
    margin: 0.45rem 0 0;
    padding-left: 1.1rem;
    color: var(--grade-f);
    font-size: 0.74rem;
  }

  .card-stack {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .item-head {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    justify-content: space-between;
    gap: 0.5rem;
  }

  .item-head > div {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    min-width: 0;
  }

  .item-meta {
    margin: 0;
    font-size: 0.74rem;
    color: var(--text-subtle);
  }

  .item-body {
    margin: 0;
    font-size: 0.84rem;
    color: var(--text-main);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .appeal-controls {
    display: grid;
    grid-template-columns: minmax(0, 1.5fr) minmax(0, 1fr) auto;
    gap: 0.65rem;
    align-items: end;
  }

  @media (max-width: 720px) {
    .appeal-controls {
      grid-template-columns: minmax(0, 1fr);
    }
  }

  .wrap-cell {
    overflow-wrap: anywhere;
  }

  .adm-empty {
    margin: 0;
    padding: 1rem 1.25rem;
    border: 1px dashed var(--border-color);
    border-radius: 0.75rem;
    font-size: 0.84rem;
    color: var(--text-muted);
  }

  .adm-dialog {
    margin: auto;
    max-width: min(28rem, calc(100vw - 2rem));
    width: 100%;
    padding: 0;
    border: 1px solid var(--border-color);
    border-radius: 0.9rem;
    background: var(--surface-bg);
    color: var(--text-main);
  }

  .dialog-body {
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
    padding: 1.35rem;
  }

  .dialog-body h2 {
    margin: 0;
    font-size: 1.15rem;
    color: var(--text-title);
    overflow-wrap: anywhere;
  }

  .dialog-body p {
    margin: 0;
    font-size: 0.84rem;
    line-height: 1.55;
    color: var(--text-muted);
  }

  .dialog-actions {
    display: flex;
    justify-content: flex-end;
    gap: 0.5rem;
    padding-top: 0.25rem;
  }
</style>
