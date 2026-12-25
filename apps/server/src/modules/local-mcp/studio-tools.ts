/**
 * Daxe Studio 官方 Streamable HTTP MCP 工具（/api/mcp）。
 *
 * 与 `packages/mcp-server/src/studio.ts` 保持同一套 24 个 `studio_*` 工具契约，
 * 覆盖项目列表/导入/创建/详情/删除、模板市场、环境检查、预览启停/状态/诊断/截图、
 * 批注核销、生产构建、部署服务器配置/测试/执行/停止以及代码仓库状态/配置/一键推送。
 */
import { readFile } from 'node:fs/promises';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  StudioAnnotationStatusSchema,
  StudioDiagnosticSeveritySchema,
  StudioDiagnosticSourceSchema,
  StudioIdSchema,
  StudioProjectTypeSchema,
  StudioSlugSchema,
} from '@daex/studio-core';
import { appError, AppError } from '../../http/errors.ts';
import type { ProjectActor } from '../projects/teams.ts';
import type { McpIdentity } from '../mcp-auth/service.ts';
import {
  DeployModeSchema,
  StudioDeployConfigSchema,
  StudioDeployRunBodySchema,
  StudioRepoAuthTypeSchema,
  StudioRepoConfigPatchSchema,
  StudioRepoPushBodySchema,
  type StudioDeployRepoService,
} from '../studio/deploy-repo.ts';
import {
  StudioDatabaseConfirmActionSchema,
  StudioDatabaseProductionPatchSchema,
  StudioDatabaseTargetSchema,
  assertStudioDatabaseUnlocked,
  consumeStudioDatabaseConfirm,
  createStudioDatabaseBackup,
  deleteStudioDatabaseBackup,
  deleteStudioDatabaseRow,
  executeStudioDatabaseQuery,
  getStudioDatabaseState,
  initStudioTestDatabase,
  insertStudioDatabaseRow,
  listStudioDatabaseBackups,
  listStudioDatabaseRows,
  listStudioDatabaseTables,
  prepareStudioDatabaseConfirm,
  saveStudioDatabaseConfig,
  testStudioDatabaseConnection,
  updateStudioDatabaseRow,
} from '../studio/database.ts';
import type { StudioRuntimeManager } from '../studio/runtime-manager.ts';
import {
  EnvCheckBodySchema,
  ImportLocalProjectBodySchema,
  ScaffoldFromTemplateBodySchema,
  StudioScaffolderError,
} from '../studio/scaffolder/schemas.ts';
import type { StudioScaffolderService } from '../studio/scaffolder/service.ts';
import type { StudioScreenshotService } from '../studio/screenshot.ts';
import {
  StudioTemplateError,
  TemplateFromProjectBodySchema,
  TemplateListQuerySchema,
} from '../studio/templates/schemas.ts';
import type { StudioTemplateMarketService } from '../studio/templates/service.ts';
import { readWorkspaceFile, WorkspaceFileError } from '../studio/workspace-files.ts';

export type StudioToolGuard = (
  name: string,
  args: Record<string, unknown>,
  run: () => Promise<unknown>,
) => Promise<unknown>;

export interface StudioMcpServices {
  runtime: () => StudioRuntimeManager;
  scaffolder: () => StudioScaffolderService;
  templates: () => StudioTemplateMarketService;
  screenshots: () => StudioScreenshotService;
  deployRepo: () => StudioDeployRepoService;
}

export interface StudioToolDeps {
  studio: StudioMcpServices;
  identity: () => McpIdentity;
  guard: StudioToolGuard;
}

type ToolContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

interface ToolResponse {
  [key: string]: unknown;
  content: ToolContent[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

const Id = StudioIdSchema;
const PackageManager = z.enum(['pnpm', 'npm', 'yarn', 'bun', 'none', 'custom']);
const TemplateSourceType = z.enum([
  'builtin',
  'upload_zip',
  'local_project',
  'git_repo',
  'registry_remote',
]);
const TemplateVisibility = z.enum(['private', 'team', 'public']);
const TemplateStatus = z.enum(['draft', 'published', 'archived', 'disabled']);
const CaptureChannel = z.enum(['auto', 'desktop-native', 'playwright-headless']);

const ViewportSchema = z
  .strictObject({
    width: z.number().int().min(1).max(8192),
    height: z.number().int().min(1).max(8192),
  })
  .refine((v) => v.width * v.height <= 16_777_216, '视口像素总量过大');

const CaptureRectSchema = z.strictObject({
  x: z.number().finite().min(0).max(16_384),
  y: z.number().finite().min(0).max(16_384),
  width: z.number().finite().positive().max(16_384),
  height: z.number().finite().positive().max(16_384),
});

function actorFromIdentity(identity: McpIdentity): ProjectActor {
  const actorId = identity.actingUserId ?? identity.id;
  return {
    actorId,
    teamId: identity.teamIds[0] ?? null,
    teamIds: [...identity.teamIds],
    admin: identity.authMethod === 'jwt',
  };
}

function normalizeError(error: unknown): never {
  if (error instanceof AppError) throw error;
  if (error instanceof StudioScaffolderError) {
    const code =
      error.code === 'NOT_FOUND'
        ? 'NOT_FOUND'
        : error.code === 'CONFLICT'
          ? 'CONFLICT'
          : error.code === 'FORBIDDEN'
            ? 'FORBIDDEN'
            : error.code === 'EXEC_FAILED'
              ? 'INTERNAL'
              : 'VALIDATION_ERROR';
    throw appError(code, error.message, error.details);
  }
  if (error instanceof StudioTemplateError) {
    const code =
      error.code === 'NOT_FOUND'
        ? 'NOT_FOUND'
        : error.code === 'CONFLICT'
          ? 'CONFLICT'
          : error.code === 'FORBIDDEN'
            ? 'FORBIDDEN'
            : 'VALIDATION_ERROR';
    throw appError(code, error.message, error.details);
  }
  if (error instanceof WorkspaceFileError) {
    const code =
      error.statusCode === 404
        ? 'NOT_FOUND'
        : error.statusCode === 403
          ? 'FORBIDDEN'
          : 'VALIDATION_ERROR';
    throw appError(code, error.message);
  }
  if (error instanceof z.ZodError) {
    throw appError(
      'VALIDATION_ERROR',
      error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; '),
    );
  }
  throw error;
}

function summarizeMarkdown(
  workspacePath: string,
  relPath: string,
  maxChars: number,
): Record<string, unknown> {
  try {
    const file = readWorkspaceFile(workspacePath, relPath, { maxBytes: 64 * 1024 });
    const content = typeof file.content === 'string' ? file.content : '';
    return {
      path: file.path ?? relPath,
      exists: true,
      ...(typeof file.sizeBytes === 'number' ? { sizeBytes: file.sizeBytes } : {}),
      truncated: Boolean(file.truncated) || content.length > maxChars,
      excerpt: content.slice(0, maxChars),
      headings: content
        .split(/\r?\n/)
        .filter((line) => /^#{1,6}\s+/.test(line))
        .slice(0, 20)
        .map((line) => line.trim()),
    };
  } catch (error) {
    if (error instanceof WorkspaceFileError && error.statusCode === 404) {
      return { path: relPath, exists: false };
    }
    throw error;
  }
}

function resolveSessionId(
  runtime: StudioRuntimeManager,
  input: { projectId?: string; sessionId?: string },
): string {
  if (input.sessionId) return input.sessionId;
  if (!input.projectId) {
    throw appError('VALIDATION_ERROR', '必须提供 projectId 或 sessionId 之一');
  }
  let items = runtime.listSessions({
    studioProjectId: input.projectId,
    activeOnly: true,
    limit: 50,
  });
  if (items.length === 0) {
    items = runtime.listSessions({ studioProjectId: input.projectId, limit: 50 });
  }
  const chosen =
    items.find((item) => (item.status?.phase ?? item.session.phase) === 'ready') ?? items[0];
  if (!chosen?.session?.id) {
    throw appError(
      'NOT_FOUND',
      `项目 ${input.projectId} 没有可用的预览会话，请先调用 studio_start_preview`,
    );
  }
  return chosen.session.id;
}

const READ_ONLY_TOOLS = new Set([
  'studio_list_templates',
  'studio_list_projects',
  'studio_get_project',
  'studio_check_env',
  'studio_get_status',
  'studio_get_errors',
  'studio_capture_preview',
  'studio_list_annotations',
  'studio_get_deploy_config',
  'studio_test_deploy',
  'studio_get_repo_status',
  'studio_get_database_config',
  'studio_test_database',
  'studio_list_database_tables',
  'studio_list_database_backups',
  'studio_prepare_database_confirm',
]);

export function registerStudioTools(server: McpServer, deps: StudioToolDeps): string[] {
  const names: string[] = [];

  const register = <T>(
    name: string,
    description: string,
    schema: z.ZodType<T>,
    run: (input: T, identity: McpIdentity) => Promise<unknown> | unknown,
  ): void => {
    names.push(name);
    server.registerTool(
      name,
      {
        description,
        inputSchema: schema,
        annotations: {
          readOnlyHint: READ_ONLY_TOOLS.has(name),
          destructiveHint: name === 'studio_delete_project',
        },
      },
      async (rawArgs) => {
        const result = await deps.guard(name, rawArgs as Record<string, unknown>, async () => {
          try {
            const parsed = schema.parse(rawArgs);
            return await run(parsed, deps.identity());
          } catch (error) {
            normalizeError(error);
          }
        });
        if (result && typeof result === 'object' && (result as { isError?: unknown }).isError === true) {
          return result as ToolResponse;
        }
        if (
          result &&
          typeof result === 'object' &&
          Array.isArray((result as { content?: unknown }).content) &&
          'structuredContent' in result
        ) {
          return result as ToolResponse;
        }
        const payload = (result ?? {}) as Record<string, unknown>;
        return {
          structuredContent: payload,
          content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
        };
      },
    );
  };

  // 1. 模板列表
  register(
    'studio_list_templates',
    '列出 Daxe Studio 模板（按项目类型、来源、可见范围、标签、关键字检索）',
    z.strictObject({
      projectType: StudioProjectTypeSchema.optional(),
      sourceType: TemplateSourceType.optional(),
      visibility: TemplateVisibility.optional(),
      tag: z.string().trim().min(1).max(40).optional(),
      q: z.string().trim().max(120).optional(),
      sort: z.enum(['popular', 'recent', 'name']).optional(),
      limit: z.number().int().min(1).max(100).optional(),
      cursor: z.string().max(512).optional(),
      mine: z.boolean().optional(),
      status: TemplateStatus.optional(),
    }),
    (input, identity) =>
      deps.studio
        .templates()
        .listTemplates(
          TemplateListQuerySchema.parse({
            ...input,
            ...(input.mine === undefined ? {} : { mine: input.mine ? '1' : '0' }),
          }),
          actorFromIdentity(identity),
        ),
  );

  // 2. 项目列表
  register(
    'studio_list_projects',
    '列出 Daxe Studio 中已创建或已导入的项目列表（含路径、适配器与活跃预览会话）',
    z.strictObject({
      projectId: Id.optional(),
      teamId: Id.optional(),
      projectType: StudioProjectTypeSchema.optional(),
      q: z.string().trim().max(200).optional(),
      limit: z.number().int().min(1).max(500).optional(),
    }),
    (input) => {
      const items = deps.studio.runtime().listProjects(input);
      return { items, total: items.length };
    },
  );

  // 3. 基于模板新建项目
  register(
    'studio_create_project',
    '基于模板创建 Studio 项目（可选传入自定义 DESIGN.md），创建后自动注册为可预览的 Studio 项目',
    z.strictObject({
      projectName: z.string().trim().min(1).max(120),
      projectSlug: StudioSlugSchema.optional(),
      targetDir: z.string().trim().min(1).max(1024),
      templateId: z.string().trim().min(1).max(128),
      version: z.string().trim().min(1).max(64).optional(),
      designPresetId: StudioSlugSchema.nullable().optional(),
      designMarkdown: z.string().trim().min(1).max(100_000).optional(),
      variables: z
        .record(
          z.string().min(1).max(64),
          z.union([z.string().max(10_000), z.boolean(), z.number().finite()]),
        )
        .optional(),
      packageManager: PackageManager.optional(),
      allowNonEmpty: z.boolean().optional(),
      autoResolveTargetDir: z.boolean().optional(),
      checkEnv: z.boolean().optional(),
      initGit: z.boolean().optional(),
      installDeps: z.boolean().optional(),
      asyncInstall: z.boolean().optional(),
      daxeProjectId: Id.optional(),
      createDaxeProject: z.boolean().optional(),
      teamId: Id.optional(),
      description: z.string().max(2000).optional(),
      writeProjectMemory: z.boolean().optional(),
    }),
    async (input, identity) => {
      const parsed = ScaffoldFromTemplateBodySchema.parse(input);
      const scaffold = await deps.studio
        .scaffolder()
        .scaffoldFromTemplate(parsed, { actor: actorFromIdentity(identity) });
      const workspacePath = scaffold.targetDir || input.targetDir;
      const projectId = input.daxeProjectId ?? scaffold.daxeProject?.projectId;
      const studioProject = await deps.studio.runtime().registerProject({
        workspacePath,
        name: input.projectName,
        ...(input.projectSlug ? { slug: input.projectSlug } : {}),
        ...(projectId ? { projectId } : {}),
        ...(input.teamId ? { teamId: input.teamId } : {}),
        upsert: true,
      });
      return { ...scaffold, studioProject };
    },
  );

  // 4. 导入本地已有项目
  register(
    'studio_import_project',
    '导入本地已有项目目录到 Daxe Studio：自动探测框架结构并无损生成 .daxe/project.yaml，非 dryRun 时自动注册到 Studio 项目列表',
    z.strictObject({
      dirPath: z.string().trim().min(1, 'dirPath 不能为空').max(1024),
      name: z.string().trim().min(1).max(120).optional(),
      slug: StudioSlugSchema.optional(),
      defaultRoute: z
        .string()
        .trim()
        .min(1)
        .max(256)
        .refine((v) => v.startsWith('/'), 'defaultRoute 必须以 / 开头')
        .optional(),
      dryRun: z.boolean().optional(),
      overwriteConfig: z.boolean().optional(),
      designPresetId: StudioSlugSchema.nullable().optional(),
      createDesignFile: z.boolean().optional(),
      createRulesFile: z.boolean().optional(),
      daxeProjectId: Id.optional(),
      createDaxeProject: z.boolean().optional(),
      teamId: Id.optional(),
      writeProjectMemory: z.boolean().optional(),
    }),
    async (input, identity) => {
      const parsed = ImportLocalProjectBodySchema.parse(input);
      const imported = await deps.studio
        .scaffolder()
        .importLocalProject(parsed, { actor: actorFromIdentity(identity) });
      if (parsed.dryRun) {
        return { ...imported, studioProject: null };
      }
      const studioProject = await deps.studio.runtime().registerProject({
        workspacePath: imported.dirPath || input.dirPath,
        name: input.name ?? imported.config.project.name,
        ...(input.slug ?? imported.config.project.slug
          ? { slug: input.slug ?? imported.config.project.slug }
          : {}),
        ...(input.daxeProjectId ?? imported.daxeProject?.projectId
          ? { projectId: input.daxeProjectId ?? imported.daxeProject?.projectId }
          : {}),
        ...(input.teamId ? { teamId: input.teamId } : {}),
        projectType: imported.config.project.type,
        adapterId: imported.detected.adapter,
        upsert: true,
      });
      return { ...imported, studioProject };
    },
  );

  // 5. 项目详情
  register(
    'studio_get_project',
    '读取 Studio 项目详情：.daxe/project.yaml、DESIGN.md 摘要、rules.md 摘要、脚本及活跃会话',
    z.strictObject({ projectId: Id }),
    (input) => {
      const detail = deps.studio.runtime().getProjectDetail(input.projectId);
      const workspacePath = detail.project.workspacePath;
      let projectYamlContent: string | null = null;
      let projectYamlExists = false;
      try {
        const yf = readWorkspaceFile(workspacePath, '.daxe/project.yaml', { maxBytes: 64 * 1024 });
        projectYamlExists = true;
        projectYamlContent = yf.content ?? null;
      } catch (error) {
        if (!(error instanceof WorkspaceFileError && error.statusCode === 404)) throw error;
      }
      const primaryService = detail.config?.services?.[0];
      return {
        project: detail.project,
        config: detail.config ?? null,
        ...(detail.configError ? { configError: detail.configError } : {}),
        scripts: primaryService?.commands ?? {},
        projectYaml: {
          path: '.daxe/project.yaml',
          exists: projectYamlExists,
          content: projectYamlContent,
        },
        design: summarizeMarkdown(workspacePath, '.daxe/DESIGN.md', 1600),
        rules: summarizeMarkdown(workspacePath, '.daxe/rules.md', 1200),
        sessions: detail.sessions,
        activeSessions: detail.activeSessions,
      };
    },
  );

  // 6. 移除项目注册
  register(
    'studio_delete_project',
    '从 Daxe Studio 列表中移除项目注册（不会删除本地磁盘源码文件）',
    z.strictObject({ projectId: Id }),
    async (input) => {
      await deps.studio.deployRepo().stopLocalDeploy(input.projectId);
      await deps.studio.runtime().deleteProject(input.projectId);
      return { deleted: true, projectId: input.projectId };
    },
  );

  // 7. 沉淀为模板
  register(
    'studio_save_project_as_template',
    '将 Studio 项目沉淀为可复用模板写入模板市场',
    z.strictObject({
      projectId: Id.optional(),
      sourcePath: z.string().trim().min(1).max(1024).optional(),
      name: z.string().trim().min(1).max(120).optional(),
      description: z.string().max(2000).optional(),
      version: z.string().trim().min(1).max(64).optional(),
      projectType: StudioProjectTypeSchema.optional(),
      visibility: TemplateVisibility.optional(),
      teamId: Id.optional(),
      tags: z.array(z.string().trim().min(1).max(40)).max(30).optional(),
      category: z.string().trim().min(1).max(64).optional(),
      changelog: z.string().max(4000).optional(),
    }),
    (input, identity) => {
      const { projectId, ...rest } = input;
      const body = TemplateFromProjectBodySchema.parse({
        ...rest,
        ...(projectId ? { studioProjectId: projectId } : {}),
      });
      return deps.studio.templates().fromProject(body, actorFromIdentity(identity));
    },
  );

  // 8. 环境检查
  register(
    'studio_check_env',
    '检查 Daxe Studio 运行环境（Node、包管理器、Git 可用性与版本）',
    z.strictObject({
      minNodeVersion: z.string().trim().min(1).max(32).optional(),
      preferredPackageManager: PackageManager.optional(),
    }),
    (input) => deps.studio.scaffolder().checkEnvironment(EnvCheckBodySchema.parse(input)),
  );

  // 9. 启动预览
  register(
    'studio_start_preview',
    '启动（或复用）Studio 预览会话和隔离代理，返回 sessionId 与 previewTarget.url',
    z.strictObject({
      projectId: Id,
      serviceId: z.string().trim().min(1).max(64).optional(),
      worktreeId: Id.nullable().optional(),
      targetDeviceId: z.string().trim().min(1).max(128).optional(),
      preferredPort: z.number().int().min(1).max(65535).optional(),
      idleTimeoutMs: z.number().int().min(100).max(86_400_000).optional(),
      forceRestart: z.boolean().optional(),
    }),
    (input) => {
      const { projectId, ...body } = input;
      return deps.studio.runtime().startSession(projectId, body);
    },
  );

  // 10. 停止预览
  register(
    'studio_stop_preview',
    '停止 Studio 预览会话并回收进程树与端口',
    z.strictObject({
      sessionId: Id.optional(),
      projectId: Id.optional(),
    }),
    async (input) => {
      const runtime = deps.studio.runtime();
      if (input.sessionId) {
        return { session: await runtime.stopSession(input.sessionId) };
      }
      if (!input.projectId) {
        throw appError('VALIDATION_ERROR', '必须提供 projectId 或 sessionId 之一');
      }
      const active = runtime.listSessions({
        studioProjectId: input.projectId,
        activeOnly: true,
        limit: 100,
      });
      const stopped: unknown[] = [];
      for (const item of active) {
        stopped.push({ session: await runtime.stopSession(item.session.id) });
      }
      return { projectId: input.projectId, stoppedCount: stopped.length, stopped };
    },
  );

  // 11. 获取状态
  register(
    'studio_get_status',
    '读取 Studio 项目或预览会话状态（phase、HMR 是否就绪、previewTarget 与错误数）',
    z.strictObject({
      projectId: Id.optional(),
      sessionId: Id.optional(),
    }),
    (input) => {
      const runtime = deps.studio.runtime();
      if (input.sessionId) {
        const detail = runtime.getSessionDetails(input.sessionId);
        const phase = detail.status?.phase ?? detail.session.phase ?? null;
        const previewTarget = detail.status?.previewTarget ?? null;
        const ready = phase === 'ready';
        return {
          ...detail,
          sessionId: input.sessionId,
          phase,
          ready,
          hmrReady: ready && previewTarget?.capabilities?.supportsHmr === true,
          previewTarget,
        };
      }
      if (!input.projectId) {
        throw appError('VALIDATION_ERROR', '必须提供 projectId 或 sessionId 之一');
      }
      const detail = runtime.getProjectDetail(input.projectId);
      const ready =
        detail.activeSessions.find((item) => item.phase === 'ready') ?? detail.activeSessions[0];
      return {
        projectId: input.projectId,
        project: detail.project,
        config: detail.config ?? null,
        ...(detail.configError ? { configError: detail.configError } : {}),
        phase: ready?.phase ?? null,
        ready: detail.activeSessions.some((item) => item.phase === 'ready'),
        hmrReady: detail.activeSessions.some(
          (item) =>
            item.phase === 'ready' && item.previewTarget?.capabilities?.supportsHmr === true,
        ),
        previewTarget: ready?.previewTarget ?? null,
        sessionId: ready?.sessionId ?? null,
        activeSessions: detail.activeSessions,
        sessions: detail.sessions,
      };
    },
  );

  // 12. 读取诊断错误
  register(
    'studio_get_errors',
    '读取 Studio 预览会话的聚合诊断错误（编译/类型/打包/运行时/控制台/网络/构建）',
    z.strictObject({
      sessionId: Id.optional(),
      projectId: Id.optional(),
      severity: StudioDiagnosticSeveritySchema.optional(),
      source: StudioDiagnosticSourceSchema.optional(),
      limit: z.number().int().min(1).max(200).optional(),
    }),
    (input) => {
      const runtime = deps.studio.runtime();
      const sessionId = resolveSessionId(runtime, input);
      const raw = runtime.getDiagnostics(sessionId, {
        ...(input.severity ? { severity: input.severity } : {}),
        ...(input.source ? { source: input.source } : {}),
      });
      const limit = input.limit ?? 100;
      const bySource: Record<string, number> = {};
      for (const item of raw.items) {
        bySource[item.source] = (bySource[item.source] ?? 0) + 1;
      }
      return {
        sessionId: raw.sessionId,
        errorCount: raw.errorCount,
        warningCount: raw.warningCount,
        total: raw.items.length,
        bySource,
        items: raw.items.slice(0, limit),
        truncated: raw.items.length > limit,
      };
    },
  );

  // 13. 预览截图
  register(
    'studio_capture_preview',
    '截取 Studio 预览页面，返回元数据并默认附带 PNG image content 做视觉自检',
    z.strictObject({
      projectId: Id.optional(),
      sessionId: Id.optional(),
      url: z.string().trim().min(1).max(4096).optional(),
      viewport: ViewportSchema.optional(),
      fullPage: z.boolean().optional(),
      selector: z.string().trim().min(1).max(2000).optional(),
      rect: CaptureRectSchema.optional(),
      timeoutMs: z.number().int().min(500).max(60_000).optional(),
      channel: CaptureChannel.optional(),
      ttlMs: z.number().int().min(1_000).max(86_400_000).optional(),
      includeImage: z.boolean().optional(),
    }),
    async (input) => {
      const runtime = deps.studio.runtime();
      const sessionId = resolveSessionId(runtime, input);
      const detail = runtime.getSessionDetails(sessionId);
      const previewUrl = input.url ?? detail.status?.previewTarget?.url;
      if (!previewUrl) {
        throw appError(
          'VALIDATION_ERROR',
          `会话 ${sessionId} 没有可用的预览地址，请先调用 studio_start_preview 或显式传入 url`,
        );
      }
      const screenshots = deps.studio.screenshots();
      const meta = await screenshots.capturePreview({
        sessionId,
        url: previewUrl,
        ...(input.viewport ? { viewport: input.viewport } : {}),
        ...(input.fullPage !== undefined ? { fullPage: input.fullPage } : {}),
        ...(input.selector ? { selector: input.selector } : {}),
        ...(input.rect ? { rect: input.rect } : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        ...(input.channel ? { channel: input.channel } : {}),
        ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
      });
      if (input.includeImage === false) return meta;
      const entry = await screenshots.assets.lookup(sessionId, meta.assetId);
      if (!entry) return meta;
      const png = await readFile(entry.file);
      return {
        structuredContent: meta as unknown as Record<string, unknown>,
        content: [
          { type: 'text' as const, text: JSON.stringify(meta, null, 2) },
          { type: 'image' as const, data: png.toString('base64'), mimeType: 'image/png' },
        ],
      };
    },
  );

  // 14. 批注列表
  register(
    'studio_list_annotations',
    '读取 Studio 页面元素批注队列',
    z.strictObject({
      projectId: Id,
      status: StudioAnnotationStatusSchema.optional(),
      route: z.string().trim().max(512).optional(),
      sessionId: Id.optional(),
      limit: z.number().int().min(1).max(500).optional(),
    }),
    (input) => {
      const runtime = deps.studio.runtime();
      runtime.getProjectDetail(input.projectId);
      const items = runtime.store.listAnnotations({
        studioProjectId: input.projectId,
        status: input.status,
        route: input.route,
        sessionId: input.sessionId,
        limit: input.limit,
      });
      return { items, total: items.length };
    },
  );

  // 15. 核销批注
  register(
    'studio_resolve_annotation',
    '核销 Studio 页面批注（默认标记为 resolved，可写核销说明）',
    z.strictObject({
      annotationId: Id,
      status: z.enum(['resolved', 'dismissed']).optional(),
      resolutionNote: z.string().trim().min(1).max(4000).optional(),
      resolvedBy: Id.optional(),
    }),
    (input, identity) => {
      const updated = deps.studio.runtime().store.updateAnnotation(input.annotationId, {
        status: input.status ?? 'resolved',
        ...(input.resolutionNote !== undefined ? { resolutionNote: input.resolutionNote } : {}),
        resolvedBy: input.resolvedBy ?? identity.id,
      });
      if (!updated) throw appError('NOT_FOUND', `Studio 批注不存在：${input.annotationId}`);
      return updated;
    },
  );

  // 16. 生产构建
  register(
    'studio_build_project',
    '执行 Studio 项目生产构建，返回构建结果、产物清单与诊断日志',
    z.strictObject({
      projectId: Id,
      serviceId: z.string().trim().min(1).max(64).optional(),
    }),
    (input) => {
      const { projectId, ...body } = input;
      return deps.studio.runtime().buildProject(projectId, body);
    },
  );

  // 17. 读取部署与服务器配置
  register(
    'studio_get_deploy_config',
    '读取 Studio 项目的部署与服务器配置（本地/SSH/自定义）、本地部署运行态与最近部署记录',
    z.strictObject({ projectId: Id }),
    (input) => {
      const { project } = deps.studio.runtime().getProjectDetail(input.projectId);
      return deps.studio.deployRepo().getDeployState(project.id, project.workspacePath);
    },
  );

  // 18. 配置部署服务器
  register(
    'studio_configure_deploy',
    '配置 Studio 项目的部署服务器（local 本地默认 / ssh 远程服务器 / custom 自定义命令），可选立即测试连通性',
    z.strictObject({
      projectId: Id,
      mode: DeployModeSchema.optional(),
      buildBeforeDeploy: z.boolean().optional(),
      buildCommand: z.string().trim().max(240).optional(),
      outputDir: z.string().trim().min(1).max(240).optional(),
      local: z
        .strictObject({
          host: z.string().trim().min(1).max(64).optional(),
          port: z.number().int().min(0).max(65535).optional(),
          exportDir: z.string().trim().max(512).optional(),
        })
        .optional(),
      ssh: z
        .strictObject({
          host: z.string().trim().max(255).optional(),
          port: z.number().int().min(1).max(65535).optional(),
          username: z.string().trim().max(120).optional(),
          remotePath: z.string().trim().max(512).optional(),
          privateKeyPath: z.string().trim().max(512).optional(),
          postDeployCommand: z.string().trim().max(500).optional(),
          publicUrl: z.string().trim().max(512).optional(),
        })
        .optional(),
      custom: z
        .strictObject({
          command: z.string().trim().max(600).optional(),
          publicUrl: z.string().trim().max(512).optional(),
        })
        .optional(),
      testConnection: z.boolean().optional(),
    }),
    async (input) => {
      const { project } = deps.studio.runtime().getProjectDetail(input.projectId);
      const deployRepo = deps.studio.deployRepo();
      const prev = deployRepo.getDeployState(project.id, project.workspacePath).config;
      const merged = StudioDeployConfigSchema.parse({
        ...prev,
        ...(input.mode !== undefined ? { mode: input.mode } : {}),
        ...(input.buildBeforeDeploy !== undefined
          ? { buildBeforeDeploy: input.buildBeforeDeploy }
          : {}),
        ...(input.buildCommand !== undefined ? { buildCommand: input.buildCommand } : {}),
        ...(input.outputDir !== undefined ? { outputDir: input.outputDir } : {}),
        local: { ...prev.local, ...(input.local ?? {}) },
        ssh: { ...prev.ssh, ...(input.ssh ?? {}) },
        custom: { ...prev.custom, ...(input.custom ?? {}) },
      });
      const state = deployRepo.updateDeployConfig(project.id, project.workspacePath, merged);
      const connectionTest = input.testConnection
        ? await deployRepo.testDeployConnection(project.workspacePath)
        : undefined;
      return { ...state, ...(connectionTest ? { connectionTest } : {}) };
    },
  );

  // 19. 测试部署服务器连通性
  register(
    'studio_test_deploy',
    '测试 Studio 项目当前（或临时传入）部署服务器的连通性（本地目录或 SSH 免密连接）',
    z.strictObject({
      projectId: Id,
      overrideConfig: StudioDeployConfigSchema.optional(),
    }),
    async (input) => {
      const { project } = deps.studio.runtime().getProjectDetail(input.projectId);
      return deps.studio
        .deployRepo()
        .testDeployConnection(project.workspacePath, input.overrideConfig);
    },
  );

  // 20. 执行构建并一键部署
  register(
    'studio_run_deploy',
    '执行 Studio 项目构建并部署到已配置的服务器（本地静态服务 / SSH 远端上传 / 自定义命令）',
    z.strictObject({
      projectId: Id,
      mode: DeployModeSchema.optional(),
      skipBuild: z.boolean().optional(),
    }),
    (input) => {
      const { projectId, ...body } = input;
      const { project } = deps.studio.runtime().getProjectDetail(projectId);
      return deps.studio
        .deployRepo()
        .runDeploy(project.id, project.workspacePath, StudioDeployRunBodySchema.parse(body));
    },
  );

  // 21. 停止本地部署服务
  register(
    'studio_stop_deploy',
    '停止 Studio 项目的本地部署静态服务器',
    z.strictObject({ projectId: Id }),
    async (input) => {
      const { project } = deps.studio.runtime().getProjectDetail(input.projectId);
      const deployRepo = deps.studio.deployRepo();
      await deployRepo.stopLocalDeploy(project.id);
      return deployRepo.getDeployState(project.id, project.workspacePath);
    },
  );

  // 22. 读取代码仓库状态
  register(
    'studio_get_repo_status',
    '读取 Studio 项目的 Git 代码仓库状态（分支、远程 URL、未提交文件清单、最近提交与认证配置摘要）',
    z.strictObject({ projectId: Id }),
    (input) => {
      const { project } = deps.studio.runtime().getProjectDetail(input.projectId);
      return deps.studio.deployRepo().getRepoStatus(project.workspacePath);
    },
  );

  // 23. 配置代码仓库
  register(
    'studio_configure_repo',
    '配置 Studio 项目的 Git 代码仓库（远端地址、推送分支、提交者信息与可选 Token/SSH 认证，敏感信息仅存本地忽略文件）',
    z.strictObject({
      projectId: Id,
      remoteName: z.string().trim().min(1).max(64).optional(),
      remoteUrl: z.string().trim().max(1024),
      branch: z.string().trim().min(1).max(120).optional(),
      userName: z.string().trim().max(120).optional(),
      userEmail: z.string().trim().max(160).optional(),
      defaultCommitMessage: z.string().trim().max(240).optional(),
      authType: StudioRepoAuthTypeSchema.optional(),
      authUsername: z.string().trim().max(160).optional(),
      authToken: z.string().trim().max(512).optional(),
      clearAuthToken: z.boolean().optional(),
      sshKeyPath: z.string().trim().max(512).optional(),
      switchBranch: z.boolean().optional(),
      initIfMissing: z.boolean().optional(),
    }),
    (input) => {
      const { projectId, ...rest } = input;
      const { project } = deps.studio.runtime().getProjectDetail(projectId);
      const patch = StudioRepoConfigPatchSchema.parse({
        remoteName: rest.remoteName ?? 'origin',
        remoteUrl: rest.remoteUrl,
        branch: rest.branch ?? 'main',
        ...(rest.userName !== undefined ? { userName: rest.userName } : {}),
        ...(rest.userEmail !== undefined ? { userEmail: rest.userEmail } : {}),
        ...(rest.defaultCommitMessage !== undefined
          ? { defaultCommitMessage: rest.defaultCommitMessage }
          : {}),
        ...(rest.authType !== undefined ? { authType: rest.authType } : {}),
        ...(rest.authUsername !== undefined ? { authUsername: rest.authUsername } : {}),
        ...(rest.authToken !== undefined ? { authToken: rest.authToken } : {}),
        ...(rest.clearAuthToken !== undefined ? { clearAuthToken: rest.clearAuthToken } : {}),
        ...(rest.sshKeyPath !== undefined ? { sshKeyPath: rest.sshKeyPath } : {}),
        ...(rest.switchBranch !== undefined ? { switchBranch: rest.switchBranch } : {}),
        initIfMissing: rest.initIfMissing ?? true,
      });
      return deps.studio.deployRepo().updateRepoConfig(project.workspacePath, patch);
    },
  );

  // 24. 一键提交并推送代码仓库
  register(
    'studio_push_repo',
    '将 Studio 项目的未提交改动自动提交并推送到配置的代码仓库远端分支',
    z.strictObject({
      projectId: Id,
      commitMessage: z.string().trim().max(300).optional(),
      remoteName: z.string().trim().min(1).max(64).optional(),
      branch: z.string().trim().min(1).max(120).optional(),
      autoCommit: z.boolean().optional(),
      setUpstream: z.boolean().optional(),
    }),
    (input) => {
      const { projectId, ...rest } = input;
      const { project } = deps.studio.runtime().getProjectDetail(projectId);
      return deps.studio
        .deployRepo()
        .pushRepo(project.workspacePath, StudioRepoPushBodySchema.parse(rest));
    },
  );

  // 25. 读取数据库配置与锁定状态
  register(
    'studio_get_database_config',
    '读取 Studio 项目的数据库配置摘要（测试库状态、生产库脱敏配置与访问密码锁定状态）',
    z.strictObject({
      projectId: Id,
      unlockToken: z.string().trim().max(256).optional(),
    }),
    (input) => {
      const { project } = deps.studio.runtime().getProjectDetail(input.projectId);
      return getStudioDatabaseState(project.workspacePath, input.unlockToken);
    },
  );

  // 26. 配置数据库连接（test / production）
  register(
    'studio_configure_database',
    '配置 Studio 项目的数据库环境及生产库连接（postgres / sqlite / ssh_sqlite）',
    z.strictObject({
      projectId: Id,
      activeTarget: StudioDatabaseTargetSchema.optional(),
      production: StudioDatabaseProductionPatchSchema.optional(),
      accessPassword: z.string().max(128).optional(),
      unlockToken: z.string().trim().max(256).optional(),
    }),
    (input) => {
      const { project } = deps.studio.runtime().getProjectDetail(input.projectId);
      assertStudioDatabaseUnlocked(project.workspacePath, {
        unlockToken: input.unlockToken,
        accessPassword: input.accessPassword,
      });
      return saveStudioDatabaseConfig(
        project.workspacePath,
        {
          ...(input.activeTarget !== undefined ? { activeTarget: input.activeTarget } : {}),
          ...(input.production !== undefined ? { production: input.production } : {}),
        },
        input.unlockToken,
      );
    },
  );

  // 27. 测试生产数据库连接
  register(
    'studio_test_database',
    '测试 Studio 项目当前（或临时传入）生产数据库的连通性',
    z.strictObject({
      projectId: Id,
      production: StudioDatabaseProductionPatchSchema.optional(),
      accessPassword: z.string().max(128).optional(),
      unlockToken: z.string().trim().max(256).optional(),
    }),
    (input) => {
      const { project } = deps.studio.runtime().getProjectDetail(input.projectId);
      assertStudioDatabaseUnlocked(project.workspacePath, {
        unlockToken: input.unlockToken,
        accessPassword: input.accessPassword,
      });
      return testStudioDatabaseConnection(project.workspacePath, input.production);
    },
  );

  // 28. 生成/同步/重置临时测试数据库
  register(
    'studio_init_test_database',
    '根据「数据表管理」配置初始化、同步或重置 Studio 项目的临时 SQLite 测试数据库',
    z.strictObject({
      projectId: Id,
      reset: z.boolean().optional(),
      seed: z.boolean().optional(),
      accessPassword: z.string().max(128).optional(),
      unlockToken: z.string().trim().max(256).optional(),
    }),
    (input) => {
      const { project } = deps.studio.runtime().getProjectDetail(input.projectId);
      assertStudioDatabaseUnlocked(project.workspacePath, {
        unlockToken: input.unlockToken,
        accessPassword: input.accessPassword,
      });
      return initStudioTestDatabase(project.workspacePath, {
        ...(input.reset !== undefined ? { reset: input.reset } : {}),
        ...(input.seed !== undefined ? { seed: input.seed } : {}),
      });
    },
  );

  // 29. 列出数据库表结构与行数
  register(
    'studio_list_database_tables',
    '列出 Studio 项目测试库或生产库中的所有数据表、字段结构与行数',
    z.strictObject({
      projectId: Id,
      target: StudioDatabaseTargetSchema.default('test'),
      accessPassword: z.string().max(128).optional(),
      unlockToken: z.string().trim().max(256).optional(),
    }),
    (input) => {
      const { project } = deps.studio.runtime().getProjectDetail(input.projectId);
      assertStudioDatabaseUnlocked(project.workspacePath, {
        unlockToken: input.unlockToken,
        accessPassword: input.accessPassword,
      });
      return listStudioDatabaseTables(project.workspacePath, input.target);
    },
  );

  // 30. 申请数据库增删改查二次验证码
  register(
    'studio_prepare_database_confirm',
    '为 Studio 数据库增删改查或 SQL 操作生成单次有效的二次验证 challenge（confirmId + 4 位 code）',
    z.strictObject({
      projectId: Id,
      target: StudioDatabaseTargetSchema.default('test'),
      action: StudioDatabaseConfirmActionSchema,
      table: z.string().trim().max(128).optional(),
      summary: z.string().trim().max(500).optional(),
      accessPassword: z.string().max(128).optional(),
      unlockToken: z.string().trim().max(256).optional(),
    }),
    (input) => {
      const { project } = deps.studio.runtime().getProjectDetail(input.projectId);
      assertStudioDatabaseUnlocked(project.workspacePath, {
        unlockToken: input.unlockToken,
        accessPassword: input.accessPassword,
      });
      return prepareStudioDatabaseConfirm(project.workspacePath, {
        target: input.target,
        action: input.action,
        ...(input.table !== undefined ? { table: input.table } : {}),
        ...(input.summary !== undefined ? { summary: input.summary } : {}),
      });
    },
  );

  // 31. 分页查询表数据（强制二次验证）
  register(
    'studio_query_database_rows',
    '分页查询 Studio 数据库指定表记录（强制要求先调 studio_prepare_database_confirm 获取 confirmId + confirmCode）',
    z.strictObject({
      projectId: Id,
      target: StudioDatabaseTargetSchema.default('test'),
      table: z.string().trim().min(1).max(128),
      page: z.number().int().min(1).max(10_000).default(1),
      pageSize: z.number().int().min(1).max(200).default(25),
      search: z.string().max(200).optional(),
      orderBy: z.string().max(128).optional(),
      orderDir: z.enum(['asc', 'desc']).default('asc'),
      confirmId: z.string().trim().min(1).max(128),
      confirmCode: z.string().trim().min(1).max(16),
      accessPassword: z.string().max(128).optional(),
      unlockToken: z.string().trim().max(256).optional(),
    }),
    (input) => {
      const { project } = deps.studio.runtime().getProjectDetail(input.projectId);
      assertStudioDatabaseUnlocked(project.workspacePath, {
        unlockToken: input.unlockToken,
        accessPassword: input.accessPassword,
      });
      consumeStudioDatabaseConfirm(
        project.workspacePath,
        { target: input.target, action: 'read', table: input.table },
        { confirmId: input.confirmId, confirmCode: input.confirmCode },
      );
      return listStudioDatabaseRows(project.workspacePath, input.table, {
        target: input.target,
        page: input.page,
        pageSize: input.pageSize,
        ...(input.search !== undefined ? { search: input.search } : {}),
        ...(input.orderBy !== undefined ? { orderBy: input.orderBy } : {}),
        orderDir: input.orderDir,
      });
    },
  );

  // 32. 新增表记录（强制二次验证）
  register(
    'studio_insert_database_row',
    '向 Studio 数据库指定表新增一条记录（强制二次验证 + 密码门禁）',
    z.strictObject({
      projectId: Id,
      target: StudioDatabaseTargetSchema.default('test'),
      table: z.string().trim().min(1).max(128),
      values: z.record(z.string(), z.unknown()),
      confirmId: z.string().trim().min(1).max(128),
      confirmCode: z.string().trim().min(1).max(16),
      accessPassword: z.string().max(128).optional(),
      unlockToken: z.string().trim().max(256).optional(),
    }),
    (input) => {
      const { project } = deps.studio.runtime().getProjectDetail(input.projectId);
      assertStudioDatabaseUnlocked(project.workspacePath, {
        unlockToken: input.unlockToken,
        accessPassword: input.accessPassword,
      });
      consumeStudioDatabaseConfirm(
        project.workspacePath,
        { target: input.target, action: 'create', table: input.table },
        { confirmId: input.confirmId, confirmCode: input.confirmCode },
      );
      return insertStudioDatabaseRow(project.workspacePath, input.table, {
        target: input.target,
        values: input.values,
      });
    },
  );

  // 33. 更新表记录（强制二次验证）
  register(
    'studio_update_database_row',
    '更新 Studio 数据库指定表记录（强制二次验证 + 密码门禁）',
    z.strictObject({
      projectId: Id,
      target: StudioDatabaseTargetSchema.default('test'),
      table: z.string().trim().min(1).max(128),
      match: z.record(z.string(), z.unknown()),
      values: z.record(z.string(), z.unknown()),
      confirmId: z.string().trim().min(1).max(128),
      confirmCode: z.string().trim().min(1).max(16),
      accessPassword: z.string().max(128).optional(),
      unlockToken: z.string().trim().max(256).optional(),
    }),
    (input) => {
      const { project } = deps.studio.runtime().getProjectDetail(input.projectId);
      assertStudioDatabaseUnlocked(project.workspacePath, {
        unlockToken: input.unlockToken,
        accessPassword: input.accessPassword,
      });
      consumeStudioDatabaseConfirm(
        project.workspacePath,
        { target: input.target, action: 'update', table: input.table },
        { confirmId: input.confirmId, confirmCode: input.confirmCode },
      );
      return updateStudioDatabaseRow(project.workspacePath, input.table, {
        target: input.target,
        match: input.match,
        values: input.values,
      });
    },
  );

  // 34. 删除表记录（强制二次验证）
  register(
    'studio_delete_database_row',
    '删除 Studio 数据库指定表记录（高危操作，强制二次验证 + 密码门禁）',
    z.strictObject({
      projectId: Id,
      target: StudioDatabaseTargetSchema.default('test'),
      table: z.string().trim().min(1).max(128),
      match: z.record(z.string(), z.unknown()),
      confirmId: z.string().trim().min(1).max(128),
      confirmCode: z.string().trim().min(1).max(16),
      accessPassword: z.string().max(128).optional(),
      unlockToken: z.string().trim().max(256).optional(),
    }),
    (input) => {
      const { project } = deps.studio.runtime().getProjectDetail(input.projectId);
      assertStudioDatabaseUnlocked(project.workspacePath, {
        unlockToken: input.unlockToken,
        accessPassword: input.accessPassword,
      });
      consumeStudioDatabaseConfirm(
        project.workspacePath,
        { target: input.target, action: 'delete', table: input.table },
        { confirmId: input.confirmId, confirmCode: input.confirmCode },
      );
      return deleteStudioDatabaseRow(project.workspacePath, input.table, {
        target: input.target,
        match: input.match,
      });
    },
  );

  // 35. 执行 SQL（强制二次验证）
  register(
    'studio_execute_database_sql',
    '在 Studio 数据库执行 SQL 语句（高危操作，强制二次验证 + 密码门禁；生产写入需 confirmWrite=true）',
    z.strictObject({
      projectId: Id,
      target: StudioDatabaseTargetSchema.default('test'),
      sql: z.string().trim().min(1).max(20_000),
      confirmWrite: z.boolean().optional(),
      confirmId: z.string().trim().min(1).max(128),
      confirmCode: z.string().trim().min(1).max(16),
      accessPassword: z.string().max(128).optional(),
      unlockToken: z.string().trim().max(256).optional(),
    }),
    (input) => {
      const { project } = deps.studio.runtime().getProjectDetail(input.projectId);
      assertStudioDatabaseUnlocked(project.workspacePath, {
        unlockToken: input.unlockToken,
        accessPassword: input.accessPassword,
      });
      consumeStudioDatabaseConfirm(
        project.workspacePath,
        { target: input.target, action: 'query' },
        { confirmId: input.confirmId, confirmCode: input.confirmCode },
      );
      return executeStudioDatabaseQuery(project.workspacePath, {
        target: input.target,
        sql: input.sql,
        ...(input.confirmWrite !== undefined ? { confirmWrite: input.confirmWrite } : {}),
      });
    },
  );

  // 36. 列出数据库备份
  register(
    'studio_list_database_backups',
    '列出 Studio 项目已保存的数据库备份快照记录（需密码门禁已解锁）',
    z.strictObject({
      projectId: Id,
      target: StudioDatabaseTargetSchema.optional(),
      accessPassword: z.string().max(128).optional(),
      unlockToken: z.string().trim().max(256).optional(),
    }),
    (input) => {
      const { project } = deps.studio.runtime().getProjectDetail(input.projectId);
      assertStudioDatabaseUnlocked(project.workspacePath, {
        unlockToken: input.unlockToken,
        accessPassword: input.accessPassword,
      });
      return listStudioDatabaseBackups(project.workspacePath, input.target);
    },
  );

  // 37. 一键备份数据库
  register(
    'studio_backup_database',
    '对 Studio 临时测试数据库或生产数据库创建一致性快照备份（WAL 安全，保存至 .daxe/backups/）',
    z.strictObject({
      projectId: Id,
      target: StudioDatabaseTargetSchema.default('test'),
      note: z.string().trim().max(200).optional(),
      accessPassword: z.string().max(128).optional(),
      unlockToken: z.string().trim().max(256).optional(),
    }),
    (input) => {
      const { project } = deps.studio.runtime().getProjectDetail(input.projectId);
      assertStudioDatabaseUnlocked(project.workspacePath, {
        unlockToken: input.unlockToken,
        accessPassword: input.accessPassword,
      });
      return createStudioDatabaseBackup(project.workspacePath, {
        target: input.target,
        ...(input.note !== undefined ? { note: input.note } : {}),
      });
    },
  );

  // 38. 删除数据库备份
  register(
    'studio_delete_database_backup',
    '删除指定的 Studio 数据库备份文件与记录',
    z.strictObject({
      projectId: Id,
      backupId: z.string().trim().min(1).max(128),
      accessPassword: z.string().max(128).optional(),
      unlockToken: z.string().trim().max(256).optional(),
    }),
    (input) => {
      const { project } = deps.studio.runtime().getProjectDetail(input.projectId);
      assertStudioDatabaseUnlocked(project.workspacePath, {
        unlockToken: input.unlockToken,
        accessPassword: input.accessPassword,
      });
      return deleteStudioDatabaseBackup(project.workspacePath, input.backupId);
    },
  );

  return names;
}
