import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Bot,
  CircleHelp,
  Clock3,
  Download,
  Expand,
  ExternalLink,
  Loader2,
  MonitorPlay,
  MousePointer2,
  Play,
  RefreshCw,
  Settings,
  Square,
  Trash2,
  X,
} from 'lucide-react';

import { cn, formatMinutes } from '@/shared/utils';
import { Badge, Button, Input, Tooltip } from '@/shared/ui';
import { api, getApiErrorKey, readApiJson } from '@/shared/api';
import { BROWSER_USE_GUIDE_URL } from '@/shared/constants';
import type { SettingsMainTab } from '@/shared/types';

const BROWSER_USE_CACHE_TTL_MS = 30_000;

type BrowserUseBackend = 'playwright' | 'camoufox-vnc';

type BrowserUseStatus = {
  enabled: boolean;
  available: boolean;
  backend?: BrowserUseBackend;
  browserBackend?: BrowserUseBackend;
  viewerMode?: 'novnc' | 'window';
  playwrightInstalled: boolean;
  chromiumInstalled: boolean;
  installInProgress: boolean;
  sessionCount: number;
  message: string;
};

type BrowserUseSession = {
  id: string;
  status: 'ready' | 'stopped' | 'unavailable';
  url: string | null;
  title: string | null;
  screenshotDataUrl: string | null;
  createdAt: string;
  updatedAt: string;
  lastAction: string | null;
  message: string | null;
  backend?: BrowserUseBackend;
  viewerAvailable: boolean;
  createdBy: 'agent';
  profileName: string | null;
  keepOpenMinutes: number;
  viewport: {
    width: number;
    height: number;
  } | null;
  cursor: {
    x: number;
    y: number;
    actor: 'agent';
  } | null;
};

type BrowserUsePanelProps = {
  isVisible: boolean;
  projectId?: string | null;
  onShowSettings?: (tab?: SettingsMainTab) => void;
};

type BrowserUsePanelCacheEntry = {
  status: BrowserUseStatus | null;
  sessions: BrowserUseSession[];
  selectedSessionId: string | null;
  updatedAt: number;
};

// Keeps the last status and session list per project for a short time, so switching
// back to the Browser tab shows them at once while a refresh runs in the background.
const browserUsePanelCache = new Map<string, BrowserUsePanelCacheEntry>();

function getBrowserUseCacheKey(projectId?: string | null): string {
  return projectId ? `browser-use:project:${projectId}` : 'browser-use:global';
}

function getFreshCacheEntry(cacheKey: string): BrowserUsePanelCacheEntry | null {
  const entry = browserUsePanelCache.get(cacheKey);
  if (!entry || Date.now() - entry.updatedAt > BROWSER_USE_CACHE_TTL_MS) {
    return null;
  }
  return entry;
}

type TranslateFn = (key: string, options?: Record<string, unknown>) => string;

const BROWSER_USE_PANEL_ERROR_KEYS: Record<string, string> = {
  BROWSER_USE_STATUS_LOAD_FAILED: 'browserUse.loadFailed',
  BROWSER_USE_SESSIONS_LOAD_FAILED: 'browserUse.loadFailed',
  BROWSER_USE_SESSION_STOP_FAILED: 'browserUse.actionFailed',
  BROWSER_USE_SESSION_RESUME_FAILED: 'browserUse.resumeFailed',
  BROWSER_USE_SESSION_LIMIT_REACHED: 'browserUse.sessionLimitReached',
  BROWSER_USE_PROFILE_IN_USE: 'browserUse.profileInUse',
  BROWSER_USE_SESSION_DELETE_FAILED: 'browserUse.actionFailed',
  BROWSER_USE_SESSION_INPUT_FAILED: 'browserUse.actionFailed',
  BROWSER_USE_SESSION_VIEWER_FAILED: 'browserUse.actionFailed',
  BROWSER_USE_RUNTIME_INSTALL_FAILED: 'browserUse.installFailed',
};

function localizeApiError(err: unknown, fallbackKey: string, t: TranslateFn): string {
  return t(getApiErrorKey(err, BROWSER_USE_PANEL_ERROR_KEYS, fallbackKey));
}


function formatRelativeTime(value: string | null, t: TranslateFn): string {
  if (!value) return t('browserUse.never');

  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return t('browserUse.unknown');

  const elapsedSeconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (elapsedSeconds < 10) return t('browserUse.justNow');
  if (elapsedSeconds < 60) return t('browserUse.secondsAgo', { n: elapsedSeconds });
  const elapsedMinutes = Math.round(elapsedSeconds / 60);
  if (elapsedMinutes < 60) return t('browserUse.minutesAgo', { n: elapsedMinutes });
  const elapsedHours = Math.round(elapsedMinutes / 60);
  if (elapsedHours < 24) return t('browserUse.hoursAgo', { n: elapsedHours });
  return t('browserUse.daysAgo', { n: Math.round(elapsedHours / 24) });
}

function getDomain(url: string | null, t: TranslateFn): string {
  if (!url) return t('browserUse.noPageLoaded');

  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

function formatAction(action: string | null, t: TranslateFn): string {
  if (!action) return t('browserUse.waitingAction');
  return action.replace(/_/g, ' ').replace(/:/g, ': ');
}

function getStatusTone(status: BrowserUseSession['status']): string {
  if (status === 'ready') {
    return 'border-primary/30 bg-primary/5 text-foreground';
  }
  if (status === 'stopped') {
    return 'border-border bg-muted text-muted-foreground';
  }
  return 'border-border bg-background text-muted-foreground';
}

function getRuntimeTone(status: BrowserUseStatus | null, installing: boolean): string {
  if (!status?.enabled) return 'border-border bg-muted text-muted-foreground';
  if (status.available) return 'border-primary/30 bg-primary/5 text-foreground';
  if (status.installInProgress || installing) return 'border-primary/30 bg-primary/5 text-foreground';
  return 'border-border bg-background text-muted-foreground';
}

function getStatusLabel(status: BrowserUseSession['status'] | undefined, t: TranslateFn): string {
  if (!status) return t('browserUse.statusEmpty');
  if (status === 'ready') return t('browserUse.statusReadySession');
  if (status === 'stopped') return t('browserUse.statusStoppedSession');
  if (status === 'unavailable') return t('browserUse.statusUnavailableSession');
  return status;
}

function getStatusDot(status: BrowserUseSession['status']): string {
  if (status === 'ready') return 'bg-primary';
  if (status === 'stopped') return 'bg-muted-foreground/50';
  return 'bg-border';
}

function getEngineLabel(backend: BrowserUseBackend | undefined, t: TranslateFn): string {
  return backend === 'camoufox-vnc' ? t('browserUse.engineCoBrowse') : t('browserUse.enginePlaywright');
}

const PROMPT_KEYS = ['browserUse.prompt1', 'browserUse.prompt2'];

/** Used by the project-workspace module to render the Browser tab's session list and live preview. */
export default function BrowserUsePanel({ isVisible, projectId, onShowSettings }: BrowserUsePanelProps) {
  const { t, i18n } = useTranslation('settings');
  const cacheKey = getBrowserUseCacheKey(projectId);
  const initialCacheEntry = getFreshCacheEntry(cacheKey);
  const [status, setStatus] = useState<BrowserUseStatus | null>(() => initialCacheEntry?.status ?? null);
  const [sessions, setSessions] = useState<BrowserUseSession[]>(() => initialCacheEntry?.sessions ?? []);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(() => (
    initialCacheEntry?.selectedSessionId || initialCacheEntry?.sessions[0]?.id || null
  ));
  const [hasLoadedOnce, setHasLoadedOnce] = useState(Boolean(initialCacheEntry));
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  // Shared by refresh and browser input so a refresh cannot overwrite a newer input result (or the reverse).
  const sessionOperationLockRef = useRef(false);
  const [isInstalling, setIsInstalling] = useState(false);
  const [isResuming, setIsResuming] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedSession = useMemo(
    () => sessions.find((session) => session.id === selectedSessionId) || sessions[0] || null,
    [selectedSessionId, sessions],
  );

  const activeSessions = sessions.filter((session) => session.status === 'ready');
  const isInitialLoading = isRefreshing && !hasLoadedOnce && sessions.length === 0;
  const isBackgroundRefreshing = isRefreshing && !isInitialLoading;
  // "Not available" covers either engine: Chromium for Playwright, Camoucat and the viewer for co-browse.
  const needsBrowserBinaries = Boolean(status?.enabled && !status.available);
  const usesLocalWindowViewer = status?.viewerMode === 'window';
  const isCoBrowse = status?.browserBackend === 'camoufox-vnc';
  const runtimeLabel = isInitialLoading
    ? t('browserUse.runtimeLoading')
    : !status?.enabled
    ? t('browserUse.runtimeDisabled')
    : status.available
      ? t('browserUse.runtimeReady')
      : status.installInProgress || isInstalling
        ? t('browserUse.runtimeInstalling')
        : t('browserUse.runtimeSetupRequired');

  const cursorStyle = selectedSession?.cursor && selectedSession.viewport
    ? {
      left: `${(selectedSession.cursor.x / selectedSession.viewport.width) * 100}%`,
      top: `${(selectedSession.cursor.y / selectedSession.viewport.height) * 100}%`,
    }
    : null;

  const refresh = useCallback(async () => {
    if (sessionOperationLockRef.current) return;
    sessionOperationLockRef.current = true;
    setIsRefreshing(true);
    try {
      const [statusResponse, sessionsResponse] = await Promise.all([
        api.browserUse.status(),
        api.browserUse.sessions(),
      ]);
      const statusData = await readApiJson<{ data: BrowserUseStatus }>(statusResponse);
      const sessionsData = await readApiJson<{ data: { sessions: BrowserUseSession[] } }>(sessionsResponse);
      const nextSessions = [...sessionsData.data.sessions]
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
      setStatus(statusData.data);
      setSessions(nextSessions);
      setHasLoadedOnce(true);
      let nextSelectedSessionId: string | null = null;
      setSelectedSessionId((current) => {
        nextSelectedSessionId = current && nextSessions.some((session) => session.id === current)
          ? current
          : nextSessions[0]?.id || null;
        return nextSelectedSessionId;
      });
      browserUsePanelCache.set(cacheKey, {
        status: statusData.data,
        sessions: nextSessions,
        selectedSessionId: nextSelectedSessionId,
        updatedAt: Date.now(),
      });
      setError(null);
    } catch (err) {
      setHasLoadedOnce(true);
      setError(localizeApiError(err, 'browserUse.loadFailed', t));
    } finally {
      sessionOperationLockRef.current = false;
      setIsRefreshing(false);
    }
  }, [cacheKey, t]);

  // Remember which session is selected, so the cached view reopens on it.
  useEffect(() => {
    const cachedEntry = browserUsePanelCache.get(cacheKey);
    if (!cachedEntry) return;
    browserUsePanelCache.set(cacheKey, { ...cachedEntry, selectedSessionId });
  }, [cacheKey, selectedSessionId]);

  useEffect(() => {
    if (!isVisible) return;
    void refresh();
  }, [isVisible, refresh]);

  const runAction = useCallback(async (action: () => Promise<void>) => {
    setIsBusy(true);
    setError(null);
    try {
      await action();
      await refresh();
    } catch (err) {
      setError(localizeApiError(err, 'browserUse.actionFailed', t));
    } finally {
      setIsBusy(false);
    }
  }, [refresh, t]);

  const stopSession = () => runAction(async () => {
    if (!selectedSession) return;
    const response = await api.browserUse.stopSession(selectedSession.id);
    await readApiJson(response);
  });

  const resumeSession = () => runAction(async () => {
    if (!selectedSession) return;
    setIsResuming(true);
    try {
      const response = await api.browserUse.resumeSession(selectedSession.id);
      await readApiJson(response);
    } finally {
      setIsResuming(false);
    }
  });

  const deleteSession = () => runAction(async () => {
    if (!selectedSession) return;
    const response = await api.browserUse.deleteSession(selectedSession.id);
    await readApiJson(response);
    setIsFullscreen(false);
  });

  // Each viewer link works once, so every press asks for a new one. The tab opens before
  // that request, because Safari can block a tab that opens after a wait. The desktop app
  // refuses an empty tab and hands the finished link to the default browser instead.
  const takeControl = () => {
    if (!selectedSession) return;
    const { id } = selectedSession;
    const viewerTab = window.open('', '_blank');
    if (viewerTab) viewerTab.opener = null;

    void runAction(async () => {
      try {
        const response = await api.browserUse.createViewerTicket(id);
        const { data } = await readApiJson<{ data: { url: string } }>(response);
        if (viewerTab) {
          viewerTab.location.replace(data.url);
        } else {
          window.open(data.url, '_blank', 'noopener,noreferrer');
        }
      } catch (err) {
        viewerTab?.close();
        throw err;
      }
    });
  };

  const [inputText, setInputText] = useState('');
  const [isInputPending, setIsInputPending] = useState(false);
  const [keyboardPoint, setKeyboardPoint] = useState<{ x: number; y: number } | null>(null);

  type BrowserInput = { type: 'click'; x: number; y: number } | { type: 'text'; text: string } | { type: 'key'; key: string };

  // Runs the inputs one after the other under a single lock so that overlapping
  // requests cannot act on a different focus state or apply screenshots out of order.
  // Resolves to true only when every input succeeded.
  const sendInputs = useCallback(async (inputs: BrowserInput[]) => {
    if (!selectedSession || selectedSession.status !== 'ready' || sessionOperationLockRef.current) return false;
    sessionOperationLockRef.current = true;
    setIsInputPending(true);
    setError(null);
    try {
      for (const input of inputs) {
        const response = await api.browserUse.sendInput(selectedSession.id, input);
        const data = await readApiJson<{ data: { session: BrowserUseSession } }>(response);
        setSessions((current) => current.map((session) => (session.id === data.data.session.id ? data.data.session : session)));
      }
      return true;
    } catch (err) {
      setError(localizeApiError(err, 'browserUse.actionFailed', t));
      return false;
    } finally {
      sessionOperationLockRef.current = false;
      setIsInputPending(false);
    }
  }, [selectedSession, t]);

  const sendInput = useCallback((input: BrowserInput) => sendInputs([input]), [sendInputs]);

  const clickAtFraction = (fractionX: number, fractionY: number) => {
    const viewport = selectedSession?.viewport;
    if (!viewport) return;
    void sendInput({ type: 'click', x: fractionX * viewport.width, y: fractionY * viewport.height });
  };

  const handleSurfaceClick = (event: MouseEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    clickAtFraction((event.clientX - rect.left) / rect.width, (event.clientY - rect.top) / rect.height);
  };

  // Keyboard path to the same click action: arrows move a marker, Enter/Space clicks it.
  const handleSurfaceKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const step = event.shiftKey ? 0.1 : 0.02;
    const delta: Record<string, [number, number]> = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, -step],
      ArrowDown: [0, step],
    };
    const move = delta[event.key];
    if (move) {
      event.preventDefault();
      setKeyboardPoint((point) => {
        const current = point ?? { x: 0.5, y: 0.5 };
        return {
          x: Math.min(1, Math.max(0, current.x + move[0])),
          y: Math.min(1, Math.max(0, current.y + move[1])),
        };
      });
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      const point = keyboardPoint ?? { x: 0.5, y: 0.5 };
      setKeyboardPoint(point);
      clickAtFraction(point.x, point.y);
    }
  };

  const submitInputText = async () => {
    if (!inputText || isInputPending || isRefreshing) return;
    const text = inputText;
    // Enter is only sent once the text went through; on failure the draft stays for a retry.
    const sent = await sendInputs([{ type: 'text', text }, { type: 'key', key: 'Enter' }]);
    if (sent) setInputText('');
  };

  const installBrowserBinaries = () => runAction(async () => {
    setIsInstalling(true);
    try {
      const response = await api.browserUse.installRuntime();
      await readApiJson(response);
    } finally {
      setIsInstalling(false);
    }
  });

  const renderSessionItem = (session: BrowserUseSession) => {
    const isSelected = selectedSession?.id === session.id;
    return (
      <button
        key={session.id}
        type="button"
        onClick={() => setSelectedSessionId(session.id)}
        className={cn(
          'group w-full rounded-md border px-3 py-2.5 text-left transition-colors',
          isSelected
            ? 'border-primary/50 bg-primary/10 text-foreground'
            : 'border-border/60 bg-card/30 text-muted-foreground hover:bg-muted/50',
        )}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex min-w-0 items-center gap-2">
              <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', getStatusDot(session.status))} />
              <div className="truncate text-sm font-medium">{session.title || getDomain(session.url, t)}</div>
            </div>
            <div className="mt-1 truncate pl-3.5 text-xs text-muted-foreground">{getDomain(session.url, t)}</div>
          </div>
          <Badge variant="outline" className="shrink-0 border-border bg-background text-[10px] text-muted-foreground">
            {getStatusLabel(session.status, t)}
          </Badge>
        </div>
        <div className="mt-2 flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <Clock3 className="h-3 w-3" />
          <span>{formatRelativeTime(session.updatedAt, t)}</span>
          <span className="truncate">- {formatAction(session.lastAction, t)}</span>
        </div>
        <div className="mt-2 flex flex-wrap gap-1.5 pl-3.5 text-[10px] text-muted-foreground">
          <span className="rounded border border-border/70 bg-background/70 px-1.5 py-0.5">{getEngineLabel(session.backend, t)}</span>
          <span className="rounded border border-border/70 bg-background/70 px-1.5 py-0.5">{session.profileName || t('browserUse.temporaryProfile')}</span>
        </div>
      </button>
    );
  };

  const renderEmptyState = () => (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6">
      <div className="w-full max-w-2xl rounded-md border border-border bg-card/40 p-5 shadow-sm">
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md border border-border bg-background">
            <MonitorPlay className="h-5 w-5 text-primary" />
          </div>
          <div className="min-w-0">
            <div className="text-sm font-semibold text-foreground">
              {status?.enabled ? t('browserUse.emptyTitleEnabled') : t('browserUse.emptyTitleDisabled')}
            </div>
            <p className="mt-1 max-w-xl text-sm leading-6 text-muted-foreground">
              {status?.enabled
                ? t('browserUse.emptyDescEnabled')
                : t('browserUse.emptyDescDisabled')}
            </p>
            <a
              href={BROWSER_USE_GUIDE_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-2 inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline"
            >
              {t('browserUse.guideLink')}
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
          </div>
        </div>

        {needsBrowserBinaries && (
          <div className="mt-4 rounded-md border border-border bg-muted/30 p-3">
            <div className="text-sm font-medium text-foreground">{t('browserUse.runtimeSetupTitle')}</div>
            <p className="mt-1 text-sm text-muted-foreground">{status?.message}</p>
            <Button
              type="button"
              size="sm"
              className="mt-3"
              onClick={installBrowserBinaries}
              disabled={isBusy || isInstalling || status?.installInProgress}
            >
              {isInstalling || status?.installInProgress ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Download className="h-4 w-4" />
              )}
              {isInstalling || status?.installInProgress ? t('browserUse.installing') : t('browserUse.installRuntime')}
            </Button>
          </div>
        )}

        <div className="mt-5 grid gap-2 sm:grid-cols-2">
          {PROMPT_KEYS.map((promptKey) => (
            <div key={promptKey} className="rounded-md border border-border/70 bg-background/70 p-3">
              <div className="mb-2 flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                <Bot className="h-3.5 w-3.5" />
                {t('browserUse.promptLabel')}
              </div>
              <p className="text-sm leading-6 text-foreground">{t(promptKey)}</p>
            </div>
          ))}
        </div>
      </div>
    </div>
  );

  const renderLoadingState = () => (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6">
      <div className="flex items-center gap-3 rounded-md border border-border bg-card/40 px-4 py-3 text-sm text-muted-foreground shadow-sm">
        <Loader2 className="h-4 w-4 animate-spin text-primary" />
        {t('browserUse.loadingSessions')}
      </div>
    </div>
  );

  const renderBrowserScreen = (fullscreen = false) => (
    <div className={cn('flex flex-1 items-center justify-center bg-neutral-950', fullscreen ? 'min-h-[80vh]' : 'min-h-[420px]')}>
      {selectedSession?.screenshotDataUrl ? (
        <div
          className={cn(
            'relative inline-block max-h-full',
            selectedSession.status === 'ready' && 'rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-primary',
          )}
          {...(selectedSession.status === 'ready' && {
            tabIndex: 0,
            role: 'button',
            'aria-label': t('browserUse.surfaceAriaLabel'),
            onKeyDown: handleSurfaceKeyDown,
            onBlur: () => setKeyboardPoint(null),
          })}
        >
          <img
            src={selectedSession.screenshotDataUrl}
            alt={t('browserUse.screenshotAlt')}
            onClick={handleSurfaceClick}
            className={cn(
              fullscreen ? 'block max-h-[80vh] w-auto max-w-full object-contain' : 'block max-h-[72vh] w-auto max-w-full object-contain',
              selectedSession.status === 'ready' && !isInputPending && 'cursor-pointer',
            )}
          />
          {keyboardPoint && (
            <div
              className="pointer-events-none absolute h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-primary/70"
              style={{ left: `${keyboardPoint.x * 100}%`, top: `${keyboardPoint.y * 100}%` }}
            />
          )}
          {cursorStyle && (
            <div
              className="pointer-events-none absolute h-5 w-5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white/90 bg-primary/80 shadow-[0_0_0_6px_hsl(var(--primary)/0.18)]"
              style={cursorStyle}
            >
              <div className="absolute left-1/2 top-1/2 h-2 w-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white" />
            </div>
          )}
        </div>
      ) : (
        <div className="px-6 text-center">
          <MonitorPlay className="mx-auto h-9 w-9 text-neutral-500" />
          <div className="mt-3 text-sm font-medium text-neutral-100">{selectedSession?.message || t('browserUse.waitingScreenshot')}</div>
          <p className="mt-1 text-xs text-neutral-400">{t('browserUse.waitingScreenshotHint')}</p>
        </div>
      )}
    </div>
  );

  const renderBrowserSurface = (fullscreen = false) => (
    <div className="flex flex-1 flex-col">
      {renderBrowserScreen(fullscreen)}
      {selectedSession?.status === 'ready' && (
        <div className="flex flex-wrap items-center gap-2 border-t border-border/60 bg-background px-3 py-2">
          <Input
            value={inputText}
            onChange={(event) => setInputText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                void submitInputText();
              }
            }}
            disabled={isInputPending || isRefreshing}
            placeholder={t('browserUse.inputPlaceholder')}
            aria-label={t('browserUse.inputPlaceholder')}
            className="min-w-[200px] flex-1"
          />
          <Button variant="outline" size="sm" onClick={() => void submitInputText()} disabled={!inputText || isInputPending || isRefreshing}>{t('browserUse.inputSend')}</Button>
          <Button variant="outline" size="sm" onClick={() => void sendInput({ type: 'key', key: 'Backspace' })} disabled={isInputPending || isRefreshing}>{t('browserUse.inputBackspace')}</Button>
          <Button variant="outline" size="sm" onClick={() => void sendInput({ type: 'key', key: 'Tab' })} disabled={isInputPending || isRefreshing}>{t('browserUse.inputTab')}</Button>
          <Button variant="outline" size="sm" onClick={() => void sendInput({ type: 'key', key: 'Enter' })} disabled={isInputPending || isRefreshing}>{t('browserUse.inputEnter')}</Button>
          <span className="w-full text-xs text-muted-foreground">{t('browserUse.inputHint')}</span>
        </div>
      )}
    </div>
  );

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex items-center justify-between gap-3 border-b border-border/60 px-4 py-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <MonitorPlay className="h-4 w-4 text-primary" />
            <h3 className="text-sm font-semibold text-foreground">
              {isCoBrowse ? t('browserUse.titleCoBrowse') : t('browserUse.title')}
            </h3>
            <Badge variant="outline" className={cn('text-[10px]', getRuntimeTone(status, isInstalling))}>
              {runtimeLabel}
            </Badge>
            {status?.enabled && (
              <Badge variant="outline" className="border-border bg-background text-[10px] text-muted-foreground">
                {getEngineLabel(status.backend, t)}
              </Badge>
            )}
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {isCoBrowse ? t('browserUse.subtitleCoBrowse') : t('browserUse.subtitle')}
          </p>
          {isBackgroundRefreshing && (
            <div className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
              <RefreshCw className="h-3 w-3 animate-spin" />
              {t('browserUse.refreshingSessions')}
            </div>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            variant="ghost"
            size="sm"
            className="h-7 w-7 p-0"
            onClick={() => window.open(BROWSER_USE_GUIDE_URL, '_blank', 'noopener,noreferrer')}
            title={t('browserUse.openGuide')}
            aria-label={t('browserUse.openGuide')}
          >
            <CircleHelp className="h-3.5 w-3.5" />
          </Button>
          {onShowSettings && (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 w-7 p-0"
              onClick={() => onShowSettings('browser')}
              title={t('browserUse.openSettings')}
              aria-label={t('browserUse.openSettings')}
            >
              <Settings className="h-3.5 w-3.5" />
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            className="h-7 w-7 p-0"
            onClick={() => void refresh()}
            disabled={isRefreshing || isBusy || isInputPending}
            title={t('browserUse.refreshSessions')}
            aria-label={t('browserUse.refreshSessions')}
          >
            <RefreshCw className={cn('h-3.5 w-3.5', isRefreshing && 'animate-spin')} />
          </Button>
        </div>
      </div>

      {error && (
        <div className="border-b border-destructive/20 bg-destructive/10 px-4 py-2 text-sm text-destructive">
          {error}
        </div>
      )}

      {sessions.length > 0 && (
        <div className="border-b border-border/60 bg-muted/20 px-3 py-2 lg:hidden">
          <div className="flex gap-2 overflow-x-auto">
            {sessions.map((session) => (
              <button
                key={session.id}
                type="button"
                onClick={() => setSelectedSessionId(session.id)}
                className={cn(
                  'flex min-w-[180px] items-center gap-2 rounded-md border px-2.5 py-2 text-left',
                  selectedSession?.id === session.id
                    ? 'border-primary/40 bg-primary/5'
                    : 'border-border bg-background',
                )}
              >
                <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', getStatusDot(session.status))} />
                <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                  {session.title || getDomain(session.url, t)}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[minmax(0,1fr)_320px]">
        <main className="flex min-h-0 flex-col overflow-hidden">
          <div className="flex items-center justify-between gap-3 border-b border-border/60 bg-muted/20 px-4 py-2.5 text-xs text-muted-foreground">
            <div className="min-w-0 truncate">
              {t('browserUse.activeCount', { n: activeSessions.length })}
              <span className="px-1.5">/</span>
              {t('browserUse.totalCount', { n: sessions.length })}
            </div>
            <div className="min-w-0 truncate">
              {t('browserUse.updated', { time: formatRelativeTime(selectedSession?.updatedAt || null, t) })}
            </div>
          </div>

          {sessions.length === 0 ? (
            isInitialLoading ? renderLoadingState() : renderEmptyState()
          ) : (
            <div className="min-h-0 flex-1 overflow-auto bg-muted/20 p-4">
              <div className="mx-auto flex min-h-[500px] max-w-7xl flex-col overflow-hidden rounded-md border border-border bg-background shadow-sm">
                <div className="flex flex-wrap items-center gap-2 border-b border-border/60 px-3 py-2">
                  <Badge variant="outline" className={selectedSession ? cn('text-[10px]', getStatusTone(selectedSession.status)) : 'text-[10px]'}>
                    {getStatusLabel(selectedSession?.status, t)}
                  </Badge>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-foreground">
                      {selectedSession?.title || getDomain(selectedSession?.url || null, t)}
                    </div>
                    <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                      <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                      <span className="truncate">{selectedSession?.url || t('browserUse.noPageLoaded')}</span>
                    </div>
                    <div className="mt-1 flex flex-wrap gap-1.5 text-[10px] text-muted-foreground">
                      <span className="rounded border border-border/70 bg-muted/30 px-1.5 py-0.5">{getEngineLabel(selectedSession?.backend || status?.backend, t)}</span>
                      <span className="rounded border border-border/70 bg-muted/30 px-1.5 py-0.5">
                        {t('browserUse.profileBadge', { name: selectedSession?.profileName || t('browserUse.temporaryProfile') })}
                      </span>
                    </div>
                  </div>
                  <div className="hidden text-xs text-muted-foreground md:block">
                    {formatAction(selectedSession?.lastAction || null, t)}
                  </div>
                  {selectedSession?.viewerAvailable && selectedSession.status === 'ready' && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-8"
                      onClick={takeControl}
                      disabled={isBusy}
                      title={t('browserUse.takeControlTitle')}
                      aria-label={t('browserUse.takeControlTitle')}
                    >
                      <MousePointer2 className="h-4 w-4" />
                      {t('browserUse.takeControl')}
                    </Button>
                  )}
                  {selectedSession?.status === 'stopped' && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-8"
                      onClick={resumeSession}
                      disabled={isBusy}
                      title={t('browserUse.resumeTitle')}
                    >
                      {isResuming ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
                      {t('browserUse.resume')}
                    </Button>
                  )}
                  {usesLocalWindowViewer && selectedSession?.backend === 'camoufox-vnc' && !selectedSession.viewerAvailable && selectedSession.status === 'ready' && (
                    <span
                      className="hidden rounded border border-border/70 bg-muted/30 px-2 py-1 text-[10px] text-muted-foreground md:inline"
                      title={t('browserUse.windowOnHostTitle')}
                    >
                      {t('browserUse.windowOnHost')}
                    </span>
                  )}
                  <Button variant="ghost" size="sm" className="h-8 w-8 p-0" onClick={() => setIsFullscreen(true)} disabled={!selectedSession?.screenshotDataUrl} title={t('browserUse.fullScreen')} aria-label={t('browserUse.fullScreen')}>
                    <Expand className="h-4 w-4" />
                  </Button>
                  <Button variant="ghost" size="sm" className="h-8 w-8 p-0 lg:hidden" onClick={stopSession} disabled={isBusy || !selectedSession || selectedSession.status !== 'ready'} title={t('browserUse.stopSession')} aria-label={t('browserUse.stopSession')}>
                    <Square className="h-4 w-4" />
                  </Button>
                  <Button variant="ghost" size="sm" className="h-8 w-8 p-0 lg:hidden" onClick={deleteSession} disabled={isBusy || !selectedSession} title={t('browserUse.deleteSession')} aria-label={t('browserUse.deleteSession')}>
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
                {renderBrowserSurface()}
              </div>
            </div>
          )}
        </main>

        <aside className="hidden min-h-0 flex-col border-l border-border/60 bg-background lg:flex">
          <div className="border-b border-border/60 px-4 py-3">
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="text-sm font-semibold text-foreground">{t('browserUse.sessions')}</div>
                <div className="mt-0.5 text-xs text-muted-foreground">{t('browserUse.totalCount', { n: sessions.length })}</div>
              </div>
              <Badge variant="outline" className="text-[10px]">{t('browserUse.activeCount', { n: activeSessions.length })}</Badge>
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-3">
            {sessions.length > 0 ? (
              <div className="space-y-2">{sessions.map(renderSessionItem)}</div>
            ) : isInitialLoading ? (
              <div className="flex items-center justify-center gap-2 rounded-md border border-dashed border-border/70 px-3 py-8 text-center text-xs text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {t('browserUse.loadingSessionsShort')}
              </div>
            ) : (
              <div className="rounded-md border border-dashed border-border/70 px-3 py-8 text-center text-xs text-muted-foreground">
                {t('browserUse.noSessions')}
              </div>
            )}
          </div>

          <div className="border-t border-border/60 p-3">
            <div className="rounded-md border border-border/70 bg-muted/30 p-3">
              <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                <Bot className="h-3.5 w-3.5" />
                {t('browserUse.selected')}
              </div>
              <div className="mt-3 space-y-2 text-xs text-muted-foreground">
                <div className="flex items-center justify-between gap-3">
                  <span>{t('browserUse.statusLabel')}</span>
                  <span className="font-medium text-foreground">{getStatusLabel(selectedSession?.status, t)}</span>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span className="shrink-0">{t('browserUse.lastAction')}</span>
                  <div className="min-w-0 max-w-[70%] text-right">
                    <Tooltip
                      content={formatAction(selectedSession?.lastAction || null, t)}
                      position="left"
                      delay={200}
                      className="max-w-sm whitespace-normal break-all text-left leading-relaxed"
                    >
                      <span className="block truncate font-medium text-foreground">
                        {formatAction(selectedSession?.lastAction || null, t)}
                      </span>
                    </Tooltip>
                  </div>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span>{t('browserUse.profileLabel')}</span>
                  <span className="truncate font-medium text-foreground">{selectedSession?.profileName || t('browserUse.temporaryProfile')}</span>
                </div>
                {selectedSession?.status === 'ready' && (
                  <div className="flex items-center justify-between gap-3">
                    <span>{t('browserUse.keepOpen')}</span>
                    <span className="shrink-0 font-medium text-foreground">{formatMinutes(selectedSession.keepOpenMinutes, i18n.language)}</span>
                  </div>
                )}
              </div>
              <div className="mt-3 grid grid-cols-2 gap-2">
                <Button variant="outline" size="sm" onClick={stopSession} disabled={isBusy || !selectedSession || selectedSession.status !== 'ready'}>
                  <Square className="h-4 w-4" />
                  {t('browserUse.stop')}
                </Button>
                <Button variant="outline" size="sm" onClick={deleteSession} disabled={isBusy || !selectedSession}>
                  <Trash2 className="h-4 w-4" />
                  {t('browserUse.delete')}
                </Button>
              </div>
            </div>
          </div>
        </aside>
      </div>

      {isFullscreen && selectedSession && (
        <div className="fixed inset-0 z-50 bg-black/90 p-6">
          <div className="flex h-full flex-col rounded-md border border-white/10 bg-black">
            <div className="flex items-center justify-between border-b border-white/10 px-4 py-3 text-sm text-white/80">
              <div className="min-w-0 truncate">{selectedSession.title || selectedSession.url || t('browserUse.sessionFallback')}</div>
              <Button variant="outline" size="sm" onClick={() => setIsFullscreen(false)}>
                <X className="h-4 w-4" />
                {t('browserUse.close')}
              </Button>
            </div>
            {renderBrowserSurface(true)}
          </div>
        </div>
      )}
    </div>
  );
}
