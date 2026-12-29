import { Plus, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button, Input } from '@/shared/ui';
import {
  getNormalizedGithubUrls,
  shouldShowGithubAuthentication,
} from '@/modules/project-creation-wizard/utils/pathUtils';
import type { GithubTokenCredential, TokenMode } from '@/shared/types';
import GithubAuthenticationCard from '@/modules/project-creation-wizard/GithubAuthenticationCard';
import WorkspacePathField from '@/modules/project-creation-wizard/WorkspacePathField';

type StepConfigurationProps = {
  workspacePath: string;
  githubUrls: string[];
  tokenMode: TokenMode;
  selectedGithubToken: string;
  newGithubToken: string;
  availableTokens: GithubTokenCredential[];
  loadingTokens: boolean;
  tokenLoadError: string | null;
  isCreating: boolean;
  onWorkspacePathChange: (workspacePath: string) => void;
  onGithubUrlsChange: (githubUrls: string[]) => void;
  onTokenModeChange: (tokenMode: TokenMode) => void;
  onSelectedGithubTokenChange: (tokenId: string) => void;
  onNewGithubTokenChange: (tokenValue: string) => void;
  onAdvanceToConfirm: () => void;
};

/** Rendered by ProjectCreationWizard as step 1, collecting the workspace path, clone URLs and GitHub authentication. */
export default function StepConfiguration({
  workspacePath,
  githubUrls,
  tokenMode,
  selectedGithubToken,
  newGithubToken,
  availableTokens,
  loadingTokens,
  tokenLoadError,
  isCreating,
  onWorkspacePathChange,
  onGithubUrlsChange,
  onTokenModeChange,
  onSelectedGithubTokenChange,
  onNewGithubTokenChange,
  onAdvanceToConfirm,
}: StepConfigurationProps) {
  const { t } = useTranslation();
  const showGithubAuth = shouldShowGithubAuthentication(githubUrls);
  const nonEmptyCount = getNormalizedGithubUrls(githubUrls).length;

  const handleUrlChange = (index: number, value: string) => {
    const updated = githubUrls.map((entry, entryIndex) => (entryIndex === index ? value : entry));
    onGithubUrlsChange(updated);
  };

  const handleAddUrl = () => {
    onGithubUrlsChange([...githubUrls, '']);
  };

  const handleRemoveUrl = (index: number) => {
    const remaining = githubUrls.filter((_, entryIndex) => entryIndex !== index);
    onGithubUrlsChange(remaining.length > 0 ? remaining : ['']);
  };

  return (
    <div className="space-y-4">
      <div>
        <label className="mb-2 block text-sm font-medium text-gray-700 dark:text-gray-300">
          {t('projectWizard.step2.newPath')}
        </label>

        <WorkspacePathField
          value={workspacePath}
          disabled={isCreating}
          onChange={onWorkspacePathChange}
          onAdvanceToConfirm={onAdvanceToConfirm}
        />

        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
          {t('projectWizard.step2.newHelp')}
        </p>
      </div>

      <div>
        <label className="mb-2 block text-sm font-medium text-gray-700 dark:text-gray-300">
          {t('projectWizard.step2.githubUrl')}
        </label>
        <div className="space-y-2">
          {githubUrls.map((url, index) => (
            <div key={index} className="flex items-center gap-2">
              <Input
                type="text"
                value={url}
                onChange={(event) => handleUrlChange(index, event.target.value)}
                placeholder="https://github.com/username/repository"
                className="w-full"
                disabled={isCreating}
              />
              {githubUrls.length > 1 && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => handleRemoveUrl(index)}
                  disabled={isCreating}
                  aria-label={t('projectWizard.step2.removeRepository', {
                    defaultValue: 'Remove repository URL',
                  })}
                  className="shrink-0 px-2.5 text-gray-500 hover:text-red-600 dark:text-gray-400 dark:hover:text-red-400"
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              )}
            </div>
          ))}
        </div>

        <div className="mt-2 flex items-center justify-between gap-2">
          <p className="text-xs text-gray-500 dark:text-gray-400">
            {nonEmptyCount > 1
              ? t('projectWizard.step2.githubMultiHelp', {
                  defaultValue:
                    'Each repository will be cloned into its own subfolder inside the workspace directory.',
                })
              : t('projectWizard.step2.githubHelp')}
          </p>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={handleAddUrl}
            disabled={isCreating}
            className="shrink-0 gap-1 text-xs text-blue-600 hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300"
          >
            <Plus className="h-3.5 w-3.5" />
            {t('projectWizard.step2.addAnotherRepo', {
              defaultValue: 'Add another repository',
            })}
          </Button>
        </div>
      </div>

      {showGithubAuth && (
        <GithubAuthenticationCard
          tokenMode={tokenMode}
          selectedGithubToken={selectedGithubToken}
          newGithubToken={newGithubToken}
          availableTokens={availableTokens}
          loadingTokens={loadingTokens}
          tokenLoadError={tokenLoadError}
          onTokenModeChange={onTokenModeChange}
          onSelectedGithubTokenChange={onSelectedGithubTokenChange}
          onNewGithubTokenChange={onNewGithubTokenChange}
        />
      )}
    </div>
  );
}
