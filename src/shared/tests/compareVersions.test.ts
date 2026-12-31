import { describe, expect, it } from 'vitest';

import { compareVersions } from '@/shared/context/VersionCheckContext';

describe('compareVersions', () => {
  it('treats a suffixed build of the same release as up to date', () => {
    expect(compareVersions('1.37.11', '1.37.11-coagent.12')).toBe(0);
    expect(compareVersions('v1.37.11', '1.37.11+abc')).toBe(0);
  });

  it('still reports a newer release over a suffixed build', () => {
    expect(compareVersions('1.37.12', '1.37.11-coagent.12')).toBeGreaterThan(0);
    expect(compareVersions('1.38.0', '1.37.11-coagent.12')).toBeGreaterThan(0);
    expect(compareVersions('1.37.10', '1.37.11-coagent.12')).toBeLessThan(0);
  });

  it('compares plain versions numerically', () => {
    expect(compareVersions('1.10.0', '1.9.9')).toBeGreaterThan(0);
    expect(compareVersions('2.0', '2.0.0')).toBe(0);
  });
});
