import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  safeParseStudioProjectYaml,
  STUDIO_DESIGN_SYSTEM_DEFAULT_PATH,
  STUDIO_PROJECT_CONFIG_PATH,
  STUDIO_PROJECT_CONFIG_SCHEMA_VERSION,
  STUDIO_RULES_DEFAULT_PATH,
  StudioProjectConfigSchema,
  type DesignPreset,
  type PackageManager,
  type PreviewKind,
  type StudioProjectConfig,
  type StudioProjectType,
  type StudioServiceCommands,
  type StudioServiceRole,
} from '@daex/studio-core';
import {
  buildStudioDesignMarkdown,
  buildStudioRulesMarkdown,
  deriveCommandsFromScripts,
  serializeProjectConfig,
  slugifyProjectName,
} from './project-files.ts';
import { resolveSafeOutputFilePath } from './path-safety.ts';
import { StudioScaffolderError } from './schemas.ts';

export interface PackageJsonSummary {
  name?: string;
  packageManager?: string;
  scripts: Record<string, string>;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
}

export interface DirectoryInspectContext {
  dirPath: string;
  topLevelFiles: readonly string[];
  topLevelDirs: readonly string[];
  packageJson: PackageJsonSummary | null;
  packageManager: PackageManager;
  readTextIfExists(relativePath: string): string | null;
}

export interface ProjectDetectionCandidate {
  detectorId: string;
  projectType: StudioProjectType;
  framework: string;
  adapter: string;
  role: StudioServiceRole;
  previewKind: PreviewKind;
  packageManager: PackageManager;
  commands: StudioServiceCommands;
  port?: number;
  confidence: number;
  reason: string;
}

/** 可扩展本地项目探测器接口（后续新增 Electron / Flutter / Godot / Server / AI 零改动接入）。 */
export interface ProjectDetector {
  readonly id: string;
  readonly priority: number;
  detect(ctx: DirectoryInspectContext): ProjectDetectionCandidate | null;
}

/** 项目探测器注册表。 */
export class ProjectDetectorRegistry {
  private readonly detectors = new Map<string, ProjectDetector>();

  register(detector: ProjectDetector, options: { override?: boolean } = {}): void {
    if (this.detectors.has(detector.id) && !options.override) {
      throw new Error(`项目探测器 "${detector.id}" 已注册，如需覆盖请传入 { override: true }`);
    }
    this.detectors.set(detector.id, detector);
  }

  list(): ProjectDetector[] {
    return [...this.detectors.values()].sort(
      (a, b) => b.priority - a.priority || a.id.localeCompare(b.id),
    );
  }

  detectBest(ctx: DirectoryInspectContext): ProjectDetectionCandidate | null {
    const candidates: ProjectDetectionCandidate[] = [];
    for (const detector of this.list()) {
      const candidate = detector.detect(ctx);
      if (candidate) candidates.push(candidate);
    }
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => b.confidence - a.confidence);
    return candidates[0] ?? null;
  }
}

function readPackageJson(dirPath: string): PackageJsonSummary | null {
  const pkgPath = join(dirPath, 'package.json');
  if (!existsSync(pkgPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(pkgPath, 'utf8')) as Record<string, unknown>;
    const toStringRecord = (value: unknown): Record<string, string> => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (typeof v === 'string') out[k] = v;
      }
      return out;
    };
    return {
      ...(typeof raw['name'] === 'string' ? { name: raw['name'] } : {}),
      ...(typeof raw['packageManager'] === 'string' ? { packageManager: raw['packageManager'] } : {}),
      scripts: toStringRecord(raw['scripts']),
      dependencies: toStringRecord(raw['dependencies']),
      devDependencies: toStringRecord(raw['devDependencies']),
    };
  } catch {
    return null;
  }
}

/** 识别目标目录使用的包管理器。 */
export function detectPackageManager(
  dirPath: string,
  pkgJson: PackageJsonSummary | null,
): PackageManager {
  const pmField = pkgJson?.packageManager?.trim().toLowerCase() ?? '';
  if (pmField.startsWith('pnpm@') || pmField === 'pnpm') return 'pnpm';
  if (pmField.startsWith('yarn@') || pmField === 'yarn') return 'yarn';
  if (pmField.startsWith('bun@') || pmField === 'bun') return 'bun';
  if (pmField.startsWith('npm@') || pmField === 'npm') return 'npm';

  if (existsSync(join(dirPath, 'pnpm-lock.yaml')) || existsSync(join(dirPath, 'pnpm-workspace.yaml'))) {
    return 'pnpm';
  }
  if (existsSync(join(dirPath, 'yarn.lock'))) return 'yarn';
  if (existsSync(join(dirPath, 'bun.lockb')) || existsSync(join(dirPath, 'bun.lock'))) return 'bun';
  if (existsSync(join(dirPath, 'package-lock.json'))) return 'npm';
  if (pkgJson) return 'npm';
  return 'none';
}

function parsePortFromText(text: string): number | undefined {
  const configPortMatch = text.match(/\bport\s*:\s*(\d{2,5})\b/);
  if (configPortMatch?.[1]) {
    const port = Number.parseInt(configPortMatch[1], 10);
    if (port >= 1 && port <= 65535) return port;
  }
  const flagPortMatch = text.match(/(?:--port|-p)(?:\s+|=)(\d{2,5})\b/);
  if (flagPortMatch?.[1]) {
    const port = Number.parseInt(flagPortMatch[1], 10);
    if (port >= 1 && port <= 65535) return port;
  }
  return undefined;
}

function allDeps(pkg: PackageJsonSummary | null): Record<string, string> {
  if (!pkg) return {};
  return { ...pkg.dependencies, ...pkg.devDependencies };
}

/** 探测器 1：Vite Web 项目（React / Vue / Svelte / Solid / Astro / Vanilla Vite）。 */
export const viteWebDetector: ProjectDetector = {
  id: 'vite-web',
  priority: 100,
  detect(ctx) {
    const viteConfigFile = ctx.topLevelFiles.find((file) =>
      /^vite\.config\.(?:ts|mts|cts|js|mjs|cjs)$/i.test(file),
    );
    const deps = allDeps(ctx.packageJson);
    const hasViteDep = Boolean(deps['vite']);
    const devScript = ctx.packageJson?.scripts['dev'] ?? '';
    const hasViteScript = /\bvite\b/.test(devScript);

    if (!viteConfigFile && !hasViteDep && !hasViteScript) return null;

    let framework = 'vanilla-vite';
    if (deps['react'] || deps['@vitejs/plugin-react'] || deps['@vitejs/plugin-react-swc']) {
      framework = 'react-vite';
    } else if (deps['vue'] || deps['@vitejs/plugin-vue']) {
      framework = 'vue-vite';
    } else if (deps['svelte'] || deps['@sveltejs/vite-plugin-svelte']) {
      framework = 'svelte-vite';
    } else if (deps['solid-js'] || deps['vite-plugin-solid']) {
      framework = 'solid-vite';
    } else if (deps['astro']) {
      framework = 'astro';
    }

    let port: number | undefined;
    if (viteConfigFile) {
      const content = ctx.readTextIfExists(viteConfigFile);
      if (content) port = parsePortFromText(content);
    }
    if (!port && devScript) port = parsePortFromText(devScript);

    const commands = ctx.packageJson
      ? deriveCommandsFromScripts(ctx.packageJson.scripts, ctx.packageManager)
      : {};

    return {
      detectorId: 'vite-web',
      projectType: 'web',
      framework,
      adapter: 'vite-web',
      role: 'frontend',
      previewKind: 'web',
      packageManager: ctx.packageManager,
      commands,
      ...(port ? { port } : {}),
      confidence: viteConfigFile ? 0.98 : 0.92,
      reason: viteConfigFile
        ? `检测到 ${viteConfigFile} 与 Vite 项目结构（${framework}）`
        : `检测到 package.json 中的 Vite 依赖/脚本（${framework}）`,
    };
  },
};

/** 探测器 2：通用 Node Web 项目（Next / Nuxt / CRA / Webpack / Parcel / 常规 dev 脚本）。 */
export const nodeWebDetector: ProjectDetector = {
  id: 'node-web',
  priority: 70,
  detect(ctx) {
    const pkg = ctx.packageJson;
    if (!pkg) return null;
    const deps = allDeps(pkg);

    let framework: string | null = null;
    let defaultPort: number | undefined;
    if (deps['next']) {
      framework = 'nextjs';
      defaultPort = 3000;
    } else if (deps['nuxt']) {
      framework = 'nuxt';
      defaultPort = 3000;
    } else if (deps['react-scripts']) {
      framework = 'create-react-app';
      defaultPort = 3000;
    } else if (deps['astro']) {
      framework = 'astro';
      defaultPort = 4321;
    } else if (deps['webpack'] || deps['webpack-dev-server']) {
      framework = 'webpack';
      defaultPort = 8080;
    } else if (deps['parcel']) {
      framework = 'parcel';
      defaultPort = 1234;
    } else if (pkg.scripts['dev'] || pkg.scripts['start'] || pkg.scripts['serve']) {
      framework = 'node-web';
    }

    if (!framework) return null;
    const devScript = pkg.scripts['dev'] ?? pkg.scripts['start'] ?? pkg.scripts['serve'] ?? '';
    const port = parsePortFromText(devScript) ?? defaultPort;
    const commands = deriveCommandsFromScripts(pkg.scripts, ctx.packageManager);

    return {
      detectorId: 'node-web',
      projectType: 'web',
      framework,
      adapter: 'generic-web',
      role: 'frontend',
      previewKind: 'web',
      packageManager: ctx.packageManager,
      commands,
      ...(port ? { port } : {}),
      confidence: framework === 'node-web' ? 0.65 : 0.85,
      reason: `检测到 ${framework} Web 项目结构`,
    };
  },
};

/** 探测器 3：纯静态 HTML 目录。 */
export const staticWebDetector: ProjectDetector = {
  id: 'static-web',
  priority: 40,
  detect(ctx) {
    const hasRootIndex = ctx.topLevelFiles.some((file) => file.toLowerCase() === 'index.html');
    const hasPublicIndex =
      ctx.topLevelDirs.includes('public') && ctx.readTextIfExists('public/index.html') !== null;
    const hasDistIndex =
      ctx.topLevelDirs.includes('dist') && ctx.readTextIfExists('dist/index.html') !== null;
    const hasAnyHtml = ctx.topLevelFiles.some((file) => /\.html?$/i.test(file));

    if (!hasRootIndex && !hasPublicIndex && !hasDistIndex && !hasAnyHtml) return null;

    return {
      detectorId: 'static-web',
      projectType: 'web',
      framework: 'static-html',
      adapter: 'generic-web',
      role: 'static',
      previewKind: 'web',
      packageManager: ctx.packageJson ? ctx.packageManager : 'none',
      commands: {},
      confidence: hasRootIndex ? 0.6 : 0.45,
      reason: hasRootIndex
        ? '检测到根目录 index.html 纯静态 Web 结构'
        : '检测到 HTML 静态页面目录结构',
    };
  },
};

/** 创建预置官方 Web 探测器的注册表实例。 */
export function createDefaultProjectDetectorRegistry(): ProjectDetectorRegistry {
  const registry = new ProjectDetectorRegistry();
  registry.register(viteWebDetector);
  registry.register(nodeWebDetector);
  registry.register(staticWebDetector);
  return registry;
}

/** 扫描本地目录构造探测上下文。 */
export function inspectLocalDirectory(dirPath: string): DirectoryInspectContext {
  const entries = readdirSync(dirPath, { withFileTypes: true });
  const topLevelFiles = entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
  const topLevelDirs = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
  const packageJson = readPackageJson(dirPath);
  const packageManager = detectPackageManager(dirPath, packageJson);

  return {
    dirPath,
    topLevelFiles,
    topLevelDirs,
    packageJson,
    packageManager,
    readTextIfExists(relativePath: string): string | null {
      try {
        const full = resolveSafeOutputFilePath(dirPath, relativePath);
        if (!existsSync(full)) return null;
        return readFileSync(full, 'utf8');
      } catch {
        return null;
      }
    },
  };
}

export interface LocalProjectImportOptions {
  dirPath: string;
  name?: string;
  slug?: string;
  defaultRoute?: string;
  dryRun?: boolean;
  overwriteConfig?: boolean;
  designPreset?: DesignPreset | null;
  createDesignFile?: boolean;
  createRulesFile?: boolean;
  daxeProjectId?: string;
  detectorRegistry: ProjectDetectorRegistry;
}

export interface LocalProjectImportResult {
  dirPath: string;
  dryRun: boolean;
  detected: ProjectDetectionCandidate;
  config: StudioProjectConfig;
  existingConfigPreserved: boolean;
  writtenFiles: string[];
}

/** 探测本地已有目录并无损生成 `.daxe/*` 配置文件（不破坏原仓库已有文件）。 */
export function detectAndPrepareLocalImport(
  options: LocalProjectImportOptions,
): LocalProjectImportResult {
  const ctx = inspectLocalDirectory(options.dirPath);
  const detected = options.detectorRegistry.detectBest(ctx);
  if (!detected) {
    throw new StudioScaffolderError(
      'VALIDATION_ERROR',
      `未能从目录识别受支持的项目结构（当前支持 Vite / 通用 Node Web / 静态 HTML）：${options.dirPath}`,
    );
  }

  const projectName = options.name?.trim() || ctx.packageJson?.name?.trim() || basename(options.dirPath);
  const projectSlug = options.slug ?? slugifyProjectName(projectName);

  const configPath = resolveSafeOutputFilePath(options.dirPath, STUDIO_PROJECT_CONFIG_PATH);
  let existingConfigPreserved = false;
  let shouldWriteConfig = true;
  let config: StudioProjectConfig;

  if (existsSync(configPath) && !options.overwriteConfig) {
    const existingText = readFileSync(configPath, 'utf8');
    const parsedExisting = safeParseStudioProjectYaml(existingText);
    if (!parsedExisting.success) {
      throw new StudioScaffolderError(
        'CONFLICT',
        `目录已存在 ${STUDIO_PROJECT_CONFIG_PATH} 但校验未通过，如需重写请设置 overwriteConfig: true`,
        { issues: parsedExisting.error.issues },
      );
    }
    existingConfigPreserved = true;
    if (
      options.daxeProjectId &&
      parsedExisting.data.project.daxeProjectId !== options.daxeProjectId
    ) {
      // 保留原有全部配置字段，仅将关联的 daxeProjectId 落盘
      config = StudioProjectConfigSchema.parse({
        ...parsedExisting.data,
        project: {
          ...parsedExisting.data.project,
          daxeProjectId: options.daxeProjectId,
        },
      });
      shouldWriteConfig = true;
    } else {
      config = parsedExisting.data;
      shouldWriteConfig = false;
    }
  } else {
    const serviceId = detected.projectType === 'web' ? 'web' : detected.projectType;
    config = StudioProjectConfigSchema.parse({
      schemaVersion: STUDIO_PROJECT_CONFIG_SCHEMA_VERSION,
      project: {
        name: projectName,
        slug: projectSlug,
        type: detected.projectType,
        ...(options.daxeProjectId ? { daxeProjectId: options.daxeProjectId } : {}),
      },
      platforms: [
        {
          id: serviceId,
          target: detected.projectType === 'web' ? 'web' : detected.projectType === 'server' ? 'server' : 'custom',
          enabled: true,
          entryServiceId: serviceId,
        },
      ],
      services: [
        {
          id: serviceId,
          role: detected.role,
          adapter: detected.adapter,
          cwd: '.',
          packageManager: detected.packageManager,
          commands: detected.commands,
          ...(detected.port ? { port: detected.port } : {}),
        },
      ],
      design: {
        systemFile: STUDIO_DESIGN_SYSTEM_DEFAULT_PATH,
        ...(options.designPreset ? { presetId: options.designPreset.id } : {}),
      },
      preview: {
        kind: detected.previewKind,
        defaultServiceId: serviceId,
        ...(options.defaultRoute ? { defaultRoute: options.defaultRoute } : {}),
      },
    });
  }

  const writtenFiles: string[] = [];
  if (!options.dryRun) {
    const daxeDir = join(options.dirPath, '.daxe');
    mkdirSync(daxeDir, { recursive: true });

    if (shouldWriteConfig) {
      writeFileSync(configPath, serializeProjectConfig(config), 'utf8');
      writtenFiles.push(STUDIO_PROJECT_CONFIG_PATH);
    }

    const designPath = resolveSafeOutputFilePath(options.dirPath, STUDIO_DESIGN_SYSTEM_DEFAULT_PATH);
    if ((options.createDesignFile ?? true) && !existsSync(designPath)) {
      writeFileSync(designPath, buildStudioDesignMarkdown(config.project.name, options.designPreset), 'utf8');
      writtenFiles.push(STUDIO_DESIGN_SYSTEM_DEFAULT_PATH);
    }

    const rulesPath = resolveSafeOutputFilePath(options.dirPath, STUDIO_RULES_DEFAULT_PATH);
    if ((options.createRulesFile ?? true) && !existsSync(rulesPath)) {
      writeFileSync(rulesPath, buildStudioRulesMarkdown(config, { preset: options.designPreset }), 'utf8');
      writtenFiles.push(STUDIO_RULES_DEFAULT_PATH);
    }
  }

  return {
    dirPath: options.dirPath,
    dryRun: Boolean(options.dryRun),
    detected,
    config,
    existingConfigPreserved,
    writtenFiles,
  };
}
