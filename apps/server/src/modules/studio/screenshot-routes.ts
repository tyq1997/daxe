/**
 * TAN-11267：Studio 临时截图资产 HTTP 接口。
 *
 * - POST   /api/studio/sessions/:sessionId/screenshots/capture
 *          统一入口：auto（有 rect 时先桌面原生）→ 失败自动降级 Playwright。
 * - POST   /api/studio/sessions/:sessionId/screenshots/native
 *          渲染进程经 window.daexDesktop.studioCaptureRect() 抓到的 PNG Base64 上传。
 * - GET    /api/studio/sessions/:sessionId/screenshots/:assetId
 *          读取图片（绑定 sessionId；过期/跨会话/不存在均 404）。
 * - GET    /api/studio/sessions/:sessionId/screenshots       列出未过期资产
 * - DELETE /api/studio/sessions/:sessionId/screenshots/:assetId
 */

import { readFile } from 'node:fs/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { appError } from '../../http/errors.ts';
import {
  normalizeStudioSessionId,
  StudioScreenshotAssetStore,
  defaultStudioScreenshotTtlMs,
  studioScreenshotRoot,
} from './screenshot-assets.ts';
import {
  StudioNativeUploadBodySchema,
  StudioPreviewCaptureBodySchema,
  StudioScreenshotService,
} from './screenshot.ts';

const NATIVE_UPLOAD_BODY_LIMIT = 48 * 1024 * 1024;

export interface StudioScreenshotRouteOptions {
  store?: StudioScreenshotAssetStore;
  service?: StudioScreenshotService;
  /** 生产环境启动后台清理定时器；开发/测试首次保存时也会惰性启动。 */
  startSweeper?: boolean;
  /** buildApp 传入的隔离 env（测试用），默认 process.env。 */
  env?: NodeJS.ProcessEnv;
}

function firstIssue(error: { issues?: ReadonlyArray<{ path?: readonly PropertyKey[]; message?: string }> }): string {
  const issue = error.issues?.[0];
  const path = issue?.path?.length ? `${issue.path.map(String).join('.')}: ` : '';
  return `${path}${issue?.message ?? '输入无效'}`;
}

export function registerStudioScreenshotRoutes(
  app: FastifyInstance,
  options: StudioScreenshotRouteOptions = {},
): StudioScreenshotAssetStore {
  const env = options.env ?? process.env;
  const store =
    options.store ??
    new StudioScreenshotAssetStore(studioScreenshotRoot(env), {
      ttlMs: defaultStudioScreenshotTtlMs(env),
    });
  const service = options.service ?? new StudioScreenshotService(store);
  if (options.startSweeper) store.startSweeper();
  app.addHook('onClose', async () => {
    store.stopSweeper();
  });

  app.post('/api/studio/sessions/:sessionId/screenshots/capture', async (request: FastifyRequest, reply: FastifyReply) => {
    const { sessionId } = request.params as { sessionId: string };
    const normalizedSession = normalizeStudioSessionId(sessionId);
    const parsed = StudioPreviewCaptureBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) throw appError('VALIDATION_ERROR', firstIssue(parsed.error));
    const result = await service.capturePreview({ ...parsed.data, sessionId: normalizedSession });
    return reply.status(201).send(result);
  });

  app.post(
    '/api/studio/sessions/:sessionId/screenshots/native',
    { bodyLimit: NATIVE_UPLOAD_BODY_LIMIT },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { sessionId } = request.params as { sessionId: string };
      const normalizedSession = normalizeStudioSessionId(sessionId);
      const parsed = StudioNativeUploadBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) throw appError('VALIDATION_ERROR', firstIssue(parsed.error));
      const result = await service.uploadNative({ ...parsed.data, sessionId: normalizedSession });
      return reply.status(201).send(result);
    },
  );

  app.get('/api/studio/sessions/:sessionId/screenshots', async (request: FastifyRequest) => {
    const { sessionId } = request.params as { sessionId: string };
    const normalizedSession = normalizeStudioSessionId(sessionId);
    return { items: await store.list(normalizedSession) };
  });

  app.get('/api/studio/sessions/:sessionId/screenshots/:assetId', async (request: FastifyRequest, reply: FastifyReply) => {
    const { sessionId, assetId } = request.params as { sessionId: string; assetId: string };
    const entry = await store.lookup(sessionId, assetId);
    if (!entry) throw appError('NOT_FOUND', '截图资产不存在或已过期');
    let png: Buffer;
    try {
      png = await readFile(entry.file);
    } catch {
      throw appError('NOT_FOUND', '截图资产不存在或已过期');
    }
    reply.header('content-type', 'image/png');
    reply.header('content-length', String(png.length));
    // 临时资产不进入共享缓存；响应仍带会话绑定，后续由接口鉴权保护。
    reply.header('cache-control', 'private, no-store, max-age=0');
    reply.header('x-studio-channel', entry.meta.channel);
    reply.header('x-studio-expires-at', entry.meta.expiresAt);
    return reply.status(200).send(png);
  });

  app.delete('/api/studio/sessions/:sessionId/screenshots/:assetId', async (request: FastifyRequest, reply: FastifyReply) => {
    const { sessionId, assetId } = request.params as { sessionId: string; assetId: string };
    const removed = await store.remove(sessionId, assetId);
    if (!removed) throw appError('NOT_FOUND', '截图资产不存在或已过期');
    return reply.status(204).send();
  });

  return store;
}
