/**
 * TAN-11025 返修：按所选连接方式签发/绑定对应凭据，并用生成配置的实际入口做自检。
 * native -> 用户作用域 MCP 凭据（/api/mcp）
 * bridge -> Agent Worker 密钥（/api/agent-worker/mcp）
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import {
  EXECUTOR_SCOPE_PREFIX, MCP_SCOPES, MCP_TOOL_POLICIES, WORKER_MCP_TOOLS,
  type McpAuthService, type McpIdentity,
} from '../mcp-auth/service.ts';
import { buildMcpConnectionConfig, findMcpConnectPlatform } from './config.ts';

const CreateConnection = z.strictObject({
  name: z.string().trim().min(1).max(80),
  platformId: z.enum(['codex', 'workbuddy', 'coze', 'doubao', 'anti-gravity', 'deepseek-harness', 'openclaud', 'deepseek-superagent']),
  mode: z.enum(['native', 'bridge']).optional(),
  agentId: z.string().trim().min(1).optional(),
  scopes: z.array(z.enum(MCP_SCOPES)).min(1).max(MCP_SCOPES.length).default(['read']),
  teamIds: z.array(z.string().trim().min(1)).max(100).optional(),
  /** TAN-11075：项目/执行器选择器，签发后写入凭据 scope，不落明文。 */
  projectIds: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
  agentIds: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
  binding: z.enum(['local', 'remote']).default('local'),
  ttlSeconds: z.number().int().min(30).max(30 * 24 * 3600).default(86400),
});
const IdParam = z.strictObject({ id: z.string().trim().min(1) });
const TestBody = z.strictObject({ token: z.string().trim().min(1) });

interface ConnectionRow {
  id: string;
  user_id: string;
  platform_id: string;
  name: string;
  mode: 'native' | 'bridge';
  credential_id: string | null;
  agent_id: string | null;
  scopes: string;
  binding: 'local' | 'remote';
  team_ids: string;
  created_at: string;
  revoked_at: string | null;
  ttl_seconds: number;
  expires_at: string | null;
}

export interface McpConnectOptions {
  service: () => McpAuthService;
  db: () => DbHandle;
  authenticate: (request: FastifyRequest) => { userId: string; displayName: string };
  /** 校验当前用户能否管理该外部 Agent 的 Worker 密钥。 */
  authorizeAgent: (request: FastifyRequest, agentId: string) => void;
  /** 按绑定类型取地址：本机绑定只能用回环，远程绑定才用 DAEX_MCP_PUBLIC_ORIGIN。 */
  origin: (binding: 'local' | 'remote') => string;
  /** 线上远程入口发布开关；关闭时拒绝签发新的远程凭据。 */
  remoteEnabled: () => boolean;
  /** 使用配置生成的真实入口（HTTP/HTTPS）做工具发现。 */
  discover: (endpoint: string, token: string, binding: 'local' | 'remote') => Promise<{ ok: boolean; tools: string[]; detail?: string }>;
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw appError('VALIDATION_ERROR', '请检查输入参数', result.error.issues);
  return result.data;
}

function configFor(options: McpConnectOptions, row: ConnectionRow) {
  const platform = findMcpConnectPlatform(row.platform_id);
  if (!platform) throw appError('VALIDATION_ERROR', `未知平台：${row.platform_id}`);
  return buildMcpConnectionConfig({
    platformId: platform.id,
    origin: options.origin(row.binding),
    // bridge 的 credential_id 是连接级 Worker 凭据；客户端配置引用仍然是 Agent ID。
    credentialId: row.mode === 'bridge' ? row.agent_id ?? '' : row.credential_id ?? '',
    scopes: JSON.parse(row.scopes) as string[],
    binding: row.binding,
    teamIds: JSON.parse(row.team_ids) as string[],
    mode: row.mode,
    ...(row.agent_id ? { workerAgentId: row.agent_id } : {}),
  });
}

function requireRow(options: McpConnectOptions, userId: string, id: string): ConnectionRow {
  const row = options.db().sqlite.prepare(
    'SELECT * FROM mcp_connections WHERE id = ? AND user_id = ? AND revoked_at IS NULL',
  ).get(id, userId) as ConnectionRow | undefined;
  if (!row) throw appError('NOT_FOUND', '连接不存在或已撤销');
  return row;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * 一条连接一份 Worker 凭据：以 connection_id 为主键，轮换只影响当前连接；
 * scopes_json 必须来自该连接所选 scopes，不能再用 Agent 级共享密钥。
 */
function issueWorkerToken(
  db: DbHandle,
  connectionId: string,
  agentId: string,
  scopes: string[],
  ttlSeconds: number,
  createdAt = new Date().toISOString(),
): string {
  const token = `daxe_agent_${randomBytes(32).toString('base64url')}`;
  const expiresAt = new Date(Date.parse(createdAt) + ttlSeconds * 1000).toISOString();
  db.sqlite.prepare(
    `INSERT INTO mcp_worker_credentials
       (id, connection_id, agent_id, token_hash, scopes_json, created_at, rotated_at, expires_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL)
     ON CONFLICT(connection_id) DO UPDATE SET
       token_hash = excluded.token_hash,
       scopes_json = excluded.scopes_json,
       rotated_at = excluded.created_at,
       expires_at = excluded.expires_at,
       revoked_at = NULL`,
  ).run(connectionId, connectionId, agentId, hashToken(token), JSON.stringify(scopes), createdAt, expiresAt);
  return token;
}

export function registerMcpConnectRoutes(app: FastifyInstance, options: McpConnectOptions): void {
  const config = { config: { daexMcp: true as const } };

  app.post('/api/mcp/connections', config, async (request, reply) => {
    const actor = options.authenticate(request);
    const input = parse(CreateConnection, request.body);
    const platform = findMcpConnectPlatform(input.platformId)!;
    const mode = input.mode ?? platform.mode;
    if (input.binding === 'remote' && !options.remoteEnabled()) {
      throw appError('SERVICE_UNAVAILABLE', '远程 MCP 入口尚未发布，请联系运维或稍后重试');
    }
    const origin = options.origin(input.binding);
    try {
      const parsed = new URL(origin);
      if (input.binding === 'remote' && parsed.protocol !== 'https:') {
        throw appError('VALIDATION_ERROR', '远程连接必须使用 HTTPS 端点');
      }
    } catch (error) {
      if (error instanceof Error && 'code' in error) throw appError('VALIDATION_ERROR', '服务地址配置无效');
      throw error;
    }
    if (mode === 'bridge' && !input.agentId) {
      throw appError('VALIDATION_ERROR', '桥接连接必须绑定一个外部 Agent（Worker 密钥入口）');
    }
    if (mode === 'native' && input.agentId) {
      throw appError('VALIDATION_ERROR', '原生 MCP 使用用户作用域凭据，不能绑定 Worker 密钥');
    }
    if (mode === 'bridge' && ((input.projectIds?.length ?? 0) > 0 || (input.agentIds?.length ?? 0) > 0)) {
      throw appError('VALIDATION_ERROR', '桥接连接的执行器由 agentId 绑定，项目/执行器选择器请在原生连接上签发');
    }

    const id = randomUUID();
    const createdAt = new Date().toISOString();
    let credentialId: string | null = null;
    let agentId: string | null = null;
    let token = '';
    let credential: Record<string, unknown>;
    let storedScopes: readonly string[] = input.scopes;
    if (mode === 'bridge') {
      options.authorizeAgent(request, input.agentId!);
      agentId = input.agentId!;
      credentialId = id; // 每条连接的 Worker 凭据 ID 与连接 ID 一一对应。
      // 执行器选择器随凭据签发：此 Worker 令牌只能代表该 Agent。
      storedScopes = [...new Set([...input.scopes, `${EXECUTOR_SCOPE_PREFIX}${agentId}`])];
      credential = {
        id,
        name: `${input.platformId}:${input.name}`,
        binding: input.binding,
        scopes: storedScopes,
        teamIds: input.teamIds ?? [],
        expiresAt: new Date(Date.parse(createdAt) + input.ttlSeconds * 1000).toISOString(),
      };
    } else {
      const issued = options.service().issue(actor.userId, {
        name: `${input.platformId}:${input.name}`,
        scopes: input.scopes,
        teamIds: input.teamIds,
        ...(input.projectIds ? { projectIds: input.projectIds } : {}),
        ...(input.agentIds ? { agentIds: input.agentIds } : {}),
        binding: input.binding,
        ttlSeconds: input.ttlSeconds,
      });
      credentialId = issued.credential.id;
      token = issued.token;
      storedScopes = issued.credential.scopes;
      credential = issued.credential as unknown as Record<string, unknown>;
    }

    const insertConnection = () => options.db().sqlite.prepare(
      `INSERT INTO mcp_connections
        (id, user_id, platform_id, name, mode, credential_id, agent_id, scopes, binding, team_ids,
         ttl_seconds, created_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).run(
      id, actor.userId, platform.id, input.name, mode, credentialId, agentId,
      JSON.stringify(storedScopes), input.binding, JSON.stringify(input.teamIds ?? []),
      input.ttlSeconds, createdAt,
    );
    if (mode === 'bridge') {
      // 连接记录与独立凭据同事务落库，避免留下无凭据的桥接连接。
      options.db().sqlite.transaction(() => {
        insertConnection();
        token = issueWorkerToken(options.db(), id, agentId!, [...storedScopes], input.ttlSeconds, createdAt);
      })();
    } else {
      insertConnection();
    }
    const row = requireRow(options, actor.userId, id);
    return reply.header('cache-control', 'no-store').status(201).send({
      id,
      credential,
      token,
      connection: configFor(options, row),
    });
  });

  app.get('/api/mcp/connections', config, async (request) => {
    const actor = options.authenticate(request);
    const rows = options.db().sqlite.prepare(
      `SELECT c.*, COALESCE(w.expires_at, cred.expires_at) AS expires_at
         FROM mcp_connections c
         LEFT JOIN mcp_worker_credentials w
           ON w.connection_id = c.id AND w.revoked_at IS NULL
         LEFT JOIN mcp_credentials cred ON cred.id = c.credential_id
        WHERE c.user_id = ? AND c.revoked_at IS NULL
        ORDER BY c.created_at DESC`,
    ).all(actor.userId) as ConnectionRow[];
    const now = Date.now();
    return {
      remoteEnabled: options.remoteEnabled(),
      items: rows.map((row) => ({
        id: row.id,
        name: row.name,
        platformId: row.platform_id,
        mode: row.mode,
        credentialId: row.credential_id,
        agentId: row.agent_id,
        scopes: JSON.parse(row.scopes) as string[],
        teamIds: JSON.parse(row.team_ids) as string[],
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        status: row.expires_at && Date.parse(row.expires_at) <= now ? 'expired' : 'active',
        connection: configFor(options, row),
      })),
    };
  });

  app.post('/api/mcp/connections/:id/test', config, async (request) => {
    const actor = options.authenticate(request);
    const { id } = parse(IdParam, request.params);
    const { token } = parse(TestBody, request.body);
    const row = requireRow(options, actor.userId, id);
    const identity = options.service().resolve(`Bearer ${token}`);
    if (row.mode === 'bridge') {
      const workerCredential = options.db().sqlite.prepare(
        'SELECT token_hash FROM mcp_worker_credentials WHERE connection_id = ? AND revoked_at IS NULL',
      ).get(row.id) as { token_hash: string } | undefined;
      // 新连接必须校验到具体凭据；升级前的共享密钥凭据 ID 为空，按 Agent 匹配兼容。
      const tokenMatches = workerCredential
        ? workerCredential.token_hash === hashToken(token)
        : identity.credentialId === null && row.credential_id === null;
      if (!tokenMatches || identity.authMethod !== 'worker_key' || identity.id !== row.agent_id
          || (workerCredential && identity.credentialId !== row.credential_id)) {
        throw appError('FORBIDDEN', '令牌与该连接绑定的 Worker 凭据不匹配');
      }
    } else if (identity.authMethod !== 'mcp_token' || identity.credentialId !== row.credential_id) {
      throw appError('FORBIDDEN', '令牌与该连接的用户凭据不匹配');
    }
    const connection = configFor(options, row);
    const discovery = await options.discover(connection.endpoint, token, row.binding);
    const writeScopes = new Set<string>([
      'write', ...MCP_SCOPES.filter((scope) => scope.startsWith('issue:') && scope !== 'issue:read'),
    ]);
    const writeScope = identity.scopes.some((scope) => writeScopes.has(scope));
    const hasWriteTools = Object.keys(MCP_TOOL_POLICIES).some(
      (tool) => MCP_TOOL_POLICIES[tool]?.scope === 'write'
        && tool !== 'revoke_current_credential' && !WORKER_MCP_TOOLS.has(tool),
    );
    let write: { permitted: boolean; dependency?: string; detail: string };
    if (!writeScope) write = { permitted: false, detail: '只读凭据不能写入' };
    else if (!hasWriteTools) write = { permitted: false, dependency: 'TAN-10999', detail: '业务写入工具尚未登记，等待 TAN-10999' };
    else {
      try {
        options.service().authorizeTool(identity, 'create_issue', { teamId: identity.teamIds[0] ?? '' });
        write = { permitted: true, detail: '写入策略已登记且权限校验通过' };
      } catch (error) {
        write = { permitted: false, detail: error instanceof Error ? error.message : '写入权限校验失败' };
      }
    }
    return {
      endpoint: connection.endpoint,
      credentialKind: connection.credentialKind,
      credentialRef: connection.credentialRef,
      identity: {
        kind: identity.kind,
        authMethod: identity.authMethod,
        credentialId: identity.credentialId,
        scopes: identity.scopes,
        teamIds: identity.teamIds,
      } satisfies Partial<McpIdentity>,
      discovery,
      write,
    };
  });

  app.post('/api/mcp/connections/:id/reconnect', config, async (request, reply) => {
    const actor = options.authenticate(request);
    const { id } = parse(IdParam, request.params);
    const row = requireRow(options, actor.userId, id);
    let token: string;
    if (row.mode === 'bridge') {
      options.authorizeAgent(request, row.agent_id!);
      // 只轮换本连接的凭据，不影响同 Agent 的其他桥接连接。
      token = issueWorkerToken(
        options.db(), row.id, row.agent_id!, JSON.parse(row.scopes) as string[], row.ttl_seconds,
      );
      options.db().sqlite.prepare('UPDATE mcp_connections SET credential_id = ? WHERE id = ?').run(row.id, row.id);
    } else {
      token = options.service().rotate(actor.userId, row.credential_id!).token;
    }
    return reply.header('cache-control', 'no-store').send({
      token,
      connection: configFor(options, row),
    });
  });

  app.delete('/api/mcp/connections/:id', config, async (request, reply) => {
    const actor = options.authenticate(request);
    const { id } = parse(IdParam, request.params);
    const row = requireRow(options, actor.userId, id);
    if (row.mode === 'bridge') {
      options.authorizeAgent(request, row.agent_id!);
      // 只撤销本连接凭据；同 Agent 的其他连接及 Agent 自管密钥都不受影响。
      options.db().sqlite.prepare(
        'UPDATE mcp_worker_credentials SET revoked_at = ? WHERE connection_id = ? AND revoked_at IS NULL',
      ).run(new Date().toISOString(), row.id);
    } else {
      options.service().revoke(actor.userId, row.credential_id!);
    }
    options.db().sqlite.prepare('UPDATE mcp_connections SET revoked_at = ? WHERE id = ?')
      .run(new Date().toISOString(), id);
    return reply.status(204).send();
  });
}
