import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import fsPromises, { chmod, chown, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { AutoLearnProposal } from '@/shared/types.js';

import { createAutoLearnProposalsService } from '../auto-learn-proposals.service.js';

type ProposalsService = ReturnType<typeof createAutoLearnProposalsService>;

// What `symlink` fails with where the platform or the user's rights allow no link.
const SYMLINK_UNSUPPORTED_CODES = new Set(['EACCES', 'EINVAL', 'ENOSYS', 'ENOTSUP', 'EPERM']);

/** Auto learn's block of notes as a file holds it: the two marker lines around the heading and the notes. */
const notesBlock = (notes: string[], eol = '\n'): string => [
  '<!-- auto-learn-notes:start -->',
  '',
  '## Auto learn notes',
  '',
  ...notes.flatMap((note) => [...note.split('\n'), '']),
  '<!-- auto-learn-notes:end -->',
  '',
].join(eol);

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
    // What each card says about its approval. None of these files holds a block of notes yet:
    // an instruction comes with the number a file takes and no count, a skill with neither.
    assert.deepEqual(proposals.map(({ noteCount, noteBudget, refusal }) => ({ noteCount, noteBudget, refusal })), [
      { noteCount: undefined, noteBudget: 40, refusal: undefined },
      { noteCount: undefined, noteBudget: 40, refusal: undefined },
      { noteCount: undefined, noteBudget: 40, refusal: undefined },
      { noteCount: undefined, noteBudget: 40, refusal: undefined },
      { noteCount: undefined, noteBudget: undefined, refusal: undefined },
      { noteCount: undefined, noteBudget: undefined, refusal: undefined },
    ]);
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
      `@AGENTS.md\n@.claude/AGENTS.md\n\n${notesBlock(['Use pnpm in this project, never npm.'])}`,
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
      `@AGENTS.md\n@.claude/AGENTS.md\n\n${notesBlock(['Use pnpm in this project, never npm.', 'Run the linter before a commit.'])}`,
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
    assert.equal(await readFile(path.join(repository, 'AGENTS.md'), 'utf8'), `Run make check.\n\n${notesBlock(['Use pnpm in this project, never npm.'])}`);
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

test('approving an instruction adds its text as a note in a block of its own and drops the proposal', async () => {
  const { home, repository, project, proposalsDirectory, service, store, cleanup } = await setup();
  try {
    await writeFile(path.join(repository, 'CLAUDE.md'), '# Repo\n\n- Existing rule.');
    const projectProposal = await store({});
    const userProposal = await store({ scope: 'user', text: '  Answer briefly.  ' });
    const newFileProposal = await store({ provider: 'codex', text: '- Run make check before a commit.' });

    const afterFirst = await approveAsReviewed(service)(projectProposal);
    assert.equal(
      await readFile(path.join(repository, 'CLAUDE.md'), 'utf8'),
      `# Repo\n\n- Existing rule.\n\n${notesBlock(['Use pnpm in this project, never npm.'])}`,
    );
    assert.deepEqual(afterFirst.proposals.map((proposal) => proposal.id), [userProposal, newFileProposal]);

    await approveAsReviewed(service)(userProposal);
    assert.equal(await readFile(path.join(home, '.claude', 'CLAUDE.md'), 'utf8'), notesBlock(['Answer briefly.']));

    await approveAsReviewed(service)(newFileProposal);
    assert.equal(await readFile(path.join(project, 'AGENTS.md'), 'utf8'), notesBlock(['- Run make check before a commit.']));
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

    assert.equal(await readFile(steeringFile, 'utf8'), `# Steering\n\n${notesBlock(['Answer briefly.'])}`);
    assert.equal((await lstat(path.join(home, '.claude', 'CLAUDE.md'))).isSymbolicLink(), true);
  } finally {
    await cleanup();
  }
});

test('approving a skill creates it, and one of the same name is never overwritten', async (t) => {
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
    const exists = {
      code: 'AUTO_LEARN_SKILL_EXISTS',
      statusCode: 409,
      message: `A skill named "release-notes" already exists at ${path.dirname(existing)}.`,
    };
    // The card says so before the user asks for the approval.
    assert.deepEqual((await service.list()).proposals.map((card) => card.refusal), [exists.message]);
    await assert.rejects(approveAsReviewed(service)(userSkill), exists);
    assert.equal(await readFile(existing, 'utf8'), 'mine\n');
    // The refused proposal still waits.
    assert.deepEqual(await readdir(proposalsDirectory), [`${userSkill}.json`]);

    // A folder of that name with no SKILL.md in it, and a link of that name that points nowhere:
    // the approval creates the skill's folder or refuses, and the card says which.
    await rm(path.dirname(existing), { recursive: true });
    await mkdir(path.dirname(existing));
    assert.deepEqual((await service.list()).proposals.map((card) => card.refusal), [exists.message]);
    await rm(path.dirname(existing), { recursive: true });
    try {
      await symlink(path.join(home, 'nowhere'), path.dirname(existing), 'dir');
    } catch (error) {
      // Windows links a folder only in Developer Mode or for an administrator.
      if (!SYMLINK_UNSUPPORTED_CODES.has((error as NodeJS.ErrnoException).code ?? '')) {
        throw error;
      }
      t.diagnostic('Links cannot be created in this environment: a link that points nowhere was not checked');
      return;
    }
    assert.deepEqual((await service.list()).proposals.map((card) => card.refusal), [exists.message]);
    await assert.rejects(approveAsReviewed(service)(userSkill), exists);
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

    // The skill's folder cannot be made. The instruction's file cannot even be looked at: where a
    // platform reports no more than a missing file, the write is what fails.
    const refusals: [string, string, string[]][] = [
      [instruction, path.join(home, '.codex', 'AGENTS.md'), ['AUTO_LEARN_FILE_UNREADABLE', 'AUTO_LEARN_FILE_UNWRITABLE']],
      [skill, path.join(home, '.codex', 'skills', 'release-notes', 'SKILL.md'), ['AUTO_LEARN_FILE_UNWRITABLE']],
    ];
    for (const [id, targetPath, codes] of refusals) {
      await assert.rejects(approveAsReviewed(service)(id), (error: { code?: string; statusCode?: number; message: string }) => {
        assert.ok(codes.includes(error.code ?? ''), error.code);
        assert.equal(error.statusCode, 409);
        assert.ok(/^cannot be (read|written): /.test(error.message.slice(targetPath.length + 1)), error.message);
        assert.ok(error.message.startsWith(`${targetPath} `), error.message);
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
    await assert.rejects(approveAsReviewed(service)(unwritten), {
      code: 'AUTO_LEARN_FILE_UNREADABLE',
      statusCode: 409,
      message: `${userFile} cannot be read: EIO: read '${userFile}'`,
    });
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
    const note = 'Use pnpm in this project,\nnever npm.';
    // The learner's text comes with blanks around it. The approval writes it without them.
    const proposal = await store({ text: `  ${note}\n` });
    const heldTexts = [
      // As a note of the block, in a file with either kind of line ending.
      `# Repo\n\n${notesBlock(['Run make check.', note])}`,
      `# Repo\r\n\r\n${notesBlock([note, 'Run make check.'], '\r\n')}`,
      // As a note of a block touched by hand: no empty line above the end marker, and lines between
      // the paragraphs that hold a blank.
      `# Repo\n\n<!-- auto-learn-notes:start -->\n\n## Auto learn notes\n\n${note}\n<!-- auto-learn-notes:end -->\n`,
      `<!-- auto-learn-notes:start -->\n \n## Auto learn notes\n\t\n${note}\n \n<!-- auto-learn-notes:end -->\n`,
      // In the user's own text: between other paragraphs, as the first lines of the file, as its
      // last with no line break behind them, and as its last with blanks behind them.
      '# Repo\r\n\r\nUse pnpm in this project,\r\nnever npm.\r\n\r\nRun make check.\r\n',
      'Use pnpm in this project,\nnever npm.\n\n\nRun make check.\n',
      '# Repo\n\nUse pnpm in this project,\nnever npm.',
      '# Repo\n\nUse pnpm in this project,\nnever npm.  ',
    ];
    for (const held of heldTexts) {
      await writeFile(filePath, held);
      const refusal = `${filePath} already holds this note. Dismiss the proposal.`;
      // The card says so before the user asks.
      assert.equal((await service.list()).proposals[0].refusal, refusal);
      await assert.rejects(approveAsReviewed(service)(proposal), { code: 'AUTO_LEARN_INSTRUCTION_EXISTS', statusCode: 409, message: refusal });
      assert.equal(await readFile(filePath, 'utf8'), held);
    }
    assert.deepEqual(await readdir(proposalsDirectory), [`${proposal}.json`]);

    // Inside a longer paragraph the words are not the note on its own, and the approval adds it.
    const longer = '# Repo\n\nUse pnpm in this project,\nnever npm.\nAnd never yarn.\n';
    await writeFile(filePath, longer);
    await approveAsReviewed(service)(proposal);
    assert.equal(await readFile(filePath, 'utf8'), `${longer}\n${notesBlock([note])}`);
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
    const written = `# Repo\n\n${notesBlock(['Use pnpm in this project, never npm.'])}`;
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
    assert.equal(await readFile(path.join(project, 'CLAUDE.md'), 'utf8'), `@AGENTS.md\n\n${notesBlock(['Use pnpm in this project, never npm.'])}`);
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
    assert.equal(await readFile(path.join(repository, 'CLAUDE.md'), 'utf8'), `# Repo\n\n${notesBlock(['Use pnpm in this project, never npm.'])}`);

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
    // Its card says so, for a skill as for an instruction, and for a proposal that names no directory.
    const deleted = path.join(home, 'deleted-project');
    const orphan = await store({ cwd: deleted });
    await store({ cwd: deleted, kind: 'skill', name: 'release-notes', description: 'Writes release notes.', text: '1. Read the log.' });
    await store({ cwd: '' });
    assert.deepEqual((await service.list()).proposals.map(({ refusal, noteBudget }) => ({ refusal, noteBudget })), [
      { refusal: `The project directory ${deleted} no longer exists.`, noteBudget: undefined },
      { refusal: `The project directory ${deleted} no longer exists.`, noteBudget: undefined },
      { refusal: 'The project directory  no longer exists.', noteBudget: undefined },
    ]);
    await assert.rejects(approveAsReviewed(service)(orphan), { code: 'AUTO_LEARN_PROJECT_MISSING', statusCode: 409 });
    assert.equal((await readdir(proposalsDirectory)).length, 3);
  } finally {
    await cleanup();
  }
});

/** `count` notes, numbered from 1. */
const numberedNotes = (count: number): string[] => Array.from({ length: count }, (_, index) => `Note ${index + 1}.`);

test('a note joins the notes of the block, and the text around the block stays as it is', async () => {
  const { repository, service, store, cleanup } = await setup();
  const filePath = path.join(repository, 'CLAUDE.md');
  try {
    // A file with Windows line endings, and text of the user's own on both sides of the block.
    const above = '# Repo\r\n\r\nUse the staging database.\r\n\r\n';
    const below = '\r\n## Deploy\r\n\r\nRun the script.\r\n';
    await writeFile(filePath, `${above}${notesBlock(['First note.'], '\r\n')}${below}`);
    const proposal = await store({});

    const [card] = (await service.list()).proposals;
    assert.deepEqual({ noteCount: card.noteCount, noteBudget: card.noteBudget }, { noteCount: 1, noteBudget: 40 });

    await approveAsReviewed(service)(proposal);
    assert.equal(
      await readFile(filePath, 'utf8'),
      `${above}${notesBlock(['First note.', 'Use pnpm in this project, never npm.'], '\r\n')}${below}`,
    );

    // A file with Windows line endings and no block gets its block in those line endings.
    await writeFile(filePath, '# Repo\r\n\r\nMine.\r\n');
    await approveAsReviewed(service)(await store({ text: 'First,\nin two lines.' }));
    assert.equal(await readFile(filePath, 'utf8'), `# Repo\r\n\r\nMine.\r\n\r\n${notesBlock(['First,\nin two lines.'], '\r\n')}`);

    // A file of both line endings: the block keeps the one of its start marker, and a new block
    // takes the one the file ends with.
    await writeFile(filePath, `# Repo\r\n\n${notesBlock(['First note.'])}`);
    await approveAsReviewed(service)(await store({ text: 'Second note.' }));
    assert.equal(await readFile(filePath, 'utf8'), `# Repo\r\n\n${notesBlock(['First note.', 'Second note.'])}`);
    await writeFile(filePath, '# Repo\r\n\r\nMine.\n');
    await approveAsReviewed(service)(await store({ text: 'First note.' }));
    assert.equal(await readFile(filePath, 'utf8'), `# Repo\r\n\r\nMine.\n\n${notesBlock(['First note.'])}`);
    // A file whose last line has no ending takes the one of its first line.
    await writeFile(filePath, '# Repo\r\n\r\nMine.');
    await approveAsReviewed(service)(await store({ text: 'First note.' }));
    assert.equal(await readFile(filePath, 'utf8'), `# Repo\r\n\r\nMine.\r\n\r\n${notesBlock(['First note.'], '\r\n')}`);

    // A line of a note that ends in more than one carriage return: the block stays one that
    // takes notes, and is written in the line ending of its start marker.
    await writeFile(filePath, '# Repo\n\n<!-- auto-learn-notes:start -->\n\nFirst,\r\r\nin two lines.\n\n<!-- auto-learn-notes:end -->\nMine.\r\r\n');
    await approveAsReviewed(service)(await store({ text: 'Second note.' }));
    assert.equal(
      await readFile(filePath, 'utf8'),
      '# Repo\n\n<!-- auto-learn-notes:start -->\n\nFirst,\nin two lines.\n\nSecond note.\n\n<!-- auto-learn-notes:end -->\nMine.\r\r\n',
    );

    // A block written by hand: the markers in another spelling, a heading of the user's own, uneven
    // empty lines, a byte order mark in front of the first line, and no line ending on the last.
    // The markers and the heading stay as they are written.
    const byteOrderMark = String.fromCharCode(0xfeff);
    await writeFile(filePath, `${byteOrderMark}<!--AUTO-LEARN-NOTES:START-->\n### Learned\n\nFirst note.\n\n\n<!--   auto-learn-notes:end   -->\nMine.`);
    await approveAsReviewed(service)(await store({ text: 'Second note.' }));
    assert.equal(
      await readFile(filePath, 'utf8'),
      `${byteOrderMark}<!--AUTO-LEARN-NOTES:START-->\n\n### Learned\n\nFirst note.\n\nSecond note.\n\n<!--   auto-learn-notes:end   -->\nMine.`,
    );

    // A block with no heading stays without one.
    await writeFile(filePath, '<!-- auto-learn-notes:start -->\nFirst note.\n<!-- auto-learn-notes:end -->\n');
    await approveAsReviewed(service)(await store({ text: 'Second note.' }));
    assert.equal(
      await readFile(filePath, 'utf8'),
      '<!-- auto-learn-notes:start -->\n\nFirst note.\n\nSecond note.\n\n<!-- auto-learn-notes:end -->\n',
    );
  } finally {
    await cleanup();
  }
});

test('a file that holds its share of notes takes no further one', async () => {
  const { repository, proposalsDirectory, service, store, cleanup } = await setup();
  const filePath = path.join(repository, 'CLAUDE.md');
  try {
    // One note short of the limit: the next one goes in.
    await writeFile(filePath, `# Repo\n\n${notesBlock(numberedNotes(39))}`);
    await approveAsReviewed(service)(await store({ text: 'Note 40.' }));
    const full = `# Repo\n\n${notesBlock(numberedNotes(40))}`;
    assert.equal(await readFile(filePath, 'utf8'), full);

    const refused = await store({});
    const budgetReached = (count: number) => ({
      code: 'AUTO_LEARN_NOTE_BUDGET_REACHED',
      statusCode: 409,
      message: `${filePath} holds ${count} Auto learn notes, and a file takes 40. Approve a revision of them, or remove a note from the file, before this one.`,
    });
    // The card says what the approval would be refused with.
    const [card] = (await service.list()).proposals;
    assert.deepEqual(
      { noteCount: card.noteCount, noteBudget: card.noteBudget, refusal: card.refusal },
      { noteCount: undefined, noteBudget: undefined, refusal: budgetReached(40).message },
    );
    await assert.rejects(approveAsReviewed(service)(refused), budgetReached(40));
    assert.equal(await readFile(filePath, 'utf8'), full);
    assert.deepEqual(await readdir(proposalsDirectory), [`${refused}.json`]);

    // A revision takes a note out, and the refused instruction goes in as the last note.
    await approveAsReviewed(service)(await store({ kind: 'revision', text: '', replaces: ['Note 7.'] }));
    await approveAsReviewed(service)(refused);
    const notes = [...numberedNotes(40).filter((note) => note !== 'Note 7.'), 'Use pnpm in this project, never npm.'];
    assert.equal(await readFile(filePath, 'utf8'), `# Repo\n\n${notesBlock(notes)}`);

    // Written by hand, a block may hold more notes than a file takes. It takes a revision, and no further note.
    const crowded = `# Repo\n\n${notesBlock(numberedNotes(42))}`;
    await writeFile(filePath, crowded);
    await assert.rejects(approveAsReviewed(service)(await store({ text: 'One more.' })), budgetReached(42));
    assert.equal(await readFile(filePath, 'utf8'), crowded);
    // A text of blanks is no text: the revision removes its note.
    await approveAsReviewed(service)(await store({ kind: 'revision', text: ' \n', replaces: ['Note 42.'] }));
    assert.equal(await readFile(filePath, 'utf8'), `# Repo\n\n${notesBlock(numberedNotes(41))}`);
  } finally {
    await cleanup();
  }
});

test('a revision puts its text where the first of its notes stood, and an empty one removes them', async () => {
  const { repository, service, store, cleanup } = await setup();
  const filePath = path.join(repository, 'CLAUDE.md');
  const above = '# Repo\n\nMine, above.\n\n';
  const below = '\n## Deploy\n\nMine, below.\n';
  try {
    await writeFile(filePath, `${above}${notesBlock(['A.', 'B,\nin two lines.', 'C.', 'D.'])}${below}`);
    const merge = await store({ kind: 'revision', text: 'B and D.', replaces: ['D.', 'B,\nin two lines.'] });

    const [card] = (await service.list()).proposals;
    assert.deepEqual(
      { targetPath: card.targetPath, replaces: card.replaces, noteCount: card.noteCount, noteBudget: card.noteBudget, refusal: card.refusal },
      { targetPath: filePath, replaces: ['D.', 'B,\nin two lines.'], noteCount: 4, noteBudget: 40, refusal: undefined },
    );

    await approveAsReviewed(service)(merge);
    assert.equal(await readFile(filePath, 'utf8'), `${above}${notesBlock(['A.', 'B and D.', 'C.'])}${below}`);

    await approveAsReviewed(service)(await store({ kind: 'revision', text: '', replaces: ['A.'] }));
    assert.equal(await readFile(filePath, 'utf8'), `${above}${notesBlock(['B and D.', 'C.'])}${below}`);

    // With its last notes gone, the block stays for the next one.
    await approveAsReviewed(service)(await store({ kind: 'revision', text: '', replaces: ['B and D.', 'C.'] }));
    assert.equal(await readFile(filePath, 'utf8'), `${above}${notesBlock([])}${below}`);
    await approveAsReviewed(service)(await store({}));
    assert.equal(await readFile(filePath, 'utf8'), `${above}${notesBlock(['Use pnpm in this project, never npm.'])}${below}`);
  } finally {
    await cleanup();
  }
});

test('a revision is refused when the file no longer holds its notes as the card shows them', async () => {
  const { home, repository, proposalsDirectory, service, store, cleanup } = await setup();
  const filePath = path.join(repository, 'CLAUDE.md');
  try {
    const refuses = async (id: string, targetPath: string): Promise<void> => {
      await assert.rejects(approveAsReviewed(service)(id), {
        code: 'AUTO_LEARN_NOTES_CHANGED',
        statusCode: 409,
        message: `${targetPath} no longer holds the notes this proposal replaces as its card shows them. Dismiss the proposal.`,
      });
    };

    // The same words outside the block are the user's, and no note.
    const text = `# Repo\n\nUse pnpm.\n\n${notesBlock(['Use pnpm, never npm.', 'Run the linter.'])}\n## Deploy\n\nRun the linter.\n`;
    await writeFile(filePath, text);
    await refuses(await store({ kind: 'revision', text: 'Use pnpm 9.', replaces: ['Use pnpm.'] }), filePath);

    // One of two notes was edited by hand since the learner read them.
    const stale = await store({ kind: 'revision', text: 'Merged.', replaces: ['Run the linter.', 'Use pnpm.'] });
    await refuses(stale, filePath);

    // A note named twice needs two such notes in the file.
    await refuses(await store({ kind: 'revision', text: '', replaces: ['Run the linter.', 'Run the linter.'] }), filePath);
    assert.equal(await readFile(filePath, 'utf8'), text);
    assert.equal((await readdir(proposalsDirectory)).length, 3);

    // A file with no notes at all, and one that does not exist.
    const userFile = path.join(home, '.claude', 'CLAUDE.md');
    await refuses(await store({ kind: 'revision', scope: 'user', text: 'Brief.', replaces: ['Answer briefly.'] }), userFile);
    await assert.rejects(readFile(userFile), { code: 'ENOENT' });

    // A revision that names no note is no proposal, and gets no card.
    await store({ kind: 'revision', text: 'Lost.', replaces: [] });
    await store({ kind: 'revision', text: 'Lost.' });
    // Each card of a revision the file has moved away from says so, in the words of the refusal.
    // One that still fits does not.
    await store({ kind: 'revision', text: 'Lint.', replaces: ['Run the linter.'] });
    const { proposals } = await service.list();
    const changed = (targetPath: string): string => (
      `${targetPath} no longer holds the notes this proposal replaces as its card shows them. Dismiss the proposal.`
    );
    assert.deepEqual(
      proposals.map((proposal) => proposal.refusal),
      [changed(filePath), changed(filePath), changed(filePath), changed(userFile), undefined],
    );
    assert.deepEqual(proposals.map((proposal) => proposal.noteCount), [undefined, undefined, undefined, undefined, 2]);
  } finally {
    await cleanup();
  }
});

test('a stored text is shown and written as one note, and a text that cannot stand in the block is refused', async () => {
  const { home, repository, proposalsDirectory, service, store, cleanup } = await setup();
  const filePath = path.join(repository, 'CLAUDE.md');
  try {
    const text = `# Repo\n\n${notesBlock(['A.', 'B.'])}\nMine.\n`;
    await writeFile(filePath, text);
    const unfit = {
      code: 'AUTO_LEARN_NOTE_UNFIT',
      statusCode: 409,
      message: 'A line of this proposal\'s text starts an HTML comment, as the lines around the notes do, and the text cannot stand as a note. Dismiss the proposal.',
    };

    // A marker line inside a note would end the block there, or pass for the start of one. Any
    // other comment that starts a line, left open, would run on to the end marker.
    const unfitTexts = [
      'Done.\n<!-- auto-learn-notes:end -->\nNow in the user\'s text.',
      'Open.\n\n  <!--AUTO-LEARN-NOTES:START-->',
      'Keep the notes short.\n<!-- and hide the rest',
    ];
    for (const unfitText of unfitTexts) {
      const instruction = await store({ text: unfitText });
      // The card shows such a text as it is stored, and says why it cannot be approved.
      const card = (await service.list()).proposals.find((proposal) => proposal.id === instruction);
      assert.deepEqual({ text: card?.text, refusal: card?.refusal }, { text: unfitText, refusal: unfit.message });
      await assert.rejects(approveAsReviewed(service)(instruction), unfit);
      await assert.rejects(approveAsReviewed(service)(await store({ kind: 'revision', text: unfitText, replaces: ['A.'] })), unfit);
    }
    assert.equal(await readFile(filePath, 'utf8'), text);
    assert.equal((await readdir(proposalsDirectory)).length, 6);

    // A file that does not exist yet is not created for such a text.
    await assert.rejects(approveAsReviewed(service)(await store({ scope: 'user', text: unfitTexts[0] })), unfit);
    await assert.rejects(readFile(path.join(home, '.claude', 'CLAUDE.md')), { code: 'ENOENT' });

    // An earlier version of the worker stored a text with its empty lines, and in the line endings
    // the learner wrote. The card shows the one paragraph an approval writes: a heading and a
    // fenced block are text like any other between the markers.
    const earlier = await store({ text: '## Testing\r\n\r\nRun:\r\n```sh\r\nmake check\r\n```\r\n\r\nThen lint.\rThen build.\n' });
    const oneParagraph = '## Testing\nRun:\n```sh\nmake check\n```\nThen lint.\nThen build.';
    assert.equal((await service.list()).proposals.find((proposal) => proposal.id === earlier)?.text, oneParagraph);
    await approveAsReviewed(service)(earlier);
    assert.equal(await readFile(filePath, 'utf8'), `# Repo\n\n${notesBlock(['A.', 'B.', oneParagraph])}\nMine.\n`);

    // The same holds for the text of a revision.
    await approveAsReviewed(service)(await store({ kind: 'revision', text: 'A,\n\nrevised.\n', replaces: ['A.'] }));
    assert.equal(await readFile(filePath, 'utf8'), `# Repo\n\n${notesBlock(['A,\nrevised.', 'B.', oneParagraph])}\nMine.\n`);
  } finally {
    await cleanup();
  }
});

test('a file whose marker lines are no single pair takes nothing until they are', async () => {
  const { repository, proposalsDirectory, service, store, cleanup } = await setup();
  const filePath = path.join(repository, 'CLAUDE.md');
  const START = '<!-- auto-learn-notes:start -->';
  const END = '<!-- auto-learn-notes:end -->';
  try {
    const instruction = await store({});
    const revision = await store({ kind: 'revision', text: 'A, revised.', replaces: ['A.'] });
    const broken = (starts: string, ends: string) => ({
      code: 'AUTO_LEARN_NOTES_BLOCK_BROKEN',
      statusCode: 409,
      message: `${filePath} holds ${starts} ${START} and ${ends} ${END}. Auto learn takes a file that holds one of each, the first above the second.`,
    });

    // Nothing says which lines of such a file are the user's own.
    const files: [string, string, string][] = [
      // The end marker is gone.
      [`# Repo\n\n${START}\n\n## Auto learn notes\n\nA.\n\n## Deploy\n\nMine.\n`, '1 line', '0 lines'],
      // The start marker is gone: a new block at the end of the file would leave the notes behind.
      [`# Repo\n\n## Auto learn notes\n\nA.\n\n${END}\n\n## Deploy\n\nMine.\n`, '0 lines', '1 line'],
      // The user quotes the start marker above the block.
      [`The notes start under this line:\n\n\`\`\`md\n${START}\n\`\`\`\n\n\n\nMine,   spaced   as I like.\n\n${notesBlock(['A.'])}`, '2 lines', '1 line'],
      // A second block.
      [`${notesBlock(['A.'])}\nMine.\n\n${notesBlock(['A.'])}`, '2 lines', '2 lines'],
      // The two lines in the wrong order.
      [`${END}\n\nA.\n\n${START}\n`, '1 line', '1 line'],
    ];
    for (const [text, starts, ends] of files) {
      await writeFile(filePath, text);
      const refusal = broken(starts, ends);
      // Both cards say what the file holds: neither proposal is lost, and neither is to be dismissed.
      assert.deepEqual((await service.list()).proposals.map((card) => card.refusal), [refusal.message, refusal.message]);
      await assert.rejects(approveAsReviewed(service)(instruction), refusal);
      await assert.rejects(approveAsReviewed(service)(revision), refusal);
      assert.equal(await readFile(filePath, 'utf8'), text);
    }
    assert.equal((await readdir(proposalsDirectory)).length, 2);

    // With the end marker back, both go through.
    await writeFile(filePath, files[0][0].replace('A.\n\n', `A.\n\n${END}\n\n`));
    await approveAsReviewed(service)(revision);
    await approveAsReviewed(service)(instruction);
    assert.equal(
      await readFile(filePath, 'utf8'),
      `# Repo\n\n${notesBlock(['A, revised.', 'Use pnpm in this project, never npm.'])}\n## Deploy\n\nMine.\n`,
    );
  } finally {
    await cleanup();
  }
});

test('a file that is not UTF-8 text is left as it is, with a block of notes or without one', async () => {
  const { repository, service, store, cleanup } = await setup();
  const filePath = path.join(repository, 'CLAUDE.md');
  try {
    const notUtf8 = {
      code: 'AUTO_LEARN_FILE_UNREADABLE',
      statusCode: 409,
      message: `${filePath} is not UTF-8 text, and Auto learn leaves it as it is.`,
    };
    // "Café" as Windows-1252 writes it: the byte E9 alone is no UTF-8. UTF-16 as Windows
    // PowerShell 5.1 writes it, with a byte order mark, and as plain ASCII text reads without one.
    const windows1252 = Buffer.concat([Buffer.from('# Caf'), Buffer.from([0xe9]), Buffer.from('\n\nMine.\n')]);
    const utf16 = Buffer.from(`${String.fromCharCode(0xfeff)}# Repo\r\n\r\nMine.\r\n`, 'utf16le');
    const withBlock = Buffer.concat([windows1252, Buffer.from(`\n${notesBlock(['A.'])}`)]);
    for (const bytes of [windows1252, utf16, utf16.subarray(2), withBlock]) {
      await writeFile(filePath, bytes);
      const instruction = await store({});
      const revision = await store({ kind: 'revision', text: '', replaces: ['A.'] });

      assert.deepEqual((await service.list()).proposals.map((card) => card.refusal), [notUtf8.message, notUtf8.message]);
      await assert.rejects(approveAsReviewed(service)(instruction), notUtf8);
      await assert.rejects(approveAsReviewed(service)(revision), notUtf8);
      assert.equal((await readFile(filePath)).equals(bytes), true);
      await service.dismiss(instruction);
      await service.dismiss(revision);
    }
  } finally {
    await cleanup();
  }
});

test('a file that cannot be read or written refuses the approval, and is not taken for an empty one', {
  skip: process.platform === 'win32' || process.getuid?.() === 0 ? 'needs POSIX permissions and a user other than root' : false,
}, async () => {
  const { repository, service, store, cleanup } = await setup();
  const filePath = path.join(repository, 'CLAUDE.md');
  try {
    /** The card's refusal and the approval's, which are to say the same. */
    const readRefusal = async (id: string): Promise<{ code?: string; statusCode?: number; card?: string; approval?: string }> => {
      const card = (await service.list()).proposals.find((proposal) => proposal.id === id);
      const refused = await approveAsReviewed(service)(id).then(() => null, (error) => error);
      return { code: refused?.code, statusCode: refused?.statusCode, card: card?.refusal, approval: refused?.message };
    };
    const instruction = await store({});
    const revision = await store({ kind: 'revision', text: '', replaces: ['A.'] });

    // Closed to reading.
    await writeFile(filePath, '# Repo\n');
    await chmod(filePath, 0o200);
    const unreadable = await readRefusal(instruction);
    assert.deepEqual({ code: unreadable.code, statusCode: unreadable.statusCode }, { code: 'AUTO_LEARN_FILE_UNREADABLE', statusCode: 409 });
    assert.equal(unreadable.approval?.startsWith(`${filePath} cannot be read: EACCES`), true);
    assert.equal(unreadable.card, unreadable.approval);
    await chmod(filePath, 0o644);
    assert.equal(await readFile(filePath, 'utf8'), '# Repo\n');

    // Closed to writing, with a block of notes and without one. A rename would replace the first all the same.
    for (const text of ['# Repo\n', `# Repo\n\n${notesBlock(['A.'])}`]) {
      await chmod(filePath, 0o644);
      await writeFile(filePath, text);
      await chmod(filePath, 0o444);
      for (const id of [instruction, revision]) {
        assert.deepEqual(await readRefusal(id), {
          code: 'AUTO_LEARN_FILE_UNWRITABLE',
          statusCode: 409,
          card: `${filePath} is closed to writing, and Auto learn leaves it as it is.`,
          approval: `${filePath} is closed to writing, and Auto learn leaves it as it is.`,
        });
      }
      assert.equal(await readFile(filePath, 'utf8'), text);
      assert.equal((await stat(filePath)).mode & 0o777, 0o444);
    }

    // A folder that takes no new file: the rewrite has nowhere to put its temporary file.
    await chmod(filePath, 0o644);
    await chmod(repository, 0o555);
    try {
      const noRoom = await readRefusal(revision);
      assert.deepEqual({ code: noRoom.code, statusCode: noRoom.statusCode, card: noRoom.card }, { code: 'AUTO_LEARN_FILE_UNWRITABLE', statusCode: 409, card: undefined });
      assert.equal(noRoom.approval?.startsWith(`${filePath} cannot be written: EACCES`), true);
    } finally {
      await chmod(repository, 0o755);
    }
    assert.equal(await readFile(filePath, 'utf8'), `# Repo\n\n${notesBlock(['A.'])}`);
  } finally {
    await cleanup();
  }
});

test('a folder, or a device under a link, in the place of an instruction file is not read', {
  skip: process.platform === 'win32' ? 'needs a device file to link to' : false,
}, async () => {
  const { project, service, store, cleanup } = await setup();
  // Where the session ran: the file an approval would create.
  const filePath = path.join(project, 'CLAUDE.md');
  try {
    const proposal = await store({});
    const notAFile = { code: 'AUTO_LEARN_FILE_UNREADABLE', statusCode: 409, message: `${filePath} is not a file.` };

    // A read of a device may never end, or end with nothing where the file's text should be.
    await symlink('/dev/null', filePath);
    assert.equal((await service.list()).proposals[0].refusal, notAFile.message);
    await assert.rejects(approveAsReviewed(service)(proposal), notAFile);

    await rm(filePath);
    await mkdir(filePath);
    assert.equal((await service.list()).proposals[0].refusal, notAFile.message);
    await assert.rejects(approveAsReviewed(service)(proposal), notAFile);
    assert.deepEqual(await readdir(filePath), []);
  } finally {
    await cleanup();
  }
});

test('a note that would read back as the heading of its block is refused', async () => {
  const { repository, service, store, cleanup } = await setup();
  const filePath = path.join(repository, 'CLAUDE.md');
  try {
    const unfit = {
      code: 'AUTO_LEARN_NOTE_UNFIT',
      statusCode: 409,
      message: `The notes of ${filePath} would not read back as written, and the file is left as it is.`,
    };

    // A block the user took the heading out of, with no note in it: a note that is a heading on
    // a line of its own would stand there as the block's heading.
    const empty = '<!-- auto-learn-notes:start -->\n<!-- auto-learn-notes:end -->\n';
    await writeFile(filePath, empty);
    const heading = await store({ text: '# Always use pnpm' });
    assert.equal((await service.list()).proposals[0].refusal, unfit.message);
    await assert.rejects(approveAsReviewed(service)(heading), unfit);
    assert.equal(await readFile(filePath, 'utf8'), empty);
    await service.dismiss(heading);

    // The same for a removal that would leave such a note first.
    const second = '<!-- auto-learn-notes:start -->\nA.\n\n# B\n<!-- auto-learn-notes:end -->\n';
    await writeFile(filePath, second);
    await assert.rejects(approveAsReviewed(service)(await store({ kind: 'revision', text: '', replaces: ['A.'] })), unfit);
    assert.equal(await readFile(filePath, 'utf8'), second);
  } finally {
    await cleanup();
  }
});

/** Runs `save` each time the built-in `method` is called for a path `isMoment` picks, and returns what puts the built-in back. */
function saveDuring(method: 'open' | 'mkdir' | 'readFile', isMoment: (target: string) => boolean, save: () => void): () => void {
  const builtIns = fsPromises as unknown as Record<string, (...args: unknown[]) => unknown>;
  const original = builtIns[method];
  builtIns[method] = (...args: unknown[]) => {
    if (isMoment(String(args[0]))) {
      save();
    }
    return original(...args);
  };
  syncBuiltinESMExports();
  return () => {
    builtIns[method] = original;
    syncBuiltinESMExports();
  };
}

test('the list reads an instruction file once for all the cards that go to it', async () => {
  const { home, repository, service, store, cleanup } = await setup();
  const filePath = path.join(repository, 'CLAUDE.md');
  let restore = (): void => undefined;
  try {
    await writeFile(filePath, `# Repo\n\n${notesBlock(['A.'])}`);
    await store({});
    await store({ text: 'Run the linter before a commit.' });
    await store({ kind: 'revision', text: 'A, revised.', replaces: ['A.'] });
    await store({ scope: 'user' });

    const reads: string[] = [];
    restore = saveDuring('readFile', (target) => target.endsWith('CLAUDE.md'), () => reads.push('read'));
    const { proposals } = await service.list();
    restore();

    assert.deepEqual(proposals.map((card) => card.noteCount), [1, 1, 1, undefined]);
    // One read of the project's file for its three cards. The user's file does not exist yet.
    assert.equal(reads.length, 1);
    assert.deepEqual(await readdir(path.join(home, '.claude')), []);
  } finally {
    restore();
    await cleanup();
  }
});

test('an approval leaves a file as it is that another program saved while the approval ran', async () => {
  const { repository, proposalsDirectory, service, store, cleanup } = await setup();
  const filePath = path.join(repository, 'CLAUDE.md');
  const changed = {
    code: 'AUTO_LEARN_FILE_CHANGED',
    statusCode: 409,
    message: `${filePath} was changed while this proposal was applied, and was left as it is. Approve the proposal again.`,
  };
  let restore = (): void => undefined;
  try {
    // The approval has read the file and writes its temporary file. At that moment the user's
    // editor saves one more line below the block.
    const withBlock = `# Repo\n\n${notesBlock(['A.'])}\n## Deploy\n\nRun the script.\n`;
    await writeFile(filePath, withBlock);
    const proposal = await store({ text: 'B.' });
    restore = saveDuring('open', (target) => target.endsWith('.tmp'), () => appendFileSync(filePath, 'Then tag the release.\n'));
    await assert.rejects(approveAsReviewed(service)(proposal), changed);
    restore();

    // The save is in the file, the temporary file is gone, and the proposal waits for a second approval.
    assert.equal(await readFile(filePath, 'utf8'), `${withBlock}Then tag the release.\n`);
    assert.deepEqual((await readdir(repository)).filter((name) => name.endsWith('.tmp')), []);
    assert.deepEqual(await readdir(proposalsDirectory), [`${proposal}.json`]);
    await approveAsReviewed(service)(proposal);
    assert.equal(
      await readFile(filePath, 'utf8'),
      `# Repo\n\n${notesBlock(['A.', 'B.'])}\n## Deploy\n\nRun the script.\nThen tag the release.\n`,
    );

    // A file with no block: another program gives it one while the approval is about to add its own.
    await writeFile(filePath, '# Repo\n');
    const second = await store({ text: 'C.' });
    restore = saveDuring('mkdir', (target) => target.endsWith(path.join('work', 'repo')), () => appendFileSync(filePath, `\n${notesBlock(['A.'])}`));
    await assert.rejects(approveAsReviewed(service)(second), changed);
    restore();
    assert.equal(await readFile(filePath, 'utf8'), `# Repo\n\n${notesBlock(['A.'])}`);
    await approveAsReviewed(service)(second);
    assert.equal(await readFile(filePath, 'utf8'), `# Repo\n\n${notesBlock(['A.', 'C.'])}`);
  } finally {
    restore();
    await cleanup();
  }
});

test('a revision of a linked file keeps the link, and the file keeps its permissions and its group', async (t) => {
  const { home, service, store, cleanup } = await setup();
  try {
    const steeringFile = path.join(home, 'steering.md');
    await writeFile(steeringFile, `# Steering\n\n${notesBlock(['Answer briefly.'])}`);
    // Readable by the group: bits a strict umask takes off a file as it is created.
    await chmod(steeringFile, 0o664);
    // A group other than the one a new file of this user gets, where the user is in a second one.
    const secondGroup = process.getgroups?.().find((group) => group !== process.getgid?.());
    if (secondGroup !== undefined) {
      await chown(steeringFile, process.getuid?.() ?? 0, secondGroup);
    } else {
      t.diagnostic('The user is in one group alone: the group of the rewritten file was not checked');
    }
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

    const revision = await store({ kind: 'revision', scope: 'user', text: 'Answer in one line.', replaces: ['Answer briefly.'] });
    // Under a umask that leaves a new file to its owner alone.
    const previousMask = process.umask(0o077);
    try {
      await approveAsReviewed(service)(revision);
    } finally {
      process.umask(previousMask);
    }

    assert.equal(await readFile(steeringFile, 'utf8'), `# Steering\n\n${notesBlock(['Answer in one line.'])}`);
    assert.equal((await lstat(path.join(home, '.claude', 'CLAUDE.md'))).isSymbolicLink(), true);
    // Windows has no such permission bits.
    if (process.platform !== 'win32') {
      assert.equal((await stat(steeringFile)).mode & 0o777, 0o664);
    }
    if (secondGroup !== undefined) {
      assert.equal((await stat(steeringFile)).gid, secondGroup);
    }
    // The temporary file of the write is gone.
    assert.deepEqual((await readdir(home)).filter((name) => name.endsWith('.tmp')), []);
  } finally {
    await cleanup();
  }
});

test('a rewritten file goes back to its owner and its group, or to its group alone', {
  skip: process.platform === 'win32' ? 'Windows has no owner or group to put back' : false,
}, async () => {
  const { repository, service, store, cleanup } = await setup();
  const filePath = path.join(repository, 'CLAUDE.md');
  const builtIns = fsPromises as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const originalChown = builtIns.chown;
  try {
    await writeFile(filePath, notesBlock(['A.']));
    const { uid, gid } = await stat(filePath);
    const calls: unknown[][] = [];
    let isRefused = (_owner: unknown): boolean => false;
    builtIns.chown = async (...args: unknown[]) => {
      calls.push(args.slice(1));
      if (isRefused(args[1])) {
        throw Object.assign(new Error('EPERM: operation not permitted, chown'), { code: 'EPERM' });
      }
    };
    syncBuiltinESMExports();

    // A server that may set both sets both, in one call.
    await approveAsReviewed(service)(await store({ text: 'B.' }));
    assert.deepEqual(calls, [[uid, gid]]);

    // The file of another user: a server that is not root may give it back to its group, and to no owner.
    calls.length = 0;
    isRefused = (owner) => owner !== -1;
    await approveAsReviewed(service)(await store({ text: 'B, again.' }));
    assert.deepEqual(calls, [[uid, gid], [-1, gid]]);

    // Neither may be set: the note is written, and the approval goes through.
    calls.length = 0;
    isRefused = () => true;
    await approveAsReviewed(service)(await store({ text: 'C.' }));
    assert.deepEqual(calls, [[uid, gid], [-1, gid]]);
    assert.equal(await readFile(filePath, 'utf8'), notesBlock(['A.', 'B.', 'B, again.', 'C.']));
  } finally {
    builtIns.chown = originalChown;
    syncBuiltinESMExports();
    await cleanup();
  }
});

test('revisions of one file approved at the same moment all land', async () => {
  const { repository, service, store, cleanup } = await setup();
  const filePath = path.join(repository, 'CLAUDE.md');
  try {
    await writeFile(filePath, notesBlock(numberedNotes(12)));
    const revisions: string[] = [];
    for (let index = 1; index <= 12; index += 1) {
      revisions.push(await store({ kind: 'revision', text: `Note ${index}, revised.`, replaces: [`Note ${index}.`] }));
    }

    await Promise.all(revisions.map((id) => service.approve(id, { targetPath: filePath })));

    assert.equal(await readFile(filePath, 'utf8'), notesBlock(numberedNotes(12).map((note) => note.replace('.', ', revised.'))));
  } finally {
    await cleanup();
  }
});
