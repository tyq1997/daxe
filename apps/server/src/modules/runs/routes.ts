import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { appError } from '../../http/errors.ts';
import type { McpDispatchGateDecision } from '../agent-connections/mcp-dispatch-gate.ts';
import {
  RunServiceError,
  StartRunSchema,
  type StartRunInput,
} from './schemas.ts';
import type { RunService } from './service.ts';
import type { PolicyService } from '../policy/service.ts';

export interface RunRoutesDeps {
  service: () => RunService;
  /** 运行前预算检查（TAN-9865）：超预算时在响应里给 budgetWarning。 */
  budgetCheck?: () => { allowed: boolean; message?: string };
  /** 策略服务：运行前静态检查 + 运行中工具调用拦截。 */
  policy?: () => PolicyService | undefined;
  /** TAN-11173（M03）：手动启动前与自动/MCP 派单共用同一 MCP 能力判断。 */
  capabilityGate?: (issueId: string, agentId: string) => McpDispatchGateDecision;
}

function fail(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof RunServiceError) {
    const status =
      error.code === 'NOT_FOUND' ? 404 : error.code === 'CONFLICT' ? 409 : error.code === 'POLICY_DENIED' ? 403 : 400;
    return reply.status(status).send({
      error: {
        code: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      },
    });
  }
  if (error instanceof z.ZodError) {
    return reply.status(400).send({
      error: {
        code: 'VALIDATION_ERROR',
        message: error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join('; '),
      },
    });
  }
  throw error;
}

export function registerRunRoutes(app: FastifyInstance, deps: RunRoutesDeps): void {
  const service = deps.service;

  app.post('/api/issues/:id/run', async (request, reply) => {
    try {
      const params = request.params as { id: string };
      const input: StartRunInput = StartRunSchema.parse(request.body ?? {});
      const gate = input.agentId ? deps.capabilityGate?.(params.id, input.agentId) : undefined;
      if (gate && !gate.allowed) {
        throw appError('CONFLICT', gate.message, {
          reason: `mcp_${gate.reason}`,
          status: gate.status,
          requiredTools: gate.requiredTools,
          missingTools: gate.missingTools,
          attempts: gate.attempts,
          maxAttempts: gate.maxAttempts,
          nextRetryAt: gate.nextRetryAt,
          nextStep: gate.nextStep,
        });
      }
      // 运行前预算检查：超预算不阻断，但在响应里显式提示（验收 3）。
      const budget = deps.budgetCheck?.();
      const run = service().start(params.id, input);
      return reply.status(202).send({
        ...run,
        ...(budget && !budget.allowed
          ? { budgetWarning: budget.message ?? '已超预算' }
          : {}),
      });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/runs', async (request, reply) => {
    try {
      const query = request.query as { limit?: string; agentId?: string };
      const limit = Math.min(200, Math.max(1, Number.parseInt(query.limit ?? '50', 10) || 50));
      return reply.send({ items: service().list(limit, query.agentId) });
    } catch (error) {
      return fail(reply, error);
    }
  });

  // SSE：先补历史事件（after 游标），再轮询增量；运行结束后发送 done 并关闭。
  app.get('/api/runs/:id/stream', async (request, reply) => {
    const params = request.params as { id: string };
    const query = request.query as { after?: string };
    let cursor = Math.max(0, Number.parseInt(query.after ?? '0', 10) || 0);
    // 接管响应：否则 Fastify 仍会尝试发送/结束请求，SSE 会被截断（与 /v1 一致）。
    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const write = (event: string, data: unknown): void => {
      reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    let closed = false;
    request.raw.on('close', () => {
      closed = true;
    });
    const tick = (): void => {
      if (closed) return;
      try {
        const events = service().events(params.id, cursor);
        for (const event of events) {
          cursor = Math.max(cursor, event.seq);
          write('log', event);
        }
        const run = service().get(params.id);
        if (run.state !== 'running' && run.state !== 'queued') {
          write('done', run);
          closed = true;
          reply.raw.end();
          return;
        }
        write('heartbeat', { at: new Date().toISOString() });
        setTimeout(tick, 500);
      } catch (error) {
        write('error', { message: error instanceof Error ? error.message : 'stream error' });
        reply.raw.end();
        closed = true;
      }
    };
    write('hello', { runId: params.id, cursor });
    tick();
    return reply;
  });

  app.get('/api/runs/:id', async (request, reply) => {
    try {
      const params = request.params as { id: string };
      const run = service().get(params.id);
      return reply.send({
        ...run,
        log: service().log(params.id) ?? null,
        diff: service().diff(params.id) ?? null,
      });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/runs/:id/events', async (request, reply) => {
    try {
      const params = request.params as { id: string };
      const query = request.query as { after?: string };
      const after = Math.max(0, Number.parseInt(query.after ?? '0', 10) || 0);
      const events = service().events(params.id, after);
      return reply.send({ runId: params.id, events, lastSeq: events.at(-1)?.seq ?? after });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/runs/:id/approval', async (request, reply) => {
    try {
      const params = request.params as { id: string };
      const body = (request.body ?? {}) as { decision?: string; approvalId?: string; reason?: string };
      if (body.decision !== 'approved' && body.decision !== 'rejected' && body.decision !== 'session_allow') {
        return reply.status(400).send({
          error: { code: 'VALIDATION_ERROR', message: 'decision 必须是 approved/rejected/session_allow' },
        });
      }

      // 审批单存在时先落地策略决策（写审计 + session_allow 生效），再驱动 run。
      let finalDecision: 'allow' | 'deny' = body.decision === 'rejected' ? 'deny' : 'allow';
      if (body.approvalId) {
        const resolved = deps.policy?.()?.resolveApproval(body.approvalId, body.decision, {
          type: 'user',
          id: (request.headers['x-daex-actor-id'] as string | undefined) ?? 'user-unknown',
        });
        if (resolved) finalDecision = resolved.finalDecision;
      }

      const run = service().applyApproval(params.id, finalDecision, body.reason);
      return reply.send({ run, finalDecision });
    } catch (error) {
      return fail(reply, error);
    }
  });


  /** 紧急停止：取消该 agent 的全部活跃 run（TAN-9849 验收 3）。 */
  app.post('/api/agents/:id/stop', async (request, reply) => {
    try {
      const params = request.params as { id: string };
      const canceled = service().stopAgent(params.id);
      return reply.send({ ok: true, agentId: params.id, canceled });
    } catch (error) {
      return fail(reply, error);
    }
  });
  app.post('/api/runs/:id/cancel', async (request, reply) => {
    try {
      const params = request.params as { id: string };
      return reply.send(service().cancel(params.id));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/runs/:id/retry', async (request, reply) => {
    try {
      const params = request.params as { id: string };
      const run = service().retry(params.id);
      return reply.status(202).send(run);
    } catch (error) {
      return fail(reply, error);
    }
  });

  }
