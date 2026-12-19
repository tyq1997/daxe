/** TAN-11077：周期快照提案 REST 入口，权限由 service 的 authorize 统一裁决。 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { appError } from '../../http/errors.ts';
import type { ScheduleScope } from '../schedule/service.ts';
import {
  DecideProposalSchema,
  GenerateProposalSchema,
} from './schemas.ts';
import type { ScheduleProposalService } from './service.ts';

export interface ScheduleProposalRoutesDeps {
  service: () => ScheduleProposalService;
}

const ListSchema = z.strictObject({
  scope: z.enum(['team', 'project']),
  refId: z.string().trim().min(1),
  limit: z.number().int().min(1).max(200).optional(),
});

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw appError('VALIDATION_ERROR', '请检查提案参数', result.error.issues);
  return result.data;
}

export function registerScheduleProposalRoutes(app: FastifyInstance, deps: ScheduleProposalRoutesDeps): void {
  app.post('/api/schedule/proposals', async (request) => {
    const input = parse(GenerateProposalSchema, request.body ?? {});
    return deps.service().generate(request, input);
  });

  app.get('/api/schedule/proposals', async (request) => {
    const query = request.query as Record<string, unknown>;
    const input = parse(ListSchema, query);
    return { items: deps.service().list(request, input.scope as ScheduleScope, input.refId, input.limit ?? 50) };
  });

  app.get('/api/schedule/proposals/:id', async (request) => {
    const { id } = request.params as { id: string };
    return deps.service().get(request, id);
  });

  app.post('/api/schedule/proposals/:id/decide', async (request) => {
    const { id } = request.params as { id: string };
    const input = parse(DecideProposalSchema, request.body ?? {});
    return deps.service().decide(request, id, input);
  });
}
