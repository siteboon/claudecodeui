import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { AutoLearnProposal } from '@/shared/types.js';

import { createAutoLearnProposalsService } from '../auto-learn-proposals.service.js';

/** A home with a repository in it, and a proposals service over that home. */
async function setup() {
  const home = await mkdtemp(path.join(os.tmpdir(), 'auto-learn-proposals-'));
  const repository = path.join(home, 'work', 'repo');
  const project = path.join(repository, 'packages', 'app');
  await mkdir(path.join(repository, '.git'), { recursive: true });
  await mkdir(project, { recursive: true });
  await mkdir(path.join(home, '.claude'));
  await mkdir(path.join(home, '.codex'));
  const dataDirectory = path.join(home, '.cloudcli', 'auto-learn');
  const proposalsDirectory = path.join(dataDirectory, 'proposals');
  await mkdir(proposalsDirectory, { recursive: true });

  const service = createAutoLearnProposalsService({
    dataDirectory,
    userInstructionFile: (provider) => (
      provider === 'claude' ? path.join(home, '.claude', 'CLAUDE.md') : path.join(home, '.codex', 'AGENTS.md')
    ),
    userSkillsDirectory: (provider) => path.join(home, provider === 'claude' ? '.claude' : '.codex', 'skills'),
  });

  let sequence = 0;
  /** Stores a proposal the way the worker does, and returns its id. */
  const store = async (overrides: Partial<AutoLearnProposal>): Promise<string> => {
    sequence += 1;
    const id = `proposal-${sequence}`;
    const proposal: AutoLearnProposal = {
      id,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, sequence)).toISOString(),
      provider: 'claude',
      sessionId: 'session-1',
      cwd: project,
      model: 'haiku',
      kind: 'instruction',
      scope: 'project',
      text: 'Use pnpm in this project, never npm.',
      reason: 'The user corrected the agent.',
      ...overrides,
    };
    await writeFile(path.join(proposalsDirectory, `${id}.json`), JSON.stringify(proposal));
    return id;
  };

  return {
    home,
    repository,
    project,
    proposalsDirectory,
    service,
    store,
    cleanup: () => rm(home, { recursive: true, force: true }),
  };
}

test('the list names the file each proposal would change, oldest first', async () => {
  const { home, repository, project, proposalsDirectory, service, store, cleanup } = await setup();
  try {
    assert.deepEqual(await service.list(), { proposals: [] });
    assert.deepEqual(await service.count(), { count: 0 });

    // The repository root has the instruction file the CLI loads for this directory.
    await writeFile(path.join(repository, 'CLAUDE.md'), '# Repo\n');
    await store({});
    await store({ scope: 'user' });
    await store({ provider: 'codex' });
    await store({ provider: 'codex', kind: 'skill', name: 'release-notes', description: 'Writes release notes.', text: '1. Read the log.' });
    await store({ kind: 'skill', scope: 'user', name: 'release-notes', description: 'Writes release notes.', text: '1. Read the log.' });
    // Files that are no proposal give no card.
    await writeFile(path.join(proposalsDirectory, 'half-written.json'), '{ "id": "half');
    await writeFile(path.join(proposalsDirectory, 'bad-skill.json'), JSON.stringify({ id: 'bad-skill', provider: 'claude', kind: 'skill', scope: 'user', cwd: project, text: 'x', name: '../escape' }));

    const { proposals } = await service.list();
    assert.deepEqual(proposals.map((proposal) => [proposal.id, proposal.targetPath]), [
      ['proposal-1', path.join(repository, 'CLAUDE.md')],
      ['proposal-2', path.join(home, '.claude', 'CLAUDE.md')],
      // No AGENTS.md anywhere in the repository: one would be created where the session ran.
      ['proposal-3', path.join(project, 'AGENTS.md')],
      ['proposal-4', path.join(project, '.agents', 'skills', 'release-notes', 'SKILL.md')],
      ['proposal-5', path.join(home, '.claude', 'skills', 'release-notes', 'SKILL.md')],
    ]);
    assert.equal(proposals[0].text, 'Use pnpm in this project, never npm.');
    assert.deepEqual(await service.count(), { count: 7 });
  } finally {
    await cleanup();
  }
});

test('approving an instruction appends its text to the file and drops the proposal', async () => {
  const { home, repository, project, proposalsDirectory, service, store, cleanup } = await setup();
  try {
    await writeFile(path.join(repository, 'CLAUDE.md'), '# Repo\n\n- Existing rule.');
    const projectProposal = await store({});
    const userProposal = await store({ scope: 'user', text: '  Answer briefly.  ' });
    const newFileProposal = await store({ provider: 'codex', text: '- Run make check before a commit.' });

    const afterFirst = await service.approve(projectProposal);
    assert.equal(
      await readFile(path.join(repository, 'CLAUDE.md'), 'utf8'),
      '# Repo\n\n- Existing rule.\n\nUse pnpm in this project, never npm.\n',
    );
    assert.deepEqual(afterFirst.proposals.map((proposal) => proposal.id), [userProposal, newFileProposal]);

    await service.approve(userProposal);
    assert.equal(await readFile(path.join(home, '.claude', 'CLAUDE.md'), 'utf8'), 'Answer briefly.\n');

    await service.approve(newFileProposal);
    assert.equal(await readFile(path.join(project, 'AGENTS.md'), 'utf8'), '- Run make check before a commit.\n');
    assert.deepEqual(await readdir(proposalsDirectory), []);
  } finally {
    await cleanup();
  }
});

test('an instruction approved for a linked file lands in the file the link points at', async () => {
  const { home, service, store, cleanup } = await setup();
  try {
    const steeringFile = path.join(home, 'steering.md');
    await writeFile(steeringFile, '# Steering\n');
    await symlink(steeringFile, path.join(home, '.claude', 'CLAUDE.md'));

    await service.approve(await store({ scope: 'user', text: 'Answer briefly.' }));

    assert.equal(await readFile(steeringFile, 'utf8'), '# Steering\n\nAnswer briefly.\n');
    assert.equal((await lstat(path.join(home, '.claude', 'CLAUDE.md'))).isSymbolicLink(), true);
  } finally {
    await cleanup();
  }
});

test('approving a skill creates it, and one of the same name is never overwritten', async () => {
  const { home, project, proposalsDirectory, service, store, cleanup } = await setup();
  try {
    const skill = { kind: 'skill' as const, name: 'release-notes', description: 'Writes release notes: "what changed", when a release is cut.', text: '1. Read the log.\n2. Group the changes.\n' };
    const projectSkill = await store({ ...skill });
    const userSkill = await store({ ...skill, provider: 'codex', scope: 'user' });

    await service.approve(projectSkill);
    assert.equal(
      await readFile(path.join(project, '.claude', 'skills', 'release-notes', 'SKILL.md'), 'utf8'),
      '---\nname: release-notes\ndescription: "Writes release notes: \\"what changed\\", when a release is cut."\n---\n\n1. Read the log.\n2. Group the changes.\n',
    );

    // The user already has a skill of that name.
    const existing = path.join(home, '.codex', 'skills', 'release-notes', 'SKILL.md');
    await mkdir(path.dirname(existing), { recursive: true });
    await writeFile(existing, 'mine\n');
    await assert.rejects(service.approve(userSkill), { code: 'AUTO_LEARN_SKILL_EXISTS', statusCode: 409 });
    assert.equal(await readFile(existing, 'utf8'), 'mine\n');
    // The refused proposal still waits.
    assert.deepEqual(await readdir(proposalsDirectory), [`${userSkill}.json`]);
  } finally {
    await cleanup();
  }
});

test('dismissing drops the proposal and writes nothing else', async () => {
  const { repository, project, service, store, cleanup } = await setup();
  try {
    const dismissed = await store({});
    const kept = await store({ scope: 'user' });

    const { proposals } = await service.dismiss(dismissed);

    assert.deepEqual(proposals.map((proposal) => proposal.id), [kept]);
    assert.deepEqual(await readdir(project), []);
    assert.deepEqual((await readdir(repository)).sort(), ['.git', 'packages']);
  } finally {
    await cleanup();
  }
});

test('a proposal that is gone, or an id that is no file name, is refused', async () => {
  const { home, proposalsDirectory, service, store, cleanup } = await setup();
  try {
    const outside = path.join(home, 'outside.json');
    await writeFile(outside, JSON.stringify({ id: 'outside', provider: 'claude', kind: 'instruction', scope: 'user', cwd: home, text: 'x' }));

    for (const id of ['missing', '../../outside', '..%2F..%2Foutside', '']) {
      await assert.rejects(service.approve(id), { code: 'AUTO_LEARN_PROPOSAL_NOT_FOUND', statusCode: 404 });
      await assert.rejects(service.dismiss(id), { code: 'AUTO_LEARN_PROPOSAL_NOT_FOUND' });
    }
    assert.equal(JSON.parse(await readFile(outside, 'utf8')).id, 'outside');

    // A project that was deleted since: nothing to append to, and the proposal stays for a dismissal.
    const orphan = await store({ cwd: path.join(home, 'deleted-project') });
    await assert.rejects(service.approve(orphan), { code: 'AUTO_LEARN_PROJECT_MISSING', statusCode: 409 });
    assert.deepEqual(await readdir(proposalsDirectory), [`${orphan}.json`]);
  } finally {
    await cleanup();
  }
});
