import {
  assertCliVersion,
  resolveCliBinary,
  type BinaryResolutionDependencies,
} from '@/modules/providers/acp/acp-binary.js';
import type { AcpProviderPreset } from '@/modules/providers/acp/acp-runtime.js';

import { antigravityModelCache } from './antigravity-model-cache.js';

export const ANTIGRAVITY_MINIMUM_VERSION = '1.5.12';

/** agy: env override → PATH → `~/.local/bin` (the official installer's target, missing from systemd's PATH). */
export const resolveAntigravityBinary = (dependencies: BinaryResolutionDependencies = {}): string => resolveCliBinary({
  name: 'agy',
  envVars: ['ANTIGRAVITY_BINARY_PATH', 'AGY_BINARY_PATH'],
  fallbackDirs: [['.local', 'bin']],
}, dependencies);

export const antigravityPreset: AcpProviderPreset = {
  provider: 'antigravity',
  command: resolveAntigravityBinary,
  args: ['acp'],
  minimumVersion: ANTIGRAVITY_MINIMUM_VERSION,
  updateModels: antigravityModelCache.update,
  async assertAvailable() {
    assertCliVersion(resolveAntigravityBinary(), {
      missing: 'Antigravity CLI (agy)',
      version: 'Antigravity CLI',
    }, ANTIGRAVITY_MINIMUM_VERSION);
    // OAuth presence is reported by the auth endpoint, but absence must not
    // prevent API-key/agent-platform auth methods negotiated by initialize.
  },
  // agy has no yolo mode: bypass runs `default` and auto-allows every request.
  mapPermissionMode(mode) {
    if (mode === 'acceptEdits') return { modeId: 'accept-edits', autoApprove: false };
    if (mode === 'plan') return { modeId: 'plan', autoApprove: false };
    if (mode === 'bypassPermissions') return { modeId: 'default', autoApprove: true };
    return { modeId: 'default', autoApprove: false };
  },
  mapConfigOptions(model, effort) {
    const selectedModel = typeof model === 'string' && model !== 'default' ? model : undefined;
    const suffix = selectedModel?.match(/-(low|medium|high|xhigh)$/)?.[1];
    return {
      model: suffix ? selectedModel!.slice(0, -(suffix.length + 1)) : selectedModel,
      effort: typeof effort === 'string' && effort !== 'default' ? effort : suffix,
    };
  },
};
