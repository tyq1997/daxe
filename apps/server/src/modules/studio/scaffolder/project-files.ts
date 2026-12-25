import { createHash } from 'node:crypto';
import {
  serializeStudioProjectYaml,
  STUDIO_DESIGN_SYSTEM_DEFAULT_PATH,
  STUDIO_PROJECT_CONFIG_SCHEMA_VERSION,
  STUDIO_RULES_DEFAULT_PATH,
  StudioProjectConfigSchema,
  type DesignPreset,
  type PackageManager,
  type StudioPlatformTarget,
  type StudioProjectConfig,
  type StudioServiceCommands,
  type StudioServiceRole,
  type TemplateManifest,
} from '@daex/studio-core';

/** 将任意项目名称规范化为符合 `StudioSlugSchema` 的 slug（纯中文回退短哈希）。 */
export function slugifyProjectName(name: string): string {
  const normalized = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');
  if (normalized.length > 0 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(normalized)) {
    return normalized;
  }
  const digest = createHash('sha256').update(name.trim() || 'studio-project').digest('hex').slice(0, 8);
  return `studio-project-${digest}`;
}

export function buildScriptCommand(pm: PackageManager, scriptName: string): string {
  if (pm === 'npm') {
    return scriptName === 'test' ? 'npm test' : `npm run ${scriptName}`;
  }
  if (pm === 'yarn') {
    return `yarn ${scriptName}`;
  }
  if (pm === 'bun') {
    return `bun run ${scriptName}`;
  }
  return `pnpm run ${scriptName}`;
}

export function buildInstallCommand(pm: PackageManager): string | undefined {
  if (pm === 'pnpm') return 'pnpm install';
  if (pm === 'npm') return 'npm install';
  if (pm === 'yarn') return 'yarn install';
  if (pm === 'bun') return 'bun install';
  return undefined;
}

export function inferServiceRoleForProjectType(
  projectType: TemplateManifest['projectType'],
): StudioServiceRole {
  switch (projectType) {
    case 'server':
      return 'backend';
    case 'ai':
      return 'ai';
    case 'game':
      return 'game';
    case 'app':
      return 'desktop';
    case 'web':
      return 'frontend';
    default:
      return 'custom';
  }
}

export function deriveCommandsFromScripts(
  scripts: Record<string, string>,
  packageManager: PackageManager,
): StudioServiceCommands {
  if (packageManager === 'none') return {};
  const commands: StudioServiceCommands = {};
  const installCmd = buildInstallCommand(packageManager);
  if (installCmd) commands.install = installCmd;

  for (const key of ['dev', 'build', 'preview', 'test', 'lint', 'typecheck'] as const) {
    if (scripts[key]) {
      commands[key] = buildScriptCommand(packageManager, key);
    }
  }
  if (!commands.dev && scripts['start']) {
    commands.dev = buildScriptCommand(packageManager, 'start');
  }
  return commands;
}

export interface BuildTemplateProjectConfigInput {
  projectName: string;
  projectSlug: string;
  description?: string;
  manifest: TemplateManifest;
  packageManager: PackageManager;
  designPreset?: DesignPreset | null;
  daxeProjectId?: string;
  scriptsOverride?: Record<string, string>;
}

/** 基于模板清单生成合法的 `StudioProjectConfig`（兼容 Web 与未来 app/game/server/ai）。 */
export function buildStudioProjectConfigForTemplate(
  input: BuildTemplateProjectConfigInput,
): StudioProjectConfig {
  const { manifest, packageManager, designPreset } = input;
  const serviceId = manifest.projectType === 'web' ? 'web' : manifest.projectType;
  const role = inferServiceRoleForProjectType(manifest.projectType);
  const scripts = input.scriptsOverride ?? manifest.declarations.scripts;
  const commands = deriveCommandsFromScripts(scripts, packageManager);

  const platforms = manifest.platforms.map((target: StudioPlatformTarget, index) => ({
    id: index === 0 ? serviceId : `${target}-${index + 1}`,
    target,
    enabled: true,
    entryServiceId: serviceId,
  }));

  const defaultExt = manifest.daxeConfigTemplate;
  const extraExtensions =
    defaultExt && typeof defaultExt['extensions'] === 'object' && defaultExt['extensions'] !== null
      ? (defaultExt['extensions'] as Record<string, Record<string, unknown>>)
      : undefined;

  return StudioProjectConfigSchema.parse({
    schemaVersion: STUDIO_PROJECT_CONFIG_SCHEMA_VERSION,
    project: {
      name: input.projectName,
      slug: input.projectSlug,
      type: manifest.projectType,
      ...(input.description ? { description: input.description } : {}),
      templateId: manifest.id,
      templateVersion: manifest.version,
      ...(input.daxeProjectId ? { daxeProjectId: input.daxeProjectId } : {}),
    },
    platforms,
    services: [
      {
        id: serviceId,
        role,
        adapter: manifest.adapter,
        cwd: '.',
        packageManager,
        commands,
      },
    ],
    design: {
      systemFile: STUDIO_DESIGN_SYSTEM_DEFAULT_PATH,
      ...(designPreset ? { presetId: designPreset.id } : {}),
      ...(designPreset?.themeMode === 'dark'
        ? { themeMode: 'dark' }
        : designPreset?.themeMode === 'light'
          ? { themeMode: 'light' }
          : { themeMode: 'system' }),
    },
    preview: {
      kind: manifest.previewKind,
      defaultServiceId: serviceId,
    },
    ...(extraExtensions ? { extensions: extraExtensions } : {}),
  });
}

export function serializeProjectConfig(config: StudioProjectConfig): string {
  return serializeStudioProjectYaml(config, { includeHeaderComment: true });
}

/** 生成 `.daxe/DESIGN.md` 内容。 */
export function buildStudioDesignMarkdown(
  projectName: string,
  preset?: DesignPreset | null,
): string {
  if (preset) {
    return `${preset.designMarkdown.trim()}\n`;
  }
  return [
    `# ${projectName} 设计规范`,
    '',
    '## 视觉基调',
    '',
    '- 保持界面清晰、克制、对比度达标，优先复用现有语义化样式变量与组件。',
    '- 修改布局、配色或组件样式时，请同步更新本文件以保持团队与智能体上下文一致。',
    '',
    '## 通用约束',
    '',
    '- 使用 `4px` / `8px` 栅格间距与一致圆角层级。',
    '- 保持桌面端与移动端响应式可读性。',
    '- 表单与按钮必须提供清晰悬停态、聚焦态与禁用态。',
    '',
  ].join('\n');
}

/** 生成 `.daxe/rules.md` 内容，供后续 AI 智能体编码与审查自动遵循。 */
export function buildStudioRulesMarkdown(
  config: StudioProjectConfig,
  options: { template?: TemplateManifest | null; preset?: DesignPreset | null } = {},
): string {
  const primaryService = config.services[0];
  const commands = primaryService?.commands ?? {};
  const lines = [
    `# ${config.project.name} 开发约定（Daxe Studio）`,
    '',
    '## 项目概览',
    '',
    `- 项目类型：\`${config.project.type}\``,
    ...(primaryService ? [`- 运行适配器：\`${primaryService.adapter}\``] : []),
    ...(primaryService ? [`- 包管理器：\`${primaryService.packageManager}\``] : []),
    `- 配置文件：\`${'.daxe/project.yaml'}\``,
    `- 视觉规范：\`${config.design.systemFile}\`${options.preset ? `（预设：${options.preset.name} / \`${options.preset.id}\`）` : ''}`,
    ...(options.template
      ? [`- 来源模板：\`${options.template.id}@${options.template.version}\``]
      : []),
    '',
    '## 常用命令',
    '',
    ...(commands.install ? [`- 安装依赖：\`${commands.install}\``] : []),
    ...(commands.dev ? [`- 开发预览：\`${commands.dev}\``] : []),
    ...(commands.typecheck ? [`- 类型检查：\`${commands.typecheck}\``] : []),
    ...(commands.build ? [`- 生产构建：\`${commands.build}\``] : []),
    ...(commands.test ? [`- 运行测试：\`${commands.test}\``] : []),
    '',
    '## AI 协作与安全规范',
    '',
    `- 所有 UI 改动必须遵循 \`${STUDIO_DESIGN_SYSTEM_DEFAULT_PATH}\` 与已有语义化 CSS Token。`,
    `- 严禁在 \`${'.daxe/project.yaml'}\` 或源码中写入明文 API Key / Token / 私钥；仅使用 \`secret://\` 引用。`,
    `- 预览页面运行在独立跨源沙箱代理中，禁止尝试访问宿主 \`localStorage['daex.token']\` 或 \`window.daexDesktop\`。`,
    `- 每次较大改动后建议执行类型检查与构建验证，并保持改动范围聚焦。`,
    `- 本规范文件位于 \`${STUDIO_RULES_DEFAULT_PATH}\`，可按团队需要自由补充。`,
    '',
    '## AI 自主验证闭环（必须遵守）',
    '',
    '- 标准闭环：**修改代码 → `studio_get_status` 等 HMR/预览就绪 → `studio_get_errors` 确认 0 错误 → `studio_capture_preview` 截图肉眼自检排版/白屏 → 如有用户批注则调 `studio_resolve_annotation` 核销**。',
    '- 修改代码后必须调用 `studio_get_status`，确认 `phase=ready` 且 `hmrReady=true`（或对应的预览已重新就绪），再继续后续验证。',
    '- 必须调用 `studio_get_errors` 并确认 `errorCount=0`；仍存在编译、控制台或网络错误时先修复，不得直接宣告完成。',
    '- 必须调用 `studio_capture_preview` 获取截图并实际检查页面：确认不是白屏、布局没有溢出/重叠、关键文案与交互区域正常可见。',
    '- 验收前先调用 `studio_list_annotations` 拉取 `pending` 批注；逐条修复后调用 `studio_resolve_annotation` 写入核销说明，未核销的批注视为未完成。',
    '- 若工具返回中文参数错误、权限确认单或构建失败，先按提示处理或请求授权；不得伪造截图、错误数或核销结果。',
    '',
  ];
  return lines.join('\n');
}
