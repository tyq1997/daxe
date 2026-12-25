import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import {
  AntigravityAdapter, antigravityAcpTurn, formatToolTraceStep, mergeTraceStep, type AgentRunInput, type AntigravityAdapterOptions, type NativeChatMessage, type NativeChatSnapshot,
  type NativeChatSummary, type NativeChatTraceStep, type NativeChatTurn,
  BoundedLru, fileSignature, iterateJsonlBackwards, iterateJsonlForwards,
} from '@daex/adapters';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';

type SavedChat = NativeChatSummary & { messages: string };
const pending = new Set<string>();
// A new CLI process can be stopped before it emits a conversation ID. A close
// event is positive evidence, absence from a list of saved sessions is not.
const processes = new Map<string, Set<number>>();
const closed = new Map<string, number>();

// agy can defer the response to session/prompt until the entire turn finishes.
// Report a successful write separately from acceptance by the harness.
export async function submitAntigravitySteer(
  send: (onWritten: () => void) => Promise<boolean>,
  onFailure: (reason: 'rejected' | 'unconfirmed') => void,
) {
  let submitted!: () => void;
  const written = new Promise<'submitted'>(resolve => { submitted = () => resolve('submitted'); });
  const receipt = send(submitted);
  const outcome = await Promise.race([written, receipt]);
  if (outcome === 'submitted') {
    void receipt.then(ok => { if (!ok) onFailure('rejected'); }, () => onFailure('unconfirmed'));
  }
  return outcome;
}

export function antigravityWorktreeBusy(db: string, agentId: string, cwd: string, since: string) {
  const key = JSON.stringify([db, agentId, cwd]);
  if (processes.get(key)?.size) return true;
  const started = closed.get(key);
  return started !== undefined && started >= Date.parse(since) ? false : undefined;
}
const UUID_RE = /^[a-f0-9-]{36}$/i;
const BRAIN_CACHE_MAX = 128;
const BRAIN_TAIL_CHUNK_BYTES = 64 * 1024;
const BRAIN_FOLDERS = ['antigravity', 'antigravity-cli'] as const;

type BrainFile = { path: string; signature: string; mtimeIso: string; folder: (typeof BRAIN_FOLDERS)[number] };
type BrainTailMessage = { message: NativeChatMessage; start: number };
type BrainRecentEntry = {
  signature: string;
  messages: BrainTailMessage[];
  exhausted: boolean;
};
type BrainScan = {
  messages: BrainTailMessage[];
  exhausted: boolean;
  earliestLineStart?: number;
};

const brainSummaryCache = new BoundedLru<string, { signature: string; title?: string; hasMessage: boolean }>(BRAIN_CACHE_MAX);
// Recent-page snapshots survive beyond the server's short TTL as long as the
// transcript's (mtimeMs, size) signature is unchanged.
const brainRecentCache = new BoundedLru<string, BrainRecentEntry>(BRAIN_CACHE_MAX);

function brainFilePath(folder: string, id: string, home: string): string {
  return join(home, '.gemini', folder, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
}

function cleanBrainUserText(raw: string): string {
  const closed = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(raw)?.[1];
  let text = (closed ?? raw.replace(/^\s*<USER_REQUEST>\s*/, '')).trim();
  const handoffMarker = '[当前用户新消息]';
  const markerIdx = text.lastIndexOf(handoffMarker);
  if (markerIdx >= 0 && text.startsWith('[接续历史会话 ')) {
    text = text.slice(markerIdx + handoffMarker.length).trim();
  } else if (text.startsWith('[接续历史会话 ')) {
    // transcript.jsonl 可能会截断超长 USER_INPUT，导致末尾 [当前用户新消息] 和 </USER_REQUEST> 被裁掉；
    // 此时提取原会话标题，避免把 "[接续历史会话 ..." 前缀当成新会话标题展示。
    const headerMatch = /^\[接续历史会话\s+([^\r\n]+?)(?:，以下是最近对话上下文\]|\])/.exec(text);
    if (headerMatch?.[1]?.trim()) {
      text = headerMatch[1].trim();
    }
  }
  text = text.replace(/\n*<project-memory>[\s\S]*?<\/project-memory>\s*/g, '').trim();
  return text;
}

function unquoteArg(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed.trim();
    } catch { /* keep trimmed */ }
  }
  return trimmed;
}

function extractBrainTraceSteps(row: Record<string, unknown>): NativeChatTraceStep[] {
  if (row['type'] !== 'PLANNER_RESPONSE' || row['source'] !== 'MODEL') return [];
  const steps: NativeChatTraceStep[] = [];
  if (typeof row['thinking'] === 'string' && row['thinking'].trim()) {
    steps.push({
      kind: 'thinking',
      label: '思考过程',
      detail: row['thinking'].trim().slice(0, 1200),
      status: 'done',
    });
  }
  const toolCalls = Array.isArray(row['tool_calls']) ? row['tool_calls'] : [];
  for (const tc of toolCalls) {
    if (!tc || typeof tc !== 'object') continue;
    const item = tc as { name?: unknown; args?: Record<string, unknown> };
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name || name === 'update_focus' || name === 'update_steps') continue;
    const args = item.args && typeof item.args === 'object' ? item.args : {};
    const pathVal = unquoteArg(args['Path'] ?? args['path']);
    const fileLabel = pathVal ? basename(pathVal.replace(/\\/g, '/')) : '';
    let label = `调用 ${name}`;
    let detail: string | undefined;
    if (name === 'read_file') {
      label = fileLabel ? `读取 ${fileLabel}` : '读取文件';
      const s = unquoteArg(args['StartLine']);
      const e = unquoteArg(args['EndLine']);
      detail = pathVal ? `${pathVal}${s ? ` (L${s}${e ? `-L${e}` : ''})` : ''}` : undefined;
    } else if (name === 'edit_file') {
      label = fileLabel ? `修改 ${fileLabel}` : '修改文件';
      detail = pathVal || undefined;
    } else if (name === 'write_file') {
      label = fileLabel ? `写入 ${fileLabel}` : '写入文件';
      detail = pathVal || undefined;
    } else if (name === 'run_command') {
      const summaryText = unquoteArg(args['toolSummary']);
      const cmdText = unquoteArg(args['CommandLine']);
      label = summaryText ? `执行命令 · ${summaryText}` : cmdText ? `执行命令 · ${cmdText.slice(0, 48)}` : '执行命令';
      detail = cmdText ? cmdText.slice(0, 320) : undefined;
    } else if (name === 'search_web') {
      const q = unquoteArg(args['query']);
      label = q ? `搜索网页 · ${q.slice(0, 48)}` : '搜索网页';
    } else if (name === 'call_mcp_tool') {
      const toolName = unquoteArg(args['ToolName']);
      label = toolName ? `调用 MCP · ${toolName}` : '调用 MCP 工具';
    }
    steps.push({
      kind: 'tool',
      label,
      ...(detail ? { detail } : {}),
      toolName: name,
      status: 'done',
    });
  }
  return steps;
}

function brainRowMessage(id: string, row: Record<string, unknown>, start: number, mtimeIso: string):
  { message: NativeChatMessage; title?: string } | null {
  if (row['type'] === 'USER_INPUT' && row['source'] === 'USER_EXPLICIT' && typeof row['content'] === 'string') {
    const text = cleanBrainUserText(row['content']);
    const media = Array.isArray(row['media']) ? row['media'] : [];
    const imagePaths = media
      .filter((item): item is { mime_type?: unknown; uri?: unknown } => Boolean(item && typeof item === 'object'))
      .filter(
        (item) =>
          typeof item.uri === 'string' &&
          item.uri.trim().length > 0 &&
          (typeof item.mime_type !== 'string' || item.mime_type.startsWith('image/')),
      )
      .map((item) => (item.uri as string).trim());
    if (!text && !imagePaths.length) return null;
    return {
      message: {
        id: `${id}:${start}`,
        role: 'user',
        content: text,
        status: 'done',
        createdAt: typeof row['created_at'] === 'string' ? row['created_at'] : mtimeIso,
        ...(imagePaths.length ? { imagePaths } : {}),
      },
      title: (text || '图片消息').split(/\r?\n/, 1)[0]!.slice(0, 80),
    };
  }
  if (row['type'] === 'PLANNER_RESPONSE' && row['status'] === 'DONE' && row['source'] === 'MODEL' && typeof row['content'] === 'string') {
    const text = row['content'].trim();
    const media = Array.isArray(row['media']) ? row['media'] : [];
    const outputPaths = media.flatMap(item => item && typeof item === 'object' && typeof item.uri === 'string' ? [item.uri] : []);
    if (!text && !outputPaths.length) return null;
    const ownTrace = extractBrainTraceSteps(row);
    return {
      message: {
        id: `${id}:${start}`,
        role: 'assistant',
        content: text,
        status: 'done',
        createdAt: typeof row['created_at'] === 'string' ? row['created_at'] : mtimeIso,
        ...(ownTrace.length ? { trace: ownTrace } : {}),
        ...(outputPaths.length ? { outputPaths } : {}),
      },
    };
  }
  return null;
}

async function readNativeBrainSummary(id: string, file: string, defaultCwd: string): Promise<NativeChatSummary | undefined> {
  const info = await stat(file).catch(() => undefined);
  if (!info?.isFile()) return undefined;
  const signature = fileSignature(info);
  const cached = brainSummaryCache.get(file);
  if (cached?.signature === signature) {
    return cached.hasMessage
      ? { id, title: cached.title || 'Antigravity 会话', cwd: defaultCwd, updatedAt: info.mtime.toISOString() }
      : undefined;
  }
  const mtimeIso = info.mtime.toISOString();
  let title: string | undefined;
  let hasMessage = false;
  try {
    for await (const line of iterateJsonlForwards(file, { chunkBytes: BRAIN_TAIL_CHUNK_BYTES })) {
      if (!line.text.trim()) continue;
      let row: Record<string, unknown>;
      try { row = JSON.parse(line.text) as Record<string, unknown>; } catch { continue; }
      const parsed = brainRowMessage(id, row, line.start, mtimeIso);
      if (!parsed) continue;
      hasMessage = true;
      if (parsed.title !== undefined) {
        title = parsed.title;
        break;
      }
    }
  } catch { return undefined; }
  const summary = hasMessage
    ? { id, title: title || 'Antigravity 会话', cwd: defaultCwd, updatedAt: mtimeIso }
    : undefined;
  brainSummaryCache.set(file, { signature, ...(title ? { title } : {}), hasMessage });
  return summary;
}

async function resolveBrainFile(id: string, defaultCwd: string, home: string):
  Promise<{ file: BrainFile; summary: NativeChatSummary } | undefined> {
  for (const folder of BRAIN_FOLDERS) {
    const path = brainFilePath(folder, id, home);
    const info = await stat(path).catch(() => undefined);
    if (!info?.isFile()) continue;
    const summary = await readNativeBrainSummary(id, path, defaultCwd);
    if (summary) {
      return { file: { path, signature: fileSignature(info), mtimeIso: info.mtime.toISOString(), folder }, summary };
    }
  }
  return undefined;
}

async function scanBrainTail(
  file: string,
  id: string,
  limit: number,
  endOffset: number | undefined,
  mtimeIso: string,
  includeLiveTail = false,
): Promise<BrainScan> {
  const messages: BrainTailMessage[] = [];
  const want = Math.max(1, Math.floor(limit));
  let earliestLineStart: number | undefined;
  let reachedStart = false;
  const liveTailStepsReverse: NativeChatTraceStep[] = [];
  let liveTailStart: number | undefined;
  let seenAnyVisible = false;

  for await (const line of iterateJsonlBackwards(file, { endOffset, chunkBytes: BRAIN_TAIL_CHUNK_BYTES })) {
    earliestLineStart = line.start;
    if (line.start === 0) reachedStart = true;
    if (!line.text.trim()) continue;
    let row: Record<string, unknown>;
    try { row = JSON.parse(line.text) as Record<string, unknown>; } catch { continue; }
    const parsed = brainRowMessage(id, row, line.start, mtimeIso);
    if (parsed) {
      if (!seenAnyVisible && includeLiveTail && liveTailStepsReverse.length > 0) {
        const liveTrace = liveTailStepsReverse.slice().reverse().slice(-24);
        messages.push({
          message: {
            id: `${id}:live`,
            role: 'assistant',
            content: '',
            status: 'streaming',
            createdAt: mtimeIso,
            trace: liveTrace,
          },
          start: liveTailStart ?? line.start,
        });
      }
      seenAnyVisible = true;
      messages.push({ message: parsed.message, start: line.start });
      if (messages.length >= want) break;
      continue;
    }
    const stepTrace = extractBrainTraceSteps(row);
    if (!stepTrace.length) continue;
    if (!seenAnyVisible && includeLiveTail) {
      liveTailStart = line.start;
      for (let i = stepTrace.length - 1; i >= 0; i--) {
        liveTailStepsReverse.push(stepTrace[i]!);
      }
    } else if (seenAnyVisible) {
      const latest = messages[messages.length - 1];
      if (latest && latest.message.role === 'assistant') {
        const existing = latest.message.trace ?? [];
        if (existing.length < 30) {
          latest.message.trace = [...stepTrace, ...existing].slice(-30);
        }
      }
    }
  }
  if (!seenAnyVisible && includeLiveTail && liveTailStepsReverse.length > 0) {
    messages.push({
      message: {
        id: `${id}:live`,
        role: 'assistant',
        content: '',
        status: 'streaming',
        createdAt: mtimeIso,
        trace: liveTailStepsReverse.slice().reverse().slice(-24),
      },
      start: liveTailStart ?? 0,
    });
  }
  return {
    messages, exhausted: reachedStart || messages.length < want,
    ...(earliestLineStart !== undefined ? { earliestLineStart } : {}),
  };
}

async function ensureBrainTail(
  file: string,
  id: string,
  entry: BrainRecentEntry,
  want: number,
  mtimeIso: string,
  includeLiveTail = false,
): Promise<void> {
  while (entry.messages.length < want && !entry.exhausted) {
    const need = want - entry.messages.length;
    const isFirstChunk = entry.messages.length === 0;
    const endOffset = entry.messages.length ? entry.messages[0]!.start : (await stat(file)).size;
    const scan = await scanBrainTail(file, id, need, endOffset, mtimeIso, isFirstChunk && includeLiveTail);
    const older = scan.messages.slice().reverse();
    if (older.length) entry.messages = [...older, ...entry.messages];
    if (scan.exhausted || older.length === 0) entry.exhausted = true;
  }
}

const BRAIN_ACTIVE_WINDOW_MS = 3 * 60_000;

const brainActivityCache = new BoundedLru<string, { signature: string; running: boolean }>(BRAIN_CACHE_MAX);

async function isBrainTranscriptActivelyRunning({ path: file, signature, mtimeIso }: BrainFile): Promise<boolean> {
  const mtimeMs = Date.parse(mtimeIso);
  if (!Number.isFinite(mtimeMs) || Date.now() - mtimeMs > BRAIN_ACTIVE_WINDOW_MS) return false;
  const cached = brainActivityCache.get(file);
  if (cached?.signature === signature) return cached.running;
  try {
    for await (const line of iterateJsonlBackwards(file, { chunkBytes: 16 * 1024 })) {
      if (!line.text.trim()) continue;
      let row: Record<string, unknown>;
      try { row = JSON.parse(line.text) as Record<string, unknown>; } catch { return false; }
      const type = row['type'];
      // A completed tool step can still be followed by more work. Only the final
      // planner reply closes this turn. The time window above still expires on cache hits.
      const hasToolCalls = Array.isArray(row['tool_calls']) && row['tool_calls'].length > 0;
      const running = type !== 'PLANNER_RESPONSE' || row['status'] !== 'DONE' || hasToolCalls;
      brainActivityCache.set(file, { signature, running });
      return running;
    }
  } catch {
    return false;
  }
  return false;
}

async function readNativeBrainTranscript(id: string, defaultCwd: string, home = homedir()):
  Promise<{ summary: NativeChatSummary; messages: NativeChatMessage[]; file: BrainFile } | undefined> {
  if (!UUID_RE.test(id)) return undefined;
  const resolved = await resolveBrainFile(id, defaultCwd, home);
  if (!resolved) return undefined;
  const messages: NativeChatMessage[] = [];
  try {
    for await (const line of iterateJsonlForwards(resolved.file.path, { chunkBytes: BRAIN_TAIL_CHUNK_BYTES })) {
      if (!line.text.trim()) continue;
      let row: Record<string, unknown>;
      try { row = JSON.parse(line.text) as Record<string, unknown>; } catch { continue; }
      const parsed = brainRowMessage(id, row, line.start, resolved.file.mtimeIso);
      if (parsed) messages.push(parsed.message);
    }
  } catch { return undefined; }
  if (!messages.length) return undefined;
  return { summary: resolved.summary, messages, file: resolved.file };
}

export async function listNativeBrainSummaries(defaultCwd: string, home = homedir()): Promise<NativeChatSummary[]> {
  const ids: string[] = [];
  const seenIds = new Set<string>();
  for (const folder of BRAIN_FOLDERS) {
    let entries: string[] = [];
    try { entries = await readdir(join(home, '.gemini', folder, 'brain')); } catch { continue; }
    for (const id of entries) {
      if (!UUID_RE.test(id) || seenIds.has(id)) continue;
      seenIds.add(id);
      ids.push(id);
    }
  }
  const seen = new Map<string, NativeChatSummary>();
  for (const id of ids) {
    const resolved = await resolveBrainFile(id, defaultCwd, home);
    if (resolved) seen.set(id, resolved.summary);
  }
  return [...seen.values()];
}

export class AntigravityChat {
  readonly mode = 'managed';
  readonly settingsScope = 'agent';
  readonly supportsNativeMemory = true;
  readonly detail: string;
  readonly canCreate: boolean;
  private readonly db: DbHandle;
  private readonly agentId: string;
  private readonly cwd: string;
  private readonly acceptCwd: (path: string) => boolean;
  private readonly options: AntigravityAdapterOptions;
  private readonly home: string;

  constructor(
    db: DbHandle, agentId: string, cwd: string, acceptCwd: (path: string) => boolean,
    options: AntigravityAdapterOptions, canCreate: boolean, home = homedir(),
  ) {
    this.db = db;
    this.agentId = agentId;
    this.cwd = cwd;
    this.acceptCwd = acceptCwd;
    this.options = options;
    this.canCreate = canCreate;
    this.home = home;
    this.detail = canCreate
      ? '读取本机 Antigravity 已有历史会话，并可通过本机 CLI 创建和继续会话（新会话保存在 Daxe，不同步写入 Antigravity 桌面端加密侧栏）。'
      : '检查本机 Antigravity CLI 的安装和登录状态。';
  }

  async list(all = false): Promise<NativeChatSummary[]> {
    const rows = this.db.sqlite.prepare(`SELECT id,title,cwd,updated_at AS updatedAt FROM native_agent_chat
      WHERE agent_id=? ORDER BY updated_at DESC,id DESC`).all(this.agentId) as NativeChatSummary[];
    const merged = new Map<string, NativeChatSummary>();
    for (const row of rows) merged.set(row.id, row);
    for (const nativeRow of await listNativeBrainSummaries(this.cwd, this.home)) {
      if (!merged.has(nativeRow.id)) merged.set(nativeRow.id, nativeRow);
    }
    const allowed = [...merged.values()]
      .filter(row => this.acceptCwd(row.cwd))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
    return (all ? allowed : allowed.slice(0, 100)).map(row => ({ ...row, busy: pending.has(this.key(row.id)) }));
  }

  private key(id: string) {
    return this.db.path + ':' + id;
  }

  async read(id: string, cursor?: string, latestLimit?: number): Promise<NativeChatSnapshot> {
    const row = this.db.sqlite.prepare(`SELECT id,title,cwd,updated_at AS updatedAt,messages
      FROM native_agent_chat WHERE id=? AND agent_id=?`).get(id, this.agentId) as SavedChat | undefined;
    if (row) {
      if (!this.acceptCwd(row.cwd)) throw appError('NOT_FOUND', '该 Antigravity 会话不在此智能体的授权范围内');
      const { messages, ...session } = row;
      return { session, messages: JSON.parse(messages) as NativeChatMessage[], busy: pending.has(this.key(id)) };
    }
    if (!UUID_RE.test(id)) throw appError('NOT_FOUND', '该 Antigravity 会话不在此智能体的授权范围内');
    let busy = pending.has(this.key(id));
    if (typeof latestLimit !== 'number' && !cursor) {
      const nativeChat = await readNativeBrainTranscript(id, this.cwd, this.home);
      if (!nativeChat || !this.acceptCwd(nativeChat.summary.cwd)) {
        throw appError('NOT_FOUND', '该 Antigravity 会话不在此智能体的授权范围内');
      }
      if (!busy && nativeChat.file.folder === 'antigravity') {
        busy = await isBrainTranscriptActivelyRunning(nativeChat.file);
      }
      return { session: nativeChat.summary, messages: nativeChat.messages, busy };
    }
    const resolved = await resolveBrainFile(id, this.cwd, this.home);
    if (!resolved || !this.acceptCwd(resolved.summary.cwd)) {
      throw appError('NOT_FOUND', '该 Antigravity 会话不在此智能体的授权范围内');
    }
    const limit = Math.max(1, Math.min(200, Math.floor(latestLimit ?? 40) || 40));
    if (cursor) {
      const parsed = /^o:(\d+)$/.exec(cursor);
      if (!parsed || !Number.isSafeInteger(Number(parsed[1])) || Number(parsed[1]) <= 0) {
        throw appError('VALIDATION_ERROR', '无效的历史记录分页游标');
      }
      const scan = await scanBrainTail(resolved.file.path, id, limit + 1, Number(parsed[1]), resolved.file.mtimeIso);
      const page = scan.messages.slice(0, limit).reverse();
      return {
        session: resolved.summary,
        messages: page.map((item) => item.message),
        busy,
        ...(scan.messages.length > limit && page.length ? { historyCursor: `o:${page[0]!.start}` } : {}),
      };
    }
    if (!busy && resolved.file.folder === 'antigravity') {
      busy = await isBrainTranscriptActivelyRunning(resolved.file);
    }
    let entry = brainRecentCache.get(resolved.file.path);
    const cacheSig = `${resolved.file.signature}:${busy ? '1' : '0'}`;
    if (entry?.signature !== cacheSig) {
      entry = { signature: cacheSig, messages: [], exhausted: false };
      brainRecentCache.set(resolved.file.path, entry);
    }
    await ensureBrainTail(resolved.file.path, id, entry, limit + 1, resolved.file.mtimeIso, busy);
    const total = entry.messages.length;
    const page = entry.messages.slice(Math.max(0, total - limit));
    return {
      session: resolved.summary,
      messages: page.map((item) => item.message),
      busy,
      ...(total > limit && page.length ? { historyCursor: `o:${page[0]!.start}` } : {}),
    };
  }

  settings() {
    if (!this.canCreate) throw appError('CONFLICT', '本机 Antigravity CLI 不可用');
    return new AntigravityAdapter(this.options).models();
  }

  async send(input: NativeChatTurn): Promise<void> {
    if (!this.canCreate) throw appError('CONFLICT', '本机 Antigravity CLI 不可用');
    if (input.effort || (input.model && !/^[a-z\d][a-z\d._:/-]*$/i.test(input.model))) {
      throw appError('VALIDATION_ERROR', '请选择 Antigravity 模型，推理档位包含在模型名称中');
    }
    const previous = input.sessionId ? await this.read(input.sessionId) : undefined;
    const cwd = previous?.session.cwd ?? this.cwd;
    if (!this.acceptCwd(cwd)) throw appError('FORBIDDEN', '会话目录不在智能体的授权范围内');
    let key = input.sessionId && this.key(input.sessionId);
    if (key && pending.has(key)) throw appError('CONFLICT', '此会话已有一条消息正在执行');
    if (key) pending.add(key);
    const permission = input.permission ?? (this.options.mode || this.options.sandbox ? undefined : 'danger-full-access');
    const processKey = JSON.stringify([this.db.path, this.agentId, cwd]);
    const started = Date.now();
    let running = false;
    let finished = false;
    let announced: string | undefined;
    const onProcess = (child: ChildProcess) => {
      if (!child.pid) return;
      const pid = child.pid;
      const live = processes.get(processKey) ?? new Set<number>();
      live.add(pid);
      processes.set(processKey, live);
      closed.delete(processKey);
      running = true;
      child.once('close', () => {
        running = false;
        live.delete(pid);
        if (!live.size) {
          processes.delete(processKey);
          closed.set(processKey, started);
          if (closed.size > 512) closed.delete(closed.keys().next().value!);
        }
        if (finished && key) pending.delete(key);
      });
    };
    const releaseAndSwitchPending = (nextId: string) => {
      const nextKey = this.key(nextId);
      if (key && key !== nextKey) pending.delete(key);
      key = nextKey;
      pending.add(key);
    };
    const onConversationId = (id: string) => {
      if ((!continuedInNewSession && previous) || announced || !id || id.length > 160 || pending.has(this.key(id))) return;
      const title = (continuedInNewSession ? previous?.session.title : undefined)
        ?? input.prompt.trim().split(/\r?\n/, 1)[0]!.slice(0, 160);
      const initialMessages: NativeChatMessage[] = [
        ...(continuedInNewSession ? (previous?.messages ?? []) : []),
        { id: randomUUID(), role: 'user', content: input.prompt, status: 'done', createdAt },
      ];
      const saved = this.db.sqlite.prepare('INSERT OR IGNORE INTO native_agent_chat(id,agent_id,title,cwd,updated_at,messages) VALUES (?,?,?,?,?,?)')
        .run(id, this.agentId, title, cwd, createdAt, JSON.stringify(initialMessages));
      if (!saved.changes) return;
      releaseAndSwitchPending(id);
      input.onSession({ id, title, cwd, updatedAt: createdAt });
      announced = id;
      sessionEmitted = true;
    };
    const options = {
      ...this.options, onProcess, onConversationId, cwd, conversationId: previous?.session.id, model: input.model ?? this.options.model,
      ...(permission === 'read-only' ? { mode: 'plan', skipPermissions: false } :
        permission === 'workspace-write' ? { mode: 'accept-edits', sandbox: true, skipPermissions: false } :
          permission === 'danger-full-access' ? { mode: 'default', sandbox: false, skipPermissions: true } : {}),
    } satisfies AntigravityAdapterOptions;
    const signal = input.timeoutMs && input.timeoutMs > 0
      ? AbortSignal.any([input.signal, AbortSignal.timeout(input.timeoutMs)])
      : input.signal;
    const createdAt = new Date().toISOString();
    let response = '';
    const steeredMessages: NativeChatMessage[] = [];
    let trace: NativeChatTraceStep[] = [];
    let sessionEmitted = false;
    let acceptedEmitted = false;
    let continuedInNewSession = false;
    const emitSession = (sessionId: string) => {
      if (sessionEmitted || announced === sessionId || !sessionId || sessionId.length > 160 || (!continuedInNewSession && previous && sessionId !== previous.session.id)) return;
      sessionEmitted = true;
      const title = previous?.session.title ?? input.prompt.trim().split(/\r?\n/, 1)[0]!.slice(0, 160);
      if (continuedInNewSession && previous && sessionId !== previous.session.id) {
        releaseAndSwitchPending(sessionId);
        this.db.sqlite.prepare('INSERT OR IGNORE INTO native_agent_chat(id,agent_id,title,cwd,updated_at,messages) VALUES (?,?,?,?,?,?)')
          .run(sessionId, this.agentId, title, cwd, createdAt, JSON.stringify([
            ...previous.messages,
            { id: randomUUID(), role: 'user', content: input.prompt, status: 'done', createdAt },
          ]));
        announced = sessionId;
      }
      input.onSession({
        id: sessionId,
        cwd,
        title,
        updatedAt: new Date().toISOString(),
      });
    };
    const emitAccepted = () => {
      if (acceptedEmitted) return;
      acceptedEmitted = true;
      input.onAccepted?.();
    };
    const onDelta = (text: string) => {
      emitAccepted();
      response += text;
      input.onDelta(text);
    };
    const onTrace = (step: NativeChatTraceStep, opts?: { append?: boolean }) => {
      emitAccepted();
      trace = mergeTraceStep(trace, step, opts);
      input.onTrace?.(step, opts);
    };
    try {
      const acpTurn: NativeChatTurn = {
        ...input,
        permission: permission ?? (options.skipPermissions ? 'danger-full-access' : undefined),
        signal,
        onSession: (s) => emitSession(s.id),
        onAccepted: () => emitAccepted(),
        onDelta,
        onTrace,
        onSteerReady: input.onSteerReady ? (turnId, steer) => input.onSteerReady!(turnId, async (text, media, onSubmitted) => {
          // Preserve send order even when agy completes several prompts in reverse order.
          const message = { id: randomUUID(), role: 'user' as const, content: text,
            status: 'done' as const, createdAt: new Date().toISOString() };
          steeredMessages.push(message);
          let accepted = false;
          try {
            accepted = await steer(text, media, onSubmitted);
            return accepted;
          } finally {
            if (!accepted) steeredMessages.splice(steeredMessages.indexOf(message), 1);
          }
        }) : undefined,
      };
      const runWithOptions = (turnOptions: typeof options, turnPrompt: string) =>
        input.onSteerReady || input.memory?.teamMemory || input.images?.length
          ? antigravityAcpTurn(turnOptions, { ...acpTurn, sessionId: turnOptions.conversationId, prompt: turnPrompt })
          : this.sendHeadless(turnOptions, turnPrompt, signal, {
              onDelta,
              onTrace,
              onAccepted: emitAccepted,
              onProgress: input.onProgress,
              onSessionId: emitSession,
            });
      let id: string | undefined;
      try {
        id = await runWithOptions(options, input.prompt);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // Antigravity 桌面端会话归属 app data dir "antigravity"，CLI 无法直接 resume 时自动携带最近上下文新建续接会话。
        if (!signal.aborted && previous?.session.id && /belongs to another app|cannot be loaded or resumed here|Session not found/i.test(msg)) {
          continuedInNewSession = true;
          response = '';
          const recentHistory = previous.messages
            .slice(-8)
            .map((m) => `${m.role === 'user' ? '用户' : '助手'}: ${m.content.slice(0, 1200)}`)
            .join('\n\n');
          const handoffPrompt = recentHistory
            ? `[接续历史会话 ${previous.session.title || previous.session.id}，以下是最近对话上下文]\n${recentHistory}\n\n[当前用户新消息]\n${input.prompt}`
            : input.prompt;
          id = await runWithOptions({ ...options, conversationId: undefined }, handoffPrompt);
        } else {
          throw err;
        }
      }
      signal.throwIfAborted();
      if (!id || id.length > 160 || (!continuedInNewSession && previous && id !== previous.session.id) || (!continuedInNewSession && announced && id !== announced)) {
        throw new Error('Antigravity 没有返回可续接的会话回执');
      }
      const updatedAt = new Date().toISOString();
      const session = { id, cwd, title: previous?.session.title ?? input.prompt.trim().split(/\r?\n/, 1)[0]!.slice(0, 160), updatedAt };
      const finalizedTrace = trace.map((step) => step.status === 'running' ? { ...step, status: 'done' as const } : step);
      const messages: NativeChatMessage[] = [...(previous?.messages ?? []),
        { id: randomUUID(), role: 'user', content: input.prompt, status: 'done', createdAt },
        ...steeredMessages,
        ...(response || finalizedTrace.length ? [{ id: randomUUID(), role: 'assistant' as const, content: response, status: 'done' as const, createdAt: updatedAt,
          ...(finalizedTrace.length ? { trace: finalizedTrace } : {}) }] : []),
      ];
      if (previous && this.db.sqlite.prepare('SELECT 1 FROM native_agent_chat WHERE id=? AND agent_id=?').get(id, this.agentId)) {
        this.db.sqlite.prepare('UPDATE native_agent_chat SET messages=?,updated_at=? WHERE id=? AND agent_id=?')
          .run(JSON.stringify(messages), updatedAt, id, this.agentId);
      } else {
        this.db.sqlite.prepare('INSERT INTO native_chat_preferences(agent_id,session_id,updated_at) VALUES(?,?,?) ON CONFLICT DO NOTHING')
          .run(this.agentId, id, updatedAt);
        this.db.sqlite.prepare('INSERT OR REPLACE INTO native_agent_chat(id,agent_id,title,cwd,updated_at,messages) VALUES (?,?,?,?,?,?)')
          .run(id, this.agentId, session.title, cwd, updatedAt, JSON.stringify(messages));
      }
      emitSession(id);
      emitAccepted();
      input.onFinalText?.(response);
    } finally {
      finished = true;
      if (key && !running) pending.delete(key);
    }
  }

  private async sendHeadless(
    options: AntigravityAdapterOptions,
    prompt: string,
    signal: AbortSignal,
    callbacks: {
      onDelta: (text: string) => void;
      onTrace?: NativeChatTurn['onTrace'];
      onAccepted?: NativeChatTurn['onAccepted'];
      onProgress?: NativeChatTurn['onProgress'];
      onSessionId?: (id: string) => void;
    },
  ) {
    const runId = randomUUID();
    const adapter = new AntigravityAdapter(options);
    const toolMeta = new Map<string, { name: string; args?: unknown }>();
    let accepted = false;
    const markAccepted = () => {
      if (accepted) return;
      accepted = true;
      callbacks.onAccepted?.();
    };
    let error = '';
    let streamedText = false;
    const turn: AgentRunInput = { runId, prompt, signal, heartbeat: () => {}, emit: event => {
      const convId = adapter.conversationId(runId);
      if (convId) callbacks.onSessionId?.(convId);
      if (event.type === 'status') {
        markAccepted();
        callbacks.onProgress?.({ kind: 'status', ...(event.payload.detail ? { detail: event.payload.detail } : {}) });
      }
      if (event.type === 'tool_call') {
        markAccepted();
        toolMeta.set(event.payload.callId, { name: event.payload.name, args: event.payload.arguments });
        callbacks.onProgress?.({ kind: 'tool', detail: `${event.payload.name} (running)` });
        callbacks.onTrace?.(formatToolTraceStep({
          id: event.payload.callId,
          toolName: event.payload.name,
          args: event.payload.arguments,
          status: 'running',
        }));
      }
      if (event.type === 'tool_result') {
        const meta = toolMeta.get(event.payload.callId);
        const name = meta?.name ?? 'tool';
        callbacks.onProgress?.({ kind: 'tool', detail: `${name} (${event.payload.ok ? 'done' : 'error'})` });
        callbacks.onTrace?.(formatToolTraceStep({
          id: event.payload.callId,
          toolName: name,
          args: meta?.args,
          status: event.payload.ok ? 'done' : 'error',
        }));
      }
      if (event.type === 'text') {
        markAccepted();
        streamedText ||= Boolean(event.payload.text);
        callbacks.onProgress?.({ kind: 'text' });
        callbacks.onDelta(event.payload.text);
      }
      if (event.type === 'done' && !streamedText && event.payload.status === 'succeeded' &&
          'text' in event.payload && typeof event.payload.text === 'string' && event.payload.text) {
        markAccepted();
        streamedText = true;
        callbacks.onDelta(event.payload.text);
      }
      if (event.type === 'error') error = event.payload.message;
    } };
    const result = options.conversationId ? await adapter.resume(runId, 0, turn) : await adapter.start(turn);
    signal.throwIfAborted();
    if (result.status !== 'succeeded') throw new Error(error || 'Antigravity 没有返回可续接的会话回执');
    return adapter.conversationId(runId);
  }
}
