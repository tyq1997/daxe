import type { Server } from 'node:http';

export interface TraeBridgeConfig {
  channel?: string;
  key?: string;
  agentId?: string;
  cloud?: string;
  lan?: string[];
  origin?: string;
  token?: string;
  relayUrl?: string;
  mcpPort?: number;
  mcpKey?: string;
  maxConcurrency?: number;
  autoDecisions?: boolean;
  permission?: string;
  cliEntry?: string;
  cliNode?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  workDir?: string;
  dataDir?: string;
  gitRoot?: string;
  authProbeMs?: number;
  modelProbeMs?: number;
  presenceHeartbeatMs?: number;
  timeoutMs?: number;
  loginTimeoutMs?: number;
  loginPollMs?: number;
  loginArgs?: string[];
  probeTimeoutMs?: number;
  bridgeOptions?: Partial<TraeBridgeOptions>;
  [key: string]: unknown;
}

export interface TraeCli {
  command: string;
  entry?: string;
  binary?: string;
  args?: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export interface TraeModelEffort {
  id: string;
  label: string;
  description?: string;
}

export interface TraeModel {
  id: string;
  label: string;
  description?: string;
  group?: string;
  efforts?: TraeModelEffort[];
  defaultEffort?: string;
}

export interface TraeModelCatalog {
  models: TraeModel[];
  currentModel?: string;
  currentEffort?: string;
}

export interface ForwardResponse {
  id: string;
  agentId: string;
  status: number;
  type: string;
  data: string;
}

export interface RemoteGitContext {
  remoteUrl: string;
  base: string;
  branch: string;
}

export interface TraeBridgeState {
  authState: 'missing' | 'signed-out' | 'signed-in';
  authError?: string;
  version?: string;
  models: TraeModel[];
  currentModel?: string;
}

export interface TraeUpdate {
  kind: 'text' | 'tool_call' | 'permission';
  text?: string;
  phase?: string;
  toolCallId?: string;
  title?: string;
  status?: string;
  toolKind?: string;
  approved?: boolean;
  optionId?: string;
}

export interface TraeRuntimeProbe {
  authState: 'missing' | 'signed-out' | 'signed-in';
  version?: string;
  error?: string;
}

export interface TraeCliResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  output: string;
  error?: Error;
}

export interface TraeBridgeOptions {
  config?: TraeBridgeConfig | (() => TraeBridgeConfig);
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  logger?: { warn?: (...args: unknown[]) => void; info?: (...args: unknown[]) => void };
  heartbeatMs?: number;
  pollIntervalMs?: number;
  authProbeMs?: number;
  modelProbeMs?: number;
  presenceHeartbeatMs?: number;
  workDir?: string;
  dataDir?: string;
  gitRoot?: string;
  signal?: AbortSignal;
  onUpdate?: (event: TraeUpdate) => void;
}

export const name: string;
export const BRIDGE_VERSION: number;
export const HEARTBEAT_MS: number;
export const AUTH_STATES: string[];
export const DEFAULT_POLL_INTERVAL_MS: number;
export const DEFAULT_AUTH_PROBE_MS: number;
export const DEFAULT_MODEL_PROBE_MS: number;
export const DEFAULT_PRESENCE_HEARTBEAT_MS: number;
export const DEFAULT_TURN_TIMEOUT_MS: number;

export function seal(key: string, direction: 'request' | 'response', value: unknown): string;
export function openPacket(key: string, direction: 'request' | 'response', packet: string): unknown;
export function forward(
  config: TraeBridgeConfig,
  path: string,
  body: unknown,
  fetchImpl?: typeof fetch,
): Promise<ForwardResponse>;
export function startMcpProxy(
  config: TraeBridgeConfig,
  transport?: (config: TraeBridgeConfig, path: string, body: unknown) => Promise<ForwardResponse>,
): Server;

export function runGit(
  args: string[],
  options?: { cwd?: string; input?: string; timeoutMs?: number },
): Promise<string>;
export function ensureRemoteGitCredential(
  config: TraeBridgeConfig,
  remoteUrl: string,
  send?: (config: TraeBridgeConfig, path: string, body: unknown) => Promise<unknown>,
): Promise<void>;
export function prepareRemoteWorktree(
  remoteGit: RemoteGitContext,
  options?: { root?: string },
): Promise<string>;
export function pushRemoteWorktree(worktreeDir: string, remoteGit: RemoteGitContext): Promise<void>;

export function traeCliCandidates(config?: TraeBridgeConfig, env?: NodeJS.ProcessEnv): string[];
export function resolveTraeCli(
  config?: TraeBridgeConfig,
  env?: NodeJS.ProcessEnv,
  options?: { cwd?: string },
): TraeCli | undefined;
export function buildTraeSpawn(
  command: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  platform?: NodeJS.Platform,
): { command: string; args: string[]; windowsVerbatimArguments: boolean };
export function traeAcpArgs(args?: readonly string[], permission?: string): string[];

export function parseTraeVersion(output: string): string | null;
export function isTraeLoggedIn(output: string, exitCode: number | null): boolean;
export function classifyTraeLogin(output: string, exitCode: number | null): 'signed-in' | 'signed-out';
export function execTraeCli(
  cli: TraeCli,
  args: string[],
  options?: {
    timeoutMs?: number;
    signal?: AbortSignal;
    stdin?: 'inherit' | 'ignore';
    onStdout?: (line: string) => void;
    onStderr?: (line: string) => void;
  },
): Promise<TraeCliResult>;
export function probeTraeRuntime(
  cli: TraeCli,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<TraeRuntimeProbe>;
export function traeModelCatalog(result: unknown): TraeModelCatalog;
export function probeTraeModels(
  cli: TraeCli,
  options?: {
    signal?: AbortSignal;
    cwd?: string;
    requestTimeoutMs?: number;
    initTimeoutMs?: number;
  },
): Promise<TraeModelCatalog>;

export function shouldAutoAllow(input: {
  auto?: boolean;
  permission?: string;
  autoDecisions?: boolean;
}): boolean;
export function runAcpTurn(
  cli: TraeCli,
  message: {
    prompt: string;
    nativeId?: string;
    sessionId?: string;
    model?: string;
    effort?: string;
    images?: Array<{ data?: string; mimeType?: string; mediaType?: string }>;
    timeoutMs?: number;
  },
  options?: {
    signal?: AbortSignal;
    permission?: string;
    autoApprove?: boolean;
    mcpServers?: unknown[];
    requestTimeoutMs?: number;
    initTimeoutMs?: number;
    onSession?: (nativeId: string) => Promise<void> | void;
    onUpdate?: (event: TraeUpdate) => void;
  },
): Promise<{
  sessionId: string;
  reply: string;
  toolEvents: TraeUpdate[];
  settings?: TraeModelCatalog;
}>;

export function createTraeBridge(options?: TraeBridgeOptions): {
  state: TraeBridgeState;
  start(): void;
  stop(): void;
  tick(): Promise<void>;
  readonly polling: boolean;
  readonly activeCount: number;
};

export function runLoginCli(options?: {
  config?: TraeBridgeConfig;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  error?: (line: string) => void;
  signal?: AbortSignal;
  workDir?: string;
  loginTimeoutMs?: number;
  loginPollMs?: number;
}): Promise<number>;
export function main(argv?: string[], env?: NodeJS.ProcessEnv): Promise<number>;
