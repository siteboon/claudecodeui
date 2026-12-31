import { useCallback, useEffect, useRef, useState, type ReactNode, type SetStateAction } from 'react';

import { BotCatalog } from '@/modules/bots/context/useBotCatalog';
import { api, readApiJson } from '@/shared/api';
import type { BotSummary, BotUnread } from '@/shared/types';

/** Workspace and sidebar share one list so removing a bot immediately restores its ordinary project. */
export function BotCatalogProvider({ children }: { children: ReactNode }) {
  // Only summaries are loaded here. Roles and memory stay on the server until settings are opened.
  const [bots, updateBots] = useState<BotSummary[] | null>(null);
  // A failed lookup must leave regular projects accessible.
  const [failed, setFailed] = useState(false);
  // Share overlapping requests. A local edit or unmount invalidates any older response.
  const pendingList = useRef<Promise<void> | null>(null);
  const setBots = useCallback((change: SetStateAction<BotSummary[] | null>) => {
    pendingList.current = null;
    setFailed(false);
    updateBots(change);
  }, []);
  const refreshBots = useCallback(() => {
    if (pendingList.current) return pendingList.current;
    const request = api.bots.list()
      .then((response) => readApiJson<{ data: BotSummary[] }>(response))
      .then(({ data }) => {
        if (pendingList.current !== request) return;
        updateBots(data);
        setFailed(false);
      })
      .catch(() => { if (pendingList.current === request) setFailed(true); })
      .finally(() => { if (pendingList.current === request) pendingList.current = null; });
    pendingList.current = request;
    return request;
  }, []);

  useEffect(() => {
    const resume = () => {
      if (!document.hidden) void refreshBots();
    };
    void refreshBots();
    window.addEventListener('focus', resume);
    window.addEventListener('online', resume);
    document.addEventListener('visibilitychange', resume);
    return () => {
      pendingList.current = null;
      window.removeEventListener('focus', resume);
      window.removeEventListener('online', resume);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [refreshBots]);
  // Poll counts and worker titles only when this account has bots. Messages stay in the open bot.
  const [activity, setActivity] = useState<BotUnread[]>([]);
  // Dismissing a message refreshes counts immediately.
  const [revision, refresh] = useState(0);
  const hasBots = Boolean(bots?.length);
  useEffect(() => {
    if (!hasBots) return;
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
  }, [hasBots, revision]);
  const refreshActivity = () => refresh((n) => n + 1);
  return <BotCatalog.Provider value={{ bots, setBots, refreshBots, failed, activity: hasBots ? activity : [], refreshActivity }}>{children}</BotCatalog.Provider>;
}
