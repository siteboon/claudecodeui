export { appendFilesInputTag, appendImagesInputTag, parseImagesInputTag, buildCodexInputItems, normalizeImageDescriptors } from './image-attachments.js';

// Providers, Agent response collection, and Websocket Shell launches consume these shared contracts.
export type {
  IProvider,
  IProviderAuth,
  IProviderFork,
  IProviderMcp,
  IProviderModels,
  IProviderRuntime,
  IProviderSessions,
  IProviderSessionSynchronizer,
  IProviderSkills,
} from './interfaces.js';
export type {
  AnyRecord,
  ChatTurnDispatchResult,
  SideQuestionOutcome,
  AuthenticatedWebSocketRequest,
  BackgroundTaskSummary,
  LLMProvider,
  ProviderPermissionDecision,
  WorkflowAgentActivity,
  CliVersionProbe,
  FetchHistoryOptions,
  FetchHistoryResult,
  McpScope,
  NormalizedMessage,
  ProviderAuthStatus,
  ProviderCurrentActiveModel,
  ProviderMcpServer,
  ProviderModelsDefinition,
  ProviderModelOption,
  ProviderRunFunction,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
  ProviderSkillSource,
  SideQuestion,
  SideQuestionEvent,
  SideQuestionRuntime,
  UpsertProviderMcpServerInput,
} from './types.js';
export {
  AppError,
  SIDE_QUESTION_ID_PATTERN,
  SIDE_CONVERSATION_DEVELOPER_INSTRUCTIONS,
  SIDE_CONVERSATION_BOUNDARY_PROMPT,
  buildDefaultProviderCurrentActiveModel,
  buildLookupMap,
  extractFirstValidJsonlData,
  buildProviderCliEnv,
  createCompleteMessage,
  createNormalizedMessage,
  findFilesRecursivelyModifiedAfter,
  generateMessageId,
  normalizeProjectPath,
  normalizeSessionName,
  parseIncomingJsonObject,
  probeCliVersion,
  parseCliVersion,
  readFileTimestamps,
  readJsonConfig,
  readObjectRecord,
  readProtobufFields,
  normalizeAntigravityTokenUsage,
  normalizeAntigravityToolCall,
  parseAntigravityModelVariant,
  readOptionalString,
  readStringArray,
  readStringRecord,
  resolveConfiguredCliExecutable,
  runProviderCliCommand,
  sanitizeLeafDirectoryName,
  sliceTailPage,
  stripAnsiSequences,
  stripAntigravityTags,
  writeJsonConfig,
} from './utils.js';

export { getLinuxFileLockIdentity, parseLinuxExclusiveFileLocks } from './utils.js';

export { getGlobalImageAssetsDir, isImageAttachmentDescriptor, normalizeAttachmentDescriptors, parseFilesInputTag } from './image-attachments.js';
export type { ChatAttachmentDescriptor } from './image-attachments.js';

export type { SessionPinRecord, ClearedContextSegment, SessionForkAncestor, McpTransport, CustomProviderModelEffort, CustomProviderModelInput, ProviderSkillCreateFile, ProviderSkillCreateInput } from './types.js';
export { asyncHandler, createApiSuccessResponse } from './utils.js';
