import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  McpConfigEvidence,
  McpPatrolAgentRow,
  McpPatrolReason,
  McpPatrolSnapshot,
  McpPatrolTrigger,
  McpPatrolService,
} from './mcp-patrol.ts';
import { managedMcpConfigPaths } from './mcp-patrol.ts';

/**
 * TAN-11173（M03）：受管 MCP 配置的限次自动恢复。
 *
 * 设计约束（与 docs/design/mcp-health/README.md 对齐）：
 * - 只改写 Daxe 管理的配置段；写入前保存完整文件快照，失败原样回滚，用户自己的配置不丢。
 * - 自动动作只做「重连/重读受管配置 + 提前续期」；不安装第三方包、不强退或重启客户端。
 * - 已撤销、被明确停用、需要重新授权或超出重试预算的连接不再自动修复，只提示人工处理。
 * - 修复成功必须有本轮新产生的运行时证据（服务端握手或客户端回报）；
 *   仅有“写文件成功”不能算恢复。
 */

export const MCP_RECOVERY_STATUSES = [
  'idle',
  'repairing',
  'awaiting_evidence',
  'recovered',
  'blocked',
] as const;
export type McpRecoveryStatus = (typeof MCP_RECOVERY_STATUSES)[number];

export interface McpRecoveryState {
  agentId: string;
  status: McpRecoveryStatus;
  reason: McpPatrolReason | 'recovered' | 'retry_exhausted';
  message: string;
  nextStep: string;
  attempts: number;
  maxAttempts: number;
  startedAt: string | null;
  finishedAt: string | null;
  nextRetryAt: string | null;
  /** 本轮复查拿到的证据；没有新证据时为 null。 */
  evidenceAt: string | null;
  evidenceSource: McpPatrolSnapshot['evidenceSource'] | null;
  backupPath: string | null;
  credentialRenewed: boolean;
}

export interface McpRecoveryResult {
  state: McpRecoveryState;
  snapshot: McpPatrolSnapshot | null;
}

export interface McpRecoveryAgent extends Pick<McpPatrolAgentRow,
  'id' | 'adapterType' | 'deviceId' | 'enabled' | 'teamId' | 'ownerUserId' | 'scope'> {
  adapterConfig?: string | null;
  platformId?: string | null;
  cwd?: string | null;
}

export interface McpCredentialRenewal {
  credentialId: string;
  previousExpiresAt: string;
  expiresAt: string;
}

export interface McpRecoveryCredentialHooks {
  inspect: (token: string) => {
    expiresAt: string;
    revokedAt: string | null;
  } | null;
  renew: (token: string, ttlSeconds?: number) => McpCredentialRenewal;
  restore: (credentialId: string, previousExpiresAt: string) => void;
}

export interface McpRecoveryOptions {
  now?: () => Date;
  env?: Record<string, string | undefined>;
  log?: { warn(message: string, detail?: Record<string, unknown>): void };
  patrol: () => McpPatrolService | undefined;
  loadAgent: (agentId: string) => McpRecoveryAgent | undefined;
  readConfig: (adapterType: string, agent?: McpRecoveryAgent) => McpConfigEvidence;
  /** 复用本机受管配置写入；抛错或 ok=false 都按失败处理并回滚。 */
  repairConfig: (agent: McpRecoveryAgent, reason: McpPatrolReason) => { ok?: boolean; note?: string | null };
  credential?: McpRecoveryCredentialHooks;
  /** 备份目录；为 null 时只做进程内回滚（测试/无持久目录时）。 */
  backupDir?: string | null;
  maxAttempts?: number;
  retryBaseMs?: number;
  /** 等待客户端回报的上限；超时进入阻塞，避免无限“修复中”。 */
  evidenceWaitMs?: number;
  /** 到期前多久开始续期。 */
  renewWindowMs?: number;
  credentialTtlSeconds?: number;
}

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_BASE_MS = 30_000;
const DEFAULT_EVIDENCE_WAIT_MS = 5 * 60_000;
const DEFAULT_RENEW_WINDOW_MS = 24 * 60 * 60_000;
const DEFAULT_CREDENTIAL_TTL_SECONDS = 30 * 24 * 3600;
const MAX_BACKOFF_MS = 15 * 60_000;
const MAX_BACKUPS = 5;

/** 需要人工处理、绝不自动重试的原因。 */
const STOP_REASONS: ReadonlySet<McpPatrolReason> = new Set([
  'credential_revoked',
  'credential_expired',
  'scope_denied',
  'auth_failed',
  'config_disabled',
  'disabled',
  'agent_missing',
  'unsupported_adapter',
  'client_version_unsupported',
  'device_offline',
]);

/** 自动恢复有意义的故障：配置/凭据/连接层可重读或重握手。 */
const RECOVERABLE_REASONS: ReadonlySet<McpPatrolReason> = new Set([
  'config_missing',
  'config_mismatch',
  'credential_missing',
  'timeout',
  'protocol_error',
  'tools_missing',
  'key_tools_missing',
  'client_error',
  'client_unavailable',
  'client_configured',
  'stale_client_evidence',
  'no_client_evidence',
]);

export function recoveryCanRepair(reason: McpPatrolReason): boolean {
  return RECOVERABLE_REASONS.has(reason);
}

export function recoveryStopReason(reason: McpPatrolReason): boolean {
  return STOP_REASONS.has(reason);
}

interface FileSnapshot {
  path: string;
  content: string | null;
  mode: number;
}

function backoffMs(attempts: number, baseMs: number): number {
  return Math.min(baseMs * 2 ** Math.max(0, Math.min(attempts - 1, 10)), MAX_BACKOFF_MS);
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function safeId(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 120);
}

function nextStepFor(reason: McpPatrolReason, deviceManaged: boolean): string {
  switch (reason) {
    case 'credential_revoked':
    case 'credential_expired':
    case 'auth_failed':
    case 'scope_denied':
      return '请重新授权该智能体的 MCP 连接，或在客户端重新生成凭据后再检查。';
    case 'config_disabled':
      return 'Daxe 管理的 MCP 段已被停用；请确认是否要启用，Daxe 不会擅自覆盖明确禁用。';
    case 'disabled':
      return '智能体已停用；需要继续使用请先在智能体页面启用。';
    case 'client_version_unsupported':
      return '请升级客户端后重新上报版本和工具清单；Daxe 不会自动安装或升级第三方包。';
    case 'agent_missing':
      return '智能体已删除，无需恢复。';
    case 'unsupported_adapter':
      return '该平台由客户端自行管理 MCP，请在客户端内检查连接。';
    case 'device_offline':
      return '请在远程设备上启动桥接服务并等待重新上线；本机不会改写远端配置。';
    default:
      return deviceManaged
        ? '请在远程设备重载客户端并回报工具清单；本机不会改写远端配置。'
        : '请重新加载客户端以重新读取 MCP 配置，然后手动复查；Daxe 不会强退运行中的会话。';
  }
}

export class McpRecoveryService {
  private readonly options: McpRecoveryOptions;
  private readonly states = new Map<string, McpRecoveryState>();
  private readonly inflight = new Map<string, Promise<McpRecoveryResult>>();

  constructor(options: McpRecoveryOptions) {
    this.options = options;
  }

  get maxAttempts(): number {
    return this.options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  }

  /** 当前状态；未发生过恢复时返回 idle。 */
  state(agentId: string): McpRecoveryState {
    return this.states.get(agentId) ?? this.idle(agentId);
  }

  /** 是否仍在修复预算内（含等待客户端新证据）。 */
  canRetry(agentId: string): boolean {
    const state = this.states.get(agentId);
    if (!state) return true;
    return state.status !== 'blocked' && state.attempts < this.maxAttempts;
  }

  /**
   * 派单/轮巡用的非阻塞入口：立即返回“修复中/阻塞”，实际恢复在后台完成。
   * 同一智能体的并发调用复用同一个 Promise，不会重复写配置。
   */
  request(agentId: string, trigger: McpPatrolTrigger = 'manual'): McpRecoveryState {
    const running = this.inflight.get(agentId);
    if (running) return this.state(agentId);
    const current = this.states.get(agentId);
    const nowMs = this.now().getTime();
    if (current?.status === 'blocked') return current;
    if (current?.status === 'recovered') return current;
    if (current?.nextRetryAt && Date.parse(current.nextRetryAt) > nowMs) return current;
    if (current && current.attempts >= this.maxAttempts) {
      return this.block(current, 'retry_exhausted', '自动恢复已达重试上限', nextStepFor(current.reason as McpPatrolReason, false));
    }
    this.start(agentId, trigger);
    return this.state(agentId);
  }

  /** 手动恢复：允许在退避时间之前触发一次，但默认不重置已用预算。 */
  async recover(agentId: string, trigger: McpPatrolTrigger = 'manual'): Promise<McpRecoveryResult> {
    const running = this.inflight.get(agentId);
    if (running) return running;
    const current = this.states.get(agentId);
    if (current?.status === 'blocked' && trigger === 'manual') {
      // 用户明确点了恢复：重新给一轮有限预算，避免被历史失败永久锁死。
      this.states.delete(agentId);
    }
    return this.start(agentId, trigger);
  }

  /** 巡检发现凭据临近到期时调用；保持原作用域，只延长有效期。 */
  renewCredentialIfDue(
    token: string,
    context: { agentId?: string; expiresAt?: string | null } = {},
  ): { renewed: boolean; expiresAt?: string | null; detail?: string | null } {
    const hooks = this.options.credential;
    if (!hooks) return { renewed: false };
    const inspected = hooks.inspect(token);
    if (!inspected || inspected.revokedAt) return { renewed: false, detail: '凭据已撤销，停止自动续期' };
    const expiresAt = inspected.expiresAt || context.expiresAt || null;
    if (!expiresAt) return { renewed: false };
    const remaining = Date.parse(expiresAt) - this.now().getTime();
    if (!Number.isFinite(remaining) || remaining > (this.options.renewWindowMs ?? DEFAULT_RENEW_WINDOW_MS)) {
      return { renewed: false, expiresAt };
    }
    try {
      const renewed = hooks.renew(token, this.options.credentialTtlSeconds ?? DEFAULT_CREDENTIAL_TTL_SECONDS);
      if (context.agentId) {
        const state = this.states.get(context.agentId);
        if (state) this.states.set(context.agentId, { ...state, credentialRenewed: true });
      }
      return { renewed: true, expiresAt: renewed.expiresAt, detail: '已提前续期，授权范围保持不变' };
    } catch {
      return { renewed: false, expiresAt, detail: '自动续期失败，保留原授权有效期' };
    }
  }

  private idle(agentId: string): McpRecoveryState {
    return {
      agentId,
      status: 'idle',
      reason: 'repairing',
      message: '尚未执行自动恢复',
      nextStep: '',
      attempts: 0,
      maxAttempts: this.maxAttempts,
      startedAt: null,
      finishedAt: null,
      nextRetryAt: null,
      evidenceAt: null,
      evidenceSource: null,
      backupPath: null,
      credentialRenewed: false,
    };
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private start(agentId: string, trigger: McpPatrolTrigger): Promise<McpRecoveryResult> {
    const running = this.inflight.get(agentId);
    if (running) return running;
    const previous = this.states.get(agentId);
    const attempts = Math.min((previous?.attempts ?? 0) + 1, this.maxAttempts + 1);
    const nowMs = this.now().getTime();
    const state: McpRecoveryState = {
      ...(previous ?? this.idle(agentId)),
      status: 'repairing',
      reason: 'repairing',
      message: '自动修复中，等待下一次复查',
      nextStep: '恢复期间普通会话不受影响；依赖 MCP 的新派单会暂缓。',
      attempts,
      maxAttempts: this.maxAttempts,
      startedAt: iso(nowMs),
      finishedAt: null,
      nextRetryAt: null,
      evidenceAt: null,
      evidenceSource: null,
      backupPath: null,
      credentialRenewed: false,
    };
    this.states.set(agentId, state);
    const run = this.perform(agentId, trigger, state).finally(() => {
      this.inflight.delete(agentId);
    });
    this.inflight.set(agentId, run);
    return run;
  }

  private async perform(agentId: string, trigger: McpPatrolTrigger, state: McpRecoveryState): Promise<McpRecoveryResult> {
    const startedMs = this.now().getTime();
    const agent = this.options.loadAgent(agentId);
    const deviceManaged = Boolean(agent?.deviceId) || (agent ? agent.scope !== 'local' : false);
    const patrol = this.options.patrol();
    const before = patrol?.snapshot(agentId);
    let backupPath: string | null = null;
    let files: FileSnapshot[] = [];
    let renewal: McpCredentialRenewal | null = null;
    try {
      if (!agent) return this.finish(state, 'blocked', 'agent_missing', '智能体已不存在', nextStepFor('agent_missing', false), patrol, null);
      if (!agent.enabled) return this.finish(state, 'blocked', 'disabled', '智能体已停用，停止自动恢复', nextStepFor('disabled', deviceManaged), patrol, before);
      if (isExplicitlyDisabled(agent.adapterConfig)) {
        return this.finish(state, 'blocked', 'config_disabled', 'Daxe MCP 已被明确停用，停止自动恢复', nextStepFor('config_disabled', deviceManaged), patrol, before);
      }
      if (before?.state === 'healthy') {
        return this.finish(state, 'recovered', 'recovered', '当前已有可信的客户端证据，无需修复', '', patrol, before);
      }

      // 先读取修复前的结论，再把巡检显示切到修复中，避免把健康证据误当成修复结果。
      patrol?.markRepairing(agentId, state.message);
      if (!deviceManaged) {
        const platform = agent.platformId === 'grok' || agent.platformId === 'trae'
          ? agent.platformId
          : agent.adapterType;
        const initial = this.options.readConfig(platform, agent);
        const reason = initial.supported && !initial.disabled && initial.present && initial.matchesEndpoint
          ? null
          : initial.disabled ? 'config_disabled' : initial.present ? 'config_mismatch' : 'config_missing';
        if (reason === 'config_disabled') {
          return this.finish(state, 'blocked', reason, 'Daxe MCP 已被明确停用，停止自动恢复', nextStepFor(reason, false), patrol, before);
        }
        // 已撤销/已过期的凭据先停手：不做任何配置写入，直接提示重新授权。
        if (initial.token && this.options.credential) {
          const inspected = this.options.credential.inspect(initial.token);
          if (inspected?.revokedAt) {
            return this.finish(state, 'blocked', 'credential_revoked', 'MCP 凭据已撤销，停止自动恢复', nextStepFor('credential_revoked', false), patrol, before);
          }
          if (inspected && Date.parse(inspected.expiresAt) <= this.now().getTime()) {
            return this.finish(state, 'blocked', 'credential_expired', 'MCP 凭据已过期，需要重新授权', nextStepFor('credential_expired', false), patrol, before);
          }
        }
        if (reason) {
          files = this.snapshotFiles(platform, agent);
          backupPath = this.writeBackup(agentId, platform, files);
          const repaired = this.options.repairConfig(agent, reason);
          if (repaired?.ok === false) throw new Error(repaired.note || '受管配置写入失败');
          this.verifyConfig(platform, agent);
        }

        const config = this.options.readConfig(platform, agent);
        if (config.token && this.options.credential) {
          const inspected = this.options.credential.inspect(config.token);
          if (!inspected) {
            return this.finish(state, 'blocked', 'credential_missing', '受管配置里的凭据无法识别', nextStepFor('credential_missing', false), patrol, before);
          }
          if (inspected.revokedAt) {
            return this.finish(state, 'blocked', 'credential_revoked', 'MCP 凭据已撤销，停止自动恢复', nextStepFor('credential_revoked', false), patrol, before);
          }
          const remaining = Date.parse(inspected.expiresAt) - this.now().getTime();
          if (!Number.isFinite(remaining) || remaining <= 0) {
            return this.finish(state, 'blocked', 'credential_expired', 'MCP 凭据已过期，需要重新授权', nextStepFor('credential_expired', false), patrol, before);
          }
          if (remaining <= (this.options.renewWindowMs ?? DEFAULT_RENEW_WINDOW_MS)) {
            renewal = this.options.credential.renew(config.token, this.options.credentialTtlSeconds ?? DEFAULT_CREDENTIAL_TTL_SECONDS);
          }
        }
      }

      // 记录修复前的证据时间；只有本轮之后的新证据才允许算恢复成功。
      const beforeEvidence = before?.evidenceAt ? Date.parse(before.evidenceAt) : 0;
      const snapshot = await patrol?.check(agentId, 'repair')
        ?? patrol?.snapshot(agentId)
        ?? null;
      const freshEvidence = Boolean(
        snapshot?.evidenceAt &&
        Date.parse(snapshot.evidenceAt) > Math.max(beforeEvidence, startedMs - 1_000) &&
        (snapshot.evidenceSource === 'client_report' || snapshot.evidenceSource === 'tool_call' || snapshot.evidenceSource === 'server_handshake'),
      );

      if (snapshot?.state === 'healthy' && freshEvidence) {
        this.states.delete(agentId);
        const recovered: McpRecoveryState = {
          ...state,
          status: 'recovered',
          reason: 'recovered',
          message: '自动恢复完成，已收到新的运行时证据',
          nextStep: '',
          attempts: 0,
          finishedAt: iso(this.now().getTime()),
          nextRetryAt: null,
          evidenceAt: snapshot.evidenceAt,
          evidenceSource: snapshot.evidenceSource,
          backupPath,
          credentialRenewed: Boolean(renewal),
        };
        this.states.set(agentId, recovered);
        return { state: recovered, snapshot };
      }

      if (freshEvidence && snapshot) {
        const nextRetryMs = this.now().getTime() + (this.options.evidenceWaitMs ?? DEFAULT_EVIDENCE_WAIT_MS);
        const waiting: McpRecoveryState = {
          ...state,
          status: 'awaiting_evidence',
          reason: snapshot.reason,
          message: '受管配置已修正并拿到新的运行时证据，等待客户端重载/回报工具',
          nextStep: nextStepFor(snapshot.reason, deviceManaged),
          finishedAt: iso(this.now().getTime()),
          nextRetryAt: iso(nextRetryMs),
          evidenceAt: snapshot.evidenceAt,
          evidenceSource: snapshot.evidenceSource,
          backupPath,
          credentialRenewed: Boolean(renewal),
        };
        this.states.set(agentId, waiting);
        return { state: waiting, snapshot };
      }

      if (snapshot && STOP_REASONS.has(snapshot.reason)) {
        return this.finish(state, 'blocked', snapshot.reason, snapshot.summary, nextStepFor(snapshot.reason, deviceManaged), patrol, snapshot, backupPath, renewal);
      }

      if (state.attempts >= this.maxAttempts) {
        return this.finish(state, 'blocked', 'retry_exhausted', '自动恢复已达重试上限，仍没有新的运行时证据', nextStepFor(snapshot?.reason ?? 'no_client_evidence', deviceManaged), patrol, snapshot, backupPath, renewal);
      }

      const retryAt = this.now().getTime() + backoffMs(state.attempts, this.options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS);
      const retry: McpRecoveryState = {
        ...state,
        status: 'repairing',
        reason: snapshot?.reason ?? 'repairing',
        message: `自动修复未完成（第 ${state.attempts}/${this.maxAttempts} 次），将在退避后复查`,
        nextStep: nextStepFor(snapshot?.reason ?? 'no_client_evidence', deviceManaged),
        finishedAt: iso(this.now().getTime()),
        nextRetryAt: iso(retryAt),
        evidenceAt: snapshot?.evidenceAt ?? null,
        evidenceSource: snapshot?.evidenceSource ?? null,
        backupPath,
        credentialRenewed: Boolean(renewal),
      };
      this.states.set(agentId, retry);
      return { state: retry, snapshot };
    } catch (error) {
      // 配置/凭据写入失败：先回滚凭据有效期，再恢复完整文件快照。
      if (renewal && this.options.credential) {
        try {
          this.options.credential.restore(renewal.credentialId, renewal.previousExpiresAt);
        } catch {
          this.options.log?.warn('MCP 续期回退失败', { agentId });
        }
      }
      if (files.length > 0) this.restoreFiles(files);
      // 回滚后立即复查，避免快照还停留在“修复中”。
      const snapshot = await patrol?.check(agentId, 'repair').catch(() => undefined) ?? before ?? null;
      const message = error instanceof Error ? error.message.slice(0, 200) : '自动恢复失败';
      const attemptsLeft = state.attempts < this.maxAttempts;
      if (!attemptsLeft) {
        return this.finish(state, 'blocked', 'retry_exhausted', `自动恢复失败且已达重试上限：${message}`, nextStepFor(snapshot?.reason ?? 'config_missing', deviceManaged), patrol, snapshot, backupPath, null);
      }
      const retryAt = this.now().getTime() + backoffMs(state.attempts, this.options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS);
      const retry: McpRecoveryState = {
        ...state,
        status: 'repairing',
        reason: snapshot?.reason ?? 'repairing',
        message: `自动恢复失败（第 ${state.attempts}/${this.maxAttempts} 次）：${message}`,
        nextStep: nextStepFor(snapshot?.reason ?? 'config_missing', deviceManaged),
        finishedAt: iso(this.now().getTime()),
        nextRetryAt: iso(retryAt),
        evidenceAt: snapshot?.evidenceAt ?? null,
        evidenceSource: snapshot?.evidenceSource ?? null,
        backupPath,
        credentialRenewed: false,
      };
      this.states.set(agentId, retry);
      this.options.log?.warn('MCP 自动恢复失败，已回滚受管配置', { agentId, reason: snapshot?.reason ?? null });
      return { state: retry, snapshot };
    }
  }

  private finish(
    state: McpRecoveryState,
    status: McpRecoveryStatus,
    reason: McpPatrolReason | 'retry_exhausted' | 'recovered',
    message: string,
    nextStep: string,
    patrol: McpPatrolService | undefined,
    snapshot: McpPatrolSnapshot | null | undefined,
    backupPath: string | null = null,
    renewal: McpCredentialRenewal | null = null,
  ): McpRecoveryResult {
    const next: McpRecoveryState = {
      ...state,
      status,
      reason,
      message,
      nextStep,
      attempts: status === 'recovered' ? 0 : state.attempts,
      finishedAt: iso(this.now().getTime()),
      nextRetryAt: null,
      evidenceAt: snapshot?.evidenceAt ?? null,
      evidenceSource: snapshot?.evidenceSource ?? null,
      backupPath,
      credentialRenewed: Boolean(renewal),
    };
    this.states.set(state.agentId, next);
    return { state: next, snapshot: snapshot ?? patrol?.snapshot(state.agentId) ?? null };
  }

  private block(state: McpRecoveryState, reason: McpRecoveryState['reason'], message: string, nextStep: string): McpRecoveryState {
    const next: McpRecoveryState = {
      ...state,
      status: 'blocked',
      reason,
      message,
      nextStep,
      finishedAt: iso(this.now().getTime()),
      nextRetryAt: null,
    };
    this.states.set(state.agentId, next);
    return next;
  }

  private snapshotFiles(adapterType: string, agent?: McpRecoveryAgent): FileSnapshot[] {
    const env = this.options.env ?? process.env;
    const files: FileSnapshot[] = [];
    const workspace = adapterType === 'trae' ? agent?.cwd?.trim() || undefined : undefined;
    for (const path of managedMcpConfigPaths(adapterType, env, workspace)) {
      if (!existsSync(path)) {
        files.push({ path, content: null, mode: 0o600 });
        continue;
      }
      try {
        files.push({ path, content: readFileSync(path, 'utf8'), mode: statSync(path).mode & 0o777 });
      } catch {
        // 无法读取时不覆盖该文件；verifyConfig 会让本次恢复失败。
      }
    }
    return files;
  }

  private restoreFiles(files: readonly FileSnapshot[]): void {
    for (const file of files) {
      try {
        if (file.content === null) {
          if (existsSync(file.path)) unlinkSync(file.path);
          continue;
        }
        mkdirSync(dirname(file.path), { recursive: true });
        writeFileSync(file.path, file.content, { encoding: 'utf8', mode: file.mode });
        chmodSync(file.path, file.mode);
      } catch {
        this.options.log?.warn('MCP 受管配置回滚失败', { path: file.path });
      }
    }
  }

  private writeBackup(agentId: string, adapterType: string, files: readonly FileSnapshot[]): string | null {
    if (!this.options.backupDir || files.length === 0) return null;
    try {
      mkdirSync(this.options.backupDir, { recursive: true, mode: 0o700 });
      const stamp = this.now().toISOString().replace(/[:.]/g, '-');
      const path = join(this.options.backupDir, `${safeId(agentId)}-${stamp}.json`);
      writeFileSync(path, JSON.stringify({
        agentId,
        adapterType,
        createdAt: this.now().toISOString(),
        files: files.map((file) => ({ path: file.path, content: file.content, mode: file.mode })),
      }, null, 2), { encoding: 'utf8', mode: 0o600 });
      const backups = readdirSync(this.options.backupDir)
        .filter((name) => name.startsWith(`${safeId(agentId)}-`) && name.endsWith('.json'))
        .sort();
      for (const stale of backups.slice(0, Math.max(0, backups.length - MAX_BACKUPS))) {
        try { unlinkSync(join(this.options.backupDir, stale)); } catch { /* 清理失败不影响恢复 */ }
      }
      return path;
    } catch {
      this.options.log?.warn('MCP 配置备份失败，继续使用进程内快照回滚', { agentId });
      return null;
    }
  }

  private verifyConfig(adapterType: string, agent?: McpRecoveryAgent): void {
    const config = this.options.readConfig(adapterType, agent);
    if (!config.supported || !config.present || config.disabled || !config.matchesEndpoint) {
      throw new Error('受管配置写入后校验未通过');
    }
  }
}

function isExplicitlyDisabled(adapterConfig: string | null | undefined): boolean {
  if (!adapterConfig) return false;
  try {
    const parsed = JSON.parse(adapterConfig) as { runtime?: { mcpChannel?: unknown } };
    return parsed?.runtime?.mcpChannel === 'none';
  } catch {
    return false;
  }
}
