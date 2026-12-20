import type { ChildProcess } from 'node:child_process';
import type { Server } from 'node:http';

export const name: 'daxe-antigravity-remote-bridge';
export const BRIDGE_VERSION: 2;
export const ACTIVITY_HEARTBEAT_MS: 20000;
export const DEFAULT_POLL_INTERVAL_MS: number;
export const DEFAULT_PRESENCE_HEARTBEAT_MS: number;
export const DEFAULT_PROBE_INTERVAL_MS: number;
export const DEFAULT_TURN_TIMEOUT_MS: number;
export const DEFAULT_PROBE_TIMEOUT_MS: number;
export const DEFAULT_LOGIN_PROBE_MS: number;
export const AGY_EFFORT_LEVELS: readonly ['low', 'medium', 'high', 'xhigh', 'max'];
export const AGY_EFFORT_OPTIONS: readonly AgyEffortOption[];
export const AGY_MODES: readonly ['default', 'accept-edits', 'auto', 'plan'];
export const AGY_STREAM_ARGS: readonly ['--input-format', 'stream-json', '--output-format', 'stream-json'];
export const GEMINI_MANAGED_START: string;
export const GEMINI_MANAGED_END: string;

export type AgyEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type AgyAuthState = 'missing' | 'signed-out' | 'signed-in';
export type AgyFailureCode =
  | 'AUTH' | 'QUOTA' | 'NETWORK' | 'SANDBOX' | 'MODEL' | 'ARGS' | 'CANCELED' | 'PERMISSION' | 'UNKNOWN';

export interface AgyEffortOption {
  id: string;
  label: string;
}

export interface AgyModel {
  id: string;
  label: string;
  efforts: AgyEffortOption[];
}

export interface AgyFailure {
  code: AgyFailureCode | string;
  message: string;
  retryable: boolean;
}

export interface RelayConfig {
  agentId: string;
  channel: string;
  key: string;
  mcpKey: string;
  mcpPort?: number;
  cloud?: string | null;
  lan?: string[] | null;
  [key: string]: unknown;
}

export interface RelayResponse {
  id: string;
  agentId: string;
  status: number;
  type: string;
  data: string;
}

export function seal(key: string, direction: 'request' | 'response', value: unknown): string;
export function openPacket(key: string, direction: 'request' | 'response', packet: string): unknown;
export function forward(
  config: RelayConfig,
  path: string,
  body: unknown,
  fetchImpl?: typeof fetch,
): Promise<RelayResponse>;
export function startMcpProxy(
  config: RelayConfig,
  transport?: (config: RelayConfig, path: string, body: unknown) => Promise<RelayResponse>,
  options?: { onError?: (error: unknown) => void; quiet?: boolean },
): Server;

export interface AgyArgsOptions {
  permission?: string | null;
  mode?: string | null;
  skipPermissions?: boolean;
  model?: string | null;
  effort?: string | null;
  sandbox?: boolean;
  timeoutSeconds?: number;
  addDirs?: string[];
  jsonSchema?: string;
  conversationId?: string | null;
  continueLatest?: boolean;
  extraArgs?: string[];
}

export function buildAgyUserMessageLine(prompt: string): string;
export function permissionToAgyArgs(permission?: string | null): { mode?: string; skipPermissions?: boolean };
export function buildAgyArgs(options?: AgyArgsOptions): string[];
export function buildAgyStreamArgs(options?: AgyArgsOptions): string[];
export function buildAgyVersionArgs(): string[];
export function resolveAgyBinary(options?: {
  binary?: string | null;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  pathValue?: string;
  localAppData?: string;
  isExecutable?: (path: string) => boolean;
}): string | null;
export function parseAgyModels(output: string): AgyModel[];
export function classifyAgyFailure(input?: {
  error?: Error | null;
  stderr?: string;
  stdout?: string;
  exitCode?: number | null;
  agyStatus?: string;
}): AgyFailure;
export function conversationIdFromEvent(event: unknown): string | null;

export interface ProbeOptions {
  binary?: string | null;
  binaryArgs?: string[];
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  cwd?: string;
  timeoutMs?: number;
  versionTimeoutMs?: number;
  pathValue?: string;
  localAppData?: string;
  isExecutable?: (path: string) => boolean;
  previousAuthState?: AgyAuthState;
}

export interface ProbeResult {
  present: boolean;
  binary: string | null;
  version: string | null;
  authState: AgyAuthState;
  models: AgyModel[];
  efforts: AgyEffortOption[];
  detail: string;
}

export function probeAgyRuntime(options?: ProbeOptions): Promise<ProbeResult>;
export function isAllowedAuthUrl(value: string | URL): boolean;
export function extractGoogleAuthUrl(text: string): string | null;
export function handleAuthStart(options?: ProbeOptions & {
  loginArgs?: string[];
  loginProbeMs?: number;
  spawnImpl?: typeof import('node:child_process').spawn;
}): Promise<{
  ok: boolean;
  authState: AgyAuthState;
  started: boolean;
  url: string | null;
  message: string;
  timedOut?: boolean;
  exitCode?: number | null;
}>;
export function killProcessTree(child: ChildProcess | null | undefined, platform?: NodeJS.Platform): void;

export interface AgyTurnOptions extends AgyArgsOptions {
  binary?: string | null;
  binaryArgs?: string[];
  prompt: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  homeDir?: string;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  signal?: AbortSignal;
  onActivity?: (activity: { kind: string; detail?: string; name?: string }) => void;
  onEvent?: (event: Record<string, unknown>) => void;
  spawnImpl?: typeof import('node:child_process').spawn;
}

export interface AgyTurnResult {
  ok: boolean;
  exitCode: number | null;
  signal: string | null;
  status: string | null;
  normalizedStatus: string | null;
  reply: string;
  conversationId: string | null;
  failure: AgyFailure | null;
  args: string[];
  stderr: string;
  stdoutTail: string;
  invalidLines: number;
  durationMs: number;
}

export function runAgyTurn(options: AgyTurnOptions): Promise<AgyTurnResult>;

export function mergeMcpConfig(
  existing: unknown,
  serverEntry: Record<string, unknown>,
  serverName?: string,
): Record<string, unknown>;
export function buildGeminiManagedBlock(options?: { endpoint?: string; serverName?: string }): string;
export function mergeGeminiMarkdown(existing: string | null | undefined, block: string): string;
export function writeManagedGemini(options?: {
  path?: string;
  homeDir?: string;
  existing?: string;
  endpoint?: string;
  serverName?: string;
}): { path: string; changed: boolean };

export interface ConfigureMcpOptions {
  homeDir?: string;
  mcpPort?: number;
  mcpKey: string;
  endpoint?: string;
  serverName?: string;
  timeoutSeconds?: number;
  mcpConfigPath?: string;
  mcpConfigPaths?: string[];
  geminiMdPath?: string;
  geminiExisting?: string;
}

export interface ConfigureMcpResult {
  mcpConfigPath?: string;
  mcpConfigPaths: string[];
  configs: Array<{ path: string; changed: boolean; skipped?: string; backedUp?: string; preserved?: string[] }>;
  geminiMdPath: string;
  geminiChanged: boolean;
  changed: boolean;
}

export function configureAntigravityMcp(options: ConfigureMcpOptions): ConfigureMcpResult;

export function runGit(
  args: string[],
  options?: { cwd?: string; input?: string; timeoutMs?: number; env?: Record<string, string> },
): Promise<string>;
export function ensureRemoteGitCredential(
  config: RelayConfig,
  remoteUrl: string,
  requestImpl?: (path: string, body: unknown) => Promise<unknown>,
): Promise<void>;
export function prepareRemoteWorktree(
  remoteGit: { remoteUrl: string; base: string; branch: string },
  options?: { root?: string; homeDir?: string },
): Promise<string>;
export function pushRemoteWorktree(
  worktreeDir: string,
  remoteGit: { remoteUrl?: string; base?: string; branch?: string },
): Promise<void>;

export interface AntigravityBridgeConfig extends RelayConfig {
  homeDir?: string;
  cwd?: string;
  model?: string;
  effort?: string;
  permission?: string;
  permissionMode?: string;
  mode?: string;
  skipPermissions?: boolean;
  sandbox?: boolean;
  binary?: string;
  binaryArgs?: string[];
  env?: Record<string, string | undefined>;
  maxConcurrency?: number;
  activityHeartbeatMs?: number;
  pollIntervalMs?: number;
  presenceHeartbeatMs?: number;
  probeIntervalMs?: number;
  probeTimeoutMs?: number;
  versionTimeoutMs?: number;
  loginProbeMs?: number;
  timeoutMs?: number;
  printTimeoutSeconds?: number;
  timeoutSeconds?: number;
  workRoot?: string;
  mcpConfigPath?: string;
  geminiMdPath?: string;
  autoConfigureMcp?: boolean;
  mcpTimeoutSeconds?: number;
  extraArgs?: string[];
  addDirs?: string[];
  jsonSchema?: string;
  loginArgs?: string[];
}

export interface AntigravityBridgeOptions {
  homeDir?: string;
  workRoot?: string;
  fetchImpl?: typeof fetch;
  sampleResources?: (active: number, configured?: number) => unknown;
  logger?: Pick<Console, 'warn' | 'log'>;
  spawnImpl?: typeof import('node:child_process').spawn;
}

export interface AntigravityBridge {
  start(): Promise<AntigravityBridge>;
  stop(): Promise<void>;
  tick(): Promise<void>;
  readonly state: ProbeResult & {
    verified: boolean;
    active: number;
    proxyPort: number | null;
  };
  readonly config: AntigravityBridgeConfig;
}

export function createAntigravityBridge(
  config: AntigravityBridgeConfig,
  options?: AntigravityBridgeOptions,
): AntigravityBridge;
export function readBridgeConfig(
  argv?: string[],
  options?: { env?: NodeJS.ProcessEnv | Record<string, string | undefined>; cwd?: string; scriptDir?: string },
): { config: AntigravityBridgeConfig; path: string };
