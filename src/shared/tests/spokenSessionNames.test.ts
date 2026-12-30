import assert from 'node:assert/strict';

import i18next from 'i18next';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import { playSessionNotification, setProjectsForSpokenNames } from '@/shared/spokenSessionNames';
import { installFakeLocks, installFakeSpeechSynthesis, installQueuedFakeSpeechSynthesis } from '@/shared/tests/fakeSpeechSynthesis';
import type { HeardUtterance } from '@/shared/tests/fakeSpeechSynthesis';
import type { Project } from '@/shared/types';
import { readStoredUiPreferences } from '@/shared/uiPreferences';
import { resetUserPreferences, writeUserPreference } from '@/shared/userSettings';
import { setNotificationSoundEnabled } from '@/shared/utils';

/**
 * The chime says that some session needs the user, not which one. With the
 * spoken name turned on, the chime is followed by "<project>, <session>" as
 * the sidebar shows them, for any loaded session.
 */

const projects: Project[] = [
  {
    projectId: 'voxkey',
    displayName: 'voxkey',
    fullPath: '/repo/voxkey',
    sessions: [
      { id: 'factory', summary: 'Factory' },
      { id: 'untitled', summary: '' },
      { id: 'untitled-2', summary: '' },
      { id: 'same-name', summary: 'VoxKey' },
      { id: 'hebrew', summary: 'תיקון באג' },
      { id: 'arabic', summary: 'إصلاح خطأ' },
      { id: 'cyrillic-arabic-digit', summary: 'Исправить ٣' },
      {
        id: 'first-prompt',
        summary: '### Review Pending Pull Requests in CapEvolve Check all open pull requests in the [CapEvolve GitHub repository](https://github.com/x/y)',
      },
      { id: 'with-link', summary: 'look at the PR https://github.com/x/y/pull/577 that bob created' },
      { id: 'chinese', summary: '请检查所有打开的拉取请求并合并通过测试的那些' },
    ],
  },
  { projectId: 'olapevolve', displayName: 'olapevolve', fullPath: '/repo/olapevolve', sessions: [{ id: 'paper', summary: 'Paper' }] },
  // Chinese characters only: Japanese and Chinese both write them.
  { projectId: 'kanji', displayName: '仕事', fullPath: '/repo/kanji', sessions: [{ id: 'kanji', summary: '修正' }] },
];

// Each test starts a minute after the last, so the repeat window of one test never reaches the next.
let clock = Date.UTC(2026, 0, 1);
let heard: HeardUtterance[];
let removeFakeLocks: (() => void) | null = null;

beforeEach(() => {
  localStorage.clear();
  resetUserPreferences();
  // Written before the fake clock starts, so the store's delayed server write stays on the real clock.
  writeUserPreference('uiPreferences', { speakSessionNames: true });
  vi.useFakeTimers();
  vi.setSystemTime((clock += 60_000));
  heard = installFakeSpeechSynthesis();
  setProjectsForSpokenNames(projects);
});

afterEach(() => {
  removeFakeLocks?.();
  removeFakeLocks = null;
  setProjectsForSpokenNames([]);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetUserPreferences();
});

// The chime is awaited before the name is scheduled, so pending promises have to run as well.
const spokenAfterChime = async (): Promise<string[]> => {
  await vi.advanceTimersByTimeAsync(400);
  return heard.map((utterance) => utterance.text);
};

/** An audio context that the browser suspended and that wakes after `wakesAfterMs`. */
const installSleepingAudioContext = (wakesAfterMs: number) => {
  const tone = { type: '', frequency: { setValueAtTime: () => {} }, connect: () => {}, start: () => {}, stop: () => {} };
  vi.stubGlobal('AudioContext', class {
    state = 'suspended';
    currentTime = 0;
    destination = {};

    resume() {
      return new Promise<void>((resolve) => {
        setTimeout(() => {
          this.state = 'running';
          resolve();
        }, wakesAfterMs);
      });
    }

    createOscillator() {
      return tone;
    }

    createGain() {
      return { gain: { setValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} }, connect: () => {} };
    }
  });
};

/** A fresh copy of the module, for a second tab or for one that reads a stubbed browser API at load. */
const loadFreshModule = async () => {
  vi.resetModules();
  const fresh = await import('@/shared/spokenSessionNames');
  fresh.setProjectsForSpokenNames(projects);
  return fresh;
};

test('says the project and session name once the chime has played', async () => {
  void playSessionNotification({ event: 'finished', sessionId: 'factory' });
  assert.equal(heard.length, 0, 'the name waits for the two-tone chime');

  assert.deepEqual(await spokenAfterChime(), ['voxkey, Factory']);
});

test('keeps the spoken name off until the user turns it on', async () => {
  resetUserPreferences();

  assert.equal(readStoredUiPreferences().speakSessionNames, false);
  void playSessionNotification({ event: 'finished', sessionId: 'factory' });
  assert.deepEqual(await spokenAfterChime(), []);
});

test('stays silent while Sound is off, because the name is part of the sound', async () => {
  setNotificationSoundEnabled(false);

  void playSessionNotification({ event: 'finished', sessionId: 'factory' });
  assert.deepEqual(await spokenAfterChime(), []);
});

test('stays silent when Sound is turned off while the name waits for the chime', async () => {
  void playSessionNotification({ event: 'finished', sessionId: 'factory' });
  await vi.advanceTimersByTimeAsync(100);
  setNotificationSoundEnabled(false);

  assert.deepEqual(await spokenAfterChime(), []);
});

test('does not start a queued name after Sound is turned off', async () => {
  vi.unstubAllGlobals();
  const speech = installQueuedFakeSpeechSynthesis();
  void playSessionNotification({ event: 'finished', sessionId: 'factory' });
  void playSessionNotification({ event: 'finished', sessionId: 'paper' });
  await vi.advanceTimersByTimeAsync(400);

  speech.startNext();
  setNotificationSoundEnabled(false);
  speech.startNext();

  assert.deepEqual(speech.heard.map((utterance) => utterance.text), ['voxkey, Factory']);
});

test('keeps a recent name that waits behind one that has grown old', async () => {
  vi.unstubAllGlobals();
  const speech = installQueuedFakeSpeechSynthesis();
  void playSessionNotification({ event: 'finished', sessionId: 'factory' });
  await vi.advanceTimersByTimeAsync(1500);
  void playSessionNotification({ event: 'finished', sessionId: 'paper' });
  await vi.advanceTimersByTimeAsync(700);

  // Factory reaches the front of the browser's queue 2.2 s after its event.
  speech.startNext();
  speech.startNext();

  assert.deepEqual(speech.heard.map((utterance) => utterance.text), ['voxkey, Factory', 'olapevolve, Paper']);
});

test('drops a waiting name when the project list is withdrawn', async () => {
  void playSessionNotification({ event: 'finished', sessionId: 'factory' });
  await vi.advanceTimersByTimeAsync(100);
  setProjectsForSpokenNames([]);

  assert.deepEqual(await spokenAfterChime(), []);
});

test('does not repeat an event of a session that was just announced', async () => {
  void playSessionNotification({ event: 'attention', sessionId: 'factory' });
  void playSessionNotification({ event: 'attention', sessionId: 'factory' });
  void playSessionNotification({ event: 'attention', sessionId: 'paper' });
  assert.deepEqual(await spokenAfterChime(), ['voxkey, Factory', 'olapevolve, Paper']);

  await vi.advanceTimersByTimeAsync(6000);
  void playSessionNotification({ event: 'attention', sessionId: 'factory' });
  assert.deepEqual(await spokenAfterChime(), ['voxkey, Factory', 'olapevolve, Paper', 'voxkey, Factory']);
});

test('announces a finished run right after the same session asked for approval', async () => {
  void playSessionNotification({ event: 'attention', sessionId: 'factory' });
  void playSessionNotification({ event: 'finished', sessionId: 'factory' });

  assert.deepEqual(await spokenAfterChime(), ['voxkey, Factory', 'voxkey, Factory']);
});

test('a clock that moved back does not silence the next name', async () => {
  void playSessionNotification({ event: 'finished', sessionId: 'factory' });
  assert.deepEqual(await spokenAfterChime(), ['voxkey, Factory']);

  vi.setSystemTime(Date.now() - 60_000);
  void playSessionNotification({ event: 'finished', sessionId: 'factory' });
  assert.deepEqual(await spokenAfterChime(), ['voxkey, Factory', 'voxkey, Factory']);
});

test('shortens a first-prompt name to six words without markdown or links', async () => {
  void playSessionNotification({ event: 'finished', sessionId: 'first-prompt' });
  void playSessionNotification({ event: 'finished', sessionId: 'with-link' });

  assert.deepEqual(await spokenAfterChime(), [
    'voxkey, Review Pending Pull Requests in CapEvolve',
    'voxkey, look at the PR that bob',
  ]);
});

test('shortens a name in Chinese, which has no spaces, to six words', async () => {
  void playSessionNotification({ event: 'finished', sessionId: 'chinese' });

  assert.deepEqual(await spokenAfterChime(), ['voxkey, 请检查所有打开的拉']);
});

test('says only the project name for an unnamed session or a name the project shares', async () => {
  void playSessionNotification({ event: 'finished', sessionId: 'untitled' });
  void playSessionNotification({ event: 'finished', sessionId: 'same-name' });

  assert.deepEqual(await spokenAfterChime(), ['voxkey', 'voxkey']);
});

test('announces two sessions whose spoken names are the same', async () => {
  void playSessionNotification({ event: 'finished', sessionId: 'untitled' });
  void playSessionNotification({ event: 'finished', sessionId: 'untitled-2' });

  assert.deepEqual(await spokenAfterChime(), ['voxkey', 'voxkey'], 'each session that needs the user is announced');
});

test('lets only one of several open tabs speak, through a shared Web Lock', async () => {
  removeFakeLocks = installFakeLocks();
  const otherTab = await loadFreshModule();

  void otherTab.playSessionNotification({ event: 'finished', sessionId: 'factory' });
  void playSessionNotification({ event: 'finished', sessionId: 'factory' });

  assert.deepEqual(await spokenAfterChime(), ['voxkey, Factory']);
});

test('leaves the name to other tabs when this tab was never clicked, since it cannot speak', async () => {
  Object.defineProperty(navigator, 'userActivation', { value: { hasBeenActive: false }, configurable: true });
  try {
    void playSessionNotification({ event: 'finished', sessionId: 'factory' });

    assert.deepEqual(await spokenAfterChime(), []);
  } finally {
    delete (navigator as { userActivation?: unknown }).userActivation;
  }
});

test('speaks in this tab when the browser refuses the lock request', async () => {
  Object.defineProperty(navigator, 'locks', {
    value: { request: () => Promise.reject(new Error('SecurityError')) },
    configurable: true,
  });
  removeFakeLocks = () => {
    delete (navigator as { locks?: unknown }).locks;
  };

  void playSessionNotification({ event: 'finished', sessionId: 'factory' });

  assert.deepEqual(await spokenAfterChime(), ['voxkey, Factory']);
});

test('waits for a sleeping audio context, so the name never overlaps the chime', async () => {
  installSleepingAudioContext(300);
  const withAudio = await loadFreshModule();

  void withAudio.playSessionNotification({ event: 'finished', sessionId: 'factory' });
  await vi.advanceTimersByTimeAsync(400);
  assert.equal(heard.length, 0, 'the chime has only just started');

  await vi.advanceTimersByTimeAsync(400);
  assert.deepEqual(heard.map((utterance) => utterance.text), ['voxkey, Factory']);
});

test('drops a name that would come long after its event', async () => {
  // Until the first click after a reload, the browser keeps the audio context asleep.
  installSleepingAudioContext(60_000);
  const withAudio = await loadFreshModule();

  void withAudio.playSessionNotification({ event: 'finished', sessionId: 'factory' });
  await vi.advanceTimersByTimeAsync(61_000);

  assert.deepEqual(heard, []);
});

test('drops a name that could start only after the late limit', async () => {
  // The chime starts in time, but the wait for it would end past the limit.
  installSleepingAudioContext(1900);
  const withAudio = await loadFreshModule();

  void withAudio.playSessionNotification({ event: 'finished', sessionId: 'factory' });
  await vi.advanceTimersByTimeAsync(2600);

  assert.deepEqual(heard, []);
});

test('stays silent for a session the sidebar has not loaded, or without a session id', async () => {
  void playSessionNotification({ event: 'finished', sessionId: 'not-loaded' });
  void playSessionNotification({ event: 'finished' });

  assert.deepEqual(await spokenAfterChime(), []);
});

test('picks the voice from the alphabet of the name', async () => {
  void playSessionNotification({ event: 'finished', sessionId: 'hebrew' });
  void playSessionNotification({ event: 'finished', sessionId: 'arabic' });
  void playSessionNotification({ event: 'finished', sessionId: 'cyrillic-arabic-digit' });
  void playSessionNotification({ event: 'finished', sessionId: 'paper' });
  await spokenAfterChime();

  // An Arabic-Indic digit alone does not make a name Arabic; a name in Latin letters
  // leaves the choice to the browser's default voice.
  assert.deepEqual(heard.map((utterance) => utterance.lang), ['he', 'ar', 'ru', '']);
});

test('reads Chinese characters in the UI language when that language writes them', async () => {
  void playSessionNotification({ event: 'finished', sessionId: 'kanji' });
  await spokenAfterChime();
  // i18next may wait on timers while it switches, so switch on the real clock.
  vi.useRealTimers();
  await i18next.changeLanguage('ja');
  vi.useFakeTimers();
  vi.setSystemTime((clock += 60_000));
  try {
    void playSessionNotification({ event: 'finished', sessionId: 'kanji' });
    await spokenAfterChime();

    assert.deepEqual(heard.map((utterance) => utterance.lang), ['zh', 'ja']);
  } finally {
    vi.useRealTimers();
    await i18next.changeLanguage('en');
  }
});

test('logs when the browser refuses to speak', async () => {
  vi.unstubAllGlobals();
  installFakeSpeechSynthesis({ refuse: true });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

  void playSessionNotification({ event: 'finished', sessionId: 'factory' });
  await vi.advanceTimersByTimeAsync(400);

  assert.equal(warn.mock.calls.length, 1);
  assert.match(String(warn.mock.calls[0]), /not-allowed/);
});

test('does nothing in a browser without speech synthesis', async () => {
  vi.stubGlobal('speechSynthesis', undefined);

  // Neither call may throw.
  await playSessionNotification({ event: 'finished', sessionId: 'factory' });
  await vi.advanceTimersByTimeAsync(400);
});
