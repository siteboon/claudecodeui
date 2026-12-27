import { useCallback, useRef, useState } from 'react';

import { api } from '@/shared/api';
import type {
  LLMProvider,
  ProviderAuthStatus,
  ProviderAuthStatusMap,
  ProviderAuthSubscriptionOverride,
} from '@/shared/types';

const CLI_PROVIDERS: LLMProvider[] = ['claude', 'cursor', 'codex', 'opencode'];

const createInitialProviderAuthStatusMap = (loading = true): ProviderAuthStatusMap => ({
  claude: { authenticated: false, email: null, method: null, error: null, loading },
  cursor: { authenticated: false, email: null, method: null, error: null, loading },
  codex: { authenticated: false, email: null, method: null, error: null, loading },
  opencode: { authenticated: false, email: null, method: null, error: null, loading },
});

type ProviderAuthStatusPayload = {
  authenticated?: boolean;
  configurationStatus?: ProviderAuthStatus['configurationStatus'];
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
  ...(payload.configurationStatus ? { configurationStatus: payload.configurationStatus } : {}),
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

async function readProviderAuthStatus(provider: LLMProvider): Promise<ProviderAuthStatus> {
  let error = FALLBACK_STATUS_ERROR;
  try {
    const response = await api.providers.authStatus(provider);
    if (response.ok) {
      const payload = (await response.json()) as ProviderAuthStatusApiResponse;
      return toProviderAuthStatus(payload.data);
    }
  } catch (caughtError) {
    console.error(`Error checking ${provider} auth status:`, caughtError);
    error = toErrorMessage(caughtError);
  }
  return {
    authenticated: false,
    ...(provider === 'codex' ? { configurationStatus: 'unknown' } : {}),
    email: null,
    method: null,
    loading: false,
    error,
  };
}

/** Used by onboarding and settings to read each provider's CLI and account status. */
export function useProviderAuthStatus(
  { initialLoading = true }: UseProviderAuthStatusOptions = {},
) {
  const [providerAuthStatus, setProviderAuthStatus] = useState<ProviderAuthStatusMap>(() => (
    createInitialProviderAuthStatusMap(initialLoading)
  ));
  // A login refresh can start while a Retry is pending. All callers should observe the newest check for their provider.
  const latestChecks = useRef<Partial<Record<LLMProvider, Promise<ProviderAuthStatus>>>>({});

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

  const checkProviderAuthStatus = useCallback((provider: LLMProvider): Promise<ProviderAuthStatus> => {
    setProviderLoading(provider);
    const check: Promise<ProviderAuthStatus> = readProviderAuthStatus(provider).then((status) => {
      const latest = latestChecks.current[provider];
      if (latest && latest !== check) return latest;
      setProviderStatus(provider, status);
      return status;
    });
    latestChecks.current[provider] = check;
    return check;
  }, [setProviderLoading, setProviderStatus]);

  const refreshProviderAuthStatuses = useCallback(async (providers: LLMProvider[] = CLI_PROVIDERS) => {
    await Promise.all(providers.map((provider) => checkProviderAuthStatus(provider)));
  }, [checkProviderAuthStatus]);

  return {
    providerAuthStatus,
    checkProviderAuthStatus,
    refreshProviderAuthStatuses,
  };
}
