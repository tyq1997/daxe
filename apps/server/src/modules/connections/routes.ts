import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { DbHandle } from '../../db/client.ts';
import type { AuthzRoutesDeps } from '../authz/routes.ts';
import { appError } from '../../http/errors.ts';
import { isNoKeyProtocol } from '../../lib/self-hosted.ts';
import {
  resolveRequestDevice,
  type DeviceAccessDeps,
} from '../devices/connection-access.ts';
import {
  resolveConnectionOwner,
  type ConnectionOwnerContext,
  type ModelConnectionService,
} from './service.ts';

/** `/api/model-connections`：模型网关连接与 BYOK 生命周期。响应只含掩码/ref，无明文或密文。 */

const ProtocolSchema = z.enum([
  'openai-compatible',
  'anthropic',
  'google',
  'dashscope',
  'ollama',
  'lmstudio',
]);

const CreateSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    scope: z.enum(['personal', 'team']),
    protocol: ProtocolSchema,
    baseUrl: z.string().trim().min(1).max(2048),
    // TAN-11053：自托管端点可无 Key；其余协议仍要求 8..4096。
    credential: z.string().max(4096).optional().default(''),
    modelAliases: z.record(z.string(), z.string().max(200)).optional(),
    /** TAN-11053 返修：非空表示回环地址属于该设备，只能由该设备发起上游请求。 */
    deviceId: z.string().trim().min(1).max(128).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (isNoKeyProtocol(value.protocol)) return;
    if (value.credential.length < 8) {
      ctx.addIssue({
        code: 'custom',
        path: ['credential'],
        message: '凭据长度必须为 8..4096',
      });
    }
  });

const PatchSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    protocol: ProtocolSchema.optional(),
    baseUrl: z.string().trim().min(1).max(2048).optional(),
    modelAliases: z.record(z.string(), z.string().max(200)).optional(),
    enabled: z.boolean().optional(),
    deviceId: z.string().trim().min(1).max(128).nullable().optional(),
  })
  .strict();

const RotateSchema = z.object({ credential: z.string().min(8).max(4096) }).strict();
/** 允许显式传空串：免密端点探测/发现时无需伪造 Key。 */
const TestSchema = z.object({ credential: z.string().max(4096).optional() }).strict();
const ListSchema = z
  .object({
    scope: z.enum(['personal', 'team']).optional(),
    teamId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();
const IdSchema = z.string().uuid();

export interface ModelConnectionRoutesDeps {
  db: () => DbHandle;
  auth: AuthzRoutesDeps['auth'];
  service: () => ModelConnectionService;
  /** TAN-11071 (D04)：新建连接均为未验证，保存后由应用层停用调度与派单。 */
  onUnverifiedConnection?: () => void;
  /** TAN-11053 返修：设备归属/隔离校验所需依赖。 */
  deviceAccess?: DeviceAccessDeps;
  /** 桌面端同设备请求：模型连接按设备共享，切换账号不丢失。 */
  isDesktopRequest?: (request: FastifyRequest) => boolean;
}

function personalOwner(ctx: ConnectionOwnerContext): string {
  const owner = ctx.ownerKeys.find((key) => key.startsWith('personal:'));
  if (!owner) throw appError('UNAUTHORIZED', '需要登录');
  return owner;
}

function listOwners(
  ctx: ConnectionOwnerContext,
  query: z.infer<typeof ListSchema>,
  deviceWide = false,
): string[] {
  if (query.teamId) {
    const owner = `team:${query.teamId}`;
    if (!deviceWide && !ctx.ownerKeys.includes(owner)) throw appError('FORBIDDEN', '不是该团队成员');
    return query.scope === 'personal' ? [personalOwner(ctx), owner] : [owner];
  }
  if (query.scope === 'personal') {
    return deviceWide
      ? ctx.ownerKeys.filter((key) => key.startsWith('personal:'))
      : [personalOwner(ctx)];
  }
  if (query.scope === 'team') return ctx.ownerKeys.filter((key) => key.startsWith('team:'));
  return ctx.ownerKeys;
}

export function registerModelConnectionRoutes(
  app: FastifyInstance,
  deps: ModelConnectionRoutesDeps,
): void {
  const owner = (request: Parameters<typeof resolveConnectionOwner>[2]) =>
    resolveConnectionOwner(deps.db(), deps.auth, request, {
      deviceWide: Boolean(deps.isDesktopRequest?.(request)),
    });
  const deviceContext = (request: Parameters<typeof resolveRequestDevice>[0]) =>
    deps.deviceAccess ? resolveRequestDevice(request, deps.deviceAccess) : null;
  const fail = (reply: FastifyReply, error: unknown) => {
    if (error instanceof z.ZodError) {
      return reply.status(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '),
        },
      });
    }
    throw error;
  };

  app.get('/api/model-connections', async (request, reply) => {
    try {
      const query = ListSchema.parse(request.query ?? {});
      const ctx = owner(request);
      const deviceWide = Boolean(deps.isDesktopRequest?.(request));
      return { items: deps.service().list(listOwners(ctx, query, deviceWide)) };
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get<{ Params: { id: string } }>('/api/model-connections/:id', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      const ctx = owner(request);
      const item = deps.service().list(ctx.ownerKeys).find((row) => row.id === id);
      if (!item) throw appError('NOT_FOUND', '连接不存在');
      return item;
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/model-connections', async (request, reply) => {
    try {
      const body = CreateSchema.parse(request.body ?? {});
      const ctx = owner(request);
      let ownerKey: string;
      if (body.scope === 'team') {
        if (!ctx.teamId) throw appError('VALIDATION_ERROR', '团队作用域必须显式提供 x-daex-team');
        ownerKey = `team:${ctx.teamId}`;
        if (!ctx.ownerKeys.includes(ownerKey)) throw appError('FORBIDDEN', '不是该团队成员');
      } else {
        ownerKey = personalOwner(ctx);
      }
      const view = deps.service().create(ownerKey, body, ctx.actorId);
      deps.onUnverifiedConnection?.();
      return reply.status(201).send({
        ...view,
        scheduling: { paused: true, note: '未验证连接保存时已自动停用周期调度与派单' },
      });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.patch<{ Params: { id: string } }>('/api/model-connections/:id', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      const body = PatchSchema.parse(request.body ?? {});
      const ctx = owner(request);
      return deps.service().update(ctx.ownerKeys, id, body, ctx.actorId);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>('/api/model-connections/:id/rotate', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      const body = RotateSchema.parse(request.body ?? {});
      return deps.service().rotate(owner(request).ownerKeys, id, body.credential);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>('/api/model-connections/:id/test', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      const body = TestSchema.parse(request.body ?? {});
      return await deps.service().test(
        owner(request).ownerKeys,
        id,
        body.credential,
        deviceContext(request),
      );
    } catch (error) {
      return fail(reply, error);
    }
  });

  /** TAN-11053：上游 `/v1/models` 模型发现；只读，不落库、不返回凭据。 */
  app.post<{ Params: { id: string } }>('/api/model-connections/:id/models', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      const body = TestSchema.parse(request.body ?? {});
      return await deps.service().listModels(
        owner(request).ownerKeys,
        id,
        body.credential,
        deviceContext(request),
      );
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>('/api/model-connections/:id/disable', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      return deps.service().disable(owner(request).ownerKeys, id);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.delete<{ Params: { id: string } }>('/api/model-connections/:id', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      deps.service().remove(owner(request).ownerKeys, id);
      return reply.status(204).send();
    } catch (error) {
      return fail(reply, error);
    }
  });
}
