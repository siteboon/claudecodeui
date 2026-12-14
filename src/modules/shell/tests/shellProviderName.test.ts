import { describe, expect, it } from 'vitest';

import { getShellProviderName } from '@/modules/shell/utils/shellProviderName';

describe('getShellProviderName', () => {
  it('names each provider the Shell tab can start', () => {
    expect(getShellProviderName('claude')).toBe('Claude');
    expect(getShellProviderName('codex')).toBe('Codex');
    expect(getShellProviderName('cursor')).toBe('Cursor');
    expect(getShellProviderName('opencode')).toBe('OpenCode');
    expect(getShellProviderName('antigravity')).toBe('Antigravity');
  });

  it('keeps the Claude wording for a missing or unknown provider', () => {
    expect(getShellProviderName(undefined)).toBe('Claude');
    expect(getShellProviderName('')).toBe('Claude');
    expect(getShellProviderName('toString')).toBe('Claude');
  });
});
