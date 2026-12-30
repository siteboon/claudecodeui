import assert from 'node:assert/strict';
import test from 'node:test';

import { createStarPromptService } from '../star-prompt.service.js';

type Dependencies = Parameters<typeof createStarPromptService>[0];

const DAY_MS = 86_400_000;
const START = Date.parse('2026-01-01T12:00:00.000Z');
const STARRED = 'user/starred/siteboon/claudecodeui';

/** A failed gh run, as execFile rejects with it. */
const ghError = (stderr: string) => Object.assign(new Error('Command failed: gh'), { stderr });
const NOT_STARRED = ghError('gh: Not Found (HTTP 404)');

/**
 * A service on an install that is due for its first ask, with GitHub answering
 * "not starred" for @octocat. `gh` maps the endpoint to what the CLI prints or
 * fails with.
 */
function createHarness(overrides: Partial<Dependencies> = {}) {
  const harness = {
    state: null as string | null,
    now: START,
    conversations: 10,
    conversationsSinceAsk: 0,
    calls: [] as string[][],
    gh: { check: NOT_STARRED as string | Error, user: 'octocat\n' as string | Error, star: '' as string | Error },
    /** Runs while gh is being asked, to act in the middle of a check. */
    duringGh: () => {},
  };
  const service = createStarPromptService({
    isPlatform: false,
    countStartedConversations: (since) => since ? harness.conversationsSinceAsk : harness.conversations,
    readState: () => harness.state,
    writeState: (value) => { harness.state = value; },
    runGh: async (args) => {
      harness.calls.push(args);
      harness.duringGh();
      const answer = args.includes('PUT')
        ? harness.gh.star
        : args.includes(STARRED) ? harness.gh.check : harness.gh.user;
      if (answer instanceof Error) throw answer;
      return { stdout: answer };
    },
    now: () => new Date(harness.now),
    logWarn: () => undefined,
    ...overrides,
  });
  return { harness, service };
}

test('the first ask waits for ten conversations and does not contact GitHub before that', async () => {
  const { harness, service } = createHarness();
  harness.conversations = 9;
  assert.equal(await service.claimPrompt(), null);
  assert.equal(harness.calls.length, 0);

  harness.conversations = 10;
  assert.deepEqual(await service.claimPrompt(), { mode: 'gh', account: 'octocat' });
  // An Enterprise login must not answer for github.com.
  for (const call of harness.calls) {
    assert.deepEqual(call.slice(0, 3), ['api', '--hostname', 'github.com']);
  }
});

test('the second ask needs both two weeks and twenty more conversations, and there is no third', async () => {
  const { harness, service } = createHarness();
  assert.ok(await service.claimPrompt());
  assert.equal(await service.claimPrompt(), null);

  harness.now = START + 14 * DAY_MS;
  harness.conversationsSinceAsk = 19;
  assert.equal(await service.claimPrompt(), null);

  harness.now = START + 13 * DAY_MS;
  harness.conversationsSinceAsk = 20;
  assert.equal(await service.claimPrompt(), null);

  harness.now = START + 14 * DAY_MS;
  assert.ok(await service.claimPrompt());

  harness.now = START + 400 * DAY_MS;
  harness.conversationsSinceAsk = 5000;
  assert.equal(await service.claimPrompt(), null);
});

test('someone who already starred is never asked, and is looked up only once', async () => {
  const { harness, service } = createHarness();
  harness.gh.check = '';
  assert.equal(await service.claimPrompt(), null);
  assert.equal(await service.claimPrompt(), null);
  assert.equal(harness.calls.length, 1);
});

test('without a usable GitHub login the prompt links to the repository', async () => {
  const failures = [
    Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }),
    ghError('To get started with GitHub CLI, please run:  gh auth login'),
    ghError('gh: Bad credentials (HTTP 401)'),
  ];
  for (const failure of failures) {
    const { harness, service } = createHarness();
    harness.gh.check = failure;
    assert.deepEqual(await service.claimPrompt(), { mode: 'web' });
  }

  // Not starred, but nobody to name: one click must say whose account it uses.
  const { harness, service } = createHarness();
  harness.gh.user = ghError('gh: Forbidden (HTTP 403)');
  assert.deepEqual(await service.claimPrompt(), { mode: 'web' });
});

test('two browsers asking at the same moment get one prompt between them', async () => {
  const { service } = createHarness();
  const prompts = await Promise.all([service.claimPrompt(), service.claimPrompt()]);
  assert.deepEqual(prompts, [{ mode: 'gh', account: 'octocat' }, null]);
});

test('opening the repository ends the prompt, also in the middle of a check', async () => {
  const opened = createHarness();
  opened.service.recordRepositoryOpened();
  assert.equal(await opened.service.claimPrompt(), null);
  assert.equal(opened.harness.calls.length, 0);

  const midCheck = createHarness();
  midCheck.harness.duringGh = () => midCheck.service.recordRepositoryOpened();
  assert.equal(await midCheck.service.claimPrompt(), null);
});

test('starring ends the prompt; a refused star does not', async () => {
  const { harness, service } = createHarness();
  await service.claimPrompt();
  harness.now = START + 30 * DAY_MS;
  harness.conversationsSinceAsk = 50;

  harness.gh.star = ghError('gh: Resource not accessible by personal access token (HTTP 403)');
  assert.deepEqual(await service.star(), { starred: false });
  assert.equal((JSON.parse(harness.state!) as { finished: boolean }).finished, false);

  harness.gh.star = '';
  assert.deepEqual(await service.star(), { starred: true });
  assert.deepEqual(harness.calls.at(-1), ['api', '--hostname', 'github.com', '--method', 'PUT', STARRED]);
  assert.equal(await service.claimPrompt(), null);
});

test('hosted instances ask with the link and never use the server\'s GitHub login', async () => {
  const { harness, service } = createHarness({ isPlatform: true });
  harness.conversations = 9;
  assert.equal(await service.claimPrompt(), null);

  harness.conversations = 10;
  assert.deepEqual(await service.claimPrompt(), { mode: 'web' });
  assert.equal(await service.claimPrompt(), null);

  assert.deepEqual(await service.star(), { starred: false });
  assert.equal(harness.calls.length, 0);
});

test('unreadable state counts as already asked', async () => {
  const { harness, service } = createHarness();
  harness.state = '{"asks":';
  assert.equal(await service.claimPrompt(), null);
});
