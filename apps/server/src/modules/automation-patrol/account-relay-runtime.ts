/**
 * TAN-11216：账号 Profile 接力运行时（DB ↔ AccountRelayScheduler 桥 + Profile 目录解析）。
 *
 * - 每次选择前从 DB 同步 Profile 列表，保证 UI 启停/手动重置能立即生效；
 * - 失败后立即把冷却/熔断状态与冷却截止时间持久化回 `agent_account_profiles`；
 * - 只注入路径类环境变量（CODEX_HOME / HOME / GEMINI_HOME 等），不读写任何登录态文件内容。
 */
import {
  AccountRelayScheduler,
  type AccountRelayFailureContext,
  type AccountRelayFailureResult,
  type AccountRelayPolicy,
  type AccountRelayProfileInput,
  type AccountRelaySelectInput,
  type AccountRelaySelection,
  type ProfileFault,
  type ProfileLifecycle,
} from './line-health.ts';
import { isProfileSelectable, type AccountProvider, type BillingType, type SessionShareMode } from '@daex/core';
import type { DbHandle } from '../../db/client.ts';
import { initProfileDirectory, type CodexSessionsInitResult } from '../agents/profile-directory.ts';
import { redactSecrets } from '../secrets/crypto.ts';
import { dirname, resolve } from 'node:path';

export type AccountRelayProfileRow = {
  id: string;
  teamId: string;
  agentId: string;
  provider: AccountProvider;
  label: string;
  profileDir: string;
  sessionShareMode: SessionShareMode;
  billingType: BillingType;
  priority: number;
  enabled: boolean;
  state: 'healthy' | 'cooling' | 'circuit_open';
  cooldownUntil: string | null;
  lastFaultCode: string | null;
  lastErrorSummary: string | null;
  deviceId: string;
  createdAt: string;
  updatedAt: string;
};

export type AccountRelayRuntimeOptions = {
  now?: () => Date;
  profilesRoot?: string;
  env?: NodeJS.ProcessEnv;
  scheduler?: AccountRelayScheduler;
  onAlert?: (alert: ReturnType<AccountRelayScheduler['alerts']>[number]) => void;
  onWake?: (wake: ReturnType<AccountRelayScheduler['pendingWakes']>[number]) => void;
};

export class AccountProfileRuntimeError extends Error {
  readonly code: 'NOT_FOUND' | 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'PATH';
  constructor(code: AccountProfileRuntimeError['code'], message: string) {
    super(message);
    this.name = 'AccountProfileRuntimeError';
    this.code = code;
  }
}

type RawProfileRow = {
  id: string;
  teamId: string;
  agentId: string;
  provider: string;
  label: string;
  profileDir: string;
  sessionShareMode: string;
  billingType: string;
  priority: number;
  enabled: number | boolean;
  state: string;
  cooldownUntil: string | null;
  lastFaultCode: string | null;
  lastErrorSummary: string | null;
  deviceId: string | null;
  createdAt: string;
  updatedAt: string;
};

const PROFILE_SELECT = `
  SELECT p.id AS id, p.team_id AS teamId, p.agent_id AS agentId, p.provider AS provider,
         p.label AS label, p.profile_dir AS profileDir, p.session_share_mode AS sessionShareMode,
         p.billing_type AS billingType, p.priority AS priority, p.enabled AS enabled,
         p.state AS state, p.cooldown_until AS cooldownUntil, p.last_fault_code AS lastFaultCode,
         p.last_error_summary AS lastErrorSummary, COALESCE(a.device_id, 'local') AS deviceId,
         p.created_at AS createdAt, p.updated_at AS updatedAt
    FROM agent_account_profiles p
    LEFT JOIN agents a ON a.id = p.agent_id
`;

function mapProfileRow(row: RawProfileRow): AccountRelayProfileRow {
  return {
    id: row.id,
    teamId: row.teamId,
    agentId: row.agentId,
    provider: row.provider as AccountProvider,
    label: redactSecrets(row.label).slice(0, 120),
    profileDir: row.profileDir,
    sessionShareMode: row.sessionShareMode as SessionShareMode,
    billingType: row.billingType as BillingType,
    priority: row.priority,
    enabled: Boolean(row.enabled),
    state: row.state as AccountRelayProfileRow['state'],
    cooldownUntil: row.cooldownUntil,
    lastFaultCode: row.lastFaultCode,
    lastErrorSummary: row.lastErrorSummary === null ? null : redactSecrets(row.lastErrorSummary).slice(0, 2000),
    deviceId: row.deviceId || 'local',
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function defaultAccountProfilesRoot(handle: Pick<DbHandle, 'path'>, env: NodeJS.ProcessEnv = {}): string {
  const configured = env['DAEX_ACCOUNT_PROFILES_DIR']?.trim() || process.env['DAEX_ACCOUNT_PROFILES_DIR']?.trim();
  if (configured) return configured;
  // 与 accountProfilesRoot 保持一致：数据库同级的 account-profiles/。
  return resolve(dirname(handle.path), 'account-profiles');
}

export function readAccountProfileRow(handle: DbHandle, profileId: string): AccountRelayProfileRow | undefined {
  const row = handle.sqlite.prepare(`${PROFILE_SELECT} WHERE p.id = ?`).get(profileId) as RawProfileRow | undefined;
  return row ? mapProfileRow(row) : undefined;
}

export function listAccountProfileRows(handle: DbHandle, teamId?: string): AccountRelayProfileRow[] {
  const rows = (
    teamId
      ? handle.sqlite.prepare(`${PROFILE_SELECT} WHERE p.team_id = ? ORDER BY p.priority ASC, p.created_at ASC, p.id ASC`).all(teamId)
      : handle.sqlite.prepare(`${PROFILE_SELECT} ORDER BY p.priority ASC, p.created_at ASC, p.id ASC`).all()
  ) as RawProfileRow[];
  return rows.map(mapProfileRow);
}

function parseJsonStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

export type AccountRelayPolicyRow = {
  id: string;
  teamId: string | null;
  projectId: string | null;
  orderingStrategy: 'cross-tool-first' | 'same-tool-first' | 'custom';
  candidates: string[];
  maxConcurrentPerVendor: number;
  allowedErrorCodes: string[];
  maxRelaysPerTask: number;
  enabled: boolean;
};

/**
 * 取团队/项目范围内优先匹配的一条启用接力策略：项目级策略优先于团队级。
 * 没有配置策略时返回 undefined（旧行为：不自动切号）。
 */
export function readRelayPolicy(
  handle: DbHandle,
  teamId: string,
  projectId?: string | null,
): AccountRelayPolicyRow | undefined {
  const rows = handle.sqlite
    .prepare(
      `SELECT id, team_id AS teamId, project_id AS projectId, ordering_strategy AS orderingStrategy,
              candidates_json AS candidatesJson, max_concurrent_per_vendor AS maxConcurrentPerVendor,
              allowed_error_codes_json AS allowedErrorCodesJson, max_relays_per_task AS maxRelaysPerTask,
              enabled AS enabled
         FROM relay_policies
        WHERE enabled = 1
          AND ((project_id IS NOT NULL AND project_id = ?) OR (project_id IS NULL AND team_id = ?))
        ORDER BY CASE WHEN project_id = ? THEN 0 ELSE 1 END, created_at ASC, id ASC`,
    )
    .all(projectId ?? '', teamId, projectId ?? '') as Array<{
    id: string;
    teamId: string | null;
    projectId: string | null;
    orderingStrategy: string;
    candidatesJson: string;
    maxConcurrentPerVendor: number;
    allowedErrorCodesJson: string;
    maxRelaysPerTask: number;
    enabled: number | boolean;
  }>;
  const row = rows[0];
  if (!row) return undefined;
  const candidates = parseJsonStringArray(row.candidatesJson);
  if (candidates.length === 0) return undefined;
  const orderingStrategy =
    row.orderingStrategy === 'same-tool-first' || row.orderingStrategy === 'custom'
      ? row.orderingStrategy
      : 'cross-tool-first';
  const allowedErrorCodes = parseJsonStringArray(row.allowedErrorCodesJson);
  return {
    id: row.id,
    teamId: row.teamId,
    projectId: row.projectId,
    orderingStrategy,
    candidates,
    maxConcurrentPerVendor: row.maxConcurrentPerVendor,
    allowedErrorCodes:
      allowedErrorCodes.length > 0 ? allowedErrorCodes : ['quota-exhausted', 'rate-limited'],
    maxRelaysPerTask: row.maxRelaysPerTask,
    enabled: Boolean(row.enabled),
  };
}

export type ResolvedAccountProfileRuntime = {
  profile: AccountRelayProfileRow;
  env: Record<string, string>;
  launchHome: string | null;
  sessions: CodexSessionsInitResult | null;
  init: ReturnType<typeof initProfileDirectory>;
};

/**
 * 校验 Profile 属于当前智能体/适配器且当前可选，并幂等初始化隔离目录。
 * 返回可直接合并进子进程 env 的路径变量（绝不含任何凭据）。
 */
export function resolveAccountProfileRuntime(
  handle: DbHandle,
  profileId: string,
  expected: { agentId?: string; adapterType?: string },
  profilesRoot: string,
  now: Date,
): ResolvedAccountProfileRuntime {
  const profile = readAccountProfileRow(handle, profileId);
  if (!profile) {
    throw new AccountProfileRuntimeError('NOT_FOUND', `账号 Profile 不存在：${profileId}`);
  }
  if (expected.agentId && profile.agentId !== expected.agentId) {
    throw new AccountProfileRuntimeError('VALIDATION_ERROR', '账号 Profile 不属于当前智能体');
  }
  if (expected.adapterType && profile.provider !== expected.adapterType) {
    throw new AccountProfileRuntimeError(
      'VALIDATION_ERROR',
      `账号 Profile provider（${profile.provider}）与当前执行器（${expected.adapterType}）不匹配`,
    );
  }
  if (
    !isProfileSelectable(
      { enabled: profile.enabled, state: profile.state, cooldownUntil: profile.cooldownUntil },
      now,
    )
  ) {
    throw new AccountProfileRuntimeError('UNAVAILABLE', `账号 Profile 当前不可选：${profile.label}`);
  }
  let init: ReturnType<typeof initProfileDirectory>;
  try {
    init = initProfileDirectory({
      profilesRoot,
      provider: profile.provider,
      profileDir: profile.profileDir,
      sessionShareMode: profile.sessionShareMode,
    });
  } catch (error) {
    throw new AccountProfileRuntimeError(
      'PATH',
      `账号 Profile 目录不可用：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const env: Record<string, string> = { ...init.env };
  if (init.launchHome) {
    env['HOME'] = init.launchHome;
    env['USERPROFILE'] = init.launchHome;
  }
  return { profile, env, launchHome: init.launchHome, sessions: init.sessions, init };
}

/**
 * 账号 Profile 接力的运行时门面。
 *
 * RunService 与 PatrolService 在 app 启动时共享同一个实例（同一个 AccountRelayScheduler），
 * 才能让「同设备同厂商订阅串行锁」、粘性与冷却唤醒跨手动派单和自动轮巡生效。
 */
export class AccountRelayRuntime {
  readonly scheduler: AccountRelayScheduler;
  private readonly handle: DbHandle;
  private readonly now: () => Date;
  private readonly profilesRoot: string;

  constructor(handle: DbHandle, options: AccountRelayRuntimeOptions = {}) {
    this.handle = handle;
    this.now = options.now ?? (() => new Date());
    this.profilesRoot = options.profilesRoot ?? defaultAccountProfilesRoot(handle, options.env ?? {});
    this.scheduler =
      options.scheduler ??
      new AccountRelayScheduler({
        now: this.now,
        ...(options.onAlert ? { onAlert: options.onAlert } : {}),
        ...(options.onWake ? { onWake: options.onWake } : {}),
      });
  }

  get profilesRootPath(): string {
    return this.profilesRoot;
  }

  profile(profileId: string): AccountRelayProfileRow | undefined {
    return readAccountProfileRow(this.handle, profileId);
  }

  profiles(teamId?: string): AccountRelayProfileRow[] {
    return listAccountProfileRows(this.handle, teamId);
  }

  policyFor(teamId: string, projectId?: string | null): AccountRelayPolicy | undefined {
    return readRelayPolicy(this.handle, teamId, projectId) as AccountRelayPolicy | undefined;
  }

  /**
   * 从 DB 同步 Profile 配置与外部手动重置：
   * - 新增/修改的启停、优先级、标签、agent/provider 立即同步到调度器；
   * - 若 DB 手动重置为 healthy，而调度器内存里仍是冷却/熔断，则同步解除。
   */
  syncProfiles(): void {
    const rows = this.profiles();
    const presentIds = new Set(rows.map((row) => row.id));
    const enabledIds = new Set(rows.filter((row) => row.enabled).map((row) => row.id));
    for (const existingId of this.scheduler.listProfileIds()) {
      if (!presentIds.has(existingId)) {
        this.scheduler.removeProfile(existingId, this.now());
      }
    }
    const inputs: AccountRelayProfileInput[] = rows.map((row) => ({
      id: row.id,
      provider: row.provider,
      billingType: row.billingType,
      priority: row.priority,
      enabled: row.enabled,
      agentId: row.agentId,
      deviceId: row.deviceId,
      teamId: row.teamId,
      label: row.label,
      state: row.state === 'healthy' ? 'healthy' : row.state,
      cooldownUntil: row.cooldownUntil,
      resetAt: row.state === 'cooling' ? row.cooldownUntil : null,
      lastFaultCode: row.lastFaultCode,
      lastErrorSummary: row.lastErrorSummary,
    }));
    this.scheduler.upsertProfiles(inputs);
    for (const row of rows) {
      if (row.state === 'healthy') {
        const lifecycle = this.scheduler.lifecycle(row.id);
        if (lifecycle && lifecycle.state !== 'healthy' && !lifecycle.probePending) {
          // 人工重置（或重新登录探测成功）已写回 DB healthy：解除内存中的冷却/熔断。
          this.scheduler.manualReset(row.id, this.now());
        }
      }
    }
    // 清理已删除或已停用账号遗留在内存中的风控熔断锁，防止阻塞默认账号或其他正常账号。
    this.scheduler.pruneOrphanRiskBlocks(enabledIds);
  }

  select(input: Omit<AccountRelaySelectInput, 'profiles'> & { now?: Date }): AccountRelaySelection {
    this.syncProfiles();
    return this.scheduler.select({ ...input, now: input.now ?? this.now() });
  }

  /**
   * 初次派单/正常恢复时自动选择账号：未传 errorCode 时走粘性/优先级选路。
   * 没有配置策略或没有可用的可选候选时返回 null/blocked，由调用方保持原有行为或阻塞。
   */
  selectInitial(input: {
    teamId: string;
    projectId?: string | null;
    issueId?: string | null;
    sessionKey: string;
    taskId?: string | null;
  }): AccountRelaySelection | null {
    const policy = this.policyFor(input.teamId, input.projectId);
    if (!policy) return null;
    return this.select({
      policy,
      sessionKey: input.sessionKey,
      taskId: input.taskId ?? null,
      teamId: input.teamId,
      issueId: input.issueId ?? null,
      relayCount: 0,
    });
  }

  recordFailure(
    profileId: string,
    error: unknown,
    context: AccountRelayFailureContext & { fault?: ProfileFault } = {},
  ): AccountRelayFailureResult {
    this.syncProfiles();
    const result = this.scheduler.recordFailure(profileId, error, context);
    this.persistLifecycle(profileId, result.lifecycle, result.fault);
    return result;
  }

  recordSuccess(profileId: string): ReturnType<AccountRelayScheduler['recordSuccess']> {
    this.syncProfiles();
    const result = this.scheduler.recordSuccess(profileId);
    if (result.lifecycle) this.persistLifecycle(profileId, result.lifecycle, null);
    return result;
  }

  /** 人工切换账号/重新登录后点击重试：同步解除内存与 DB 中的冷却或熔断状态。 */
  resetProfile(profileId: string): ProfileLifecycle | null {
    this.syncProfiles();
    if (!this.profile(profileId)) return null;
    try {
      const lifecycle = this.scheduler.manualReset(profileId, this.now());
      this.persistLifecycle(profileId, lifecycle, null);
      return lifecycle;
    } catch {
      return null;
    }
  }

  release(sessionKey: string, options: { keepSticky?: boolean } = {}): boolean {
    return this.scheduler.release(sessionKey, options);
  }

  complete(sessionKey: string): boolean {
    return this.scheduler.complete(sessionKey);
  }

  lifecycle(profileId: string): ProfileLifecycle | null {
    return this.scheduler.lifecycle(profileId);
  }

  resolveProfile(
    profileId: string,
    expected: { agentId?: string; adapterType?: string },
  ): ResolvedAccountProfileRuntime {
    return resolveAccountProfileRuntime(this.handle, profileId, expected, this.profilesRoot, this.now());
  }

  private persistLifecycle(profileId: string, lifecycle: ProfileLifecycle | null, fault: ProfileFault | null): void {
    if (!lifecycle) return;
    const summary = lifecycle.summary ? redactSecrets(lifecycle.summary).slice(0, 2000) : null;
    this.handle.sqlite
      .prepare(
        `UPDATE agent_account_profiles
            SET state = ?, cooldown_until = ?, last_fault_code = ?, last_error_summary = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(
        lifecycle.state,
        lifecycle.state === 'cooling' ? lifecycle.cooldownUntil : null,
        lifecycle.state === 'healthy' ? null : lifecycle.fault ?? fault,
        lifecycle.state === 'healthy' ? null : summary,
        this.now().toISOString(),
        profileId,
      );
  }
}
