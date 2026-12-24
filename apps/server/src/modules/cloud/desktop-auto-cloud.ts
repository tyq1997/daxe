import { executionError } from '../automation-patrol/mobile-execution.ts';
import type { NativeChatSettings } from '@daex/adapters';
/**
 * TAN-11183：桌面登录后自动入云。
 *
 * 内置 server 在桌面运行环境里发现有效云端 JWT 与已映射团队后：
 * 1. 用 TAN-11181 自动注册接口配对设备，设备凭据只写主进程加密存储；
 * 2. 建立 `/api/devices/tunnel` WSS 长连接，断网指数退避，4001 立即停止；
 * 3. 把本地已配置智能体（名称/类型/状态/模型）随心跳同步到云端；
 * 4. 在隧道在线后，为当前团队所有已启用且支持的智能体启动 TAN-11182 云桥，
 *    智能体变更时防抖重同步并热更新桥接循环。
 *
 * 这里绝不把 deviceToken 写日志或放进 URL；云端请求只经 CloudTokenManager
 * 或设备凭据头。
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { assertCwdAllowed, resolveAgentAccess } from '@daex/core';
import { DeviceTunnel, type LocalAgentSnapshot, type TunnelStatus } from '@daex/device-agent';
import type { DbHandle } from '../../db/client.ts';
import type { CloudTokenManager } from '../auth/cloud-session.ts';
import { CloudSessionError } from '../auth/cloud-session.ts';
import { subscribeAgentChanges } from '../agents/change-events.ts';
import {
  startCloudBridge,
  type CloudBridgeProviderFactory,
  steerCloudTurn,
} from '../chat/cloud-bridge.ts';
import { CloudBridgeHttpError } from '../chat/cloud-bridge-client.ts';
import { chatBridgeReady, formatRemoteModelDisplay } from '../chat/remote-chat.ts';
import type { DeviceCredentialBridge, DeviceCredentialRecord } from './device-credentials.ts';

const BRIDGE_AGENT_KINDS = new Set([
  'dsh',
  'workbuddy',
  'codex',
  'antigravity',
  'external',
]);
const SNAPSHOT_AGENT_KINDS = new Set([
  'dsh',
  'workbuddy',
  'codex',
  'claude',
  'gemini',
  'coze',
  'antigravity',
  'external',
]);
const INSTALL_ID_STATE_KEY = 'desktop_install_id';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export type DesktopCloudState =
  | 'disabled'
  | 'waiting-session'
  | 'waiting-team'
  | 'registering'
  | 'connecting'
  | 'online'
  | 'offline'
  | 'revoked'
  | 'error';

export interface DesktopCloudAgentView {
  agentId: string;
  name: string;
  adapterType: string;
  status: string;
  enabled: boolean;
  models: string[];
  defaultModel: string | null;
  bridge: 'running' | 'skipped' | 'failed';
  detail?: string;
}

export interface DesktopCloudStatusView {
  enabled: boolean;
  state: DesktopCloudState;
  reauthRequired: boolean;
  revoked: boolean;
  deviceId: string | null;
  localTeamId: string | null;
  cloudTeamId: string | null;
  tunnelStatus: TunnelStatus | 'stopped';
  credentialsStored: boolean;
  syncedAgents: number;
  bridges: number;
  agents: DesktopCloudAgentView[];
  lastError: string | null;
  lastAttemptAt: string | null;
}

export interface DesktopCloudTunnel {
  send?(message: object): boolean;
  connect(): void;
  stop(): void;
  sendHeartbeat(): void;
  refreshLocalAgentSnapshot?(): void;
  currentStatus(): TunnelStatus;
}

export interface DesktopCloudManagerOptions {
  execution?: (team: string, action: unknown) => Promise<unknown>;
  desktopAccounts?: import('../chat/desktop-chat-provider.ts').DesktopAccountContext;
  desktopDevices?: (team: string) => ReturnType<typeof import('../agents/my-devices.ts').listMyDevices>;
  patrolRows?: (team: string) => ReturnType<typeof import('../automation-patrol/desktop-overview.ts').desktopRows>;
  db: () => DbHandle;
  session: CloudTokenManager;
  credentials: DeviceCredentialBridge;
  cloudOrigin: string;
  version?: string;
  deviceName?: string;
  fetchImpl?: typeof fetch;
  providerFactory?: CloudBridgeProviderFactory;
  tunnelFactory?: (options: ConstructorParameters<typeof DeviceTunnel>[0]) => DesktopCloudTunnel;
  now?: () => number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  reconcileMs?: number;
  agentDebounceMs?: number;
  validateMs?: number;
  bridgePollMs?: number;
  /** 只接收脱敏事件名与字段；绝不传 token。 */
  log?: (event: string, fields?: Record<string, string | number | boolean | null>) => void;
}

interface AgentRow {
  id: string;
  name: string;
  adapterType: string;
  teamId: string | null;
  enabled: number;
  health: string;
  connectionState: string;
  modelRef: string | null;
  availableModels: string;
  cwd: string | null;
  adapterConfig: string;
  localAgentId: string | null;
}

interface TeamMapping {
  localTeamId: string;
  cloudTeamId: string;
  name: string;
  key: string;
}

interface BridgeHandle {
  agentId: string;
  signature: string;
  stop(): void;
}

interface BridgeDiagnostic {
  state: 'running' | 'skipped' | 'failed';
  detail?: string;
}

function normalizeOrigin(raw: string): string {
  const url = new URL(raw.trim());
  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username ||
    url.password
  ) {
    throw new Error('云端地址需要 HTTPS 或无凭据的 HTTP 回环地址');
  }
  if (url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error('非回环云端地址必须使用 HTTPS');
  }
  return url.toString().replace(/\/+$/, '');
}

function toWsOrigin(origin: string): string {
  return origin.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
}

function parseStringArray(raw: string | null | undefined): string[] {
  if (!raw?.trim()) return [];
  try {
    const value = JSON.parse(raw) as unknown;
    return Array.isArray(value)
      ? value.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
      : [];
  } catch {
    return [];
  }
}

function safeError(error: unknown): string {
  if (error instanceof CloudSessionError) return error.code;
  if (error instanceof CloudBridgeHttpError) return `${error.code}:${error.status}`;
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, ' ').slice(0, 200) || 'UNKNOWN';
}

/**
 * 桌面云接入管理器。
 *
 * `start()` 轻量启动（不阻塞 server ready）；配对/隧道/桥接都在后台完成。
 */
export class DesktopCloudManager {
  private readonly options: DesktopCloudManagerOptions;
  private readonly origin: string;
  private readonly now: () => number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly reconcileMs: number;
  private readonly agentDebounceMs: number;
  private readonly validateMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly version: string;
  private readonly deviceName: string;

  private enabled = true;
  private started = false;
  private stopped = false;
  private enrolling = false;
  private revoked = false;
  private state: DesktopCloudState = 'waiting-session';
  private lastError: string | null = null;
  private lastAttemptAt: string | null = null;
  private retryCount = 0;
  private credential: DeviceCredentialRecord | null = null;
  private credentialVersion = 0;
  private mapping: TeamMapping | null = null;
  private tunnel: DesktopCloudTunnel | null = null;
  private tunnelStatus: TunnelStatus | 'stopped' = 'stopped';
  private readonly bridges = new Map<string, BridgeHandle>();
  private readonly diagnostics = new Map<string, BridgeDiagnostic>();
  private enrollTimer: ReturnType<typeof setTimeout> | undefined;
  private reconcileTimer: ReturnType<typeof setInterval> | undefined;
  private validateTimer: ReturnType<typeof setInterval> | undefined;
  private agentDebounce: ReturnType<typeof setTimeout> | undefined;
  private unsubscribeAgentChanges: (() => void) | undefined;
  private unsubscribeSession: (() => void) | undefined;

  constructor(options: DesktopCloudManagerOptions) {
    this.options = options;
    this.origin = normalizeOrigin(options.cloudOrigin);
    this.now = options.now ?? (() => Date.now());
    this.retryBaseMs = Math.max(250, options.retryBaseMs ?? 1_000);
    this.retryMaxMs = Math.max(this.retryBaseMs, options.retryMaxMs ?? 30_000);
    this.reconcileMs = Math.max(500, options.reconcileMs ?? 5_000);
    this.agentDebounceMs = Math.max(20, options.agentDebounceMs ?? 500);
    this.validateMs = Math.max(5_000, options.validateMs ?? 30_000);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.version = options.version?.trim() || 'desktop';
    this.deviceName = options.deviceName?.trim() || `Daxe 桌面 (${hostname()})`;
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.unsubscribeAgentChanges = subscribeAgentChanges(() => this.scheduleAgentReconcile());
    this.unsubscribeSession = this.options.session.subscribe?.((event) => {
      if (event === 'saved') {
        if (!this.enabled || this.stopped || this.revoked) return;
        this.retryCount = 0;
        this.lastError = null;
        this.clearEnrollTimer();
        void this.ensureEnrolled(true);
      } else {
        this.clearEnrollTimer();
        this.stopBridges();
        this.stopTunnel();
        this.mapping = null;
        this.lastError = 'REAUTH_REQUIRED';
        this.setState('waiting-session');
      }
    });
    this.reconcileTimer = setInterval(() => {
      if (this.state === 'online') void this.reconcileBridges('periodic');
    }, this.reconcileMs);
    this.reconcileTimer.unref?.();
    this.validateTimer = setInterval(() => {
      if (this.enabled && this.state === 'online' && this.credential) {
        void this.validateCurrentCredential('periodic');
      }
    }, this.validateMs);
    this.validateTimer.unref?.();
    void this.ensureEnrolled();
  }

  stop(): void {
    this.stopped = true;
    this.enabled = false;
    this.clearEnrollTimer();
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    if (this.validateTimer) clearInterval(this.validateTimer);
    if (this.agentDebounce) clearTimeout(this.agentDebounce);
    this.reconcileTimer = undefined;
    this.validateTimer = undefined;
    this.agentDebounce = undefined;
    this.unsubscribeAgentChanges?.();
    this.unsubscribeAgentChanges = undefined;
    this.unsubscribeSession?.();
    this.unsubscribeSession = undefined;
    this.stopBridges();
    this.stopTunnel();
    this.state = 'disabled';
  }

  /** 用户关闭/重新启用自动入云；关闭时保留已加密的设备凭据。 */
  async setEnabled(enabled: boolean): Promise<DesktopCloudStatusView> {
    if (!enabled) {
      this.enabled = false;
      this.clearEnrollTimer();
      this.stopBridges();
      this.stopTunnel();
      this.state = 'disabled';
      return this.status();
    }
    if (this.stopped) return this.status();
    this.enabled = true;
    if (this.revoked) {
      return this.reconnect();
    }
    if (this.state === 'disabled' || this.state === 'error' || this.state === 'offline') {
      this.retryCount = 0;
      this.lastError = null;
      void this.ensureEnrolled(true);
    }
    return this.status();
  }

  /**
   * 一键重连。被吊销后必须换新的 installId，否则云端会按 revoked 设备 409 拒绝；
   * 普通断线只用现有加密凭据重连。
   */
  async reconnect(): Promise<DesktopCloudStatusView> {
    if (this.stopped) return this.status();
    const wasRevoked = this.revoked;
    this.revoked = false;
    this.enabled = true;
    this.retryCount = 0;
    this.lastError = null;
    this.clearEnrollTimer();
    this.stopBridges();
    this.stopTunnel();
    if (wasRevoked) {
      this.rotateInstallId();
      this.credential = null;
      await this.options.credentials.clear().catch(() => undefined);
    }
    await this.ensureEnrolled(true);
    return this.status();
  }

  status(): DesktopCloudStatusView {
    const agents: DesktopCloudAgentView[] = [];
    try {
      for (const row of this.listAgents()) {
        const diagnostic = this.diagnostics.get(row.id);
        agents.push({
          agentId: row.id,
          name: row.name,
          adapterType: row.adapterType,
          status: this.agentStatus(row),
          enabled: Boolean(row.enabled),
          models: parseStringArray(row.availableModels),
          defaultModel: row.modelRef,
          bridge: diagnostic?.state ?? 'skipped',
          ...(diagnostic?.detail ? { detail: diagnostic.detail } : {}),
        });
      }
    } catch {
      // 启动早期数据库尚未就绪时返回空清单。
    }
    return {
      enabled: this.enabled,
      state: this.state,
      reauthRequired: this.state === 'waiting-session' && this.lastError === 'REAUTH_REQUIRED',
      revoked: this.revoked,
      deviceId: this.credential?.deviceId ?? null,
      localTeamId: this.mapping?.localTeamId ?? null,
      cloudTeamId: this.mapping?.cloudTeamId ?? null,
      tunnelStatus: this.tunnelStatus,
      credentialsStored: Boolean(this.credential),
      syncedAgents: this.enabled && this.tunnelStatus === 'online' ? agents.length : 0,
      bridges: this.bridges.size,
      agents,
      lastError: this.lastError,
      lastAttemptAt: this.lastAttemptAt,
    };
  }

  private log(event: string, fields?: Record<string, string | number | boolean | null>): void {
    try {
      this.options.log?.(event, fields);
    } catch {
      // 日志失败不影响接入。
    }
  }

  private setState(state: DesktopCloudState): void {
    if (this.state === state) return;
    this.state = state;
    this.log('state', { state });
  }

  private clearEnrollTimer(): void {
    if (this.enrollTimer) clearTimeout(this.enrollTimer);
    this.enrollTimer = undefined;
  }

  private scheduleEnroll(delay?: number): void {
    if (this.stopped || !this.enabled || this.revoked || this.enrollTimer) return;
    const backoff = Math.min(this.retryMaxMs, this.retryBaseMs * 2 ** Math.min(this.retryCount, 5));
    this.retryCount += 1;
    this.enrollTimer = setTimeout(() => {
      this.enrollTimer = undefined;
      void this.ensureEnrolled();
    }, delay ?? backoff);
    this.enrollTimer.unref?.();
  }

  private async ensureEnrolled(force = false): Promise<void> {
    if (this.stopped || !this.enabled || this.enrolling) return;
    if (this.revoked && !force) return;
    if (!force && this.state === 'online' && this.tunnel) return;
    this.enrolling = true;
    this.lastAttemptAt = new Date(this.now()).toISOString();
    try {
      if (!this.mapping) {
        this.mapping = this.resolveTeamMapping();
        if (!this.mapping) {
          this.setState('waiting-team');
          this.log('team_mapping_missing');
          this.scheduleEnroll();
          return;
        }
      }

      const credential = this.credential ?? (await this.options.credentials.load());
      if (this.stopped || !this.enabled) return;
      if (credential && await this.credentialUsable(credential)) {
        if (this.stopped || !this.enabled) return;
        this.credential = credential;
        this.log('credential_reused', { deviceId: credential.deviceId });
        this.connectTunnel(credential);
        return;
      }
      if (this.stopped || !this.enabled) return;
      if (credential) {
        await this.options.credentials.clear().catch(() => undefined);
        this.credential = null;
      }

      const accessToken = await this.options.session.getAccessToken();
      if (this.stopped || !this.enabled) return;
      if (!accessToken) {
        this.setState('waiting-session');
        this.scheduleEnroll();
        return;
      }

      this.setState('registering');
      const installId = this.installId();
      const response = await this.fetchImpl(`${this.origin}/api/devices/register`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'x-daex-team': this.mapping.cloudTeamId,
          'content-type': 'application/json',
          'cache-control': 'no-store',
        },
        body: JSON.stringify({
          installId,
          fingerprint: installId,
          name: this.deviceName,
          version: this.version,
          teamId: this.mapping.cloudTeamId,
        }),
        signal: AbortSignal.timeout(15_000),
      });
      const body = await response.json().catch(() => null) as {
        device?: { id?: unknown; teamId?: unknown };
        deviceToken?: unknown;
        token?: unknown;
        error?: { code?: unknown; message?: unknown };
      } | null;
      if (response.status === 409) {
        await this.handleRevoked('register-conflict');
        return;
      }
      if (!response.ok) {
        const code = typeof body?.error?.code === 'string' ? body.error.code : `HTTP_${response.status}`;
        if (response.status === 401 || code === 'REVOKED' || code === 'UNAUTHORIZED') {
          throw new CloudSessionError('REAUTH_REQUIRED', '云端登录已失效，请重新登录', 401);
        }
        throw new Error(code);
      }
      const deviceId = typeof body?.device?.id === 'string' ? body.device.id : '';
      const deviceToken =
        typeof body?.deviceToken === 'string'
          ? body.deviceToken
          : typeof body?.token === 'string'
            ? body.token
            : '';
      if (!deviceId || !deviceToken) throw new Error('register-response-invalid');
      const record: DeviceCredentialRecord = {
        deviceId,
        deviceToken,
        teamId: this.mapping.cloudTeamId,
        cloudOrigin: this.origin,
      };
      await this.options.credentials.save(record);
      if (this.stopped || !this.enabled) return;
      this.credential = record;
      this.credentialVersion += 1;
      this.retryCount = 0;
      this.log('device_registered', { deviceId });
      this.connectTunnel(record);
    } catch (error) {
      this.lastError = safeError(error);
      if (error instanceof CloudSessionError) {
        this.setState('waiting-session');
        this.log('session_unavailable', { code: error.code });
      } else {
        this.setState('error');
        this.log('enroll_failed', { code: this.lastError });
      }
      this.scheduleEnroll();
    } finally {
      this.enrolling = false;
    }
  }

  private async credentialUsable(credential: DeviceCredentialRecord): Promise<boolean> {
    if (!credential.teamId || credential.teamId !== this.mapping?.cloudTeamId) return false;
    if (credential.cloudOrigin) {
      try {
        if (normalizeOrigin(credential.cloudOrigin) !== this.origin) return false;
      } catch {
        return false;
      }
    }
    try {
      const response = await this.fetchImpl(`${this.origin}/api/devices/tunnel-ticket`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${credential.deviceToken}`,
          'cache-control': 'no-store',
        },
        signal: AbortSignal.timeout(10_000),
      });
      if (response.ok) return true;
      if (response.status === 401 || response.status === 403) return false;
      // 5xx/网络以外的异常不丢凭据，交给隧道重连判定。
      return true;
    } catch {
      return true;
    }
  }

  private connectTunnel(credential: DeviceCredentialRecord): void {
    if (this.stopped || !this.enabled) return;
    this.stopTunnel();
    this.setState('connecting');
    const factory =
      this.options.tunnelFactory ??
      ((tunnelOptions) => new DeviceTunnel(tunnelOptions));
    const tunnel = factory({
      serverUrl: toWsOrigin(this.origin),
      token: credential.deviceToken,
      version: this.version,
      localAgentSnapshot: () => this.localAgentSnapshot(),
      localAgentSnapshotMs: 5_000,
      onMessage: message => {
        const mapping = this.mapping;
        const requestId = message['requestId'];
        if (this.tunnel !== tunnel || this.stopped || this.revoked || !mapping || !this.options.execution ||
            message['type'] !== 'execution.request' || typeof requestId !== 'string' ||
            message['teamId'] !== mapping.cloudTeamId) return;
        const respond = (body: object) => {
          if (this.tunnel === tunnel) tunnel.send?.({ type: 'execution.result', requestId, ...body });
        };
        const action = message['action'] as { op?: string } & Parameters<typeof steerCloudTurn>[2];
        const response = action?.op === 'steer'
          ? steerCloudTurn(this.options.db(), mapping.cloudTeamId, action)
          : this.options.execution(mapping.localTeamId, action);
        void response.then(async result => {
          if (action.op === 'create-patrol') {
            this.patrolPushAt = 0;
            await this.pushPatrolRows();
          }
          respond({ result });
          if (['state', 'answer', 'resolve'].includes(String((message['action'] as {op?: string})?.op))) {
            this.patrolPushAt = 0;
            void this.pushPatrolRows();
          }
        }, error => respond({ error: executionError(error) }));
      },
      onStatus: (status) => this.onTunnelStatus(status),
      log: (message) => this.log('tunnel_log', { message: message.slice(0, 160) }),
    });
    this.tunnel = tunnel;
    tunnel.connect();
  }

  private onTunnelStatus(status: TunnelStatus): void {
    if (status === 'idle') {
      this.tunnelStatus = 'stopped';
      return;
    }
    this.tunnelStatus = status;
    if (status === 'online') {
      // 每个 heartbeat.ack 都会回调 online；只有首次上线才触发重排，避免心跳自激。
      if (this.state === 'online') return;
      this.setState('online');
      this.lastError = null;
      this.retryCount = 0;
      this.log('tunnel_online');
      void this.reconcileBridges('tunnel-online');
      return;
    }
    if (status === 'revoked') {
      void this.handleRevoked('ws-4001');
      return;
    }
    if (status === 'offline') {
      this.setState('offline');
      this.stopBridges();
      for (const id of this.diagnostics.keys()) {
        this.diagnostics.set(id, { state: 'skipped', detail: '隧道离线，桥接暂停' });
      }
      this.log('tunnel_offline');
    }
  }

  private stopTunnel(): void {
    const tunnel = this.tunnel;
    this.tunnel = null;
    this.tunnelStatus = 'stopped';
    if (this.state === 'online') this.setState('offline');
    try {
      tunnel?.stop();
    } catch {
      // 已断开。
    }
  }

  private async handleRevoked(reason: string): Promise<void> {
    if (this.revoked) return;
    this.revoked = true;
    this.enabled = false;
    this.clearEnrollTimer();
    this.stopBridges();
    this.stopTunnel();
    this.credential = null;
    this.setState('revoked');
    this.lastError = reason;
    for (const id of this.diagnostics.keys()) {
      this.diagnostics.set(id, { state: 'skipped', detail: '设备已被吊销' });
    }
    this.log('device_revoked', { reason });
    await this.options.credentials.clear().catch(() => undefined);
  }

  private async validateCurrentCredential(reason: string): Promise<void> {
    const credential = this.credential;
    if (!credential || this.revoked) return;
    // 云端会话被退出/撤销后不再保留隧道与桥接；设备凭据留给重新登录复用。
    const sessionStatus = await this.options.session.status().catch(() => null);
    if (sessionStatus && !sessionStatus.active) {
      this.stopBridges();
      this.stopTunnel();
      this.setState('waiting-session');
      this.log('session_inactive', { reason });
      this.scheduleEnroll();
      return;
    }
    if (await this.credentialUsable(credential)) return;
    this.log('credential_rejected', { reason });
    await this.handleRevoked('api-401');
  }

  private scheduleAgentReconcile(): void {
    if (this.stopped || !this.enabled || this.revoked) return;
    if (this.agentDebounce) clearTimeout(this.agentDebounce);
    this.agentDebounce = setTimeout(() => {
      this.agentDebounce = undefined;
      if (this.state !== 'online') return;
      void this.reconcileBridges('agent-change');
    }, this.agentDebounceMs);
    this.agentDebounce.unref?.();
  }

  private readonly catalogs = new Map<string, NativeChatSettings>();
  private patrolPushAt = 0;
  private async pushPatrolRows(): Promise<void> {
    if (!this.mapping || !this.credential || !this.options.patrolRows || Date.now() < this.patrolPushAt) return;
    this.patrolPushAt = Date.now() + 10_000;
    try {
      const items = this.options.patrolRows(this.mapping.localTeamId);
      const response = await this.fetchImpl(`${this.origin}/api/automation/patrol-desktop`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-daex-device-token': this.credential.deviceToken },
        body: JSON.stringify({ teamId: this.mapping.cloudTeamId, items }),
        signal: AbortSignal.timeout(12_000),
      });
      if (!response.ok) this.log('patrol_snapshot_rejected', { status: response.status });
    } catch (error) {
      this.patrolPushAt = Date.now() + 5_000;
      this.log('patrol_snapshot_failed', { code: safeError(error) });
    }
  }

  private async reconcileBridges(trigger: string): Promise<void> {
    if (this.stopped || !this.enabled || this.revoked || this.state !== 'online') return;
    if (!this.credential || !this.mapping) return;
    void this.pushPatrolRows();
    const cloudAgentIds = await this.loadCloudAgentIds();
    if (!cloudAgentIds) {
      this.log('cloud_agents_unavailable');
      return;
    }
    const rows = this.listAgents().filter(
      (row) => Boolean(row.enabled) && BRIDGE_AGENT_KINDS.has(row.adapterType.toLowerCase()),
    );
    const active = new Set<string>();
    for (const row of rows) {
      active.add(row.id);
      const cwd = this.resolveCwd(row);
      if (!cwd.ok) {
        this.diagnostics.set(row.id, { state: 'skipped', detail: cwd.detail });
        if (this.bridges.has(row.id)) {
          this.bridges.get(row.id)!.stop();
          this.bridges.delete(row.id);
        }
        continue;
      }
      const localAgentId = row.localAgentId?.trim() || row.id;
      const cloudAgentId =
        cloudAgentIds.get(localAgentId) ?? cloudAgentIds.get(row.id) ?? '';
      if (!cloudAgentId) {
        this.diagnostics.set(row.id, {
          state: 'skipped',
          detail: '云端尚未完成该智能体的设备登记',
        });
        const stale = this.bridges.get(row.id);
        stale?.stop();
        this.bridges.delete(row.id);
        continue;
      }
      const signature = [
        row.adapterType.toLowerCase(),
        cwd.path,
        row.modelRef ?? '',
        this.mapping.cloudTeamId,
        cloudAgentId,
        String(this.credentialVersion),
      ].join('|');
      const current = this.bridges.get(row.id);
      if (current?.signature === signature) continue;
      current?.stop();
      this.bridges.delete(row.id);
      try {
        this.catalogs.delete(row.id);
        const stop = startCloudBridge({
          db: this.options.db(),
          env: {
            DAEX_CHAT_CLOUD_URL: this.origin,
            DAEX_CHAT_DEVICE_TOKEN: this.credential.deviceToken,
            DAEX_CHAT_TEAM_ID: this.mapping.cloudTeamId,
            DAEX_CHAT_AGENT_ID: row.id,
            DAEX_CHAT_CWD: cwd.path,
          },
          warn: (warning) => this.log('bridge_warn', { agentId: row.id, warning }),
          agentId: cloudAgentId,
          syncManual: true,
          desktopAccounts: this.options.desktopAccounts,
          onCatalog: catalog => {
            this.catalogs.set(row.id, catalog);
            this.tunnel?.refreshLocalAgentSnapshot?.();
          },
          onError: (error) => {
            this.log('bridge_error', {
              agentId: row.id,
              code: safeError(error),
            });
            if (
              error instanceof CloudBridgeHttpError &&
              (error.status === 401 || error.status === 403 || error.code === 'REVOKED')
            ) {
              void this.validateCurrentCredential('bridge-401');
            }
          },
          ...(this.options.providerFactory
            ? { providerFactory: this.options.providerFactory }
            : {}),
          ...(this.options.bridgePollMs
            ? { pollIntervalMs: this.options.bridgePollMs }
            : {}),
        });
        this.bridges.set(row.id, { agentId: row.id, signature, stop });
        this.diagnostics.set(row.id, { state: 'running' });
        this.log('bridge_started', { agentId: row.id, trigger });
      } catch (error) {
        const detail = safeError(error);
        this.diagnostics.set(row.id, { state: 'failed', detail });
        this.log('bridge_failed', { agentId: row.id, code: detail });
      }
    }
    for (const [agentId, bridge] of this.bridges) {
      if (active.has(agentId)) continue;
      bridge.stop();
      this.bridges.delete(agentId);
      this.diagnostics.delete(agentId);
    }
    // 桥接状态变化后立即刷新本机清单，让云端 chatBridgeReady/状态同步。
    this.tunnel?.refreshLocalAgentSnapshot?.();
  }

  /** 云端设备智能体 ID 由 TAN-11181 upsert 生成，必须用云端 ID 发起桥接领取。 */
  private async loadCloudAgentIds(): Promise<Map<string, string> | null> {
    if (!this.credential || !this.mapping) return null;
    try {
      const accessToken = await this.options.session.getAccessToken();
      if (this.stopped || !this.enabled) return null;
      const params = new URLSearchParams({
        deviceId: this.credential.deviceId,
        teamId: this.mapping.cloudTeamId,
      });
      const response = await this.fetchImpl(
        `${this.origin}/api/agents/status?${params.toString()}`,
        {
          method: 'GET',
          headers: {
            authorization: `Bearer ${accessToken}`,
            'x-daex-team': this.mapping.cloudTeamId,
            'cache-control': 'no-store',
          },
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (!response.ok) {
        this.log('cloud_agents_http_error', { status: response.status });
        return null;
      }
      const body = (await response.json().catch(() => null)) as {
        items?: Array<{
          agentId?: unknown;
          id?: unknown;
          localAgentId?: unknown;
          name?: unknown;
        }>;
      } | null;
      const map = new Map<string, string>();
      for (const item of body?.items ?? []) {
        const agentId =
          typeof item.agentId === 'string'
            ? item.agentId
            : typeof item.id === 'string'
              ? item.id
              : '';
        const localAgentId =
          typeof item.localAgentId === 'string' ? item.localAgentId : '';
        if (agentId && localAgentId) map.set(localAgentId, agentId);
      }
      return map;
    } catch (error) {
      this.log('cloud_agents_error', { code: safeError(error) });
      return null;
    }
  }

  private stopBridges(): void {
    for (const bridge of this.bridges.values()) {
      try {
        bridge.stop();
      } catch {
        // 已停止。
      }
    }
    this.bridges.clear();
    this.catalogs.clear();
    this.patrolPushAt = 0;
  }

  private resolveCwd(row: AgentRow): { ok: true; path: string } | { ok: false; detail: string } {
    const candidate = row.cwd?.trim();
    if (candidate && !isAbsolute(candidate)) {
      return { ok: false, detail: '工作目录必须是绝对路径' };
    }
    let allowedDirs: readonly string[] = [];
    try {
      allowedDirs =
        resolveAgentAccess(row.adapterType, this.parseJson(row.adapterConfig))?.allowedDirs ?? [];
    } catch (error) {
      return { ok: false, detail: `接入配置无效：${safeError(error)}` };
    }
    const path =
      candidate ||
      allowedDirs.find((dir) => isAbsolute(dir)) ||
      (allowedDirs.length === 0
        ? join(dirname(this.options.db().path), 'agent-chat')
        : undefined);
    if (!path) return { ok: false, detail: '工作目录缺失：未配置 cwd 且没有授权的 allowedDirs' };
    try {
      if (candidate) assertCwdAllowed(path, [resolve(candidate)]);
      assertCwdAllowed(path, allowedDirs);
      mkdirSync(path, { recursive: true });
      return { ok: true, path };
    } catch (error) {
      return { ok: false, detail: `工作目录未授权：${safeError(error)}` };
    }
  }

  private localAgentSnapshot(): LocalAgentSnapshot[] {
    const cloudTeamId = this.mapping?.cloudTeamId;
    if (!cloudTeamId) return [];
    const groups = this.options.desktopDevices?.(this.mapping!.localTeamId) ?? [];
    const devices = new Map(groups.flatMap(group => group.agents.map(agent => [agent.id, { group, agent }] as const)));
    return this.listAgents().filter((row) =>
      SNAPSHOT_AGENT_KINDS.has(row.adapterType.toLowerCase()),
    ).map((row) => {
      const diagnostic = this.diagnostics.get(row.id);
      const kind = row.adapterType.toLowerCase();
      const enabled = Boolean(row.enabled);
      const device = devices.get(row.id);
      const catalog = this.catalogs.get(row.id);
      const models: NativeChatSettings['models'] = catalog?.models.length ? catalog.models : parseStringArray(row.availableModels)
        .map(id => ({ id, label: id, efforts: [] }));
      const defaultModel = [catalog?.currentModel, catalog?.defaultModel, row.modelRef]
        .find(id => id && models.some(m => m.id === id));
      return {
        ...(device ? { desktop: {
          key: device.group.key, name: device.group.name, isLocal: device.group.isLocal,
          online: device.agent.online, models: models.map(m => ({
            id: m.id, ...formatRemoteModelDisplay(m.id, m.label, m.group),
            efforts: m.efforts.map(e => ({ id: e.id, label: e.label })),
            ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
          })), defaultModel,
        } } : {}),
        localAgentId: row.localAgentId?.trim() || row.id,
        name: row.name,
        adapterType: row.adapterType,
        teamId: cloudTeamId,
        enabled,
        status: this.agentStatus(row),
        models: models.map(m => m.id),
        defaultModel: catalog?.models.length ? defaultModel ?? null : row.modelRef,
        chatBridgeReady:
          enabled &&
          diagnostic?.state === 'running' &&
          (kind !== 'external' || chatBridgeReady(this.options.db(), row.id)),
      };
    });
  }

  private agentStatus(row: AgentRow): string {
    if (!row.enabled) return 'paused';
    const health = row.health.toLowerCase();
    if (
      health === 'missing' ||
      health === 'unauthenticated' ||
      health === 'error' ||
      health === 'offline' ||
      row.connectionState.toLowerCase() === 'offline'
    ) {
      return 'offline';
    }
    return 'ok';
  }

  private listAgents(): AgentRow[] {
    const mapping = this.mapping;
    if (!mapping) return [];
    return this.options
      .db()
      .sqlite.prepare(
        `SELECT id, name, adapter_type AS adapterType, team_id AS teamId, enabled, health,
                connection_state AS connectionState, model_ref AS modelRef,
                available_models AS availableModels, cwd, adapter_config AS adapterConfig,
                local_agent_id AS localAgentId
           FROM agents
          WHERE team_id = ? OR team_id IS NULL
          ORDER BY created_at, id`,
      )
      .all(mapping.localTeamId) as AgentRow[];
  }

  private resolveTeamMapping(): TeamMapping | null {
    const sqlite = this.options.db().sqlite;
    const rows = sqlite
      .prepare(
        `SELECT t.id AS localTeamId, t.name AS name, t.key AS key,
                m.cloud_id AS cloudTeamId
           FROM teams t
           JOIN sync_id_map m
             ON m.team_id = t.id AND m.entity_type = 'team' AND m.local_id = t.id
          WHERE m.cloud_id IS NOT NULL AND m.cloud_id <> ''
          ORDER BY t.created_at, t.id`,
      )
      .all() as TeamMapping[];
    if (rows.length === 0) return null;
    // 优先选择有可桥接智能体的团队，避免多团队桌面把设备绑到空团队。
    let best: TeamMapping | undefined;
    let bestCount = -1;
    for (const row of rows) {
      const count = (
        sqlite
          .prepare(
            `SELECT COUNT(*) AS n FROM agents
              WHERE (team_id = ? OR team_id IS NULL) AND enabled = 1
                AND lower(adapter_type) IN ('dsh','workbuddy','codex','antigravity','external')`,
          )
          .get(row.localTeamId) as { n: number }
      ).n;
      if (count > bestCount) {
        best = row;
        bestCount = count;
      }
    }
    return best ?? rows[0] ?? null;
  }

  private installId(): string {
    const sqlite = this.options.db().sqlite;
    const row = sqlite
      .prepare('SELECT value FROM sync_worker_state WHERE key = ?')
      .get(INSTALL_ID_STATE_KEY) as { value: string } | undefined;
    if (row?.value && row.value.length >= 8) return row.value;
    const value = randomUUID();
    this.writeInstallId(value);
    return value;
  }

  private rotateInstallId(): void {
    this.writeInstallId(randomUUID());
  }

  private writeInstallId(value: string): void {
    this.options
      .db()
      .sqlite.prepare(
        `INSERT INTO sync_worker_state (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(INSTALL_ID_STATE_KEY, value, new Date(this.now()).toISOString());
  }

  private parseJson(raw: string | null): unknown {
    if (!raw?.trim()) return {};
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return {};
    }
  }
}
