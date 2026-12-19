import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  CreateProjectLabelSchema,
  DeleteProjectLabelQuerySchema,
  ListProjectLabelsQuerySchema,
  ProjectLabelServiceError,
  SetProjectLabelsSchema,
  UpdateProjectLabelSchema,
} from './schemas.ts';
import type { ProjectLabelService } from './service.ts';
import type { ProjectActor } from '../projects/teams.ts';
import { ANONYMOUS_PROJECT_ACTOR } from './visibility.ts';

export interface ProjectLabelRoutesDeps {
  service: () => ProjectLabelService;
  /** 复用项目路由的身份解析；与管理权限共用同一 actor 语义。 */
  authorize?: (request: { headers: Record<string, unknown> }) => ProjectActor | null;
}

const IdSchema = z.string().trim().min(1).max(128);

function fail(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof ProjectLabelServiceError) {
    const status =
      error.code === 'NOT_FOUND'
        ? 404
        : error.code === 'FORBIDDEN'
          ? 403
          : error.code === 'CONFLICT'
            ? 409
            : 400;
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

/** `/api/project-labels` 管理 + `/api/projects/:id/labels` 关联，与事项标签接口互不干扰。 */
export function registerProjectLabelRoutes(app: FastifyInstance, deps: ProjectLabelRoutesDeps): void {
  const actor = (request: { headers: Record<string, unknown> }): ProjectActor =>
    deps.authorize?.(request) ?? ANONYMOUS_PROJECT_ACTOR;

  app.get('/api/project-labels', async (request, reply) => {
    try {
      const query = ListProjectLabelsQuerySchema.parse(request.query);
      return reply.send({ items: deps.service().list(query, actor(request)) });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/project-labels', async (request, reply) => {
    try {
      const input = CreateProjectLabelSchema.parse(request.body);
      return reply.status(201).send(deps.service().create(input, actor(request)));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get<{ Params: { id: string } }>('/api/project-labels/:id', async (request, reply) => {
    try {
      return reply.send(deps.service().get(IdSchema.parse(request.params.id), actor(request)));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.patch<{ Params: { id: string } }>('/api/project-labels/:id', async (request, reply) => {
    try {
      const input = UpdateProjectLabelSchema.parse(request.body);
      return reply.send(deps.service().update(IdSchema.parse(request.params.id), input, actor(request)));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get<{ Params: { id: string } }>('/api/project-labels/:id/affected', async (request, reply) => {
    try {
      return reply.send(
        deps.service().deletePreview(IdSchema.parse(request.params.id), actor(request)),
      );
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.delete<{ Params: { id: string } }>('/api/project-labels/:id', async (request, reply) => {
    try {
      const query = DeleteProjectLabelQuerySchema.parse(request.query);
      deps.service().remove(IdSchema.parse(request.params.id), actor(request), query.confirm === 'true');
      return reply.status(204).send();
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get<{ Params: { id: string } }>('/api/projects/:id/labels', async (request, reply) => {
    try {
      return reply.send({
        items: deps.service().projectLabels(IdSchema.parse(request.params.id), actor(request)),
      });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.put<{ Params: { id: string } }>('/api/projects/:id/labels', async (request, reply) => {
    try {
      const { labelIds } = SetProjectLabelsSchema.parse(request.body);
      return reply.send({
        items: deps.service().setProjectLabels(IdSchema.parse(request.params.id), labelIds, actor(request)),
      });
    } catch (error) {
      return fail(reply, error);
    }
  });
}
