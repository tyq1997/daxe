import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { ProjectActor } from '../../projects/teams.ts';
import { ProjectServiceError } from '../../projects/errors.ts';
import {
  DesignPresetListQuerySchema,
  EnvCheckBodySchema,
  ImportLocalProjectBodySchema,
  ScaffoldFromTemplateBodySchema,
  StudioScaffolderError,
} from './schemas.ts';
import type { StudioScaffolderService } from './service.ts';

const IdParamSchema = z.string().trim().min(1).max(128);

export interface StudioScaffolderRoutesDeps {
  service: () => StudioScaffolderService;
  authorize?: (request: { headers: Record<string, unknown> }) => ProjectActor | null;
  /** 仅本地开发/测试（未启用鉴权）时为 true：公开读取使用本地管理员视角。 */
  allowAnonymous?: boolean;
}

function sendError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof StudioScaffolderError) {
    return reply.status(error.statusCode).send({
      error: {
        code: error.code,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
      },
    });
  }
  if (error instanceof ProjectServiceError) {
    const status = error.code === 'NOT_FOUND' ? 404 : error.code === 'CONFLICT' ? 409 : 400;
    return reply.status(status).send({
      error: {
        code: error.code,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
      },
    });
  }
  if (error instanceof z.ZodError) {
    return reply.status(400).send({
      error: {
        code: 'VALIDATION_ERROR',
        message: error.issues
          .map((issue) => `${issue.path.join('.') || 'request'}: ${issue.message}`)
          .join('; '),
      },
    });
  }
  throw error;
}

/** 注册 Studio 模板库、视觉风格库、脚手架与导入探测路由。 */
export function registerStudioScaffolderRoutes(
  app: FastifyInstance,
  deps: StudioScaffolderRoutesDeps,
): void {
  const actorFrom = (request: { headers: Record<string, unknown> }): ProjectActor | null =>
    deps.authorize?.(request) ?? null;
  const localActor: ProjectActor = { actorId: 'local-user', teamId: null, teamIds: [], admin: true };
  const effectiveActorFrom = (request: { headers: Record<string, unknown> }): ProjectActor | null =>
    actorFrom(request) ??
    (deps.allowAnonymous ? localActor : null);
  const presetActorFrom = effectiveActorFrom;

  app.get('/api/studio/design-presets', async (request, reply) => {
    try {
      const query = DesignPresetListQuerySchema.parse(request.query ?? {});
      const items = deps.service().listDesignPresets(query, presetActorFrom(request));
      return reply.send({ items, total: items.length });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get<{ Params: { id: string } }>('/api/studio/design-presets/:id', async (request, reply) => {
    try {
      const id = IdParamSchema.parse(request.params.id);
      return reply.send(deps.service().getDesignPreset(id, presetActorFrom(request)));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post('/api/studio/env/check', async (request, reply) => {
    try {
      const body = EnvCheckBodySchema.parse(request.body ?? {});
      return reply.send(await deps.service().checkEnvironment(body));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post('/api/studio/projects/from-template', async (request, reply) => {
    try {
      const body = ScaffoldFromTemplateBodySchema.parse(request.body ?? {});
      const result = await deps.service().scaffoldFromTemplate(body, {
        actor: effectiveActorFrom(request),
      });
      return reply.status(201).send(result);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post('/api/studio/projects/import', async (request, reply) => {
    try {
      const body = ImportLocalProjectBodySchema.parse(request.body ?? {});
      const result = await deps.service().importLocalProject(body, {
        actor: effectiveActorFrom(request),
      });
      return reply.status(body.dryRun ? 200 : 201).send(result);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get<{ Params: { taskId: string }; Querystring: { lastEventId?: string } }>(
    '/api/studio/scaffolder/tasks/:taskId/events',
    (request, reply) => {
      const taskId = request.params.taskId.trim();
      const store = deps.service().progressStore;
      if (!taskId) {
        return reply.status(400).send({
          error: { code: 'VALIDATION_ERROR', message: 'taskId 不能为空' },
        });
      }
      if (!store.hasTask(taskId)) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: `未找到脚手架任务：${taskId}` },
        });
      }
      const raw = request.headers['last-event-id'] ?? request.query.lastEventId;
      const lastEventId = typeof raw === 'string' ? Number.parseInt(raw, 10) || 0 : 0;
      reply.hijack();
      store.attach(taskId, reply, lastEventId);
    },
  );
}
