import { clsx, type ClassValue } from 'clsx';
import type { i18n as I18n } from 'i18next';
import { twMerge } from 'tailwind-merge';

import { MCP_ELICITATION_TOOL_NAME, PLUGIN_TRANSLATION_KEYS } from '@/shared/constants';
import type { ChatMessage, LocalEditReadPosition, Plugin, Project, ProjectSession, QuickSettingsTab, ResponseKind, ServerEvent, SessionReadPosition, SessionReadSnapshot, SlashCommand } from '@/shared/types';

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

//----------------- DURATIONS ------------

/**
 * Writes a number of minutes in the given language, in whole hours when it divides into them:
 * "30 minutes", "2 hours". The words come from the browser, so they need no translation.
 */
export function formatMinutes(minutes: number, language: string): string {
  const isWholeHours = minutes >= 60 && minutes % 60 === 0;
  return new Intl.NumberFormat(language, {
    style: 'unit',
    unit: isWholeHours ? 'hour' : 'minute',
    unitDisplay: 'long',
    maximumFractionDigits: 0,
  }).format(isWholeHours ? minutes / 60 : minutes);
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
const pendingBaselineKey = (sessionId: string) => `cloudcli:pending-read-baseline:v1:${sessionId}`;
const MAX_LIVE_HISTORY_DRIFT_MS = 30_000;

// Storage can be disabled or full. Keep progress for the lifetime of this page in that case.
const unsavedReadPositions = new Map<string, {
  position: SessionReadPosition;
  previousStoredValue: string | null | undefined;
}>();

// An unattended visit can begin before its baseline acquires the storage lock.
const pendingReadBaselines = new Map<string, SessionReadPosition>();

/** Combines acknowledged clock bounds while keeping the chosen transcript anchor. */
function retainReadHighWater(position: SessionReadPosition, other: SessionReadPosition): SessionReadPosition {
  const highWaterTime = other.highWaterTime ?? other.throughTime;
  return highWaterTime > (position.highWaterTime ?? position.throughTime)
    ? { ...position, highWaterTime }
    : position;
}

/** Returns the stored anchor's order relative to the unsaved anchor when both can be located. */
function compareReadAnchors(
  messages: ChatMessage[] | undefined,
  stored: SessionReadPosition,
  unsaved: SessionReadPosition,
  fromHistoryStart: boolean,
): number | undefined {
  if (!messages) return undefined;
  const storedIndex = findReadAnchor(messages, stored, fromHistoryStart);
  const unsavedIndex = findReadAnchor(messages, unsaved, fromHistoryStart);
  return storedIndex >= 0 && unsavedIndex >= 0 ? storedIndex - unsavedIndex : undefined;
}

/** Confirms a failed response receipt advances a saved time-only baseline. */
function readAnchorFollowsBaseline(
  messages: ChatMessage[], receipt: SessionReadPosition, baseline: SessionReadPosition, fromHistoryStart: boolean,
): boolean {
  const index = findReadAnchor(messages, receipt, fromHistoryStart);
  return index >= 0 && responseTime(messages[index]) > (baseline.highWaterTime ?? baseline.throughTime);
}

/** Reconciles unsaved progress with storage, leaving any write to the session-locked caller. */
function readSessionReadPosition(
  sessionId: string, messages?: ChatMessage[], fromHistoryStart = false, localEdit?: LocalEditReadPosition,
) {
  const fallback = unsavedReadPositions.get(sessionId);
  let storedValue: string | null | undefined;
  let position = fallback?.position ?? pendingReadBaselines.get(sessionId) ?? null;
  if (!position) {
    try {
      // A reload can precede the queued receipt transaction. The tab-local
      // baseline protects that visit without overwriting another tab's read.
      const raw = sessionStorage.getItem(pendingBaselineKey(sessionId));
      if (raw?.trim() && Number.isFinite(Number(raw))) position = { throughTime: Number(raw) };
    } catch {
      // The tab may have restricted storage.
    }
  }
  let stored: SessionReadPosition | null = null;
  let canRetry = false;
  try {
    storedValue = localStorage.getItem(readPositionKey(sessionId));
    canRetry = Boolean(fallback && (storedValue === null || storedValue === fallback.previousStoredValue));
    try {
      const decoded: SessionReadPosition | null = JSON.parse(storedValue ?? 'null');
      if (decoded && Number.isFinite(decoded.throughTime)) {
        if (!Number.isFinite(decoded.highWaterTime)) delete decoded.highWaterTime;
        stored = decoded;
      }
    } catch {
      // A successful read can still yield a corrupt record.
    }
    if (fallback && !stored) canRetry = true;
    if (!fallback) {
      const earlierPendingBaseline = position && stored && !hasResponseIdentity(position) && !hasResponseIdentity(stored)
        && position.throughTime < stored.throughTime;
      if (!earlierPendingBaseline) position = stored ?? position;
    } else if (!canRetry && stored && !hasResponseIdentity(stored) && !hasResponseIdentity(fallback.position)) {
      if (stored.throughTime <= fallback.position.throughTime) {
        position = stored;
        unsavedReadPositions.delete(sessionId);
      } else {
        canRetry = true;
      }
    } else if (!canRetry && stored) {
      const order = compareReadAnchors(messages, stored, fallback.position, fromHistoryStart);
      // A partial transcript cannot compare clocks for two identified responses.
      const adoptStored = order === undefined
        ? !hasResponseIdentity(fallback.position) && stored.throughTime >= fallback.position.throughTime
        : order >= 0;
      if (adoptStored) {
        position = retainReadHighWater(stored, fallback.position);
        canRetry = position !== stored;
        if (canRetry) {
          unsavedReadPositions.set(sessionId, { position, previousStoredValue: storedValue });
        } else {
          unsavedReadPositions.delete(sessionId);
        }
      } else if (order !== undefined || (!hasResponseIdentity(stored) && messages
        && readAnchorFollowsBaseline(messages, fallback.position, stored, fromHistoryStart))) {
        // The loaded transcript proves the failed receipt advances storage.
        position = retainReadHighWater(fallback.position, stored);
        canRetry = true;
        if (position !== fallback.position) {
          unsavedReadPositions.set(sessionId, { ...fallback, position });
        }
      }
    }
  } catch {
    // Storage reads can fail independently of writes.
  }
  if (localEdit && (!stored || stored === position || canRetry)) {
    const projected = projectLocalEditReadPosition({ position, storedValue }, localEdit);
    if (projected === localEdit.retained) {
      // The stored cursor still names the cut suffix. Use the retained prefix
      // for this viewport without retrying or persisting the provisional cursor.
      return { position: projected, stored: null, storedValue, canRetry: false, localEditApplied: true };
    }
  }
  return { position, stored, storedValue, canRetry, localEditApplied: false };
}

/** Gets the last acknowledged response, or the beginning of an unattended session update. */
export function getSessionReadPosition(
  sessionId: string, messages?: ChatMessage[], fromHistoryStart = false, localEdit?: LocalEditReadPosition,
): SessionReadPosition | null {
  return readSessionReadPosition(sessionId, messages, fromHistoryStart, localEdit).position;
}

/** Captures a visit's effective cursor and the storage value against which it was read. */
export function getSessionReadSnapshot(sessionId: string): SessionReadSnapshot {
  const { position, storedValue } = readSessionReadPosition(sessionId);
  return { position, storedValue };
}

/** Uses an edit's provisional cursor only for the receipt captured before the cut. */
export function projectLocalEditReadPosition(snapshot: SessionReadSnapshot, edit?: LocalEditReadPosition) {
  return edit && snapshot.storedValue !== undefined && snapshot.storedValue === edit.before.storedValue
    && JSON.stringify(snapshot.position) === JSON.stringify(edit.before.position)
    ? edit.retained : snapshot.position;
}

function hasResponseIdentity(position: SessionReadPosition): boolean {
  return Boolean(position.responseId || position.fingerprint);
}

/** Whether an anonymous response was acknowledged on a page missing its prompt. */
function hasUnanchoredFingerprint(position: SessionReadPosition): boolean {
  return Boolean(position.fingerprint && !position.responseId && !position.turnFingerprint);
}

function saveReadPosition(
  sessionId: string,
  position: SessionReadPosition,
  previousStoredValue: string | null | undefined,
  persist: boolean,
) {
  if (!persist || previousStoredValue === undefined) {
    // A write may succeed even if the read failed. Wait until we can reconcile
    // with other tabs before persisting this position.
    unsavedReadPositions.set(sessionId, {
      position,
      previousStoredValue: previousStoredValue === undefined
        ? unsavedReadPositions.get(sessionId)?.previousStoredValue : previousStoredValue,
    });
    return;
  }
  try {
    localStorage.setItem(readPositionKey(sessionId), JSON.stringify(position));
    unsavedReadPositions.delete(sessionId);
  } catch {
    unsavedReadPositions.set(sessionId, { position, previousStoredValue });
    return;
  }
  try {
    sessionStorage.removeItem(pendingBaselineKey(sessionId));
  } catch {
    // The saved shared receipt is usable even with restricted tab storage.
  }
}

// Every shared receipt writer uses the same IndexedDB transaction lock.
let readReceiptConnection: { factory: IDBFactory; database: IDBDatabase } | undefined;

/** Re-reads and writes the receipt while holding the origin's receipt store transaction. */
function updateSessionReadPosition(sessionId: string, update: (persist: boolean) => void): void {
  let started = false;
  const apply = (persist: boolean) => {
    if (started) return;
    started = true;
    update(persist);
  };
  const keepTabLocal = () => apply(false);
  const runReceiptTransaction = (database: IDBDatabase) => {
    if (started) return;
    try {
      const transaction = database.transaction('locks', 'readwrite');
      transaction.onabort = keepTabLocal;
      transaction.onerror = keepTabLocal;
      transaction.objectStore('locks').get(sessionId).onsuccess = () => apply(true);
    } catch {
      if (readReceiptConnection?.database === database) readReceiptConnection = undefined;
      database.close();
      keepTabLocal();
    }
  };

  try {
    const factory = globalThis.indexedDB;
    if (!factory) return keepTabLocal();
    if (readReceiptConnection?.factory === factory) return runReceiptTransaction(readReceiptConnection.database);
    const opening = factory.open('cloudcli-read-receipt-locks', 1);
    opening.onupgradeneeded = () => { opening.result.createObjectStore('locks'); };
    opening.onerror = keepTabLocal;
    opening.onblocked = keepTabLocal;
    opening.onsuccess = () => {
      const database = opening.result;
      const existing = readReceiptConnection;
      if (existing?.factory === factory && existing.database !== database) {
        database.close();
        runReceiptTransaction(existing.database);
        return;
      }
      readReceiptConnection = { factory, database };
      const invalidate = () => {
        if (readReceiptConnection?.database === database) readReceiptConnection = undefined;
      };
      database.onclose = invalidate;
      database.onversionchange = () => {
        invalidate();
        database.close();
      };
      runReceiptTransaction(database);
    };
  } catch {
    keepTabLocal();
  }
}

/** Establishes the earliest possible unread boundary before the existing attention dot gets cleared. */
export function startSessionReadTracking(sessionId: string, throughTime: number): void {
  if (!sessionId || !Number.isFinite(throughTime)) return;
  if (!getSessionReadPosition(sessionId)) {
    pendingReadBaselines.set(sessionId, { throughTime });
    try {
      sessionStorage.setItem(pendingBaselineKey(sessionId), String(throughTime));
    } catch {
      // Keep the baseline in memory while the shared transaction waits.
    }
  }
  updateSessionReadPosition(sessionId, (persist) => {
    const { position, stored, storedValue, canRetry } = readSessionReadPosition(sessionId);
    pendingReadBaselines.delete(sessionId);
    if (!position || (!stored && !hasResponseIdentity(position))) {
      saveReadPosition(sessionId, position ?? { throughTime }, storedValue, persist);
    } else if (!hasResponseIdentity(position)) {
      if (stored && !hasResponseIdentity(stored) && position.throughTime < stored.throughTime) {
        saveReadPosition(sessionId, position, storedValue, persist);
      } else if (canRetry) {
        saveReadPosition(sessionId, position, storedValue, persist);
      }
    }
  });
}

/** Seeds a fork or canonical session once, before navigation snapshots its read position. */
export function carrySessionReadPosition(previousSessionId: string, sessionId: string): void {
  if (!previousSessionId || !sessionId || previousSessionId === sessionId || getSessionReadPosition(sessionId)) return;
  const previous = getSessionReadPosition(previousSessionId);
  if (!previous) return;

  // The route switch can render before the shared transaction is scheduled.
  pendingReadBaselines.set(sessionId, previous);
  updateSessionReadPosition(sessionId, (persist) => {
    if (pendingReadBaselines.get(sessionId) !== previous) return;
    const { position, stored, storedValue } = readSessionReadPosition(sessionId);
    pendingReadBaselines.delete(sessionId);
    if (!stored || (position === previous && !hasResponseIdentity(previous)
      && !hasResponseIdentity(stored) && previous.throughTime < stored.throughTime)) {
      saveReadPosition(sessionId, previous, storedValue, persist);
    }
  });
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

/** User rows that open a turn and provide an independent response boundary. */
function isTurnStart(row: ChatMessage): boolean {
  return row.type === 'user' && !row.isSteeredMessage && !row.sideQuestion && !row.isLocalCommand;
}

/** Finds the prompt for one known response. Bulk matching tracks it in a forward pass. */
function precedingTurn(messages: ChatMessage[], index: number): ChatMessage | undefined {
  for (let i = index - 1; i >= 0; i--) {
    const row = messages[i];
    if (isTurnStart(row)) {
      return row;
    }
  }
}

/** Counts matching responses through one known index when forming a receipt. */
function responseOrdinalInTurn(messages: ChatMessage[], index: number, turn: ChatMessage): number {
  const fingerprint = responseFingerprint(messages[index]);
  let ordinal = 1;
  for (let i = index - 1; i >= 0 && messages[i] !== turn; i--) {
    if (isUnreadResponse(messages[i]) && Number.isFinite(responseTime(messages[i]))
      && responseFingerprint(messages[i]) === fingerprint) ordinal++;
  }
  return ordinal;
}

/** Fingerprints the loaded page without storing any transcript text. */
function readPageSignature(messages: ChatMessage[], includeClock = true): string {
  return textSignature(JSON.stringify(messages.map((row) =>
    [row.type, row.responseKind, includeClock ? responseTime(row) : null, row.responseId, responseFingerprint(row)],
  )));
}

/** Rows that can identify an acknowledged response and the turn it belongs to. */
function isReceiptIdentityRow(row: ChatMessage): boolean {
  return isTurnStart(row) || isUnreadResponse(row);
}

/** Resolves a prefix only when both snapshots begin at the start of history. */
function findAnonymousPageAnchor(
  messages: ChatMessage[], position: SessionReadPosition, fromHistoryStart: boolean,
): number {
  const page = position.anonymousPage;
  if (!fromHistoryStart || page?.fromHistoryStart !== true) return -1;
  const { length, index } = page;
  if (!Number.isInteger(length) || length > messages.length
    || !Number.isInteger(index) || index < 0 || index >= length) return -1;
  const prefix: ChatMessage[] = [];
  let transcriptIndex = -1;
  for (const [i, row] of messages.entries()) {
    if (page.identityRowsOnly && !isReceiptIdentityRow(row)) continue;
    if (prefix.length === index) transcriptIndex = i;
    prefix.push(row);
    if (prefix.length === length) break;
  }
  if (prefix.length !== length || transcriptIndex < 0 || !Number.isFinite(responseTime(messages[transcriptIndex]))) return -1;
  if (page.signature === readPageSignature(prefix)) return transcriptIndex;
  // Only a confirmed history origin can exclude a shift of identical partial rows.
  if (page.clockIndependentSignature && page.clockIndependentSignature === readPageSignature(prefix, false)) return transcriptIndex;
  return -1;
}

/** Prefers the exact response ID, then a native turn, then the earliest plausible anonymous turn. */
function findReadAnchor(messages: ChatMessage[], position: SessionReadPosition, fromHistoryStart = false): number {
  if (!hasResponseIdentity(position)) return -1;
  const anonymousAnchor = findAnonymousPageAnchor(messages, position, fromHistoryStart);
  if (anonymousAnchor >= 0) return anonymousAnchor;

  let anchor = -1;
  let matchedStableTurn = false;
  let nativeTurnLoaded = false;
  let earliestAnonymousMatch = -1;
  let turn: ChatMessage | undefined;
  let turnSignature: string | undefined;
  let ordinal = 0;
  const unanchored = hasUnanchoredFingerprint(position);
  for (let i = 0; i < messages.length; i++) {
    const row = messages[i];
    if (isTurnStart(row)) {
      turn = row;
      if (position.turnId && row.transcriptAnchorId === position.turnId) nativeTurnLoaded = true;
      turnSignature = position.turnFingerprint ? textSignature(row.content ?? '') : undefined;
      ordinal = 0;
      continue;
    }
    if (position.responseId && row.readAnchorId === position.responseId) return i;
    if (!isUnreadResponse(row)) continue;
    if (position.responseId && row.responseId === position.responseId) return i;
    // A saved stable response cannot be replaced by an anonymous lookalike.
    if (position.responseId) continue;
    const time = responseTime(row);
    if (!Number.isFinite(time) || !position.fingerprint || responseFingerprint(row) !== position.fingerprint) continue;
    ordinal++;
    if (fromHistoryStart && unanchored && time < position.throughTime) {
      // Clock drift alone cannot justify moving from an earlier matching
      // occurrence to a later one when the receipt has no prompt identity.
      if (earliestAnonymousMatch < 0) earliestAnonymousMatch = i;
      else if (anchor < 0 && Math.abs(time - position.throughTime) <= MAX_LIVE_HISTORY_DRIFT_MS) {
        anchor = earliestAnonymousMatch;
      }
    }
    const matchedTurn = position.turnFingerprint ? turn : undefined;
    const exactTurnId = Boolean(position.turnId && matchedTurn?.transcriptAnchorId === position.turnId);
    if (exactTurnId && position.turnResponseOrdinal !== undefined) {
      if (position.turnResponseOrdinal === ordinal) {
        anchor = i;
        matchedStableTurn = true;
      }
      continue;
    }
    // A matching prompt clock and response occurrence can locate the row
    // even when that row's clock drifted beyond the normal tolerance.
    const matchesTurnClock = matchedTurn && position.turnTime !== undefined
      && turnSignature === position.turnFingerprint
      && Math.abs(responseTime(matchedTurn) - position.turnTime) <= MAX_LIVE_HISTORY_DRIFT_MS;
    if (matchedTurn && position.turnResponseOrdinal !== undefined
      && position.turnResponseOrdinal !== ordinal) continue;
    const distance = Math.abs(time - position.throughTime);
    if (!Number.isFinite(distance) || (distance > MAX_LIVE_HISTORY_DRIFT_MS && !matchesTurnClock)) continue;
    if (position.turnId && matchedTurn?.transcriptAnchorId && !exactTurnId) continue;
    if (!exactTurnId && position.turnFingerprint && turnSignature !== position.turnFingerprint) continue;
    if (unanchored) {
      // A tied fingerprint without an independent origin could be an unread copy.
      if (time >= position.throughTime) continue;
    } else if (distance && !matchedTurn) {
      continue;
    }
    if (exactTurnId) {
      if (!matchedStableTurn || position.turnResponseOrdinal === ordinal) anchor = i;
      matchedStableTurn = true;
    } else if (!matchedStableTurn && anchor < 0) {
      anchor = i;
    }
  }
  return nativeTurnLoaded && !matchedStableTurn ? -1 : anchor;
}

/** Uses the same receipt boundary for landing and for the viewport's visible response run. */
function unreadResponsePredicate(messages: ChatMessage[], position: SessionReadPosition, fromHistoryStart: boolean) {
  const anchorIndex = findReadAnchor(messages, position, fromHistoryStart);
  const repairingAnchor = fromHistoryStart && anchorIndex < 0 && hasResponseIdentity(position);
  const readThroughTime = repairingAnchor ? position.throughTime : position.highWaterTime ?? position.throughTime;
  const includeTiedResponses = readThroughTime === position.throughTime
    && (hasUnanchoredFingerprint(position) || repairingAnchor);
  return (row: ChatMessage, index: number): boolean => {
    const time = responseTime(row);
    if (!isUnreadResponse(row) || !Number.isFinite(time)) return false;
    if (anchorIndex >= 0) return index > anchorIndex;
    return time > readThroughTime || (includeTiedResponses && time === readThroughTime);
  };
}

/** Finds the earliest eligible row after the saved position; returns -1 when the loaded transcript has none. */
export function findFirstUnreadResponse(
  messages: ChatMessage[], position: SessionReadPosition, fromHistoryStart = false,
): number {
  return messages.findIndex(unreadResponsePredicate(messages, position, fromHistoryStart));
}

/** Whether unseen responses could precede this page; caller checks whether the server has older pages left. */
export function readPositionNeedsOlderMessages(messages: ChatMessage[], position: SessionReadPosition): boolean {
  if (position.responseId) return findReadAnchor(messages, position) < 0;
  if (position.turnId) return !messages.some((row) => isTurnStart(row) && row.transcriptAnchorId === position.turnId);
  // The first clock and any anonymous match cannot prove that an older page
  // does not contain the original reply.
  return true;
}

/** Keeps existing history unread after a jump opens an untracked transcript. */
const EMPTY_JUMP_BASELINE_TIME = -Number.MAX_VALUE;

/** Projects positions in the cut suffix onto the surviving cached prefix. */
export function createCachedEditReadBoundary(messages: ChatMessage[], anchorId: string, fromHistoryStart: boolean) {
  const cut = messages.findIndex((row) => isTurnStart(row) && row.transcriptAnchorId === anchorId);
  if (cut < 0) return;
  const removedTurns = new Set(messages.slice(cut).filter(isTurnStart).map(row => row.transcriptAnchorId));
  const retained = getRetainedEditReadBoundary(messages.slice(0, cut), fromHistoryStart);
  return (position: SessionReadPosition) => {
    const responseIndex = position.responseId ? messages.findIndex((row) => row.readAnchorId === position.responseId
      || (isUnreadResponse(row) && row.responseId === position.responseId)) : -1;
    // A live response can have a different row ID from the stored response.
    // Its native prompt still proves which side of the cut it belongs to.
    if (responseIndex >= 0) return responseIndex >= cut ? retained : undefined;
    if (position.turnId && removedTurns.has(position.turnId)) return retained;
  };
}

/** Sets an edit's divider after the surviving responses, or before the first replacement. */
export function getRetainedEditReadBoundary(messages: ChatMessage[], fromHistoryStart: boolean): SessionReadPosition {
  return lastRetainedReadPosition(messages, fromHistoryStart) ?? { throughTime: EMPTY_JUMP_BASELINE_TIME };
}

/** Builds the cursor at the last eligible response in a surviving transcript prefix. */
function lastRetainedReadPosition(messages: ChatMessage[], fromHistoryStart: boolean) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const row = messages[i];
    if (isUnreadResponse(row) && Number.isFinite(responseTime(row))) {
      return responseReadPosition(messages, i, fromHistoryStart);
    }
  }
}

/** Options for a receipt written from the active transcript viewport. */
type ReadReceiptViewport = {
  hasMore: boolean;
  visibleIndices?: ReadonlySet<number>;
  localEdit?: LocalEditReadPosition;
  isCurrent: () => boolean;
};

/**
 * Monotonically acknowledges visible responses. On an ordinary first visit, the loaded tail establishes a baseline.
 * Pass the visit's entry cursor only after a deliberate jump that owns the viewport.
 */
export function markResponsesRead(
  sessionId: string, messages: ChatMessage[], throughIndex: number, jumpedFrom?: SessionReadSnapshot | null,
  viewport?: ReadReceiptViewport,
): void {
  if (!sessionId) return;
  const observed = viewport?.visibleIndices ? getSessionReadSnapshot(sessionId) : undefined;
  updateSessionReadPosition(sessionId, (persist) => {
    if (viewport && !viewport.isCurrent()) return;
    let acknowledgedIndex = throughIndex;
    let visibleBaseline: { firstTime: number; highWaterTime: number } | undefined;
    if (viewport?.visibleIndices) {
      const { position, storedValue, canRetry, localEditApplied } = readSessionReadPosition(
        sessionId, messages, !viewport.hasMore, viewport.localEdit,
      );
      const current = position ?? { throughTime: EMPTY_JUMP_BASELINE_TIME };
      const deferReceipt = () => {
        if (position && canRetry) saveReadPosition(sessionId, position, storedValue, persist);
        // Preserve unread history for a later visit when the first search or
        // reveal is below an unread response and cannot advance the receipt.
        else if (!position && storedValue !== undefined && jumpedFrom !== undefined) {
          saveReadPosition(sessionId, current, storedValue, persist);
        }
      };
      if (!localEditApplied && viewport.hasMore && readPositionNeedsOlderMessages(messages, current)) return deferReceipt();
      const isUnread = unreadResponsePredicate(messages, current, !viewport.hasMore);
      const firstUnread = messages.findIndex(isUnread);
      if (firstUnread < 0) return deferReceipt();
      const timeOnly = !hasResponseIdentity(current);
      const limit = Math.min(throughIndex, messages.length - 1);
      let contiguousEnd = -1;
      let visibleHighWater = -Infinity;
      for (let index = firstUnread; index <= limit; index++) {
        const row = messages[index];
        const eligibleByPosition = isUnread(row, index);
        // Once the cursor has a row, any later response can be unread even
        // when its clock predates the baseline. A hidden one blocks the run.
        const followsNewAnchor = timeOnly && index > firstUnread
          && isUnreadResponse(row) && Number.isFinite(responseTime(row));
        if (!eligibleByPosition && !followsNewAnchor) continue;
        if (!viewport.visibleIndices.has(index)) break;
        contiguousEnd = index;
        visibleHighWater = Math.max(visibleHighWater, responseTime(row));
      }
      if (contiguousEnd < 0) return deferReceipt();
      acknowledgedIndex = contiguousEnd;
      if (timeOnly) visibleBaseline = { firstTime: responseTime(messages[firstUnread]), highWaterTime: visibleHighWater };
    }
    acknowledgeResponses(sessionId, messages, acknowledgedIndex, persist, jumpedFrom, viewport, observed, visibleBaseline);
  });
}

/** Rewinds a removed receipt to the last response in the verified surviving history. */
export function reconcileSessionReadPositionAfterEdit(
  sessionId: string,
  currentMessages: ChatMessage[],
  previousReceipt: SessionReadSnapshot,
  stillCurrent: () => boolean,
  retainedMessages: ChatMessage[] = [],
): Promise<void> {
  return new Promise((resolve) => updateSessionReadPosition(sessionId, (persist) => {
    try {
      if (!stillCurrent()) return;
      const { position, stored, storedValue, canRetry } = readSessionReadPosition(sessionId, currentMessages, true);
      if (!position || !hasResponseIdentity(position) || (stored && stored !== position && !canRetry)
        || findReadAnchor(currentMessages, position, true) >= 0) return;
      // A full post-edit transcript can disprove a saved receipt that was
      // outside the local window. Keep any independently updated receipt.
      const unchanged = storedValue === previousReceipt.storedValue
        && JSON.stringify(position) === JSON.stringify(previousReceipt.position);
      if (!unchanged) return;
      // Only provider identities can prove a missing receipt was removed.
      // An anonymous receipt may just have drifted beyond its matching window.
      const retained = position.responseId || position.turnId
        ? lastRetainedReadPosition(retainedMessages, true) : undefined;
      saveReadPosition(sessionId, retained ?? { throughTime: 0 }, storedValue, persist);
    } finally {
      resolve();
    }
  }));
}

function acknowledgeResponses(
  sessionId: string, messages: ChatMessage[], throughIndex: number, persist: boolean,
  jumpedFrom?: SessionReadSnapshot | null,
  viewport?: ReadReceiptViewport,
  observed?: SessionReadSnapshot,
  visibleBaseline?: { firstTime: number; highWaterTime: number },
): void {
  const fromHistoryStart = viewport?.hasMore === false;
  const { position: previous, stored, storedValue, canRetry } =
    readSessionReadPosition(sessionId, messages, fromHistoryStart, viewport?.localEdit);
  if (!previous && storedValue === undefined && jumpedFrom !== undefined) return;
  const limit = Math.min(throughIndex, messages.length - 1);
  const previousIndex = previous ? findReadAnchor(messages, previous, fromHistoryStart) : -1;
  let index = limit;
  while (index >= 0 && (!isUnreadResponse(messages[index]) || !Number.isFinite(responseTime(messages[index])))) index--;
  if (index < 0) {
    if (!previous) {
      const time = limit >= 0 ? responseTime(messages[limit]) : Number.NaN;
      saveReadPosition(sessionId, { throughTime: Number.isFinite(time) ? time - 1 : EMPTY_JUMP_BASELINE_TIME }, storedValue, persist);
    } else if (canRetry && !hasResponseIdentity(previous)) {
      saveReadPosition(sessionId, previous, storedValue, persist);
    }
    return;
  }
  if (index <= previousIndex) {
    if (index === previousIndex && previous && canRetry) saveReadPosition(sessionId, previous, storedValue, persist);
    return;
  }
  const message = messages[index];
  const throughTime = responseTime(message);
  const previousTime = previous?.highWaterTime ?? previous?.throughTime ?? -Infinity;
  const validatedTime = visibleBaseline?.firstTime ?? throughTime;
  // Live events and persisted history can use different clocks. Once the
  // previous response is located, transcript order takes precedence.
  const turn = precedingTurn(messages, index);
  const sameEntryPosition = jumpedFrom && JSON.stringify(jumpedFrom.position) === JSON.stringify(previous);
  const savedEntryBaseline = jumpedFrom?.storedValue === null && stored && !hasResponseIdentity(stored)
    && (JSON.stringify(jumpedFrom.position) === JSON.stringify(stored)
      || (!jumpedFrom.position && stored.throughTime === EMPTY_JUMP_BASELINE_TIME));
  const sameJumpStart = sameEntryPosition
    && (storedValue === undefined || storedValue === jumpedFrom.storedValue || savedEntryBaseline);
  const unsavedMasksStorage = stored && stored !== previous && !canRetry;
  const storageChangedSinceJump = jumpedFrom && storedValue !== jumpedFrom.storedValue && !savedEntryBaseline;
  const storageChangedWhileQueued = observed && storedValue !== observed.storedValue
    && JSON.stringify(stored) !== JSON.stringify(observed.position);
  if (stored && (unsavedMasksStorage || storageChangedSinceJump || storageChangedWhileQueued)) {
    if (hasResponseIdentity(stored)) {
      const storedIndex = findReadAnchor(messages, stored, fromHistoryStart);
      if (storedIndex < 0 || index <= storedIndex) return;
    } else {
      // A concurrent timestamp-only baseline has no row to match. Require
      // transcript evidence that the retained receipt has passed the baseline.
      const baselineTime = stored.highWaterTime ?? stored.throughTime;
      const validatedBaseline = !jumpedFrom && viewport?.visibleIndices?.has(index)
        && stored === previous && validatedTime > baselineTime;
      if (!validatedBaseline && (previousIndex < 0 || responseTime(messages[previousIndex]) <= baselineTime)) return;
    }
  }
  const resolvesUnanchoredTie = sameJumpStart && previous && throughTime === previousTime
    && previousTime === previous.throughTime && hasUnanchoredFingerprint(previous);
  // A legacy anonymous signature has no reliable prefix. Once its tied
  // content is visible in a complete transcript, save its first occurrence.
  const resolvesLegacyTie = fromHistoryStart && previous && hasUnanchoredFingerprint(previous)
    && previous.anonymousPage && previous.anonymousPage.fromHistoryStart !== true
    && throughTime === previousTime && responseFingerprint(message) === previous.fingerprint;
  if (previousIndex < 0 && !resolvesUnanchoredTie && !resolvesLegacyTie) {
    if (validatedTime <= previousTime) return;
    if (previous && hasResponseIdentity(previous)) {
      const savedTurn = previous.turnId ? messages.findIndex((row) =>
        row.type === 'user' && row.transcriptAnchorId === previous.turnId,
      ) : -1;
      const laterTurn = savedTurn >= 0 && turn && messages.indexOf(turn) > savedTurn;
      // A complete-as-fetched page may be older than another tab's receipt.
      // Only post-edit reconciliation can repair an anchor within clock drift.
      if (!laterTurn && (validatedTime <= previousTime + MAX_LIVE_HISTORY_DRIFT_MS
        || (!fromHistoryStart && readPositionNeedsOlderMessages(messages, previous)))) return;
    }
  }
  const highWaterTime = Math.max(previousTime, visibleBaseline?.highWaterTime ?? -Infinity);
  saveReadPosition(sessionId, responseReadPosition(messages, index, fromHistoryStart, highWaterTime), storedValue, persist);
}

/** Creates a receipt for a validated response index and its transcript prefix. */
function responseReadPosition(
  messages: ChatMessage[], index: number, fromHistoryStart: boolean, previousTime = -Infinity,
): SessionReadPosition {
  const message = messages[index];
  const throughTime = responseTime(message);
  const turn = precedingTurn(messages, index);
  const turnTime = turn ? responseTime(turn) : Number.NaN;
  const responseId = message.readAnchorId ?? message.responseId;
  const prefix = fromHistoryStart && !responseId && !turn?.transcriptAnchorId
    ? messages.slice(0, index + 1).filter(isReceiptIdentityRow) : null;
  return {
    throughTime,
    highWaterTime: previousTime > throughTime ? previousTime : undefined,
    responseId: typeof responseId === 'string' ? responseId : undefined,
    fingerprint: responseFingerprint(message),
    turnFingerprint: turn ? textSignature(turn.content ?? '') : undefined,
    turnId: turn?.transcriptAnchorId,
    turnTime: Number.isFinite(turnTime) ? turnTime : undefined,
    turnResponseOrdinal: turn ? responseOrdinalInTurn(messages, index, turn) : undefined,
    anonymousPage: prefix ? {
      fromHistoryStart: true,
      identityRowsOnly: true,
      signature: readPageSignature(prefix),
      clockIndependentSignature: readPageSignature(prefix, false),
      index: prefix.length - 1,
      length: prefix.length,
    } : undefined,
  };
}

// ---------------------------

//----------------- REQUEST IDS ------------

/**
 * A v4 UUID, for ids the server or a provider keeps: a steered message (it
 * becomes the message's transcript uuid, so it must be a real one), an
 * attachment upload and a prompt awaiting its receipt.
 *
 * `crypto.randomUUID` only exists in secure contexts, and the app is often
 * opened over plain http on a LAN address (a phone on the same network), so
 * this falls back to `getRandomValues`.
 */
export const createUuid = (): string => {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};
