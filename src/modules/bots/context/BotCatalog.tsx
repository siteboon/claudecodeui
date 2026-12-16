import { useEffect, useState, type ReactNode } from 'react';

import { BotCatalog } from '@/modules/bots/context/useBotCatalog';
import { api, readApiJson } from '@/shared/api';
import type { BotSummary } from '@/shared/types';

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
  return <BotCatalog.Provider value={{ bots, setBots, failed }}>{children}</BotCatalog.Provider>;
}
