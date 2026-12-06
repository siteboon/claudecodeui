/**
 * Agy Powertools — CloudCLI Tab Plugin
 * Displays Antigravity local analytics, TTFT/TPS telemetry, model health,
 * project breakdown, and cache anomaly detection powered by Agy Powertools.
 */

const SANS = "Geist, ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif";
const MONO = "'Geist Mono', ui-monospace, SFMono-Regular, Menlo, monospace";

const FALLBACKS = {
  light: {
    background: '60 14.3% 98.6%', foreground: '60 2.6% 7.6%', card: '0 0% 100%',
    primary: '217 91% 60%', muted: '60 3.2% 93.9%', accent: '48 12.2% 92%',
    'muted-foreground': '50 2.9% 40.8%', border: '60 1.7% 88.4%', input: '60 1.5% 87.3%',
    destructive: '4.1 59.1% 44.1%',
  },
  dark: {
    background: '0 0% 8.2%', foreground: '45 11.8% 93.3%', card: '60 1.6% 12.4%',
    primary: '217 91% 65%', muted: '0 0% 12.9%', accent: '0 1.2% 16.7%',
    'muted-foreground': '45 3.6% 56.1%', border: '0 1.2% 15.9%', input: '30 1.9% 21.2%',
    destructive: '9.9 72.5% 67.3%',
  },
};

function themeColors(dark) {
  const fb = FALLBACKS[dark ? 'dark' : 'light'];
  const v = (name) => `hsl(var(--${name}, ${fb[name]}))`;
  return {
    bg: v('background'),
    surface: v('card'),
    border: v('border'),
    track: v('input'),
    text: v('foreground'),
    muted: v('muted-foreground'),
    accent: v('primary'),
    hover: v('accent'),
    ok: dark ? 'hsl(142 42% 58%)' : 'hsl(142 52% 30%)',
    warn: dark ? 'hsl(38 82% 62%)' : 'hsl(32 92% 33%)',
    bad: v('destructive'),
  };
}

function fmtNum(n) {
  const num = Number(n || 0);
  if (!Number.isFinite(num)) return '0';
  if (num < 1000) return String(Math.round(num));
  if (num < 1_000_000) return `${(num / 1000).toFixed(1)}K`;
  if (num < 1_000_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  return `${(num / 1_000_000_000).toFixed(2)}B`;
}

function fmtMs(ms) {
  if (ms == null || !Number.isFinite(Number(ms))) return '—';
  const v = Number(ms);
  return v >= 1000 ? `${(v / 1000).toFixed(2)}s` : `${Math.round(v)}ms`;
}

function fmtTps(tps) {
  if (tps == null || !Number.isFinite(Number(tps)) || Number(tps) <= 0) return '—';
  return `${Number(tps).toFixed(1)} tok/s`;
}

function fmtTime(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  const pad = (x) => String(x).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const PRESETS = [
  { id: '24h', label: '24h' },
  { id: 'today', label: 'Today' },
  { id: 'week', label: '7d' },
  { id: '30d', label: '30d' },
  { id: 'all', label: 'All' },
];

export function mount(container, api) {
  const state = {
    preset: '30d',
    projectOnly: false,
    loading: true,
    error: null,
    data: null,
    activeDay: null,
  };

  container.innerHTML = '';
  const root = document.createElement('div');
  root.style.cssText = `height:100%;overflow:auto;font-family:${SANS};`;
  container.appendChild(root);

  async function load() {
    state.loading = true;
    state.error = null;
    render();
    try {
      const proj = state.projectOnly && api.context.project?.path ? api.context.project.path : '';
      const qs = new URLSearchParams({ preset: state.preset });
      if (proj) qs.set('project', proj);
      state.data = await api.rpc('GET', `/overview?${qs.toString()}`);
      state.activeDay = null;
    } catch (err) {
      state.error = err?.message || 'Failed to load Agy Powertools data';
    } finally {
      state.loading = false;
      render();
    }
  }

  function render() {
    const dark = api.context.theme === 'dark';
    const c = themeColors(dark);
    const radius = 'var(--radius, 0.625rem)';
    const cardStyle = `background:${c.surface};border:1px solid ${c.border};border-radius:${radius};padding:16px;`;
    const currentProject = api.context.project;

    const d = state.data;
    const s = d?.summary || {};
    const models = d?.models || [];
    const projects = d?.projects || [];
    const daily = d?.daily || [];
    const recent = d?.recentRequests || [];

    const maxDayTokens = Math.max(1, ...daily.map((x) => x.tokens || 0));
    const avgTpsAll = models.length
      ? models.reduce((acc, m) => acc + (m.avgTps || 0) * (m.requests || 0), 0) /
        Math.max(1, models.reduce((acc, m) => acc + (m.requests || 0), 0))
      : 0;
    const peakTpsAll = models.length ? Math.max(...models.map((m) => m.peakTps || 0)) : 0;

    root.style.background = c.bg;
    root.style.color = c.text;

    root.innerHTML = `
      <div style="max-width:1120px;margin:0 auto;padding:24px 20px 40px;display:flex;flex-direction:column;gap:16px;">
        <!-- Header -->
        <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;">
          <div>
            <div style="display:flex;align-items:center;gap:10px;">
              <span style="font-size:20px;font-weight:700;letter-spacing:-0.01em;">Agy Powertools</span>
              <span style="font-family:${MONO};font-size:11px;padding:2px 8px;border-radius:999px;border:1px solid ${c.border};color:${c.muted};">
                v${esc(d?.version || '2.19.17')}
              </span>
              ${s.anomalyCount > 0 ? `<span style="font-size:11px;padding:2px 8px;border-radius:999px;background:color-mix(in srgb, ${c.warn} 16%, transparent);color:${c.warn};font-weight:600;">${s.anomalyCount} Cache Anomal${s.anomalyCount === 1 ? 'y' : 'ies'}</span>` : ''}
            </div>
            <div style="font-size:13px;color:${c.muted};margin-top:3px;">
              Antigravity local telemetry, cache hit analytics, TTFT/TPS &amp; anomaly detection
            </div>
          </div>

          <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;">
            <div style="display:inline-flex;border:1px solid ${c.border};border-radius:${radius};overflow:hidden;background:${c.surface};">
              ${PRESETS.map((p) => {
                const active = state.preset === p.id;
                return `<button data-preset="${p.id}" style="border:none;padding:6px 11px;font-size:12px;font-weight:${active ? '600' : '500'};cursor:pointer;background:${active ? c.hover : 'transparent'};color:${active ? c.text : c.muted};">${p.label}</button>`;
              }).join('')}
            </div>

            ${currentProject ? `
              <button data-action="toggle-project" style="border:1px solid ${state.projectOnly ? c.accent : c.border};border-radius:${radius};padding:6px 11px;font-size:12px;font-weight:500;cursor:pointer;background:${state.projectOnly ? c.hover : c.surface};color:${c.text};">
                ${state.projectOnly ? `Project: ${esc(currentProject.name)}` : 'All Projects'}
              </button>
            ` : ''}

            <button data-action="refresh" style="border:1px solid ${c.border};border-radius:${radius};padding:6px 12px;font-size:12px;font-weight:500;cursor:pointer;background:${c.surface};color:${c.text};">
              ${state.loading ? 'Loading...' : 'Refresh'}
            </button>
          </div>
        </div>

        ${state.error ? `
          <div style="${cardStyle}border-color:${c.bad};color:${c.bad};font-size:13px;">
            Error: ${esc(state.error)}
          </div>
        ` : ''}

        ${!d && state.loading ? `
          <div style="${cardStyle}color:${c.muted};font-size:13px;">Loading Antigravity telemetry from local SQLite &amp; JSONL logs...</div>
        ` : ''}

        ${d ? `
          <!-- KPI Grid -->
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:12px;">
            <div style="${cardStyle}">
              <div style="font-size:11px;font-weight:600;color:${c.muted};text-transform:uppercase;letter-spacing:0.04em;">Requests</div>
              <div style="font-size:26px;font-weight:700;margin-top:6px;font-variant-numeric:tabular-nums;">${fmtNum(s.requests)}</div>
              <div style="font-size:12px;color:${c.muted};margin-top:4px;font-variant-numeric:tabular-nums;">
                <span style="color:${c.ok};">${s.success || 0} ok</span>
                ${s.errors ? ` · <span style="color:${c.bad};">${s.errors} err</span>` : ''}
                ${s.retryErrorCount ? ` · ${s.retryErrorCount} retries` : ''}
              </div>
            </div>

            <div style="${cardStyle}">
              <div style="font-size:11px;font-weight:600;color:${c.muted};text-transform:uppercase;letter-spacing:0.04em;">Total Tokens</div>
              <div style="font-size:26px;font-weight:700;margin-top:6px;font-variant-numeric:tabular-nums;">${fmtNum(s.tokens)}</div>
              <div style="font-size:12px;color:${c.muted};margin-top:4px;font-variant-numeric:tabular-nums;">
                In ${fmtNum(s.inputTokens)} · Cache ${fmtNum(s.cacheReadTokens)} · Out ${fmtNum(s.outputTokens)}
              </div>
            </div>

            <div style="${cardStyle}">
              <div style="font-size:11px;font-weight:600;color:${c.muted};text-transform:uppercase;letter-spacing:0.04em;">Cache Hit Rate</div>
              <div style="font-size:26px;font-weight:700;margin-top:6px;font-variant-numeric:tabular-nums;color:${(s.cacheHitPercent || 0) >= 70 ? c.ok : (s.cacheHitPercent || 0) >= 40 ? c.warn : c.text};">
                ${s.cacheHitPercent ?? 0}%
              </div>
              <div style="font-size:12px;color:${c.muted};margin-top:4px;font-variant-numeric:tabular-nums;">
                Thinking: ${fmtNum(s.thinkingTokens)} tokens
              </div>
            </div>

            <div style="${cardStyle}">
              <div style="font-size:11px;font-weight:600;color:${c.muted};text-transform:uppercase;letter-spacing:0.04em;">Speed &amp; TTFT</div>
              <div style="font-size:26px;font-weight:700;margin-top:6px;font-variant-numeric:tabular-nums;">${fmtTps(avgTpsAll)}</div>
              <div style="font-size:12px;color:${c.muted};margin-top:4px;font-variant-numeric:tabular-nums;">
                Peak ${fmtTps(peakTpsAll)} · P50 ${fmtMs(s.p50TtftMs)} · P90 ${fmtMs(s.p90TtftMs)}
              </div>
            </div>
          </div>

          <!-- Daily Trend -->
          <div style="${cardStyle}">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
              <div style="font-size:13px;font-weight:600;">Daily Token Activity (${daily.length} day${daily.length === 1 ? '' : 's'})</div>
              <div style="font-size:12px;color:${c.muted};font-variant-numeric:tabular-nums;">
                ${state.activeDay ? `${esc(state.activeDay.date)}: ${state.activeDay.requests} req · ${fmtNum(state.activeDay.tokens)} tokens` : 'Click or hover a bar'}
              </div>
            </div>
            ${daily.length === 0 ? `<div style="font-size:12px;color:${c.muted};padding:18px 0;text-align:center;">No activity in this range</div>` : `
              <div style="display:flex;align-items:flex-end;gap:4px;height:110px;padding-top:8px;">
                ${daily.map((day, idx) => {
                  const pct = Math.max(6, Math.round(((day.tokens || 0) / maxDayTokens) * 100));
                  const isSel = state.activeDay?.date === day.date;
                  return `<div data-day-idx="${idx}" title="${esc(day.date)}: ${day.requests} reqs, ${fmtNum(day.tokens)} tokens" style="flex:1;min-width:6px;height:${pct}%;background:${isSel ? c.ok : c.accent};opacity:${isSel ? '1' : '0.82'};border-radius:4px 4px 2px 2px;cursor:pointer;transition:opacity 120ms;"></div>`;
                }).join('')}
              </div>
            `}
          </div>

          <!-- Models & Projects -->
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:12px;">
            <div style="${cardStyle}">
              <div style="font-size:13px;font-weight:600;margin-bottom:10px;">Models (${models.length})</div>
              ${models.length === 0 ? `<div style="font-size:12px;color:${c.muted};">No model records</div>` : `
                <div style="display:flex;flex-direction:column;gap:8px;">
                  ${models.map((m) => `
                    <div style="padding:10px;border:1px solid ${c.border};border-radius:8px;font-size:12px;">
                      <div style="display:flex;justify-content:space-between;align-items:center;font-weight:600;">
                        <span>${esc(m.id)}</span>
                        <span style="font-variant-numeric:tabular-nums;">${fmtNum(m.tokens)} tok · ${m.requests} req</span>
                      </div>
                      <div style="display:flex;flex-wrap:wrap;gap:10px;color:${c.muted};margin-top:4px;font-variant-numeric:tabular-nums;">
                        <span>Cache ${m.cacheHitPercent ?? 0}%</span>
                        <span>Avg ${fmtTps(m.avgTps)}</span>
                        <span>Peak ${fmtTps(m.peakTps)}</span>
                        <span>TTFT P50 ${fmtMs(m.p50TtftMs)}</span>
                      </div>
                    </div>
                  `).join('')}
                </div>
              `}
            </div>

            <div style="${cardStyle}">
              <div style="font-size:13px;font-weight:600;margin-bottom:10px;">Projects (${projects.length})</div>
              ${projects.length === 0 ? `<div style="font-size:12px;color:${c.muted};">No project records</div>` : `
                <div style="display:flex;flex-direction:column;gap:8px;">
                  ${projects.slice(0, 8).map((p) => `
                    <div style="padding:10px;border:1px solid ${c.border};border-radius:8px;font-size:12px;">
                      <div style="display:flex;justify-content:space-between;align-items:center;font-weight:600;gap:8px;">
                        <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(p.path || p.name)}">${esc(p.path || p.name || 'Unknown')}</span>
                        <span style="flex-shrink:0;font-variant-numeric:tabular-nums;">${fmtNum(p.tokens)} tok · ${p.requests} req</span>
                      </div>
                      <div style="color:${c.muted};margin-top:4px;font-variant-numeric:tabular-nums;">
                        In ${fmtNum(p.inputTokens)} · Cache ${fmtNum(p.cacheReadTokens)} · Out ${fmtNum(p.outputTokens)}
                      </div>
                    </div>
                  `).join('')}
                </div>
              `}
            </div>
          </div>

          <!-- Recent Requests -->
          <div style="${cardStyle}">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
              <div style="font-size:13px;font-weight:600;">Recent Requests (${recent.length})</div>
              <div style="font-size:12px;color:${c.muted};">Showing latest ${recent.length} turns</div>
            </div>
            <div style="overflow-x:auto;">
              <table style="width:100%;border-collapse:collapse;font-size:12px;font-variant-numeric:tabular-nums;">
                <thead>
                  <tr style="text-align:left;color:${c.muted};border-bottom:1px solid ${c.border};">
                    <th style="padding:6px 8px;">Time</th>
                    <th style="padding:6px 8px;">Model</th>
                    <th style="padding:6px 8px;">In / Cache / Out</th>
                    <th style="padding:6px 8px;">Cache %</th>
                    <th style="padding:6px 8px;">TTFT</th>
                    <th style="padding:6px 8px;">TPS</th>
                    <th style="padding:6px 8px;">Status</th>
                  </tr>
                </thead>
                <tbody>
                  ${recent.map((r) => `
                    <tr style="border-bottom:1px solid ${c.border};${r.cacheAnomaly ? `background:color-mix(in srgb, ${c.warn} 8%, transparent);` : ''}">
                      <td style="padding:7px 8px;white-space:nowrap;font-family:${MONO};font-size:11px;color:${c.muted};">${fmtTime(r.timestampMs)}</td>
                      <td style="padding:7px 8px;white-space:nowrap;">${esc(r.model)}</td>
                      <td style="padding:7px 8px;white-space:nowrap;">${fmtNum(r.inputTokens)} / ${fmtNum(r.cacheReadTokens)} / ${fmtNum(r.outputTokens)}</td>
                      <td style="padding:7px 8px;white-space:nowrap;">
                        ${r.cacheHitPercent != null ? `${r.cacheHitPercent}%` : '—'}
                        ${r.cacheAnomaly ? `<span title="Short-gap cache drop detected" style="margin-left:4px;font-size:10px;padding:1px 5px;border-radius:4px;background:color-mix(in srgb, ${c.warn} 20%, transparent);color:${c.warn};font-weight:600;">DROP</span>` : ''}
                      </td>
                      <td style="padding:7px 8px;white-space:nowrap;">${fmtMs(r.ttftMs)}</td>
                      <td style="padding:7px 8px;white-space:nowrap;">${fmtTps(r.tps)}</td>
                      <td style="padding:7px 8px;white-space:nowrap;">
                        ${r.status === 'error' || r.error
                          ? `<span title="${esc(r.error)}" style="color:${c.bad};font-weight:600;">error</span>`
                          : `<span style="color:${c.ok};">ok</span>`}
                      </td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            </div>
          </div>
        ` : ''}
      </div>
    `;

    root.querySelectorAll('[data-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.getAttribute('data-preset');
        if (next && next !== state.preset) {
          state.preset = next;
          void load();
        }
      });
    });

    root.querySelector('[data-action="toggle-project"]')?.addEventListener('click', () => {
      state.projectOnly = !state.projectOnly;
      void load();
    });

    root.querySelector('[data-action="refresh"]')?.addEventListener('click', () => {
      void load();
    });

    root.querySelectorAll('[data-day-idx]').forEach((bar) => {
      const idx = Number(bar.getAttribute('data-day-idx'));
      const select = () => {
        if (daily[idx]) {
          state.activeDay = daily[idx];
          const labelEl = bar.parentElement?.previousElementSibling?.lastElementChild;
          if (labelEl) {
            labelEl.textContent = `${daily[idx].date}: ${daily[idx].requests} req · ${fmtNum(daily[idx].tokens)} tokens`;
          }
        }
      };
      bar.addEventListener('mouseenter', select);
      bar.addEventListener('click', select);
    });
  }

  const unsubscribe = api.onContextChange(() => render());
  container._agyPowertoolsCleanup = () => unsubscribe();
  void load();
}

export function unmount(container) {
  container._agyPowertoolsCleanup?.();
  delete container._agyPowertoolsCleanup;
  container.innerHTML = '';
}
