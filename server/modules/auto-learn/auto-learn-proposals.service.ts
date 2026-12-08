import { access, appendFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { AutoLearnProposal, AutoLearnProvider } from '@/shared/types.js';
import { AppError, readObjectRecord } from '@/shared/utils.js';

import { AUTO_LEARN_FILES, findRepositoryRoot, listProjectInstructionFiles } from './auto-learn-hook.js';

type AutoLearnProposalsDependencies = {
  /** The Auto learn data directory, where the worker stores proposals. */
  dataDirectory: string;
  /** The instruction file a CLI loads for the user in every project. */
  userInstructionFile(provider: AutoLearnProvider): string;
  /** The folder a CLI loads the user's own skills from. */
  userSkillsDirectory(provider: AutoLearnProvider): string;
};

/** A proposal as Settings shows it: with the file an approval would change or create. */
type AutoLearnProposalCard = AutoLearnProposal & { targetPath: string };

/** The instruction file a project gets when it holds none the CLI loads. */
const PROJECT_INSTRUCTION_FILE: Record<AutoLearnProvider, string> = { claude: 'CLAUDE.md', codex: 'AGENTS.md' };

/** Where each CLI loads a project's skills from, under the project directory. */
const PROJECT_SKILLS_DIRECTORY: Record<AutoLearnProvider, string> = {
  claude: path.join('.claude', 'skills'),
  codex: path.join('.agents', 'skills'),
};

const pathExists = (targetPath: string): Promise<boolean> => access(targetPath).then(() => true, () => false);

const notFound = (): AppError => new AppError('This proposal is no longer waiting.', {
  code: 'AUTO_LEARN_PROPOSAL_NOT_FOUND',
  statusCode: 404,
});

/** A stored proposal, or null when the file does not hold one a card can show. */
function readStoredProposal(value: unknown): AutoLearnProposal | null {
  const stored = readObjectRecord(value);
  const isProposal = stored
    && typeof stored.id === 'string'
    && (stored.provider === 'claude' || stored.provider === 'codex')
    && (stored.kind === 'instruction' || stored.kind === 'skill')
    && (stored.scope === 'project' || stored.scope === 'user')
    && typeof stored.text === 'string' && stored.text.trim() !== ''
    && typeof stored.cwd === 'string'
    && (stored.kind === 'instruction' || (typeof stored.name === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(stored.name)));
  return isProposal ? stored as AutoLearnProposal : null;
}

/**
 * The instruction file a project proposal goes to: the nearest file the CLI
 * loads for the session's directory, inside the session's repository. For a
 * Claude Code session in a project that holds an `AGENTS.md` and no
 * `CLAUDE.md`, that is the `AGENTS.md`. A new `CLAUDE.md` there would stop
 * Claude Code from reading the `AGENTS.md`. A project with no such file gets
 * one where the session ran.
 */
function resolveProjectInstructionFile(provider: AutoLearnProvider, cwd: string, userFile: string): string {
  const repositoryRoot = findRepositoryRoot(cwd);
  const nearest = listProjectInstructionFiles(provider, cwd, userFile)
    // A parent's file outside the repository belongs to other projects too, and a local file holds the user's own notes.
    .filter((filePath) => (
      !path.relative(repositoryRoot, filePath).startsWith('..') && path.basename(filePath) !== 'CLAUDE.local.md'
    ))
    .at(-1);
  return nearest ?? path.join(cwd, PROJECT_INSTRUCTION_FILE[provider]);
}

/**
 * Creates the workflows behind the proposal cards of Settings: listing what
 * the learner proposed, applying a proposal the user approves, and dropping
 * one the user dismisses.
 *
 * The file an approval writes is worked out here, from the proposal's CLI,
 * scope and session directory. A request names a proposal by its id alone.
 */
export function createAutoLearnProposalsService(dependencies: AutoLearnProposalsDependencies) {
  const proposalsDirectory = path.join(dependencies.dataDirectory, AUTO_LEARN_FILES.proposals);

  const readProposalFiles = async (): Promise<string[]> => {
    try {
      return (await readdir(proposalsDirectory)).filter((name) => name.endsWith('.json'));
    } catch {
      // No proposal was ever stored.
      return [];
    }
  };

  const readProposal = async (id: string): Promise<AutoLearnProposal> => {
    // The id is a file name. Anything but the worker's own ids could point elsewhere.
    if (!/^[A-Za-z0-9-]+$/.test(id)) {
      throw notFound();
    }
    try {
      const proposal = readStoredProposal(JSON.parse(await readFile(path.join(proposalsDirectory, `${id}.json`), 'utf8')));
      if (proposal) {
        return proposal;
      }
    } catch {
      // Gone, or unreadable: both read as no longer waiting.
    }
    throw notFound();
  };

  const resolveTargetPath = async (proposal: AutoLearnProposal): Promise<string> => {
    if (proposal.kind === 'skill') {
      const skillsDirectory = proposal.scope === 'project'
        ? path.join(proposal.cwd, PROJECT_SKILLS_DIRECTORY[proposal.provider])
        : dependencies.userSkillsDirectory(proposal.provider);
      return path.join(skillsDirectory, proposal.name as string, 'SKILL.md');
    }
    const userFile = dependencies.userInstructionFile(proposal.provider);
    return proposal.scope === 'project'
      ? resolveProjectInstructionFile(proposal.provider, proposal.cwd, userFile)
      : userFile;
  };

  const list = async (): Promise<{ proposals: AutoLearnProposalCard[] }> => {
    const proposals: AutoLearnProposalCard[] = [];
    for (const name of await readProposalFiles()) {
      try {
        const proposal = readStoredProposal(JSON.parse(await readFile(path.join(proposalsDirectory, name), 'utf8')));
        if (proposal) {
          // The file name is the id a request comes back with, whatever the file says of itself.
          proposals.push({ ...proposal, id: path.basename(name, '.json'), targetPath: await resolveTargetPath(proposal) });
        }
      } catch {
        // A file the worker is still writing, or one that is not a proposal: no card.
      }
    }
    proposals.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    return { proposals };
  };

  /** Appends the instruction below what the file holds, with one empty line between. */
  const appendInstruction = async (targetPath: string, text: string): Promise<void> => {
    const existing = await readFile(targetPath, 'utf8').catch(() => '');
    const separator = existing === '' || existing.endsWith('\n\n') ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
    await mkdir(path.dirname(targetPath), { recursive: true });
    await appendFile(targetPath, `${separator}${text.trim()}\n`);
  };

  /** Creates the skill. One of the same name is left as it is, and the approval is refused. */
  const createSkill = async (targetPath: string, proposal: AutoLearnProposal): Promise<void> => {
    if (await pathExists(path.dirname(targetPath))) {
      throw new AppError(`A skill named "${proposal.name}" already exists at ${path.dirname(targetPath)}.`, {
        code: 'AUTO_LEARN_SKILL_EXISTS',
        statusCode: 409,
      });
    }
    await mkdir(path.dirname(targetPath), { recursive: true });
    // A JSON string is a YAML double-quoted scalar: the description holds whatever characters it likes.
    const frontMatter = `---\nname: ${proposal.name}\ndescription: ${JSON.stringify(proposal.description ?? '')}\n---\n`;
    await writeFile(targetPath, `${frontMatter}\n${proposal.text.trim()}\n`, { flag: 'wx' });
  };

  return {
    list,

    /** How many proposals wait, for the cue outside Settings. */
    async count(): Promise<{ count: number }> {
      return { count: (await readProposalFiles()).length };
    },

    /** Applies a proposal the user approved, drops it, and returns the proposals still waiting. */
    async approve(id: string) {
      const proposal = await readProposal(id);
      if (proposal.scope === 'project' && !await pathExists(proposal.cwd)) {
        throw new AppError(`The project directory ${proposal.cwd} no longer exists.`, {
          code: 'AUTO_LEARN_PROJECT_MISSING',
          statusCode: 409,
        });
      }
      const targetPath = await resolveTargetPath(proposal);
      if (proposal.kind === 'skill') {
        await createSkill(targetPath, proposal);
      } else {
        await appendInstruction(targetPath, proposal.text);
      }
      await rm(path.join(proposalsDirectory, `${id}.json`), { force: true });
      return list();
    },

    /** Drops a proposal the user dismissed and returns the proposals still waiting. Nothing else is written. */
    async dismiss(id: string) {
      await readProposal(id);
      await rm(path.join(proposalsDirectory, `${id}.json`), { force: true });
      return list();
    },
  };
}
