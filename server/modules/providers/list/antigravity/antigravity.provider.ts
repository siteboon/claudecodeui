import { AcpProvider, type AcpProviderDefinition } from '@/modules/providers/acp/acp-provider.js';

import { antigravityAccountProbe } from './antigravity-account.js';
import { antigravityModelCache } from './antigravity-model-cache.js';
import { antigravityPreset } from './antigravity-preset.js';

export const antigravityDefinition: AcpProviderDefinition = {
  preset: antigravityPreset,
  label: 'Antigravity CLI',
  models: antigravityModelCache,
  account: antigravityAccountProbe,
  authMethod: 'agy',
  mcpConfig: ['.gemini', 'config', 'mcp_config.json'],
  skillDirs: { project: ['.agents', 'skills'], user: ['.gemini', 'config', 'skills'] },
};

export class AntigravityProvider extends AcpProvider {
  constructor() { super(antigravityDefinition); }
}
