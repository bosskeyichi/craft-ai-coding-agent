export type { Stage, ToolContext, ToolDefinition, ToolResult, ToolSpec } from './tools/types';
export { STAGE_LABELS, fail, succeed, toToolSpec } from './tools/types';
export { defaultTools, STAGE_TOOLS, createToolRegistry, listToolSpecs } from './tools/registry';
export { listDirTool } from './tools/list-dir';
export { globTool, globToRegExp } from './tools/glob';
export { grepTool } from './tools/grep';
export { readTool } from './tools/read';
export { writeTool } from './tools/write';
export { editTool } from './tools/edit';
export { bashTool, MAX_COMMAND_LENGTH } from './tools/bash';
export { resolveInside, toPosixRel, WorkspacePathError } from './workspace/safe-path';
export {
  DEFAULT_CHECKPOINT_DIR,
  CheckpointError,
  checkpointRelPath,
  createFileCheckpointStore,
} from './workspace/checkpoints';
export type { CheckpointCapture, CheckpointRecorder } from './tools/types';
export type {
  CaptureInput,
  CheckpointRecord,
  CheckpointSink,
  CheckpointStore,
  FileCheckpointStoreOptions,
  ListCheckpointsQuery,
  UndoFileResult,
  UndoInput,
  UndoResult,
} from './workspace/checkpoints';
export {
  CheckpointRequestError,
  listCheckpoints,
  parseCheckpointQuery,
  parseUndoBody,
  toCheckpointError,
  undoCheckpoints,
} from './web/checkpoints';
export type { LLMMessage, LLMProvider, LLMRequest, LLMResponse, StreamEvent, ToolCall } from './llm/provider';
export { collectStream, eventsFromResponse, splitText, streamOf, tapEvents, TEXT_CHUNK_SIZE } from './llm/streaming';
export { ScriptedProvider, callTool } from './llm/scripted-provider';
export { DemoProvider } from './llm/demo-provider';
export { OpenAICompatibleProvider } from './llm/openai-provider';
export type { OpenAIProviderOptions } from './llm/openai-provider';
export {
  PROVIDER_NAME_PATTERN,
  createRegisteredProvider,
  createSwitchingProviderFactory,
  getProviderFactory,
  listProviders,
  registerProvider,
  unregisterProvider,
} from './llm/registry';
export type {
  ProviderBuildOptions,
  ProviderFactory,
  ProviderSwitcher,
  ProviderSwitcherOptions,
} from './llm/registry';
export {
  APPROVAL_REQUIRED_TOOLS,
  createApprovalGate,
  wrapToolWithApproval,
} from './agent/approval';
export type {
  ApprovalDecision,
  ApprovalGate,
  ApprovalGateOptions,
  ApprovalKind,
  ApprovalListener,
  ApprovalRecord,
  ApprovalRequestInput,
  ApprovalStatus,
  ApprovalToolContext,
} from './agent/approval';
export {
  DEFAULT_MAX_PLAN_STEPS,
  PLAN_STAGES,
  PLAN_TOOLS,
  PLAN_VERSION,
  PlanError,
  applyPlanConfirmed,
  assertPlan,
  buildPlan,
  comparePlanWithTrace,
  extractKeywordHint,
  extractPathHint,
  formatPlan,
  parsePlan,
  planToTaskText,
  serializePlan,
  toPlanPrompt,
} from './agent/plan';
export type {
  AgentPlan,
  ApplyPlanOptions,
  BuildPlanOptions,
  ExecutablePlan,
  ExecutableStep,
  PlanAlignment,
  PlanErrorCode,
  PlanInput,
  PlanSource,
  PlanStep,
  PlanSummary,
  SkippedStep,
} from './agent/plan';
export { SYSTEM_PROMPT, TASK_TEMPLATE } from './agent/policy';
export {
  MUTATING_REPEAT_THRESHOLD,
  READONLY_REPEAT_THRESHOLD,
  STALL_STREAK_THRESHOLD,
  buildConvergenceHint,
  buildDecisionSummary,
  buildRepeatStopHint,
  buildStrictRetryHint,
  callFingerprint,
  detectConvergence,
  detectRepeatedEdit,
  editFingerprint,
  errorCodeOf,
  extractCandidate,
  needsStrictRetry,
  normalizeArgs,
  parseDecision,
  repairJson,
  repeatThresholdOf,
  resultFingerprint,
} from './agent/repair';
export type {
  ConvergenceReason,
  ConvergenceResult,
  Decision,
  DecisionSummaryInput,
  DecisionStepLike,
  DoneDecision,
  ParseDecisionResult,
  ParseFailReason,
  RepeatEditResult,
  ToolDecision,
} from './agent/repair';
export { detectStepConvergence, runAgent, toConvergenceSteps } from './agent/loop';
export {
  TRACE_VERSION,
  assertTrace,
  buildTrace,
  parseTrace,
  serializeTrace,
  toIsoTimestamp,
  toTraceResult,
  toTraceStep,
  writeTraceFile,
} from './agent/trace';
export type {
  AgentTrace,
  AgentTraceSummary,
  BuildTraceOptions,
  ToTraceStepOptions,
  TraceStep,
  TraceStepResult,
} from './agent/trace';
export type { AgentOptions, AgentRun, AgentStep } from './agent/loop';
export {
  CHARS_PER_TOKEN,
  DEFAULT_KEEP_RECENT_TURNS,
  DEFAULT_MAX_SUMMARY_CHARS,
  OMITTED_MARKER_PREFIX,
  TASK_CLIP_CHARS,
  buildOmittedMarker,
  compressMessages,
  estimateMessageTokens,
  estimateMessagesTokens,
  estimateTokens,
} from './agent/context-compress';
export type { CompressOptions, CompressResult } from './agent/context-compress';
export {
  TASK_TIER,
  TIER_ORDER,
  escalateTier,
  profileTask,
  routeModelForTask,
  shouldSwitch,
  toConfigurePatch,
} from './agent/model-route';
export type {
  ModelRouteCandidate,
  RouteComplexity,
  RouteDecision,
  RouteTaskProfile,
  RouteTaskType,
  RouteTier,
} from './agent/model-route';
export {
  EXIT_COMMANDS,
  isExitCommand,
  isIgnorableLine,
  runInteractiveSession,
} from './cli-interactive';
export type {
  InteractiveOutput,
  InteractiveSessionOptions,
  InteractiveSessionResult,
  InteractiveTurn,
  InteractiveTurnStatus,
} from './cli-interactive';
export {
  SESSION_VERSION,
  appendTurn,
  createSession,
  makeTurnRecord,
  parseSession,
  readSessionFile,
  serializeSession,
  summarizeSession,
  writeSessionFile,
} from './session-store';
export type { SessionRecord, SessionTurnRecord, SessionTurnStatus } from './session-store';
export {
  AGENT_EVENT_TYPES,
  DEFAULT_EVENT_LIMIT,
  EventStoreError,
  MAX_EVENT_LIMIT,
  MAX_EVENT_PAYLOAD_BYTES,
  assertEventType,
  normalizeLimit,
  toEventTimestamp,
} from './events/types';
export type {
  AgentEventType,
  AppendEventInput,
  EventRecord,
  EventSessionSummary,
  EventStore,
  EventStoreErrorCode,
  ForkEventsInput,
  ForkEventsResult,
  ListEventsQuery,
} from './events/types';
export { createMemoryEventStore } from './events/memory-store';
export { EVENTS_DDL, applyEventsSchema, eventsTable } from './events/schema';
export { createSqliteEventStore, openEventLogForRead, summarizeSessions } from './events/sqlite-store';
export type { SqliteEventStoreOptions } from './events/sqlite-store';
export { createEventRecorder, toStepRecord, toStreamEventRecord } from './events/recorder';
export type { EventLogBinding, EventRecorder } from './events/recorder';
export {
  EventRequestError,
  bindRunEvents,
  defaultRunId,
  groupReplayTurns,
  handleForkEvents,
  handleListEventSessions,
  handleListEvents,
  parseEventQuery,
  parseForkBody,
  toEventRequestError,
  toSessionsPayload,
} from './web/events';
export type {
  EventLogOptions,
  EventRequestError as EventWebError,
  ReplayTurn,
  RunEventBinding,
} from './web/events';
export {
  MAX_BODY_BYTES,
  RunRequestError,
  SSE_EVENTS,
  createWebServer,
  extractVerification,
  parseRunRequest,
  runWebTask,
  runWebTaskStream,
  sseFrame,
  streamRun,
  toSsePayload,
} from './web/server';
export type {
  SseEventName,
  SsePayload,
  WebRunPayload,
  WebServer,
  WebRunDeps,
  WebServerOptions,
  WebStreamSink,
  WebVerification,
} from './web/server';
export {
  DEFAULT_SESSIONS_DIR,
  SESSION_NAME_PATTERN,
  SessionRequestError,
  assertSessionName,
  deleteSession,
  // 磁盘会话文件的列表以 listSessionFiles 导出；listSessions 这个公开名字留给宿主 API 的内存会话。
  listSessions as listSessionFiles,
  readSession,
  resolveSessionsDir,
  sessionFilePath,
  toSessionSummary,
} from './web/sessions';
export {
  HOST_SESSION_ID_PATTERN,
  HostApiError,
  cancel,
  closeSession,
  createAgentSession,
  getApprovalGate,
  listApprovals,
  listSessions,
  resolveApproval,
  runTask,
  setApprovalAutoRun,
  subscribeEvents,
} from './host/api';
export {
  ORCHESTRATION_ROLES,
  ROLE_LABELS,
  OrchestrationError,
  orchestrate,
  planOrchestration,
  runOrchestration,
} from './host/orchestrator';
export type {
  OrchestrationAgentResult,
  OrchestrationAgentStatus,
  OrchestrationDeps,
  OrchestrationMode,
  OrchestrationPlan,
  OrchestrationRequest,
  OrchestrationResult,
  OrchestrationRole,
  OrchestrationStatus,
  OrchestrationStep,
} from './host/orchestrator';
export {
  WorkbenchRequestError,
  assertWorkbenchSessionId,
  closeWorkbenchSession,
  createWorkbenchSession,
  listWorkbenchSessions,
  parseCreateSessionBody,
  toWorkbenchError,
  toWorkbenchView,
} from './host/workbench';
export {
  ApprovalRequestError,
  WorkflowRequestError,
  approvalListPayload,
  buildPlanPayload,
  parseApprovalBody,
  parseAutoRunBody,
  parsePlanBody,
  parsePlanRunBody,
  parseProviderBody,
  planToRunTask,
  providerPayload,
  resolveApprovalPayload,
  setAutoRunPayload,
  switchProviderPayload,
} from './web/workflow';
export type {
  ApprovalListPayload,
  ApprovalResolveBody,
  PlanPayload,
  PlanRequestBody,
  PlanRunBody,
} from './web/workflow';
export type {
  WorkbenchCloseResult,
  WorkbenchCreateDeps,
  WorkbenchCreateInput,
  WorkbenchSessionView,
} from './host/workbench';
export {
  HttpClientError,
  createHttpClient,
  parseSseFrames,
} from './sdk/client';
export type {
  HealthResponse as SdkHealthResponse,
  HealthRunCounters,
  HttpClient,
  HttpClientErrorCode,
  HttpClientOptions,
  ParsedSseFrame,
  RunOptions,
  RunStreamResult,
  SdkSessionSummary,
} from './sdk/client';
export { exportSession, hostSessions, importSession } from './host/sessions';
export type {
  ExportSessionResult,
  HostStoredSessionSummary,
  ImportSessionOptions,
  ImportSessionResult,
} from './host/sessions';
export type {
  CreateAgentSessionOptions,
  SessionCompressionOptions,
  HostApiErrorCode,
  HostEvent,
  HostEventListener,
  HostSessionInfo,
  HostTaskResult,
  HostTaskStatus,
  RunTaskOptions,
} from './host/api';
export type { WebSessionSummary } from './web/sessions';
export {
  FALLBACK_ERROR_CODE,
  createObservability,
  normalizeErrorPayload,
} from './web/observability';
export type {
  NormalizedErrorEnvelope,
  Observability,
  ObservabilityOptions,
  ObservabilitySnapshot,
  RunCounters,
  RunOutcome,
} from './web/observability';
export {
  FRONTEND_DIST_DIR,
  FRONTEND_INDEX_FILE,
  FRONTEND_NOT_BUILT,
  contentTypeFor,
  createStaticServer,
  toDistRelativePath,
} from './web/static';
export type { StaticFile, StaticMiss, StaticResult, StaticServerOptions } from './web/static';
export {
  CORE_TOOL_NAMES,
  EXTENSION_HOOKS,
  EXTENSION_KINDS,
  ExtensionRegistryError,
  getExtension,
  listExtensionTools,
  listExtensions,
  registerExtension,
  runExtensionHooks,
  unregisterExtension,
} from './extensions/registry';
export type {
  ExtensionDefinition,
  ExtensionDescriptor,
  ExtensionErrorCode,
  ExtensionHook,
  ExtensionHookContext,
  ExtensionHookName,
  ExtensionKind,
  ExtensionPanel,
  ExtensionProvider,
  ExtensionRegisterOptions,
  HookOutcome,
} from './extensions/registry';

/** 上下文引擎（语法切分 + 关键词 + 向量 + 混合检索）。 */
export {
  buildContextIndex,
  chunkEmbeddingText,
  clearContextCache,
  ensureContextIndex,
  formatHybridHits,
  hybridSearch,
  rrfScore,
  searchContext,
} from './context/index';
export type { ContextIndex, ContextSearchReport, HybridHit, HybridSearchOptions, IndexStats } from './context/index';
export { LANGUAGE_BY_EXTENSION, chunkSource, detectLanguage, isIndexableSource, treeSitterStatus } from './context/syntax';
export type { ChunkKind, ChunkOptions, ChunkResult, CodeChunk } from './context/syntax';
export { collectSourceFiles, scoreLine, searchKeywords, tokenizeQuery } from './context/keyword';
export type { KeywordHit, KeywordSearchOptions, KeywordSearchResult } from './context/keyword';
export { HashingEmbedder, cosine, defaultEmbedder, normalize } from './context/embedding';
export type { EmbeddingProvider } from './context/embedding';

/** LSP 语义来源（最小集：定义 / 引用 / 悬停 / 文档符号）。 */
export {
  SemanticClient,
  TreeSitterSemanticProvider,
  crossFileDefinition,
  defaultSemanticProvider,
  fromFileUri,
  identifierAt,
  toFileUri,
  workspaceDefinitions,
} from './lsp/index';
export type {
  DefinitionResult,
  DocumentSymbolsResult,
  HoverResult,
  ReferenceResult,
  SemanticLevel,
  SemanticProvider,
  SemanticSymbol,
  WorkspaceSymbolLocation,
} from './lsp/index';
export { safeNotify } from './agent/metrics-sink';
export type { LlmRequestMetric, RunMetricsSink, ToolRunMetric } from './agent/metrics-sink';
export { resolveUsage } from './agent/loop';
export type { TokenUsage } from './llm/provider';
export { sumUsage, toTokenUsage } from './llm/openai-provider';
export { DURATION_BUCKETS_MS, createMetricsRegistry } from './web/metrics';
export type {
  CostSnapshot,
  CounterSample,
  GaugeSample,
  HistogramSample,
  MetricUnit,
  MetricsRegistry,
  MetricsRegistryOptions,
  MetricsSnapshot,
  ModelCostRow,
  SessionCostRow,
} from './web/metrics';
export {
  DEFAULT_PRICING_ENTRIES,
  computeCost,
  createPricingTable,
  mergeCost,
  normalizePriceEntry,
  parsePricingFile,
  serializePricingFile,
} from './agent/pricing';
export type {
  CostBreakdown,
  ModelPrice,
  PricingEntry,
  PricingFileShape,
  PricingTable,
} from './agent/pricing';
export {
  MAX_INTERVAL_MINUTES,
  MIN_INTERVAL_MINUTES,
  ROUTINE_AT_PATTERN,
  ROUTINE_ID_PATTERN,
  RoutineRequestError,
  computeNextRun,
  createRoutineScheduler,
  createRoutineStore,
  normalizeSchedule,
  parseAt,
} from './host/routines';
export type {
  RoutineRecord,
  RoutineRunner,
  RoutineRunStatus,
  RoutineSchedule,
  RoutineScheduler,
  RoutineSchedulerOptions,
  RoutineStore,
  RoutineStoreOptions,
} from './host/routines';
export {
  assertRoutineId,
  defaultRoutineId,
  parseCreateBody as parseRoutineCreateBody,
  parsePatchBody as parseRoutinePatchBody,
  parseRoutineRoute,
  toRoutineView,
} from './web/routines';
export type {
  RoutineCreateBody,
  RoutinePatchBody,
  RoutineRoute,
  RoutineView,
} from './web/routines';
