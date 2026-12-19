/**
 * TAN-11000：官方 MCP 的知识库、Honcho 团队记忆与 Agent 认领工具。
 *
 * 与 /api/agent-worker/mcp 共用同一批业务 service（DispatcherService、
 * HonchoMemory、KbStore），不复制租约、并发与幂等逻辑。团队隔离由凭据
 * 身份 + kb_collection_acl + Honcho workspace 三层保证。
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { DbHandle } from '../../db/client.ts';
import { appError, AppError } from '../../http/errors.ts';
import { resolveRole } from '../authz/policy.ts';
import { can } from '../teams/roles.ts';
import { resolveTeamReference } from '../teams/reference.ts';
import type { DispatcherService } from '../dispatcher/service.ts';
import { personalMemoryWorkspace } from '../agent-memory/honcho.ts';
import type { MemoryBackend } from '../agent-memory/backend.ts';
import type { MemoryAccess } from '../agent-memory/connections.ts';
import { DAXE_MCP_GUIDE } from '../agent-memory/mcp-guide.ts';
import { LibraryToolFields, resolveLibraryToolScope } from '../agent-memory/library-scope.ts';
import type { McpIdentity } from '../mcp-auth/service.ts';
import { citationFor } from '../kb/routes.ts';
import { KbStore } from '../kb/store.ts';

const Id = z.string().trim().min(1).max(128);
const TeamRef = z.string().trim().min(1).max(128);

export type KnowledgeToolGuard = (
  name: string,
  args: Record<string, unknown>,
  run: () => Promise<unknown>,
  /** 回放命中时接收缓存结果，用于确认「当前状态仍是同一逻辑请求」。 */
  recheck?: (result?: unknown) => void,
) => Promise<unknown>;

export interface KnowledgeToolDeps {
  commonMemory?: boolean;
  db: () => DbHandle;
  dispatcher: () => DispatcherService;
  /** 懒加载：app.ts 中 HonchoMemory 在 MCP 路由注册之后才创建。 */
  memory: () => MemoryBackend;
  /**
   * TAN-11026：Agent 身份经官方 MCP 访问团队记忆前校验绑定/停用状态，
   * 返回该 Agent 的独立来源身份；用户作用域凭据返回 null（由团队授权控制）。
   */
  agentMemory?: (identity: McpIdentity, options?: { write?: boolean }) => MemoryAccess | null;
  identity: () => McpIdentity;
  guard: KnowledgeToolGuard;
}

interface ToolTextResult {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

function fromService<T>(run: () => T | Promise<T>): T | Promise<T> {
  try {
    return run();
  } catch (error) {
    if (error instanceof AppError) throw error;
    const code = (error as { code?: unknown })?.code;
    const message = error instanceof Error ? error.message : String(error);
    const details = (error as { details?: unknown })?.details;
    if (code === 'CONFLICT' || code === 'NOT_FOUND' || code === 'VALIDATION_ERROR') {
      throw appError(code, message, details);
    }
    throw error;
  }
}

/** 团队外部 ID（uuid 或 key）→ 内部 id，同时校验凭据范围与 read 权限。 */
function resolveTeam(handle: DbHandle, identity: McpIdentity, ref: string): string {
  const teamId = resolveTeamReference(handle, ref, identity.teamIds);
  if (identity.kind === 'user' && !can(resolveRole(handle, teamId, identity.id), 'team.read')) {
    throw appError('FORBIDDEN', '缺少权限：team.read');
  }
  return teamId;
}

function requireTeam(handle: DbHandle, identity: McpIdentity, input: { teamId?: string }): string {
  if (input.teamId) return resolveTeam(handle, identity, input.teamId);
  if (identity.teamIds.length === 1) return identity.teamIds[0]!;
  throw appError('VALIDATION_ERROR', '该凭据可访问多个团队，请显式指定 teamId');
}

/** 集合必须显式授权给该团队；无 ACL 行的全局集合不对 MCP 开放。 */
function resolveCollection(handle: DbHandle, teamId: string, ref: string): string {
  const row = handle.sqlite
    .prepare(
      `SELECT c.id FROM kb_collections c
         JOIN kb_collection_acl a ON a.collection_id = c.id
        WHERE a.team_id = ? AND (c.id = ? OR c.name = ?)`,
    )
    .get(teamId, ref, ref) as { id: string } | undefined;
  if (!row) throw appError('NOT_FOUND', `知识库集合不存在或未授权：${ref}`);
  return row.id;
}

/** 文档所属集合必须对团队授权。 */
function assertDocumentTeam(handle: DbHandle, teamId: string, documentId: string): void {
  const row = handle.sqlite
    .prepare(
      `SELECT d.id FROM kb_documents d
         JOIN kb_collection_acl a ON a.collection_id = d.collection_id
        WHERE d.id = ? AND a.team_id = ?`,
    )
    .get(documentId, teamId) as { id: string } | undefined;
  if (!row) throw appError('NOT_FOUND', `知识库文档不存在或未授权：${documentId}`);
}

function requireAgent(identity: McpIdentity): { agentId: string; teamId: string } {
  if (identity.kind !== 'agent') {
    throw appError('FORBIDDEN', '认领与共享记忆写入仅对已授权 Agent 开放');
  }
  if (identity.teamIds.length !== 1) {
    throw appError('VALIDATION_ERROR', 'Agent 凭据必须绑定唯一团队');
  }
  return { agentId: identity.id, teamId: identity.teamIds[0]! };
}

export function registerKnowledgeTools(server: McpServer, deps: KnowledgeToolDeps): string[] {
  const names: string[] = [];
  const register = <T>(
    name: string,
    description: string,
    schema: z.ZodType<T>,
    run: (input: T, handle: DbHandle, identity: McpIdentity) => Promise<unknown> | unknown,
    recheck?: (result?: unknown) => void,
  ): void => {
    names.push(name);
    server.registerTool(name, {
      description,
      inputSchema: schema,
      annotations: { readOnlyHint: name.startsWith('search_') || name.startsWith('list_') || name.startsWith('get_'), destructiveHint: false },
    }, async (rawArgs) => {
      const result = await deps.guard(name, rawArgs as Record<string, unknown>, async () => {
        const parsed = schema.parse(rawArgs);
        const handle = deps.db();
        const identity = deps.identity();
        return fromService(() => run(parsed, handle, identity));
      }, recheck);
      // 守卫返回的失败结果（isError）必须原样透出，不能再包一层成功响应。
      if (result && typeof result === 'object' && (result as { isError?: unknown }).isError === true) {
        return result as ToolTextResult;
      }
      const payload = (result ?? {}) as Record<string, unknown>;
      const response: ToolTextResult = {
        structuredContent: payload,
        content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
      };
      return response;
    });
  };

  register('get_daxe_mcp_guide', '读取个人记忆中内置的 Daxe MCP 接入说明。', z.strictObject({}), () => DAXE_MCP_GUIDE);
  register('search_common_memory', '搜索本机 Daxe 工作区的个人记忆。', z.strictObject({ query: z.string().trim().min(1).max(1000) }),
    async (input, handle, identity) => {
      const userId = identity.kind === 'user' ? identity.id : identity.actingUserId;
      if (!deps.commonMemory || !userId) return { guide: DAXE_MCP_GUIDE, items: [] };
      if (identity.kind === 'agent') {
        const authorized = handle.sqlite.prepare(`SELECT 1 FROM agent_memory_connections m JOIN agents a ON a.id=m.agent_id
          WHERE a.id=? AND a.owner_user_id=? AND m.user_id=? AND m.state='connected' AND m.consent='granted'
            AND m.project_id IS NULL AND m.connection_id IS NULL AND m.team_id=COALESCE(a.team_id,?)`)
          .get(identity.id, userId, userId, personalMemoryWorkspace(userId));
        if (!authorized) return { guide: DAXE_MCP_GUIDE, items: [] };
      }
      const teamId = personalMemoryWorkspace(userId);
      const items = deps.memory().status(teamId).configured
        ? await deps.memory().search(teamId, input.query, 5, { teamId, userId }) : [];
      return { guide: DAXE_MCP_GUIDE, items };
    });
  // ---- 知识库：按集合与团队过滤，结果带引用来源 ----
  register(
    'list_kb_collections',
    '列出当前团队有权访问的知识库集合',
    z.strictObject({ teamId: TeamRef.optional() }),
    (input, handle, identity) => {
      const teamId = requireTeam(handle, identity, input);
      const items = handle.sqlite
        .prepare(
          `SELECT c.id, c.name, c.description, c.created_at AS createdAt
             FROM kb_collections c JOIN kb_collection_acl a ON a.collection_id = c.id
            WHERE a.team_id = ? ORDER BY c.name`,
        )
        .all(teamId);
      return { teamId, items };
    },
  );

  register(
    'search_kb',
    '在授权集合内检索知识库，命中带引用来源（文件、页码、字符偏移）',
    z.strictObject({
      teamId: TeamRef.optional(),
      collection: z.string().trim().min(1).max(120),
      query: z.string().trim().min(1).max(500),
      limit: z.number().int().min(1).max(50).optional(),
    }),
    (input, handle, identity) => {
      const teamId = requireTeam(handle, identity, input);
      const collectionId = resolveCollection(handle, teamId, input.collection);
      const hits = new KbStore(handle).search(collectionId, input.query, input.limit ?? 10);
      const items = hits.map((hit, index) => {
        const source = handle.sqlite
          .prepare(
            `SELECT s.path AS sourcePath, d.body AS body, d.title AS title
               FROM kb_documents d LEFT JOIN kb_sources s ON s.id = d.source_id
              WHERE d.id = ?`,
          )
          .get(hit.documentId) as { sourcePath: string | null; body: string; title: string } | undefined;
        const citation = citationFor(source?.body ?? hit.body, hit.body, index + 1);
        return {
          chunkId: hit.chunkId,
          documentId: hit.documentId,
          title: hit.title,
          text: hit.body,
          score: hit.rank,
          citation: {
            sourcePath: source?.sourcePath ?? '',
            ...citation,
            snippet: hit.body.slice(0, 200),
          },
        };
      });
      return { teamId, collectionId, query: input.query, total: hits.length, items };
    },
  );

  register(
    'get_kb_document',
    '读取授权团队的知识库文档正文与来源',
    z.strictObject({ teamId: TeamRef.optional(), id: Id }),
    (input, handle, identity) => {
      const teamId = requireTeam(handle, identity, input);
      assertDocumentTeam(handle, teamId, input.id);
      const doc = handle.sqlite
        .prepare(
          `SELECT d.id, d.collection_id AS collectionId, d.title, d.body, d.char_count AS charCount,
                  s.path AS sourcePath, s.kind, s.mime
             FROM kb_documents d LEFT JOIN kb_sources s ON s.id = d.source_id
            WHERE d.id = ?`,
        )
        .get(input.id) as Record<string, unknown> | undefined;
      if (!doc) throw appError('NOT_FOUND', `知识库文档不存在：${input.id}`);
      return doc;
    },
  );

  // ---- Honcho 团队记忆 ----
  register(
    'get_honcho_status',
    '查询当前团队的 Honcho 配置状态；未启用时返回 configured=false，不影响知识库工具',
    z.strictObject({ teamId: TeamRef.optional() }),
    (input, handle, identity) => {
      const teamId = requireTeam(handle, identity, input);
      return { teamId, ...deps.memory().status(teamId) };
    },
  );

  register(
    'search_team_memory',
    '搜索团队 Honcho 共享记忆；未启用时给出明确提示',
    z.strictObject({
      teamId: TeamRef.optional(),
      query: z.string().trim().min(1).max(1000),
      limit: z.number().int().min(1).max(10).optional(),
      ...LibraryToolFields,
    }),
    async (input, handle, identity) => {
      const teamId = requireTeam(handle, identity, input);
      // TAN-11026/11076：断连/未同意的 Agent 不能再读取团队记忆；用户凭据按团队授权放行。
      const access = deps.agentMemory?.(identity);
      if (!deps.memory().status(teamId).configured) {
        throw appError(
          'VALIDATION_ERROR',
          'Honcho 尚未启用：请配置 DAEX_HONCHO_API_KEY 与 DAEX_HONCHO_BASE_URL；知识库工具可正常使用',
          { honchoConfigured: false, teamId },
        );
      }
      const scope = resolveLibraryToolScope(handle, teamId, identity.id, input, access?.scope);
      const items = await deps.memory().search(teamId, input.query, input.limit ?? 5, scope);
      return { teamId, items };
    },
  );

  register(
    'save_team_memory',
    '保存已确认、适合共享的团队记忆（自动脱敏）',
    z.strictObject({ teamId: TeamRef.optional(), content: z.string().trim().min(1).max(4000), ...LibraryToolFields }),
    async (input, handle, identity) => {
      const teamId = requireTeam(handle, identity, input);
      // TAN-11026/11076：断连、未同意或只读策略的 Agent 不能再写入团队记忆。
      const access = deps.agentMemory?.(identity, { write: true });
      if (!deps.memory().status(teamId).configured) {
        throw appError(
          'VALIDATION_ERROR',
          'Honcho 尚未启用：请配置 DAEX_HONCHO_API_KEY 与 DAEX_HONCHO_BASE_URL；知识库工具可正常使用',
          { honchoConfigured: false, teamId },
        );
      }
      const author = access?.sourceIdentity ?? (identity.kind === 'agent' ? `agent:${identity.id}` : `user:${identity.id}`);
      const scope = resolveLibraryToolScope(handle, teamId, identity.id, input, access?.scope);
      const saved = await deps.memory().remember(teamId, author, input.content, scope);
      return { teamId, ...saved };
    },
  );

  // ---- Agent 认领、续租、释放与上报 ----
  register(
    'claim_issue',
    '领取一条符合指派或标签规则的事项（仅 Agent 凭据可用）',
    z.strictObject({}),
    (_input, _handle, identity) => {
      const { agentId, teamId } = requireAgent(identity);
      return { teamId, task: deps.dispatcher().claimExternal(agentId, teamId) };
    },
    (result) => {
      // 认领参数为空对象，单靠 argsHash 无法区分「重试」和「新一次认领」。
      // 回放前必须确认旧 run 仍由当前 Agent 持有且未结束，否则拒绝回放。
      const { agentId } = requireAgent(deps.identity());
      const runId = (result as { task?: { runId?: string } } | undefined)?.task?.runId;
      if (!runId) {
        throw appError('CONFLICT', '幂等键对应的认领没有有效结果，请使用新的幂等键');
      }
      const active = deps.db().sqlite
        .prepare("SELECT 1 FROM runs WHERE id = ? AND agent_id = ? AND status = 'running'")
        .get(runId, agentId);
      if (!active) {
        throw appError('CONFLICT', '幂等键对应的认领已结束，请使用新的幂等键发起新认领');
      }
    },
  );

  register(
    'renew_issue_lease',
    '在租约到期前续租当前任务',
    z.strictObject({ runId: Id }),
    (input, _handle, identity) => {
      const { agentId, teamId } = requireAgent(identity);
      return deps.dispatcher().heartbeatExternal(agentId, teamId, input.runId);
    },
  );

  register(
    'release_issue_lease',
    '主动释放租约，任务回到队列供同团队其他 Agent 认领',
    z.strictObject({ runId: Id }),
    (input, _handle, identity) => {
      const { agentId, teamId } = requireAgent(identity);
      return deps.dispatcher().releaseExternal(agentId, teamId, input.runId);
    },
  );

  register(
    'report_issue_result',
    '上报任务结果（重复上报幂等，不会重复写评论或状态）',
    z.strictObject({
      runId: Id,
      outcome: z.enum(['succeeded', 'failed', 'canceled']),
      summary: z.string().trim().min(1).max(6000),
    }),
    (input, _handle, identity) => {
      const { agentId, teamId } = requireAgent(identity);
      return deps.dispatcher().reportExternal(agentId, teamId, input.runId, input.outcome, input.summary);
    },
  );

  return names;
}
