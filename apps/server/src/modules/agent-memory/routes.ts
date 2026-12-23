import { recordRemoteAccount, remoteAccountSchema, takeRemoteQuotaRequest } from '../chat/remote-account.ts';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import type { DbHandle } from '../../db/client.ts';
import { ChatAttachments } from '../chat/attachments.ts';
import { readRemoteLoad, recordRemoteLoad, RemoteLoad } from '../chat/remote-load.ts';
import { exchangeQuestion, QuestionRequest } from '../chat/remote-questions.ts';
import { AppError, appError } from '../../http/errors.ts';
import type { WorkerAccessService, WorkerCapability } from '../agent-worker/service.ts';
import { WorkerAccessSchema } from '../agent-worker/routes.ts';
import type { DispatcherService } from '../dispatcher/service.ts';
import type { DispatchSessionService } from '../dispatcher/session.ts';
import { canWorkerDelegate, type McpAuthService, type McpIdentity } from '../mcp-auth/service.ts';
import { validateMcpTransport } from '../mcp-auth/transport.ts';
import { checkStatusOf, type AgentMemoryConnections, type MemoryAccess } from './connections.ts';
import { personalMemoryWorkspace, type MemoryBackend } from './backend.ts';
import { MemoryDestination, MemorySave, MemorySearch, parseInput } from './inputs.ts';
import type { MemoryEngine } from './memory-engine.ts';
import { extractTextFromBuffer } from '../kb/extract.ts';
import { DAXE_MCP_GUIDE } from './mcp-guide.ts';
import { DAXE_DELEGATION_GUIDE } from '@daex/core/mcp-guide';
import { agentModelsInput, agentSessionsInput, dispatchIssueInput, readAgentSessionInput, type McpDelegation } from '../local-mcp/delegation.ts';
import { LocalMemoryImports } from './local-import.ts';
import { registerLocalMemoryRelay } from './relay-routes.ts';
import { setWorkerRelay } from '../agent-worker/desktop-relay.ts';
import {
  REMOTE_BRIDGE_FILES,
  REMOTE_BRIDGE_PLATFORMS,
  isRemoteLoginPlatform,
  readAgentRemotePlatform,
  readRemoteBridgeSource,
  remoteBridgeSha256,
  type RemoteLoginPlatform,
} from '../chat/remote-bridges.ts';
import {
  bindRemoteSession, ensureRemoteChatTables,
  completeRemoteChatOutbox,
  hasRemoteBridgeReport,
  pollRemoteChatOutboxBatch,
  remoteStopDirectives,
  remoteLoginDirective,
  redactCredentialText,
  renewRemoteChatOutbox,
  saveRemoteBridgeReport,
  saveRemoteChatModels,
  syncRemoteChatSessions,
} from '../chat/remote-chat.ts';
import { markAgentRemotePlatform } from '../agents/service.ts';
import { acceptRemoteSteer, canReadRemoteSteerFile, pollRemoteSteers } from '../chat/remote-steering.ts';
import { localMemoryKinds, type discoverLocalMemory } from './local-sources.ts';
import { LibraryToolFields, resolveLibraryToolScope } from './library-scope.ts';

interface Worker {
  id: string;
  teamId: string;
  identity: McpIdentity;
}

interface Options {
  scanRelays?: () => void;
  relayCloud?: string | null;
  /** TAN-11232：当前桌面端可达的局域网 origin 列表（写入桥接凭据元数据）。 */
  remoteLanOrigins?: () => string[];
  discoverLocalSources?: typeof discoverLocalMemory;
  db: () => DbHandle;
  dispatcher: () => DispatcherService;
  delegation?: () => McpDelegation;
  onMcpConnect?: (identity: McpIdentity) => void;
  memory: MemoryBackend;
  engine: MemoryEngine;
  auth: () => McpAuthService;
  /** TAN-11026：Agent 级团队记忆绑定、检测与停用/重连门禁。 */
  connections: AgentMemoryConnections;
  /** TAN-11074：设备级 Worker 授权；未注册的旧 Worker 保持兼容。 */
  access: WorkerAccessService;
  /** TAN-11078：issue-run-session 绑定与恢复；未注入时沿用旧派单入口。 */
  sessions?: DispatchSessionService;
  authorizeTeam: (request: FastifyRequest, teamId: string, permission: 'team.read' | 'settings.update' | 'issue.write') => string;
  authorizePersonal?: (request: FastifyRequest) => string;
  authorizeCommon?: (request: FastifyRequest) => string;
  isDesktopRequest?: (request: FastifyRequest) => boolean;
  accountId?: (request: FastifyRequest) => string;
  /** 仅显式信任反向代理时才接受 x-forwarded-proto: https。 */
  trustForwardedProto?: boolean;
  /** 远程 MCP 发布开关；关闭后已有远程凭据也立即拒绝。 */
  remoteEnabled?: () => boolean;
}

const Id = z.string().trim().min(1).max(128);
const WorkerFields = WorkerAccessSchema.shape;
const SessionFields = { sessionKey: z.string().trim().min(1).max(200).optional() };
const Lease = z.object({ runId: Id }).strict();
const Result = Lease.extend({
  outcome: z.enum(['succeeded', 'failed', 'canceled']),
  summary: z.string().trim().min(1).max(6000),
});
const WorkerClaim = WorkerAccessSchema.extend(SessionFields).strict();
const WorkerLease = Lease.extend(WorkerFields).extend(SessionFields).strict();
// Remote bridges (WorkBuddy) attach progress for 20s lease renewals. Accept the
// fields without letting legacy strict validation turn a renewal into HTTP 400.
const WorkerProgressFields = {
  activity: z.string().trim().max(64).optional(),
  text: z.string().max(4000).optional(),
  toolCall: z.record(z.string(), z.unknown()).optional(),
};
const WorkerHeartbeat = WorkerLease.extend(WorkerProgressFields);
const WorkerResult = Result.extend(WorkerFields).extend(SessionFields).strict();
const WorkerMemorySearch = z.object({ ...MemorySearch.shape, ...WorkerFields, ...LibraryToolFields }).strict();
const WorkerMemorySave = z.object({ ...MemorySave.shape, ...WorkerFields, ...LibraryToolFields }).strict();
const Team = z.object({ teamId: Id });
const ImportScope = { teamId: Id.optional(), destination: MemoryDestination.default('team') };
const LibraryScope = { teamId: Id.optional(), projectId: Id.optional(),
  destination: z.enum(['team', 'common', 'project', 'personal']).default('team') };
const LibraryView = z.object({ ...LibraryScope, visibility: z.enum(['shared', 'personal']).default('shared') }).strict();
const LibraryQuery = LibraryView.extend({
  page: z.coerce.number().int().min(1).max(1000).default(1),
  query: z.string().trim().min(1).max(200).optional(),
  agentId: Id.optional(),
});
const MemoryFileName = z.string().trim().min(1).max(255).refine(name =>
  !Array.from(name).some(char => char === '/' || char === '\\' || char.charCodeAt(0) < 32));
const MemoryFileMaxBytes = 5 * 1024 * 1024;
const MemoryFileMaxChars = 24_000;
const MemoryFilePreview = z.object({ ...LibraryScope, name: MemoryFileName,
  base64: z.base64().min(4).max(4 * Math.ceil(MemoryFileMaxBytes / 3)) }).strict();
const LibraryWrite = z.object({ ...LibraryScope, content: z.string().trim().min(1).max(32_000),
  agentId: Id.optional(), fileName: MemoryFileName.optional() }).strict().refine((input) =>
  input.agentId ? !input.fileName : input.content.length <= (input.fileName ? MemoryFileMaxChars : 4000));
const ScopeConfig = z.object({
  userId: z.string().trim().min(1).max(128).optional(),
  projectId: z.string().trim().min(1).max(128).nullish(),
  connectionId: z.string().trim().min(1).max(128).nullish(),
  writePolicy: z.enum(['read_write', 'read_only']).optional(),
  retentionDays: z.number().int().min(1).max(3650).optional(),
}).strict();
const ConsentInput = z.object({
  granted: z.boolean(),
  reason: z.string().trim().max(500).optional(),
}).strict();
const RetentionInput = z.object({ retentionDays: z.number().int().min(1).max(3650) }).strict();
const DeleteInput = z.object({ reason: z.string().trim().max(500).optional() }).strict();
const OptionalHttpUrl = z.string().trim().max(2048).refine((value) => {
  if (value === '') return true;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}, '请输入 http(s) URL');
const EngineConfigFields = {
  embedding: z.object({
    baseUrl: OptionalHttpUrl.optional(),
    model: z.string().trim().max(200).optional(),
    apiKey: z.string().max(4096).nullable().optional(),
  }).strict().optional(),
  deriver: z.object({
    enabled: z.boolean().optional(),
    batchThreshold: z.number().int().min(1).max(1000).optional(),
    cooldownMs: z.number().int().min(0).max(24 * 60 * 60 * 1000).optional(),
    baseUrl: OptionalHttpUrl.optional(),
    model: z.string().trim().max(200).optional(),
    apiKey: z.string().max(4096).nullable().optional(),
  }).strict().optional(),
};
const EngineConfigInput = z.object({
  teamId: Id,
  backend: z.literal('builtin').optional(),
  ...EngineConfigFields,
}).strict();
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const workerRoot = '/api/agent-worker';
const WorkerKeyInput = z.object({
  relay: z.boolean().optional(),
  platform: z.enum(REMOTE_BRIDGE_PLATFORMS).optional(),
}).strict();

export function registerAgentMemoryRoutes(app: FastifyInstance, deps: Options): void {
  const imports = new LocalMemoryImports(deps.db, deps.memory, deps.discoverLocalSources);
  app.addHook('onClose', () => imports.close());
  const worker = (request: FastifyRequest): Worker => {
    const identity = deps.auth().resolve(request.headers.authorization);
    if (identity.kind !== 'agent' || identity.authMethod !== 'worker_key' || !identity.teamIds[0]) {
      throw appError('UNAUTHORIZED', '需要外部 Agent 密钥');
    }
    // REST 与 MCP 共用同一传输边界校验：local 凭据仅回环，remote 凭据必须 HTTPS。
    validateMcpTransport(request, identity, deps.trustForwardedProto ?? false, deps.remoteEnabled?.() ?? true);
    return { id: identity.id, teamId: identity.teamIds[0], identity };
  };
  /** 所有 Worker 写入都过统一策略门禁，read-only 凭据不能再执行写工具。 */
  const guard = (agent: Worker, tool: string) => deps.auth().authorizeTool(agent.identity, tool, {});
  const AgentId = z.object({ id: Id }).strict();
  const authorizeKeys = (request: FastifyRequest): string => {
    const { id } = parseInput(AgentId, request.params);
    const desktop = Boolean(deps.isDesktopRequest?.(request));
    const agent = deps.db().sqlite.prepare("SELECT team_id AS teamId FROM agents WHERE id = ? AND adapter_type = 'external'")
      .get(id) as { teamId: string | null } | undefined;
    if (!agent || (!desktop && !agent.teamId)) throw appError('NOT_FOUND', '外部 Agent 不存在');
    if (!desktop && agent.teamId) deps.authorizeTeam(request, agent.teamId, 'settings.update');
    // 兼容旧数据：签发连接密钥时补齐记忆绑定，不覆盖已有的停用状态。
    deps.connections.ensure(id);
    return id;
  };
  const personalOwner = (request: FastifyRequest) => {
    if (!deps.authorizePersonal) throw appError('FORBIDDEN', '个人记忆仅限本人使用');
    return deps.authorizePersonal(request);
  };
  const memoryAgent = (request: FastifyRequest, permission: 'team.read' | 'settings.update') => {
    const { id } = parseInput(AgentId, request.params);
    const desktop = Boolean(deps.isDesktopRequest?.(request));
    const agent = deps.db().sqlite.prepare(
      `SELECT id, owner_user_id AS ownerId, team_id AS teamId, platform_id AS platformId, adapter_type AS adapterType
         FROM agents WHERE id = ?`,
    ).get(id) as { id: string; ownerId: string; teamId: string | null; platformId: string | null; adapterType: string } | undefined;
    if (!agent) throw appError('NOT_FOUND', 'Agent 不存在');
    if (!agent.teamId) {
      const actor = personalOwner(request);
      if (!desktop && actor !== agent.ownerId) throw appError('NOT_FOUND', 'Agent 不存在');
      return { ...agent, teamId: personalMemoryWorkspace(actor), actor };
    }
    if (desktop) {
      const actor = deps.accountId?.(request) ?? 'local-user';
      return { ...agent, teamId: agent.teamId, actor };
    }
    const actor = deps.authorizeTeam(request, agent.teamId, permission);
    return { ...agent, teamId: agent.teamId, actor };
  };
  /** 用户入口的作用域：团队仍由服务端授权，项目必须属于该团队。 */
  const teamScope = (teamId: string, actor: string, projectId?: string | null) => {
    if (projectId) {
      const owned = deps.db().sqlite.prepare(
        `SELECT 1 FROM projects WHERE id = ? AND
           (team_id = ? OR EXISTS (
             SELECT 1 FROM project_teams WHERE project_id = projects.id AND team_id = ?))`,
      ).get(projectId, teamId, teamId);
      if (!owned) throw appError('FORBIDDEN', '项目不属于该团队', { kind: 'project-mismatch' });
    }
    return { userId: actor, teamId, projectId: projectId ?? null };
  };

  app.get(`${workerRoot}/dsh-bridge.mjs`, async (request, reply) => {
    worker(request);
    return reply.type('text/javascript').header('cache-control', 'no-store')
      .send(readRemoteBridgeSource('dsh'));
  });
  app.post('/api/agents/:id/worker-key', async (request, reply) => {
    const id = authorizeKeys(request);
    const input = parseInput(WorkerKeyInput, request.body ?? {});
    const useRelay = input.relay === true;
    const platform = input.platform ?? 'dsh';
    const bridgeFile = REMOTE_BRIDGE_FILES[platform];
    if (useRelay && !deps.scanRelays) throw appError('SERVICE_UNAVAILABLE', '请在 Daxe 桌面端生成远程桥接配置');
    // 只在调用方显式给出 platform 时落库，避免普通 worker-key 轮换把已标记的远端平台覆盖成 dsh。
    if (input.platform) markAgentRemotePlatform(deps.db(), id, input.platform);
    ensureRemoteChatTables(deps.db());
    deps.db().sqlite.prepare('DELETE FROM remote_chat_presence WHERE agent_id=?').run(id);
    const token = `daxe_agent_${randomBytes(32).toString('base64url')}`;
    deps.db().sqlite.prepare(
      'INSERT INTO agent_worker_keys (agent_id, token_hash) VALUES (?, ?) ON CONFLICT(agent_id) DO UPDATE SET token_hash = excluded.token_hash',
    ).run(id, hash(token));
    const relay = setWorkerRelay(deps.db(), id, useRelay ? token : undefined);
    deps.scanRelays?.();
    if (relay) {
      if (deps.db().sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='local_memory_relays'").get())
        deps.db().sqlite.prepare('DELETE FROM local_memory_relays WHERE agent_id=?').run(id);
      const bridgeSha256 = remoteBridgeSha256(platform);
      return reply.header('cache-control', 'no-store').send({
        relay: {
          ...relay,
          cloud: deps.relayCloud ?? null,
          lan: deps.remoteLanOrigins?.() ?? [],
          platform,
          sha256: bridgeSha256,
        },
        bridgeSha256,
        bridgeFile,
        platform,
      });
    }
    const relayOrigin = (process.env['DAEX_OFFICIAL_AUTH_ORIGIN']?.trim() || 'https://www.daxe.online').replace(/\/+$/, '');
    const row = deps.db().sqlite.prepare('SELECT team_id AS teamId FROM agents WHERE id = ?').get(id) as { teamId: string | null } | undefined;
    if (row?.teamId) {
      registerLocalMemoryRelay(deps.db(), {
        agentId: id,
        teamId: row.teamId,
        relayOrigin,
        relayToken: token,
      });
    }
    return reply.header('cache-control', 'no-store').send({
      token,
      bridgeSha256: remoteBridgeSha256(platform),
      bridgeFile,
      platform,
      mcpPath: `${workerRoot}/mcp`,
      relayUrl: `${relayOrigin}/api/memory-relay/push`,
    });
  });
  app.delete('/api/agents/:id/worker-key', async (request, reply) => {
    const id = authorizeKeys(request);
    ensureRemoteChatTables(deps.db());
    deps.db().sqlite.prepare('DELETE FROM remote_chat_presence WHERE agent_id=?').run(id);
    deps.db().sqlite.prepare('DELETE FROM agent_worker_keys WHERE agent_id = ?').run(id);
    setWorkerRelay(deps.db(), id);
    deps.scanRelays?.();
    try {
      deps.db().sqlite.prepare('DELETE FROM local_memory_relays WHERE agent_id = ?').run(id);
    } catch {
      // 表尚未创建时忽略
    }
    return reply.status(204).send();
  });

  // ---- TAN-11026：Agent 团队记忆绑定 / 检测 / 停用 / 重连 ----
  app.get('/api/agents/:id/memory', async (request) => {
    const { id } = parseInput(AgentId, request.params);
    memoryAgent(request, 'team.read');
    return deps.connections.ensure(id);
  });
  app.post('/api/agents/:id/memory/bind', async (request) => {
    const agent = memoryAgent(request, 'settings.update');
    return deps.connections.bind({
      id: agent.id,
      teamId: agent.teamId,
      platformId: agent.platformId,
      userId: agent.ownerId,
      adapterType: agent.adapterType,
    });
  });
  app.post('/api/agents/:id/memory/check', async (request) => {
    const agent = memoryAgent(request, 'settings.update');
    deps.connections.ensure(agent.id);
    try {
      const result = await deps.memory.check(agent.teamId);
      deps.connections.recordCheck(agent.id, 'ok', result.message ?? result.workspace);
      return { ...result, connection: deps.connections.view(agent.id) };
    } catch (error) {
      // 保留原始 403/504/502 与错误码，让超时和权限问题可区分。
      deps.connections.recordCheck(
        agent.id,
        checkStatusOf(error),
        error instanceof AppError ? error.message : '未知错误',
      );
      throw error;
    }
  });
  // TAN-11076：用户/项目/连接作用域、同意、保留策略与反馈回执。
  // 返回结构保留 TAN-11026 的顶层连接视图字段，额外附带 receipt；旧前端无需改动。
  app.post('/api/agents/:id/memory/scope', async (request) => {
    const agent = memoryAgent(request, 'settings.update');
    deps.connections.ensure(agent.id);
    const { view, receipt } = deps.connections.setScope(
      agent.id, parseInput(ScopeConfig, request.body), agent.actor,
    );
    return { ...view, receipt };
  });
  app.post('/api/agents/:id/memory/consent', async (request) => {
    const agent = memoryAgent(request, 'settings.update');
    deps.connections.ensure(agent.id);
    const input = parseInput(ConsentInput, request.body);
    const { view, receipt } = deps.connections.setConsent(agent.id, input.granted, agent.actor, input.reason);
    return { ...view, receipt };
  });
  app.post('/api/agents/:id/memory/retention', async (request) => {
    const agent = memoryAgent(request, 'settings.update');
    deps.connections.ensure(agent.id);
    const input = parseInput(RetentionInput, request.body);
    const { view, receipt } = deps.connections.setRetention(agent.id, input.retentionDays, agent.actor);
    return { ...view, receipt };
  });
  app.post('/api/agents/:id/memory/disconnect', async (request) => {
    const agent = memoryAgent(request, 'settings.update');
    deps.connections.ensure(agent.id);
    const { view, receipt } = deps.connections.deactivate(agent.id, agent.actor);
    return { ...view, receipt };
  });
  app.post('/api/agents/:id/memory/reconnect', async (request) => {
    const agent = memoryAgent(request, 'settings.update');
    deps.connections.ensure(agent.id);
    const { view, receipt } = deps.connections.reactivate(agent.id, agent.actor);
    return { ...view, receipt };
  });
  app.post('/api/agents/:id/memory/delete', async (request) => {
    const agent = memoryAgent(request, 'settings.update');
    deps.connections.ensure(agent.id);
    const input = parseInput(DeleteInput, request.body ?? {});
    const result = await deps.connections.deleteScope(agent.id, agent.actor, input.reason);
    return { ...result.view, receipt: result.receipt, session: result.session, deleted: result.deleted };
  });
  app.get('/api/agents/:id/memory/feedback', async (request) => {
    const { id } = parseInput(AgentId, request.params);
    memoryAgent(request, 'team.read');
    return { items: deps.connections.feedback(id) };
  });

  app.get('/api/agent-memory/status', async (request) => {
    const { teamId } = parseInput(Team, request.query);
    deps.authorizeTeam(request, teamId, 'team.read');
    return deps.memory.status(teamId);
  });
  // TAN-11226：记忆引擎配置（安装级单例配置；密钥只以掩码返回）。
  app.get('/api/agent-memory/engine-config', async (request) => {
    const { teamId } = parseInput(Team, request.query);
    deps.authorizeTeam(request, teamId, 'team.read');
    return deps.engine.configView();
  });
  app.put('/api/agent-memory/engine-config', async (request) => {
    const { teamId, ...patch } = parseInput(EngineConfigInput, request.body ?? {});
    deps.authorizeTeam(request, teamId, 'settings.update');
    return deps.engine.updateConfig(patch);
  });
  app.get('/api/agent-memory/library/guide', async () => DAXE_MCP_GUIDE);
  const libraryScope = (
    request: FastifyRequest, { destination, teamId, projectId }: z.infer<z.ZodObject<typeof LibraryScope>>, write: boolean,
  ) => {
    if ((destination === 'project') !== Boolean(projectId)) {
      throw appError('VALIDATION_ERROR', '请选择项目记忆的所属项目');
    }
    if (destination === 'personal' || destination === 'common') {
      if (teamId) throw appError('VALIDATION_ERROR', '个人记忆不接受团队参数');
      const userId = personalOwner(request);
      return { userId, teamId: personalMemoryWorkspace(userId), projectId: null, shared: false };
    }
    if (!teamId) throw appError('VALIDATION_ERROR', '请选择团队');
    const user = deps.authorizeTeam(request, teamId, write ? 'issue.write' : 'team.read');
    return { ...teamScope(teamId, user, projectId), shared: true };
  };
  const libraryReadScope = (request: FastifyRequest,
    { visibility, ...scope }: z.infer<typeof LibraryView>) => ({
    ...libraryScope(request, scope, false),
    shared: (scope.destination === 'team' || scope.destination === 'project') && visibility === 'shared',
  });
  const canReadImports = (scope: ReturnType<typeof libraryReadScope>) =>
    !scope.projectId && (scope.shared || scope.teamId === personalMemoryWorkspace(scope.userId));
  const libraryEntry = (id: string, scope: ReturnType<typeof libraryReadScope>) => {
    if (id.startsWith('local-')) {
      if (!canReadImports(scope)) throw appError('NOT_FOUND', '记忆条目不存在');
      return imports.entry(scope.teamId, id.slice(6));
    }
    return deps.memory.getMessage(scope, id);
  };
  const localDesktop = (request: FastifyRequest) => {
    if (!deps.authorizeCommon) throw appError('FORBIDDEN', '请在本机 Daxe 桌面端导入智能体资料');
    deps.authorizeCommon(request);
  };
  const authorizeImportSource = (request: FastifyRequest, id: string) => {
    const agent = deps.db().sqlite.prepare(
      'SELECT team_id AS teamId, owner_user_id AS owner FROM agents WHERE id = ? AND enabled = 1',
    ).get(id) as {teamId: string | null; owner: string} | undefined;
    if (!agent) throw appError('NOT_FOUND','智能体不存在');
    if (agent.teamId) deps.authorizeTeam(request,agent.teamId,'settings.update');
    else if (agent.owner !== (deps.accountId?.(request) ?? 'local-user')) throw appError('NOT_FOUND','智能体不存在');
  };
  app.get('/api/agent-memory/library/local-sources', async request => {
    localDesktop(request);
    return imports.preview();
  });
  app.post('/api/agent-memory/library/local-import', async (request,reply) => {
    localDesktop(request);
    const input = parseInput(z.object({ ...ImportScope, agentId: Id, kinds: z.array(z.enum(localMemoryKinds)).min(1).max(4) }).strict(), request.body);
    const scope = libraryScope(request,input,true);
    authorizeImportSource(request,input.agentId);
    return reply.status(202).send(imports.start(scope,input.agentId,input.kinds));
  });
  const agentMemoryFilter = (agentId?: string): { peerIds?: string[]; platform?: string } => {
    if (!agentId) return {};
    const db = deps.db().sqlite;
    const agentRow = db.prepare('SELECT id, adapter_type AS adapterType FROM agents WHERE id=?').get(agentId) as
      { id: string; adapterType: string } | undefined;
    const connRows = db.prepare('SELECT source_identity AS sourceIdentity FROM agent_memory_connections WHERE agent_id=?')
      .all(agentId) as Array<{ sourceIdentity: string }>;
    const peerIds = [...new Set([
      ...connRows.map((row) => row.sourceIdentity).filter(Boolean),
      `agent:${agentId}`,
      agentId,
    ])];
    return { peerIds, platform: agentRow?.adapterType };
  };
  app.get('/api/agent-memory/library/local-entries', async (request,reply) => {
    const { page, query, agentId, ...view } = parseInput(LibraryQuery, request.query);
    const scope = libraryReadScope(request,view);
    const filter = agentMemoryFilter(agentId);
    reply.header('cache-control','no-store');
    return canReadImports(scope) ? imports.list(scope.teamId,page,query,filter.platform ?? '') : { items:[],total:0,indexed:0,hasMore:false,job:null };
  });
  app.get('/api/agent-memory/library/entries', async (request, reply) => {
    const { page, query, agentId, ...view } = parseInput(LibraryQuery, request.query);
    const scope = libraryReadScope(request, view);
    const filter = agentMemoryFilter(agentId);
    reply.header('cache-control', 'no-store');
    return deps.memory.listMessages(scope, page, query, filter.peerIds);
  });
  app.get('/api/agent-memory/library/entries/:id', async (request, reply) => {
    const { id } = parseInput(AgentId, request.params);
    const scope = libraryReadScope(request, parseInput(LibraryView, request.query));
    reply.header('cache-control', 'no-store');
    return libraryEntry(id, scope);
  });
  app.post('/api/agent-memory/library/entries/:id/copy-to-project', async (request, reply) => {
    const { id } = parseInput(AgentId, request.params);
    const { source, teamId, projectId } = parseInput(z.object({
      source: LibraryView, teamId: Id, projectId: Id,
    }).strict(), request.body);
    if (source.destination === 'project' || (source.destination === 'team' && source.teamId !== teamId)) {
      throw appError('VALIDATION_ERROR', '请选择来源团队内的项目');
    }
    const from = libraryReadScope(request, source);
    const to = libraryScope(request, { destination: 'project', teamId, projectId }, true);
    const original = await libraryEntry(id, from);
    if (original.content.length > MemoryFileMaxChars) {
      throw appError('VALIDATION_ERROR', '这条记忆超过 24,000 字符，请拆分为较短的项目记录');
    }
    const title = ('title' in original ? original.title : original.content.trim().split(/\r?\n/, 1)[0]) || '项目记忆';
    const saved = await deps.memory.rememberEntries(teamId, `user:${to.userId}`, [original.content], to,
      Array.from(title).slice(0, 160).join(''));
    return reply.status(201).send(saved);
  });
  app.post('/api/agent-memory/library/file-preview', {
    bodyLimit: 4 * Math.ceil(MemoryFileMaxBytes / 3) + 4096,
  }, async (request, reply) => {
    const { name, base64, ...scope } = parseInput(MemoryFilePreview, request.body);
    libraryScope(request, scope, true);
    const buffer = Buffer.from(base64, 'base64');
    if (buffer.length > MemoryFileMaxBytes) throw appError('VALIDATION_ERROR', '文件不能超过 5 MB');
    const extracted = await extractTextFromBuffer(name, buffer).catch(() => {
      throw appError('VALIDATION_ERROR', '无法读取文件，请检查文件格式或保护设置');
    });
    if (extracted.error) throw appError('VALIDATION_ERROR', extracted.error);
    const content = extracted.text.trim();
    if (!content || content.includes('\0') || (extracted.kind === 'text' && content.includes('\ufffd'))) {
      throw appError('VALIDATION_ERROR', '文件中没有可读文字，请选择含文本的文档或 UTF-8 文本文件');
    }
    if (content.length > MemoryFileMaxChars) {
      throw appError('VALIDATION_ERROR', '文件正文超过 24,000 字符，请拆分后上传');
    }
    return reply.header('cache-control', 'no-store').send({ content });
  });
  app.post('/api/agent-memory/library/entries', async (request, reply) => {
    const { content, agentId, fileName, ...input } = parseInput(LibraryWrite, request.body);
    const scope = libraryScope(request, input, true);
    let author = `user:${scope.userId}`;
    if (agentId) {
      authorizeImportSource(request,agentId);
      author = `import:${scope.userId}:${agentId}`;
    }
    if (fileName) {
      return reply.status(201).send(await deps.memory.rememberEntries(scope.teamId, author, [content], scope, fileName));
    }
    const characters = Array.from(content);
    const entries: string[] = [];
    for (let offset = 0; offset < characters.length; offset += 1900) {
      entries.push(characters.slice(offset, offset + 1900).join(''));
    }
    const saved = await deps.memory.rememberEntries(scope.teamId, author, entries, scope);
    return reply.status(201).send(saved);
  });
  app.post('/api/agent-memory/search', async (request) => {
    const { teamId, query, limit, projectId } = parseInput(Team.extend(MemorySearch.shape).strict(), request.body);
    const actor = deps.authorizeTeam(request, teamId, 'team.read');
    return { items: await deps.memory.search(teamId, query, limit, teamScope(teamId, actor, projectId)) };
  });
  app.post('/api/agent-memory/remember', async (request, reply) => {
    const { teamId, content, projectId } = parseInput(Team.extend(MemorySave.shape).strict(), request.body);
    const actor = deps.authorizeTeam(request, teamId, 'issue.write');
    const saved = await deps.memory.remember(teamId, `user:${actor}`, content, teamScope(teamId, actor, projectId));
    return reply.status(201).send(saved);
  });

  const claim = (agent: Worker, input: AccessFields) => {
    // A bridge that reports zero slots (memory/CPU pressure or the configured
    // concurrency limit) must not be handed new work, including via claim.
    // Stale samples or legacy bridges without resources keep their old behavior.
    const load = readRemoteLoad(deps.db(), agent.id);
    if (load && !load.stale && load.slots <= 0) {
      return deps.sessions ? { task: null, session: null } : { task: null };
    }
    if (deps.sessions) {
      const session = deps.sessions.claim({ agentId: agent.id, teamId: agent.teamId, ...input });
      return session ? { task: session.task, session: session.session } : { task: null, session: null };
    }
    const registration = permit(agent, input, 'dispatcher');
    const result = { task: deps.dispatcher().claimExternal(agent.id, agent.teamId) };
    if (result.task) {
      deps.access.recordRun(registration?.id, 'task_claimed', result.task.runId, {
        deviceId: input.deviceId ?? registration?.deviceId ?? null,
        cwd: input.cwd ?? null,
      });
    }
    return result;
  };
  const heartbeat = (agent: Worker, input: z.infer<typeof WorkerLease>) => {
    if (deps.sessions) {
      return deps.sessions.heartbeat({ agentId: agent.id, teamId: agent.teamId, ...input });
    }
    const registration = deps.access.heartbeat(agent, {
      ...(input.deviceId ? { deviceId: input.deviceId } : {}),
      ...(input.cwd ? { cwd: input.cwd } : {}),
      runId: input.runId,
    });
    deps.access.recordRun(registration?.id, 'task_claimed', input.runId, { kind: 'heartbeat' });
    return deps.dispatcher().heartbeatExternal(agent.id, agent.teamId, input.runId);
  };
  const report = (agent: Worker, input: z.infer<typeof WorkerResult>) => {
    if (deps.sessions) {
      // 会话服务内部已按注册记录写任务回执事件，避免 REST/MCP 双入口重复记账。
      return deps.sessions.report({ agentId: agent.id, teamId: agent.teamId, ...input });
    }
    const registration = permit(agent, input, 'dispatcher');
    const result = deps.dispatcher().reportExternal(
      agent.id, agent.teamId, input.runId, input.outcome, input.summary,
    );
    deps.access.recordRun(
      registration?.id,
      input.outcome === 'succeeded'
        ? 'task_completed' : input.outcome === 'canceled' ? 'task_canceled' : 'task_failed',
      input.runId,
    );
    return result;
  };
  type AccessFields = z.infer<typeof WorkerAccessSchema> & { sessionKey?: string };
  const permit = (agent: Worker, input: AccessFields, capability: WorkerCapability) =>
    deps.access.assertAllowed(agent, {
      ...(input.deviceId ? { deviceId: input.deviceId } : {}),
      ...(input.cwd ? { cwd: input.cwd } : {}),
      capability,
    });

  /** REST 与 MCP 共用同一门禁；请求里显式给出的作用域必须与绑定一致。 */
  const accessFor = (
    agent: Worker,
    input: { projectId?: string | null; connectionId?: string | null; memoryScope?: 'team' | 'project' },
    write: boolean,
  ): MemoryAccess => {
    const access = deps.connections.assertAllowed(agent, { write });
    if (!input.memoryScope && input.projectId !== undefined && input.projectId !== access.scope.projectId) {
      throw appError('FORBIDDEN', '请求项目与记忆绑定不一致', { kind: 'project-mismatch' });
    }
    if (input.connectionId !== undefined && input.connectionId !== access.scope.connectionId) {
      throw appError('FORBIDDEN', '请求会话连接与记忆绑定不一致', { kind: 'connection-mismatch' });
    }
    return access;
  };
  const search = async (agent: Worker, input: z.infer<typeof WorkerMemorySearch>) => {
    const access = accessFor(agent, input, false);
    permit(agent, input, 'memory');
    const scope = resolveLibraryToolScope(deps.db(), agent.teamId, agent.id, input, access.scope);
    return { items: await deps.memory.search(agent.teamId, input.query, input.limit, scope) };
  };
  const remember = async (agent: Worker, input: z.infer<typeof WorkerMemorySave>) => {
    // 写入使用绑定时生成的独立来源身份，同团队共享工作区但保留各自 peer。
    const access = accessFor(agent, input, true);
    permit(agent, input, 'memory');
    const scope = resolveLibraryToolScope(deps.db(), agent.teamId, agent.id, input, access.scope);
    const saved = await deps.memory.remember(agent.teamId, access.sourceIdentity, input.content, scope);
    const receipt = deps.connections.recordWrite(access, agent.id, agent.teamId, saved.id);
    return { ...saved, receipt, policy: { consent: access.consent, retentionDays: access.retentionDays } };
  };

  app.post(`${workerRoot}/claim`, async (request) => {
    const agent = worker(request);
    guard(agent, 'claim_issue');
    return claim(agent, parseInput(WorkerClaim, request.body ?? {}));
  });
  const RemoteModelItemSchema = z.union([
    z.string().trim().min(1).max(200),
    z.object({
      id: z.string().trim().min(1).max(200),
      label: z.string().trim().max(200).optional(),
      description: z.string().trim().max(400).optional(),
      group: z.string().trim().max(120).optional(),
      defaultEffort: z.string().trim().max(64).optional(),
      efforts: z.array(z.object({
        id: z.string().trim().min(1).max(64),
        label: z.string().trim().min(1).max(120),
        description: z.string().trim().max(240).optional(),
      })).max(12).optional(),
    }),
  ]);
  const RemoteEffortItemSchema = z.union([
    z.string().trim().min(1).max(64),
    z.object({
      id: z.string().trim().min(1).max(64),
      label: z.string().trim().max(120).optional(),
      description: z.string().trim().max(240).optional(),
    }),
  ]);
  const RemoteBridgeAuthReportSchema = z.object({
    state: z.string().trim().max(32).optional(),
    authState: z.string().trim().max(64).optional(),
    authUrl: z.string().max(2048).optional(),
    userCode: z.string().max(64).optional(),
    expiresAt: z.string().max(64).optional(),
    error: z.string().max(2000).optional(),
  });
  /** TAN-11237/11244：统一接收 WorkBuddy / Codex / Antigravity / Trae 心跳与 auth/status 上报。 */
  const RemoteBridgeReportSchema = z.object({
    accountUsage: remoteAccountSchema,
    bridge: z.string().max(32).optional(),
    platform: z.string().max(32).optional(),
    authState: z.string().trim().max(64).optional(),
    authUrl: z.string().max(2048).optional(),
    authError: z.string().max(2000).optional(),
    authDetail: z.string().max(2000).optional(),
    userCode: z.string().max(64).optional(),
    authGuidance: z.string().max(8000).optional(),
    state: z.string().trim().max(32).optional(),
    error: z.string().max(2000).optional(),
    expiresAt: z.string().max(64).optional(),
    auth: RemoteBridgeAuthReportSchema.optional(),
    models: z.array(RemoteModelItemSchema).max(120).optional(),
    currentModel: z.string().trim().max(200).optional(),
    efforts: z.array(RemoteEffortItemSchema).max(24).optional(),
  });
  type RemoteBridgeReportData = z.infer<typeof RemoteBridgeReportSchema>;
  const reportPlatform = (
    agentId: string,
    data: RemoteBridgeReportData,
  ): RemoteLoginPlatform | null => {
    const marker = readAgentRemotePlatform(deps.db(), agentId);
    if (isRemoteLoginPlatform(marker)) return marker;
    if (marker === 'dsh') return null;
    if (data.platform === 'antigravity') return 'antigravity';
    if (data.bridge === 'codex') return 'codex';
    if (data.bridge === 'workbuddy') return 'workbuddy';
    if (data.platform === 'trae' || data.bridge === 'trae') return 'trae';
    return null;
  };
  const applyRemoteBridgeReport = (
    agentId: string,
    data: RemoteBridgeReportData,
  ): RemoteLoginPlatform | null => {
    const platform = reportPlatform(agentId, data);
    if (!platform) {
      // DSH and older workers report a catalog without a remote login flow.
      if (data.models?.length || data.currentModel || data.efforts?.length) {
        saveRemoteChatModels(deps.db(), agentId, data.models ?? [], data.currentModel, data.efforts);
      }
      return null;
    }
    const nested = data.auth;
    const report = {
      authState: data.authState ?? nested?.authState,
      authUrl: data.authUrl ?? nested?.authUrl,
      userCode: data.userCode ?? nested?.userCode,
      authError: data.authError ?? data.error ?? nested?.error,
      authPhase: data.state ?? nested?.state,
      authExpiresAt: data.expiresAt ?? nested?.expiresAt,
      guidance: data.authGuidance,
      models: data.models,
      currentModel: data.currentModel,
      efforts: data.efforts,
    };
    if (hasRemoteBridgeReport(report)) {
      const saved = saveRemoteBridgeReport(deps.db(), agentId, platform, report);
      if (platform === 'codex' || platform === 'antigravity') {
        recordRemoteAccount(deps.db(), agentId, platform, saved.authState === 'signed-in', data.accountUsage);
      }
    }
    return platform;
  };
  const remoteLoginDirectiveFields = (
    agentId: string,
    platform: RemoteLoginPlatform | null,
  ): Record<string, unknown> => {
    if (!platform) return {};
    const directive = remoteLoginDirective(deps.db(), agentId, platform);
    return directive
      ? { authStart: true, commands: ['auth/start'], authRequestId: directive.requestId }
      : {};
  };

  app.post(`${workerRoot}/heartbeat`, {
    onRequest: async (request) => {
      const headers = request.headers;
      const hasBody = headers['transfer-encoding'] !== undefined || Number(headers['content-length']) > 0;
      // The heartbeat accepts an empty request or JSON. Some HTTP clients omit the header.
      if (hasBody && headers['content-type'] === undefined) headers['content-type'] = 'application/json';
    },
  }, async (request) => {
    const agent = worker(request);
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (!body || typeof body['runId'] !== 'string' || !body['runId'].trim()) {
      const now = new Date().toISOString();
      deps.db().sqlite.prepare(
        `UPDATE agents SET health = 'connected', health_detail = '远程智能体在线', last_heartbeat_at = ?, updated_at = ? WHERE id = ?`,
      ).run(now, now, agent.id);
      const report = RemoteBridgeReportSchema.safeParse(body);
      let platform = report.success ? applyRemoteBridgeReport(agent.id, report.data) : null;
      if (!platform) {
        const marker = readAgentRemotePlatform(deps.db(), agent.id);
        if (isRemoteLoginPlatform(marker)) platform = marker;
      }
      return {
        ok: true, mode: 'presence', agentId: agent.id, timestamp: now,
        ...remoteLoginDirectiveFields(agent.id, platform),
      };
    }
    guard(agent, 'renew_issue_lease');
    return heartbeat(agent, parseInput(WorkerHeartbeat, request.body));
  });
  // TAN-11237：Codex 设备码登录会通过 auth/status 快速上报 pending/failed/signed-in，
  // 并通过 auth/poll 主动拉取 auth/start 指令；两类入口都严格复用 Worker 密钥门禁。
  app.post(`${workerRoot}/auth/status`, async (request) => {
    const agent = worker(request);
    const data = parseInput(RemoteBridgeReportSchema, request.body ?? {});
    const now = new Date().toISOString();
    deps.db().sqlite.prepare(
      `UPDATE agents SET health = 'connected', health_detail = '远程智能体在线', last_heartbeat_at = ?, updated_at = ? WHERE id = ?`,
    ).run(now, now, agent.id);
    const platform = applyRemoteBridgeReport(agent.id, data);
    return { ok: true, agentId: agent.id, ...(platform ? { platform } : {}) };
  });
  app.post(`${workerRoot}/auth/poll`, async (request) => {
    const agent = worker(request);
    const body = request.body ?? {};
    const parsed = RemoteBridgeReportSchema.safeParse(body);
    let platform = parsed.success ? reportPlatform(agent.id, parsed.data) : null;
    if (!platform) {
      const marker = readAgentRemotePlatform(deps.db(), agent.id);
      if (isRemoteLoginPlatform(marker)) platform = marker;
    }
    return { ok: true, ...remoteLoginDirectiveFields(agent.id, platform) };
  });
  app.post(`${workerRoot}/report`, async (request) => {
    const agent = worker(request);
    guard(agent, 'report_issue_result');
    return report(agent, parseInput(WorkerResult, request.body));
  });
  app.post(`${workerRoot}/memory/search`, async (request) => {
    const agent = worker(request);
    guard(agent, 'search_team_memory');
    return search(agent, parseInput(WorkerMemorySearch, request.body));
  });
  app.post(`${workerRoot}/memory/remember`, async (request) => {
    const agent = worker(request);
    guard(agent, 'save_team_memory');
    return remember(agent, parseInput(WorkerMemorySave, request.body));
  });

  const RemoteChatSyncSchema = z.object({
    sessions: z.array(z.object({
      sessionId: z.string().trim().min(1).max(160),
      title: z.string().max(200).default('远程会话'),
      cwd: z.string().max(500).optional(),
      updatedAt: z.string().max(64).optional(),
      messages: z.array(z.object({
        id: z.string().trim().min(1).max(160),
        role: z.enum(['user', 'assistant']),
        content: z.string().max(32_000),
        createdAt: z.string().max(64).optional(),
      })).max(80).optional(),
    })).max(30),
  }).strict();

  const RemoteChatReplySchema = z.object({
    id: z.string().trim().min(1).max(160),
    sessionId: z.string().trim().min(1).max(160).optional(),
    replyId: Id.optional(),
    reply: z.string().trim().min(1).max(32_000).optional(),
    error: z.string().max(2000).optional(),
  }).strict();

  app.post(`${workerRoot}/chat/sync`, async (request) => {
    const agent = worker(request);
    const parsed = parseInput(RemoteChatSyncSchema, request.body ?? {});
    const now = new Date().toISOString();
    deps.db().sqlite.prepare(
      `UPDATE agents SET health = 'connected', health_detail = '远程智能体在线', last_heartbeat_at = ?, updated_at = ? WHERE id = ?`,
    ).run(now, now, agent.id);
    const result = await syncRemoteChatSessions(deps.db(), agent.id, parsed.sessions);
    return { ok: true, ...result };
  });

  app.post(`${workerRoot}/chat/poll`, async (request) => {
    const agent = worker(request);
    const now = new Date().toISOString();
    deps.db().sqlite.prepare(
      `UPDATE agents SET health = 'connected', health_detail = '远程智能体在线', last_heartbeat_at = ?, updated_at = ? WHERE id = ?`,
    ).run(now, now, agent.id);
    const poll = parseInput(z.object({
      bridgeVersion: z.literal(2).optional(),
      busy: z.boolean().optional(),
      acceptsImages: z.boolean().optional(),
      questionReady: z.literal(true).optional(),
      steerReady: z.array(z.object({ id: Id, token: z.string().uuid() })).max(100).optional(),
      maxMessages: z.number().int().min(1).max(100).optional(),
      resources: RemoteLoad.optional(),
      activeSessionIds: z.array(z.string().trim().min(1).max(160)).max(200).optional(),
      models: z.array(RemoteModelItemSchema).max(120).optional(),
      currentModel: z.string().trim().min(1).max(200).optional(),
      authState: z.string().trim().max(64).optional(),
      authUrl: z.string().trim().max(2048).optional(),
      authError: z.string().trim().max(2000).optional(),
    }), request.body ?? {});
    const db = deps.db();
    const report = RemoteBridgeReportSchema.safeParse(request.body ?? {});
    let platform = report.success ? applyRemoteBridgeReport(agent.id, report.data) : null;
    if (!platform) {
      const marker = readAgentRemotePlatform(db, agent.id);
      if (isRemoteLoginPlatform(marker)) platform = marker;
    }
    const directiveFields = {
      ...remoteLoginDirectiveFields(agent.id, platform),
      ...(takeRemoteQuotaRequest(db, agent.id) ? { refreshQuota: true } : {}),
    };
    if (poll.resources) recordRemoteLoad(db, agent.id, poll.resources);
    // Older bridges advertised up to 100 slots on every poll. Start one
    // session per polling interval instead of replaying an outage in a burst.
    const legacyDsh = !poll.resources && !!poll.activeSessionIds && !!db.sqlite.prepare(`
      SELECT 1 FROM agents WHERE id=? AND lower(coalesce(
        CASE WHEN json_valid(adapter_config) THEN json_extract(adapter_config,'$.remotePlatform') END,
        CASE WHEN json_valid(platform_config) THEN json_extract(platform_config,'$.remotePlatform') END,
        platform_id, CASE WHEN description LIKE '远程 DSH%' OR name LIKE '%DSH' THEN 'dsh' END
      ))='dsh'`).get(agent.id);
    const slots = legacyDsh ? 1 : Math.min(poll.resources?.slots ?? 100, poll.maxMessages ?? 1);
    const claimedList = pollRemoteChatOutboxBatch(db, agent.id, poll.bridgeVersion === 2, poll.busy, poll.acceptsImages, {
      maxMessages: slots,
      activeSessionIds: poll.activeSessionIds,
      stagger: legacyDsh,
    });
    Object.assign(directiveFields, remoteStopDirectives(db, agent.id));
    if (poll.steerReady) Object.assign(directiveFields, { steers: pollRemoteSteers(db, agent.id, poll.steerReady) });
    if (!claimedList.length) return { ok: true, message: null, messages: [], ...directiveFields };
    const attachments = new ChatAttachments(db.path, agent.id);
    const messages: Array<Record<string, unknown>> = [];
    for (const claimed of claimedList) {
      const { imageIds, nonInteractive, ...rawMessage } = claimed;
      // Patrol also needs a live RPC for answers, without enabling unsolicited steering.
      const message = { ...rawMessage, ...(poll.questionReady ? { liveQuestions: true } : {}),
        ...(poll.steerReady && !nonInteractive ? { liveSteer: true } : {}) };
      if (!imageIds.length) {
        messages.push(message);
        continue;
      }
      try {
        const images = await Promise.all(imageIds.map(async (id) => {
          const file = await attachments.read(id);
          return { type: 'image', mediaType: file.type, name: file.name, data: file.bytes.toString('base64') };
        }));
        messages.push({ ...message, images });
      } catch {
        completeRemoteChatOutbox(db, agent.id, { id: message.id, error: '无法读取排队消息的图片附件，请重新添加图片。' });
      }
    }
    return { ok: true, message: messages[0] ?? null, messages, ...directiveFields };
  });

const RemoteProgressEventSchema = z.object({
  kind: z.enum(['stage', 'tool', 'text', 'status']).optional().default('tool'),
  label: z.string().trim().min(1).max(200),
  detail: z.string().trim().max(400).optional(),
  at: z.string().trim().max(64).optional(),
}).strict();

const RemoteProgressSchema = z.object({
  seq: z.number().int().min(0).optional(),
  stage: z.string().trim().max(64).optional(),
  text: z.string().max(16_000).optional(),
  events: z.array(RemoteProgressEventSchema).max(12).optional(),
  summary: z.string().trim().max(240).optional(),
}).strict();

const RemoteHeartbeatSchema = z.object({
  id: Id,
  question: QuestionRequest.optional(),
  closeQuestion: z.string().uuid().optional(),
  progress: RemoteProgressSchema.optional(),
  stage: z.string().trim().max(64).optional(),
  detail: z.string().trim().max(400).optional(),
}).passthrough();

  app.post(`${workerRoot}/chat/steer-reply`, async request => {
    const agent = worker(request);
    const input = parseInput(z.object({ id: z.string().uuid(), token: z.string().uuid(),
      outcome: z.enum(['accepted','rejected','unknown']) }).strict(), request.body);
    return acceptRemoteSteer(deps.db(), agent.id, input.id, input.token, input.outcome);
  });

  app.post(`${workerRoot}/chat/steer-file`, async request => {
    const agent = worker(request);
    const input = parseInput(z.object({ id: z.string().uuid(), token: z.string().uuid(),
      fileId: z.string().uuid(), offset: z.number().int().min(0).max(50 * 1024 * 1024) }).strict(), request.body);
    if (!canReadRemoteSteerFile(deps.db(), agent.id, input.id, input.token, input.fileId)) throw appError('FORBIDDEN', '远程插话附件未授权或已失效');
    return new ChatAttachments(deps.db().path, agent.id).readPart(input.fileId, input.offset);
  });

  app.post(`${workerRoot}/chat/heartbeat`, async (request) => {
    const agent = worker(request);
    const input = parseInput(RemoteHeartbeatSchema, request.body ?? {});
    const now = new Date().toISOString();
    const progress = input.progress ?? (input.stage || input.detail
      ? {
          ...(input.stage ? { stage: input.stage } : {}),
          ...(input.detail ? { summary: input.detail.slice(0, 240) } : {}),
        }
      : null);
    const healthDetail = progress?.summary
      ? `远程执行中 · ${progress.summary.slice(0, 60)}`
      : '远程智能体在线';
    deps.db().sqlite.prepare(
      `UPDATE agents SET health = 'connected', health_detail = ?, last_heartbeat_at = ?, updated_at = ? WHERE id = ?`,
    ).run(healthDetail, now, now, agent.id);
    const receipt = renewRemoteChatOutbox(deps.db(), agent.id, input.id, progress);
    if (receipt.ok && (input.question || input.closeQuestion)) {
      const question = input.question && { id: input.question.id, items: input.question.items.map(item => ({
        ...item, question: redactCredentialText(item.question), header: item.header && redactCredentialText(item.header),
        detail: item.detail && redactCredentialText(item.detail), options: item.options.map(option => ({
          label: redactCredentialText(option.label), description: option.description && redactCredentialText(option.description),
        })),
      })) };
      const result = exchangeQuestion(deps.db(), agent.id, input.id, question, input.closeQuestion);
      if (result.received) renewRemoteChatOutbox(deps.db(), agent.id, input.id,
        { stage: 'answer_received', summary: '原会话已接收回答' });
      return result;
    }
    return receipt;
  });

  app.post(`${workerRoot}/git/credential`, async (request) => {
    worker(request);
    const input = parseInput(z.object({ remoteUrl: z.string().trim().min(1).max(2048) }).strict(), request.body ?? {});
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(input.remoteUrl);
    } catch {
      throw appError('VALIDATION_ERROR', '无效的远端仓库地址');
    }
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      return { ok: true, available: false };
    }
    const protocol = parsedUrl.protocol.slice(0, -1);
    const host = parsedUrl.host;
    const path = parsedUrl.pathname.replace(/^\/+/, '');
    const credential = await readLocalGitCredential({ protocol, host, path });
    const identity = await readLocalGitIdentity();
    return {
      ok: true,
      available: Boolean(credential),
      ...(credential ? { protocol, host, path, username: credential.username, password: credential.password } : {}),
      ...(identity.name ? { userName: identity.name } : {}),
      ...(identity.email ? { userEmail: identity.email } : {}),
    };
  });

  app.post(`${workerRoot}/chat/bind`, async (request) => {
    const agent = worker(request);
    const input = parseInput(z.object({ id: Id, nativeId: z.string().regex(/^(?:session-)?[0-9a-f-]{36}$/i) }).strict(), request.body);
    return { ok: bindRemoteSession(deps.db(), agent.id, input.id, input.nativeId) };
  });
  app.post(`${workerRoot}/chat/reply`, async (request) => {
    const agent = worker(request);
    const parsed = parseInput(RemoteChatReplySchema, request.body ?? {});
    if (!parsed.reply && !parsed.error) throw appError('VALIDATION_ERROR', '缺少远程回复或错误详情');
    const now = new Date().toISOString();
    deps.db().sqlite.prepare(
      `UPDATE agents SET health = 'connected', health_detail = '远程智能体在线', last_heartbeat_at = ?, updated_at = ? WHERE id = ?`,
    ).run(now, now, agent.id);
    const result = completeRemoteChatOutbox(deps.db(), agent.id, parsed);
    // 高信号沉淀到 Daxe 内置混合记忆引擎：完成态写最终结论+工具轨迹，失败态写中途检查点便于后续接力/复用。
    if (result.ok && deps.memory.status(agent.teamId).configured) {
      const agentRow = deps.db().sqlite.prepare('SELECT name FROM agents WHERE id = ?').get(agent.id) as { name?: string } | undefined;
      const agentLabel = agentRow?.name?.trim() || agent.id;
      const title = result.title || '远程会话';
      const trail = (result.progress?.events ?? [])
        .map((ev) => (ev.detail ? `${ev.label} (${ev.detail})` : ev.label))
        .slice(-8);
      const lines: string[] = [];
      if (parsed.error) {
        const partial = result.progress?.text?.trim();
        if (partial || trail.length) {
          lines.push(`[远程会话中途检查点 · ${agentLabel}] ${title}`);
          lines.push(`中断原因：${parsed.error.slice(0, 400)}`);
          if (trail.length) lines.push(`已完成步骤：${trail.join(' -> ')}`);
          if (partial) lines.push(`阶段性输出：\n${partial.slice(-1200)}`);
        }
      } else {
        const reply = parsed.reply?.trim() || '';
        if (reply.length >= 24) {
          lines.push(`[远程会话完成 · ${agentLabel}] ${title}`);
          if (trail.length) lines.push(`关键执行轨迹：${trail.join(' -> ')}`);
          lines.push(`结论摘要：\n${reply.slice(0, 1800)}`);
        }
      }
      if (lines.length) {
        try {
          const access = deps.connections.assertAllowed(agent);
          void deps.memory.remember(agent.teamId, access.sourceIdentity, lines.join('\n'), access.scope)
            .catch(() => undefined);
        } catch {
          // 未授权或未开启共享记忆连接时跳过写入
        }
      }
    }
    return { ok: result.ok };
  });

  app.post(`${workerRoot}/mcp`, async (request, reply) => {
    const agent = worker(request);
    if ((request.body as { method?: string } | null)?.method === 'initialize') deps.onMcpConnect?.(agent.identity);
    const mcp = new McpServer({ name: 'daxe-agent-worker', version: '1.0.0' }, { instructions: DAXE_DELEGATION_GUIDE });
    const delegation = deps.delegation;
    if (delegation && canWorkerDelegate(agent.identity)) {
      mcp.registerTool('list_agents', {
        description: '查看团队中可派单的智能体和 Daxe 显示名称。',
        inputSchema: { teamId: Id.optional() }, annotations: { readOnlyHint: true },
      }, (input) => asToolResult(() => {
        deps.auth().authorizeTool(agent.identity, 'list_agents', input);
        return delegation().listAgents(agent.identity, input);
      }));
      mcp.registerTool('list_agent_models', {
        description: '按 Daxe 智能体名称或 ID 查看派单可选模型。',
        inputSchema: agentModelsInput.shape, annotations: { readOnlyHint: true },
      }, (input) => asToolResult(() => {
        deps.auth().authorizeTool(agent.identity, 'list_agent_models', input);
        return delegation().models(agent.identity, input);
      }));
      mcp.registerTool('list_agent_sessions', {
        description: '跨智能体会话列表检索（优先于用 shell 扫描本地会话目录）：只返回会话标题、目录和更新时间（不含正文）。',
        inputSchema: agentSessionsInput.shape, annotations: { readOnlyHint: true },
      }, (input) => asToolResult(() => {
        deps.auth().authorizeTool(agent.identity, 'list_agent_sessions', input);
        return delegation().sessions(agent.identity, input);
      }));
      mcp.registerTool('read_agent_session', {
        description: '读取其他智能体会话正文（支持 sessionRef 如 codex://threads/<id>、dsh://...、claude://...）：用户引用会话链接或接力任务时优先调用，不要用 shell 扫描本地目录；默认只读尾部裁剪正文，支持 mode="handoff"。',
        inputSchema: readAgentSessionInput.shape, annotations: { readOnlyHint: true },
      }, (input) => asToolResult(() => {
        deps.auth().authorizeTool(agent.identity, 'read_agent_session', input);
        return delegation().readSession(agent.identity, input);
      }));
      mcp.registerTool('dispatch_issue_to_agent', {
        description: '用 Daxe 把事项派给其他智能体。用户指定时传 model，否则自动选型。',
        inputSchema: dispatchIssueInput.shape, annotations: { readOnlyHint: false },
      }, (input) => asToolResult(() => {
        deps.auth().authorizeTool(agent.identity, 'dispatch_issue_to_agent', input);
        return delegation().dispatch(agent.identity, input);
      }));
    }
    mcp.registerTool('get_daxe_mcp_guide', {
      description: '读取个人记忆中内置的 Daxe 官方 MCP 接入说明。',
      inputSchema: z.strictObject({}).shape,
      annotations: { readOnlyHint: true },
    }, () => asToolResult(() => { guard(agent, 'get_daxe_mcp_guide'); return DAXE_MCP_GUIDE; }));
    mcp.registerTool('search_common_memory', {
      description: '搜索此 Daxe 工作区的个人记忆，包含内置 MCP 接入说明。',
      inputSchema: z.object({ query: MemorySearch.shape.query }).strict().shape,
      annotations: { readOnlyHint: true },
    }, (input) => asToolResult(async () => {
      guard(agent, 'search_common_memory');
      const { scope } = deps.connections.assertAllowed(agent);
      const teamId = personalMemoryWorkspace(scope.userId);
      const owned = deps.db().sqlite.prepare('SELECT 1 FROM agents WHERE id=? AND owner_user_id=? AND enabled=1')
        .get(agent.id, scope.userId);
      const items = deps.authorizeCommon && owned && !scope.projectId && !scope.connectionId && deps.memory.status(teamId).configured
        ? await deps.memory.search(teamId, input.query, 5, { teamId, userId: scope.userId })
        : [];
      return { guide: DAXE_MCP_GUIDE, items };
    }));
    mcp.registerTool('claim_issue', { description: '领取一条符合指派或标签规则的待办事项。只在准备开始工作时调用。', inputSchema: WorkerClaim.shape },
      (input) => asToolResult(() => {
        guard(agent, 'claim_issue');
        return claim(agent, parseInput(WorkerClaim, input ?? {}));
      }));
    mcp.registerTool('renew_issue_lease', { description: '在租约过期前续租正在处理的事项。', inputSchema: WorkerLease.shape },
      (input) => asToolResult(() => { guard(agent, 'renew_issue_lease'); return heartbeat(agent, parseInput(WorkerLease, input)); }));
    mcp.registerTool('report_issue_result', { description: '报告成果、验证证据或失败原因。成功后事项进入待审核。', inputSchema: WorkerResult.shape },
      (input) => asToolResult(() => { guard(agent, 'report_issue_result'); return report(agent, parseInput(WorkerResult, input)); }));
    mcp.registerTool('search_team_memory', { description: '在当前团队的 共享记忆中搜索。结果仅作参考。', inputSchema: WorkerMemorySearch.shape },
      (input) => asToolResult(() => {
        guard(agent, 'search_team_memory');
        return search(agent, parseInput(WorkerMemorySearch, input));
      }));
    mcp.registerTool('save_team_memory', { description: '保存已确认且适合分享的项目知识或交接摘要。', inputSchema: WorkerMemorySave.shape },
      (input) => asToolResult(() => {
        guard(agent, 'save_team_memory');
        return remember(agent, parseInput(WorkerMemorySave, input));
      }));

    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    try {
      await mcp.connect(transport);
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (typeof value === 'string') headers.set(name, value);
      }
      const response = await transport.handleRequest(new Request('http://localhost' + request.url, {
        method: 'POST', headers,
      }), { parsedBody: request.body });
      response.headers.forEach((value, name) => reply.header(name, value));
      const body = await response.text();
      return reply.status(response.status).send(body || undefined);
    } finally {
      await mcp.close();
    }
  });
  app.route({
    method: ['GET', 'DELETE'],
    url: `${workerRoot}/mcp`,
    handler: async (request, reply) => {
      worker(request);
      return reply.header('allow', 'POST').status(405).send();
    },
  });
}

async function asToolResult(run: () => unknown) {
  try {
    return { content: [{ type: 'text' as const, text: JSON.stringify(await run()) }] };
  } catch (error) {
    return {
      isError: true,
      content: [{ type: 'text' as const, text: error instanceof AppError ? error.message : 'Daxe 操作失败' }],
    };
  }
}

function readLocalGitCredential(input: { protocol: string; host: string; path: string }): Promise<{ username: string; password: string } | null> {
  return new Promise((resolve) => {
    const child = spawn('git', ['credential', 'fill'], {
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let stdout = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      resolve(null);
    }, 8_000);
    timer.unref?.();
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.once('error', () => { clearTimeout(timer); resolve(null); });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return resolve(null);
      let username = '';
      let password = '';
      for (const line of stdout.split(/\r?\n/)) {
        const idx = line.indexOf('=');
        if (idx <= 0) continue;
        const key = line.slice(0, idx);
        const val = line.slice(idx + 1);
        if (key === 'username') username = val;
        else if (key === 'password') password = val;
      }
      resolve(username && password ? { username, password } : null);
    });
    const payload = `protocol=${input.protocol}\nhost=${input.host}\n${input.path ? `path=${input.path}\n` : ''}\n`;
    child.stdin.end(payload);
  });
}

function readGitConfigValue(key: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile('git', ['config', '--get', key], { windowsHide: true, timeout: 4_000 }, (err, stdout) => {
      if (err) return resolve(undefined);
      const value = stdout.trim();
      resolve(value || undefined);
    });
  });
}

async function readLocalGitIdentity(): Promise<{ name?: string; email?: string }> {
  const [name, email] = await Promise.all([readGitConfigValue('user.name'), readGitConfigValue('user.email')]);
  return { ...(name ? { name } : {}), ...(email ? { email } : {}) };
}
