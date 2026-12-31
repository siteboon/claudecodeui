import { describe, expect, test } from 'vitest';

import { formatMinutes } from '@/shared/utils';

describe('formatMinutes', () => {
  test('uses hours only when they are whole', () => {
    expect(formatMinutes(30, 'en')).toBe('30 minutes');
    expect(formatMinutes(60, 'en')).toBe('1 hour');
    expect(formatMinutes(90, 'en')).toBe('90 minutes');
    expect(formatMinutes(1440, 'en')).toBe('24 hours');
  });

  test('writes in the chosen language', () => {
    expect(formatMinutes(120, 'es')).toBe('2 horas');
  });
});
