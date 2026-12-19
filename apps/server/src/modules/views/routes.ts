import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { appError } from '../../http/errors.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { VIEW_SCOPES, ViewsService, type ViewActor } from './service.ts';

/** 视图配置字段由前端演进；后端只要求可序列化对象。 */
const ConfigSchema = z.record(z.string(), z.unknown());

const ViewInputSchema = z.object({
  name: z.string().min(1).max(120),
  config: ConfigSchema,
  scope: z.enum(VIEW_SCOPES).optional(),
  teamId: z.string().max(120).nullable().optional(),
});

const ViewUpdateSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  config: ConfigSchema.optional(),
  scope: z.enum(VIEW_SCOPES).optional(),
  teamId: z.string().max(120).nullable().optional(),
  version: z.number().int().positive().optional(),
});

const FavoriteSchema = z.object({ favorite: z.boolean() });
const ShareSchema = z.object({ shared: z.boolean() });

/** 复用现有会话校验（含过期、密钥轮换、会话撤销）。 */
export interface ViewAuthProvider {
  me(token: string): { user: { id: string } };
}

export interface ViewRouteOptions {
  handle?: DbHandle;
  /** 懒打开时的库路径；app 注入解析后的路径，避免测试 env 与 process.env 不一致。 */
  dbPath?: string;
  /** 会话校验；有 Authorization 时必须使用，不能只验签 JWT。 */
  auth?: () => ViewAuthProvider;
}

/**
 * JWT → 登录身份；没有 Authorization 才是显式本地模式。
 * 无效登录态一律 401，绝不回退成 local 身份。
 */
function actorFromRequest(
  request: { headers: Record<string, unknown> },
  auth: ViewRouteOptions['auth'],
): ViewActor {
  const raw = request.headers['authorization'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined || value === null || value === '') {
    return { id: 'local', authenticated: false };
  }
  if (typeof value !== 'string' || !value.toLowerCase().startsWith('bearer ')) {
    throw appError('UNAUTHORIZED', '登录态格式无效');
  }
  const token = value.slice(7).trim();
  if (!token || !auth) throw appError('UNAUTHORIZED', '登录态无效或会话服务不可用');
  try {
    const { user } = auth().me(token);
    return { id: user.id, authenticated: true };
  } catch {
    throw appError('UNAUTHORIZED', '登录态无效或已过期');
  }
}

function validationDetails(error: z.ZodError): Array<{ path: string; message: string }> {
  return error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }));
}

/**
 * 视图 CRUD + 范围/权限/收藏/分享（TAN-11010）。
 *
 * 懒打开库并自迁移，理由同 kb 路由：全新库直接调 API 不应 500。
 */
export function registerViewRoutes(app: FastifyInstance, options: ViewRouteOptions = {}): void {
  let handle: DbHandle | null = options.handle ?? null;
  let service: ViewsService | null = null;

  const ensure = (): ViewsService => {
    if (!service) {
      if (!handle) {
        handle = openDatabase(options.dbPath);
        migrateDatabase(handle);
      }
      service = new ViewsService(handle);
    }
    return service;
  };

  app.addHook('onClose', async () => {
    if (handle && handle !== options.handle) {
      closeDatabase(handle);
      handle = null;
      service = null;
    }
  });

  // 静态分享路由必须在 /api/views/:id 之前声明，避免 token 被当作 id。
  app.get('/api/views/shared/:token', async (request) => {
    const { token } = request.params as { token: string };
    return { view: ensure().shared(token, actorFromRequest(request, options.auth)) };
  });

  app.get('/api/views', async (request) => {
    const query = request.query as { teamId?: string };
    return {
      views: ensure().list(actorFromRequest(request, options.auth), {
        teamId: typeof query.teamId === 'string' && query.teamId ? query.teamId : null,
      }),
    };
  });

  app.post('/api/views', async (request, reply) => {
    const parsed = ViewInputSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw appError('VALIDATION_ERROR', '请求参数校验失败', validationDetails(parsed.error));
    }
    const created = ensure().create(actorFromRequest(request, options.auth), parsed.data);
    reply.code(201);
    return created;
  });

  app.patch('/api/views/:id', async (request) => {
    const { id } = request.params as { id: string };
    const parsed = ViewUpdateSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw appError('VALIDATION_ERROR', '请求参数校验失败', validationDetails(parsed.error));
    }
    return ensure().update(actorFromRequest(request, options.auth), id, parsed.data);
  });

  app.delete('/api/views/:id', async (request) => {
    const { id } = request.params as { id: string };
    ensure().remove(actorFromRequest(request, options.auth), id);
    return { ok: true };
  });

  app.post('/api/views/:id/duplicate', async (request, reply) => {
    const { id } = request.params as { id: string };
    const copied = ensure().duplicate(actorFromRequest(request, options.auth), id);
    reply.code(201);
    return copied;
  });

  app.put('/api/views/:id/favorite', async (request) => {
    const { id } = request.params as { id: string };
    const parsed = FavoriteSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw appError('VALIDATION_ERROR', '请求参数校验失败', validationDetails(parsed.error));
    }
    return ensure().setFavorite(actorFromRequest(request, options.auth), id, parsed.data.favorite);
  });

  app.post('/api/views/:id/share', async (request) => {
    const { id } = request.params as { id: string };
    const parsed = ShareSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw appError('VALIDATION_ERROR', '请求参数校验失败', validationDetails(parsed.error));
    }
    const view = ensure().share(actorFromRequest(request, options.auth), id, parsed.data.shared);
    return {
      view,
      shareUrl: view.shareToken ? `#/issues?view=${encodeURIComponent(view.shareToken)}` : null,
    };
  });
}
