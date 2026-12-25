import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  isSafeRelativePath,
  STUDIO_DESIGN_SYSTEM_DEFAULT_PATH,
  STUDIO_PROJECT_CONFIG_PATH,
  STUDIO_RULES_DEFAULT_PATH,
  TemplateSourceResolverRegistry,
  type DesignPreset,
  type PackageManager,
  type ResolvedTemplateFile,
  type ResolvedTemplateSource,
  type StudioProjectConfig,
  type TemplateManifest,
  type TemplateSourceDescriptor,
  type TemplateSourceResolver,
} from '@daex/studio-core';
import {
  createBuiltinTemplateResolver,
  getBuiltinDesignPreset,
  getBuiltinTemplate,
  listBuiltinDesignPresets,
  listBuiltinTemplates,
  readTemplateFilesFromDir,
  renderTemplateFiles,
  resolveTemplateVariables,
  TemplatePathUnsafeError,
  TemplateVariableValidationError,
  type DesignPresetFilter,
} from '@daex/studio-templates';
import { personalMemoryWorkspace, type MemoryBackend } from '../../agent-memory/backend.ts';
import type { ProjectService } from '../../projects/service.ts';
import {
  actorTeamIds,
  canAccessProject,
  projectPrimaryTeamId,
  type ProjectActor,
} from '../../projects/teams.ts';
import { can, isRole } from '../../teams/roles.ts';
import type { DbHandle } from '../../../db/client.ts';
import {
  installProjectDependencies,
  type InstallDependenciesResult,
  type InstallRunner,
} from './deps-install.ts';
import {
  checkStudioEnvironment,
  type StudioEnvCheckResult,
  type ToolExecFn,
} from './env-check.ts';
import { initGitRepository, type GitInitResult, type GitRunner } from './git-init.ts';
import {
  createDefaultProjectDetectorRegistry,
  detectAndPrepareLocalImport,
  type ProjectDetectionCandidate,
  type ProjectDetector,
  type ProjectDetectorRegistry,
} from './importer.ts';
import {
  resolveSafeOutputFilePath,
  resolveWritableScaffoldTargetDir,
  validateImportDirectoryPath,
} from './path-safety.ts';
import { ScaffoldProgressStore } from './progress.ts';
import {
  buildStudioDesignMarkdown,
  buildStudioProjectConfigForTemplate,
  buildStudioRulesMarkdown,
  serializeProjectConfig,
  slugifyProjectName,
} from './project-files.ts';
import {
  StudioScaffolderError,
  type EnvCheckBody,
  type ImportLocalProjectBody,
  type ScaffoldFromTemplateBody,
  type TemplateListQuery,
} from './schemas.ts';

export interface StudioScaffolderContext {
  actor?: ProjectActor | null;
}

export interface StudioProjectLinkResult {
  projectId: string;
  teamId: string | null;
  created: boolean;
}

export interface StudioMemoryWriteResult {
  written: boolean;
  entryId?: string | null;
  session?: string;
  error?: string;
}

export interface ScaffoldFromTemplateResult {
  taskId: string;
  targetDir: string;
  template: {
    id: string;
    name: string;
    version: string;
    sourceType: string;
    projectType: string;
    adapter: string;
  };
  designPreset: {
    id: string;
    name: string;
    category: string;
  } | null;
  config: StudioProjectConfig;
  writtenFiles: string[];
  envCheck: StudioEnvCheckResult | null;
  git: GitInitResult | null;
  install: InstallDependenciesResult | { status: 'queued'; taskId: string } | null;
  daxeProject: StudioProjectLinkResult | null;
  memory: StudioMemoryWriteResult | null;
}

export interface ImportLocalProjectResult {
  dirPath: string;
  dryRun: boolean;
  detected: ProjectDetectionCandidate;
  config: StudioProjectConfig;
  existingConfigPreserved: boolean;
  writtenFiles: string[];
  daxeProject: StudioProjectLinkResult | null;
  memory: StudioMemoryWriteResult | null;
}

export interface StudioScaffolderServiceDeps {
  /** 可选：关联/创建 Daxe 项目的服务。 */
  projects?: () => ProjectService;
  /** 可选：用于项目访问校验与团队归属查询。 */
  sqlite?: () => DbHandle['sqlite'];
  /** 可选：写入初始项目记忆。 */
  memory?: MemoryBackend;
  /** 可选：自定义模板源解析注册表（默认仅注册 builtin://）。 */
  resolverRegistry?: TemplateSourceResolverRegistry;
  /** 可选：自定义目录探测器注册表（默认注册 vite-web / node-web / static-web）。 */
  detectorRegistry?: ProjectDetectorRegistry;
  /** 可选：允许脚手架写入与导入的根路径白名单（未传时放行任意安全非系统路径）。 */
  allowedRoots?: readonly string[];
  /** 可选：测试注入环境探测执行器。 */
  envExecTool?: ToolExecFn;
  /** 可选：测试注入 Git 执行器。 */
  gitRunner?: GitRunner;
  /** 可选：测试注入依赖安装执行器。 */
  installRunner?: InstallRunner;
  /** 可选：复用外部进度存储。 */
  progressStore?: ScaffoldProgressStore;
  /** S9：用户模板市场库（按 templateId 解析来源并累计使用次数）。 */
  templateLibrary?: StudioTemplateLibrary;
  /** S9：自定义 DESIGN.md 视觉风格库（与官方内置合并）。 */
  designPresetLibrary?: StudioDesignPresetLibrary;
}

export interface StudioTemplateLibrary {
  resolveForScaffold(
    templateId: string,
    version?: string,
    actor?: ProjectActor | null,
  ): { source: TemplateSourceDescriptor; version: string; manifest: TemplateManifest } | null;
  recordUsage(templateId: string): void;
}

export interface StudioDesignPresetLibrary {
  list(filter: DesignPresetFilter, actor: ProjectActor | null): DesignPreset[];
  get(id: string, actor: ProjectActor | null): DesignPreset | null;
}

function resolveDefaultSource(body: ScaffoldFromTemplateBody): TemplateSourceDescriptor {
  if (body.source) return body.source;
  if (body.templateId) {
    return { sourceType: 'builtin', uri: `builtin://${body.templateId}` };
  }
  throw new StudioScaffolderError('VALIDATION_ERROR', '必须提供 templateId 或 source');
}

function resolveTemplateSourceFiles(resolved: ResolvedTemplateSource): readonly ResolvedTemplateFile[] {
  if (resolved.files !== undefined) {
    return resolved.files;
  }
  if (!resolved.rootPath) {
    throw new StudioScaffolderError('VALIDATION_ERROR', '模板解析器未返回 files 或 rootPath');
  }

  const rootDir = resolve(resolved.rootPath);
  if (!existsSync(rootDir)) {
    throw new StudioScaffolderError('NOT_FOUND', `模板源目录不存在：${rootDir}`);
  }
  const rootStat = lstatSync(rootDir);
  if (rootStat.isSymbolicLink()) {
    throw new StudioScaffolderError('PATH_UNSAFE', `模板源目录禁止为符号链接：${rootDir}`);
  }
  if (!rootStat.isDirectory()) {
    throw new StudioScaffolderError('VALIDATION_ERROR', `模板源路径不是目录：${rootDir}`);
  }

  let filesDir = rootDir;
  let skipTemplateManifestAtRoot = false;
  const manifestAtRoot = existsSync(join(rootDir, 'template.json'));
  const configuredFilesRoot = resolved.manifest.filesRoot;

  if (manifestAtRoot && configuredFilesRoot && configuredFilesRoot !== '.') {
    if (!isSafeRelativePath(configuredFilesRoot)) {
      throw new StudioScaffolderError(
        'PATH_UNSAFE',
        `模板 filesRoot 路径不安全：${configuredFilesRoot}`,
      );
    }
    const candidate = resolve(rootDir, configuredFilesRoot);
    const rel = relative(rootDir, candidate);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
      throw new StudioScaffolderError('PATH_UNSAFE', `模板 filesRoot 越界：${configuredFilesRoot}`);
    }
    if (existsSync(candidate)) {
      const candidateStat = lstatSync(candidate);
      if (candidateStat.isSymbolicLink()) {
        throw new StudioScaffolderError('PATH_UNSAFE', `模板 filesRoot 禁止为符号链接：${configuredFilesRoot}`);
      }
      if (candidateStat.isDirectory()) {
        filesDir = candidate;
      }
    }
  } else if (manifestAtRoot) {
    skipTemplateManifestAtRoot = true;
  }

  try {
    return readTemplateFilesFromDir(filesDir, {
      ignorePatterns: resolved.manifest.ignorePatterns,
      skipTemplateManifestAtRoot,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/符号链接|路径不安全/.test(message)) {
      throw new StudioScaffolderError('PATH_UNSAFE', message);
    }
    throw new StudioScaffolderError('VALIDATION_ERROR', message);
  }
}

function inferScriptsFromWrittenPackageJson(targetDir: string): Record<string, string> | undefined {
  const pkgPath = join(targetDir, 'package.json');
  if (!existsSync(pkgPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as Record<string, unknown>;
    const scripts = parsed['scripts'];
    if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) return undefined;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(scripts as Record<string, unknown>)) {
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  } catch {
    return undefined;
  }
}

/** 服务端脚手架与本地导入探测引擎。 */
export class StudioScaffolderService {
  readonly resolverRegistry: TemplateSourceResolverRegistry;
  readonly detectorRegistry: ProjectDetectorRegistry;
  readonly progressStore: ScaffoldProgressStore;

  private readonly projects?: () => ProjectService;
  private readonly sqlite?: () => DbHandle['sqlite'];
  private readonly memory?: MemoryBackend;
  private readonly allowedRoots?: readonly string[];
  private readonly envExecTool?: ToolExecFn;
  private readonly gitRunner?: GitRunner;
  private readonly installRunner?: InstallRunner;
  private readonly ownsProgressStore: boolean;
  private readonly templateLibrary?: StudioTemplateLibrary;
  private readonly designPresetLibrary?: StudioDesignPresetLibrary;

  constructor(deps: StudioScaffolderServiceDeps = {}) {
    this.projects = deps.projects;
    this.sqlite = deps.sqlite;
    this.memory = deps.memory;
    this.allowedRoots = deps.allowedRoots;
    this.envExecTool = deps.envExecTool;
    this.gitRunner = deps.gitRunner;
    this.installRunner = deps.installRunner;
    this.templateLibrary = deps.templateLibrary;
    this.designPresetLibrary = deps.designPresetLibrary;

    if (deps.resolverRegistry) {
      this.resolverRegistry = deps.resolverRegistry;
    } else {
      this.resolverRegistry = new TemplateSourceResolverRegistry();
      this.resolverRegistry.register(createBuiltinTemplateResolver());
    }

    this.detectorRegistry = deps.detectorRegistry ?? createDefaultProjectDetectorRegistry();
    this.ownsProgressStore = !deps.progressStore;
    this.progressStore = deps.progressStore ?? new ScaffoldProgressStore();
  }

  /** 注册额外模板源解析器（供 S9 的 upload_zip / git_repo / registry_remote 零改动接入）。 */
  registerTemplateSourceResolver(
    resolver: TemplateSourceResolver,
    options?: { override?: boolean },
  ): void {
    this.resolverRegistry.register(resolver, options);
  }

  /** 注册额外项目探测器（供未来 Electron / Flutter / Godot / Server / AI 无缝接入）。 */
  registerProjectDetector(detector: ProjectDetector, options?: { override?: boolean }): void {
    this.detectorRegistry.register(detector, options);
  }

  /** 列出官方内置模板（S9 市场列表由 /api/studio/templates 统一提供）。 */
  listTemplates(query: Partial<TemplateListQuery> = {}): TemplateManifest[] {
    return listBuiltinTemplates(query);
  }

  /** 查询单个官方内置模板详情（含文件列表摘要）。 */
  getTemplateDetail(id: string): { manifest: TemplateManifest; files: string[] } {
    const record = getBuiltinTemplate(id);
    if (!record) {
      throw new StudioScaffolderError('NOT_FOUND', `未找到模板：${id}`);
    }
    const files = listRelativeFilesShallowSafe(record.filesDir);
    return { manifest: record.manifest, files };
  }

  /** 列出内置 + 用户/团队自定义 `DESIGN.md` 视觉风格预设。 */
  listDesignPresets(
    filter: DesignPresetFilter = {},
    actor: ProjectActor | null = null,
  ): DesignPreset[] {
    if (this.designPresetLibrary) return this.designPresetLibrary.list(filter, actor);
    return listBuiltinDesignPresets(filter);
  }

  /** 查询单个内置或自定义视觉风格预设。 */
  getDesignPreset(id: string, actor: ProjectActor | null = null): DesignPreset {
    const preset = getBuiltinDesignPreset(id) ?? this.designPresetLibrary?.get(id, actor) ?? null;
    if (!preset) {
      throw new StudioScaffolderError('NOT_FOUND', `未找到视觉风格预设：${id}`);
    }
    return preset;
  }

  /** 检测本机 Node / pnpm / npm / Git 版本与缺失提示。 */
  async checkEnvironment(input: EnvCheckBody = {}): Promise<StudioEnvCheckResult> {
    return checkStudioEnvironment({
      ...(input.minNodeVersion ? { minNodeVersion: input.minNodeVersion } : {}),
      ...(input.preferredPackageManager
        ? { preferredPackageManager: input.preferredPackageManager }
        : {}),
      ...(this.envExecTool ? { execTool: this.envExecTool } : {}),
    });
  }

  /** 一键从模板创建项目（支持多模板源与多项目类型）。 */
  async scaffoldFromTemplate(
    input: ScaffoldFromTemplateBody,
    context: StudioScaffolderContext = {},
  ): Promise<ScaffoldFromTemplateResult> {
    const taskId = this.progressStore.ensureTask(input.taskId);
    const emitStage = (stage: string, message: string, extra?: Record<string, unknown>) => {
      this.progressStore.emit(taskId, 'stage', {
        taskId,
        stage,
        message,
        timestamp: new Date().toISOString(),
        ...(extra ?? {}),
      });
    };

    try {
      emitStage('validate', '校验目标路径与参数...');
      const targetDir = resolveWritableScaffoldTargetDir(input.targetDir, {
        projectName: input.projectName,
        ...(input.projectSlug ? { fallbackSlug: input.projectSlug } : {}),
        allowNonEmpty: input.allowNonEmpty,
        autoResolveTargetDir: input.autoResolveTargetDir === true,
        allowedRoots: this.allowedRoots,
      });

      let librarySource: TemplateSourceDescriptor | undefined;
      if (!input.source && input.templateId && this.templateLibrary) {
        try {
          librarySource =
            this.templateLibrary.resolveForScaffold(
              input.templateId,
              input.version,
              context.actor ?? null,
            )?.source ?? undefined;
        } catch (error) {
          throw new StudioScaffolderError(
            'VALIDATION_ERROR',
            error instanceof Error ? error.message : '模板解析失败',
          );
        }
      }
      const source = librarySource ?? resolveDefaultSource(input);
      const templateId =
        input.templateId ??
        (source.sourceType === 'builtin'
          ? source.uri.replace(/^builtin:\/\//, '')
          : 'custom-template');

      emitStage('resolve_template', `解析模板源（${source.sourceType}）...`);
      let resolved;
      try {
        resolved = await this.resolverRegistry.resolve({
          templateId,
          ...(input.version ? { version: input.version } : {}),
          source,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code = /未找到/.test(message) ? 'NOT_FOUND' : 'VALIDATION_ERROR';
        throw new StudioScaffolderError(code, message);
      }

      try {
        // 环境检查（安装依赖前强制确认 Node 与包管理器可用）
        let envCheck: StudioEnvCheckResult | null = null;
        if (input.checkEnv || input.installDeps) {
          emitStage('env_check', '检测本机运行环境...');
          envCheck = await this.checkEnvironment({
            ...(resolved.manifest.minNodeVersion
              ? { minNodeVersion: resolved.manifest.minNodeVersion }
              : {}),
            ...(input.packageManager ? { preferredPackageManager: input.packageManager } : {}),
          });
        }

        const packageManager = this.selectPackageManager(
          input.packageManager,
          resolved.manifest,
          envCheck,
        );

        if (input.installDeps && packageManager !== 'none' && packageManager !== 'custom') {
          if (envCheck && !envCheck.tools.node.meetsMinVersion) {
            throw new StudioScaffolderError(
              'ENV_MISSING',
              envCheck.tools.node.hint ?? 'Node.js 版本不满足模板要求',
              { envCheck },
            );
          }
          if (
            envCheck &&
            (packageManager === 'pnpm' || packageManager === 'npm') &&
            !envCheck.tools[packageManager].available
          ) {
            throw new StudioScaffolderError(
              'ENV_MISSING',
              envCheck.tools[packageManager].hint ?? `缺少包管理器 ${packageManager}`,
              { envCheck },
            );
          }
        }

        // 解析视觉风格预设
        let designPreset: DesignPreset | null = null;
        if (input.designPresetId !== null) {
          const requestedPresetId =
            input.designPresetId ?? resolved.manifest.defaultDesignPresetId ?? undefined;
          if (requestedPresetId) {
            designPreset =
              getBuiltinDesignPreset(requestedPresetId) ??
              this.designPresetLibrary?.get(requestedPresetId, context.actor ?? null) ??
              null;
            if (!designPreset && input.designPresetId) {
              throw new StudioScaffolderError('NOT_FOUND', `未找到视觉风格预设：${input.designPresetId}`);
            }
          }
        }

        const projectSlug = input.projectSlug ?? slugifyProjectName(input.projectName);
        let resolvedVars;
        try {
          resolvedVars = resolveTemplateVariables(resolved.manifest, input.variables, {
            projectName: input.projectName,
            projectSlug,
            projectTitle:
              typeof input.variables['projectTitle'] === 'string' &&
              input.variables['projectTitle'].trim().length > 0
                ? input.variables['projectTitle']
                : input.projectName,
            projectDescription:
              input.description ??
              (typeof input.variables['projectDescription'] === 'string'
                ? input.variables['projectDescription']
                : resolved.manifest.description),
            packageManager,
            designPresetId: designPreset?.id ?? 'default',
          });
        } catch (error) {
          if (error instanceof TemplateVariableValidationError) {
            throw new StudioScaffolderError('VALIDATION_ERROR', error.message, {
              issues: error.issues,
            });
          }
          throw error;
        }

        const rawFiles = resolveTemplateSourceFiles(resolved);
        let renderedFiles;
        try {
          renderedFiles = renderTemplateFiles(rawFiles, resolvedVars, designPreset);
        } catch (error) {
          if (error instanceof TemplatePathUnsafeError) {
            throw new StudioScaffolderError('PATH_UNSAFE', error.message, { path: error.path });
          }
          throw error;
        }

        // 先全量校验全部输出路径安全性，避免写到一半发现穿越路径留下脏文件
        const plannedWrites = renderedFiles.map((file) => ({
          relativePath: file.relativePath,
          absPath: resolveSafeOutputFilePath(targetDir, file.relativePath),
          content: file.content,
        }));

        emitStage('write_files', `写入 ${plannedWrites.length} 个模板文件...`);
        mkdirSync(targetDir, { recursive: true });
        const writtenFiles: string[] = [];
        for (const item of plannedWrites) {
          mkdirSync(dirname(item.absPath), { recursive: true });
          if (typeof item.content === 'string') {
            writeFileSync(item.absPath, item.content, 'utf8');
          } else {
            writeFileSync(item.absPath, item.content);
          }
          writtenFiles.push(item.relativePath);
        }

        // 关联或新建 Daxe 项目
        const daxeProject = this.linkOrCreateDaxeProject(
          {
            daxeProjectId: input.daxeProjectId,
            createDaxeProject: input.createDaxeProject,
            name: input.projectName,
            slug: projectSlug,
            description: input.description ?? resolved.manifest.description,
            teamId: input.teamId,
          },
          context.actor,
        );

        // 写入 `.daxe/project.yaml`、`.daxe/DESIGN.md`、`.daxe/rules.md`
        emitStage('write_daxe_config', '生成 .daxe/project.yaml、DESIGN.md 与 rules.md...');
        const scriptsFromDisk = inferScriptsFromWrittenPackageJson(targetDir);
        const config = buildStudioProjectConfigForTemplate({
          projectName: input.projectName,
          projectSlug,
          description: input.description ?? resolved.manifest.description,
          manifest: resolved.manifest,
          packageManager,
          designPreset,
          ...(daxeProject ? { daxeProjectId: daxeProject.projectId } : {}),
          ...(scriptsFromDisk ? { scriptsOverride: scriptsFromDisk } : {}),
        });

        const configAbsPath = resolveSafeOutputFilePath(targetDir, STUDIO_PROJECT_CONFIG_PATH);
        mkdirSync(dirname(configAbsPath), { recursive: true });
        writeFileSync(configAbsPath, serializeProjectConfig(config), 'utf8');
        writtenFiles.push(STUDIO_PROJECT_CONFIG_PATH);

        const designAbsPath = resolveSafeOutputFilePath(targetDir, STUDIO_DESIGN_SYSTEM_DEFAULT_PATH);
        writeFileSync(
          designAbsPath,
          input.designMarkdown
            ? `${input.designMarkdown}\n`
            : buildStudioDesignMarkdown(input.projectName, designPreset),
          'utf8',
        );
        writtenFiles.push(STUDIO_DESIGN_SYSTEM_DEFAULT_PATH);

        const rulesAbsPath = resolveSafeOutputFilePath(targetDir, STUDIO_RULES_DEFAULT_PATH);
        writeFileSync(
          rulesAbsPath,
          buildStudioRulesMarkdown(config, { template: resolved.manifest, preset: designPreset }),
          'utf8',
        );
        writtenFiles.push(STUDIO_RULES_DEFAULT_PATH);

        // 兜底写入 `.gitignore`：npm/pnpm 打包部署时可能自动过滤模板目录内的 `.gitignore`，
        // 缺少 `.gitignore` 会导致 `node_modules/` 被纳入 Git 未跟踪文件并拖垮后续快照与回滚。
        const gitignoreAbsPath = resolveSafeOutputFilePath(targetDir, '.gitignore');
        if (!existsSync(gitignoreAbsPath)) {
          writeFileSync(
            gitignoreAbsPath,
            ['node_modules', 'dist', 'build', '.vite', '.cache', '.env.local', '.DS_Store', '*.log', ''].join('\n'),
            'utf8',
          );
          writtenFiles.push('.gitignore');
        }

        // 可选 Git 初始化与首提交
        let git: GitInitResult | null = null;
        if (input.initGit) {
          emitStage('git_init', '初始化 Git 仓库与首提交...');
          git = await initGitRepository(
            targetDir,
            `chore: scaffold ${input.projectName} from ${resolved.manifest.id}@${resolved.manifest.version}`,
            {
              defaultBranch: config.git.defaultBranch,
              ...(this.gitRunner ? { gitRunner: this.gitRunner } : {}),
            },
          );
        }

        // 可选写入初始项目记忆
        let memoryResult: StudioMemoryWriteResult | null = null;
        if (input.writeProjectMemory && daxeProject) {
          emitStage('write_memory', '写入初始项目记忆...');
          memoryResult = await this.writeInitialProjectMemory({
            daxeProject,
            actor: context.actor,
            config,
            targetDir,
            originLabel: `模板 ${resolved.manifest.id}@${resolved.manifest.version}`,
            designPreset,
          });
        }

        // 可选依赖安装（支持同步或异步进度流）
        let install: InstallDependenciesResult | { status: 'queued'; taskId: string } | null = null;
        if (input.installDeps) {
          const runInstall = async (): Promise<InstallDependenciesResult> => {
            emitStage('install_deps', `正在安装依赖（${packageManager}）...`);
            const res = await installProjectDependencies(targetDir, packageManager, {
              ...(this.installRunner ? { installRunner: this.installRunner } : {}),
              onLog: (entry) => {
                this.progressStore.emit(taskId, 'log', { taskId, ...entry });
              },
            });
            if (res.ok) {
              this.progressStore.complete(taskId, { taskId, ok: true, install: res, targetDir });
            } else {
              this.progressStore.fail(taskId, res.error ?? '依赖安装失败', { install: res });
            }
            return res;
          };

          if (input.asyncInstall) {
            install = { status: 'queued', taskId };
            void runInstall().catch((err) => {
              this.progressStore.fail(
                taskId,
                err instanceof Error ? err.message : String(err),
              );
            });
          } else {
            install = await runInstall();
          }
        } else {
          this.progressStore.complete(taskId, { taskId, ok: true, targetDir });
        }

        try {
          this.templateLibrary?.recordUsage(resolved.manifest.id);
        } catch {
          // 使用次数统计失败不影响建站结果
        }
        return {
          taskId,
          targetDir,
          template: {
            id: resolved.manifest.id,
            name: resolved.manifest.name,
            version: resolved.manifest.version,
            sourceType: resolved.sourceType,
            projectType: resolved.manifest.projectType,
            adapter: resolved.manifest.adapter,
          },
          designPreset: designPreset
            ? {
                id: designPreset.id,
                name: designPreset.name,
                category: designPreset.category,
              }
            : null,
          config,
          writtenFiles,
          envCheck,
          git,
          install,
          daxeProject,
          memory: memoryResult,
        };
      } finally {
        await resolved.cleanup?.();
      }
    } catch (error) {
      this.progressStore.fail(
        taskId,
        error instanceof Error ? error.message : String(error),
      );
      throw error;
    }
  }

  /** 导入已有本地目录并无损生成 `.daxe/project.yaml` 等配置。 */
  async importLocalProject(
    input: ImportLocalProjectBody,
    context: StudioScaffolderContext = {},
  ): Promise<ImportLocalProjectResult> {
    const dirPath = validateImportDirectoryPath(input.dirPath, {
      allowedRoots: this.allowedRoots,
    });

    let designPreset: DesignPreset | null = null;
    if (input.designPresetId) {
      designPreset =
        getBuiltinDesignPreset(input.designPresetId) ??
        this.designPresetLibrary?.get(input.designPresetId, context.actor ?? null) ??
        null;
      if (!designPreset) {
        throw new StudioScaffolderError('NOT_FOUND', `未找到视觉风格预设：${input.designPresetId}`);
      }
    }

    // dryRun 仅探测不落盘也不创建项目
    if (input.dryRun) {
      const prepared = detectAndPrepareLocalImport({
        dirPath,
        ...(input.name ? { name: input.name } : {}),
        ...(input.slug ? { slug: input.slug } : {}),
        ...(input.defaultRoute ? { defaultRoute: input.defaultRoute } : {}),
        dryRun: true,
        overwriteConfig: input.overwriteConfig,
        designPreset,
        createDesignFile: input.createDesignFile,
        createRulesFile: input.createRulesFile,
        ...(input.daxeProjectId ? { daxeProjectId: input.daxeProjectId } : {}),
        detectorRegistry: this.detectorRegistry,
      });
      return {
        ...prepared,
        daxeProject: null,
        memory: null,
      };
    }

    // 先做一次无副作用探测确认目录合法且能被识别，避免先建 Daxe 项目再探测失败
    const probe = detectAndPrepareLocalImport({
      dirPath,
      ...(input.name ? { name: input.name } : {}),
      ...(input.slug ? { slug: input.slug } : {}),
      ...(input.defaultRoute ? { defaultRoute: input.defaultRoute } : {}),
      dryRun: true,
      overwriteConfig: input.overwriteConfig,
      designPreset,
      createDesignFile: input.createDesignFile,
      createRulesFile: input.createRulesFile,
      detectorRegistry: this.detectorRegistry,
    });

    const daxeProject = this.linkOrCreateDaxeProject(
      {
        daxeProjectId: input.daxeProjectId,
        createDaxeProject: input.createDaxeProject,
        name: input.name ?? probe.config.project.name,
        slug: input.slug ?? probe.config.project.slug ?? slugifyProjectName(probe.config.project.name),
        description: `从本地目录导入的 ${probe.detected.framework} 项目`,
        teamId: input.teamId,
      },
      context.actor,
    );

    const result = detectAndPrepareLocalImport({
      dirPath,
      ...(input.name ? { name: input.name } : {}),
      ...(input.slug ? { slug: input.slug } : {}),
      ...(input.defaultRoute ? { defaultRoute: input.defaultRoute } : {}),
      dryRun: false,
      overwriteConfig: input.overwriteConfig,
      designPreset,
      createDesignFile: input.createDesignFile,
      createRulesFile: input.createRulesFile,
      ...(daxeProject ? { daxeProjectId: daxeProject.projectId } : {}),
      detectorRegistry: this.detectorRegistry,
    });

    let memoryResult: StudioMemoryWriteResult | null = null;
    if (input.writeProjectMemory && daxeProject) {
      memoryResult = await this.writeInitialProjectMemory({
        daxeProject,
        actor: context.actor,
        config: result.config,
        targetDir: dirPath,
        originLabel: `本地导入（${result.detected.framework}）`,
        designPreset,
      });
    }

    return {
      ...result,
      daxeProject,
      memory: memoryResult,
    };
  }

  close(): void {
    if (this.ownsProgressStore) {
      this.progressStore.close();
    }
  }

  private selectPackageManager(
    requested: PackageManager | undefined,
    manifest: TemplateManifest,
    envCheck: StudioEnvCheckResult | null,
  ): PackageManager {
    if (requested) return requested;
    if (manifest.projectType === 'game') return 'none';
    if (envCheck?.recommendedPackageManager) return envCheck.recommendedPackageManager;
    return 'pnpm';
  }

  private linkOrCreateDaxeProject(
    options: {
      daxeProjectId?: string;
      createDaxeProject?: boolean;
      name: string;
      slug: string;
      description?: string;
      teamId?: string;
    },
    actor?: ProjectActor | null,
  ): StudioProjectLinkResult | null {
    if (!options.daxeProjectId && !options.createDaxeProject) {
      return null;
    }
    if (!this.projects || !this.sqlite) {
      throw new StudioScaffolderError('EXEC_FAILED', '项目服务未初始化，无法关联或创建 Daxe 项目');
    }

    const sqlite = this.sqlite();
    if (options.daxeProjectId) {
      const row = sqlite
        .prepare('SELECT id FROM projects WHERE id = ?')
        .get(options.daxeProjectId) as { id: string } | undefined;
      if (!row) {
        throw new StudioScaffolderError('NOT_FOUND', `关联的 Daxe 项目不存在：${options.daxeProjectId}`);
      }
      if (actor && !canAccessProject(sqlite, row.id, actor)) {
        throw new StudioScaffolderError('FORBIDDEN', `无权关联 Daxe 项目：${options.daxeProjectId}`);
      }
      return {
        projectId: row.id,
        teamId: projectPrimaryTeamId(sqlite, row.id) ?? options.teamId ?? null,
        created: false,
      };
    }

    let teamId = options.teamId ?? actor?.teamId ?? actor?.teamIds?.[0] ?? null;
    if (actor && !actor.admin) {
      const allowedTeams = actorTeamIds(actor);
      if (options.teamId && !allowedTeams.includes(options.teamId)) {
        throw new StudioScaffolderError('FORBIDDEN', `无权将项目归属到团队：${options.teamId}`);
      }
      if (!teamId && allowedTeams.length > 0) {
        teamId = allowedTeams[0] ?? null;
      }
      if (teamId) {
        const roleRow = sqlite
          .prepare('SELECT role FROM memberships WHERE team_id = ? AND user_id = ?')
          .get(teamId, actor.actorId) as { role: unknown } | undefined;
        if (!roleRow || !isRole(roleRow.role) || !can(roleRow.role, 'issue.write')) {
          throw new StudioScaffolderError('FORBIDDEN', '没有目标团队的项目创建权限');
        }
      }
    }
    const created = this.projects().createProject(
      {
        name: options.name,
        slug: options.slug,
        ...(options.description ? { description: options.description } : {}),
        ...(teamId ? { teamId } : {}),
      },
      actor,
    );
    return {
      projectId: created.id,
      teamId: created.primaryTeamId ?? teamId,
      created: true,
    };
  }

  private async writeInitialProjectMemory(options: {
    daxeProject: StudioProjectLinkResult;
    actor?: ProjectActor | null;
    config: StudioProjectConfig;
    targetDir: string;
    originLabel: string;
    designPreset: DesignPreset | null;
  }): Promise<StudioMemoryWriteResult> {
    if (!this.memory) {
      return { written: false, error: 'memory_backend_unavailable' };
    }
    const primaryService = options.config.services[0];
    const userId = options.actor?.actorId ?? 'local-user';
    const teamId = options.daxeProject.teamId ?? personalMemoryWorkspace(userId);
    const shared = Boolean(options.daxeProject.teamId);

    const lines = [
      `项目：${options.config.project.name}（${options.originLabel}）`,
      `工作目录：${options.targetDir}`,
      `项目类型：${options.config.project.type}`,
      ...(primaryService ? [`适配器：${primaryService.adapter}，包管理器：${primaryService.packageManager}`] : []),
      ...(primaryService?.commands.dev ? [`开发命令：${primaryService.commands.dev}`] : []),
      ...(primaryService?.commands.build ? [`构建命令：${primaryService.commands.build}`] : []),
      ...(options.designPreset
        ? [`视觉规范：${options.designPreset.name}（${options.designPreset.id}），文件 ${options.config.design.systemFile}`]
        : [`视觉规范文件：${options.config.design.systemFile}`]),
      `Studio 配置文件：${STUDIO_PROJECT_CONFIG_PATH}`,
    ];

    try {
      const saved = await this.memory.remember(teamId, 'daxe-studio', lines.join('\n'), {
        userId,
        teamId,
        projectId: options.daxeProject.projectId,
        shared,
      });
      return {
        written: true,
        entryId: saved.id,
        session: saved.session,
      };
    } catch (error) {
      return {
        written: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

function listRelativeFilesShallowSafe(rootDir: string): string[] {
  const results: string[] = [];
  if (!existsSync(rootDir)) return results;

  const walk = (absDir: string, prefix: string): void => {
    const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(join(absDir, entry.name), rel);
      } else if (entry.isFile()) {
        results.push(rel);
      }
    }
  };
  walk(rootDir, '');
  return results;
}
