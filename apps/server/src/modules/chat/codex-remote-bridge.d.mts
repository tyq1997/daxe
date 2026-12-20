import type { Server } from 'node:http';

export const name: string;
export const BRIDGE_VERSION: number;
export const HEARTBEAT_INTERVAL_MS: number;
export const DEFAULT_POLL_INTERVAL_MS: number;
export const DEFAULT_PROBE_INTERVAL_MS: number;
export const DEFAULT_PRESENCE_INTERVAL_MS: number;
export const DEFAULT_TURN_TIMEOUT_MS: number;
export const DEFAULT_MAX_CONCURRENCY: number;
export const MCP_BLOCK_BEGIN: string;
export const MCP_BLOCK_END: string;
export const ROUTING_BLOCK_BEGIN: string;
export const ROUTING_BLOCK_END: string;
export const CODEX_SANDBOXES: string[];
export const CODEX_APPROVALS: string[];
export const AUTH_HOSTS: string[];
export const DEFAULT_CODEX_MODELS: string[];

export type CodexSandbox = 'read-only' | 'workspace-write' | 'danger-full-access';
export type CodexApproval = 'untrusted' | 'on-failure' | 'on-request' | 'never';
export type CodexFailureCode = 'AUTH' | 'QUOTA' | 'NETWORK' | 'SANDBOX' | 'ARGS' | 'UNKNOWN';

export interface CodexFailure {
  code: CodexFailureCode | string;
  message: string;
  retryable: boolean;
}

export interface CodexJsonEvent {
  type?: string;
  msg?: { type?: string; message?: string; text?: string } | string;
  item?: {
    id?: string;
    type?: string;
    text?: string;
    message?: string;
    command?: string;
    aggregated_output?: string;
    exit_code?: number | null;
    changes?: Array<{ path?: string }>;
  };
  message?: string;
  error?: { message?: string } | string;
  usage?: { input_tokens?: number; output_tokens?: number; cached_input_tokens?: number };
  thread_id?: string;
  [key: string]: unknown;
}

export interface CodexRunEvent {
  type: string;
  payload: Record<string, unknown>;
}

export interface BridgeConfig {
  channel?: string;
  key?: string;
  agentId?: string;
  cloud?: string | null;
  lan?: string[];
  origin?: string;
  token?: string;
  relayUrl?: string;
  mcpPort?: number;
  mcpKey?: string;
  codexHome?: string;
  codexBin?: string;
  binary?: string;
  command?: string;
  cwd?: string;
  worktreeRoot?: string;
  sandbox?: CodexSandbox;
  sandboxMode?: CodexSandbox;
  approvalPolicy?: CodexApproval;
  approval_policy?: CodexApproval;
  approval?: CodexApproval;
  model?: string;
  models?: unknown[];
  currentModel?: string;
  maxConcurrency?: number;
  turnTimeoutMs?: number;
  authLoginTimeoutMs?: number;
  authCodeTtlMs?: number;
  env?: Record<string, string | undefined>;
  [key: string]: unknown;
}

export interface LaunchPlan {
  command: string;
  args: string[];
  viaCmd: boolean;
}

export interface RelayResponse {
  id?: string;
  agentId?: string;
  status: number;
  type?: string;
  data: string;
}

export interface BridgeHttpError extends Error {
  status?: number;
  path?: string;
}

export interface CodexModelOption {
  id: string;
  label: string;
  group?: string;
  [key: string]: unknown;
}

export interface CodexAuthInfo {
  cliAvailable: boolean;
  version: string | null;
  authState: 'missing' | 'signed-out' | 'signed-in';
  authDetail: string;
  authFile?: 'absent' | 'valid' | 'invalid';
  loginStatus?: number | null;
  models: CodexModelOption[];
  currentModel?: string;
}

export interface PendingDeviceAuth {
  state: 'pending';
  authUrl: string;
  userCode: string;
  expiresAt: string;
}

export interface RemoteGitContext {
  remoteUrl: string;
  base: string;
  branch: string;
}

export interface BridgeOptions {
  configPath?: string;
  baseDir?: string;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  sampleResources?: (active: number, configured?: number) => unknown;
  spawnImpl?: typeof import('node:child_process').spawn;
  resolveCommand?: (command: string) => string | null;
  heartbeatIntervalMs?: number;
  activityHeartbeatMinMs?: number;
  pollIntervalMs?: number;
  presenceIntervalMs?: number;
  probeIntervalMs?: number;
  loginPollMs?: number;
  worktreeRoot?: string;
  writeManagedConfig?: boolean;
  onWarn?: (message: string) => void;
}

export interface CodexBridge {
  readonly config: BridgeConfig | null;
  readonly stopped: boolean;
  readonly started: boolean;
  readonly ready: boolean;
  readonly activeSessions: Map<string, string>;
  readonly authInfo: CodexAuthInfo;
  readonly pendingAuth: PendingDeviceAuth | null;
  readonly proxy: Server | undefined;
  readonly heartbeatIntervalMs: number;
  tick(): Promise<void>;
  start(): CodexBridge;
  stop(): Promise<void>;
  probe(force?: boolean): Promise<void>;
  startAuth(force?: boolean): Promise<void>;
  ensureManagedConfig(): { codexHome: string; configPath: string; agentsPath: string; changed: string[]; endpoint: string };
  presence(): Promise<boolean>;
}

export class BridgeError extends Error {
  code: string;
  retryable: boolean;
  constructor(message: string, code?: string, retryable?: boolean);
}

export class CodexFailureError extends BridgeError {
  failure: CodexFailure;
  constructor(failure: CodexFailure);
}

export function clean(value: unknown): string;
export function seal(key: string, direction: 'request' | 'response', value: unknown): string;
export function openPacket(key: string, direction: 'request' | 'response', packet: string): unknown;
export function forward(
  config: BridgeConfig,
  path: string,
  body: unknown,
  fetchImpl?: typeof fetch,
): Promise<RelayResponse>;
export function startMcpProxy(
  config: BridgeConfig,
  transport?: typeof forward,
): Server;
export function closeServer(server: Server | undefined): Promise<void>;

export function upsertManagedBlock(original: string, beginMarker: string, endMarker: string, body: string): string;
export function buildDaxeMcpBlock(config: BridgeConfig): string;
export function buildDaxeRoutingRule(): string;
export function ensureCodexManagedConfig(
  config: BridgeConfig,
  options?: { env?: Record<string, string | undefined>; baseDir?: string },
): { codexHome: string; configPath: string; agentsPath: string; changed: string[]; endpoint: string };

export function resolveCodexHome(
  config?: BridgeConfig,
  env?: Record<string, string | undefined>,
  baseDir?: string,
): string;
export function normalizeBridgeConfig(
  raw: unknown,
  options?: { baseDir?: string; env?: Record<string, string | undefined> },
): BridgeConfig;
export function readBridgeConfigFile(
  path: string,
  options?: { env?: Record<string, string | undefined> },
): BridgeConfig;
export function planLaunch(
  command: string,
  args: string[],
  resolveCommand?: (command: string) => string | null,
): LaunchPlan;
export function killProcessTree(child: import('node:child_process').ChildProcess): void;

export function formatCodexFailure(failure: CodexFailure): string;
export function describeError(error: unknown): string;
export function classifyCodexFailure(input: {
  stderr?: string;
  stdout?: string;
  exitCode?: number | null;
  error?: Error | null;
}): CodexFailure;
export function parseCodexJsonl(chunk: string): { events: CodexJsonEvent[]; invalid: number };
export function mapCodexJsonEvent(event?: CodexJsonEvent): CodexRunEvent[];
export function buildCodexExecArgs(options?: {
  threadId?: string;
  cwd?: string;
  model?: string;
  effort?: string;
  sandbox?: CodexSandbox;
  sandboxMode?: CodexSandbox;
  approval?: CodexApproval;
  approvalPolicy?: CodexApproval;
  approval_policy?: CodexApproval;
  auto?: boolean;
  json?: boolean;
  extraArgs?: string[];
}): string[];

export interface RunCodexTurnOptions {
  config?: BridgeConfig;
  prompt: string;
  cwd?: string;
  threadId?: string;
  model?: string;
  effort?: string;
  sandbox?: CodexSandbox;
  sandboxMode?: CodexSandbox;
  approval?: CodexApproval;
  approvalPolicy?: CodexApproval;
  approval_policy?: CodexApproval;
  auto?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: Record<string, string | undefined>;
  spawnImpl?: typeof import('node:child_process').spawn;
  resolveCommand?: (command: string) => string | null;
  extraArgs?: string[];
  onThread?: (threadId: string) => void | Promise<void>;
  onTool?: (event: CodexRunEvent) => void;
  onEvent?: (event: CodexRunEvent) => void;
}

export interface RunCodexTurnResult {
  reply: string;
  replyId: string;
  threadId: string | null;
  events: CodexRunEvent[];
  usage: Record<string, unknown> | null;
  exitCode: number;
  signal: string | null;
}

export function runCodexTurn(options: RunCodexTurnOptions): Promise<RunCodexTurnResult>;

export function isAllowedAuthUrl(value: string): boolean;
export function parseDeviceAuthOutput(text: string): {
  authUrl: string | null;
  userCode: string | null;
  rejectedUrls: string[];
};

export function collectCodexModels(
  config?: BridgeConfig,
  options?: { env?: Record<string, string | undefined>; baseDir?: string },
): { models: CodexModelOption[]; currentModel?: string };
export function probeCodex(
  config?: BridgeConfig,
  options?: {
    env?: Record<string, string | undefined>;
    spawnImpl?: typeof import('node:child_process').spawn;
    resolveCommand?: (command: string) => string | null;
    baseDir?: string;
    versionTimeoutMs?: number;
    statusTimeoutMs?: number;
  },
): Promise<CodexAuthInfo>;

export function runGit(
  args: string[],
  options?: { cwd?: string; input?: string; timeoutMs?: number },
): Promise<string>;
export function ensureRemoteGitCredential(
  config: BridgeConfig,
  remoteUrl: string,
  options?: { fetchImpl?: typeof fetch; runGitImpl?: typeof runGit },
): Promise<void>;
export function assertRemoteGit(remoteGit: RemoteGitContext): RemoteGitContext;
export function prepareRemoteWorktree(
  remoteGit: RemoteGitContext,
  options?: { root?: string; runGitImpl?: typeof runGit },
): Promise<string>;
export function pushRemoteWorktree(
  worktreeDir: string | undefined,
  remoteGit: RemoteGitContext,
  options?: { root?: string; runGitImpl?: typeof runGit },
): Promise<{ head: string | null; branch: string; pushed: boolean; dirty: boolean }>;

export function createCodexBridge(rawConfig?: BridgeConfig, options?: BridgeOptions): CodexBridge;
export function runCodexLoginCli(
  config: BridgeConfig,
  options?: {
    env?: Record<string, string | undefined>;
    spawnImpl?: typeof import('node:child_process').spawn;
    resolveCommand?: (command: string) => string | null;
  },
): Promise<void>;
