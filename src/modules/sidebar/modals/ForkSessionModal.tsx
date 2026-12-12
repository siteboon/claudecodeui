import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { GitBranch, Loader2 } from 'lucide-react';

import { api, readApiErrorMessage } from '@/shared/api';
import type { LLMProvider, ProviderForkCapabilities, ProviderModelsDefinition, SessionForkPreview, SessionForkResult, SessionWithProvider } from '@/shared/types';
import { Button, Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import { PROVIDER_LABELS } from '@/modules/sidebar/utils/sidebarProjectFormatting';

type ForkSessionModalProps = {
  source: SessionWithProvider;
  onClose: () => void;
  onCreated: (result: SessionForkResult) => void;
};

async function readResult<T>(response: Response): Promise<T> {
  const body = await response.json();
  if (!response.ok || !body.success) throw new Error(readApiErrorMessage(body) || `HTTP ${response.status}`);
  return body.data as T;
}

const controlClass = 'w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-50';

/** SidebarModals uses this to configure a fork without changing the source chat's agent. */
export default function ForkSessionModal({ source, onClose, onCreated }: ForkSessionModalProps) {
  const { t } = useTranslation(['sidebar', 'common']);
  // The proposed branch title is editable independently of the source title.
  const [title, setTitle] = useState(`${source.summary || 'Session'} (fork)`.slice(0, 200));
  // The target owns its model and permission choices; changing agents resets both.
  const [selection, setSelection] = useState({ provider: source.__provider, model: '', permissionMode: '' });
  // Keeps each asynchronous reply tied to the exact provider/model/permission request.
  const [options, setOptions] = useState<{
    key: string; provider: LLMProvider; agents: ProviderForkCapabilities[];
    models?: ProviderModelsDefinition; preview?: SessionForkPreview; error?: string;
  } | null>(null);
  // Edited text must keep the fingerprint of the history it was reviewed from.
  const [contextDraft, setContextDraft] = useState<{ text: string; historyDigest: string | null }>({ text: '', historyDigest: null });
  // Saving disables dismissal and duplicate submission while creation is in flight.
  const [saving, setSaving] = useState(false);
  // A create failure keeps the choices and draft available for retry.
  const [actionError, setError] = useState<string | null>(null);
  // Explicitly reloads the source after it changes or a request fails.
  const [refreshRevision, setRefreshRevision] = useState(0);
  const contextEdited = useRef(false);
  const submitting = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const requestKey = JSON.stringify({ sourceId: source.id, ...selection, refreshRevision });

  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      void Promise.all([
        api.providers.capabilities().then((response) => readResult<{ providers: ProviderForkCapabilities[] }>(response)),
        api.providers.models(selection.provider).then((response) => readResult<{ models: ProviderModelsDefinition }>(response)),
        api.previewSessionFork(source.id, {
          targetProvider: selection.provider,
          ...(selection.model ? { model: selection.model } : {}),
          ...(selection.permissionMode ? { permissionMode: selection.permissionMode } : {}),
        }).then((response) => readResult<SessionForkPreview>(response)),
      ]).then(([capabilities, catalog, reviewed]) => {
        if (cancelled) return;
        setOptions({ key: requestKey, provider: selection.provider, agents: capabilities.providers, models: catalog.models, preview: reviewed });
        if (!contextEdited.current) setContextDraft({ text: reviewed.contextText, historyDigest: reviewed.historyDigest });
        setError(null);
      }).catch((failure) => {
        if (cancelled) return;
        setOptions((previous) => ({ key: requestKey, provider: selection.provider,
          agents: previous?.agents ?? [], error: failure instanceof Error ? failure.message : 'Could not load fork options.' }));
      });
    }, 100);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [selection, source.id, requestKey]);

  const agents = options?.agents ?? [];
  const current = options?.key === requestKey ? options : null;
  const preview = current?.preview ?? null;
  const loading = !current;
  const contextText = contextDraft.text;
  const historyChanged = preview?.mode === 'context' && contextDraft.historyDigest !== preview.historyDigest;
  const error = actionError ?? current?.error ?? (historyChanged
    ? t('forkDialog.sourceChanged', 'The source conversation changed. Reload the preview before creating a fork.') : null);
  const selectedModel = selection.model || preview?.model || '';
  const selectedPermission = selection.permissionMode || preview?.permissionMode || '';
  const target = agents.find((agent) => agent.provider === selection.provider);
  const models = options?.provider === selection.provider ? [...(options.models?.OPTIONS ?? [])] : [];
  if (selectedModel && !models.some((model) => model.value === selectedModel)) {
    models.unshift({ value: selectedModel, label: selectedModel });
  }
  const ready = Boolean(preview) && !loading && !historyChanged
    && (preview?.mode !== 'context' || (contextText.trim().length > 0 && contextText.length <= 40_000));

  const createFork = async () => {
    if (!ready || !preview || submitting.current) return;
    submitting.current = true;
    setSaving(true);
    setError(null);
    try {
      const result = await readResult<SessionForkResult>(await api.forkSession(source.id, {
        title: title.trim(), targetProvider: selection.provider, model: selectedModel,
        permissionMode: selectedPermission,
        ...(preview.mode === 'context' ? { contextText, expectedHistoryDigest: contextDraft.historyDigest! } : {}),
      }));
      if (mounted.current) onCreated(result);
    } catch (failure) {
      if (mounted.current) setError(failure instanceof Error ? failure.message : 'Could not create fork.');
    } finally {
      submitting.current = false;
      if (mounted.current) setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !submitting.current) onClose(); }}>
      <DialogContent className="flex max-h-[90dvh] w-[calc(100vw-24px)] max-w-2xl flex-col overflow-hidden p-0" aria-labelledby="fork-session-title">
        <div className="shrink-0 border-b border-border px-5 py-4">
          <DialogTitle id="fork-session-title" className="not-sr-only flex items-center gap-2 text-lg font-semibold"><GitBranch className="h-4 w-4" />{t('forkDialog.title', 'Fork Session')}</DialogTitle>
          <p className="mt-2 text-sm text-muted-foreground">{t('forkDialog.description', 'Keep the original conversation and open a branch in the same project. The new agent runs only when you send a message.')}</p>
        </div>
        <form className="min-h-0 space-y-4 overflow-y-auto p-5" id="fork-session-form" onSubmit={(event) => { event.preventDefault(); void createFork(); }}>
          <label className="block space-y-1 text-sm"><span>{t('forkDialog.name', 'Session name')}</span>
            <input className={controlClass} value={title} maxLength={200} disabled={saving} onChange={(event) => setTitle(event.target.value)} />
          </label>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <label className="block space-y-1 text-sm"><span>{t('forkDialog.agent', 'Agent')}</span>
              <select className={controlClass} value={selection.provider} disabled={saving} onChange={(event) => setSelection({ provider: event.target.value as LLMProvider, model: '', permissionMode: '' })}>
                {(agents.length ? agents : [{ provider: source.__provider }]).map((agent) => <option key={agent.provider} value={agent.provider}>{PROVIDER_LABELS[agent.provider] || agent.provider}</option>)}
              </select>
            </label>
            <label className="block space-y-1 text-sm"><span>{t('forkDialog.model', 'Model')}</span>
              <select className={controlClass} value={selectedModel} disabled={Boolean(loading) || saving} onChange={(event) => setSelection((current) => ({ ...current, model: event.target.value }))}>
                {models.map((model) => <option key={model.value} value={model.value}>{model.label}</option>)}
              </select>
            </label>
          </div>
          <label className="block space-y-1 text-sm"><span>{t('forkDialog.permissions', 'Permissions')}</span>
            <select className={controlClass} value={selectedPermission} disabled={Boolean(loading) || saving} onChange={(event) => setSelection((current) => ({ ...current, permissionMode: event.target.value }))}>
              {(target?.permissionModes ?? []).map((mode) => <option key={mode} value={mode}>{t(`forkDialog.modes.${mode}`, { defaultValue: mode })}</option>)}
            </select>
          </label>
          {!loading && preview?.mode === 'native' && <p className="rounded-md bg-muted p-3 text-sm">{t('forkDialog.native', 'This agent supports a native copy of the conversation history.')}</p>}
          {!loading && preview?.mode === 'context' && <div className="space-y-2">
            <p className="text-sm text-muted-foreground">{t('forkDialog.contextNotice', 'A text context draft will be saved for the new agent. You can review and edit it before sending; private reasoning and attachments are excluded.')}</p>
            {preview.truncated && <p role="status" className="text-sm text-amber-700 dark:text-amber-400">{t('forkDialog.truncated', 'Some history was shortened to fit the context budget. The original session remains available.')}</p>}
            <label className="block space-y-1 text-sm"><span>{t('forkDialog.context', 'Context preview')}</span>
              <textarea className={`${controlClass} min-h-40 font-mono text-xs`} value={contextText} maxLength={40_000} disabled={saving} onChange={(event) => { contextEdited.current = true; setContextDraft((draft) => ({ ...draft, text: event.target.value })); }} />
            </label>
          </div>}
          {loading && !error && <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />{t('forkDialog.loading', 'Loading fork options…')}</p>}
          {error && <div className="space-y-2"><p role="alert" className="text-sm text-destructive">{error}</p>
            <Button type="button" variant="outline" disabled={saving} onClick={() => { contextEdited.current = false; setRefreshRevision((value) => value + 1); }}>{t('forkDialog.refresh', 'Reload preview')}</Button>
          </div>}
        </form>
        <div className="flex shrink-0 justify-end gap-2 border-t border-border p-4">
          <Button variant="outline" disabled={saving} onClick={onClose}>{t('common:buttons.cancel', 'Cancel')}</Button>
          <Button type="submit" form="fork-session-form" disabled={!ready || saving}>{saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}{t('forkDialog.create', 'Create fork')}</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
