import type { FastifyInstance } from 'fastify';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import { appError, AppError } from '../../http/errors.ts';
import { AuthError } from '../auth/service.ts';
import type { DbHandle } from '../../db/client.ts';
import type { DispatcherService } from '../dispatcher/service.ts';
import type { MemoryBackend } from '../agent-memory/backend.ts';
import type { MemoryAccess } from '../agent-memory/connections.ts';
import { registerBusinessTools, type BusinessToolDeps } from './business-tools.ts';
import { registerDispatchPlanTools } from './dispatch-plan-tools.ts';
import { registerIssueApprovalTools } from './issue-approval-tools.ts';
import { registerKnowledgeTools } from './knowledge-tools.ts';
import { registerStudioTools, type StudioMcpServices } from './studio-tools.ts';
import type { McpCallAuditInput } from '../mcp-auth/audit.ts';
import { MCP_TOOL_POLICIES, type McpIdentity } from '../mcp-auth/service.ts';
import { validateMcpTransport } from '../mcp-auth/transport.ts';
import { DAXE_DELEGATION_GUIDE } from '@daex/core/mcp-guide';
import type { McpDelegation } from './delegation.ts';

export const LOCAL_MCP_PATH = '/api/mcp';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** This route validates its own user identity and transport. */
    daexLocalMcp?: true;
  }
}

export interface LocalMcpActor {
  readonly userId: string;
  readonly displayName: string;
}

export interface LocalMcpOptions {
  commonMemory?: boolean;
  /** 两个工具集共用同一数据库句柄与业务 service。 */
  db?: () => DbHandle;
  /** TAN-11000：知识库、Daxe Memory 与认领工具复用同一业务 service。 */
  dispatcher?: () => DispatcherService;
  delegation?: () => McpDelegation;
  patrol?: BusinessToolDeps['patrol'];
  runs?: BusinessToolDeps['runs'];
  studio?: StudioMcpServices;
  onConnect?: (identity: McpIdentity) => void;
  memory?: () => MemoryBackend;
  /** TAN-11026：官方 MCP 的团队记忆工具按 Agent 绑定状态放行，并取独立来源身份。 */
  agentMemory?: (identity: McpIdentity, options?: { write?: boolean }) => MemoryAccess | null;
  verifyUser: (accessToken: string) => LocalMcpActor;
  countUserTeams: (actor: LocalMcpActor) => number;
  /** TAN-10998：JWT / 作用域凭据 / Agent 密钥统一身份入口。 */
  resolveIdentity: (authorization: unknown) => McpIdentity;
  authorizeTool: (identity: McpIdentity, tool: string, args: unknown) => void;
  revokeOwnCredential: (identity: McpIdentity) => { revoked: boolean };
  getTeam: (teamId: string) => { id: string; name: string; key: string } | null;
  audit: (entry: McpCallAuditInput) => void;
  /** 仅显式信任反向代理时才接受 x-forwarded-proto: https。 */
  trustForwardedProto?: boolean;
  /** 远程 MCP 发布开关；关闭后已有远程凭据也立即拒绝。 */
  remoteEnabled?: () => boolean;
}

const loggedMethods = new Set(['initialize', 'notifications/initialized', 'ping', 'tools/list', 'tools/call']);
/**
 * 写入类工具的短时结果缓存。安全约束：
 * - 只有客户端显式给出的 _meta.idempotencyKey 才参与回放；JSON-RPC id 由
 *   客户端在重连后复用，不能作为幂等依据。
 * - 缓存键包含凭据指纹（认证方式 + 凭据 id + 作用域 + 团队范围），同一用户
 *   换用权限范围不同的凭据不会命中旧结果。
 * - 缓存项保存参数摘要；键相同但参数不同视为冲突，绝不回放。
 * - 回放前仍执行工具级授权与资源级授权（recheck），权限已撤销则拒绝。
 */
interface CachedToolResult {
  at: number;
  argsHash: string;
  result: unknown;
}
const TOOL_RESULT_TTL_MS = 10 * 60 * 1000;
const TOOL_RESULT_MAX = 500;
const toolResults = new Map<string, CachedToolResult>();
const toolInFlight = new Map<string, { argsHash: string; promise: Promise<unknown> }>();

/** 凭据指纹：同用户不同凭据 / 不同作用域 / 不同团队范围必须隔离。 */
function credentialFingerprint(identity: McpIdentity): string {
  return [
    identity.authMethod,
    identity.credentialId ?? '-',
    [...identity.scopes].sort().join('+'),
    [...identity.teamIds].sort().join('+'),
  ].join(':');
}

/** 参数摘要：键顺序无关的 JSON 序列化，用于校验幂等键复用时参数一致。 */
function stableArgsHash(value: unknown): string {
  const walk = (node: unknown): string => {
    if (node === null || typeof node !== 'object') return JSON.stringify(node) ?? 'null';
    if (Array.isArray(node)) return `[${node.map(walk).join(',')}]`;
    const record = node as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${walk(record[key])}`).join(',')}}`;
  };
  return walk(value);
}

function replayKey(credential: string, tool: string, explicit: string): string {
  return `${credential}|${tool}|${explicit}`;
}

type CacheLookup = { kind: 'miss' } | { kind: 'hit'; result: unknown } | { kind: 'conflict' };

function cachedResult(key: string, argsHash: string): CacheLookup {
  const entry = toolResults.get(key);
  if (!entry) return { kind: 'miss' };
  if (Date.now() - entry.at > TOOL_RESULT_TTL_MS) {
    toolResults.delete(key);
    return { kind: 'miss' };
  }
  return entry.argsHash === argsHash ? { kind: 'hit', result: entry.result } : { kind: 'conflict' };
}

function rememberResult(key: string, argsHash: string, result: unknown): void {
  if (toolResults.size >= TOOL_RESULT_MAX) {
    const oldest = toolResults.keys().next().value;
    if (oldest) toolResults.delete(oldest);
  }
  toolResults.set(key, { at: Date.now(), argsHash, result });
}

const workspaceInfoInput = z.strictObject({
  includeTeamCount: z.boolean().optional(),
  teamId: z.string().trim().min(1).optional(),
});
const workspaceInfoOutput = z.object({
  mode: z.literal('local'),
  account: z.object({ id: z.string(), name: z.string() }),
  availableTeamCount: z.number().int().nonnegative().optional(),
  team: z.object({ id: z.string(), name: z.string(), key: z.string() }).optional(),
});
const revokeInput = z.strictObject({});
const revokeOutput = z.object({ revoked: z.boolean(), credentialId: z.string() });

function describeRequest(body: unknown): { method: string; tool: string; requestId: string } {
  const value = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const method = typeof value['method'] === 'string' ? value['method'] : 'other';
  const rawId = value['id'];
  const params = value['params'] && typeof value['params'] === 'object'
    ? (value['params'] as Record<string, unknown>)
    : {};
  return {
    method: loggedMethods.has(method) ? method : 'other',
    tool: typeof params['name'] === 'string' ? params['name'] : '',
    requestId: typeof rawId === 'string' || typeof rawId === 'number' ? String(rawId) : '',
  };
}

function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (error instanceof AuthError) return appError('UNAUTHORIZED', '登录态无效');
  return appError('INTERNAL', 'Daxe 操作失败');
}

function toolError(error: AppError) {
  // 故意不带 structuredContent：失败响应不应被成功工具的 outputSchema 校验。
  // details 携带版本冲突的期望版本等结构化信息（TAN-10999）。
  const payload = {
    code: error.code,
    message: error.message,
    ...(error.details === undefined ? {} : { details: error.details }),
  };
  return {
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
  };
}

export function registerLocalMcpRoutes(app: FastifyInstance, options: LocalMcpOptions): void {
  const routeOptions = { config: { daexLocalMcp: true as const } };

  app.post(LOCAL_MCP_PATH, routeOptions, async (request, reply) => {
    const described = describeRequest(request.body);
    const bodyParams = (request.body as { params?: { _meta?: { idempotencyKey?: unknown } } } | undefined)?.params;
    const metaKey = bodyParams?._meta?.idempotencyKey;
    const explicitIdempotencyKey = typeof metaKey === 'string' && metaKey.trim() ? metaKey.trim() : null;
    // TAN-11075：审计补齐项目/执行器/资源标识；仍只写白名单键，凭据原文不落库。
    const detail = (args?: Record<string, unknown>): Record<string, unknown> => {
      const out: Record<string, unknown> = {};
      for (const key of ['teamId', 'projectId', 'agentId', 'issueId', 'id', 'identifier']) {
        const value = args?.[key];
        if (typeof value === 'string' && value) out[key] = value;
      }
      return out;
    };
    let identity: McpIdentity | null = null;
    let denial: AppError | null = null;
    let toolAudited = false;
    const record = (
      outcome: McpCallAuditInput['outcome'],
      statusCode: number,
      errorCode?: string,
      auditDetail: Record<string, unknown> = {},
    ) => options.audit({
      identity,
      method: described.method,
      ...(described.tool ? { tool: described.tool } : {}),
      outcome,
      statusCode,
      ...(errorCode ? { errorCode } : {}),
      requestId: described.requestId,
      detail: { ...(identity?.personal ? { mode: 'personal' } : {}), ...auditDetail },
    });

    try {
      identity = options.resolveIdentity(request.headers.authorization);
      validateMcpTransport(request, identity, options.trustForwardedProto ?? false, options.remoteEnabled?.() ?? true);
    } catch (error) {
      denial = toAppError(error);
      record('denied', denial.statusCode, denial.code);
      throw denial;
    }
    const actor = identity;

    /**
     * @param recheck 回放命中时对「当前凭据 + 当前资源状态」重新做一次资源级
     *   授权（只读 dry-run）；读工具不需要，写工具由业务模块注入。
     */
    const guarded = <T>(
      name: string,
      run: (args: Record<string, unknown>) => T | Promise<T>,
      recheck?: (args: Record<string, unknown>, result?: unknown) => void,
    ) => async (args: Record<string, unknown>): Promise<T | ReturnType<typeof toolError>> => {
        try {
          options.authorizeTool(actor, name, args);
        } catch (error) {
          denial = toAppError(error);
          record('denied', denial.statusCode, denial.code, detail(args));
          return toolError(denial);
        }
        // 只有显式幂等键参与回放；键按凭据指纹隔离，参数摘要校验一致性。
        const isWrite = MCP_TOOL_POLICIES[name]?.scope === 'write';
        const key = isWrite && explicitIdempotencyKey
          ? replayKey(credentialFingerprint(actor), name, explicitIdempotencyKey)
          : null;
        if (key) {
          const argsHash = stableArgsHash(args);
          const lookup = cachedResult(key, argsHash);
          if (lookup.kind === 'conflict') {
            denial = appError('CONFLICT', '幂等键已用于不同参数的调用，拒绝回放', {
              idempotencyKey: explicitIdempotencyKey,
            });
            record('error', denial.statusCode, denial.code, detail(args));
            return toolError(denial);
          }
          if (lookup.kind === 'hit') {
            let validReplay = false;
            try {
              recheck?.(args, lookup.result);
              validReplay = true;
            } catch (error) {
              // 认领类写入参数为空对象：旧凭据/旧结果失效时不能把新请求当旧请求回放，
              // 丢弃旧缓存并改为真实执行（业务层仍会重新鉴权与占锁）。
              if (MCP_TOOL_POLICIES[name]?.replayOnStale === false) {
                toolResults.delete(key);
              } else {
                denial = toAppError(error);
                record('denied', denial.statusCode, denial.code, detail(args));
                return toolError(denial);
              }
            }
            if (validReplay) {
              toolAudited = true;
              record('allowed', 200, undefined, { ...detail(args), replay: true });
              return lookup.result as T;
            }
          }
          // 并发重试：同一凭据+键+参数的在途调用合并，避免同时打到 service 重复写入。
          const pending = toolInFlight.get(key);
          if (pending) {
            if (pending.argsHash !== argsHash) {
              denial = appError('CONFLICT', '幂等键已用于不同参数的调用，拒绝回放', {
                idempotencyKey: explicitIdempotencyKey,
              });
              record('error', denial.statusCode, denial.code, detail(args));
              return toolError(denial);
            }
            const pendingResult = await pending.promise;
            try {
              recheck?.(args, pendingResult);
            } catch (error) {
              denial = toAppError(error);
              record('denied', denial.statusCode, denial.code, detail(args));
              return toolError(denial);
            }
            toolAudited = true;
            record('allowed', 200, undefined, { ...detail(args), replay: true });
            return pendingResult as T;
          }
          const argsHashForWrite = argsHash;
          const tracked = (async () => {
            try {
              const result = await run(args);
              rememberResult(key, argsHashForWrite, result);
              return result;
            } finally {
              toolInFlight.delete(key);
            }
          })();
          toolInFlight.set(key, { argsHash: argsHashForWrite, promise: tracked });
          try {
            const result = await tracked;
            toolAudited = true;
            record('allowed', 200, undefined, detail(args));
            return result as T;
          } catch (error) {
            denial = toAppError(error);
            record('error', denial.statusCode, denial.code, detail(args));
            return toolError(denial);
          }
        }
        try {
          const result = await run(args);
          toolAudited = true;
          record('allowed', 200, undefined, detail(args));
          return result;
        } catch (error) {
          denial = toAppError(error);
          record('error', denial.statusCode, denial.code, detail(args));
          return toolError(denial);
        }
      };

    if (described.method === 'initialize') options.onConnect?.(actor);
    const server = new McpServer({ name: 'daxe', version: '1.0.0' }, { instructions: DAXE_DELEGATION_GUIDE });
    server.registerTool('get_workspace_info', {
      title: 'Daxe 工作区摘要',
      description: '读取本机 Daxe 中当前登录用户的工作区摘要。',
      inputSchema: workspaceInfoInput,
      outputSchema: workspaceInfoOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    }, guarded('get_workspace_info', (args) => {
      const teamId = typeof args['teamId'] === 'string' ? args['teamId'] : null;
      const team = teamId ? options.getTeam(teamId) : null;
      const summary = {
        mode: 'local' as const,
        account: { id: actor.id, name: actor.displayName },
        ...(args['includeTeamCount'] === true
          ? {
            availableTeamCount: actor.authMethod === 'mcp_token' || actor.kind === 'agent'
              ? actor.teamIds.length
              : options.countUserTeams({ userId: actor.id, displayName: actor.displayName }),
          }
          : {}),
        ...(team ? { team } : {}),
      };
      return { structuredContent: summary, content: [{ type: 'text', text: JSON.stringify(summary) }] };
    }));

    server.registerTool('revoke_current_credential', {
      title: '撤销当前 MCP 凭据',
      description: '立即撤销本次调用所使用的 MCP 凭据；下一次调用即失效。只读凭据不可调用。',
      inputSchema: revokeInput,
      outputSchema: revokeOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    }, guarded('revoke_current_credential', () => {
      options.revokeOwnCredential(actor);
      const result = { revoked: true, credentialId: actor.credentialId ?? '' };
      return { structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] };
    }));

    // TAN-10999：团队/事项/项目/里程碑/标签/评论工具。
    if (options.db) {
      registerBusinessTools(server, {
        db: options.db,
        delegation: options.delegation,
        patrol: options.patrol,
        runs: options.runs,
        identity: () => actor,
        guard: (name, args, run, recheck) => guarded(name, run, recheck)(args),
      });
      // TAN-11028：调度计划与可恢复移除/永久删除工具。
      registerDispatchPlanTools(server, {
        db: options.db,
        identity: () => actor,
        guard: (name, args, run, recheck) => guarded(name, run, recheck)(args),
      });
      // TAN-11075：事项审批（通过/驳回），与归档/认领共用同一门禁与审计。
      registerIssueApprovalTools(server, {
        db: options.db,
        identity: () => actor,
        guard: (name, args, run, recheck) => guarded(name, run, recheck)(args),
      });
    }

    // TAN-11000：知识库、团队记忆与 Agent 认领工具。
    if (options.db && options.dispatcher && options.memory) {
      registerKnowledgeTools(server, {
        commonMemory: options.commonMemory,
        db: options.db,
        dispatcher: options.dispatcher,
        memory: options.memory,
        ...(options.agentMemory ? { agentMemory: options.agentMemory } : {}),
        identity: () => actor,
        guard: (name, args, run, recheck) => guarded(name, run, recheck)(args),
      });
    }

    // Daxe Studio 全流程工具（项目导入/创建/列表/预览/截图/批注/部署服务器/代码仓库）。
    if (options.studio) {
      registerStudioTools(server, {
        studio: options.studio,
        identity: () => actor,
        guard: (name, args, run) => guarded(name, run)(args),
      });
    }

    // Every request carries the user's current access token. There is no
    // transport session to keep or share after the HTTP response.
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    try {
      await server.connect(transport);
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (typeof value === 'string') headers.set(name, value);
      }
      const response = await transport.handleRequest(new Request(`http://localhost${LOCAL_MCP_PATH}`, {
        method: 'POST',
        headers,
      }), { parsedBody: request.body });
      if (!toolAudited && !denial) {
        // 协议层 HTTP 200 也可能是未知工具或参数错误，只有经过 guarded 执行才算成功。
        if (described.method === 'tools/call') record('error', response.status, 'TOOL_NOT_EXECUTED');
        else record('allowed', response.status);
      }
      request.log.debug({ method: described.method, statusCode: response.status }, 'local MCP request');
      response.headers.forEach((value, name) => reply.header(name, value));
      let body = await response.text();
      const visibleTools = actor.allowedTools;
      if (response.ok && described.method === 'tools/list' && visibleTools && body) {
        const payload = JSON.parse(body) as { result?: { tools?: Array<{ name: string }> } };
        if (payload.result?.tools) {
          payload.result.tools = payload.result.tools.filter((tool) => visibleTools.includes(tool.name));
          body = JSON.stringify(payload);
        }
      }
      return reply.header('cache-control', 'no-store').status(response.status).send(body || undefined);
    } finally {
      await server.close();
    }
  });

  app.route({
    ...routeOptions,
    method: ['GET', 'DELETE'],
    url: LOCAL_MCP_PATH,
    handler: async (request, reply) => {
      const described = describeRequest(request.body);
      let identity: McpIdentity | null = null;
      try {
        identity = options.resolveIdentity(request.headers.authorization);
        validateMcpTransport(request, identity, options.trustForwardedProto ?? false, options.remoteEnabled?.() ?? true);
      } catch (error) {
        const failure = toAppError(error);
        options.audit({
          identity: null,
          method: described.method,
          outcome: 'denied',
          statusCode: failure.statusCode,
          errorCode: failure.code,
          requestId: described.requestId,
        });
        throw failure;
      }
      options.audit({ identity, method: 'other', outcome: 'allowed', statusCode: 405, requestId: described.requestId });
      return reply.header('allow', 'POST').status(405).send();
    },
  });
}
