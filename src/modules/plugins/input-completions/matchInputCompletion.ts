import type { Plugin } from '@/shared/types';

export type PluginInputCompletionMatch = {
  trigger: string;
  query: string;
  tokenStart: number;
  plugins: Plugin[];
};

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Used by chat's completion hook to find the active plugin-owned token immediately before the cursor. */
export function matchPluginInputCompletion(
  plugins: Plugin[],
  textBeforeCursor: string,
): PluginInputCompletionMatch | null {
  const matches = new Map<string, { trigger: string; query: string; tokenStart: number; plugins: Plugin[] }>();

  for (const plugin of plugins) {
    if (!plugin.enabled || !plugin.inputCompletions?.length) continue;
    for (const declaration of plugin.inputCompletions) {
      const trigger = declaration.trigger;
      const pattern = declaration.position === 'anywhere'
        ? new RegExp(`(?:^|\\s)(${escapeRegExp(trigger)})([^\\s]*)$`)
        : new RegExp(`^\\s*(${escapeRegExp(trigger)})([^\\s]*)$`);
      const match = pattern.exec(textBeforeCursor);
      if (!match) continue;
      const tokenStart = match.index + match[0].length - match[1].length - match[2].length;
      const key = `${trigger}:${tokenStart}:${match[2]}`;
      const existing = matches.get(key);
      if (existing) {
        if (!existing.plugins.includes(plugin)) existing.plugins.push(plugin);
      } else {
        matches.set(key, { trigger, query: match[2], tokenStart, plugins: [plugin] });
      }
    }
  }

  return [...matches.values()].sort((a, b) => b.tokenStart - a.tokenStart)[0] ?? null;
}
