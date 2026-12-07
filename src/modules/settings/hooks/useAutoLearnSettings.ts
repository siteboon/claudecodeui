import { useCallback, useEffect, useState } from 'react';

import { api } from '@/shared/api';
import type {
  AutoLearnProvider,
  AutoLearnStatus,
  ProviderModelOption,
  ProviderModelsDefinition,
} from '@/shared/types';

type AutoLearnChange = Parameters<typeof api.autoLearn.update>[0];

type ErrorResponse = { error?: { message?: string } };

type ProviderModelsResponse = { success?: boolean; data?: { models?: ProviderModelsDefinition } };

const AUTO_LEARN_PROVIDERS: AutoLearnProvider[] = ['claude', 'codex'];

/** Reads the Auto learn state out of a response, or throws the server's own message. */
async function readStatus(response: Response): Promise<AutoLearnStatus> {
  const body = await response.json() as AutoLearnStatus & ErrorResponse;
  if (!response.ok) {
    throw new Error(body.error?.message || `Request failed (${response.status})`);
  }
  return body;
}

/** Used by the Auto learn settings tab to load the server's Auto learn state and to send each change of the toggle or a learner model. */
export function useAutoLearnSettings() {
  // The server's Auto learn state. Null until the first load answers, which the tab renders as loading.
  const [status, setStatus] = useState<AutoLearnStatus | null>(null);
  // The choices of each CLI's model picker, taken from that provider's own catalog.
  const [modelOptions, setModelOptions] = useState<Partial<Record<AutoLearnProvider, ProviderModelOption[]>>>({});
  // True while a change is on its way, so the controls cannot send a second one over it.
  const [isSaving, setIsSaving] = useState(false);
  // Why the last load or save failed, shown until the next attempt.
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let isCurrent = true;

    api.autoLearn.status()
      .then(readStatus)
      .then((loaded) => {
        if (isCurrent) {
          setStatus(loaded);
        }
      })
      .catch((loadError: unknown) => {
        if (isCurrent) {
          setError(loadError instanceof Error ? loadError.message : String(loadError));
        }
      });

    for (const provider of AUTO_LEARN_PROVIDERS) {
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
    }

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
    setModel: (provider: AutoLearnProvider, model: string) => update({ models: { [provider]: model } }),
    approveCodexHook: () => save(() => api.autoLearn.approveCodexHook()),
  };
}
