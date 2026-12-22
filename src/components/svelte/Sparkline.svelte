<script lang="ts">
  import { t, type Locale } from '../../i18n/index.ts';
  import { formatScore, formatUtcDate } from '../../lib/format.ts';
  import type { ScoreHistoryRow } from '../../lib/types.ts';

  interface Props {
    history: ScoreHistoryRow[];
    locale: Locale;
  }

  let { history, locale }: Props = $props();
  let dict = $derived(t(locale));

  const W = 640;
  const H = 180;
  const PAD_L = 36;
  const PAD_R = 16;
  const PAD_T = 22;
  const PAD_B = 28;
  const PLOT_W = W - PAD_L - PAD_R;
  const PLOT_H = H - PAD_T - PAD_B;

  let sorted = $derived(
    history.filter((p) => Number.isFinite(p.overall_score)),
  );

  function clampScore(v: number): number {
    return Math.min(100, Math.max(0, v));
  }

  function xFor(index: number, count: number): number {
    if (count <= 1) return PAD_L + PLOT_W / 2;
    return PAD_L + (index / (count - 1)) * PLOT_W;
  }

  function yFor(score: number): number {
    return PAD_T + ((100 - clampScore(score)) / 100) * PLOT_H;
  }

  let points = $derived(
    sorted.map((row, idx) => ({
      row,
      idx,
      x: xFor(idx, sorted.length),
      y: yFor(row.overall_score),
      dateLabel: formatUtcDate(row.scanned_at),
      scoreLabel: formatScore(row.overall_score),
    })),
  );

  // Split polyline segments whenever scoring_version changes so rubric shifts don't imply direct slope.
  let segments = $derived.by(() => {
    const groups: string[] = [];
    let current: string[] = [];
    let prevVersion: string | null = null;
    for (const pt of points) {
      if (prevVersion !== null && pt.row.scoring_version !== prevVersion && current.length > 0) {
        groups.push(current.join(' '));
        current = [];
      }
      current.push(`${pt.x.toFixed(1)},${pt.y.toFixed(1)}`);
      prevVersion = pt.row.scoring_version;
    }
    if (current.length > 0) groups.push(current.join(' '));
    return groups;
  });

  let versionTicks = $derived.by(() => {
    const ticks: Array<{ x: number; version: string; date: string }> = [];
    for (let i = 1; i < points.length; i += 1) {
      const prev = points[i - 1]!;
      const curr = points[i]!;
      if (curr.row.scoring_version !== prev.row.scoring_version) {
        ticks.push({
          x: (prev.x + curr.x) / 2,
          version: curr.row.scoring_version,
          date: curr.dateLabel,
        });
      }
    }
    return ticks;
  });

  let yTicks = $derived([0, 50, 100].map((value) => ({ value, y: yFor(value) })));
  let firstPoint = $derived(points[0] ?? null);
  let lastPoint = $derived(points.length > 0 ? points[points.length - 1] ?? null : null);

  let summaryAria = $derived.by(() => {
    if (points.length === 0 || !firstPoint || !lastPoint) return dict.report.historyEmpty;
    return `${dict.report.historyTitle}: ${points.length} (${firstPoint.dateLabel}: ${firstPoint.scoreLabel} → ${lastPoint.dateLabel}: ${lastPoint.scoreLabel})`;
  });
</script>

<div class="spark-shell">
  {#if points.length === 0}
    <p class="spark-empty">{dict.report.historyEmpty}</p>
  {:else}
    <div class="spark-frame">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        class="spark-svg"
        role="img"
        aria-label={summaryAria}
      >
        <desc>{summaryAria}</desc>

        {#each yTicks as tick (tick.value)}
          <line
            x1={PAD_L}
            y1={tick.y}
            x2={W - PAD_R}
            y2={tick.y}
            class="spark-grid"
          />
          <text
            x={PAD_L - 8}
            y={tick.y + 4}
            text-anchor="end"
            class="spark-axis-label"
          >{tick.value}</text>
        {/each}

        {#each versionTicks as vt (`${vt.x}-${vt.version}`)}
          <g>
            <title>{`v${vt.version} (${vt.date})`}</title>
            <line
              x1={vt.x}
              y1={PAD_T - 4}
              x2={vt.x}
              y2={H - PAD_B}
              class="spark-version-tick"
            />
            <text
              x={vt.x}
              y={PAD_T - 8}
              text-anchor="middle"
              class="spark-version-label"
            >{`v${vt.version}`}</text>
          </g>
        {/each}

        {#each segments as segPoints, segIdx (segIdx)}
          <polyline
            points={segPoints}
            fill="none"
            class="spark-line"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        {/each}

        {#each points as pt (`${pt.row.id}-${pt.idx}`)}
          <circle cx={pt.x} cy={pt.y} r="3.5" class="spark-dot">
            <title>{`${pt.dateLabel}: ${pt.scoreLabel} (v${pt.row.scoring_version})`}</title>
          </circle>
        {/each}

        {#if points.length === 1 && firstPoint}
          <text x={firstPoint.x} y={H - 8} text-anchor="middle" class="spark-axis-label">
            {firstPoint.dateLabel}
          </text>
        {:else if firstPoint && lastPoint}
          <text x={firstPoint.x} y={H - 8} text-anchor="start" class="spark-axis-label">
            {firstPoint.dateLabel}
          </text>
          <text x={lastPoint.x} y={H - 8} text-anchor="end" class="spark-axis-label">
            {lastPoint.dateLabel}
          </text>
        {/if}
      </svg>
    </div>

    {#if points.length === 1}
      <p class="spark-caption">{dict.report.historySinglePoint}</p>
    {:else if versionTicks.length > 0}
      <p class="spark-caption">{dict.report.historyVersionTick}</p>
    {/if}

    <details class="spark-details">
      <summary>{dict.report.historyDataToggle} ({points.length})</summary>
      <div class="spark-table-wrap">
        <table class="spark-table">
          <thead>
            <tr>
              <th>{dict.report.historyColDate}</th>
              <th>{dict.leaderboard.columns.score}</th>
              <th>{dict.report.historyColVersion}</th>
            </tr>
          </thead>
          <tbody>
            {#each [...points].reverse() as pt (`row-${pt.row.id}-${pt.idx}`)}
              <tr>
                <td class="tabular-nums">{pt.dateLabel}</td>
                <td class="tabular-nums">{pt.scoreLabel}</td>
                <td class="tabular-nums">v{pt.row.scoring_version}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    </details>
  {/if}
</div>

<style>
  .spark-shell {
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
  }

  .spark-empty {
    margin: 0;
    padding: 1rem 1.25rem;
    border: 1px dashed var(--border-color);
    border-radius: 0.75rem;
    color: var(--text-muted);
    font-size: 0.85rem;
  }

  .spark-frame {
    border: 1px solid var(--border-color);
    border-radius: 0.75rem;
    background: var(--surface-bg);
    padding: 0.75rem 0.5rem 0.5rem;
  }

  .spark-svg {
    display: block;
    width: 100%;
    height: auto;
    overflow: visible;
  }

  .spark-grid {
    stroke: var(--border-color);
    stroke-width: 1;
  }

  .spark-axis-label {
    fill: var(--text-subtle);
    font-family: var(--font-ui);
    font-size: 11px;
  }

  .spark-version-tick {
    stroke: var(--text-subtle);
    stroke-width: 1;
    stroke-dasharray: 4 3;
  }

  .spark-version-label {
    fill: var(--text-subtle);
    font-family: var(--font-ui);
    font-size: 10px;
  }

  .spark-line {
    stroke: var(--accent-color);
    stroke-width: 2.25;
  }

  .spark-dot {
    fill: var(--surface-bg);
    stroke: var(--accent-color);
    stroke-width: 2;
  }

  .spark-caption {
    margin: 0;
    font-size: 0.78rem;
    color: var(--text-subtle);
  }

  .spark-details summary {
    cursor: pointer;
    font-size: 0.8rem;
    color: var(--text-muted);
    padding-block: 0.2rem;
    min-block-size: var(--target-size, 24px);
    display: inline-flex;
    align-items: center;
  }

  .spark-details summary:hover {
    color: var(--text-title);
  }

  .spark-details summary:focus-visible {
    outline: 2px solid var(--accent-color);
    outline-offset: 2px;
    border-radius: 4px;
  }

  .spark-table-wrap {
    margin-top: 0.5rem;
    overflow-x: auto;
    border: 1px solid var(--border-color);
    border-radius: 0.5rem;
    background: var(--surface-bg);
  }

  .spark-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.78rem;
  }

  .spark-table th,
  .spark-table td {
    padding: 0.45rem 0.75rem;
    text-align: left;
    border-bottom: 1px solid var(--border-color);
  }

  .spark-table th {
    background: var(--surface-subtle);
    color: var(--text-title);
    font-weight: 600;
  }

  .spark-table tbody tr:last-child td {
    border-bottom: none;
  }
</style>
