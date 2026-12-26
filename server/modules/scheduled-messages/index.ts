// The HTTP surface for scheduling a message to a session, mounted by the app.
export { default as scheduledMessagesRoutes } from './scheduled-messages.routes.js';

// The timer that sends them, started and stopped with the server.
export {
  initializeScheduledMessageDispatcher,
  closeScheduledMessageDispatcher,
} from './services/scheduled-message-dispatcher.service.js';

// Used by the usage-limit-pause module, whose continuations are scheduled
// messages; cancelPendingPauses also by the sessions service, on a context clear.
export {
  USAGE_LIMIT_PAUSE_OPTION,
  cancelPendingPauses,
  readPauseAttempt,
  scheduledMessagesService,
} from './services/scheduled-messages.service.js';
