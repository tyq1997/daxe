import { desktopAgentIds, recordDesktopDirectory } from './desktop-directory.ts';
/**
 * 设备注册/配对与在线租约（M8-1 / AND-4）：
 *
 * - 设备身份：客户端生成密钥对，只上传公钥；服务端算 fingerprint 并签发一次性 device token；
 * - 配对码：8 位 base32（去除易混淆字符），5 分钟过期、一次性；消费与设备写入同事务；
 * - 连接：隧道建立时写 device_leases（connection_id + connected_at），心跳续租；
 * - 心跳与连接分开：connection 只表示当前服务端接受的隧道；heartbeat 只更新 last_heartbeat_at/expires_at；
 * - 状态：revoked > 有效租约 online > offline；进程重启后由 recoverOrphanedLeases 清理孤儿租约；
 * - 智能体能力：PC 经隧道上报本机 Agent 快照（状态/模型/登录/版本），按 owner/team/device/agent 落库；
 * - 吊销：立即置 revoked、断开租约并清空能力快照的在线标记（隧道由 registry 负责断开）。
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';
import { resolvePlatformId } from '@daex/core';
import { z } from 'zod';
import { canonicalMcpPlatform } from '../agent-connections/mcp-platforms.ts';
import { recordUserDailyActivity } from '../auth/activity.ts';

const HostSample = z
  .object({
    cores: z.number().int().positive(),
    totalMiB: z.number().int().positive(),
    freeMiB: z.number().int().nonnegative(),
    busy: z.number().min(0).max(1),
  })
  .refine((m) => m.freeMiB <= m.totalMiB);

export type DeviceStatus = 'offline' | 'online' | 'revoked';
export type DeviceConnectionState = 'connected' | 'disconnected';

export interface DeviceView {
  id: string;
  name: string;
  fingerprint: string;
  status: DeviceStatus;
  latencyMs: number | null;
  version: string | null;
  pairedAt: string;
  lastSeenAt: string | null;
  revokedAt: string | null;
  /** 管理归属（dashboard token → 'dashboard'；用户 JWT → user id）。 */
  ownerId: string | null;
  /** 团队归属（个人设备为 null）。 */
  teamId: string | null;
  /** 隧道连接状态；与心跳分开记录。 */
  connectionState: DeviceConnectionState;
  /** 最近一次租约心跳（ISO）；旧连接的心跳不会覆盖新连接。 */
  heartbeatAt: string | null;
  /** 当前租约到期时间；过期即离线。 */
  leaseExpiresAt: string | null;
}

/** 管理端可见范围：teamIds 优先；无团队时按 owner；global=true 仅静态 dashboard token。 */
export interface DeviceScope {
  ownerId?: string;
  teamId?: string | null;
  /** 当前身份可访问的全部团队；用于“未指定团队时只看成员团队”的列表。 */
  teamIds?: readonly string[];
  global?: boolean;
}

export interface DeviceOwner {
  ownerId: string;
  teamId: string | null;
  /** 当前身份可访问的团队；为空时按个人 owner 过滤。 */
  teamIds?: readonly string[];
}

export interface DeviceLeaseView {
  deviceId: string;
  connectionId: string;
  ownerId: string | null;
  teamId: string | null;
  state: DeviceConnectionState;
  connectedAt: string | null;
  heartbeatAt: string | null;
  expiresAt: string | null;
  disconnectedAt: string | null;
  closeCode: number | null;
  closeReason: string | null;
  updatedAt: string;
}

/** 管理身份 → 设备可见范围：静态 dashboard token 全局，其余按成员团队 + 个人 owner。 */
export function scopeForOwner(owner: DeviceOwner): DeviceScope {
  return {
    ownerId: owner.ownerId,
    teamId: owner.teamId,
    teamIds: owner.teamIds ?? (owner.teamId ? [owner.teamId] : []),
    global: owner.ownerId === 'dashboard' && !owner.teamId && !owner.teamIds?.length,
  };
}

/** 当前身份是否可管理某团队设备；dashboard 静态 token（global）可管理全部。 */
function ownerCanAccessTeam(owner: DeviceOwner, teamId: string): boolean {
  if (owner.ownerId === 'dashboard' && !owner.teamId && !owner.teamIds?.length) return true;
  return owner.teamId === teamId || Boolean(owner.teamIds?.includes(teamId));
}

export const AGENT_CAPABILITY_KINDS = [
  'dsh',
  'workbuddy',
  'codex',
  'claude',
  'gemini',
  'coze',
  'antigravity',
  'external',
] as const;
export type AgentCapabilityKind = (typeof AGENT_CAPABILITY_KINDS)[number];

export const AGENT_CAPABILITY_STATUSES = [
  'ok',
  'missing',
  'logged-out',
  'timeout',
  'error',
  'offline',
  'paused',
] as const;
export type AgentCapabilityStatus = (typeof AGENT_CAPABILITY_STATUSES)[number];

export type AgentLoginState = 'logged-in' | 'logged-out' | 'unknown';

export const DEVICE_MCP_STATES = [
  'ready',
  'error',
  'unavailable',
  'configured',
  'unverified',
] as const;
export type DeviceMcpState = (typeof DEVICE_MCP_STATES)[number];

export const DEVICE_MCP_FAILURES = [
  'auth',
  'timeout',
  'protocol',
  'tools_missing',
  'client_unavailable',
  'version_unsupported',
  'stale',
  'other',
] as const;
export type DeviceMcpFailure = (typeof DEVICE_MCP_FAILURES)[number];

/** 远程设备回报的原生客户端工具证据；只保留摘要，不接收令牌/请求头/正文。 */
export interface DeviceMcpEvidence {
  schemaVersion: 1;
  state: DeviceMcpState;
  toolCount: number | null;
  tools: string[];
  keyTools: string[];
  clientVersion: string;
  checkedAt: string;
  failure: DeviceMcpFailure | null;
  sequence: number;
}

interface NormalizedLocalAgent {
  desktop: unknown;
  localAgentId: string;
  name: string;
  adapterType: AgentCapabilityKind;
  teamId: string | null;
  enabled: boolean;
  status: AgentCapabilityStatus;
  installed: boolean;
  version: string | null;
  login: AgentLoginState;
  models: string[];
  defaultModel: string | null;
  concurrency: number;
  chatBridgeReady: boolean;
  error: string | null;
  mcp: DeviceMcpEvidence | null;
  connectionState: AgentCapabilityView['connectionState'];
  health: string;
}

/** PC 经隧道上报的智能体快照；字段与 GET /api/devices/:id/agents 对齐。 */
export interface AgentCapabilityReport {
  kind: AgentCapabilityKind;
  installed: boolean;
  version: string | null;
  login: AgentLoginState;
  models: string[];
  concurrency: number;
  status: AgentCapabilityStatus;
  error?: string;
}

/**
 * 桌面库已配置智能体快照（TAN-11181）。与 CLI 探针快照分开上报：
 * `agents` = 探针结果，`localAgents` = 用户实际配置的智能体清单（含名称/启用状态/模型）。
 */
export interface LocalAgentReport {
  localAgentId: string;
  name?: string;
  adapterType?: AgentCapabilityKind;
  kind?: AgentCapabilityKind;
  teamId?: string | null;
  enabled?: boolean;
  status?: string;
  models?: string[];
  defaultModel?: string | null;
  version?: string | null;
  installed?: boolean;
  login?: AgentLoginState;
  concurrency?: number;
  /** external / 远程类型的真实在线依据；缺省视为未就绪。 */
  chatBridgeReady?: boolean;
  /** M02：原生客户端工具可见性；缺省表示本次未上报，不覆盖上次证据。 */
  mcp?: DeviceMcpEvidence;
  error?: string;
}

export interface AgentCapabilityView extends AgentCapabilityReport {
  deviceId: string;
  agentId: string | null;
  ownerId: string | null;
  teamId: string | null;
  /** 桌面库稳定 ID；CLI 探针快照为空。 */
  localAgentId: string | null;
  name: string | null;
  enabled: boolean;
  defaultModel: string | null;
  source: 'probe' | 'local';
  chatBridgeReady: boolean;
  connectionState: 'connected' | 'offline' | 'logged-out' | 'missing' | 'timeout' | 'error';
  observedAt: string;
  heartbeatAt: string;
  mcp: DeviceMcpEvidence | null;
}

export class DeviceError extends Error {
  readonly code:
    'INVALID_ARGUMENT' | 'NOT_FOUND' | 'CONFLICT' | 'PAIR_EXPIRED' | 'UNAUTHORIZED' | 'FORBIDDEN';
  readonly status: number;

  constructor(code: DeviceError['code'], message: string, status = 400) {
    super(message);
    this.name = 'DeviceError';
    this.code = code;
    this.status = status;
  }
}

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PAIR_TTL_MS = 5 * 60_000;
const LEASE_TTL_MS = 60_000;
const MIN_PUBLIC_KEY_LEN = 32;
const MAX_MODELS = 200;
const MAX_MODEL_LEN = 160;
const MAX_LOCAL_AGENTS = 100;
const MAX_MCP_TOOLS = 200;
const MAX_MCP_KEY_TOOLS = 50;
const MCP_EVIDENCE_SCHEMA_VERSION = 1;
const MCP_FUTURE_SKEW_MS = 5 * 60_000;
const MCP_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
const MCP_TOOL_NAME_RE = /^[A-Za-z0-9_.:-]{1,200}$/;

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

export function normalizePairingCode(code: string): string {
  return code.trim().toUpperCase().replace(/[\s-]/g, '');
}

function randomPairingCode(): string {
  const bytes = randomBytes(8);
  return [...bytes].map((byte) => ALPHABET[byte % ALPHABET.length]!).join('');
}

function boundedText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function sanitizeModels(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const model = boundedText(item, MAX_MODEL_LEN);
    if (!model || out.includes(model)) continue;
    out.push(model);
    if (out.length >= MAX_MODELS) break;
  }
  return out;
}

interface DeviceRow {
  id: string;
  name: string;
  public_key: string;
  fingerprint: string;
  token_hash: string;
  status: string;
  latency_ms: number | null;
  version: string | null;
  paired_at: string;
  last_seen_at: string | null;
  revoked_at: string | null;
  owner_id: string | null;
  team_id: string | null;
  created_at: string;
  lease_connection_id: string | null;
  lease_state: string | null;
  lease_heartbeat_at: string | null;
  lease_expires_at: string | null;
  lease_connected_at: string | null;
}

interface DeviceLeaseRow {
  device_id: string;
  connection_id: string;
  owner_id: string | null;
  team_id: string | null;
  state: string;
  connected_at: string | null;
  last_heartbeat_at: string | null;
  expires_at: string | null;
  disconnected_at: string | null;
  close_code: number | null;
  close_reason: string | null;
  updated_at: string;
}

interface CapabilityRow {
  device_id: string;
  kind: string;
  local_agent_id: string;
  agent_id: string | null;
  owner_id: string | null;
  team_id: string | null;
  name: string | null;
  installed: number;
  enabled: number;
  version: string | null;
  login: string;
  models_json: string;
  default_model: string | null;
  concurrency: number;
  status: string;
  connection_state: string;
  chat_bridge_ready: number;
  source: string;
  error: string | null;
  observed_at: string;
  last_heartbeat_at: string;
  mcp_state: string | null;
  mcp_tool_count: number | null;
  mcp_tools_json: string | null;
  mcp_key_tools_json: string | null;
  mcp_client_version: string | null;
  mcp_checked_at: string | null;
  mcp_failure: string | null;
  mcp_sequence: number | null;
  mcp_schema_version: number | null;
}

export interface DevicesOptions {
  now?: () => number;
  /** 配对码有效期，默认 5 分钟。 */
  pairingTtlMs?: number;
  /** 隧道租约有效期，默认 60 秒；每个心跳续租。 */
  leaseTtlMs?: number;
}

const DEVICE_WITH_LEASE = `
  SELECT d.*,
         l.connection_id AS lease_connection_id,
         l.state AS lease_state,
         l.last_heartbeat_at AS lease_heartbeat_at,
         l.expires_at AS lease_expires_at,
         l.connected_at AS lease_connected_at
    FROM devices d
    LEFT JOIN device_leases l ON l.device_id = d.id`;

export class DeviceService {
  private readonly handle: DbHandle;
  private readonly now: () => number;
  private readonly pairingTtlMs: number;
  private readonly leaseTtlMs: number;

  constructor(handle: DbHandle, options: DevicesOptions = {}) {
    this.handle = handle;
    this.now = options.now ?? (() => Date.now());
    this.pairingTtlMs = options.pairingTtlMs ?? PAIR_TTL_MS;
    this.leaseTtlMs = options.leaseTtlMs ?? LEASE_TTL_MS;
  }

  /** 生成配对码（5 分钟有效，一次性）。 */
  createPairingCode(owner: DeviceOwner = { ownerId: 'dashboard', teamId: null }): {
    code: string;
    expiresAt: string;
  } {
    const now = this.now();
    const code = randomPairingCode();
    const expiresAt = iso(now + this.pairingTtlMs);
    this.handle.sqlite
      .prepare(
        'INSERT INTO pairing_codes (id, code_hash, expires_at, owner_id, team_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(
        randomUUID(),
        sha256(normalizePairingCode(code)),
        expiresAt,
        owner.ownerId,
        owner.teamId,
        iso(now),
      );
    return { code, expiresAt };
  }

  /**
   * TAN-11181：登录后自动注册/续绑（不依赖 8 位人工配对码）。
   *
   * 幂等键 = ownerId + (fingerprint | installId)：同一桌面连续调用复用同一 devices 行，
   * 只轮换 device token（旧 token 立即失效，由路由层关闭旧隧道）。
   * 已吊销设备不会被自动复活，必须由管理员显式处理。
   */
  register(
    input: {
      fingerprint?: string;
      installId?: string;
      name?: string;
      publicKey?: string;
      version?: string;
      teamId?: string | null;
    },
    owner: DeviceOwner,
  ): { device: DeviceView; token: string; deviceToken: string; created: boolean } {
    const source = boundedText(input.fingerprint, 256) ?? boundedText(input.installId, 256);
    if (!source) throw new DeviceError('INVALID_ARGUMENT', 'fingerprint 或 installId 至少提供一个');
    const name = boundedText(input.name, 120) ?? 'Daxe 桌面设备';
    const targetTeam = input.teamId === undefined ? (owner.teamId ?? null) : input.teamId;
    this.assertTeamBinding(owner, targetTeam);

    // owner 参与指纹：同一台机器切换账号时各自拥有自己的设备行，避免跨账号顶替。
    const fingerprint = sha256(`auto:${owner.ownerId}:${source}`);
    const now = this.now();
    const nowIso = iso(now);
    const token = randomBytes(32).toString('hex');
    const tokenHash = sha256(token);
    const publicKey = boundedText(input.publicKey, 4096) ?? `auto:${fingerprint}`;
    const existing = this.handle.sqlite
      .prepare('SELECT * FROM devices WHERE fingerprint = ?')
      .get(fingerprint) as DeviceRow | undefined;

    if (existing) {
      if (existing.owner_id !== owner.ownerId) {
        throw new DeviceError('CONFLICT', '设备已绑定其他账号', 409);
      }
      if (existing.revoked_at) {
        throw new DeviceError('CONFLICT', '设备已吊销，不能自动重新注册', 409);
      }
      // 团队设备换绑前必须仍能访问旧团队；否则成员被移出团队后还能把设备“抢”回来。
      if (existing.team_id && existing.team_id !== targetTeam) {
        if (!ownerCanAccessTeam(owner, existing.team_id)) {
          throw new DeviceError('FORBIDDEN', '无权变更该设备的团队归属', 403);
        }
      }
    }

    const deviceId = existing?.id ?? randomUUID();
    const apply = this.handle.sqlite.transaction(() => {
      if (existing) {
        const updated = this.handle.sqlite
          .prepare(
            `UPDATE devices SET name = ?, token_hash = ?, status = 'offline',
               latency_ms = NULL, version = coalesce(?, version), owner_id = ?, team_id = ?,
               last_seen_at = NULL WHERE id = ? AND revoked_at IS NULL`,
          )
          .run(
            name,
            tokenHash,
            boundedText(input.version, 64),
            owner.ownerId,
            targetTeam,
            deviceId,
          );
        if (updated.changes === 0) {
          throw new DeviceError('CONFLICT', '设备已吊销，不能自动重新注册', 409);
        }
      } else {
        this.handle.sqlite
          .prepare(
            `INSERT INTO devices
               (id, name, public_key, fingerprint, token_hash, status, version, owner_id, team_id,
                paired_at, created_at)
             VALUES (?, ?, ?, ?, ?, 'offline', ?, ?, ?, ?, ?)`,
          )
          .run(
            deviceId,
            name,
            publicKey,
            fingerprint,
            tokenHash,
            boundedText(input.version, 64),
            owner.ownerId,
            targetTeam,
            nowIso,
            nowIso,
          );
      }
      // 旧 token / 旧隧道立即作废，能力快照等新连接重新上报。
      this.markDeviceAgentsOffline(deviceId, nowIso);
      this.handle.sqlite
        .prepare(
          `UPDATE device_leases SET state = 'disconnected', disconnected_at = ?,
             close_reason = 're-registered', updated_at = ?
           WHERE device_id = ? AND state = 'connected'`,
        )
        .run(nowIso, nowIso, deviceId);
      this.handle.sqlite
        .prepare('DELETE FROM device_agent_capabilities WHERE device_id = ?')
        .run(deviceId);
    });
    apply();

    const device = this.toView(this.requireDeviceRow(deviceId));
    return { device, token, deviceToken: token, created: !existing };
  }

  /**
   * 设备用配对码换取 device token（只返回一次）。
   * 公钥至少 32 字符；同一 fingerprint 已存在时视为重新配对（返回新 token 并解封）。
   * 配对码消费、设备写入与旧租约失效在同一事务内完成，避免并发重复使用。
   */
  pair(input: { code: string; name: string; publicKey: string }): {
    device: DeviceView;
    token: string;
  } {
    const name = input.name.trim();
    const publicKey = input.publicKey.trim();
    if (!name) throw new DeviceError('INVALID_ARGUMENT', '设备名称不能为空');
    if (publicKey.length < MIN_PUBLIC_KEY_LEN) {
      throw new DeviceError('INVALID_ARGUMENT', `公钥至少 ${MIN_PUBLIC_KEY_LEN} 字符`);
    }
    const codeHash = sha256(normalizePairingCode(input.code));
    const row = this.handle.sqlite
      .prepare('SELECT * FROM pairing_codes WHERE code_hash = ?')
      .get(codeHash) as
      | {
          id: string;
          expires_at: string;
          used_at: string | null;
          device_id: string | null;
          owner_id: string | null;
          team_id: string | null;
        }
      | undefined;
    if (!row) throw new DeviceError('NOT_FOUND', '配对码不存在', 404);
    if (row.used_at) throw new DeviceError('CONFLICT', '配对码已使用', 409);
    if (Date.parse(row.expires_at) <= this.now()) {
      throw new DeviceError('PAIR_EXPIRED', '配对码已过期（5 分钟内有效）', 410);
    }

    const now = this.now();
    const nowIso = iso(now);
    const fingerprint = sha256(publicKey);
    const token = randomBytes(32).toString('hex');
    const existing = this.handle.sqlite
      .prepare('SELECT * FROM devices WHERE fingerprint = ?')
      .get(fingerprint) as DeviceRow | undefined;
    const deviceId = existing?.id ?? randomUUID();

    const apply = this.handle.sqlite.transaction(() => {
      if (existing) {
        this.handle.sqlite
          .prepare(
            `UPDATE devices SET name = ?, token_hash = ?, status = 'offline', revoked_at = NULL,
               latency_ms = NULL, version = NULL, last_seen_at = NULL, owner_id = ?, team_id = ? WHERE id = ?`,
          )
          .run(name, sha256(token), row.owner_id, row.team_id, deviceId);
      } else {
        this.handle.sqlite
          .prepare(
            `INSERT INTO devices (id, name, public_key, fingerprint, token_hash, status, owner_id, team_id, paired_at, created_at)
             VALUES (?, ?, ?, ?, ?, 'offline', ?, ?, ?, ?)`,
          )
          .run(
            deviceId,
            name,
            publicKey,
            fingerprint,
            sha256(token),
            row.owner_id,
            row.team_id,
            nowIso,
            nowIso,
          );
      }

      // 条件更新保证同一个配对码只能被消费一次；第二个并发请求会看到 used_at 已写入。
      // 设备行必须先落库（pairing_codes.device_id 外键），失败时整个事务回滚。
      const claimed = this.handle.sqlite
        .prepare(
          'UPDATE pairing_codes SET used_at = ?, device_id = ? WHERE id = ? AND used_at IS NULL',
        )
        .run(nowIso, deviceId, row.id);
      if (claimed.changes === 0) throw new DeviceError('CONFLICT', '配对码已使用', 409);

      // 重新配对会作废旧 token；旧隧道即使尚未关闭也不能继续把设备标成在线。
      this.handle.sqlite
        .prepare(
          `UPDATE device_leases SET state = 'disconnected', disconnected_at = ?, close_reason = 're-paired', updated_at = ?
            WHERE device_id = ? AND state = 'connected'`,
        )
        .run(nowIso, nowIso, deviceId);
      // 能力快照带旧 owner/team 与模型，重配后必须丢弃，等新连接重新上报。
      this.handle.sqlite
        .prepare('DELETE FROM device_agent_capabilities WHERE device_id = ?')
        .run(deviceId);
      this.handle.sqlite
        .prepare(
          `UPDATE agents SET health = 'offline', connection_state = 'offline', last_heartbeat_at = ?, updated_at = ?
            WHERE device_id = ?`,
        )
        .run(nowIso, nowIso, deviceId);
    });
    apply();

    return { device: this.toView(this.requireDeviceRow(deviceId)), token };
  }

  /** 隧道鉴权：token → device；吊销/不存在返回 null。 */
  authenticate(token: string): DeviceView | null {
    const row = this.handle.sqlite
      .prepare(`${DEVICE_WITH_LEASE} WHERE d.token_hash = ?`)
      .get(sha256(token)) as DeviceRow | undefined;
    if (!row || row.status === 'revoked' || row.revoked_at) return null;
    return this.toView(row);
  }

  list(scope?: DeviceScope): DeviceView[] {
    const { where, params } = this.scopeWhere(scope);
    const rows = this.handle.sqlite
      .prepare(`${DEVICE_WITH_LEASE} ${where} ORDER BY d.created_at DESC`)
      .all(...params) as DeviceRow[];
    return rows.map((row) => this.toView(row));
  }

  get(id: string, scope?: DeviceScope): DeviceView | null {
    const row = this.handle.sqlite.prepare(`${DEVICE_WITH_LEASE} WHERE d.id = ?`).get(id) as
      DeviceRow | undefined;
    if (!row) return null;
    if (!this.inScope(row, scope)) return null;
    return this.toView(row);
  }

  private touchOwnerLastLogin(ownerId: string | null | undefined, nowMs: number, forceActivity = false): void {
    if (!ownerId) return;
    const nowIso = iso(nowMs);
    const cutoffIso = iso(nowMs - 60_000);
    let updated = false;
    try {
      const res = this.handle.sqlite
        .prepare(
          'UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ? AND (last_login_at IS NULL OR last_login_at < ?)',
        )
        .run(nowIso, nowIso, ownerId, cutoffIso);
      updated = res.changes > 0;
    } catch {
      // 极简设备单测库可能无 users 表，忽略即可
    }
    if (forceActivity || updated) {
      recordUserDailyActivity(this.handle.sqlite, ownerId, nowMs, 'device');
    }
  }

  /** 隧道建立：写新 connection_id 并开启租约。 */
  connect(id: string, connectionId: string, options: { ttlMs?: number } = {}): DeviceLeaseView {
    const device = this.requireDeviceRow(id);
    if (device.status === 'revoked' || device.revoked_at) {
      throw new DeviceError('CONFLICT', '设备已吊销', 409);
    }
    const now = this.now();
    const nowIso = iso(now);
    const expiresAt = iso(now + (options.ttlMs ?? this.leaseTtlMs));
    const marked = this.handle.sqlite
      .prepare(
        "UPDATE devices SET status = 'online', last_seen_at = ? WHERE id = ? AND revoked_at IS NULL",
      )
      .run(nowIso, id);
    if (marked.changes === 0) throw new DeviceError('CONFLICT', '设备已吊销', 409);
    this.touchOwnerLastLogin(device.owner_id, now, true);
    this.handle.sqlite
      .prepare(
        `INSERT INTO device_leases
           (device_id, connection_id, owner_id, team_id, state, connected_at, last_heartbeat_at,
            expires_at, disconnected_at, close_code, close_reason, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'connected', ?, ?, ?, NULL, NULL, NULL, ?, ?)
         ON CONFLICT(device_id) DO UPDATE SET
           connection_id = excluded.connection_id,
           owner_id = excluded.owner_id,
           team_id = excluded.team_id,
           state = 'connected',
           connected_at = excluded.connected_at,
           last_heartbeat_at = excluded.last_heartbeat_at,
           expires_at = excluded.expires_at,
           disconnected_at = NULL,
           close_code = NULL,
           close_reason = NULL,
           updated_at = excluded.updated_at`,
      )
      .run(
        id,
        connectionId,
        device.owner_id,
        device.team_id,
        nowIso,
        nowIso,
        expiresAt,
        nowIso,
        nowIso,
      );
    return this.requireLease(id);
  }

  /**
   * 心跳：只接受当前 connection_id（旧连接不能复活新租约），并续租。
   * 没有 connectionId 的兼容调用只更新设备心跳；若已有连接租约则不改变连接状态。
   */
  heartbeat(
    id: string,
    input: { latencyMs?: number; version?: string; connectionId?: string; resources?: unknown },
  ): DeviceView | null {
    const now = this.now();
    const nowIso = iso(now);
    if (input.connectionId) {
      const renewed = this.handle.sqlite
        .prepare(
          `UPDATE device_leases SET last_heartbeat_at = ?, expires_at = ?, state = 'connected', updated_at = ?
            WHERE device_id = ? AND connection_id = ? AND state = 'connected'
              AND EXISTS (SELECT 1 FROM devices d WHERE d.id = ? AND d.revoked_at IS NULL)`,
        )
        .run(nowIso, iso(now + this.leaseTtlMs), nowIso, id, input.connectionId, id);
      if (renewed.changes === 0) return null;
      const metrics = HostSample.safeParse(input.resources);
      this.handle.sqlite
        .prepare('UPDATE device_leases SET resource_sample=? WHERE device_id=? AND connection_id=?')
        .run(
          metrics.success
            ? JSON.stringify({ ...metrics.data, at: now, connection: input.connectionId })
            : null,
          id,
          input.connectionId,
        );
    } else {
      this.handle.sqlite
        .prepare(
          `UPDATE device_leases SET last_heartbeat_at = ?, expires_at = ?, state = 'connected', updated_at = ?
            WHERE device_id = ? AND state = 'connected'`,
        )
        .run(nowIso, iso(now + this.leaseTtlMs), nowIso, id);
    }
    const result = this.handle.sqlite
      .prepare(
        `UPDATE devices SET status = 'online', latency_ms = coalesce(?, latency_ms),
           version = coalesce(?, version), last_seen_at = ? WHERE id = ? AND revoked_at IS NULL`,
      )
      .run(
        input.latencyMs === undefined ? null : Math.max(0, Math.round(input.latencyMs)),
        input.version?.slice(0, 64) ?? null,
        nowIso,
        id,
      );
    if (result.changes === 0) return null;
    const updated = this.requireDeviceRow(id);
    this.touchOwnerLastLogin(updated.owner_id, now);
    return this.toView(updated);
  }

  /** 隧道断开：只有当前 connection_id 能结束租约；旧连接的 close 不影响新连接。 */
  disconnect(id: string, connectionId: string, code?: number, reason?: string): boolean {
    const nowIso = iso(this.now());
    const ended = this.handle.sqlite
      .prepare(
        `UPDATE device_leases
            SET state = 'disconnected', disconnected_at = ?, close_code = ?, close_reason = ?, updated_at = ?
          WHERE device_id = ? AND connection_id = ? AND state = 'connected'`,
      )
      .run(nowIso, code ?? null, reason?.slice(0, 200) ?? null, nowIso, id, connectionId);
    if (ended.changes === 0) return false;
    this.handle.sqlite
      .prepare("UPDATE devices SET status = 'offline' WHERE id = ? AND revoked_at IS NULL")
      .run(id);
    // TAN-11181：隧道断开后能力快照与绑定 Agent 立即离线，不等 120s 心跳超时。
    this.markDeviceAgentsOffline(id, nowIso);
    return true;
  }

  /** 关闭设备全部租约（吊销/测试辅助）。 */
  disconnectAll(id: string, code?: number, reason?: string): boolean {
    const lease = this.lease(id);
    if (!lease || lease.state !== 'connected') return false;
    return this.disconnect(id, lease.connectionId, code, reason);
  }

  /** 过期租约回收；返回被回收的数量。读接口按 expires_at 推导在线，不依赖本方法先跑。 */
  expireLeases(at = this.now()): number {
    const nowIso = iso(at);
    const expiredIds = (
      this.handle.sqlite
        .prepare(
          `SELECT device_id FROM device_leases
            WHERE state = 'connected' AND expires_at IS NOT NULL AND expires_at <= ?`,
        )
        .all(nowIso) as Array<{ device_id: string }>
    ).map((row) => row.device_id);
    const expired = this.handle.sqlite
      .prepare(
        `UPDATE device_leases
            SET state = 'disconnected', disconnected_at = ?, close_reason = 'lease_expired', updated_at = ?
          WHERE state = 'connected' AND expires_at IS NOT NULL AND expires_at <= ?`,
      )
      .run(nowIso, nowIso, nowIso);
    if (expired.changes > 0) {
      this.handle.sqlite
        .prepare(
          `UPDATE devices SET status = 'offline'
            WHERE revoked_at IS NULL
              AND id IN (SELECT device_id FROM device_leases WHERE state = 'disconnected')`,
        )
        .run();
      for (const deviceId of expiredIds) this.markDeviceAgentsOffline(deviceId, nowIso);
    }
    return expired.changes;
  }

  /** 服务进程启动：没有内存 TunnelRegistry 时，所有 connected 租约都是孤儿。 */
  recoverOrphanedLeases(reason = 'server_restart'): number {
    const nowIso = iso(this.now());
    const orphanedIds = (
      this.handle.sqlite
        .prepare("SELECT device_id FROM device_leases WHERE state = 'connected'")
        .all() as Array<{ device_id: string }>
    ).map((row) => row.device_id);
    const recovered = this.handle.sqlite
      .prepare(
        `UPDATE device_leases
            SET state = 'disconnected', disconnected_at = ?, close_reason = ?, updated_at = ?
          WHERE state = 'connected'`,
      )
      .run(nowIso, reason.slice(0, 200), nowIso);
    if (recovered.changes > 0) {
      this.handle.sqlite
        .prepare(
          `UPDATE devices SET status = 'offline'
            WHERE revoked_at IS NULL
              AND id IN (SELECT device_id FROM device_leases WHERE state = 'disconnected')`,
        )
        .run();
      for (const deviceId of orphanedIds) this.markDeviceAgentsOffline(deviceId, nowIso);
    }
    return recovered.changes;
  }

  lease(id: string): DeviceLeaseView | null {
    const row = this.handle.sqlite
      .prepare('SELECT * FROM device_leases WHERE device_id = ?')
      .get(id) as DeviceLeaseRow | undefined;
    return row ? this.toLease(row) : null;
  }

  /**
   * PC 上报智能体快照。数组视为权威快照：本次未出现的已登记 Agent 立即置离线，
   * 而不是等 120 秒心跳超时；这样“电脑在线但智能体掉线”的权限能立刻收紧。
   *
   * TAN-11181：同一条消息里带 localAgentId 的条目走桌面库已配置智能体同步，
   * 其余仍按 CLI 探针快照处理；两者互不覆盖。
   */
  recordAgentReport(deviceId: string, reports: readonly unknown[]): AgentCapabilityView[] {
    const local = reports.filter(isLocalAgentReport);
    const probe = reports.filter((item) => !isLocalAgentReport(item));
    if (local.length > 0) this.recordLocalAgentReport(deviceId, local);
    return this.recordProbeAgentReport(deviceId, probe);
  }

  private recordProbeAgentReport(
    deviceId: string,
    reports: readonly unknown[],
  ): AgentCapabilityView[] {
    const device = this.requireDeviceRow(deviceId);
    if (device.status === 'revoked' || device.revoked_at) {
      throw new DeviceError('CONFLICT', '设备已吊销', 409);
    }
    const nowIso = iso(this.now());
    const knownKinds = new Set<string>();
    const bound = this.handle.sqlite
      .prepare(
        `SELECT id, lower(adapter_type) AS kind, available_models FROM agents
          WHERE device_id = ? AND (local_agent_id IS NULL OR local_agent_id = '')`,
      )
      .all(deviceId) as Array<{ id: string; kind: string; available_models: string }>;
    const agentsByKind = new Map<string, Array<{ id: string; models: string[] }>>();
    for (const row of bound) {
      const list = agentsByKind.get(row.kind) ?? [];
      list.push({ id: row.id, models: parseModels(row.available_models) });
      agentsByKind.set(row.kind, list);
    }

    const apply = this.handle.sqlite.transaction(() => {
      for (const raw of reports.slice(0, AGENT_CAPABILITY_KINDS.length * 2)) {
        if (!raw || typeof raw !== 'object') continue;
        const item = raw as Record<string, unknown>;
        const kind = boundedText(item['kind'], 32)?.toLowerCase() ?? '';
        if (!(AGENT_CAPABILITY_KINDS as readonly string[]).includes(kind)) continue;
        const statusRaw = boundedText(item['status'], 32)?.toLowerCase() ?? 'missing';
        if (!(AGENT_CAPABILITY_STATUSES as readonly string[]).includes(statusRaw)) continue;
        const status = statusRaw as AgentCapabilityStatus;
        knownKinds.add(kind);
        const reportedModels = sanitizeModels(item['models']);
        const loginRaw = boundedText(item['login'], 32) ?? 'unknown';
        const login: AgentLoginState = ['logged-in', 'logged-out', 'unknown'].includes(loginRaw)
          ? (loginRaw as AgentLoginState)
          : 'unknown';
        const concurrencyRaw = Number(item['concurrency']);
        const concurrency = Number.isFinite(concurrencyRaw)
          ? Math.min(64, Math.max(1, Math.round(concurrencyRaw)))
          : 1;
        const matched = agentsByKind.get(kind) ?? [];
        const agentId = matched[0]?.id ?? null;
        // 可选模型 = PC 上报 ∪ 已绑定 Agent 的 available_models；两者都保留。
        const models = [
          ...new Set([...reportedModels, ...matched.flatMap((agent) => agent.models)]),
        ].slice(0, MAX_MODELS);
        const connectionState = capabilityConnectionState(status);
        const error = boundedText(item['error'], 2000);
        this.handle.sqlite
          .prepare(
            `INSERT INTO device_agent_capabilities
               (device_id, kind, local_agent_id, agent_id, owner_id, team_id, name, installed,
                enabled, version, login, models_json, default_model, concurrency, status,
                connection_state, chat_bridge_ready, source, error, observed_at,
                last_heartbeat_at, created_at, updated_at)
             VALUES (?, ?, '', ?, ?, ?, NULL, ?, 1, ?, ?, ?, NULL, ?, ?, ?, 0, 'probe', ?, ?, ?, ?, ?)
             ON CONFLICT(device_id, kind, local_agent_id) DO UPDATE SET
               agent_id = excluded.agent_id,
               owner_id = excluded.owner_id,
               team_id = excluded.team_id,
               installed = excluded.installed,
               enabled = 1,
               version = excluded.version,
               login = excluded.login,
               models_json = excluded.models_json,
               default_model = NULL,
               concurrency = excluded.concurrency,
               status = excluded.status,
               connection_state = excluded.connection_state,
               chat_bridge_ready = 0,
               source = 'probe',
               error = excluded.error,
               observed_at = excluded.observed_at,
               last_heartbeat_at = excluded.last_heartbeat_at,
               updated_at = excluded.updated_at`,
          )
          .run(
            deviceId,
            kind,
            agentId,
            device.owner_id,
            device.team_id,
            item['installed'] === true ? 1 : 0,
            boundedText(item['version'], 64),
            login,
            JSON.stringify(models),
            concurrency,
            status,
            connectionState,
            error,
            nowIso,
            nowIso,
            nowIso,
            nowIso,
          );

        // 同步绑定的 agents：PC 上报为 ok 才算连接；缺失/登出/错误立即降级。
        const health = capabilityHealth(status);
        for (const agent of matched) {
          const merged = [...new Set([...agent.models, ...models])].slice(0, MAX_MODELS);
          this.handle.sqlite
            .prepare(
              `UPDATE agents SET health = ?, connection_state = ?, last_heartbeat_at = ?,
                 available_models = ?, updated_at = ? WHERE id = ?`,
            )
            .run(health, connectionState, nowIso, JSON.stringify(merged), nowIso, agent.id);
        }
      }

      // 权威快照里消失的 Agent：能力与绑定 agent 都立即离线。
      const stale = this.handle.sqlite
        .prepare(
          `SELECT kind FROM device_agent_capabilities
            WHERE device_id = ? AND source = 'probe' AND local_agent_id = ''`,
        )
        .all(deviceId) as Array<{ kind: string }>;
      for (const { kind } of stale) {
        if (knownKinds.has(kind)) continue;
        this.handle.sqlite
          .prepare(
            `UPDATE device_agent_capabilities
                SET connection_state = 'offline', last_heartbeat_at = ?, updated_at = ?
              WHERE device_id = ? AND kind = ?`,
          )
          .run(nowIso, nowIso, deviceId, kind);
        this.handle.sqlite
          .prepare(
            `UPDATE agents SET health = 'offline', connection_state = 'offline',
               last_heartbeat_at = ?, updated_at = ? WHERE device_id = ? AND lower(adapter_type) = ?
                 AND (local_agent_id IS NULL OR local_agent_id = '')`,
          )
          .run(nowIso, nowIso, deviceId, kind);
      }
    });
    apply();
    return this.listAgentCapabilities(deviceId);
  }

  /**
   * TAN-11181：桌面库已配置智能体权威快照。
   *
   * - 按 (owner_user_id, device_id, local_agent_id) 幂等 upsert 云端 agents；
   * - 严禁把不属于该设备/团队的 Agent 写进来（跨团队直接拒绝整批）；
   * - 本次快照消失的本地 Agent 立即离线；enabled=false 一律 paused。
   */
  recordLocalAgentReport(deviceId: string, reports: readonly unknown[]): AgentCapabilityView[] {
    const device = this.requireDeviceRow(deviceId);
    if (device.status === 'revoked' || device.revoked_at) {
      throw new DeviceError('CONFLICT', '设备已吊销', 409);
    }
    const nowIso = iso(this.now());
    const ownerUserId =
      device.owner_id && device.owner_id !== 'dashboard' ? device.owner_id : 'local-user';
    const seen = new Set<string>();
    const normalized: NormalizedLocalAgent[] = [];
    for (const raw of reports.slice(0, MAX_LOCAL_AGENTS)) {
      if (!raw || typeof raw !== 'object') continue;
      const item = this.normalizeLocalAgent(device, raw as Record<string, unknown>);
      if (!item) continue;
      if (seen.has(item.localAgentId)) continue;
      seen.add(item.localAgentId);
      normalized.push(item);
    }

    const apply = this.handle.sqlite.transaction(() => {
      const directory: { agentId: string; teamId: string | null; desktop: unknown }[] = [];
      for (const item of normalized) {
        const existing = this.handle.sqlite
          .prepare(
            `SELECT id FROM agents
              WHERE owner_user_id = ? AND device_id = ? AND local_agent_id = ?`,
          )
          .get(ownerUserId, deviceId, item.localAgentId) as { id: string } | undefined;
        const agentId = existing?.id ?? `agent-${randomUUID()}`;
        directory.push({ agentId, teamId: item.teamId, desktop: item.desktop });
        const platformId = resolvePlatformId(null, item.adapterType);
        const modelsJson = JSON.stringify(item.models);
        if (existing) {
          this.handle.sqlite
            .prepare(
              `UPDATE agents SET name = ?, adapter_type = ?, platform_id = ?, team_id = ?,
                 scope = 'remote', enabled = ?, installed_version = ?, available_models = ?,
                 health = ?, health_detail = ?, connection_state = ?, last_heartbeat_at = ?,
                 model_ref = ?, max_concurrent_runs = ?, chat_bridge_ready = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(
              item.name,
              item.adapterType,
              platformId,
              item.teamId,
              item.enabled ? 1 : 0,
              item.version,
              modelsJson,
              item.health,
              item.error,
              item.connectionState,
              nowIso,
              item.defaultModel,
              item.concurrency,
              item.chatBridgeReady ? 1 : 0,
              nowIso,
              agentId,
            );
        } else {
          this.handle.sqlite
            .prepare(
              `INSERT INTO agents
                 (id, owner_user_id, name, adapter_type, platform_id, device_id, scope, team_id,
                  enabled, installed_version, available_models, health, health_detail,
                  connection_state, last_heartbeat_at, model_ref, max_concurrent_runs,
                  local_agent_id, chat_bridge_ready, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, 'remote', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              agentId,
              ownerUserId,
              item.name,
              item.adapterType,
              platformId,
              deviceId,
              item.teamId,
              item.enabled ? 1 : 0,
              item.version,
              modelsJson,
              item.health,
              item.error,
              item.connectionState,
              nowIso,
              item.defaultModel,
              item.concurrency,
              item.localAgentId,
              item.chatBridgeReady ? 1 : 0,
              nowIso,
              nowIso,
            );
        }

        this.handle.sqlite
          .prepare(
            `INSERT INTO device_agent_capabilities
               (device_id, kind, local_agent_id, agent_id, owner_id, team_id, name, installed,
                enabled, version, login, models_json, default_model, concurrency, status,
                connection_state, chat_bridge_ready, source, error, observed_at,
                last_heartbeat_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'local', ?, ?, ?, ?, ?)
             ON CONFLICT(device_id, kind, local_agent_id) DO UPDATE SET
               agent_id = excluded.agent_id,
               owner_id = excluded.owner_id,
               team_id = excluded.team_id,
               name = excluded.name,
               installed = excluded.installed,
               enabled = excluded.enabled,
               version = excluded.version,
               login = excluded.login,
               models_json = excluded.models_json,
               default_model = excluded.default_model,
               concurrency = excluded.concurrency,
               status = excluded.status,
               connection_state = excluded.connection_state,
               chat_bridge_ready = excluded.chat_bridge_ready,
               source = 'local',
               error = excluded.error,
               observed_at = excluded.observed_at,
               last_heartbeat_at = excluded.last_heartbeat_at,
               updated_at = excluded.updated_at`,
          )
          .run(
            deviceId,
            item.adapterType,
            item.localAgentId,
            agentId,
            device.owner_id,
            item.teamId,
            item.name,
            item.installed ? 1 : 0,
            item.enabled ? 1 : 0,
            item.version,
            item.login,
            modelsJson,
            item.defaultModel,
            item.concurrency,
            item.status,
            item.connectionState,
            item.chatBridgeReady ? 1 : 0,
            item.error,
            nowIso,
            nowIso,
            nowIso,
            nowIso,
          );
        // M02：只接受检查时间/序号更新的工具证据；乱序回报不能覆盖较新结论。
        if (item.mcp) {
          this.handle.sqlite
            .prepare(
              `UPDATE device_agent_capabilities
                  SET mcp_state = ?, mcp_tool_count = ?, mcp_tools_json = ?, mcp_key_tools_json = ?,
                      mcp_client_version = ?, mcp_checked_at = ?, mcp_failure = ?,
                      mcp_sequence = ?, mcp_schema_version = ?, updated_at = ?
                WHERE device_id = ? AND kind = ? AND local_agent_id = ?
                  AND (mcp_checked_at IS NULL OR mcp_checked_at < ?
                       OR (mcp_checked_at = ? AND COALESCE(mcp_sequence, -1) < ?))`,
            )
            .run(
              item.mcp.state,
              item.mcp.toolCount,
              JSON.stringify(item.mcp.tools),
              JSON.stringify(item.mcp.keyTools),
              item.mcp.clientVersion,
              item.mcp.checkedAt,
              item.mcp.failure,
              item.mcp.sequence,
              item.mcp.schemaVersion,
              nowIso,
              deviceId,
              item.adapterType,
              item.localAgentId,
              item.mcp.checkedAt,
              item.mcp.checkedAt,
              item.mcp.sequence,
            );
        }
      }
      recordDesktopDirectory(this.handle, deviceId, ownerUserId, directory, nowIso);

      // 本地已删除/停报的 Agent：能力与云端 Agent 立即离线，不保留“假在线”。
      const stale = this.handle.sqlite
        .prepare(
          `SELECT local_agent_id, enabled FROM device_agent_capabilities
            WHERE device_id = ? AND source = 'local'`,
        )
        .all(deviceId) as Array<{ local_agent_id: string; enabled: number }>;
      for (const row of stale) {
        if (seen.has(row.local_agent_id)) continue;
        this.handle.sqlite
          .prepare(
            `UPDATE device_agent_capabilities
                SET connection_state = 'offline',
                    status = CASE WHEN enabled = 0 THEN 'paused' ELSE 'offline' END,
                    last_heartbeat_at = ?, updated_at = ?
              WHERE device_id = ? AND source = 'local' AND local_agent_id = ?`,
          )
          .run(nowIso, nowIso, deviceId, row.local_agent_id);
        this.handle.sqlite
          .prepare(
            `UPDATE agents SET health = 'offline', connection_state = 'offline',
               last_heartbeat_at = ?, updated_at = ?
             WHERE owner_user_id = ? AND device_id = ? AND local_agent_id = ?`,
          )
          .run(nowIso, nowIso, ownerUserId, deviceId, row.local_agent_id);
      }
    });
    apply();
    return this.listAgentCapabilities(deviceId);
  }

  /** 严格校验团队归属，并把本地状态归一为 capability 状态。 */
  private normalizeLocalAgent(
    device: DeviceRow,
    item: Record<string, unknown>,
  ): NormalizedLocalAgent | null {
    const localAgentId = boundedText(item['localAgentId'], 128);
    if (!localAgentId) return null;
    const adapterRaw =
      boundedText(item['adapterType'], 32)?.toLowerCase() ??
      boundedText(item['kind'], 32)?.toLowerCase() ??
      '';
    if (!(AGENT_CAPABILITY_KINDS as readonly string[]).includes(adapterRaw)) {
      throw new DeviceError('INVALID_ARGUMENT', `不支持的智能体类型：${adapterRaw || '空'}`);
    }
    const adapterType = adapterRaw as AgentCapabilityKind;
    const requestedTeam = boundedText(item['teamId'], 128);
    const teamId = this.resolveLocalAgentTeam(device, requestedTeam);
    const rawStatus = boundedText(item['status'], 32)?.toLowerCase() ?? 'ok';
    const enabledRaw = item['enabled'];
    let status = normalizeCapabilityStatus(rawStatus, enabledRaw !== false);
    const enabled = enabledRaw !== false && status !== 'paused';
    if (!enabled) status = 'paused';

    const chatBridgeReady = item['chatBridgeReady'] === true;
    // external（远程 DSH 等）必须同时有真实桥接在线依据，否则不能显示可用。
    if (adapterType === 'external' && !chatBridgeReady && status === 'ok') status = 'offline';

    const reportedModels = sanitizeModels(item['models']);
    const defaultModel = boundedText(item['defaultModel'], MAX_MODEL_LEN);
    const models = sanitizeModels([...reportedModels, ...(defaultModel ? [defaultModel] : [])]);
    const concurrencyRaw = Number(item['concurrency']);
    const concurrency = Number.isFinite(concurrencyRaw)
      ? Math.min(64, Math.max(1, Math.round(concurrencyRaw)))
      : 1;
    const loginRaw = boundedText(item['login'], 32) ?? 'unknown';
    const login: AgentLoginState = ['logged-in', 'logged-out', 'unknown'].includes(loginRaw)
      ? (loginRaw as AgentLoginState)
      : 'unknown';
    return {
      desktop: item['desktop'],
      localAgentId,
      name: boundedText(item['name'], 120) ?? localAgentId,
      adapterType,
      teamId,
      enabled,
      status,
      installed: item['installed'] !== false,
      version: boundedText(item['version'], 64),
      login,
      models,
      defaultModel,
      concurrency,
      chatBridgeReady,
      error: boundedText(item['error'], 2000),
      mcp: this.normalizeMcpEvidence(item['mcp'], adapterType),
      connectionState: capabilityConnectionState(status),
      health: capabilityHealth(status),
    };
  }

  /**
   * M02：只接受带 schemaVersion、客户端版本、检查时间和平台归属的工具摘要。
   * 旧版客户端（缺字段）或平台不符一律视为无可信证据，而不是降级成“正常”。
   */
  private normalizeMcpEvidence(raw: unknown, adapterType: AgentCapabilityKind): DeviceMcpEvidence | null {
    if (!raw || typeof raw !== 'object') return null;
    const item = raw as Record<string, unknown>;
    if (Number(item['schemaVersion']) !== MCP_EVIDENCE_SCHEMA_VERSION) return null;
    const checkedAt = boundedText(item['checkedAt'], 64);
    const checkedMs = checkedAt ? Date.parse(checkedAt) : Number.NaN;
    if (!checkedAt || !Number.isFinite(checkedMs)) return null;
    const now = this.now();
    if (checkedMs > now + MCP_FUTURE_SKEW_MS || checkedMs < now - MCP_MAX_AGE_MS) return null;
    const platform = boundedText(item['platform'], 64);
    if (platform && canonicalMcpPlatform(platform) !== canonicalMcpPlatform(adapterType)) return null;
    const rawState = boundedText(item['state'], 32)?.toLowerCase() ?? '';
    if (!(DEVICE_MCP_STATES as readonly string[]).includes(rawState)) return null;
    const clientVersion = boundedText(item['clientVersion'], 64);
    // 旧版上报缺少客户端版本时不能判正常，但保留“已配置/未验证”供排查。
    const state = rawState === 'ready' && !clientVersion ? 'unverified' : (rawState as DeviceMcpState);
    const rawCount = Number(item['toolCount']);
    const toolCount = Number.isInteger(rawCount) && rawCount >= 0 && rawCount <= 2000 ? rawCount : null;
    const tools = sanitizeModels(item['tools']).filter((name) => MCP_TOOL_NAME_RE.test(name))
      .slice(0, MAX_MCP_TOOLS);
    const keyTools = sanitizeModels(item['keyTools']).filter((name) => MCP_TOOL_NAME_RE.test(name))
      .slice(0, MAX_MCP_KEY_TOOLS);
    const rawFailure = boundedText(item['failure'], 32)?.toLowerCase() ?? null;
    const failure = rawFailure && (DEVICE_MCP_FAILURES as readonly string[]).includes(rawFailure)
      ? (rawFailure as DeviceMcpFailure)
      : state === 'ready' && toolCount === 0 ? 'tools_missing' : null;
    const rawSequence = Number(item['sequence']);
    const sequence = Number.isInteger(rawSequence) && rawSequence >= 0 ? rawSequence : 0;
    return {
      schemaVersion: MCP_EVIDENCE_SCHEMA_VERSION,
      state,
      toolCount: toolCount ?? (item['tools'] === undefined ? null : tools.length),
      tools,
      keyTools,
      clientVersion: clientVersion ?? '',
      checkedAt: new Date(checkedMs).toISOString(),
      failure,
      sequence,
    };
  }

  /** 设备团队是硬边界；个人设备允许把本地 Agent 归到 owner 真正加入的团队。 */
  private resolveLocalAgentTeam(device: DeviceRow, requested: string | null): string | null {
    const target = requested ?? device.team_id ?? null;
    if (!target) return null;
    if (device.team_id && target !== device.team_id) {
      throw new DeviceError('FORBIDDEN', '智能体团队与设备归属不一致', 403);
    }
    const team = this.handle.sqlite.prepare('SELECT id FROM teams WHERE id = ?').get(target) as
      { id: string } | undefined;
    if (!team) throw new DeviceError('NOT_FOUND', '智能体团队不存在', 404);
    if (!device.team_id && device.owner_id && device.owner_id !== 'dashboard') {
      const member = this.handle.sqlite
        .prepare('SELECT 1 AS ok FROM memberships WHERE team_id = ? AND user_id = ?')
        .get(target, device.owner_id) as { ok: number } | undefined;
      if (!member) throw new DeviceError('FORBIDDEN', '设备所有者不属于该团队', 403);
    }
    return target;
  }

  listPlanningCapabilities(deviceId: string, teamId: string, ownerId: string): AgentCapabilityView[] {
    const ids = desktopAgentIds(this.handle, deviceId, teamId, ownerId);
    return this.listAgentCapabilities(deviceId).filter(agent =>
      agent.enabled && (!ids.size || (agent.agentId != null && ids.has(agent.agentId))));
  }

  listAgentCapabilities(deviceId: string): AgentCapabilityView[] {
    const rows = this.handle.sqlite
      .prepare(
        `SELECT * FROM device_agent_capabilities WHERE device_id = ?
          ORDER BY source, kind, local_agent_id`,
      )
      .all(deviceId) as CapabilityRow[];
    return rows.map((row) => this.toCapability(row));
  }

  /** 绑定到设备的 Agent 及其可选模型；用于把配置模型并入探测快照。 */
  listBoundAgents(deviceId: string): Array<{
    id: string;
    kind: string;
    localAgentId: string | null;
    models: string[];
  }> {
    const rows = this.handle.sqlite
      .prepare(
        `SELECT id, lower(adapter_type) AS kind, local_agent_id, available_models
           FROM agents WHERE device_id = ?`,
      )
      .all(deviceId) as Array<{
      id: string;
      kind: string;
      local_agent_id: string | null;
      available_models: string;
    }>;
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      localAgentId: row.local_agent_id,
      models: parseModels(row.available_models),
    }));
  }

  /** 兼容旧调用：建立一条使用新 connectionId 的租约。 */
  markOnline(id: string): void {
    this.connect(id, `legacy-${randomUUID()}`);
  }

  markOffline(id: string): void {
    this.disconnectAll(id, 4000, 'offline');
  }

  /** 吊销：状态立即 revoked；租约与能力快照同时失效（隧道断开由 registry 负责）。 */
  revoke(id: string, scope?: DeviceScope): DeviceView {
    if (!this.get(id, scope)) throw new DeviceError('NOT_FOUND', '设备不存在', 404);
    const nowIso = iso(this.now());
    const apply = this.handle.sqlite.transaction(() => {
      this.handle.sqlite
        .prepare(
          "UPDATE devices SET status = 'revoked', revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
        )
        .run(nowIso, id);
      this.handle.sqlite
        .prepare(
          `UPDATE device_leases SET state = 'disconnected', disconnected_at = ?, close_reason = 'revoked', updated_at = ?
            WHERE device_id = ?`,
        )
        .run(nowIso, nowIso, id);
      this.markDeviceAgentsOffline(id, nowIso);
    });
    apply();
    return this.toView(this.requireDeviceRow(id));
  }

  /** 设备绑定团队必须真实存在，且当前身份是该团队成员（dashboard 全局身份除外）。 */
  private assertTeamBinding(owner: DeviceOwner, teamId: string | null): void {
    if (!teamId) return;
    const team = this.handle.sqlite.prepare('SELECT id FROM teams WHERE id = ?').get(teamId) as
      { id: string } | undefined;
    if (!team) throw new DeviceError('NOT_FOUND', '团队不存在', 404);
    if (!ownerCanAccessTeam(owner, teamId)) {
      throw new DeviceError('FORBIDDEN', '无权把设备绑定到该团队', 403);
    }
  }

  private scopeWhere(scope?: DeviceScope): { where: string; params: Array<string | null> } {
    if (!scope || scope.global) return { where: '', params: [] };
    const teams = [...new Set((scope.teamIds ?? []).filter(Boolean))];
    if (teams.length > 0) {
      const placeholders = teams.map(() => '?').join(', ');
      if (scope.ownerId) {
        return {
          where: `WHERE (d.team_id IN (${placeholders}) OR (d.team_id IS NULL AND d.owner_id = ?))`,
          params: [...teams, scope.ownerId],
        };
      }
      return { where: `WHERE d.team_id IN (${placeholders})`, params: teams };
    }
    if (scope.teamId) return { where: 'WHERE d.team_id = ?', params: [scope.teamId] };
    // 无团队范围时 owner 只代表“个人设备”；团队设备必须来自 membership 推导的 teamIds。
    if (scope.ownerId) {
      return { where: 'WHERE d.owner_id = ? AND d.team_id IS NULL', params: [scope.ownerId] };
    }
    return { where: 'WHERE 1 = 0', params: [] };
  }

  private inScope(row: DeviceRow, scope?: DeviceScope): boolean {
    if (!scope || scope.global) return true;
    const teams = [...new Set((scope.teamIds ?? []).filter(Boolean))];
    if (teams.length > 0) {
      if (row.team_id && teams.includes(row.team_id)) return true;
      return row.team_id === null && Boolean(scope.ownerId) && row.owner_id === scope.ownerId;
    }
    if (scope.teamId) return row.team_id === scope.teamId;
    if (scope.ownerId) return row.owner_id === scope.ownerId && row.team_id === null;
    return false;
  }

  private requireDeviceRow(id: string): DeviceRow {
    const row = this.handle.sqlite.prepare(`${DEVICE_WITH_LEASE} WHERE d.id = ?`).get(id) as
      DeviceRow | undefined;
    if (!row) throw new DeviceError('NOT_FOUND', '设备不存在', 404);
    return row;
  }

  private requireLease(id: string): DeviceLeaseView {
    const lease = this.lease(id);
    if (!lease) throw new DeviceError('NOT_FOUND', '设备租约不存在', 404);
    return lease;
  }

  private toView(row: DeviceRow): DeviceView {
    const now = this.now();
    const leaseActive =
      row.lease_state === 'connected' &&
      row.lease_expires_at !== null &&
      Date.parse(row.lease_expires_at) > now;
    const revoked = Boolean(row.revoked_at);
    return {
      id: row.id,
      name: row.name,
      fingerprint: row.fingerprint,
      status: revoked ? 'revoked' : leaseActive ? 'online' : 'offline',
      latencyMs: row.latency_ms,
      version: row.version,
      pairedAt: row.paired_at,
      lastSeenAt: row.last_seen_at,
      revokedAt: row.revoked_at,
      ownerId: row.owner_id,
      teamId: row.team_id,
      connectionState: leaseActive && !revoked ? 'connected' : 'disconnected',
      heartbeatAt: row.lease_heartbeat_at ?? row.last_seen_at,
      leaseExpiresAt: row.lease_expires_at,
    };
  }

  private toLease(row: DeviceLeaseRow): DeviceLeaseView {
    return {
      deviceId: row.device_id,
      connectionId: row.connection_id,
      ownerId: row.owner_id,
      teamId: row.team_id,
      state: row.state === 'connected' ? 'connected' : 'disconnected',
      connectedAt: row.connected_at,
      heartbeatAt: row.last_heartbeat_at,
      expiresAt: row.expires_at,
      disconnectedAt: row.disconnected_at,
      closeCode: row.close_code,
      closeReason: row.close_reason,
      updatedAt: row.updated_at,
    };
  }

  /** 设备离线/解绑时的统一降级：能力快照和绑定 Agent 都不能继续显示可用。 */
  private markDeviceAgentsOffline(deviceId: string, nowIso: string): void {
    this.handle.sqlite
      .prepare(
        `UPDATE device_agent_capabilities
            SET connection_state = 'offline', status = CASE WHEN enabled = 0 THEN 'paused' ELSE 'offline' END,
                last_heartbeat_at = ?, updated_at = ?
          WHERE device_id = ?`,
      )
      .run(nowIso, nowIso, deviceId);
    this.handle.sqlite
      .prepare(
        `UPDATE agents SET health = 'offline', connection_state = 'offline',
           last_heartbeat_at = ?, updated_at = ? WHERE device_id = ?`,
      )
      .run(nowIso, nowIso, deviceId);
  }

  private toCapability(row: CapabilityRow): AgentCapabilityView {
    return {
      deviceId: row.device_id,
      kind: row.kind as AgentCapabilityKind,
      agentId: row.agent_id,
      ownerId: row.owner_id,
      teamId: row.team_id,
      localAgentId: row.local_agent_id || null,
      name: row.name,
      enabled: Boolean(row.enabled),
      defaultModel: row.default_model,
      source: row.source === 'local' ? 'local' : 'probe',
      chatBridgeReady: Boolean(row.chat_bridge_ready),
      installed: Boolean(row.installed),
      version: row.version,
      login: (['logged-in', 'logged-out', 'unknown'].includes(row.login)
        ? row.login
        : 'unknown') as AgentLoginState,
      models: parseModels(row.models_json),
      concurrency: row.concurrency,
      status: (AGENT_CAPABILITY_STATUSES as readonly string[]).includes(row.status)
        ? (row.status as AgentCapabilityStatus)
        : 'missing',
      ...(row.error ? { error: row.error } : {}),
      connectionState: row.connection_state as AgentCapabilityView['connectionState'],
      observedAt: row.observed_at,
      heartbeatAt: row.last_heartbeat_at,
      mcp: row.mcp_schema_version === 1 && row.mcp_state && row.mcp_checked_at
        ? {
            schemaVersion: 1,
            state: (DEVICE_MCP_STATES as readonly string[]).includes(row.mcp_state)
              ? (row.mcp_state as DeviceMcpState)
              : 'unverified',
            toolCount: Number.isInteger(row.mcp_tool_count) ? row.mcp_tool_count : null,
            tools: parseModels(row.mcp_tools_json ?? '[]').slice(0, MAX_MCP_TOOLS),
            keyTools: parseModels(row.mcp_key_tools_json ?? '[]').slice(0, MAX_MCP_KEY_TOOLS),
            clientVersion: row.mcp_client_version ?? '',
            checkedAt: row.mcp_checked_at,
            failure: row.mcp_failure && (DEVICE_MCP_FAILURES as readonly string[]).includes(row.mcp_failure)
              ? (row.mcp_failure as DeviceMcpFailure)
              : null,
            sequence: Number.isInteger(row.mcp_sequence) ? (row.mcp_sequence ?? 0) : 0,
          }
        : null,
    };
  }
}

function isLocalAgentReport(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const item = raw as Record<string, unknown>;
  return (
    (typeof item['localAgentId'] === 'string' && item['localAgentId'].trim().length > 0) ||
    item['source'] === 'local'
  );
}

/** 桌面库状态词 → capability 状态；未知状态按 missing，绝不当作可用。 */
function normalizeCapabilityStatus(raw: string, enabled: boolean): AgentCapabilityStatus {
  if (!enabled || raw === 'paused' || raw === 'disabled') return 'paused';
  switch (raw) {
    case 'ok':
    case 'idle':
    case 'working':
    case 'connected':
    case 'online':
    case 'ready':
      return 'ok';
    case 'missing':
    case 'not-installed':
      return 'missing';
    case 'logged-out':
    case 'unauthenticated':
      return 'logged-out';
    case 'timeout':
      return 'timeout';
    case 'offline':
      return 'offline';
    case 'error':
    case 'failed':
      return 'error';
    default:
      return 'missing';
  }
}

function parseModels(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    return sanitizeModels(JSON.parse(raw) as unknown);
  } catch {
    return [];
  }
}

function capabilityConnectionState(
  status: AgentCapabilityStatus,
): AgentCapabilityView['connectionState'] {
  switch (status) {
    case 'ok':
      return 'connected';
    case 'paused':
    case 'offline':
      return 'offline';
    case 'logged-out':
      return 'logged-out';
    case 'missing':
      return 'missing';
    case 'timeout':
      return 'timeout';
    default:
      return 'error';
  }
}

function capabilityHealth(status: AgentCapabilityStatus): string {
  switch (status) {
    case 'ok':
      return 'connected';
    case 'logged-out':
      return 'unauthenticated';
    case 'paused':
    case 'offline':
      return 'offline';
    case 'missing':
      return 'missing';
    default:
      return 'error';
  }
}
