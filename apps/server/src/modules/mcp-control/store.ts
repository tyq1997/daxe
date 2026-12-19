import type { DbHandle } from '../../db/client.ts';

export interface AuditEntry {
  id: string;
  runId: string | null;
  actor: string;
  tool: string;
  decision: string;
  detail: unknown;
  createdAt: string;
}

export class McpControlStore {
  private readonly handle: DbHandle;

  constructor(handle: DbHandle) {
    this.handle = handle;
  }

  recordAudit(input: {
    runId?: string | null;
    actor?: string;
    tool: string;
    decision: string;
    detail?: unknown;
  }): AuditEntry {
    const id = `audit-${crypto.randomUUID()}`;
    const createdAt = new Date().toISOString();
    const detail = input.detail === undefined ? null : JSON.stringify(input.detail);
    this.handle.sqlite
      .prepare(
        `insert into mcp_audit_log (id, run_id, actor, tool, decision, detail, created_at)
         values (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.runId ?? null,
        input.actor ?? 'mcp',
        input.tool,
        input.decision,
        detail,
        createdAt,
      );
    return {
      id,
      runId: input.runId ?? null,
      actor: input.actor ?? 'mcp',
      tool: input.tool,
      decision: input.decision,
      detail: input.detail,
      createdAt,
    };
  }

  listAudit(runId?: string, limit = 100): AuditEntry[] {
    const rows = runId
      ? this.handle.sqlite
          .prepare(
            `select id, run_id as runId, actor, tool, decision, detail, created_at as createdAt from mcp_audit_log where run_id = ? order by created_at desc limit ?`,
          )
          .all(runId, Math.min(Math.max(limit, 1), 500))
      : this.handle.sqlite
          .prepare(
            `select id, run_id as runId, actor, tool, decision, detail, created_at as createdAt from mcp_audit_log order by created_at desc limit ?`,
          )
          .all(Math.min(Math.max(limit, 1), 500));
    return (rows as Array<AuditEntry & { detail: string | null }>).map((row) => ({
      ...row,
      detail: row.detail ? (JSON.parse(row.detail) as unknown) : null,
    }));
  }

  /** 占位记录超过该毫秒数视为失败残留（进程崩溃/超时），允许同 key 重试。 */
  static readonly PENDING_TTL_MS = 60_000;
  /** 已完成响应缓存 TTL；过期后同 key 视为新请求，避免永久去重。 */
  static readonly COMPLETED_TTL_MS = 24 * 60 * 60_000;

  /** 返回 null=首次；{pending:true}=并发中；{status,body}=已完成缓存。 */
  beginIdempotency(
    key: string,
    method: string,
    path: string,
  ): { pending: true } | { status: number; body: string } | null {
    try {
      this.handle.sqlite
        .prepare(
          'insert into idempotency_keys (key, method, path, status, body, created_at) values (?, ?, ?, 0, NULL, ?)',
        )
        .run(key, method, path, new Date().toISOString());
      return null;
    } catch {
      const row = this.handle.sqlite
        .prepare('select status, body, created_at as createdAt from idempotency_keys where key = ?')
        .get(key) as { status: number; body: string | null; createdAt: string } | undefined;
      if (!row) return null;
      const age = Date.now() - Date.parse(row.createdAt);
      if (row.status === 0) {
        if (Number.isFinite(age) && age > McpControlStore.PENDING_TTL_MS) {
          // 占位过期（handler 崩溃/超时没走到 onSend）：删掉并当作首次请求继续。
          this.failIdempotency(key);
          return null;
        }
        return { pending: true };
      }
      if (Number.isFinite(age) && age > McpControlStore.COMPLETED_TTL_MS) {
        this.failIdempotency(key);
        return null;
      }
      return { status: row.status, body: row.body ?? '' };
    }
  }

  /** 失败/异常时删除占位，让同一 key 的后续重试能真正执行（而不是永远 409）。 */
  failIdempotency(key: string): void {
    this.handle.sqlite.prepare('delete from idempotency_keys where key = ?').run(key);
  }

  completeIdempotency(key: string, status: number, body: string): void {
    this.handle.sqlite
      .prepare('update idempotency_keys set status = ?, body = ? where key = ?')
      .run(status, body, key);
  }
}
