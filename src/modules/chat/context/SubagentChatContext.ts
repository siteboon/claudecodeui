import { createContext, useContext } from 'react';

import type { SubagentMessageTarget, SubagentSendResult } from '@/modules/chat/utils/subagentRelay';

export type SubagentChatContextValue = {
  /**
   * Sends a message to one subagent of the open session. `onResult` hears what
   * became of it, and again when that changes: a message sent into the running
   * turn can still end up queued, refused or unread. Null where it cannot be
   * done at all (not a Claude session).
   */
  sendToSubagent: ((
    target: SubagentMessageTarget,
    text: string,
    onResult: (result: SubagentSendResult) => void,
  ) => void) | null;
};

export const SubagentChatContext = createContext<SubagentChatContextValue>({ sendToSubagent: null });

/** Used by the subagent window to write to the agent it shows. */
export function useSubagentChat(): SubagentChatContextValue {
  return useContext(SubagentChatContext);
}
