export { PluginsProvider, useOptionalPlugins, usePlugins } from '@/modules/plugins/context/PluginsContext';
export { default as PluginIcon } from '@/modules/plugins/PluginIcon';
export { default as PluginSettingsTab } from '@/modules/plugins/PluginSettingsTab';
export { default as PluginTabContent } from '@/modules/plugins/PluginTabContent';
// PluginToolRenderer + findToolRendererPlugin: used by chat's ToolRenderer so plugins can draw the rows of the tools they list in `toolRenderers`.
export { default as PluginToolRenderer } from '@/modules/plugins/tool-renderers/PluginToolRenderer';
export { findToolRendererPlugin } from '@/modules/plugins/tool-renderers/matchToolRenderer';
// Input-completion exports are consumed by chat's composer hook and menu integration.
export { fetchPluginCompletions } from '@/modules/plugins/input-completions/fetchPluginCompletions';
export { matchPluginInputCompletion } from '@/modules/plugins/input-completions/matchInputCompletion';
export { PluginCompletionMenu } from '@/modules/plugins/input-completions/PluginCompletionMenu';
export type { PluginCompletionItem } from '@/modules/plugins/tool-renderers/loadToolRendererModule';
