/** TAN-11027 返修：调度配置/运行按实际团队或项目授权，tick 只处理可见范围。 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { appError } from '../../http/errors.ts';
import type { ScheduleScope, ScheduleService } from './service.ts';

const ConfigSchema = z.strictObject({
  scope: z.enum(['team', 'project']),
  refId: z.string().trim().min(1),
  agentId: z.string().trim().min(1),
  goal: z.string().trim().max(2000).optional(),
  conditions: z.record(z.string(), z.unknown()).optional(),
  frequencySeconds: z.number().int().min(30).max(86400),
});
const RefSchema = z.strictObject({ scope: z.enum(['team', 'project']), refId: z.string().trim().min(1) });
const PauseSchema = RefSchema.extend({ paused: z.boolean() });

export interface ScheduleRoutesDeps {
  service: () => ScheduleService;
  /** 写操作权限校验；未接线时一律拒绝。 */
  authorize?: (request: unknown, scope: ScheduleScope, refId: string, permission: 'read' | 'write') => void;
  /** 当前用户可见的 scope:refId 集合；null = 管理员可见全部。 */
  visibleScopes?: (request: unknown) => Set<string> | null;
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw appError('VALIDATION_ERROR', '请检查调度参数', result.error.issues);
  return result.data;
}

export function registerScheduleRoutes(app: FastifyInstance, deps: ScheduleRoutesDeps): void {
  const visible = (request: unknown): Set<string> | null => deps.visibleScopes?.(request) ?? null;
  const inScope = (allowed: Set<string> | null, scope: ScheduleScope, refId: string): boolean =>
    allowed === null || allowed.has(`${scope}:${refId}`);

  app.get('/api/schedule/configs', async (request) => {
    const allowed = visible(request);
    const query = request.query as { scope?: string; refId?: string };
    const scope = query.scope === 'team' || query.scope === 'project' ? query.scope : undefined;
    if (scope && query.refId) deps.authorize?.(request, scope, query.refId, 'read');
    return {
      items: deps.service().list(scope, query.refId).filter((config) => inScope(allowed, config.scope, config.refId)),
    };
  });

  app.put('/api/schedule/configs', async (request) => {
    const parsed = parse(ConfigSchema, request.body ?? {});
    if (!deps.authorize) throw appError('FORBIDDEN', '调度配置未接入授权');
    deps.authorize(request, parsed.scope, parsed.refId, 'write');
    return deps.service().upsert(parsed);
  });

  app.post('/api/schedule/pause', async (request) => {
    const parsed = parse(PauseSchema, request.body ?? {});
    if (!deps.authorize) throw appError('FORBIDDEN', '调度配置未接入授权');
    deps.authorize(request, parsed.scope, parsed.refId, 'write');
    if (!inScope(visible(request), parsed.scope, parsed.refId)) {
      throw appError('FORBIDDEN', '无权操作该范围');
    }
    return deps.service().pause(parsed.scope, parsed.refId, parsed.paused);
  });

  app.post('/api/schedule/run-now', async (request) => {
    const parsed = parse(RefSchema, request.body ?? {});
    if (!deps.authorize) throw appError('FORBIDDEN', '调度配置未接入授权');
    deps.authorize(request, parsed.scope, parsed.refId, 'write');
    if (!inScope(visible(request), parsed.scope, parsed.refId)) {
      throw appError('FORBIDDEN', '无权操作该范围');
    }
    return deps.service().runNow(parsed.scope, parsed.refId);
  });

  app.post('/api/schedule/tick', async (request) => {
    const allowed = visible(request);
    if (allowed && allowed.size === 0) return { processed: 0, skipped: 0, runs: [] };
    return deps.service().tick(allowed ?? undefined);
  });

  app.get('/api/schedule/runs', async (request) => {
    const query = request.query as { limit?: string; scope?: string; refId?: string };
    const limit = Math.min(Math.max(Number.parseInt(query.limit ?? '50', 10) || 50, 1), 200);
    const allowed = visible(request);
    if (query.scope && query.refId && !inScope(allowed, query.scope as ScheduleScope, query.refId)) {
      throw appError('FORBIDDEN', '无权查看该范围的同步历史');
    }
    return { items: deps.service().runs(limit, allowed ?? undefined) };
  });
}
