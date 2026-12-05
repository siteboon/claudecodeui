import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

const HOME = os.homedir();
const POWERTOOLS_DIR = process.env.AGY_POWERTOOLS_DIR || path.join(HOME, '.gemini', 'config', 'plugins', 'agy-powertools');
const APP_DATA_DIR = process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(HOME, '.gemini', 'antigravity-cli');

let modulesPromise = null;
async function loadPowertools() {
  if (!modulesPromise) {
    modulesPromise = Promise.all([
      import(pathToFileURL(path.join(POWERTOOLS_DIR, 'lib', 'analytics.mjs')).href),
      import(pathToFileURL(path.join(POWERTOOLS_DIR, 'lib', 'dashboard.mjs')).href),
      import(pathToFileURL(path.join(POWERTOOLS_DIR, 'lib', 'pricing.mjs')).href),
    ]).then(([analytics, dashboard, pricing]) => ({ analytics, dashboard, pricing }));
  }
  return modulesPromise;
}

function readInstalledVersion() {
  try {
    const raw = fs.readFileSync(path.join(POWERTOOLS_DIR, '.agy-install.json'), 'utf-8');
    const parsed = JSON.parse(raw);
    return typeof parsed?.version === 'string' ? parsed.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

function getDaysMap(requests, range) {
  const days = new Map();
  for (const r of requests) {
    const ts = Number(r?.timestampMs ?? 0);
    if (!Number.isFinite(ts) || ts < range.start || ts > range.end) continue;
    const d = new Date(ts);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const prev = days.get(key) || { date: key, requests: 0, errors: 0, tokens: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0 };
    prev.requests += 1;
    if (r.status === 'error' || r.error) prev.errors += 1;
    const inp = Number(r.inputTokens || 0);
    const cr = Number(r.cacheReadTokens || 0);
    const out = Number(r.outputTokens || 0);
    prev.inputTokens += inp;
    prev.cacheReadTokens += cr;
    prev.outputTokens += out;
    prev.tokens += inp + cr + out;
    days.set(key, prev);
  }
  return Array.from(days.values()).sort((a, b) => a.date.localeCompare(b.date));
}

async function buildOverview(preset = '30d', projectFilter = '') {
  const { analytics, dashboard } = await loadPowertools();
  const data = await analytics.usageDashboard(APP_DATA_DIR, {});
  const allRequests = Array.isArray(data?.requests) ? data.requests : [];
  const validPreset = ['24h', 'today', 'week', 'month', '30d', 'all'].includes(preset) ? preset : '30d';
  const range = dashboard.dateRange(validPreset, Date.now());

  const filteredByProject = projectFilter
    ? allRequests.filter((r) => (r.projectPath || r.projectName || '') === projectFilter)
    : allRequests;

  const inRange = filteredByProject.filter((r) => {
    const ts = Number(r?.timestampMs ?? 0);
    return Number.isFinite(ts) && ts >= range.start && ts <= range.end;
  });

  // Annotate cache anomalies (returns a Map keyed by request id)
  const anomaliesMap = dashboard.annotateCacheAnomalies(inRange);
  const summary = dashboard.summarizeRequests(inRange, range);
  const projects = dashboard.summarizeProjects(inRange);
  const daily = getDaysMap(filteredByProject, range);

  // Recent requests (newest first, max 60)
  const recentRequests = [...inRange]
    .sort((a, b) => (b.timestampMs || 0) - (a.timestampMs || 0))
    .slice(0, 60)
    .map((r) => {
      const anomaly = anomaliesMap.get(r.id) || null;
      return {
        id: r.id,
        timestampMs: r.timestampMs,
        model: r.model || 'Unknown',
        projectName: r.projectName || '',
        projectPath: r.projectPath || '',
        inputTokens: Number(r.inputTokens || 0),
        cacheReadTokens: Number(r.cacheReadTokens || 0),
        outputTokens: Number(r.outputTokens || 0),
        thinkingTokens: Number(r.thinkingTokens || 0),
        cacheHitPercent: r.cacheHitPercent ?? null,
        ttftMs: r.ttftMs ?? null,
        tps: r.tps ?? null,
        durationMs: r.durationMs ?? null,
        status: r.status || (r.error ? 'error' : 'success'),
        error: r.error || '',
        retries: Number(r.retries || 0),
        cacheAnomaly: Boolean(anomaly),
        cacheAnomalyReason: anomaly ? `${anomaly.kind} (${anomaly.prevHit}% -> ${anomaly.curHit}%)` : null,
      };
    });

  const anomalyCount = anomaliesMap.size;

  return {
    version: readInstalledVersion(),
    preset: validPreset,
    appDataDir: APP_DATA_DIR,
    updatedAtMs: Date.now(),
    range,
    summary: {
      requests: Array.isArray(summary.requests) ? summary.requests.length : Number(summary.requests || 0),
      success: summary.success || 0,
      errors: summary.errors || 0,
      retryErrorCount: summary.retryErrorCount || 0,
      tokens: summary.tokens || 0,
      inputTokens: summary.inputTokens || 0,
      cacheReadTokens: summary.cacheReadTokens || 0,
      outputTokens: summary.outputTokens || 0,
      thinkingTokens: summary.thinkingTokens || 0,
      cacheHitPercent: summary.cacheHitPercent ?? 0,
      avgTtftMs: summary.avgTtftMs ?? null,
      p50TtftMs: summary.p50TtftMs ?? null,
      p90TtftMs: summary.p90TtftMs ?? null,
      anomalyCount,
    },
    models: Array.isArray(summary.models) ? summary.models : [],
    projects: Array.isArray(projects) ? projects : [],
    daily,
    recentRequests,
    recentErrors: Array.isArray(data?.errors) ? data.errors.slice(0, 20) : [],
  };
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/health') {
      res.end(JSON.stringify({ ok: true, version: readInstalledVersion() }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/overview') {
      const preset = url.searchParams.get('preset') || '30d';
      const project = url.searchParams.get('project') || '';
      res.end(JSON.stringify(await buildOverview(preset, project)));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: 'Not found' }));
  } catch (err) {
    res.writeHead(500);
    res.end(JSON.stringify({ error: err?.message || 'Internal server error' }));
  }
});

server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  if (addr && typeof addr !== 'string') {
    console.log(JSON.stringify({ ready: true, port: addr.port }));
  }
});
