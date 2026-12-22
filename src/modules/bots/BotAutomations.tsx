import { useEffect, useRef, useState } from 'react';
import { X, Zap } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useBotCatalog } from '@/modules/bots/context/useBotCatalog';
import { usePaletteOps } from '@/modules/command-palette';
import { api, readApiJson } from '@/shared/api';
import type { BotActivity, BotSummary, BotTrigger } from '@/shared/types';
import { Button, Dialog, DialogContent, DialogTitle, Input } from '@/shared/ui';

type Props = { bot: BotSummary; home: boolean; onOpen: (id: string) => void };
const initial: BotTrigger = { kind: 'interval', minutes: 60, prompt: '', proactive: false };
const weekdays = Array.from({ length: 7 }, (_, i) =>
  new Date(2024, 0, 7 + i).toLocaleDateString(undefined, { weekday: 'short' }));

function describeSchedule(value: string) {
  const { days, time, zone, hours } = JSON.parse(value) as { days: number[]; time: string; zone: string; hours?: number[] };
  const times = hours?.map((hour) => String(hour).padStart(2, '0') + ':00').join(', ') ?? time;
  return days.map((day) => weekdays[day]).join(' ') + ' · ' + times + ' ' + zone;
}

const format = (time: number) => new Date(time).toLocaleString();

/** Bot chat controls, including a compact Home Chat inbox for unsolicited messages. */
export function BotAutomations({ bot, home, onOpen }: Props) {
  const { t } = useTranslation('sidebar', { keyPrefix: 'bots.automation' });
  const { activity, refreshActivity } = useBotCatalog();
  const { insertComposerText } = usePaletteOps();
  const unread = activity.find((item) => item.botId === bot.id);
  // The same dialog manages schedules from any chat belonging to this bot.
  const [open, setOpen] = useState(false);
  // Only fetch full notices for the open bot.
  const [data, setData] = useState<BotActivity>();
  // Drafts are local until explicitly added.
  const [draft, setDraft] = useState(initial);
  // Keep server errors visible until the next attempt.
  const [error, setError] = useState('');
  // Ignore stale poll results after mutations.
  const request = useRef(0);
  // Serialize user actions.
  const [busy, setBusy] = useState(false);
  const count = unread?.unread ?? 0;
  const approvals = unread?.approvals ?? 0;
  // Keep the inbox compact on a phone while still allowing access to every open card.
  const [expanded, setExpanded] = useState(false);
  const suggestion = data?.suggestions?.[0];
  const decisions = data?.notices.filter((notice) => notice.kind === 'decision' && !notice.dismissed) ?? [];
  const notices = data?.notices.filter((notice) => notice.kind !== 'decision') ?? [];
  const latest = notices.find((notice) => !notice.dismissed);
  const supported = ['claude', 'codex'].includes(bot.provider);

  useEffect(() => {
    if (busy || (!open && !(home && count))) return;
    const load = async () => {
      const id = ++request.current;
      try {
        const { data } = await readApiJson<{ data: BotActivity }>(await api.bots.automations(bot.id));
        if (request.current === id) setData(data);
      } catch {
        if (request.current === id) setError(t('failed'));
      }
    };
    void load();
    const timer = open ? window.setInterval(load, 15000) : undefined;
    return () => { request.current++; window.clearInterval(timer); };
  }, [bot.id, open, home, unread?.latest, unread?.suggestionId, count, busy, t]);

  async function save(action: () => Promise<Response>, adding = false, draftText?: string) {
    if (busy) return;
    request.current++;
    setBusy(true);
    setError('');
    try {
      const { data } = await readApiJson<{ data: BotActivity }>(await action());
      setData(data);
      if (adding) setDraft(initial);
      refreshActivity();
      if (draftText) {
        setOpen(false);
        insertComposerText(draftText);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('failed'));
    } finally {
      setBusy(false);
    }
  }

  function choose(kind: BotTrigger['kind']) {
    if (kind === 'look') {
      setDraft({ ...initial, kind, cadence: '4h', weekdaysOnly: true, zone: Intl.DateTimeFormat().resolvedOptions().timeZone });
    } else if (kind === 'memory' || kind === 'calendar') {
      setDraft({ ...initial, kind, time: kind === 'memory' ? '03:00' : '09:00',
        days: kind === 'memory' ? [0, 1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5],
        zone: Intl.DateTimeFormat().resolvedOptions().timeZone });
    } else {
      setDraft({ ...initial, kind });
    }
  }

  function ruleStatus(rule: BotActivity['rules'][number]) {
    if (rule.kind !== 'worker' || rule.state !== 'sent') return 'state.' + rule.state;
    return rule.workerSession?.trim() && decisions.some((item) => item.workerSession === rule.workerSession)
      ? 'decision' : 'finished';
  }

  function navigate(session: string) {
    setOpen(false);
    onOpen(session);
  }

  function reply(message: string) {
    setOpen(false);
    insertComposerText('\n' + message.split('\n').map((line) => '> ' + line).join('\n') + '\n\n');
  }

  return (
    <>
      <Button variant="ghost" size="icon" className="relative ml-auto size-8 shrink-0"
        title={t('title')} aria-label={t('title')} onClick={() => setOpen(true)}>
        <Zap />
        {(count > 0 || approvals > 0) && <span className="absolute right-0 top-0 size-2 rounded-full bg-primary" />}
      </Button>
      {!!unread?.decisions && (
        <button className="w-full truncate rounded-md bg-muted px-2 py-1 text-left text-xs font-medium" onClick={() => setOpen(true)}>
          {t('decision')} · {unread.decisions}
        </button>
      )}
      {approvals > 0 && (
        <button className="w-full rounded-md bg-muted px-2 py-1 text-left text-xs font-medium" onClick={() => setOpen(true)}>
          {t('needs')} · {approvals}
        </button>
      )}
      {home && suggestion && count > 0 && (
        <button className="w-full truncate rounded-md bg-muted px-2 py-2 text-left text-xs" onClick={() => setOpen(true)}>
          <strong>{bot.name} · {t('suggestions')}</strong> · {suggestion.title}
        </button>
      )}
      {home && !suggestion && latest && count > 0 && (
        <div role="status" className="flex w-full items-center gap-1 rounded-md bg-muted px-2 text-xs">
          <button className="min-w-0 flex-1 truncate py-2 text-left" onClick={() => setOpen(true)}>
            <strong>{bot.name}</strong> · {t(latest.kind)} · {latest.message}
          </button>
          {latest.kind === 'look' && <Button size="sm" variant="ghost" onClick={() => reply(latest.message)}>{t('reply')}</Button>}
          <Button size="icon" variant="ghost" className="size-7" aria-label={t('dismiss')} disabled={busy}
            onClick={() => void save(() => api.bots.dismiss(bot.id, latest.id))}><X /></Button>
        </div>
      )}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent aria-labelledby="automations-title"
          className="max-h-[90dvh] w-[calc(100%-2rem)] max-w-lg overflow-y-auto gap-3 p-5 text-sm">
          <DialogTitle id="automations-title" className="not-sr-only text-lg font-semibold">{t('title')} · {bot.name}</DialogTitle>
          {error && <p role="alert" className="text-destructive">{error}</p>}
          {data && (
            <>
              {data.approvals.map((entry) => (
                <Button key={entry.sessionId} variant="outline" className="min-w-0" onClick={() => navigate(entry.sessionId)}>
                  <span className="truncate">{t('needs')} · {entry.title || t('home')}</span>
                </Button>
              ))}
              {decisions.length > 0 && (
                <section aria-label={t('decision')} className="min-w-0 space-y-2">
                  <h3 className="font-semibold">{t('decision')} · {decisions.length}</h3>
                  {decisions.map((item) => (
                    <article key={item.id} className="space-y-2 break-words rounded-md border p-3">
                      {item.workerTitle && <h4 className="font-medium">{item.workerTitle}</h4>}
                      <p className="whitespace-pre-wrap">{item.message}</p>
                      <div className="flex flex-wrap justify-end gap-1">
                        {item.workerSession
                          ? <Button size="sm" onClick={() => navigate(item.workerSession!)}>{t('answerWorker')}</Button>
                          : <span className="text-xs text-muted-foreground">{t('noWorkerSession')}</span>}
                        <Button size="sm" variant="outline" disabled={busy} onClick={() =>
                          void save(() => api.bots.dismiss(bot.id, item.id, true))}>{t('resolve')}</Button>
                      </div>
                    </article>
                  ))}
                </section>
              )}
              {!!data.suggestions?.length && (
                <section className="min-w-0 space-y-2" aria-label={t('suggestions')}>
                  <h3 className="font-semibold">{t('suggestions')} · {data.suggestions.length}</h3>
                  {data.suggestions.slice(0, expanded ? undefined : 3).map((card) => (
                    <article key={card.id} className="space-y-2 break-words rounded-lg border border-border p-3">
                      <h4 className="font-medium">{card.title}</h4>
                      <p className="text-xs text-muted-foreground">{card.why}</p>
                      <details className="text-xs">
                        <summary className="cursor-pointer">{t('preview')}</summary>
                        <p className="py-2">{card.ask}</p>
                      </details>
                      <div className="flex flex-wrap items-center gap-2">
                        {card.link && <a className="mr-auto text-xs underline" href={card.link}
                          target="_blank" rel="noopener noreferrer">{t('source')}</a>}
                        <Button variant="ghost" size="sm" disabled={busy} onClick={() =>
                          void save(() => api.bots.decide(bot.id, card.id, 'dismiss'))}>{t('reject')}</Button>
                        {home ? (
                          <Button size="sm" disabled={busy} onClick={() =>
                            void save(() => api.bots.decide(bot.id, card.id, 'start'), false, card.ask)}>{t('start')}</Button>
                        ) : bot.sessionId && (
                          <Button size="sm" onClick={() => navigate(bot.sessionId!)}>{t('home')}</Button>
                        )}
                      </div>
                    </article>
                  ))}
                  {data.suggestions.length > 3 && <Button size="sm" variant="ghost" onClick={() => setExpanded(!expanded)}>
                    {t(expanded ? 'less' : 'more')}
                  </Button>}
                </section>
              )}
              {notices.length > 0 && (
                <section className="max-h-52 space-y-2 overflow-y-auto">
                  {notices.map((item) => (
                    <article key={item.id} className="rounded-md bg-muted p-3">
                      <div className="text-xs text-muted-foreground">{t(item.kind)} · {format(item.createdAt)}</div>
                      {item.workerTitle && <p className="break-words font-medium">{item.workerTitle}</p>}
                      <p className="mt-1 whitespace-pre-wrap break-words">{item.message}</p>
                      {item.kind === 'workerFailure' && !item.workerSession && (
                        <p className="text-xs text-muted-foreground">{t('noWorkerSession')}</p>
                      )}
                      <div className="flex flex-wrap justify-end gap-1">
                        {item.workerSession && (
                          <Button size="sm" variant="outline" onClick={() => navigate(item.workerSession!)}>{t('openWorker')}</Button>
                        )}
                        {home && item.kind === 'look' && <Button size="sm" variant="ghost" onClick={() => reply(item.message)}>{t('reply')}</Button>}
                        {!home && bot.sessionId && <Button size="sm" variant="ghost" onClick={() => {
                          setOpen(false);
                          if (bot.sessionId) onOpen(bot.sessionId);
                        }}>{t('home')}</Button>}
                        {!!item.reviewable && (
                          <Button size="sm" variant="outline" disabled={busy} onClick={() =>
                            void save(() => api.bots.reviewMemory(bot.id, item.id, item.applied ? 'undo' : 'apply'))}>
                            {t(item.applied ? 'undo' : 'apply')}
                          </Button>
                        )}
                        {!item.dismissed && <Button size="sm" variant="ghost" disabled={busy}
                          onClick={() => void save(() => api.bots.dismiss(bot.id, item.id))}>{t('dismiss')}</Button>}
                      </div>
                    </article>
                  ))}
                </section>
              )}
              {data.rules.map((rule) => (
                <section key={rule.id} className="min-w-0 space-y-1 rounded-lg border border-border p-3">
                  <div className="font-medium">{t(rule.kind)} {rule.proactive ? '· ' + t('proactive') : ''}
                    {rule.minutes > 0 && ' · ' + t('every', { minutes: rule.minutes })}</div>
                  {rule.kind === 'look' && data.sources && (
                    <p className="text-xs text-muted-foreground">
                      {[data.sources.sessions && t('sessions'), data.sources.github, data.sources.slack && 'Slack',
                        data.sources.linear && 'Linear'].filter(Boolean).join(' · ')}
                    </p>
                  )}
                  {rule.schedule && <p className="text-xs text-muted-foreground">{describeSchedule(rule.schedule)}</p>}
                  <p className="break-words">{rule.prompt}</p>
                  <div className="text-xs text-muted-foreground">{t(ruleStatus(rule))}
                    {rule.lastAt && ' · ' + format(rule.lastAt)}</div>
                  {!!rule.enabled && <p className="text-xs">{t('next')} · {format(rule.nextAt)}</p>}
                  {rule.detail && <p className="whitespace-pre-wrap break-words text-xs">{rule.detail}</p>}
                  <div className="flex flex-wrap justify-end gap-1">
                    {rule.workerSession && (
                      <Button size="sm" variant="outline" onClick={() => navigate(rule.workerSession!)}>{t('openWorker')}</Button>
                    )}
                    {['run', rule.enabled ? 'pause' : 'resume', 'remove'].map((action) => (
                      (action === 'remove' || (rule.kind !== 'worker' && !(rule.kind === 'once' && rule.state === 'sent') && (action !== 'run' || !!rule.enabled))) &&
                      <Button key={action} size="sm" variant="outline" disabled={busy || rule.state === 'running'}
                        onClick={() => void save(() => api.bots.control(bot.id, rule.id, action))}>
                        {t(action === 'run' && ['look', 'commit'].includes(rule.kind) ? 'check' : action)}
                      </Button>
                    ))}
                  </div>
                </section>
              ))}
              <form className="min-w-0 space-y-3" onSubmit={(event) => {
                event.preventDefault();
                void save(() => api.bots.automate(bot.id, draft), true);
              }}>
                <label className="block space-y-1">
                  <span>{t('trigger')}</span>
                  <select className="w-full rounded-md border border-input bg-background p-2" value={draft.kind}
                    onChange={(event) => choose(event.target.value as BotTrigger['kind'])}>
                    {['interval', 'once', 'calendar', 'commit', 'look', 'memory', 'worker'].map((kind) => (
                      <option key={kind} value={kind} disabled={(kind === 'memory' && !supported) ||
                        (['look', 'memory'].includes(kind) && data.rules.some((rule) => rule.kind === kind))}>
                        {t(kind)}
                      </option>
                    ))}
                  </select>
                </label>
                {draft.kind === 'look' && (
                  <>
                    <label className="block space-y-1">
                      <span>{t('cadence')} · {draft.zone}</span>
                      <select className="w-full rounded-md border border-input bg-background p-2" value={draft.cadence}
                        onChange={(event) => setDraft({ ...draft, cadence: event.target.value })}>
                        {['4h', '2h', 'twice', 'morning', 'interval'].map((key) => (
                          <option key={key} value={key}>{t('frequency.' + key)}</option>
                        ))}
                      </select>
                    </label>
                    {draft.cadence !== 'interval' && (
                      <label className="flex items-center gap-2">
                        <input type="checkbox" checked={draft.weekdaysOnly}
                          onChange={(event) => setDraft({ ...draft, weekdaysOnly: event.target.checked })} />
                        {t('weekdaysOnly')}
                      </label>
                    )}
                  </>
                )}
                {draft.kind === 'worker' ? (
                  <>
                    <label className="block space-y-1">
                      <span>{t('project')}</span>
                      <select required className="w-full rounded-md border border-input bg-background p-2"
                        value={draft.projectId ?? ''} onChange={(event) => setDraft({ ...draft, projectId: event.target.value })}>
                        <option value="">{t('selectProject')}</option>
                        {data.projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
                      </select>
                    </label>
                    <p className="text-xs text-muted-foreground">{t('workerHint')}</p>
                  </>
                ) : draft.days ? (
                  <>
                    <label className="block space-y-1">
                      <span>{t('time')} · {draft.zone}</span>
                      <Input type="time" required value={draft.time} onChange={(event) => setDraft({ ...draft, time: event.target.value })} />
                    </label>
                    <div className="flex flex-wrap gap-1">
                      {weekdays.map((name, index) => (
                        <button key={index} type="button" aria-pressed={draft.days?.includes(index)}
                          className="rounded-md border border-input px-2 py-1 text-xs aria-pressed:bg-primary aria-pressed:text-primary-foreground"
                          onClick={() => {
                            const days = draft.days ?? [];
                            setDraft({ ...draft, days: days.includes(index) ? days.filter((n) => n !== index) : [...days, index].sort() });
                          }}>{name}</button>
                      ))}
                    </div>
                    {draft.kind === 'memory' && <p className="text-xs text-muted-foreground">{t('memoryHint')}</p>}
                  </>
                ) : draft.kind === 'once' ? (
                  <label className="block space-y-1">
                    <span>{t('at')}</span>
                    <Input required type="datetime-local" onChange={(event) => setDraft({ ...draft, at: Date.parse(event.target.value) })} />
                  </label>
                ) : draft.kind === 'look' && draft.cadence !== 'interval' ? null : (
                  <label className="block space-y-1">
                    <span>{t('minutes')}</span>
                    <Input required type="number" min={5} max={43200} value={draft.minutes || ''}
                      onChange={(event) => setDraft({ ...draft, minutes: Number(event.target.value) })} />
                  </label>
                )}
                {draft.kind === 'look' && (
                  <>
                    <p className="text-xs text-muted-foreground">{t('scan')}</p>
                    <label className="flex items-center gap-2">
                      <input type="checkbox" checked={draft.proactive} disabled={!supported}
                        onChange={(event) => setDraft({ ...draft, proactive: event.target.checked })} />
                      {t('proactive')}
                    </label>
                    <p className="text-xs text-muted-foreground">{t('suggest')}</p>
                    {draft.proactive && (
                      <fieldset className="min-w-0 space-y-2 rounded-md border border-border p-3">
                        <legend className="px-1 font-medium">{t('sources')}</legend>
                        <label className="flex items-center gap-2">
                          <input type="checkbox" checked={!!draft.sessions}
                            onChange={(event) => setDraft({ ...draft, sessions: event.target.checked })} />
                          {t('sessions')}
                        </label>
                        <label className="block space-y-1">
                          <span>{t('github')}</span>
                          <Input placeholder="owner/repository or owner/repository#123" maxLength={140} value={draft.github ?? ''}
                            onChange={(event) => setDraft({ ...draft, github: event.target.value.trim() })} />
                        </label>
                        {(['slack', 'linear'] as const).map((key) => (
                          <label key={key} className="flex items-center gap-2">
                            <input type="checkbox" disabled={!data.connections?.[key]} checked={!!draft[key]}
                              onChange={(event) => setDraft({ ...draft, [key]: event.target.checked })} />
                            {key === 'slack' ? 'Slack' : 'Linear'} {!data.connections?.[key] && t('notConnected')}
                          </label>
                        ))}
                        <p className="text-xs text-muted-foreground">{t('sourcesHint')}</p>
                      </fieldset>
                    )}
                  </>
                )}
                {draft.kind === 'commit' && <p className="text-xs text-muted-foreground">{t('git')}</p>}
                {draft.kind !== 'memory' && (draft.kind !== 'look' || draft.proactive) && (
                  <label className="block space-y-1">
                    <span>{draft.kind === 'look' ? t('focus') : draft.kind === 'worker' ? t('task') : t('prompt')}</span>
                    <textarea className="block w-full rounded-md border border-input bg-background p-2" rows={2} maxLength={4000}
                      required={draft.kind !== 'look'} value={draft.prompt}
                      onChange={(event) => setDraft({ ...draft, prompt: event.target.value })} />
                  </label>
                )}
                {!['memory', 'worker', 'look'].includes(draft.kind) && <p className="text-xs text-muted-foreground">{t('cost')}</p>}
                <div className="flex justify-end gap-2">
                  <Button type="button" variant="outline" onClick={() => setOpen(false)}>{t('close')}</Button>
                  <Button type="submit" disabled={busy || draft.days?.length === 0 || (draft.kind === 'worker' && !draft.projectId)}>
                    {t(draft.kind === 'worker' ? 'delegate' : 'add')}
                  </Button>
                </div>
              </form>
            </>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
