export { appendFilesInputTag, buildCodexInputItems, normalizeImageDescriptors } from './image-attachments.js';
export { createCompleteMessage, createNormalizedMessage } from './utils.js';
export type { AnyRecord, ProviderRuntimeContext, ProviderRuntimeWriter } from './types.js';

// Database and Providers share the persisted session-pin summary contract.
export type { SessionPinRecord } from './types.js';
// Providers uses these shared request payloads, validators and response helpers.
export type { CustomProviderModelEffort, CustomProviderModelInput, LLMProvider, McpScope, McpTransport, ProviderSkillCreateFile, ProviderSkillCreateInput, UpsertProviderMcpServerInput } from './types.js';
export { AppError, asyncHandler, createApiSuccessResponse, SIDE_QUESTION_ID_PATTERN } from './utils.js';

// Providers uses the shared history and runtime summary contracts through this barrel.
export type { BackgroundTaskSummary, ClearedContextSegment, FetchHistoryOptions, FetchHistoryResult, NormalizedMessage, SubagentTimelineSource, WorkflowAgentActivity } from './types.js';
export { sliceTailPage } from './utils.js';

// Session persistence uses canonical path normalization and fork/history metadata.
export { normalizeProjectPath } from './utils.js';
export type { SessionForkAncestor } from './types.js';

// Providers' Antigravity adapters: the contracts they implement and exchange.
export type {
  IProviderAuth,
  IProviderFork,
  IProviderModels,
  IProviderRuntime,
  IProviderSessions,
  IProviderSessionSynchronizer,
  IProviderSkills,
} from './interfaces.js';
export type {
  CliVersionProbe,
  ProviderAuthStatus,
  ProviderCurrentActiveModel,
  ProviderMcpServer,
  ProviderModelOption,
  ProviderModelsDefinition,
  ProviderPermissionDecision,
  ProviderSkillSource,
  SideQuestionOutcome,
} from './types.js';

// Providers' Antigravity adapters: the helpers they have in common with the other providers.
export { appendImagesInputTag, parseFilesInputTag, parseImagesInputTag } from './image-attachments.js';
export {
  buildDefaultProviderCurrentActiveModel,
  errorMessage,
  findFilesRecursivelyCreatedAfter,
  generateMessageId,
  normalizeProviderTimestamp,
  normalizeSessionName,
  probeCliVersion,
  readFileTimestamps,
  readJsonConfig,
  readObjectRecord,
  readOptionalString,
  readStringArray,
  readStringRecord,
  sanitizeLeafDirectoryName,
  SIDE_CONVERSATION_BOUNDARY_PROMPT,
  SIDE_CONVERSATION_DEVELOPER_INSTRUCTIONS,
  SIDE_QUESTION_ANSWER_SEPARATOR,
  stripWrappingQuotes,
  writeJsonConfig,
} from './utils.js';

// Providers' Antigravity skills and MCP adapters: the project folders the CLI reads.
export { addUniqueProviderSkillSource, listFoldersUpToGitRoot } from './utils.js';

// Providers' Antigravity adapters: where the CLI stores conversations and how its records are read.
export {
  getAntigravityConversationDbPath,
  getAntigravityDataDir,
  getAntigravityTranscriptPath,
  normalizeAntigravityTokenUsage,
  normalizeAntigravityToolCall,
  parseAntigravityModelVariant,
  readPackedProtobufVarints,
  readProtobufFields,
  stripAntigravityTags,
} from './utils.js';

// The Codex sessions provider reads rollout metadata and normalizes transcript rows.
export { toImageAttachments } from './image-attachments.js';
export { prepareTranscriptMessages } from './message-unification.js';
export { extractFirstValidJsonlData, readNewlineDelimitedLines, truncateSubagentActivity } from './utils.js';
export type { MemoryCitation, SubagentActivity, SubagentInfo } from './types.js';
