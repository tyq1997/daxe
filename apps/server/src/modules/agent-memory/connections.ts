import { randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';
import { AppError, appError } from '../../http/errors.ts';
import type { MemoryBackend } from './backend.ts';
import { personalMemoryWorkspace, type MemoryScopeKey } from './honcho.ts';

/**
 * TAN-11026/11076：每个 Agent 与「统一 Honcho 服务 + 团队工作区映射」之间的绑定。
 *
 * - 团队与个人工作区分别按当前团队和所有者授权，跨工作区不可复用；
 * - TAN-11076 的分区由用户 + 项目决定，团队仍决定 workspace，connection 只作来源与回执；
 * - 同意撤回、只读策略或停用都会立即拒绝记忆访问，删除会回收该作用域的长期记忆；
 * - 本表不保存任何 Honcho 凭据，也不写入 C01 的原会话/连接标识。
 */

export type MemoryConnectionState = 'connected' | 'disconnected';
export type MemoryCheckStatus = 'ok' | 'timeout' | 'permission' | 'error';
export type MemoryConsent = 'granted' | 'withdrawn';
export type MemoryWritePolicy = 'read_write' | 'read_only';
export type MemoryFeedbackKind =
  | 'scope'
  | 'consent'
  | 'retention'
  | 'write'
  | 'deactivate'
  | 'reactivate'
  | 'delete';

export interface MemoryScope extends MemoryScopeKey {
  /** 仅作来源与回执；不参与记忆分区，也不替代 C01 的会话 ID。 */
  readonly connectionId: string | null;
}

export interface MemoryAccess {
  sourceIdentity: string;
  scope: MemoryScope;
  consent: MemoryConsent;
  writePolicy: MemoryWritePolicy;
  retentionDays: number;
}

export interface MemoryFeedback {
  id: string;
  kind: MemoryFeedbackKind;
  receipt: string;
  detail: Record<string, unknown>;
  at: string;
}

interface ConnectionRow {
  agent_id: string;
  team_id: string;
  platform_id: string | null;
  state: string;
  source_identity: string;
  user_id: string;
  project_id: string | null;
  connection_id: string | null;
  consent: string;
  consent_at: string | null;
  write_policy: string;
  retention_days: number;
  last_check_at: string | null;
  last_check_status: string | null;
  last_check_detail: string | null;
  deactivated_at: string | null;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

interface AgentRow {
  id: string;
  ownerId: string;
  teamId: string | null;
  platformId: string | null;
  adapterType: string;
}

export interface MemoryConnectionView {
  agentId: string;
  teamId: string;
  platformId: string | null;
  state: MemoryConnectionState;
  /** 独立的 Honcho peer 来源身份；同一团队内每个 Agent 都不同。 */
  sourceIdentity: string;
  /** 复用 HonchoMemory 的统一工作区映射。 */
  workspace: string;
  configured: boolean;
  scope: MemoryScope;
  consent: MemoryConsent;
  consentAt: string | null;
  writePolicy: MemoryWritePolicy;
  retentionDays: number;
  deactivatedAt: string | null;
  deletedAt: string | null;
  lastCheck: { at: string; status: MemoryCheckStatus; detail: string | null } | null;
}

export interface BindAgentInput {
  id: string;
  teamId: string;
  platformId?: string | null;
  adapterType?: string | null;
  userId?: string | null;
}

export interface SetMemoryScopeInput {
  userId?: string;
  projectId?: string | null;
  connectionId?: string | null;
  writePolicy?: MemoryWritePolicy;
  retentionDays?: number;
}

const CHECK_STATUSES: readonly MemoryCheckStatus[] = ['ok', 'timeout', 'permission', 'error'];
const FEEDBACK_KINDS: readonly MemoryFeedbackKind[] = [
  'scope', 'consent', 'retention', 'write', 'deactivate', 'reactivate', 'delete',
];

function storeBinding(db: DbHandle, agent: BindAgentInput) {
  const now = new Date().toISOString();
  const source = `${agent.platformId || agent.adapterType || 'agent'}:${agent.id}`;
  db.sqlite.prepare(`INSERT INTO agent_memory_connections
    (agent_id, team_id, platform_id, state, source_identity, user_id, consent, consent_at, write_policy, created_at, updated_at)
    VALUES (?, ?, ?, 'connected', ?, ?, 'granted', ?, 'read_write', ?, ?)
    ON CONFLICT(agent_id) DO UPDATE SET
      user_id = CASE WHEN team_id <> excluded.team_id THEN excluded.user_id ELSE user_id END,
      project_id = CASE WHEN team_id <> excluded.team_id THEN NULL ELSE project_id END,
      connection_id = CASE WHEN team_id <> excluded.team_id THEN NULL ELSE connection_id END,
      last_check_at = CASE WHEN team_id <> excluded.team_id THEN NULL ELSE last_check_at END,
      team_id = excluded.team_id, platform_id = excluded.platform_id,
      source_identity = excluded.source_identity, updated_at = excluded.updated_at`)
    .run(agent.id, agent.teamId, agent.platformId ?? null, source, agent.userId ?? 'local-user', now, now, now);
}

/** 注册时在同一事务中建立绑定，重注册不会恢复已撤回的授权。 */
export function bindRegisteredAgent(db: DbHandle, agentId: string) {
  const agent = db.sqlite.prepare(`SELECT id, owner_user_id AS ownerId, team_id AS teamId,
    platform_id AS platformId, adapter_type AS adapterType FROM agents WHERE id=?`).get(agentId) as AgentRow | undefined;
  if (agent) storeBinding(db, { ...agent, userId: agent.ownerId, teamId: agent.teamId ?? personalMemoryWorkspace(agent.ownerId) });
}

export class AgentMemoryConnections {
  private readonly db: () => DbHandle;
  private readonly memory: () => MemoryBackend;

  constructor(db: () => DbHandle, memory: () => MemoryBackend) {
    this.db = db;
    this.memory = memory;
  }

  bind(agent: BindAgentInput): MemoryConnectionView {
    storeBinding(this.db(), agent);
    return this.requireView(agent.id);
  }

  ensure(agentId: string): MemoryConnectionView | null {
    if (!this.row(agentId)) bindRegisteredAgent(this.db(), agentId);
    return this.view(agentId);
  }

  view(agentId: string): MemoryConnectionView | null {
    const row = this.row(agentId);
    return row ? this.toView(row) : null;
  }

  /**
   * 记忆读写前的统一门禁：绑定存在、团队未漂移、连接未停用、同意有效、写入策略允许。
   * 返回独立来源身份、作用域与保留策略，供 Honcho 写入和反馈使用。
   */
  assertAllowed(agent: { id: string; teamId: string }, options: { write?: boolean } = {}): MemoryAccess {
    const row = this.row(agent.id);
    if (!row) {
      throw appError('VALIDATION_ERROR', 'Agent 尚未绑定团队记忆，请在添加 Agent 时完成绑定');
    }
    const current = this.agent(agent.id);
    if (!current || (current.teamId ?? personalMemoryWorkspace(current.ownerId)) !== row.team_id || row.team_id !== agent.teamId) {
      throw appError('FORBIDDEN', 'Agent 团队已变更，原团队记忆绑定失效，请重新绑定', {
        kind: 'team-mismatch',
      });
    }
    if (row.state !== 'connected') {
      throw appError('FORBIDDEN', '团队记忆连接已停用，请重连后再访问', { kind: 'disconnected' });
    }
    if (row.consent !== 'granted') {
      throw appError('FORBIDDEN', '记忆同意已撤回，请重新授权后再访问', { kind: 'consent-required' });
    }
    if (options.write && row.write_policy !== 'read_write') {
      throw appError('FORBIDDEN', '当前记忆绑定为只读策略，不能写入', { kind: 'read-only' });
    }
    if (row.connection_id) {
      const linked = this.db()
        .sqlite.prepare('SELECT 1 FROM agent_connections WHERE id = ? AND agent_id = ?')
        .get(row.connection_id, agent.id);
      if (!linked) {
        throw appError('FORBIDDEN', '记忆绑定的会话连接已不存在，请重新绑定', {
          kind: 'connection-mismatch',
        });
      }
    }
    return {
      sourceIdentity: row.source_identity,
      scope: this.scopeOf(row),
      consent: row.consent as MemoryConsent,
      writePolicy: row.write_policy as MemoryWritePolicy,
      retentionDays: row.retention_days,
    };
  }

  /** 设置用户/项目/连接作用域与写入、保留策略。项目必须属于当前团队。 */
  setScope(agentId: string, input: SetMemoryScopeInput, actorId: string): { view: MemoryConnectionView; receipt: string } {
    const row = this.requireRow(agentId);
    if (row.team_id === personalMemoryWorkspace(actorId) && (input.projectId || input.userId && input.userId !== actorId)) {
      throw appError('FORBIDDEN', '个人记忆仅限本人使用');
    }
    if (input.projectId !== undefined && input.projectId !== null) {
      const owned = this.db()
        .sqlite.prepare(
          `SELECT 1 FROM projects WHERE id = ? AND
             (team_id = ? OR EXISTS (
               SELECT 1 FROM project_teams WHERE project_id = projects.id AND team_id = ?))`,
        )
        .get(input.projectId, row.team_id, row.team_id);
      if (!owned) throw appError('FORBIDDEN', '项目不属于该 Agent 的团队', { kind: 'project-mismatch' });
    }
    if (input.connectionId !== undefined && input.connectionId !== null) {
      const linked = this.db()
        .sqlite.prepare('SELECT 1 FROM agent_connections WHERE id = ? AND agent_id = ?')
        .get(input.connectionId, agentId);
      if (!linked) throw appError('FORBIDDEN', '会话连接不属于该 Agent', { kind: 'connection-mismatch' });
    }
    const sets: string[] = [];
    const params: unknown[] = [];
    const put = (column: string, value: unknown) => {
      sets.push(`${column} = ?`);
      params.push(value);
    };
    if (input.userId !== undefined) put('user_id', input.userId);
    if (input.projectId !== undefined) put('project_id', input.projectId);
    if (input.connectionId !== undefined) put('connection_id', input.connectionId);
    if (input.writePolicy !== undefined) put('write_policy', input.writePolicy);
    if (input.retentionDays !== undefined) put('retention_days', input.retentionDays);
    if (sets.length) {
      put('updated_at', new Date().toISOString());
      params.push(agentId);
      this.db().sqlite.prepare(`UPDATE agent_memory_connections SET ${sets.join(', ')} WHERE agent_id = ?`).run(...params);
    }
    const view = this.requireView(agentId);
    const receipt = this.recordFeedback(agentId, row.team_id, 'scope', {
      by: actorId,
      scope: view.scope,
      writePolicy: view.writePolicy,
      retentionDays: view.retentionDays,
    });
    return { view, receipt };
  }

  setConsent(agentId: string, granted: boolean, actorId: string, reason?: string): { view: MemoryConnectionView; receipt: string } {
    const row = this.requireRow(agentId);
    const now = new Date().toISOString();
    this.db()
      .sqlite.prepare(
        `UPDATE agent_memory_connections SET consent = ?, consent_at = ?, updated_at = ?, last_check_at = NULL WHERE agent_id = ?`,
      )
      .run(granted ? 'granted' : 'withdrawn', now, now, agentId);
    const receipt = this.recordFeedback(agentId, row.team_id, 'consent', {
      by: actorId,
      granted,
      reason: reason ?? null,
      scope: this.scopeOf(row),
    });
    return { view: this.requireView(agentId), receipt };
  }

  setRetention(agentId: string, retentionDays: number, actorId: string): { view: MemoryConnectionView; receipt: string } {
    if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) {
      throw appError('VALIDATION_ERROR', '保留天数须在 1–3650 之间');
    }
    const row = this.requireRow(agentId);
    this.db()
      .sqlite.prepare('UPDATE agent_memory_connections SET retention_days = ?, updated_at = ? WHERE agent_id = ?')
      .run(retentionDays, new Date().toISOString(), agentId);
    const receipt = this.recordFeedback(agentId, row.team_id, 'retention', {
      by: actorId,
      retentionDays,
      scope: this.scopeOf(row),
    });
    return { view: this.requireView(agentId), receipt };
  }

  /** 停用：所有记忆读写入口立即拒绝，并返回可追溯的回执。 */
  deactivate(agentId: string, actorId: string): { view: MemoryConnectionView; receipt: string } {
    const row = this.requireRow(agentId);
    const now = new Date().toISOString();
    this.db()
      .sqlite.prepare(
        "UPDATE agent_memory_connections SET state = 'disconnected', deactivated_at = ?, updated_at = ? WHERE agent_id = ?",
      )
      .run(now, now, agentId);
    const receipt = this.recordFeedback(agentId, row.team_id, 'deactivate', {
      by: actorId,
      scope: this.scopeOf(row),
      at: now,
    });
    return { view: this.requireView(agentId), receipt };
  }

  /** 重连需验证团队未漂移；同意撤回需单独重新授权。 */
  reactivate(agentId: string, actorId: string): { view: MemoryConnectionView; receipt: string } {
    const row = this.requireRow(agentId);
    const current = this.agent(agentId);
    if (!current || (current.teamId ?? personalMemoryWorkspace(current.ownerId)) !== row.team_id) {
      throw appError('FORBIDDEN', 'Agent 团队已变更，请重新绑定团队记忆', {
        kind: 'team-mismatch',
      });
    }
    this.db()
      .sqlite.prepare(
        "UPDATE agent_memory_connections SET state = 'connected', updated_at = ?, last_check_at = NULL WHERE agent_id = ?",
      )
      .run(new Date().toISOString(), agentId);
    const receipt = this.recordFeedback(agentId, row.team_id, 'reactivate', {
      by: actorId,
      scope: this.scopeOf(row),
    });
    return { view: this.requireView(agentId), receipt };
  }

  /**
   * 删除该作用域的长期记忆并落回执。仅操作 Honcho 记忆 session，
   * 不删除或修改 agent_connections / upstream_session_id / runs。
   */
  async deleteScope(
    agentId: string,
    actorId: string,
    reason?: string,
  ): Promise<{ view: MemoryConnectionView; receipt: string; session: string; deleted: true }> {
    const row = this.requireRow(agentId);
    const scope = this.scopeOf(row);
    const result = await this.memory().forget(row.team_id, scope);
    const now = new Date().toISOString();
    this.db()
      .sqlite.prepare(
        "UPDATE agent_memory_connections SET state = 'disconnected', deleted_at = ?, updated_at = ? WHERE agent_id = ?",
      )
      .run(now, now, agentId);
    const receipt = this.recordFeedback(agentId, row.team_id, 'delete', {
      by: actorId,
      reason: reason ?? null,
      scope,
      session: result.session,
      upstreamSessionUntouched: true,
    });
    return { view: this.requireView(agentId), receipt, session: result.session, deleted: true };
  }

  /** 写入成功后的反馈：记录来源、作用域、保留策略与上游消息 ID。 */
  recordWrite(access: MemoryAccess, agentId: string, teamId: string, messageId: string | null): string {
    return this.recordFeedback(agentId, teamId, 'write', {
      scope: access.scope,
      sourceIdentity: access.sourceIdentity,
      retentionDays: access.retentionDays,
      consent: access.consent,
      messageId,
    });
  }

  feedback(agentId: string): MemoryFeedback[] {
    this.requireRow(agentId);
    const rows = this.db()
      .sqlite.prepare(
        'SELECT id, kind, receipt, detail, created_at AS at FROM agent_memory_feedback WHERE agent_id = ? ORDER BY created_at, id',
      )
      .all(agentId) as Array<{
      id: string;
      kind: string;
      receipt: string;
      detail: string;
      at: string;
    }>;
    return rows
      .filter((row) => FEEDBACK_KINDS.includes(row.kind as MemoryFeedbackKind))
      .map((row) => ({
        id: row.id,
        kind: row.kind as MemoryFeedbackKind,
        receipt: row.receipt,
        detail: safeJson(row.detail),
        at: row.at,
      }));
  }

  /** 检测结果落库：ok / timeout / permission / error，便于区分超时与权限问题。 */
  recordCheck(agentId: string, status: MemoryCheckStatus, detail: string | null): void {
    if (!this.row(agentId)) return;
    const now = new Date().toISOString();
    this.db()
      .sqlite.prepare(
        `UPDATE agent_memory_connections
            SET last_check_at = ?, last_check_status = ?, last_check_detail = ?, updated_at = ?
          WHERE agent_id = ?`,
      )
      .run(now, status, detail, now, agentId);
  }

  private recordFeedback(agentId: string, teamId: string, kind: MemoryFeedbackKind, detail: Record<string, unknown>): string {
    const receipt = randomUUID();
    this.db()
      .sqlite.prepare(
        `INSERT INTO agent_memory_feedback (id, agent_id, team_id, kind, receipt, detail, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(randomUUID(), agentId, teamId, kind, receipt, JSON.stringify(detail), new Date().toISOString());
    return receipt;
  }

  private scopeOf(row: ConnectionRow): MemoryScope {
    return {
      userId: row.user_id,
      teamId: row.team_id,
      projectId: row.project_id,
      connectionId: row.connection_id,
    };
  }

  private agent(agentId: string): AgentRow | undefined {
    return this.db()
      .sqlite.prepare(
        `SELECT id, owner_user_id AS ownerId, team_id AS teamId, platform_id AS platformId, adapter_type AS adapterType
           FROM agents WHERE id = ?`,
      )
      .get(agentId) as AgentRow | undefined;
  }

  private row(agentId: string): ConnectionRow | undefined {
    return this.db()
      .sqlite.prepare('SELECT * FROM agent_memory_connections WHERE agent_id = ?')
      .get(agentId) as ConnectionRow | undefined;
  }

  private requireRow(agentId: string): ConnectionRow {
    const row = this.row(agentId);
    if (!row) throw appError('NOT_FOUND', 'Agent 尚未绑定团队记忆');
    return row;
  }

  private requireView(agentId: string): MemoryConnectionView {
    const row = this.requireRow(agentId);
    return this.toView(row);
  }

  private toView(row: ConnectionRow): MemoryConnectionView {
    const status = this.memory().status(row.team_id);
    const statusValue = row.last_check_status;
    return {
      agentId: row.agent_id,
      teamId: row.team_id,
      platformId: row.platform_id,
      state: row.state === 'disconnected' ? 'disconnected' : 'connected',
      sourceIdentity: row.source_identity,
      workspace: status.workspace,
      configured: status.configured,
      scope: this.scopeOf(row),
      consent: row.consent === 'withdrawn' ? 'withdrawn' : 'granted',
      consentAt: row.consent_at,
      writePolicy: row.write_policy === 'read_only' ? 'read_only' : 'read_write',
      retentionDays: row.retention_days,
      deactivatedAt: row.deactivated_at,
      deletedAt: row.deleted_at,
      lastCheck:
        row.last_check_at &&
        statusValue &&
        CHECK_STATUSES.includes(statusValue as MemoryCheckStatus)
          ? {
              at: row.last_check_at,
              status: statusValue as MemoryCheckStatus,
              detail: row.last_check_detail,
            }
          : null,
    };
  }
}

function safeJson(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** 把 Honcho 请求错误归一为可区分的检测结论。 */
export function checkStatusOf(error: unknown): MemoryCheckStatus {
  if (error instanceof AppError) {
    const kind = (error.details as { kind?: unknown } | undefined)?.kind;
    if (kind === 'timeout') return 'timeout';
    if (kind === 'permission') return 'permission';
  }
  return 'error';
}
