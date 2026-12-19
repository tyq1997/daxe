import type { ControlState, CommandView, ConfigView, LeaseView } from './control.ts';
import type { PatrolService } from './service.ts';

export type PatrolCloudLeaseResponse = {
  created?: boolean;
  lease: LeaseView | null;
  config: ConfigView | null;
  state: ControlState;
  waitingForComputer: boolean;
  commands: CommandView[];
};

export class PatrolCloudError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly body: unknown;

  constructor(status: number, body: unknown, message?: string) {
    const error = (body as { error?: { code?: string; message?: string } } | null)?.error;
    super(message ?? error?.message ?? `Patrol cloud request failed (${status})`);
    this.name = 'PatrolCloudError';
    this.status = status;
    this.code = error?.code;
    this.body = body;
  }
}

export interface PatrolCloudExecutorOptions {
  /** 云端 Daxe 服务地址，例如 `https://www.daxe.online`。 */
  baseUrl: string;
  /** 已配对电脑的 device token；只放请求头，不进入 URL。 */
  token: string;
  /** 云端轮巡/团队 scope，对应 `/api/automation/patrol/:teamId`。 */
  scope: string;
  /** 本机现有调度器；执行器不另造一套轮巡循环。 */
  local: PatrolService;
  /** 本机写配置/启停时使用的操作者；默认 local-user。 */
  actorId?: string;
  /** 租约与心跳续期间隔，默认 20 秒（云端租约默认 90 秒）。 */
  intervalMs?: number;
  /** 租约 TTL；必须小于云端允许的最大值。 */
  ttlSeconds?: number;
  fetch?: typeof fetch;
  now?: () => Date;
  logger?: (message: string) => void;
}

export type PatrolCloudSyncResult = {
  state: ControlState | 'lease_held' | 'no_config' | 'error' | 'busy';
  leaseId?: string;
  commands: Array<{ commandId: string; type: string; status: 'applied' | 'failed' | 'skipped' }>;
  reportLogs?: number;
  error?: string;
  at: string;
};

const defaultIntervalMs = 20_000;
const defaultLeaseTtlSeconds = 60;
const requestTimeoutMs = 15_000;

/**
 * AND-21：Daxe PC 轮巡执行器。
 *
 * 只做云端与本地调度器之间的桥：
 * 1. 用配对设备身份领取团队唯一租约，并在租约内领取 start/pause/resume 命令；
 * 2. 把云端配置应用到现有 `PatrolService`，启停仍走 `setEnabled`/`tick`，
 *    因此暂停只停止后续派发，在途回合、交付和返修计数原样保留；
 * 3. 回传实际角色、会话、事项阶段、阻塞、返修计数和脱敏日志。
 *
 * 重复同步是幂等的：命令只执行一次并 ack；日志按 `(team, device, log_id)` 去重；
 * 本机扫描本身也会跳过已有在途任务，所以重连不会重复派单。
 */
export class PatrolCloudExecutor {
  private readonly options: PatrolCloudExecutorOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly intervalMs: number;
  private timer?: ReturnType<typeof setInterval>;
  private leaseId?: string;
  private localScope?: string;
  private lastLogId = 0;
  private running = false;
  private lastSync?: PatrolCloudSyncResult;

  constructor(options: PatrolCloudExecutorOptions) {
    if (!options.baseUrl.trim()) throw new Error('缺少云端轮巡地址');
    if (!options.token.trim()) throw new Error('缺少电脑配对凭证');
    if (!options.scope.trim()) throw new Error('缺少轮巡范围');
    this.options = options;
    this.fetchImpl = options.fetch ?? fetch;
    this.intervalMs = Math.max(2_000, options.intervalMs ?? defaultIntervalMs);
  }

  get status() {
    return {
      ...(this.lastSync ?? {}),
      intervalMs: this.intervalMs,
      leaseId: this.leaseId ?? null,
      localScope: this.localScope ?? null,
      lastLogId: this.lastLogId,
    };
  }

  start() {
    if (this.timer) return;
    void this.syncOnce().catch((error) => this.logError(error));
    this.timer = setInterval(() => {
      void this.syncOnce().catch((error) => this.logError(error));
    }, this.intervalMs);
    this.timer.unref?.();
  }

  async stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    const leaseId = this.leaseId;
    this.leaseId = undefined;
    if (!leaseId) return;
    // 释放后未确认命令回到等待电脑；已确认命令不会重放，避免下次启动重复执行。
    await this.request(`/leases/${encodeURIComponent(leaseId)}/release`, { method: 'POST', body: '{}' })
      .catch(() => undefined);
  }

  /** 手工驱动一次同步，供测试、排障和「立即重连」使用。 */
  async syncOnce(): Promise<PatrolCloudSyncResult> {
    const at = this.options.now?.().toISOString() ?? new Date().toISOString();
    if (this.running) return { state: 'busy', commands: [], at };
    this.running = true;
    try {
      let response: PatrolCloudLeaseResponse;
      try {
        response = await this.lease();
      } catch (error) {
        if (error instanceof PatrolCloudError && error.status === 409 && error.code === 'LEASE_HELD') {
          this.lastSync = { state: 'lease_held', commands: [], at, error: error.message };
          return this.lastSync;
        }
        throw error;
      }
      this.leaseId = response.lease?.leaseId;
      if (!response.lease) {
        this.lastSync = { state: 'no_config', commands: [], at };
        return this.lastSync;
      }
      if (!response.config) {
        this.lastSync = { state: 'no_config', commands: [], at };
        return this.lastSync;
      }

      const local = this.options.local;
      const actor = this.options.actorId ?? 'local-user';
      let config;
      try {
        config = await local.applyRemoteConfig(this.options.scope, actor, response.config);
      } catch (error) {
        // 配置无法应用（例如本机还没有同步到云端事项）时明确 ack 失败，让手机看到
        // 等待电脑/失败原因，而不是把命令永久留在 claimed。
        const detail = message(error).slice(0, 1000);
        for (const command of response.commands) {
          await this.ack(response.lease.leaseId, command.commandId, 'failed', detail).catch(() => undefined);
        }
        throw error;
      }
      this.localScope = config.id;
      const commands: PatrolCloudSyncResult['commands'] = [];
      for (const command of response.commands) {
        commands.push(await this.applyCommand(command, response.lease.leaseId, actor, config.id));
      }

      // 首次领取租约（包括 PC 重启）时，若配置已启用而命令早已 ack，需要主动跑一轮，
      // 否则本机定时器未启动时云端会一直显示 running 但不再推进。
      const startedByCommand = commands.some((command) => command.type !== 'pause' && command.status === 'applied');
      // 心跳也顺带推进已到期的 nextAt：即使本机定时器没有启动（无桌面壳的常驻 PC），
      // 仍能按云端配置的间隔运行；tick 自身有 CAS 与扫描锁，不会重复派单。
      const due = config.nextAt <= (this.options.now?.().getTime() ?? Date.now());
      if (config.settings.enabled && (response.created || startedByCommand || due)) {
        await local.tick(config.id, true).catch((error) => {
          this.options.logger?.(`轮巡启动扫描失败：${message(error)}`);
        });
      }

      let reportLogs = 0;
      try {
        await local.waitForScan(config.id);
        const report = local.reportData(config.id, this.lastLogId);
        const saved = await this.request<{ acceptedLogs?: number; cursor?: number }>('/report', {
          method: 'POST',
          body: JSON.stringify(report),
        });
        reportLogs = saved.acceptedLogs ?? 0;
        this.lastLogId = Math.max(this.lastLogId, saved.cursor ?? 0, ...report.logs.map(({ id }) => id));
      } catch (error) {
        // 回传失败不能影响本机执行；下一轮按同一游标重试，云端按日志 ID 去重。
        this.options.logger?.(`轮巡状态回传失败：${message(error)}`);
      }
      this.lastSync = { state: response.state, leaseId: response.lease.leaseId, commands, reportLogs, at };
      return this.lastSync;
    } catch (error) {
      if (error instanceof PatrolCloudError && error.status === 409 &&
        ['LEASE_EXPIRED', 'LEASE_REQUIRED'].includes(error.code ?? '')) {
        this.leaseId = undefined;
      }
      this.lastSync = { state: 'error', commands: [], at, error: message(error) };
      return this.lastSync;
    } finally {
      this.running = false;
    }
  }

  private async lease(): Promise<PatrolCloudLeaseResponse> {
    const body = JSON.stringify({ ttlSeconds: this.options.ttlSeconds ?? defaultLeaseTtlSeconds });
    if (!this.leaseId) {
      return this.request<PatrolCloudLeaseResponse>('/leases/claim', { method: 'POST', body });
    }
    try {
      return await this.request<PatrolCloudLeaseResponse>(
        `/leases/${encodeURIComponent(this.leaseId)}/heartbeat`, { method: 'POST', body });
    } catch (error) {
      if (error instanceof PatrolCloudError && error.status === 409 &&
        ['LEASE_EXPIRED', 'LEASE_REQUIRED'].includes(error.code ?? '')) {
        this.leaseId = undefined;
        return this.request<PatrolCloudLeaseResponse>('/leases/claim', { method: 'POST', body });
      }
      throw error;
    }
  }

  private async applyCommand(
    command: CommandView,
    leaseId: string,
    actor: string,
    localScope: string,
  ): Promise<PatrolCloudSyncResult['commands'][number]> {
    if (command.status !== 'claimed') {
      return { commandId: command.commandId, type: command.type, status: 'skipped' };
    }
    try {
      if (command.type === 'pause') {
        // 只停后续派发；在途会话不取消，交付/返修计数保留。
        this.options.local.setEnabled(localScope, actor, false);
      } else {
        this.options.local.setEnabled(localScope, actor, true);
        await this.options.local.waitForScan(localScope);
        await this.options.local.tick(localScope, true);
      }
      await this.ack(leaseId, command.commandId, 'applied');
      return { commandId: command.commandId, type: command.type, status: 'applied' };
    } catch (error) {
      const detail = message(error).slice(0, 1000);
      await this.ack(leaseId, command.commandId, 'failed', detail).catch(() => undefined);
      return { commandId: command.commandId, type: command.type, status: 'failed' };
    }
  }

  private async ack(leaseId: string, commandId: string, status: 'applied' | 'failed', detail?: string) {
    try {
      return await this.request(`/leases/${encodeURIComponent(leaseId)}/commands/${encodeURIComponent(commandId)}/ack`, {
        method: 'POST',
        body: JSON.stringify({ status, ...(detail ? { detail } : {}) }),
      });
    } catch (error) {
      // 命令被更晚的 pause 取代或已被确认属于正常收敛，不把旧 ack 当成执行失败重试。
      if (error instanceof PatrolCloudError && error.status === 409 &&
        ['COMMAND_SUPERSEDED', 'COMMAND_NOT_CLAIMED'].includes(error.code ?? '')) return null;
      throw error;
    }
  }

  private async request<T = unknown>(path: string, init: { method: string; body?: string }): Promise<T> {
    const response = await this.fetchImpl(`${this.options.baseUrl.replace(/\/+$/, '')}/api/automation/patrol/${encodeURIComponent(this.options.scope)}${path}`, {
      method: init.method,
      headers: {
        'content-type': 'application/json',
        'x-daex-device-token': this.options.token,
      },
      body: init.body,
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    const text = await response.text();
    let body: unknown = null;
    if (text.trim()) {
      try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 500) }; }
    }
    if (!response.ok) throw new PatrolCloudError(response.status, body);
    return body as T;
  }

  private logError(error: unknown) {
    this.options.logger?.(`轮巡云端同步失败：${message(error)}`);
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
