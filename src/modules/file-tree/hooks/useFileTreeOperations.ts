import { useCallback, useRef, useState } from 'react';
import type { FocusEvent } from 'react';
import { useTranslation } from 'react-i18next';
import JSZip from 'jszip';

import { api } from '@/shared/api';
import type { FileTreeNode,Project } from '@/shared/types';
import { copyTextToClipboard, downloadBlob } from '@/shared/utils';

// Invalid filename characters
const INVALID_FILENAME_CHARS = /[<>:"/\\|?*\x00-\x1f]/;
const RESERVED_NAMES = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

// Where an open name input (rename or new item) stands with the server:
//   editing  its current name has not been sent
//   sending  the name is on its way
//   refused  the server refused that name, and it has not been changed since
type NameInputStage = 'closed' | 'editing' | 'sending' | 'refused';

// The wait between a name input losing focus and its name being confirmed.
const NAME_INPUT_BLUR_DELAY_MS = 100;

// Losing focus confirms a name, but only one that has not been sent yet, and only when
// it was the user who moved the focus. The inputs are disabled while a request runs and
// a browser takes focus off a disabled input, so without these checks Enter would send
// the name and the blur would send it again, and a request for one input would confirm
// whatever the other one holds.
const confirmAfterBlur = (
  input: HTMLInputElement,
  stageRef: { current: NameInputStage },
  confirm: () => void,
) => {
  if (input.disabled || stageRef.current !== 'editing') return;

  setTimeout(() => {
    if (stageRef.current === 'editing') confirm();
  }, NAME_INPUT_BLUR_DELAY_MS);
};

export type ToastMessage = {
  message: string;
  type: 'success' | 'error';
};

export type DeleteConfirmation = {
  isOpen: boolean;
  item: FileTreeNode | null;
};

export type UseFileTreeOperationsOptions = {
  selectedProject: Project | null;
  onRefresh: () => void;
  showToast: (message: string, type: 'success' | 'error') => void;
};

export type UseFileTreeOperationsResult = {
  // Rename operations
  renamingItem: FileTreeNode | null;
  renameValue: string;
  handleStartRename: (item: FileTreeNode) => void;
  handleCancelRename: () => void;
  handleConfirmRename: () => Promise<void>;
  handleRenameInputBlur: (event: FocusEvent<HTMLInputElement>) => void;
  setRenameValue: (value: string) => void;

  // Delete operations
  deleteConfirmation: DeleteConfirmation;
  handleStartDelete: (item: FileTreeNode) => void;
  handleCancelDelete: () => void;
  handleConfirmDelete: () => Promise<void>;

  // Create operations
  isCreating: boolean;
  newItemParent: string;
  newItemType: 'file' | 'directory';
  newItemName: string;
  handleStartCreate: (parentPath: string, type: 'file' | 'directory') => void;
  handleCancelCreate: () => void;
  handleConfirmCreate: () => Promise<void>;
  handleCreateInputBlur: (event: FocusEvent<HTMLInputElement>) => void;
  setNewItemName: (name: string) => void;

  // Other operations
  handleCopyPath: (item: FileTreeNode) => void;
  handleDownload: (item: FileTreeNode) => Promise<void>;

  // Loading state
  operationLoading: boolean;

  // Validation
};

export function useFileTreeOperations({
  selectedProject,
  onRefresh,
  showToast,
}: UseFileTreeOperationsOptions): UseFileTreeOperationsResult {
  const { t } = useTranslation();

  // State
  const [renamingItem, setRenamingItem] = useState<FileTreeNode | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [deleteConfirmation, setDeleteConfirmation] = useState<DeleteConfirmation>({
    isOpen: false,
    item: null,
  });
  const [isCreating, setIsCreating] = useState(false);
  const [newItemParent, setNewItemParent] = useState('');
  const [newItemType, setNewItemType] = useState<'file' | 'directory'>('file');
  const [newItemName, setNewItemName] = useState('');
  const [operationLoading, setOperationLoading] = useState(false);

  // Stage of the rename input and of the new-item input. Refs, not state: a blur is acted
  // on 100 ms after it happens, from a render that can be out of date by then, and it has
  // to see the stage as it is at that moment.
  const renameStageRef = useRef<NameInputStage>('closed');
  const createStageRef = useRef<NameInputStage>('closed');
  // What each input shows now. A name is confirmed by the render that was current when
  // its input lost focus, so the name it sends can be older than the one on screen.
  const renameValueRef = useRef('');
  const newItemNameRef = useRef('');

  // Validation
  const validateFilename = useCallback((name: string): string | null => {
    if (!name || !name.trim()) {
      return t('fileTree.validation.emptyName', 'Filename cannot be empty');
    }
    if (INVALID_FILENAME_CHARS.test(name)) {
      return t('fileTree.validation.invalidChars', 'Filename contains invalid characters');
    }
    if (RESERVED_NAMES.test(name)) {
      return t('fileTree.validation.reserved', 'Filename is a reserved name');
    }
    if (/^\.+$/.test(name)) {
      return t('fileTree.validation.dotsOnly', 'Filename cannot be only dots');
    }
    return null;
  }, [t]);

  // Rename operations
  const handleStartRename = useCallback((item: FileTreeNode) => {
    // The stage of the new-item input is left alone: opening this input closes that one,
    // and a name it lost focus with a moment ago is still confirmed.
    renameStageRef.current = 'editing';
    renameValueRef.current = item.name;
    setRenamingItem(item);
    setRenameValue(item.name);
    setIsCreating(false);
  }, []);

  const handleCancelRename = useCallback(() => {
    renameStageRef.current = 'closed';
    setRenamingItem(null);
    setRenameValue('');
  }, []);

  const changeRenameValue = useCallback((value: string) => {
    // A refused name that is changed is a name the server has not seen.
    if (renameStageRef.current === 'refused') renameStageRef.current = 'editing';
    renameValueRef.current = value;
    setRenameValue(value);
  }, []);

  const handleConfirmRename = useCallback(async () => {
    if (!renamingItem || !selectedProject) return;
    // The name is already on its way, or the input closed after this call was scheduled.
    if (renameStageRef.current === 'sending' || renameStageRef.current === 'closed') return;

    const error = validateFilename(renameValue);
    if (error) {
      showToast(error, 'error');
      return;
    }

    if (renameValue === renamingItem.name) {
      handleCancelRename();
      return;
    }

    renameStageRef.current = 'sending';
    setOperationLoading(true);
    try {
      const response = await api.renameFile(selectedProject.projectId, {
        oldPath: renamingItem.path,
        newName: renameValue,
      });

      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error || 'Failed to rename');
      }

      showToast(t('fileTree.toast.renamed', 'Renamed successfully'), 'success');
      onRefresh();
      handleCancelRename();
    } catch (err) {
      // Refused is the name that was sent. The input may show a newer one by now.
      if (renameStageRef.current === 'sending') {
        renameStageRef.current = renameValueRef.current === renameValue ? 'refused' : 'editing';
      }
      showToast((err as Error).message, 'error');
    } finally {
      setOperationLoading(false);
    }
  }, [renamingItem, renameValue, selectedProject, validateFilename, showToast, t, onRefresh, handleCancelRename]);

  const handleRenameInputBlur = useCallback((event: FocusEvent<HTMLInputElement>) => {
    confirmAfterBlur(event.currentTarget, renameStageRef, handleConfirmRename);
  }, [handleConfirmRename]);

  // Delete operations
  const handleStartDelete = useCallback((item: FileTreeNode) => {
    setDeleteConfirmation({ isOpen: true, item });
  }, []);

  const handleCancelDelete = useCallback(() => {
    setDeleteConfirmation({ isOpen: false, item: null });
  }, []);

  const handleConfirmDelete = useCallback(async () => {
    const { item } = deleteConfirmation;
    if (!item || !selectedProject) return;

    setOperationLoading(true);
    try {
      const response = await api.deleteFile(selectedProject.projectId, {
        path: item.path,
        type: item.type,
      });

      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error || 'Failed to delete');
      }

      showToast(
        item.type === 'directory'
          ? t('fileTree.toast.folderDeleted', 'Folder deleted')
          : t('fileTree.toast.fileDeleted', 'File deleted'),
        'success'
      );
      onRefresh();
      handleCancelDelete();
    } catch (err) {
      showToast((err as Error).message, 'error');
    } finally {
      setOperationLoading(false);
    }
  }, [deleteConfirmation, selectedProject, showToast, t, onRefresh, handleCancelDelete]);

  // Create operations
  const handleStartCreate = useCallback((parentPath: string, type: 'file' | 'directory') => {
    const defaultName = type === 'file' ? 'untitled.txt' : 'new-folder';
    // The stage of the rename input is left alone, as in handleStartRename.
    createStageRef.current = 'editing';
    newItemNameRef.current = defaultName;
    setNewItemParent(parentPath || '');
    setNewItemType(type);
    setNewItemName(defaultName);
    setIsCreating(true);
    setRenamingItem(null);
  }, []);

  const handleCancelCreate = useCallback(() => {
    createStageRef.current = 'closed';
    setIsCreating(false);
    setNewItemParent('');
    setNewItemName('');
  }, []);

  const changeNewItemName = useCallback((name: string) => {
    // A refused name that is changed is a name the server has not seen.
    if (createStageRef.current === 'refused') createStageRef.current = 'editing';
    newItemNameRef.current = name;
    setNewItemName(name);
  }, []);

  const handleConfirmCreate = useCallback(async () => {
    if (!selectedProject) return;
    // The name is already on its way, or the input closed after this call was scheduled.
    if (createStageRef.current === 'sending' || createStageRef.current === 'closed') return;

    const error = validateFilename(newItemName);
    if (error) {
      showToast(error, 'error');
      return;
    }

    createStageRef.current = 'sending';
    setOperationLoading(true);
    try {
      const response = await api.createFile(selectedProject.projectId, {
        path: newItemParent,
        type: newItemType,
        name: newItemName,
      });

      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error || 'Failed to create');
      }

      showToast(
        newItemType === 'file'
          ? t('fileTree.toast.fileCreated', 'File created successfully')
          : t('fileTree.toast.folderCreated', 'Folder created successfully'),
        'success'
      );
      onRefresh();
      handleCancelCreate();
    } catch (err) {
      // Refused is the name that was sent. The input may show a newer one by now.
      if (createStageRef.current === 'sending') {
        createStageRef.current = newItemNameRef.current === newItemName ? 'refused' : 'editing';
      }
      showToast((err as Error).message, 'error');
    } finally {
      setOperationLoading(false);
    }
  }, [selectedProject, newItemParent, newItemType, newItemName, validateFilename, showToast, t, onRefresh, handleCancelCreate]);

  const handleCreateInputBlur = useCallback((event: FocusEvent<HTMLInputElement>) => {
    confirmAfterBlur(event.currentTarget, createStageRef, handleConfirmCreate);
  }, [handleConfirmCreate]);

  // Copy path to clipboard. The shared helper falls back to `execCommand('copy')` when the
  // Clipboard API is missing (plain-HTTP access) or rejects the write (some mobile browsers);
  // a single toast reports its outcome once it is known.
  const handleCopyPath = useCallback((item: FileTreeNode) => {
    void copyTextToClipboard(item.path).then((didCopy) => {
      if (didCopy) {
        showToast(t('fileTree.toast.pathCopied', 'Path copied to clipboard'), 'success');
      } else {
        showToast(t('fileTree.toast.copyFailed', 'Failed to copy path'), 'error');
      }
    });
  }, [showToast, t]);

  // Download a single file
  const downloadSingleFile = useCallback(async (item: FileTreeNode) => {
    if (!selectedProject) return;

    // Use the binary streaming endpoint so downloads preserve raw bytes.
    const response = await api.readFileBlob(selectedProject.projectId, item.path);

    if (!response.ok) {
      throw new Error('Failed to download file');
    }

    const blob = await response.blob();
    downloadBlob(blob, item.name);
  }, [selectedProject]);

  // Download folder as ZIP
  const downloadFolderAsZip = useCallback(async (folder: FileTreeNode) => {
    if (!selectedProject) return;

    const zip = new JSZip();

    // Recursively get all files in the folder
    const collectFiles = async (node: FileTreeNode, currentPath: string) => {
      const fullPath = currentPath ? `${currentPath}/${node.name}` : node.name;

      if (node.type === 'file') {
        const response = await api.readFileBlob(selectedProject.projectId, node.path);
        if (!response.ok) {
          throw new Error(`Failed to download "${node.name}" for ZIP export`);
        }

        // Store raw bytes in the archive so binary files stay intact.
        const fileBytes = await response.arrayBuffer();
        zip.file(fullPath, fileBytes);
      } else if (node.type === 'directory' && node.children) {
        // Recursively process children
        for (const child of node.children) {
          await collectFiles(child, fullPath);
        }
      }
    };

    // If the folder has children, process them
    if (folder.children && folder.children.length > 0) {
      for (const child of folder.children) {
        await collectFiles(child, '');
      }
    }

    // Generate ZIP file
    const zipBlob = await zip.generateAsync({ type: 'blob' });
    downloadBlob(zipBlob, `${folder.name}.zip`);

    showToast(t('fileTree.toast.folderDownloaded', 'Folder downloaded as ZIP'), 'success');
  }, [selectedProject, showToast, t]);

  // Download file or folder. Declared after the two helpers it dispatches to so
  // it does not read them before initialization; both are memoized on
  // `selectedProject` plus stable values, so the dependency list is unchanged
  // in practice.
  const handleDownload = useCallback(async (item: FileTreeNode) => {
    if (!selectedProject) return;

    setOperationLoading(true);
    try {
      if (item.type === 'directory') {
        // Download folder as ZIP
        await downloadFolderAsZip(item);
      } else {
        // Download single file
        await downloadSingleFile(item);
      }
    } catch (err) {
      showToast((err as Error).message, 'error');
    } finally {
      setOperationLoading(false);
    }
  }, [downloadFolderAsZip, downloadSingleFile, selectedProject, showToast]);

  return {
    // Rename operations
    renamingItem,
    renameValue,
    handleStartRename,
    handleCancelRename,
    handleConfirmRename,
    handleRenameInputBlur,
    setRenameValue: changeRenameValue,

    // Delete operations
    deleteConfirmation,
    handleStartDelete,
    handleCancelDelete,
    handleConfirmDelete,

    // Create operations
    isCreating,
    newItemParent,
    newItemType,
    newItemName,
    handleStartCreate,
    handleCancelCreate,
    handleConfirmCreate,
    handleCreateInputBlur,
    setNewItemName: changeNewItemName,

    // Other operations
    handleCopyPath,
    handleDownload,

    // Loading state
    operationLoading,

    // Validation
  };
}
