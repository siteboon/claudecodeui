import { createAcpModelCache } from '@/modules/providers/acp/acp-model-cache.js';

export const antigravityModelCache = createAcpModelCache({
  OPTIONS: [{ value: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (high)' }],
  DEFAULT: 'gemini-4-hydrogen-high',
});
