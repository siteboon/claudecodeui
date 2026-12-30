import assert from 'node:assert/strict';
import test from 'node:test';

import { ANTIGRAVITY_PREDEFINED_MODELS } from '@/modules/providers/list/antigravity/antigravity-models.provider.js';
import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import { CODEX_PREDEFINED_MODELS } from '@/modules/providers/list/codex/codex-models.provider.js';
import { CURSOR_PREDEFINED_MODELS } from '@/modules/providers/list/cursor/cursor-models.provider.js';
import { OPENCODE_PREDEFINED_MODELS } from '@/modules/providers/list/opencode/opencode-models.provider.js';
import { providerCapabilitiesService } from '@/modules/providers/services/provider-capabilities.service.js';
import type { LLMProvider, ProviderModelsDefinition } from '@/shared/types.js';

/**
 * The full curated catalogs, before OpenCode narrows its list to the upstream
 * providers a machine has connected.
 */
const CURATED_CATALOGS: Record<LLMProvider, ProviderModelsDefinition> = {
  claude: CLAUDE_PREDEFINED_MODELS,
  codex: CODEX_PREDEFINED_MODELS,
  cursor: CURSOR_PREDEFINED_MODELS,
  opencode: OPENCODE_PREDEFINED_MODELS,
  antigravity: ANTIGRAVITY_PREDEFINED_MODELS,
};

test('capability effort levels cover every level a curated model declares', () => {
  // Custom models may declare only these levels, so a level added to a curated
  // model has to be added here too, or users could not give it to their own.
  for (const [provider, catalog] of Object.entries(CURATED_CATALOGS) as Array<[LLMProvider, ProviderModelsDefinition]>) {
    const { effortLevels, supportsEffort } = providerCapabilitiesService.getProviderCapabilities(provider);

    assert.equal(supportsEffort, effortLevels.length > 0, `${provider}: supportsEffort disagrees with effortLevels`);
    assert.equal(new Set(effortLevels).size, effortLevels.length, `${provider}: effortLevels lists a level twice`);

    const declaredLevels = new Set(
      catalog.OPTIONS.flatMap((option) => option.effort?.values.map((level) => level.value) ?? []),
    );
    const missingLevels = [...declaredLevels].filter((level) => !effortLevels.includes(level));
    assert.deepEqual(missingLevels, [], `${provider}: effortLevels misses curated levels`);
  }
});


test('side questions use the shared capability gate for every supported runtime', () => {
  // Cursor has no headless way to ask on the side; its menu then offers only
  // Queue · Stop / Send anyway.
  const expected: Record<LLMProvider, boolean> = {
    claude: true,
    codex: true,
    cursor: false,
    opencode: true,
    antigravity: true,
  };
  for (const [provider, supported] of Object.entries(expected) as Array<[LLMProvider, boolean]>) {
    const capabilities = providerCapabilitiesService.getProviderCapabilities(provider) as unknown as Record<string, unknown>;
    assert.equal(capabilities.supportsSideQuestions, supported, `${provider}: supportsSideQuestions`);
  }
});

// Claude and Codex both keep steering input open during a running turn.
test('steering is exposed only by a runtime that implements it', () => {
  for (const capabilities of providerCapabilitiesService.listAllProviderCapabilities()) {
    assert.equal(capabilities.supportsSteering, ['claude', 'codex'].includes(capabilities.provider), capabilities.provider);
  }
});

// Context clearing needs a provider reset contract, which AGY stream-json does not implement.
test('Antigravity does not advertise unsupported context clearing', () => {
  assert.equal(providerCapabilitiesService.getProviderCapabilities('antigravity').supportsContextClearing, false);
});
