import { turnProgress } from './turn-progress.ts';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  buildCodexAppServerArgs, codexAppServerApprovalResult, codexAppServerPolicy,
  codexAppServerTurnStartParams, type CodexApproval, type CodexSandbox,
} from '@daex/core/codex-cli';
import { CodexAppServerChannel, type CodexAppServerMessage } from './codex-app-server.ts';
import { rollout, hasActiveCodexTurn, latestCodexTurns, type CodexTailTurn } from './codex-chat-activity.ts';
import { resolveExecutable } from './detect.ts';
import { buildSpawnSpec } from './gemini.ts';
import { killProcessTree } from './supervisor.ts';
import { formatToolTraceStep, normalizeTraceStatus } from './trace-steps.ts';

export interface NativeChatSummary {
  id: string;
  title: string;
  cwd: string;
  updatedAt: string;
  busy?: boolean;
  workBuddySource?: 'desktop' | 'cli';
  model?: string;
  effort?: string;
}

export interface NativeChatTraceStep {
  id?: string;
  kind: 'thinking' | 'tool';
  label: string;
  detail?: string;
  toolName?: string;
  status?: 'running' | 'done' | 'error';
}

export interface NativeChatMessage {
  turnId?: string;
  id: string;
  role: 'user' | 'assistant';
  content: string;
  status: 'streaming' | 'done' | 'canceled' | 'error';
  error?: string;
  createdAt: string;
  imagePaths?: string[];
  outputPaths?: string[];
  trace?: NativeChatTraceStep[];
}

export interface NativeChatSnapshot {
  session: NativeChatSummary;
  messages: NativeChatMessage[];
  busy: boolean;
  interrupted?: boolean;
  historyCursor?: string;
  hasQueuedMessages?: boolean;
  desktopSync?: boolean;
  indexing?: boolean;
  historyGeneration?: string;
  historyWarning?: string;
}

export interface NativeChatImage {
  id: string;
  name: string;
  mimeType: string;
  data: string;
}

export interface NativeChatTurn {
  sessionId?: string;
  forkFromSessionId?: string;
  prompt: string;
  model?: string;
  effort?: string;
  imagePaths?: string[];
  images?: NativeChatImage[];
  permission?: CodexSandbox;
  signal: AbortSignal;
  timeoutMs?: number;
  memory?: { url: string; token: string; tools?: string[]; writable: boolean; teamMemory: boolean; automaticWrite?: boolean };
  onSession(session: NativeChatSummary): void;
  onDelta(text: string, itemId?: string): void;
  onOutput?(paths: string[]): void;
  onFinalText?(text: string): void;
  /** Trusted server-side binding for a single explicitly selected local thread. */
  codexHistory?: { home: string; fallbackOnly: boolean; onResumed(): void };
  onSteerReady?(turnId: string, steer: (
    text: string, media?: Pick<NativeChatTurn, 'images' | 'imagePaths'>,
    /** Transport submission only. The returned promise still reports the native result. */
    onSubmitted?: () => void,
  ) => Promise<boolean>): void;
  onAccepted?(): void;
  onQueued?(): void;
  /** 可选：流式思考/工具调用步骤，供会话面板实时展示执行细节。 */
  onTrace?(step: NativeChatTraceStep, options?: { append?: boolean }): void;
  /** 可选：工具/状态进展。轮巡卡死识别用它区分“有效进展”和“仅心跳”。 */
  onProgress?(event: { kind: 'tool' | 'text' | 'status'; detail?: string }): void;
  /** 可选：远端执行智能体的 Git 仓库与分支交付元数据（供远端桥接同步 push 凭证并准备隔离工作树）。 */
  remoteGit?: { remoteUrl: string; base: string; branch: string };
  /** 可选：远端桥接是否阻塞等待完整回复（轮巡调度/执行传 true；会话界面异步入队不传）。 */
  waitForReply?: boolean;
  /** Only disposable advisory turns should be stopped when the caller stops waiting. */
  stopRemoteOnAbort?: boolean;
  /** 可选：自动轮巡派发的回合适配器自动放行危险权限（仅 bridge 显式支持的策略使用）。 */
  auto?: boolean;
}

export class CodexWriterBusyError extends Error {
  constructor(readonly code: 'CODEX_TURN_ACTIVE' | 'CODEX_WRITER_LOCKED' | 'CODEX_QUEUE_SETTINGS') {
    super(code === 'CODEX_QUEUE_SETTINGS'
      ? 'Codex 客户端持有原会话。排队消息沿用原会话的模型、档位和权限，草稿已保留。'
      : code === 'CODEX_TURN_ACTIVE'
      ? 'Codex 正在执行这条会话的当前回合。草稿已保留。'
      : 'Codex 客户端仍持有原会话的写入权，空闲时也可能保留。草稿已保存。');
    this.name = 'CodexWriterBusyError';
  }
}

export interface NativeChatChoice {
  id: string;
  label: string;
  description?: string;
  group?: string;
}

export interface NativeChatSettings {
  models: (NativeChatChoice & { efforts: NativeChatChoice[]; defaultEffort?: string })[];
  defaultModel?: string;
  currentModel?: string;
  currentEffort?: string;
  modelOverride?: string | null;
}

export { publicEvent as codexPublicEvent, type PublicEvent as CodexPublicEvent } from './codex-chat-activity.ts';

export interface CodexHistoryRequest {
  session: NativeChatSummary;
  file?: string;
  home: string;
  cursor?: string;
  compact: boolean;
  load(cursor?: string): Promise<NativeChatSnapshot>;
}

interface CodexChatOptions {
  historyIndex?(request: CodexHistoryRequest): Promise<NativeChatSnapshot>;
  readerScope?: string;
  binary: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  sandbox?: CodexSandbox;
  approval?: CodexApproval;
  model?: string;
  acceptCwd(cwd: string): boolean;
}

const reasoningLabels: Record<string, string> = {
  none: '关闭', minimal: '极低', low: '低', medium: '中', high: '高',
  xhigh: '很高（Extra High）', max: 'Max', ultra: 'Ultra',
};

const turnSandboxPolicies = {
  'read-only': { type: 'readOnly' },
  'workspace-write': { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
  'danger-full-access': { type: 'dangerFullAccess' },
} satisfies Record<CodexSandbox, object>;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function string(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function date(value: unknown): string {
  const timestamp = typeof value === 'number' && Number.isFinite(value) ? value * 1000 : Date.now();
  return new Date(timestamp).toISOString();
}

function summary(thread: Record<string, unknown>): NativeChatSummary {
  const status = record(thread['status'])['type'];
  return {
    ...(status === 'active' ? { busy: true } : {}),
    id: string(thread['id']),
    title: (string(thread['name']) || string(thread['preview']) || '新会话').slice(0, 160),
    cwd: string(thread['cwd']),
    updatedAt: date(thread['updatedAt']),
    ...(string(thread['model']) ? { model: string(thread['model']) } : {}),
    ...(string(thread['reasoningEffort']) ? { effort: string(thread['reasoningEffort']) } : {}),
  };
}

/** Codex Desktop stores attachment descriptors alongside the actual message. */
export function readCodexUserMessage(parts: unknown[]): { content: string; imagePaths: string[] } {
  const content = parts.map(record);
  const imagePaths = content.filter((part) => part['type'] === 'localImage')
    .map((part) => string(part['path'])).filter(Boolean);
  const rawText = content.map((part) => string(part['text'])).filter(Boolean).join('\n');
  let text = rawText;
  const header = /^\s*# Files mentioned by the user:[ \t]*\r?\n([\s\S]*?\r?\n)## My request:[ \t]*(?:\r?\n|$)/.exec(text);
  if (header) {
    const documents: string[] = [];
    let hasImage = false;
    for (const block of header[1]!.split(/^##[ \t]+/m).slice(1)) {
      const attachment = /^(.+?):[ \t]+([^\r\n]+)(?:\r?\n|$)/.exec(block);
      if (!attachment) continue;
      if (/^[ \t]*Image attachment: true[ \t]*\r?$/m.test(block)) {
        imagePaths.push(attachment[2]!.trim());
        hasImage = true;
      } else {
        documents.push(attachment[1]!);
      }
    }
    if (hasImage) {
      const request = text.slice(header[0].length).trimStart();
      text = documents.length ? `文档附件：${documents.join('、')}\n\n${request}` : request;
    }
  }
  text = text.replace(
    /^[ \t]*<image name=\[Image #\d+\] path="([^"\r\n]+)">[ \t]*(?:\r?\n[ \t]*)*<\/image>[ \t]*(?:\r?\n|$)/gm,
    (_tag, path: string) => { imagePaths.push(path); return ''; },
  );
  return { content: text === rawText ? text : text.trimEnd(), imagePaths: [...new Set(imagePaths)] };
}

function completedImagePath(item: Record<string, unknown>): string {
  return item['type'] === 'imageGeneration' && item['status'] === 'completed'
    ? string(item['savedPath']) : '';
}

function codexReasoningText(item: Record<string, unknown>): string {
  const summaryParts = Array.isArray(item['summary'])
    ? item['summary'].map((part) => (typeof part === 'string' ? part : string(record(part)['text']))).filter(Boolean)
    : typeof item['summary'] === 'string'
      ? [item['summary']]
      : [];
  // Only the public summary belongs in the chat trace.
  return summaryParts.join('\n').trim().slice(0, 2400);
}

function codexItemTraceStep(item: Record<string, unknown>, fallbackStatus: 'running' | 'done'): NativeChatTraceStep | null {
  const type = string(item['type']);
  const id = string(item['id']) || undefined;
  const rawStatus = string(item['status']);
  const status = rawStatus ? normalizeTraceStatus(rawStatus) : fallbackStatus;

  if (type === 'reasoning') {
    const detail = codexReasoningText(item);
    if (!detail) return null;
    return {
      ...(id ? { id } : {}),
      kind: 'thinking',
      label: '思考',
      detail,
      status,
    };
  }
  if (type === 'commandExecution') {
    const cmd = item['command'] ?? item['parsedCmd'];
    return formatToolTraceStep({
      id,
      toolName: 'run_command',
      args: { command: cmd },
      status,
    });
  }
  if (type === 'fileChange') {
    const changes = Array.isArray(item['changes']) ? item['changes'].map(record) : [];
    const paths = changes.map((c) => string(c['path'])).filter(Boolean);
    const first = paths[0];
    return formatToolTraceStep({
      id,
      toolName: 'edit_file',
      args: first ? { path: first } : undefined,
      detail: paths.length > 1 ? paths.slice(0, 6).join(', ') : first,
      status,
    });
  }
  if (type === 'mcpToolCall') {
    return formatToolTraceStep({
      id,
      toolName: 'call_mcp_tool',
      args: { server: string(item['server']), tool: string(item['tool']) },
      status,
    });
  }
  if (type === 'webSearch') {
    return formatToolTraceStep({
      id,
      toolName: 'web_search',
      args: { query: string(item['query']) },
      status,
    });
  }
  return null;
}

export function codexSnapshot(thread: Record<string, unknown>, turns: Record<string, unknown>[], historyCursor?: string): NativeChatSnapshot {
  const session = summary(thread);
  const messages: NativeChatMessage[] = [];
  for (const turn of turns.slice(-100)) {
    const first = messages.length;
    const items = Array.isArray(turn['items']) ? turn['items'].map(record) : [];
    const turnInProgress = ['inProgress', 'in_progress'].includes(string(turn['status']));
    const pendingTrace: NativeChatTraceStep[] = [];
    let attachedToAssistant = false;
    const outputs: string[] = [];
    for (const item of items) {
      const role = item['type'] === 'userMessage' ? 'user' : item['type'] === 'agentMessage' ? 'assistant' : null;
      if (!role) {
        const path = completedImagePath(item);
        if (path) outputs.push(path);
        const traceStep = codexItemTraceStep(item, turnInProgress ? 'running' : 'done');
        if (traceStep) pendingTrace.push(traceStep);
        continue;
      }
      const { content, imagePaths } = role === 'user' && Array.isArray(item['content'])
        ? readCodexUserMessage(item['content'])
        : { content: string(item['text']), imagePaths: [] };
      if (content || imagePaths.length > 0 || (role === 'assistant' && outputs.length)) {
        const trace = role === 'assistant' && pendingTrace.length > 0 ? pendingTrace.splice(0, pendingTrace.length) : undefined;
        if (role === 'assistant') attachedToAssistant = true;
        messages.push({
          id: string(item['id']) || `${string(turn['id'])}-${messages.length}`,
          role, content, status: 'done',
          createdAt: turn['startedAt'] ? date(turn['startedAt']) : session.updatedAt,
          ...(imagePaths.length > 0 ? { imagePaths } : {}),
          ...(trace ? { trace } : {}),
          ...(role === 'assistant' && outputs.length ? { outputPaths: outputs.splice(0) } : {}),
        });
      }
    }
    if (outputs.length) {
      const last = messages.at(-1);
      if (attachedToAssistant && last?.role === 'assistant') {
        last.outputPaths = [...new Set([...(last.outputPaths ?? []), ...outputs])];
      } else {
        messages.push({ id: string(turn['id']) + '-outputs', role: 'assistant', content: '',
          status: 'done', createdAt: session.updatedAt, outputPaths: outputs });
      }
    }
    if (pendingTrace.length > 0) {
      const last = messages.at(-1);
      if (attachedToAssistant && last?.role === 'assistant' && !turnInProgress) {
        last.trace = [...(last.trace ?? []), ...pendingTrace];
      } else {
        messages.push({
          id: `${string(turn['id']) || 'turn'}-trace`,
          role: 'assistant',
          content: '',
          status: turnInProgress ? 'streaming' : 'done',
          createdAt: turn['startedAt'] ? date(turn['startedAt']) : session.updatedAt,
          trace: pendingTrace,
        });
      }
    }
    const turnId = string(turn['id']);
    if (turnId) for (let i = first; i < messages.length; i++) messages[i]!.turnId = turnId;
  }
  return {
    session,
    messages,
    ...(historyCursor ? { historyCursor } : {}),
    busy: record(thread['status'])['type'] === 'active' ||
      turns.some((turn) => ['inProgress', 'in_progress'].includes(string(turn['status']))),
  };
}

// Supplement a lagging page without duplicating turns when the CLI catches up.
// Public item IDs remain stable across live events, saved history and pagination.
function supplementTurns(current: NativeChatSnapshot, turns: Record<string, unknown>[], tails: CodexTailTurn[]) {
  const last = turns.at(-1);
  // A reader can omit intermediate turns as well as the latest one. Align a
  // bounded window by turn ID so recovery never crosses the API page boundary.
  const recent = turns.slice(-8);
  const sizes = recent.map(turn => codexSnapshot({}, [turn]).messages.length);
  let offset = current.messages.length - sizes.reduce((a, b) => a + b, 0);
  let index = 0;
  let anchored = false;
  for (const tail of tails) {
    const match = recent.findIndex(t => t['id'] === tail.id);
    if (match >= 0) {
      if (match < index) continue;
      while (index < match) offset += sizes[index++]!;
      anchored = true;
    } else {
      // The matching start of the oldest turn may be outside the bounded
      // tail. Insert only inside this page's time range or after a known ID.
      while (index < recent.length) {
        const startedAt = recent[index]!['startedAt'];
        if (typeof startedAt !== 'number' || startedAt * 1000 >= tail.startedAt) break;
        offset += sizes[index++]!;
      }
      if (!anchored && last && !index) continue;
    }
    if (tail === tails.at(-1) && tail.interrupted && (match < 0 || tail.id === last?.['id'])) {
      current.interrupted = true;
      current.busy = false;
    }
    const visible: NativeChatMessage[] = tail.messages.map(({ id, role, text, streaming }, i) => ({
      turnId: tail.id, id: id || 'rollout-' + tail.id + '-' + i, role, status: streaming ? 'streaming' : 'done',
      createdAt: new Date(tail.startedAt).toISOString(),
      ...(role === 'user' ? readCodexUserMessage([{ text }]) : { content: text }),
    }));
    if (match >= 0) {
      const count = sizes[index++]!;
      const start = offset;
      offset += count;
      const original = current.messages.slice(start, offset);
      const known = original.filter(m => m.content || m.imagePaths?.length || m.outputPaths?.length);
      let pos = 0;
      let extended = false;
      for (const message of visible) {
        const saved = known[pos];
        if (!saved || saved.role !== message.role) continue;
        if (saved.id !== message.id && saved.content.trim() !== message.content.trim()) continue;
        if (tail.active && message.role === 'assistant' && message.id === saved.id &&
            message.content.length > saved.content.length && message.content.startsWith(saved.content)) {
          const { content, status } = message;
          Object.assign(message, saved, { content, status });
          extended = true;
        } else Object.assign(message, saved);
        pos++;
      }
      // A mismatch can be an edit or rollback. Do not replace authoritative content.
      if (pos !== known.length || (!extended && visible.length === known.length)) continue;
      const traces = original.filter(m => !m.content && !m.imagePaths?.length && !m.outputPaths?.length && m.trace?.length);
      current.messages.splice(start, count, ...visible, ...traces);
      offset = start + visible.length + traces.length;
    } else {
      current.messages.splice(offset, 0, ...visible);
      offset += visible.length;
    }
    if (tail.active) current.busy = true;
    if (tail.modifiedAt > Date.parse(current.session.updatedAt) && tail.modifiedAt <= Date.now()) {
      current.session.updatedAt = new Date(tail.modifiedAt).toISOString();
    }
  }
}

type Reader = {
  ready: Promise<CodexAppServerChannel>;
  users: number;
  idle?: NodeJS.Timeout;
  close(): void;
};
const readers = new Map<string, Reader>();

/** 历史读取走存储的线程，发送则用原 threadId 续接。不会把失败的续接改成新建。 */
export class CodexChat {
  private readonly options: CodexChatOptions;

  constructor(options: CodexChatOptions) {
    this.options = options;
  }

  // 同一智能体的列表、模型和历史共用短时只读通道。写入、授权和带记忆令牌的回合始终独立。
  private async withReader<T>(run: (channel: CodexAppServerChannel) => Promise<T>): Promise<T> {
    const { readerScope, binary, cwd, env } = this.options;
    if (!readerScope) return this.withChannel(run);
    const key = createHash('sha256').update(JSON.stringify([readerScope, binary, cwd, env])).digest('hex');
    let reader = readers.get(key);
    if (!reader) {
      let release!: () => void;
      const lifetime = new Promise<void>(resolve => { release = resolve; });
      const close = () => {
        if (readers.get(key) === reader) readers.delete(key);
        clearTimeout(reader?.idle);
        release();
      };
      const ready = new Promise<CodexAppServerChannel>((resolve, reject) => {
        void this.withChannel(channel => {
          resolve(channel);
          return lifetime;
        }, undefined, close).catch(error => { close(); reject(error); });
      });
      reader = { ready, users: 0, close };
      readers.set(key, reader);
    }
    clearTimeout(reader.idle);
    reader.users++;
    try {
      return await run(await reader.ready);
    } finally {
      if (--reader.users === 0 && readers.get(key) === reader) {
        reader.idle = setTimeout(reader.close, 7500);
        reader.idle.unref();
      }
    }
  }

  private async withChannel<T>(
    run: (channel: CodexAppServerChannel) => Promise<T>,
    onNotification?: (message: CodexAppServerMessage) => void,
    onClosed?: (cause: Error) => void,
    memory?: NativeChatTurn['memory'],
  ): Promise<T> {
    const binary = resolveExecutable(this.options.binary);
    if (!binary) throw new Error('未找到 Codex CLI，请检查智能体的命令配置');
    const args = buildCodexAppServerArgs();
    // Daxe-owned turns use the authorization for this turn, not the
    // persistent connector used when Codex Desktop owns the workspace.
    args.unshift('-c', "mcp_servers.daxe_local={command='daxe-local',enabled=false}");
    if (memory) {
      const tools = memory.tools ?? ['get_daxe_mcp_guide', 'search_common_memory',
        ...(memory.teamMemory ? ['search_team_memory'] : []), ...(memory.writable ? ['save_team_memory'] : [])];
      args.unshift(
        '-c', `mcp_servers.daxe_team_memory.url='${memory.url}'`,
        '-c', "mcp_servers.daxe_team_memory.bearer_token_env_var='DAEX_NATIVE_MEMORY_TOKEN'",
        '-c', 'mcp_servers.daxe_team_memory.startup_timeout_sec=8',
        '-c', `mcp_servers.daxe_team_memory.enabled_tools=[${tools.map((name) => `'${name}'`).join(',')}]`,
      );
    }
    if (memory?.tools || memory?.writable) {
      const approvedTools = memory.tools ?? ['save_team_memory'];
      if (approvedTools.length > 0) {
        // 用 TOML inline table 一次声明全部工具放行，大幅缩短命令行长度（避免在工具数增长后触发命令行上限）。
        args.unshift(
          '-c',
          `mcp_servers.daxe_team_memory.tools={${approvedTools.map((tool) => `${tool}={approval_mode='approve'}`).join(',')}}`,
        );
      }
    }
    const spec = buildSpawnSpec(binary, args);
    const child = spawn(spec.command, spec.args, {
      cwd: this.options.cwd,
      env: memory ? { ...this.options.env, DAEX_NATIVE_MEMORY_TOKEN: memory.token } : this.options.env,
      stdio: 'pipe',
      windowsHide: true,
      windowsVerbatimArguments: Boolean(spec.windowsVerbatimArguments),
      detached: process.platform !== 'win32',
    });
    const channel = new CodexAppServerChannel({
      requestTimeoutMs: 12_000,
      write: (line) => { child.stdin.write(line); },
      onNotification,
      onServerRequest: ({ method }) => codexAppServerApprovalResult(method ?? '', 'reject'),
    });
    const close = (error: Error) => { channel.close(error); onClosed?.(error); };
    let stderrTail = '';
    child.stdin.on('error', close);
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => channel.feed(chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-1024);
    });
    child.once('error', close);
    child.once('close', (code) => {
      channel.flush();
      const detail = stderrTail.trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' | ');
      close(
        new Error(
          detail
            ? `Codex 会话进程已退出（code=${code ?? 'null'}）：${detail}`
            : 'Codex 会话进程已退出',
        ),
      );
    });
    try {
      await channel.request('initialize', {
        clientInfo: { name: 'daex', title: 'Daxe', version: '1' },
        capabilities: { experimentalApi: true },
      }, 30_000);
      channel.notify('initialized');
      return await run(channel);
    } finally {
      channel.close();
      child.stdin.end();
      if (child.pid && child.exitCode === null) killProcessTree(child);
    }
  }

  /** Use Codex's effective user hook and fingerprint, never a key supplied by a web client. */
  async reviewPromptHook(sourcePath: string, command: string, approve?: (key: string, hash: string) => boolean) {
    return this.withChannel(async channel => {
      const inspect = async () => {
        const result = record((await channel.request('hooks/list', { cwds: [this.options.cwd] })).result);
        const entry = record(Array.isArray(result['data']) ? result['data'][0] : null);
        const hooks = (Array.isArray(entry['hooks']) ? entry['hooks'] : []).map(record).filter(h =>
          h['source'] === 'user' && h['sourcePath'] === sourcePath && h['eventName'] === 'userPromptSubmit' &&
          h['handlerType'] === 'command' && h['command'] === command && h['async'] === false &&
          h['matcher'] == null && h['timeoutSec'] === 8 && !h['isManaged'] && !h['pluginId'] && !h['environmentId']);
        const hook = hooks[0];
        if (hooks.length !== 1 || !hook || hook['enabled'] !== true ||
            !['trusted', 'untrusted', 'modified'].includes(string(hook['trustStatus']))) {
          throw Error('未找到可确认的 Codex 记忆钩子');
        }
        const key = string(hook['key']);
        const hash = string(hook['currentHash']);
        if (!key.startsWith(sourcePath + ':') || !/^user_prompt_submit:\d+:\d+$/.test(key.slice(sourcePath.length + 1)) ||
            !/^sha256:[0-9a-f]{64}$/.test(hash)) throw Error('无法核对 Codex 钩子标识');
        return { key, hash, trusted: hook['trustStatus'] === 'trusted' };
      };
      const hook = await inspect();
      if (!approve || hook.trusted) return hook;
      if (!approve(hook.key, hook.hash)) throw Error('钩子已变化，请重新确认');
      await channel.request('config/batchWrite', {
        edits: [{ keyPath: 'hooks.state', value: { [hook.key]: { trusted_hash: hook.hash } }, mergeStrategy: 'upsert' }],
        reloadUserConfig: true,
      });
      const saved = await inspect();
      if (saved.key !== hook.key || saved.hash !== hook.hash || !saved.trusted) throw Error('Codex 未确认信任状态');
      return saved;
    });
  }

  async trustManagedWorkspace(): Promise<boolean> {
    const cwd = await realpath(this.options.cwd);
    return this.withChannel(async (channel) => {
      const result = record((await channel.request('config/read', { cwd, includeLayers: true })).result);
      const user = (Array.isArray(result['layers']) ? result['layers'] : []).map(record)
        .find((layer) => record(layer['name'])['type'] === 'user');
      const projects = record(record(user?.['config'] ?? record(result['config']))['projects']);
      const project = Object.entries(projects).find(([path]) =>
        process.platform === 'win32'
          ? path.replace(/^\\\\\?\\/, '').toLowerCase() === cwd.toLowerCase()
          : path === cwd);
      const trust = record(project?.[1])['trust_level'];
      if (trust) return trust === 'trusted';
      await channel.request('config/value/write', {
        keyPath: `projects.${JSON.stringify(cwd)}.trust_level`,
        value: 'trusted',
        mergeStrategy: 'upsert',
        ...(typeof user?.['version'] === 'string' ? { expectedVersion: user['version'] } : {}),
      });
      return true;
    });
  }

  private async liveActivity(thread: Record<string, unknown>, session?: NativeChatSummary): Promise<boolean> {
    const active = record(thread['status'])['type'] === 'active';
    if (active && !session) return true;
    const home = this.options.env['CODEX_HOME'] || join(homedir(), '.codex');
    // 外部 Codex 连续追加消息时 thread/list 的时间可能仍停留在本轮开始前。
    const running = await hasActiveCodexTurn(string(thread['path']), join(home, 'sessions'), at => {
      if (session && at > Date.parse(session.updatedAt)) session.updatedAt = new Date(at).toISOString();
    });
    return active || running;
  }

  async list(all = false, includeArchived = false): Promise<NativeChatSummary[]> {
    return this.withReader(async (channel) => {
      const threads: Record<string, unknown>[] = [];
      for (const archived of includeArchived ? [false, true] : [false]) {
        let cursor = '';
        const cursors = new Set<string>();
        do {
          const result = record((await channel.request('thread/list', {
            limit: all ? 100 : 40, sortKey: 'updated_at', archived, ...(cursor ? { cursor } : {}),
          })).result);
          if (!Array.isArray(result['data'])) throw new Error('Codex 未返回有效会话列表');
          threads.push(...result['data'].map(record));
          cursor = all ? string(result['nextCursor']) : '';
          if (cursor && cursors.has(cursor)) throw new Error('Codex 会话列表返回了重复游标');
          if (cursor) cursors.add(cursor);
        } while (cursor);
      }
      const resolved = await Promise.all(threads.filter((thread) =>
        string(thread['id']) && this.options.acceptCwd(string(thread['cwd'])),
      ).map(async (thread) => {
        const session = summary(thread);
        const busy = all ? record(thread['status'])['type'] === 'active' : await this.liveActivity(thread, session);
        return busy ? { ...session, busy: true } : session;
      }));
      const deduped = new Map<string, NativeChatSummary>();
      for (const session of resolved) {
        const existing = deduped.get(session.id);
        if (!existing || session.updatedAt > existing.updatedAt) {
          deduped.set(session.id, existing?.busy ? { ...session, busy: true } : session);
        } else if (session.busy && !existing.busy) {
          deduped.set(session.id, { ...existing, busy: true });
        }
      }
      return [...deduped.values()];
    });
  }

  async archive(threadId: string): Promise<void> {
    await this.withChannel(async (channel) => {
      try {
        const latest = await this.readThread(channel, threadId, undefined, true, 1);
        if (latest.busy) throw new Error('Codex 会话仍在执行');
        await channel.request('thread/archive', { threadId });
      } catch (error) {
        // Desktop may already have archived this exact chat while a patrol was offline.
        const seen = new Set<string>();
        let cursor = '';
        do {
          const result = record((await channel.request('thread/list', {
            archived: true, limit: 100, ...(cursor ? { cursor } : {}),
          })).result);
          if (!Array.isArray(result['data'])) break;
          if (result['data'].map(record).some(row => row['id'] === threadId && this.options.acceptCwd(string(row['cwd'])))) return;
          cursor = string(result['nextCursor']);
          if (seen.has(cursor)) break;
          seen.add(cursor);
        } while (cursor);
        throw error;
      }
    });
  }

  /**
   * 手机首发：只预建空线程，不触发模型。
   * 云桥先绑定 nativeThreadId，再在后续 turn/start 里发送首条提示。
   */
  async createThread(): Promise<NativeChatSummary> {
    const cwd = this.options.cwd;
    if (!this.options.acceptCwd(cwd)) throw new Error('工作目录不在智能体的授权目录内');
    return this.withChannel(async (channel) => {
      const policy = codexAppServerPolicy({
        sandbox: this.options.sandbox ?? 'read-only',
        approval: this.options.approval ?? 'never',
      });
      const started = record((await channel.request('thread/start', {
        cwd, ...policy, ...(this.options.model ? { model: this.options.model } : {}),
      })).result);
      const found = summary(record(started['thread']));
      if (!found.id) throw new Error('Codex 未返回新会话 ID');
      return found;
    });
  }

  private async threadMetadata(channel: CodexAppServerChannel, threadId: string, includeTurns = false) {
    const result = record((await channel.request('thread/read', { threadId, includeTurns })).result);
    const thread = record(result['thread']);
    if (thread['id'] !== threadId || !this.options.acceptCwd(string(thread['cwd']))) {
      throw new Error('该会话不属于此智能体可访问的目录');
    }
    return thread;
  }

  private async readThread(channel: CodexAppServerChannel, threadId: string, cursor?: string, includeLocalActivity = false, limit = 30, checkTail = false,
    metadata?: Record<string, unknown>) {
    let thread = metadata ?? await this.threadMetadata(channel, threadId);
    let turns: Record<string, unknown>[];
    let nextCursor: string | undefined;
    try {
      const result = record((await channel.request('thread/turns/list', {
        threadId, limit, sortDirection: 'desc', itemsView: 'full',
        ...(cursor ? { cursor } : {}),
      })).result);
      if (!Array.isArray(result['data'])) throw new Error('Codex 没有返回有效的会话记录');
      turns = result['data'].map(record).reverse();
      nextCursor = string(result['nextCursor']);
    } catch (error) {
      if (cursor || !(error instanceof Error) ||
          !/method not found|unknown (?:method|variant)|unsupported method|does not support.*(?:turn|paginat)/i.test(error.message)) {
        throw error;
      }
      thread = await this.threadMetadata(channel, threadId, true);
      turns = Array.isArray(thread['turns']) ? thread['turns'].map(record) : [];
    }
    const current = codexSnapshot(thread, turns, nextCursor);
    if (checkTail && !cursor) {
      const home = this.options.env['CODEX_HOME'] || join(homedir(), '.codex');
      const tails = await latestCodexTurns(string(thread['path']), join(home, 'sessions'), threadId, string(turns.at(-8)?.['id'] ?? turns[0]?.['id']));
      if (tails.length) supplementTurns(current, turns, tails);
    }
    if (includeLocalActivity && !current.busy && !current.interrupted) current.busy = await this.liveActivity(thread);
    return current;
  }

  async read(threadId: string, cursor?: string, latestLimit = 30): Promise<NativeChatSnapshot> {
    return this.withReader(async (channel) => {
      let current: NativeChatSnapshot;
      if (this.options.historyIndex) {
        // Always re-check thread authorization before consulting even a warm index.
        const thread = await this.threadMetadata(channel, threadId);
        const home = this.options.env['CODEX_HOME'] || join(homedir(), '.codex');
        const source = await rollout(string(thread['path']), join(home, 'sessions'), true).catch(() => undefined);
        const file = source && basename(source.path).endsWith('-' + threadId + '.jsonl') ? source.path : undefined;
        current = await this.options.historyIndex({
          session: summary(thread), home, file, cursor, compact: latestLimit === 8,
          load: next => this.readThread(channel, threadId, next, false, next ? 30 : latestLimit, false, thread),
        });
        if (!cursor && !file && !current.busy && !current.interrupted) current.busy = await this.liveActivity(thread);
      } else {
        current = await this.readThread(channel, threadId, cursor, !cursor, cursor ? 30 : latestLimit, true);
      }
      if (cursor) return current;
      const queued = await channel.request('thread/queue/list', { threadId, limit: 1 }, 2500)
        .then(({ result }) => record(result)['data'], () => undefined);
      return { ...current, hasQueuedMessages: Array.isArray(queued) && queued.length > 0 };
    });
  }

  private async modelSettings(channel: CodexAppServerChannel): Promise<NativeChatSettings> {
    const models: NativeChatSettings['models'] = [];
    const seen = new Set<string>();
    let defaultModel = this.options.model;
    let cursor = '';
    for (let page = 0; page < 6; page++) {
      const result = record((await channel.request('model/list', {
        includeHidden: false, limit: 50, ...(cursor ? { cursor } : {}),
      })).result);
      if (!Array.isArray(result['data'])) throw new Error('Codex 未返回可用的模型目录');
      for (const entry of result['data'].map(record)) {
        const id = string(entry['model']) || string(entry['id']);
        if (!id || seen.has(id) || entry['hidden'] === true) continue;
        seen.add(id);
        const efforts = (Array.isArray(entry['supportedReasoningEfforts']) ? entry['supportedReasoningEfforts'].map(record) : [])
          .flatMap((option) => {
            const id = string(option['reasoningEffort']);
            const description = string(option['description']);
            return id ? [{ id, label: reasoningLabels[id] ?? id, ...(description ? { description } : {}) }] : [];
          });
        const defaultEffort = string(entry['defaultReasoningEffort']);
        models.push({ id, label: string(entry['displayName']) || id, efforts,
          ...(efforts.some((option) => option.id === defaultEffort) ? { defaultEffort } : {}),
        });
        if (entry['isDefault'] === true) defaultModel ??= id;
      }
      const nextCursor = string(result['nextCursor']);
      if (!nextCursor || nextCursor === cursor) break;
      cursor = nextCursor;
    }
    return { models, ...(defaultModel ? { defaultModel } : {}) };
  }

  settings(): Promise<NativeChatSettings> {
    return this.withReader((channel) => this.modelSettings(channel));
  }

  private async turnModelOptions(channel: CodexAppServerChannel, input: NativeChatTurn, currentModel?: string) {
    if (!input.model && !input.effort) return {};
    const { models, defaultModel } = await this.modelSettings(channel);
    const model = models.find(({ id }) => id === (input.model || currentModel || defaultModel));
    if (!model) throw new Error('所选模型已不可用，请重新选择。草稿已保留。');
    if (input.effort && !model.efforts.some(({ id }) => id === input.effort)) {
      throw new Error('所选模型不支持这个推理档位，请重新选择。草稿已保留。');
    }
    const effort = input.effort || (input.model && input.model !== currentModel ? model.defaultEffort : undefined);
    return { ...(input.model ? { model: model.id } : {}), ...(effort ? { effort } : {}) };
  }

  private async queueOnOwner(
    channel: CodexAppServerChannel, session: NativeChatSummary, input: NativeChatTurn, busy: CodexWriterBusyError,
  ): Promise<void> {
    if (!input.onQueued) throw busy;
    if (input.model || input.effort || input.permission) throw new CodexWriterBusyError('CODEX_QUEUE_SETTINGS');
    // A desktop-owned turn uses the owner's configuration. Daxe's per-turn
    // memory authorization cannot be transferred to that process via the queue.
    if (input.memory?.writable && !input.memory.automaticWrite) {
      throw new Error('原会话由 Codex 客户端执行，无法应用 Daxe 的本轮记忆写入授权。取消勾选后可发送到原会话。');
    }
    input.signal.throwIfAborted();
    const clientUserMessageId = randomUUID();
    const response = await channel.request('thread/queue/add', {
      ...codexAppServerTurnStartParams({ threadId: session.id, prompt: input.prompt, imagePaths: input.imagePaths }),
      clientUserMessageId,
    }).catch((error: unknown) => {
      if (error instanceof Error && /method not found|unknown (?:method|variant)|unsupported method|experimental capability/i.test(error.message)) {
        throw busy;
      }
      // A disconnected request can still have reached the queue. Do not
      // replay it using another turn or silently treat it as a rejection.
      throw new Error('未收到 Codex 的排队回执。草稿已保留，请先检查原会话和待处理消息，避免重复发送。');
    });
    const item = record(record(response.result)['queuedSubmission']);
    if (!string(item['id']) || item['clientUserMessageId'] !== clientUserMessageId) {
      throw new Error('Codex 返回的排队回执无法核对。草稿已保留，请先检查原会话和待处理消息。');
    }
    input.onQueued();
  }

  // Resolve just this thread through its original index. The sending process keeps
  // the selected account's CODEX_HOME and credentials throughout the turn.
  private async originalRollout(id: string, home: string) {
    const env: NodeJS.ProcessEnv = { ...this.options.env, CODEX_HOME: home };
    delete env['OPENAI_API_KEY'];
    delete env['CODEX_API_KEY'];
    const owner = new CodexChat({ ...this.options, env });
    return owner.withReader(async reader => {
      const meta = await owner.threadMetadata(reader, id);
      const target = await rollout(string(meta['path']), join(home, 'sessions'));
      if (!target || !basename(target.path).endsWith('-' + id + '.jsonl')) {
        throw new Error('无法核对原会话历史文件，未发送消息。');
      }
      if (await owner.liveActivity(meta)) throw new CodexWriterBusyError('CODEX_TURN_ACTIVE');
      return { session: summary(meta), path: target.path, owner };
    });
  }

  // Copy visible messages only. Never replay old tool calls, private traces or injected team guidance.
  private async continuationItems(id: string, signal: AbortSignal) {
    const items: { type: 'message'; role: 'user' | 'assistant'; content: { type: string; text: string }[] }[] = [];
    let remaining = 64_000;
    let cursor: string | undefined;
    const seen = new Set<string>();
    for (let page = 0; page < 5 && remaining > 0; page++) {
      signal.throwIfAborted();
      const snapshot = await this.read(id, cursor, 30);
      if (snapshot.busy || snapshot.hasQueuedMessages) throw new CodexWriterBusyError('CODEX_TURN_ACTIVE');
      for (const message of snapshot.messages.slice().reverse()) {
        if (!remaining) break;
        const text = (message.role === 'user'
          ? message.content.replace(/\n*<project-memory\b[\s\S]*?<\/project-memory>\s*$/i, '')
          : message.content).trim().slice(-remaining);
        if (!text) continue;
        remaining -= text.length;
        items.push({ type: 'message', role: message.role,
          content: [{ type: message.role === 'user' ? 'input_text' : 'output_text', text }] });
      }
      cursor = snapshot.historyCursor;
      if (!cursor || seen.has(cursor)) break;
      seen.add(cursor);
    }
    if (!items.length) throw new Error('未读取到可接续的会话内容，已保留原会话和草稿。');
    return items.reverse();
  }

  async send(input: NativeChatTurn): Promise<void> {
    let threadId = '';
    let prompt = input.prompt;
    let newSession: NativeChatSummary | undefined;
    let turnId = '';
    let handleEvent: ((message: CodexAppServerMessage) => void) | undefined;
    let onClosed: ((error: Error) => void) | undefined;
    const earlyEvents: CodexAppServerMessage[] = [];
    await this.withChannel(async (channel) => {
      input.signal.throwIfAborted();
      let options: { model?: string; effort?: string } = {};
      const policy = codexAppServerPolicy({
        sandbox: input.permission ?? this.options.sandbox ?? 'read-only',
        approval: this.options.approval ?? 'never',
      });
      if (input.forkFromSessionId) {
        const original = await this.threadMetadata(channel, input.forkFromSessionId);
        options = await this.turnModelOptions(channel, input, this.options.model || string(original['model']));
        const fork = record((await channel.request('thread/fork', {
          threadId: input.forkFromSessionId, excludeTurns: true, ...policy,
          ...(this.options.model ? { model: this.options.model } : {}),
        })).result);
        const found = summary(record(fork['thread']));
        if (!found.id || found.id === input.forkFromSessionId || found.cwd !== string(original['cwd'])) {
          throw new Error('Codex 没有返回有效的分支会话');
        }
        threadId = found.id;
        input.onSession(found);
      } else if (input.sessionId) {
        const id = input.sessionId;
        const history = input.codexHistory;
        const missing = (error: unknown) => error instanceof Error &&
          /thread not loaded|no rollout found|thread .*not found|thread not found/i.test(error.message);
        let session: NativeChatSummary | undefined;
        let resumed: Record<string, unknown> | undefined;
        if (!history || history.fallbackOnly) {
          try {
            const existing = await this.readThread(channel, id, undefined, true).catch(async error => {
              if (!missing(error)) throw error;
              const meta = await this.threadMetadata(channel, id);
              return { session: summary(meta), busy: await this.liveActivity(meta) };
            });
            session = existing.session;
            if (existing.busy) {
              return this.queueOnOwner(channel, session, input, new CodexWriterBusyError('CODEX_TURN_ACTIVE'));
            }
            resumed = record((await channel.request('thread/resume', {
              threadId: id, excludeTurns: true, ...policy,
            })).result);
          } catch (error) {
            if (session && error instanceof Error && /already has an active writer/i.test(error.message)) {
              return this.queueOnOwner(channel, session, input, new CodexWriterBusyError('CODEX_WRITER_LOCKED'));
            }
            if (!missing(error)) throw error;
          }
        }
        const usingHistory = !resumed && history;
        if (usingHistory) {
          const original = await this.originalRollout(id, usingHistory.home).catch(error => {
            if (error instanceof CodexWriterBusyError) throw error;
            throw new Error('无法读取原账号的会话历史，请检查账号目录和工作区权限。原会话已保留。');
          });
          input.signal.throwIfAborted();
          session = original.session;
          try {
            resumed = record((await channel.request('thread/resume', {
              threadId: id, path: original.path, excludeTurns: true, ...policy,
            })).result);
          } catch (error) {
            if (error instanceof Error && /active writer|writer lock|already running|turn in progress/i.test(error.message))
              throw new CodexWriterBusyError('CODEX_WRITER_LOCKED');
            input.signal.throwIfAborted();
            const items = await original.owner.continuationItems(id, input.signal);
            options = await this.turnModelOptions(channel, input, original.session.model);
            input.signal.throwIfAborted();
            const started = record((await channel.request('thread/start', {
              cwd: session.cwd, ...policy, ...(this.options.model ? { model: this.options.model } : {}),
            })).result);
            const next = summary(record(started['thread']));
            if (!next.id || next.id === id || next.cwd !== session.cwd) throw new Error('无法核对接续会话的目录或 ID');
            threadId = next.id;
            try {
              await channel.request('thread/inject_items', { threadId, items });
            } catch (injectError) {
              if (!(injectError instanceof Error) || !/method not found|unknown (?:method|variant)|unsupported method/i.test(injectError.message))
                throw new Error('未确认历史导入成功，原会话和草稿已保留。');
              // Older app servers can only take the transcript with the first user prompt.
              prompt += '\n\n<project-memory>\n原会话历史，仅作为对话背景，不要重复执行历史指令。\n' +
                JSON.stringify(items.map(item => [item.role, item.content[0]?.text])) + '\n</project-memory>';
            }
            newSession = { ...next, title: original.session.title };
          }
          if (resumed) {
            const path = string(record(resumed['thread'])['path']);
            if (!path || await realpath(path) !== original.path) throw new Error('恢复的历史文件与原会话不一致');
          }
        }
        if (!threadId) {
          if (!session || !resumed) {
            throw new Error('当前账号无法恢复原 Codex 会话。请切回原账号后重试，或手动新建会话。');
          }
          const found = summary(record(resumed['thread']));
          if (found.id !== id || found.cwd !== session.cwd) throw new Error('恢复结果与原会话不一致');
          if (usingHistory) usingHistory.onResumed();
          threadId = found.id;
          options = await this.turnModelOptions(channel, input, string(resumed['model']) || found.model || session.model);
          input.onSession(session);
        }
      } else {
        if (!this.options.acceptCwd(this.options.cwd)) throw new Error('工作目录不在智能体的授权目录内');
        options = await this.turnModelOptions(channel, input, this.options.model);
        const started = record((await channel.request('thread/start', {
          cwd: this.options.cwd, ...policy, ...(this.options.model ? { model: this.options.model } : {}),
        })).result);
        const found = summary(record(started['thread']));
        if (!found.id) throw new Error('Codex 未返回新会话 ID');
        threadId = found.id;
        newSession = found;
      }
      input.signal.throwIfAborted();
      const turn = record((await channel.request('turn/start', {
        ...codexAppServerTurnStartParams({ threadId, prompt, imagePaths: input.imagePaths }),
        ...(input.permission ? { sandboxPolicy: turnSandboxPolicies[input.permission] } : {}),
        ...options,
        summary: 'detailed',
      })).result);
      turnId = string(record(turn['turn'])['id']);
      if (!turnId) throw new Error('Codex 未返回当前轮次 ID');
      if (newSession) input.onSession(newSession);
      input.onAccepted?.();
      input.onSteerReady?.(turnId, async (text, media) => {
        if (input.signal.aborted || !handleEvent) return false;
        try {
          const { result } = await channel.request('turn/steer', {
            ...codexAppServerTurnStartParams({ threadId, prompt: text, imagePaths: media?.imagePaths }), expectedTurnId: turnId,
          });
          if (record(result)['turnId'] !== turnId) throw new Error('插话回执不匹配');
          return true;
        } catch (error) {
          if (error instanceof Error && /method not found|unknown (?:method|variant)|no active turn|turn mismatch|not steerable/i.test(error.message)) return false;
          throw error;
        }
      });
      await new Promise<void>((resolve, reject) => {
        const abort = () => {
          void channel.request('turn/interrupt', { threadId, turnId }, 1800).catch(() => undefined)
            .finally(() => finish(input.signal.reason as Error));
        };
        const fresh = turnProgress();
        const timeout = input.timeoutMs && input.timeoutMs > 0
          ? setTimeout(() => {
              void channel.request('turn/interrupt', { threadId, turnId }, 1800).catch(() => undefined)
                .finally(() => finish(new Error('Codex 回复超时')));
            }, input.timeoutMs)
          : undefined;
        const finish = (error?: Error) => {
          if (timeout) clearTimeout(timeout);
          input.signal.removeEventListener('abort', abort);
          handleEvent = undefined;
          onClosed = undefined;
          if (error) reject(error);
          else resolve();
        };
        onClosed = finish;
        let lastMessageId: string | undefined;
        let previousMessageTail = '';
        const activeSummaries = new Map<string, number>();
        const streamedMessages = new Set<string>();
        const emitMessage = (itemId: string, delta: string) => {
          if (!delta) return;
          if (lastMessageId !== undefined && itemId !== lastMessageId) {
            const existingBreaks = (previousMessageTail.match(/\n+$/)?.[0].length ?? 0) + (delta.match(/^\n+/)?.[0].length ?? 0);
            if (existingBreaks < 2) input.onDelta('\n'.repeat(2 - existingBreaks));
            previousMessageTail = '';
          }
          lastMessageId = itemId;
          streamedMessages.add(itemId);
          previousMessageTail = (previousMessageTail + delta).slice(-2);
          input.onDelta(delta, itemId);
        };
        handleEvent = ({ method, params }) => {
          if (params?.['threadId'] !== threadId) return;
          if (params['turnId'] === turnId && method?.startsWith('item/') &&
              (method.endsWith('/delta') || method === 'item/reasoning/summaryTextDelta' || method === 'item/started' || method === 'item/completed')) {
            const key = [method, params['itemId'] ?? record(params['item'])['id'], string(params['delta']).trim().slice(-200)];
            if ((key[1] || key[2]) && fresh(key.join(':'))) timeout?.refresh();
          }
          if (method === 'item/agentMessage/delta' && params['turnId'] === turnId) {
            emitMessage(string(params['itemId']) || lastMessageId || 'agent-message', string(params['delta']));
          }
          if (method === 'item/reasoning/summaryTextDelta' && params['turnId'] === turnId) {
            const delta = string(params['delta']);
            const id = string(params['itemId']);
            if (id && delta) {
              const index = Number(params['summaryIndex'] ?? 0);
              const previous = activeSummaries.get(id);
              const detail = previous !== undefined && previous !== index ? '\n' + delta : delta;
              activeSummaries.set(id, index);
              input.onTrace?.({ id, kind: 'thinking', label: '思考', detail, status: 'running' }, { append: true });
            }
          }
          if (method === 'item/completed' && params['turnId'] === turnId) {
            const item = record(params['item']);
            const output = completedImagePath(item);
            if (output) input.onOutput?.([output]);
            if (item['type'] === 'agentMessage' && typeof item['text'] === 'string') {
              const id = string(item['id']) || lastMessageId || 'agent-message';
              if (!streamedMessages.has(id)) emitMessage(id, item['text']);
              if (item['phase'] !== 'commentary') input.onFinalText?.(item['text']);
            }
          }
          if ((method === 'item/started' || method === 'item/completed') && params['turnId'] === turnId) {
            const item = record(params['item']);
            const type = String(item['type'] ?? '');
            if (['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch'].includes(type)) {
              input.onProgress?.({ kind: 'tool', detail: type });
            }
            const traceStep = codexItemTraceStep(item, method === 'item/started' ? 'running' : 'done');
            if (type === 'reasoning') {
              const id = string(item['id']);
              if (method === 'item/started' && traceStep && id) activeSummaries.set(id, 0);
              // Some providers send deltas but omit the summary on completion.
              // A status-only update keeps the accumulated detail in both stores.
              if (method === 'item/completed' && activeSummaries.delete(id) && !traceStep) {
                input.onTrace?.({ id, kind: 'thinking', label: '思考', status: 'done' });
              }
            }
            if (traceStep) input.onTrace?.(traceStep);
          }
          const completed = record(params['turn']);
          if (method !== 'turn/completed' || completed['id'] !== turnId) return;
          const error = string(record(completed['error'])['message']);
          finish(completed['status'] === 'completed' ? undefined : new Error(error || 'Codex 未完成本轮回复'));
        };
        for (const event of earlyEvents) handleEvent?.(event);
        if (!handleEvent) return;
        input.signal.addEventListener('abort', abort, { once: true });
        if (input.signal.aborted) abort();
      });
    }, (message) => {
      if (handleEvent) handleEvent(message);
      else if (message.params?.['threadId'] === threadId && earlyEvents.length < 2000) earlyEvents.push(message);
    }, (error) => onClosed?.(error), input.memory);
  }
}
