import { createReadStream } from 'node:fs';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  ElementSelectionPayloadSchema,
  ReloadLevelSchema,
  StudioAnnotationSeveritySchema,
  StudioAnnotationStatusSchema,
  StudioDiagnosticSeveritySchema,
  StudioDiagnosticSourceSchema,
  StudioFileChangeSchema,
  StudioIdSchema,
  StudioIdentifierSchema,
  StudioProjectTypeSchema,
  StudioSlugSchema,
  type StudioDiagnosticSource,
} from '@daex/studio-core';
import { appError } from '../../http/errors.ts';
import {
  StudioDeployConfigSchema,
  StudioDeployRepoService,
  StudioDeployRunBodySchema,
  StudioRepoConfigPatchSchema,
  StudioRepoPushBodySchema,
} from './deploy-repo.ts';
import {
  StudioDataAccessConfigSchema,
  getStudioDataAccessState,
  saveStudioDataAccessState,
} from './data-access.ts';
import {
  StudioDatabaseAccessPasswordSchema,
  StudioDatabaseBackupCreateSchema,
  StudioDatabaseBackupListQuerySchema,
  StudioDatabaseConfigPatchSchema,
  StudioDatabaseConfirmPrepareSchema,
  StudioDatabaseProductionPatchSchema,
  StudioDatabaseRowDeleteSchema,
  StudioDatabaseRowInsertSchema,
  StudioDatabaseRowsQuerySchema,
  StudioDatabaseRowUpdateSchema,
  StudioDatabaseSqlQuerySchema,
  StudioDatabaseTargetQuerySchema,
  StudioDatabaseUnlockSchema,
  StudioTestDbInitSchema,
  assertStudioDatabaseUnlocked,
  consumeStudioDatabaseConfirm,
  createStudioDatabaseBackup,
  deleteStudioDatabaseBackup,
  deleteStudioDatabaseRow,
  executeStudioDatabaseQuery,
  getStudioDatabaseBackupFile,
  getStudioDatabaseState,
  initStudioTestDatabase,
  insertStudioDatabaseRow,
  listStudioDatabaseBackups,
  listStudioDatabaseRows,
  listStudioDatabaseTables,
  lockStudioDatabase,
  prepareStudioDatabaseConfirm,
  saveStudioDatabaseConfig,
  setStudioDatabaseAccessPassword,
  testStudioDatabaseConnection,
  unlockStudioDatabase,
  updateStudioDatabaseRow,
} from './database.ts';
import {
  StudioCreateRouteBodySchema,
  createStudioBlankRoute,
  deleteStudioCustomRoute,
  listStudioCustomRoutes,
} from './custom-routes.ts';
import type { StudioRuntimeManager } from './runtime-manager.ts';
import {
  listWorkspaceTree,
  readWorkspaceFile,
  writeWorkspaceFile,
  WorkspaceFileError,
} from './workspace-files.ts';

const RegisterProjectBodySchema = z
  .object({
    workspacePath: z.string().trim().min(1, 'workspacePath 不能为空').max(1024),
    name: z.string().trim().min(1).max(120).optional(),
    slug: StudioSlugSchema.optional(),
    projectId: StudioIdSchema.nullable().optional(),
    teamId: StudioIdSchema.nullable().optional(),
    projectType: StudioProjectTypeSchema.optional(),
    adapterId: StudioIdentifierSchema.optional(),
    upsert: z.boolean().optional(),
  })
  .strict();

const ListProjectsQuerySchema = z
  .object({
    projectId: StudioIdSchema.optional(),
    teamId: StudioIdSchema.optional(),
    projectType: StudioProjectTypeSchema.optional(),
    q: z.string().trim().max(200).optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
  })
  .strict();

const ListFilesQuerySchema = z
  .object({
    path: z.string().max(512).optional(),
    depth: z.coerce.number().int().min(1).max(12).optional(),
    maxEntries: z.coerce.number().int().min(1).max(5000).optional(),
    includeDotfiles: z
      .enum(['true', 'false', '1', '0'])
      .transform((v) => v === 'true' || v === '1')
      .optional(),
  })
  .strict();

const ReadFileQuerySchema = z
  .object({
    path: z.string().min(1, 'path 不能为空').max(512),
    maxBytes: z.coerce.number().int().min(1024).max(2 * 1024 * 1024).optional(),
  })
  .strict();

const WriteFileBodySchema = z
  .object({
    path: z.string().trim().min(1, 'path 不能为空').max(512),
    content: z.string(),
  })
  .strict();

const ClassifyChangesBodySchema = z
  .object({
    serviceId: StudioIdentifierSchema.optional(),
    changes: z.array(StudioFileChangeSchema).min(1, '至少提供一条变更记录').max(500),
  })
  .strict();

const BuildProjectBodySchema = z
  .object({
    serviceId: StudioIdentifierSchema.optional(),
  })
  .strict();

const StartSessionBodySchema = z
  .object({
    serviceId: StudioIdentifierSchema.optional(),
    worktreeId: StudioIdSchema.nullable().optional(),
    targetDeviceId: StudioIdSchema.optional(),
    preferredPort: z.number().int().min(1).max(65535).optional(),
    idleTimeoutMs: z.number().int().min(100).max(86_400_000).optional(),
    forceRestart: z.boolean().optional(),
  })
  .strict();

const StartSessionAliasBodySchema = StartSessionBodySchema.extend({
  studioProjectId: StudioIdSchema,
}).strict();

const ListSessionsQuerySchema = z
  .object({
    studioProjectId: StudioIdSchema.optional(),
    activeOnly: z
      .enum(['true', 'false', '1', '0'])
      .transform((v) => v === 'true' || v === '1')
      .optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
  })
  .strict();

const ReloadSessionBodySchema = z
  .object({
    level: ReloadLevelSchema.optional(),
    changes: z.array(StudioFileChangeSchema).max(500).optional(),
  })
  .strict();

const DiagnosticsQuerySchema = z
  .object({
    severity: StudioDiagnosticSeveritySchema.optional(),
    source: StudioDiagnosticSourceSchema.optional(),
  })
  .strict();

const ClearDiagnosticsQuerySchema = z
  .object({
    sources: z.string().trim().max(500).optional(),
  })
  .strict();

const LogsQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(1000).optional(),
  })
  .strict();

const SseQuerySchema = z
  .object({
    lastEventId: z.coerce.number().int().min(0).optional(),
  })
  .strict();

// TAN-11270：AI 修改轮次 / 回滚 / 构建 / 产物预览
const BeginTurnBodySchema = z
  .object({
    sessionId: StudioIdSchema.optional(),
    route: z.string().trim().max(512).optional(),
    prompt: z.string().max(4000).optional(),
  })
  .strict();

const FinishTurnBodySchema = z
  .object({
    turnId: StudioIdSchema.optional(),
  })
  .strict();

const TurnQuerySchema = z
  .object({
    turnId: StudioIdSchema.optional(),
  })
  .strict();

const DiffQuerySchema = z
  .object({
    path: z.string().trim().min(1).max(1024),
    turnId: StudioIdSchema.optional(),
  })
  .strict();

const RollbackBodySchema = z
  .object({
    turnId: StudioIdSchema.optional(),
  })
  .strict();

const EmptyBodySchema = z.object({}).strict();

const ListAnnotationsQuerySchema = z
  .object({
    status: StudioAnnotationStatusSchema.optional(),
    route: z.string().trim().max(512).optional(),
    sessionId: StudioIdSchema.optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
  })
  .strict();

const CreateAnnotationBodySchema = z
  .object({
    sessionId: StudioIdSchema.optional(),
    route: z.string().trim().min(1).max(512).optional(),
    severity: StudioAnnotationSeveritySchema.optional(),
    comment: z.string().trim().min(1, '批注内容不能为空').max(4000),
    element: ElementSelectionPayloadSchema,
    screenshotAssetId: StudioIdSchema.optional(),
    authorType: z.enum(['user', 'agent']).optional(),
    authorId: StudioIdSchema.optional(),
  })
  .strict();

const UpdateAnnotationBodySchema = z
  .object({
    status: StudioAnnotationStatusSchema.optional(),
    severity: StudioAnnotationSeveritySchema.optional(),
    comment: z.string().trim().min(1, '批注内容不能为空').max(4000).optional(),
    resolutionNote: z.string().max(4000).nullable().optional(),
    screenshotAssetId: StudioIdSchema.nullable().optional(),
    resolvedBy: StudioIdSchema.nullable().optional(),
  })
  .strict();

export interface StudioRoutesDeps {
  runtime: () => StudioRuntimeManager;
  deployRepo?: () => StudioDeployRepoService;
}

function handleRouteError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof WorkspaceFileError) {
    return reply.status(error.statusCode).send({
      error: { code: error.code, message: error.message },
    });
  }
  if (error instanceof z.ZodError) {
    return reply.status(400).send({
      error: {
        code: 'VALIDATION_ERROR',
        message: error.issues
          .map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`)
          .join('; '),
      },
    });
  }
  throw error;
}

function parseLastEventId(request: FastifyRequest, queryVal?: number): number {
  const headerRaw = request.headers['last-event-id'];
  if (typeof headerRaw === 'string') {
    const parsed = Number.parseInt(headerRaw, 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return queryVal && queryVal > 0 ? queryVal : 0;
}

export function registerStudioRoutes(app: FastifyInstance, deps: StudioRoutesDeps): void {
  const ownDeployRepo = deps.deployRepo ? null : new StudioDeployRepoService();
  const getDeployRepo = (): StudioDeployRepoService => deps.deployRepo?.() ?? ownDeployRepo!;
  if (ownDeployRepo) {
    app.addHook('onClose', async () => {
      await ownDeployRepo.disposeAll();
    });
  }
  // 1. 适配器列表
  app.get('/api/studio/adapters', async () => {
    const items = deps.runtime().registry.list().map((adapter) => ({
      id: adapter.id,
      name: adapter.name,
      ...(adapter.description ? { description: adapter.description } : {}),
      projectTypes: [...adapter.projectTypes],
      previewKind: adapter.previewKind,
    }));
    return { items };
  });

  // 2. 项目列表 / 注册 / 详情 / 删除
  app.get('/api/studio/projects', async (request, reply) => {
    try {
      const query = ListProjectsQuerySchema.parse(request.query ?? {});
      const items = deps.runtime().listProjects(query);
      return reply.send({ items });
    } catch (error) {
      return handleRouteError(reply, error);
    }
  });

  app.post('/api/studio/projects', async (request, reply) => {
    try {
      const body = RegisterProjectBodySchema.parse(request.body ?? {});
      const project = await deps.runtime().registerProject(body);
      return reply.status(201).send(project);
    } catch (error) {
      return handleRouteError(reply, error);
    }
  });

  app.get<{ Params: { id: string } }>('/api/studio/projects/:id', async (request, reply) => {
    try {
      const id = StudioIdSchema.parse(request.params.id);
      return reply.send(deps.runtime().getProjectDetail(id));
    } catch (error) {
      return handleRouteError(reply, error);
    }
  });

  app.delete<{ Params: { id: string } }>('/api/studio/projects/:id', async (request, reply) => {
    try {
      const id = StudioIdSchema.parse(request.params.id);
      await deps.runtime().deleteProject(id);
      return reply.status(204).send();
    } catch (error) {
      return handleRouteError(reply, error);
    }
  });

  // 3. 项目根目录安全边界内的只读文件树与文件内容查询
  app.get<{ Params: { id: string } }>('/api/studio/projects/:id/files', async (request, reply) => {
    try {
      const id = StudioIdSchema.parse(request.params.id);
      const query = ListFilesQuerySchema.parse(request.query ?? {});
      const { project } = deps.runtime().getProjectDetail(id);
      const tree = listWorkspaceTree(project.workspacePath, query);
      return reply.send(tree);
    } catch (error) {
      return handleRouteError(reply, error);
    }
  });

  app.get<{ Params: { id: string } }>(
    '/api/studio/projects/:id/files/content',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const query = ReadFileQuerySchema.parse(request.query ?? {});
        const { project } = deps.runtime().getProjectDetail(id);
        const file = readWorkspaceFile(project.workspacePath, query.path, {
          maxBytes: query.maxBytes,
        });
        return reply.send(file);
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.put<{ Params: { id: string } }>(
    '/api/studio/projects/:id/files/content',
    { bodyLimit: 4 * 1024 * 1024 },
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const body = WriteFileBodySchema.parse(request.body ?? {});
        const { project } = deps.runtime().getProjectDetail(id);
        const file = writeWorkspaceFile(project.workspacePath, body.path, body.content);
        return reply.send(file);
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/studio/projects/:id/classify-changes',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const body = ClassifyChangesBodySchema.parse(request.body ?? {});
        const result = await deps.runtime().classifyChanges(id, body.changes, body.serviceId);
        return reply.send(result);
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/studio/projects/:id/build',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const body = BuildProjectBodySchema.parse(request.body ?? {});
        const result = await deps.runtime().buildProject(id, body);
        return reply.send(result);
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  // 4. 运行会话启停 / 重启 / 重载 / 休眠 / 心跳
  app.get('/api/studio/sessions', async (request, reply) => {
    try {
      const query = ListSessionsQuerySchema.parse(request.query ?? {});
      const items = deps.runtime().listSessions(query);
      return reply.send({ items });
    } catch (error) {
      return handleRouteError(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>(
    '/api/studio/projects/:id/sessions/start',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const body = StartSessionBodySchema.parse(request.body ?? {});
        const started = await deps.runtime().startSession(id, body);
        return reply.status(201).send(started);
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.post('/api/studio/sessions/start', async (request, reply) => {
    try {
      const { studioProjectId, ...rest } = StartSessionAliasBodySchema.parse(request.body ?? {});
      const started = await deps.runtime().startSession(studioProjectId, rest);
      return reply.status(201).send(started);
    } catch (error) {
      return handleRouteError(reply, error);
    }
  });

  app.get<{ Params: { sessionId: string } }>(
    '/api/studio/sessions/:sessionId',
    async (request, reply) => {
      try {
        const sessionId = StudioIdSchema.parse(request.params.sessionId);
        return reply.send(deps.runtime().getSessionDetails(sessionId));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    '/api/studio/sessions/:sessionId/stop',
    async (request, reply) => {
      try {
        const sessionId = StudioIdSchema.parse(request.params.sessionId);
        const session = await deps.runtime().stopSession(sessionId);
        return reply.send({ session });
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    '/api/studio/sessions/:sessionId/sleep',
    async (request, reply) => {
      try {
        const sessionId = StudioIdSchema.parse(request.params.sessionId);
        const session = await deps.runtime().sleepSession(sessionId, 'manual');
        return reply.send({ session });
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    '/api/studio/sessions/:sessionId/restart',
    async (request, reply) => {
      try {
        const sessionId = StudioIdSchema.parse(request.params.sessionId);
        const restarted = await deps.runtime().restartSession(sessionId);
        return reply.send(restarted);
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    '/api/studio/sessions/:sessionId/reload',
    async (request, reply) => {
      try {
        const sessionId = StudioIdSchema.parse(request.params.sessionId);
        const body = ReloadSessionBodySchema.parse(request.body ?? {});
        const result = await deps.runtime().reloadSession(sessionId, body);
        return reply.send(result);
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  // 7. TAN-11270：AI 修改轮次基线快照 / 改动列表 / Unified Diff / 安全一键撤销
  /** 由会话 ID 解析 studioProjectId（会话不存在时抛 404）。 */
  const projectIdForSession = (sessionId: string): string => {
    const row = deps.runtime().store.getSession(sessionId);
    if (!row) throw appError('NOT_FOUND', `Studio 会话不存在：${sessionId}`);
    return row.studioProjectId;
  };

  app.post<{ Params: { sessionId: string } }>(
    '/api/studio/sessions/:sessionId/turns/begin',
    async (request, reply) => {
      try {
        const sessionId = StudioIdSchema.parse(request.params.sessionId);
        const body = BeginTurnBodySchema.parse(request.body ?? {});
        const projectId = projectIdForSession(sessionId);
        const turn = await deps.runtime().beginAiTurn(projectId, {
          sessionId,
          ...(body.route ? { route: body.route } : {}),
          ...(body.prompt ? { prompt: body.prompt } : {}),
        });
        return reply.status(201).send(turn);
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    '/api/studio/sessions/:sessionId/turns/finish',
    async (request, reply) => {
      try {
        const sessionId = StudioIdSchema.parse(request.params.sessionId);
        const body = FinishTurnBodySchema.parse(request.body ?? {});
        const projectId = projectIdForSession(sessionId);
        const turn = await deps.runtime().finishAiTurn(projectId, body.turnId);
        return reply.send(turn);
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.get<{ Params: { sessionId: string } }>(
    '/api/studio/sessions/:sessionId/changes',
    async (request, reply) => {
      try {
        const sessionId = StudioIdSchema.parse(request.params.sessionId);
        const query = TurnQuerySchema.parse(request.query ?? {});
        const projectId = projectIdForSession(sessionId);
        return reply.send(deps.runtime().getAiTurnChanges(projectId, query.turnId));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.get<{ Params: { sessionId: string } }>(
    '/api/studio/sessions/:sessionId/diff',
    async (request, reply) => {
      try {
        const sessionId = StudioIdSchema.parse(request.params.sessionId);
        const query = DiffQuerySchema.parse(request.query ?? {});
        const projectId = projectIdForSession(sessionId);
        const diff = await deps.runtime().getAiTurnDiff(projectId, query.path, query.turnId);
        return reply.send(diff);
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    '/api/studio/sessions/:sessionId/rollback',
    async (request, reply) => {
      try {
        const sessionId = StudioIdSchema.parse(request.params.sessionId);
        const body = RollbackBodySchema.parse(request.body ?? {});
        const projectId = projectIdForSession(sessionId);
        const result = await deps.runtime().rollbackAiTurn(projectId, body.turnId);
        return reply.send(result);
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  // 项目级别名：预览会话尚未启动时也能开始记录基线 / 查看最近一轮 Diff（Baseline 仍会记为该轮基线）。
  app.post<{ Params: { id: string } }>(
    '/api/studio/projects/:id/turns/begin',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const body = BeginTurnBodySchema.parse(request.body ?? {});
        const turn = await deps.runtime().beginAiTurn(id, {
          ...(body.sessionId ? { sessionId: body.sessionId } : {}),
          ...(body.route ? { route: body.route } : {}),
          ...(body.prompt ? { prompt: body.prompt } : {}),
        });
        return reply.status(201).send(turn);
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/studio/projects/:id/turns/finish',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const body = FinishTurnBodySchema.parse(request.body ?? {});
        return reply.send(await deps.runtime().finishAiTurn(id, body.turnId));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.get<{ Params: { id: string } }>('/api/studio/projects/:id/changes', async (request, reply) => {
    try {
      const id = StudioIdSchema.parse(request.params.id);
      const query = TurnQuerySchema.parse(request.query ?? {});
      return reply.send(deps.runtime().getAiTurnChanges(id, query.turnId));
    } catch (error) {
      return handleRouteError(reply, error);
    }
  });

  app.get<{ Params: { id: string } }>('/api/studio/projects/:id/diff', async (request, reply) => {
    try {
      const id = StudioIdSchema.parse(request.params.id);
      const query = DiffQuerySchema.parse(request.query ?? {});
      return reply.send(await deps.runtime().getAiTurnDiff(id, query.path, query.turnId));
    } catch (error) {
      return handleRouteError(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>(
    '/api/studio/projects/:id/rollback',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const body = RollbackBodySchema.parse(request.body ?? {});
        return reply.send(await deps.runtime().rollbackAiTurn(id, body.turnId));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  // 8. TAN-11270：构建（vite build）与产物预览（vite preview / 打开产物目录）
  app.post<{ Params: { sessionId: string } }>(
    '/api/studio/sessions/:sessionId/build',
    async (request, reply) => {
      try {
        const sessionId = StudioIdSchema.parse(request.params.sessionId);
        EmptyBodySchema.parse(request.body ?? {});
        return reply.send(await deps.runtime().buildSession(sessionId));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.get<{ Params: { sessionId: string } }>(
    '/api/studio/sessions/:sessionId/build',
    async (request, reply) => {
      try {
        const sessionId = StudioIdSchema.parse(request.params.sessionId);
        return reply.send({ build: deps.runtime().getBuildState(sessionId) });
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    '/api/studio/sessions/:sessionId/build/preview',
    async (request, reply) => {
      try {
        const sessionId = StudioIdSchema.parse(request.params.sessionId);
        EmptyBodySchema.parse(request.body ?? {});
        return reply.status(201).send(await deps.runtime().startArtifactPreview(sessionId));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.delete<{ Params: { sessionId: string } }>(
    '/api/studio/sessions/:sessionId/build/preview',
    async (request, reply) => {
      try {
        const sessionId = StudioIdSchema.parse(request.params.sessionId);
        await deps.runtime().stopArtifactPreview(sessionId);
        return reply.status(204).send();
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.get<{ Params: { sessionId: string } }>(
    '/api/studio/sessions/:sessionId/build/preview',
    async (request, reply) => {
      try {
        const sessionId = StudioIdSchema.parse(request.params.sessionId);
        return reply.send({ preview: deps.runtime().getArtifactPreview(sessionId) });
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    '/api/studio/sessions/:sessionId/build/reveal',
    async (request, reply) => {
      try {
        const sessionId = StudioIdSchema.parse(request.params.sessionId);
        EmptyBodySchema.parse(request.body ?? {});
        return reply.send(deps.runtime().revealArtifacts(sessionId));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    '/api/studio/sessions/:sessionId/heartbeat',
    async (request, reply) => {
      try {
        const sessionId = StudioIdSchema.parse(request.params.sessionId);
        // 校验会话存在
        deps.runtime().getSessionDetails(sessionId);
        deps.runtime().touchSession(sessionId);
        return reply.send({ ok: true, sessionId });
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  // 5. 诊断错误、运行日志与 Bridge 事件接入
  app.get<{ Params: { sessionId: string } }>(
    '/api/studio/sessions/:sessionId/diagnostics',
    async (request, reply) => {
      try {
        const sessionId = StudioIdSchema.parse(request.params.sessionId);
        const query = DiagnosticsQuerySchema.parse(request.query ?? {});
        return reply.send(deps.runtime().getDiagnostics(sessionId, query));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.delete<{ Params: { sessionId: string } }>(
    '/api/studio/sessions/:sessionId/diagnostics',
    async (request, reply) => {
      try {
        const sessionId = StudioIdSchema.parse(request.params.sessionId);
        const query = ClearDiagnosticsQuerySchema.parse(request.query ?? {});
        let sources: StudioDiagnosticSource[] | undefined;
        if (query.sources) {
          sources = query.sources
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
            .map((s) => StudioDiagnosticSourceSchema.parse(s));
        }
        deps.runtime().clearDiagnostics(sessionId, sources);
        return reply.status(204).send();
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.get<{ Params: { sessionId: string } }>(
    '/api/studio/sessions/:sessionId/logs',
    async (request, reply) => {
      try {
        const sessionId = StudioIdSchema.parse(request.params.sessionId);
        const query = LogsQuerySchema.parse(request.query ?? {});
        const items = deps.runtime().getLogs(sessionId, query.limit ?? 200);
        return reply.send({ sessionId, items });
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    '/api/studio/sessions/:sessionId/bridge/events',
    async (request, reply) => {
      try {
        const sessionId = StudioIdSchema.parse(request.params.sessionId);
        if (!request.body || typeof request.body !== 'object') {
          throw appError('VALIDATION_ERROR', 'Bridge 事件体必须是 JSON 对象');
        }
        const message = deps.runtime().ingestBridgeMessage(sessionId, request.body);
        return reply.status(202).send({ ok: true, type: message.type });
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  // 6. SSE 实时事件流（单会话 + 全局）
  app.get<{ Params: { sessionId: string } }>(
    '/api/studio/sessions/:sessionId/events',
    (request, reply) => {
      try {
        const sessionId = StudioIdSchema.parse(request.params.sessionId);
        const query = SseQuerySchema.parse(request.query ?? {});
        const lastEventId = parseLastEventId(request, query.lastEventId);
        deps.runtime().attachSessionSse(sessionId, reply, lastEventId);
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.get('/api/studio/events', (request, reply) => {
    try {
      const query = SseQuerySchema.parse(request.query ?? {});
      const lastEventId = parseLastEventId(request, query.lastEventId);
      deps.runtime().attachGlobalSse(reply, lastEventId);
    } catch (error) {
      return handleRouteError(reply, error);
    }
  });

  // 7. 多点批注队列 CRUD（TAN-11268，供预览批注面板与后续 S7 MCP 核销使用）
  app.get<{ Params: { id: string } }>(
    '/api/studio/projects/:id/annotations',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const query = ListAnnotationsQuerySchema.parse(request.query ?? {});
        deps.runtime().getProjectDetail(id);
        const items = deps.runtime().store.listAnnotations({
          studioProjectId: id,
          status: query.status,
          route: query.route,
          sessionId: query.sessionId,
          limit: query.limit,
        });
        return reply.send({ items });
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/studio/projects/:id/annotations',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const body = CreateAnnotationBodySchema.parse(request.body ?? {});
        const { project } = deps.runtime().getProjectDetail(id);
        const created = deps.runtime().store.createAnnotation({
          studioProjectId: project.id,
          projectId: project.projectId,
          teamId: project.teamId,
          sessionId: body.sessionId ?? null,
          route: body.route ?? body.element.route ?? '/',
          severity: body.severity ?? 'issue',
          comment: body.comment,
          element: body.element,
          screenshotAssetId: body.screenshotAssetId ?? body.element.screenshotAssetId ?? null,
          authorType: body.authorType ?? 'user',
          authorId: body.authorId ?? null,
        });
        return reply.status(201).send(created);
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.get<{ Params: { annotationId: string } }>(
    '/api/studio/annotations/:annotationId',
    async (request, reply) => {
      try {
        const annotationId = StudioIdSchema.parse(request.params.annotationId);
        const item = deps.runtime().store.getAnnotation(annotationId);
        if (!item) {
          throw appError('NOT_FOUND', `Studio 批注不存在：${annotationId}`);
        }
        return reply.send(item);
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.patch<{ Params: { annotationId: string } }>(
    '/api/studio/annotations/:annotationId',
    async (request, reply) => {
      try {
        const annotationId = StudioIdSchema.parse(request.params.annotationId);
        const body = UpdateAnnotationBodySchema.parse(request.body ?? {});
        const updated = deps.runtime().store.updateAnnotation(annotationId, body);
        if (!updated) {
          throw appError('NOT_FOUND', `Studio 批注不存在：${annotationId}`);
        }
        return reply.send(updated);
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.delete<{ Params: { annotationId: string } }>(
    '/api/studio/annotations/:annotationId',
    async (request, reply) => {
      try {
        const annotationId = StudioIdSchema.parse(request.params.annotationId);
        const removed = deps.runtime().store.deleteAnnotation(annotationId);
        if (!removed) {
          throw appError('NOT_FOUND', `Studio 批注不存在：${annotationId}`);
        }
        return reply.status(204).send();
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  // 9. 部署与服务器配置（默认本地部署，支持 SSH 与自定义命令）
  app.get<{ Params: { id: string } }>('/api/studio/projects/:id/deploy', async (request, reply) => {
    try {
      const id = StudioIdSchema.parse(request.params.id);
      const { project } = deps.runtime().getProjectDetail(id);
      return reply.send(getDeployRepo().getDeployState(project.id, project.workspacePath));
    } catch (error) {
      return handleRouteError(reply, error);
    }
  });

  app.put<{ Params: { id: string } }>('/api/studio/projects/:id/deploy', async (request, reply) => {
    try {
      const id = StudioIdSchema.parse(request.params.id);
      const body = StudioDeployConfigSchema.parse(request.body ?? {});
      const { project } = deps.runtime().getProjectDetail(id);
      return reply.send(getDeployRepo().updateDeployConfig(project.id, project.workspacePath, body));
    } catch (error) {
      return handleRouteError(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>(
    '/api/studio/projects/:id/deploy/test',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const { project } = deps.runtime().getProjectDetail(id);
        const override =
          request.body && Object.keys(request.body as object).length > 0 ? request.body : undefined;
        return reply.send(await getDeployRepo().testDeployConnection(project.workspacePath, override));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/studio/projects/:id/deploy/run',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const body = StudioDeployRunBodySchema.parse(request.body ?? {});
        const { project } = deps.runtime().getProjectDetail(id);
        return reply.send(await getDeployRepo().runDeploy(project.id, project.workspacePath, body));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/studio/projects/:id/deploy/stop',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const { project } = deps.runtime().getProjectDetail(id);
        await getDeployRepo().stopLocalDeploy(project.id);
        return reply.send(getDeployRepo().getDeployState(project.id, project.workspacePath));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  // 10. 代码仓库状态、配置与一键提交推送
  app.get<{ Params: { id: string } }>('/api/studio/projects/:id/repo', async (request, reply) => {
    try {
      const id = StudioIdSchema.parse(request.params.id);
      const { project } = deps.runtime().getProjectDetail(id);
      return reply.send(await getDeployRepo().getRepoStatus(project.workspacePath));
    } catch (error) {
      return handleRouteError(reply, error);
    }
  });

  app.put<{ Params: { id: string } }>('/api/studio/projects/:id/repo', async (request, reply) => {
    try {
      const id = StudioIdSchema.parse(request.params.id);
      const body = StudioRepoConfigPatchSchema.parse(request.body ?? {});
      const { project } = deps.runtime().getProjectDetail(id);
      return reply.send(await getDeployRepo().updateRepoConfig(project.workspacePath, body));
    } catch (error) {
      return handleRouteError(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>(
    '/api/studio/projects/:id/repo/push',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const body = StudioRepoPushBodySchema.parse(request.body ?? {});
        const { project } = deps.runtime().getProjectDetail(id);
        return reply.send(await getDeployRepo().pushRepo(project.workspacePath, body));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  // 11. 可视化数据库、角色与权限管理配置（.daxe/studio-data-access.json）
  app.get<{ Params: { id: string } }>(
    '/api/studio/projects/:id/data-access',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const { project } = deps.runtime().getProjectDetail(id);
        return reply.send(getStudioDataAccessState(project.workspacePath));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.put<{ Params: { id: string } }>(
    '/api/studio/projects/:id/data-access',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const body = StudioDataAccessConfigSchema.parse(request.body ?? {});
        const { project } = deps.runtime().getProjectDetail(id);
        return reply.send(saveStudioDataAccessState(project.workspacePath, body));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  // 11b. 数据库管理（测试数据库 + 生产数据库连接与 CRUD + 访问密码 + 二次验证）
  const readDbUnlockToken = (request: FastifyRequest): string | undefined => {
    const raw = request.headers['x-studio-db-token'];
    return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
  };
  const readDbConfirmProof = (
    request: FastifyRequest,
  ): { confirmId?: string; confirmCode?: string } => {
    const hdrId = request.headers['x-studio-db-confirm-id'];
    const hdrCode = request.headers['x-studio-db-confirm-code'];
    const q = (request.query ?? {}) as Record<string, unknown>;
    const confirmId =
      typeof hdrId === 'string' && hdrId.trim()
        ? hdrId.trim()
        : typeof q['confirmId'] === 'string' && q['confirmId'].trim()
          ? q['confirmId'].trim()
          : undefined;
    const confirmCode =
      typeof hdrCode === 'string' && hdrCode.trim()
        ? hdrCode.trim()
        : typeof q['confirmCode'] === 'string' && q['confirmCode'].trim()
          ? q['confirmCode'].trim()
          : undefined;
    return {
      ...(confirmId ? { confirmId } : {}),
      ...(confirmCode ? { confirmCode } : {}),
    };
  };

  app.get<{ Params: { id: string } }>(
    '/api/studio/projects/:id/database',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const { project } = deps.runtime().getProjectDetail(id);
        return reply.send(getStudioDatabaseState(project.workspacePath, readDbUnlockToken(request)));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.put<{ Params: { id: string } }>(
    '/api/studio/projects/:id/database/access-password',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const body = StudioDatabaseAccessPasswordSchema.parse(request.body ?? {});
        const { project } = deps.runtime().getProjectDetail(id);
        return reply.send(setStudioDatabaseAccessPassword(project.workspacePath, body));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/studio/projects/:id/database/unlock',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const body = StudioDatabaseUnlockSchema.parse(request.body ?? {});
        const { project } = deps.runtime().getProjectDetail(id);
        return reply.send(unlockStudioDatabase(project.workspacePath, body.password));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/studio/projects/:id/database/lock',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const { project } = deps.runtime().getProjectDetail(id);
        return reply.send(lockStudioDatabase(project.workspacePath, readDbUnlockToken(request)));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/studio/projects/:id/database/confirm/prepare',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const body = StudioDatabaseConfirmPrepareSchema.parse(request.body ?? {});
        const { project } = deps.runtime().getProjectDetail(id);
        assertStudioDatabaseUnlocked(project.workspacePath, {
          unlockToken: readDbUnlockToken(request),
        });
        return reply.send(prepareStudioDatabaseConfirm(project.workspacePath, body));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.put<{ Params: { id: string } }>(
    '/api/studio/projects/:id/database/config',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const body = StudioDatabaseConfigPatchSchema.parse(request.body ?? {});
        const { project } = deps.runtime().getProjectDetail(id);
        const unlockToken = readDbUnlockToken(request);
        assertStudioDatabaseUnlocked(project.workspacePath, { unlockToken });
        const saved = saveStudioDatabaseConfig(project.workspacePath, body, unlockToken);
        const sync = await deps
          .runtime()
          .syncDatabaseEnvForProject(project.id)
          .catch(() => ({ reloadedSessionIds: [], skipped: true }));
        return reply.send({
          ...saved,
          previewReloaded: sync.reloadedSessionIds.length > 0,
        });
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/studio/projects/:id/database/test-connection',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const raw = request.body as { production?: unknown } | undefined;
        const patch = raw?.production
          ? StudioDatabaseProductionPatchSchema.parse(raw.production)
          : undefined;
        const { project } = deps.runtime().getProjectDetail(id);
        assertStudioDatabaseUnlocked(project.workspacePath, {
          unlockToken: readDbUnlockToken(request),
        });
        return reply.send(await testStudioDatabaseConnection(project.workspacePath, patch));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/studio/projects/:id/database/test/init',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const body = StudioTestDbInitSchema.parse(request.body ?? {});
        const { project } = deps.runtime().getProjectDetail(id);
        assertStudioDatabaseUnlocked(project.workspacePath, {
          unlockToken: readDbUnlockToken(request),
        });
        return reply.send(initStudioTestDatabase(project.workspacePath, body));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/studio/projects/:id/database/tables',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const query = StudioDatabaseTargetQuerySchema.parse(request.query ?? {});
        const { project } = deps.runtime().getProjectDetail(id);
        assertStudioDatabaseUnlocked(project.workspacePath, {
          unlockToken: readDbUnlockToken(request),
        });
        return reply.send(await listStudioDatabaseTables(project.workspacePath, query.target));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.get<{ Params: { id: string; table: string } }>(
    '/api/studio/projects/:id/database/tables/:table/rows',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const table = z.string().trim().min(1).max(128).parse(request.params.table);
        const rawQuery = { ...((request.query ?? {}) as Record<string, unknown>) };
        delete rawQuery['confirmId'];
        delete rawQuery['confirmCode'];
        const query = StudioDatabaseRowsQuerySchema.parse(rawQuery);
        const { project } = deps.runtime().getProjectDetail(id);
        assertStudioDatabaseUnlocked(project.workspacePath, {
          unlockToken: readDbUnlockToken(request),
        });
        consumeStudioDatabaseConfirm(
          project.workspacePath,
          { target: query.target, action: 'read', table },
          readDbConfirmProof(request),
        );
        return reply.send(await listStudioDatabaseRows(project.workspacePath, table, query));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.post<{ Params: { id: string; table: string } }>(
    '/api/studio/projects/:id/database/tables/:table/rows',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const table = z.string().trim().min(1).max(128).parse(request.params.table);
        const body = StudioDatabaseRowInsertSchema.parse(request.body ?? {});
        const { project } = deps.runtime().getProjectDetail(id);
        assertStudioDatabaseUnlocked(project.workspacePath, {
          unlockToken: readDbUnlockToken(request),
        });
        consumeStudioDatabaseConfirm(
          project.workspacePath,
          { target: body.target, action: 'create', table },
          readDbConfirmProof(request),
        );
        return reply.status(201).send(await insertStudioDatabaseRow(project.workspacePath, table, body));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.patch<{ Params: { id: string; table: string } }>(
    '/api/studio/projects/:id/database/tables/:table/rows',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const table = z.string().trim().min(1).max(128).parse(request.params.table);
        const body = StudioDatabaseRowUpdateSchema.parse(request.body ?? {});
        const { project } = deps.runtime().getProjectDetail(id);
        assertStudioDatabaseUnlocked(project.workspacePath, {
          unlockToken: readDbUnlockToken(request),
        });
        consumeStudioDatabaseConfirm(
          project.workspacePath,
          { target: body.target, action: 'update', table },
          readDbConfirmProof(request),
        );
        return reply.send(await updateStudioDatabaseRow(project.workspacePath, table, body));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.delete<{ Params: { id: string; table: string } }>(
    '/api/studio/projects/:id/database/tables/:table/rows',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const table = z.string().trim().min(1).max(128).parse(request.params.table);
        const body = StudioDatabaseRowDeleteSchema.parse(request.body ?? {});
        const { project } = deps.runtime().getProjectDetail(id);
        assertStudioDatabaseUnlocked(project.workspacePath, {
          unlockToken: readDbUnlockToken(request),
        });
        consumeStudioDatabaseConfirm(
          project.workspacePath,
          { target: body.target, action: 'delete', table },
          readDbConfirmProof(request),
        );
        return reply.send(await deleteStudioDatabaseRow(project.workspacePath, table, body));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/studio/projects/:id/database/query',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const body = StudioDatabaseSqlQuerySchema.parse(request.body ?? {});
        const { project } = deps.runtime().getProjectDetail(id);
        assertStudioDatabaseUnlocked(project.workspacePath, {
          unlockToken: readDbUnlockToken(request),
        });
        consumeStudioDatabaseConfirm(
          project.workspacePath,
          { target: body.target, action: 'query' },
          readDbConfirmProof(request),
        );
        return reply.send(await executeStudioDatabaseQuery(project.workspacePath, body));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  // 11c. 一键数据库备份与备份管理
  app.get<{ Params: { id: string } }>(
    '/api/studio/projects/:id/database/backups',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const query = StudioDatabaseBackupListQuerySchema.parse(request.query ?? {});
        const { project } = deps.runtime().getProjectDetail(id);
        assertStudioDatabaseUnlocked(project.workspacePath, {
          unlockToken: readDbUnlockToken(request),
        });
        return reply.send(listStudioDatabaseBackups(project.workspacePath, query.target));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/studio/projects/:id/database/backups',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const body = StudioDatabaseBackupCreateSchema.parse(request.body ?? {});
        const { project } = deps.runtime().getProjectDetail(id);
        assertStudioDatabaseUnlocked(project.workspacePath, {
          unlockToken: readDbUnlockToken(request),
        });
        return reply.status(201).send(await createStudioDatabaseBackup(project.workspacePath, body));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.get<{ Params: { id: string; backupId: string }; Querystring: { unlockToken?: string } }>(
    '/api/studio/projects/:id/database/backups/:backupId/download',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const backupId = z.string().trim().min(1).max(128).parse(request.params.backupId);
        const { project } = deps.runtime().getProjectDetail(id);
        const queryToken =
          typeof request.query?.unlockToken === 'string' && request.query.unlockToken.trim()
            ? request.query.unlockToken.trim()
            : undefined;
        assertStudioDatabaseUnlocked(project.workspacePath, {
          unlockToken: readDbUnlockToken(request) ?? queryToken,
        });
        const { backup, filePath } = getStudioDatabaseBackupFile(project.workspacePath, backupId);
        const safeName = backup.fileName.replace(/["\r\n]/g, '_');
        return reply
          .header('content-type', 'application/octet-stream')
          .header('content-disposition', `attachment; filename="${safeName}"`)
          .send(createReadStream(filePath));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.delete<{ Params: { id: string; backupId: string } }>(
    '/api/studio/projects/:id/database/backups/:backupId',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const backupId = z.string().trim().min(1).max(128).parse(request.params.backupId);
        const { project } = deps.runtime().getProjectDetail(id);
        assertStudioDatabaseUnlocked(project.workspacePath, {
          unlockToken: readDbUnlockToken(request),
        });
        return reply.send(deleteStudioDatabaseBackup(project.workspacePath, backupId));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  // 12. 自定义路由与新建空白页面（.daxe/studio-routes.json）
  app.get<{ Params: { id: string } }>(
    '/api/studio/projects/:id/routes',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const { project } = deps.runtime().getProjectDetail(id);
        return reply.send({ routes: listStudioCustomRoutes(project.workspacePath) });
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/studio/projects/:id/routes',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const body = StudioCreateRouteBodySchema.parse(request.body ?? {});
        const { project } = deps.runtime().getProjectDetail(id);
        return reply.status(201).send(createStudioBlankRoute(project.workspacePath, body));
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );

  app.delete<{ Params: { id: string }; Querystring: { path?: string } }>(
    '/api/studio/projects/:id/routes',
    async (request, reply) => {
      try {
        const id = StudioIdSchema.parse(request.params.id);
        const path = typeof request.query?.path === 'string' ? request.query.path : '';
        if (!path.trim()) return reply.status(400).send({ error: '缺少 path 参数' });
        const { project } = deps.runtime().getProjectDetail(id);
        return reply.send({ routes: deleteStudioCustomRoute(project.workspacePath, path) });
      } catch (error) {
        return handleRouteError(reply, error);
      }
    },
  );
}
