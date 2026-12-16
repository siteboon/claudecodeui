import { useEffect, useState } from 'react';
import { Bot, ChevronDown, ChevronRight, MessageSquarePlus, Plus, Settings2, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { api, ApiRequestError, readApiJson } from '@/shared/api';
import type { LLMProvider } from '@/shared/types';
import { Button, Dialog, DialogContent, DialogTitle, Input, LLMProviderLogo } from '@/shared/ui';

type BotRow = { id: string; name: string; provider: LLMProvider; sessionId: string | null };
type Profile = BotRow & { role: string; memory: string; revision: string };

const AGENTS: Record<LLMProvider, string> = {
  claude: 'Claude Code', codex: 'Codex', cursor: 'Cursor', opencode: 'OpenCode',
};
const FIELD = 'w-full resize-y rounded-md border border-input bg-background px-3 py-2 text-sm font-normal focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring';

async function request<T>(response: Promise<Response>): Promise<T> {
  return (await readApiJson<{ data: T }>(await response)).data;
}

/** The sidebar uses this section to manage bot profiles and navigate to their current chat. */
export function BotList({ selectedId, onOpen }: { selectedId?: string; onOpen: (id: string) => void }) {
  const { t } = useTranslation('sidebar', { keyPrefix: 'bots' });
  // Keep profile contents out of the sidebar until the user opens settings.
  const [bots, setBots] = useState<BotRow[] | null>(null);
  // A collapsed section still offers the create action.
  const [expanded, setExpanded] = useState(true);
  // The draft keeps edits local until the user explicitly saves them.
  const [draft, setDraft] = useState<Profile | null>(null);
  // Removal requires a separate confirmation in the settings dialog.
  const [removing, setRemoving] = useState(false);
  // Serialize actions so double clicks cannot request two new Home Chats.
  const [busy, setBusy] = useState(false);
  // Keep failures visible where the action was taken.
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    void request<BotRow[]>(api.bots.list()).then((rows) => {
      if (active) setBots(rows);
    }).catch(() => {
      if (active) {
        setBots([]);
        setError(t('failed'));
      }
    });
    return () => { active = false; };
  }, [t]);

  function close() {
    setDraft(null);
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

  function store(row: BotRow, open: boolean) {
    setBots((rows) => [...(rows ?? []).filter((item) => item.id !== row.id), row].sort((a, b) => a.name.localeCompare(b.name)));
    setExpanded(true);
    close();
    if (open && row.sessionId) onOpen(row.sessionId);
  }

  function openChat(id: string, fresh = false) {
    void act(async () => store(await request<BotRow>(api.bots.chat(id, fresh)), true));
  }

  function openSettings(bot: BotRow) {
    void act(async () => {
      try {
        setDraft(await request<Profile>(api.bots.details(bot.id)));
      } catch (cause) {
        // A missing home must not leave a permanent entry in the sidebar.
        if (!(cause instanceof ApiRequestError) || cause.status !== 409) throw cause;
        setDraft({ ...bot, role: '', memory: '', revision: '' });
        setRemoving(true);
        setError(cause.message);
      }
    });
  }

  function save(profile: Profile) {
    void act(async () => {
      const { id, provider, name, role, memory, revision } = profile;
      if (removing) {
        await request(api.bots.remove(id));
        setBots((rows) => (rows ?? []).filter((row) => row.id !== id));
        close();
        return;
      }
      const response = id
        ? api.bots.update(id, { name, role, memory, revision })
        : api.bots.create({ name, provider, role, memory });
      store(await request<BotRow>(response), !id);
    });
  }

  return (
    <section className="mx-1 mb-2 border-b border-border/60 pb-2" aria-label={t('title')}>
      <div className="flex items-center">
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
          className="flex flex-1 items-center gap-2 rounded-md px-2 py-2 text-xs font-medium text-muted-foreground hover:text-foreground">
          <Bot className="size-4" />{t('title')}
          {expanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
        </button>
        <Button variant="ghost" size="icon" className="size-8" disabled={busy || !bots} aria-label={t('create')} title={t('create')}
          onClick={() => {
            setError('');
            setDraft({ id: '', name: '', provider: 'claude', sessionId: null, role: '', memory: '', revision: '' });
          }}><Plus /></Button>
      </div>
      {error && !draft && <p role="alert" className="px-2 text-xs text-destructive">{error}</p>}
      {expanded && bots?.map((bot) => (
        <div key={bot.id} className="flex items-center gap-1 rounded-md hover:bg-accent/50 has-[[aria-current=page]]:bg-accent">
          <button type="button" disabled={busy} onClick={() => openChat(bot.id)}
            aria-current={bot.sessionId && selectedId === bot.sessionId ? 'page' : undefined}
            title={t('open', { name: bot.name })}
            className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-2 text-left text-sm">
            <LLMProviderLogo provider={bot.provider} className="size-4 shrink-0" />
            <span className="truncate">{bot.name}</span>
          </button>
          <Button variant="ghost" size="icon" className="size-8 text-muted-foreground" disabled={busy}
            aria-label={t('fresh', { name: bot.name })} title={t('fresh', { name: bot.name })}
            onClick={() => openChat(bot.id, true)}><MessageSquarePlus /></Button>
          <Button variant="ghost" size="icon" className="size-8 text-muted-foreground" disabled={busy}
            aria-label={t('settings', { name: bot.name })} title={t('settings', { name: bot.name })}
            onClick={() => openSettings(bot)}><Settings2 /></Button>
        </div>
      ))}
      <Dialog open={Boolean(draft)} onOpenChange={(open) => { if (!open && !busy) close(); }}>
        {draft && (
          <DialogContent aria-labelledby="bot-title" className="max-h-[90dvh] w-[calc(100%-2rem)] overflow-y-auto p-5">
            <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); save(draft); }}>
              <DialogTitle id="bot-title" className="not-sr-only flex items-center gap-2 text-lg font-semibold">
                <Bot className="size-5" />{removing ? t('remove') : draft.id ? t('edit') : t('create')}
              </DialogTitle>
              {removing ? <p className="text-sm">{t('keep', { name: draft.name })}</p> : (
                <>
                  <div className="grid gap-3 sm:grid-cols-[1fr_10rem]">
                    <label className="space-y-1 text-sm font-medium">
                      <span>{t('name')}</span>
                      <Input autoFocus required maxLength={64} value={draft.name}
                        onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
                    </label>
                    <label className="space-y-1 text-sm font-medium">
                      <span>{t('agent')}</span>
                      <select className={FIELD} disabled={Boolean(draft.id)} value={draft.provider}
                        onChange={(event) => setDraft({ ...draft, provider: event.target.value as LLMProvider })}>
                        {Object.entries(AGENTS).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                      </select>
                    </label>
                  </div>
                  <label className="block space-y-1 text-sm font-medium">
                    <span>{t('role')}</span>
                    <textarea className={FIELD} rows={3} maxLength={8000} placeholder={t('roleHint')} value={draft.role}
                      onChange={(event) => setDraft({ ...draft, role: event.target.value })} />
                  </label>
                  <label className="block space-y-1 text-sm font-medium">
                    <span>{t('memory')}</span>
                    <textarea className={FIELD} rows={4} maxLength={32000} placeholder={t('memoryHint')} value={draft.memory}
                      onChange={(event) => setDraft({ ...draft, memory: event.target.value })} />
                  </label>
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
