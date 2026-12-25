import { z } from 'zod';
import { DaexApiError, type DaexClient } from './client.ts';
import type { McpTool, ToolContext } from './tools.ts';
import { richToolResult } from './tool-result.ts';

/**
 * Daxe Studio MCP 工具（TAN-11269）。
 *
 * 全部工具都只通过 Daex REST 控制面访问 Studio，不直接读写本机文件或启动进程：
 * - 只读查询由服务端 mcp-policy 风险表自动放行；
 * - 创建项目、保存模板、启停预览、核销批注与构建等写操作交给 mcp-policy 确认门禁。
 */

const Id = z.string().trim().min(1, 'ID 不能为空').max(128);
const ProjectType = z.enum(['web', 'app', 'game', 'server', 'ai', 'custom']);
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
const DiagnosticSeverity = z.enum(['error', 'warning', 'info']);
const DiagnosticSource = z.enum([
  'compiler',
  'typescript',
  'bundler',
  'runtime',
  'console',
  'network',
  'adapter',
  'bridge',
  'build',
]);
const AnnotationStatus = z.enum(['pending', 'in_progress', 'resolved', 'dismissed']);
const CaptureChannel = z.enum(['auto', 'desktop-native', 'playwright-headless']);
const DeployMode = z.enum(['local', 'ssh', 'custom']);
const RepoAuthType = z.enum(['system', 'token', 'ssh_key']);

const Slug = z
  .string()
  .trim()
  .min(1, 'slug 不能为空')
  .max(64, 'slug 不能超过 64 个字符')
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'slug 仅允许小写字母、数字和单个连字符');

const Viewport = z
  .object({
    width: z
      .number()
      .int('viewport.width 必须是整数')
      .min(1, 'viewport.width 必须大于 0')
      .max(8192),
    height: z
      .number()
      .int('viewport.height 必须是整数')
      .min(1, 'viewport.height 必须大于 0')
      .max(8192),
  })
  .strict()
  .refine((value) => value.width * value.height <= 16_777_216, '视口像素总量过大');

const CaptureRect = z
  .object({
    x: z.number().finite().min(0).max(16_384),
    y: z.number().finite().min(0).max(16_384),
    width: z.number().finite().positive().max(16_384),
    height: z.number().finite().positive().max(16_384),
  })
  .strict();

const LocateSessionSchema = z
  .object({
    projectId: Id.optional(),
    sessionId: Id.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!value.projectId && !value.sessionId) {
      ctx.addIssue({
        code: 'custom',
        path: ['projectId'],
        message: '必须提供 projectId 或 sessionId 之一',
      });
    }
  });

const SaveProjectAsTemplateSchema = z
  .object({
    projectId: Id.optional(),
    sourcePath: z.string().trim().min(1).max(1024).optional(),
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().max(2000).optional(),
    version: z.string().trim().min(1).max(64).optional(),
    projectType: ProjectType.optional(),
    visibility: TemplateVisibility.optional(),
    teamId: Id.optional(),
    tags: z.array(z.string().trim().min(1).max(40)).max(30).optional(),
    category: z.string().trim().min(1).max(64).optional(),
    changelog: z.string().max(4000).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!value.projectId && !value.sourcePath) {
      ctx.addIssue({
        code: 'custom',
        path: ['projectId'],
        message: '必须提供 projectId 或 sourcePath 之一',
      });
    }
  });

/** 所有工具入参 Zod schema：严格对象，拒绝未知字段。 */
const schemas = {
  studio_list_templates: z
    .object({
      projectType: ProjectType.optional(),
      sourceType: TemplateSourceType.optional(),
      visibility: TemplateVisibility.optional(),
      tag: z.string().trim().min(1).max(40).optional(),
      q: z.string().trim().max(120).optional(),
      sort: z.enum(['popular', 'recent', 'name']).optional(),
      limit: z.number().int().min(1).max(100).optional(),
      cursor: z.string().max(512).optional(),
      mine: z.boolean().optional(),
      status: TemplateStatus.optional(),
    })
    .strict(),

  studio_create_project: z
    .object({
      projectName: z.string().trim().min(1, 'projectName 不能为空').max(120),
      projectSlug: Slug.optional(),
      targetDir: z.string().trim().min(1, 'targetDir 不能为空').max(1024),
      templateId: z.string().trim().min(1, 'templateId 不能为空').max(128),
      version: z.string().trim().min(1).max(64).optional(),
      designPresetId: Slug.nullable().optional(),
      designMarkdown: z.string().trim().min(1, 'designMarkdown 不能为空').max(100_000).optional(),
      variables: z
        .record(
          z.string().min(1).max(64),
          z.union([z.string().max(10_000), z.boolean(), z.number().finite()]),
        )
        .optional(),
      packageManager: PackageManager.optional(),
      allowNonEmpty: z.boolean().optional(),
      checkEnv: z.boolean().optional(),
      initGit: z.boolean().optional(),
      installDeps: z.boolean().optional(),
      asyncInstall: z.boolean().optional(),
      daxeProjectId: Id.optional(),
      createDaxeProject: z.boolean().optional(),
      teamId: Id.optional(),
      description: z.string().max(2000).optional(),
      writeProjectMemory: z.boolean().optional(),
    })
    .strict()
    .superRefine((value, ctx) => {
      if (value.daxeProjectId && value.createDaxeProject) {
        ctx.addIssue({
          code: 'custom',
          path: ['createDaxeProject'],
          message: 'daxeProjectId 与 createDaxeProject 不能同时使用',
        });
      }
    }),

  studio_list_projects: z
    .object({
      projectId: Id.optional(),
      teamId: Id.optional(),
      projectType: ProjectType.optional(),
      q: z.string().trim().max(200).optional(),
      limit: z.number().int().min(1).max(500).optional(),
    })
    .strict(),

  studio_import_project: z
    .object({
      dirPath: z.string().trim().min(1, 'dirPath 不能为空').max(1024),
      name: z.string().trim().min(1).max(120).optional(),
      slug: Slug.optional(),
      defaultRoute: z
        .string()
        .trim()
        .min(1)
        .max(256)
        .refine((v) => v.startsWith('/'), 'defaultRoute 必须以 / 开头')
        .optional(),
      dryRun: z.boolean().optional(),
      overwriteConfig: z.boolean().optional(),
      designPresetId: Slug.nullable().optional(),
      createDesignFile: z.boolean().optional(),
      createRulesFile: z.boolean().optional(),
      daxeProjectId: Id.optional(),
      createDaxeProject: z.boolean().optional(),
      teamId: Id.optional(),
      writeProjectMemory: z.boolean().optional(),
    })
    .strict()
    .superRefine((value, ctx) => {
      if (value.daxeProjectId && value.createDaxeProject) {
        ctx.addIssue({
          code: 'custom',
          path: ['createDaxeProject'],
          message: 'daxeProjectId 与 createDaxeProject 不能同时使用',
        });
      }
    }),

  studio_get_project: z.object({ projectId: Id }).strict(),

  studio_delete_project: z.object({ projectId: Id }).strict(),

  studio_save_project_as_template: SaveProjectAsTemplateSchema,

  studio_check_env: z
    .object({
      minNodeVersion: z.string().trim().min(1).max(32).optional(),
      preferredPackageManager: PackageManager.optional(),
    })
    .strict(),

  studio_start_preview: z
    .object({
      projectId: Id,
      serviceId: z.string().trim().min(1).max(64).optional(),
      worktreeId: Id.nullable().optional(),
      targetDeviceId: z.string().trim().min(1).max(128).optional(),
      preferredPort: z.number().int().min(1).max(65535).optional(),
      idleTimeoutMs: z.number().int().min(100).max(86_400_000).optional(),
      forceRestart: z.boolean().optional(),
    })
    .strict(),

  studio_stop_preview: z
    .object({
      sessionId: Id.optional(),
      projectId: Id.optional(),
    })
    .strict()
    .superRefine((value, ctx) => {
      if (!value.sessionId && !value.projectId) {
        ctx.addIssue({
          code: 'custom',
          path: ['projectId'],
          message: '必须提供 projectId 或 sessionId 之一',
        });
      }
    }),

  studio_get_status: LocateSessionSchema,

  studio_get_errors: z
    .object({
      sessionId: Id.optional(),
      projectId: Id.optional(),
      severity: DiagnosticSeverity.optional(),
      source: DiagnosticSource.optional(),
      limit: z.number().int().min(1).max(200).optional(),
    })
    .strict()
    .superRefine((value, ctx) => {
      if (!value.sessionId && !value.projectId) {
        ctx.addIssue({
          code: 'custom',
          path: ['projectId'],
          message: '必须提供 projectId 或 sessionId 之一',
        });
      }
    }),

  studio_capture_preview: z
    .object({
      projectId: Id.optional(),
      sessionId: Id.optional(),
      url: z.string().trim().min(1).max(4096).optional(),
      viewport: Viewport.optional(),
      fullPage: z.boolean().optional(),
      selector: z.string().trim().min(1).max(2000).optional(),
      rect: CaptureRect.optional(),
      timeoutMs: z.number().int().min(500).max(60_000).optional(),
      channel: CaptureChannel.optional(),
      ttlMs: z.number().int().min(1_000).max(86_400_000).optional(),
      includeImage: z.boolean().optional(),
    })
    .strict()
    .superRefine((value, ctx) => {
      if (!value.projectId && !value.sessionId) {
        ctx.addIssue({
          code: 'custom',
          path: ['projectId'],
          message: '必须提供 projectId 或 sessionId 之一',
        });
      }
    }),

  studio_list_annotations: z
    .object({
      projectId: Id,
      status: AnnotationStatus.optional(),
      route: z.string().trim().max(512).optional(),
      sessionId: Id.optional(),
      limit: z.number().int().min(1).max(500).optional(),
    })
    .strict(),

  studio_resolve_annotation: z
    .object({
      annotationId: Id,
      status: z.enum(['resolved', 'dismissed']).optional(),
      resolutionNote: z.string().trim().min(1).max(4000).optional(),
      resolvedBy: Id.optional(),
    })
    .strict(),

  studio_build_project: z
    .object({
      projectId: Id,
      serviceId: z.string().trim().min(1).max(64).optional(),
    })
    .strict(),

  studio_get_deploy_config: z.object({ projectId: Id }).strict(),

  studio_configure_deploy: z
    .object({
      projectId: Id,
      mode: DeployMode.optional(),
      buildBeforeDeploy: z.boolean().optional(),
      buildCommand: z.string().trim().max(240).optional(),
      outputDir: z.string().trim().min(1).max(240).optional(),
      local: z
        .object({
          host: z.string().trim().min(1).max(64).optional(),
          port: z.number().int().min(0).max(65535).optional(),
          exportDir: z.string().trim().max(512).optional(),
        })
        .strict()
        .optional(),
      ssh: z
        .object({
          host: z.string().trim().max(255).optional(),
          port: z.number().int().min(1).max(65535).optional(),
          username: z.string().trim().max(120).optional(),
          remotePath: z.string().trim().max(512).optional(),
          privateKeyPath: z.string().trim().max(512).optional(),
          postDeployCommand: z.string().trim().max(500).optional(),
          publicUrl: z.string().trim().max(512).optional(),
        })
        .strict()
        .optional(),
      custom: z
        .object({
          command: z.string().trim().max(600).optional(),
          publicUrl: z.string().trim().max(512).optional(),
        })
        .strict()
        .optional(),
      testConnection: z.boolean().optional(),
    })
    .strict(),

  studio_test_deploy: z
    .object({
      projectId: Id,
      overrideConfig: z.record(z.string(), z.unknown()).optional(),
    })
    .strict(),

  studio_run_deploy: z
    .object({
      projectId: Id,
      mode: DeployMode.optional(),
      skipBuild: z.boolean().optional(),
    })
    .strict(),

  studio_stop_deploy: z.object({ projectId: Id }).strict(),

  studio_get_repo_status: z.object({ projectId: Id }).strict(),

  studio_configure_repo: z
    .object({
      projectId: Id,
      remoteName: z.string().trim().min(1).max(64).optional(),
      remoteUrl: z.string().trim().max(1024),
      branch: z.string().trim().min(1).max(120).optional(),
      userName: z.string().trim().max(120).optional(),
      userEmail: z.string().trim().max(160).optional(),
      defaultCommitMessage: z.string().trim().max(240).optional(),
      authType: RepoAuthType.optional(),
      authUsername: z.string().trim().max(160).optional(),
      authToken: z.string().trim().max(512).optional(),
      clearAuthToken: z.boolean().optional(),
      sshKeyPath: z.string().trim().max(512).optional(),
      switchBranch: z.boolean().optional(),
      initIfMissing: z.boolean().optional(),
    })
    .strict(),

  studio_push_repo: z
    .object({
      projectId: Id,
      commitMessage: z.string().trim().max(300).optional(),
      remoteName: z.string().trim().min(1).max(64).optional(),
      branch: z.string().trim().min(1).max(120).optional(),
      autoCommit: z.boolean().optional(),
      setUpstream: z.boolean().optional(),
    })
    .strict(),

  studio_get_database_config: z
    .object({
      projectId: Id,
      unlockToken: z.string().trim().max(256).optional(),
    })
    .strict(),

  studio_configure_database: z
    .object({
      projectId: Id,
      activeTarget: z.enum(['test', 'production']).optional(),
      production: z.record(z.string(), z.unknown()).optional(),
      unlockToken: z.string().trim().max(256).optional(),
    })
    .strict(),

  studio_test_database: z
    .object({
      projectId: Id,
      production: z.record(z.string(), z.unknown()).optional(),
      unlockToken: z.string().trim().max(256).optional(),
    })
    .strict(),

  studio_init_test_database: z
    .object({
      projectId: Id,
      reset: z.boolean().optional(),
      seed: z.boolean().optional(),
      unlockToken: z.string().trim().max(256).optional(),
    })
    .strict(),

  studio_list_database_tables: z
    .object({
      projectId: Id,
      target: z.enum(['test', 'production']).optional(),
      unlockToken: z.string().trim().max(256).optional(),
    })
    .strict(),

  studio_prepare_database_confirm: z
    .object({
      projectId: Id,
      target: z.enum(['test', 'production']).optional(),
      action: z.enum(['read', 'create', 'update', 'delete', 'query']),
      table: z.string().trim().max(128).optional(),
      summary: z.string().trim().max(500).optional(),
      unlockToken: z.string().trim().max(256).optional(),
    })
    .strict(),

  studio_query_database_rows: z
    .object({
      projectId: Id,
      target: z.enum(['test', 'production']).optional(),
      table: z.string().trim().min(1).max(128),
      page: z.number().int().min(1).max(10_000).optional(),
      pageSize: z.number().int().min(1).max(200).optional(),
      search: z.string().max(200).optional(),
      orderBy: z.string().max(128).optional(),
      orderDir: z.enum(['asc', 'desc']).optional(),
      confirmId: z.string().trim().min(1).max(128),
      confirmCode: z.string().trim().min(1).max(16),
      unlockToken: z.string().trim().max(256).optional(),
    })
    .strict(),

  studio_insert_database_row: z
    .object({
      projectId: Id,
      target: z.enum(['test', 'production']).optional(),
      table: z.string().trim().min(1).max(128),
      values: z.record(z.string(), z.unknown()),
      confirmId: z.string().trim().min(1).max(128),
      confirmCode: z.string().trim().min(1).max(16),
      unlockToken: z.string().trim().max(256).optional(),
    })
    .strict(),

  studio_update_database_row: z
    .object({
      projectId: Id,
      target: z.enum(['test', 'production']).optional(),
      table: z.string().trim().min(1).max(128),
      match: z.record(z.string(), z.unknown()),
      values: z.record(z.string(), z.unknown()),
      confirmId: z.string().trim().min(1).max(128),
      confirmCode: z.string().trim().min(1).max(16),
      unlockToken: z.string().trim().max(256).optional(),
    })
    .strict(),

  studio_delete_database_row: z
    .object({
      projectId: Id,
      target: z.enum(['test', 'production']).optional(),
      table: z.string().trim().min(1).max(128),
      match: z.record(z.string(), z.unknown()),
      confirmId: z.string().trim().min(1).max(128),
      confirmCode: z.string().trim().min(1).max(16),
      unlockToken: z.string().trim().max(256).optional(),
    })
    .strict(),

  studio_execute_database_sql: z
    .object({
      projectId: Id,
      target: z.enum(['test', 'production']).optional(),
      sql: z.string().trim().min(1).max(20_000),
      confirmWrite: z.boolean().optional(),
      confirmId: z.string().trim().min(1).max(128),
      confirmCode: z.string().trim().min(1).max(16),
      unlockToken: z.string().trim().max(256).optional(),
    })
    .strict(),

  studio_list_database_backups: z
    .object({
      projectId: Id,
      target: z.enum(['test', 'production']).optional(),
      unlockToken: z.string().trim().max(256).optional(),
    })
    .strict(),

  studio_backup_database: z
    .object({
      projectId: Id,
      target: z.enum(['test', 'production']).optional(),
      note: z.string().trim().max(200).optional(),
      unlockToken: z.string().trim().max(256).optional(),
    })
    .strict(),

  studio_delete_database_backup: z
    .object({
      projectId: Id,
      backupId: z.string().trim().min(1).max(128),
      unlockToken: z.string().trim().max(256).optional(),
    })
    .strict(),
} as const;

function dbHeaders(input: {
  unlockToken?: string;
  confirmId?: string;
  confirmCode?: string;
}): Record<string, string> | undefined {
  const headers: Record<string, string> = {};
  if (input.unlockToken) headers['x-studio-db-token'] = input.unlockToken;
  if (input.confirmId) headers['x-studio-db-confirm-id'] = input.confirmId;
  if (input.confirmCode) headers['x-studio-db-confirm-code'] = input.confirmCode;
  return Object.keys(headers).length > 0 ? headers : undefined;
}

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

function studioTool<T>(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[],
  schema: z.ZodType<T>,
  handler: (input: T, ctx: ToolContext) => Promise<unknown>,
): McpTool {
  return {
    name,
    description,
    inputSchema: objectSchema(properties, required),
    parse: (input) => schema.parse(input),
    handler: (input, ctx) => handler(schema.parse(input), ctx),
  };
}

const str = (description: string) => ({ type: 'string', description });
const num = (description: string) => ({ type: 'number', description });
const bool = (description: string) => ({ type: 'boolean', description });
const enumOf = (values: readonly string[], description: string) => ({
  type: 'string',
  enum: [...values],
  description,
});

interface PreviewTargetRef {
  url?: string;
  route?: string;
  capabilities?: { supportsHmr?: boolean } & Record<string, unknown>;
  [key: string]: unknown;
}

interface StudioSessionDetailRef {
  session?: { id?: string; phase?: string } & Record<string, unknown>;
  status?: {
    sessionId?: string;
    phase?: string;
    previewTarget?: PreviewTargetRef | null;
  } & Record<string, unknown>;
  previewTarget?: PreviewTargetRef | null;
}

interface WorkspaceFileRef {
  path?: string;
  sizeBytes?: number;
  truncated?: boolean;
  content?: string | null;
}

interface StudioProjectDetailRef {
  project?: Record<string, unknown>;
  config?: {
    services?: Array<{
      id?: string;
      adapter?: string;
      commands?: Record<string, string>;
    }>;
  } | null;
  configError?: string;
  sessions?: unknown[];
  activeSessions?: Array<{
    sessionId?: string;
    phase?: string;
    previewTarget?: PreviewTargetRef | null;
  }>;
}

function sessionIdOf(detail: StudioSessionDetailRef | null | undefined): string | undefined {
  const id = detail?.session?.id ?? detail?.status?.sessionId;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

function previewTargetOf(
  detail: StudioSessionDetailRef | null | undefined,
): PreviewTargetRef | null {
  return detail?.previewTarget ?? detail?.status?.previewTarget ?? null;
}

function phaseOf(detail: StudioSessionDetailRef | null | undefined): string | null {
  const phase = detail?.status?.phase ?? detail?.session?.phase;
  return typeof phase === 'string' ? phase : null;
}

function deriveSessionReadiness(detail: StudioSessionDetailRef | null | undefined): {
  phase: string | null;
  ready: boolean;
  hmrReady: boolean;
  previewTarget: PreviewTargetRef | null;
} {
  const phase = phaseOf(detail);
  const previewTarget = previewTargetOf(detail);
  const ready = phase === 'ready';
  return {
    phase,
    ready,
    hmrReady: ready && previewTarget?.capabilities?.supportsHmr === true,
    previewTarget,
  };
}

async function resolveSession(
  client: DaexClient,
  input: { projectId?: string; sessionId?: string },
): Promise<{ sessionId: string; detail: StudioSessionDetailRef | null }> {
  if (input.sessionId) return { sessionId: input.sessionId, detail: null };
  if (!input.projectId) throw new Error('必须提供 projectId 或 sessionId 之一');

  const listSessions = async (activeOnly: boolean) =>
    (
      await client.request<{ items?: StudioSessionDetailRef[] }>('/api/studio/sessions', {
        query: {
          studioProjectId: input.projectId,
          ...(activeOnly ? { activeOnly: true } : {}),
          limit: 50,
        },
      })
    ).items ?? [];

  let items = await listSessions(true);
  if (items.length === 0) items = await listSessions(false);
  const chosen = items.find((item) => phaseOf(item) === 'ready') ?? items[0];
  const sessionId = sessionIdOf(chosen);
  if (!sessionId) {
    throw new Error(`项目 ${input.projectId} 没有可用的预览会话，请先调用 studio_start_preview`);
  }
  return { sessionId, detail: chosen ?? null };
}

function summarizeMarkdown(file: WorkspaceFileRef | null, path: string, maxChars: number) {
  if (!file) return { path, exists: false };
  const content = typeof file.content === 'string' ? file.content : '';
  return {
    path: file.path ?? path,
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
}

async function readWorkspaceFileIfPresent(
  client: DaexClient,
  projectId: string,
  path: string,
): Promise<WorkspaceFileRef | null> {
  try {
    return await client.request<WorkspaceFileRef>(
      `/api/studio/projects/${encodeURIComponent(projectId)}/files/content`,
      { query: { path, maxBytes: 64 * 1024 } },
    );
  } catch (error) {
    if (error instanceof DaexApiError && error.status === 404) return null;
    throw error;
  }
}

export const studioTools: McpTool[] = [
  studioTool(
    'studio_list_templates',
    '列出 Daxe Studio 模板（按项目类型、来源/官方/自定义/外部市场、可见范围、标签、关键字检索）',
    {
      projectType: enumOf(['web', 'app', 'game', 'server', 'ai', 'custom'], '项目类型'),
      sourceType: enumOf(
        ['builtin', 'upload_zip', 'local_project', 'git_repo', 'registry_remote'],
        '模板来源：builtin=官方内置，upload_zip/local_project/git_repo=自定义，registry_remote=外部市场',
      ),
      visibility: enumOf(['private', 'team', 'public'], '可见范围'),
      tag: str('标签（完全匹配，忽略大小写）'),
      q: str('关键字（匹配名称/描述/标签/作者）'),
      sort: enumOf(['popular', 'recent', 'name'], '排序方式'),
      limit: num('返回条数，1-100，默认 50'),
      cursor: str('分页游标（上一页返回的 nextCursor）'),
      mine: bool('仅返回当前用户创建的模板'),
      status: enumOf(['draft', 'published', 'archived', 'disabled'], '模板状态'),
    },
    [],
    schemas.studio_list_templates,
    (input, { client }) => {
      const { mine, ...rest } = input;
      return client.request('/api/studio/templates', {
        query: { ...rest, ...(mine === undefined ? {} : { mine: mine ? '1' : '0' }) },
      });
    },
  ),

  studioTool(
    'studio_create_project',
    '基于模板创建 Studio 项目（可选传入自定义 DESIGN.md），创建后自动注册为可预览的 Studio 项目',
    {
      projectName: str('项目名称'),
      projectSlug: str('项目 slug（小写字母/数字/连字符）'),
      targetDir: str('目标目录路径（由服务端校验）'),
      templateId: str('模板 ID（见 studio_list_templates）'),
      version: str('模板版本'),
      designPresetId: str('视觉风格预设 ID 或 null'),
      designMarkdown: str('可选：写入 .daxe/DESIGN.md 的 Markdown 视觉规范'),
      variables: { type: 'object', description: '模板变量键值（字符串/布尔/数字）' },
      packageManager: enumOf(['pnpm', 'npm', 'yarn', 'bun', 'none', 'custom'], '包管理器'),
      allowNonEmpty: bool('是否允许目标目录非空'),
      checkEnv: bool('是否检查运行环境（默认 true）'),
      initGit: bool('是否初始化 Git 仓库（默认 true）'),
      installDeps: bool('是否安装依赖（默认 false）'),
      asyncInstall: bool('是否异步安装依赖'),
      daxeProjectId: str('关联已有 Daxe 项目 ID'),
      createDaxeProject: bool('是否创建 Daxe 项目'),
      teamId: str('团队 ID'),
      description: str('项目描述'),
      writeProjectMemory: bool('是否写入初始项目记忆'),
    },
    ['projectName', 'targetDir', 'templateId'],
    schemas.studio_create_project,
    async (input, { client }) => {
      const scaffold = await client.request<{
        targetDir?: string;
        daxeProject?: { projectId?: string } | null;
        [key: string]: unknown;
      }>('/api/studio/projects/from-template', {
        method: 'POST',
        body: input,
        idempotent: true,
      });
      const workspacePath =
        typeof scaffold.targetDir === 'string' && scaffold.targetDir.length > 0
          ? scaffold.targetDir
          : input.targetDir;
      const projectId = input.daxeProjectId ?? scaffold.daxeProject?.projectId;
      const studioProject = await client.request<Record<string, unknown>>('/api/studio/projects', {
        method: 'POST',
        body: {
          workspacePath,
          name: input.projectName,
          ...(input.projectSlug ? { slug: input.projectSlug } : {}),
          ...(projectId ? { projectId } : {}),
          ...(input.teamId ? { teamId: input.teamId } : {}),
          upsert: true,
        },
      });
      return { ...scaffold, studioProject };
    },
  ),

  studioTool(
    'studio_list_projects',
    '列出 Daxe Studio 中已创建或已导入的项目列表（含路径、适配器与活跃预览会话）',
    {
      projectId: str('按关联 Daxe 项目 ID 过滤'),
      teamId: str('按团队 ID 过滤'),
      projectType: enumOf(['web', 'app', 'game', 'server', 'ai', 'custom'], '项目类型'),
      q: str('按名称/路径关键字搜索'),
      limit: num('返回条数，1-500'),
    },
    [],
    schemas.studio_list_projects,
    async (input, { client }) => {
      const res = await client.request<{ items?: unknown[] }>('/api/studio/projects', {
        query: input,
      });
      return { ...res, total: res.items?.length ?? 0 };
    },
  ),

  studioTool(
    'studio_import_project',
    '导入本地已有项目目录到 Daxe Studio：自动探测框架结构并无损生成 .daxe/project.yaml，非 dryRun 时自动注册到 Studio 项目列表',
    {
      dirPath: str('本地已有项目的绝对目录路径'),
      name: str('自定义项目名称（默认取 package.json name 或目录名）'),
      slug: str('项目 slug（小写字母/数字/连字符）'),
      defaultRoute: str('可选：默认预览路由（必须以 / 开头，例如 /#/admin/users）'),
      dryRun: bool('是否仅探测而不落盘和注册（默认 false）'),
      overwriteConfig: bool('若目录已存在 .daxe/project.yaml 是否覆盖（默认 false）'),
      designPresetId: str('可选视觉风格预设 ID 或 null'),
      createDesignFile: bool('不存在时是否生成 .daxe/DESIGN.md（默认 true）'),
      createRulesFile: bool('不存在时是否生成 .daxe/rules.md（默认 true）'),
      daxeProjectId: str('关联已有 Daxe 项目 ID'),
      createDaxeProject: bool('是否同步创建 Daxe 项目'),
      teamId: str('团队 ID'),
      writeProjectMemory: bool('是否写入初始项目记忆'),
    },
    ['dirPath'],
    schemas.studio_import_project,
    async (input, { client }) => {
      const imported = await client.request<{
        dirPath?: string;
        detected?: { adapter?: string };
        config?: { project?: { name?: string; slug?: string; type?: string } };
        daxeProject?: { projectId?: string } | null;
        [key: string]: unknown;
      }>('/api/studio/projects/import', {
        method: 'POST',
        body: input,
        idempotent: true,
      });
      if (input.dryRun) {
        return { ...imported, studioProject: null };
      }
      const workspacePath =
        typeof imported.dirPath === 'string' && imported.dirPath.length > 0
          ? imported.dirPath
          : input.dirPath;
      const projectId = input.daxeProjectId ?? imported.daxeProject?.projectId;
      const studioProject = await client.request<Record<string, unknown>>('/api/studio/projects', {
        method: 'POST',
        body: {
          workspacePath,
          ...(input.name ?? imported.config?.project?.name
            ? { name: input.name ?? imported.config?.project?.name }
            : {}),
          ...(input.slug ?? imported.config?.project?.slug
            ? { slug: input.slug ?? imported.config?.project?.slug }
            : {}),
          ...(projectId ? { projectId } : {}),
          ...(input.teamId ? { teamId: input.teamId } : {}),
          ...(imported.config?.project?.type ? { projectType: imported.config.project.type } : {}),
          ...(imported.detected?.adapter ? { adapterId: imported.detected.adapter } : {}),
          upsert: true,
        },
      });
      return { ...imported, studioProject };
    },
  ),

  studioTool(
    'studio_get_project',
    '读取 Studio 项目详情：.daxe/project.yaml（解析配置与脚本）、DESIGN.md 摘要、rules.md 摘要及会话',
    { projectId: str('Studio 项目 ID') },
    ['projectId'],
    schemas.studio_get_project,
    async (input, { client }) => {
      const detail = await client.request<StudioProjectDetailRef>(
        `/api/studio/projects/${encodeURIComponent(input.projectId)}`,
      );
      const [projectYaml, designFile, rulesFile] = await Promise.all([
        readWorkspaceFileIfPresent(client, input.projectId, '.daxe/project.yaml'),
        readWorkspaceFileIfPresent(client, input.projectId, '.daxe/DESIGN.md'),
        readWorkspaceFileIfPresent(client, input.projectId, '.daxe/rules.md'),
      ]);
      const primaryService = detail.config?.services?.[0];
      return {
        project: detail.project ?? null,
        config: detail.config ?? null,
        ...(detail.configError ? { configError: detail.configError } : {}),
        scripts: primaryService?.commands ?? {},
        projectYaml: {
          path: '.daxe/project.yaml',
          exists: Boolean(projectYaml),
          content: projectYaml?.content ?? null,
        },
        design: summarizeMarkdown(designFile, '.daxe/DESIGN.md', 1600),
        rules: summarizeMarkdown(rulesFile, '.daxe/rules.md', 1200),
        sessions: detail.sessions ?? [],
        activeSessions: detail.activeSessions ?? [],
      };
    },
  ),

  studioTool(
    'studio_delete_project',
    '从 Daxe Studio 列表中移除项目注册（不会删除本地磁盘源码文件）',
    { projectId: str('Studio 项目 ID') },
    ['projectId'],
    schemas.studio_delete_project,
    async (input, { client }) => {
      await client.request(`/api/studio/projects/${encodeURIComponent(input.projectId)}`, {
        method: 'DELETE',
      });
      return { deleted: true, projectId: input.projectId };
    },
  ),

  studioTool(
    'studio_save_project_as_template',
    '将 Studio 项目沉淀为可复用模板（复用 S9 模板市场 /from-project 接口）',
    {
      projectId: str('Studio 项目 ID'),
      sourcePath: str('或直接指定本地项目目录'),
      name: str('模板名称'),
      description: str('模板描述'),
      version: str('模板版本'),
      projectType: enumOf(['web', 'app', 'game', 'server', 'ai', 'custom'], '项目类型'),
      visibility: enumOf(['private', 'team', 'public'], '可见范围'),
      teamId: str('团队 ID'),
      tags: { type: 'array', items: { type: 'string' }, description: '标签列表' },
      category: str('模板分类'),
      changelog: str('版本变更说明'),
    },
    [],
    schemas.studio_save_project_as_template,
    (input, { client }) => {
      const { projectId, ...rest } = input;
      return client.request('/api/studio/templates/from-project', {
        method: 'POST',
        body: { ...rest, ...(projectId ? { studioProjectId: projectId } : {}) },
        idempotent: true,
      });
    },
  ),

  studioTool(
    'studio_check_env',
    '检查 Daxe Studio 运行环境（Node、包管理器、Git 可用性与版本）',
    {
      minNodeVersion: str('最低 Node 版本要求（如 >=20.0.0）'),
      preferredPackageManager: enumOf(
        ['pnpm', 'npm', 'yarn', 'bun', 'none', 'custom'],
        '首选包管理器',
      ),
    },
    [],
    schemas.studio_check_env,
    (input, { client }) => client.request('/api/studio/env/check', { method: 'POST', body: input }),
  ),

  studioTool(
    'studio_start_preview',
    '启动（或复用）Studio 预览会话和隔离代理，返回 sessionId 与 previewTarget.url',
    {
      projectId: str('Studio 项目 ID'),
      serviceId: str('服务 ID'),
      worktreeId: str('工作树 ID 或 null'),
      targetDeviceId: str('目标设备 ID，默认 local'),
      preferredPort: num('首选上游端口'),
      idleTimeoutMs: num('空闲休眠毫秒数'),
      forceRestart: bool('是否忽略已运行会话强制重启'),
    },
    ['projectId'],
    schemas.studio_start_preview,
    (input, { client }) => {
      const { projectId, ...body } = input;
      return client.request(
        `/api/studio/projects/${encodeURIComponent(projectId)}/sessions/start`,
        { method: 'POST', body, idempotent: true },
      );
    },
  ),

  studioTool(
    'studio_stop_preview',
    '停止 Studio 预览会话并回收进程树与端口；可按 sessionId 停止单个，或按 projectId 停止全部活跃会话',
    {
      sessionId: str('预览会话 ID'),
      projectId: str('Studio 项目 ID（停止该项目全部活跃预览）'),
    },
    [],
    schemas.studio_stop_preview,
    async (input, { client }) => {
      if (input.sessionId) {
        return client.request(`/api/studio/sessions/${encodeURIComponent(input.sessionId)}/stop`, {
          method: 'POST',
          idempotent: true,
        });
      }
      if (!input.projectId) throw new Error('必须提供 projectId 或 sessionId 之一');
      const list = await client.request<{ items?: StudioSessionDetailRef[] }>(
        '/api/studio/sessions',
        {
          query: { studioProjectId: input.projectId, activeOnly: true, limit: 100 },
        },
      );
      const sessionIds = [
        ...new Set(
          (list.items ?? [])
            .map((item) => sessionIdOf(item))
            .filter((id): id is string => typeof id === 'string'),
        ),
      ];
      const stopped: unknown[] = [];
      for (const sessionId of sessionIds) {
        stopped.push(
          await client.request(`/api/studio/sessions/${encodeURIComponent(sessionId)}/stop`, {
            method: 'POST',
            idempotencyKey: `studio-stop:${sessionId}`,
          }),
        );
      }
      return { projectId: input.projectId, stoppedCount: stopped.length, stopped };
    },
  ),

  studioTool(
    'studio_get_status',
    '读取 Studio 项目或预览会话状态（phase、HMR 是否就绪、previewTarget 与错误数）',
    {
      projectId: str('Studio 项目 ID'),
      sessionId: str('预览会话 ID'),
    },
    [],
    schemas.studio_get_status,
    async (input, { client }) => {
      if (input.sessionId) {
        const detail = await client.request<StudioSessionDetailRef>(
          `/api/studio/sessions/${encodeURIComponent(input.sessionId)}`,
        );
        return { ...detail, sessionId: input.sessionId, ...deriveSessionReadiness(detail) };
      }
      if (!input.projectId) throw new Error('必须提供 projectId 或 sessionId 之一');
      const detail = await client.request<StudioProjectDetailRef>(
        `/api/studio/projects/${encodeURIComponent(input.projectId)}`,
      );
      const activeSessions = detail.activeSessions ?? [];
      const ready = activeSessions.find((item) => item.phase === 'ready') ?? activeSessions[0];
      return {
        projectId: input.projectId,
        project: detail.project ?? null,
        config: detail.config ?? null,
        ...(detail.configError ? { configError: detail.configError } : {}),
        phase: typeof ready?.phase === 'string' ? ready.phase : null,
        ready: activeSessions.some((item) => item.phase === 'ready'),
        hmrReady: activeSessions.some(
          (item) =>
            item.phase === 'ready' && item.previewTarget?.capabilities?.supportsHmr === true,
        ),
        previewTarget: ready?.previewTarget ?? null,
        sessionId: ready?.sessionId ?? null,
        activeSessions,
        sessions: detail.sessions ?? [],
      };
    },
  ),

  studioTool(
    'studio_get_errors',
    '读取 Studio 预览会话的聚合诊断错误（编译/类型/打包/运行时/控制台/网络/构建），默认返回全部级别',
    {
      sessionId: str('预览会话 ID'),
      projectId: str('Studio 项目 ID（自动选取该项目的活跃或最近会话）'),
      severity: enumOf(['error', 'warning', 'info'], '只返回指定级别'),
      source: enumOf(
        [
          'compiler',
          'typescript',
          'bundler',
          'runtime',
          'console',
          'network',
          'adapter',
          'bridge',
          'build',
        ],
        '只返回指定来源',
      ),
      limit: num('返回条数，1-200，默认 100'),
    },
    [],
    schemas.studio_get_errors,
    async (input, { client }) => {
      const { sessionId: resolvedSessionId } = await resolveSession(client, input);
      const raw = await client.request<{
        sessionId?: string;
        items?: Array<{ source?: string; severity?: string; [key: string]: unknown }>;
        errorCount?: number;
        warningCount?: number;
      }>(`/api/studio/sessions/${encodeURIComponent(resolvedSessionId)}/diagnostics`, {
        query: {
          ...(input.severity ? { severity: input.severity } : {}),
          ...(input.source ? { source: input.source } : {}),
        },
      });
      const items = raw.items ?? [];
      const limit = input.limit ?? 100;
      const bySource: Record<string, number> = {};
      for (const item of items) {
        const source = typeof item.source === 'string' ? item.source : 'unknown';
        bySource[source] = (bySource[source] ?? 0) + 1;
      }
      return {
        sessionId: raw.sessionId ?? resolvedSessionId,
        errorCount: raw.errorCount ?? 0,
        warningCount: raw.warningCount ?? 0,
        total: items.length,
        bySource,
        items: items.slice(0, limit),
        truncated: items.length > limit,
      };
    },
  ),

  studioTool(
    'studio_capture_preview',
    '截取 Studio 预览页面（桌面原生或 Playwright 无头）。返回元数据，并默认附带可直接查看的 PNG image content 做视觉自检',
    {
      projectId: str('Studio 项目 ID（自动选取活跃会话）'),
      sessionId: str('预览会话 ID'),
      url: str('可选：覆盖要截图的预览 URL（默认使用会话 previewTarget.url）'),
      viewport: {
        type: 'object',
        properties: {
          width: { type: 'number', description: '视口宽度像素' },
          height: { type: 'number', description: '视口高度像素' },
        },
        required: ['width', 'height'],
        additionalProperties: false,
        description: '截图视口，默认 1280x720',
      },
      fullPage: bool('是否截整页'),
      selector: str('CSS 选择器（只截元素）'),
      rect: {
        type: 'object',
        description: '桌面原生区域截图的窗口内矩形',
        properties: {
          x: { type: 'number' },
          y: { type: 'number' },
          width: { type: 'number' },
          height: { type: 'number' },
        },
        required: ['x', 'y', 'width', 'height'],
        additionalProperties: false,
      },
      timeoutMs: num('截图超时毫秒（500-60000）'),
      channel: enumOf(
        ['auto', 'desktop-native', 'playwright-headless'],
        '截图通道：auto 有 rect 时先桌面原生再降级 Playwright',
      ),
      ttlMs: num('截图资产有效期毫秒（1000-86400000）'),
      includeImage: bool('是否附带 PNG image content（默认 true）'),
    },
    [],
    schemas.studio_capture_preview,
    async (input, { client }) => {
      const { sessionId: resolvedSessionId, detail } = await resolveSession(client, input);
      const sessionDetail =
        detail ??
        (await client.request<StudioSessionDetailRef>(
          `/api/studio/sessions/${encodeURIComponent(resolvedSessionId)}`,
        ));
      const previewUrl = input.url ?? previewTargetOf(sessionDetail)?.url;
      if (!previewUrl) {
        throw new Error(
          `会话 ${resolvedSessionId} 没有可用的预览地址，请先调用 studio_start_preview 或显式传入 url`,
        );
      }
      const captureBody: Record<string, unknown> = { url: previewUrl };
      if (input.viewport) captureBody['viewport'] = input.viewport;
      if (input.fullPage !== undefined) captureBody['fullPage'] = input.fullPage;
      if (input.selector) captureBody['selector'] = input.selector;
      if (input.rect) captureBody['rect'] = input.rect;
      if (input.timeoutMs !== undefined) captureBody['timeoutMs'] = input.timeoutMs;
      if (input.channel) captureBody['channel'] = input.channel;
      if (input.ttlMs !== undefined) captureBody['ttlMs'] = input.ttlMs;
      const meta = await client.request<{
        assetId?: string;
        url?: string;
        mimeType?: string;
        [key: string]: unknown;
      }>(`/api/studio/sessions/${encodeURIComponent(resolvedSessionId)}/screenshots/capture`, {
        method: 'POST',
        body: captureBody,
        idempotent: true,
      });
      if (input.includeImage === false) return meta;
      const assetPath =
        meta.url ??
        (meta.assetId
          ? `/api/studio/sessions/${encodeURIComponent(resolvedSessionId)}/screenshots/${encodeURIComponent(meta.assetId)}`
          : undefined);
      if (!assetPath) throw new Error('截图接口未返回可读取的资产地址');
      const binary = await client.requestBinary(assetPath);
      return richToolResult(meta, [
        { type: 'text', text: JSON.stringify(meta, null, 2) },
        {
          type: 'image',
          data: Buffer.from(binary.data).toString('base64'),
          mimeType: binary.mimeType ?? meta.mimeType ?? 'image/png',
        },
      ]);
    },
  ),

  studioTool(
    'studio_list_annotations',
    '读取 Studio 页面元素批注队列（AI 修改前先拉取 pending 批注）',
    {
      projectId: str('Studio 项目 ID'),
      status: enumOf(['pending', 'in_progress', 'resolved', 'dismissed'], '批注状态'),
      route: str('页面路由（如 /pricing）'),
      sessionId: str('预览会话 ID'),
      limit: num('返回条数，1-500'),
    },
    ['projectId'],
    schemas.studio_list_annotations,
    async (input, { client }) => {
      const { projectId, ...query } = input;
      const result = await client.request<{ items?: unknown[] }>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/annotations`,
        { query },
      );
      return { ...result, total: result.items?.length ?? 0 };
    },
  ),

  studioTool(
    'studio_resolve_annotation',
    '核销 Studio 页面批注（默认标记为 resolved，可写核销说明）',
    {
      annotationId: str('批注 ID'),
      status: enumOf(['resolved', 'dismissed'], '目标状态，默认 resolved'),
      resolutionNote: str('核销说明（改了什么、如何验证）'),
      resolvedBy: str('核销者 ID'),
    },
    ['annotationId'],
    schemas.studio_resolve_annotation,
    (input, { client }) => {
      const body = {
        status: input.status ?? 'resolved',
        ...(input.resolutionNote !== undefined ? { resolutionNote: input.resolutionNote } : {}),
        ...(input.resolvedBy !== undefined
          ? { resolvedBy: input.resolvedBy }
          : process.env['DAEX_AGENT_ID']
            ? { resolvedBy: process.env['DAEX_AGENT_ID'] }
            : {}),
      };
      return client.request(`/api/studio/annotations/${encodeURIComponent(input.annotationId)}`, {
        method: 'PATCH',
        body,
      });
    },
  ),

  studioTool(
    'studio_build_project',
    '执行 Studio 项目生产构建，返回构建结果、产物清单与诊断日志',
    {
      projectId: str('Studio 项目 ID'),
      serviceId: str('服务 ID（默认使用预览默认服务）'),
    },
    ['projectId'],
    schemas.studio_build_project,
    (input, { client }) => {
      const { projectId, ...body } = input;
      return client.request(`/api/studio/projects/${encodeURIComponent(projectId)}/build`, {
        method: 'POST',
        body,
        idempotent: true,
      });
    },
  ),

  studioTool(
    'studio_get_deploy_config',
    '读取 Studio 项目的部署与服务器配置（本地/SSH/自定义）、本地静态服务运行态与部署历史',
    { projectId: str('Studio 项目 ID') },
    ['projectId'],
    schemas.studio_get_deploy_config,
    (input, { client }) =>
      client.request(`/api/studio/projects/${encodeURIComponent(input.projectId)}/deploy`),
  ),

  studioTool(
    'studio_configure_deploy',
    '配置 Studio 项目的部署服务器（local 本地默认 / ssh 远程服务器 / custom 自定义命令），可选立即测试连通性',
    {
      projectId: str('Studio 项目 ID'),
      mode: enumOf(['local', 'ssh', 'custom'], '部署目标模式'),
      buildBeforeDeploy: bool('部署前是否自动执行生产构建'),
      buildCommand: str('自定义构建命令（留空自动识别）'),
      outputDir: str('构建产物目录（相对项目根，默认 dist）'),
      local: { type: 'object', description: '本地部署配置 { host, port, exportDir }' },
      ssh: {
        type: 'object',
        description:
          'SSH 远程服务器配置 { host, port, username, remotePath, privateKeyPath, postDeployCommand, publicUrl }',
      },
      custom: { type: 'object', description: '自定义命令配置 { command, publicUrl }' },
      testConnection: bool('保存后是否立即测试服务器连通性'),
    },
    ['projectId'],
    schemas.studio_configure_deploy,
    async (input, { client }) => {
      const { projectId, testConnection, ...patch } = input;
      const current = await client.request<{ config?: Record<string, unknown> }>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/deploy`,
      );
      const prev = (current.config ?? {}) as Record<string, unknown>;
      const merged = {
        ...prev,
        ...patch,
        local: { ...((prev['local'] as Record<string, unknown>) ?? {}), ...(patch.local ?? {}) },
        ssh: { ...((prev['ssh'] as Record<string, unknown>) ?? {}), ...(patch.ssh ?? {}) },
        custom: { ...((prev['custom'] as Record<string, unknown>) ?? {}), ...(patch.custom ?? {}) },
      };
      const state = await client.request<Record<string, unknown>>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/deploy`,
        { method: 'PUT', body: merged },
      );
      if (!testConnection) return state;
      const connectionTest = await client.request<Record<string, unknown>>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/deploy/test`,
        { method: 'POST', body: {} },
      );
      return { ...state, connectionTest };
    },
  ),

  studioTool(
    'studio_test_deploy',
    '测试 Studio 项目当前（或临时传入）部署服务器的连通性（本地目录或 SSH 免密连接）',
    {
      projectId: str('Studio 项目 ID'),
      overrideConfig: { type: 'object', description: '可选：覆盖测试的临时部署配置' },
    },
    ['projectId'],
    schemas.studio_test_deploy,
    (input, { client }) =>
      client.request(`/api/studio/projects/${encodeURIComponent(input.projectId)}/deploy/test`, {
        method: 'POST',
        body: input.overrideConfig ?? {},
      }),
  ),

  studioTool(
    'studio_run_deploy',
    '执行 Studio 项目构建并部署到已配置的服务器（本地静态服 / SSH 远端上传 / 自定义命令）',
    {
      projectId: str('Studio 项目 ID'),
      mode: enumOf(['local', 'ssh', 'custom'], '可选：临时覆盖部署模式'),
      skipBuild: bool('是否跳过构建直接部署现有产物'),
    },
    ['projectId'],
    schemas.studio_run_deploy,
    (input, { client }) => {
      const { projectId, ...body } = input;
      return client.request(`/api/studio/projects/${encodeURIComponent(projectId)}/deploy/run`, {
        method: 'POST',
        body,
        idempotent: true,
      });
    },
  ),

  studioTool(
    'studio_stop_deploy',
    '停止 Studio 项目的本地部署静态服务器',
    { projectId: str('Studio 项目 ID') },
    ['projectId'],
    schemas.studio_stop_deploy,
    (input, { client }) =>
      client.request(`/api/studio/projects/${encodeURIComponent(input.projectId)}/deploy/stop`, {
        method: 'POST',
        idempotent: true,
      }),
  ),

  studioTool(
    'studio_get_repo_status',
    '读取 Studio 项目的 Git 代码仓库状态（分支、远程 URL、未提交文件清单、最近提交与认证摘要）',
    { projectId: str('Studio 项目 ID') },
    ['projectId'],
    schemas.studio_get_repo_status,
    (input, { client }) =>
      client.request(`/api/studio/projects/${encodeURIComponent(input.projectId)}/repo`),
  ),

  studioTool(
    'studio_configure_repo',
    '配置 Studio 项目的 Git 代码仓库（远端地址、推送分支、提交者信息与可选 Token/SSH 认证）',
    {
      projectId: str('Studio 项目 ID'),
      remoteName: str('远端别名，默认 origin'),
      remoteUrl: str('远程仓库 Git URL'),
      branch: str('目标推送分支，默认 main'),
      userName: str('Git 提交者名称（选填）'),
      userEmail: str('Git 提交者邮箱（选填）'),
      defaultCommitMessage: str('默认提交说明（选填）'),
      authType: enumOf(['system', 'token', 'ssh_key'], '推送认证方式'),
      authUsername: str('HTTPS Token 认证用户名（选填）'),
      authToken: str('HTTPS 个人访问令牌 Token（仅存本地忽略文件）'),
      clearAuthToken: bool('是否清除已保存的 Token'),
      sshKeyPath: str('SSH 推送私钥路径（authType=ssh_key 时生效）'),
      switchBranch: bool('是否切换工作区本地分支（多工作树/monorepo 可传 false 仅保存目标推送分支）'),
      initIfMissing: bool('若尚未初始化 Git 仓库是否自动 git init（默认 true）'),
    },
    ['projectId', 'remoteUrl'],
    schemas.studio_configure_repo,
    (input, { client }) => {
      const { projectId, ...body } = input;
      return client.request(`/api/studio/projects/${encodeURIComponent(projectId)}/repo`, {
        method: 'PUT',
        body,
      });
    },
  ),

  studioTool(
    'studio_push_repo',
    '将 Studio 项目的未提交改动自动提交并推送到配置的代码仓库远端分支',
    {
      projectId: str('Studio 项目 ID'),
      commitMessage: str('本次提交说明（留空自动生成）'),
      remoteName: str('远端别名，默认 origin'),
      branch: str('目标推送分支'),
      autoCommit: bool('推送前是否自动暂存并提交未提交改动（默认 true）'),
      setUpstream: bool('是否设置上游跟踪分支（默认 true）'),
    },
    ['projectId'],
    schemas.studio_push_repo,
    (input, { client }) => {
      const { projectId, ...body } = input;
      return client.request(`/api/studio/projects/${encodeURIComponent(projectId)}/repo/push`, {
        method: 'POST',
        body,
        idempotent: true,
      });
    },
  ),

  studioTool(
    'studio_get_database_config',
    '读取 Studio 项目的数据库配置摘要（测试库状态、生产库脱敏配置与访问密码锁定状态）',
    {
      projectId: str('Studio 项目 ID'),
      unlockToken: str('可选：已解锁会话令牌（x-studio-db-token）'),
    },
    ['projectId'],
    schemas.studio_get_database_config,
    (input, { client }) =>
      client.request(`/api/studio/projects/${encodeURIComponent(input.projectId)}/database`, {
        headers: dbHeaders(input),
      }),
  ),

  studioTool(
    'studio_configure_database',
    '配置 Studio 项目的数据库环境及生产库连接（postgres / sqlite / ssh_sqlite）',
    {
      projectId: str('Studio 项目 ID'),
      activeTarget: enumOf(['test', 'production'], '当前活动数据库环境'),
      production: { type: 'object', description: '生产库连接配置对象' },
      unlockToken: str('可选：已解锁会话令牌'),
    },
    ['projectId'],
    schemas.studio_configure_database,
    (input, { client }) => {
      const { projectId, unlockToken, ...body } = input;
      return client.request(`/api/studio/projects/${encodeURIComponent(projectId)}/database/config`, {
        method: 'PUT',
        body,
        headers: dbHeaders({ unlockToken }),
      });
    },
  ),

  studioTool(
    'studio_test_database',
    '测试 Studio 项目当前（或临时传入）生产数据库的连通性',
    {
      projectId: str('Studio 项目 ID'),
      production: { type: 'object', description: '可选：临时测试的生产库连接配置' },
      unlockToken: str('可选：已解锁会话令牌'),
    },
    ['projectId'],
    schemas.studio_test_database,
    (input, { client }) =>
      client.request(`/api/studio/projects/${encodeURIComponent(input.projectId)}/database/test-connection`, {
        method: 'POST',
        body: input.production ? { production: input.production } : {},
        headers: dbHeaders(input),
      }),
  ),

  studioTool(
    'studio_init_test_database',
    '根据「数据表管理」配置初始化、同步或重置 Studio 项目的临时 SQLite 测试数据库',
    {
      projectId: str('Studio 项目 ID'),
      reset: bool('是否清空重建'),
      seed: bool('是否填充示例种子数据'),
      unlockToken: str('可选：已解锁会话令牌'),
    },
    ['projectId'],
    schemas.studio_init_test_database,
    (input, { client }) => {
      const { projectId, unlockToken, ...body } = input;
      return client.request(`/api/studio/projects/${encodeURIComponent(projectId)}/database/test/init`, {
        method: 'POST',
        body,
        headers: dbHeaders({ unlockToken }),
      });
    },
  ),

  studioTool(
    'studio_list_database_tables',
    '列出 Studio 项目测试库或生产库中的所有数据表、字段结构与行数',
    {
      projectId: str('Studio 项目 ID'),
      target: enumOf(['test', 'production'], '数据库环境'),
      unlockToken: str('可选：已解锁会话令牌'),
    },
    ['projectId'],
    schemas.studio_list_database_tables,
    (input, { client }) =>
      client.request(`/api/studio/projects/${encodeURIComponent(input.projectId)}/database/tables`, {
        query: { target: input.target ?? 'test' },
        headers: dbHeaders(input),
      }),
  ),

  studioTool(
    'studio_prepare_database_confirm',
    '为 Studio 数据库增删改查或 SQL 操作生成单次有效的二次验证 challenge（confirmId + 4 位 code）',
    {
      projectId: str('Studio 项目 ID'),
      target: enumOf(['test', 'production'], '数据库环境'),
      action: enumOf(['read', 'create', 'update', 'delete', 'query'], '操作类型'),
      table: str('目标表名（query 可省略）'),
      summary: str('操作摘要说明'),
      unlockToken: str('可选：已解锁会话令牌'),
    },
    ['projectId', 'action'],
    schemas.studio_prepare_database_confirm,
    (input, { client }) => {
      const { projectId, unlockToken, ...body } = input;
      return client.request(`/api/studio/projects/${encodeURIComponent(projectId)}/database/confirm/prepare`, {
        method: 'POST',
        body: { target: body.target ?? 'test', action: body.action, ...(body.table ? { table: body.table } : {}), ...(body.summary ? { summary: body.summary } : {}) },
        headers: dbHeaders({ unlockToken }),
      });
    },
  ),

  studioTool(
    'studio_query_database_rows',
    '分页查询 Studio 数据库指定表记录（强制二次验证）',
    {
      projectId: str('Studio 项目 ID'),
      target: enumOf(['test', 'production'], '数据库环境'),
      table: str('目标表名'),
      page: { type: 'number', description: '页码（默认 1）' },
      pageSize: { type: 'number', description: '每页条数（1-200，默认 25）' },
      search: str('搜索关键词'),
      orderBy: str('排序字段'),
      orderDir: enumOf(['asc', 'desc'], '排序方向'),
      confirmId: str('二次验证 challenge ID'),
      confirmCode: str('4 位二次验证码'),
      unlockToken: str('可选：已解锁会话令牌'),
    },
    ['projectId', 'table', 'confirmId', 'confirmCode'],
    schemas.studio_query_database_rows,
    (input, { client }) =>
      client.request(
        `/api/studio/projects/${encodeURIComponent(input.projectId)}/database/tables/${encodeURIComponent(input.table)}/rows`,
        {
          query: {
            target: input.target ?? 'test',
            page: input.page,
            pageSize: input.pageSize,
            search: input.search,
            orderBy: input.orderBy,
            orderDir: input.orderDir,
          },
          headers: dbHeaders(input),
        },
      ),
  ),

  studioTool(
    'studio_insert_database_row',
    '向 Studio 数据库指定表新增一条记录（强制二次验证）',
    {
      projectId: str('Studio 项目 ID'),
      target: enumOf(['test', 'production'], '数据库环境'),
      table: str('目标表名'),
      values: { type: 'object', description: '新增记录字段键值对象' },
      confirmId: str('二次验证 challenge ID'),
      confirmCode: str('4 位二次验证码'),
      unlockToken: str('可选：已解锁会话令牌'),
    },
    ['projectId', 'table', 'values', 'confirmId', 'confirmCode'],
    schemas.studio_insert_database_row,
    (input, { client }) =>
      client.request(
        `/api/studio/projects/${encodeURIComponent(input.projectId)}/database/tables/${encodeURIComponent(input.table)}/rows`,
        {
          method: 'POST',
          body: { target: input.target ?? 'test', values: input.values },
          headers: dbHeaders(input),
        },
      ),
  ),

  studioTool(
    'studio_update_database_row',
    '更新 Studio 数据库指定表记录（强制二次验证）',
    {
      projectId: str('Studio 项目 ID'),
      target: enumOf(['test', 'production'], '数据库环境'),
      table: str('目标表名'),
      match: { type: 'object', description: '定位记录的主键条件对象' },
      values: { type: 'object', description: '要更新的字段键值对象' },
      confirmId: str('二次验证 challenge ID'),
      confirmCode: str('4 位二次验证码'),
      unlockToken: str('可选：已解锁会话令牌'),
    },
    ['projectId', 'table', 'match', 'values', 'confirmId', 'confirmCode'],
    schemas.studio_update_database_row,
    (input, { client }) =>
      client.request(
        `/api/studio/projects/${encodeURIComponent(input.projectId)}/database/tables/${encodeURIComponent(input.table)}/rows`,
        {
          method: 'PATCH',
          body: { target: input.target ?? 'test', match: input.match, values: input.values },
          headers: dbHeaders(input),
        },
      ),
  ),

  studioTool(
    'studio_delete_database_row',
    '删除 Studio 数据库指定表记录（高危操作，强制二次验证）',
    {
      projectId: str('Studio 项目 ID'),
      target: enumOf(['test', 'production'], '数据库环境'),
      table: str('目标表名'),
      match: { type: 'object', description: '定位记录的主键条件对象' },
      confirmId: str('二次验证 challenge ID'),
      confirmCode: str('4 位二次验证码'),
      unlockToken: str('可选：已解锁会话令牌'),
    },
    ['projectId', 'table', 'match', 'confirmId', 'confirmCode'],
    schemas.studio_delete_database_row,
    (input, { client }) =>
      client.request(
        `/api/studio/projects/${encodeURIComponent(input.projectId)}/database/tables/${encodeURIComponent(input.table)}/rows`,
        {
          method: 'DELETE',
          body: { target: input.target ?? 'test', match: input.match },
          headers: dbHeaders(input),
        },
      ),
  ),

  studioTool(
    'studio_execute_database_sql',
    '在 Studio 数据库执行 SQL 语句（高危操作，强制二次验证；生产写入需 confirmWrite=true）',
    {
      projectId: str('Studio 项目 ID'),
      target: enumOf(['test', 'production'], '数据库环境'),
      sql: str('SQL 语句'),
      confirmWrite: bool('生产写入 SQL 显式确认标志'),
      confirmId: str('二次验证 challenge ID'),
      confirmCode: str('4 位二次验证码'),
      unlockToken: str('可选：已解锁会话令牌'),
    },
    ['projectId', 'sql', 'confirmId', 'confirmCode'],
    schemas.studio_execute_database_sql,
    (input, { client }) =>
      client.request(`/api/studio/projects/${encodeURIComponent(input.projectId)}/database/query`, {
        method: 'POST',
        body: {
          target: input.target ?? 'test',
          sql: input.sql,
          ...(input.confirmWrite !== undefined ? { confirmWrite: input.confirmWrite } : {}),
        },
        headers: dbHeaders(input),
      }),
  ),

  studioTool(
    'studio_list_database_backups',
    '列出 Studio 项目已保存的数据库备份快照记录',
    {
      projectId: str('Studio 项目 ID'),
      target: enumOf(['test', 'production'], '可选：筛选数据库环境'),
      unlockToken: str('可选：已解锁会话令牌'),
    },
    ['projectId'],
    schemas.studio_list_database_backups,
    (input, { client }) =>
      client.request(`/api/studio/projects/${encodeURIComponent(input.projectId)}/database/backups`, {
        ...(input.target ? { query: { target: input.target } } : {}),
        headers: dbHeaders(input),
      }),
  ),

  studioTool(
    'studio_backup_database',
    '对 Studio 临时测试数据库或生产数据库创建一致性快照备份',
    {
      projectId: str('Studio 项目 ID'),
      target: enumOf(['test', 'production'], '数据库环境'),
      note: str('可选：备份备注'),
      unlockToken: str('可选：已解锁会话令牌'),
    },
    ['projectId'],
    schemas.studio_backup_database,
    (input, { client }) =>
      client.request(`/api/studio/projects/${encodeURIComponent(input.projectId)}/database/backups`, {
        method: 'POST',
        body: {
          target: input.target ?? 'test',
          ...(input.note !== undefined ? { note: input.note } : {}),
        },
        headers: dbHeaders(input),
      }),
  ),

  studioTool(
    'studio_delete_database_backup',
    '删除指定的 Studio 数据库备份文件与记录',
    {
      projectId: str('Studio 项目 ID'),
      backupId: str('备份记录 ID'),
      unlockToken: str('可选：已解锁会话令牌'),
    },
    ['projectId', 'backupId'],
    schemas.studio_delete_database_backup,
    (input, { client }) =>
      client.request(
        `/api/studio/projects/${encodeURIComponent(input.projectId)}/database/backups/${encodeURIComponent(input.backupId)}`,
        {
          method: 'DELETE',
          headers: dbHeaders(input),
        },
      ),
  ),
];
