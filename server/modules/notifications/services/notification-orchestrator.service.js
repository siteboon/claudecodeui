import webPush from 'web-push';

import { notificationPreferencesDb, pushSubscriptionsDb, sessionsDb } from '@/modules/database/index.js';
import { sendDesktopNotification as sendDesktopNotificationToClients } from '@/modules/notifications/services/desktop-notification-clients.service.js';
import { webhookNotificationsService } from '@/modules/notifications/services/webhook-notifications.service.js';

const KIND_TO_PREF_KEY = {
  action_required: 'actionRequired',
  stop: 'stop',
  error: 'error'
};

const PROVIDER_LABELS = {
  claude: 'Claude',
  cursor: 'Cursor',
  codex: 'Codex',
  opencode: 'OpenCode',
  antigravity: 'Antigravity',
  system: 'System'
};

const recentEventKeys = new Map();
const DEDUPE_WINDOW_MS = 20000;

const cleanupOldEventKeys = () => {
  const now = Date.now();
  for (const [key, timestamp] of recentEventKeys.entries()) {
    if (now - timestamp > DEDUPE_WINDOW_MS) {
      recentEventKeys.delete(key);
    }
  }
};

function isNotificationEventEnabled(preferences, event) {
  const prefEventKey = KIND_TO_PREF_KEY[event.kind];
  const eventEnabled = prefEventKey ? Boolean(preferences?.events?.[prefEventKey]) : true;

  return eventEnabled;
}

function isDuplicate(event) {
  cleanupOldEventKeys();
  const key = event.dedupeKey || `${event.provider}:${event.kind || 'info'}:${event.code || 'generic'}:${event.sessionId || 'none'}`;
  if (recentEventKeys.has(key)) {
    return true;
  }
  recentEventKeys.set(key, Date.now());
  return false;
}

function createNotificationEvent({
  provider,
  sessionId = null,
  kind = 'info',
  code = 'generic.info',
  meta = {},
  severity = 'info',
  dedupeKey = null,
  requiresUserAction = false
}) {
  return {
    provider,
    sessionId,
    kind,
    code,
    meta,
    severity,
    requiresUserAction,
    dedupeKey,
    createdAt: new Date().toISOString()
  };
}

function normalizeErrorMessage(error) {
  if (typeof error === 'string') {
    return error;
  }

  if (error && typeof error.message === 'string') {
    return error.message;
  }

  if (error == null) {
    return 'Unknown error';
  }

  return String(error);
}

function normalizeSessionName(sessionName) {
  if (typeof sessionName !== 'string') {
    return null;
  }

  const normalized = sessionName.replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return null;
  }

  return normalized.length > 80 ? `${normalized.slice(0, 77)}...` : normalized;
}

function rowMatchesProvider(row, provider) {
  return row && (!provider || row.provider === provider);
}

function resolveSessionRow(sessionId, provider) {
  if (!sessionId) {
    return null;
  }

  const appSessionRow = sessionsDb.getSessionById(sessionId);
  if (rowMatchesProvider(appSessionRow, provider)) {
    return appSessionRow;
  }

  const providerSessionRow = sessionsDb.getSessionByProviderSessionId(sessionId);
  if (rowMatchesProvider(providerSessionRow, provider)) {
    return providerSessionRow;
  }

  return null;
}

function normalizeNotificationSession(event) {
  if (!event?.sessionId || !event.provider || event.provider === 'system') {
    return event;
  }

  const row = resolveSessionRow(event.sessionId, event.provider);
  if (!row || row.session_id === event.sessionId) {
    return event;
  }

  return {
    ...event,
    sessionId: row.session_id
  };
}

function resolveSessionName(event) {
  const explicitSessionName = normalizeSessionName(event.meta?.sessionName);
  if (explicitSessionName) {
    return explicitSessionName;
  }

  if (!event.sessionId || !event.provider) {
    return null;
  }

  return normalizeSessionName(sessionsDb.getSessionName(event.sessionId, event.provider));
}

function buildNotificationPayload(event) {
  const normalizedEvent = normalizeNotificationSession(event);
  const CODE_MAP = {
    'permission.required': normalizedEvent.meta?.toolName
      ? `Action Required: Tool "${normalizedEvent.meta.toolName}" needs approval`
      : 'Action Required: A tool needs your approval',
    'run.stopped': normalizedEvent.meta?.stopReason || 'Run Stopped: The run has stopped',
    'run.background_completed': 'Background work finished',
    'run.failed': normalizedEvent.meta?.error ? `Run Failed: ${normalizedEvent.meta.error}` : 'Run Failed: The run encountered an error',
    'agent.notification': normalizedEvent.meta?.message ? String(normalizedEvent.meta.message) : 'You have a new notification',
    'push.enabled': 'Push notifications are now enabled!'
  };
  const providerLabel = PROVIDER_LABELS[normalizedEvent.provider] || 'Assistant';
  const sessionName = resolveSessionName(normalizedEvent);
  const message = CODE_MAP[normalizedEvent.code] || 'You have a new notification';

  return {
    title: sessionName || 'CloudCLI',
    body: `${providerLabel}: ${message}`,
    data: {
      sessionId: normalizedEvent.sessionId || null,
      code: normalizedEvent.code,
      provider: normalizedEvent.provider || null,
      sessionName,
      tag: `${normalizedEvent.provider || 'assistant'}:${normalizedEvent.sessionId || 'none'}:${normalizedEvent.code}`
    }
  };
}

// A push endpoint URL embeds the device's push token, so logs name only its host.
function describePushService(endpoint) {
  try {
    return new URL(endpoint).host;
  } catch {
    return 'unknown push service';
  }
}

const MAX_LOGGED_PUSH_RESPONSE_LENGTH = 200;

// Push services explain a rejection in the response body, e.g. Apple's {"reason":"BadJwtToken"}.
// Network failures have no status code and are described by their error message instead.
function describePushFailure(reason, endpoint) {
  const statusCode = reason?.statusCode;
  const detail = statusCode
    ? `HTTP ${statusCode} ${typeof reason.body === 'string' ? reason.body : ''}`
    : normalizeErrorMessage(reason);
  const redactedDetail = endpoint ? detail.split(endpoint).join('<endpoint>') : detail;

  // The body comes from whichever host the subscription names, so line breaks, terminal escapes
  // and invisible format characters (such as U+202E, which reorders the rest of a line) are
  // flattened to keep it on one plain log line.
  const flattenedDetail = redactedDetail.replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim();
  // Array.from() splits by code point, so the cut never leaves half of a surrogate pair. A code
  // point takes at most two UTF-16 units, so slicing to twice the limit first only keeps a huge
  // body cheap and does not change the result.
  return Array.from(flattenedDetail.slice(0, 2 * MAX_LOGGED_PUSH_RESPONSE_LENGTH))
    .slice(0, MAX_LOGGED_PUSH_RESPONSE_LENGTH)
    .join('');
}

// web-push sets no timeout of its own, so a push service that never answers would keep the whole
// batch from settling: no failure would be logged and no expired subscription removed. Its
// `timeout` option is an idle-socket timeout, not a limit on the whole request: a request whose
// socket stays silent this long fails as "Socket timeout" (a stalled TLS handshake took about
// twice as long when measured), while a service that keeps sending bytes is not cut off.
const WEB_PUSH_REQUEST_TIMEOUT_MS = 30000;

function sendWebPushPayload(userId, payload) {
  const subscriptions = pushSubscriptionsDb.getSubscriptions(userId);
  if (!subscriptions.length) return Promise.resolve();

  const serializedPayload = JSON.stringify(payload);
  return Promise.allSettled(
    subscriptions.map((sub) =>
      webPush.sendNotification(
        {
          endpoint: sub.endpoint,
          keys: {
            p256dh: sub.keys_p256dh,
            auth: sub.keys_auth
          }
        },
        serializedPayload,
        { timeout: WEB_PUSH_REQUEST_TIMEOUT_MS }
      )
    )
  ).then((results) => {
    results.forEach((result, index) => {
      if (result.status === 'rejected') {
        const { endpoint } = subscriptions[index];
        const statusCode = result.reason?.statusCode;
        // 404/410: the push service no longer knows this subscription, so forget it quietly.
        if (statusCode === 410 || statusCode === 404) {
          pushSubscriptionsDb.removeSubscription(endpoint);
          return;
        }
        console.warn(
          `[WebPush] Delivery to ${describePushService(endpoint)} failed for user ${userId}: ${describePushFailure(result.reason, endpoint)}`
        );
      }
    });
  });
}

const notificationChannels = [
  {
    id: 'webPush',
    // TODO: Web push still uses push_subscriptions. Do not remove that table until
    // browser push subscriptions are migrated into notification_channel_endpoints.
    isEnabled: (preferences) => Boolean(preferences?.channels?.webPush),
    send: ({ userId, payload }) => sendWebPushPayload(userId, payload)
  },
  {
    id: 'desktop',
    isEnabled: (preferences) => Boolean(preferences?.channels?.desktop),
    send: ({ userId, payload }) => sendDesktopNotificationToClients(userId, payload)
  },
  {
    id: 'webhook',
    // Gated by the webhook endpoint row's own `enabled` flag instead of
    // preferences.channels, which the Settings client rewrites with only its
    // known keys. The channel sends run lifecycle events only.
    isEnabled: () => true,
    // The dedupe window keeps a person from being pinged twice, but it also
    // swallows a second run of the same session that ends the same way within
    // 20 s. Each run reports its end once at the source, and receivers dedupe
    // on the event id, so every run is sent.
    bypassesDedupe: true,
    send: ({ userId, event }) => webhookNotificationsService.sendForEvent({ userId, event })
  }
];

function notifyUserIfEnabled({ userId, event }) {
  if (!userId || !event) {
    return;
  }

  const normalizedEvent = normalizeNotificationSession(event);
  const preferences = notificationPreferencesDb.getPreferences(userId);
  if (!isNotificationEventEnabled(preferences, normalizedEvent)) {
    return;
  }
  const duplicate = isDuplicate(normalizedEvent);

  const payload = buildNotificationPayload(normalizedEvent);
  for (const channel of notificationChannels) {
    if ((duplicate && !channel.bypassesDedupe) || !channel.isEnabled(preferences)) {
      continue;
    }
    Promise.resolve(channel.send({ userId, event: normalizedEvent, payload })).catch((err) => {
      console.error(`Notification channel "${channel.id}" send error:`, err);
    });
  }
}

/**
 * @param {{
 *   userId: string | number | null,
 *   provider: string,
 *   sessionId?: string | null,
 *   stopReason?: string,
 *   sessionName?: string | null
 * }} input
 */
function notifyRunStopped({ userId, provider, sessionId = null, stopReason = 'completed', sessionName = null }) {
  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      sessionId,
      kind: 'stop',
      code: 'run.stopped',
      meta: { stopReason, sessionName },
      severity: 'info',
      dedupeKey: `${provider}:run:stop:${sessionId || 'none'}:${stopReason}`
    })
  });
}

/**
 * Tells the user that a tool waits for their approval, through every channel
 * they enabled.
 *
 * @param {object} input
 * @param {string | number | null} input.userId - Owner of the run; nothing is sent without one.
 * @param {string} input.provider - Provider whose tool waits.
 * @param {string | null} [input.sessionId] - App session id the notification opens.
 * @param {string} input.requestId - Id of the approval request; each request is reported once.
 * @param {string} input.toolName - Tool the approval is for.
 * @param {string | null} [input.sessionName] - Session title; looked up from the session when absent.
 */
function notifyApprovalRequired({ userId, provider, sessionId = null, requestId, toolName, sessionName = null }) {
  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      sessionId,
      kind: 'action_required',
      code: 'permission.required',
      meta: { toolName, sessionName },
      severity: 'warning',
      requiresUserAction: true,
      dedupeKey: `${provider}:permission:${sessionId || 'none'}:${requestId}`
    })
  });
}

/**
 * Reports background work that finished after its turn had already completed.
 *
 * Uses the `stop` kind so it rides the existing "run stopped" preference rather
 * than needing a new opt-in that would default to off. No explicit dedupeKey, so
 * the default composite key collapses repeats inside the dedupe window (on the
 * channels that dedupe; the webhook sends each).
 */
function notifyBackgroundWorkCompleted({ userId, provider, sessionId = null, sessionName = null }) {
  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      sessionId,
      kind: 'stop',
      code: 'run.background_completed',
      meta: { sessionName },
      severity: 'info'
    })
  });
}

/**
 * Reports a failed agent run through every channel the user enabled.
 *
 * @param {object} input
 * @param {string | number | null} input.userId - Owner of the run; nothing is sent without one.
 * @param {string} input.provider - Provider whose run failed.
 * @param {string | null} [input.sessionId] - App session id the notification opens.
 * @param {unknown} input.error - Error or message text; repeats of the same text are deduplicated.
 * @param {string | null} [input.sessionName] - Session title; looked up from the session when absent.
 */
function notifyRunFailed({ userId, provider, sessionId = null, error, sessionName = null }) {
  const errorMessage = normalizeErrorMessage(error);

  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      sessionId,
      kind: 'error',
      code: 'run.failed',
      meta: { error: errorMessage, sessionName },
      severity: 'error',
      dedupeKey: `${provider}:run:error:${sessionId || 'none'}:${errorMessage}`
    })
  });
}

export {
  buildNotificationPayload,
  createNotificationEvent,
  notifyUserIfEnabled,
  notifyApprovalRequired,
  notifyRunStopped,
  notifyRunFailed,
  notifyBackgroundWorkCompleted
};
