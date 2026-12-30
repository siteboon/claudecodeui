import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { CodeEditorDiffInfo, OpenEditorFile, Project } from '@/shared/types';

type UseOpenFilesOptions = {
  /** The project in view: a file is opened in it, and its files are the ones shown. */
  selectedProject: Project | null;
};

type OpenFilesState = {
  /** Every open file, of every project, in the order the tabs were opened. */
  files: OpenEditorFile[];
  /** Per project id, the key of the file whose tab is in front. */
  frontKeys: Record<string, string>;
  /** The file the user moved out of the panel into its own floating window; null while none is. */
  poppedOutKey: string | null;
};

/**
 * Every open file keeps an editor mounted, so that text typed into it is not
 * lost behind another tab. Past this many, opening one more closes the file
 * looked at longest ago, as long as it has nothing unsaved.
 */
const MAX_OPEN_FILES = 12;

const NO_FILES: OpenEditorFile[] = [];
const NO_KEYS: ReadonlySet<string> = new Set();

const projectKeyOf = (projectId: string | undefined) => projectId ?? '';

// One file is handed over under several spellings: the tree gives its whole path, Source Control
// and some links in the chat give it from the project's folder, and a Windows server writes it
// with the other slash. They are one tab, so the key is made from one spelling.
const absolutePathOf = (filePath: string, projectPath: string | undefined) => {
  const path = filePath.replace(/\\/g, '/');
  const isAbsolute = path.startsWith('/') || /^[A-Za-z]:\//.test(path);
  if (isAbsolute || !projectPath) {
    return path;
  }
  return `${projectPath.replace(/\\/g, '/').replace(/\/+$/, '')}/${path.replace(/^\.\//, '')}`;
};

// Nested projects list the same absolute paths, so the project is part of what
// a file is. A diff of a file is a tab of its own beside the file.
const fileKeyOf = (projectId: string | undefined, projectPath: string | undefined, filePath: string, isDiff: boolean) => (
  `${projectKeyOf(projectId)}\n${absolutePathOf(filePath, projectPath)}${isDiff ? '\ndiff' : ''}`
);

const filesOfProject = (files: OpenEditorFile[], projectId: string | undefined) => (
  files.filter((openFile) => projectKeyOf(openFile.file.projectId) === projectKeyOf(projectId))
);

/**
 * The files open in the code editor, used by the project-workspace module to
 * show them as tabs of its side panel. Several files stay open at once, each
 * with its own editor and its own unsaved text. The tabs are kept per project:
 * the ones of another project wait, with their text, until that project is in
 * view again.
 */
export const useOpenFiles = ({ selectedProject }: UseOpenFilesOptions) => {
  const { t } = useTranslation('codeEditor');
  const projectId = selectedProject?.projectId;
  const projectPath = selectedProject?.path;

  // The open files, which tab is in front in each project, and the popped-out one. One object,
  // because closing a file changes all three together.
  const [state, setState] = useState<OpenFilesState>({ files: NO_FILES, frontKeys: {}, poppedOutKey: null });
  // The files whose text differs from what is on disk, as their editors report it. State, because
  // a tab shows it.
  const [dirtyKeys, setDirtyKeys] = useState<ReadonlySet<string>>(NO_KEYS);
  // The same set for the callbacks below, which ask before unsaved text is lost and must not be
  // made anew each time a file becomes dirty: the chat and the tree are memoised on them.
  const dirtyKeysRef = useRef<ReadonlySet<string>>(NO_KEYS);
  // The open files for the same callbacks.
  const filesRef = useRef<OpenEditorFile[]>(NO_FILES);
  // When each file was last brought to the front, as a count, to find the one looked at longest ago.
  const lastShownRef = useRef(new Map<string, number>());
  const showCountRef = useRef(0);

  useEffect(() => {
    filesRef.current = state.files;
  }, [state.files]);

  const markShown = useCallback((key: string) => {
    showCountRef.current += 1;
    lastShownRef.current.set(key, showCountRef.current);
  }, []);

  // Returns whether the file is open afterwards: false when it would have replaced unsaved text
  // and the user kept that, so that callers can skip their follow-ups.
  const openFile = useCallback((
    filePath: string,
    diffInfo: CodeEditorDiffInfo | null = null,
    line: number | null = null,
  ): boolean => {
    const isDiff = Boolean(diffInfo);
    const key = fileKeyOf(projectId, projectPath, filePath, isDiff);
    const isOpen = filesRef.current.some((openFile) => openFile.key === key);

    // An open file is brought to the front with its text as it is. A diff is the exception: it
    // is loaded again from what was handed over, which would drop what was typed into it.
    if (
      isOpen
      && isDiff
      && dirtyKeysRef.current.has(key)
      // No inline fallback here on purpose: CodeEditor's `requestClose` owns the one for this
      // key, and two copies would eventually disagree.
      && !window.confirm(t('unsavedChanges.confirmClose'))
    ) {
      return false;
    }

    const normalizedPath = filePath.replace(/\\/g, '/');
    const opened: OpenEditorFile = {
      key,
      file: {
        name: normalizedPath.split('/').pop() || filePath,
        path: filePath,
        // The DB projectId, with which the editor reads and saves the file.
        projectId,
        diffInfo,
        line,
      },
      projectPath,
      isDiff,
    };
    markShown(key);

    setState((current) => {
      const existing = current.files.find((openFile) => openFile.key === key);
      let files: OpenEditorFile[];
      if (!existing) {
        files = [...current.files, opened];
      } else if (isDiff) {
        // A new file object is how the editor is told to load the diff.
        files = current.files.map((openFile) => (openFile.key === key ? opened : openFile));
      } else {
        // The file may have changed on disk since it was opened, by an agent for one. The
        // user asked for it again, so a saved one is read again. One with unsaved text is
        // left exactly as it is, and so is its path: the editor reads a file again when its
        // path or its token changes, and that would drop the text.
        const hasUnsavedText = dirtyKeysRef.current.has(key);
        const reloadToken = hasUnsavedText ? existing.file.reloadToken : (existing.file.reloadToken ?? 0) + 1;
        if (hasUnsavedText && line === null) {
          files = current.files;
        } else {
          // A new file object is also how the editor is told to jump to the line.
          const reopened: OpenEditorFile = {
            ...existing,
            file: { ...existing.file, line, reloadToken },
          };
          files = current.files.map((openFile) => (openFile.key === key ? reopened : openFile));
        }
      }

      // One over the limit: the file looked at longest ago gives up its tab, unless it holds
      // unsaved text, floats in its own window, or is the one just opened.
      const frontKeys = { ...current.frontKeys, [projectKeyOf(projectId)]: key };
      if (!existing && files.length > MAX_OPEN_FILES) {
        const kept = new Set([key, current.poppedOutKey, ...dirtyKeysRef.current]);
        const oldest = files
          .filter((openFile) => !kept.has(openFile.key))
          .sort((a, b) => (lastShownRef.current.get(a.key) ?? 0) - (lastShownRef.current.get(b.key) ?? 0))[0];
        if (oldest) {
          files = files.filter((openFile) => openFile.key !== oldest.key);
        }
      }

      const poppedOutKey = files.some((openFile) => openFile.key === current.poppedOutKey) ? current.poppedOutKey : null;
      return { files, frontKeys, poppedOutKey };
    });
    return true;
  }, [markShown, projectId, projectPath, t]);

  // Closes the file without asking. For the editor's own close button and Escape, which have
  // asked about unsaved text already.
  const closeFile = useCallback((key: string) => {
    lastShownRef.current.delete(key);
    setState((current) => {
      const closing = current.files.find((openFile) => openFile.key === key);
      if (!closing) {
        return current;
      }
      const projectKey = projectKeyOf(closing.file.projectId);
      const siblings = filesOfProject(current.files, closing.file.projectId);
      const index = siblings.indexOf(closing);
      const frontKeys = { ...current.frontKeys };
      if (frontKeys[projectKey] === key) {
        // The tab on its right takes its place, else the one on its left, as session tabs do.
        const neighbour = siblings[index + 1] ?? siblings[index - 1];
        if (neighbour) frontKeys[projectKey] = neighbour.key;
        else delete frontKeys[projectKey];
      }
      return {
        files: current.files.filter((openFile) => openFile.key !== key),
        frontKeys,
        poppedOutKey: current.poppedOutKey === key ? null : current.poppedOutKey,
      };
    });
  }, []);

  // Closes the file from a control outside its editor, such as the close button of its tab.
  // Unsaved text asks first, as the editor's own X does. Returns whether the file is closed.
  const requestCloseFile = useCallback((key: string): boolean => {
    if (
      dirtyKeysRef.current.has(key)
      // No inline fallback, as in `openFile` above.
      && !window.confirm(t('unsavedChanges.confirmClose'))
    ) {
      return false;
    }
    closeFile(key);
    return true;
  }, [closeFile, t]);

  // Closes the files of a project that is gone, without asking. Only the saved ones: a file
  // with unsaved text is never closed behind the user's back, whatever made its project go.
  const closeProjectFiles = useCallback((closedProjectId: string) => {
    setState((current) => {
      const files = current.files.filter((openFile) => (
        projectKeyOf(openFile.file.projectId) !== closedProjectId || dirtyKeysRef.current.has(openFile.key)
      ));
      if (files.length === current.files.length) {
        return current;
      }
      const frontKeys = { ...current.frontKeys };
      if (!files.some((openFile) => openFile.key === frontKeys[closedProjectId])) {
        delete frontKeys[closedProjectId];
      }
      return {
        files,
        frontKeys,
        poppedOutKey: files.some((openFile) => openFile.key === current.poppedOutKey) ? current.poppedOutKey : null,
      };
    });
  }, []);

  const selectFile = useCallback((key: string) => {
    markShown(key);
    setState((current) => {
      const selected = current.files.find((openFile) => openFile.key === key);
      const projectKey = projectKeyOf(selected?.file.projectId);
      if (!selected || current.frontKeys[projectKey] === key) {
        return current;
      }
      return { ...current, frontKeys: { ...current.frontKeys, [projectKey]: key } };
    });
  }, [markShown]);

  const popOutFile = useCallback((key: string) => {
    setState((current) => (current.poppedOutKey === key ? current : { ...current, poppedOutKey: key }));
  }, []);

  // Told by each editor whether its text differs from the file on disk.
  const setFileUnsaved = useCallback((key: string, hasUnsavedChanges: boolean) => {
    if (dirtyKeysRef.current.has(key) === hasUnsavedChanges) {
      return;
    }
    const next = new Set(dirtyKeysRef.current);
    if (hasUnsavedChanges) next.add(key);
    else next.delete(key);
    dirtyKeysRef.current = next;
    setDirtyKeys(next);
  }, []);

  const projectFiles = useMemo(() => filesOfProject(state.files, projectId), [state.files, projectId]);
  const savedFrontKey = state.frontKeys[projectKeyOf(projectId)];
  // The tab in front of the project in view. The saved one may have been closed to make room.
  const frontKey = projectFiles.some((openFile) => openFile.key === savedFrontKey)
    ? savedFrontKey
    : projectFiles.at(-1)?.key ?? null;

  // A tab also comes to the front without being asked for: when the one before it closes, or
  // when its project comes back into view. It was looked at then all the same.
  useEffect(() => {
    if (frontKey !== null) {
      markShown(frontKey);
    }
  }, [frontKey, markShown]);

  return {
    /** Every open file, of every project: each keeps its editor mounted. */
    openFiles: state.files,
    /** The open files of the project in view, in tab order. */
    projectFiles,
    frontKey,
    poppedOutKey: state.poppedOutKey,
    unsavedKeys: dirtyKeys,
    openFile,
    closeFile,
    requestCloseFile,
    closeProjectFiles,
    selectFile,
    popOutFile,
    setFileUnsaved,
  };
};
