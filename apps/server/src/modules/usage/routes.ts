import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import { BudgetService } from './budget.ts';
import { UsageService } from './service.ts';
import {
  BudgetApprovalDecisionSchema,
  BudgetCheckInputSchema,
  BudgetInputSchema,
  BudgetPolicyInputSchema,
  EfficiencyQuerySchema,
  PriceInputSchema,
  TeamBudgetInputSchema,
  UsageQuerySchema,
  UsageRecordInputSchema,
  UsageError,
} from './schemas.ts';

declare module 'fastify' {
  interface FastifyContextConfig {
    daexUsageScope?: true;
  }
}

const scopedRoute = { config: { daexUsageScope: true as const } };

export interface UsageRoutesDeps {
  db: () => DbHandle;
  authorizeScope: (
    request: FastifyRequest,
    teamId: string | undefined,
    permission: 'team.read' | 'settings.update',
  ) => void;
  /** 审批通过后唤醒轮巡，避免等到下个扫描周期才恢复派单。 */
  onBudgetUnlocked?: (teamId: string | null) => void;
}

function fail(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof UsageError) {
    return reply.status(error.code === 'NOT_FOUND' ? 404 : 400).send({
      error: { code: error.code, message: error.message },
    });
  }
  if (error instanceof z.ZodError) {
    return reply.status(400).send({
      error: {
        code: 'VALIDATION_ERROR',
        message: error.issues
          .map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`)
          .join('; '),
      },
    });
  }
  throw error;
}

/** 查询、请求体和团队头指向同一范围后再鉴权。 */
function requireUsageScope(
  request: FastifyRequest,
  deps: UsageRoutesDeps,
  permission: 'team.read' | 'settings.update',
  fallbackTeamId?: string,
): string | undefined {
  const query = request.query as { teamId?: unknown } | undefined;
  const body = request.body as { teamId?: unknown } | undefined;
  let teamId: string | undefined;
  for (const raw of [query?.teamId, body?.teamId, request.headers['x-daex-team']]) {
    if (raw === undefined) continue;
    if (typeof raw !== 'string' || !raw.trim() || raw.trim().length > 128) {
      throw new UsageError('VALIDATION_ERROR', 'teamId 无效');
    }
    const candidate = raw.trim();
    if (teamId !== undefined && teamId !== candidate) throw appError('FORBIDDEN', '团队范围不一致');
    teamId = candidate;
  }
  const resolved = teamId ?? fallbackTeamId;
  deps.authorizeScope(request, resolved, permission);
  return resolved;
}

export function registerUsageRoutes(app: FastifyInstance, deps: UsageRoutesDeps): void {
  const services = new Map<DbHandle, UsageService>();
  const service = (): UsageService => {
    const handle = deps.db();
    let existing = services.get(handle);
    if (!existing) {
      existing = new UsageService(handle);
      services.set(handle, existing);
    }
    return existing;
  };
  const budgets = new Map<DbHandle, BudgetService>();
  const budget = (): BudgetService => {
    const handle = deps.db();
    let existing = budgets.get(handle);
    if (!existing) {
      existing = new BudgetService(handle);
      budgets.set(handle, existing);
    }
    return existing;
  };

  /** 记录一次用量（gateway onUsage 直接调用）。 */
  app.post('/api/usage/records', async (request, reply) => {
    try {
      const input = UsageRecordInputSchema.parse(request.body);
      return reply.status(201).send(service().record(input));
    } catch (error) {
      return fail(reply, error);
    }
  });

  /** 汇总：groupBy=day|provider|model|agent|project。 */
  app.get('/api/usage/summary', scopedRoute, async (request, reply) => {
    try {
      const query = UsageQuerySchema.parse(request.query ?? {});
      const teamId = requireUsageScope(request, deps, 'team.read');
      return reply.send(service().summary({ ...query, teamId }));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/usage/top', scopedRoute, async (request, reply) => {
    try {
      const query = request.query as { by?: string; limit?: string; teamId?: unknown };
      const by = (query.by ?? 'agent') as 'agent' | 'provider' | 'model';
      if (!['agent', 'provider', 'model'].includes(by)) {
        throw new UsageError('VALIDATION_ERROR', 'by 只支持 agent/provider/model');
      }
      const limit = Math.min(Number.parseInt(query.limit ?? '5', 10) || 5, 50);
      const teamId = requireUsageScope(request, deps, 'team.read');
      return reply.send({ by, items: service().top(by, limit, teamId) });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/usage/budget', scopedRoute, async (request, reply) => {
    try {
      return reply.send(service().getBudget(requireUsageScope(request, deps, 'team.read')));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.put('/api/usage/budget', scopedRoute, async (request, reply) => {
    try {
      const teamId = requireUsageScope(request, deps, 'settings.update');
      if (teamId) {
        const input = TeamBudgetInputSchema.parse({ ...(request.body as object), teamId });
        return reply.send(service().setBudget(input.limitMicroUsd, input.currency, teamId));
      }
      const input = BudgetInputSchema.parse(request.body);
      return reply.send(service().setBudget(input.limitMicroUsd, input.currency));
    } catch (error) {
      return fail(reply, error);
    }
  });

  /** 运行前提示：超预算时 allowed=false + 可读 message。 */
  app.get('/api/usage/budget/check', scopedRoute, async (request, reply) => {
    try {
      const teamId = requireUsageScope(request, deps, 'team.read');
      const legacy = service().checkBudget(teamId);
      const query = request.query as { projectId?: string; agentId?: string };
      // 项目/智能体预算也走同一检查入口；旧团队预算响应保持原形状兼容。
      if (!query.projectId && !query.agentId) return reply.send(legacy);
      const policy = budget().checkDispatch({
        ...(teamId ? { teamId } : {}),
        ...(query.projectId ? { projectId: query.projectId } : {}),
        ...(query.agentId ? { agentId: query.agentId } : {}),
        source: 'budget-check',
      });
      return reply.send({
        ...legacy,
        allowed: legacy.allowed && policy.allowed,
        ...(legacy.allowed && !policy.allowed ? { message: policy.message } : {}),
        warnings: policy.warnings,
        blockedBy: policy.blockedBy,
        statuses: policy.statuses,
      });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/usage/prices', async (_request, reply) =>
    reply.send({ items: service().listPrices() }),
  );

  app.put('/api/usage/prices', async (request, reply) => {
    try {
      const input = PriceInputSchema.parse(request.body);
      return reply.send({ items: service().upsertPrice(input) });
    } catch (error) {
      return fail(reply, error);
    }
  });

  // -------------------------------------------------------------------------
  // TAN-11200：项目 × 模型效率统计
  // -------------------------------------------------------------------------

  app.get('/api/usage/efficiency', scopedRoute, async (request, reply) => {
    try {
      const query = EfficiencyQuerySchema.parse(request.query ?? {});
      const teamId = requireUsageScope(request, deps, 'team.read');
      return reply.send(service().efficiency({ ...query, ...(teamId ? { teamId } : {}) }));
    } catch (error) {
      return fail(reply, error);
    }
  });

  // -------------------------------------------------------------------------
  // TAN-11200：多作用域预算策略 / 派单前检查 / 审批 / 审计
  // -------------------------------------------------------------------------

  app.get('/api/usage/budgets', scopedRoute, async (request, reply) => {
    try {
      const teamId = requireUsageScope(request, deps, 'team.read');
      const query = request.query as { scope?: string; projectId?: string; agentId?: string };
      const policies = budget().listPolicies({
        ...(teamId ? { teamId } : {}),
        ...(query.projectId ? { projectId: query.projectId } : {}),
        ...(query.agentId ? { agentId: query.agentId } : {}),
        ...(query.scope === 'team' || query.scope === 'project' || query.scope === 'agent'
          ? { scope: query.scope }
          : {}),
      });
      return reply.send({
        items: policies,
        warnings: policies.filter((policy) => policy.warning && !policy.blocked),
        blocked: policies.filter((policy) => policy.blocked),
      });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.put('/api/usage/budgets', scopedRoute, async (request, reply) => {
    try {
      const input = BudgetPolicyInputSchema.parse(request.body);
      const teamId = requireUsageScope(
        request,
        deps,
        'settings.update',
        input.teamId ?? (input.scope === 'team' ? input.scopeId : undefined),
      );
      if (teamId && input.teamId && teamId !== input.teamId)
        throw appError('FORBIDDEN', '团队范围不一致');
      return reply.send(
        budget().setPolicy(
          { ...input, ...((input.teamId ?? teamId) ? { teamId: input.teamId ?? teamId } : {}) },
          { type: 'user', id: 'usage-admin' },
        ),
      );
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.delete('/api/usage/budgets/:scope/:scopeId', scopedRoute, async (request, reply) => {
    try {
      const params = request.params as { scope?: string; scopeId?: string };
      if (!['team', 'project', 'agent'].includes(params.scope ?? '')) {
        throw new UsageError('VALIDATION_ERROR', 'scope 只支持 team/project/agent');
      }
      if (!params.scopeId?.trim()) throw new UsageError('VALIDATION_ERROR', 'scopeId 不能为空');
      requireUsageScope(
        request,
        deps,
        'settings.update',
        params.scope === 'team' ? params.scopeId : undefined,
      );
      const removed = budget().removePolicy(
        params.scope as 'team' | 'project' | 'agent',
        params.scopeId,
        {
          type: 'user',
          id: 'usage-admin',
        },
      );
      if (!removed) throw appError('NOT_FOUND', '预算策略不存在');
      return reply.send({ removed: true });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/usage/budgets/status', scopedRoute, async (request, reply) => {
    try {
      const query = request.query as { scope?: string; scopeId?: string };
      requireUsageScope(
        request,
        deps,
        'team.read',
        query.scope === 'team' ? query.scopeId : undefined,
      );
      if (!['team', 'project', 'agent'].includes(query.scope ?? '') || !query.scopeId?.trim()) {
        throw new UsageError('VALIDATION_ERROR', '需要 scope=team|project|agent 与 scopeId');
      }
      const policy = budget().getPolicy(
        query.scope as 'team' | 'project' | 'agent',
        query.scopeId.trim(),
      );
      if (!policy) throw appError('NOT_FOUND', '预算策略不存在');
      return reply.send(policy);
    } catch (error) {
      return fail(reply, error);
    }
  });

  /** 派单入口/轮巡/烟测可先调用；100% 时会生成审批单。 */
  app.post('/api/usage/budgets/check', scopedRoute, async (request, reply) => {
    try {
      const input = BudgetCheckInputSchema.parse(request.body ?? {});
      const teamId = requireUsageScope(request, deps, 'team.read');
      return reply.send(budget().checkDispatch({ ...input, ...(teamId ? { teamId } : {}) }));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/approvals/budget', scopedRoute, async (request, reply) => {
    try {
      const teamId = requireUsageScope(request, deps, 'team.read');
      const query = request.query as { status?: string; budgetId?: string };
      const items = budget().listApprovals({
        ...(teamId ? { teamId } : {}),
        ...(query.status ? { status: query.status } : {}),
        ...(query.budgetId ? { budgetId: query.budgetId } : {}),
      });
      return reply.send({ items, total: items.length });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/approvals/budget/:id', scopedRoute, async (request, reply) => {
    try {
      requireUsageScope(request, deps, 'team.read');
      const approval = budget().getApproval((request.params as { id: string }).id);
      if (!approval) throw appError('NOT_FOUND', '预算审批单不存在');
      return reply.send(approval);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/approvals/budget/:id/decision', scopedRoute, async (request, reply) => {
    try {
      const input = BudgetApprovalDecisionSchema.parse(request.body ?? {});
      const teamId = requireUsageScope(request, deps, 'settings.update');
      const result = budget().decideApproval((request.params as { id: string }).id, input, {
        type: input.actorType,
        id: input.actorId,
      });
      if (!result) throw appError('NOT_FOUND', '预算审批单不存在');
      if (teamId && result.approval.teamId && teamId !== result.approval.teamId) {
        throw appError('FORBIDDEN', '团队范围不一致');
      }
      if (result.applied && result.resumed)
        deps.onBudgetUnlocked?.(result.approval.teamId ?? teamId ?? null);
      return reply.send(result);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/usage/budget/audit', scopedRoute, async (request, reply) => {
    try {
      const teamId = requireUsageScope(request, deps, 'team.read');
      return reply.send(auditPayload(request, teamId));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/usage/budget/audit/verify', scopedRoute, async (request, reply) => {
    try {
      requireUsageScope(request, deps, 'team.read');
      return reply.send(budget().verifyAudit());
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/usage/budget/audit/export.csv', scopedRoute, async (request, reply) => {
    try {
      const teamId = requireUsageScope(request, deps, 'team.read');
      const query = request.query as Record<string, string | undefined>;
      const csv = budget().exportCsv({
        ...(teamId ? { teamId } : {}),
        ...(query.event ? { event: query.event } : {}),
        ...(query.from ? { from: query.from } : {}),
        ...(query.to ? { to: query.to } : {}),
      });
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header('content-disposition', 'attachment; filename="usage-budget-audit.csv"')
        .send(csv);
    } catch (error) {
      return fail(reply, error);
    }
  });

  function auditPayload(request: FastifyRequest, teamId: string | undefined) {
    const query = request.query as Record<string, string | undefined>;
    const limit = Math.max(1, Math.min(500, Number.parseInt(query.limit ?? '100', 10) || 100));
    const offset = Math.max(0, Number.parseInt(query.offset ?? '0', 10) || 0);
    const items = budget().listAudit({
      ...(teamId ? { teamId } : {}),
      ...(query.event ? { event: query.event } : {}),
      ...(query.scope === 'team' || query.scope === 'project' || query.scope === 'agent'
        ? { scope: query.scope }
        : {}),
      ...(query.scopeId ? { scopeId: query.scopeId } : {}),
      ...(query.from ? { from: query.from } : {}),
      ...(query.to ? { to: query.to } : {}),
      limit,
      offset,
    });
    return { items, total: items.length, limit, offset, verify: budget().verifyAudit() };
  }
}
