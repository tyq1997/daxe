import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  AddIssueSchema,
  CreateCycleSchema,
  CycleServiceError,
  RolloverSchema,
  UpdateCycleSchema,
} from './schemas.ts';
import type { CycleService } from './service.ts';

export interface CycleRoutesDeps {
  service: () => CycleService;
  /** JWT 资源级守卫（按 cycle id）；无 JWT 返回 null（本地 token 模式）。 */
  guard?: (request: FastifyRequest, id: string, action: 'write' | 'delete') => string | null;
  /** JWT 目标团队守卫（列表/创建/结转，尚无资源 id）；无 JWT 返回 null。 */
  guardTeam?: (
    request: FastifyRequest,
    teamId: string,
    action: 'read' | 'write',
  ) => string | null;
  audit?: (entry: { action: string; resourceId: string; before: unknown; after: unknown; actorId: string | null }) => void;
}

const IdSchema = z.string().trim().min(1).max(128);
/** 调度器是进程级能力，但管理动作要求对一个可管理的团队具备相应权限。 */
const SchedulerTeamSchema = z.object({ teamId: z.string().trim().min(1).max(128) }).strict();

function actorFrom(request: FastifyRequest): { type: 'user' | 'agent'; id: string } {
  const rawType = request.headers['x-daex-actor-type'];
  const rawId = request.headers['x-daex-actor-id'];
  return {
    type: rawType === 'agent' ? 'agent' : 'user',
    id: typeof rawId === 'string' && rawId.trim() ? rawId.trim() : 'local-user',
  };
}

function fail(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof CycleServiceError) {
    const status = error.code === 'NOT_FOUND' ? 404 : error.code === 'CONFLICT' ? 409 : 400;
    return reply.status(status).send({
      error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) },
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

/** TAN-11022：/api/cycles 团队周期 CRUD、事项归属与手动结转。 */
export function registerCycleRoutes(app: FastifyInstance, deps: CycleRoutesDeps): void {
  app.get('/api/cycles', async (request, reply) => {
    try {
      const query = z
        .object({
          teamId: z.string().trim().min(1).max(128),
          status: z.enum(['upcoming', 'active', 'completed']).optional(),
        })
        .parse(request.query);
      deps.guardTeam?.(request, query.teamId, 'read');
      return reply.send({ items: deps.service().list(query.teamId, query.status) });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/cycles', async (request, reply) => {
    try {
      const input = CreateCycleSchema.parse(request.body);
      deps.guardTeam?.(request, input.teamId, 'write');
      return reply.status(201).send(deps.service().create(input, actorFrom(request)));
    } catch (error) {
      return fail(reply, error);
    }
  });

  /**
   * TAN-11022：调度器按团队隔离的状态与运行时暂停/恢复。
   * - 状态：只返回该 teamId 的有效状态，目标团队成员可读；
   * - 暂停/恢复：目标团队需具备 cycle.write（owner/admin）；只跳过该团队的自动结转，
   *   其他团队以及手工 HTTP 结转不受影响；审计归属到被操作的团队；
   * - 团队级运行时切换只在当前进程生效，重启后回到 DAEX_CYCLE_LOOP_PAUSED 进程级配置。
   */
  app.get('/api/cycles/scheduler/status', async (request, reply) => {
    try {
      const query = SchedulerTeamSchema.parse(request.query);
      deps.guardTeam?.(request, query.teamId, 'read');
      return reply.send(deps.service().statusForTeam(query.teamId));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/cycles/scheduler/pause', async (request, reply) => {
    try {
      const input = SchedulerTeamSchema.parse(request.body ?? {});
      const actor = deps.guardTeam?.(request, input.teamId, 'write') ?? null;
      const service = deps.service();
      const before = service.statusForTeam(input.teamId);
      service.setTeamPaused(input.teamId, true);
      deps.audit?.({
        action: 'cycle.scheduler.pause',
        resourceId: input.teamId,
        before: { paused: before.paused, teamPaused: before.teamPaused },
        after: { paused: true, teamPaused: true },
        actorId: actor,
      });
      return reply.send(service.statusForTeam(input.teamId));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/cycles/scheduler/resume', async (request, reply) => {
    try {
      const input = SchedulerTeamSchema.parse(request.body ?? {});
      const actor = deps.guardTeam?.(request, input.teamId, 'write') ?? null;
      const service = deps.service();
      const before = service.statusForTeam(input.teamId);
      service.setTeamPaused(input.teamId, false);
      deps.audit?.({
        action: 'cycle.scheduler.resume',
        resourceId: input.teamId,
        before: { paused: before.paused, teamPaused: before.teamPaused },
        after: { paused: service.statusForTeam(input.teamId).paused, teamPaused: false },
        actorId: actor,
      });
      return reply.send(service.statusForTeam(input.teamId));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/cycles/:id', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      return reply.send(deps.service().get(id));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/cycles/:id/history', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      return reply.send({ items: deps.service().history(id) });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.patch('/api/cycles/:id', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const input = UpdateCycleSchema.parse(request.body);
      deps.guard?.(request, id, 'write');
      return reply.send(deps.service().update(id, input, actorFrom(request)));
    } catch (error) {
      return fail(reply, error);
    }
  });

  /** 加入/移除事项：cycleId=null 表示移除。 */
  app.post('/api/cycles/:id/issues', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const input = AddIssueSchema.parse(request.body);
      deps.guard?.(request, id, 'write');
      return reply.send(deps.service().setIssue(id, input, actorFrom(request)));
    } catch (error) {
      return fail(reply, error);
    }
  });

  /** 手动结转一次（幂等）：必须指定单个团队，禁止客户端注入 now。 */
  app.post('/api/cycles/rollover', async (request, reply) => {
    try {
      const input = RolloverSchema.parse(request.body ?? {});
      deps.guardTeam?.(request, input.teamId, 'write');
      return reply.send(deps.service().rolloverForTeam(input.teamId, actorFrom(request)));
    } catch (error) {
      return fail(reply, error);
    }
  });
}
