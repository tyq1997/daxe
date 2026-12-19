import { randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';

/**
 * TAN-9858 / M3-7：副驾多会话持久化（SQLite）+ 导出。
 *
 * - 会话：置顶/重命名/归档/删除；重启后从库恢复（list/get）。
 * - 消息与 tool_calls 随会话级联删除。
 * - 导出：Markdown / JSON（整段会话，含消息与工具调用）。
 */
export interface ChatSessionView {
  id: string;
  title: string;
  pinned: boolean;
  archived: boolean;
  messageCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface ChatMessageView {
  id: string;
  role: string;
  content: string;
  createdAt: string;
}

export interface ToolCallView {
  id: string;
  toolName: string;
  arguments: string | null;
  result: string | null;
  createdAt: string;
}

export class SessionError extends Error {
  readonly code: 'NOT_FOUND' | 'VALIDATION';
  readonly status: number;

  constructor(code: SessionError['code'], message: string, status = 400) {
    super(message);
    this.name = 'SessionError';
    this.code = code;
    this.status = status;
  }
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

export class ChatSessionService {
  private readonly handle: DbHandle;
  private readonly now: () => number;

  constructor(handle: DbHandle, options: { now?: () => number } = {}) {
    this.handle = handle;
    this.now = options.now ?? (() => Date.now());
  }

  create(title: string): ChatSessionView {
    const clean = title.trim();
    if (!clean) throw new SessionError('VALIDATION', '会话标题不能为空');
    const id = randomUUID();
    const now = iso(this.now());
    this.handle.sqlite
      .prepare('INSERT INTO chat_sessions (id, title, pinned, archived, created_at, updated_at) VALUES (?, ?, 0, 0, ?, ?)')
      .run(id, clean.slice(0, 200), now, now);
    return this.get(id);
  }

  list(includeArchived = false): ChatSessionView[] {
    const rows = this.handle.sqlite
      .prepare(
        `SELECT s.id, s.title, s.pinned, s.archived, s.created_at AS createdAt, s.updated_at AS updatedAt,
                (SELECT COUNT(*) FROM chat_session_messages m WHERE m.session_id = s.id) AS messageCount
           FROM chat_sessions s
          WHERE (? = 1 OR s.archived = 0)
          ORDER BY s.pinned DESC, s.updated_at DESC`,
      )
      .all(includeArchived ? 1 : 0) as Array<{
      id: string;
      title: string;
      pinned: number;
      archived: number;
      createdAt: string;
      updatedAt: string;
      messageCount: number;
    }>;
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      pinned: Boolean(row.pinned),
      archived: Boolean(row.archived),
      messageCount: row.messageCount,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }));
  }

  get(id: string): ChatSessionView {
    const row = this.handle.sqlite
      .prepare(
        `SELECT s.id, s.title, s.pinned, s.archived, s.created_at AS createdAt, s.updated_at AS updatedAt,
                (SELECT COUNT(*) FROM chat_session_messages m WHERE m.session_id = s.id) AS messageCount
           FROM chat_sessions s WHERE s.id = ?`,
      )
      .get(id) as
      | {
          id: string;
          title: string;
          pinned: number;
          archived: number;
          createdAt: string;
          updatedAt: string;
          messageCount: number;
        }
      | undefined;
    if (!row) throw new SessionError('NOT_FOUND', `会话不存在：${id}`, 404);
    return {
      id: row.id,
      title: row.title,
      pinned: Boolean(row.pinned),
      archived: Boolean(row.archived),
      messageCount: row.messageCount,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  update(
    id: string,
    input: { title?: string; pinned?: boolean; archived?: boolean },
  ): ChatSessionView {
    this.get(id);
    const sets: string[] = [];
    const params: Array<string | number> = [];
    if (input.title !== undefined) {
      const title = input.title.trim();
      if (!title) throw new SessionError('VALIDATION', '会话标题不能为空');
      sets.push('title = ?');
      params.push(title.slice(0, 200));
    }
    if (input.pinned !== undefined) {
      sets.push('pinned = ?');
      params.push(input.pinned ? 1 : 0);
    }
    if (input.archived !== undefined) {
      sets.push('archived = ?');
      params.push(input.archived ? 1 : 0);
    }
    if (sets.length === 0) return this.get(id);
    sets.push('updated_at = ?');
    params.push(iso(this.now()), id);
    this.handle.sqlite.prepare(`UPDATE chat_sessions SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    return this.get(id);
  }

  delete(id: string): { deleted: boolean } {
    const result = this.handle.sqlite.prepare('DELETE FROM chat_sessions WHERE id = ?').run(id);
    if (result.changes === 0) throw new SessionError('NOT_FOUND', `会话不存在：${id}`, 404);
    return { deleted: true };
  }

  appendMessage(sessionId: string, role: string, content: string): ChatMessageView {
    this.get(sessionId);
    if (!['user', 'assistant', 'system', 'tool'].includes(role)) {
      throw new SessionError('VALIDATION', `非法角色：${role}`);
    }
    const id = randomUUID();
    const now = iso(this.now());
    this.handle.sqlite
      .prepare('INSERT INTO chat_session_messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, sessionId, role, content, now);
    this.handle.sqlite.prepare('UPDATE chat_sessions SET updated_at = ? WHERE id = ?').run(now, sessionId);
    return { id, role, content, createdAt: now };
  }

  recordToolCall(
    sessionId: string,
    input: { toolName: string; arguments?: unknown; result?: unknown },
  ): ToolCallView {
    this.get(sessionId);
    const id = randomUUID();
    const now = iso(this.now());
    const args = input.arguments === undefined ? null : JSON.stringify(input.arguments);
    const result = input.result === undefined ? null : JSON.stringify(input.result);
    this.handle.sqlite
      .prepare(
        'INSERT INTO tool_calls (id, session_id, tool_name, arguments, result, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(id, sessionId, input.toolName, args, result, now);
    return { id, toolName: input.toolName, arguments: args, result, createdAt: now };
  }

  messages(sessionId: string): ChatMessageView[] {
    this.get(sessionId);
    return this.handle.sqlite
      .prepare(
        'SELECT id, role, content, created_at AS createdAt FROM chat_session_messages WHERE session_id = ? ORDER BY created_at ASC',
      )
      .all(sessionId) as ChatMessageView[];
  }

  toolCalls(sessionId: string): ToolCallView[] {
    this.get(sessionId);
    return this.handle.sqlite
      .prepare(
        'SELECT id, tool_name AS toolName, arguments, result, created_at AS createdAt FROM tool_calls WHERE session_id = ? ORDER BY created_at ASC',
      )
      .all(sessionId) as ToolCallView[];
  }

  /** 导出：markdown（人类可读）/ json（可再导入）。 */
  exportSession(sessionId: string, format: 'md' | 'markdown' | 'json'): string {
    const session = this.get(sessionId);
    const messages = this.messages(sessionId);
    const tools = this.toolCalls(sessionId);
    if (format === 'json') {
      return JSON.stringify({ session, messages, toolCalls: tools }, null, 2);
    }
    const lines = [`# ${session.title}`, '', `- 创建：${session.createdAt}`, `- 更新：${session.updatedAt}`, ''];
    for (const message of messages) {
      lines.push(`## ${message.role}`, '', message.content, '');
    }
    if (tools.length > 0) {
      lines.push('## 工具调用', '');
      for (const tool of tools) {
        lines.push(`- ${tool.toolName} (${tool.createdAt})`);
        if (tool.arguments) lines.push(`  - 参数：\`${tool.arguments}\``);
        if (tool.result) lines.push(`  - 结果：\`${tool.result}\``);
      }
      lines.push('');
    }
    return lines.join('\n');
  }
}