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

/**
 * A proposal as Settings shows it: with the file an approval would change or
 * create. `targetImports` is set when the approval creates a `CLAUDE.md`
 * that starts with those import lines.
 */
type AutoLearnProposalCard = AutoLearnProposal & { targetPath: string; targetImports?: string[] };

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

/** A proposal's id, as the worker makes it and as a request may name it. It is the name of the proposal's file. */
const PROPOSAL_ID = /^[A-Za-z0-9-]+$/;

/**
 * True for an error of a system call that failed, as a file that cannot be
 * written gives one: Node names the call on such an error. An error without
 * one, a fault of the code among them, is passed on as it is.
 */
const isFileSystemError = (error: unknown): error is NodeJS.ErrnoException => (
  error instanceof Error && typeof (error as NodeJS.ErrnoException).syscall === 'string'
);

/**
 * True when `text` holds `wanted` on lines of its own: an empty line, or an
 * end of the text, stands on each side of it. CRLF and LF compare as equal.
 */
function holdsParagraph(text: string, wanted: string): boolean {
  const withUnixLines = (value: string): string => value.replace(/\r\n/g, '\n');
  return `\n\n${withUnixLines(text).trim()}\n\n`.includes(`\n\n${withUnixLines(wanted).trim()}\n\n`);
}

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
 * The instruction file a project proposal goes to: the nearest file of the
 * CLI's own that it loads for the session's directory, inside the session's
 * repository. A project with none gets one where the session ran.
 *
 * Claude Code reads a project's `AGENTS.md` only while the project holds no
 * `CLAUDE.md`. A proposal from a Claude Code session still goes to a
 * `CLAUDE.md`: the new file starts with an import of each `AGENTS.md` Claude
 * Code reads there, and Claude Code keeps reading them through it. Claude Code
 * skips an import that leaves the session's directory in a run without a
 * terminal. Where an `AGENTS.md` it reads sits above the session's directory,
 * no `CLAUDE.md` is created: the proposal goes to the nearest `AGENTS.md`
 * inside the repository, or to a new one where the session ran. Claude Code
 * reads that file next to the ones above it.
 */
function resolveProjectInstructionTarget(
  provider: AutoLearnProvider,
  cwd: string,
  userFile: string,
): { targetPath: string; targetImports?: string[] } {
  const loadedFiles = listProjectInstructionFiles(provider, cwd, userFile);
  const readsAgentsFiles = provider === 'claude'
    && loadedFiles.length > 0
    && loadedFiles.every((filePath) => path.basename(filePath) === 'AGENTS.md');
  if (readsAgentsFiles) {
    const importPaths = loadedFiles.map((filePath) => path.relative(cwd, filePath));
    if (importPaths.every((importPath) => !importPath.startsWith('..') && !path.isAbsolute(importPath))) {
      return {
        targetPath: path.join(cwd, PROJECT_INSTRUCTION_FILE.claude),
        targetImports: importPaths.map((importPath) => `@${importPath.split(path.sep).join('/')}`),
      };
    }
  }

  const repositoryRoot = findRepositoryRoot(cwd);
  const nearest = loadedFiles
    // A parent's file outside the repository belongs to other projects too, and a local file holds the user's own notes.
    .filter((filePath) => (
      !path.relative(repositoryRoot, filePath).startsWith('..') && path.basename(filePath) !== 'CLAUDE.local.md'
    ))
    .at(-1);
  // A new CLAUDE.md here would stop Claude Code from reading the AGENTS.md files above it.
  const newFileName = readsAgentsFiles ? 'AGENTS.md' : PROJECT_INSTRUCTION_FILE[provider];
  return { targetPath: nearest ?? path.join(cwd, newFileName) };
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

  /** The files of the proposals folder that a request can name. A file of any other name gets no card: nothing could decide it. */
  const readProposalFiles = async (): Promise<string[]> => {
    try {
      return (await readdir(proposalsDirectory))
        .filter((name) => name.endsWith('.json') && PROPOSAL_ID.test(path.basename(name, '.json')));
    } catch {
      // No proposal was ever stored.
      return [];
    }
  };

  const readProposal = async (id: string): Promise<AutoLearnProposal> => {
    // The id is a file name. Anything but the worker's own ids could point elsewhere.
    if (!PROPOSAL_ID.test(id)) {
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

  /** The file an approval of the proposal writes, and the import lines a `CLAUDE.md` it creates starts with. */
  const resolveTarget = (proposal: AutoLearnProposal): { targetPath: string; targetImports?: string[] } => {
    if (proposal.kind === 'skill') {
      const skillsDirectory = proposal.scope === 'project'
        ? path.join(proposal.cwd, PROJECT_SKILLS_DIRECTORY[proposal.provider])
        : dependencies.userSkillsDirectory(proposal.provider);
      return { targetPath: path.join(skillsDirectory, proposal.name as string, 'SKILL.md') };
    }
    const userFile = dependencies.userInstructionFile(proposal.provider);
    return proposal.scope === 'project'
      ? resolveProjectInstructionTarget(proposal.provider, proposal.cwd, userFile)
      : { targetPath: userFile };
  };

  const list = async (): Promise<{ proposals: AutoLearnProposalCard[] }> => {
    const proposals: AutoLearnProposalCard[] = [];
    for (const name of await readProposalFiles()) {
      try {
        const proposal = readStoredProposal(JSON.parse(await readFile(path.join(proposalsDirectory, name), 'utf8')));
        if (proposal) {
          // The file name is the id a request comes back with, whatever the file says of itself.
          proposals.push({ ...proposal, id: path.basename(name, '.json'), ...resolveTarget(proposal) });
        }
      } catch {
        // A file the worker is still writing, or one that is not a proposal: no card.
      }
    }
    // Oldest first. A stored proposal that names no time of its own stands in front of the others.
    const readCreatedAt = ({ createdAt }: AutoLearnProposalCard): string => (typeof createdAt === 'string' ? createdAt : '');
    proposals.sort((left, right) => readCreatedAt(left).localeCompare(readCreatedAt(right)));
    return { proposals };
  };

  /**
   * Appends the instruction below what the file holds, with one empty line
   * between. A file that holds nothing yet starts with the import lines. A
   * file that holds the instruction already is left as it is, and the
   * approval is refused.
   */
  const appendInstruction = async (targetPath: string, text: string, imports: string[] = []): Promise<void> => {
    // A file that is not there yet reads as an empty one. Any other failure leaves unknown what the
    // file holds, and nothing is appended to it.
    const existing = await readFile(targetPath, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') {
        throw error;
      }
      return '';
    });
    // An approval is applied once: one whose proposal stayed on the list finds its own text here the next time.
    if (holdsParagraph(existing, text)) {
      throw new AppError(`${targetPath} already holds this instruction. Dismiss the proposal.`, {
        code: 'AUTO_LEARN_INSTRUCTION_EXISTS',
        statusCode: 409,
      });
    }
    const importLines = existing === '' && imports.length > 0 ? `${imports.join('\n')}\n\n` : '';
    const separator = existing === '' || existing.endsWith('\n\n') ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
    await mkdir(path.dirname(targetPath), { recursive: true });
    await appendFile(targetPath, `${importLines}${separator}${text.trim()}\n`);
  };

  /** Creates the skill. One of the same name is left as it is, and the approval is refused. */
  const createSkill = async (targetPath: string, proposal: AutoLearnProposal): Promise<void> => {
    const skillDirectory = path.dirname(targetPath);
    // The folders above the skill's own are shared with other skills, and stay whatever happens below.
    await mkdir(path.dirname(skillDirectory), { recursive: true });
    try {
      // The skill's own folder is created here or not at all: one that exists is a skill of that name.
      await mkdir(skillDirectory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }
      throw new AppError(`A skill named "${proposal.name}" already exists at ${skillDirectory}.`, {
        code: 'AUTO_LEARN_SKILL_EXISTS',
        statusCode: 409,
      });
    }
    // A JSON string is a YAML double-quoted scalar: the description holds whatever characters it likes.
    const frontMatter = `---\nname: ${proposal.name}\ndescription: ${JSON.stringify(proposal.description ?? '')}\n---\n`;
    try {
      await writeFile(targetPath, `${frontMatter}\n${proposal.text.trim()}\n`, { flag: 'wx' });
    } catch (error) {
      // An empty skill folder left behind would refuse every later approval as a skill that exists.
      // It is this approval's own folder, and the only one removed.
      await rm(skillDirectory, { recursive: true, force: true });
      throw error;
    }
  };

  /**
   * Takes a decided proposal off the list. `writtenPath` is the file an
   * approval has written by then: where the proposal's own file cannot be
   * removed, the answer says that the change is made.
   */
  const removeProposal = async (id: string, writtenPath?: string): Promise<void> => {
    try {
      await rm(path.join(proposalsDirectory, `${id}.json`), { force: true });
    } catch (error) {
      if (!isFileSystemError(error)) {
        throw error;
      }
      throw new AppError(
        writtenPath
          ? `${writtenPath} is written, and the proposal could not be removed: ${error.message}. Dismiss it once its file can be removed.`
          : `The proposal could not be removed: ${error.message}`,
        { code: 'AUTO_LEARN_PROPOSAL_NOT_REMOVED', statusCode: 409 },
      );
    }
  };

  // The proposals a decision is running for. A second request for one of them is refused, and
  // an instruction is never appended twice.
  const decidingIds = new Set<string>();

  /** Runs one decision on a proposal, and no other on the same proposal until it has ended. */
  const decide = async <Result>(id: string, operation: () => Promise<Result>): Promise<Result> => {
    if (decidingIds.has(id)) {
      throw new AppError('Another request is deciding this proposal.', {
        code: 'AUTO_LEARN_PROPOSAL_BUSY',
        statusCode: 409,
      });
    }
    decidingIds.add(id);
    try {
      return await operation();
    } finally {
      decidingIds.delete(id);
    }
  };

  return {
    list,

    /** How many proposals wait, for the cue outside Settings. */
    async count(): Promise<{ count: number }> {
      return { count: (await readProposalFiles()).length };
    },

    /**
     * Applies a proposal the user approved, drops it, and returns the
     * proposals still waiting. `reviewed` is what the user's card showed. The
     * project's files may have changed since, and with them the file the
     * proposal goes to: such an approval is refused, and the card is to be
     * read again. An approval is refused as well when its file cannot be
     * written, or holds the instruction already. A refused proposal stays.
     */
    approve(id: string, reviewed: Pick<AutoLearnProposalCard, 'targetPath' | 'targetImports'>) {
      return decide(id, async () => {
        const proposal = await readProposal(id);
        if (proposal.scope === 'project' && !await pathExists(proposal.cwd)) {
          throw new AppError(`The project directory ${proposal.cwd} no longer exists.`, {
            code: 'AUTO_LEARN_PROJECT_MISSING',
            statusCode: 409,
          });
        }
        const { targetPath, targetImports } = resolveTarget(proposal);
        const hasSameTarget = targetPath === reviewed.targetPath
          && (targetImports ?? []).join('\n') === (reviewed.targetImports ?? []).join('\n');
        if (!hasSameTarget) {
          throw new AppError(`This proposal now goes to ${targetPath}. Read its card again before approving it.`, {
            code: 'AUTO_LEARN_TARGET_CHANGED',
            statusCode: 409,
          });
        }
        const write = proposal.kind === 'skill'
          ? createSkill(targetPath, proposal)
          : appendInstruction(targetPath, proposal.text, targetImports);
        await write.catch((error: unknown) => {
          // What the file system refused is answered with the file and the cause, and the proposal stays.
          throw isFileSystemError(error)
            ? new AppError(`${targetPath} cannot be written: ${error.message}`, { code: 'AUTO_LEARN_FILE_UNWRITABLE', statusCode: 409 })
            : error;
        });
        await removeProposal(id, targetPath);
        return list();
      });
    },

    /** Drops a proposal the user dismissed and returns the proposals still waiting. Nothing else is written. */
    dismiss(id: string) {
      return decide(id, async () => {
        await readProposal(id);
        await removeProposal(id);
        return list();
      });
    },
  };
}
