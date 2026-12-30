import { api } from '@/shared/api';
import type { LLMProvider } from '@/shared/types';

type NewSessionSelection = { model?: string; effort?: string; permissionMode?: string };

type ProjectSelectionBody = {
  data?: { model?: string | null; effort?: string | null; permissionMode?: string | null };
};

type ModelCatalogBody = { data?: { models?: { OPTIONS?: { value: string }[] } } };

/** The selection is optional, so a server that does not answer must not hold the new session back for long. */
const SELECTION_DEADLINE_MS = 5_000;

/** Used here and by useProjectsState so that a request that never settles cannot block creating sessions for good. */
export async function withDeadline<T>(request: Promise<T>, milliseconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`No answer within ${milliseconds} ms.`)), milliseconds);
  });
  try {
    return await Promise.race([request, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

const isListedModel = async (provider: LLMProvider, model: string): Promise<boolean> => {
  const response = await api.providers.models(provider);
  const catalog = (await response.json()) as ModelCatalogBody;
  return Boolean(catalog.data?.models?.OPTIONS?.some((option) => option.value === model));
};

const readProjectSelection = async (provider: LLMProvider, projectPath: string): Promise<NewSessionSelection> => {
  // Reading the body is inside the deadline too: headers can arrive while the body never does.
  const read = async (): Promise<ProjectSelectionBody> => {
    const response = await api.providers.projectSelection(provider, projectPath);
    return response.ok ? ((await response.json()) as ProjectSelectionBody) : {};
  };
  const { data } = await withDeadline(read(), SELECTION_DEADLINE_MS);
  const selection: NewSessionSelection = {};
  if (data?.permissionMode) selection.permissionMode = data.permissionMode;
  if (!data?.model) return selection;

  // Only a model the catalog lists is recorded, so a deleted custom model never lands on a new session.
  // The effort belongs to that model, so it goes along with it or not at all.
  // A catalog that cannot be read costs only the model: the permission mode already read still applies.
  const listed = await withDeadline(isListedModel(provider, data.model), SELECTION_DEADLINE_MS).catch((error) => {
    console.error('[Workspace] Could not check the project model against the catalog:', error);
    return false;
  });
  if (!listed) return selection;

  selection.model = data.model;
  if (data.effort) selection.effort = data.effort;
  return selection;
};

/**
 * Used by useProjectsState to start an eagerly created session with what the project's latest session ran with,
 * as the blank new-session view does. A selection that cannot be read is left out rather than blocking the session.
 */
export async function loadNewSessionSelection(provider: LLMProvider, projectPath: string): Promise<NewSessionSelection> {
  try {
    return await readProjectSelection(provider, projectPath);
  } catch (error) {
    console.error('[Workspace] Could not load the project model and permission mode:', error);
    return {};
  }
}
