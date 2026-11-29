import { clsx, type ClassValue } from 'clsx';
import type { i18n as I18n } from 'i18next';
import { twMerge } from 'tailwind-merge';

import { PLUGIN_TRANSLATION_KEYS } from '@/shared/constants';
import type { Plugin, Project, ProjectSession, QuickSettingsTab, SlashCommand } from '@/shared/types';

//----------------- DEPLOYMENT MODE ------------

/**
 * Indicates whether the app runs in Platform mode (hosted) or OSS mode (self-hosted).
 * Read it to hide or gate features that only exist in one of the two deployments.
 */
export const IS_PLATFORM = import.meta.env?.VITE_IS_PLATFORM === 'true';

// ---------------------------

//----------------- TAILWIND CLASS COMPOSITION ------------

/**
 * Merges conditional class names and resolves conflicting Tailwind utilities so the
 * last-specified utility wins. Use it for every className built from props or state.
 */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

// ---------------------------

//----------------- CLIPBOARD ------------

/**
 * Copies text with `document.execCommand`, the only path that works in browsers or
 * contexts where the async Clipboard API is unavailable. Private to `copyTextToClipboard`.
 */
function fallbackCopyToClipboard(text: string): boolean {
  if (!text || typeof document === 'undefined') {
    return false;
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';

  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();

  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  } finally {
    document.body.removeChild(textarea);
  }

  return copied;
}

/**
 * Copies text to the clipboard, falling back to a hidden textarea when the Clipboard API
 * is blocked. Resolves to whether the copy succeeded so callers can show copied feedback.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) {
    return false;
  }

  let copied = false;

  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      copied = true;
    }
  } catch {
    copied = false;
  }

  if (!copied) {
    copied = fallbackCopyToClipboard(text);
  }

  return copied;
}

/**
 * Saves a blob through the browser's download flow under `fileName`. The name
 * goes to the anchor's `download` attribute as-is, so non-ASCII names survive.
 */
export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');

  anchor.href = url;
  anchor.download = fileName;

  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);

  // Revoking in the same task can cancel the download in Firefox and Safari,
  // which read the object URL after click() returns.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

// ---------------------------

//----------------- NOTIFICATION SOUND ------------

/** localStorage key holding the user's completion-sound preference. Private to the sound helpers. */
const NOTIFICATION_SOUND_ENABLED_STORAGE_KEY = 'notificationSoundEnabled';

/** The browser's AudioContext constructor, including the webkit-prefixed fallback; undefined outside a browser. */
const AudioContextConstructor =
  typeof window !== 'undefined'
    ? window.AudioContext || (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    : undefined;

/** Lazily created and reused, because browsers cap how many AudioContexts a page may open. */
let audioContext: AudioContext | null = null;

/** Reports whether the user has left completion sounds on; defaults to on when unset. */
export const isNotificationSoundEnabled = (): boolean => {
  if (typeof localStorage === 'undefined') {
    return true;
  }

  return localStorage.getItem(NOTIFICATION_SOUND_ENABLED_STORAGE_KEY) !== 'false';
};

/** Persists the user's completion-sound preference; call it from settings toggles. */
export const setNotificationSoundEnabled = (enabled: boolean): void => {
  if (typeof localStorage === 'undefined') {
    return;
  }

  localStorage.setItem(NOTIFICATION_SOUND_ENABLED_STORAGE_KEY, String(enabled));
};

/** Returns the shared AudioContext, creating it on first use. Private to the sound helpers. */
const getAudioContext = (): AudioContext | null => {
  if (!AudioContextConstructor) {
    return null;
  }

  if (!audioContext) {
    audioContext = new AudioContextConstructor();
  }

  return audioContext;
};

/** Schedules one synthesized sine tone on the shared context. Private to `playNotificationSound`. */
const playTone = (
  context: AudioContext,
  frequency: number,
  startsAt: number,
  duration: number,
  peakVolume: number,
): void => {
  const oscillator = context.createOscillator();
  const gain = context.createGain();

  oscillator.type = 'sine';
  oscillator.frequency.setValueAtTime(frequency, startsAt);

  // Shape the volume so the synthesized tone starts and stops cleanly.
  gain.gain.setValueAtTime(0.0001, startsAt);
  gain.gain.exponentialRampToValueAtTime(peakVolume, startsAt + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, startsAt + duration);

  oscillator.connect(gain);
  gain.connect(context.destination);
  oscillator.start(startsAt);
  oscillator.stop(startsAt + duration + 0.02);
};

/**
 * Plays the two-tone notification chime, honouring the user's preference unless `force`
 * is set (settings previews pass `force` so the user can hear the sound while it is off).
 */
export const playNotificationSound = async ({ force = false } = {}): Promise<void> => {
  if (!force && !isNotificationSoundEnabled()) {
    return;
  }

  const context = getAudioContext();
  if (!context) {
    return;
  }

  try {
    if (context.state === 'suspended') {
      await context.resume();
    }

    const now = context.currentTime;
    playTone(context, 740, now, 0.12, 0.075);
    playTone(context, 988, now + 0.11, 0.16, 0.06);
  } catch (error) {
    // Browsers may block audio until the page receives a user gesture.
    console.warn('Unable to play notification sound:', error);
  }
};

/** Plays the chime for a finished assistant turn; named for the chat call site it serves. */
export const playChatCompletionSound = (options = {}): Promise<void> => playNotificationSound(options);

// ---------------------------

//----------------- DOCUMENT TITLE ------------

/** Browser tab title shown when no project or session is selected. Private to the title helpers. */
const DEFAULT_PAGE_TITLE = 'CloudCLI UI';

/**
 * Reads a session's own name: the persisted `summary` (the custom name the sessions API
 * returns for every provider, Cursor included), else the `name` a Cursor session object
 * may carry locally, else ''. Used by `getSessionTitle` and by the spoken session name,
 * which says nothing in place of a placeholder.
 */
export const getSessionOwnName = (session: ProjectSession): string =>
  (session.summary as string) || (session.name as string) || '';

/**
 * Resolves the human-readable label for a session: its own name (`getSessionOwnName`),
 * else the provider's placeholder. Reads the same fields in the same order as the
 * sidebar row, so the header, document title and sidebar never disagree about a
 * session's name.
 */
export const getSessionTitle = (session: ProjectSession): string => {
  const title = getSessionOwnName(session);
  if (session.__provider === 'cursor') {
    return title || 'Untitled Session';
  }

  return title || 'New Session';
};

/**
 * Builds the browser tab title for the current selection: the session title when one is
 * open, otherwise the project name, otherwise the app name.
 */
export const getPageTitle = (
  selectedProject: Project | null,
  selectedSession: ProjectSession | null,
): string => {
  if (selectedSession) {
    return getSessionTitle(selectedSession);
  }

  const displayName = selectedProject?.displayName?.trim();
  return displayName ? `${displayName} - ${DEFAULT_PAGE_TITLE}` : DEFAULT_PAGE_TITLE;
};

/** Tab-title prefix shown when a run finished while the user was elsewhere. */
const COMPLETION_TITLE_INDICATOR = '[Done]';
/**
 * A run that stopped to ask the user something is not "done" — it is blocked.
 * The two states share the clear-on-return behaviour but must not share a
 * label, or the tab would claim a finished run while it waits.
 */
const ATTENTION_TITLE_INDICATOR = '[Action required]';
const TITLE_INDICATORS = [ATTENTION_TITLE_INDICATOR, COMPLETION_TITLE_INDICATOR];
const TITLE_INDICATOR_CLEAR_DELAY_MS = 2000;

let clearTimer: number | null = null;
let returnListenersAttached = false;
/**
 * Whether any session currently has an unanswered attention request.
 * Tracked alongside `document.title` so an unrelated run's completion cue never
 * replaces an active or still-waiting `[Action required]` tab marker with `[Done]`.
 */
let hasPendingAttentionState = false;

/** The indicator currently prefixed to the title, or null when the title is plain. */
const indicatorPrefixOf = (title: string): string | null => {
  const indicator = TITLE_INDICATORS.find((candidate) => title.startsWith(`${candidate} `));
  return indicator ? `${indicator} ` : null;
};

/** Removes any indicator prefix, leaving the page's own title. */
const stripIndicator = (title: string): string => {
  const prefix = indicatorPrefixOf(title);
  return prefix ? title.slice(prefix.length) : title;
};

/** Whether the tab is both visible and focused; the chat's alerts and the session-attention provider use it differently. */
export const isPageActive = (): boolean => (
  document.visibilityState === 'visible' && document.hasFocus()
);

const removeReturnListeners = (): void => {
  if (!returnListenersAttached || typeof window === 'undefined') {
    return;
  }

  document.removeEventListener('visibilitychange', handleUserReturn);
  window.removeEventListener('focus', handleUserReturn, true);
  window.removeEventListener('click', handleUserReturn, true);
  returnListenersAttached = false;
};

/** Puts the title back the way the workspace left it and drops every indicator listener. */
const clearTitleIndicator = (): void => {
  if (clearTimer !== null) {
    window.clearTimeout(clearTimer);
    clearTimer = null;
  }

  removeReturnListeners();
  removePageInactiveListener();

  if (indicatorPrefixOf(document.title)) {
    document.title = stripIndicator(document.title);
  }
};

const removePageInactiveListener = (): void => {
  document.removeEventListener('visibilitychange', handlePageInactive);
};

/** Clears the indicator a moment after the user comes back, so a glance is enough to read it. */
const scheduleClear = (): void => {
  if (clearTimer !== null) {
    window.clearTimeout(clearTimer);
  }

  clearTimer = window.setTimeout(() => {
    clearTitleIndicator();
  }, TITLE_INDICATOR_CLEAR_DELAY_MS);

  removePageInactiveListener();
  document.addEventListener('visibilitychange', handlePageInactive, { once: true });
};

function handleUserReturn(): void {
  if (!isPageActive()) {
    return;
  }

  // Background completions keep the marker indefinitely. A tab click normally
  // surfaces as visibility/focus, while an in-page click is a useful fallback.
  scheduleClear();
}

function handlePageInactive(): void {
  if (document.visibilityState !== 'hidden') {
    return;
  }

  if (clearTimer !== null) {
    window.clearTimeout(clearTimer);
    clearTimer = null;
  }

  if (!returnListenersAttached) {
    document.addEventListener('visibilitychange', handleUserReturn);
    window.addEventListener('focus', handleUserReturn, true);
    window.addEventListener('click', handleUserReturn, true);
    returnListenersAttached = true;
  }
}

/** Prefixes the tab title, keeping it until the user returns to the tab. */
const showTitleIndicator = (indicator: string): void => {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return;
  }

  const currentPrefix = indicatorPrefixOf(document.title);
  if (
    indicator === COMPLETION_TITLE_INDICATOR
    && (hasPendingAttentionState || currentPrefix === `${ATTENTION_TITLE_INDICATOR} `)
  ) {
    // Keep pending attention ahead of unrelated completions. If a backgrounded
    // tab's title was refreshed without the prefix while a request still waits,
    // restore `[Action required]` rather than reporting `[Done]`.
    if (!isPageActive() && currentPrefix !== `${ATTENTION_TITLE_INDICATOR} `) {
      showTitleIndicator(ATTENTION_TITLE_INDICATOR);
    }
    return;
  }

  const baseTitle = stripIndicator(document.title || 'CloudCLI UI');
  document.title = `${indicator} ${baseTitle}`;

  if (isPageActive()) {
    scheduleClear();
    return;
  }

  if (clearTimer !== null) {
    window.clearTimeout(clearTimer);
    clearTimer = null;
  }

  if (!returnListenersAttached) {
    document.addEventListener('visibilitychange', handleUserReturn);
    window.addEventListener('focus', handleUserReturn, true);
    window.addEventListener('click', handleUserReturn, true);
    returnListenersAttached = true;
  }
};

/**
 * Syncs whether any session still awaits user input so completion title cues
 * never overwrite pending attention, and clears an active attention prefix once
 * all waiting requests are answered.
 */
export const setPendingAttentionTitleState = (
  hasPending: boolean,
  { clearActiveIndicator = false }: { clearActiveIndicator?: boolean } = {},
): void => {
  const wasPending = hasPendingAttentionState;
  hasPendingAttentionState = hasPending;

  if (
    clearActiveIndicator
    && wasPending
    && !hasPending
    && typeof document !== 'undefined'
    && indicatorPrefixOf(document.title) === `${ATTENTION_TITLE_INDICATOR} `
  ) {
    clearTitleIndicator();
  }
};

/** A run finished: the tab says so while the user is elsewhere. */
export const showCompletionTitleIndicator = (): void => {
  showTitleIndicator(COMPLETION_TITLE_INDICATOR);
};

/** A run stopped to wait for the user, in another session or while the tab is inactive. */
export const showAttentionTitleIndicator = (): void => {
  showTitleIndicator(ATTENTION_TITLE_INDICATOR);
};

// ---------------------------

//----------------- SLASH COMMANDS ------------

/**
 * Whether a slash command is a provider skill (as opposed to a built-in or a
 * custom `.md` command). Skills are mapped with `type: 'skill'`; the metadata
 * check catches entries that only carry the skill marker there. Used wherever
 * commands are grouped or executed differently by kind.
 */
export const isSkillCommand = (command: SlashCommand): boolean =>
  command.type === 'skill' || command.metadata?.type === 'skill';

// ---------------------------

//----------------- QUICK SETTINGS PANEL ------------

/** DOM id of a quick settings tab button; pairs with `getQuickSettingsTabPanelId` for aria-controls / aria-labelledby. */
export const getQuickSettingsTabId = (tab: QuickSettingsTab): string => `quick-settings-tab-${tab}`;

/** DOM id of the tabpanel a quick settings tab controls; pairs with `getQuickSettingsTabId`. */
export const getQuickSettingsTabPanelId = (tab: QuickSettingsTab): string => `quick-settings-tabpanel-${tab}`;

// ---------------------------

//----------------- PLUGIN LOCALIZATION ------------

/** Resolves the settings card text and workspace tab label from the same plugin translation. */
export function getLocalizedPluginText(
  plugin: Pick<Plugin, 'name' | 'displayName' | 'description'>,
  i18n: Pick<I18n, 'resolvedLanguage' | 'language' | 'getFixedT'>,
) {
  const { displayName, description } = plugin;
  const locale = i18n.resolvedLanguage ?? i18n.language;
  if (locale === 'en' || !Object.prototype.hasOwnProperty.call(PLUGIN_TRANSLATION_KEYS, plugin.name)) {
    return { name: displayName, description };
  }

  const translationKey = PLUGIN_TRANSLATION_KEYS[plugin.name as keyof typeof PLUGIN_TRANSLATION_KEYS];
  const t = i18n.getFixedT(locale, 'settings', `pluginSettings.${translationKey}`);
  return {
    name: t('name', { defaultValue: displayName, fallbackLng: false }),
    description: t('description', { defaultValue: description, fallbackLng: false }),
  };
}
