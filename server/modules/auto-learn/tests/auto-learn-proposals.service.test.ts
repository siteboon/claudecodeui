import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { AutoLearnProposal } from '@/shared/types.js';

import { createAutoLearnProposalsService } from '../auto-learn-proposals.service.js';

type ProposalsService = ReturnType<typeof createAutoLearnProposalsService>;

// What `symlink` fails with where the platform or the user's rights allow no link.
const SYMLINK_UNSUPPORTED_CODES = new Set(['EACCES', 'EINVAL', 'ENOSYS', 'ENOTSUP', 'EPERM']);

/** Approves a proposal the way Settings does: with the file and the imports its card shows at that moment. */
const approveAsReviewed = (service: ProposalsService) => async (id: string) => {
  const card = (await service.list()).proposals.find((proposal) => proposal.id === id);
  return service.approve(id, { targetPath: card?.targetPath ?? '', targetImports: card?.targetImports });
};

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

test('a Claude Code proposal for a project with an AGENTS.md alone creates a CLAUDE.md that imports it', async () => {
  const { project, service, store, cleanup } = await setup();
  try {
    await mkdir(path.join(project, '.claude'));
    await writeFile(path.join(project, 'AGENTS.md'), 'Run make check.\n');
    await writeFile(path.join(project, '.claude', 'AGENTS.md'), 'App checks.\n');
    const first = await store({});
    await store({ text: 'Run the linter before a commit.' });
    await store({ provider: 'codex' });

    // Claude Code's own file takes the proposal. Codex's goes to the AGENTS.md both CLIs read.
    const { proposals } = await service.list();
    assert.deepEqual(proposals.map(({ targetPath, targetImports }) => ({ targetPath, targetImports })), [
      { targetPath: path.join(project, 'CLAUDE.md'), targetImports: ['@AGENTS.md', '@.claude/AGENTS.md'] },
      { targetPath: path.join(project, 'CLAUDE.md'), targetImports: ['@AGENTS.md', '@.claude/AGENTS.md'] },
      { targetPath: path.join(project, 'AGENTS.md'), targetImports: undefined },
    ]);

    // The new file starts with the imports: Claude Code keeps reading the AGENTS.md files through them.
    const afterFirst = await approveAsReviewed(service)(first);
    assert.equal(
      await readFile(path.join(project, 'CLAUDE.md'), 'utf8'),
      '@AGENTS.md\n@.claude/AGENTS.md\n\nUse pnpm in this project, never npm.\n',
    );
    assert.equal(await readFile(path.join(project, 'AGENTS.md'), 'utf8'), 'Run make check.\n');

    // The CLAUDE.md exists now: the next proposal is appended to it, with no second set of imports.
    assert.deepEqual(
      { targetPath: afterFirst.proposals[0].targetPath, targetImports: afterFirst.proposals[0].targetImports },
      { targetPath: path.join(project, 'CLAUDE.md'), targetImports: undefined },
    );
    await approveAsReviewed(service)(afterFirst.proposals[0].id);
    assert.equal(
      await readFile(path.join(project, 'CLAUDE.md'), 'utf8'),
      '@AGENTS.md\n@.claude/AGENTS.md\n\nUse pnpm in this project, never npm.\n\nRun the linter before a commit.\n',
    );
  } finally {
    await cleanup();
  }
});

test('a project instruction goes to the nearest file its CLI reads, and never hides an AGENTS.md from Claude Code', async () => {
  const { home, repository, project, service, store, cleanup } = await setup();
  try {
    const claudeProposal = await store({});
    const codexProposal = await store({ provider: 'codex' });
    const targets = async (): Promise<string[]> => (await service.list()).proposals.map((proposal) => proposal.targetPath);

    // An AGENTS.md above the repository belongs to other projects too, and takes no proposal. Claude Code
    // reads it for this session, and a new CLAUDE.md would stop that: a new AGENTS.md takes the proposal.
    await writeFile(path.join(home, 'work', 'AGENTS.md'), 'For every project.\n');
    assert.deepEqual(await targets(), [path.join(project, 'AGENTS.md'), path.join(project, 'AGENTS.md')]);
    assert.deepEqual((await service.list()).proposals.map((proposal) => proposal.targetImports), [undefined, undefined]);

    // The AGENTS.md sits above the session's directory. Claude Code skips an import that leaves that
    // directory, and a new CLAUDE.md would stop it from reading the AGENTS.md: the AGENTS.md takes the proposal.
    await writeFile(path.join(repository, 'AGENTS.md'), 'Run make check.\n');
    assert.deepEqual(await targets(), [path.join(repository, 'AGENTS.md'), path.join(repository, 'AGENTS.md')]);
    const afterApproval = await approveAsReviewed(service)(claudeProposal);
    assert.equal(await readFile(path.join(repository, 'AGENTS.md'), 'utf8'), 'Run make check.\n\nUse pnpm in this project, never npm.\n');
    assert.deepEqual(afterApproval.proposals.map((proposal) => proposal.id), [codexProposal]);
    assert.equal(afterApproval.proposals[0].targetImports, undefined);

    // Codex reads an override file in place of the AGENTS.md next to it.
    await writeFile(path.join(project, 'AGENTS.override.md'), 'Skip the slow suite.\n');
    await store({});
    assert.deepEqual(await targets(), [path.join(project, 'AGENTS.override.md'), path.join(repository, 'AGENTS.md')]);

    // The user's local file makes Claude Code skip AGENTS.md, and takes no proposal itself.
    await writeFile(path.join(project, 'CLAUDE.local.md'), 'My sandbox URL.\n');
    assert.equal((await targets())[1], path.join(project, 'CLAUDE.md'));

    // A CLAUDE.md counts in either of its two places, and the nearest one is taken.
    await mkdir(path.join(repository, '.claude'));
    await writeFile(path.join(repository, '.claude', 'CLAUDE.md'), 'Use pnpm.\n');
    assert.equal((await targets())[1], path.join(repository, '.claude', 'CLAUDE.md'));
    await writeFile(path.join(project, 'CLAUDE.md'), 'App rules.\n');
    assert.equal((await targets())[1], path.join(project, 'CLAUDE.md'));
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

    const afterFirst = await approveAsReviewed(service)(projectProposal);
    assert.equal(
      await readFile(path.join(repository, 'CLAUDE.md'), 'utf8'),
      '# Repo\n\n- Existing rule.\n\nUse pnpm in this project, never npm.\n',
    );
    assert.deepEqual(afterFirst.proposals.map((proposal) => proposal.id), [userProposal, newFileProposal]);

    await approveAsReviewed(service)(userProposal);
    assert.equal(await readFile(path.join(home, '.claude', 'CLAUDE.md'), 'utf8'), 'Answer briefly.\n');

    await approveAsReviewed(service)(newFileProposal);
    assert.equal(await readFile(path.join(project, 'AGENTS.md'), 'utf8'), '- Run make check before a commit.\n');
    assert.deepEqual(await readdir(proposalsDirectory), []);
  } finally {
    await cleanup();
  }
});

test('an instruction approved for a linked file lands in the file the link points at', async (t) => {
  const { home, service, store, cleanup } = await setup();
  try {
    const steeringFile = path.join(home, 'steering.md');
    await writeFile(steeringFile, '# Steering\n');
    try {
      await symlink(steeringFile, path.join(home, '.claude', 'CLAUDE.md'), 'file');
    } catch (error) {
      // Windows links a file only in Developer Mode or for an administrator.
      if (!SYMLINK_UNSUPPORTED_CODES.has((error as NodeJS.ErrnoException).code ?? '')) {
        throw error;
      }
      t.skip('File links cannot be created in this environment');
      return;
    }

    await approveAsReviewed(service)(await store({ scope: 'user', text: 'Answer briefly.' }));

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

    await approveAsReviewed(service)(projectSkill);
    assert.equal(
      await readFile(path.join(project, '.claude', 'skills', 'release-notes', 'SKILL.md'), 'utf8'),
      '---\nname: release-notes\ndescription: "Writes release notes: \\"what changed\\", when a release is cut."\n---\n\n1. Read the log.\n2. Group the changes.\n',
    );

    // The user already has a skill of that name.
    const existing = path.join(home, '.codex', 'skills', 'release-notes', 'SKILL.md');
    await mkdir(path.dirname(existing), { recursive: true });
    await writeFile(existing, 'mine\n');
    await assert.rejects(approveAsReviewed(service)(userSkill), { code: 'AUTO_LEARN_SKILL_EXISTS', statusCode: 409 });
    assert.equal(await readFile(existing, 'utf8'), 'mine\n');
    // The refused proposal still waits.
    assert.deepEqual(await readdir(proposalsDirectory), [`${userSkill}.json`]);
  } finally {
    await cleanup();
  }
});

test('a skill whose file cannot be written leaves no folder behind, and the approval can be repeated', {
  skip: process.platform === 'win32' || process.getuid?.() === 0 ? 'needs POSIX permissions and a user other than root' : false,
}, async () => {
  const { home, service, store, cleanup } = await setup();
  const skillsDirectory = path.join(home, '.claude', 'skills');
  try {
    const skill = await store({ kind: 'skill', scope: 'user', name: 'release-notes', description: 'Writes release notes.', text: '1. Read the log.' });
    // The skills folder is shared: another skill lives in it.
    await mkdir(path.join(skillsDirectory, 'changelog'), { recursive: true });
    await writeFile(path.join(skillsDirectory, 'changelog', 'SKILL.md'), 'mine\n');

    // New folders get no permissions at all: the skill's folder is created, and the file in it is refused.
    const previousMask = process.umask(0o777);
    try {
      await assert.rejects(approveAsReviewed(service)(skill), { code: 'EACCES' });
    } finally {
      process.umask(previousMask);
    }
    // The failed skill's own folder is gone, and nothing else.
    assert.deepEqual(await readdir(skillsDirectory), ['changelog']);
    assert.equal(await readFile(path.join(skillsDirectory, 'changelog', 'SKILL.md'), 'utf8'), 'mine\n');

    await approveAsReviewed(service)(skill);
    assert.match(await readFile(path.join(skillsDirectory, 'release-notes', 'SKILL.md'), 'utf8'), /^---\nname: release-notes\n/);
  } finally {
    await cleanup();
  }
});

test('an approval is refused when the proposal goes to another file than its card showed', async () => {
  const { repository, project, proposalsDirectory, service, store, cleanup } = await setup();
  try {
    await writeFile(path.join(repository, 'CLAUDE.md'), '# Repo\n');
    const proposal = await store({});
    const [card] = (await service.list()).proposals;
    assert.equal(card.targetPath, path.join(repository, 'CLAUDE.md'));

    // A nearer CLAUDE.md appears after the card was shown.
    await writeFile(path.join(project, 'CLAUDE.md'), '# App\n');
    await assert.rejects(service.approve(proposal, { targetPath: card.targetPath }), {
      code: 'AUTO_LEARN_TARGET_CHANGED',
      statusCode: 409,
      message: `This proposal now goes to ${path.join(project, 'CLAUDE.md')}. Read its card again before approving it.`,
    });
    assert.equal(await readFile(path.join(repository, 'CLAUDE.md'), 'utf8'), '# Repo\n');
    assert.equal(await readFile(path.join(project, 'CLAUDE.md'), 'utf8'), '# App\n');
    assert.deepEqual(await readdir(proposalsDirectory), [`${proposal}.json`]);

    // The imports of a file the approval creates are part of what the card showed.
    await rm(path.join(repository, 'CLAUDE.md'));
    await rm(path.join(project, 'CLAUDE.md'));
    await writeFile(path.join(project, 'AGENTS.md'), 'Run make check.\n');
    await assert.rejects(service.approve(proposal, { targetPath: path.join(project, 'CLAUDE.md') }), { code: 'AUTO_LEARN_TARGET_CHANGED' });
    await service.approve(proposal, { targetPath: path.join(project, 'CLAUDE.md'), targetImports: ['@AGENTS.md'] });
    assert.equal(await readFile(path.join(project, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\n\nUse pnpm in this project, never npm.\n');
  } finally {
    await cleanup();
  }
});

test('two requests for one proposal apply it once', async () => {
  const { repository, service, store, cleanup } = await setup();
  try {
    await writeFile(path.join(repository, 'CLAUDE.md'), '# Repo\n');
    const proposal = await store({});
    const reviewed = { targetPath: path.join(repository, 'CLAUDE.md') };

    const [first, second] = await Promise.allSettled([service.approve(proposal, reviewed), service.approve(proposal, reviewed)]);
    assert.equal(first.status, 'fulfilled');
    assert.equal(second.status, 'rejected');
    assert.equal((second as PromiseRejectedResult).reason.code, 'AUTO_LEARN_PROPOSAL_BUSY');
    assert.equal(await readFile(path.join(repository, 'CLAUDE.md'), 'utf8'), '# Repo\n\nUse pnpm in this project, never npm.\n');

    // The decision has ended: the proposal is gone, and a late request finds none.
    await assert.rejects(service.approve(proposal, reviewed), { code: 'AUTO_LEARN_PROPOSAL_NOT_FOUND' });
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
      await assert.rejects(approveAsReviewed(service)(id), { code: 'AUTO_LEARN_PROPOSAL_NOT_FOUND', statusCode: 404 });
      await assert.rejects(service.dismiss(id), { code: 'AUTO_LEARN_PROPOSAL_NOT_FOUND' });
    }
    assert.equal(JSON.parse(await readFile(outside, 'utf8')).id, 'outside');

    // A project that was deleted since: nothing to append to, and the proposal stays for a dismissal.
    const orphan = await store({ cwd: path.join(home, 'deleted-project') });
    await assert.rejects(approveAsReviewed(service)(orphan), { code: 'AUTO_LEARN_PROJECT_MISSING', statusCode: 409 });
    assert.deepEqual(await readdir(proposalsDirectory), [`${orphan}.json`]);
  } finally {
    await cleanup();
  }
});
