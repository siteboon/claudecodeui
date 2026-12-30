import { vi } from 'vitest';

/** One utterance the stand-in started speaking: its text and the language it was given. */
export type HeardUtterance = { text: string; lang: string };

type FakeUtterance = {
  text: string;
  lang: string;
  onstart: (() => void) | null;
  onerror: ((event: { error: string }) => void) | null;
};

/** Installs the utterance class both stand-ins use; it only holds what the code sets on it. */
const stubUtteranceClass = () => {
  vi.stubGlobal('SpeechSynthesisUtterance', class {
    text: string;
    lang = '';
    onstart: FakeUtterance['onstart'] = null;
    onerror: FakeUtterance['onerror'] = null;

    constructor(text: string) {
      this.text = text;
    }
  });
};

/**
 * Installs a recording stand-in for the browser's speech synthesis, which jsdom
 * does not have, and returns the list it fills in speaking order. Each utterance
 * starts at once. With `refuse`, it rejects every utterance the way Chrome does
 * before the first user interaction: through the utterance's error event, not by
 * throwing. Undo it with `vi.unstubAllGlobals()`.
 */
export const installFakeSpeechSynthesis = ({ refuse = false } = {}): HeardUtterance[] => {
  const heard: HeardUtterance[] = [];
  let cancelled = false;

  stubUtteranceClass();
  vi.stubGlobal('speechSynthesis', {
    speak: (utterance: FakeUtterance) => {
      if (refuse) {
        utterance.onerror?.({ error: 'not-allowed' });
        return;
      }
      cancelled = false;
      utterance.onstart?.();
      if (!cancelled) {
        heard.push({ text: utterance.text, lang: utterance.lang });
      }
    },
    cancel: () => {
      cancelled = true;
    },
  });

  return heard;
};

/**
 * Like `installFakeSpeechSynthesis`, but utterances wait in a queue, and the next
 * one starts only when the test calls `startNext`, the way a browser starts it
 * after the current one ends. `cancel` empties the queue and stops the utterance
 * that is starting.
 */
export const installQueuedFakeSpeechSynthesis = (): { heard: HeardUtterance[]; startNext: () => void } => {
  const heard: HeardUtterance[] = [];
  const queue: FakeUtterance[] = [];
  let cancelled = false;

  stubUtteranceClass();
  vi.stubGlobal('speechSynthesis', {
    speak: (utterance: FakeUtterance) => {
      queue.push(utterance);
    },
    cancel: () => {
      cancelled = true;
      queue.length = 0;
    },
  });

  const startNext = () => {
    const utterance = queue.shift();
    if (!utterance) {
      return;
    }
    cancelled = false;
    utterance.onstart?.();
    if (!cancelled) {
      heard.push({ text: utterance.text, lang: utterance.lang });
    }
  };

  return { heard, startNext };
};

/**
 * Installs a stand-in for the browser's Web Locks API, which jsdom does not have.
 * Like the browser's lock manager it is shared by every copy of a module, so two
 * module copies behave like two tabs of one browser. Returns its removal.
 */
export const installFakeLocks = (): (() => void) => {
  const held = new Set<string>();
  const locks = {
    request: async (name: string, _options: { ifAvailable?: boolean }, callback: (lock: { name: string } | null) => unknown) => {
      if (held.has(name)) {
        return callback(null);
      }
      held.add(name);
      try {
        return await callback({ name });
      } finally {
        held.delete(name);
      }
    },
  };

  Object.defineProperty(navigator, 'locks', { value: locks, configurable: true });
  return () => {
    delete (navigator as { locks?: unknown }).locks;
  };
};
