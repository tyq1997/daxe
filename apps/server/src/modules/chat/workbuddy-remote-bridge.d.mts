import type { Server } from 'node:http';

export interface WorkBuddyBridgeConfig {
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
  autoInstall?: boolean;
  cliEntry?: string;
  cliNode?: string;
  cliVersion?: string;
  configDir?: string;
  dataDir?: string;
  workDir?: string;
  gitRoot?: string;
  loginTimeoutMs?: number;
  loginPollMs?: number;
  authProbeMs?: number;
  modelProbeMs?: number;
  presenceHeartbeatMs?: number;
  timeoutMs?: number;
  [key: string]: unknown;
}

export interface WorkBuddyCli {
  node: string;
  entry: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  configDir?: string;
}

export interface WorkBuddyModel {
  id: string;
  label: string;
  description?: string;
  group?: string;
  efforts?: Array<{ id: string; label: string }>;
  defaultEffort?: string;
}

export interface WorkBuddyModelCatalog {
  models: WorkBuddyModel[];
  currentModel?: string;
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

export interface WorkBuddyBridgeState {
  authState: 'missing' | 'installing' | 'signed-out' | 'signed-in';
  authUrl?: string;
  authError?: string;
  installProgress?: { stage: 'preparing' | 'downloading' | 'installing'; received?: number; total?: number };
  models: WorkBuddyModel[];
  currentModel?: string;
}

export interface WorkBuddyUpdate {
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

export const name: string;
export const HEARTBEAT_MS: number;
export const AUTH_URL_ORIGIN: string;
export const AUTH_URL_PATHNAME: string;
export const AUTH_STATES: string[];
export const WORKBUDDY_CLI_VERSION: string;

export interface WorkBuddyResourceSample {
  cpu: number | null;
  pid?: number;
  heapLimitMiB?: number;
  totalMiB: number;
  availableMiB: number;
  rssMiB: number;
  heapPercent: number;
  pressure: 'memory' | 'cpu' | 'recovering' | 'normal';
  active: number;
  slots: number;
  instance: string;
}

export function resourceSampler(): (
  active: number,
  configured?: number,
  sample?: Omit<WorkBuddyResourceSample, 'pressure' | 'active' | 'slots' | 'instance'>,
  now?: number,
) => WorkBuddyResourceSample;
export function workbuddyCredentialSecrets(
  config?: WorkBuddyBridgeConfig,
  env?: NodeJS.ProcessEnv,
): string[];

export function seal(key: string, direction: 'request' | 'response', value: unknown): string;
export function openPacket(key: string, direction: 'request' | 'response', packet: string): unknown;
export function forward(
  config: WorkBuddyBridgeConfig,
  path: string,
  body: unknown,
  fetchImpl?: typeof fetch,
): Promise<ForwardResponse>;
export function startMcpProxy(
  config: WorkBuddyBridgeConfig,
  transport?: (config: WorkBuddyBridgeConfig, path: string, body: unknown) => Promise<ForwardResponse>,
): Server;

export function runGit(
  args: string[],
  options?: { cwd?: string; input?: string; timeoutMs?: number },
): Promise<string>;
export function ensureRemoteGitCredential(
  config: WorkBuddyBridgeConfig,
  remoteUrl: string,
  send?: (config: WorkBuddyBridgeConfig, path: string, body: unknown) => Promise<unknown>,
): Promise<void>;
export function prepareRemoteWorktree(
  remoteGit: RemoteGitContext,
  options?: { root?: string },
): Promise<string>;
export function pushRemoteWorktree(worktreeDir: string, remoteGit: RemoteGitContext): Promise<void>;

export function workbuddyConfigDir(config?: WorkBuddyBridgeConfig, env?: NodeJS.ProcessEnv): string;
export function withWorkbuddyConfigEnv(env?: NodeJS.ProcessEnv, configDir?: string): NodeJS.ProcessEnv;
export function workbuddyCliCandidates(config?: WorkBuddyBridgeConfig, env?: NodeJS.ProcessEnv): string[];
export function resolveWorkbuddyCli(
  config?: WorkBuddyBridgeConfig,
  env?: NodeJS.ProcessEnv,
  options?: { configDir?: string; cwd?: string; workDir?: string },
): WorkBuddyCli | undefined;
export function downloadVerified(
  url: string,
  file: string,
  digest: string,
  options?: {
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
    onProgress?: (received: number, total?: number) => void;
  },
): Promise<void>;
export function installWorkbuddyCli(options?: {
  env?: NodeJS.ProcessEnv;
  config?: WorkBuddyBridgeConfig;
  version?: string;
  baseDir?: string;
  digest?: string;
  fetchImpl?: typeof fetch;
  onProgress?: (progress: unknown) => void;
}): Promise<string>;

export function validateAuthUrl(raw: unknown): string | null;
export function probeWorkbuddyAuth(
  cli: WorkBuddyCli,
  options?: { signal?: AbortSignal; requestTimeoutMs?: number; initTimeoutMs?: number },
): Promise<'signed-in' | 'signed-out'>;
export function startWorkbuddyLogin(
  cli: WorkBuddyCli,
  options?: {
    signal?: AbortSignal;
    timeoutMs?: number;
    pollMs?: number;
    requestTimeoutMs?: number;
    initTimeoutMs?: number;
    onAuthUrl?: (url: string) => void;
  },
): Promise<'signed-in'>;
export function modelCatalogFromConfigOptions(configOptions: unknown): WorkBuddyModelCatalog;
export function probeWorkbuddyModels(
  cli: WorkBuddyCli,
  options?: {
    signal?: AbortSignal;
    cwd?: string;
    requestTimeoutMs?: number;
    initTimeoutMs?: number;
  },
): Promise<WorkBuddyModelCatalog>;

export function shouldAutoAllow(input: {
  auto?: boolean;
  permission?: string;
  autoDecisions?: boolean;
}): boolean;
export function runAcpTurn(
  cli: WorkBuddyCli,
  message: {
    prompt: string;
    nativeId?: string;
    model?: string;
    effort?: string;
    images?: Array<{ data?: string; mimeType?: string; mediaType?: string }>;
    timeoutMs?: number;
  },
  options?: {
    signal?: AbortSignal;
    permission?: string;
    autoApprove?: boolean;
    sendQuestion?: (body: { question: { id: string; items: unknown[] } } | { closeQuestion: string }) =>
      Promise<{ ok: boolean; questionId?: string; answers?: Array<{ selected: number[]; custom?: string }> }>;
    mcpServers?: unknown[];
    requestTimeoutMs?: number;
    initTimeoutMs?: number;
    onSession?: (nativeId: string) => Promise<void> | void;
    onUpdate?: (event: WorkBuddyUpdate) => void;
  },
): Promise<{
  sessionId: string;
  reply: string;
  toolEvents: WorkBuddyUpdate[];
  settings?: WorkBuddyModelCatalog;
}>;

export function extractCommands(value: unknown, depth?: number): Array<{ type: 'auth/start' } & Record<string, unknown>>;
export function createWorkbuddyBridge(options?: {
  config?: WorkBuddyBridgeConfig | (() => WorkBuddyBridgeConfig);
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  logger?: { warn?: (...args: unknown[]) => void; info?: (...args: unknown[]) => void };
  heartbeatMs?: number;
  pollIntervalMs?: number;
  authProbeMs?: number;
  loginTimeoutMs?: number;
  loginPollMs?: number;
  modelProbeMs?: number;
  presenceHeartbeatMs?: number;
  workDir?: string;
  dataDir?: string;
  gitRoot?: string;
  signal?: AbortSignal;
  sampleResources?: (
    active: number,
    configured?: number,
    sample?: Omit<WorkBuddyResourceSample, 'pressure' | 'active' | 'slots' | 'instance'>,
    now?: number,
  ) => WorkBuddyResourceSample;
  onAuthUrl?: (url: string) => void;
  onUpdate?: (event: WorkBuddyUpdate) => void;
}): {
  state: WorkBuddyBridgeState;
  start(): void;
  stop(): void;
  tick(): Promise<void>;
  readonly polling: boolean;
  readonly activeCount: number;
};

export function runLoginCli(options?: {
  config?: WorkBuddyBridgeConfig;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  error?: (line: string) => void;
  open?: boolean;
  signal?: AbortSignal;
  workDir?: string;
  loginTimeoutMs?: number;
  loginPollMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<number>;
export function main(argv?: string[], env?: NodeJS.ProcessEnv): Promise<number>;
