import { useEffect, useMemo, useRef, useState } from 'react';

import { fetchGithubTokenCredentials } from '@/modules/project-creation-wizard/utils/workspaceApi';
import type { GitPlatformId, GithubTokenCredential } from '@/shared/types';

type UseGithubTokensParams = {
  shouldLoad: boolean;
  selectedTokenId: string;
  /** Which credential namespace the tokens come from; GitHub and GitLab tokens live apart. */
  platform: GitPlatformId;
  onAutoSelectToken: (tokenId: string) => void;
};

const CREDENTIAL_TYPES: Record<GitPlatformId, 'github_token' | 'gitlab_token'> = {
  github: 'github_token',
  gitlab: 'gitlab_token',
};

export const useGithubTokens = ({
  shouldLoad,
  selectedTokenId,
  platform,
  onAutoSelectToken,
}: UseGithubTokensParams) => {
  const [tokens, setTokens] = useState<GithubTokenCredential[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const loadedForRef = useRef<string | null>(null);

  useEffect(() => {
    if (!shouldLoad || loadedForRef.current === platform) {
      return;
    }

    let isDisposed = false;

    const loadTokens = async () => {
      setLoading(true);
      setLoadError(null);

      try {
        const activeTokens = await fetchGithubTokenCredentials(CREDENTIAL_TYPES[platform]);
        if (isDisposed) {
          return;
        }

        setTokens(activeTokens);
        loadedForRef.current = platform;

        if (activeTokens.length > 0 && !selectedTokenId) {
          onAutoSelectToken(String(activeTokens[0].id));
        }
      } catch (error) {
        if (!isDisposed) {
          setLoadError(error instanceof Error ? error.message : 'Failed to load git tokens');
        }
      } finally {
        if (!isDisposed) {
          setLoading(false);
        }
      }
    };

    loadTokens();

    return () => {
      isDisposed = true;
    };
  }, [onAutoSelectToken, platform, selectedTokenId, shouldLoad]);

  const selectedTokenName = useMemo(
    () => tokens.find((token) => String(token.id) === selectedTokenId)?.credential_name || null,
    [selectedTokenId, tokens],
  );

  return {
    tokens,
    loading,
    loadError,
    selectedTokenName,
  };
};
