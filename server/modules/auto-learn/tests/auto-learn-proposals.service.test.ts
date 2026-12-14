import assert from 'node:assert/strict';
import fsPromises, { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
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
    // A proposal that names no time of its own, as a file another program stored may: it stands first.
    await writeFile(path.join(proposalsDirectory, 'undated.json'), JSON.stringify({ id: 'undated', provider: 'claude', kind: 'instruction', scope: 'user', cwd: project, text: 'x' }));
    // Files whose name is no id a request could carry: no card, and no part of the count.
    for (const name of ['not an id.json', 'a.b.json', 'under_score.json', '.json']) {
      await writeFile(path.join(proposalsDirectory, name), JSON.stringify({ id: 'other', provider: 'claude', kind: 'instruction', scope: 'user', cwd: project, text: 'x' }));
    }

    const { proposals } = await service.list();
    assert.deepEqual(proposals.map((proposal) => [proposal.id, proposal.targetPath]), [
      ['undated', path.join(home, '.claude', 'CLAUDE.md')],
      ['proposal-1', path.join(repository, 'CLAUDE.md')],
      ['proposal-2', path.join(home, '.claude', 'CLAUDE.md')],
      // No AGENTS.md anywhere in the repository: one would be created where the session ran.
      ['proposal-3', path.join(project, 'AGENTS.md')],
      ['proposal-4', path.join(project, '.agents', 'skills', 'release-notes', 'SKILL.md')],
      ['proposal-5', path.join(home, '.claude', 'skills', 'release-notes', 'SKILL.md')],
    ]);
    assert.equal(proposals[1].text, 'Use pnpm in this project, never npm.');
    assert.deepEqual(await service.count(), { count: 8 });
    // It is dismissed as any other.
    assert.deepEqual((await service.dismiss('undated')).proposals.map((proposal) => proposal.id), [
      'proposal-1', 'proposal-2', 'proposal-3', 'proposal-4', 'proposal-5',
    ]);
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
      await assert.rejects(approveAsReviewed(service)(skill), { code: 'AUTO_LEARN_FILE_UNWRITABLE', statusCode: 409 });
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

/**
 * Makes a call of `node:fs/promises` fail for the paths `isTarget` picks, on
 * any platform and for any user. Returns what puts the real call back.
 */
function failFileCalls(
  method: 'rm' | 'appendFile' | 'readFile',
  isTarget: (target: string) => boolean,
  failure: (target: string) => Error,
): () => void {
  const builtIns = fsPromises as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const callForReal = builtIns[method];
  builtIns[method] = (...args: unknown[]) => (
    isTarget(String(args[0])) ? Promise.reject(failure(String(args[0]))) : callForReal(...args)
  );
  syncBuiltinESMExports();
  return () => {
    builtIns[method] = callForReal;
    syncBuiltinESMExports();
  };
}

/** What Node rejects a file call with: the error names its code and the system call that failed. */
const fileSystemError = (code: string, syscall: string, target: string): Error => (
  Object.assign(new Error(`${code}: ${syscall} '${target}'`), { code, syscall })
);

test('an approval that cannot write its file is refused with the file and the cause, and the proposal stays', async () => {
  const { home, proposalsDirectory, service, store, cleanup } = await setup();
  let restore = (): void => undefined;
  try {
    // A file stands where the folder of the user's Codex files belongs.
    await rm(path.join(home, '.codex'), { recursive: true });
    await writeFile(path.join(home, '.codex'), '');
    const instruction = await store({ provider: 'codex', scope: 'user', text: 'Answer briefly.' });
    const skill = await store({ provider: 'codex', scope: 'user', kind: 'skill', name: 'release-notes', description: 'Writes release notes.', text: '1. Read the log.' });

    const targets = [
      [instruction, path.join(home, '.codex', 'AGENTS.md')],
      [skill, path.join(home, '.codex', 'skills', 'release-notes', 'SKILL.md')],
    ];
    for (const [id, targetPath] of targets) {
      await assert.rejects(approveAsReviewed(service)(id), (error: { code?: string; statusCode?: number; message: string }) => {
        assert.equal(error.code, 'AUTO_LEARN_FILE_UNWRITABLE');
        assert.equal(error.statusCode, 409);
        assert.ok(error.message.startsWith(`${targetPath} cannot be written: `), error.message);
        return true;
      });
    }
    assert.deepEqual((await readdir(proposalsDirectory)).sort(), [`${instruction}.json`, `${skill}.json`]);
    assert.equal(await readFile(path.join(home, '.codex'), 'utf8'), '');

    // A disk that takes no more data refuses the write of an instruction the same way.
    const userFile = path.join(home, '.claude', 'CLAUDE.md');
    const isUserFile = (target: string): boolean => target.endsWith(path.join('.claude', 'CLAUDE.md'));
    const unwritten = await store({ scope: 'user', text: 'Answer briefly.' });
    restore = failFileCalls('appendFile', isUserFile, () => fileSystemError('ENOSPC', 'write', userFile));
    await assert.rejects(approveAsReviewed(service)(unwritten), {
      code: 'AUTO_LEARN_FILE_UNWRITABLE',
      statusCode: 409,
      message: `${userFile} cannot be written: ENOSPC: write '${userFile}'`,
    });
    restore();

    // A fault of the code is no refusal of the file system, and is passed on as it is.
    restore = failFileCalls('appendFile', isUserFile, () => new TypeError('a fault of the code'));
    await assert.rejects(approveAsReviewed(service)(unwritten), (error: Error & { code?: string }) => {
      assert.equal(error.name, 'TypeError');
      assert.equal(error.code, undefined);
      return true;
    });
    restore();

    // A file that cannot be read is not taken for an empty one: what it holds is unknown, and it stays as it is.
    await writeFile(userFile, 'Answer briefly.');
    restore = failFileCalls('readFile', isUserFile, () => fileSystemError('EIO', 'read', userFile));
    await assert.rejects(approveAsReviewed(service)(unwritten), { code: 'AUTO_LEARN_FILE_UNWRITABLE', statusCode: 409 });
    restore();
    assert.equal(await readFile(userFile, 'utf8'), 'Answer briefly.');
    assert.equal((await readdir(proposalsDirectory)).length, 3);
  } finally {
    restore();
    await cleanup();
  }
});

test('an instruction the file already holds on lines of its own is refused, and the file stays as it is', async () => {
  const { repository, proposalsDirectory, service, store, cleanup } = await setup();
  const filePath = path.join(repository, 'CLAUDE.md');
  try {
    // The learner's text comes with blanks around it. The approval writes it without them.
    const proposal = await store({ text: '  Use pnpm in this project,\nnever npm.\n' });
    const heldTexts = [
      // Between other paragraphs, in a file with Windows line endings.
      '# Repo\r\n\r\nUse pnpm in this project,\r\nnever npm.\r\n\r\nRun make check.\r\n',
      // As the first lines of the file, as its last with no line break behind them, and as its last with blanks behind them.
      'Use pnpm in this project,\nnever npm.\n\n\nRun make check.\n',
      '# Repo\n\nUse pnpm in this project,\nnever npm.',
      '# Repo\n\nUse pnpm in this project,\nnever npm.  ',
    ];
    for (const held of heldTexts) {
      await writeFile(filePath, held);
      await assert.rejects(approveAsReviewed(service)(proposal), {
        code: 'AUTO_LEARN_INSTRUCTION_EXISTS',
        statusCode: 409,
        message: `${filePath} already holds this instruction. Dismiss the proposal.`,
      });
      assert.equal(await readFile(filePath, 'utf8'), held);
    }
    assert.deepEqual(await readdir(proposalsDirectory), [`${proposal}.json`]);

    // Inside a longer paragraph the words are not the instruction on its own, and the approval appends it.
    await writeFile(filePath, '# Repo\n\nUse pnpm in this project,\nnever npm.\nAnd never yarn.\n');
    await approveAsReviewed(service)(proposal);
    assert.equal(
      await readFile(filePath, 'utf8'),
      '# Repo\n\nUse pnpm in this project,\nnever npm.\nAnd never yarn.\n\nUse pnpm in this project,\nnever npm.\n',
    );
  } finally {
    await cleanup();
  }
});

test('a proposal whose file cannot be removed is applied once, however often it is approved', async () => {
  const { home, repository, proposalsDirectory, service, store, cleanup } = await setup();
  const filePath = path.join(repository, 'CLAUDE.md');
  const skillPath = path.join(home, '.claude', 'skills', 'release-notes', 'SKILL.md');
  let restore = (): void => undefined;
  try {
    await writeFile(filePath, '# Repo\n');
    const instruction = await store({});
    const skill = await store({ kind: 'skill', scope: 'user', name: 'release-notes', description: 'Writes release notes.', text: '1. Read the log.' });
    const dismissed = await store({ scope: 'user', text: 'Answer briefly.' });

    // The folder of the proposals is closed to writing, as far as a removal can tell.
    restore = failFileCalls('rm', (target) => target.endsWith('.json'), (target) => fileSystemError('EACCES', 'unlink', target));
    for (const [id, targetPath] of [[instruction, filePath], [skill, skillPath]]) {
      await assert.rejects(approveAsReviewed(service)(id), (error: { code?: string; statusCode?: number; message: string }) => {
        assert.equal(error.code, 'AUTO_LEARN_PROPOSAL_NOT_REMOVED');
        assert.equal(error.statusCode, 409);
        assert.ok(error.message.startsWith(`${targetPath} is written, and the proposal could not be removed: EACCES`), error.message);
        assert.ok(error.message.endsWith('Dismiss it once its file can be removed.'), error.message);
        return true;
      });
    }
    await assert.rejects(service.dismiss(dismissed), (error: { code?: string; statusCode?: number; message: string }) => {
      assert.equal(error.code, 'AUTO_LEARN_PROPOSAL_NOT_REMOVED');
      assert.equal(error.statusCode, 409);
      assert.ok(error.message.startsWith('The proposal could not be removed: EACCES'), error.message);
      return true;
    });
    restore();

    // A fault of the code in a removal is no refusal of the file system, and is passed on as it is.
    restore = failFileCalls('rm', (target) => target.endsWith('.json'), () => new TypeError('a fault of the code'));
    await assert.rejects(service.dismiss(dismissed), { name: 'TypeError', message: 'a fault of the code' });
    restore();

    // Both changes are made, and all three proposals still wait.
    const written = '# Repo\n\nUse pnpm in this project, never npm.\n';
    assert.equal(await readFile(filePath, 'utf8'), written);
    const skillText = await readFile(skillPath, 'utf8');
    assert.equal((await readdir(proposalsDirectory)).length, 3);

    // A second approval of each finds its change made, and writes nothing.
    await assert.rejects(approveAsReviewed(service)(instruction), { code: 'AUTO_LEARN_INSTRUCTION_EXISTS', statusCode: 409 });
    await assert.rejects(approveAsReviewed(service)(skill), { code: 'AUTO_LEARN_SKILL_EXISTS', statusCode: 409 });
    assert.equal(await readFile(filePath, 'utf8'), written);
    assert.equal(await readFile(skillPath, 'utf8'), skillText);

    // With the folder open again, a dismissal takes each of them off the list.
    await service.dismiss(instruction);
    await service.dismiss(skill);
    const { proposals } = await service.dismiss(dismissed);
    assert.deepEqual(proposals, []);
    assert.deepEqual(await readdir(proposalsDirectory), []);
  } finally {
    restore();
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

    // Three folders up from the proposals: the file an id of that shape would name.
    for (const id of ['missing', '../../../outside', '..%2F..%2F..%2Foutside', '']) {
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
