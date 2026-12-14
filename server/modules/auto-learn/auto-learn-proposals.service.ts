import { isUtf8 } from 'node:buffer';
import { constants } from 'node:fs';
import { access, appendFile, chown, lstat, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { AutoLearnNoteSection, AutoLearnProposal, AutoLearnProvider } from '@/shared/types.js';
import { AppError, createSerialQueue, readObjectRecord, writeFileAtomically } from '@/shared/utils.js';

import {
  AUTO_LEARN_FILES,
  AUTO_LEARN_NOTES_BLOCK,
  NOTE_BUDGET,
  readNoteSection,
  readNoteText,
  resolveProjectInstructionTarget,
} from './auto-learn-hook.js';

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
 *
 * `refusal` is set when an approval would be refused as things stand, and
 * says why in the words of that refusal. Without it, an instruction and a
 * revision come with `noteBudget`, how many notes a file takes, and with
 * `noteCount`, how many the file holds in Auto learn's block. A file that
 * has no block yet gives no `noteCount`: the approval of an instruction
 * opens the block there.
 */
type AutoLearnProposalCard = AutoLearnProposal & {
  targetPath: string;
  targetImports?: string[];
  noteCount?: number;
  noteBudget?: number;
  refusal?: string;
};

/** An instruction file as an approval reads it. */
type InstructionFile = {
  /** Where the file is read and written: the file a link points at, or the path as given for a file that does not exist yet. */
  filePath: string;
  /** What the file held when it was read. Nothing, for a file that does not exist yet. */
  bytes: Buffer;
  text: string;
  /** Auto learn's block in the text. */
  section: AutoLearnNoteSection | null;
};

/**
 * What an approval of an instruction or a revision writes: the whole text of
 * the file with the notes of its block changed, or a block of notes for the
 * end of a file that has none.
 */
type NoteChange = { file: InstructionFile } & ({ rewritten: string } | { appended: string });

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

/** True for the notes a revision replaces: one at least, and each with text. */
const isNoteList = (value: unknown): boolean => (
  Array.isArray(value) && value.length > 0 && value.every((note) => typeof note === 'string' && note.trim() !== '')
);

/** A stored proposal, or null when the file does not hold one a card can show. */
function readStoredProposal(value: unknown): AutoLearnProposal | null {
  const stored = readObjectRecord(value);
  const isProposal = stored
    && typeof stored.id === 'string'
    && (stored.provider === 'claude' || stored.provider === 'codex')
    && (stored.kind === 'instruction' || stored.kind === 'skill' || stored.kind === 'revision')
    && (stored.scope === 'project' || stored.scope === 'user')
    && typeof stored.text === 'string'
    // A revision with no text removes the notes it names. Every other proposal writes its text.
    && (stored.kind === 'revision' ? isNoteList(stored.replaces) : stored.text.trim() !== '')
    && typeof stored.cwd === 'string'
    && (stored.kind !== 'skill' || (typeof stored.name === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(stored.name)));
  if (!isProposal) {
    return null;
  }
  const proposal = stored as AutoLearnProposal;
  // The text of an instruction or a revision becomes one note. An earlier version of the worker
  // stored such a text with its empty lines: its card shows the one paragraph an approval writes.
  // A text that cannot be a note stays as it is stored, and its approval is refused.
  return proposal.kind === 'skill' ? proposal : { ...proposal, text: readNoteText(proposal.text) || proposal.text };
}

/** An approval that cannot be applied as its card shows it. The proposal stays, and the message says what to do. */
const refuse = (code: string, message: string): AppError => new AppError(message, { code, statusCode: 409 });

/** The refusal of a skill whose folder exists: a skill of that name is left as it is. */
const skillExists = (proposal: AutoLearnProposal, skillDirectory: string): AppError => refuse(
  'AUTO_LEARN_SKILL_EXISTS',
  `A skill named "${proposal.name}" already exists at ${skillDirectory}.`,
);

/** The refusal of an approval whose write the file system refused. It names the file and the cause. */
const unwritable = (targetPath: string, error: NodeJS.ErrnoException): AppError => refuse(
  'AUTO_LEARN_FILE_UNWRITABLE',
  `${targetPath} cannot be written: ${error.message}`,
);

/** The line ending a text is continued with: that of its last line, or of its first where the last has none, or `\n`. */
const readLineEnding = (text: string): string => (
  (/\r?\n$/.exec(text) ?? /\r?\n/.exec(text))?.[0] ?? '\n'
);

/**
 * What stands between the two marker lines for `notes`: the block's heading,
 * then each note, with an empty line around each of them.
 */
function writeBlockBody(heading: string, notes: string[], eol: string): string {
  const paragraphs = [...(heading ? [heading] : []), ...notes];
  return `${paragraphs.map((paragraph) => `${eol}${paragraph.split('\n').join(eol)}${eol}`).join('')}${eol}`;
}

/**
 * The positions of `wanted` among `notes`, each position once, or null when
 * one of them is not there. Two notes of the same words are two notes.
 */
function findNotes(notes: string[], wanted: string[]): number[] | null {
  const positions: number[] = [];
  for (const note of wanted) {
    const position = notes.findIndex((candidate, index) => candidate === note && !positions.includes(index));
    if (position < 0) {
      return null;
    }
    positions.push(position);
  }
  return positions;
}

/**
 * True when `text` holds exactly `notes` in an intact block, with `above` as
 * everything up to the line of the start marker and `below` as everything
 * from the end marker on. Checked on the text an approval is about to write,
 * whatever the checks before it let through: a note that would move the
 * block, or be read back as another, is never written.
 */
function holdsNotes(text: string, notes: string[], above: string, below: string): boolean {
  const section = readNoteSection(text);
  return section !== null
    && section.isIntact
    && text.slice(0, section.bodyStart) === above
    && text.slice(section.bodyEnd) === below
    && section.notes.length === notes.length
    && section.notes.every((note, index) => note === notes[index]);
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

  /**
   * Reads an instruction file for an approval and finds Auto learn's block in
   * it. A file that does not exist yet reads as empty. Anything else that
   * cannot be read as UTF-8 text refuses the approval: it is not taken for an
   * empty file. So does a file that is closed to writing.
   */
  const readInstructionFile = async (targetPath: string): Promise<InstructionFile> => {
    let filePath = targetPath;
    let bytes = Buffer.alloc(0);
    try {
      filePath = await realpath(targetPath);
      if (!(await stat(filePath)).isFile()) {
        // A folder, a pipe or a device under the file's name. A read of the last two may never end.
        throw refuse('AUTO_LEARN_FILE_UNREADABLE', `${targetPath} is not a file.`);
      }
      if (!await access(filePath, constants.W_OK).then(() => true, () => false)) {
        // A file its owner closed to writing stays closed. A rename would replace it all the same.
        throw refuse('AUTO_LEARN_FILE_UNWRITABLE', `${targetPath} is closed to writing, and Auto learn leaves it as it is.`);
      }
      bytes = await readFile(filePath);
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw refuse('AUTO_LEARN_FILE_UNREADABLE', `${targetPath} cannot be read: ${(error as Error).message}`);
      }
    }
    if (!isUtf8(bytes) || bytes.includes(0)) {
      // Read as UTF-8 and written back, a byte of another encoding would come out changed, and a
      // block added at the end of such a file would stand there in another encoding than the text
      // above it. A zero byte is the mark of UTF-16 where the text is plain ASCII.
      throw refuse('AUTO_LEARN_FILE_UNREADABLE', `${targetPath} is not UTF-8 text, and Auto learn leaves it as it is.`);
    }
    const text = bytes.toString('utf8');
    return { filePath, bytes, text, section: readNoteSection(text) };
  };

  /**
   * The text of a proposal as the note it becomes. A text that cannot stand
   * in the block refuses the approval: one of its lines starts an HTML
   * comment, as the marker lines of the block do.
   */
  const readNote = (text: string): string => {
    const note = readNoteText(text);
    if (!note) {
      throw refuse(
        'AUTO_LEARN_NOTE_UNFIT',
        'A line of this proposal\'s text starts an HTML comment, as the lines around the notes do, and the text cannot stand as a note. Dismiss the proposal.',
      );
    }
    return note;
  };

  /**
   * The text of a file with `notes` in its block. The text outside the two
   * marker lines stays as it is, and the block is written in the line ending
   * of its start marker.
   */
  const rewriteNotes = (targetPath: string, text: string, section: AutoLearnNoteSection, notes: string[]): string => {
    const above = text.slice(0, section.bodyStart);
    const below = text.slice(section.bodyEnd);
    const rewritten = `${above}${writeBlockBody(section.heading, notes, readLineEnding(above))}${below}`;
    if (!holdsNotes(rewritten, notes, above, below)) {
      // In a block without a heading, a first note that is a heading on a line of its own reads as the block's heading.
      throw refuse('AUTO_LEARN_NOTE_UNFIT', `The notes of ${targetPath} would not read back as written, and the file is left as it is.`);
    }
    return rewritten;
  };

  /**
   * Works out what an approval of an instruction or a revision writes, and
   * writes nothing. Each state the approval cannot be applied in refuses it.
   * `read` reads the file the proposal goes to.
   *
   * An instruction becomes the last note of the block. A file without a block
   * gets one at its end, and a file that holds nothing yet starts with the
   * import lines. A revision puts its text in the place of the notes it
   * replaces: as one note, where the first of them stood. An empty text
   * removes them.
   */
  const planNoteChange = async (
    proposal: AutoLearnProposal,
    targetPath: string,
    imports: string[] = [],
    read: (targetPath: string) => Promise<InstructionFile> = readInstructionFile,
  ): Promise<NoteChange> => {
    const isRevision = proposal.kind === 'revision';
    const note = isRevision && !proposal.text.trim() ? '' : readNote(proposal.text);
    const file = await read(targetPath);
    const { text, section } = file;
    if (section && !section.isIntact) {
      // A marker that is gone, one the user quotes, a second block: nothing says which lines are the user's own.
      const countLines = (count: number): string => (count === 1 ? '1 line' : `${count} lines`);
      throw refuse(
        'AUTO_LEARN_NOTES_BLOCK_BROKEN',
        `${targetPath} holds ${countLines(section.startMarkers)} ${AUTO_LEARN_NOTES_BLOCK.start} and ${countLines(section.endMarkers)} ${AUTO_LEARN_NOTES_BLOCK.end}. Auto learn takes a file that holds one of each, the first above the second.`,
      );
    }

    if (isRevision) {
      // The file has to hold each of the notes as the proposal's card shows it.
      const positions = section ? findNotes(section.notes, proposal.replaces ?? []) : null;
      if (!section || !positions) {
        throw refuse(
          'AUTO_LEARN_NOTES_CHANGED',
          `${targetPath} no longer holds the notes this proposal replaces as its card shows them. Dismiss the proposal.`,
        );
      }
      const notes = section.notes.filter((_note, index) => !positions.includes(index));
      if (note) {
        notes.splice(Math.min(...positions), 0, note);
      }
      return { file, rewritten: rewriteNotes(targetPath, text, section, notes) };
    }
    // An approval is applied once: one whose proposal stayed on the list finds its own note here the
    // next time. The block is compared as it is read, whatever stands between its paragraphs, and
    // the user's own text by its paragraphs.
    if (section?.notes.includes(note) || holdsParagraph(text, note)) {
      throw refuse('AUTO_LEARN_INSTRUCTION_EXISTS', `${targetPath} already holds this note. Dismiss the proposal.`);
    }
    if (section) {
      if (section.notes.length >= NOTE_BUDGET) {
        throw refuse(
          'AUTO_LEARN_NOTE_BUDGET_REACHED',
          `${targetPath} holds ${section.notes.length} Auto learn notes, and a file takes ${NOTE_BUDGET}. Approve a revision of them, or remove a note from the file, before this one.`,
        );
      }
      return { file, rewritten: rewriteNotes(targetPath, text, section, [...section.notes, note]) };
    }

    const eol = readLineEnding(text);
    const importLines = text === '' && imports.length > 0 ? `${imports.join('\n')}\n\n` : '';
    const separator = text === '' || text.endsWith(`${eol}${eol}`) ? '' : text.endsWith('\n') ? eol : `${eol}${eol}`;
    const { start, end, heading } = AUTO_LEARN_NOTES_BLOCK;
    return { file, appended: `${importLines}${separator}${start}${eol}${writeBlockBody(heading, [note], eol)}${end}${eol}` };
  };

  /**
   * Writes what `planNoteChange` worked out. A file that another program
   * changed since it was read for that is left as it is: the new text was
   * made from what the file held then. The last look at the file comes right
   * before the write, and a save that lands between the two is not seen.
   *
   * A file under a symbolic link stays under that link. A rewritten file is
   * a new file under the old name: it keeps the read, write and execute bits
   * of the old one and, where the server may set them, its owner and its
   * group. A second name of the old file, a hard link, keeps the old text.
   */
  const applyNoteChange = async (targetPath: string, change: NoteChange): Promise<void> => {
    const { filePath, bytes } = change.file;
    const requireUnchanged = async (): Promise<void> => {
      const current = await readFile(filePath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') {
          throw error;
        }
        return Buffer.alloc(0);
      });
      if (!current.equals(bytes)) {
        throw refuse(
          'AUTO_LEARN_FILE_CHANGED',
          `${targetPath} was changed while this proposal was applied, and was left as it is. Approve the proposal again.`,
        );
      }
    };

    try {
      if ('appended' in change) {
        await mkdir(path.dirname(filePath), { recursive: true });
        await requireUnchanged();
        // Appended: what the file holds stays where it is.
        await appendFile(filePath, change.appended);
        return;
      }
      const { mode, uid, gid } = await stat(filePath);
      await writeFileAtomically(filePath, change.rewritten, mode & 0o777, requireUnchanged);
      // The new file is the server's own. It goes back to the owner and the group of the file it
      // replaced, or to the group alone, where the server may do that.
      await chown(filePath, uid, gid).catch(() => chown(filePath, -1, gid)).catch(() => undefined);
    } catch (error) {
      // A refusal made above passes as it is, and so does a fault of the code.
      throw isFileSystemError(error) ? unwritable(targetPath, error) : error;
    }
  };

  /** Refuses a proposal for a project whose directory is gone. */
  const requireProject = async (proposal: AutoLearnProposal): Promise<void> => {
    if (proposal.scope === 'project' && !await pathExists(proposal.cwd)) {
      throw new AppError(`The project directory ${proposal.cwd} no longer exists.`, {
        code: 'AUTO_LEARN_PROJECT_MISSING',
        statusCode: 409,
      });
    }
  };

  /**
   * What a card says about an approval before the user gives it: the notes of
   * the file it goes to, or why it would be refused. It runs the checks an
   * approval makes before it writes, and writes nothing. What the write alone
   * finds out is no part of it: a folder that takes no new file, a full disk.
   */
  const readApprovalState = async (
    proposal: AutoLearnProposal,
    target: { targetPath: string; targetImports?: string[] },
    read: (targetPath: string) => Promise<InstructionFile>,
  ): Promise<Pick<AutoLearnProposalCard, 'noteCount' | 'noteBudget' | 'refusal'>> => {
    try {
      await requireProject(proposal);
      if (proposal.kind === 'skill') {
        const skillDirectory = path.dirname(target.targetPath);
        // Whatever stands under the skill's name, a link that points nowhere included: the approval creates the folder, or refuses.
        if (await lstat(skillDirectory).then(() => true, () => false)) {
          throw skillExists(proposal, skillDirectory);
        }
        return {};
      }
      const { file } = await planNoteChange(proposal, target.targetPath, target.targetImports, read);
      return { noteBudget: NOTE_BUDGET, ...(file.section ? { noteCount: file.section.notes.length } : {}) };
    } catch (error) {
      // Anything but a refusal leaves the card without a word on its file.
      return error instanceof AppError ? { refusal: error.message } : {};
    }
  };

  const list = async (): Promise<{ proposals: AutoLearnProposalCard[] }> => {
    const proposals: AutoLearnProposalCard[] = [];
    // One read of an instruction file serves every card that goes to it.
    const files = new Map<string, Promise<InstructionFile>>();
    const readOnce = (targetPath: string): Promise<InstructionFile> => {
      const file = files.get(targetPath) ?? readInstructionFile(targetPath);
      files.set(targetPath, file);
      return file;
    };
    for (const name of await readProposalFiles()) {
      try {
        const proposal = readStoredProposal(JSON.parse(await readFile(path.join(proposalsDirectory, name), 'utf8')));
        if (proposal) {
          const target = resolveTarget(proposal);
          const approvalState = await readApprovalState(proposal, target, readOnce);
          // The file name is the id a request comes back with, whatever the file says of itself.
          proposals.push({ ...proposal, id: path.basename(name, '.json'), ...target, ...approvalState });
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
      throw skillExists(proposal, skillDirectory);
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
      throw refuse(
        'AUTO_LEARN_PROPOSAL_NOT_REMOVED',
        writtenPath
          ? `${writtenPath} is written, and the proposal could not be removed: ${error.message}. Dismiss it once its file can be removed.`
          : `The proposal could not be removed: ${error.message}`,
      );
    }
  };

  // Approvals write one after the other. One that changes the notes of a file reads the file,
  // works out the new text and writes it back: two at once on one file would each write over
  // the other's change.
  const writeInTurn = createSerialQueue();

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
      return decide(id, () => writeInTurn(async () => {
        const proposal = await readProposal(id);
        await requireProject(proposal);
        const { targetPath, targetImports } = resolveTarget(proposal);
        const hasSameTarget = targetPath === reviewed.targetPath
          && (targetImports ?? []).join('\n') === (reviewed.targetImports ?? []).join('\n');
        if (!hasSameTarget) {
          throw new AppError(`This proposal now goes to ${targetPath}. Read its card again before approving it.`, {
            code: 'AUTO_LEARN_TARGET_CHANGED',
            statusCode: 409,
          });
        }
        if (proposal.kind === 'skill') {
          // What the file system refused is answered with the file and the cause, and the proposal stays.
          await createSkill(targetPath, proposal).catch((error: unknown) => {
            throw isFileSystemError(error) ? unwritable(targetPath, error) : error;
          });
        } else {
          await applyNoteChange(targetPath, await planNoteChange(proposal, targetPath, targetImports));
        }
        await removeProposal(id, targetPath);
        return list();
      }));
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
