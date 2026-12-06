import { clsx, type ClassValue } from 'clsx';
import type { i18n as I18n } from 'i18next';
import { twMerge } from 'tailwind-merge';

import { MCP_ELICITATION_TOOL_NAME, PLUGIN_TRANSLATION_KEYS } from '@/shared/constants';
import type { ChatMessage, Plugin, Project, ProjectSession, QuickSettingsTab, ResponseKind, ServerEvent, SessionReadPosition, SlashCommand } from '@/shared/types';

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

// ---------------------------

//----------------- TRANSCRIPT RESPONSE CLASSIFICATION ------------

/**
 * Used by chat and the session list to recognize the same actionable questions
 * and answers. A caller may promote unlabelled prose only at a completed turn
 * boundary. Commentary, CLI output and nested agent activity never qualify.
 */
export function classifyResponse(message: ServerEvent, turnComplete = false): ResponseKind | undefined {
  if (message.parentToolUseId || message.compact || message.contextCleared || message.isCompactSummary
    || message.isLocalCommand || message.isLocalCommandStdout) return undefined;

  if (message.kind === 'tool_use' || message.kind === 'permission_request') {
    const name = message.toolName;
    if (name === 'AskUserQuestion' || name === 'request_user_input' || name === 'request_user_input_async'
      || name === MCP_ELICITATION_TOOL_NAME || (name === 'ExitPlanMode' && message.kind === 'permission_request')) {
      return 'question';
    }
    return undefined;
  }

  if (message.kind !== 'text' || message.role !== 'assistant'
    || typeof message.content !== 'string' || !message.content.trim()) return undefined;

  if (message.responsePhase === 'final_answer' || (message.responsePhase == null && turnComplete)) {
    return 'answer';
  }
  return undefined;
}

// ---------------------------

//----------------- SESSION READ POSITION ------------

const readPositionKey = (sessionId: string) => `cloudcli:session-read:v1:${sessionId}`;
const MAX_LIVE_HISTORY_DRIFT_MS = 30_000;

// Storage can be disabled or full. Keep progress for the lifetime of this page in that case.
const unsavedReadPositions = new Map<string, SessionReadPosition>();

/** Gets the last acknowledged response, or the beginning of an unattended session update. */
export function getSessionReadPosition(sessionId: string): SessionReadPosition | null {
  const fallback = unsavedReadPositions.get(sessionId) ?? null;
  try {
    const stored = JSON.parse(localStorage.getItem(readPositionKey(sessionId)) ?? 'null');
    if (!stored || !Number.isFinite(stored.throughTime)) return fallback;
    if (fallback && (fallback.throughTime > stored.throughTime
      || (fallback.throughTime === stored.throughTime && (fallback.tie ?? 0) > (stored.tie ?? 0)))) return fallback;
    return stored as SessionReadPosition;
  } catch {
    return fallback;
  }
}

function saveReadPosition(sessionId: string, position: SessionReadPosition) {
  try {
    localStorage.setItem(readPositionKey(sessionId), JSON.stringify(position));
    unsavedReadPositions.delete(sessionId);
  } catch {
    unsavedReadPositions.set(sessionId, position);
  }
}

/** Establishes the earliest possible unread boundary before the existing attention dot gets cleared. */
export function startSessionReadTracking(sessionId: string, throughTime: number): void {
  if (sessionId && Number.isFinite(throughTime) && !getSessionReadPosition(sessionId)) {
    saveReadPosition(sessionId, { throughTime });
  }
}

/** Only classified answers and questions advance the reader past an actionable response. */
function isUnreadResponse(message: ChatMessage): boolean {
  return message.responseKind === 'answer' || message.responseKind === 'question';
}

const responseTime = (message: ChatMessage): number => new Date(message.timestamp).getTime();

// Never put reply text or question parameters into browser storage. Keep a small
// content signature for providers whose live and history projections carry different ids.
function textSignature(value: string): string {
  const text = value.trim();
  let hash = 2166136261;
  for (let offset = 0; offset < text.length; offset++) {
    hash = Math.imul(hash ^ text.charCodeAt(offset), 16777619);
  }
  return `${text.length}-${hash >>> 0}`;
}

const responseFingerprint = (message: ChatMessage) =>
  `${message.responseKind}:${textSignature(message.content || JSON.stringify(message.toolInput ?? ''))}`;

function precedingTurn(messages: ChatMessage[], index: number): string | undefined {
  for (let i = index - 1; i >= 0; i--) {
    const row = messages[i];
    if (row.type === 'user' && !row.sideQuestion && !row.isLocalCommand) {
      return textSignature(row.content ?? '');
    }
  }
}

// Match the exact displayed row first. A timestamp by itself cannot distinguish
// multiple responses emitted in the same millisecond. Matching the closest
// equivalent row also survives providers replacing a live row with its on-disk copy.
function findReadAnchor(messages: ChatMessage[], position: SessionReadPosition): number {
  if (!position.fingerprint && !position.responseId) return -1;
  let nearest = -1;
  let nearestDistance = Infinity;
  let tiedResponse = 0;
  for (let i = 0; i < messages.length; i++) {
    const row = messages[i];
    if (!isUnreadResponse(row)) continue;
    if (position.responseId && row.responseId === position.responseId) return i;
    const time = responseTime(row);
    const distance = Math.abs(time - position.throughTime);
    const ordinal = distance === 0 ? ++tiedResponse : 0;
    if (distance > MAX_LIVE_HISTORY_DRIFT_MS || distance > nearestDistance) continue;
    if (position.responseId && row.responseId && position.responseId !== row.responseId) continue;
    if (responseFingerprint(row) !== position.fingerprint) continue;
    if (distance === 0 && ordinal === position.tie) {
      nearest = i;
      nearestDistance = 0;
      continue;
    }
    // With no shared id or clock, identical short replies in a later turn must
    // not retire an unread answer merely because both contain the same words.
    if (distance && (!position.turnFingerprint || precedingTurn(messages, i) !== position.turnFingerprint)) continue;
    if (distance < nearestDistance) {
      nearest = i;
      nearestDistance = distance;
    }
  }
  return nearest;
}

/** Finds the earliest eligible row after the saved position; returns -1 when the loaded transcript has none. */
export function findFirstUnreadResponse(messages: ChatMessage[], position: SessionReadPosition): number {
  const anchorIndex = findReadAnchor(messages, position);
  return messages.findIndex((row, index) =>
    isUnreadResponse(row) && (anchorIndex >= 0 ? index > anchorIndex : responseTime(row) > position.throughTime),
  );
}

/** Whether unseen responses could precede this page; caller checks whether the server has older pages left. */
export function readPositionNeedsOlderMessages(messages: ChatMessage[], position: SessionReadPosition): boolean {
  if (findReadAnchor(messages, position) >= 0) return false;
  const oldest = messages.find((row) => Number.isFinite(responseTime(row)));
  return !oldest || responseTime(oldest) > position.throughTime
    || (responseTime(oldest) === position.throughTime && Boolean(position.responseId || position.fingerprint));
}

/** Monotonically acknowledges visible responses. On an ordinary first visit, the loaded tail establishes a baseline. */
export function markResponsesRead(sessionId: string, messages: ChatMessage[], throughIndex: number): void {
  if (!sessionId) return;
  const previous = getSessionReadPosition(sessionId);
  const limit = Math.min(throughIndex, messages.length - 1);
  const previousIndex = previous ? findReadAnchor(messages, previous) : -1;
  let index = limit;
  while (index >= 0 && !isUnreadResponse(messages[index])) index--;
  if (index < 0) {
    if (!previous) {
      const time = limit >= 0 ? responseTime(messages[limit]) : Date.now();
      startSessionReadTracking(sessionId, Number.isFinite(time) ? time : Date.now());
    }
    return;
  }
  if (index <= previousIndex) return;
  const message = messages[index];
  const throughTime = responseTime(message);
  if (!Number.isFinite(throughTime)) return;
  const previousTime = previous?.highWaterTime ?? previous?.throughTime ?? -Infinity;
  // Live events and persisted history can use different clocks. Once the
  // previous response is located, transcript order takes precedence.
  if (previousIndex < 0 && (throughTime < previousTime || throughTime === previous?.highWaterTime)) return;
  let tie = 1;
  for (let i = index - 1; i >= 0 && responseTime(messages[i]) === throughTime; i--) {
    if (isUnreadResponse(messages[i])) tie++;
  }
  if (previousIndex < 0 && previous && throughTime === previous.throughTime && tie <= (previous.tie ?? 0)) return;
  saveReadPosition(sessionId, {
    throughTime,
    highWaterTime: previousTime > throughTime ? previousTime : undefined,
    responseId: typeof message.responseId === 'string' ? message.responseId : undefined,
    fingerprint: responseFingerprint(message),
    turnFingerprint: precedingTurn(messages, index),
    tie,
  });
}
