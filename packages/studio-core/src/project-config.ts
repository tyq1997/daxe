import { dump, JSON_SCHEMA, load, YAMLException } from 'js-yaml';
import { z } from 'zod';
import {
  EnvVarNameSchema,
  isSecretRef,
  PackageManagerSchema,
  PreviewKindSchema,
  RelativeSafePathSchema,
  SecretRefSchema,
  SemverSchema,
  StudioAdapterIdSchema,
  StudioIdentifierSchema,
  StudioIdSchema,
  StudioPlatformTargetSchema,
  StudioProjectTypeSchema,
  StudioSlugSchema,
  type PackageManager,
  type PreviewKind,
  type StudioProjectType,
} from './common.ts';

export const STUDIO_PROJECT_CONFIG_SCHEMA_VERSION = 1 as const;
export const STUDIO_CONFIG_DIR = '.daxe' as const;
export const STUDIO_PROJECT_CONFIG_PATH = '.daxe/project.yaml' as const;
export const STUDIO_DESIGN_SYSTEM_DEFAULT_PATH = '.daxe/DESIGN.md' as const;
export const STUDIO_RULES_DEFAULT_PATH = '.daxe/rules.md' as const;

/** 服务角色：支持单前端、前后端分离、多端与 AI 服务混合编排。 */
export const STUDIO_SERVICE_ROLES = [
  'frontend',
  'backend',
  'fullstack',
  'worker',
  'mobile',
  'desktop',
  'game',
  'ai',
  'static',
  'custom',
] as const;
export const StudioServiceRoleSchema = z.enum(STUDIO_SERVICE_ROLES);
export type StudioServiceRole = z.infer<typeof StudioServiceRoleSchema>;

/** 预览视口预设。 */
export const PREVIEW_VIEWPORT_PRESETS = ['desktop', 'tablet', 'mobile', 'responsive'] as const;
export const PreviewViewportPresetSchema = z.enum(PREVIEW_VIEWPORT_PRESETS);
export type PreviewViewportPreset = z.infer<typeof PreviewViewportPresetSchema>;

/** 多平台目标项（`platforms[]`）。 */
export const StudioPlatformConfigSchema = z
  .object({
    id: StudioIdentifierSchema,
    target: StudioPlatformTargetSchema,
    label: z.string().trim().min(1).max(80).optional(),
    enabled: z.boolean().default(true),
    entryServiceId: StudioIdentifierSchema.optional(),
    options: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export type StudioPlatformConfig = z.infer<typeof StudioPlatformConfigSchema>;
export type StudioPlatformConfigInput = z.input<typeof StudioPlatformConfigSchema>;

/** 服务命令映射。 */
export const StudioServiceCommandsSchema = z
  .object({
    install: z.string().trim().min(1).max(512).optional(),
    dev: z.string().trim().min(1).max(512).optional(),
    build: z.string().trim().min(1).max(512).optional(),
    preview: z.string().trim().min(1).max(512).optional(),
    test: z.string().trim().min(1).max(512).optional(),
    lint: z.string().trim().min(1).max(512).optional(),
    typecheck: z.string().trim().min(1).max(512).optional(),
  })
  .strict();
export type StudioServiceCommands = z.infer<typeof StudioServiceCommandsSchema>;

/**
 * 服务环境密钥引用：
 * - 允许指向整组密钥包的 `secret://...` 字符串；
 * - 或按环境变量名映射到各自的 `secret://...` 引用。
 * 任何非 `secret://` 的明文都会被拒绝。
 */
export const ServiceEnvRefSchema = z.union([
  SecretRefSchema,
  z.record(EnvVarNameSchema, SecretRefSchema),
]);
export type ServiceEnvRef = z.infer<typeof ServiceEnvRefSchema>;

/** 多服务项（`services[]`）。 */
export const StudioServiceConfigSchema = z
  .object({
    id: StudioIdentifierSchema,
    name: z.string().trim().min(1).max(120).optional(),
    role: StudioServiceRoleSchema.default('frontend'),
    adapter: StudioAdapterIdSchema,
    cwd: RelativeSafePathSchema.default('.'),
    packageManager: PackageManagerSchema.default('pnpm'),
    commands: StudioServiceCommandsSchema.default({}),
    port: z.number().int().min(1).max(65535).optional(),
    host: z.string().trim().min(1).max(128).default('127.0.0.1'),
    healthcheckPath: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .refine((v) => v.startsWith('/'), 'healthcheckPath 必须以 / 开头')
      .default('/'),
    envRef: ServiceEnvRefSchema.optional(),
    autoStart: z.boolean().default(true),
    dependsOn: z.array(StudioIdentifierSchema).default([]),
  })
  .strict();
export type StudioServiceConfig = z.infer<typeof StudioServiceConfigSchema>;
export type StudioServiceConfigInput = z.input<typeof StudioServiceConfigSchema>;

/** 项目基础元信息。 */
export const StudioProjectMetaSchema = z
  .object({
    id: StudioIdSchema.optional(),
    name: z.string().trim().min(1, '项目名称不能为空').max(120),
    slug: StudioSlugSchema.optional(),
    type: StudioProjectTypeSchema.default('web'),
    description: z.string().max(2000).optional(),
    templateId: StudioSlugSchema.optional(),
    templateVersion: SemverSchema.optional(),
    daxeProjectId: StudioIdSchema.optional(),
  })
  .strict();
export type StudioProjectMeta = z.infer<typeof StudioProjectMetaSchema>;
export type StudioProjectMetaInput = z.input<typeof StudioProjectMetaSchema>;

/** 设计系统配置（`.daxe/DESIGN.md` 等）。 */
export const StudioDesignConfigSchema = z
  .object({
    systemFile: RelativeSafePathSchema.default(STUDIO_DESIGN_SYSTEM_DEFAULT_PATH),
    presetId: StudioSlugSchema.optional(),
    themeMode: z.enum(['light', 'dark', 'system']).default('system'),
    tokensFile: RelativeSafePathSchema.optional(),
  })
  .strict();
export type StudioDesignConfig = z.infer<typeof StudioDesignConfigSchema>;

const DEFAULT_DESIGN_CONFIG: StudioDesignConfig = {
  systemFile: STUDIO_DESIGN_SYSTEM_DEFAULT_PATH,
  themeMode: 'system',
};

/** 预览配置。 */
export const StudioPreviewConfigSchema = z
  .object({
    kind: PreviewKindSchema.default('web'),
    defaultServiceId: StudioIdentifierSchema.optional(),
    defaultRoute: z
      .string()
      .trim()
      .min(1)
      .max(512)
      .refine((v) => v.startsWith('/'), 'defaultRoute 必须以 / 开头')
      .default('/'),
    defaultViewport: PreviewViewportPresetSchema.default('desktop'),
    autoOpen: z.boolean().default(true),
    injectBridge: z.boolean().default(true),
    idleTimeoutSec: z.number().int().min(30).max(86_400).default(900),
  })
  .strict();
export type StudioPreviewConfig = z.infer<typeof StudioPreviewConfigSchema>;

const DEFAULT_PREVIEW_CONFIG: StudioPreviewConfig = {
  kind: 'web',
  defaultRoute: '/',
  defaultViewport: 'desktop',
  autoOpen: true,
  injectBridge: true,
  idleTimeoutSec: 900,
};

/** Git 协作与安全回滚配置。 */
export const StudioGitConfigSchema = z
  .object({
    autoInit: z.boolean().default(true),
    snapshotBeforeAiEdit: z.boolean().default(true),
    defaultBranch: z.string().trim().min(1).max(128).default('main'),
    ignorePatterns: z.array(z.string().trim().min(1).max(256)).default([]),
  })
  .strict();
export type StudioGitConfig = z.infer<typeof StudioGitConfigSchema>;

const DEFAULT_GIT_CONFIG: StudioGitConfig = {
  autoInit: true,
  snapshotBeforeAiEdit: true,
  defaultBranch: 'main',
  ignorePatterns: [],
};

/** 智能体协作与自检配置。 */
export const StudioAgentsConfigSchema = z
  .object({
    rulesFile: RelativeSafePathSchema.default(STUDIO_RULES_DEFAULT_PATH),
    defaultAgentId: StudioIdSchema.optional(),
    defaultModel: z.string().trim().min(1).max(128).optional(),
    autoVerifyAfterEdit: z.boolean().default(true),
    capturePreviewOnVerify: z.boolean().default(true),
    allowAutoInstallDeps: z.boolean().default(false),
  })
  .strict();
export type StudioAgentsConfig = z.infer<typeof StudioAgentsConfigSchema>;

const DEFAULT_AGENTS_CONFIG: StudioAgentsConfig = {
  rulesFile: STUDIO_RULES_DEFAULT_PATH,
  autoVerifyAfterEdit: true,
  capturePreviewOnVerify: true,
  allowAutoInstallDeps: false,
};

/**
 * 敏感字段名模式：即使在 `extensions` 或 `options` 扩展区，也不允许落明文密钥，
 * 字符串值必须以 `secret://` 引用形式出现。
 */
const SENSITIVE_KEY_RE =
  /(?:^|[_-])(?:api[_-]?key|secret(?:[_-]?key)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|password|passwd|private[_-]?key|client[_-]?secret|webhook[_-]?secret)$/i;

/** 常见明文密钥特征（用于防止密钥误写入任意字段）。 */
const PLAINTEXT_SECRET_VALUE_RE =
  /^(?:sk-[a-zA-Z0-9_-]{16,}|gh[pousr]_[a-zA-Z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;

export interface PlaintextSecretViolation {
  path: string;
  reason: string;
}

/** 递归扫描配置对象，拦截任何疑似明文密钥或未走 `secret://` 的敏感字段。 */
export function findPlaintextSecretViolations(
  value: unknown,
  currentPath = '$',
): PlaintextSecretViolation[] {
  const violations: PlaintextSecretViolation[] = [];

  const visit = (node: unknown, path: string, keyName?: string): void => {
    if (typeof node === 'string') {
      const trimmed = node.trim();
      if (keyName && SENSITIVE_KEY_RE.test(keyName)) {
        if (!isSecretRef(trimmed)) {
          violations.push({
            path,
            reason: `敏感字段 "${keyName}" 禁止落明文密钥，必须使用 secret:// 引用`,
          });
        }
        return;
      }
      if (PLAINTEXT_SECRET_VALUE_RE.test(trimmed)) {
        violations.push({
          path,
          reason: '检测到疑似明文密钥/私钥，请改为 secret:// 引用',
        });
      }
      return;
    }

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        visit(node[i], `${path}[${i}]`);
      }
      return;
    }

    if (node && typeof node === 'object') {
      for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
        const nextPath = `${path}.${key}`;
        if (key === 'env' || key === 'secrets') {
          violations.push({
            path: nextPath,
            reason: `禁止使用 "${key}" 写入明文环境变量或密钥，请改用 envRef（仅允许 secret:// 引用）`,
          });
          continue;
        }
        visit(child, nextPath, key);
      }
    }
  };

  visit(value, currentPath);
  return violations;
}

/** `.daxe/project.yaml` 根协议 Schema（`schemaVersion: 1`）。 */
export const StudioProjectConfigSchema = z
  .object({
    schemaVersion: z.literal(STUDIO_PROJECT_CONFIG_SCHEMA_VERSION),
    project: StudioProjectMetaSchema,
    platforms: z.array(StudioPlatformConfigSchema).default([]),
    services: z.array(StudioServiceConfigSchema).min(1, '至少需要配置一个服务 (services)'),
    design: StudioDesignConfigSchema.default(DEFAULT_DESIGN_CONFIG),
    preview: StudioPreviewConfigSchema.default(DEFAULT_PREVIEW_CONFIG),
    git: StudioGitConfigSchema.default(DEFAULT_GIT_CONFIG),
    agents: StudioAgentsConfigSchema.default(DEFAULT_AGENTS_CONFIG),
    extensions: z.record(StudioIdentifierSchema, z.record(z.string(), z.unknown())).optional(),
  })
  .strict()
  .superRefine((config, ctx) => {
    // 1. 校验平台 ID 唯一性
    const platformIds = new Set<string>();
    for (let i = 0; i < config.platforms.length; i++) {
      const platform = config.platforms[i];
      if (!platform) continue;
      if (platformIds.has(platform.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['platforms', i, 'id'],
          message: `存在重复的平台 ID：${platform.id}`,
        });
      }
      platformIds.add(platform.id);
    }

    // 2. 校验服务 ID 唯一性
    const serviceIds = new Set<string>();
    for (let i = 0; i < config.services.length; i++) {
      const service = config.services[i];
      if (!service) continue;
      if (serviceIds.has(service.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['services', i, 'id'],
          message: `存在重复的服务 ID：${service.id}`,
        });
      }
      serviceIds.add(service.id);
    }

    // 3. 校验服务依赖引用合法且无自依赖
    for (let i = 0; i < config.services.length; i++) {
      const service = config.services[i];
      if (!service) continue;
      for (let j = 0; j < service.dependsOn.length; j++) {
        const dep = service.dependsOn[j];
        if (!dep) continue;
        if (dep === service.id) {
          ctx.addIssue({
            code: 'custom',
            path: ['services', i, 'dependsOn', j],
            message: `服务 "${service.id}" 不能依赖自身`,
          });
        } else if (!serviceIds.has(dep)) {
          ctx.addIssue({
            code: 'custom',
            path: ['services', i, 'dependsOn', j],
            message: `服务 "${service.id}" 依赖的未知服务 ID：${dep}`,
          });
        }
      }
    }

    // 4. 校验平台入口服务引用合法
    for (let i = 0; i < config.platforms.length; i++) {
      const platform = config.platforms[i];
      if (platform?.entryServiceId && !serviceIds.has(platform.entryServiceId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['platforms', i, 'entryServiceId'],
          message: `平台 "${platform.id}" 引用的未知服务 ID：${platform.entryServiceId}`,
        });
      }
    }

    // 5. 校验 preview.defaultServiceId 引用合法
    if (config.preview.defaultServiceId && !serviceIds.has(config.preview.defaultServiceId)) {
      ctx.addIssue({
        code: 'custom',
        path: ['preview', 'defaultServiceId'],
        message: `preview.defaultServiceId 引用了未知服务 ID：${config.preview.defaultServiceId}`,
      });
    }

    // 6. 校验无明文密钥混入（含 extensions / platform.options）
    const violations = findPlaintextSecretViolations(config);
    for (const violation of violations) {
      ctx.addIssue({
        code: 'custom',
        path: violation.path
          .replace(/^\$\.?/, '')
          .split('.')
          .filter(Boolean),
        message: violation.reason,
      });
    }
  });

export type StudioProjectConfig = z.infer<typeof StudioProjectConfigSchema>;
export type StudioProjectConfigInput = z.input<typeof StudioProjectConfigSchema>;

export type StudioProjectConfigErrorCode =
  'YAML_SYNTAX' | 'INVALID_DOCUMENT' | 'PLAINTEXT_SECRET' | 'SCHEMA_VALIDATION';

export interface StudioProjectConfigIssue {
  path: string;
  message: string;
}

/** 解析或序列化 `.daxe/project.yaml` 时的结构化错误。 */
export class StudioProjectConfigError extends Error {
  readonly code: StudioProjectConfigErrorCode;
  readonly issues: readonly StudioProjectConfigIssue[];

  constructor(
    code: StudioProjectConfigErrorCode,
    message: string,
    issues: readonly StudioProjectConfigIssue[] = [],
  ) {
    super(message);
    this.name = 'StudioProjectConfigError';
    this.code = code;
    this.issues = issues;
  }
}

export type SafeParseStudioProjectYamlResult =
  | { success: true; data: StudioProjectConfig }
  | { success: false; error: StudioProjectConfigError };

/** 安全解析 `.daxe/project.yaml` 文本，不抛出异常。 */
export function safeParseStudioProjectYaml(yamlText: string): SafeParseStudioProjectYamlResult {
  if (typeof yamlText !== 'string' || yamlText.trim().length === 0) {
    return {
      success: false,
      error: new StudioProjectConfigError('INVALID_DOCUMENT', '.daxe/project.yaml 内容不能为空', [
        { path: '$', message: '文档为空' },
      ]),
    };
  }

  let raw: unknown;
  try {
    raw = load(yamlText, { schema: JSON_SCHEMA });
  } catch (err) {
    const detail = err instanceof YAMLException ? err.message : String(err);
    return {
      success: false,
      error: new StudioProjectConfigError('YAML_SYNTAX', `YAML 语法解析失败：${detail}`, [
        { path: '$', message: detail },
      ]),
    };
  }

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      success: false,
      error: new StudioProjectConfigError(
        'INVALID_DOCUMENT',
        '.daxe/project.yaml 根节点必须是映射对象',
        [{ path: '$', message: '根节点必须是 YAML 映射（key-value 对象）' }],
      ),
    };
  }

  // 先做明文密钥扫描，优先给出明确的安全拦截错误码
  const secretViolations = findPlaintextSecretViolations(raw);
  if (secretViolations.length > 0) {
    return {
      success: false,
      error: new StudioProjectConfigError(
        'PLAINTEXT_SECRET',
        secretViolations.map((v) => `${v.path}: ${v.reason}`).join('; '),
        secretViolations.map((v) => ({ path: v.path, message: v.reason })),
      ),
    };
  }

  const parsed = StudioProjectConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issues: StudioProjectConfigIssue[] = parsed.error.issues.map((issue) => ({
      path: issue.path.length > 0 ? issue.path.join('.') : '$',
      message: issue.message,
    }));
    return {
      success: false,
      error: new StudioProjectConfigError(
        'SCHEMA_VALIDATION',
        `.daxe/project.yaml 校验失败：${issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`,
        issues,
      ),
    };
  }

  return { success: true, data: parsed.data };
}

/** 解析并校验 `.daxe/project.yaml` 文本，失败抛出 `StudioProjectConfigError`。 */
export function parseStudioProjectYaml(yamlText: string): StudioProjectConfig {
  const result = safeParseStudioProjectYaml(yamlText);
  if (!result.success) {
    throw result.error;
  }
  return result.data;
}

export interface SerializeStudioProjectYamlOptions {
  /** 是否在顶部附加标准说明注释（默认 true）。 */
  includeHeaderComment?: boolean;
}

/** 校验并序列化为确定性格式的 `.daxe/project.yaml` 文本。 */
export function serializeStudioProjectYaml(
  config: StudioProjectConfigInput | StudioProjectConfig,
  options: SerializeStudioProjectYamlOptions = {},
): string {
  const secretViolations = findPlaintextSecretViolations(config);
  if (secretViolations.length > 0) {
    throw new StudioProjectConfigError(
      'PLAINTEXT_SECRET',
      secretViolations.map((v) => `${v.path}: ${v.reason}`).join('; '),
      secretViolations.map((v) => ({ path: v.path, message: v.reason })),
    );
  }

  const parsed = StudioProjectConfigSchema.safeParse(config);
  if (!parsed.success) {
    const issues: StudioProjectConfigIssue[] = parsed.error.issues.map((issue) => ({
      path: issue.path.length > 0 ? issue.path.join('.') : '$',
      message: issue.message,
    }));
    throw new StudioProjectConfigError(
      'SCHEMA_VALIDATION',
      `.daxe/project.yaml 序列化校验失败：${issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`,
      issues,
    );
  }

  const body = dump(parsed.data, {
    schema: JSON_SCHEMA,
    indent: 2,
    lineWidth: 120,
    noRefs: true,
    sortKeys: false,
    quotingType: "'",
  });

  if (options.includeHeaderComment === false) {
    return body;
  }
  return `# Daxe Studio Project Configuration (schemaVersion: ${STUDIO_PROJECT_CONFIG_SCHEMA_VERSION})\n# 密钥仅允许使用 secret:// 引用，严禁写入明文。\n${body}`;
}

export interface CreateDefaultStudioProjectConfigOptions {
  name: string;
  slug?: string;
  type?: StudioProjectType;
  adapter?: string;
  packageManager?: PackageManager;
  devCommand?: string;
  buildCommand?: string;
  port?: number;
  previewKind?: PreviewKind;
  designPresetId?: string;
  templateId?: string;
  templateVersion?: string;
  daxeProjectId?: string;
}

/** 为脚手架与本地目录导入生成符合规范的默认 `.daxe/project.yaml` 配置对象。 */
export function createDefaultStudioProjectConfig(
  options: CreateDefaultStudioProjectConfigOptions,
): StudioProjectConfig {
  const projectType: StudioProjectType = options.type ?? 'web';
  const serviceId = projectType === 'web' ? 'web' : projectType;
  const adapter = options.adapter ?? (projectType === 'web' ? 'vite-web' : 'generic-web');
  const previewKind: PreviewKind = options.previewKind ?? 'web';

  return StudioProjectConfigSchema.parse({
    schemaVersion: STUDIO_PROJECT_CONFIG_SCHEMA_VERSION,
    project: {
      name: options.name,
      ...(options.slug ? { slug: options.slug } : {}),
      type: projectType,
      ...(options.templateId ? { templateId: options.templateId } : {}),
      ...(options.templateVersion ? { templateVersion: options.templateVersion } : {}),
      ...(options.daxeProjectId ? { daxeProjectId: options.daxeProjectId } : {}),
    },
    platforms: [
      {
        id: serviceId,
        target:
          projectType === 'web'
            ? 'web'
            : projectType === 'server'
              ? 'server'
              : projectType === 'ai'
                ? 'ai'
                : 'custom',
        enabled: true,
        entryServiceId: serviceId,
      },
    ],
    services: [
      {
        id: serviceId,
        role: projectType === 'server' ? 'backend' : projectType === 'ai' ? 'ai' : 'frontend',
        adapter,
        cwd: '.',
        packageManager: options.packageManager ?? 'pnpm',
        commands: {
          ...(options.devCommand ? { dev: options.devCommand } : {}),
          ...(options.buildCommand ? { build: options.buildCommand } : {}),
        },
        ...(options.port ? { port: options.port } : {}),
      },
    ],
    design: {
      systemFile: STUDIO_DESIGN_SYSTEM_DEFAULT_PATH,
      ...(options.designPresetId ? { presetId: options.designPresetId } : {}),
    },
    preview: {
      kind: previewKind,
      defaultServiceId: serviceId,
    },
  });
}
