import { createContext, useContext, useEffect } from 'react';

/**
 * Asks the transcript row around a component to keep its content mounted, and
 * returns the call that ends it. Does nothing outside a lazily mounted row.
 */
export const KeepRowMountedContext = createContext<() => () => void>(() => () => {});

/** Used by the subagent card to keep the row it is in mounted for as long as `inUse` holds. */
export function useKeepRowMounted(inUse: boolean): void {
  const keepMounted = useContext(KeepRowMountedContext);
  useEffect(() => (inUse ? keepMounted() : undefined), [inUse, keepMounted]);
}
