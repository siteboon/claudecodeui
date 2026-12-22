import { useCallback, useRef, useState } from 'react';

import { api } from '@/shared/api';
import type {
  LLMProvider,
  ProviderAuthStatus,
  ProviderAuthStatusMap,
  ProviderAuthSubscriptionOverride,
} from '@/shared/types';

const CLI_PROVIDERS: LLMProvider[] = ['claude', 'cursor', 'codex', 'opencode', 'antigravity'];

const createInitialProviderAuthStatusMap = (loading = true): ProviderAuthStatusMap => ({
  claude: { authenticated: false, email: null, method: null, error: null, loading },
  cursor: { authenticated: false, email: null, method: null, error: null, loading },
  codex: { authenticated: false, email: null, method: null, error: null, loading },
  opencode: { authenticated: false, email: null, method: null, error: null, loading },
  antigravity: { authenticated: false, email: null, method: null, error: null, loading },
});

type ProviderAuthStatusPayload = {
  authenticated?: boolean;
  email?: string | null;
  method?: string | null;
  error?: string | null;
  subscriptionOverride?: ProviderAuthSubscriptionOverride | null;
  installedVersion?: string | null;
};

type ProviderAuthStatusApiResponse = {
  success: boolean;
  data: ProviderAuthStatusPayload;
};

const FALLBACK_STATUS_ERROR = 'Failed to check authentication status';
const FALLBACK_UNKNOWN_ERROR = 'Unknown error';

const toErrorMessage = (error: unknown): string => (
  error instanceof Error ? error.message : FALLBACK_UNKNOWN_ERROR
);

const toProviderAuthStatus = (
  payload: ProviderAuthStatusPayload,
  fallbackError: string | null = null,
): ProviderAuthStatus => ({
  authenticated: Boolean(payload.authenticated),
  email: payload.email ?? null,
  method: payload.method ?? null,
  error: payload.error ?? fallbackError,
  loading: false,
  // Only the Claude provider ever sends this, and only while a key is bypassing
  // a valid subscription login; keep the key absent otherwise so the shape
  // matches the initial/error statuses above.
  ...(payload.subscriptionOverride ? { subscriptionOverride: payload.subscriptionOverride } : {}),
  // Servers older than this field leave it out; keep it absent rather than
  // claiming the version is unknown.
  ...(payload.installedVersion !== undefined ? { installedVersion: payload.installedVersion } : {}),
});

type UseProviderAuthStatusOptions = {
  initialLoading?: boolean;
};

export function useProviderAuthStatus(
  { initialLoading = true }: UseProviderAuthStatusOptions = {},
) {
  const [providerAuthStatus, setProviderAuthStatus] = useState<ProviderAuthStatusMap>(() => (
    createInitialProviderAuthStatusMap(initialLoading)
  ));

  // Latest request per provider: a check that overlaps a newer one (e.g. the
  // forced refresh after a login) must not overwrite the newer status.
  const requestGenerationRef = useRef<Partial<Record<LLMProvider, number>>>({});

  const setProviderLoading = useCallback((provider: LLMProvider) => {
    setProviderAuthStatus((previous) => ({
      ...previous,
      [provider]: {
        ...previous[provider],
        loading: true,
        error: null,
      },
    }));
  }, []);

  const setProviderStatus = useCallback((provider: LLMProvider, status: ProviderAuthStatus) => {
    setProviderAuthStatus((previous) => ({
      ...previous,
      [provider]: status,
    }));
  }, []);

  const checkProviderAuthStatus = useCallback(async (
    provider: LLMProvider,
    options?: { force?: boolean },
  ): Promise<ProviderAuthStatus> => {
    const generation = (requestGenerationRef.current[provider] ?? 0) + 1;
    requestGenerationRef.current[provider] = generation;
    const commitStatus = (status: ProviderAuthStatus) => {
      if (requestGenerationRef.current[provider] === generation) {
        setProviderStatus(provider, status);
      }
      return status;
    };
    setProviderLoading(provider);

    try {
      const response = await api.providers.authStatus(provider, options);

      if (!response.ok) {
        const status: ProviderAuthStatus = {
          authenticated: false,
          email: null,
          method: null,
          loading: false,
          error: FALLBACK_STATUS_ERROR,
        };
        return commitStatus(status);
      }

      const payload = (await response.json()) as ProviderAuthStatusApiResponse;
      return commitStatus(toProviderAuthStatus(payload.data));
    } catch (caughtError) {
      console.error(`Error checking ${provider} auth status:`, caughtError);
      const status: ProviderAuthStatus = {
        authenticated: false,
        email: null,
        method: null,
        loading: false,
        error: toErrorMessage(caughtError),
      };
      return commitStatus(status);
    }
  }, [setProviderLoading, setProviderStatus]);

  const refreshProviderAuthStatuses = useCallback(async (
    providers: LLMProvider[] = CLI_PROVIDERS,
    options?: { force?: boolean },
  ) => {
    await Promise.all(providers.map((provider) => checkProviderAuthStatus(provider, options)));
  }, [checkProviderAuthStatus]);

  return {
    providerAuthStatus,
    checkProviderAuthStatus,
    refreshProviderAuthStatuses,
  };
}
