import assert from 'node:assert/strict';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import AutoLearnSettingsTab from '@/modules/settings/tabs/AutoLearnSettingsTab';
import type { AutoLearnStatus } from '@/shared/types';

/**
 * The Auto learn tab shows the server's state, sends each change on its own,
 * and offers every CLI the models of that CLI's own catalog.
 */

const status = (overrides: Partial<AutoLearnStatus> = {}): AutoLearnStatus => ({
  enabled: false,
  reviewFilePath: '/home/user/.cloudcli/auto-learn/review.md',
  providers: [
    { provider: 'claude', available: true, hookInstalled: false, hookFilePath: '/home/user/.claude/settings.json', model: 'haiku' },
    { provider: 'codex', available: false, hookInstalled: false, hookFilePath: '/home/user/.codex/hooks.json', model: 'gpt-6-luna' },
  ],
  ...overrides,
});

const CATALOGS: Record<string, string[]> = {
  claude: ['default', 'haiku', 'global.anthropic.claude-haiku-5-5'],
  codex: ['gpt-6-astra', 'gpt-6-luna'],
};

const json = (body: unknown, init?: ResponseInit) => new Response(JSON.stringify(body), init);

/** Answers the tab's requests, and records every change it sends. `loaded` is the state the first load returns. */
function stubApi(answerUpdate: (change: unknown) => Response, loaded: AutoLearnStatus = status()) {
  const changes: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const models = url.match(/\/api\/providers\/(\w+)\/models$/);
    if (models) {
      const OPTIONS = CATALOGS[models[1]].map((value) => ({ value, label: `Label ${value}` }));
      return json({ success: true, data: { models: { OPTIONS, DEFAULT: OPTIONS[0].value } } });
    }
    if (url.endsWith('/api/auto-learn/codex-approval') && init?.method === 'POST') {
      changes.push('codex-approval');
      return answerUpdate('codex-approval');
    }
    if (url.endsWith('/api/auto-learn') && init?.method === 'PUT') {
      const change = JSON.parse(String(init.body));
      changes.push(change);
      return answerUpdate(change);
    }
    if (url.endsWith('/api/auto-learn')) {
      return json(loaded);
    }
    throw new Error(`Unexpected request: ${url}`);
  }));
  return changes;
}

const CODEX_COMMAND = '"/usr/bin/node" "/home/user/.cloudcli/auto-learn/session-hook.mjs" hook codex';

/** Auto learn on, with the Codex hook in the approval state given. */
const installed = (approval: 'approved' | 'needed' | 'unknown'): AutoLearnStatus => status({
  enabled: true,
  providers: [
    { provider: 'claude', available: true, hookInstalled: true, hookFilePath: '/home/user/.claude/settings.json', model: 'haiku' },
    { provider: 'codex', available: true, hookInstalled: true, hookFilePath: '/home/user/.codex/hooks.json', hookCommand: CODEX_COMMAND, approval, model: 'gpt-6-luna' },
  ],
});

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

test('shows the state the server reports, with each CLI offered its own models', async () => {
  stubApi(() => json(status()));
  render(<AutoLearnSettingsTab />);

  const toggle = await screen.findByRole('switch', { name: 'Learn from finished sessions' });
  await waitFor(() => assert.equal(toggle.hasAttribute('disabled'), false));
  assert.equal(toggle.getAttribute('aria-checked'), 'false');

  const claudeModel = await screen.findByRole('combobox', { name: 'Claude Code learner model' }) as HTMLSelectElement;
  await waitFor(() => assert.equal(claudeModel.options.length, 3));
  assert.equal(claudeModel.value, 'haiku');
  assert.deepEqual([...claudeModel.options].map((option) => option.text), [
    'Label default',
    'Label haiku',
    'Label global.anthropic.claude-haiku-5-5',
  ]);
  const codexModel = screen.getByRole('combobox', { name: 'Codex learner model' }) as HTMLSelectElement;
  await waitFor(() => assert.equal(codexModel.value, 'gpt-6-luna'));

  assert.ok(screen.getByText('No hook in /home/user/.claude/settings.json'));
  assert.ok(screen.getByText('Not set up on this machine'));
  assert.ok(screen.getByText('/home/user/.cloudcli/auto-learn/review.md'));
});

test('turning it on sends the flag alone and shows what the server installed', async () => {
  const changes = stubApi(() => json(installed('unknown')));
  render(<AutoLearnSettingsTab />);

  const toggle = await screen.findByRole('switch', { name: 'Learn from finished sessions' });
  await waitFor(() => assert.equal(toggle.hasAttribute('disabled'), false));
  fireEvent.click(toggle);

  await waitFor(() => assert.equal(toggle.getAttribute('aria-checked'), 'true'));
  assert.deepEqual(changes, [{ enabled: true }]);
  assert.ok(screen.getByText('Hook installed in /home/user/.claude/settings.json'));
  // A Codex that could not be asked: the row points at Codex's own review screen, and offers no button.
  assert.ok(screen.getByText(/Hook installed in \/home\/user\/\.codex\/hooks\.json\. Codex runs a new hook once you approve it: start Codex and enter \/hooks\./));
  assert.equal(screen.queryByRole('button', { name: 'Approve in Codex' }), null);
});

test('a hook Codex has not approved shows its command, and the button records the approval', async () => {
  const changes = stubApi(() => json(installed('approved')), installed('needed'));
  render(<AutoLearnSettingsTab />);

  // The command is on screen before anything is approved.
  assert.ok(await screen.findByText(CODEX_COMMAND));
  assert.ok(screen.getByText(/Codex runs a new hook once you approve it\. This is the command it will run:/));
  fireEvent.click(screen.getByRole('button', { name: 'Approve in Codex' }));

  await waitFor(() => assert.ok(screen.getByText(/Codex has your approval and runs it\./)));
  assert.deepEqual(changes, ['codex-approval']);
  assert.equal(screen.queryByRole('button', { name: 'Approve in Codex' }), null);
  assert.equal(screen.queryByText(CODEX_COMMAND), null);
});

test('an approval Codex refuses shows its reason and keeps the button', async () => {
  stubApi(
    () => json({ success: false, error: { code: 'CODEX_APP_SERVER_ERROR', message: 'unknown method config/batchWrite' } }, { status: 502 }),
    installed('needed'),
  );
  render(<AutoLearnSettingsTab />);

  fireEvent.click(await screen.findByRole('button', { name: 'Approve in Codex' }));

  assert.equal((await screen.findByRole('alert')).textContent, 'unknown method config/batchWrite');
  assert.ok(screen.getByRole('button', { name: 'Approve in Codex' }));
});

test('picking a model sends that CLI\'s model alone', async () => {
  const changes = stubApi(() => json(status({
    providers: [
      { provider: 'claude', available: true, hookInstalled: false, hookFilePath: '/home/user/.claude/settings.json', model: 'global.anthropic.claude-haiku-5-5' },
      { provider: 'codex', available: false, hookInstalled: false, hookFilePath: '/home/user/.codex/hooks.json', model: 'gpt-6-luna' },
    ],
  })));
  render(<AutoLearnSettingsTab />);

  const claudeModel = await screen.findByRole('combobox', { name: 'Claude Code learner model' }) as HTMLSelectElement;
  await waitFor(() => assert.equal(claudeModel.options.length, 3));
  fireEvent.change(claudeModel, { target: { value: 'global.anthropic.claude-haiku-5-5' } });

  await waitFor(() => assert.equal(claudeModel.value, 'global.anthropic.claude-haiku-5-5'));
  assert.deepEqual(changes, [{ models: { claude: 'global.anthropic.claude-haiku-5-5' } }]);
});

test('a refused change shows the server\'s reason and keeps the old state', async () => {
  stubApi(() => json(
    { success: false, error: { code: 'AUTO_LEARN_HOOK_FILE_INVALID', message: '/home/user/.claude/settings.json is not valid JSON. Auto learn left it unchanged.' } },
    { status: 409 },
  ));
  render(<AutoLearnSettingsTab />);

  const toggle = await screen.findByRole('switch', { name: 'Learn from finished sessions' });
  await waitFor(() => assert.equal(toggle.hasAttribute('disabled'), false));
  fireEvent.click(toggle);

  const alert = await screen.findByRole('alert');
  assert.equal(alert.textContent, '/home/user/.claude/settings.json is not valid JSON. Auto learn left it unchanged.');
  assert.equal(toggle.getAttribute('aria-checked'), 'false');
});
