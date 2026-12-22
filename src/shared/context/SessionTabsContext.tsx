import { createContext, useContext } from 'react';

import type { SessionTabsContextValue } from '@/shared/types';

/** Provided by the project workspace's SessionTabsProvider; consumed by its tab strip and the sidebar's session rows. Null where no workspace is mounted. */
export const SessionTabsContext = createContext<SessionTabsContextValue | null>(null);

/** Used by the sidebar's open-as-tab button and the workspace tab strip to read and change the open tabs. */
export function useSessionTabs(): SessionTabsContextValue | null {
  return useContext(SessionTabsContext);
}
