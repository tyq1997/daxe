import { randomUUID } from 'node:crypto';
import {
  grokAcpModels,
  grokAcpTurn,
  mergeTraceStep,
  type GrokAcpProcessOptions,
  type NativeChatMessage,
  type NativeChatSettings,
  type NativeChatSnapshot,
  type NativeChatSummary,
  type NativeChatTraceStep,
  type NativeChatTurn,
} from '@daex/adapters';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import { parseJson } from '../agents/view.ts';

export interface GrokChatOptions extends Omit<GrokAcpProcessOptions, 'cwd'> {
  model?: string;
}

/** 正在执行的 Grok 原生会话；同一会话不允许并发发送。 */
const pending = new Set<string>();

interface SavedChat extends NativeChatSummary {
  messages: string;
}

/**
 * Grok 的原生 ACP 会话桥：会话 ID 来自 Grok `session/new`，由 Daxe 保存标题与消息快照，
 * 续接时只走 `session/load`，不会用新建会话冒充原会话。
 */
export class GrokChat {
  readonly mode = 'native' as const;
  readonly settingsScope = 'agent' as const;
  readonly supportsNativeMemory = true;
  readonly canCreate: boolean;
  readonly detail: string;
  private readonly db: DbHandle;
  private readonly agentId: string;
  private readonly cwd: string;
  private readonly acceptCwd: (path: string) => boolean;
  private readonly options: GrokChatOptions;

  constructor(
    db: DbHandle,
    agentId: string,
    cwd: string,
    acceptCwd: (path: string) => boolean,
    options: GrokChatOptions,
    canCreate: boolean,
  ) {
    this.db = db;
    this.agentId = agentId;
    this.cwd = cwd;
    this.acceptCwd = acceptCwd;
    this.options = options;
    this.canCreate = canCreate;
    this.detail = canCreate
      ? '通过本机 Grok ACP 创建和续接原会话，回复与工具进展会流式写入 Daxe 会话记录。'
      : '本机 Grok CLI 未登录或不可用，请在终端运行 grok login 后重新检测。';
  }

  private key(id: string): string {
    return `${this.db.path}:${id}`;
  }

  async list(all = false): Promise<NativeChatSummary[]> {
    const rows = this.db.sqlite.prepare(`SELECT id,title,cwd,updated_at AS updatedAt FROM native_agent_chat
      WHERE agent_id=? ORDER BY updated_at DESC,id DESC`).all(this.agentId) as NativeChatSummary[];
    const visible = rows
      .filter((row) => this.acceptCwd(row.cwd))
      .map((row) => ({ ...row, busy: pending.has(this.key(row.id)) }));
    return all ? visible : visible.slice(0, 100);
  }

  async read(id: string): Promise<NativeChatSnapshot> {
    const row = this.db.sqlite.prepare(`SELECT id,title,cwd,updated_at AS updatedAt,messages
      FROM native_agent_chat WHERE id=? AND agent_id=?`).get(id, this.agentId) as SavedChat | undefined;
    if (!row) throw appError('NOT_FOUND', '当前 Grok 会话不存在或不属于此智能体');
    if (!this.acceptCwd(row.cwd)) throw appError('NOT_FOUND', '该 Grok 会话不在此智能体的授权范围内');
    const { messages, ...session } = row;
    const parsed = parseJson<unknown>(messages, []);
    return {
      session,
      messages: Array.isArray(parsed) ? parsed as NativeChatMessage[] : [],
      busy: pending.has(this.key(id)),
    };
  }

  private fallbackSettings(): NativeChatSettings {
    const row = this.db.sqlite.prepare(
      'SELECT available_models AS availableModels, model_ref AS modelRef FROM agents WHERE id=?',
    ).get(this.agentId) as { availableModels?: string | null; modelRef?: string | null } | undefined;
    const parsed = parseJson<unknown>(row?.availableModels ?? '[]', []);
    const ids = [...new Set((Array.isArray(parsed) ? parsed : [])
      .filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
      .map((item) => item.trim()))];
    const modelRef = row?.modelRef?.trim() || undefined;
    const preferred = modelRef && ids.includes(modelRef) ? modelRef : ids[0];
    return {
      models: ids.map((id) => ({ id, label: id, efforts: [] })),
      ...(preferred ? { defaultModel: preferred } : {}),
      ...(modelRef ? { currentModel: modelRef } : {}),
    };
  }

  async settings(): Promise<NativeChatSettings> {
    if (this.canCreate) {
      try {
        const live = await grokAcpModels({
          command: this.options.command,
          args: this.options.args,
          cwd: this.cwd,
          env: this.options.env,
          signal: AbortSignal.timeout(30_000),
        });
        if (live.models.length > 0) return live;
      } catch {
        // CLI 未登录或探测失败时仍展示平台默认候选；实时目录成功时始终优先。
      }
    }
    return this.fallbackSettings();
  }

  async send(input: NativeChatTurn): Promise<void> {
    if (!this.canCreate) throw appError('CONFLICT', '本机 Grok CLI 未登录或不可用，请先运行 grok login 并重新检测');
    if (input.effort && !/^[a-z\d][a-z\d._-]*$/i.test(input.effort)) {
      throw appError('VALIDATION_ERROR', '无效的 Grok 推理档位');
    }
    const previous = input.sessionId ? await this.read(input.sessionId) : undefined;
    const cwd = previous?.session.cwd ?? this.cwd;
    if (!this.acceptCwd(cwd)) throw appError('FORBIDDEN', '会话目录不在智能体的授权范围内');
    let key = input.sessionId ? this.key(input.sessionId) : undefined;
    if (key && pending.has(key)) throw appError('CONFLICT', '此会话已有一条消息正在执行');
    if (key) pending.add(key);

    const createdAt = new Date().toISOString();
    const title = previous?.session.title ??
      (input.prompt.trim().split(/\r?\n/, 1)[0]!.slice(0, 160) || 'Grok 会话');
    let sessionId = input.sessionId;
    let response = '';
    let trace: NativeChatTraceStep[] = [];
    let announced = false;
    let accepted = false;
    const emitAccepted = (): void => {
      if (accepted) return;
      accepted = true;
      input.onAccepted?.();
    };
    const emitSession = (session: NativeChatSummary): void => {
      if (!this.acceptCwd(session.cwd)) throw appError('FORBIDDEN', '会话目录不在智能体的授权范围内');
      sessionId = session.id;
      if (!key) {
        key = this.key(session.id);
        pending.add(key);
      }
      if (!previous && !announced) {
        announced = true;
        this.db.sqlite.prepare(
          'INSERT OR IGNORE INTO native_agent_chat(id,agent_id,title,cwd,updated_at,messages) VALUES (?,?,?,?,?,?)',
        ).run(session.id, this.agentId, title, cwd, createdAt, JSON.stringify([
          { id: randomUUID(), role: 'user', content: input.prompt, status: 'done', createdAt },
        ]));
      }
      input.onSession({ ...session, title, cwd });
    };

    try {
      const result = await grokAcpTurn({
        command: this.options.command,
        args: this.options.args,
        cwd,
        env: this.options.env,
        sessionId: input.sessionId,
        model: input.model ?? this.options.model,
        effort: input.effort,
        permission: input.permission ?? 'danger-full-access',
      }, {
        prompt: input.prompt,
        images: input.images,
        signal: input.signal,
        timeoutMs: input.timeoutMs,
        memory: input.memory,
        onSession: emitSession,
        onDelta: (text) => {
          response += text;
          input.onDelta(text);
        },
        onTrace: (step, opts) => {
          emitAccepted();
          trace = mergeTraceStep(trace, step, opts);
          input.onTrace?.(step, opts);
        },
        onProgress: input.onProgress,
        onAccepted: emitAccepted,
      });
      input.signal.throwIfAborted();
      if (sessionId && sessionId !== result.id) throw new Error('Grok 返回了不同的会话 ID');
      sessionId = result.id;
      const updatedAt = new Date().toISOString();
      const userMessage: NativeChatMessage = {
        id: randomUUID(), role: 'user', content: input.prompt, status: 'done', createdAt,
      };
      const finalizedTrace = trace.map((step) => step.status === 'running' ? { ...step, status: 'done' as const } : step);
      const assistantMessage = response || finalizedTrace.length
        ? [{
            id: randomUUID(), role: 'assistant' as const, content: response, status: 'done' as const, createdAt: updatedAt,
            ...(finalizedTrace.length ? { trace: finalizedTrace } : {}),
          }]
        : [];
      const messages = previous
        ? [...previous.messages, userMessage, ...assistantMessage]
        : [userMessage, ...assistantMessage];
      const existing = this.db.sqlite.prepare(
        'SELECT 1 FROM native_agent_chat WHERE id=? AND agent_id=?',
      ).get(sessionId, this.agentId);
      if (existing) {
        this.db.sqlite.prepare(
          'UPDATE native_agent_chat SET messages=?,updated_at=? WHERE id=? AND agent_id=?',
        ).run(JSON.stringify(messages), updatedAt, sessionId, this.agentId);
      } else {
        this.db.sqlite.prepare(
          'INSERT OR REPLACE INTO native_agent_chat(id,agent_id,title,cwd,updated_at,messages) VALUES (?,?,?,?,?,?)',
        ).run(sessionId, this.agentId, title, cwd, updatedAt, JSON.stringify(messages));
      }
      input.onSession({ id: sessionId, title, cwd, updatedAt });
      emitAccepted();
      input.onFinalText?.(response);
    } finally {
      if (key) pending.delete(key);
    }
  }
}
