import { api } from '@/shared/api';
import type { LLMProvider } from '@/shared/types';

type NewSessionSelection = { model?: string; effort?: string; permissionMode?: string };

type ProjectSelectionBody = {
  data?: { model?: string | null; effort?: string | null; permissionMode?: string | null };
};

type ModelCatalogBody = { data?: { models?: { OPTIONS?: { value: string }[] } } };

const readProjectSelection = async (provider: LLMProvider, projectPath: string): Promise<NewSessionSelection> => {
  const response = await api.providers.projectSelection(provider, projectPath);
  if (!response.ok) return {};
  const { data } = (await response.json()) as ProjectSelectionBody;
  const selection: NewSessionSelection = {};
  if (data?.permissionMode) selection.permissionMode = data.permissionMode;
  if (!data?.model) return selection;

  // Only a model the catalog lists is recorded, so a deleted custom model never lands on a new session.
  // The effort belongs to that model, so it goes along with it or not at all.
  const catalogResponse = await api.providers.models(provider);
  const catalog = (await catalogResponse.json()) as ModelCatalogBody;
  if (!catalog.data?.models?.OPTIONS?.some((option) => option.value === data.model)) return selection;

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
