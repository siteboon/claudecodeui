import { useCallback, useEffect, useState } from 'react';

import { api } from '@/shared/api';
import type { ApiKeyItem, CreatedApiKey, GithubCredentialItem } from '@/shared/types';
import { copyTextToClipboard } from '@/shared/utils';

type ApiKeysResponse = {
  apiKeys?: ApiKeyItem[];
  success?: boolean;
  error?: string;
  apiKey?: CreatedApiKey;
};

type GithubCredentialsResponse = {
  credentials?: GithubCredentialItem[];
  success?: boolean;
  error?: string;
};

/** The credential namespaces the settings tab manages; GitHub and GitLab tokens live apart. */
type GitCredentialType = 'github_token' | 'gitlab_token';

type UseCredentialsSettingsArgs = {
  confirmDeleteApiKeyText: string;
  confirmDeleteGithubCredentialText: string;
  confirmDeleteGitlabCredentialText: string;
};

const getApiError = (payload: { error?: string } | undefined, fallback: string) => (
  payload?.error || fallback
);

export function useCredentialsSettings({
  confirmDeleteApiKeyText,
  confirmDeleteGithubCredentialText,
  confirmDeleteGitlabCredentialText,
}: UseCredentialsSettingsArgs) {
  const [apiKeys, setApiKeys] = useState<ApiKeyItem[]>([]);
  const [githubCredentials, setGithubCredentials] = useState<GithubCredentialItem[]>([]);
  const [gitlabCredentials, setGitlabCredentials] = useState<GithubCredentialItem[]>([]);
  const [loading, setLoading] = useState(true);

  const [showNewKeyForm, setShowNewKeyForm] = useState(false);
  const [newKeyName, setNewKeyName] = useState('');

  const [showNewGithubForm, setShowNewGithubForm] = useState(false);
  const [newGithubName, setNewGithubName] = useState('');
  const [newGithubToken, setNewGithubToken] = useState('');
  const [newGithubDescription, setNewGithubDescription] = useState('');

  const [showNewGitlabForm, setShowNewGitlabForm] = useState(false);
  const [newGitlabName, setNewGitlabName] = useState('');
  const [newGitlabToken, setNewGitlabToken] = useState('');
  const [newGitlabDescription, setNewGitlabDescription] = useState('');

  const [showToken, setShowToken] = useState<Record<string, boolean>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [newlyCreatedKey, setNewlyCreatedKey] = useState<CreatedApiKey | null>(null);

  const fetchData = useCallback(async () => {
    try {
      setLoading(true);

      const [apiKeysResponse, githubResponse, gitlabResponse] = await Promise.all([
        api.settings.apiKeys(),
        api.settings.credentials('github_token'),
        api.settings.credentials('gitlab_token'),
      ]);

      const [apiKeysPayload, githubPayload, gitlabPayload] = await Promise.all([
        apiKeysResponse.json() as Promise<ApiKeysResponse>,
        githubResponse.json() as Promise<GithubCredentialsResponse>,
        gitlabResponse.json() as Promise<GithubCredentialsResponse>,
      ]);

      setApiKeys(apiKeysPayload.apiKeys || []);
      setGithubCredentials(githubPayload.credentials || []);
      setGitlabCredentials(gitlabPayload.credentials || []);
    } catch (error) {
      console.error('Error fetching settings:', error);
    } finally {
      setLoading(false);
    }
  }, []);

  /**
   * Shared create/delete/toggle flow for stored git credentials: run the
   * request, log any API error and refresh the lists. Delete additionally
   * asks for confirmation with a per-platform text.
   */
  const mutateCredential = useCallback(async ({
    request,
    confirmText,
    errorContext,
    fallbackError,
    requireSuccess = false,
  }: {
    request: () => Promise<Response>;
    confirmText?: string;
    errorContext: string;
    fallbackError: string;
    requireSuccess?: boolean;
  }): Promise<boolean> => {
    if (confirmText && !window.confirm(confirmText)) {
      return false;
    }

    try {
      const response = await request();
      const payload = await response.json() as GithubCredentialsResponse;

      const failed = requireSuccess ? (!response.ok || !payload.success) : !response.ok;
      if (failed) {
        console.error(`${errorContext}:`, getApiError(payload, fallbackError));
        return false;
      }

      await fetchData();
      return true;
    } catch (error) {
      console.error(`${errorContext}:`, error);
      return false;
    }
  }, [fetchData]);

  const createApiKey = useCallback(async () => {
    if (!newKeyName.trim()) {
      return;
    }

    try {
      const response = await api.settings.createApiKey(newKeyName.trim());

      const payload = await response.json() as ApiKeysResponse;
      if (!response.ok || !payload.success) {
        console.error('Error creating API key:', getApiError(payload, 'Failed to create API key'));
        return;
      }

      if (payload.apiKey) {
        setNewlyCreatedKey(payload.apiKey);
      }
      setNewKeyName('');
      setShowNewKeyForm(false);
      await fetchData();
    } catch (error) {
      console.error('Error creating API key:', error);
    }
  }, [fetchData, newKeyName]);

  const deleteApiKey = useCallback(async (keyId: string) => {
    if (!window.confirm(confirmDeleteApiKeyText)) {
      return;
    }

    try {
      const response = await api.settings.deleteApiKey(keyId);

      if (!response.ok) {
        const payload = await response.json() as ApiKeysResponse;
        console.error('Error deleting API key:', getApiError(payload, 'Failed to delete API key'));
        return;
      }

      await fetchData();
    } catch (error) {
      console.error('Error deleting API key:', error);
    }
  }, [confirmDeleteApiKeyText, fetchData]);

  const toggleApiKey = useCallback(async (keyId: string, isActive: boolean) => {
    try {
      const response = await api.settings.toggleApiKey(keyId, !isActive);

      if (!response.ok) {
        const payload = await response.json() as ApiKeysResponse;
        console.error('Error toggling API key:', getApiError(payload, 'Failed to toggle API key'));
        return;
      }

      await fetchData();
    } catch (error) {
      console.error('Error toggling API key:', error);
    }
  }, [fetchData]);

  const createGitCredential = useCallback(async (credentialType: GitCredentialType, form: {
    name: string;
    token: string;
    description: string;
  }): Promise<boolean> => {
    if (!form.name.trim() || !form.token.trim()) {
      return false;
    }

    return mutateCredential({
      request: () => api.settings.createCredential({
        credentialName: form.name.trim(),
        credentialType,
        credentialValue: form.token,
        description: form.description.trim(),
      }),
      errorContext: `Error creating ${credentialType} credential`,
      fallbackError: 'Failed to create credential',
      requireSuccess: true,
    });
  }, [mutateCredential]);

  const createGithubCredential = useCallback(async () => {
    const created = await createGitCredential('github_token', {
      name: newGithubName,
      token: newGithubToken,
      description: newGithubDescription,
    });
    if (!created) {
      return;
    }

    setNewGithubName('');
    setNewGithubToken('');
    setNewGithubDescription('');
    setShowNewGithubForm(false);
    setShowToken((prev) => ({ ...prev, new: false }));
  }, [createGitCredential, newGithubDescription, newGithubName, newGithubToken]);

  const createGitlabCredential = useCallback(async () => {
    const created = await createGitCredential('gitlab_token', {
      name: newGitlabName,
      token: newGitlabToken,
      description: newGitlabDescription,
    });
    if (!created) {
      return;
    }

    setNewGitlabName('');
    setNewGitlabToken('');
    setNewGitlabDescription('');
    setShowNewGitlabForm(false);
    setShowToken((prev) => ({ ...prev, newGitlab: false }));
  }, [createGitCredential, newGitlabDescription, newGitlabName, newGitlabToken]);

  const deleteCredential = useCallback((credentialId: string, confirmText: string) =>
    mutateCredential({
      request: () => api.settings.deleteCredential(credentialId),
      confirmText,
      errorContext: 'Error deleting credential',
      fallbackError: 'Failed to delete credential',
    }), [mutateCredential]);

  const deleteGithubCredential = useCallback(
    (credentialId: string) => deleteCredential(credentialId, confirmDeleteGithubCredentialText),
    [confirmDeleteGithubCredentialText, deleteCredential],
  );

  const deleteGitlabCredential = useCallback(
    (credentialId: string) => deleteCredential(credentialId, confirmDeleteGitlabCredentialText),
    [confirmDeleteGitlabCredentialText, deleteCredential],
  );

  const toggleCredential = useCallback((credentialId: string, isActive: boolean) =>
    mutateCredential({
      request: () => api.settings.toggleCredential(credentialId, !isActive),
      errorContext: 'Error toggling credential',
      fallbackError: 'Failed to toggle credential',
    }), [mutateCredential]);

  const toggleGithubCredential = toggleCredential;
  const toggleGitlabCredential = toggleCredential;

  const copyToClipboard = useCallback(async (text: string, id: string) => {
    try {
      await copyTextToClipboard(text);
      setCopiedKey(id);
      window.setTimeout(() => setCopiedKey(null), 2000);
    } catch (error) {
      console.error('Failed to copy to clipboard:', error);
    }
  }, []);

  const dismissNewlyCreatedKey = useCallback(() => {
    setNewlyCreatedKey(null);
  }, []);

  const cancelNewApiKeyForm = useCallback(() => {
    setShowNewKeyForm(false);
    setNewKeyName('');
  }, []);

  const cancelNewGithubForm = useCallback(() => {
    setShowNewGithubForm(false);
    setNewGithubName('');
    setNewGithubToken('');
    setNewGithubDescription('');
    setShowToken((prev) => ({ ...prev, new: false }));
  }, []);

  const cancelNewGitlabForm = useCallback(() => {
    setShowNewGitlabForm(false);
    setNewGitlabName('');
    setNewGitlabToken('');
    setNewGitlabDescription('');
    setShowToken((prev) => ({ ...prev, newGitlab: false }));
  }, []);

  const toggleNewGithubTokenVisibility = useCallback(() => {
    setShowToken((prev) => ({ ...prev, new: !prev.new }));
  }, []);

  const toggleNewGitlabTokenVisibility = useCallback(() => {
    setShowToken((prev) => ({ ...prev, newGitlab: !prev.newGitlab }));
  }, []);

  useEffect(() => {
    void fetchData();
  }, [fetchData]);

  return {
    apiKeys,
    githubCredentials,
    gitlabCredentials,
    loading,
    showNewKeyForm,
    setShowNewKeyForm,
    newKeyName,
    setNewKeyName,
    showNewGithubForm,
    setShowNewGithubForm,
    newGithubName,
    setNewGithubName,
    newGithubToken,
    setNewGithubToken,
    newGithubDescription,
    setNewGithubDescription,
    showNewGitlabForm,
    setShowNewGitlabForm,
    newGitlabName,
    setNewGitlabName,
    newGitlabToken,
    setNewGitlabToken,
    newGitlabDescription,
    setNewGitlabDescription,
    showToken,
    copiedKey,
    newlyCreatedKey,
    createApiKey,
    deleteApiKey,
    toggleApiKey,
    createGithubCredential,
    deleteGithubCredential,
    toggleGithubCredential,
    createGitlabCredential,
    deleteGitlabCredential,
    toggleGitlabCredential,
    copyToClipboard,
    dismissNewlyCreatedKey,
    cancelNewApiKeyForm,
    cancelNewGithubForm,
    cancelNewGitlabForm,
    toggleNewGithubTokenVisibility,
    toggleNewGitlabTokenVisibility,
  };
}
