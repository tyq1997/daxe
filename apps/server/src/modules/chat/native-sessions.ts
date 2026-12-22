import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { mkdtemp, realpath, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  CodexChat, DshAdapter, DshChatHistory, createDshChatSession, dshChatSettings, dshModelCatalog, formatToolTraceStep, sendDshChatTurn, mergeDshEnv, resolveExecutable, resolveGrokExecutable,
  resolveTraeExecutable,
  WorkBuddyGatewayError, WorkBuddyHttpAdapter,
  type NativeChatMessage, type NativeChatSettings, type NativeChatSnapshot, type NativeChatSummary, type NativeChatTurn,
} from '@daex/adapters';
import { findAgentPlatform, parseAgyArgs, resolveAgentAccess } from '@daex/core';
import { isAuthorizedChatCwd } from './worktree-routes.ts';
import { parseCodexExecArgs } from '@daex/core/codex-cli';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import { boundWorkBuddyDesktop } from './workbuddy-desktop.ts';
import { safeCommandSpec } from '../../lib/security.ts';
import { parseJson } from '../agents/view.ts';
import { dshProbeEnv, dshRuntimeEnv, resolveLocalDsh, unwrapDshLauncher } from '../agents/dsh-runtime.ts';
import { buildDshMcpPatch, parseDshRunArgs } from '@daex/core/dsh-cli';
import { AntigravityChat } from './antigravity-chat.ts';
import { ClaudeChat } from './claude-chat.ts';
import { GrokChat } from './grok-chat.ts';
import { withDshSteering } from './dsh-steer.ts';
import { DshDesktopBridge } from './dsh-desktop-bridge.ts';
import { RemoteWorkerChat } from './remote-chat.ts';
import { TraeChat } from './trae-chat.ts';

export interface AgentRecord {
  chatProfileId?: string;
  id: string;
  adapterType: string;
  /** TAN-11241：平台选择器 ID（Trae 与 Grok 都是 adapterType=acp，需要靠它区分）。 */
  platformId?: string | null;
  adapterConfig: string;
  args: string;
  command: string | null;
  cwd: string | null;
  deviceId: string | null;
  scope?: string;
  health?: string;
  lastHeartbeatAt?: string | null;
  teamId?: string | null;
  env: string;
  enabled: number;
  modelRef: string | null;
}

type PreparedChat = { session: NativeChatSummary; settings: NativeChatSettings };

export interface ChatProvider {
  readonly mode: 'native' | 'managed';
  readonly canCreate: boolean;
  readonly detail: string;
  readonly settingsScope?: 'agent' | 'session';
  readonly canResetModel?: boolean;
  readonly supportsNativeMemory?: boolean;
  trustManagedWorkspace?(): Promise<boolean>;
  prepareNewSession?(): Promise<PreparedChat>;
  modelCatalog?(): Promise<NativeChatSettings>;
  archive?(id: string): Promise<void>;
  settings?(sessionId?: string, selectedModel?: string | null): Promise<NativeChatSettings>;
  list(all?: boolean, currentSessionId?: string, includeArchived?: boolean): Promise<NativeChatSummary[]>;
  sidebar?(currentSessionId?: string, groupId?: string): ReturnType<DshChatHistory['sidebar']>;
  /** Cheap filesystem/state validator so externally changed sidebars bypass the short list TTL. */
  listRevision?(): string;
  read(id: string, cursor?: string, latestLimit?: number): Promise<NativeChatSnapshot>;
  send(input: NativeChatTurn): Promise<void>;
  steerExternal?(id: string, text: string, media?: Pick<NativeChatTurn, 'images' | 'imagePaths'>): Promise<boolean>;
}

export function safeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  for (const key of Object.keys(env)) {
    if (/^(AUTH_TOKEN$|DAEX_(?:AUTH|MEMORY|EMBEDDING|.*_API_KEY$|WORKBUDDY_GATEWAY|DESKTOP_CODEX_MCP_TOKEN|LINEAR_API_KEY)|CODEBUDDY_GATEWAY_PASSWORD$|SMTP_)/i.test(key)) {
      env[key] = undefined;
    }
  }
  return env;
}

class DshChat implements ChatProvider {
  readonly mode = 'native';
  readonly canCreate: boolean;
  readonly detail: string;
  readonly settingsScope?: 'session';
  readonly prepareNewSession?: () => Promise<PreparedChat>;
  readonly modelCatalog?: () => Promise<NativeChatSettings>;
  private readonly native: DshChatHistory;
  private readonly desktop: DshDesktopBridge;
  private readonly cwd: string;
  private readonly acceptCwd: (cwd: string) => boolean;
  private readonly env: NodeJS.ProcessEnv;
  private readonly binary: string | null;
  private readonly options: ReturnType<typeof parseDshRunArgs>['options'];
  private readonly sidebarStatePath: string;

  constructor(
    agent: AgentRecord,
    cwd: string,
    acceptCwd: (cwd: string) => boolean,
    baseEnv: NodeJS.ProcessEnv,
    forceDshProbe: boolean,
  ) {
    this.cwd = cwd;
    this.acceptCwd = acceptCwd;
    const overrides = parseJson<Record<string, string>>(agent.env, {});
    this.env = safeEnv(dshRuntimeEnv(overrides, baseEnv));
    const home = this.env['DSH_HOME']!;
    this.desktop = new DshDesktopBridge(home);
    const probeEnv = dshProbeEnv(overrides, baseEnv);
    const configured = { command: agent.command, args: parseJson<string[]>(agent.args, []) };
    const canProbe = agent.enabled && agent.command?.trim() &&
      agent.health !== 'missing' && agent.health !== 'unauthenticated';
    const launcher = canProbe ? resolveLocalDsh(configured, probeEnv, {
      force: forceDshProbe, lastHeartbeatAt: agent.lastHeartbeatAt,
    }) : { ...unwrapDshLauncher(configured), binary: null };
    this.binary = launcher.binary;
    this.canCreate = Boolean(this.binary);
    this.detail = this.canCreate
      ? '显示当前 DSH_HOME 中已落盘且工作目录在授权范围内的会话。'
      : '当前可查看已保存的会话。启用并连接本机 DSH 后可继续聊天。';
    this.options = parseDshRunArgs(launcher.args).options;
    if (this.binary && (!this.options.profile || this.options.profile === 'headless')) {
      this.settingsScope = 'session';
      this.prepareNewSession = () => this.createSession();
      this.modelCatalog = async () => {
        const directory = await realpath(this.cwd);
        if (!this.acceptCwd(directory)) throw appError('FORBIDDEN', '工作目录超出智能体的授权范围');
        return dshModelCatalog(this.controls(directory), AbortSignal.timeout(210_000));
      };
    }
    this.native = new DshChatHistory(join(home, 'sessions'), acceptCwd, join(home, 'storages', 'session_projcache', 'sessions'));
    this.sidebarStatePath = join(home, 'storages', 'workspace.json');
  }

  list(all = false, currentSessionId?: string): Promise<NativeChatSummary[]> {
    return this.native.list(all, currentSessionId);
  }

  listRevision(): string {
    try {
      const info = statSync(this.sidebarStatePath);
      return `${info.mtimeMs}:${info.size}`;
    } catch {
      return 'missing';
    }
  }

  private async readPersisted(id: string, cursor?: string, latestLimit?: number): Promise<NativeChatSnapshot> {
    const native = await this.native.read(id, cursor, latestLimit);
    if (!native) throw appError('NOT_FOUND', '当前 DSH 目录中没有找到已授权的原会话');
    return native;
  }

  async read(id: string, cursor?: string, latestLimit?: number): Promise<NativeChatSnapshot> {
    const snapshot = await this.readPersisted(id, cursor, latestLimit);
    if (cursor) return snapshot;
    const bridge = await this.desktop.find(snapshot.session);
    return bridge ? { ...snapshot, desktopSync: true, busy: bridge.state.running,
      hasQueuedMessages: bridge.state.queued } : snapshot;
  }

  async settings(id?: string, selectedModel?: string): Promise<NativeChatSettings> {
    if (!id) {
      if (!selectedModel && this.modelCatalog) return this.modelCatalog();
      throw appError('VALIDATION_ERROR', '请先选择已建立的 DSH 会话');
    }
    const { session } = await this.readPersisted(id);
    if (await this.desktop.find(session)) {
      if (selectedModel) throw appError('CONFLICT', '请在 DSH 桌面端更改原会话模型');
      return { models: [] };
    }
    return this.sessionSettings(session, { model: selectedModel }, AbortSignal.timeout(210_000));
  }

  private sessionSettings(session: NativeChatSummary, selection: { model?: string; effort?: string }, signal: AbortSignal) {
    if (!this.settingsScope) throw appError('CONFLICT', '当前 DSH 启动配置沿用自身的模型设置');
    return dshChatSettings(this.controls(session.cwd), session.id, selection, signal);
  }

  private controls(cwd: string) {
    if (!this.binary) throw appError('CONFLICT', '本机 DSH CLI 不可用或未授权');
    return {
      binary: safeCommandSpec(this.binary).command,
      cwd, env: this.env, patchFiles: this.options.patchFiles,
    };
  }

  private async createSession(): Promise<PreparedChat> {
    const cwd = await realpath(this.cwd);
    if (!this.acceptCwd(cwd)) throw appError('FORBIDDEN', '工作目录超出智能体的授权范围');
    const { sessionId, settings } = await createDshChatSession(this.controls(cwd), AbortSignal.timeout(210_000));
    const { session } = await this.read(sessionId);
    return { session, settings };
  }

  async steerExternal(id: string, text: string, media?: Pick<NativeChatTurn, 'images' | 'imagePaths'>) {
    const { session } = await this.readPersisted(id);
    return this.desktop.steer(session, text, media);
  }

  async send(input: NativeChatTurn): Promise<void> {
    if (!this.binary) throw appError('CONFLICT', '本机 DSH CLI 不可用或未授权');
    let previous = input.sessionId ? await this.readPersisted(input.sessionId) : null;
    if (!previous && this.settingsScope && input.onSteerReady) {
      const { session } = await this.createSession();
      input.signal.throwIfAborted();
      input.onSession(session);
      input = { ...input, sessionId: session.id };
      previous = await this.readPersisted(session.id);
    }
    const cwd = previous?.session.cwd ?? this.cwd;
    if (!this.acceptCwd(cwd)) throw appError('FORBIDDEN', '工作目录超出智能体的授权范围');
    if (previous) {
      const bridge = await this.desktop.find(previous.session);
      if (bridge) {
        if (input.model || input.effort || input.permission || (input.memory?.writable && !input.memory.automaticWrite)) {
          throw appError('CONFLICT', '请在 DSH 桌面端设置原会话的模型和权限。');
        }
        await this.desktop.send(bridge.descriptor, previous.session, input);
        input.onSession(previous.session);
        input.onQueued?.();
        return;
      }
    }
    return withDshSteering(input, patch => this.sendLocal(input, cwd, previous, patch));
  }

  private async sendLocal(input: NativeChatTurn, cwd: string, previous: NativeChatSnapshot | null, steerPatch?: string) {
    const permission = input.permission ?? this.options.permissionMode ?? 'danger-full-access';
    const hasImages = Boolean(input.images?.length);
    if (hasImages && !this.settingsScope && this.options.profile !== 'acp') {
      throw appError('CONFLICT', '当前 DSH 启动配置无法传递图片。请打开 DSH 桌面端中的原会话后重试。');
    }
    if (hasImages || (this.settingsScope && (!previous || !this.options.addDirs?.length))) {
      const launch = this.controls(cwd);
      const patchDir = input.memory ? await mkdtemp(join(tmpdir(), 'daxe-dsh-chat-')) : undefined;
      const patch = patchDir && join(patchDir, 'daxe-mcp.yml');
      const env: NodeJS.ProcessEnv = { ...launch.env,
        DSH_PERMISSION_MODE: permission };
      try {
        if (patch && input.memory) {
          env['DAEX_NATIVE_MCP_TOKEN'] = input.memory.token;
          await writeFile(patch, buildDshMcpPatch({ url: input.memory.url, serverName: 'daxe',
            tokenEnv: 'DAEX_NATIVE_MCP_TOKEN', startupTimeoutMs: 8000 }), { mode: 0o600 });
        }
        const sessionId = await sendDshChatTurn({ ...launch, env, addDirs: this.options.addDirs,
          patchFiles: [...(launch.patchFiles ?? []), ...(steerPatch ? [steerPatch] : []), ...(patch ? [patch] : [])] }, { ...input, permission });
        const session = previous?.session ?? (await this.readPersisted(sessionId)).session;
        input.onSession({ ...session, updatedAt: new Date().toISOString() });
      } finally {
        if (patch) await unlink(patch).catch(() => undefined);
        if (patchDir) await rmdir(patchDir).catch(() => undefined);
      }
      return;
    }
    let model: [string, string] | undefined;
    if (input.model || input.effort) {
      if (!previous) throw appError('VALIDATION_ERROR', '请先建立 DSH 会话，再调整模型和档位');
      const settings = await this.sessionSettings(previous.session, { model: input.model, effort: input.effort },
        AbortSignal.any([input.signal, AbortSignal.timeout(210_000)]));
      const id = parseJson<unknown>(settings.currentModel || '', null);
      if (!Array.isArray(id) || id.length !== 2 || !id.every((value) => typeof value === 'string' && value.trim())) {
        throw appError('CONFLICT', '无法确认当前 DSH 模型的提供方，请重新选择');
      }
      model = [id[0] as string, id[1] as string];
    }
    const runId = randomUUID();
    const patchDir = (input.memory || model) ? await mkdtemp(join(tmpdir(), 'daxe-dsh-chat-')) : undefined;
    const memoryPatch = patchDir && input.memory ? join(patchDir, 'daxe-mcp.yml') : undefined;
    const modelPatch = patchDir && model ? join(patchDir, 'daxe-model.yml') : undefined;
    try {
      if (memoryPatch && input.memory) {
        await writeFile(memoryPatch, buildDshMcpPatch({ url: input.memory.url, serverName: 'daxe',
          tokenEnv: 'DAEX_NATIVE_MCP_TOKEN', startupTimeoutMs: 8000 }), { mode: 0o600 });
      }
      if (modelPatch && model) {
        // Headless initializes its model from this default. ACP has already
        // saved the chosen reasoning effort on the original session.
        await writeFile(modelPatch, JSON.stringify([{
          id: 'agent-default-model', config: { provider: model[0], model: model[1] },
        }]), { mode: 0o600 });
      }
      await this.execute({ ...input, permission }, cwd, previous, runId, {
        ...this.options, patchFiles: [...(this.options.patchFiles ?? []), ...(steerPatch ? [steerPatch] : []),
          ...(memoryPatch ? [memoryPatch] : []), ...(modelPatch ? [modelPatch] : [])],
      });
    } finally {
      if (memoryPatch) await unlink(memoryPatch).catch(() => undefined);
      if (modelPatch) await unlink(modelPatch).catch(() => undefined);
      if (patchDir) await rmdir(patchDir).catch(() => undefined);
    }
  }

  private async execute(input: NativeChatTurn, cwd: string, previous: NativeChatSnapshot | null,
    runId: string, options: ReturnType<typeof parseDshRunArgs>['options']) {
    const launch = this.controls(cwd);
    const env = { ...launch.env };
    if (input.memory) env['DAEX_NATIVE_MCP_TOKEN'] = input.memory.token;
    let thoughtIdx = 0;
    let activeThoughtId: string | null = null;
    const closeThought = () => {
      if (!activeThoughtId) return;
      input.onTrace?.({ id: activeThoughtId, kind: 'thinking', label: '思考', status: 'done' });
      activeThoughtId = null;
      thoughtIdx += 1;
    };
    const toolMeta = new Map<string, { name: string; args?: unknown }>();
    const dsh = new DshAdapter({
      cwd,
      bin: launch.binary,
      env,
      profile: options.profile ?? 'headless',
      permissionMode: input.permission ?? options.permissionMode ?? 'read-only',
      approvalPolicy: options.approvalPolicy ?? 'never',
      patchFiles: options.patchFiles,
      addDirs: options.addDirs,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      onThinking: (text) => {
        input.onAccepted?.();
        activeThoughtId ??= `thought-${thoughtIdx}`;
        input.onTrace?.({ id: activeThoughtId, kind: 'thinking', label: '思考', detail: text, status: 'running' }, { append: true });
      },
    });
    let streamedText = false;
    let error = '';
    let terminalStatus = '';
    const result = await dsh.start({
      runId, prompt: input.prompt, signal: input.signal, heartbeat: () => undefined,
      emit: (event) => {
        if (event.type === 'status' && event.payload.status === 'running') {
          input.onAccepted?.();
          input.onProgress?.({ kind: 'status', detail: 'running' });
        }
        if (event.type === 'tool_call' && typeof event.payload['name'] === 'string') {
          closeThought();
          const callId = typeof event.payload['callId'] === 'string' ? event.payload['callId'] : `tool-${toolMeta.size + 1}`;
          toolMeta.set(callId, { name: event.payload['name'], args: event.payload['arguments'] });
          input.onProgress?.({ kind: 'tool', detail: event.payload['name'] });
          input.onTrace?.(formatToolTraceStep({
            id: callId,
            toolName: event.payload['name'],
            args: event.payload['arguments'],
            status: 'running',
          }));
        }
        if (event.type === 'tool_result') {
          const callId = typeof event.payload['callId'] === 'string' ? event.payload['callId'] : '';
          const meta = callId ? toolMeta.get(callId) : undefined;
          input.onProgress?.({ kind: 'tool', detail: 'tool_result' });
          if (callId && meta) {
            input.onTrace?.(formatToolTraceStep({
              id: callId,
              toolName: meta.name,
              args: meta.args,
              status: event.payload['ok'] === false ? 'error' : 'done',
            }));
          }
        }
        if (event.type === 'text' && typeof event.payload['text'] === 'string') {
          closeThought();
          streamedText ||= Boolean(event.payload['text']);
          input.onProgress?.({ kind: 'text' });
          input.onDelta(event.payload['text']);
        }
        if (event.type === 'error' && typeof event.payload['message'] === 'string') error = event.payload['message'];
        if (event.type === 'done') {
          closeThought();
          const { payload } = event;
          terminalStatus = payload.status;
          if ('errorMessage' in payload && typeof payload.errorMessage === 'string') error ||= payload.errorMessage;
          if (!streamedText && terminalStatus === 'succeeded' && 'text' in payload && typeof payload.text === 'string' && payload.text) {
            streamedText = true;
            input.onDelta(payload.text);
          }
        }
      },
    });
    input.signal.throwIfAborted();
    if (result.exitCode !== 0 || result.status === 'failed' || (terminalStatus && terminalStatus !== 'succeeded')) {
      throw new Error(error || result.errorMessage || 'DSH 本轮未完成');
    }
    const id = dsh.sessionIdOf(runId) ?? input.sessionId;
    if (!id || (input.sessionId && input.sessionId !== id)) throw new Error('DSH 未返回可续接的原会话');
    const updatedAt = new Date().toISOString();
    const title = previous?.session.title ?? input.prompt.slice(0, 120);
    input.onSession({ id, title, cwd, updatedAt });
  }
}

class WorkBuddyChat implements ChatProvider {
  readonly mode = 'native';
  readonly canCreate = false;
  readonly settingsScope = 'session';
  readonly detail = '已接入 WorkBuddy 网关，打开现有会话后可续接。';
  private readonly config: { baseUrl: string; token: () => string };
  private readonly agentId: string;
  private readonly acceptCwd: (cwd: string) => boolean;

  constructor(
    config: { baseUrl: string; token: () => string },
    agentId: string,
    acceptCwd: (cwd: string) => boolean,
  ) {
    this.config = config;
    this.agentId = agentId;
    this.acceptCwd = acceptCwd;
  }

  async list(): Promise<NativeChatSummary[]> {
    const bridge = new WorkBuddyHttpAdapter(this.config);
    return (await bridge.listChatSessions(AbortSignal.timeout(12_000))).filter((item) => this.acceptCwd(item.cwd));
  }

  private async session(id: string) {
    const session = (await this.list()).find((item) => item.id === id);
    if (!session) throw appError('NOT_FOUND', '原 WorkBuddy 会话不在授权网关中');
    return session;
  }

  async read(id: string): Promise<NativeChatSnapshot> {
    const session = await this.session(id);
    const replay = await new WorkBuddyHttpAdapter(this.config).getJobTranscript(id, AbortSignal.timeout(12_000))
      .catch((error: unknown) => {
        if (error instanceof WorkBuddyGatewayError && error.code === 'JOB_NOT_FOUND') {
          throw appError('NOT_FOUND', '网关没有提供此 WorkBuddy 会话的只读历史');
        }
        throw error;
      });
    if (replay.sessionId !== id) throw new Error('WorkBuddy 返回了不同会话的记录');
    const messages: NativeChatMessage[] = [];
    for (const raw of replay.updates) {
      if (!raw || typeof raw !== 'object') continue;
      const update = raw as Record<string, unknown>;
      const role = update['sessionUpdate'] === 'user_message_chunk' ? 'user' :
        update['sessionUpdate'] === 'agent_message_chunk' ? 'assistant' : null;
      const content = update['content'] as { type?: string; text?: string } | undefined;
      if (!role || content?.type !== 'text' || typeof content.text !== 'string') continue;
      const previous = messages.at(-1);
      if (previous?.role === role) previous.content += content.text;
      else messages.push({ id: `${id}-${messages.length}`, role, content: content.text, status: 'done', createdAt: session.updatedAt });
    }
    return { session, messages, busy: false };
  }

  async settings(id?: string, selectedModel?: string): Promise<NativeChatSettings> {
    if (!id) throw appError('VALIDATION_ERROR', '请先选择一个 WorkBuddy 原会话');
    const session = await this.session(id);
    const { bridge, identity } = this.connection(session);
    return bridge.getSessionModelOptions(identity, AbortSignal.timeout(12_000), selectedModel);
  }

  private connection(session: NativeChatSummary) {
    const local = { deviceId: 'local-workbuddy-gateway', accountRef: 'local-workbuddy-gateway', cwd: session.cwd };
    return {
      bridge: new WorkBuddyHttpAdapter({ ...this.config, localIdentity: () => local }),
      identity: { ...local, agentId: this.agentId, platformId: 'workbuddy' as const, upstreamSessionId: session.id },
    };
  }

  async send(input: NativeChatTurn): Promise<void> {
    if (!input.sessionId) throw appError('VALIDATION_ERROR', '请先选择一个 WorkBuddy 原会话');
    const session = await this.session(input.sessionId);
    const { bridge, identity } = this.connection(session);
    const reply = await bridge.acpResume({
      identity, prompt: input.prompt, images: input.images, permission: input.permission, signal: input.signal, model: input.model, effort: input.effort,
    });
    if (reply.status !== 'succeeded') throw new Error('WorkBuddy 本轮已取消');
    input.onSession(session);
    if (reply.output) input.onDelta(reply.output);
  }
}

export function nativeChatProvider(
  db: DbHandle,
  agent: AgentRecord,
  env: NodeJS.ProcessEnv,
  {
    forceDshProbe = false,
    cwd: cwdOverride,
    profile,
  }: {
    forceDshProbe?: boolean;
    cwd?: string;
    /** TAN-11216：本次回合选中的账号 Profile 注入的隔离目录环境（不含凭据）。 */
    profile?: { env?: Record<string, string>; home?: string | null };
  } = {},
): ChatProvider | null {
  const allowedDirs = resolveAgentAccess(agent.adapterType, parseJson(agent.adapterConfig, {})).allowedDirs ?? [];
  const acceptCwd = (cwd: string) => isAuthorizedChatCwd(cwd, agent, db.path);
  if (agent.adapterType === 'workbuddy') {
    const baseUrl = env['DAEX_WORKBUDDY_GATEWAY_URL']?.trim() || env['WB_GATEWAY_BASE']?.trim();
    const token = env['CODEBUDDY_GATEWAY_PASSWORD']?.trim() || env['DAEX_WORKBUDDY_GATEWAY_TOKEN']?.trim();
    if (!agent.deviceId && agent.scope !== 'remote') {
      const desktop = boundWorkBuddyDesktop(db, agent.id, acceptCwd, !agent.cwd && !allowedDirs.length,
        safeEnv({ ...env }), Boolean(agent.enabled));
      return desktop;
    }
    if (!baseUrl || !token) return null;
    return new WorkBuddyChat({ baseUrl, token: () => token }, agent.id, acceptCwd);
  }
  if (agent.adapterType === 'external') {
    return new RemoteWorkerChat(db, agent);
  }
  const isGrok = agent.platformId === 'grok' ||
    (!agent.platformId && agent.adapterType === 'acp' &&
      /^grok(?:\.exe)?$/i.test(basename(agent.command?.trim() || '')));
  const isTrae = agent.platformId === 'trae' ||
    (!agent.platformId && agent.adapterType === 'acp' &&
      /^(?:traecli|traex)(?:\.(?:cmd|exe|bat))?$/i.test(basename(agent.command?.trim() || '')));
  if (!isGrok && !isTrae && !['codex', 'dsh', 'antigravity', 'claude'].includes(agent.adapterType)) return null;
  if (agent.deviceId ||
      (agent.adapterType !== 'codex' && !isGrok && !isTrae && agent.scope === 'remote')) return null;
  if ((isGrok || isTrae) && agent.scope === 'remote') return null;
  if (isTrae) {
    const cwd = cwdOverride?.trim() || agent.cwd?.trim() || join(dirname(db.path), 'trae-chat');
    if (!cwdOverride && !agent.cwd) mkdirSync(cwd, { recursive: true });
    const configured = agent.command?.trim() || 'traecli';
    const traeEnv = safeEnv({ ...env, ...parseJson<Record<string, string>>(agent.env, {}) });
    const binary = resolveTraeExecutable(configured, traeEnv) ?? configured;
    const args = safeCommandSpec(configured, parseJson<string[]>(agent.args, [])).args;
    return new TraeChat(db, agent.id, cwd, acceptCwd, { command: binary, args, env: traeEnv },
      Boolean(agent.enabled && agent.health !== 'missing' && agent.health !== 'unauthenticated' && existsSync(binary)));
  }
  const cwd = cwdOverride?.trim() || agent.cwd?.trim() || join(dirname(db.path), 'agent-chat');
  if (!cwdOverride && !agent.cwd) mkdirSync(cwd, { recursive: true });
  if (agent.adapterType === 'claude') {
    const command = resolveExecutable(agent.command?.trim() || 'claude');
    const scoped = parseJson<Record<string, string>>(agent.env, {});
    return new ClaudeChat(db, agent.id, cwd, acceptCwd, {
      command: command || 'claude',
      env: safeEnv({ ...env, ...scoped, ANTHROPIC_API_KEY: scoped['ANTHROPIC_API_KEY'], ANTHROPIC_AUTH_TOKEN: undefined }),
      ...(agent.modelRef ? { model: agent.modelRef } : {}),
    }, Boolean(command && agent.enabled));
  }
  if (isGrok) {
    const overrides = parseJson<Record<string, string>>(agent.env, {});
    const mergedEnv = safeEnv({ ...env, ...overrides });
    const configured = agent.command?.trim() || 'grok';
    const binary = resolveGrokExecutable(configured, mergedEnv) ?? configured;
    const args = parseJson<string[]>(agent.args, []);
    const defaults = findAgentPlatform('grok');
    const canCreate = Boolean(
      agent.enabled && existsSync(binary),
    );
    return new GrokChat(db, agent.id, cwd, acceptCwd, {
      command: binary,
      args: args.length > 0 ? args : defaults?.args ?? ['--no-auto-update', 'agent', 'stdio'],
      env: mergedEnv,
      ...(agent.modelRef ? { model: agent.modelRef } : {}),
    }, canCreate);
  }
  if (agent.adapterType === 'dsh') return new DshChat(agent, cwd, acceptCwd, mergeDshEnv(env), forceDshProbe);
  if (agent.adapterType === 'antigravity') {
    const configured = agent.command?.trim() || 'agy';
    const binary = resolveExecutable(configured);
    const { options } = parseAgyArgs(safeCommandSpec(configured, parseJson<string[]>(agent.args, [])).args);
    return new AntigravityChat(db, agent.id, cwd, acceptCwd, {
      binary: binary ?? configured, cwd,
      env: safeEnv({
        ...env,
        ...parseJson<Record<string, string>>(agent.env, {}),
        ...(profile?.env ?? {}),
      }),
      model: agent.modelRef || options.model,
      mode: options.mode, effort: options.effort, sandbox: options.sandbox, skipPermissions: options.skipPermissions,
    }, Boolean(binary && existsSync(binary) && agent.enabled),
    profile?.home ?? undefined);
  }
  const { options } = parseCodexExecArgs(parseJson<string[]>(agent.args, []));
  const codexEnv = parseJson<Record<string, string>>(agent.env, {});
  const native = new CodexChat({
    readerScope: JSON.stringify([db.path, agent.id]),
    binary: safeCommandSpec(agent.command || 'codex').command,
    cwd,
    env: safeEnv({
      ...process.env,
      ...env,
      ...codexEnv,
      ...(codexEnv['CODEX_HOME'] ? { OPENAI_API_KEY: codexEnv['OPENAI_API_KEY'], CODEX_API_KEY: codexEnv['OPENAI_API_KEY'] } : {}),
      ...(profile?.env ?? {}),
    }),
    acceptCwd,
    sandbox: options.sandbox ?? 'danger-full-access', approval: options.approval, model: agent.modelRef ?? undefined,
  });
  return {
    mode: 'native', canCreate: true, detail: '读取本机 Codex 原会话。打开后会自动刷新已保存的消息。',
    settingsScope: 'agent', settings: () => native.settings(),
    prepareNewSession: async () => ({
      session: await native.createThread(),
      settings: await native.settings(),
    }),
    archive: (id) => native.archive(id),
    trustManagedWorkspace: () => native.trustManagedWorkspace(),
    list: (all, _current, includeArchived) => native.list(all, includeArchived),
    read: (id, cursor, latestLimit) => native.read(id, cursor, latestLimit), send: (input) => native.send(input),
  };
}
