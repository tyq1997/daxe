/**
 * TAN-11074：设备级 Worker 注册与授权。
 *
 * 边界：
 * - 设备身份来自 /api/devices/pair 签发的 device token，服务端只保存 device_id；
 * - 授权身份 = team + agent + device + accountRef + platform，目录与能力是注册时授予的额外门禁；
 * - 同名设备只共享展示名，所有查找按 device_id 精确匹配，不按 name 猜测；
 * - 撤销只改状态并写事件，历史事件与已完成任务的回执继续可读；
 * - 未注册的旧 Worker 保持兼容（返回 null），一旦该 Agent 出现过注册记录，后续任务必须过注册门禁。
 */
import { randomUUID } from 'node:crypto';
import { canonicalizeFsPath } from '@daex/core';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';

export const WORKER_CAPABILITIES = ['mcp', 'dispatcher', 'executor', 'honcho'] as const;
export type WorkerCapability = (typeof WORKER_CAPABILITIES)[number];

export const WORKER_REGISTRATION_EVENT_KINDS = [
  'registered',
  'reconnect',
  'heartbeat',
  'offline',
  'revoked',
  'task_claimed',
  'task_completed',
  'task_failed',
  'task_canceled',
  'cancel_requested',
  'task_late_report',
  'denied',
] as const;
export type WorkerRegistrationEventKind = (typeof WORKER_REGISTRATION_EVENT_KINDS)[number];

export interface WorkerIdentity {
  id: string;
  teamId: string;
}

export interface DeviceIdentity {
  id: string;
  teamId: string | null;
  status?: string;
  revokedAt?: string | null;
}

export interface WorkerRegisterInput {
  agentId: string;
  teamId: string;
  deviceId: string;
  deviceToken: string;
  accountRef: string;
  allowedDirs: readonly string[];
  capabilities: readonly string[];
  platformId?: string;
  cwd?: string;
  version?: string;
}

export interface WorkerAccessInput {
  deviceId?: string;
  cwd?: string;
  capability?: WorkerCapability;
}

export interface WorkerRegistrationView {
  id: string;
  agentId: string;
  deviceId: string;
  teamId: string;
  accountRef: string;
  platformId: string;
  allowedDirs: string[];
  capabilities: WorkerCapability[];
  status: 'active' | 'revoked';
  presence: 'online' | 'offline';
  lastHeartbeatAt: string | null;
  lastSeenAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export interface WorkerRegistrationEventView {
  id: string;
  registrationId: string;
  runId: string | null;
  kind: WorkerRegistrationEventKind;
  detail: Record<string, unknown>;
  createdAt: string;
}

export interface WorkerAccessOptions {
  db: () => DbHandle;
  now?: () => Date;
  /** 用 device token 换取设备身份；必须校验 token 对应 device_id。 */
  authenticateDevice?: (token: string) => DeviceIdentity | null;
  /** 账号引用（vault key id）存在性校验；不传则只按非空引用处理。 */
  lookupAccount?: (accountRef: string, teamId: string) => boolean;
  /** 心跳超过该时间默认判离线，默认 15 分钟。 */
  offlineAfterMs?: number;
}

interface RegistrationRow {
  id: string;
  agent_id: string;
  device_id: string;
  team_id: string;
  account_ref: string;
  platform_id: string;
  allowed_dirs_json: string;
  capabilities_json: string;
  status: string;
  presence: string;
  last_heartbeat_at: string | null;
  last_seen_at: string | null;
  revoked_at: string | null;
  created_at: string;
  updated_at: string;
  version: number;
}

interface EventRow {
  id: string;
  registration_id: string;
  run_id: string | null;
  kind: string;
  detail_json: string;
  created_at: string;
}

const OFFLINE_AFTER_MS = 15 * 60_000;

function required(value: string | undefined, field: string, max: number): string {
  const result = (value ?? '').trim();
  if (!result) throw appError('VALIDATION_ERROR', `${field} 不能为空`);
  if (result.length > max) throw appError('VALIDATION_ERROR', `${field} 过长（最大 ${max} 字符）`);
  return result;
}

/**
 * 目录按 OS 行为归一化到真实落点后精确匹配：Windows 大小写不敏感、盘符根与
 * POSIX 根都能正确比较，junction/symlink 以 realpath 落点为准。
 * 注册时与校验时都调用本函数，两侧口径一致。
 */
export function normalizeWorkerDir(value: string | undefined): string {
  const trimmed = required(value, 'cwd', 2000);
  return canonicalizeFsPath(trimmed);
}

function parseArray(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function parseDetail(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export class WorkerAccessService {
  private readonly options: WorkerAccessOptions;

  constructor(options: WorkerAccessOptions) {
    this.options = options;
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private nowIso(): string {
    return this.now().toISOString();
  }

  private rows(identity: WorkerIdentity): RegistrationRow[] {
    return this.options
      .db()
      .sqlite.prepare(
        `SELECT * FROM agent_worker_registrations
          WHERE agent_id = ? AND team_id = ? ORDER BY created_at DESC, id DESC`,
      )
      .all(identity.id, identity.teamId) as RegistrationRow[];
  }

  private byId(id: string): RegistrationRow | undefined {
    return this.options.db().sqlite
      .prepare('SELECT * FROM agent_worker_registrations WHERE id = ?')
      .get(id) as RegistrationRow | undefined;
  }

  private requireRow(id: string): RegistrationRow {
    const row = this.byId(id);
    if (!row) throw appError('NOT_FOUND', 'Worker 注册记录不存在');
    return row;
  }

  private addEvent(input: {
    registrationId: string;
    kind: WorkerRegistrationEventKind;
    runId?: string | null;
    detail?: Record<string, unknown>;
  }): void {
    this.options.db().sqlite
      .prepare(
        `INSERT INTO agent_worker_registration_events
           (id, registration_id, run_id, kind, detail_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        input.registrationId,
        input.runId ?? null,
        input.kind,
        JSON.stringify(input.detail ?? {}),
        this.nowIso(),
      );
  }

  private denied(row: RegistrationRow, code: string, detail: Record<string, unknown>): never {
    this.addEvent({ registrationId: row.id, kind: 'denied', detail: { code, ...detail } });
    throw appError('FORBIDDEN', String(detail['message'] ?? 'Worker 未被授权执行此操作'), {
      kind: code,
      registrationId: row.id,
      deviceId: row.device_id,
    });
  }

  /** 首次注册；重复注册只更新授权范围，已撤销身份不能靠重新注册绕过。 */
  register(input: WorkerRegisterInput): WorkerRegistrationView {
    const agentId = required(input.agentId, 'agentId', 128);
    const teamId = required(input.teamId, 'teamId', 128);
    const deviceId = required(input.deviceId, 'deviceId', 128);
    const accountRef = required(input.accountRef, 'accountRef', 128);
    const db = this.options.db();

    const agent = db.sqlite
      .prepare(
        `SELECT id, team_id AS teamId, platform_id AS platformId, adapter_type AS adapterType, enabled
           FROM agents WHERE id = ?`,
      )
      .get(agentId) as
      | { id: string; teamId: string | null; platformId: string | null; adapterType: string; enabled: number }
      | undefined;
    if (!agent || agent.teamId !== teamId) {
      throw appError('FORBIDDEN', 'Agent 不属于该团队，不能注册 Worker');
    }
    if (!agent.enabled) throw appError('FORBIDDEN', 'Agent 已停用，不能注册 Worker');

    const device = this.options.authenticateDevice?.(input.deviceToken) ?? null;
    if (!device || device.id !== deviceId) {
      throw appError('FORBIDDEN', '设备 token 与 deviceId 不匹配，请重新配对', {
        kind: 'device-mismatch',
      });
    }
    if (device.status === 'revoked' || device.revokedAt) {
      throw appError('FORBIDDEN', '设备已吊销，不能注册 Worker', { kind: 'device-revoked' });
    }
    if (device.teamId && device.teamId !== teamId) {
      throw appError('FORBIDDEN', '设备属于其它团队，不能绑定到当前 Agent', { kind: 'device-team-mismatch' });
    }

    const platformId = required(
      input.platformId ?? agent.platformId ?? agent.adapterType,
      'platformId',
      64,
    );
    if (agent.platformId && input.platformId && input.platformId !== agent.platformId) {
      throw appError('FORBIDDEN', '平台与 Agent 注册平台不一致', { kind: 'platform-mismatch' });
    }

    if (!input.allowedDirs.length) throw appError('VALIDATION_ERROR', '至少授权一个允许目录');
    if (input.allowedDirs.length > 32) throw appError('VALIDATION_ERROR', '允许目录最多 32 个');
    const allowedDirs = [...new Set(input.allowedDirs.map(normalizeWorkerDir))].filter(Boolean);
    if (!allowedDirs.length) throw appError('VALIDATION_ERROR', '允许目录不能为空');

    if (!input.capabilities.length) throw appError('VALIDATION_ERROR', '至少授予一项平台能力');
    const unknown = input.capabilities.filter(
      (cap) => !WORKER_CAPABILITIES.includes(cap as WorkerCapability),
    );
    if (unknown.length) throw appError('VALIDATION_ERROR', `未知平台能力：${unknown.join(', ')}`);
    const capabilities = [...new Set(input.capabilities)] as WorkerCapability[];

    if (this.options.lookupAccount && !this.options.lookupAccount(accountRef, teamId)) {
      throw appError('VALIDATION_ERROR', '账号引用不存在或不可用，请重新选择账号', {
        kind: 'account-not-found',
      });
    }

    const existing = db.sqlite
      .prepare(
        `SELECT * FROM agent_worker_registrations
          WHERE team_id = ? AND agent_id = ? AND device_id = ? AND account_ref = ? AND platform_id = ?`,
      )
      .get(teamId, agentId, deviceId, accountRef, platformId) as RegistrationRow | undefined;
    if (existing?.status === 'revoked') {
      throw appError('FORBIDDEN', '该 Worker 注册已撤销，不能重新注册', {
        kind: 'registration-revoked',
        registrationId: existing.id,
      });
    }

    const now = this.nowIso();
    let id: string;
    if (existing) {
      id = existing.id;
      db.sqlite
        .prepare(
          `UPDATE agent_worker_registrations
              SET allowed_dirs_json = ?, capabilities_json = ?, status = 'active', presence = 'online',
                  last_heartbeat_at = ?, last_seen_at = ?, revoked_at = NULL,
                  updated_at = ?, version = version + 1
            WHERE id = ?`,
        )
        .run(
          JSON.stringify(allowedDirs),
          JSON.stringify(capabilities),
          now,
          now,
          now,
          id,
        );
      this.addEvent({
        registrationId: id,
        kind: 'reconnect',
        detail: { reason: 're-register', allowedDirs, capabilities },
      });
    } else {
      id = randomUUID();
      db.sqlite
        .prepare(
          `INSERT INTO agent_worker_registrations
             (id, agent_id, device_id, team_id, account_ref, platform_id,
              allowed_dirs_json, capabilities_json, status, presence,
              last_heartbeat_at, last_seen_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', 'online', ?, ?, ?, ?)`,
        )
        .run(
          id,
          agentId,
          deviceId,
          teamId,
          accountRef,
          platformId,
          JSON.stringify(allowedDirs),
          JSON.stringify(capabilities),
          now,
          now,
          now,
          now,
        );
      this.addEvent({
        registrationId: id,
        kind: 'registered',
        detail: { accountRef, platformId, allowedDirs, capabilities },
      });
    }
    return this.get(id);
  }

  /**
   * 任务/工具入口的统一门禁。
   * 返回 null 表示该 Agent 从未注册（旧 Worker 兼容）；有注册记录则必须精确匹配设备与授权范围。
   */
  assertAllowed(identity: WorkerIdentity, input: WorkerAccessInput = {}): WorkerRegistrationView | null {
    const rows = this.rows(identity);
    if (!rows.length) return null;

    const active = rows.filter((row) => row.status === 'active');
    if (!active.length) {
      this.denied(rows[0]!, 'worker-revoked', {
        message: 'Worker 注册已撤销，不能领取新任务',
      });
    }

    const row = input.deviceId
      ? active.find((item) => item.device_id === input.deviceId)
      : active.length === 1
        ? active[0]
        : undefined;
    if (!row) {
      this.denied(active[0]!, 'device-not-registered', {
        message: input.deviceId
          ? '该设备未注册或注册已撤销，请重新配对并注册'
          : '同一 Agent 存在多台设备，请显式指定 deviceId',
        requestedDeviceId: input.deviceId ?? null,
      });
    }

    const device = this.options
      .db()
      .sqlite.prepare('SELECT status, revoked_at AS revokedAt FROM devices WHERE id = ?')
      .get(row.device_id) as { status: string; revokedAt: string | null } | undefined;
    if (!device || device.status === 'revoked' || device.revokedAt) {
      this.denied(row, 'device-revoked', { message: '设备已吊销，不能继续执行任务' });
    }

    if (this.options.lookupAccount && !this.options.lookupAccount(row.account_ref, row.team_id)) {
      this.denied(row, 'account-revoked', { message: '账号引用已失效，请重新授权' });
    }

    const allowedDirs = parseArray(row.allowed_dirs_json);
    if (input.cwd) {
      const cwd = normalizeWorkerDir(input.cwd);
      if (!allowedDirs.includes(cwd)) {
        this.denied(row, 'directory-not-allowed', {
          message: '工作目录不在授权范围内',
          cwd,
          allowedDirs,
        });
      }
    }

    const capabilities = parseArray(row.capabilities_json) as WorkerCapability[];
    if (input.capability && !capabilities.includes(input.capability)) {
      this.denied(row, 'capability-not-granted', {
        message: `平台能力 ${input.capability} 未授予，请重新授权`,
        capability: input.capability,
        capabilities,
      });
    }

    const now = this.nowIso();
    this.options.db().sqlite
      .prepare(
        `UPDATE agent_worker_registrations
            SET presence = 'online', last_seen_at = ?, last_heartbeat_at = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(now, now, now, row.id);
    if (row.presence === 'offline') {
      this.addEvent({ registrationId: row.id, kind: 'reconnect', detail: { reason: 'heartbeat' } });
    }
    return this.get(row.id);
  }

  /** 显式心跳：只记事件，不替代 claim/report 的授权判定。 */
  heartbeat(
    identity: WorkerIdentity,
    input: WorkerAccessInput & { runId?: string } = {},
  ): WorkerRegistrationView | null {
    const { runId, ...access } = input;
    const row = this.assertAllowed(identity, { ...access, capability: access.capability ?? 'dispatcher' });
    if (row) this.addEvent({ registrationId: row.id, kind: 'heartbeat', runId: runId ?? null, detail: {} });
    return row;
  }

  /** 断线重连：把 presence 恢复为 online，并保留重连事件。 */
  reconnect(identity: WorkerIdentity, input: WorkerAccessInput = {}): WorkerRegistrationView | null {
    const row = this.assertAllowed(identity, input);
    if (!row) return null;
    this.options.db().sqlite
      .prepare("UPDATE agent_worker_registrations SET presence = 'online', updated_at = ? WHERE id = ?")
      .run(this.nowIso(), row.id);
    this.addEvent({ registrationId: row.id, kind: 'reconnect', detail: { reason: 'explicit' } });
    return this.get(row.id);
  }

  /** 超时/隧道断开后置离线；幂等，重复调用不重复写事件。 */
  markOffline(id: string): WorkerRegistrationView {
    const row = this.requireRow(id);
    if (row.status === 'revoked' || row.presence === 'offline') return this.view(row);
    this.options.db().sqlite
      .prepare("UPDATE agent_worker_registrations SET presence = 'offline', updated_at = ? WHERE id = ?")
      .run(this.nowIso(), id);
    this.addEvent({ registrationId: id, kind: 'offline', detail: { reason: 'heartbeat-timeout' } });
    return this.get(id);
  }

  /** 批量扫描心跳超时；列表/状态查询都会先执行，保证掉线可见。 */
  sweepOffline(): void {
    const cutoff = new Date(this.now().getTime() - (this.options.offlineAfterMs ?? OFFLINE_AFTER_MS)).toISOString();
    const rows = this.options.db().sqlite
      .prepare(
        `SELECT id FROM agent_worker_registrations
          WHERE status = 'active' AND presence = 'online'
            AND (last_heartbeat_at IS NULL OR last_heartbeat_at < ?)`,
      )
      .all(cutoff) as Array<{ id: string }>;
    for (const row of rows) this.markOffline(row.id);
  }

  revoke(id: string, actorId = 'dashboard'): WorkerRegistrationView {
    const row = this.requireRow(id);
    if (row.status === 'revoked') return this.view(row);
    const now = this.nowIso();
    this.options.db().sqlite
      .prepare(
        `UPDATE agent_worker_registrations
            SET status = 'revoked', presence = 'offline', revoked_at = ?, updated_at = ?,
                version = version + 1
          WHERE id = ?`,
      )
      .run(now, now, id);
    this.addEvent({ registrationId: id, kind: 'revoked', detail: { actorId } });
    return this.get(id);
  }

  get(id: string): WorkerRegistrationView {
    return this.view(this.requireRow(id));
  }

  list(teamId: string): WorkerRegistrationView[] {
    this.sweepOffline();
    return (
      this.options.db().sqlite
        .prepare('SELECT * FROM agent_worker_registrations WHERE team_id = ? ORDER BY created_at DESC')
        .all(teamId) as RegistrationRow[]
    ).map((row) => this.view(row));
  }

  /** 撤销后仍可读：只按 Agent/团队过滤，不走 active 门禁。 */
  history(identity: WorkerIdentity, limit = 100): WorkerRegistrationEventView[] {
    const rows = this.rows(identity);
    if (!rows.length) return [];
    const ids = rows.map((row) => row.id);
    const placeholders = ids.map(() => '?').join(',');
    const events = this.options.db().sqlite
      .prepare(
        `SELECT * FROM agent_worker_registration_events
          WHERE registration_id IN (${placeholders})
          ORDER BY created_at ASC, rowid ASC LIMIT ?`,
      )
      .all(...ids, Math.min(500, Math.max(1, limit))) as EventRow[];
    return events.map((row) => ({
      id: row.id,
      registrationId: row.registration_id,
      runId: row.run_id,
      kind: row.kind as WorkerRegistrationEventKind,
      detail: parseDetail(row.detail_json),
      createdAt: row.created_at,
    }));
  }

  registrationHistory(id: string, limit = 100): WorkerRegistrationEventView[] {
    this.requireRow(id);
    const rows = this.options.db().sqlite
      .prepare(
        `SELECT * FROM agent_worker_registration_events
          WHERE registration_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?`,
      )
      .all(id, Math.min(500, Math.max(1, limit))) as EventRow[];
    return rows.map((row) => ({
      id: row.id,
      registrationId: row.registration_id,
      runId: row.run_id,
      kind: row.kind as WorkerRegistrationEventKind,
      detail: parseDetail(row.detail_json),
      createdAt: row.created_at,
    }));
  }

  /** 任务领取/回报回执按注册记录落库，设备归属不依赖同名展示名。 */
  recordRun(
    registrationId: string | null | undefined,
    kind: 'task_claimed' | 'task_completed' | 'task_failed'
      | 'task_canceled' | 'cancel_requested' | 'task_late_report',
    runId: string,
    detail: Record<string, unknown> = {},
  ): void {
    if (!registrationId || !this.byId(registrationId)) return;
    this.addEvent({ registrationId, kind, runId, detail });
  }

  deniedEvent(
    registrationId: string | null | undefined,
    code: string,
    detail: Record<string, unknown> = {},
  ): void {
    if (!registrationId || !this.byId(registrationId)) return;
    this.addEvent({ registrationId, kind: 'denied', detail: { code, ...detail } });
  }

  private view(row: RegistrationRow): WorkerRegistrationView {
    return {
      id: row.id,
      agentId: row.agent_id,
      deviceId: row.device_id,
      teamId: row.team_id,
      accountRef: row.account_ref,
      platformId: row.platform_id,
      allowedDirs: parseArray(row.allowed_dirs_json),
      capabilities: parseArray(row.capabilities_json) as WorkerCapability[],
      status: row.status === 'revoked' ? 'revoked' : 'active',
      presence: row.presence === 'online' ? 'online' : 'offline',
      lastHeartbeatAt: row.last_heartbeat_at,
      lastSeenAt: row.last_seen_at,
      revokedAt: row.revoked_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      version: row.version,
    };
  }
}
