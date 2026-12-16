import { createContext, useContext, type Dispatch, type SetStateAction } from 'react';

import type { BotSummary } from '@/shared/types';

type Catalog = {
  bots: BotSummary[] | null;
  setBots: Dispatch<SetStateAction<BotSummary[] | null>>;
  failed: boolean;
};

/** BotCatalogProvider supplies these shared summaries to the sidebar and the workspace. */
export const BotCatalog = createContext<Catalog>({ bots: null, setBots: () => {}, failed: false });

/** Sidebar and chat tabs use the same registered home paths, never directory-name heuristics. */
export function useBotCatalog() {
  return useContext(BotCatalog);
}
