/**
 * TAN-11241：TRAE CLI（traecli acp serve）原生会话与动态模型目录。
 *
 * 会话由 TRAE CLI 原生持有，Daxe 用 ACP session/new / session/load 创建或续接，
 * 并把轮次消息落到 native_agent_chat 供统一会话列表回放；模型目录来自
 * session/new 的 models.availableModels / configOptions，写入 agents.available_models。
 */
import { randomUUID } from 'node:crypto';
import {
  mergeTraceStep,
  traeAcpSession,
  type NativeChatMessage,
  type NativeChatSettings,
  type NativeChatSnapshot,
  type NativeChatSummary,
  type NativeChatTraceStep,
  type NativeChatTurn,
} from '@daex/adapters';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';

type SavedChat = NativeChatSummary & { messages: string };
const pending = new Set<string>();

export interface TraeChatOptions {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

/** 把 ACP 发现的模型写入智能体模型目录（保留已配置的模型，新的在前）。 */
export function syncTraeModelCatalog(db: DbHandle, agentId: string, settings: NativeChatSettings): void {
  const ids = [...new Set(settings.models.map((model) => model.id.trim()).filter(Boolean))];
  if (!ids.length) return;
  const existing = db.sqlite
    .prepare('SELECT available_models AS availableModels, model_ref AS modelRef FROM agents WHERE id = ?')
    .get(agentId) as { availableModels?: string | null; modelRef?: string | null } | undefined;
  if (!existing) return;
  let current: string[] = [];
  try {
    const parsed: unknown = JSON.parse(existing.availableModels ?? '[]');
    if (Array.isArray(parsed)) {
      current = parsed.filter((value): value is string => typeof value === 'string' && Boolean(value.trim()));
    }
  } catch {
    // 损坏的旧目录按空处理，下一次发现会重建。
  }
  const merged = [...new Set([...ids, ...current])].slice(0, 120);
  const preferred = existing.modelRef?.trim() || settings.currentModel?.trim() || settings.defaultModel?.trim() || ids[0] || null;
  db.sqlite
    .prepare("UPDATE agents SET available_models = ?, model_ref = COALESCE(NULLIF(model_ref, ''), ?) WHERE id = ?")
    .run(JSON.stringify(merged), preferred, agentId);
}

export class TraeChat {
  readonly mode = 'native' as const;
  readonly settingsScope = 'agent' as const;
  readonly supportsNativeMemory = true;
  readonly detail: string;
  readonly canCreate: boolean;
  private readonly db: DbHandle;
  private readonly agentId: string;
  private readonly cwd: string;
  private readonly acceptCwd: (path: string) => boolean;
  private readonly options: TraeChatOptions;

  constructor(
    db: DbHandle,
    agentId: string,
    cwd: string,
    acceptCwd: (path: string) => boolean,
    options: TraeChatOptions,
    canCreate: boolean,
  ) {
    this.db = db;
    this.agentId = agentId;
    this.cwd = cwd;
    this.acceptCwd = acceptCwd;
    this.options = options;
    this.canCreate = canCreate;
    this.detail = canCreate
      ? '通过本机 TRAE CLI（traecli acp serve）收发消息；会话与原会话续接由 TRAE CLI 原生持有。'
      : '需要在智能体设置中安装并登录 TRAE CLI（traecli login）。';
  }

  private key(id: string): string {
    return `${this.db.path}:${this.agentId}:${id}`;
  }

  async list(all = false): Promise<NativeChatSummary[]> {
    const rows = this.db.sqlite.prepare(`SELECT id,title,cwd,updated_at AS updatedAt FROM native_agent_chat
      WHERE agent_id=? ORDER BY updated_at DESC,id DESC`).all(this.agentId) as NativeChatSummary[];
    const allowed = rows
      .filter((row) => this.acceptCwd(row.cwd))
      .map((row) => ({ ...row, busy: pending.has(this.key(row.id)) }));
    return all ? allowed : allowed.slice(0, 100);
  }

  async read(id: string): Promise<NativeChatSnapshot> {
    const row = this.db.sqlite
      .prepare(`SELECT id,title,cwd,updated_at AS updatedAt,messages FROM native_agent_chat
        WHERE id=? AND agent_id=?`)
      .get(id, this.agentId) as SavedChat | undefined;
    if (!row) throw appError('NOT_FOUND', '该 Trae 会话不存在或不属于当前智能体');
    if (!this.acceptCwd(row.cwd)) throw appError('NOT_FOUND', '该 Trae 会话不在此智能体的授权范围内');
    const { messages, ...session } = row;
    let parsed: NativeChatMessage[] = [];
    try {
      const value: unknown = JSON.parse(messages || '[]');
      if (Array.isArray(value)) parsed = value as NativeChatMessage[];
    } catch {
      parsed = [];
    }
    return { session, messages: parsed, busy: pending.has(this.key(id)) };
  }

  /** 动态发现模型（ACP session/new）并同步到智能体模型目录。 */
  async settings(): Promise<NativeChatSettings> {
    if (!this.canCreate) throw appError('CONFLICT', '本机 Trae CLI 不可用或未登录');
    if (!this.acceptCwd(this.cwd)) throw appError('FORBIDDEN', '工作目录超出智能体的授权范围');
    const result = await traeAcpSession({
      command: this.options.command,
      args: this.options.args,
      cwd: this.cwd,
      env: this.options.env,
      signal: AbortSignal.timeout(25_000),
    });
    syncTraeModelCatalog(this.db, this.agentId, result.settings);
    return result.settings;
  }

  async send(input: NativeChatTurn): Promise<void> {
    if (!this.canCreate) throw appError('CONFLICT', '本机 Trae CLI 不可用或未登录');
    const previous = input.sessionId ? await this.read(input.sessionId) : undefined;
    const cwd = previous?.session.cwd ?? this.cwd;
    if (!this.acceptCwd(cwd)) throw appError('FORBIDDEN', '会话目录不在智能体的授权范围内');
    let key = input.sessionId ? this.key(input.sessionId) : undefined;
    if (key && pending.has(key)) throw appError('CONFLICT', '此会话已有一条消息正在执行');
    if (key) pending.add(key);

    const createdAt = new Date().toISOString();
    const firstLine = input.prompt.trim().split(/\r?\n/, 1)[0]?.slice(0, 160) || 'Trae 会话';
    const title = previous?.session.title ?? firstLine;
    let response = '';
    let trace: NativeChatTraceStep[] = [];
    let sessionId = previous?.session.id;
    let accepted = false;

    const emitAccepted = () => {
      if (accepted) return;
      accepted = true;
      input.onAccepted?.();
    };
    const announce = (id: string) => {
      if (!id) return;
      if (!sessionId) {
        sessionId = id;
        const inserted = this.db.sqlite.prepare(
          'INSERT OR IGNORE INTO native_agent_chat(id,agent_id,title,cwd,updated_at,messages) VALUES (?,?,?,?,?,?)',
        ).run(id, this.agentId, title, cwd, createdAt, JSON.stringify([
          { id: randomUUID(), role: 'user', content: input.prompt, status: 'done', createdAt },
        ]));
        if (inserted.changes) {
          key = this.key(id);
          pending.add(key);
        }
        input.onSession({ id, title, cwd, updatedAt: createdAt });
      } else if (id !== sessionId) {
        throw new Error('Trae 返回了不同的会话 ID');
      }
    };
    const onDelta = (text: string) => {
      emitAccepted();
      response += text;
      input.onDelta(text);
    };

    try {
      const acpTurn: NativeChatTurn = {
        ...input,
        permission: input.permission ?? 'danger-full-access',
        onSession: (session) => announce(session?.id ?? ''),
        onAccepted: emitAccepted,
        onDelta,
        onTrace: (step, opts) => {
          emitAccepted();
          trace = mergeTraceStep(trace, step, opts);
          input.onTrace?.(step, opts);
        },
        onProgress: input.onProgress,
      };
      const result = await traeAcpSession({
        command: this.options.command,
        args: this.options.args,
        cwd,
        env: this.options.env,
        sessionId: previous?.session.id,
        model: input.model,
        effort: input.effort,
        permission: acpTurn.permission,
        turn: acpTurn,
      });
      if (sessionId && result.id !== sessionId) throw new Error('Trae 没有返回可续接的会话回执');
      if (!sessionId) sessionId = result.id;
      syncTraeModelCatalog(this.db, this.agentId, result.settings);

      const updatedAt = new Date().toISOString();
      const finalizedTrace = trace.map((step) => step.status === 'running' ? { ...step, status: 'done' as const } : step);
      const messages: NativeChatMessage[] = [
        ...(previous?.messages ?? []),
        { id: randomUUID(), role: 'user', content: input.prompt, status: 'done', createdAt },
        ...(response || finalizedTrace.length
          ? [{ id: randomUUID(), role: 'assistant' as const, content: response, status: 'done' as const, createdAt: updatedAt,
              ...(finalizedTrace.length ? { trace: finalizedTrace } : {}) }]
          : []),
      ];
      const existing = this.db.sqlite
        .prepare('SELECT 1 FROM native_agent_chat WHERE id=? AND agent_id=?')
        .get(sessionId, this.agentId);
      if (existing) {
        this.db.sqlite.prepare('UPDATE native_agent_chat SET messages=?,updated_at=? WHERE id=? AND agent_id=?')
          .run(JSON.stringify(messages), updatedAt, sessionId, this.agentId);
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
