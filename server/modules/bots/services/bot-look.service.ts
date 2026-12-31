import { randomUUID } from 'node:crypto';

import { getConnection, projectsDb, sessionsDb } from '@/modules/database/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import { AppError } from '@/shared/index.js';

const day = 86400000;
const schedules = {
  '4h': [8, 12, 16, 20],
  '2h': [8, 10, 12, 14, 16, 18, 20],
  twice: [8, 13],
  morning: [8],
};
type Options = { sessions: boolean; github: string; slack: boolean; linear: boolean };
type Signal = { label: string; link?: string };
type Card = { title: string; why: string; ask: string; link: string | null };
type Entry = Card & { id: string; status: string; updatedAt: number };

function invalid(): never {
  throw new AppError('Check your Look Around settings.', { statusCode: 400, code: 'INVALID_LOOK' });
}

// A server-side connector belongs only to the explicitly configured CloudCLI user.
function connections(user: number) {
  const owner = String(user) === process.env.CLOUDCLI_LOOK_USER_ID;
  return {
    slack: owner && !!process.env.CLOUDCLI_LOOK_SLACK_TOKEN,
    linear: owner && !!process.env.CLOUDCLI_LOOK_LINEAR_KEY,
  };
}

function settings(user: number, input: Record<string, unknown>) {
  const { sessions = false, github = '', slack = false, linear = false } = input;
  const available = connections(user);
  if (typeof sessions !== 'boolean' || typeof github !== 'string' || typeof slack !== 'boolean' ||
    typeof linear !== 'boolean' || (slack && !available.slack) || (linear && !available.linear)) invalid();
  if (github && (!/^[a-z\d-]{1,39}\/[a-z\d_.-]{1,100}(?:#[1-9]\d{0,8})?$/i.test(github) || github.includes('..') || github.split('#')[0].endsWith('/.'))) invalid();
  return { sessions, github, slack, linear };
}

function hours(value: unknown) {
  if (typeof value !== 'string' || !Object.hasOwn(schedules, value)) invalid();
  return schedules[value as keyof typeof schedules];
}

function options(id: string): Options {
  const row = getConnection().prepare('SELECT options FROM bot_look_options WHERE rule_id = ?').get(id) as
    { options: string } | undefined;
  return row ? JSON.parse(row.options) : { sessions: false, github: '', slack: false, linear: false };
}

function clean(value: unknown, limit = 140) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/[\s\u0000-\u001f]+/g, ' ').trim();
  if (/\b(?:password|api[_-]?key|secret|bearer|authorization|token)\s*[:= ]|(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-)[\w-]{10,}|-----BEGIN .*KEY/i.test(text)) return '';
  return text.slice(0, limit);
}

async function request(url: string, init: RequestInit = {}) {
  const response = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error('Source unavailable');
  return response.json();
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid source response');
  return value as Record<string, unknown>;
}

async function requestRecord(url: string, init?: RequestInit) {
  return record(await request(url, init));
}

async function githubSignals(repo: string): Promise<Signal[]> {
  // Public repository only. Do not inherit the server's personal GitHub CLI login.
  const base = 'https://api.github.com/repos/' + repo;
  const issues = await request(base + '/issues?state=open&sort=updated&per_page=20');
  if (!Array.isArray(issues)) throw new Error('GitHub unavailable');
  const result: Signal[] = [];
  for (const item of issues) {
    if (!Number.isSafeInteger(item.number)) continue;
    const type = item.pull_request ? 'pull' : 'issues';
    result.push({ label: `${repo} ${type} #${item.number} ${clean(item.title)} · ${item.comments} comments · ${item.updated_at}`,
      link: `https://github.com/${repo}/${type}/${item.number}` });
  }
  return result;
}

async function githubChecks(repo: string): Promise<Signal[]> {
  const payload = await requestRecord('https://api.github.com/repos/' + repo + '/actions/runs?per_page=15');
  if (!Array.isArray(payload.workflow_runs)) throw new Error('Checks unavailable');
  return payload.workflow_runs.filter((run: { conclusion: string }) => run.conclusion === 'failure')
    .slice(0, 5).map((run: { id: number; name: string; head_branch: string; created_at: string }) => ({
      label: `Failed CI · ${clean(run.name)} · ${clean(run.head_branch)} · ${run.created_at}`,
      link: 'https://github.com/' + repo + '/actions/runs/' + Number(run.id),
    }));
}

async function pullSignals(repo: string, number: string): Promise<Signal[]> {
  const base = 'https://api.github.com/repos/' + repo + '/pulls/' + number;
  const pr = await requestRecord(base);
  if (pr.number !== Number(number)) throw new Error('Pull request unavailable');
  const link = 'https://github.com/' + repo + '/pull/' + number;
  const result = [{
    label: `${repo} #${number} · ${clean(pr.title)} · ${pr.merged ? 'merged' : pr.state} · draft ${!!pr.draft} · ` +
      `${Array.isArray(pr.requested_reviewers) ? pr.requested_reviewers.length : 0} pending reviewers · ${pr.review_comments} review comments · ` +
      `${pr.comments} comments · updated ${pr.updated_at}`,
    link,
  }];
  if (pr.state !== 'open') return result;
  const reviews = await request(base + '/reviews?per_page=30');
  if (Array.isArray(reviews) && reviews.length) {
    result[0].label += ' · recent reviews ' + reviews.slice(-5)
      .map((review) => clean(review.state, 24) + ' ' + review.submitted_at).join(', ');
  }
  return result;
}

async function slackSignals(): Promise<Signal[]> {
  const result = await requestRecord('https://slack.com/api/search.messages?query=mentions%3Ame%20after%3A' +
    new Date(Date.now() - 7 * day).toISOString().slice(0, 10) + '&sort=timestamp&count=10',
  { headers: { Authorization: 'Bearer ' + process.env.CLOUDCLI_LOOK_SLACK_TOKEN } });
  const matches = record(result.messages).matches;
  if (result.ok !== true || !Array.isArray(matches)) throw new Error('Slack unavailable');
  return matches.map((row: { text: string; permalink: string }) => ({
    label: 'Slack mention · ' + clean(row.text),
    link: /^https:\/\/[\w-]+\.slack\.com\/archives\/\w+\/p\d+/.test(row.permalink) ? row.permalink.split('?')[0] : undefined,
  }));
}

async function linearSignals(): Promise<Signal[]> {
  const result = await requestRecord('https://api.linear.app/graphql', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: process.env.CLOUDCLI_LOOK_LINEAR_KEY! },
    body: JSON.stringify({ query: '{ viewer { assignedIssues(first: 15, filter: { state: { type: { nin: ["completed", "canceled"] } } }) { nodes { identifier title state { name } dueDate url } } } }' }),
  });
  const rows = record(record(record(result.data).viewer).assignedIssues).nodes;
  if (!Array.isArray(rows) || (Array.isArray(result.errors) && result.errors.length)) throw new Error('Linear unavailable');
  return rows.map((row: { identifier: string; title: string; state: { name: string }; dueDate: string; url: string }) => ({
    label: `Linear ${clean(row.identifier)} · ${clean(row.title)} · ${clean(row.state.name)} · due ${row.dueDate ?? 'unset'}`,
    link: /^https:\/\/linear\.app\/[\w-]+\/issue\//.test(row.url) ? row.url.split('?')[0] : undefined,
  }));
}

async function gather(user: number, bot: string, rule: string, projectIds: string[], now: number) {
  const config = options(rule);
  const available = connections(user);
  const sources: Signal[] = [];
  const errors: string[] = [];
  if (config.sessions) {
    const db = getConnection();
    const workers = db.prepare('SELECT worker_session AS id FROM bot_automations WHERE bot_id = ? AND worker_session IS NOT NULL')
      .all(bot) as { id: string }[];
    const paths = new Set(projectIds.map((id) => projectsDb.getProjectById(id)).filter((row) => row && !row.isArchived)
      .map((row) => row!.project_path));
    const rows = workers.slice(0, 20).flatMap(({ id }) => sessionsDb.getSessionById(id) ?? []);
    for (const cwd of paths) {
      if (rows.length >= 100) break;
      rows.push(...sessionsDb.getSessionsByProjectPathPage(cwd, 10, 0));
    }
    const seen = new Set<string>();
    for (const row of rows) {
      if (row.isArchived || seen.has(row.session_id) || !/^[a-zA-Z0-9_-]{1,128}$/.test(row.session_id)) continue;
      seen.add(row.session_id);
      const raw = row.updated_at || row.created_at;
      const updated = Date.parse(raw.includes('T') ? raw : raw.replace(' ', 'T') + 'Z');
      const age = Math.floor((now - updated) / 3600000);
      if (!Number.isFinite(age) || age < 0 || age >= 168) continue;
      const run = chatRunRegistry.getRun(row.session_id);
      const status = run?.status === 'running' ? 'running' : run?.events.some((e) => e.kind === 'error')
        ? 'recent error' : age >= 24 ? 'idle over a day, completion unknown' : 'recent';
      sources.push({ label: `${row.provider} · ${clean(row.custom_name) || 'session'} · ${age}h · ${status}`,
        link: '/session/' + row.session_id });
      if (sources.length >= 20) break;
    }
  }
  const tasks: Array<[string, () => Promise<Signal[]>]> = [];
  if (config.github) {
    const [repo, number] = config.github.split('#');
    tasks.push(['GitHub', () => number ? pullSignals(repo, number) : githubSignals(repo)],
      ['GitHub CI', () => githubChecks(repo)]);
  }
  if (config.slack) tasks.push(['Slack', async () => available.slack ? slackSignals() : Promise.reject()]);
  if (config.linear) tasks.push(['Linear', async () => available.linear ? linearSignals() : Promise.reject()]);
  const results = await Promise.allSettled(tasks.map(([, read]) => read()));
  results.forEach((result, i) => {
    if (result.status === 'fulfilled') sources.push(...result.value);
    else errors.push(tasks[i][0]);
  });
  return { sources, errors };
}

function entries(bot: string, now: number) {
  return getConnection().prepare(`SELECT id, title, why, ask, link, status, updated_at AS updatedAt
    FROM bot_suggestions WHERE bot_id = ? AND updated_at > ? ORDER BY updated_at DESC, rowid ASC`)
    .all(bot, now - 30 * day) as Entry[];
}

function history(bot: string, now: number) {
  const rows = entries(bot, now);
  return Object.fromEntries(['open', 'started', 'dismissed'].map((state, i) => [state,
    rows.filter((row) => row.status === state && now - row.updatedAt < [3, 14, 30][i] * day)
      .slice(0, 30).map((row) => row.title)]));
}

function pending(bot: string, now = Date.now()) {
  return entries(bot, now).filter((row) => row.status === 'open' && now - row.updatedAt < 3 * day);
}

function resolve(bot: string, id: string, action: string) {
  if (!['start', 'dismiss'].includes(action)) invalid();
  const now = Date.now();
  const result = getConnection().prepare(`UPDATE bot_suggestions SET status = ?, updated_at = ?
    WHERE id = ? AND bot_id = ? AND status = 'open' AND updated_at > ?`)
    .run(action === 'start' ? 'started' : 'dismissed', now, id, bot, now - 3 * day);
  if (!result.changes) throw new AppError('Suggestion unavailable.', { statusCode: 404, code: 'SUGGESTION_MISSING' });
}

function parse(answer: string, sources: Signal[]): Card[] {
  const raw = answer.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '').trim();
  if (!raw || raw === 'NO_UPDATE') return [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch {
    throw new Error('Invalid suggestion response');
  }
  if (!Array.isArray(parsed)) throw new Error('Expected a list of suggestions');
  const cards: Card[] = [];
  for (const item of parsed.slice(0, 5)) {
    if (!item || typeof item !== 'object') continue;
    const title = clean(item.title, 80);
    const why = clean(item.why, 400);
    const ask = clean(item.ask, 2000);
    const link = Number.isInteger(item.source) ? sources[item.source]?.link ?? null : null;
    if (title && why && ask && !ask.startsWith('/') && !/https?:\/\//i.test(title + why + ask)) cards.push({ title, why, ask, link });
  }
  return cards;
}

function publish(bot: string, cards: Card[], now: number) {
  const db = getConnection();
  db.prepare('DELETE FROM bot_suggestions WHERE bot_id = ? AND updated_at < ?').run(bot, now - 30 * day);
  const rows = entries(bot, now);
  let added = 0;
  for (const card of cards) {
    const key = (value: string) => value.toLowerCase().replace(/\s+/g, ' ').trim();
    if (rows.some((row) => (key(row.title) === key(card.title) || (card.link && card.link === row.link)) &&
      now - row.updatedAt < (row.status === 'open' ? 3 : row.status === 'started' ? 14 : 30) * day)) continue;
    const id = randomUUID();
    db.prepare(`INSERT INTO bot_suggestions(id, bot_id, title, why, ask, link, status, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'open', ?)`).run(id, bot, card.title, card.why, card.ask, card.link, now);
    rows.push({ id, ...card, status: 'open', updatedAt: now });
    added++;
  }
  return added;
}

/** Look Around uses fixed read-only sources, and stores only user-visible proposals and their decisions. */
export const botLook = { settings, hours, options, connections, gather, history, pending, resolve, parse, publish };
