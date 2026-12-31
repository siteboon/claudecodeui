import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test } from 'vitest';

import '@/modules/i18n';
import VoiceSettingsTab from '@/modules/settings/tabs/VoiceSettingsTab';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import { resetUserPreferences, writeUserPreference } from '@/shared/userSettings';

beforeEach(() => {
  localStorage.clear();
  resetUserPreferences();
  writeUserPreference('uiPreferences', { voiceEnabled: true });
});

afterEach(() => {
  resetUserPreferences();
});

test('voice model placeholders do not suggest the retiring model ids', () => {
  render(
    <UiPreferencesProvider>
      <VoiceSettingsTab />
    </UiPreferencesProvider>,
  );

  const stt = screen.getByRole('textbox', { name: 'Speech-to-text model' });
  const tts = screen.getByRole('textbox', { name: 'Text-to-speech model' });

  expect(stt.getAttribute('placeholder')).toBe('gpt-transcribe');
  expect(tts.getAttribute('placeholder')).not.toBe('tts-1');
  expect(tts.getAttribute('placeholder')).not.toBe('whisper-1');
});
