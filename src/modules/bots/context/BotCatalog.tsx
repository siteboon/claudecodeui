import { useEffect, useState, type ReactNode } from 'react';

import { BotCatalog } from '@/modules/bots/context/useBotCatalog';
import { api, readApiJson } from '@/shared/api';
import type { BotSummary, BotUnread } from '@/shared/types';

/** Workspace and sidebar share one list so removing a bot immediately restores its ordinary project. */
export function BotCatalogProvider({ children }: { children: ReactNode }) {
  // Only summaries are loaded here. Roles and memory stay on the server until settings are opened.
  const [bots, setBots] = useState<BotSummary[] | null>(null);
  // A failed lookup must leave regular projects accessible.
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    void api.bots.list().then((response) => readApiJson<{ data: BotSummary[] }>(response))
      .then(({ data }) => { if (active) setBots(data); })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, []);
  // Poll counts only when this account has bots. Messages stay in the open bot.
  const [activity, setActivity] = useState<BotUnread[]>([]);
  // Dismissing a message refreshes counts immediately.
  const [revision, refresh] = useState(0);
  useEffect(() => {
    if (!bots?.length) return;
    let active = true;
    let pending = false;
    async function check() {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const { data } = await readApiJson<{ data: BotUnread[] }>(await api.bots.activity());
        if (active) setActivity(data);
      } catch {
        // Keep the previous count across brief disconnects.
      } finally {
        pending = false;
      }
    }
    void check();
    const timer = window.setInterval(check, 30000);
    document.addEventListener('visibilitychange', check);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
    };
  }, [bots, revision]);
  const refreshActivity = () => refresh((n) => n + 1);
  return <BotCatalog.Provider value={{ bots, setBots, failed, activity: bots?.length ? activity : [], refreshActivity }}>{children}</BotCatalog.Provider>;
}
