import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import NotificationsSettingsTab from '@/modules/settings/tabs/NotificationsSettingsTab';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import { installFakeSpeechSynthesis } from '@/shared/tests/fakeSpeechSynthesis';
import type { HeardUtterance } from '@/shared/tests/fakeSpeechSynthesis';
import type { NotificationPreferencesState } from '@/shared/types';
import { readStoredUiPreferences } from '@/shared/uiPreferences';
import { resetUserPreferences, writeUserPreference } from '@/shared/userSettings';

/**
 * The spoken session name is a sub-option of Sound, stored with the other UI
 * preferences: the checkbox sets it, it is greyed out while Sound is off, and
 * "Test sound" plays a sample name after the chime.
 */

// The webhook card loads its own state over the network; it is not under test here.
vi.mock('@/modules/settings/tabs/NotificationWebhookCard', () => ({ default: () => null }));

let heard: HeardUtterance[];

beforeEach(() => {
  localStorage.clear();
  resetUserPreferences();
  heard = installFakeSpeechSynthesis();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetUserPreferences();
});

const preferences = (sound: boolean): NotificationPreferencesState => ({
  channels: { inApp: false, webPush: false, desktop: false, sound },
  events: { actionRequired: true, stop: true, error: true },
});

const renderTab = (sound = true) => {
  const onChange = vi.fn();
  render(
    <UiPreferencesProvider>
      <NotificationsSettingsTab
        notificationPreferences={preferences(sound)}
        onNotificationPreferencesChange={onChange}
        pushPermission="default"
        isPushSubscribed={false}
        isPushLoading={false}
        onEnablePush={() => {}}
        onDisablePush={() => {}}
      />
    </UiPreferencesProvider>,
  );
  return onChange;
};

// Written before the fake clock starts, so the store's delayed server write stays on the real clock.
const turnOnSpokenNames = () => writeUserPreference('uiPreferences', { speakSessionNames: true });

const speechCheckbox = () => screen.getByRole('checkbox', { name: 'Say the project and session name' }) as HTMLInputElement;

const pressTestSound = async (): Promise<string[]> => {
  fireEvent.click(screen.getByRole('button', { name: 'Test sound' }));
  // The sample follows the chime, which is awaited first.
  await vi.advanceTimersByTimeAsync(400);
  return heard.map((utterance) => utterance.text);
};

test('the checkbox turns the spoken name on as a UI preference', () => {
  const onChange = renderTab();

  fireEvent.click(speechCheckbox());

  assert.equal(readStoredUiPreferences().speakSessionNames, true);
  assert.equal(speechCheckbox().checked, true);
  assert.equal(onChange.mock.calls.length, 0, 'the notification preferences stay as they were');
});

test('the option is greyed out while Sound is off', () => {
  renderTab(false);

  assert.equal(speechCheckbox().disabled, true);
});

test('Test sound says a sample name after the chime while the option is on', async () => {
  turnOnSpokenNames();
  vi.useFakeTimers();
  renderTab();

  assert.deepEqual(await pressTestSound(), ['my-project, Fix login bug']);
});

test('Test sound previews the sample name while Sound is off, like the chime', async () => {
  turnOnSpokenNames();
  vi.useFakeTimers();
  renderTab(false);

  assert.deepEqual(await pressTestSound(), ['my-project, Fix login bug']);
});

test('Test sound plays only the chime while the option is off', async () => {
  vi.useFakeTimers();
  renderTab();

  assert.deepEqual(await pressTestSound(), []);
});
