import i18next from 'i18next';

import type { Project } from '@/shared/types';
import { readStoredUiPreferences } from '@/shared/uiPreferences';
import {
  getSessionOwnName,
  isNotificationSoundEnabled,
  playChatCompletionSound,
  playNotificationSound,
} from '@/shared/utils';

/**
 * Spoken session names. Every session plays the same notification chime, so with
 * many sessions open the chime alone does not say which one finished or needs
 * approval. With the option on, the browser says "<project>, <session>" after the
 * chime, using the names the sidebar shows.
 *
 * Kept apart from the sound helpers in utils.ts because it reads the UI preferences,
 * which utils.ts cannot import without an import cycle.
 */

/** Wait before a spoken name, so it follows the two-tone chime (about 0.3 s) instead of overlapping it. */
const SPOKEN_NAME_DELAY_MS = 350;

/** Most words spoken per name: a session name is often the whole first prompt. */
const SPOKEN_NAME_MAX_WORDS = 6;

/** How long one event of a session is not announced again: a reconnect replays events, and every open tab hears them. */
const SPOKEN_NAME_REPEAT_WINDOW_MS = 5000;

/**
 * How long the tab that announces an event holds its lock: the other tabs hear the same
 * event within moments. Shorter than the repeat window, so a tab's next event is never
 * blocked by its own lock.
 */
const SPOKEN_NAME_LOCK_HOLD_MS = 2000;

/** Latest a name may start after its event: a paused audio context wakes only at the next click, which can be minutes later. */
const SPOKEN_NAME_LATE_LIMIT_MS = 2000;

/**
 * The languages of the app that write each non-Latin alphabet, the usual one first; a
 * name in other letters keeps the browser's default voice. Kana is checked before Han,
 * so a Japanese name with kana is read as Japanese.
 */
const VOICE_LANGUAGES_BY_SCRIPT: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/\p{Script=Hebrew}/u, ['he']],
  // Letters only: Arabic-Indic digits also appear in names written in other alphabets.
  [/(?=\p{Script=Arabic})\p{L}/u, ['ar']],
  [/\p{Script=Cyrillic}/u, ['ru']],
  [/\p{Script=Hangul}/u, ['ko']],
  [/[\p{Script=Hiragana}\p{Script=Katakana}]/u, ['ja']],
  [/\p{Script=Han}/u, ['zh', 'ja']],
];

/** One session notification: which event it is, and the session it belongs to when the event names one. */
type SessionNotification = {
  /** `finished` for a completed run, `attention` for a tool that needs approval. */
  event: 'finished' | 'attention';
  /** The event's own session id; without one, no name is spoken. */
  sessionId?: string;
};

/**
 * The sidebar's latest project list. Chat holds only the viewed session, so the
 * projects state shares its list here, and the run end of any loaded session can be
 * named. Written by `setProjectsForSpokenNames`, read when a name is spoken.
 */
let projectsForSpokenNames: Project[] = [];

/** When this tab last announced each session event; a repeat inside the window stays silent. */
const lastAnnouncedAt = new Map<string, number>();

/** Shares the sidebar's project list; the projects state calls it when its list changes, and with [] when it goes away. */
export const setProjectsForSpokenNames = (projects: Project[]): void => {
  projectsForSpokenNames = projects;
};

/** The part of `Intl.Segmenter` used here; the project's ES2020 type library does not declare it. */
type WordSegmenterConstructor = new (locales: undefined, options: { granularity: 'word' }) => {
  segment: (text: string) => Iterable<{ segment: string; index: number; isWordLike?: boolean }>;
};

/** The browser's word segmenter, which also finds the words of Chinese and Japanese text that has no spaces; missing in older browsers. */
const WordSegmenter = (Intl as unknown as { Segmenter?: WordSegmenterConstructor }).Segmenter;

/**
 * Shortens a sidebar name into text worth speaking: markdown links become their text,
 * bare URLs and markdown symbols are dropped, and at most `SPOKEN_NAME_MAX_WORDS`
 * words remain.
 */
const toSpeakableName = (name: string): string => {
  const words = name
    .replace(/\[([^\]]*)\]\([^)\s]*\)?/g, '$1')
    .replace(/https?:\/\/\S*/g, ' ')
    .replace(/[#*`>[\]()|~_]/g, ' ')
    .split(/\s+/)
    .filter((word) => /[\p{L}\p{N}]/u.test(word));
  if (!WordSegmenter) {
    return words.slice(0, SPOKEN_NAME_MAX_WORDS).join(' ');
  }

  // Counted with the segmenter, so a Chinese or Japanese name is shortened too.
  const text = words.join(' ');
  let count = 0;
  for (const { segment, index, isWordLike } of new WordSegmenter(undefined, { granularity: 'word' }).segment(text)) {
    if (isWordLike && ++count === SPOKEN_NAME_MAX_WORDS) {
      return text.slice(0, index + segment.length);
    }
  }
  return text;
};

/**
 * "<project>, <session>" for a loaded session; the project alone when the session has
 * no name of its own or shares the project's; '' when the session is not loaded.
 */
const getSpokenSessionName = (sessionId: string): string => {
  for (const project of projectsForSpokenNames) {
    const session = project.sessions?.find((candidate) => candidate.id === sessionId);
    if (!session) {
      continue;
    }

    const projectName = toSpeakableName(project.displayName ?? '');
    const sessionName = toSpeakableName(getSessionOwnName(session));
    if (!sessionName || sessionName.toLowerCase() === projectName.toLowerCase()) {
      return projectName;
    }

    return projectName ? `${projectName}, ${sessionName}` : sessionName;
  }

  return '';
};

/**
 * The voice language for a name: the UI language when it writes the name's alphabet
 * (Chinese characters with a Japanese UI read as Japanese), else that alphabet's usual
 * language, or '' for Latin letters, which keep the browser's default voice.
 */
const getVoiceLanguage = (text: string): string => {
  const languages = VOICE_LANGUAGES_BY_SCRIPT.find(([script]) => script.test(text))?.[1];
  if (!languages) {
    return '';
  }

  const uiLanguage = i18next.language || '';
  return languages.includes(uiLanguage.split('-')[0]) ? uiLanguage : languages[0];
};

/** Reports whether a spoken name is wanted now: the chime is on, and so is the spoken name. */
const isSpokenNameWanted = (): boolean => isNotificationSoundEnabled() && readStoredUiPreferences().speakSessionNames;

/**
 * Hands `text` to the browser's speech synthesis once the chime has played.
 * `isDue` is checked at that moment, for this text only. `isAllowed` is checked when
 * the text starts, maybe after others queued before it: when it fails then, the
 * whole queue is cancelled, since a switched-off sound applies to every name.
 */
const queueSpeech = (text: string, isDue: () => boolean, isAllowed: () => boolean): void => {
  if (!text || typeof speechSynthesis === 'undefined' || typeof SpeechSynthesisUtterance === 'undefined') {
    return;
  }

  const synthesis = speechSynthesis;
  window.setTimeout(() => {
    if (!isDue()) {
      return;
    }

    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = getVoiceLanguage(text);
    utterance.onstart = () => {
      if (!isAllowed()) {
        synthesis.cancel();
      }
    };
    // Chrome refuses speech before the first user interaction through this event, not by throwing.
    utterance.onerror = (event) => {
      console.warn('Unable to speak the notification:', event.error);
    };
    // The browser queues utterances, so the names of sessions that end together never overlap.
    synthesis.speak(utterance);
  }, SPOKEN_NAME_DELAY_MS);
};

/** Says a sample name after the chime, whatever the settings; the notification settings use it to preview the voice. */
export const speakNotificationText = (text: string): void => {
  queueSpeech(text, () => true, () => true);
};

/**
 * Runs `announce` once per `key` and repeat window. This tab remembers its own
 * announcements; where the browser offers Web Locks (secure contexts), the tabs also
 * share one lock per key, so only the first tab that hears the event speaks.
 */
const announceOnce = (key: string, announce: () => void): void => {
  const now = Date.now();
  // A clock that moved back gives a negative gap, which must not silence an event.
  const isRecent = (at: number) => now - at >= 0 && now - at < SPOKEN_NAME_REPEAT_WINDOW_MS;
  const last = lastAnnouncedAt.get(key);
  if (last !== undefined && isRecent(last)) {
    return;
  }

  for (const [announcedKey, at] of lastAnnouncedAt) {
    if (!isRecent(at)) {
      lastAnnouncedAt.delete(announcedKey);
    }
  }
  lastAnnouncedAt.set(key, now);

  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (!locks) {
    announce();
    return;
  }

  locks.request(`spoken-session-name:${key}`, { ifAvailable: true }, async (lock) => {
    if (!lock) {
      return;
    }

    announce();
    // Held a moment, so tabs that hear the same event just after this one find it taken.
    await new Promise((resolve) => {
      window.setTimeout(resolve, SPOKEN_NAME_LOCK_HOLD_MS);
    });
  }).catch(() => {
    // A document the lock manager refuses, such as a sandboxed frame, still speaks for itself.
    announce();
  });
};

/**
 * Plays the notification chime for a session event, then says the session's name when
 * the user turned that on. Chat calls it wherever it plays the sound.
 */
export const playSessionNotification = async ({ event, sessionId }: SessionNotification): Promise<void> => {
  const requestedAt = Date.now();
  await (event === 'finished' ? playChatCompletionSound() : playNotificationSound());
  if (!sessionId) {
    return;
  }

  // Checked now and again when the name is handed to the browser, since the wait for
  // the chime adds to the delay; the session must still be in the shared list, which
  // is emptied when the projects state goes away.
  const isDue = () => isSpokenNameWanted()
    && Date.now() - requestedAt <= SPOKEN_NAME_LATE_LIMIT_MS
    && getSpokenSessionName(sessionId) !== '';
  if (!isDue()) {
    return;
  }

  // Chrome refuses speech in a tab that never had a click, so such a tab leaves the
  // name, and the lock that would keep other tabs silent, to a tab that can speak.
  const activation = typeof navigator === 'undefined' ? undefined : navigator.userActivation;
  if (activation && !activation.hasBeenActive) {
    return;
  }

  const text = getSpokenSessionName(sessionId);
  announceOnce(`${event}:${sessionId}`, () => queueSpeech(text, isDue, isSpokenNameWanted));
};
