import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import '@/modules/i18n';
import QuickSettingsContent from '@/modules/quick-settings-panel/QuickSettingsContent';

// The appearance row's own controls are not under test here.
vi.mock('@/shared/ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  DarkModeToggle: () => null,
}));

afterEach(cleanup);

it('offers the pause before the 5-hour limit and saves a change', () => {
  const onPreferenceChange = vi.fn();
  render(
    <QuickSettingsContent
      isDarkMode={false}
      preferences={{ showRawParameters: false, showThinking: true, sendByCtrlEnter: false, voiceEnabled: false, usageLimitPause: false }}
      onPreferenceChange={onPreferenceChange}
    />,
  );
  const row = screen.getByText('Pause before the 5-hour limit').closest('label, div') as HTMLElement;
  fireEvent.click(row.querySelector('input[type="checkbox"], [role="switch"]') as HTMLElement);
  expect(onPreferenceChange).toHaveBeenCalledWith('usageLimitPause', true);
});
