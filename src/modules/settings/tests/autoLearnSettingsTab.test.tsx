import assert from 'node:assert/strict';

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import AutoLearnSettingsTab from '@/modules/settings/tabs/AutoLearnSettingsTab';
import { AUTO_LEARN_PROPOSALS_CHANGED_EVENT } from '@/shared/constants';
import type { AutoLearnProposal, AutoLearnStatus } from '@/shared/types';

/**
 * The Auto learn tab shows the server's state, sends each change on its own,
 * offers one learner picker with the models of every CLI that is set up, and
 * lists the proposals that wait as cards the user approves or dismisses.
 */

const status = (overrides: Partial<AutoLearnStatus> = {}): AutoLearnStatus => ({
  enabled: false,
  learner: { provider: 'claude', model: 'haiku' },
  providers: [
    { provider: 'claude', available: true, hookInstalled: false, hookFilePath: '/home/user/.claude/settings.json' },
    { provider: 'codex', available: false, hookInstalled: false, hookFilePath: '/home/user/.codex/hooks.json' },
  ],
  ...overrides,
});

const CATALOGS: Record<string, string[]> = {
  claude: ['default', 'haiku', 'global.anthropic.claude-haiku-5-5'],
  codex: ['gpt-6-astra', 'gpt-6-luna'],
};

const INSTRUCTION: AutoLearnProposal = {
  id: 'p-1',
  createdAt: '2026-01-01T00:00:01.000Z',
  provider: 'claude',
  cwd: '/work/app',
  kind: 'instruction',
  scope: 'project',
  text: 'Use pnpm in this project, never npm.',
  reason: 'The user corrected the agent.',
  targetPath: '/work/app/CLAUDE.md',
};

const SKILL: AutoLearnProposal = {
  id: 'p-2',
  createdAt: '2026-01-01T00:00:02.000Z',
  provider: 'codex',
  cwd: '/work/app',
  kind: 'skill',
  scope: 'user',
  name: 'release-notes',
  description: 'Writes release notes when a release is cut.',
  text: '1. Read the log.\n2. Group the changes.',
  reason: 'Asked for twice.',
  targetPath: '/home/user/.codex/skills/release-notes/SKILL.md',
};

const REVISION: AutoLearnProposal = {
  id: 'p-3',
  createdAt: '2026-01-01T00:00:03.000Z',
  provider: 'claude',
  cwd: '/work/app',
  kind: 'revision',
  scope: 'project',
  text: 'Use pnpm for every package command, and run the linter before a commit.',
  reason: 'The agent ran npm again.',
  replaces: ['Use pnpm, never npm.', 'Run the linter before a commit.'],
  targetPath: '/work/app/CLAUDE.md',
  noteCount: 12,
  noteBudget: 40,
};

// The skill's body spans two lines, and the page collapses the line break when it is searched for.
const SKILL_TEXT = /1\. Read the log\.\s+2\. Group the changes\./;

const json = (body: unknown, init?: ResponseInit) => new Response(JSON.stringify(body), init);

type Stub = {
  /** The state the first load returns. */
  loaded?: AutoLearnStatus;
  /** The proposals the first load returns. */
  proposals?: AutoLearnProposal[];
  /** Answers a settings change or the Codex approval. */
  answerUpdate?: (change: unknown) => Response;
  /** Answers a decision on a proposal. */
  answerDecision?: (decision: string) => Response;
  /** Holds back the answer to a list request, which names the proposals of the moment it was sent. */
  delayList?: () => Promise<void>;
};

/** Answers the tab's requests, and records every change and decision it sends. */
function stubApi({ loaded = status(), proposals = [], answerUpdate, answerDecision, delayList }: Stub = {}) {
  const changes: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const models = url.match(/\/api\/providers\/(\w+)\/models$/);
    if (models) {
      const OPTIONS = CATALOGS[models[1]].map((value) => ({ value, label: `Label ${value}` }));
      return json({ success: true, data: { models: { OPTIONS, DEFAULT: OPTIONS[0].value } } });
    }
    const decision = url.match(/\/api\/auto-learn\/proposals\/([^/]+)(\/approve)?$/);
    if (decision && (method === 'POST' || method === 'DELETE')) {
      // An approval is recorded with its body: the file and the imports the card showed.
      const sent = method === 'POST' ? `approve ${decision[1]} ${String(init?.body)}` : `dismiss ${decision[1]}`;
      changes.push(sent);
      return (answerDecision ?? (() => json({ proposals: [] })))(sent);
    }
    if (url.endsWith('/api/auto-learn/proposals')) {
      const waiting = [...proposals];
      await delayList?.();
      return json({ proposals: waiting });
    }
    if (url.endsWith('/api/auto-learn/codex-approval') && method === 'POST') {
      changes.push('codex-approval');
      return (answerUpdate ?? (() => json(loaded)))('codex-approval');
    }
    if (url.endsWith('/api/auto-learn') && method === 'PUT') {
      const change = JSON.parse(String(init?.body));
      changes.push(change);
      return (answerUpdate ?? (() => json(loaded)))(change);
    }
    if (url.endsWith('/api/auto-learn')) {
      return json(loaded);
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  }));
  return changes;
}

const CODEX_COMMAND = '"/usr/bin/node" "/home/user/.cloudcli/auto-learn/session-hook.mjs" hook codex';

/** Auto learn on with both CLIs set up, and the Codex hook in the approval state given. */
const installed = (
  approval: 'approved' | 'needed' | 'unknown',
  overrides: Partial<AutoLearnStatus> = {},
): AutoLearnStatus => status({
  enabled: true,
  providers: [
    { provider: 'claude', available: true, hookInstalled: true, hookFilePath: '/home/user/.claude/settings.json' },
    { provider: 'codex', available: true, hookInstalled: true, hookFilePath: '/home/user/.codex/hooks.json', hookCommand: CODEX_COMMAND, approval },
  ],
  ...overrides,
});

/** The groups of the learner picker, each with the labels of its options. */
const groupsOf = (picker: HTMLSelectElement): Record<string, string[]> => Object.fromEntries(
  [...picker.querySelectorAll('optgroup')].map((group) => [
    group.label,
    [...group.querySelectorAll('option')].map((option) => option.text),
  ]),
);

/** The card that shows the given proposal text. */
const cardOf = (text: string | RegExp): HTMLElement => {
  const card = screen.getByText(text).closest('pre')?.parentElement;
  assert.ok(card);
  return card;
};

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

test('shows the state the server reports, and offers the models of the one CLI that is set up', async () => {
  stubApi();
  render(<AutoLearnSettingsTab />);

  const toggle = await screen.findByRole('switch', { name: 'Learn from finished sessions' });
  await waitFor(() => assert.equal(toggle.hasAttribute('disabled'), false));
  assert.equal(toggle.getAttribute('aria-checked'), 'false');

  const picker = await screen.findByRole('combobox', { name: 'Learner model' }) as HTMLSelectElement;
  await waitFor(() => assert.equal(picker.options.length, 3));
  assert.equal(picker.selectedOptions[0].text, 'Label haiku');
  assert.deepEqual(groupsOf(picker), {
    'Claude Code': ['Label default', 'Label haiku', 'Label global.anthropic.claude-haiku-5-5'],
  });
  assert.ok(screen.getByText('Runs through Claude Code'));
  // Codex is not set up: its catalog is never asked for.
  assert.equal(vi.mocked(fetch).mock.calls.some(([input]) => String(input).includes('/providers/codex/')), false);

  assert.ok(screen.getByText('No hook in /home/user/.claude/settings.json'));
  assert.ok(screen.getByText('Not set up on this machine'));
  assert.ok(await screen.findByText('No proposals are waiting.'));
});

test('turning it on sends the flag alone and shows what the server installed', async () => {
  const changes = stubApi({ answerUpdate: () => json(installed('unknown')) });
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
  const changes = stubApi({ loaded: installed('needed'), answerUpdate: () => json(installed('approved')) });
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
  stubApi({
    loaded: installed('needed'),
    answerUpdate: () => json({ success: false, error: { code: 'CODEX_APP_SERVER_ERROR', message: 'unknown method config/batchWrite' } }, { status: 502 }),
  });
  render(<AutoLearnSettingsTab />);

  fireEvent.click(await screen.findByRole('button', { name: 'Approve in Codex' }));

  assert.equal((await screen.findByRole('alert')).textContent, 'unknown method config/batchWrite');
  assert.ok(screen.getByRole('button', { name: 'Approve in Codex' }));
});

test('the picker groups the models by CLI, and a model of another CLI is sent with that CLI', async () => {
  const changes = stubApi({
    loaded: installed('approved'),
    answerUpdate: () => json(installed('approved', { learner: { provider: 'codex', model: 'gpt-6-luna' } })),
  });
  render(<AutoLearnSettingsTab />);

  const picker = await screen.findByRole('combobox', { name: 'Learner model' }) as HTMLSelectElement;
  await waitFor(() => assert.equal(picker.options.length, 5));
  assert.deepEqual(groupsOf(picker), {
    'Claude Code': ['Label default', 'Label haiku', 'Label global.anthropic.claude-haiku-5-5'],
    Codex: ['Label gpt-6-astra', 'Label gpt-6-luna'],
  });

  fireEvent.change(picker, { target: { value: 'codex gpt-6-luna' } });

  assert.ok(await screen.findByText('Runs through Codex'));
  assert.equal(picker.selectedOptions[0].text, 'Label gpt-6-luna');
  assert.deepEqual(changes, [{ learner: { provider: 'codex', model: 'gpt-6-luna' } }]);
});

test('a stored learner that no loaded catalog lists stays selected under its model id', async () => {
  // The learner's CLI is not set up here, and a model id may hold dots and colons.
  stubApi({ loaded: status({ learner: { provider: 'codex', model: 'us.openai.gpt-6.2-sol-v1:0' } }) });
  render(<AutoLearnSettingsTab />);

  const picker = await screen.findByRole('combobox', { name: 'Learner model' }) as HTMLSelectElement;
  await waitFor(() => assert.equal(picker.options.length, 4));
  assert.equal(picker.value, 'codex us.openai.gpt-6.2-sol-v1:0');
  assert.equal(picker.selectedOptions[0].text, 'us.openai.gpt-6.2-sol-v1:0');
  assert.deepEqual(Object.keys(groupsOf(picker)), ['Claude Code']);
});

test('a refused change shows the server\'s reason and keeps the old state', async () => {
  stubApi({
    answerUpdate: () => json(
      { success: false, error: { code: 'AUTO_LEARN_HOOK_FILE_INVALID', message: '/home/user/.claude/settings.json is not valid JSON. Auto learn left it unchanged.' } },
      { status: 409 },
    ),
  });
  render(<AutoLearnSettingsTab />);

  const toggle = await screen.findByRole('switch', { name: 'Learn from finished sessions' });
  await waitFor(() => assert.equal(toggle.hasAttribute('disabled'), false));
  fireEvent.click(toggle);

  const alert = await screen.findByRole('alert');
  assert.equal(alert.textContent, '/home/user/.claude/settings.json is not valid JSON. Auto learn left it unchanged.');
  assert.equal(toggle.getAttribute('aria-checked'), 'false');
});

test('a proposal card shows the text, the file it goes to, and why', async () => {
  stubApi({ proposals: [INSTRUCTION, SKILL] });
  render(<AutoLearnSettingsTab />);

  await screen.findByText(INSTRUCTION.text);
  const instruction = within(cardOf(INSTRUCTION.text));
  assert.ok(instruction.getByText('Project instruction'));
  assert.ok(instruction.getByText('Claude Code session in /work/app'));
  assert.ok(instruction.getByText('/work/app/CLAUDE.md'));
  assert.ok(instruction.getByText(/Adds a note to/));
  assert.ok(instruction.getByText('Why: The user corrected the agent.'));
  // A server that sends no note count gets no line about it.
  assert.equal(instruction.queryByText(/Auto learn notes/) === null, true);

  // A skill card also carries the skill's name and what it is for.
  const skill = within(cardOf(SKILL_TEXT));
  assert.ok(skill.getByText('User skill'));
  assert.ok(skill.getByText('release-notes'));
  assert.ok(skill.getByText('Writes release notes when a release is cut.'));
  assert.ok(skill.getByText('/home/user/.codex/skills/release-notes/SKILL.md'));
  assert.ok(skill.getByText(/Creates/));
  assert.equal(screen.queryByText('No proposals are waiting.'), null);
});

test('a card for a CLAUDE.md that will be created next to an AGENTS.md says so, with the import it starts with', async () => {
  const changes = stubApi({ proposals: [{ ...INSTRUCTION, targetImports: ['@AGENTS.md'] }] });
  render(<AutoLearnSettingsTab />);

  await screen.findByText(INSTRUCTION.text);
  const card = within(cardOf(INSTRUCTION.text));
  assert.ok(card.getByText(/Creates/));
  assert.equal(card.queryByText(/Adds a note to/) === null, true);
  assert.ok(card.getByText('/work/app/CLAUDE.md'));
  assert.ok(card.getByText('The new file starts with @AGENTS.md, and Claude Code keeps reading AGENTS.md through it.'));

  // The approval names the file and the import the card shows.
  fireEvent.click(card.getByRole('button', { name: 'Approve' }));
  await waitFor(() => assert.deepEqual(changes, ['approve p-1 {"targetPath":"/work/app/CLAUDE.md","targetImports":["@AGENTS.md"]}']));
});

test('a revision card shows the notes it takes out, the text it puts there, and how many notes the file holds', async () => {
  const removal: AutoLearnProposal = {
    ...REVISION,
    id: 'p-4',
    scope: 'user',
    // The server takes a text of blanks for no text, and removes the notes.
    text: ' \n',
    replaces: ['Answer briefly.'],
    targetPath: '/home/user/.claude/CLAUDE.md',
    noteCount: 3,
  };
  const removalOfTwo: AutoLearnProposal = { ...removal, id: 'p-5', replaces: ['Dates are ISO 8601.', 'Times are UTC.'] };
  const changes = stubApi({ proposals: [REVISION, removal, removalOfTwo] });
  render(<AutoLearnSettingsTab />);

  await screen.findByText(REVISION.text);
  const card = within(cardOf(REVISION.text));
  assert.ok(card.getByText('Project note revision'));
  assert.ok(card.getByText('Replaces these notes'));
  // The notes a revision takes out are marked as deleted text, and the one it puts there as inserted.
  assert.equal(card.getByText('Use pnpm, never npm.').tagName, 'DEL');
  assert.equal(card.getByText('Run the linter before a commit.').tagName, 'DEL');
  assert.ok(card.getByText('With this note'));
  assert.equal(card.getByText(REVISION.text).tagName, 'INS');
  assert.ok(card.getByText(/Revises the notes in/));
  assert.ok(card.getByText('/work/app/CLAUDE.md'));
  assert.ok(card.getByText('This file holds 12 of at most 40 Auto learn notes.'));
  assert.ok(card.getByText('Why: The agent ran npm again.'));
  const approve = card.getByRole('button', { name: 'Approve' });
  assert.deepEqual([approve.hasAttribute('disabled'), approve.hasAttribute('aria-describedby')], [false, false]);

  // A revision with no text of its own removes its notes: the card shows them, and nothing to put there.
  const removalCard = cardOf('Answer briefly.').parentElement;
  assert.ok(removalCard);
  assert.ok(within(removalCard).getByText('User note revision'));
  assert.ok(within(removalCard).getByText('Removes this note'));
  assert.equal(within(removalCard).queryByText('With this note') === null, true);
  assert.equal(removalCard.querySelectorAll('pre').length, 1);
  assert.ok(within(removalCard).getByText('This file holds 3 of at most 40 Auto learn notes.'));
  const removalOfTwoCard = cardOf('Times are UTC.').parentElement;
  assert.ok(removalOfTwoCard);
  assert.ok(within(removalOfTwoCard).getByText('Removes these notes'));
  assert.equal(removalOfTwoCard.querySelectorAll('pre').length, 2);

  // The approval names the file the card shows, as for every proposal.
  fireEvent.click(approve);
  await waitFor(() => assert.deepEqual(changes, ['approve p-3 {"targetPath":"/work/app/CLAUDE.md"}']));
});

test('an instruction for a file with no notes yet says what else the approval writes', async () => {
  stubApi({ proposals: [{ ...INSTRUCTION, noteBudget: 40 }, { ...SKILL }] });
  render(<AutoLearnSettingsTab />);

  await screen.findByText(INSTRUCTION.text);
  const instruction = within(cardOf(INSTRUCTION.text));
  assert.ok(instruction.getByText('This file has no Auto learn notes yet. The note goes under a new heading, "Auto learn notes", between two marker lines.'));
  assert.equal(instruction.getByRole('button', { name: 'Approve' }).hasAttribute('disabled'), false);
  // An instruction's text is plain text: nothing is taken out for it.
  assert.equal(screen.getByText(INSTRUCTION.text).tagName, 'PRE');
  // A skill has no notes to count.
  assert.equal(within(cardOf(SKILL_TEXT)).queryByText(/Auto learn notes/) === null, true);
});

test('a card the server would refuse to approve says why in the server\'s words, and offers no approval', async () => {
  const full = '/work/app/CLAUDE.md holds 40 Auto learn notes, and a file takes 40. Approve a revision of them, or remove a note from the file, before this one.';
  const gone = '/work/app/CLAUDE.md no longer holds the notes this proposal replaces as its card shows them. Dismiss the proposal.';
  const changes = stubApi({
    proposals: [
      // A reason comes with no count of notes. Where one came with it all the same, the reason is shown.
      { ...INSTRUCTION, refusal: full, noteCount: 40, noteBudget: 40 },
      // The file of this revision is gone, and a file created in its place would start with an import.
      { ...REVISION, replaces: ['Use pnpm, never npm.'], noteCount: undefined, noteBudget: undefined, refusal: gone, targetImports: ['@AGENTS.md'] },
    ],
  });
  render(<AutoLearnSettingsTab />);

  await screen.findByText(INSTRUCTION.text);
  for (const [text, refusal] of [[INSTRUCTION.text, full], [REVISION.text, gone]]) {
    const card = within(cardOf(text));
    const reasonLine = card.getByText(refusal);
    assert.equal(reasonLine.className.includes('text-destructive'), true);
    // The reason stands where the count of the file's notes would.
    assert.equal(card.queryByText(/of at most 40|no Auto learn notes yet/) === null, true);
    const approve = card.getByRole('button', { name: 'Approve' });
    assert.equal(approve.hasAttribute('disabled'), true);
    // The button names the line that says why.
    assert.notEqual(reasonLine.id, '');
    assert.equal(approve.getAttribute('aria-describedby'), reasonLine.id);
    assert.equal(card.getByRole('button', { name: 'Dismiss' }).hasAttribute('disabled'), false);
  }

  // The card still shows what the revision would have changed. A revision creates no file: no word on imports.
  const revision = within(cardOf(REVISION.text));
  assert.ok(revision.getByText('Replaces this note'));
  assert.ok(revision.getByText('Use pnpm, never npm.'));
  assert.ok(revision.getByText(/Revises the notes in/));
  assert.equal(revision.queryByText(/The new file starts with/) === null, true);
  fireEvent.click(revision.getByRole('button', { name: 'Dismiss' }));
  await waitFor(() => assert.deepEqual(changes, ['dismiss p-3']));
});

test('approving and dismissing send the proposal\'s id, take the cards the server leaves, and tell the sidebar', async () => {
  const changes = stubApi({
    proposals: [INSTRUCTION, SKILL],
    answerDecision: (decision) => json({ proposals: decision.startsWith('approve p-1 ') ? [SKILL] : [] }),
  });
  const changed = vi.fn();
  window.addEventListener(AUTO_LEARN_PROPOSALS_CHANGED_EVENT, changed);
  try {
    render(<AutoLearnSettingsTab />);

    await screen.findByText(INSTRUCTION.text);
    fireEvent.click(within(cardOf(INSTRUCTION.text)).getByRole('button', { name: 'Approve' }));
    // A boolean, not the element: a failed comparison of a DOM node prints the whole node, React internals included.
    await waitFor(() => assert.equal(screen.queryByText(INSTRUCTION.text) === null, true));
    assert.ok(screen.getByText('release-notes'));

    fireEvent.click(within(cardOf(SKILL_TEXT)).getByRole('button', { name: 'Dismiss' }));
    assert.ok(await screen.findByText('No proposals are waiting.'));

    assert.deepEqual(changes, ['approve p-1 {"targetPath":"/work/app/CLAUDE.md"}', 'dismiss p-2']);
    assert.equal(changed.mock.calls.length, 2);
  } finally {
    window.removeEventListener(AUTO_LEARN_PROPOSALS_CHANGED_EVENT, changed);
  }
});

test('a proposal stored while the tab is open shows when the window gets the focus back', async () => {
  const waiting: AutoLearnProposal[] = [];
  stubApi({ proposals: waiting });
  render(<AutoLearnSettingsTab />);
  assert.ok(await screen.findByText('No proposals are waiting.'));

  waiting.push(INSTRUCTION);
  fireEvent(window, new Event('focus'));

  assert.ok(await screen.findByText(INSTRUCTION.text));
  assert.equal(screen.queryByText('No proposals are waiting.') === null, true);
});

test('a list answer from before a decision does not bring the decided card back', async () => {
  let releaseList = () => undefined as void;
  let isListHeld = false;
  stubApi({
    proposals: [INSTRUCTION],
    delayList: () => (isListHeld ? new Promise<void>((resolve) => { releaseList = resolve; }) : Promise.resolve()),
  });
  render(<AutoLearnSettingsTab />);
  await screen.findByText(INSTRUCTION.text);

  // A refresh is on its way, and names the card that is about to be dismissed.
  isListHeld = true;
  fireEvent(window, new Event('focus'));
  fireEvent.click(within(cardOf(INSTRUCTION.text)).getByRole('button', { name: 'Dismiss' }));
  assert.ok(await screen.findByText('No proposals are waiting.'));

  releaseList();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(screen.queryByText(INSTRUCTION.text) === null, true);
  assert.ok(screen.getByText('No proposals are waiting.'));
});

test('a refused approval reloads the cards: the card may be out of date', async () => {
  const moved: AutoLearnProposal = { ...INSTRUCTION, targetPath: '/work/CLAUDE.md' };
  const waiting = [INSTRUCTION];
  stubApi({
    proposals: waiting,
    answerDecision: () => {
      // The server has the proposal going to another file by now.
      waiting[0] = moved;
      return json(
        { success: false, error: { code: 'AUTO_LEARN_TARGET_CHANGED', message: 'This proposal now goes to /work/CLAUDE.md. Read its card again before approving it.' } },
        { status: 409 },
      );
    },
  });
  render(<AutoLearnSettingsTab />);

  await screen.findByText(INSTRUCTION.text);
  fireEvent.click(within(cardOf(INSTRUCTION.text)).getByRole('button', { name: 'Approve' }));

  assert.equal(
    (await screen.findByRole('alert')).textContent,
    'This proposal now goes to /work/CLAUDE.md. Read its card again before approving it.',
  );
  assert.ok(await screen.findByText('/work/CLAUDE.md'));
  assert.equal(screen.queryByText('/work/app/CLAUDE.md') === null, true);
});

test('an approval the server refuses shows its reason and keeps the card', async () => {
  stubApi({
    proposals: [SKILL],
    answerDecision: () => json(
      { success: false, error: { code: 'AUTO_LEARN_SKILL_EXISTS', message: 'A skill named "release-notes" already exists at /home/user/.codex/skills/release-notes.' } },
      { status: 409 },
    ),
  });
  render(<AutoLearnSettingsTab />);

  await screen.findByText('release-notes');
  fireEvent.click(within(cardOf(SKILL_TEXT)).getByRole('button', { name: 'Approve' }));

  assert.equal(
    (await screen.findByRole('alert')).textContent,
    'A skill named "release-notes" already exists at /home/user/.codex/skills/release-notes.',
  );
  assert.ok(screen.getByText('release-notes'));
});
