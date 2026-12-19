import type { FastifyInstance } from 'fastify';
import { appError } from '../../http/errors.ts';
import {
  DispatchApplyInputSchema,
  DispatchPlanInputSchema,
  type DispatchPlanView,
} from './schemas.ts';
import type { DispatchPlanActor, DispatchPlanService } from './service.ts';

export interface DispatchPlanRoutesDeps {
  /** 懒初始化：避免 /health 等基础路径建库。 */
  service: () => DispatchPlanService;
  /** 团队成员校验 + 权限校验；抛 AppError 即拒绝。 */
  authorize: (request: unknown, teamId: string, permission: 'read' | 'write') => DispatchPlanActor;
  /** 凭据可见团队；返回 null 表示不限（仅本地管理态）。 */
  visibleTeams?: (request: unknown) => string[] | null;
}

/**
 * 调度计划 API（TAN-11028）：
 * - `POST /api/dispatch-plans`：生成（或回放）计划，含分析依据与预校验结果；
 * - `GET  /api/dispatch-plans?teamId=&limit=`
 * - `GET  /api/dispatch-plans/:id`
 * - `POST /api/dispatch-plans/:id/apply`：应用计划，返回逐项结果。
 */
export function registerDispatchPlanRoutes(app: FastifyInstance, deps: DispatchPlanRoutesDeps): void {
  app.post('/api/dispatch-plans', async (request, reply) => {
    const parsed = DispatchPlanInputSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw appError('VALIDATION_ERROR', '请求参数校验失败', parsed.error.issues);
    }
    const actor = deps.authorize(request, parsed.data.teamId, 'write');
    const plan = deps.service().plan(parsed.data, actor);
    return reply.status(201).send(plan);
  });

  app.get('/api/dispatch-plans', async (request) => {
    const query = request.query as { teamId?: string; limit?: string };
    const teamId = query.teamId?.trim();
    if (!teamId) throw appError('VALIDATION_ERROR', '缺少 teamId');
    deps.authorize(request, teamId, 'read');
    assertVisible(teamId, deps.visibleTeams?.(request));
    const limit = Math.min(Math.max(Number.parseInt(query.limit ?? '50', 10) || 50, 1), 200);
    return { items: deps.service().list(teamId, limit) };
  });

  app.get('/api/dispatch-plans/:id', async (request) => {
    const { id } = request.params as { id: string };
    const plan: DispatchPlanView = deps.service().get(id);
    deps.authorize(request, plan.teamId, 'read');
    assertVisible(plan.teamId, deps.visibleTeams?.(request));
    return plan;
  });

  app.post('/api/dispatch-plans/:id/apply', async (request) => {
    const { id } = request.params as { id: string };
    const parsed = DispatchApplyInputSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw appError('VALIDATION_ERROR', '请求参数校验失败', parsed.error.issues);
    }
    const plan = deps.service().get(id);
    const actor = deps.authorize(request, plan.teamId, 'write');
    return deps.service().apply(id, actor, parsed.data.permissions);
  });
}

function assertVisible(teamId: string, visible: string[] | null | undefined): void {
  if (visible && !visible.includes(teamId)) throw appError('NOT_FOUND', '团队不存在或无权访问');
}
