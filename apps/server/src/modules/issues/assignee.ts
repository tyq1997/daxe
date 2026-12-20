/**
 * 多态 Assignee（M1-10）：user / agent 的校验、筛选解析与匹配。
 *
 * 约定：
 * - `assigneeType=agent` 时智能体必须存在、未禁用、且不是离线（否则不可指派）；
 * - 筛选语法：`assignee:me` / `assignee:agent:<id>` / `assignee:user:<id>` / `unassigned` / `assignee:<id>`。
 */

import { and, eq } from 'drizzle-orm';
import type { DbHandle } from '../../db/client.ts';
import { agents } from '../../db/schema.ts';
import { isLocalWorkBuddyCli, type AgentStatusService } from '../agents/status.ts';

export type AssigneeType = 'user' | 'agent';

export type AssigneeFilter =
  | { kind: 'me' }
  | { kind: 'unassigned' }
  | { kind: 'typed'; type: AssigneeType; id: string }
  | { kind: 'id'; id: string };

export class AssigneeError extends Error {
  readonly code: 'VALIDATION_ERROR' | 'NOT_FOUND';
  readonly reason?: 'offline';
  constructor(code: 'VALIDATION_ERROR' | 'NOT_FOUND', message: string, reason?: 'offline') {
    super(message);
    this.name = 'AssigneeError';
    this.code = code;
    this.reason = reason;
  }
}

/** 解析 `assignee:...` 的取值（不含前缀）或裸词 `unassigned`。 */
export function parseAssigneeFilter(raw: string | null | undefined): AssigneeFilter | null {
  const value = (raw ?? '').trim();
  if (!value) return null;
  const lower = value.toLowerCase();
  if (lower === 'me' || lower === 'unassigned') {
    return { kind: lower === 'me' ? 'me' : 'unassigned' };
  }
  const typed = /^(user|agent):(.+)$/i.exec(value);
  if (typed) {
    const id = typed[2]!.trim();
    if (!id) throw new AssigneeError('VALIDATION_ERROR', `assignee 缺少 id：${value}`);
    return { kind: 'typed', type: typed[1]!.toLowerCase() as AssigneeType, id };
  }
  if (/[:\s]/.test(value)) {
    throw new AssigneeError('VALIDATION_ERROR', `无法解析 assignee 筛选：${value}`);
  }
  return { kind: 'id', id: value };
}

export interface AssigneeLike {
  assigneeType?: string | null;
  assigneeId?: string | null;
}

export interface AssigneeOptions {
  /**
   * 允许在状态探测离线时写入负责人。仅限调用方已经拿到运行证据（例如轮巡原会话
   * 已确认接收并开始执行）的场景；存在性、启用、团队与设备归属校验仍然生效。
   */
  allowOffline?: boolean;
}

/** 按筛选匹配一条 issue；`currentUserId` 用于 `assignee:me`。 */
export function assigneeMatches(
  issue: AssigneeLike,
  filter: AssigneeFilter,
  currentUserId?: string,
): boolean {
  const type = issue.assigneeType ?? null;
  const id = issue.assigneeId ?? null;
  switch (filter.kind) {
    case 'unassigned':
      return type === null && id === null;
    case 'me':
      return Boolean(currentUserId) && type === 'user' && id === currentUserId;
    case 'typed':
      return type === filter.type && id === filter.id;
    case 'id':
      return id === filter.id;
  }
}

/** 可指派性：智能体必须启用且非离线。 */
export function isAgentAssignable(agent: {
  enabled?: boolean | null;
  status?: string | null;
}): boolean {
  if (agent.enabled === false) return false;
  return agent.status !== 'offline' && agent.status !== 'disabled' && agent.status !== 'paused';
}

/**
 * 服务端校验：`assigneeType=agent` 时检查存在/启用/非离线；
 * 不满足抛 AssigneeError（路由会映射为 400）。
 */
export function assertAssignee(
  handle: DbHandle,
  input: { assigneeType?: string | null; assigneeId?: string | null; teamId?: string },
  desktopStatus?: AgentStatusService,
  options: AssigneeOptions = {},
): void {
  const type = input.assigneeType ?? null;
  const id = input.assigneeId ?? null;
  if (type == null && id == null) return;
  // 成对校验：禁止只给 type 不给 id（避免 agent id + user type 的脏数据）。
  if ((type == null) !== (id == null)) {
    throw new AssigneeError('VALIDATION_ERROR', 'assigneeType 与 assigneeId 必须同时提供或同时为空');
  }
  if (type === 'user') return;
  if (type !== 'agent') {
    throw new AssigneeError('VALIDATION_ERROR', `未知 assigneeType：${String(type)}`);
  }
  if (!id) throw new AssigneeError('VALIDATION_ERROR', 'assigneeType=agent 时必须提供 assigneeId');

  const row = handle.db
    .select({ name: agents.name, deviceId: agents.deviceId, enabled: agents.enabled, status: agents.status, lastHeartbeatAt: agents.lastHeartbeatAt,
      command: agents.command, adapterType: agents.adapterType, platformId: agents.platformId,
      scope: agents.scope, teamId: agents.teamId, seedSource: agents.seedSource })
    .from(agents)
    .where(and(eq(agents.id, id)))
    .get();
  // TAN-10996：退役的系统预置实例不可再被指派，即使历史行仍在库里。
  if (!row || row.seedSource === 'seed') throw new AssigneeError('NOT_FOUND', `智能体不存在：${id}`);
  if (input.teamId && row.teamId && input.teamId !== row.teamId &&
      !handle.sqlite.prepare('SELECT 1 FROM agent_team_memberships WHERE agent_id = ? AND team_id = ?').get(id, input.teamId)) {
    throw new AssigneeError('VALIDATION_ERROR', '不能指派给其他团队的 Agent');
  }
  if (!row.enabled) throw new AssigneeError('VALIDATION_ERROR', `智能体已禁用：${id}`);
  // 绑定设备的 Agent 与状态接口使用同一份租约口径：设备离线/解绑时，看板显示离线，
  // 指派也必须拒绝，避免“界面离线但接口能派单、真正执行时才报错”。
  if (row.deviceId) {
    const lease = handle.sqlite.prepare(`SELECT d.revoked_at AS revokedAt, l.state AS leaseState, l.expires_at AS expiresAt
      FROM devices d LEFT JOIN device_leases l ON l.device_id = d.id WHERE d.id = ?`).get(row.deviceId) as
      { revokedAt: string | null; leaseState: string | null; expiresAt: string | null } | undefined;
    const online = Boolean(lease && !lease.revokedAt && lease.leaseState === 'connected' &&
      lease.expiresAt && Date.parse(lease.expiresAt) > Date.now());
    if (!online && !options.allowOffline) {
      throw new AssigneeError('VALIDATION_ERROR', `智能体所在设备离线，不能指派：${row.name}`, 'offline');
    }
    if (!online) return;
  }
  if (row.adapterType === 'external') return; // 可以先指派，等待外部 Agent 上线后领取。
  // 心跳新鲜（5 分钟内）视为可用：agents.status 仍可能是初始 offline。
  const heartbeatFresh =
    row.lastHeartbeatAt !== null &&
    Date.now() - Date.parse(row.lastHeartbeatAt) < 5 * 60_000;
  const localDsh = row.adapterType === 'dsh' && row.scope === 'local';
  const localAgy = row.adapterType === 'antigravity' && row.scope === 'local';
  const localTrae = row.platformId === 'trae' && row.scope === 'local';
  const requiresLocalCli = localDsh || localAgy || localTrae || isLocalWorkBuddyCli(row);
  const localCli = !row.deviceId && (row.adapterType === 'codex' || requiresLocalCli);
  const localStatus = desktopStatus && localCli ? desktopStatus.get(id, { forceDshProbe: localDsh }) : undefined;
  const assignable = localStatus
    ? isAgentAssignable(localStatus) && (!requiresLocalCli || localStatus.localCliAvailable === true)
    : heartbeatFresh || isAgentAssignable(row);
  if (!assignable && !options.allowOffline) {
    throw new AssigneeError(
      'VALIDATION_ERROR',
      `智能体当前离线，不能指派：${row.name}`, 'offline',
    );
  }
}
