/** 自然语言操作入口（TAN-9857）：POST /api/chat/orchestrate。 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { appError } from '../../http/errors.ts';
import type { DbHandle } from '../../db/client.ts';
import { DispatcherService } from '../dispatcher/service.ts';
import { RunService } from '../runs/service.ts';
import { executeCommand } from './commands.ts';
import { ChatSessionService, SessionError } from './sessions.ts';
import { applyUndo, handleUtterance, type OrchestratorResult } from './orchestrator.ts';
import { buildSystemPrompt, type ChatPromptContext } from './prompt.ts';
import { buildRagContext, createSqlRagAcl, injectRagPrompt } from './rag.ts';

const BodySchema = z
  .object({
    utterance: z.string().trim().min(1).max(500),
    issueId: z.string().trim().min(1).max(128).optional(),
    projectId: z.string().trim().min(1).max(128).optional(),
    teamId: z.string().trim().min(1).max(128).optional(),
    actor: z.string().trim().max(128).optional(),
  })
  .strict();

export interface ChatRoutesDeps {
  /** M7 身份解析：JWT + x-daex-team（membership 校验后返回 teamId）；无身份返回 null。 */
  actor?: (request: { headers: Record<string, unknown> }) =>
    | { id: string; teamId: string | null; admin?: boolean }
    | null;
  db: () => DbHandle;
  /** 写入门禁（M3-4）：缺省不拦截。 */
  policy?: (input: {
    tool: string;
    args: Record<string, unknown>;
  }) => { decision: 'allow' | 'confirm'; confirmationId?: string | null; reason?: string | null };
  /** 测试可注入 dispatcher（否则按 DB 懒建）。 */
  dispatcher?: () => Pick<
    DispatcherService,
    'setAgentMode' | 'setPaused' | 'isPaused' | 'getAgentMode' | 'tick'
  >;
}

function dispatcherFor(handle: DbHandle): DispatcherService {
  // 真实 RunService：tick 会在 runs 表创建 run，而不是写 noop。
  const runService = new RunService(handle, {
    executor: async () => ({ exitCode: 0, stdout: 'ok' }),
  });
  return new DispatcherService(handle, { runService });
}

const UndoSchema = z.object({ token: z.string().trim().min(1).max(128) }).strict();

export function registerChatRoutes(app: FastifyInstance, deps: ChatRoutesDeps): void {
  /** 上下文系统提示（TAN-9856）：ChatDock 发送前取模板；与 buildSystemPrompt 同一套预算/隐私。 */
  app.post('/api/chat/prompt', async (request, reply) => {
    const body = request.body as {
      context?: ChatPromptContext;
      maxContextTokens?: number;
      query?: string;
    } | undefined;
    const base = buildSystemPrompt(body?.context ?? {}, {
      ...(typeof body?.maxContextTokens === 'number' ? { maxContextTokens: body.maxContextTokens } : {}),
    });
    const teamId = request.headers['x-daex-team-id'];
    if (typeof body?.query === 'string' && body.query.trim() && typeof teamId === 'string' && teamId.trim()) {
      try {
        const handle = deps.db();
        const rag = await buildRagContext(handle, {
          teamId: teamId.trim(),
          query: body.query,
          maxTokens: Math.min(800, Math.max(200, (body.maxContextTokens ?? 600) / 2)),
          acl: createSqlRagAcl(handle, teamId.trim()),
        });
        return reply.send({ ...base, system: injectRagPrompt(base.system, rag), references: rag.references });
      } catch {
        // RAG 失败不阻断对话；没有 ACL/索引时退回普通 prompt。
      }
    }
    return reply.send(base);
  });

  /** 显式 RAG 检索（供副驾/MCP/调试复用）；ACL 缺失时返回空结果而不是泄露。 */
  app.post('/api/chat/rag', async (request, reply) => {
    const body = request.body as {
      query?: string;
      collectionId?: string;
      topK?: number;
      maxTokens?: number;
    } | undefined;
    const teamId = request.headers['x-daex-team-id'];
    if (typeof body?.query !== 'string' || !body.query.trim()) {
      throw appError('VALIDATION_ERROR', 'query 必填');
    }
    if (typeof teamId !== 'string' || !teamId.trim()) {
      return reply.send({ context: '', references: [], estimatedTokens: 0, truncated: false, deniedCollectionIds: [] });
    }
    const handle = deps.db();
    const rag = await buildRagContext(handle, {
      teamId: teamId.trim(),
      query: body.query,
      ...(body.collectionId ? { collectionId: body.collectionId } : {}),
      ...(typeof body.topK === 'number' ? { topK: body.topK } : {}),
      ...(typeof body.maxTokens === 'number' ? { maxTokens: body.maxTokens } : {}),
      acl: createSqlRagAcl(handle, teamId.trim()),
    });
    return reply.send(rag);
  });

  const sessions = (): ChatSessionService => new ChatSessionService(deps.db());
  const sessionFail = (reply: FastifyReply, error: unknown): FastifyReply => {
    if (error instanceof SessionError) {
      return reply.status(error.status).send({ error: { code: error.code, message: error.message } });
    }
    return reply.status(500).send({ error: { code: 'INTERNAL', message: '会话服务异常' } });
  };

  app.get('/api/chat/sessions', async (request, reply) => {
    const query = request.query as { archived?: string };
    return reply.send({ items: sessions().list(query.archived === '1') });
  });

  app.post('/api/chat/sessions', async (request, reply) => {
    const parsed = z.object({ title: z.string().trim().min(1).max(200) }).strict().safeParse(request.body ?? {});
    if (!parsed.success) return reply.status(400).send({ error: { code: 'VALIDATION', message: 'title 必填' } });
    try {
      return reply.status(201).send(sessions().create(parsed.data.title));
    } catch (error) {
      return sessionFail(reply, error);
    }
  });

  app.get<{ Params: { id: string } }>('/api/chat/sessions/:id', async (request, reply) => {
    try {
      const service = sessions();
      return reply.send({
        session: service.get(request.params.id),
        messages: service.messages(request.params.id),
        toolCalls: service.toolCalls(request.params.id),
      });
    } catch (error) {
      return sessionFail(reply, error);
    }
  });

  app.patch<{ Params: { id: string } }>('/api/chat/sessions/:id', async (request, reply) => {
    const parsed = z
      .object({
        title: z.string().trim().min(1).max(200).optional(),
        pinned: z.boolean().optional(),
        archived: z.boolean().optional(),
      })
      .strict()
      .safeParse(request.body ?? {});
    if (!parsed.success) return reply.status(400).send({ error: { code: 'VALIDATION', message: '参数不合法' } });
    try {
      return reply.send(sessions().update(request.params.id, parsed.data));
    } catch (error) {
      return sessionFail(reply, error);
    }
  });

  app.delete<{ Params: { id: string } }>('/api/chat/sessions/:id', async (request, reply) => {
    try {
      return reply.send(sessions().delete(request.params.id));
    } catch (error) {
      return sessionFail(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>('/api/chat/sessions/:id/messages', async (request, reply) => {
    const parsed = z
      .object({ role: z.enum(['user', 'assistant', 'system', 'tool']), content: z.string().min(1).max(200_000) })
      .strict()
      .safeParse(request.body ?? {});
    if (!parsed.success) return reply.status(400).send({ error: { code: 'VALIDATION', message: '消息不合法' } });
    try {
      return reply.status(201).send(sessions().appendMessage(request.params.id, parsed.data.role, parsed.data.content));
    } catch (error) {
      return sessionFail(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>('/api/chat/sessions/:id/tool-calls', async (request, reply) => {
    const parsed = z
      .object({ toolName: z.string().trim().min(1).max(200), arguments: z.unknown().optional(), result: z.unknown().optional() })
      .strict()
      .safeParse(request.body ?? {});
    if (!parsed.success) return reply.status(400).send({ error: { code: 'VALIDATION', message: '工具调用不合法' } });
    try {
      return reply.status(201).send(sessions().recordToolCall(request.params.id, parsed.data));
    } catch (error) {
      return sessionFail(reply, error);
    }
  });

  app.get<{ Params: { id: string } }>('/api/chat/sessions/:id/export', async (request, reply) => {
    const query = request.query as { format?: string };
    const format = query.format === 'json' ? 'json' : 'md';
    try {
      const body = sessions().exportSession(request.params.id, format);
      const title = sessions().get(request.params.id).title.replace(/[^w一-鿿-]+/g, '-');
      return reply
        .header('content-disposition', `attachment; filename="${title}.${format}"`)
        .type(format === 'json' ? 'application/json; charset=utf-8' : 'text/markdown; charset=utf-8')
        .send(body);
    } catch (error) {
      return sessionFail(reply, error);
    }
  });

  app.post('/api/chat/command', async (request, reply) => {
    const parsed = z
      .object({
        text: z.string().trim().min(1).max(500),
        confirm: z.boolean().optional(),
      })
      .strict()
      .safeParse(request.body ?? {});
    if (!parsed.success) throw appError('VALIDATION_ERROR', '指令为空或过长');
    // 身份/团队：优先由 app 注入的 M7 解析器（JWT + membership），否则回退本地单租户。
    const actor = deps.actor
      ? deps.actor(request)
      : { id: 'local-user', teamId: null, admin: true };
    if (!actor) throw appError('UNAUTHORIZED', '需要登录');
    const result = executeCommand(deps.db(), parsed.data.text, actor, {
      ...(parsed.data.confirm === undefined ? {} : { confirm: parsed.data.confirm }),
    });
    return reply.status(result.ok ? 200 : result.needsConfirm ? 409 : 400).send(result);
  });

  app.post('/api/chat/undo', async (request, reply) => {
    const parsed = UndoSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw appError('VALIDATION_ERROR', 'token 必填');
    const ok = applyUndo(parsed.data.token);
    return reply.status(ok ? 200 : 404).send({ ok, ...(ok ? {} : { error: '撤销令牌已失效' }) });
  });

  app.post('/api/chat/orchestrate', async (request, reply): Promise<FastifyReply | OrchestratorResult> => {
    const parsed = BodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw appError('VALIDATION_ERROR', '请求参数校验失败', {
        issues: parsed.error.issues.map((issue) => issue.message),
      });
    }
    const body = parsed.data;
    const handle = deps.db();
    const dispatcher = deps.dispatcher?.() ?? dispatcherFor(handle);

    const result = handleUtterance(
      {
        handle,
        dispatcher,
        ...(deps.policy ? { policy: deps.policy } : {}),
      },
      body.utterance,
      {
        ...(body.issueId ? { issueId: body.issueId } : {}),
        ...(body.projectId ? { projectId: body.projectId } : {}),
        ...(body.teamId ? { teamId: body.teamId } : {}),
        ...(body.actor ? { actor: body.actor } : {}),
      },
    );
    return reply.send(result);
  });
}