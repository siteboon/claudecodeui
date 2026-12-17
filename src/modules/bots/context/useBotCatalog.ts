import { createContext, useContext, type Dispatch, type SetStateAction } from 'react';

import type { BotSummary, BotUnread } from '@/shared/types';

type Catalog = {
  bots: BotSummary[] | null;
  setBots: Dispatch<SetStateAction<BotSummary[] | null>>;
  failed: boolean;
  activity: BotUnread[];
  refreshBots: () => Promise<void>;
  refreshActivity: () => void;
};

/** BotCatalogProvider supplies these shared summaries to the sidebar and the workspace. */
export const BotCatalog = createContext<Catalog>({ bots: null, setBots: () => {}, failed: false, activity: [], refreshBots: async () => {}, refreshActivity: () => {} });

/** Sidebar and chat tabs use the same registered home paths, never directory-name heuristics. */
export function useBotCatalog() {
  return useContext(BotCatalog);
}
