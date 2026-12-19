import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  AntigravityAdapter, antigravityAcpTurn, type AgentRunInput, type AntigravityAdapterOptions, type NativeChatMessage, type NativeChatSnapshot,
  type NativeChatSummary, type NativeChatTurn,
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

type BrainFile = { path: string; signature: string; mtimeIso: string };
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

function brainRowMessage(id: string, row: Record<string, unknown>, start: number, mtimeIso: string):
  { message: NativeChatMessage; title?: string } | null {
  if (row['type'] === 'USER_INPUT' && row['source'] === 'USER_EXPLICIT' && typeof row['content'] === 'string') {
    const text = (/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(row['content'])?.[1] ?? row['content']).trim();
    if (!text) return null;
    return {
      message: { id: `${id}:${start}`, role: 'user', content: text, status: 'done', createdAt: mtimeIso },
      title: text.split(/\r?\n/, 1)[0]!.slice(0, 80),
    };
  }
  if (row['type'] === 'PLANNER_RESPONSE' && row['status'] === 'DONE' && row['source'] === 'MODEL' && typeof row['content'] === 'string') {
    const text = row['content'].trim();
    if (!text) return null;
    return { message: { id: `${id}:${start}`, role: 'assistant', content: text, status: 'done', createdAt: mtimeIso } };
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
      return { file: { path, signature: fileSignature(info), mtimeIso: info.mtime.toISOString() }, summary };
    }
  }
  return undefined;
}

async function scanBrainTail(file: string, id: string, limit: number, endOffset: number | undefined, mtimeIso: string): Promise<BrainScan> {
  const messages: BrainTailMessage[] = [];
  const want = Math.max(1, Math.floor(limit));
  let earliestLineStart: number | undefined;
  let reachedStart = false;
  for await (const line of iterateJsonlBackwards(file, { endOffset, chunkBytes: BRAIN_TAIL_CHUNK_BYTES })) {
    earliestLineStart = line.start;
    if (line.start === 0) reachedStart = true;
    if (!line.text.trim()) continue;
    let row: Record<string, unknown>;
    try { row = JSON.parse(line.text) as Record<string, unknown>; } catch { continue; }
    const parsed = brainRowMessage(id, row, line.start, mtimeIso);
    if (!parsed) continue;
    messages.push({ message: parsed.message, start: line.start });
    if (messages.length >= want) break;
  }
  return {
    messages, exhausted: reachedStart || messages.length < want,
    ...(earliestLineStart !== undefined ? { earliestLineStart } : {}),
  };
}

async function ensureBrainTail(file: string, id: string, entry: BrainRecentEntry, want: number, mtimeIso: string): Promise<void> {
  while (entry.messages.length < want && !entry.exhausted) {
    const need = want - entry.messages.length;
    const endOffset = entry.messages.length ? entry.messages[0]!.start : (await stat(file)).size;
    const scan = await scanBrainTail(file, id, need, endOffset, mtimeIso);
    const older = scan.messages.slice().reverse();
    if (older.length) entry.messages = [...older, ...entry.messages];
    if (scan.exhausted || older.length === 0) entry.exhausted = true;
  }
}

async function readNativeBrainTranscript(id: string, defaultCwd: string, home = homedir()):
  Promise<{ summary: NativeChatSummary; messages: NativeChatMessage[] } | undefined> {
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
  return { summary: resolved.summary, messages };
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
    const busy = pending.has(this.key(id));
    if (typeof latestLimit !== 'number' && !cursor) {
      const nativeChat = await readNativeBrainTranscript(id, this.cwd, this.home);
      if (!nativeChat || !this.acceptCwd(nativeChat.summary.cwd)) {
        throw appError('NOT_FOUND', '该 Antigravity 会话不在此智能体的授权范围内');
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
    let entry = brainRecentCache.get(resolved.file.path);
    if (entry?.signature !== resolved.file.signature) {
      entry = { signature: resolved.file.signature, messages: [], exhausted: false };
      brainRecentCache.set(resolved.file.path, entry);
    }
    await ensureBrainTail(resolved.file.path, id, entry, limit + 1, resolved.file.mtimeIso);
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
    const onConversationId = (id: string) => {
      if (previous || announced || !id || id.length > 160 || pending.has(this.key(id))) return;
      const title = input.prompt.trim().split(/\r?\n/, 1)[0]!.slice(0, 160);
      const saved = this.db.sqlite.prepare('INSERT OR IGNORE INTO native_agent_chat(id,agent_id,title,cwd,updated_at,messages) VALUES (?,?,?,?,?,?)')
        .run(id, this.agentId, title, cwd, createdAt, JSON.stringify([
          { id: randomUUID(), role: 'user', content: input.prompt, status: 'done', createdAt },
        ]));
      if (!saved.changes) return;
      key = this.key(id);
      pending.add(key);
      input.onSession({ id, title, cwd, updatedAt: createdAt });
      announced = id;
    };
    const options = {
      ...this.options, onProcess, onConversationId, cwd, conversationId: previous?.session.id, model: input.model ?? this.options.model,
      ...(permission === 'read-only' ? { mode: 'plan', skipPermissions: false } :
        permission === 'workspace-write' ? { mode: 'accept-edits', sandbox: true, skipPermissions: false } :
          permission === 'danger-full-access' ? { mode: 'default', sandbox: false, skipPermissions: true } : {}),
    } satisfies AntigravityAdapterOptions;
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(input.timeoutMs ?? 10 * 60_000)]);
    const createdAt = new Date().toISOString();
    let response = '';
    let sessionEmitted = false;
    let acceptedEmitted = false;
    const emitSession = (sessionId: string) => {
      if (sessionEmitted || announced === sessionId || !sessionId || sessionId.length > 160 || (previous && sessionId !== previous.session.id)) return;
      sessionEmitted = true;
      input.onSession({
        id: sessionId,
        cwd,
        title: previous?.session.title ?? input.prompt.trim().split(/\r?\n/, 1)[0]!.slice(0, 160),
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
    try {
      const acpTurn: NativeChatTurn = {
        ...input,
        permission: permission ?? (options.skipPermissions ? 'danger-full-access' : undefined),
        signal,
        onSession: (s) => emitSession(s.id),
        onAccepted: () => emitAccepted(),
        onDelta,
      };
      const id = input.memory?.teamMemory || input.images?.length
        ? await antigravityAcpTurn(options, acpTurn)
        : await this.sendHeadless(options, input.prompt, signal, {
            onDelta,
            onAccepted: emitAccepted,
            onProgress: input.onProgress,
            onSessionId: emitSession,
          });
      signal.throwIfAborted();
      if (!id || id.length > 160 || (previous && id !== previous.session.id) || (announced && id !== announced)) {
        throw new Error('Antigravity 没有返回可续接的会话回执');
      }
      const updatedAt = new Date().toISOString();
      const session = { id, cwd, title: previous?.session.title ?? input.prompt.trim().split(/\r?\n/, 1)[0]!.slice(0, 160), updatedAt };
      const messages: NativeChatMessage[] = [...(previous?.messages ?? []),
        { id: randomUUID(), role: 'user', content: input.prompt, status: 'done', createdAt },
        ...(response ? [{ id: randomUUID(), role: 'assistant' as const, content: response, status: 'done' as const, createdAt: updatedAt }] : []),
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
      onAccepted?: NativeChatTurn['onAccepted'];
      onProgress?: NativeChatTurn['onProgress'];
      onSessionId?: (id: string) => void;
    },
  ) {
    const runId = randomUUID();
    const adapter = new AntigravityAdapter(options);
    const toolNames = new Map<string, string>();
    let accepted = false;
    const markAccepted = () => {
      if (accepted) return;
      accepted = true;
      callbacks.onAccepted?.();
    };
    let error = '';
    const turn: AgentRunInput = { runId, prompt, signal, heartbeat: () => {}, emit: event => {
      const convId = adapter.conversationId(runId);
      if (convId) callbacks.onSessionId?.(convId);
      if (event.type === 'status') {
        markAccepted();
        callbacks.onProgress?.({ kind: 'status', ...(event.payload.detail ? { detail: event.payload.detail } : {}) });
      }
      if (event.type === 'tool_call') {
        markAccepted();
        toolNames.set(event.payload.callId, event.payload.name);
        callbacks.onProgress?.({ kind: 'tool', detail: `${event.payload.name} (running)` });
      }
      if (event.type === 'tool_result') {
        const name = toolNames.get(event.payload.callId) ?? 'tool';
        callbacks.onProgress?.({ kind: 'tool', detail: `${name} (${event.payload.ok ? 'done' : 'error'})` });
      }
      if (event.type === 'text') {
        markAccepted();
        callbacks.onProgress?.({ kind: 'text' });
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
