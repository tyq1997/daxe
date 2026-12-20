/**
 * TAN-11065 (C10)：用户授权的 OpenClaw Gateway 会话服务。
 *
 * 只把「已授权的用户 + 团队 + Agent + vault 凭据引用 + 设备 + 会话名」映射到
 * Daxe 连接记录；scope 复用 E02 的 MCP 能力模型，Daxe Memory 读写也由同一 scope 决定。
 * 服务本身不启动 Gateway、不读取生产环境、不接收令牌明文。
 */
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import {
  OPENCLAW_GATEWAY_TOOL_SCOPES,
  OPENCLAW_PLATFORM_ID,
  filterOpenClawGatewayTools,
  migrateOpenClawPlatformConfig,
  normalizeOpenClawPlatformId,
} from '@daex/core';
import {
  OpenClawGatewayError,
  OpenClawGatewaySession,
  writebackFromEvent,
  type OpenClawGatewayEvent,
  type OpenClawGatewayTransport,
} from '@daex/adapters';
import { appError } from '../../http/errors.ts';
import type { DbHandle } from '../../db/client.ts';
import { openClawGatewaySessions, type OpenClawGatewaySessionRow } from '../../db/schema.ts';
import type { SecretVault } from '../secrets/vault.ts';
import type { AgentConnectionService } from '../agent-connections/service.ts';
import type { Role } from '../teams/roles.ts';

export interface OpenClawGatewayTransportFactoryInput {
  credentialRef: string;
  deviceId: string;
  sessionKey: string;
  ownerId: string;
  teamId: string | null;
  scopes: readonly string[];
  /** 真实 transport 可用它从保险库取令牌；测试注入的 transport 不使用该字段。 */
  vault?: Pick<SecretVault, 'resolve'>;
}

export interface OpenClawGatewayServiceDeps {
  db: () => DbHandle;
  agentConnections: () => AgentConnectionService;
  transportFactory: (input: OpenClawGatewayTransportFactoryInput) => OpenClawGatewayTransport;
  vault?: () => Pick<SecretVault, 'get' | 'resolve'>;
  now?: () => Date;
  timeoutMs?: number;
}

export interface AuthorizeGatewaySessionInput {
  actorId: string;
  teamId: string | null;
  teamIds: readonly string[];
  /** 由路由按 Agent 归属团队解析；个人 Agent 为 null（个人凭据归属即最高权限）。 */
  role: Role | null;
  agentId: string;
  credentialRef: string;
  deviceId: string;
  sessionKey: string;
  scopes: readonly string[];
}

export interface OpenClawGatewaySessionView {
  id: string;
  connectionId: string;
  scopeKey: string;
  platformId: string;
  deviceId: string;
  sessionKey: string;
  ownerId: string;
  teamId: string | null;
  scopes: readonly string[];
  state: string;
  upstreamSessionId: string | null;
  lastCursor: number;
  createdAt: string;
  updatedAt: string;
}

const ALL_TOOLS = Object.keys(OPENCLAW_GATEWAY_TOOL_SCOPES);
const KNOWN_SCOPES = new Set([
  'read', 'write', 'issue:read', 'issue:create', 'issue:update',
  'issue:archive', 'issue:claim', 'issue:approve',
]);

/**
 * 工具 scope 的上限来自角色/授权，而不是客户端声明：
 * - owner/admin：可用全部已声明 scope；
 * - member：可读与常规事项写，不含归档/审批/全局 write；
 * - viewer：只读；
 * - 个人归属（无团队角色）：个人凭据批准等同于 owner。
 */
const ROLE_SCOPES: Record<Role, readonly string[]> = {
  owner: [...KNOWN_SCOPES],
  admin: [...KNOWN_SCOPES],
  member: ['read', 'issue:read', 'issue:create', 'issue:update', 'issue:claim'],
  viewer: ['read', 'issue:read'],
};

function scopesForRole(role: Role | null, teamId: string | null): readonly string[] {
  if (!teamId) return ROLE_SCOPES.owner;
  return role ? ROLE_SCOPES[role] : [];
}

function toolsForScopes(scopes: readonly string[]): string[] {
  const granted = new Set(scopes);
  return ALL_TOOLS.filter((tool) =>
    (OPENCLAW_GATEWAY_TOOL_SCOPES[tool] ?? []).some((scope) => granted.has(scope)),
  );
}

function parseList(value: string): string[] {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

export class OpenClawGatewayService {
  private readonly active = new Map<string, OpenClawGatewaySession>();
  private readonly deps: OpenClawGatewayServiceDeps;

  constructor(deps: OpenClawGatewayServiceDeps) {
    this.deps = deps;
  }

  private now(): string {
    return (this.deps.now?.() ?? new Date()).toISOString();
  }

  private row(id: string): OpenClawGatewaySessionRow {
    const row = this.deps.db().db
      .select()
      .from(openClawGatewaySessions)
      .where(eq(openClawGatewaySessions.id, id))
      .get();
    if (!row) throw appError('NOT_FOUND', 'Gateway 会话不存在');
    return row;
  }

  private view(row: OpenClawGatewaySessionRow): OpenClawGatewaySessionView {
    return {
      id: row.id,
      connectionId: row.connectionId,
      // 哈希后的作用域标识，不含任何可反推的凭据。
      scopeKey: row.scopeKey,
      platformId: row.platformId,
      deviceId: row.deviceId,
      sessionKey: row.sessionKey,
      ownerId: row.ownerId,
      teamId: row.teamId,
      scopes: parseList(row.scopesJson),
      state: row.state,
      upstreamSessionId: row.upstreamSessionId,
      lastCursor: row.lastCursor,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  /**
   * TAN-11065：把 TAN-11037 的 `openclaud` 旧标识/旧配置迁移为 OpenClaw 规范值。
   * 只更新调用涉及的 Agent 与其连接，保留旧记录可回滚，不触碰其它 Agent。
   */
  migrateLegacyAgent(agentId: string): { migrated: boolean; config: Record<string, unknown> } {
    const handle = this.deps.db();
    const row = handle.sqlite
      .prepare('SELECT platform_id AS platformId, platform_config AS platformConfig FROM agents WHERE id = ?')
      .get(agentId) as { platformId: string | null; platformConfig: string } | undefined;
    if (!row) throw appError('NOT_FOUND', `agent 不存在：${agentId}`);
    let config: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(row.platformConfig);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        config = parsed as Record<string, unknown>;
      }
    } catch {
      config = {};
    }
    const migratedConfig: Record<string, unknown> = { ...migrateOpenClawPlatformConfig(config) };
    const isLegacy = row.platformId === 'openclaud';
    const changed = JSON.stringify(migratedConfig) !== JSON.stringify(config);
    if (!isLegacy && !changed) return { migrated: false, config: migratedConfig };
    handle.sqlite.transaction(() => {
      handle.sqlite
        .prepare(`UPDATE agents SET platform_id = ?, platform_config = ?, updated_at = ? WHERE id = ?`)
        .run(
          isLegacy ? OPENCLAW_PLATFORM_ID : row.platformId,
          JSON.stringify(migratedConfig),
          this.now(),
          agentId,
        );
      handle.sqlite
        .prepare(`UPDATE agent_connections SET platform_id = ?, updated_at = ? WHERE agent_id = ? AND platform_id = 'openclaud'`)
        .run(OPENCLAW_PLATFORM_ID, this.now(), agentId);
      handle.sqlite
        .prepare(`UPDATE openclaw_gateway_sessions SET state = 'revoked', updated_at = ? WHERE scope_key LIKE 'legacy-%' AND connection_id IN (SELECT id FROM agent_connections WHERE agent_id = ?)`)
        .run(this.now(), agentId);
      handle.sqlite
        .prepare(`INSERT OR IGNORE INTO legacy_migration_ledger (id, kind, source_id, target_id, owner_key, created_at) VALUES (?, 'openclaw-platform', ?, ?, ?, ?)`)
        .run(
          `openclaw-agent:${agentId}`,
          `openclaud:${agentId}`,
          `openclaw:${agentId}`,
          agentId,
          this.now(),
        );
    })();
    return { migrated: true, config: migratedConfig };
  }

  async authorize(input: AuthorizeGatewaySessionInput): Promise<OpenClawGatewaySessionView> {
    const actorId = input.actorId?.trim();
    if (!actorId) throw appError('UNAUTHORIZED', '授权 Gateway 会话需要登录');
    const agent = this.deps.db().sqlite
      .prepare('SELECT id, team_id AS teamId, platform_id AS platformId, adapter_type AS adapterType FROM agents WHERE id = ?')
      .get(input.agentId) as
      | { id: string; teamId: string | null; platformId: string | null; adapterType: string | null }
      | undefined;
    if (!agent) throw appError('NOT_FOUND', `agent 不存在：${input.agentId}`);
    if (!normalizeOpenClawPlatformId(agent.platformId)) {
      throw appError('VALIDATION_ERROR', '请为该 Gateway 选择 OpenClaw 智能体');
    }
    const teamId = input.teamId ?? agent.teamId;
    if (input.teamId && input.teamId !== agent.teamId) {
      throw appError('FORBIDDEN', '请求团队与 Agent 所属团队不一致');
    }
    if (agent.teamId && teamId !== agent.teamId) {
      throw appError('FORBIDDEN', '团队范围不一致');
    }
    // 声明的 scope 与角色/授权取交集；不能靠客户端声明放大到归档/审批等能力。
    const allowed = new Set(scopesForRole(input.role, teamId));
    const scopes = [...new Set(
      input.scopes.filter((scope) => KNOWN_SCOPES.has(scope) && allowed.has(scope)),
    )];
    if (scopes.length === 0) throw appError('FORBIDDEN', '角色未授予任何请求的 Gateway scope');

    const credentialRef = input.credentialRef?.trim() ?? '';
    if (!credentialRef) throw appError('VALIDATION_ERROR', '缺少 vault 凭据引用');
    this.deps.vault?.().get(credentialRef);

    const transport = this.deps.transportFactory({
      credentialRef,
      deviceId: input.deviceId,
      sessionKey: input.sessionKey,
      ownerId: actorId,
      teamId,
      scopes,
      ...(this.deps.vault ? { vault: this.deps.vault() } : {}),
    });
    const session = new OpenClawGatewaySession({
      credentialRef,
      deviceId: input.deviceId,
      sessionKey: input.sessionKey,
      ownerId: actorId,
      teamId,
      scopes,
      transport,
      ...(this.deps.timeoutMs ? { timeoutMs: this.deps.timeoutMs } : {}),
    });
    // 握手成功前不写任何历史平台配置、连接记录或会话记录；失败即回滚连接。
    const hello = await session.attach();
    let connectionId: string | undefined;
    try {
      const migration = this.migrateLegacyAgent(agent.id);
      const connection = this.deps.agentConnections().bind({
        agentId: agent.id,
        platformId: OPENCLAW_PLATFORM_ID,
        deviceId: input.deviceId,
        accountRef: credentialRef,
        cwd: '',
        sessionKey: input.sessionKey,
        ...(hello.sessionId ? { upstreamSessionId: hello.sessionId } : {}),
      });
      connectionId = connection.id;

      const id = randomUUID();
      const now = this.now();
      const handle = this.deps.db();
      handle.sqlite
        .prepare(
          `INSERT INTO openclaw_gateway_sessions
            (id, connection_id, scope_key, platform_id, device_id, account_ref, session_key,
             owner_id, team_id, scopes_json, config_json, upstream_session_id, state,
             last_cursor, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'attached', 0, ?, ?)
           ON CONFLICT(scope_key) DO UPDATE SET
             connection_id = excluded.connection_id,
             state = 'attached',
             scopes_json = excluded.scopes_json,
             config_json = excluded.config_json,
             upstream_session_id = excluded.upstream_session_id,
             updated_at = excluded.updated_at`,
        )
        .run(
          id,
          connection.id,
          session.scopeKey,
          OPENCLAW_PLATFORM_ID,
          input.deviceId,
          credentialRef,
          input.sessionKey,
          actorId,
          teamId,
          JSON.stringify(scopes),
          JSON.stringify(migration.config),
          hello.sessionId ?? null,
          now,
          now,
        );
      const row = this.deps.db().db
        .select()
        .from(openClawGatewaySessions)
        .where(eq(openClawGatewaySessions.scopeKey, session.scopeKey))
        .get()!;
      this.active.set(row.id, session);
      this.deps.agentConnections().recordCapability(
        connection.id,
        'mcp',
        scopes.includes('read') || scopes.some((scope) => scope.startsWith('issue:')) ? 'configured' : 'unavailable',
        'Gateway scope 已授权；工具发现需 doctor --probe 实证',
      );
      this.deps.agentConnections().recordCapability(
        connection.id,
        'memory',
        scopes.includes('read') || scopes.includes('write') ? 'configured' : 'unavailable',
        'Daxe Memory 读写按同一团队 scope 过滤',
      );
      return this.view(row);
    } catch (error) {
      // 连接回滚：关闭已握手的 transport，取消刚绑定的连接，避免留下悬挂会话。
      try { await session.revoke(); } catch { /* 握手未完全建立时尽力而为 */ }
      if (connectionId) {
        try { this.deps.agentConnections().setGatewayState(connectionId, 'canceled'); } catch { /* 同上 */ }
      }
      throw error;
    }
  }

  get(id: string): OpenClawGatewaySessionView {
    return this.view(this.row(id));
  }

  /**
   * 列表遵守显式团队上下文：带 teamId 只返回该团队会话；不带 teamId 只返回本人个人会话。
   * 不再用「所有成员团队」的并集，避免未显式选团队时跨团队暴露。
   */
  list(ownerId: string, teamId: string | null): OpenClawGatewaySessionView[] {
    return this.deps.db().db
      .select()
      .from(openClawGatewaySessions)
      .all()
      .filter((row) => teamId
        ? row.teamId === teamId
        : row.teamId === null && row.ownerId === ownerId)
      .map((row) => this.view(row));
  }

  private session(id: string): { row: OpenClawGatewaySessionRow; session: OpenClawGatewaySession } {
    const row = this.row(id);
    if (row.state === 'revoked') throw appError('FORBIDDEN', 'Gateway 会话已撤销');
    const session = this.active.get(id);
    if (!session) throw appError('NOT_FOUND', 'Gateway 会话未附加到当前进程，请重新授权');
    return { row, session };
  }

  /** 事件回写：只按 runId 精确匹配连接，重复 seq/事件 ID 不重复入账。 */
  private absorb(id: string, events: readonly OpenClawGatewayEvent[]): OpenClawGatewaySessionView {
    const row = this.row(id);
    let cursor = row.lastCursor;
    let upstream = row.upstreamSessionId;
    for (const event of events) {
      const writeback = writebackFromEvent(event);
      if (writeback?.sessionId && !upstream) upstream = writeback.sessionId;
      if (typeof event.seq === 'number') cursor = Math.max(cursor, event.seq);
      if (!writeback) continue;
      if (writeback.runId) {
        this.deps.agentConnections().recordRunEvent(
          writeback.runId,
          { type: event.event, payload: event.payload ?? {}, ...(typeof event.seq === 'number' ? { seq: event.seq } : {}) },
          { ...(writeback.jobId ? { jobId: writeback.jobId } : {}) },
        );
      }
      const kind = writeback.kind === 'canceled'
        ? 'canceled'
        : writeback.kind === 'approval'
          ? 'approval'
          : 'mcp';
      this.deps.agentConnections().recordGatewayEvent(row.connectionId, {
        kind,
        ...(writeback.runId ? { runId: writeback.runId } : {}),
        ...(writeback.jobId ? { jobId: writeback.jobId } : {}),
        detail: writeback.detail,
      });
    }
    this.deps.db().sqlite
      .prepare('UPDATE openclaw_gateway_sessions SET last_cursor = ?, upstream_session_id = ?, updated_at = ? WHERE id = ?')
      .run(cursor, upstream, this.now(), id);
    return this.get(id);
  }

  async events(
    id: string,
    options: { cursor?: number; limit?: number; timeoutMs?: number } = {},
  ): Promise<{ view: OpenClawGatewaySessionView; events: OpenClawGatewayEvent[] }> {
    const { row, session } = this.session(id);
    const events = await session.pollEvents(
      options.cursor ?? row.lastCursor,
      Math.min(200, Math.max(1, options.limit ?? 100)),
    );
    return { view: this.absorb(id, events), events };
  }

  async wait(
    id: string,
    events: readonly string[],
    timeoutMs?: number,
  ): Promise<{ view: OpenClawGatewaySessionView; event: OpenClawGatewayEvent | null }> {
    const { session } = this.session(id);
    const event = await session.waitForEvent(
      events,
      Math.min(300_000, Math.max(1, timeoutMs ?? this.deps.timeoutMs ?? 15_000)),
    );
    return { view: this.absorb(id, event ? [event] : []), event };
  }

  async send(id: string, text: string): Promise<OpenClawGatewaySessionView> {
    const { session } = this.session(id);
    await session.sendMessage(text);
    return this.get(id);
  }

  tools(id: string, role: Role | null): {
    mcp: string[];
    memory: { read: boolean; write: boolean };
  } {
    const { row, session } = this.session(id);
    const scopes = parseList(row.scopesJson);
    // 会话授权 scope 与当前角色上限再取一次交集；角色降级后不会继续放大工具。
    const roleAllowed = new Set(toolsForScopes(scopesForRole(role, row.teamId)));
    const authorizedTools = session ? session.allowedTools(ALL_TOOLS) : filterOpenClawGatewayTools(ALL_TOOLS, scopes);
    const mcp = authorizedTools.filter((tool) => roleAllowed.has(tool));
    return {
      mcp,
      memory: {
        read: mcp.includes('search_team_memory'),
        write: mcp.includes('save_team_memory'),
      },
    };
  }

  async revoke(id: string): Promise<OpenClawGatewaySessionView> {
    const row = this.row(id);
    const session = this.active.get(id);
    if (session) await session.revoke();
    this.active.delete(id);
    this.deps.db().sqlite
      .prepare(`UPDATE openclaw_gateway_sessions SET state = 'revoked', updated_at = ? WHERE id = ?`)
      .run(this.now(), id);
    this.deps.agentConnections().setGatewayState(row.connectionId, 'canceled');
    return this.get(id);
  }
}

export { OpenClawGatewayError };
