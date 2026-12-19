import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { appError } from '../../http/errors.ts';
import type { PolicyService } from './service.ts';

const CheckBodySchema = z.object({
  kind: z.enum(['command', 'path', 'tool']),
  value: z.string().min(1).max(4000),
  readOnly: z.boolean().optional(),
  runId: z.string().min(1).max(128).optional(),
  actorType: z.enum(['user', 'agent', 'system']).optional(),
  actorId: z.string().min(1).max(128).optional(),
});

const PlanBodySchema = z.object({
  steps: z.array(CheckBodySchema).min(1).max(100),
  runId: z.string().min(1).max(128).optional(),
  actorType: z.enum(['user', 'agent', 'system']).optional(),
  actorId: z.string().min(1).max(128).optional(),
});

const DecisionBodySchema = z.object({
  decision: z.enum(['approved', 'rejected', 'session_allow']),
  actorType: z.enum(['user', 'agent', 'system']).optional(),
  actorId: z.string().min(1).max(128).optional(),
});

export interface PolicyRoutesDeps {
  service: () => PolicyService;
}

/**
 * 策略与审批 API。
 *
 * - `POST /api/policy/check`：单步检查（运行中工具调用拦截）；
 * - `POST /api/policy/plan`：运行前静态检查（整批步骤）；
 * - `POST /api/policy/approvals/:id/decision`：批准/拒绝/本次会话允许；
 * - `GET /api/policy/approvals?runId=&status=`：待批列表（超时单会先被置 timeout）；
 * - `GET /api/runs/:id/audit`：按 run 查审计。
 */
export function registerPolicyRoutes(app: FastifyInstance, deps: PolicyRoutesDeps): void {
  app.post('/api/policy/check', async (request, reply) => {
    const parsed = CheckBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw appError('VALIDATION_ERROR', '请求参数校验失败', parsed.error.issues);
    }
    const body = parsed.data;
    const outcome = deps.service().check(
      {
        kind: body.kind,
        value: body.value,
        ...(body.readOnly === undefined ? {} : { readOnly: body.readOnly }),
      },
      {
        ...(body.runId ? { runId: body.runId } : {}),
        actor: { type: body.actorType ?? 'agent', id: body.actorId ?? 'agent-unknown' },
      },
    );
    return reply.send(outcome);
  });

  app.post('/api/policy/plan', async (request, reply) => {
    const parsed = PlanBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw appError('VALIDATION_ERROR', '请求参数校验失败', parsed.error.issues);
    }
    const body = parsed.data;
    const result = deps.service().checkPlan(
      body.steps.map((step) => ({
        kind: step.kind,
        value: step.value,
        ...(step.readOnly === undefined ? {} : { readOnly: step.readOnly }),
      })),
      {
        ...(body.runId ? { runId: body.runId } : {}),
        actor: { type: body.actorType ?? 'agent', id: body.actorId ?? 'agent-unknown' },
      },
    );
    return reply.send(result);
  });

  app.get('/api/policy/approvals', async (request) => {
    const query = request.query as { runId?: string; status?: string };
    const items =
      query.status === 'pending' || query.status === undefined
        ? deps.service().listPending(query.runId)
        : deps.service().listApprovals(query.runId);
    return { items, total: items.length };
  });

  app.post('/api/policy/approvals/:id/decision', async (request, reply) => {
    const params = request.params as { id: string };
    const parsed = DecisionBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw appError('VALIDATION_ERROR', '请求参数校验失败', parsed.error.issues);
    }
    const body = parsed.data;
    const result = deps.service().resolveApproval(params.id, body.decision, {
      type: body.actorType ?? 'user',
      id: body.actorId ?? 'user-unknown',
    });
    if (!result) throw appError('NOT_FOUND', '审批单不存在');
    return reply.send(result);
  });

  app.get('/api/runs/:id/audit', async (request) => {
    const params = request.params as { id: string };
    const items = deps.service().auditForRun(params.id);
    return { items, total: items.length };
  });
}