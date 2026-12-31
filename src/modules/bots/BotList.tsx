import { useEffect, useState } from 'react';
import { Bot, Plus, Settings2, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { api, ApiRequestError, readApiJson } from '@/shared/api';
import { BotProfileImport } from '@/modules/bots/BotProfileImport';
import { BotModelPicker } from '@/modules/bots/BotModelPicker';
import { useBotCatalog } from '@/modules/bots/context/useBotCatalog';
import { BOT_AGENTS, DEFAULT_EFFORT_VALUE } from '@/shared/constants';
import type { BotChat, BotSummary, LLMProvider, Project } from '@/shared/types';
import { Button, Dialog, DialogContent, DialogTitle, Input, LLMProviderLogo } from '@/shared/ui';

type Profile = BotSummary & { role: string; memory: string; revision: string; projectIds: string[] };
type Draft = Profile & { template?: string };
type BotListProps = {
  selectedPath?: string;
  search?: string;
  projects?: Project[];
  onOpen: (id: string) => void;
};

const TEMPLATE_GROUPS = {
  featured: ['reviewer', 'planner', 'writer'],
  development: ['triage', 'debugger', 'tests', 'accessibility', 'performance', 'refactoring'],
  operations: ['ci', 'dependencies', 'deployment', 'incident', 'handoff'],
  product: ['discovery', 'spec', 'qa', 'feedback', 'support'],
  communication: ['docs', 'translator', 'onboarding', 'meeting', 'briefing'],
};
const FIELD = 'w-full resize-y rounded-md border border-input bg-background px-3 py-2 text-sm font-normal focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring';

async function request<T>(response: Promise<Response>): Promise<T> {
  return (await readApiJson<{ data: T }>(await response)).data;
}

/** The sidebar uses this section to manage bot profiles and navigate to their current chat. */
export function BotList({ selectedPath, search = '', projects = [], onOpen }: BotListProps) {
  const { t } = useTranslation('sidebar', { keyPrefix: 'bots' });
  const { bots, setBots, refreshBots, failed, activity } = useBotCatalog();
  // Other clients can create the first bot while this tab is open.
  useEffect(() => {
    void refreshBots();
    const timer = window.setInterval(() => {
      if (!document.hidden) void refreshBots();
    }, 30000);
    return () => window.clearInterval(timer);
  }, [refreshBots]);
  const visible = bots?.filter((bot) => bot.name.toLowerCase().includes(search.trim().toLowerCase()));
  // Project filtering stays local to the settings dialog.
  const [query, setQuery] = useState('');
  // The draft keeps edits local until the user explicitly saves them.
  const [draft, setDraft] = useState<Draft | null>(null);
  // Removal requires a separate confirmation in the settings dialog.
  const [removing, setRemoving] = useState(false);
  // Serialize actions so double clicks cannot request two new Home Chats.
  const [busy, setBusy] = useState(false);
  // Keep failures visible where the action was taken.
  const [error, setError] = useState('');

  function close() {
    setDraft(null);
    setQuery('');
    setRemoving(false);
    setError('');
  }

  async function act(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('failed'));
    } finally {
      setBusy(false);
    }
  }

  function store(row: BotSummary, open: boolean) {
    setBots((rows) => [...(rows ?? []).filter((item) => item.id !== row.id), row].sort((a, b) => a.name.localeCompare(b.name)));
    close();
    if (open && row.sessionId) onOpen(row.sessionId);
  }

  function openChat(id: string) {
    void act(async () => {
      const row = await request<BotSummary>(api.bots.chat(id, false));
      const last = sessionStorage.getItem('bot-chat:' + id);
      if (last && last !== row.sessionId) {
        const chats = await request<BotChat[]>(api.bots.chats(id));
        if (chats.some((chat) => chat.sessionId === last)) {
          store(row, false);
          onOpen(last);
          return;
        }
      }
      store(row, true);
    });
  }

  function openSettings(bot: BotSummary) {
    void act(async () => {
      try {
        setDraft(await request<Profile>(api.bots.details(bot.id)));
      } catch (cause) {
        // A missing home must not leave a permanent entry in the sidebar.
        if (!(cause instanceof ApiRequestError) || cause.status !== 409) throw cause;
        setDraft({ ...bot, role: '', memory: '', revision: '', projectIds: [] });
        setRemoving(true);
        setError(cause.message);
      }
    });
  }

  function chooseTemplate(profile: Draft, key: string) {
    const customName = profile.name && (!profile.template || profile.name !== t('templates.' + profile.template));
    setDraft({
      ...profile,
      template: key,
      name: customName ? profile.name : key ? t('templates.' + key) : '',
      role: key ? t('templates.' + key + 'Role') : '',
    });
  }

  function save(profile: Profile) {
    void act(async () => {
      const { id, provider, name, role, memory, revision, projectIds, model, effort } = profile;
      if (removing) {
        await request(api.bots.remove(id));
        setBots((rows) => (rows ?? []).filter((row) => row.id !== id));
        close();
        return;
      }
      const response = id
        ? api.bots.update(id, { name, role, memory, revision, projectIds, model, effort })
        : api.bots.create({ name, provider, role, memory, projectIds, model, effort });
      store(await request<BotSummary>(response), !id);
    });
  }

  return (
    <section className="mx-1 space-y-1 p-1" aria-label={t('title')}>
      <Button className="mb-2 h-8 w-full justify-center" disabled={busy || !bots}
        onClick={() => {
          setError('');
          setDraft({ id: '', name: '', provider: 'claude', sessionId: null, homePath: '', model: '', effort: DEFAULT_EFFORT_VALUE, role: '', memory: '', revision: '', projectIds: [] });
        }}><Plus />{t('create')}</Button>
      {failed && <p role="alert" className="px-2 text-xs text-destructive">{t('failed')}</p>}
      {visible?.length === 0 && <p className="px-3 py-6 text-center text-sm text-muted-foreground">
        {bots?.length ? t('noResults') : t('empty')}
      </p>}
      {error && !draft && <p role="alert" className="px-2 text-xs text-destructive">{error}</p>}
      {visible?.map((bot) => {
        const summary = activity.find((item) => item.botId === bot.id);
        const workers = summary?.workers ?? [];
        const reviewCount = workers.filter(({ status }) => status === 'error').length;
        return (
          <div key={bot.id}>
            <div className="flex items-center gap-1 rounded-md hover:bg-accent/50 has-[[aria-current=page]]:bg-accent">
              <button type="button" disabled={busy} onClick={() => openChat(bot.id)}
                aria-current={bot.homePath && selectedPath === bot.homePath ? 'page' : undefined}
                title={t('open', { name: bot.name })}
                className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-2 text-left text-sm">
                <LLMProviderLogo provider={bot.provider} className="size-4 shrink-0" />
                <span className="truncate">{bot.name}</span>
                {Boolean(summary?.unread || summary?.approvals) && (
                  <span aria-label={t('automation.unread')} className="size-2 shrink-0 rounded-full bg-primary" />
                )}
              </button>
              <Button variant="ghost" size="icon" className="size-8 text-muted-foreground" disabled={busy}
                aria-label={t('settings', { name: bot.name })} title={t('settings', { name: bot.name })}
                onClick={() => openSettings(bot)}><Settings2 /></Button>
            </div>
            {workers.length > 0 && (
              <details className="ml-6 text-xs">
                <summary className="cursor-pointer py-1 text-muted-foreground">
                  {t('workers')} · {workers.length}
                  {reviewCount > 0 && ` · ${t('workerReviewCount', { count: reviewCount })}`}
                </summary>
                {workers.map(({ sessionId, title, status }) => (
                  <button key={sessionId} className="block w-full truncate rounded-md px-2 py-2 text-left hover:bg-accent"
                    title={title} onClick={() => onOpen(sessionId)}>{title || t('automation.openWorker')}
                    {status && <span className="block text-xs text-muted-foreground">{t('workerStatus.' + status)}</span>}
                  </button>
                ))}
              </details>
            )}
          </div>
        );
      })}
      <Dialog open={Boolean(draft)} onOpenChange={(open) => { if (!open && !busy) close(); }}>
        {draft && (
          <DialogContent aria-labelledby="bot-title" className="max-h-[90dvh] w-[calc(100%-2rem)] overflow-y-auto p-5">
            <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); save(draft); }}>
              <DialogTitle id="bot-title" className="not-sr-only flex items-center gap-2 text-lg font-semibold">
                <Bot className="size-5" />{removing ? t('remove') : draft.id ? t('edit') : t('create')}
              </DialogTitle>
              {removing ? <p className="text-sm">{t('keep', { name: draft.name })}</p> : (
                <>
                  {!draft.id && <BotProfileImport onApply={(profile) =>
                    setDraft({ ...draft, ...profile, template: profile.role ? undefined : draft.template })} />}
                  {!draft.id && !draft.role && (
                    <fieldset className="min-w-0 space-y-2">
                      <legend className="text-sm font-medium">{t('templates.label')}</legend>
                      <div className="flex flex-wrap gap-1">
                        {TEMPLATE_GROUPS.featured.map((key) => (
                          <Button key={key} type="button" size="sm" variant="outline"
                            onClick={() => chooseTemplate(draft, key)}>
                            {t('templates.' + key)}
                          </Button>
                        ))}
                      </div>
                    </fieldset>
                  )}
                  {!draft.id && (!draft.role || draft.template) && (
                    <select aria-label={t('templates.all')} className={FIELD} value={draft.template ?? ''}
                      onChange={(event) => chooseTemplate(draft, event.target.value)}>
                      <option value="">{draft.template ? t('templates.scratch') : t('templates.all')}</option>
                      {Object.entries(TEMPLATE_GROUPS).map(([group, keys]) => (
                        <optgroup key={group} label={t('templates.' + group)}>
                          {keys.map((key) => <option key={key} value={key}>{t('templates.' + key)}</option>)}
                        </optgroup>
                      ))}
                    </select>
                  )}
                  <div className="grid gap-3 sm:grid-cols-[1fr_10rem]">
                    <label className="space-y-1 text-sm font-medium">
                      <span>{t('name')}</span>
                      <Input autoFocus required maxLength={64} value={draft.name}
                        onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
                    </label>
                    <label className="space-y-1 text-sm font-medium">
                      <span>{t('agent')}</span>
                      <select className={FIELD} disabled={Boolean(draft.id)} value={draft.provider}
                        onChange={(event) => setDraft({ ...draft, provider: event.target.value as LLMProvider, model: '', effort: DEFAULT_EFFORT_VALUE })}>
                        {Object.entries(BOT_AGENTS).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                      </select>
                    </label>
                  </div>
                  <div className="space-y-1">
                    <BotModelPicker key={draft.provider} provider={draft.provider} model={draft.model} effort={draft.effort}
                      onChange={(choice) => setDraft({ ...draft, ...choice })} />
                    <p className="text-xs text-muted-foreground">{t('defaultsHint')}</p>
                  </div>
                  <label className="block space-y-1 text-sm font-medium">
                    <span>{t('role')}</span>
                    <textarea className={FIELD} rows={3} maxLength={8000} placeholder={t('roleHint')} value={draft.role}
                      onChange={(event) => setDraft({ ...draft, template: undefined, role: event.target.value })} />
                  </label>
                  <label className="block space-y-1 text-sm font-medium">
                    <span>{t('memory')}</span>
                    <textarea className={FIELD} rows={4} maxLength={32000} placeholder={t('memoryHint')} value={draft.memory}
                      onChange={(event) => setDraft({ ...draft, memory: event.target.value })} />
                  </label>
                  {(projects.length > 0 || draft.projectIds.length > 0) && (
                    <fieldset className="min-w-0 space-y-2">
                      <legend className="text-sm font-medium">{t('projects')}</legend>
                      {draft.projectIds.map((id, index) => {
                        const project = projects.find((item) => item.projectId === id);
                        return (
                          <label key={id} className="flex items-center gap-2 text-sm">
                            <input type="checkbox" checked onChange={() =>
                              setDraft({ ...draft, projectIds: draft.projectIds.filter((item) => item !== id) })} />
                            <span className="truncate" title={project?.fullPath}>{project?.displayName ?? t('unavailable')}</span>
                            {index === 0 && <span className="ml-auto text-xs text-muted-foreground">{t('default')}</span>}
                          </label>
                        );
                      })}
                      <Input value={query} placeholder={t('findProject')} aria-label={t('findProject')}
                        onChange={(event) => setQuery(event.target.value)} />
                      <div className="max-h-28 space-y-1 overflow-y-auto">
                        {projects.filter((item) => !draft.projectIds.includes(item.projectId)
                          && (item.displayName + ' ' + item.fullPath).toLowerCase().includes(query.trim().toLowerCase()))
                          .map((item) => (
                            <label key={item.projectId} className="flex items-center gap-2 text-sm" title={item.fullPath}>
                              <input type="checkbox" checked={false} onChange={() =>
                                setDraft({ ...draft, projectIds: [...draft.projectIds, item.projectId] })} />
                              <span className="truncate">{item.displayName}</span>
                              <span dir="rtl" className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{item.fullPath}</span>
                            </label>
                          ))}
                      </div>
                    </fieldset>
                  )}
                  <p className="text-xs leading-relaxed text-muted-foreground">{t('hint')}</p>
                </>
              )}
              {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
              <div className="flex flex-wrap items-center justify-end gap-2">
                {draft.id && !removing && (
                  <Button type="button" variant="ghost" className="mr-auto text-destructive" disabled={busy}
                    onClick={() => setRemoving(true)}><Trash2 />{t('remove')}</Button>
                )}
                <Button type="button" variant="outline" disabled={busy} onClick={close}>{t('cancel')}</Button>
                <Button type="submit" variant={removing ? 'destructive' : 'default'} disabled={busy || (!removing && !draft.name.trim())}>
                  {removing ? t('confirm') : draft.id ? t('save') : t('start')}
                </Button>
              </div>
            </form>
          </DialogContent>
        )}
      </Dialog>
    </section>
  );
}
