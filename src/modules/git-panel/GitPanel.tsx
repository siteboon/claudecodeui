import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useGitPanelController } from '@/modules/git-panel/hooks/useGitPanelController';
import { useRevertLocalCommit } from '@/modules/git-panel/hooks/useRevertLocalCommit';
import type { ConfirmationRequest, FileOpenHandler, GitPanelView, Project } from '@/shared/types';
import { getChangedFileCount } from '@/modules/git-panel/utils/gitPanelUtils';
import ChangesView from '@/modules/git-panel/changes/ChangesView';
import CompareView from '@/modules/git-panel/compare/CompareView';
import HistoryView from '@/modules/git-panel/history/HistoryView';
import BranchesView from '@/modules/git-panel/branches/BranchesView';
import WorktreesView from '@/modules/git-panel/worktrees/WorktreesView';
import GitPanelHeader from '@/modules/git-panel/GitPanelHeader';
import GitRepositoryErrorState from '@/modules/git-panel/GitRepositoryErrorState';
import GitViewTabs from '@/modules/git-panel/GitViewTabs';
import ConfirmActionModal from '@/modules/git-panel/modals/ConfirmActionModal';

type GitPanelProps = {
  selectedProject: Project | null;
  isMobile?: boolean;
  onFileOpen?: FileOpenHandler;
  /** Switches the app to another project — used by the Worktrees view to jump into a worktree. */
  onProjectSelect?: (project: Project) => void;
  /** Silently re-syncs the sidebar project list after worktree projects are created/archived. */
  onProjectsRefresh?: () => void;
  /**
   * False while the host keeps the panel mounted out of sight, so that the view and the commit
   * message it was on are still there. Coming back into view asks git for the status again.
   */
  isVisible?: boolean;
  /**
   * A number the host raises when the project's files may have changed without the panel's
   * doing, such as an agent finishing a run. The panel in view asks git again; a hidden one
   * waits until it is shown.
   */
  refreshSignal?: number;
};

/** Exported through the git-panel barrel; the project-workspace module renders it as the Source Control tool of its side panel. */
export default function GitPanel({
  selectedProject,
  isMobile = false,
  onFileOpen,
  onProjectSelect,
  onProjectsRefresh,
  isVisible = true,
  refreshSignal = 0,
}: GitPanelProps) {
  const { t } = useTranslation();
  const [activeView, setActiveView] = useState<GitPanelView>('changes');
  const [wrapText, setWrapText] = useState(true);
  const [hasExpandedFiles, setHasExpandedFiles] = useState(false);
  const [confirmAction, setConfirmAction] = useState<ConfirmationRequest | null>(null);

  const {
    gitStatus,
    gitDiff,
    gitDiffErrors,
    isLoading,
    isLoadingCommits,
    currentBranch,
    branches,
    localBranches,
    remoteBranches,
    remoteRefs,
    recentCommits,
    commitDiffs,
    remoteStatus,
    isCreatingBranch,
    isFetching,
    isPulling,
    isPushing,
    isPublishing,
    isCreatingInitialCommit,
    isInitializingRepository,
    operationError,
    clearOperationError,
    refreshAll,
    loadFileDiff,
    switchBranch,
    createBranch,
    deleteBranch,
    handleFetch,
    handlePull,
    handlePush,
    handlePublish,
    discardChanges,
    deleteUntrackedFile,
    stageFiles,
    unstageFiles,
    fetchCommitDiff,
    commitChanges,
    createInitialCommit,
    initRepository,
    openFile,
  } = useGitPanelController({
    selectedProject,
    activeView,
    onFileOpen,
  });

  // A panel that stayed mounted while hidden still shows the status it had when it was hidden,
  // and an agent may have changed files since. Coming back into view asks git again, and so does
  // the host's signal while the panel is in view. Not when the project changed meanwhile: the
  // controller already asks then.
  const lastViewRef = useRef({ isVisible, selectedProject, refreshSignal });
  useEffect(() => {
    const lastView = lastViewRef.current;
    lastViewRef.current = { isVisible, selectedProject, refreshSignal };
    if (!isVisible || lastView.selectedProject !== selectedProject) {
      return;
    }
    if (!lastView.isVisible || lastView.refreshSignal !== refreshSignal) {
      refreshAll();
    }
  }, [isVisible, selectedProject, refreshSignal, refreshAll]);

  const { isRevertingLocalCommit, revertLatestLocalCommit } = useRevertLocalCommit({
    // `projectId` (DB primary key) is forwarded to the revert API which uses it
    // as the `project` body param.
    projectId: selectedProject?.projectId ?? null,
    onSuccess: refreshAll,
  });

  const executeConfirmedAction = useCallback(async (useAlternateConfirmation = false) => {
    if (!confirmAction) return;
    const actionToExecute = confirmAction;
    setConfirmAction(null);
    try {
      const confirmationHandler = useAlternateConfirmation
        ? actionToExecute.alternateConfirmation?.onConfirm ?? actionToExecute.onConfirm
        : actionToExecute.onConfirm;
      await confirmationHandler();
    } catch (error) {
      console.error('Error executing confirmation action:', error);
    }
  }, [confirmAction]);

  const changeCount = getChangedFileCount(gitStatus);
  // Without a repository the branch/fetch/refresh header controls are all
  // meaningless — hide the whole header and let the init state own the panel.
  const isMissingRepository = Boolean(gitStatus?.notGitRepository);

  if (!selectedProject) {
    return (
      <div className="flex h-full items-center justify-center text-muted-foreground">
        <p>{t('git:panel.selectProject')}</p>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col bg-background">
      {!isMissingRepository && (
        <GitPanelHeader
          isMobile={isMobile}
          currentBranch={currentBranch}
          branches={branches}
          remoteStatus={remoteStatus}
          isLoading={isLoading}
          isCreatingBranch={isCreatingBranch}
          isFetching={isFetching}
          isPulling={isPulling}
          isPushing={isPushing}
          isPublishing={isPublishing}
          isRevertingLocalCommit={isRevertingLocalCommit}
          operationError={operationError}
          onRefresh={refreshAll}
          onRevertLocalCommit={revertLatestLocalCommit}
          onSwitchBranch={switchBranch}
          onCreateBranch={createBranch}
          onFetch={handleFetch}
          onPull={handlePull}
          onPush={handlePush}
          onPublish={handlePublish}
          onClearError={clearOperationError}
          onRequestConfirmation={setConfirmAction}
        />
      )}

      {gitStatus?.error ? (
        <GitRepositoryErrorState
          error={gitStatus.error}
          details={gitStatus.details}
          canInitRepository={isMissingRepository}
          isInitializingRepository={isInitializingRepository}
          initError={isMissingRepository ? operationError : null}
          onInitRepository={() => {
            clearOperationError();
            void initRepository();
          }}
        />
      ) : (
        <>
          <GitViewTabs
            activeView={activeView}
            isHidden={hasExpandedFiles}
            changeCount={changeCount}
            onChange={setActiveView}
          />

          {activeView === 'changes' && (
            <ChangesView
              key={selectedProject.fullPath}
              isMobile={isMobile}
              projectPath={selectedProject.fullPath}
              gitStatus={gitStatus}
              gitDiff={gitDiff}
              gitDiffErrors={gitDiffErrors}
              isLoading={isLoading}
              wrapText={wrapText}
              isCreatingInitialCommit={isCreatingInitialCommit}
              onWrapTextChange={setWrapText}
              onCreateInitialCommit={createInitialCommit}
              onLoadFileDiff={loadFileDiff}
              onOpenFile={openFile}
              onDiscardFile={discardChanges}
              onDeleteFile={deleteUntrackedFile}
              onStageFiles={stageFiles}
              onUnstageFiles={unstageFiles}
              onCommitChanges={commitChanges}
              onRequestConfirmation={setConfirmAction}
              onExpandedFilesChange={setHasExpandedFiles}
            />
          )}

          {activeView === 'compare' && (
            <CompareView
              key={selectedProject.fullPath}
              projectId={selectedProject.projectId}
              currentBranch={currentBranch}
              localBranches={localBranches}
              remoteRefs={remoteRefs}
              gitStatus={gitStatus}
              isMobile={isMobile}
              wrapText={wrapText}
              onWrapTextChange={setWrapText}
              onOpenFile={openFile}
            />
          )}

          {activeView === 'history' && (
            <HistoryView
              isMobile={isMobile}
              // Treat an in-flight commits request as loading only while the
              // list is empty, so "No commits found" never flashes before the
              // first response and refetches don't blank an existing list.
              isLoading={isLoading || (recentCommits.length === 0 && isLoadingCommits)}
              recentCommits={recentCommits}
              commitDiffs={commitDiffs}
              wrapText={wrapText}
              onFetchCommitDiff={fetchCommitDiff}
            />
          )}

          {activeView === 'worktrees' && (
            <WorktreesView
              key={selectedProject.fullPath}
              isMobile={isMobile}
              selectedProject={selectedProject}
              localBranches={localBranches}
              onProjectSelect={onProjectSelect}
              onProjectsRefresh={onProjectsRefresh}
            />
          )}

          {activeView === 'branches' && (
            <BranchesView
              isMobile={isMobile}
              isLoading={isLoading}
              currentBranch={currentBranch}
              localBranches={localBranches}
              remoteBranches={remoteBranches}
              remoteStatus={remoteStatus}
              isCreatingBranch={isCreatingBranch}
              onSwitchBranch={switchBranch}
              onCreateBranch={createBranch}
              onDeleteBranch={deleteBranch}
              onRequestConfirmation={setConfirmAction}
            />
          )}
        </>
      )}

      <ConfirmActionModal
        action={confirmAction}
        onCancel={() => setConfirmAction(null)}
        onConfirm={(useAlternateConfirmation) => {
          void executeConfirmedAction(useAlternateConfirmation);
        }}
      />
    </div>
  );
}
