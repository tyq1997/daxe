import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { ProjectActor } from '../../projects/teams.ts';
import {
  DesignPresetCreateBodySchema,
  DesignPresetUploadQuerySchema,
  RegistryCreateBodySchema,
  StudioTemplateError,
  StudioTemplateIdParamSchema,
  TemplateFromGitBodySchema,
  TemplateFromProjectBodySchema,
  TemplateListQuerySchema,
  TemplatePatchBodySchema,
  TemplateUploadBodySchema,
  TemplateUploadQuerySchema,
  TemplateVersionBodySchema,
} from './schemas.ts';
import { TemplateArchiveError } from './security.ts';
import type { StudioTemplateMarketService } from './service.ts';

export interface StudioTemplateRoutesDeps {
  service: () => StudioTemplateMarketService;
  authorize?: (request: { headers: Record<string, unknown> }) => ProjectActor | null;
  /** 仅本地开发 / 测试（DAEX_ALLOW_NO_AUTH=1 或未配置 AUTH_TOKEN）时为 true。 */
  allowAnonymous?: boolean;
}

function sendTemplateError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof StudioTemplateError) {
    return reply.status(error.statusCode).send({
      error: {
        code: error.code,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
      },
    });
  }
  if (error instanceof TemplateArchiveError) {
    const status = error.code === 'ARCHIVE_TOO_LARGE' ? 413 : error.code === 'PATH_UNSAFE' || error.code === 'SYMLINK_FORBIDDEN' ? 400 : 400;
    return reply.status(status).send({
      error: { code: error.code, message: error.message },
    });
  }
  if (error instanceof z.ZodError) {
    return reply.status(400).send({
      error: {
        code: 'VALIDATION_ERROR',
        message: error.issues
          .map((issue) => `${issue.path.join('.') || 'request'}: ${issue.message}`)
          .join('; '),
        details: error.issues,
      },
    });
  }
  throw error;
}

interface ParsedMultipartUpload {
  fields: Record<string, string>;
  file?: { fileName: string; data: Buffer };
}

/** 极简 multipart/form-data 解析（仅单文件 + 简单文本字段，满足浏览器 FormData 上传 ZIP 模板）。 */
function parseMultipartUpload(raw: Buffer, contentType: string): ParsedMultipartUpload {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const boundary = `--${(boundaryMatch?.[1] ?? boundaryMatch?.[2] ?? '').trim()}`;
  if (!boundaryMatch || boundary === '--') {
    throw new StudioTemplateError('VALIDATION_ERROR', 'multipart/form-data 缺少 boundary');
  }
  const boundaryBuf = Buffer.from(boundary, 'latin1');
  const headerSeparator = Buffer.from('\r\n\r\n', 'latin1');
  const fields: Record<string, string> = {};
  let file: { fileName: string; data: Buffer } | undefined;
  let cursor = raw.indexOf(boundaryBuf);
  let guard = 0;
  while (cursor >= 0 && guard < 64) {
    guard += 1;
    let start = cursor + boundaryBuf.length;
    if (raw.subarray(start, start + 2).toString('latin1') === '--') break;
    if (raw.subarray(start, start + 2).toString('latin1') === '\r\n') start += 2;
    const headerEnd = raw.indexOf(headerSeparator, start);
    if (headerEnd < 0) break;
    const headers = raw.subarray(start, headerEnd).toString('utf8');
    const next = raw.indexOf(boundaryBuf, headerEnd + headerSeparator.length);
    let dataEnd = next < 0 ? raw.length : next;
    if (next >= 0 && raw.subarray(dataEnd - 2, dataEnd).toString('latin1') === '\r\n') {
      dataEnd -= 2;
    }
    const data = raw.subarray(headerEnd + headerSeparator.length, dataEnd);
    const disposition = /content-disposition:[^\r\n]*/i.exec(headers)?.[0] ?? '';
    const nameMatch = /\bname="([^"]*)"/i.exec(disposition);
    const fileNameMatch = /\bfilename="([^"]*)"/i.exec(disposition);
    if (nameMatch?.[1]) {
      if (fileNameMatch?.[1] !== undefined && fileNameMatch[1].length > 0) {
        if (!file) file = { fileName: fileNameMatch[1], data: Buffer.from(data) };
      } else {
        fields[nameMatch[1]] = data.toString('utf8');
      }
    }
    cursor = next;
  }
  return { fields, ...(file ? { file } : {}) };
}

/** 注册用户模板市场、模板版本、registry.json 市场源与自定义 DESIGN.md 路由（TAN-11271）。 */
export function registerStudioTemplateRoutes(
  app: FastifyInstance,
  deps: StudioTemplateRoutesDeps,
): void {
  const localActor: ProjectActor = {
    actorId: 'local-user',
    teamId: null,
    teamIds: [],
    admin: true,
  };
  const actorFor = (request: { headers: Record<string, unknown> }): ProjectActor | null => {
    const actor = deps.authorize?.(request) ?? null;
    if (actor) return actor;
    return deps.allowAnonymous ? localActor : null;
  };

  // ZIP 原始字节上传（application/zip / application/x-zip-compressed）。
  const zipContentTypes = ['application/zip', 'application/x-zip-compressed'];
  for (const contentType of zipContentTypes) {
    if (!app.hasContentTypeParser(contentType)) {
      app.addContentTypeParser(contentType, { parseAs: 'buffer' }, (_request, body, done) => {
        done(null, body);
      });
    }
  }
  if (!app.hasContentTypeParser('text/markdown')) {
    app.addContentTypeParser('text/markdown', { parseAs: 'string' }, (_request, body, done) => {
      done(null, body);
    });
  }
  if (!app.hasContentTypeParser('multipart/form-data')) {
    app.addContentTypeParser('multipart/form-data', { parseAs: 'buffer' }, (_request, body, done) => {
      done(null, body);
    });
  }

  app.get('/api/studio/templates', async (request, reply) => {
    try {
      const query = TemplateListQuerySchema.parse(request.query ?? {});
      return reply.send(await deps.service().listTemplates(query, actorFor(request)));
    } catch (error) {
      return sendTemplateError(reply, error);
    }
  });

  app.get<{ Params: { id: string } }>('/api/studio/templates/:id', async (request, reply) => {
    try {
      const id = StudioTemplateIdParamSchema.parse(request.params.id);
      return reply.send(await deps.service().getTemplateDetail(id, actorFor(request)));
    } catch (error) {
      return sendTemplateError(reply, error);
    }
  });

  app.post(
    '/api/studio/templates/upload',
    { bodyLimit: 20 * 1024 * 1024 },
    async (request, reply) => {
      try {
        const rawContentType = String(request.headers['content-type'] ?? '');
        const contentType = rawContentType.toLowerCase();
        const actor = actorFor(request);
        if (contentType.includes('multipart/form-data')) {
          const raw = request.body;
          if (!Buffer.isBuffer(raw)) {
            throw new StudioTemplateError('VALIDATION_ERROR', 'multipart 上传请求体未正确解析为二进制');
          }
          const multipart = parseMultipartUpload(raw, rawContentType);
          if (!multipart.file) {
            throw new StudioTemplateError('VALIDATION_ERROR', 'multipart 上传缺少 ZIP 文件字段');
          }
          const meta = TemplateUploadQuerySchema.parse({
            ...multipart.fields,
            fileName: multipart.file.fileName,
          });
          const result = await deps.service().uploadZip(meta, actor, multipart.file.data);
          return reply.status(201).send(result);
        }
        if (contentType.includes('application/zip') || contentType.includes('application/x-zip-compressed')) {
          const query = TemplateUploadQuerySchema.parse(request.query ?? {});
          const raw = request.body;
          if (!Buffer.isBuffer(raw)) {
            throw new StudioTemplateError('VALIDATION_ERROR', 'ZIP 上传请求体未正确解析为二进制');
          }
          const result = await deps.service().uploadZip(query, actor, raw);
          return reply.status(201).send(result);
        }
        const body = TemplateUploadBodySchema.parse(request.body ?? {});
        const result = await deps.service().uploadZip(body, actor);
        return reply.status(201).send(result);
      } catch (error) {
        return sendTemplateError(reply, error);
      }
    },
  );

  app.post('/api/studio/templates/from-project', async (request, reply) => {
    try {
      const body = TemplateFromProjectBodySchema.parse(request.body ?? {});
      const result = await deps.service().fromProject(body, actorFor(request));
      return reply.status(201).send(result);
    } catch (error) {
      return sendTemplateError(reply, error);
    }
  });

  app.post('/api/studio/templates/from-git', async (request, reply) => {
    try {
      const body = TemplateFromGitBodySchema.parse(request.body ?? {});
      const result = await deps.service().fromGit(body, actorFor(request));
      return reply.status(201).send(result);
    } catch (error) {
      return sendTemplateError(reply, error);
    }
  });

  app.patch<{ Params: { id: string } }>('/api/studio/templates/:id', async (request, reply) => {
    try {
      const id = StudioTemplateIdParamSchema.parse(request.params.id);
      const body = TemplatePatchBodySchema.parse(request.body ?? {});
      return reply.send(await deps.service().updateTemplate(id, body, actorFor(request)));
    } catch (error) {
      return sendTemplateError(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>(
    '/api/studio/templates/:id/versions',
    { bodyLimit: 20 * 1024 * 1024 },
    async (request, reply) => {
      try {
        const id = StudioTemplateIdParamSchema.parse(request.params.id);
        const body = TemplateVersionBodySchema.parse(request.body ?? {});
        return reply.status(201).send(await deps.service().addVersion(id, body, actorFor(request)));
      } catch (error) {
        return sendTemplateError(reply, error);
      }
    },
  );

  app.delete<{ Params: { id: string } }>('/api/studio/templates/:id', async (request, reply) => {
    try {
      const id = StudioTemplateIdParamSchema.parse(request.params.id);
      return reply.send(await deps.service().deleteTemplate(id, actorFor(request)));
    } catch (error) {
      return sendTemplateError(reply, error);
    }
  });

  app.get('/api/studio/registries', async (request, reply) => {
    try {
      return reply.send(await deps.service().listRegistries(actorFor(request)));
    } catch (error) {
      return sendTemplateError(reply, error);
    }
  });

  app.post('/api/studio/registries', async (request, reply) => {
    try {
      const body = RegistryCreateBodySchema.parse(request.body ?? {});
      const created = await deps.service().createRegistry(body, actorFor(request));
      return reply.status(201).send(created);
    } catch (error) {
      return sendTemplateError(reply, error);
    }
  });

  app.delete<{ Params: { id: string } }>('/api/studio/registries/:id', async (request, reply) => {
    try {
      return reply.send(await deps.service().deleteRegistry(request.params.id, actorFor(request)));
    } catch (error) {
      return sendTemplateError(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>('/api/studio/registries/:id/sync', async (request, reply) => {
    try {
      return reply.send(await deps.service().syncRegistry(request.params.id, actorFor(request)));
    } catch (error) {
      return sendTemplateError(reply, error);
    }
  });

  app.post('/api/studio/design-presets', { bodyLimit: 512 * 1024 }, async (request, reply) => {
    try {
      const contentType = String(request.headers['content-type'] ?? '').toLowerCase();
      const actor = actorFor(request);
      if (contentType.includes('text/markdown') || contentType.includes('text/plain')) {
        const query = DesignPresetUploadQuerySchema.parse(request.query ?? {});
        const markdown = typeof request.body === 'string' ? request.body.trim() : '';
        if (!markdown) {
          throw new StudioTemplateError('VALIDATION_ERROR', 'DESIGN.md 内容不能为空');
        }
        const headingMatch = /^#\s+(.+)$/m.exec(markdown);
        const fileNameBase = query.fileName
          ? query.fileName.replace(/\.md$/i, '')
          : headingMatch?.[1]?.trim() ?? '自定义视觉风格';
        const tags = query.tags
          ? query.tags
              .split(',')
              .map((item) => item.trim())
              .filter(Boolean)
          : undefined;
        const body = DesignPresetCreateBodySchema.parse({
          name: query.name ?? fileNameBase ?? '自定义视觉风格',
          ...(query.description !== undefined ? { description: query.description } : {}),
          ...(query.category ? { category: query.category } : {}),
          ...(query.themeMode ? { themeMode: query.themeMode } : {}),
          ...(query.visibility ? { visibility: query.visibility } : {}),
          ...(query.teamId ? { teamId: query.teamId } : {}),
          ...(tags ? { tags } : {}),
          designMarkdown: markdown,
        });
        return reply.status(201).send(await deps.service().createDesignPreset(body, actor));
      }
      const body = DesignPresetCreateBodySchema.parse(request.body ?? {});
      return reply.status(201).send(await deps.service().createDesignPreset(body, actor));
    } catch (error) {
      return sendTemplateError(reply, error);
    }
  });

  app.delete<{ Params: { id: string } }>(
    '/api/studio/design-presets/:id',
    async (request, reply) => {
      try {
        return reply.send(await deps.service().deleteDesignPreset(request.params.id, actorFor(request)));
      } catch (error) {
        return sendTemplateError(reply, error);
      }
    },
  );
}
