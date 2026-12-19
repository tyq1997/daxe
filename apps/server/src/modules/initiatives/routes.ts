import type { FastifyInstance, FastifyReply } from 'fastify';
import type { DbHandle } from '../../db/client.ts';
import { z } from 'zod';
import type { ProjectActor } from '../projects/teams.ts';
import { CreateInitiativeSchema, UpdateInitiativeSchema } from './schemas.ts';
import { InitiativeServiceError, type InitiativeService } from './service.ts';

const IdSchema = z.string().trim().min(1).max(128);
const ArchiveSchema = z
  .object({ version: z.number().int().min(1), archived: z.boolean() })
  .strict();

function fail(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof InitiativeServiceError) {
    const status =
      error.code === 'NOT_FOUND' ? 404 : error.code === 'CONFLICT' ? 409 : error.code === 'FORBIDDEN' ? 403 : 400;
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

export interface InitiativeRoutesDeps {
  service: () => InitiativeService;
  sqlite?: () => DbHandle['sqlite'];
  authorize?: (request: { headers: Record<string, unknown> }) => ProjectActor | null;
}

export function registerInitiativeRoutes(app: FastifyInstance, deps: InitiativeRoutesDeps): void {
  const actorOf = (request: { headers: Record<string, unknown> }): ProjectActor | null =>
    deps.authorize?.(request) ?? null;

  app.get<{ Querystring: { includeArchived?: string; parentId?: string; teamId?: string } }>(
    '/api/initiatives',
    async (request, reply) => {
      try {
        return reply.send(
          deps.service().listInitiatives(
            {
              includeArchived: request.query.includeArchived === '1' || request.query.includeArchived === 'true',
              parentId: request.query.parentId?.trim() || null,
              teamId: request.query.teamId?.trim() || undefined,
            },
            actorOf(request),
          ),
        );
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  app.post('/api/initiatives', async (request, reply) => {
    try {
      const input = CreateInitiativeSchema.parse(request.body);
      const actor = actorOf(request);
      const service = deps.service();
      service.assertCreatePermission(input, actor);
      return reply.status(201).send(service.createInitiative(input, actor));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get<{ Params: { id: string } }>('/api/initiatives/:id', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      return reply.send(deps.service().getInitiative(id, actorOf(request)));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.patch<{ Params: { id: string } }>('/api/initiatives/:id', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      const input = UpdateInitiativeSchema.parse(request.body);
      const actor = actorOf(request);
      const service = deps.service();
      service.assertUpdatePermission(id, input, actor);
      return reply.send(service.updateInitiative(id, input, actor));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>('/api/initiatives/:id/archive', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      const input = ArchiveSchema.parse(request.body);
      const actor = actorOf(request);
      const service = deps.service();
      service.assertArchivePermission(id, actor);
      return reply.send(service.archiveInitiative(id, input.version, input.archived, actor));
    } catch (error) {
      return fail(reply, error);
    }
  });
}
