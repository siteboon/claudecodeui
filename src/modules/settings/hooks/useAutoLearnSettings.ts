import { useCallback, useEffect, useState } from 'react';

import { api } from '@/shared/api';
import type {
  AutoLearnLearner,
  AutoLearnProvider,
  AutoLearnStatus,
  ProviderModelOption,
  ProviderModelsDefinition,
} from '@/shared/types';

type AutoLearnChange = Parameters<typeof api.autoLearn.update>[0];

type ErrorResponse = { error?: { message?: string } };

type ProviderModelsResponse = { success?: boolean; data?: { models?: ProviderModelsDefinition } };

/** Reads the Auto learn state out of a response, or throws the server's own message. */
async function readStatus(response: Response): Promise<AutoLearnStatus> {
  const body = await response.json() as AutoLearnStatus & ErrorResponse;
  if (!response.ok) {
    throw new Error(body.error?.message || `Request failed (${response.status})`);
  }
  return body;
}

/** Used by the Auto learn settings tab to load the server's Auto learn state and to send each change of the toggle or the learner. */
export function useAutoLearnSettings() {
  // The server's Auto learn state. Null until the first load answers, which the tab renders as loading.
  const [status, setStatus] = useState<AutoLearnStatus | null>(null);
  // The models the learner picker offers, from the catalog of each CLI that is set up. A CLI's entry is absent until its catalog has loaded.
  const [modelOptions, setModelOptions] = useState<Partial<Record<AutoLearnProvider, ProviderModelOption[]>>>({});
  // True while a change is on its way. The tab disables its controls for that time.
  const [isSaving, setIsSaving] = useState(false);
  // Why the last load or save failed, shown until the next attempt.
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let isCurrent = true;

    const loadModels = (provider: AutoLearnProvider) => {
      api.providers.models(provider)
        .then((response) => response.json() as Promise<ProviderModelsResponse>)
        .then((body) => {
          const options = body.success ? body.data?.models?.OPTIONS : undefined;
          if (isCurrent && options) {
            setModelOptions((previous) => ({ ...previous, [provider]: options }));
          }
        })
        .catch((loadError: unknown) => {
          console.error(`Error loading ${provider} models:`, loadError);
        });
    };

    api.autoLearn.status()
      .then(readStatus)
      .then((loaded) => {
        if (!isCurrent) {
          return;
        }
        setStatus(loaded);
        // A CLI that is not set up cannot run the learner, and its catalog is not asked for.
        for (const { provider, available } of loaded.providers) {
          if (available) {
            loadModels(provider);
          }
        }
      })
      .catch((loadError: unknown) => {
        if (isCurrent) {
          setError(loadError instanceof Error ? loadError.message : String(loadError));
        }
      });

    return () => {
      isCurrent = false;
    };
  }, []);

  /** Sends one change and takes the state the server answers with. */
  const save = useCallback(async (send: () => Promise<Response>) => {
    setIsSaving(true);
    setError(null);
    try {
      setStatus(await readStatus(await send()));
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setIsSaving(false);
    }
  }, []);

  const update = (change: AutoLearnChange) => save(() => api.autoLearn.update(change));

  return {
    status,
    modelOptions,
    isSaving,
    error,
    setEnabled: (enabled: boolean) => update({ enabled }),
    setLearner: (learner: AutoLearnLearner) => update({ learner }),
    approveCodexHook: () => save(() => api.autoLearn.approveCodexHook()),
  };
}
