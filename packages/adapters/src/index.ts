/** Daex agent adapters public surface. */
export * from './types.ts';
export * from './supervisor.ts';
export * from './trace-steps.ts';
/** TAN-11193：ACP 有效进展探针，轮巡适配器与回归测试共用同一口径。 */
export { acpActivity, acpProgressKind, TURN_IDLE_MS } from './turn-progress.ts';
/** TAN-11065：OpenClaw Gateway 会话/事件/scope 桥接（可注入 transport）。 */
export * from './openclaw.ts';

export { canLaunchDsh, DshAdapter, hasDshCliIdentity, mergeDshEnv } from './dsh.ts';
export { resolveBinPath } from './gemini.ts';
export { DshChatHistory, readDshCompressedHistory } from './dsh-chat-history.ts';
export {
  BoundedLru, fileSignature, iterateJsonlBackwards, iterateJsonlForwards, jsonlReadStats,
  JSONL_TAIL_CHUNK_BYTES, JSONL_TAIL_THRESHOLD_BYTES, resetJsonlReadStats,
  type JsonlLine,
} from './session-tail.ts';
export { CodexAdapter } from './codex.ts';
export * from './codex-chat.ts';
export { workBuddyAcpSession, workBuddyCliAuth } from './workbuddy-acp.ts';
export {
  classifyTraeLogin,
  isTraeLoggedIn,
  isTraeLoggedOutText,
  parseTraeVersion,
  resolveTraeExecutable,
  traeAcpArgs,
  traeAcpMemoryServers,
  traeAcpSession,
  traeModelSettings,
} from './trae-acp.ts';
export type { TraeAcpOptions, TraeAcpSessionResult } from './trae-acp.ts';
export { createDshChatSession, dshChatSettings, dshModelCatalog, DshWriterBusyError, sendDshChatTurn } from './dsh-chat-settings.ts';
/** TAN-11057：App Server 原生线程（独立模块，exec 入口保持兼容）。 */
export {
  CodexAppServerAdapter,
  CodexAppServerChannel,
  CodexAppServerIdentityError,
  CodexAppServerSessionStore,
  mapAppServerNotification,
  normalizeAppServerCwd,
  notificationDedupeKey,
  parseJsonRpcLine,
  splitJsonRpcLines,
} from './codex-app-server.ts';
export type {
  AppServerNotificationResult,
  CodexAppServerChannelOptions,
  CodexAppServerIdentity,
  CodexAppServerMapContext,
  CodexAppServerMessage,
  CodexAppServerOptions,
  CodexAppServerSessionRecord,
} from './codex-app-server.ts';
export { ClaudeCodeAdapter } from './claude.ts';
export { createCozeAdapter, CozeError, mapCozeBodyCode, mapCozeError } from './coze.ts';
export type {
  CozeAdapter,
  CozeBotInfo,
  CozeChatDetail,
  CozeChatStatus,
  CozeConfig,
  CozeErrorCode,
  CozeMode,
  CozeProbeResult,
  CozeProbeStatus,
  CozeToolCall,
  CozeToolOutput,
  CozeVerifyResult,
} from './coze.ts';
export {
  CustomCliAdapter,
  MAPPABLE_EVENT_TYPES,
  type OutputMapping,
} from './custom-cli.ts';
export { AcpAdapter, AcpConfigError, mapAcpUpdate } from './acp.ts';
export type { AcpAdapterOptions, AcpConfig } from './acp.ts';
export { createWorkBuddyAdapter } from './workbuddy.ts';
export {
  FetchGatewayTransport,
  WorkBuddyGatewayError,
  WorkBuddyHttpAdapter,
  WORKBUDDY_CLI_HTTP_BETA,
  WORKBUDDY_GATEWAY_ERROR_CODES,
  isFullUpstreamId,
  isUsableJobId,
  mapAcpRpcError,
  mapGatewayError,
  mapNetworkError,
  normalizeWorkBuddyCwd,
} from './workbuddy-http.ts';
export type {
  AcpResumeInput,
  AcpResumeResult,
  DispatchWorkBuddyInput,
  DispatchWorkBuddyResult,
  GatewayResponse,
  GatewayTransport,
  HttpRequestInit,
  SseEvent,
  StopWorkBuddyInput,
  WorkBuddyAcpCapability,
  WorkBuddyDispatchIdentity,
  WorkBuddyGatewayErrorCode,
  WorkBuddyHttpConfig,
  WorkBuddyLocalIdentity,
  WorkBuddyModelReadback,
} from './workbuddy-http.ts';
export { GeminiCliAdapter } from './gemini.ts';
export { AntigravityAdapter, createAntigravityAdapter } from './antigravity.ts';
export { antigravityAcpTurn } from './antigravity-acp.ts';
export { grokAcpModels, grokAcpTurn, grokAuthMethod } from './grok-acp.ts';
export type { GrokAcpProcessOptions, GrokAcpTurnOptions } from './grok-acp.ts';
export type { AntigravityAdapterOptions, AntigravityDetection } from './antigravity.ts';
export { SuperAgentAdapter } from './superagent.ts';
export type { SuperAgentAdapterConfig, SuperAgentProbe } from './superagent.ts';
export * from './detect.ts';
