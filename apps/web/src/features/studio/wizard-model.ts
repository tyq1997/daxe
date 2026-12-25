/**
 * Studio 向导步骤状态机、本地目录结构自动探测与工作台布局偏好持久化模型。
 *
 * 纯函数实现，无 DOM 硬依赖，可直接通过 `node:test` 进行确定性单元测试。
 */

import {
  defaultProjectTypeRegistry,
  type PackageManager,
  type PreviewViewportPreset,
  type ProjectTypeRegistry,
  type StudioDesignPreset,
  type StudioImportDetection,
  type StudioPlatformTarget,
  type StudioProjectType,
  type StudioTemplateItem,
} from './contracts.ts';

export type WizardStep = 1 | 2 | 3;
export type StudioLayoutMode = 'focus' | 'dev';
export type StudioSplitDirection = 'horizontal' | 'vertical';
export type StudioChatSplitMode = 'single' | 'dual';
export type StudioRightWorkspaceTab = 'preview' | 'diff' | 'data' | 'code' | 'logs';

export interface StudioVisualRoute {
  path: string;
  label: string;
  source: 'entry' | 'page' | 'visited' | 'annotation' | 'custom';
  isBlank?: boolean;
}
export type StudioBottomTab = 'runtime' | 'build' | 'problems';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface StudioCreateOptions {
  gitInit: boolean;
  installDeps: boolean;
  autoStartPreview: boolean;
  writeProjectMemory: boolean;
}

export interface StudioCreateWizardState {
  step: WizardStep;
  projectTypeId: string;
  projectType: StudioProjectType;
  platform: StudioPlatformTarget;
  templateId: string;
  designPresetId: string | null;
  projectName: string;
  projectSlug: string;
  slugTouched: boolean;
  baseDirectory: string;
  daxeProjectId: string;
  variables: Record<string, string | boolean | number>;
  options: StudioCreateOptions;
}

export function slugifyProjectName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned || 'my-web-app';
}

const WINDOWS_RESERVED_FOLDER_NAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);

/** 按项目名生成安全的文件夹名（保留中文等 Unicode 名称，仅过滤系统非法路径字符）。 */
export function sanitizeProjectFolderName(projectName: string, fallbackSlug?: string): string {
  const cleaned = projectName
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/-+/g, '-')
    .replace(/^[.\s-]+|[.\s-]+$/g, '')
    .slice(0, 80)
    .replace(/[.\s-]+$/g, '');
  if (
    !cleaned ||
    cleaned === '.' ||
    cleaned === '..' ||
    WINDOWS_RESERVED_FOLDER_NAMES.has(cleaned.toLowerCase())
  ) {
    return slugifyProjectName(fallbackSlug || projectName);
  }
  return cleaned;
}

/** 拼接基础目录与项目子目录，自动保留 Windows `\` 或 POSIX `/` 路径分隔符。 */
export function resolveTargetProjectPath(baseDirectory: string, slugOrName: string): string {
  const base = baseDirectory.trim();
  if (!base) return '';
  const leaf = slugOrName.trim().replace(/^[\\/]+|[\\/]+$/g, '');
  if (!leaf) return base;
  const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/';
  const trimmedBase = base.replace(/[\\/]+$/, '');
  const baseTail = trimmedBase.split(/[\\/]/).at(-1) ?? '';
  if (baseTail.toLowerCase() === leaf.toLowerCase()) {
    return trimmedBase;
  }
  return `${trimmedBase}${sep}${leaf}`;
}

export function createInitialWizardState(input?: {
  defaultBaseDir?: string;
  daxeProjectId?: string;
  initialTemplateId?: string;
  registry?: ProjectTypeRegistry;
}): StudioCreateWizardState {
  const registry = input?.registry ?? defaultProjectTypeRegistry;
  const firstEnabled = registry.list({ enabledOnly: true })[0] ?? registry.list()[0];
  const projectType: StudioProjectType = firstEnabled?.type ?? 'web';
  const platform: StudioPlatformTarget = firstEnabled?.defaultPlatforms[0] ?? 'web';
  const initialName = 'my-studio-app';
  return {
    step: 1,
    projectTypeId: firstEnabled?.id ?? 'web',
    projectType,
    platform,
    templateId: input?.initialTemplateId ?? 'web-react-vite',
    designPresetId: 'minimal-mono',
    projectName: initialName,
    projectSlug: slugifyProjectName(initialName),
    slugTouched: false,
    baseDirectory: input?.defaultBaseDir?.trim() ?? '',
    daxeProjectId: input?.daxeProjectId?.trim() ?? '',
    variables: {},
    options: {
      gitInit: true,
      installDeps: true,
      autoStartPreview: true,
      writeProjectMemory: true,
    },
  };
}

/** 第一步选择项目类型：仅允许选择在 `ProjectTypeRegistry` 中 `enabled === true` 的类型。 */
export function selectWizardProjectType(
  state: StudioCreateWizardState,
  typeId: string,
  registry: ProjectTypeRegistry = defaultProjectTypeRegistry,
  templates: readonly StudioTemplateItem[] = [],
): StudioCreateWizardState {
  const descriptor = registry.get(typeId);
  if (!descriptor || !descriptor.enabled) {
    return state;
  }
  const nextPlatform = descriptor.defaultPlatforms[0] ?? 'web';
  const matchingTemplates = templates.filter((item) => item.projectType === descriptor.type);
  const keepCurrentTemplate = matchingTemplates.some((item) => item.id === state.templateId);
  const nextTemplate = keepCurrentTemplate ? undefined : matchingTemplates[0];
  return {
    ...state,
    projectTypeId: descriptor.id,
    projectType: descriptor.type,
    platform: nextPlatform,
    ...(nextTemplate
      ? {
          templateId: nextTemplate.id,
          designPresetId: nextTemplate.supportsDesignPreset
            ? (nextTemplate.defaultDesignPresetId ?? state.designPresetId)
            : null,
          variables: buildDefaultVariableValues(nextTemplate),
        }
      : templates.length > 0 && !keepCurrentTemplate
        ? { templateId: '' }
        : {}),
  };
}

export function buildDefaultVariableValues(
  template: StudioTemplateItem | undefined,
): Record<string, string | boolean | number> {
  if (!template) return {};
  const values: Record<string, string | boolean | number> = {};
  for (const variable of template.variables) {
    if (variable.defaultValue !== undefined) {
      values[variable.key] = variable.defaultValue;
    } else if (variable.type === 'boolean') {
      values[variable.key] = false;
    } else if (variable.type === 'select' && variable.options?.[0]) {
      values[variable.key] = variable.options[0].value;
    } else {
      values[variable.key] = '';
    }
  }
  return values;
}

/** 第二步选择模板，自动同步模板默认 `DESIGN.md` 预设与变量默认值。 */
export function selectWizardTemplate(
  state: StudioCreateWizardState,
  template: StudioTemplateItem,
  availablePresets: readonly StudioDesignPreset[] = [],
): StudioCreateWizardState {
  let nextPresetId: string | null = state.designPresetId;
  if (!template.supportsDesignPreset) {
    nextPresetId = null;
  } else if (template.defaultDesignPresetId) {
    const exists =
      availablePresets.length === 0 ||
      availablePresets.some((preset) => preset.id === template.defaultDesignPresetId);
    if (exists) nextPresetId = template.defaultDesignPresetId;
  }
  return {
    ...state,
    templateId: template.id,
    platform: template.platforms.includes(state.platform)
      ? state.platform
      : (template.platforms[0] ?? state.platform),
    designPresetId: nextPresetId,
    variables: buildDefaultVariableValues(template),
  };
}

export function updateWizardProjectName(
  state: StudioCreateWizardState,
  projectName: string,
): StudioCreateWizardState {
  return {
    ...state,
    projectName,
    projectSlug: state.slugTouched ? state.projectSlug : slugifyProjectName(projectName),
  };
}

export interface WizardStepValidation {
  ok: boolean;
  reason?: string;
}

export function validateWizardStep(
  state: StudioCreateWizardState,
  step: WizardStep = state.step,
  context: {
    registry?: ProjectTypeRegistry;
    templates?: readonly StudioTemplateItem[];
  } = {},
): WizardStepValidation {
  const registry = context.registry ?? defaultProjectTypeRegistry;
  if (step === 1) {
    const descriptor = registry.get(state.projectTypeId);
    if (!descriptor) return { ok: false, reason: '请选择一个有效的项目类型' };
    if (!descriptor.enabled) {
      return { ok: false, reason: `「${descriptor.name}」目前处于扩展占位阶段，首发请选择已开放类型` };
    }
    return { ok: true };
  }
  if (step === 2) {
    if (!state.templateId.trim()) {
      return { ok: false, reason: '请选择一套项目模板' };
    }
    if (context.templates && context.templates.length > 0) {
      const selected = context.templates.find((item) => item.id === state.templateId);
      if (!selected) return { ok: false, reason: '所选模板不存在或与当前项目类型不匹配' };
      for (const variable of selected.variables) {
        if (!variable.required) continue;
        const val = state.variables[variable.key];
        if (val === undefined || val === null || String(val).trim() === '') {
          return { ok: false, reason: `请填写模板必填参数「${variable.label}」` };
        }
      }
    }
    return { ok: true };
  }
  // step === 3
  if (!state.projectName.trim()) {
    return { ok: false, reason: '请输入项目名称' };
  }
  if (!state.baseDirectory.trim()) {
    return { ok: false, reason: '请选择或输入项目保存的目标目录' };
  }
  return { ok: true };
}

export function advanceWizardStep(
  state: StudioCreateWizardState,
  context: {
    registry?: ProjectTypeRegistry;
    templates?: readonly StudioTemplateItem[];
  } = {},
): { state: StudioCreateWizardState; validation: WizardStepValidation } {
  const validation = validateWizardStep(state, state.step, context);
  if (!validation.ok || state.step >= 3) {
    return { state, validation };
  }
  return {
    state: { ...state, step: (state.step + 1) as WizardStep },
    validation,
  };
}

export function retreatWizardStep(state: StudioCreateWizardState): StudioCreateWizardState {
  if (state.step <= 1) return state;
  return { ...state, step: (state.step - 1) as WizardStep };
}

/**
 * 纯函数本地目录结构推断器（与 `@daex/studio-core` `StudioAdapterDetectInput` 语义一致）：
 * 根据目录文件列表与可选 `package.json` 自动推断框架、适配器、包管理器与启动命令。
 */
export function inferWebProjectStructure(input: {
  projectRoot: string;
  files?: readonly string[];
  packageJson?: Record<string, unknown> | null;
  hasDaxeConfig?: boolean;
}): StudioImportDetection {
  const files = (input.files ?? []).map((f) => f.replace(/\\/g, '/'));
  const fileSet = new Set(files.map((f) => f.toLowerCase()));
  const pkg = input.packageJson ?? null;
  const rawRoot = input.projectRoot.trim().replace(/[\\/]+$/, '');
  const dirLeaf = rawRoot.split(/[\\/]/).filter(Boolean).at(-1) || 'imported-web-project';

  const pkgName = typeof pkg?.['name'] === 'string' && pkg['name'].trim() ? pkg['name'].trim() : dirLeaf;
  const packageManagerField = typeof pkg?.['packageManager'] === 'string' ? pkg['packageManager'] : '';

  let packageManager: PackageManager = 'npm';
  if (packageManagerField.startsWith('pnpm') || fileSet.has('pnpm-lock.yaml')) {
    packageManager = 'pnpm';
  } else if (packageManagerField.startsWith('bun') || fileSet.has('bun.lockb') || fileSet.has('bun.lock')) {
    packageManager = 'bun';
  } else if (packageManagerField.startsWith('yarn') || fileSet.has('yarn.lock')) {
    packageManager = 'yarn';
  } else if (pkg || fileSet.has('package-lock.json') || fileSet.has('package.json')) {
    packageManager = 'npm';
  } else {
    packageManager = 'none';
  }

  const deps: Record<string, string> = {
    ...(pkg?.['dependencies'] && typeof pkg['dependencies'] === 'object'
      ? (pkg['dependencies'] as Record<string, string>)
      : {}),
    ...(pkg?.['devDependencies'] && typeof pkg['devDependencies'] === 'object'
      ? (pkg['devDependencies'] as Record<string, string>)
      : {}),
  };
  const scripts: Record<string, string> =
    pkg?.['scripts'] && typeof pkg['scripts'] === 'object'
      ? (pkg['scripts'] as Record<string, string>)
      : {};

  const hasVite =
    Boolean(deps['vite']) ||
    ['vite.config.ts', 'vite.config.js', 'vite.config.mts', 'vite.config.mjs'].some((f) =>
      fileSet.has(f),
    ) ||
    Object.values(scripts).some((cmd) => typeof cmd === 'string' && /\bvite\b/.test(cmd));

  const hasReact = Boolean(deps['react'] || deps['react-dom']);
  const hasVue = Boolean(deps['vue']);
  const hasSvelte = Boolean(deps['svelte']);
  const hasNext = Boolean(deps['next']);

  let framework = '静态 HTML / Web';
  let adapter = 'generic-web';
  let confidence = 0.72;
  const notes: string[] = [];

  if (hasVite) {
    adapter = 'vite-web';
    confidence = 0.96;
    if (hasReact) framework = 'React + Vite';
    else if (hasVue) framework = 'Vue + Vite';
    else if (hasSvelte) framework = 'Svelte + Vite';
    else framework = 'Vite Web';
    notes.push('已识别 Vite 构建配置，支持 WebSocket HMR 秒级热更新与无侵入代理注入');
  } else if (hasNext) {
    adapter = 'generic-web';
    framework = 'Next.js (Web)';
    confidence = 0.85;
    notes.push('已识别 Next.js 项目，通过 generic-web 适配器托管开发服务');
  } else if (pkg) {
    adapter = 'generic-web';
    framework = hasReact ? 'React Web' : hasVue ? 'Vue Web' : 'Node 前端项目';
    confidence = 0.8;
  } else {
    adapter = 'generic-web';
    framework = '纯静态网页目录';
    confidence = fileSet.has('index.html') ? 0.9 : 0.65;
    notes.push('未检测到 package.json，将使用内置静态托管服务并提供变更自动刷新');
  }

  const runPrefix =
    packageManager === 'pnpm'
      ? 'pnpm run'
      : packageManager === 'yarn'
        ? 'yarn'
        : packageManager === 'bun'
          ? 'bun run'
          : 'npm run';

  let devCommand = '内置静态托管 (generic-web)';
  if (packageManager !== 'none') {
    if (scripts['dev']) devCommand = `${runPrefix} dev`;
    else if (scripts['start']) devCommand = `${runPrefix} start`;
    else if (hasVite) devCommand = packageManager === 'pnpm' ? 'pnpm exec vite' : 'npx vite';
  }

  const buildCommand =
    packageManager !== 'none' && scripts['build'] ? `${runPrefix} build` : undefined;

  const hasDaxeConfig = Boolean(input.hasDaxeConfig || fileSet.has('.daxe/project.yaml'));
  if (hasDaxeConfig) {
    notes.push('检测到已有 .daxe/project.yaml，导入时将保留现有项目配置');
  } else {
    notes.push('将在不改动原有业务代码的前提下自动生成 .daxe/project.yaml');
  }

  return {
    projectRoot: rawRoot || input.projectRoot,
    suggestedName: pkgName,
    framework,
    adapter,
    packageManager,
    devCommand,
    ...(buildCommand ? { buildCommand } : {}),
    previewKind: 'web',
    hasDaxeConfig,
    confidence,
    notes,
  };
}

/* ---------- 工作台布局模式与分栏比例持久化 ---------- */

const LAYOUT_MODE_KEY = 'daex.studio.layoutMode';
const SPLIT_DIRECTION_KEY = 'daex.studio.splitDirection';
const CHAT_SPLIT_MODE_KEY = 'daex.studio.chatSplitMode';
const DUAL_CHAT_RATIO_KEY = 'daex.studio.dualChatRatio';
const VERTICAL_PREVIEW_RATIO_KEY = 'daex.studio.verticalPreviewRatio';
const FOCUS_CHAT_RATIO_KEY = 'daex.studio.focusChatRatio';
const DEV_TREE_RATIO_KEY = 'daex.studio.devTreeRatio';
const DEV_CHAT_RATIO_KEY = 'daex.studio.devChatRatio';
const BOTTOM_OPEN_KEY = 'daex.studio.bottomOpen';
const BOTTOM_HEIGHT_KEY = 'daex.studio.bottomHeight';
const VIEWPORT_PRESET_KEY = 'daex.studio.viewport';

export function clampPercentage(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value * 10) / 10));
}

export function readStudioLayoutMode(storage: StorageLike | null | undefined): StudioLayoutMode {
  try {
    return storage?.getItem(LAYOUT_MODE_KEY) === 'dev' ? 'dev' : 'focus';
  } catch {
    return 'focus';
  }
}

export function writeStudioLayoutMode(
  storage: StorageLike | null | undefined,
  mode: StudioLayoutMode,
): void {
  try {
    storage?.setItem(LAYOUT_MODE_KEY, mode);
  } catch {
    /* ignore */
  }
}

export function readSplitDirection(
  storage: StorageLike | null | undefined,
): StudioSplitDirection {
  try {
    return storage?.getItem(SPLIT_DIRECTION_KEY) === 'vertical' ? 'vertical' : 'horizontal';
  } catch {
    return 'horizontal';
  }
}

export function writeSplitDirection(
  storage: StorageLike | null | undefined,
  direction: StudioSplitDirection,
): void {
  try {
    storage?.setItem(SPLIT_DIRECTION_KEY, direction);
  } catch {
    /* ignore */
  }
}

export function readVerticalPreviewRatio(storage: StorageLike | null | undefined): number {
  try {
    const raw = Number(storage?.getItem(VERTICAL_PREVIEW_RATIO_KEY));
    return Number.isFinite(raw) && raw >= 25 && raw <= 78 ? raw : 58;
  } catch {
    return 58;
  }
}

export function writeVerticalPreviewRatio(
  storage: StorageLike | null | undefined,
  ratio: number,
): void {
  try {
    storage?.setItem(VERTICAL_PREVIEW_RATIO_KEY, String(clampPercentage(ratio, 25, 78)));
  } catch {
    /* ignore */
  }
}

export function readChatSplitMode(
  storage: StorageLike | null | undefined,
): StudioChatSplitMode {
  try {
    return storage?.getItem(CHAT_SPLIT_MODE_KEY) === 'dual' ? 'dual' : 'single';
  } catch {
    return 'single';
  }
}

export function writeChatSplitMode(
  storage: StorageLike | null | undefined,
  mode: StudioChatSplitMode,
): void {
  try {
    storage?.setItem(CHAT_SPLIT_MODE_KEY, mode);
  } catch {
    /* ignore */
  }
}

export function readDualChatRatio(storage: StorageLike | null | undefined): number {
  try {
    const raw = Number(storage?.getItem(DUAL_CHAT_RATIO_KEY));
    return Number.isFinite(raw) && raw >= 24 && raw <= 76 ? raw : 50;
  } catch {
    return 50;
  }
}

export function writeDualChatRatio(
  storage: StorageLike | null | undefined,
  ratio: number,
): void {
  try {
    storage?.setItem(DUAL_CHAT_RATIO_KEY, String(clampPercentage(ratio, 24, 76)));
  } catch {
    /* ignore */
  }
}

const KNOWN_ROUTE_LABELS: Record<string, string> = {
  '/': '首页',
  '/home': '首页',
  '/build': '构建',
  '/builder': '构建',
  '/start': '开始体验',
  '/get-started': '开始体验',
  '/about': '关于',
  '/pricing': '定价',
  '/docs': '文档',
  '/features': '核心能力',
  '/contact': '联系我们',
  '/login': '登录',
  '/register': '注册',
  '/signup': '注册',
  '/admin': '管理后台',
  '/admin/users': '用户管理',
  '/dashboard': '仪表盘',
  '/overview': '概览',
  '/analytics': '数据分析',
  '/users': '用户管理',
  '/settings': '设置',
  '/profile': '个人中心',
  '/projects': '项目列表',
  '/issues': '事项列表',
  '/my-issues': '我的事项',
  '/smart-issues': '智能新建事项',
  '/inbox': '收件箱',
  '/workbench': '执行工作台',
  '/studio': '开发工作台',
  '/chat': '会话',
  '/agents': '智能体',
  '/automation': '自动化',
  '/kb': '记忆库',
  '/approvals': '审批',
  '/runs': '运行记录',
  '/teams': '团队管理',
  '/triage': '分诊',
  '/account-usage': '账号管理',
  '/orders': '订单管理',
  '/products': '产品页',
};

const ROUTE_IGNORE_PREFIXES = ['/api/', '/assets/', '/static/', '/src/', '/node_modules/', '/@'];
const ROUTE_ASSET_EXT = /\.(?:css|js|ts|tsx|jsx|mjs|cjs|json|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|map)$/i;

export function normalizeVisualRoutePath(raw: string): string | null {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('mailto:') ||
    trimmed.startsWith('tel:') ||
    trimmed.startsWith('javascript:')
  ) {
    return null;
  }

  // 支持 Hash SPA 路由（如 `#/login`、`/#/login`、`/index.html#/admin/users`）
  const hashIdx = trimmed.indexOf('#');
  if (hashIdx >= 0) {
    const afterHash = trimmed.slice(hashIdx + 1).split('?')[0] ?? '';
    if (afterHash.startsWith('/')) {
      if (afterHash.includes('*') || afterHash.includes(':')) return null;
      const collapsedHash = afterHash.replace(/\/{2,}/g, '/');
      const cleanHash = collapsedHash.length > 1 ? collapsedHash.replace(/\/+$/, '') : collapsedHash;
      if (ROUTE_IGNORE_PREFIXES.some((prefix) => cleanHash.toLowerCase().startsWith(prefix))) return null;
      if (ROUTE_ASSET_EXT.test(cleanHash)) return null;
      if (cleanHash.length > 80) return null;
      return cleanHash === '/' ? '/' : `/#${cleanHash}`;
    }
  }

  const withoutHash = trimmed.split('#')[0] ?? '';
  const withoutQuery = withoutHash.split('?')[0] ?? '';
  if (!withoutQuery.startsWith('/')) return null;
  if (withoutQuery.includes('*') || withoutQuery.includes(':')) return null;
  const collapsed = withoutQuery.replace(/\/{2,}/g, '/');
  const clean = collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed;
  if (ROUTE_IGNORE_PREFIXES.some((prefix) => clean.toLowerCase().startsWith(prefix))) return null;
  if (ROUTE_ASSET_EXT.test(clean)) return null;
  if (clean.length > 80) return null;
  return clean;
}

export function formatVisualRouteLabel(path: string): string {
  const stripped = path.replace(/^\/#/, '') || '/';
  const lower = stripped.toLowerCase();
  if (KNOWN_ROUTE_LABELS[lower]) return KNOWN_ROUTE_LABELS[lower]!;
  const seg = stripped.split('/').filter(Boolean).at(-1) ?? '首页';
  return seg
    .replace(/[-_]+/g, ' ')
    .replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

/** 从路由/页面源码中静态提取常见前端路由路径（React Router / Hash 路由 `#/...` / pathname 判断 / Link / a href）。 */
export function extractVisualRoutesFromSource(sourceCode: string): string[] {
  const found = new Set<string>();
  const patterns = [
    /\b(?:path|to|href|route)\s*[:=]\s*["'`](\/?#?\/[a-zA-Z0-9/_-]*)["'`]/g,
    /["'`](?:\/)?#(\/[a-zA-Z0-9/_-]+)(?:\?[^"'`]*)?["'`]/g,
    /\b(?:pathname|hash)\s*===?\s*["'`](\/?#?\/[a-zA-Z0-9/_-]*)["'`]/g,
    /\b(?:navigate|pushState|replaceState)\s*\([^)]*["'`](\/?#?\/[a-zA-Z0-9/_-]*)["'`]/g,
    /\bcase\s+["'`](\/?#?\/[a-zA-Z0-9/_-]*)["'`]\s*:/g,
  ];
  for (let i = 0; i < patterns.length; i++) {
    const regex = patterns[i]!;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(sourceCode)) !== null) {
      const raw = i === 1 ? `/#${match[1] ?? ''}` : (match[1] ?? '');
      const normalized = normalizeVisualRoutePath(raw);
      if (normalized) found.add(normalized);
    }
  }
  return [...found];
}

/** 从项目文件树中的 pages/ / views/ 目录推断候选路由路径。 */
export function extractVisualRoutesFromFilePaths(paths: readonly string[]): string[] {
  const found = new Set<string>();
  for (const raw of paths) {
    const clean = raw.replace(/\\/g, '/').replace(/^\/+/, '');
    const m = /(?:^|\/)(?:pages|views|routes)\/([a-zA-Z0-9/_-]+)\.(?:tsx|jsx|ts|js|vue|svelte|html)$/i.exec(clean);
    if (!m) continue;
    const stem = m[1]!
      .replace(/\/index$/i, '')
      .replace(/(?:Page|View)$/i, '')
      .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
      .toLowerCase();
    if (!stem || stem === 'index' || stem === 'home') {
      found.add('/');
    } else {
      const normalized = normalizeVisualRoutePath(`/${stem}`);
      if (normalized) found.add(normalized);
    }
  }
  return [...found];
}

/** 合并并去重可视化路由列表：首页置顶，其余按来源顺序去重。 */
export function mergeVisualRoutes(input: {
  currentRoute: string;
  entryRoutes?: readonly string[];
  pageRoutes?: readonly string[];
  visitedRoutes?: readonly string[];
  annotationRoutes?: readonly string[];
  customRoutes?: ReadonlyArray<{ path: string; title?: string; isBlank?: boolean }>;
}): StudioVisualRoute[] {
  const byPath = new Map<string, StudioVisualRoute>();
  const add = (
    raw: string,
    source: StudioVisualRoute['source'],
    customLabel?: string,
    isBlank?: boolean,
  ) => {
    const path = normalizeVisualRoutePath(raw);
    if (!path) return;
    if (byPath.has(path)) {
      if (isBlank) {
        const existing = byPath.get(path)!;
        byPath.set(path, {
          ...existing,
          ...(customLabel ? { label: customLabel } : {}),
          isBlank: true,
        });
      }
      return;
    }
    byPath.set(path, {
      path,
      label: customLabel?.trim() || formatVisualRouteLabel(path),
      source,
      ...(isBlank ? { isBlank: true } : {}),
    });
  };
  add('/', 'entry');
  for (const r of input.customRoutes ?? []) {
    add(r.path, 'custom', r.title, r.isBlank !== false);
  }
  for (const r of input.entryRoutes ?? []) add(r, 'entry');
  for (const r of input.pageRoutes ?? []) add(r, 'page');
  for (const r of input.visitedRoutes ?? []) add(r, 'visited');
  for (const r of input.annotationRoutes ?? []) add(r, 'annotation');
  add(input.currentRoute, 'visited');
  return [...byPath.values()];
}

export function readFocusChatRatio(storage: StorageLike | null | undefined): number {
  try {
    const raw = Number(storage?.getItem(FOCUS_CHAT_RATIO_KEY));
    return Number.isFinite(raw) && raw >= 20 && raw <= 70 ? raw : 36;
  } catch {
    return 36;
  }
}

export function writeFocusChatRatio(storage: StorageLike | null | undefined, ratio: number): void {
  try {
    storage?.setItem(FOCUS_CHAT_RATIO_KEY, String(clampPercentage(ratio, 20, 70)));
  } catch {
    /* ignore */
  }
}

export function readDevPaneRatios(storage: StorageLike | null | undefined): {
  treeRatio: number;
  chatRatio: number;
} {
  try {
    const tree = Number(storage?.getItem(DEV_TREE_RATIO_KEY));
    const chat = Number(storage?.getItem(DEV_CHAT_RATIO_KEY));
    return {
      treeRatio: Number.isFinite(tree) && tree >= 12 && tree <= 32 ? tree : 18,
      chatRatio: Number.isFinite(chat) && chat >= 20 && chat <= 52 ? chat : 30,
    };
  } catch {
    return { treeRatio: 18, chatRatio: 30 };
  }
}

export function writeDevPaneRatios(
  storage: StorageLike | null | undefined,
  ratios: { treeRatio: number; chatRatio: number },
): void {
  try {
    storage?.setItem(DEV_TREE_RATIO_KEY, String(clampPercentage(ratios.treeRatio, 12, 32)));
    storage?.setItem(DEV_CHAT_RATIO_KEY, String(clampPercentage(ratios.chatRatio, 20, 52)));
  } catch {
    /* ignore */
  }
}

export function readBottomPanelOpen(storage: StorageLike | null | undefined): boolean {
  try {
    return storage?.getItem(BOTTOM_OPEN_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeBottomPanelOpen(storage: StorageLike | null | undefined, open: boolean): void {
  try {
    storage?.setItem(BOTTOM_OPEN_KEY, open ? '1' : '0');
  } catch {
    /* ignore */
  }
}

export function readBottomPanelHeight(storage: StorageLike | null | undefined): number {
  try {
    const raw = Number(storage?.getItem(BOTTOM_HEIGHT_KEY));
    return Number.isFinite(raw) && raw >= 140 && raw <= 480 ? raw : 210;
  } catch {
    return 210;
  }
}

export function writeBottomPanelHeight(storage: StorageLike | null | undefined, px: number): void {
  try {
    const clamped = Math.min(480, Math.max(140, Math.round(px)));
    storage?.setItem(BOTTOM_HEIGHT_KEY, String(clamped));
  } catch {
    /* ignore */
  }
}

export function readViewportPreset(
  storage: StorageLike | null | undefined,
): PreviewViewportPreset {
  try {
    const raw = storage?.getItem(VIEWPORT_PRESET_KEY);
    if (raw === 'desktop' || raw === 'tablet' || raw === 'mobile' || raw === 'responsive') {
      return raw;
    }
    return 'desktop';
  } catch {
    return 'desktop';
  }
}

export function writeViewportPreset(
  storage: StorageLike | null | undefined,
  preset: PreviewViewportPreset,
): void {
  try {
    storage?.setItem(VIEWPORT_PRESET_KEY, preset);
  } catch {
    /* ignore */
  }
}
