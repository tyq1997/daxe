import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { TeamError } from '../teams/service.ts';
import {
  CreateWorkflowStateSchema,
  ListWorkflowStatesQuerySchema,
  UpdateWorkflowStateSchema,
  WorkflowStateServiceError,
} from './schemas.ts';
import type { WorkflowStateService } from './service.ts';

export interface WorkflowStateRoutesDeps {
  service: () => WorkflowStateService;
  /** 团队权限门禁：read=团队成员，write=settings.update。测试可注入显式策略。 */
  authorize?: (request: FastifyRequest, teamId: string, action: 'read' | 'write') => void;
}

const IdSchema = z.string().trim().min(1).max(128);
const ActorSchema = z.object({
  type: z.enum(['user', 'agent']).default('user'),
  id: z.string().trim().min(1).max(128).default('local-user'),
});

function fail(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof TeamError) {
    return reply.status(error.status).send({
      error: { code: error.code, message: error.message },
    });
  }
  if (error instanceof WorkflowStateServiceError) {
    const status = error.code === 'NOT_FOUND' ? 404 : error.code === 'CONFLICT' ? 409 : 400;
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
        message: error.issues
          .map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`)
          .join('; '),
      },
    });
  }
  throw error;
}

function actorFrom(request: { headers: Record<string, unknown> }): { type: 'user' | 'agent'; id: string } {
  const parsed = ActorSchema.safeParse({
    type: request.headers['x-daex-actor-type'],
    id: request.headers['x-daex-actor-id'],
  });
  return parsed.success ? parsed.data : { type: 'user', id: 'local-user' };
}

/** TAN-11004：团队工作流状态配置 API。 */
export function registerWorkflowStateRoutes(app: FastifyInstance, deps: WorkflowStateRoutesDeps): void {
  app.get('/api/teams/:teamId/workflow-states', async (request, reply) => {
    try {
      const { teamId } = ListWorkflowStatesQuerySchema.parse({
        teamId: (request.params as { teamId?: string }).teamId,
      });
      deps.authorize?.(request, teamId, 'read');
      // TAN-11005：一并返回状态配置来源，前端据此把继承来的状态展示为只读。
      return reply.send({ items: deps.service().list(teamId), source: deps.service().statesSource(teamId) });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/teams/:teamId/workflow-states/categories', async (request, reply) => {
    try {
      const { teamId } = ListWorkflowStatesQuerySchema.parse({
        teamId: (request.params as { teamId?: string }).teamId,
      });
      deps.authorize?.(request, teamId, 'read');
      return reply.send(deps.service().categories(teamId));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/workflow-states', async (request, reply) => {
    try {
      const input = CreateWorkflowStateSchema.parse(request.body);
      deps.authorize?.(request, input.teamId, 'write');
      return reply.status(201).send(deps.service().create(input));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/workflow-states/:id', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const state = deps.service().get(id);
      deps.authorize?.(request, state.teamId, 'read');
      return reply.send(state);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.patch('/api/workflow-states/:id', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const input = UpdateWorkflowStateSchema.parse(request.body);
      deps.authorize?.(request, deps.service().get(id).teamId, 'write');
      return reply.send(deps.service().update(id, input, actorFrom(request)));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.delete('/api/workflow-states/:id', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      deps.authorize?.(request, deps.service().get(id).teamId, 'write');
      deps.service().remove(id);
      return reply.status(204).send();
    } catch (error) {
      return fail(reply, error);
    }
  });
}
