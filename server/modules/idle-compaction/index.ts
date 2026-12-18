// initializeIdleCompaction / closeIdleCompaction: used by the server entrypoint
// to start and stop compacting idle Claude chats before their prompt cache expires.
export { closeIdleCompaction, initializeIdleCompaction } from './services/idle-compaction.service.js';
