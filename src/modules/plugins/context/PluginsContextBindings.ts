import { createContext, useContext } from 'react';

import type { Plugin } from '@/shared/types';

type PluginsContextValue = {
  plugins: Plugin[];
  loading: boolean;
  pluginsError: string | null;
  refreshPlugins: () => Promise<void>;
  installPlugin: (url: string) => Promise<{ success: boolean; error?: string }>;
  uninstallPlugin: (name: string) => Promise<{ success: boolean; error?: string }>;
  updatePlugin: (name: string) => Promise<{ success: boolean; error?: string }>;
  togglePlugin: (name: string, enabled: boolean) => Promise<{ success: boolean; error: string | null }>;
};

export const PluginsContext = createContext<PluginsContextValue | null>(null);

export function usePlugins() {
  const context = useContext(PluginsContext);
  if (!context) {
    throw new Error('usePlugins must be used within a PluginsProvider');
  }
  return context;
}

/** Like usePlugins, for components that also render outside the provider (exports, tests): no plugins there. */
export function useOptionalPlugins(): Plugin[] {
  return useContext(PluginsContext)?.plugins ?? NO_PLUGINS;
}

const NO_PLUGINS: Plugin[] = [];
