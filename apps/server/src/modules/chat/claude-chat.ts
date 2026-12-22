import { randomUUID } from 'node:crypto';
import { ClaudeCodeAdapter, type NativeChatMessage, type NativeChatSummary, type NativeChatTurn } from '@daex/adapters';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import { parseJson } from '../agents/view.ts';
import type { ChatProvider } from './native-sessions.ts';

// Only resume sessions opened by this agent. The CLI, not Daxe, owns Claude's native history.
export class ClaudeChat implements ChatProvider {
  readonly mode = 'native';
  readonly detail = '通过本机 Claude Code 创建和续接会话。';
  private readonly db: DbHandle;
  private readonly agentId: string;
  private readonly cwd: string;
  private readonly acceptCwd: (cwd: string) => boolean;
  private readonly options: ConstructorParameters<typeof ClaudeCodeAdapter>[0];
  readonly canCreate: boolean;

  constructor(db: DbHandle, agentId: string, cwd: string, acceptCwd: (cwd: string) => boolean,
    options: ConstructorParameters<typeof ClaudeCodeAdapter>[0], canCreate: boolean) {
    this.db = db;
    this.agentId = agentId;
    this.cwd = cwd;
    this.acceptCwd = acceptCwd;
    this.options = options;
    this.canCreate = canCreate;
  }

  async list(all = false) {
    const rows = this.db.sqlite.prepare('SELECT id,title,cwd,updated_at AS updatedAt FROM native_agent_chat WHERE agent_id=? ORDER BY updated_at DESC')
      .all(this.agentId) as NativeChatSummary[];
    const visible = rows.filter((s) => this.acceptCwd(s.cwd));
    return all ? visible : visible.slice(0, 100);
  }

  async read(id: string) {
    const row = this.db.sqlite.prepare('SELECT id,title,cwd,updated_at AS updatedAt,messages FROM native_agent_chat WHERE id=? AND agent_id=?')
      .get(id, this.agentId) as (NativeChatSummary & { messages: string }) | undefined;
    if (!row || !this.acceptCwd(row.cwd)) throw appError('NOT_FOUND', '找不到此智能体的 Claude 会话');
    const { messages, ...session } = row;
    return { session, messages: parseJson<NativeChatMessage[]>(messages, []), busy: false };
  }

  async send(input: NativeChatTurn) {
    if (!this.canCreate) throw appError('CONFLICT', '请先安装 Claude Code');
    const previous = input.sessionId ? await this.read(input.sessionId) : undefined;
    const cwd = previous?.session.cwd ?? this.cwd;
    const adapter = new ClaudeCodeAdapter({ ...this.options, cwd });
    let response = '';
    const additions: NativeChatMessage[] = [];
    let error = '';
    const createdAt = new Date().toISOString();
    input.signal.throwIfAborted();
    const result = await adapter.runChat({
      runId: randomUUID(), prompt: input.prompt, signal: input.signal, heartbeat: () => {},
      emit(event) {
        if (event.type === 'text' && typeof event.payload.text === 'string') {
          response += event.payload.text;
          input.onDelta(event.payload.text);
        } else if (event.type === 'error') error = String(event.payload.message);
      },
    }, input.sessionId, input.onSteerReady || input.images?.length ? {
      ...input,
      onSession: session => {
        if (!previous) {
          const saved = this.db.sqlite.prepare('INSERT OR IGNORE INTO native_agent_chat(id,agent_id,title,cwd,updated_at,messages) VALUES (?,?,?,?,?,?)')
            .run(session.id, this.agentId, session.title, cwd, session.updatedAt, JSON.stringify([
              { id: randomUUID(), role: 'user', status: 'done', content: input.prompt, createdAt },
            ]));
          if (!saved.changes) return;
        }
        input.onSession({ ...session, ...(previous ? { title: previous.session.title } : {}) });
      },
      onSteerReady: input.onSteerReady ? (turnId, steer) => input.onSteerReady!(turnId, async (text, media) => {
        const accepted = await steer(text, media);
        if (accepted) additions.push({ id: randomUUID(), role: 'user', status: 'done', content: text, createdAt: new Date().toISOString() });
        return accepted;
      }) : undefined,
    } : undefined);
    input.signal.throwIfAborted();
    if (error || result.exitCode !== 0) throw new Error(error || 'Claude Code 执行失败');
    const id = result.sessionId;
    if (!id || (input.sessionId && input.sessionId !== id)) throw new Error('Claude 未返回匹配的会话 ID');
    const title = previous?.session.title ?? input.prompt.trim().slice(0, 80);
    const updatedAt = new Date().toISOString();
    const messages = JSON.stringify([...(previous?.messages ?? []),
      { id: randomUUID(), role: 'user', status: 'done', content: input.prompt, createdAt },
      ...additions,
      { id: randomUUID(), role: 'assistant', status: 'done', content: response, createdAt: updatedAt },
    ]);
    if (previous) {
      this.db.sqlite.prepare('UPDATE native_agent_chat SET messages=?, updated_at=? WHERE id=? AND agent_id=?')
        .run(messages, updatedAt, id, this.agentId);
    } else {
      const saved = this.db.sqlite.prepare('INSERT INTO native_agent_chat(id,agent_id,title,cwd,updated_at,messages) VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET messages=excluded.messages,updated_at=excluded.updated_at WHERE native_agent_chat.agent_id=excluded.agent_id')
        .run(id, this.agentId, title, cwd, updatedAt, messages);
      if (!saved.changes) throw appError('CONFLICT', 'Claude Code 会话已被其他智能体绑定');
    }
    input.onSession({ id, title, cwd, updatedAt });
    input.onAccepted?.();
    input.onFinalText?.(response);
  }
}
