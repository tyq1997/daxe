/**
 * Daxe Studio 前端无 Zod 纯运行时契约与数据驱动项目类型注册表。
 *
 * 设计约束：
 * - 与 `packages/studio-core` 协议字段 1:1 对齐；
 * - 零 Zod 运行时导入（满足 `apps/web/scripts/bundle-budget.mjs` 的 `zodBytes === 0` 门禁）；
 * - 保持多平台 / 多服务 / 多适配器 / 多预览承载面扩展口完整。
 */

export const STUDIO_PROJECT_TYPES = ['web', 'app', 'game', 'server', 'ai', 'custom'] as const;
export type StudioProjectType = (typeof STUDIO_PROJECT_TYPES)[number];

export const PREVIEW_KINDS = ['web', 'device-stream', 'window-capture', 'api-console'] as const;
export type PreviewKind = (typeof PREVIEW_KINDS)[number];

export const STUDIO_PLATFORM_TARGETS = [
  'web',
  'desktop',
  'ios',
  'android',
  'miniapp',
  'windows',
  'macos',
  'linux',
  'server',
  'ai',
  'custom',
] as const;
export type StudioPlatformTarget = (typeof STUDIO_PLATFORM_TARGETS)[number];

export const PACKAGE_MANAGERS = ['pnpm', 'npm', 'yarn', 'bun', 'none', 'custom'] as const;
export type PackageManager = (typeof PACKAGE_MANAGERS)[number];

export const PREVIEW_VIEWPORT_PRESETS = ['desktop', 'tablet', 'mobile', 'responsive'] as const;
export type PreviewViewportPreset = (typeof PREVIEW_VIEWPORT_PRESETS)[number];

export const PROJECT_TYPE_STATUSES = ['available', 'beta', 'coming_soon', 'experimental'] as const;
export type ProjectTypeStatus = (typeof PROJECT_TYPE_STATUSES)[number];

export const RUNTIME_PHASES = [
  'idle',
  'preparing',
  'installing',
  'starting',
  'ready',
  'reloading',
  'building',
  'stopping',
  'stopped',
  'sleeping',
  'error',
] as const;
export type RuntimePhase = (typeof RUNTIME_PHASES)[number];

export const RELOAD_LEVELS = [
  'L1_HMR',
  'L2_RELOAD',
  'L3_REINSTALL_RESTART',
  'L4_FULL_BUILD',
] as const;
export type ReloadLevel = (typeof RELOAD_LEVELS)[number];

export const TEMPLATE_SOURCE_TYPES = [
  'builtin',
  'upload_zip',
  'local_project',
  'git_repo',
  'registry_remote',
] as const;
export type TemplateSourceType = (typeof TEMPLATE_SOURCE_TYPES)[number];

export type TemplateVisibility = 'private' | 'team' | 'public';

export interface ProjectTypeDescriptor {
  id: string;
  type: StudioProjectType;
  name: string;
  shortName: string;
  description: string;
  status: ProjectTypeStatus;
  enabled: boolean;
  defaultPreviewKind: PreviewKind;
  supportedPreviewKinds: readonly PreviewKind[];
  supportedAdapters: readonly string[];
  defaultPlatforms: readonly StudioPlatformTarget[];
  icon?: string;
  order: number;
}

export type ProjectTypeDescriptorInput = Omit<
  ProjectTypeDescriptor,
  'id' | 'description' | 'status' | 'enabled' | 'supportedAdapters' | 'defaultPlatforms' | 'order'
> & {
  id?: string;
  description?: string;
  status?: ProjectTypeStatus;
  enabled?: boolean;
  supportedAdapters?: readonly string[];
  defaultPlatforms?: readonly StudioPlatformTarget[];
  order?: number;
};

/** 首发内置项目类型表：仅开放 `web`，其余类型保留协议级扩展占位（与 `@daex/studio-core` 一致）。 */
export const BUILTIN_PROJECT_TYPE_DESCRIPTORS: readonly ProjectTypeDescriptor[] = [
  {
    id: 'web',
    type: 'web',
    name: '网站 / Web 应用',
    shortName: 'Web',
    description: '现代前端网站、落地页、管理后台与单页工具（React / Vite / 静态 HTML）',
    status: 'available',
    enabled: true,
    defaultPreviewKind: 'web',
    supportedPreviewKinds: ['web'],
    supportedAdapters: ['vite-web', 'generic-web'],
    defaultPlatforms: ['web'],
    icon: 'globe',
    order: 10,
  },
  {
    id: 'app',
    type: 'app',
    name: '桌面与移动 App',
    shortName: 'App',
    description: '桌面应用与移动端跨平台应用（Electron / Flutter / React Native，扩展占位）',
    status: 'coming_soon',
    enabled: false,
    defaultPreviewKind: 'device-stream',
    supportedPreviewKinds: ['device-stream', 'window-capture', 'web'],
    supportedAdapters: [],
    defaultPlatforms: ['desktop', 'ios', 'android'],
    icon: 'smartphone',
    order: 20,
  },
  {
    id: 'game',
    type: 'game',
    name: '游戏与互动体验',
    shortName: '游戏',
    description: '2D/3D 网页与原生游戏项目（Canvas / WebGL / Godot，扩展占位）',
    status: 'coming_soon',
    enabled: false,
    defaultPreviewKind: 'window-capture',
    supportedPreviewKinds: ['window-capture', 'web'],
    supportedAdapters: [],
    defaultPlatforms: ['web', 'windows', 'macos'],
    icon: 'gamepad-2',
    order: 30,
  },
  {
    id: 'server',
    type: 'server',
    name: '后端与 API 服务',
    shortName: '后端',
    description: 'REST / RPC / Worker 后端服务与接口调试台（扩展占位）',
    status: 'coming_soon',
    enabled: false,
    defaultPreviewKind: 'api-console',
    supportedPreviewKinds: ['api-console'],
    supportedAdapters: [],
    defaultPlatforms: ['server'],
    icon: 'server',
    order: 40,
  },
  {
    id: 'ai',
    type: 'ai',
    name: 'AI 应用与 Agent',
    shortName: 'AI 应用',
    description: '生成式 UI、工作流与智能体应用（扩展占位）',
    status: 'coming_soon',
    enabled: false,
    defaultPreviewKind: 'web',
    supportedPreviewKinds: ['web', 'api-console'],
    supportedAdapters: [],
    defaultPlatforms: ['ai', 'web'],
    icon: 'sparkles',
    order: 50,
  },
  {
    id: 'custom',
    type: 'custom',
    name: '自定义项目',
    shortName: '自定义',
    description: '由自定义 StudioAdapter 驱动的扩展工作区类型（扩展占位）',
    status: 'coming_soon',
    enabled: false,
    defaultPreviewKind: 'web',
    supportedPreviewKinds: ['web', 'device-stream', 'window-capture', 'api-console'],
    supportedAdapters: [],
    defaultPlatforms: ['custom'],
    icon: 'blocks',
    order: 60,
  },
];

export interface ProjectTypeListOptions {
  enabledOnly?: boolean;
  projectType?: StudioProjectType;
}

function normalizeDescriptor(input: ProjectTypeDescriptorInput): ProjectTypeDescriptor {
  const id = (input.id ?? input.type).trim();
  if (!id) throw new Error('项目类型 id 不能为空');
  if (!input.name?.trim()) throw new Error('项目类型名称不能为空');
  const enabled = input.enabled ?? false;
  const status = input.status ?? (enabled ? 'available' : 'coming_soon');
  if (enabled && status === 'coming_soon') {
    throw new Error('已启用的项目类型不能保持 coming_soon 状态');
  }
  if (!input.supportedPreviewKinds.includes(input.defaultPreviewKind)) {
    throw new Error(
      `defaultPreviewKind ("${input.defaultPreviewKind}") 必须包含在 supportedPreviewKinds 中`,
    );
  }
  return {
    id,
    type: input.type,
    name: input.name.trim(),
    shortName: input.shortName.trim() || input.name.trim(),
    description: input.description ?? '',
    status,
    enabled,
    defaultPreviewKind: input.defaultPreviewKind,
    supportedPreviewKinds: [...input.supportedPreviewKinds],
    supportedAdapters: [...(input.supportedAdapters ?? [])],
    defaultPlatforms: [...(input.defaultPlatforms ?? [])],
    ...(input.icon ? { icon: input.icon } : {}),
    order: input.order ?? 100,
  };
}

/**
 * 数据驱动项目类型注册表（与 `@daex/studio-core` `ProjectTypeRegistry` 行为完全一致）：
 * 向导与首页通过该注册表动态渲染可选类型与扩展占位，零硬编码分支。
 */
export class ProjectTypeRegistry {
  private readonly entries = new Map<string, ProjectTypeDescriptor>();

  constructor(initial: readonly ProjectTypeDescriptorInput[] = BUILTIN_PROJECT_TYPE_DESCRIPTORS) {
    for (const item of initial) {
      const normalized = normalizeDescriptor(item);
      this.entries.set(normalized.id, normalized);
    }
  }

  register(
    descriptor: ProjectTypeDescriptorInput,
    options: { override?: boolean } = {},
  ): ProjectTypeDescriptor {
    const normalized = normalizeDescriptor(descriptor);
    if (this.entries.has(normalized.id) && !options.override) {
      throw new Error(`项目类型 "${normalized.id}" 已存在，如需覆盖请传入 { override: true }`);
    }
    this.entries.set(normalized.id, normalized);
    return normalized;
  }

  get(id: string): ProjectTypeDescriptor | undefined {
    return this.entries.get(id);
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  isEnabled(id: string): boolean {
    return this.entries.get(id)?.enabled === true;
  }

  list(options: ProjectTypeListOptions = {}): ProjectTypeDescriptor[] {
    const rows = [...this.entries.values()].filter((entry) => {
      if (options.enabledOnly && !entry.enabled) return false;
      if (options.projectType && entry.type !== options.projectType) return false;
      return true;
    });
    return rows.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  }

  unregister(id: string): boolean {
    return this.entries.delete(id);
  }

  clone(): ProjectTypeRegistry {
    return new ProjectTypeRegistry([...this.entries.values()]);
  }
}

export function createDefaultProjectTypeRegistry(): ProjectTypeRegistry {
  return new ProjectTypeRegistry(BUILTIN_PROJECT_TYPE_DESCRIPTORS);
}

export const defaultProjectTypeRegistry = createDefaultProjectTypeRegistry();

export interface TemplateVariableOption {
  label: string;
  value: string;
}

export interface TemplateVariable {
  key: string;
  label: string;
  description?: string;
  type: 'string' | 'boolean' | 'select' | 'number';
  required: boolean;
  defaultValue?: string | boolean | number;
  options?: readonly TemplateVariableOption[];
  placeholder?: string;
}

export interface TemplateDependencyDeclaration {
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  scripts: Record<string, string>;
}

export interface StudioTemplateItem {
  id: string;
  name: string;
  description: string;
  version: string;
  projectType: StudioProjectType;
  platforms: readonly StudioPlatformTarget[];
  adapter: string;
  previewKind: PreviewKind;
  sourceType: TemplateSourceType;
  visibility: TemplateVisibility;
  category?: string;
  tags: readonly string[];
  supportsDesignPreset: boolean;
  defaultDesignPresetId?: string;
  variables: readonly TemplateVariable[];
  declarations: TemplateDependencyDeclaration;
  status?: 'draft' | 'published' | 'archived' | 'disabled' | string;
  ownerId?: string | null;
  teamId?: string | null;
  usageCount?: number;
  registryId?: string | null;
  externalId?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface StudioTemplateFileNode {
  name: string;
  path: string;
  type: 'file' | 'directory';
  children?: readonly StudioTemplateFileNode[];
}

export interface StudioTemplateVersionItem {
  id: string;
  templateId: string;
  version: string;
  changelog?: string;
  source?: unknown;
  manifest?: unknown;
  sha256?: string;
  sizeBytes?: number;
  fileCount?: number;
  publishedAt: string;
  createdBy?: string;
}

export interface StudioTemplateDetail extends StudioTemplateItem {
  files: string[];
  fileTree: readonly StudioTemplateFileNode[];
  versions: readonly StudioTemplateVersionItem[];
  manifest?: unknown;
}

export interface StudioTemplateRegistryItem {
  id: string;
  name: string;
  url: string;
  description: string;
  homepage?: string | null;
  visibility: 'private' | 'team' | 'public' | string;
  ownerId?: string | null;
  teamId?: string | null;
  enabled: boolean;
  lastSyncedAt?: string | null;
  lastSyncStatus?: string | null;
  lastSyncError?: string | null;
  templateCount: number;
  createdAt?: string;
  updatedAt?: string;
  canManage?: boolean;
}

export interface StudioTemplateMarketQuery {
  projectType?: StudioProjectType;
  sourceType?: TemplateSourceType;
  visibility?: TemplateVisibility;
  tag?: string;
  q?: string;
  sort?: 'popular' | 'recent' | 'name';
  limit?: number;
  cursor?: string;
  mine?: boolean | '1';
  status?: string;
}

export interface StudioTemplateMarketResult {
  items: StudioTemplateItem[];
  total: number;
  nextCursor?: string;
}

export interface StudioTemplateUploadInput {
  fileName: string;
  contentBase64: string;
  name?: string;
  description?: string;
  version?: string;
  projectType?: StudioProjectType;
  visibility?: TemplateVisibility;
  teamId?: string;
  tags?: string[];
  category?: string;
  id?: string;
  changelog?: string;
}

export interface StudioTemplateFromProjectInput {
  sourceProjectId?: string;
  sourcePath?: string;
  name?: string;
  description?: string;
  version?: string;
  projectType?: StudioProjectType;
  visibility?: TemplateVisibility;
  teamId?: string;
  tags?: string[];
  category?: string;
  id?: string;
  changelog?: string;
}

export interface StudioTemplateFromGitInput {
  repoUrl: string;
  ref?: string;
  subdir?: string;
  name?: string;
  description?: string;
  version?: string;
  projectType?: StudioProjectType;
  visibility?: TemplateVisibility;
  teamId?: string;
  tags?: string[];
  category?: string;
  id?: string;
  changelog?: string;
}

export interface StudioTemplateVersionInput {
  version?: string;
  changelog?: string;
  fileName?: string;
  contentBase64?: string;
  source?: unknown;
  name?: string;
  description?: string;
  tags?: string[];
  category?: string;
}

export interface StudioDesignPresetCreateInput {
  id?: string;
  name: string;
  description?: string;
  category?: DesignPresetCategory;
  tags?: string[];
  themeMode?: 'light' | 'dark' | 'both';
  visibility?: TemplateVisibility;
  teamId?: string;
  palette?: {
    background: string;
    foreground: string;
    primary: string;
    primaryForeground?: string;
    secondary?: string;
    muted?: string;
    accent?: string;
    border?: string;
    destructive?: string;
  };
  typography?: {
    fontSans: string;
    fontMono?: string;
    fontDisplay?: string;
    baseSizePx?: number;
    radius?: string;
  };
  previewSwatches?: string[];
  author?: string;
  tailwindThemeCss?: string;
  designMarkdown: string;
}

export interface StudioTemplateMutationResult {
  template: StudioTemplateDetail;
  filteredFiles: string[];
  warnings: string[];
  version?: string;
}

export type DesignPresetCategory =
  | 'minimal'
  | 'saas'
  | 'enterprise'
  | 'dark-tech'
  | 'editorial'
  | 'creative'
  | 'custom';

export interface StudioDesignPreset {
  id: string;
  name: string;
  description: string;
  category: DesignPresetCategory;
  tags: readonly string[];
  themeMode: 'light' | 'dark' | 'both';
  sourceType: 'builtin' | 'custom' | 'registry_remote';
  palette: {
    background: string;
    foreground: string;
    primary: string;
    primaryForeground?: string;
    secondary?: string;
    muted?: string;
    accent?: string;
    border?: string;
    destructive?: string;
  };
  typography: {
    fontSans: string;
    fontMono?: string;
    fontDisplay?: string;
    baseSizePx: number;
    radius: string;
  };
  previewSwatches: readonly string[];
  designMarkdown?: string;
}

export interface StudioEnvToolStatus {
  id: 'node' | 'pnpm' | 'npm' | 'git' | string;
  label: string;
  available: boolean;
  version: string | null;
  required: boolean;
  hint?: string;
}

export interface StudioEnvReport {
  ok: boolean;
  checkedAt: string;
  tools: readonly StudioEnvToolStatus[];
  warnings: readonly string[];
}

export interface PreviewCapabilities {
  supportsInspector: boolean;
  supportsScreenshot: boolean;
  supportsHmr: boolean;
  supportsViewportSwitch: boolean;
  supportsAnnotations: boolean;
}

export interface PreviewTarget {
  kind: PreviewKind;
  sessionId: string;
  serviceId: string;
  url?: string;
  upstreamUrl?: string;
  proxyPort?: number;
  upstreamPort?: number;
  sessionNonce?: string;
  streamUrl?: string;
  windowHandle?: string;
  title?: string;
  route: string;
  capabilities: PreviewCapabilities;
}

export type StudioDiagnosticSource =
  | 'compiler'
  | 'typescript'
  | 'bundler'
  | 'runtime'
  | 'console'
  | 'network'
  | 'adapter'
  | 'bridge'
  | 'build';

export type StudioDiagnosticSeverity = 'error' | 'warning' | 'info';

export interface StudioDiagnostic {
  id: string;
  source: StudioDiagnosticSource;
  severity: StudioDiagnosticSeverity;
  message: string;
  code?: string;
  file?: string;
  line?: number;
  column?: number;
  stack?: string;
  url?: string;
  httpStatus?: number;
  method?: string;
  serviceId?: string;
  timestamp: string;
  count: number;
}

export interface StudioRuntimeStatus {
  sessionId: string;
  serviceId: string;
  phase: RuntimePhase;
  previewTarget: PreviewTarget | null;
  pid?: number | null;
  startedAt?: string | null;
  lastActiveAt?: string | null;
  lastHmrDurationMs?: number | null;
  errorCount: number;
  warningCount: number;
  changedFilesCount?: number;
  message?: string;
}

export interface StudioServiceSummary {
  id: string;
  name?: string;
  role: string;
  adapter: string;
  cwd: string;
  packageManager: PackageManager;
  devCommand?: string;
  buildCommand?: string;
  port?: number;
}

export interface StudioProjectRecord {
  id: string;
  name: string;
  slug?: string;
  projectType: StudioProjectType;
  rootPath: string;
  daxeProjectId?: string | null;
  daxeProjectName?: string | null;
  templateId?: string | null;
  designPresetId?: string | null;
  adapter: string;
  packageManager: PackageManager;
  previewKind: PreviewKind;
  services: readonly StudioServiceSummary[];
  activeSession?: StudioRuntimeStatus | null;
  updatedAt: string;
}

export interface StudioImportDetection {
  projectRoot: string;
  suggestedName: string;
  framework: string;
  adapter: string;
  packageManager: PackageManager;
  devCommand: string;
  buildCommand?: string;
  previewKind: PreviewKind;
  hasDaxeConfig: boolean;
  confidence: number;
  notes: readonly string[];
}

export interface StudioLogEntry {
  id: string;
  category: 'runtime' | 'build';
  stream: 'stdout' | 'stderr' | 'system';
  line: string;
  timestamp: string;
  serviceId: string;
}

export interface StudioFileNode {
  name: string;
  path: string;
  kind: 'file' | 'directory';
  sizeBytes?: number;
  children?: readonly StudioFileNode[];
}

export interface StudioFileContent {
  path: string;
  content: string;
  truncated?: boolean;
  binary?: boolean;
}

// ---------------------------------------------------------------------------
// TAN-11270：AI 修改轮次、基线截图、Diff、一键撤销、构建与产物预览
// ---------------------------------------------------------------------------

export interface StudioScreenshotRef {
  assetId: string;
  sessionId: string;
  url?: string;
  width?: number;
  height?: number;
  capturedAt?: string;
}

export interface StudioTurnFileChange {
  path: string;
  kind: 'create' | 'modify' | 'delete';
  additions?: number;
  deletions?: number;
  binary?: boolean;
  /** 本轮开始前该文件已含用户未提交改动；撤销会恢复到用户 AI 前的版本。 */
  userDirty?: boolean;
}

export interface StudioTurnConflict {
  path: string;
  reason: string;
  message: string;
}

export interface StudioAiTurn {
  id: string;
  studioProjectId?: string;
  sessionId: string | null;
  status: 'open' | 'completed' | 'failed' | 'rolled-back' | 'rolled-back-partial';
  createdAt: string;
  finishedAt?: string;
  rolledBackAt?: string;
  prompt?: string;
  route?: string;
  snapshotKind?: 'git' | 'files';
  userDirtyFiles: string[];
  changes: StudioTurnFileChange[];
  additions: number;
  deletions: number;
  baselineScreenshot?: StudioScreenshotRef | null;
  afterScreenshot?: StudioScreenshotRef | null;
  baselineScreenshotError?: string;
  error?: string;
  rollback?: {
    ok: boolean;
    at: string;
    restored: string[];
    deleted: string[];
    skipped: string[];
    conflicts: StudioTurnConflict[];
    message: string;
  };
}

export interface StudioTurnChanges {
  turn: StudioAiTurn | null;
  items: StudioTurnFileChange[];
  userDirtyFiles: string[];
  canRollback: boolean;
}

export interface StudioFileDiff {
  path: string;
  diff: string;
  kind: 'create' | 'modify' | 'delete';
  additions: number;
  deletions: number;
  binary: boolean;
  truncated?: boolean;
}

export interface StudioRollbackResult {
  turnId: string;
  ok: boolean;
  at: string;
  restored: string[];
  deleted: string[];
  skipped: string[];
  conflicts: StudioTurnConflict[];
  message: string;
  alreadyRolledBack?: boolean;
  turn?: StudioAiTurn;
}

export interface StudioBuildArtifact {
  path: string;
  sizeBytes: number;
}

export interface StudioBuildResult {
  ok: boolean;
  durationMs: number;
  outputDir?: string;
  artifacts: StudioBuildArtifact[];
  diagnostics: StudioDiagnostic[];
  logs: string[];
}

export interface StudioBuildState {
  sessionId: string;
  status: 'idle' | 'building' | 'success' | 'error';
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  result?: StudioBuildResult;
  error?: string;
  logs?: StudioLogEntry[];
}

export interface StudioArtifactPreview {
  sessionId: string;
  url: string;
  port: number;
  pid?: number | null;
  outputDir?: string;
  startedAt: string;
}

export type InspectorMode = 'off' | 'pick' | 'annotate';

export interface StudioBoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
  devicePixelRatio?: number;
  viewportWidth?: number;
  viewportHeight?: number;
}

export interface StudioSourceLocation {
  file: string;
  line: number;
  column?: number;
  componentName?: string;
  framework: 'react' | 'vue' | 'svelte' | 'html' | 'unknown';
  resolution: 'ast' | 'fiber' | 'dom-fallback';
}

export interface ElementSelectionPayload {
  elementPath: string;
  tagName: string;
  id?: string;
  classNames: string[];
  textPreview?: string;
  attributes?: Record<string, string>;
  componentName?: string;
  componentStack: string[];
  source?: StudioSourceLocation;
  computedStyle: Record<string, string>;
  boundingBox: StudioBoundingBox;
  route?: string;
  url?: string;
  capturedAt?: string;
  screenshotAssetId?: string;
  screenshotDataUrl?: string;
}

export type StudioAnnotationStatus = 'pending' | 'in_progress' | 'resolved' | 'dismissed';
export type StudioAnnotationSeverity = 'info' | 'suggestion' | 'issue' | 'blocker';

export interface StudioAnnotationRecord {
  id: string;
  projectId: string;
  sessionId?: string;
  route: string;
  status: StudioAnnotationStatus;
  severity: StudioAnnotationSeverity;
  comment: string;
  resolutionNote?: string;
  element: ElementSelectionPayload;
  screenshotAssetId?: string;
  authorType: 'user' | 'agent';
  authorId?: string;
  resolvedBy?: string;
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string | null;
}

export interface StudioScreenshotUploadResult {
  assetId: string;
  sessionId: string;
  url: string;
  channel: 'desktop-native' | 'playwright';
  width: number;
  height: number;
  expiresAt: string;
}

export const STUDIO_ANNOTATION_STATUS_LABELS: Readonly<Record<StudioAnnotationStatus, string>> = {
  pending: '待处理',
  in_progress: '处理中',
  resolved: '已解决',
  dismissed: '已忽略',
};

export const STUDIO_ANNOTATION_SEVERITY_LABELS: Readonly<Record<StudioAnnotationSeverity, string>> = {
  info: '提示',
  suggestion: '建议',
  issue: '问题',
  blocker: '阻塞',
};

export const PLATFORM_LABELS: Readonly<Record<StudioPlatformTarget, string>> = {
  web: '网页 / Web 浏览器',
  desktop: '桌面端 (Desktop)',
  ios: 'iOS',
  android: 'Android',
  miniapp: '小程序',
  windows: 'Windows',
  macos: 'macOS',
  linux: 'Linux',
  server: '服务端 / Node',
  ai: 'AI / Agent',
  custom: '自定义平台',
};

export const RUNTIME_PHASE_LABELS: Readonly<Record<RuntimePhase, string>> = {
  idle: '未启动',
  preparing: '准备环境',
  installing: '安装依赖',
  starting: '启动服务',
  ready: '实时同步就绪',
  reloading: '热重载中',
  building: '构建产物中',
  stopping: '停止中',
  stopped: '已停止',
  sleeping: '空闲休眠',
  error: '运行异常',
};

/** 离线兜底官方模板目录（当服务端 S2 尚未挂载 `/api/studio/templates` 时保障界面完整可测；在线时优先使用服务端实时数据）。 */
export const FALLBACK_OFFICIAL_TEMPLATES: readonly StudioTemplateItem[] = [
  {
    id: 'web-react-vite',
    name: '现代官网',
    description: '产品展示、品牌官网与落地页',
    version: '1.1.0',
    projectType: 'web',
    platforms: ['web'],
    adapter: 'vite-web',
    previewKind: 'web',
    sourceType: 'builtin',
    visibility: 'public',
    category: 'starter',
    tags: ['React', 'Vite', 'Tailwind v4', 'HMR'],
    supportsDesignPreset: true,
    defaultDesignPresetId: 'modern-saas',
    variables: [],
    declarations: {
      dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' },
      devDependencies: { vite: '^6.0.0', tailwindcss: '^4.0.0', typescript: '^5.6.0' },
      scripts: { dev: 'vite', build: 'vite build', preview: 'vite preview' },
    },
  },
  {
    id: 'web-admin-vite',
    name: '管理后台',
    description: '数据看板、业务台账与系统设置',
    version: '1.1.0',
    projectType: 'web',
    platforms: ['web'],
    adapter: 'vite-web',
    previewKind: 'web',
    sourceType: 'builtin',
    visibility: 'public',
    category: 'admin',
    tags: ['Admin', 'Dashboard', 'React', 'Vite'],
    supportsDesignPreset: true,
    defaultDesignPresetId: 'enterprise-dense',
    variables: [],
    declarations: {
      dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' },
      devDependencies: { vite: '^6.0.0', tailwindcss: '^4.0.0', typescript: '^5.6.0' },
      scripts: { dev: 'vite', build: 'vite build', preview: 'vite preview' },
    },
  },
  {
    id: 'web-static-vite',
    name: '轻量工具页',
    description: 'JSON 格式化、文本处理与统计',
    version: '1.1.0',
    projectType: 'web',
    platforms: ['web'],
    adapter: 'vite-web',
    previewKind: 'web',
    sourceType: 'builtin',
    visibility: 'public',
    category: 'lightweight',
    tags: ['Vanilla TS', 'Vite', '轻量', '极速启动'],
    supportsDesignPreset: true,
    defaultDesignPresetId: 'dark-tech',
    variables: [],
    declarations: {
      dependencies: {},
      devDependencies: { vite: '^6.0.0', typescript: '^5.6.0' },
      scripts: { dev: 'vite', build: 'vite build', preview: 'vite preview' },
    },
  },
];

/** 离线兜底 `DESIGN.md` 视觉风格预设（在线时优先使用 `GET /api/studio/design-presets`）。 */
export const FALLBACK_DESIGN_PRESETS: readonly StudioDesignPreset[] = [
  {
    id: 'minimal-mono',
    name: '极简黑白 (Graphite Mono)',
    description: '参考 Linear / Daxe 的高对比石墨黑白极简排版，克制留白与精准 1px 边框。',
    category: 'minimal',
    tags: ['极简', '黑白', 'Linear'],
    themeMode: 'both',
    sourceType: 'builtin',
    palette: {
      background: '#f7f7f5',
      foreground: '#181919',
      primary: '#242526',
      muted: '#535650',
      border: '#e1e1dc',
    },
    typography: { fontSans: 'Inter, system-ui, sans-serif', baseSizePx: 14, radius: '8px' },
    previewSwatches: ['#181919', '#535650', '#e1e1dc', '#f7f7f5'],
  },
  {
    id: 'modern-saas',
    name: '现代 SaaS 产品风',
    description: '清爽明快的产品官网与工作流界面，柔和层次与清晰行动召唤层级。',
    category: 'saas',
    tags: ['SaaS', '官网', '清爽'],
    themeMode: 'light',
    sourceType: 'builtin',
    palette: {
      background: '#ffffff',
      foreground: '#0f172a',
      primary: '#2563eb',
      muted: '#64748b',
      border: '#e2e8f0',
    },
    typography: { fontSans: 'Inter, system-ui, sans-serif', baseSizePx: 14, radius: '10px' },
    previewSwatches: ['#0f172a', '#2563eb', '#64748b', '#f8fafc'],
  },
  {
    id: 'enterprise-dense',
    name: '高密度企业后台',
    description: '面向数据密集型中后台与运维控制台，紧凑字号、等宽数字对齐与稳重色阶。',
    category: 'enterprise',
    tags: ['企业后台', '高密度', '表格'],
    themeMode: 'both',
    sourceType: 'builtin',
    palette: {
      background: '#f4f5f7',
      foreground: '#172b4d',
      primary: '#1d4ed8',
      muted: '#5e6c84',
      border: '#dfe1e6',
    },
    typography: { fontSans: 'Inter, "Microsoft YaHei UI", sans-serif', baseSizePx: 13, radius: '6px' },
    previewSwatches: ['#172b4d', '#1d4ed8', '#5e6c84', '#f4f5f7'],
  },
  {
    id: 'dark-tech',
    name: '深色开发者科技风',
    description: '深邃石墨底色配高辨识度状态点缀，适合开发者工具、AI 控制台与监控大屏。',
    category: 'dark-tech',
    tags: ['深色', '开发者', 'AI'],
    themeMode: 'dark',
    sourceType: 'builtin',
    palette: {
      background: '#0b0d10',
      foreground: '#f3f4f6',
      primary: '#10b981',
      muted: '#9ca3af',
      border: '#262930',
    },
    typography: { fontSans: 'Inter, system-ui, sans-serif', baseSizePx: 14, radius: '8px' },
    previewSwatches: ['#0b0d10', '#1f242d', '#10b981', '#f3f4f6'],
  },
  {
    id: 'editorial-warm',
    name: '温暖内容与阅读风',
    description: '纸质暖白背景与舒展行高，适合知识社区、博客专栏、品牌故事与作品集。',
    category: 'editorial',
    tags: ['内容', '阅读', '暖色'],
    themeMode: 'light',
    sourceType: 'builtin',
    palette: {
      background: '#faf8f5',
      foreground: '#292524',
      primary: '#b45309',
      muted: '#78716c',
      border: '#e7e5e4',
    },
    typography: { fontSans: 'Georgia, "Noto Serif SC", serif', baseSizePx: 15, radius: '8px' },
    previewSwatches: ['#292524', '#b45309', '#d6d3d1', '#faf8f5'],
  },
];

/* ---------- 部署与服务器配置（默认本地）+ 代码仓库管理与一键推送 ---------- */

export type StudioDeployMode = 'local' | 'ssh' | 'custom';

export interface StudioDeployConfig {
  mode: StudioDeployMode;
  buildBeforeDeploy: boolean;
  buildCommand: string;
  outputDir: string;
  local: {
    host: string;
    port: number;
    exportDir: string;
  };
  ssh: {
    host: string;
    port: number;
    username: string;
    remotePath: string;
    privateKeyPath: string;
    postDeployCommand: string;
    publicUrl: string;
  };
  custom: {
    command: string;
    publicUrl: string;
  };
}

export interface StudioDeployRecord {
  id: string;
  mode: StudioDeployMode;
  targetLabel: string;
  ok: boolean;
  url?: string;
  exportDir?: string;
  outputDir: string;
  durationMs: number;
  startedAt: string;
  finishedAt: string;
  message: string;
  logs: string[];
}

export interface StudioLocalDeployRuntime {
  running: boolean;
  url: string;
  port: number;
  host: string;
  outputDir: string;
  startedAt: string;
}

export interface StudioDeployState {
  config: StudioDeployConfig;
  localRuntime: StudioLocalDeployRuntime | null;
  history: StudioDeployRecord[];
}

export type StudioRepoAuthType = 'system' | 'token' | 'ssh_key';

export interface StudioRepoStatus {
  isGitRepo: boolean;
  branch: string;
  branches: string[];
  remoteName: string;
  remoteUrl: string;
  provider: 'github' | 'gitee' | 'gitlab' | 'custom' | 'none';
  dirtyCount: number;
  stagedCount: number;
  untrackedCount: number;
  changedFiles: Array<{ status: string; path: string }>;
  ahead: number;
  behind: number;
  lastCommit: {
    sha: string;
    shortSha: string;
    message: string;
    date: string;
    author: string;
  } | null;
  userName: string;
  userEmail: string;
  defaultCommitMessage: string;
  targetBranch?: string;
  authType?: StudioRepoAuthType;
  authUsername?: string;
  hasAuthToken?: boolean;
  sshKeyPath?: string;
}

export interface StudioRepoConfigPatch {
  remoteName: string;
  remoteUrl: string;
  branch: string;
  userName?: string;
  userEmail?: string;
  defaultCommitMessage?: string;
  authType?: StudioRepoAuthType;
  authUsername?: string;
  authToken?: string;
  clearAuthToken?: boolean;
  sshKeyPath?: string;
  switchBranch?: boolean;
  initIfMissing?: boolean;
}

export interface StudioRepoPushResult {
  ok: boolean;
  committed: boolean;
  commitSha?: string;
  branch: string;
  remoteName: string;
  remoteUrl: string;
  pushed: boolean;
  message: string;
  output: string[];
  status: StudioRepoStatus;
}

export const DEFAULT_STUDIO_DEPLOY_CONFIG: StudioDeployConfig = {
  mode: 'local',
  buildBeforeDeploy: true,
  buildCommand: '',
  outputDir: 'dist',
  local: { host: '127.0.0.1', port: 0, exportDir: '' },
  ssh: {
    host: '',
    port: 22,
    username: 'root',
    remotePath: '/var/www/html',
    privateKeyPath: '',
    postDeployCommand: '',
    publicUrl: '',
  },
  custom: { command: '', publicUrl: '' },
};

// ── 可视化数据库、角色与权限管理契约 ────────────────────────────────────────────

export type StudioFieldType =
  | 'text'
  | 'longtext'
  | 'number'
  | 'boolean'
  | 'datetime'
  | 'enum'
  | 'file'
  | 'relation';

export interface StudioDataField {
  id: string;
  name: string;
  label: string;
  type: StudioFieldType;
  required: boolean;
  unique: boolean;
  defaultValue?: string;
  options?: string[];
  relationTableId?: string;
  description?: string;
}

export interface StudioDataTable {
  id: string;
  name: string;
  label: string;
  description?: string;
  fields: StudioDataField[];
}

export type StudioRoleColor = 'blue' | 'purple' | 'green' | 'amber' | 'slate' | 'rose';

export interface StudioRole {
  id: string;
  code: string;
  name: string;
  description?: string;
  color: StudioRoleColor;
  isDefault: boolean;
  isSystem: boolean;
}

export interface StudioTablePermission {
  read: boolean;
  create: boolean;
  update: boolean;
  delete: boolean;
  ownOnly: boolean;
}

export interface StudioFeaturePermission {
  id: string;
  code: string;
  label: string;
  description?: string;
  route?: string;
}

export interface StudioRolePermissionGrant {
  tables: Record<string, StudioTablePermission>;
  features: Record<string, boolean>;
}

export type StudioDatabaseEngine = 'sqlite' | 'postgres' | 'mysql' | 'local';

export interface StudioDataAccessConfig {
  version: number;
  databaseEngine: StudioDatabaseEngine;
  tables: StudioDataTable[];
  roles: StudioRole[];
  features: StudioFeaturePermission[];
  permissions: Record<string, StudioRolePermissionGrant>;
  updatedAt?: string;
}

export interface StudioDataAccessState {
  config: StudioDataAccessConfig;
  filePath: string;
  exists: boolean;
}

export interface StudioCustomRoute {
  path: string;
  title: string;
  filePath?: string;
  isBlank: boolean;
  createdAt: string;
}

export function createDefaultStudioDataAccessConfig(): StudioDataAccessConfig {
  return {
    version: 1,
    databaseEngine: 'sqlite',
    tables: [
      {
        id: 'tbl_users',
        name: 'users',
        label: '用户账号',
        description: '存储系统注册/登录用户的基本信息与所属角色',
        fields: [
          { id: 'fld_u_name', name: 'name', label: '姓名 / 昵称', type: 'text', required: true, unique: false },
          { id: 'fld_u_email', name: 'email', label: '登录邮箱', type: 'text', required: true, unique: true },
          {
            id: 'fld_u_role',
            name: 'role',
            label: '所属角色',
            type: 'enum',
            required: true,
            unique: false,
            defaultValue: 'member',
            options: ['admin', 'member', 'viewer'],
          },
          { id: 'fld_u_active', name: 'is_active', label: '是否启用', type: 'boolean', required: true, unique: false, defaultValue: 'true' },
          { id: 'fld_u_created', name: 'created_at', label: '注册时间', type: 'datetime', required: false, unique: false },
        ],
      },
      {
        id: 'tbl_items',
        name: 'records',
        label: '业务数据',
        description: '项目核心业务内容（可按实际需求改名或增加字段）',
        fields: [
          { id: 'fld_i_title', name: 'title', label: '标题', type: 'text', required: true, unique: false },
          { id: 'fld_i_content', name: 'content', label: '详细内容', type: 'longtext', required: false, unique: false },
          {
            id: 'fld_i_status',
            name: 'status',
            label: '当前状态',
            type: 'enum',
            required: true,
            unique: false,
            defaultValue: '草稿',
            options: ['草稿', '已发布', '已归档'],
          },
          { id: 'fld_i_owner', name: 'owner_id', label: '创建人', type: 'relation', required: false, unique: false, relationTableId: 'tbl_users' },
        ],
      },
    ],
    roles: [
      {
        id: 'role_admin',
        code: 'admin',
        name: '超级管理员',
        description: '拥有全部数据与功能权限，负责管理成员、角色和系统配置',
        color: 'purple',
        isDefault: false,
        isSystem: true,
      },
      {
        id: 'role_member',
        code: 'member',
        name: '普通成员',
        description: '可以查看并新增、修改自己的业务数据，不可删除他人数据或改系统设置',
        color: 'blue',
        isDefault: true,
        isSystem: false,
      },
      {
        id: 'role_viewer',
        code: 'viewer',
        name: '访客 / 只读',
        description: '仅可浏览公开或已授权的内容，不能新增、修改或删除数据',
        color: 'slate',
        isDefault: false,
        isSystem: false,
      },
    ],
    features: [
      {
        id: 'feat_admin_panel',
        code: 'admin.access',
        label: '进入管理后台',
        description: '允许访问后台管理页面与统计概览',
      },
      {
        id: 'feat_manage_users',
        code: 'users.manage',
        label: '管理用户与角色',
        description: '允许添加/禁用账号、分配角色与调整权限',
      },
      {
        id: 'feat_export_data',
        code: 'data.export',
        label: '导出数据报表',
        description: '允许将列表数据导出为表格或文件',
      },
      {
        id: 'feat_system_settings',
        code: 'settings.manage',
        label: '修改系统设置',
        description: '允许更改站点配置、安全策略等高级选项',
      },
    ],
    permissions: {
      role_admin: {
        tables: {
          tbl_users: { read: true, create: true, update: true, delete: true, ownOnly: false },
          tbl_items: { read: true, create: true, update: true, delete: true, ownOnly: false },
        },
        features: {
          feat_admin_panel: true,
          feat_manage_users: true,
          feat_export_data: true,
          feat_system_settings: true,
        },
      },
      role_member: {
        tables: {
          tbl_users: { read: true, create: false, update: false, delete: false, ownOnly: true },
          tbl_items: { read: true, create: true, update: true, delete: false, ownOnly: true },
        },
        features: {
          feat_admin_panel: false,
          feat_manage_users: false,
          feat_export_data: true,
          feat_system_settings: false,
        },
      },
      role_viewer: {
        tables: {
          tbl_users: { read: false, create: false, update: false, delete: false, ownOnly: false },
          tbl_items: { read: true, create: false, update: false, delete: false, ownOnly: false },
        },
        features: {
          feat_admin_panel: false,
          feat_manage_users: false,
          feat_export_data: false,
          feat_system_settings: false,
        },
      },
    },
  };
}

// ── 数据库管理（临时测试数据库 + 生产数据库连接与 CRUD） ────────────────────

export type StudioDatabaseTarget = 'test' | 'production';
export type StudioProductionDbEngine = 'postgres' | 'sqlite' | 'ssh_sqlite';
export type StudioDatabaseConfirmAction = 'read' | 'create' | 'update' | 'delete' | 'query';

export interface StudioDatabaseColumnInfo {
  name: string;
  type: string;
  nullable: boolean;
  primaryKey: boolean;
  defaultValue: string | null;
}

export interface StudioDatabaseTableInfo {
  name: string;
  rowCount: number;
  columns: StudioDatabaseColumnInfo[];
}

export interface StudioDatabaseProductionConfigView {
  configured: boolean;
  engine: StudioProductionDbEngine;
  label: string;
  host: string;
  port: number;
  database: string;
  username: string;
  schema: string;
  ssl: boolean;
  sqlitePath: string;
  sshHost: string;
  sshPort: number;
  sshUsername: string;
  sshPrivateKeyPath: string;
  apiUrl?: string;
  readOnly: boolean;
  hasPassword: boolean;
  hasConnectionUrl: boolean;
  maskedConnectionUrl: string;
}

export interface StudioDatabaseProductionConfigPatch {
  engine: StudioProductionDbEngine;
  label?: string;
  connectionUrl?: string;
  clearConnectionUrl?: boolean;
  host?: string;
  port?: number;
  database?: string;
  username?: string;
  password?: string;
  clearPassword?: boolean;
  schema?: string;
  ssl?: boolean;
  sqlitePath?: string;
  sshHost?: string;
  sshPort?: number;
  sshUsername?: string;
  sshPrivateKeyPath?: string;
  apiUrl?: string;
  readOnly?: boolean;
}

export interface StudioDatabaseAccessGuardView {
  enabled: boolean;
  unlocked: boolean;
  unlockExpiresAt: string | null;
  updatedAt: string | null;
}

export interface StudioDatabaseConfirmChallenge {
  confirmId: string;
  code: string;
  target: StudioDatabaseTarget;
  action: StudioDatabaseConfirmAction;
  table: string;
  summary: string;
  expiresAt: string;
}

export interface StudioDatabaseUnlockResult {
  unlocked: true;
  unlockToken: string;
  expiresAt: string;
}

export interface StudioPreviewDataSourceInfo {
  target: StudioDatabaseTarget;
  effectiveMode: 'production_api' | 'production_direct_db' | 'local_test';
  apiTarget: string | null;
  label: string;
}

export interface StudioDatabaseState {
  activeTarget: StudioDatabaseTarget;
  lastConnectedTarget?: StudioDatabaseTarget | null;
  lastConnectedAt?: string | null;
  testDb: {
    exists: boolean;
    filePath: string;
    sizeBytes: number;
    tableCount: number;
    updatedAt: string | null;
  };
  production: StudioDatabaseProductionConfigView;
  accessGuard: StudioDatabaseAccessGuardView;
  previewDataSource?: StudioPreviewDataSourceInfo;
  previewReloaded?: boolean;
}

export interface StudioDatabaseTestResult {
  ok: boolean;
  engine: StudioProductionDbEngine;
  latencyMs: number;
  serverVersion: string;
  tableCount: number;
  message: string;
}

export interface StudioDatabaseInitResult {
  ok: boolean;
  filePath: string;
  sizeBytes: number;
  tablesCreated: number;
  columnsAdded: number;
  rowsSeeded: number;
  tables: StudioDatabaseTableInfo[];
}

export interface StudioDatabaseRowsPage {
  target: StudioDatabaseTarget;
  table: string;
  columns: StudioDatabaseColumnInfo[];
  primaryKeys: string[];
  syntheticKey: string | null;
  rows: Record<string, unknown>[];
  total: number;
  page: number;
  pageSize: number;
  readOnly: boolean;
}

export interface StudioDatabaseQueryResult {
  target: StudioDatabaseTarget;
  columns: string[];
  rows: Record<string, unknown>[];
  rowCount: number;
  changes: number | null;
  durationMs: number;
  isWrite: boolean;
}

export interface StudioDatabaseBackupItem {
  id: string;
  target: StudioDatabaseTarget;
  engine: 'sqlite' | 'ssh_sqlite' | 'postgres';
  fileName: string;
  filePath: string;
  sizeBytes: number;
  tableCount: number | null;
  createdAt: string;
  note: string;
}
