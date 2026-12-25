/**
 * Daxe Studio 前端 API 客户端与服务端响应归一化层。
 *
 * 严格对齐真实 S2（脚手架与模板引擎）与 S3（运行时、文件树、预览代理与 SSE）契约：
 * - S2 严格 Zod schema：
 *   - `POST /api/studio/projects/from-template`：`projectName` / `projectSlug` / `targetDir` / `templateId` / `designPresetId` / `variables` / `initGit` / `installDeps` / `daxeProjectId` / `writeProjectMemory`
 *   - `POST /api/studio/projects/import`：`dirPath` / `name` / `dryRun` / `daxeProjectId`
 *   - `POST /api/studio/env/check`：返回 `tools: { node, pnpm, npm, git }` 与 `missingHints`
 * - S3 严格 Zod schema 与路由：
 *   - 创建/导入后向 `POST /api/studio/projects`（`workspacePath`, `upsert: true`）注册项目并拿到持久化 `studioProjectId`
 *   - 预览启动：`POST /api/studio/projects/:id/sessions/start`（`{ serviceId }`）
 *   - 只读文件内容：`GET /api/studio/projects/:id/files/content?path=...`
 *   - 实时事件流：`GET /api/studio/sessions/:sessionId/events`（`studio.snapshot` / `studio.status` / `studio.log` / `studio.diagnostic` / `studio.diagnostics.cleared` / `studio.bridge`）
 */

import { ApiError, createApiClient, defaultToken, type ApiClient } from '../../lib/api.ts';
import { fetchWithSession } from '../../lib/session-fetch.ts';
import { createSessionApiClient } from '../auth/session.ts';
import { readCurrentTeam } from '../teams/team-context.ts';
import {
  FALLBACK_DESIGN_PRESETS,
  FALLBACK_OFFICIAL_TEMPLATES,
  type ElementSelectionPayload,
  type PackageManager,
  type PreviewKind,
  type PreviewTarget,
  type RuntimePhase,
  type StudioAiTurn,
  type StudioAnnotationRecord,
  type StudioAnnotationSeverity,
  type StudioAnnotationStatus,
  type StudioArtifactPreview,
  type StudioBuildResult,
  type StudioBuildState,
  type StudioCustomRoute,
  type StudioDataAccessConfig,
  type StudioDataAccessState,
  type StudioDatabaseBackupItem,
  type StudioDatabaseConfirmAction,
  type StudioDatabaseConfirmChallenge,
  type StudioDatabaseInitResult,
  type StudioDatabaseProductionConfigPatch,
  type StudioDatabaseQueryResult,
  type StudioDatabaseRowsPage,
  type StudioDatabaseState,
  type StudioDatabaseTableInfo,
  type StudioDatabaseTarget,
  type StudioDatabaseTestResult,
  type StudioDatabaseUnlockResult,
  type StudioDeployConfig,
  type StudioDeployMode,
  type StudioDeployRecord,
  type StudioDeployState,
  type StudioDesignPreset,
  type StudioDesignPresetCreateInput,
  type StudioDiagnostic,
  type StudioDiagnosticSource,
  type StudioEnvReport,
  type StudioEnvToolStatus,
  type StudioFileContent,
  type StudioFileDiff,
  type StudioFileNode,
  type StudioImportDetection,
  type StudioLogEntry,
  type StudioPlatformTarget,
  type StudioProjectRecord,
  type StudioProjectType,
  type StudioRepoConfigPatch,
  type StudioRepoPushResult,
  type StudioRepoStatus,
  type StudioRollbackResult,
  type StudioRuntimeStatus,
  type StudioScreenshotUploadResult,
  type StudioServiceSummary,
  type StudioScreenshotRef,
  type StudioTemplateItem,
  type StudioTemplateDetail,
  type StudioTemplateFileNode,
  type StudioTemplateFromGitInput,
  type StudioTemplateFromProjectInput,
  type StudioTemplateMarketQuery,
  type StudioTemplateMarketResult,
  type StudioTemplateMutationResult,
  type StudioTemplateRegistryItem,
  type StudioTemplateUploadInput,
  type StudioTemplateVersionInput,
  type StudioTemplateVersionItem,
  type StudioTurnChanges,
  type StudioTurnConflict,
  type StudioTurnFileChange,
  type TemplateSourceType,
} from './contracts.ts';
import {
  inferWebProjectStructure,
  resolveTargetProjectPath,
  slugifyProjectName,
  type StudioCreateOptions,
} from './wizard-model.ts';

const RECENT_PROJECTS_STORAGE_KEY = 'daex.studio.projects.v1';

export interface DaxeProjectRef {
  id: string;
  name: string;
  description?: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractArray(raw: unknown, candidateKeys: readonly string[]): unknown[] {
  if (Array.isArray(raw)) return raw;
  const obj = asRecord(raw);
  if (!obj) return [];
  for (const key of candidateKeys) {
    if (Array.isArray(obj[key])) return obj[key] as unknown[];
  }
  return [];
}

export function normalizeTemplateItem(raw: unknown): StudioTemplateItem | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const manifest = asRecord(obj['manifest']) ?? obj;
  const id = String(obj['id'] ?? manifest['id'] ?? '').trim();
  const name = String(obj['name'] ?? manifest['name'] ?? '').trim();
  if (!id || !name) return null;

  const declarationsRaw = asRecord(manifest['declarations'] ?? obj['declarations']);
  const variablesRaw = Array.isArray(manifest['variables'])
    ? (manifest['variables'] as unknown[])
    : Array.isArray(obj['variables'])
      ? (obj['variables'] as unknown[])
      : [];

  return {
    id,
    name,
    description: String(obj['description'] ?? manifest['description'] ?? ''),
    version: String(obj['version'] ?? manifest['version'] ?? '1.0.0'),
    projectType: (manifest['projectType'] ?? obj['projectType'] ?? 'web') as StudioProjectType,
    platforms: Array.isArray(manifest['platforms'])
      ? (manifest['platforms'] as StudioPlatformTarget[])
      : Array.isArray(obj['platforms'])
        ? (obj['platforms'] as StudioPlatformTarget[])
        : ['web'],
    adapter: String(manifest['adapter'] ?? obj['adapter'] ?? 'vite-web'),
    previewKind: (manifest['previewKind'] ?? obj['previewKind'] ?? 'web') as PreviewKind,
    sourceType: (obj['sourceType'] ?? manifest['sourceType'] ?? 'builtin') as TemplateSourceType,
    visibility: (obj['visibility'] ?? manifest['visibility'] ?? 'public') as StudioTemplateItem['visibility'],
    ...(typeof (manifest['category'] ?? obj['category']) === 'string'
      ? { category: String(manifest['category'] ?? obj['category']) }
      : {}),
    tags: Array.isArray(obj['tags'] ?? manifest['tags'])
      ? ((obj['tags'] ?? manifest['tags']) as unknown[]).map((t) => String(t))
      : [],
    supportsDesignPreset: (manifest['supportsDesignPreset'] ?? obj['supportsDesignPreset']) !== false,
    ...(typeof (manifest['defaultDesignPresetId'] ?? obj['defaultDesignPresetId']) === 'string'
      ? { defaultDesignPresetId: String(manifest['defaultDesignPresetId'] ?? obj['defaultDesignPresetId']) }
      : {}),
    variables: variablesRaw
      .map((v) => {
        const vo = asRecord(v);
        if (!vo || typeof vo['key'] !== 'string') return null;
        return {
          key: vo['key'],
          label: String(vo['label'] ?? vo['key']),
          ...(typeof vo['description'] === 'string' ? { description: vo['description'] } : {}),
          type: (vo['type'] as 'string' | 'boolean' | 'select' | 'number') ?? 'string',
          required: Boolean(vo['required']),
          ...(vo['defaultValue'] !== undefined
            ? { defaultValue: vo['defaultValue'] as string | boolean | number }
            : {}),
          ...(Array.isArray(vo['options'])
            ? {
                options: (vo['options'] as unknown[])
                  .map((o) => asRecord(o))
                  .filter((o): o is Record<string, unknown> => Boolean(o))
                  .map((o) => ({ label: String(o['label'] ?? o['value']), value: String(o['value'] ?? '') })),
              }
            : {}),
          ...(typeof vo['placeholder'] === 'string' ? { placeholder: vo['placeholder'] } : {}),
        };
      })
      .filter((v): v is NonNullable<typeof v> => v !== null),
    declarations: {
      dependencies: (asRecord(declarationsRaw?.['dependencies']) as Record<string, string>) ?? {},
      devDependencies: (asRecord(declarationsRaw?.['devDependencies']) as Record<string, string>) ?? {},
      scripts: (asRecord(declarationsRaw?.['scripts']) as Record<string, string>) ?? {},
    },
    ...(typeof obj['status'] === 'string' ? { status: String(obj['status']) } : {}),
    ...(typeof obj['ownerId'] === 'string' || obj['ownerId'] === null
      ? { ownerId: obj['ownerId'] as string | null }
      : {}),
    ...(typeof obj['teamId'] === 'string' || obj['teamId'] === null
      ? { teamId: obj['teamId'] as string | null }
      : {}),
    ...(typeof obj['usageCount'] === 'number' ? { usageCount: obj['usageCount'] } : {}),
    ...(typeof obj['registryId'] === 'string' || obj['registryId'] === null
      ? { registryId: obj['registryId'] as string | null }
      : {}),
    ...(typeof obj['externalId'] === 'string' || obj['externalId'] === null
      ? { externalId: obj['externalId'] as string | null }
      : {}),
    ...(typeof obj['createdAt'] === 'string' || obj['createdAt'] === null
      ? { createdAt: obj['createdAt'] as string | null }
      : {}),
    ...(typeof obj['updatedAt'] === 'string' || obj['updatedAt'] === null
      ? { updatedAt: obj['updatedAt'] as string | null }
      : {}),
  };
}

function normalizeTemplateFileTree(raw: unknown): StudioTemplateFileNode[] {
  if (!Array.isArray(raw)) return [];
  const nodes: StudioTemplateFileNode[] = [];
  for (const item of raw) {
    const obj = asRecord(item);
    if (!obj || typeof obj['name'] !== 'string' || typeof obj['path'] !== 'string') continue;
    const type: 'file' | 'directory' = obj['type'] === 'directory' ? 'directory' : 'file';
    nodes.push({
      name: obj['name'],
      path: obj['path'],
      type,
      ...(Array.isArray(obj['children'])
        ? { children: normalizeTemplateFileTree(obj['children']) }
        : {}),
    });
  }
  return nodes;
}

export function normalizeTemplateDetail(raw: unknown): StudioTemplateDetail | null {
  const base = normalizeTemplateItem(raw);
  if (!base) return null;
  const obj = asRecord(raw) ?? {};
  const versionsRaw = Array.isArray(obj['versions']) ? (obj['versions'] as unknown[]) : [];
  const versions: StudioTemplateVersionItem[] = versionsRaw
    .map((item) => {
      const v = asRecord(item);
      if (!v || typeof v['version'] !== 'string') return null;
      return {
        id: String(v['id'] ?? `${base.id}@${v['version']}`),
        templateId: String(v['templateId'] ?? base.id),
        version: v['version'],
        ...(typeof v['changelog'] === 'string' ? { changelog: v['changelog'] } : {}),
        ...(v['source'] !== undefined ? { source: v['source'] } : {}),
        ...(v['manifest'] !== undefined ? { manifest: v['manifest'] } : {}),
        ...(typeof v['sha256'] === 'string' ? { sha256: v['sha256'] } : {}),
        ...(typeof v['sizeBytes'] === 'number' ? { sizeBytes: v['sizeBytes'] } : {}),
        ...(typeof v['fileCount'] === 'number' ? { fileCount: v['fileCount'] } : {}),
        publishedAt: String(v['publishedAt'] ?? new Date(0).toISOString()),
        ...(typeof v['createdBy'] === 'string' ? { createdBy: v['createdBy'] } : {}),
      };
    })
    .filter((v): v is StudioTemplateVersionItem => v !== null);
  return {
    ...base,
    files: Array.isArray(obj['files']) ? (obj['files'] as unknown[]).map((f) => String(f)) : [],
    fileTree: normalizeTemplateFileTree(obj['fileTree']),
    versions,
    ...(obj['manifest'] !== undefined ? { manifest: obj['manifest'] } : {}),
  };
}

function normalizeTemplateMutation(raw: unknown): StudioTemplateMutationResult {
  const obj = asRecord(raw) ?? {};
  const detail = normalizeTemplateDetail(obj['template']) ?? normalizeTemplateDetail(raw);
  if (!detail) throw new Error('模板接口返回了无法解析的响应');
  return {
    template: detail,
    filteredFiles: Array.isArray(obj['filteredFiles'])
      ? (obj['filteredFiles'] as unknown[]).map((item) => String(item))
      : [],
    warnings: Array.isArray(obj['warnings'])
      ? (obj['warnings'] as unknown[]).map((item) => String(item))
      : [],
    ...(typeof obj['version'] === 'string' ? { version: obj['version'] } : {}),
  };
}

function normalizeRegistryItem(raw: unknown): StudioTemplateRegistryItem | null {
  const obj = asRecord(raw);
  if (!obj || typeof obj['id'] !== 'string' || typeof obj['url'] !== 'string') return null;
  return {
    id: obj['id'],
    name: String(obj['name'] ?? obj['id']),
    url: obj['url'],
    description: String(obj['description'] ?? ''),
    ...(typeof obj['homepage'] === 'string' || obj['homepage'] === null
      ? { homepage: obj['homepage'] as string | null }
      : {}),
    visibility: String(obj['visibility'] ?? 'private'),
    ...(typeof obj['ownerId'] === 'string' || obj['ownerId'] === null
      ? { ownerId: obj['ownerId'] as string | null }
      : {}),
    ...(typeof obj['teamId'] === 'string' || obj['teamId'] === null
      ? { teamId: obj['teamId'] as string | null }
      : {}),
    enabled: obj['enabled'] !== false,
    ...(typeof obj['lastSyncedAt'] === 'string' || obj['lastSyncedAt'] === null
      ? { lastSyncedAt: obj['lastSyncedAt'] as string | null }
      : {}),
    ...(typeof obj['lastSyncStatus'] === 'string' || obj['lastSyncStatus'] === null
      ? { lastSyncStatus: obj['lastSyncStatus'] as string | null }
      : {}),
    ...(typeof obj['lastSyncError'] === 'string' || obj['lastSyncError'] === null
      ? { lastSyncError: obj['lastSyncError'] as string | null }
      : {}),
    templateCount: typeof obj['templateCount'] === 'number' ? obj['templateCount'] : 0,
    ...(typeof obj['createdAt'] === 'string' ? { createdAt: obj['createdAt'] } : {}),
    ...(typeof obj['updatedAt'] === 'string' ? { updatedAt: obj['updatedAt'] } : {}),
    ...(typeof obj['canManage'] === 'boolean' ? { canManage: obj['canManage'] } : {}),
  };
}

export function normalizeDesignPreset(raw: unknown): StudioDesignPreset | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const id = String(obj['id'] ?? '').trim();
  const name = String(obj['name'] ?? '').trim();
  if (!id || !name) return null;
  const palette = asRecord(obj['palette']) ?? {};
  const typography = asRecord(obj['typography']) ?? {};
  const swatches = Array.isArray(obj['previewSwatches'])
    ? (obj['previewSwatches'] as unknown[]).map((s) => String(s))
    : [
        String(palette['foreground'] ?? '#181919'),
        String(palette['primary'] ?? '#242526'),
        String(palette['border'] ?? '#e1e1dc'),
        String(palette['background'] ?? '#f7f7f5'),
      ];
  return {
    id,
    name,
    description: String(obj['description'] ?? ''),
    category: (obj['category'] as StudioDesignPreset['category']) ?? 'custom',
    tags: Array.isArray(obj['tags']) ? (obj['tags'] as unknown[]).map((t) => String(t)) : [],
    themeMode: (obj['themeMode'] as StudioDesignPreset['themeMode']) ?? 'both',
    sourceType: (obj['sourceType'] as StudioDesignPreset['sourceType']) ?? 'builtin',
    palette: {
      background: String(palette['background'] ?? '#f7f7f5'),
      foreground: String(palette['foreground'] ?? '#181919'),
      primary: String(palette['primary'] ?? '#242526'),
      ...(typeof palette['primaryForeground'] === 'string'
        ? { primaryForeground: palette['primaryForeground'] }
        : {}),
      ...(typeof palette['secondary'] === 'string' ? { secondary: palette['secondary'] } : {}),
      ...(typeof palette['muted'] === 'string' ? { muted: palette['muted'] } : {}),
      ...(typeof palette['accent'] === 'string' ? { accent: palette['accent'] } : {}),
      ...(typeof palette['border'] === 'string' ? { border: palette['border'] } : {}),
      ...(typeof palette['destructive'] === 'string' ? { destructive: palette['destructive'] } : {}),
    },
    typography: {
      fontSans: String(typography['fontSans'] ?? 'Inter, system-ui, sans-serif'),
      ...(typeof typography['fontMono'] === 'string' ? { fontMono: typography['fontMono'] } : {}),
      ...(typeof typography['fontDisplay'] === 'string'
        ? { fontDisplay: typography['fontDisplay'] }
        : {}),
      baseSizePx: typeof typography['baseSizePx'] === 'number' ? typography['baseSizePx'] : 14,
      radius: String(typography['radius'] ?? '8px'),
    },
    previewSwatches: swatches,
    ...(typeof obj['designMarkdown'] === 'string' ? { designMarkdown: obj['designMarkdown'] } : {}),
  };
}

export function normalizeStudioEnvReport(raw: unknown): StudioEnvReport {
  const now = new Date().toISOString();
  const obj = asRecord(raw) ?? {};
  const toolLabels: Record<string, { label: string; required: boolean }> = {
    node: { label: 'Node.js', required: true },
    pnpm: { label: 'pnpm', required: false },
    npm: { label: 'npm', required: false },
    git: { label: 'Git', required: false },
  };

  const tools: StudioEnvToolStatus[] = [];
  const listRaw = extractArray(obj, ['tools', 'checks', 'items']);
  const toolsRecord = !Array.isArray(obj['tools']) ? asRecord(obj['tools']) : null;

  if (listRaw.length > 0) {
    for (const entry of listRaw) {
      const eo = asRecord(entry);
      if (!eo) continue;
      const id = String(eo['id'] ?? eo['name'] ?? eo['tool'] ?? '').toLowerCase();
      if (!id) continue;
      const meta = toolLabels[id] ?? { label: String(eo['label'] ?? eo['name'] ?? id), required: false };
      const version =
        typeof eo['version'] === 'string' && eo['version'].trim() ? eo['version'].trim() : null;
      const available =
        typeof eo['available'] === 'boolean'
          ? eo['available']
          : typeof eo['installed'] === 'boolean'
            ? eo['installed']
            : typeof eo['ok'] === 'boolean'
              ? eo['ok']
              : Boolean(version);
      tools.push({
        id,
        label: String(eo['label'] ?? meta.label),
        available,
        version,
        required: typeof eo['required'] === 'boolean' ? eo['required'] : meta.required,
        ...(typeof (eo['hint'] ?? eo['message']) === 'string'
          ? { hint: String(eo['hint'] ?? eo['message']) }
          : {}),
      });
    }
  } else if (toolsRecord) {
    // S2 StudioEnvCheckResult: tools 为 { node, pnpm, npm, git } 对象映射
    for (const [id, meta] of Object.entries(toolLabels)) {
      const sub = asRecord(toolsRecord[id]);
      if (!sub) continue;
      const version =
        typeof sub['version'] === 'string' && sub['version'].trim() ? sub['version'].trim() : null;
      const available =
        typeof sub['available'] === 'boolean'
          ? sub['available']
          : typeof sub['ok'] === 'boolean'
            ? sub['ok']
            : Boolean(version);
      tools.push({
        id,
        label: meta.label,
        available,
        version,
        required: meta.required,
        ...(typeof (sub['hint'] ?? sub['message']) === 'string'
          ? { hint: String(sub['hint'] ?? sub['message']) }
          : {}),
      });
    }
  } else {
    for (const [id, meta] of Object.entries(toolLabels)) {
      const sub = asRecord(obj[id]);
      const directVer = obj[`${id}Version`];
      if (sub) {
        const version =
          typeof sub['version'] === 'string' && sub['version'].trim() ? sub['version'].trim() : null;
        const available =
          typeof sub['available'] === 'boolean'
            ? sub['available']
            : typeof sub['installed'] === 'boolean'
              ? sub['installed']
              : typeof sub['ok'] === 'boolean'
                ? sub['ok']
                : Boolean(version);
        tools.push({
          id,
          label: meta.label,
          available,
          version,
          required: meta.required,
          ...(typeof (sub['hint'] ?? sub['message']) === 'string'
            ? { hint: String(sub['hint'] ?? sub['message']) }
            : {}),
        });
      } else if (typeof directVer === 'string' || typeof obj[id] === 'boolean') {
        tools.push({
          id,
          label: meta.label,
          available: typeof obj[id] === 'boolean' ? (obj[id] as boolean) : Boolean(directVer),
          version: typeof directVer === 'string' ? directVer : null,
          required: meta.required,
        });
      }
    }
  }

  const warnings = Array.isArray(obj['warnings'])
    ? (obj['warnings'] as unknown[]).map((w) => String(w))
    : Array.isArray(obj['missingHints'])
      ? (obj['missingHints'] as unknown[]).map((w) => String(w))
      : [];
  const nodeOk = tools.find((t) => t.id === 'node')?.available ?? true;
  const hasPkgMgr =
    tools.length === 0 || tools.some((t) => (t.id === 'pnpm' || t.id === 'npm') && t.available);
  const ok = typeof obj['ok'] === 'boolean' ? (obj['ok'] as boolean) : nodeOk && hasPkgMgr;

  return {
    ok,
    checkedAt: typeof obj['checkedAt'] === 'string' ? obj['checkedAt'] : now,
    tools,
    warnings,
  };
}

export function normalizePreviewTarget(
  raw: unknown,
  fallbackSessionId = 'session',
  sessionFallback?: Record<string, unknown> | null,
): PreviewTarget | null {
  const obj = asRecord(raw);
  if (!obj && !sessionFallback) return null;
  const src = obj ?? {};
  const fallback = sessionFallback ?? {};

  const proxyPort =
    typeof src['proxyPort'] === 'number'
      ? src['proxyPort']
      : typeof fallback['proxyPort'] === 'number'
        ? (fallback['proxyPort'] as number)
        : undefined;
  const url =
    typeof src['url'] === 'string' && src['url'].trim()
      ? src['url'].trim()
      : typeof src['previewUrl'] === 'string' && src['previewUrl'].trim()
        ? src['previewUrl'].trim()
        : typeof src['proxyUrl'] === 'string' && src['proxyUrl'].trim()
          ? src['proxyUrl'].trim()
          : typeof fallback['previewUrl'] === 'string' && fallback['previewUrl'].trim()
            ? (fallback['previewUrl'] as string).trim()
            : proxyPort
              ? `http://127.0.0.1:${proxyPort}`
              : undefined;

  const sessionNonce =
    typeof (src['sessionNonce'] ?? src['nonce']) === 'string'
      ? String(src['sessionNonce'] ?? src['nonce'])
      : typeof fallback['sessionNonce'] === 'string'
        ? String(fallback['sessionNonce'])
        : undefined;

  const kind = (src['kind'] as PreviewKind) ?? 'web';
  if (kind === 'web' && !url && !obj) return null;

  const caps = asRecord(src['capabilities']) ?? {};
  return {
    kind,
    sessionId: String(src['sessionId'] ?? src['id'] ?? fallback['sessionId'] ?? fallback['id'] ?? fallbackSessionId),
    serviceId: String(src['serviceId'] ?? fallback['serviceId'] ?? 'web'),
    ...(url ? { url } : {}),
    ...(typeof src['upstreamUrl'] === 'string' ? { upstreamUrl: src['upstreamUrl'] } : {}),
    ...(proxyPort ? { proxyPort } : {}),
    ...(typeof (src['upstreamPort'] ?? fallback['upstreamPort']) === 'number'
      ? { upstreamPort: Number(src['upstreamPort'] ?? fallback['upstreamPort']) }
      : {}),
    ...(sessionNonce ? { sessionNonce } : {}),
    ...(typeof src['streamUrl'] === 'string' ? { streamUrl: src['streamUrl'] } : {}),
    ...(typeof src['windowHandle'] === 'string' ? { windowHandle: src['windowHandle'] } : {}),
    ...(typeof src['title'] === 'string' ? { title: src['title'] } : {}),
    route: typeof src['route'] === 'string' && src['route'].trim() ? src['route'] : '/',
    capabilities: {
      supportsInspector: caps['supportsInspector'] !== false,
      supportsScreenshot: caps['supportsScreenshot'] !== false,
      supportsHmr: Boolean(caps['supportsHmr'] ?? true),
      supportsViewportSwitch: caps['supportsViewportSwitch'] !== false,
      supportsAnnotations: caps['supportsAnnotations'] !== false,
    },
  };
}

export function normalizeRuntimeStatus(raw: unknown): StudioRuntimeStatus | null {
  const wrapper = asRecord(raw);
  if (!wrapper) return null;
  // S3 StudioSessionDetails: { session, status, previewTarget }
  const statusObj = asRecord(wrapper['status']);
  const sessionObj = asRecord(wrapper['session']);
  const obj = statusObj ?? sessionObj ?? wrapper;

  const sessionId = String(
    obj['sessionId'] ?? sessionObj?.['sessionId'] ?? sessionObj?.['id'] ?? wrapper['sessionId'] ?? obj['id'] ?? '',
  ).trim();
  if (!sessionId) return null;

  const phase = (obj['phase'] ?? sessionObj?.['phase'] ?? 'idle') as RuntimePhase;
  const previewRaw = obj['previewTarget'] ?? wrapper['previewTarget'];
  const previewTarget = previewRaw
    ? normalizePreviewTarget(previewRaw, sessionId, sessionObj)
    : sessionObj && (typeof sessionObj['proxyPort'] === 'number' || typeof sessionObj['previewUrl'] === 'string')
      ? normalizePreviewTarget(null, sessionId, sessionObj)
      : typeof obj['proxyPort'] === 'number' || typeof obj['proxyUrl'] === 'string' || typeof obj['previewUrl'] === 'string'
        ? normalizePreviewTarget(obj, sessionId)
        : null;

  return {
    sessionId,
    serviceId: String(obj['serviceId'] ?? sessionObj?.['serviceId'] ?? 'web'),
    phase,
    previewTarget,
    pid: typeof (obj['pid'] ?? sessionObj?.['pid']) === 'number' ? Number(obj['pid'] ?? sessionObj?.['pid']) : null,
    startedAt:
      typeof (obj['startedAt'] ?? sessionObj?.['startedAt']) === 'string'
        ? String(obj['startedAt'] ?? sessionObj?.['startedAt'])
        : null,
    lastActiveAt:
      typeof (obj['lastActiveAt'] ?? sessionObj?.['lastActiveAt']) === 'string'
        ? String(obj['lastActiveAt'] ?? sessionObj?.['lastActiveAt'])
        : null,
    lastHmrDurationMs:
      typeof obj['lastHmrDurationMs'] === 'number' ? obj['lastHmrDurationMs'] : null,
    errorCount: typeof obj['errorCount'] === 'number' ? obj['errorCount'] : 0,
    warningCount: typeof obj['warningCount'] === 'number' ? obj['warningCount'] : 0,
    ...(typeof obj['changedFilesCount'] === 'number'
      ? { changedFilesCount: obj['changedFilesCount'] }
      : {}),
    ...(typeof (obj['message'] ?? sessionObj?.['lastError']) === 'string'
      ? { message: String(obj['message'] ?? sessionObj?.['lastError']) }
      : {}),
  };
}

export function normalizeStudioProject(raw: unknown): StudioProjectRecord | null {
  const wrapper = asRecord(raw);
  if (!wrapper) return null;
  const obj = asRecord(wrapper['project']) ?? wrapper;
  const config = asRecord(obj['config'] ?? wrapper['config']);
  const configSummary = asRecord(obj['configSummary']);
  const configProject = asRecord(config?.['project']);
  const configPreview = asRecord(config?.['preview']);
  const configDesign = asRecord(config?.['design']);

  const id = String(obj['id'] ?? obj['studioProjectId'] ?? configProject?.['id'] ?? '').trim();
  const rootPath = String(
    obj['workspacePath'] ??
      obj['rootPath'] ??
      obj['projectRoot'] ??
      wrapper['targetDir'] ??
      wrapper['dirPath'] ??
      obj['path'] ??
      '',
  ).trim();
  const name = String(
    obj['name'] ?? configProject?.['name'] ?? (rootPath.split(/[\\/]/).filter(Boolean).at(-1) || ''),
  ).trim();
  if (!id && !rootPath) return null;

  const rawServices = Array.isArray(config?.['services'])
    ? (config['services'] as unknown[])
    : Array.isArray(configSummary?.['services'])
      ? (configSummary['services'] as unknown[])
      : Array.isArray(obj['services'])
        ? (obj['services'] as unknown[])
        : [];
  const services: StudioServiceSummary[] = rawServices
    .map((s) => {
      const so = asRecord(s);
      if (!so) return null;
      const cmds = asRecord(so['commands']);
      return {
        id: String(so['id'] ?? 'web'),
        ...(typeof so['name'] === 'string' ? { name: so['name'] } : {}),
        role: String(so['role'] ?? 'frontend'),
        adapter: String(so['adapter'] ?? 'vite-web'),
        cwd: String(so['cwd'] ?? '.'),
        packageManager: (so['packageManager'] as PackageManager) ?? 'pnpm',
        ...(typeof cmds?.['dev'] === 'string' ? { devCommand: cmds['dev'] } : {}),
        ...(typeof cmds?.['build'] === 'string' ? { buildCommand: cmds['build'] } : {}),
        ...(typeof so['port'] === 'number' ? { port: so['port'] } : {}),
      };
    })
    .filter((s): s is StudioServiceSummary => s !== null);

  const primaryService = services[0];
  const activeSessionsArr = Array.isArray(wrapper['activeSessions'])
    ? (wrapper['activeSessions'] as unknown[])
    : [];
  const activeSession =
    normalizeRuntimeStatus(activeSessionsArr[0]) ??
    normalizeRuntimeStatus(obj['activeSession'] ?? obj['session'] ?? wrapper['session'] ?? wrapper['runtime']);

  const adapter = String(obj['adapterId'] ?? obj['adapter'] ?? primaryService?.adapter ?? 'vite-web');
  const packageManager = (obj['packageManager'] ?? primaryService?.packageManager ?? 'pnpm') as PackageManager;

  return {
    id: id || `local-${rootPath}`,
    name: name || '未命名工作区',
    ...(typeof (obj['slug'] ?? configProject?.['slug']) === 'string'
      ? { slug: String(obj['slug'] ?? configProject?.['slug']) }
      : {}),
    projectType: (obj['projectType'] ?? obj['type'] ?? configProject?.['type'] ?? 'web') as StudioProjectType,
    rootPath,
    daxeProjectId:
      typeof (obj['projectId'] ?? obj['daxeProjectId'] ?? configProject?.['daxeProjectId']) === 'string'
        ? String(obj['projectId'] ?? obj['daxeProjectId'] ?? configProject?.['daxeProjectId'])
        : null,
    daxeProjectName: typeof obj['daxeProjectName'] === 'string' ? obj['daxeProjectName'] : null,
    templateId:
      typeof (obj['templateId'] ?? configSummary?.['templateId'] ?? configProject?.['templateId']) === 'string'
        ? String(obj['templateId'] ?? configSummary?.['templateId'] ?? configProject?.['templateId'])
        : null,
    designPresetId:
      typeof (obj['designPresetId'] ?? configSummary?.['designPresetId'] ?? configDesign?.['presetId']) === 'string'
        ? String(obj['designPresetId'] ?? configSummary?.['designPresetId'] ?? configDesign?.['presetId'])
        : null,
    adapter,
    packageManager,
    previewKind: (obj['previewKind'] ?? configPreview?.['kind'] ?? 'web') as PreviewKind,
    services:
      services.length > 0
        ? services
        : [
            {
              id: 'web',
              role: 'frontend',
              adapter,
              cwd: '.',
              packageManager,
            },
          ],
    activeSession,
    updatedAt:
      typeof obj['updatedAt'] === 'string'
        ? obj['updatedAt']
        : typeof obj['createdAt'] === 'string'
          ? obj['createdAt']
          : new Date().toISOString(),
  };
}

export function normalizeDiagnostic(raw: unknown): StudioDiagnostic | null {
  const obj = asRecord(raw);
  if (!obj || typeof obj['message'] !== 'string') return null;
  return {
    id: String(obj['id'] ?? `diag-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`),
    source: (obj['source'] as StudioDiagnostic['source']) ?? 'runtime',
    severity: (obj['severity'] as StudioDiagnostic['severity']) ?? 'error',
    message: obj['message'],
    ...(typeof obj['code'] === 'string' ? { code: obj['code'] } : {}),
    ...(typeof obj['file'] === 'string' ? { file: obj['file'] } : {}),
    ...(typeof obj['line'] === 'number' ? { line: obj['line'] } : {}),
    ...(typeof obj['column'] === 'number' ? { column: obj['column'] } : {}),
    ...(typeof obj['stack'] === 'string' ? { stack: obj['stack'] } : {}),
    ...(typeof obj['url'] === 'string' ? { url: obj['url'] } : {}),
    ...(typeof obj['httpStatus'] === 'number' ? { httpStatus: obj['httpStatus'] } : {}),
    ...(typeof obj['method'] === 'string' ? { method: obj['method'] } : {}),
    ...(typeof obj['serviceId'] === 'string' ? { serviceId: obj['serviceId'] } : {}),
    timestamp: typeof obj['timestamp'] === 'string' ? obj['timestamp'] : new Date().toISOString(),
    count: typeof obj['count'] === 'number' ? obj['count'] : 1,
  };
}

export function normalizeLogEntry(raw: unknown, category: 'runtime' | 'build' = 'runtime'): StudioLogEntry | null {
  const obj = asRecord(raw);
  if (!obj || typeof obj['line'] !== 'string') return null;
  return {
    id: String(obj['id'] ?? `log-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`),
    category: obj['category'] === 'build' ? 'build' : category,
    stream: (obj['stream'] as StudioLogEntry['stream']) ?? 'stdout',
    line: obj['line'],
    timestamp: typeof obj['timestamp'] === 'string' ? obj['timestamp'] : new Date().toISOString(),
    serviceId: String(obj['serviceId'] ?? 'web'),
  };
}

function stringArray(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : [];
}

export function normalizeScreenshotRef(raw: unknown): StudioScreenshotRef | null {
  const obj = asRecord(raw);
  if (!obj || typeof obj['assetId'] !== 'string' || typeof obj['sessionId'] !== 'string') return null;
  return {
    assetId: obj['assetId'],
    sessionId: obj['sessionId'],
    ...(typeof obj['url'] === 'string' ? { url: obj['url'] } : {}),
    ...(typeof obj['width'] === 'number' ? { width: obj['width'] } : {}),
    ...(typeof obj['height'] === 'number' ? { height: obj['height'] } : {}),
    ...(typeof obj['capturedAt'] === 'string' ? { capturedAt: obj['capturedAt'] } : {}),
  };
}

export function normalizeTurnFileChange(raw: unknown): StudioTurnFileChange | null {
  const obj = asRecord(raw);
  if (!obj || typeof obj['path'] !== 'string' || !obj['path']) return null;
  const kind = obj['kind'] === 'create' || obj['kind'] === 'delete' ? obj['kind'] : 'modify';
  return {
    path: obj['path'].replace(/\\/g, '/'),
    kind,
    ...(typeof obj['additions'] === 'number' ? { additions: obj['additions'] } : {}),
    ...(typeof obj['deletions'] === 'number' ? { deletions: obj['deletions'] } : {}),
    ...(obj['binary'] === true ? { binary: true } : {}),
    ...(obj['userDirty'] === true ? { userDirty: true } : {}),
  };
}

export function normalizeTurnConflict(raw: unknown): StudioTurnConflict | null {
  const obj = asRecord(raw);
  if (!obj || typeof obj['path'] !== 'string') return null;
  return {
    path: obj['path'],
    reason: typeof obj['reason'] === 'string' ? obj['reason'] : 'conflict',
    message: typeof obj['message'] === 'string' ? obj['message'] : '文件存在冲突，已跳过',
  };
}

export function normalizeAiTurn(raw: unknown): StudioAiTurn | null {
  const wrapper = asRecord(raw);
  const obj = asRecord(wrapper?.['turn']) ?? wrapper;
  if (!obj || typeof obj['id'] !== 'string') return null;
  const changes = extractArray(obj, ['changes'])
    .map(normalizeTurnFileChange)
    .filter((item): item is StudioTurnFileChange => item !== null);
  const rollbackRaw = asRecord(obj['rollback']);
  const status = obj['status'];
  const allowed = ['open', 'completed', 'failed', 'rolled-back', 'rolled-back-partial'];
  return {
    id: obj['id'],
    ...(typeof obj['studioProjectId'] === 'string' ? { studioProjectId: obj['studioProjectId'] } : {}),
    sessionId: typeof obj['sessionId'] === 'string' ? obj['sessionId'] : null,
    status: (typeof status === 'string' && allowed.includes(status) ? status : 'completed') as StudioAiTurn['status'],
    createdAt: typeof obj['createdAt'] === 'string' ? obj['createdAt'] : new Date().toISOString(),
    ...(typeof obj['finishedAt'] === 'string' ? { finishedAt: obj['finishedAt'] } : {}),
    ...(typeof obj['rolledBackAt'] === 'string' ? { rolledBackAt: obj['rolledBackAt'] } : {}),
    ...(typeof obj['prompt'] === 'string' ? { prompt: obj['prompt'] } : {}),
    ...(typeof obj['route'] === 'string' ? { route: obj['route'] } : {}),
    ...(obj['snapshotKind'] === 'git' || obj['snapshotKind'] === 'files'
      ? { snapshotKind: obj['snapshotKind'] }
      : {}),
    userDirtyFiles: stringArray(obj['userDirtyFiles']),
    changes,
    additions: typeof obj['additions'] === 'number' ? obj['additions'] : 0,
    deletions: typeof obj['deletions'] === 'number' ? obj['deletions'] : 0,
    baselineScreenshot: normalizeScreenshotRef(obj['baselineScreenshot']),
    afterScreenshot: normalizeScreenshotRef(obj['afterScreenshot']),
    ...(typeof obj['baselineScreenshotError'] === 'string'
      ? { baselineScreenshotError: obj['baselineScreenshotError'] }
      : {}),
    ...(typeof obj['error'] === 'string' ? { error: obj['error'] } : {}),
    ...(rollbackRaw
      ? {
          rollback: {
            ok: rollbackRaw['ok'] === true,
            at: typeof rollbackRaw['at'] === 'string' ? rollbackRaw['at'] : '',
            restored: stringArray(rollbackRaw['restored']),
            deleted: stringArray(rollbackRaw['deleted']),
            skipped: stringArray(rollbackRaw['skipped']),
            conflicts: extractArray(rollbackRaw, ['conflicts'])
              .map(normalizeTurnConflict)
              .filter((item): item is StudioTurnConflict => item !== null),
            message: typeof rollbackRaw['message'] === 'string' ? rollbackRaw['message'] : '',
          },
        }
      : {}),
  };
}

export function normalizeTurnChanges(raw: unknown): StudioTurnChanges {
  const obj = asRecord(raw);
  const turn = normalizeAiTurn(obj?.['turn'] ?? raw);
  const items = extractArray(obj ?? raw, ['items', 'changes'])
    .map(normalizeTurnFileChange)
    .filter((item): item is StudioTurnFileChange => item !== null);
  return {
    turn,
    items: items.length > 0 ? items : (turn?.changes ?? []),
    userDirtyFiles: stringArray(obj?.['userDirtyFiles']).length
      ? stringArray(obj?.['userDirtyFiles'])
      : (turn?.userDirtyFiles ?? []),
    canRollback: obj?.['canRollback'] === true || Boolean(turn && turn.changes.length > 0),
  };
}

export function normalizeFileDiff(raw: unknown): StudioFileDiff | null {
  const obj = asRecord(raw);
  if (!obj || typeof obj['path'] !== 'string' || typeof obj['diff'] !== 'string') return null;
  return {
    path: obj['path'],
    diff: obj['diff'],
    kind: obj['kind'] === 'create' || obj['kind'] === 'delete' ? obj['kind'] : 'modify',
    additions: typeof obj['additions'] === 'number' ? obj['additions'] : 0,
    deletions: typeof obj['deletions'] === 'number' ? obj['deletions'] : 0,
    binary: obj['binary'] === true,
    ...(obj['truncated'] === true ? { truncated: true } : {}),
  };
}

export function normalizeRollbackResult(raw: unknown): StudioRollbackResult | null {
  const obj = asRecord(raw);
  if (!obj || typeof obj['turnId'] !== 'string') return null;
  return {
    turnId: obj['turnId'],
    ok: obj['ok'] === true,
    at: typeof obj['at'] === 'string' ? obj['at'] : new Date().toISOString(),
    restored: stringArray(obj['restored']),
    deleted: stringArray(obj['deleted']),
    skipped: stringArray(obj['skipped']),
    conflicts: extractArray(obj, ['conflicts'])
      .map(normalizeTurnConflict)
      .filter((item): item is StudioTurnConflict => item !== null),
    message: typeof obj['message'] === 'string' ? obj['message'] : '',
    ...(obj['alreadyRolledBack'] === true ? { alreadyRolledBack: true } : {}),
    ...(obj['turn'] ? { turn: normalizeAiTurn(obj['turn']) ?? undefined } : {}),
  };
}

export function normalizeBuildResult(raw: unknown): StudioBuildResult | null {
  const wrapper = asRecord(raw);
  const obj = asRecord(wrapper?.['result']) ?? wrapper;
  if (!obj || typeof obj['ok'] !== 'boolean') return null;
  const artifacts = extractArray(obj, ['artifacts'])
    .map((item) => {
      const art = asRecord(item);
      if (!art || typeof art['path'] !== 'string') return null;
      return {
        path: art['path'],
        sizeBytes: typeof art['sizeBytes'] === 'number' ? art['sizeBytes'] : 0,
      };
    })
    .filter((item): item is { path: string; sizeBytes: number } => item !== null);
  const diagnostics = extractArray(obj, ['diagnostics'])
    .map(normalizeDiagnostic)
    .filter((item): item is StudioDiagnostic => item !== null);
  return {
    ok: obj['ok'],
    durationMs: typeof obj['durationMs'] === 'number' ? obj['durationMs'] : 0,
    ...(typeof obj['outputDir'] === 'string' ? { outputDir: obj['outputDir'] } : {}),
    artifacts,
    diagnostics,
    logs: stringArray(obj['logs']),
  };
}

export function normalizeBuildState(raw: unknown): StudioBuildState | null {
  const wrapper = asRecord(raw);
  const obj = asRecord(wrapper?.['build']) ?? wrapper;
  if (!obj) return null;
  const status = obj['status'];
  const allowed = ['idle', 'building', 'success', 'error'];
  const logs = extractArray(obj, ['logs'])
    .map((entry) => normalizeLogEntry(entry, 'build'))
    .filter((entry): entry is StudioLogEntry => entry !== null);
  return {
    sessionId: typeof obj['sessionId'] === 'string' ? obj['sessionId'] : '',
    status: (typeof status === 'string' && allowed.includes(status)
      ? status
      : obj['result']
        ? 'success'
        : 'idle') as StudioBuildState['status'],
    ...(typeof obj['startedAt'] === 'string' ? { startedAt: obj['startedAt'] } : {}),
    ...(typeof obj['finishedAt'] === 'string' ? { finishedAt: obj['finishedAt'] } : {}),
    ...(typeof obj['durationMs'] === 'number' ? { durationMs: obj['durationMs'] } : {}),
    ...(obj['result'] ? { result: normalizeBuildResult(obj['result']) ?? undefined } : {}),
    ...(typeof obj['error'] === 'string' ? { error: obj['error'] } : {}),
    logs,
  };
}

export function normalizeArtifactPreview(raw: unknown): StudioArtifactPreview | null {
  const wrapper = asRecord(raw);
  const obj = asRecord(wrapper?.['preview']) ?? wrapper;
  if (!obj || typeof obj['url'] !== 'string' || typeof obj['port'] !== 'number') return null;
  return {
    sessionId: typeof obj['sessionId'] === 'string' ? obj['sessionId'] : '',
    url: obj['url'],
    port: obj['port'],
    pid: typeof obj['pid'] === 'number' ? obj['pid'] : null,
    ...(typeof obj['outputDir'] === 'string' ? { outputDir: obj['outputDir'] } : {}),
    startedAt: typeof obj['startedAt'] === 'string' ? obj['startedAt'] : new Date().toISOString(),
  };
}

export function normalizeFileNodes(raw: unknown): StudioFileNode[] {
  const obj = asRecord(raw);
  // S3 listWorkspaceTree 返回 { root, entries: WorkspaceTreeNode[] } 或根 WorkspaceTreeNode
  const list =
    obj && obj['type'] === 'dir' && Array.isArray(obj['children'])
      ? (obj['children'] as unknown[])
      : extractArray(raw, ['entries', 'items', 'files', 'tree', 'children']);

  const mapNode = (entry: unknown): StudioFileNode | null => {
    if (typeof entry === 'string') {
      const clean = entry.replace(/\\/g, '/').replace(/^\/+/, '');
      if (!clean) return null;
      return {
        name: clean.split('/').at(-1) ?? clean,
        path: clean,
        kind: 'file',
      };
    }
    const eo = asRecord(entry);
    if (!eo) return null;
    const path = String(eo['path'] ?? eo['relativePath'] ?? eo['name'] ?? '')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '');
    if (!path) return null;
    const isDir =
      eo['kind'] === 'directory' ||
      eo['type'] === 'directory' ||
      eo['type'] === 'dir' ||
      eo['isDirectory'] === true ||
      Array.isArray(eo['children']);
    const children = Array.isArray(eo['children'])
      ? (eo['children'] as unknown[]).map(mapNode).filter((n): n is StudioFileNode => n !== null)
      : undefined;
    return {
      name: String(eo['name'] ?? (path.split('/').at(-1) || path)),
      path,
      kind: isDir ? 'directory' : 'file',
      ...(typeof eo['sizeBytes'] === 'number' ? { sizeBytes: eo['sizeBytes'] } : {}),
      ...(children ? { children: sortFileNodes(children) } : {}),
    };
  };

  const mapped = list.map(mapNode).filter((n): n is StudioFileNode => n !== null);
  const isFlatPaths =
    mapped.length > 0 &&
    mapped.every((n) => !n.children && n.kind === 'file') &&
    mapped.some((n) => n.path.includes('/'));
  if (!isFlatPaths) return sortFileNodes(mapped);
  return buildFileTreeFromFlatPaths(mapped.map((n) => n.path));
}

export function buildFileTreeFromFlatPaths(paths: readonly string[]): StudioFileNode[] {
  interface MutableDir {
    name: string;
    path: string;
    dirs: Map<string, MutableDir>;
    files: StudioFileNode[];
  }
  const root: MutableDir = { name: '', path: '', dirs: new Map(), files: [] };
  for (const raw of paths) {
    const clean = raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!clean) continue;
    const parts = clean.split('/');
    let cursor = root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i]!;
      const nextPath = cursor.path ? `${cursor.path}/${seg}` : seg;
      let dir = cursor.dirs.get(seg);
      if (!dir) {
        dir = { name: seg, path: nextPath, dirs: new Map(), files: [] };
        cursor.dirs.set(seg, dir);
      }
      cursor = dir;
    }
    const fileName = parts.at(-1)!;
    cursor.files.push({ name: fileName, path: clean, kind: 'file' });
  }
  const toNodes = (dir: MutableDir): StudioFileNode[] => {
    const subDirs: StudioFileNode[] = [...dir.dirs.values()].map((d) => ({
      name: d.name,
      path: d.path,
      kind: 'directory',
      children: toNodes(d),
    }));
    return sortFileNodes([...subDirs, ...dir.files]);
  };
  return toNodes(root);
}

function sortFileNodes(nodes: readonly StudioFileNode[]): StudioFileNode[] {
  return [...nodes].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

function readLocalRecentProjects(): StudioProjectRecord[] {
  try {
    const raw = globalThis.localStorage?.getItem(RECENT_PROJECTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.map(normalizeStudioProject).filter((p): p is StudioProjectRecord => p !== null)
      : [];
  } catch {
    return [];
  }
}

export function rememberStudioProjectLocally(project: StudioProjectRecord): void {
  try {
    const existing = readLocalRecentProjects().filter(
      (p) => p.id !== project.id && p.rootPath !== project.rootPath,
    );
    const next = [project, ...existing].slice(0, 30);
    globalThis.localStorage?.setItem(RECENT_PROJECTS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* ignore */
  }
}

export function forgetStudioProjectLocally(projectId: string, rootPath?: string): void {
  try {
    const next = readLocalRecentProjects().filter(
      (p) => p.id !== projectId && (!rootPath || p.rootPath !== rootPath),
    );
    globalThis.localStorage?.setItem(RECENT_PROJECTS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* ignore */
  }
}

export interface CreateStudioProjectInput {
  name: string;
  slug: string;
  projectType: StudioProjectType;
  platform: StudioPlatformTarget;
  templateId: string;
  designPresetId?: string | null;
  baseDirectory: string;
  targetPath?: string;
  daxeProjectId?: string;
  variables?: Record<string, string | boolean | number>;
  options: StudioCreateOptions;
}

export interface ImportStudioProjectInput {
  projectRoot: string;
  name?: string;
  daxeProjectId?: string;
  autoStartPreview?: boolean;
}

export interface StudioSessionBridgeEvent {
  type: string;
  payload: Record<string, unknown>;
}

export interface StudioSessionEventHandlers {
  onSnapshot?: (snapshot: {
    status: StudioRuntimeStatus | null;
    diagnostics: StudioDiagnostic[];
    logs: StudioLogEntry[];
  }) => void;
  onStatus?: (status: StudioRuntimeStatus) => void;
  onLog?: (entry: StudioLogEntry) => void;
  onDiagnostic?: (diagnostic: StudioDiagnostic) => void;
  onClearDiagnostics?: (sources?: readonly StudioDiagnosticSource[] | null) => void;
  onBridgeEvent?: (event: StudioSessionBridgeEvent) => void;
  /** TAN-11270：构建日志流（底部构建面板）。 */
  onBuildLog?: (entry: StudioLogEntry) => void;
  /** TAN-11270：构建状态（building / success / error）。 */
  onBuildStatus?: (build: StudioBuildState) => void;
  /** TAN-11270：AI 修改轮次事件（begin / finish / rollback）。 */
  onTurn?: (event: { phase: string; turn: StudioAiTurn }) => void;
}

export interface StudioApi {
  listTemplates(projectType?: StudioProjectType, signal?: AbortSignal): Promise<{ items: StudioTemplateItem[]; fromFallback: boolean }>;
  listDesignPresets(signal?: AbortSignal): Promise<{ items: StudioDesignPreset[]; fromFallback: boolean }>;
  checkEnv(signal?: AbortSignal): Promise<StudioEnvReport>;
  listStudioProjects(signal?: AbortSignal): Promise<StudioProjectRecord[]>;
  listDaxeProjects(signal?: AbortSignal): Promise<DaxeProjectRef[]>;
  getStudioProject(projectId: string, signal?: AbortSignal): Promise<StudioProjectRecord | null>;
  deleteStudioProject?(projectId: string, rootPath?: string): Promise<void>;
  createFromTemplate(input: CreateStudioProjectInput): Promise<{ project: StudioProjectRecord; session: StudioRuntimeStatus | null }>;
  detectLocalDirectory(projectRoot: string): Promise<StudioImportDetection>;
  importLocalProject(input: ImportStudioProjectInput): Promise<{ project: StudioProjectRecord; detection: StudioImportDetection | null; session: StudioRuntimeStatus | null }>;
  startPreview(projectId: string, serviceId?: string): Promise<StudioRuntimeStatus>;
  stopPreview(sessionId: string, projectId?: string): Promise<void>;
  reloadPreview(sessionId: string, level?: string): Promise<void>;
  getRuntimeStatus(sessionId: string, projectId?: string, signal?: AbortSignal): Promise<StudioRuntimeStatus | null>;
  getDiagnostics(sessionId: string, projectId?: string, signal?: AbortSignal): Promise<StudioDiagnostic[]>;
  getLogs?(sessionId: string, limit?: number, signal?: AbortSignal): Promise<StudioLogEntry[]>;
  listFiles(projectId: string, signal?: AbortSignal): Promise<StudioFileNode[]>;
  readFile(projectId: string, relativePath: string, projectRoot?: string, signal?: AbortSignal): Promise<StudioFileContent>;
  writeFile?(projectId: string, relativePath: string, content: string): Promise<StudioFileContent>;
  subscribeSessionEvents(sessionId: string, handlers: StudioSessionEventHandlers, signal: AbortSignal): Promise<void>;
  // TAN-11270：AI 修改轮次 / Diff / 一键撤销 / 构建 / 产物预览
  beginAiTurn(
    projectId: string,
    sessionId?: string | null,
    input?: { route?: string; prompt?: string },
  ): Promise<StudioAiTurn>;
  finishAiTurn(projectId: string, sessionId?: string | null, turnId?: string): Promise<StudioAiTurn>;
  getAiTurnChanges(
    projectId: string,
    sessionId?: string | null,
    turnId?: string,
    signal?: AbortSignal,
  ): Promise<StudioTurnChanges>;
  getAiFileDiff(
    projectId: string,
    sessionId: string | null | undefined,
    path: string,
    turnId?: string,
    signal?: AbortSignal,
  ): Promise<StudioFileDiff>;
  rollbackAiTurn(
    projectId: string,
    sessionId?: string | null,
    turnId?: string,
  ): Promise<StudioRollbackResult>;
  getBuildState(sessionId: string, signal?: AbortSignal): Promise<StudioBuildState | null>;
  buildSession(sessionId: string): Promise<StudioBuildResult>;
  startArtifactPreview(sessionId: string): Promise<StudioArtifactPreview>;
  stopArtifactPreview(sessionId: string): Promise<void>;
  getArtifactPreview(sessionId: string, signal?: AbortSignal): Promise<StudioArtifactPreview | null>;
  revealArtifacts(sessionId: string): Promise<void>;
  /** TAN-11271：模板市场检索（按类型/来源/可见性/标签/关键词/热度分页）。 */
  listMarketTemplates?(query?: StudioTemplateMarketQuery, signal?: AbortSignal): Promise<StudioTemplateMarketResult>;
  getTemplateDetail?(id: string, signal?: AbortSignal): Promise<StudioTemplateDetail>;
  uploadTemplateZip?(input: StudioTemplateUploadInput): Promise<StudioTemplateMutationResult>;
  createTemplateFromProject?(input: StudioTemplateFromProjectInput): Promise<StudioTemplateMutationResult>;
  createTemplateFromGit?(input: StudioTemplateFromGitInput): Promise<StudioTemplateMutationResult>;
  updateTemplate?(id: string, patch: Record<string, unknown>): Promise<StudioTemplateDetail>;
  deleteTemplate?(id: string): Promise<{ ok: boolean; disabled?: boolean; deleted?: boolean }>;
  addTemplateVersion?(id: string, input: StudioTemplateVersionInput): Promise<StudioTemplateMutationResult>;
  listRegistries?(signal?: AbortSignal): Promise<{ items: StudioTemplateRegistryItem[]; total: number }>;
  createRegistry?(input: {
    name?: string;
    url: string;
    description?: string;
    visibility?: 'private' | 'team' | 'public';
    teamId?: string;
  }): Promise<StudioTemplateRegistryItem>;
  deleteRegistry?(id: string): Promise<{ ok: boolean; deletedTemplates?: number }>;
  syncRegistry?(id: string): Promise<{
    registry: StudioTemplateRegistryItem;
    synced: number;
    created: number;
    updated: number;
    failed: Array<{ id: string; error: string }>;
    total: number;
  }>;
  createDesignPreset?(input: StudioDesignPresetCreateInput): Promise<StudioDesignPreset>;
  deleteDesignPreset?(id: string): Promise<{ ok: boolean; id: string }>;
  listAnnotations?(
    projectId: string,
    filter?: { status?: StudioAnnotationStatus; route?: string; sessionId?: string },
    signal?: AbortSignal,
  ): Promise<StudioAnnotationRecord[]>;
  createAnnotation?(
    projectId: string,
    input: {
      sessionId?: string;
      route?: string;
      severity?: StudioAnnotationSeverity;
      comment: string;
      element: ElementSelectionPayload;
      screenshotAssetId?: string;
    },
  ): Promise<StudioAnnotationRecord>;
  updateAnnotation?(
    annotationId: string,
    patch: {
      status?: StudioAnnotationStatus;
      severity?: StudioAnnotationSeverity;
      comment?: string;
      resolutionNote?: string | null;
      resolvedBy?: string | null;
    },
  ): Promise<StudioAnnotationRecord>;
  deleteAnnotation?(annotationId: string): Promise<void>;
  captureElementScreenshot?(input: {
    sessionId: string;
    previewUrl?: string;
    hostRect?: { x: number; y: number; width: number; height: number } | null;
    selector?: string;
    viewport?: { width: number; height: number };
  }): Promise<{ assetId: string; url: string; dataUrl?: string } | null>;
  getDeployState?(projectId: string, signal?: AbortSignal): Promise<StudioDeployState>;
  saveDeployConfig?(projectId: string, config: StudioDeployConfig): Promise<StudioDeployState>;
  testDeployConnection?(
    projectId: string,
    config?: StudioDeployConfig,
  ): Promise<{ ok: boolean; message: string; output: string }>;
  runDeploy?(
    projectId: string,
    options?: { mode?: StudioDeployMode; skipBuild?: boolean },
  ): Promise<{ record: StudioDeployRecord; state: StudioDeployState }>;
  stopLocalDeploy?(projectId: string): Promise<StudioDeployState>;
  getRepoStatus?(projectId: string, signal?: AbortSignal): Promise<StudioRepoStatus>;
  saveRepoConfig?(projectId: string, patch: StudioRepoConfigPatch): Promise<StudioRepoStatus>;
  pushRepo?(
    projectId: string,
    input?: {
      commitMessage?: string;
      remoteName?: string;
      branch?: string;
      autoCommit?: boolean;
      setUpstream?: boolean;
    },
  ): Promise<StudioRepoPushResult>;
  getDataAccessConfig?(projectId: string, signal?: AbortSignal): Promise<StudioDataAccessState>;
  saveDataAccessConfig?(
    projectId: string,
    config: StudioDataAccessConfig,
  ): Promise<StudioDataAccessState>;
  listCustomRoutes?(projectId: string, signal?: AbortSignal): Promise<{ routes: StudioCustomRoute[] }>;
  createCustomRoute?(
    projectId: string,
    input: { path: string; title?: string },
  ): Promise<{ route: StudioCustomRoute; routes: StudioCustomRoute[] }>;
  deleteCustomRoute?(projectId: string, path: string): Promise<{ routes: StudioCustomRoute[] }>;
  getDatabaseState?(
    projectId: string,
    unlockToken?: string,
    signal?: AbortSignal,
  ): Promise<StudioDatabaseState>;
  setDatabaseAccessPassword?(
    projectId: string,
    input: { action: 'set' | 'remove'; currentPassword?: string; newPassword?: string },
  ): Promise<{ state: StudioDatabaseState; unlockToken?: string; expiresAt?: string }>;
  unlockDatabase?(projectId: string, password: string): Promise<StudioDatabaseUnlockResult>;
  lockDatabase?(projectId: string, unlockToken?: string): Promise<{ locked: true }>;
  prepareDatabaseConfirm?(
    projectId: string,
    input: {
      target: StudioDatabaseTarget;
      action: StudioDatabaseConfirmAction;
      table?: string;
      summary?: string;
    },
    unlockToken?: string,
  ): Promise<StudioDatabaseConfirmChallenge>;
  saveDatabaseConfig?(
    projectId: string,
    patch: {
      activeTarget?: StudioDatabaseTarget;
      lastConnectedTarget?: StudioDatabaseTarget | null;
      lastConnectedAt?: string | null;
      production?: StudioDatabaseProductionConfigPatch;
    },
    unlockToken?: string,
  ): Promise<StudioDatabaseState>;
  testDatabaseConnection?(
    projectId: string,
    input?: { production?: StudioDatabaseProductionConfigPatch },
    unlockToken?: string,
  ): Promise<StudioDatabaseTestResult>;
  initTestDatabase?(
    projectId: string,
    options?: { reset?: boolean; seed?: boolean },
    unlockToken?: string,
  ): Promise<StudioDatabaseInitResult>;
  listDatabaseTables?(
    projectId: string,
    target: StudioDatabaseTarget,
    unlockToken?: string,
    signal?: AbortSignal,
  ): Promise<{ target: StudioDatabaseTarget; readOnly: boolean; tables: StudioDatabaseTableInfo[] }>;
  listDatabaseRows?(
    projectId: string,
    table: string,
    params: {
      target: StudioDatabaseTarget;
      page?: number;
      pageSize?: number;
      search?: string;
      orderBy?: string;
      orderDir?: 'asc' | 'desc';
    },
    auth?: { unlockToken?: string; confirm?: { confirmId: string; confirmCode: string } },
    signal?: AbortSignal,
  ): Promise<StudioDatabaseRowsPage>;
  insertDatabaseRow?(
    projectId: string,
    table: string,
    input: { target: StudioDatabaseTarget; values: Record<string, unknown> },
    auth?: { unlockToken?: string; confirm?: { confirmId: string; confirmCode: string } },
  ): Promise<{ ok: true; row: Record<string, unknown> }>;
  updateDatabaseRow?(
    projectId: string,
    table: string,
    input: {
      target: StudioDatabaseTarget;
      match: Record<string, unknown>;
      values: Record<string, unknown>;
    },
    auth?: { unlockToken?: string; confirm?: { confirmId: string; confirmCode: string } },
  ): Promise<{ ok: true; changes: number }>;
  deleteDatabaseRow?(
    projectId: string,
    table: string,
    input: { target: StudioDatabaseTarget; match: Record<string, unknown> },
    auth?: { unlockToken?: string; confirm?: { confirmId: string; confirmCode: string } },
  ): Promise<{ ok: true; changes: number }>;
  executeDatabaseQuery?(
    projectId: string,
    input: { target: StudioDatabaseTarget; sql: string; confirmWrite?: boolean },
    auth?: { unlockToken?: string; confirm?: { confirmId: string; confirmCode: string } },
  ): Promise<StudioDatabaseQueryResult>;
  listDatabaseBackups?(
    projectId: string,
    target?: StudioDatabaseTarget,
    unlockToken?: string,
    signal?: AbortSignal,
  ): Promise<{ backups: StudioDatabaseBackupItem[] }>;
  createDatabaseBackup?(
    projectId: string,
    input: { target: StudioDatabaseTarget; note?: string },
    unlockToken?: string,
  ): Promise<{ ok: true; backup: StudioDatabaseBackupItem }>;
  deleteDatabaseBackup?(
    projectId: string,
    backupId: string,
    unlockToken?: string,
  ): Promise<{ ok: true; id: string }>;
  downloadDatabaseBackup?(
    projectId: string,
    backupId: string,
    fileName: string,
    unlockToken?: string,
  ): Promise<void>;
}

function normalizeS2Detection(raw: unknown, fallbackDirPath: string): StudioImportDetection | null {
  const wrapper = asRecord(raw);
  if (!wrapper) return null;
  const det = asRecord(wrapper['detected'] ?? wrapper['detection']);
  if (!det) return null;
  const config = asRecord(wrapper['config']);
  const configProject = asRecord(config?.['project']);
  const cmds = asRecord(det['commands']);
  const dirPath = String(wrapper['dirPath'] ?? fallbackDirPath).trim();
  const dirLeaf = dirPath.split(/[\\/]/).filter(Boolean).at(-1) || 'imported-web-project';
  const reason = typeof det['reason'] === 'string' && det['reason'].trim() ? det['reason'].trim() : '';
  const notes: string[] = [];
  if (reason) notes.push(reason);
  if (wrapper['existingConfigPreserved'] === true) {
    notes.push('检测到已有 .daxe/project.yaml，导入时将保留现有项目配置');
  } else {
    notes.push('将在不改动原有业务代码的前提下自动生成 .daxe/project.yaml');
  }

  return {
    projectRoot: dirPath,
    suggestedName: String(configProject?.['name'] ?? dirLeaf),
    framework: String(det['framework'] ?? det['adapter'] ?? 'Web 项目'),
    adapter: String(det['adapter'] ?? 'vite-web'),
    packageManager: (det['packageManager'] as PackageManager) ?? 'pnpm',
    devCommand: String(cmds?.['dev'] ?? det['devCommand'] ?? '内置静态托管 (generic-web)'),
    ...(typeof (cmds?.['build'] ?? det['buildCommand']) === 'string'
      ? { buildCommand: String(cmds?.['build'] ?? det['buildCommand']) }
      : {}),
    previewKind: (det['previewKind'] as PreviewKind) ?? 'web',
    hasDaxeConfig: Boolean(wrapper['existingConfigPreserved']),
    confidence: typeof det['confidence'] === 'number' ? det['confidence'] : 0.9,
    notes,
  };
}

/**
 * 解析并分发 S3 / 通用 SSE 单帧事件（导出便于单元测试直接覆盖 S3 全事件名）。
 */
export function dispatchStudioSseEvent(
  eventName: string,
  parsed: unknown,
  handlers: StudioSessionEventHandlers,
): void {
  const obj = asRecord(parsed);
  if (!obj) return;
  const kind = eventName && eventName !== 'message' ? eventName : String(obj['type'] ?? 'message');

  // 1. S3 首次连接快照：studio.snapshot -> { sessionId, status, diagnostics, logs }
  if (kind === 'studio.snapshot') {
    const status = normalizeRuntimeStatus(obj['status'] ?? obj);
    const diagnostics = extractArray(obj, ['diagnostics'])
      .map(normalizeDiagnostic)
      .filter((d): d is StudioDiagnostic => d !== null);
    const logs = extractArray(obj, ['logs'])
      .map((entry) => normalizeLogEntry(entry, 'runtime'))
      .filter((l): l is StudioLogEntry => l !== null);
    if (handlers.onSnapshot) {
      handlers.onSnapshot({ status, diagnostics, logs });
    } else {
      if (status) handlers.onStatus?.(status);
      for (const entry of logs) handlers.onLog?.(entry);
      for (const diag of diagnostics) handlers.onDiagnostic?.(diag);
    }
    return;
  }

  // 2. S3 运行状态更新：studio.status -> { sessionId, studioProjectId, status }
  if (kind === 'studio.status' || kind === 'status' || kind === 'phase' || kind === 'runtime:status') {
    const status = normalizeRuntimeStatus(obj['status'] ?? obj);
    if (status) handlers.onStatus?.(status);
    return;
  }

  // 3. S3 实时日志流：studio.log -> { sessionId, entry }
  if (kind === 'studio.log' || kind === 'log' || kind === 'runtime:log' || kind === 'build:log') {
    const entry = normalizeLogEntry(obj['entry'] ?? obj, kind === 'build:log' ? 'build' : 'runtime');
    if (entry) handlers.onLog?.(entry);
    return;
  }

  // 4. S3 实时诊断报错：studio.diagnostic -> { sessionId, diagnostic, errorCount, warningCount }
  if (kind === 'studio.diagnostic' || kind === 'diagnostic' || kind === 'error' || kind === 'runtime:diagnostic') {
    const diag = normalizeDiagnostic(obj['diagnostic'] ?? obj);
    if (diag) handlers.onDiagnostic?.(diag);
    return;
  }

  // 5. S3 诊断清空：studio.diagnostics.cleared -> { sessionId, sources }
  if (kind === 'studio.diagnostics.cleared' || kind === 'diagnostics:clear') {
    const sources = Array.isArray(obj['sources'])
      ? (obj['sources'] as StudioDiagnosticSource[])
      : null;
    handlers.onClearDiagnostics?.(sources);
    return;
  }

  // 6. S3 服务端 Bridge 转发事件：studio.bridge -> { sessionId, type, payload }
  if (kind === 'studio.bridge') {
    const bridgeType = typeof obj['type'] === 'string' ? obj['type'] : '';
    const payload = asRecord(obj['payload']);
    if (bridgeType && payload) {
      handlers.onBridgeEvent?.({ type: bridgeType, payload });
    }
    return;
  }

  // 7. TAN-11270：构建日志流 / 构建状态 / AI 修改轮次事件
  if (kind === 'studio.build.log' || kind === 'build:log') {
    const entry = normalizeLogEntry(obj['entry'] ?? obj, 'build');
    if (entry) {
      if (handlers.onBuildLog) handlers.onBuildLog(entry);
      else handlers.onLog?.(entry);
    }
    return;
  }
  if (kind === 'studio.build.status') {
    const build = normalizeBuildState(obj['build'] ?? obj);
    if (build) handlers.onBuildStatus?.(build);
    return;
  }
  if (kind === 'studio.turn') {
    const turn = normalizeAiTurn(obj['turn'] ?? obj);
    if (turn) handlers.onTurn?.({ phase: String(obj['phase'] ?? ''), turn });
  }
}

export function createStudioApi(injectedClient?: ApiClient): StudioApi {
  const client =
    injectedClient ??
    createSessionApiClient(readCurrentTeam(globalThis.localStorage ?? null), {
      onError: () => {},
    });

  /** 将已落盘的 Studio 目录注册到 S3 运行时数据库（`POST /api/studio/projects`, `upsert: true`）。 */
  async function registerProjectInRuntime(input: {
    workspacePath: string;
    name: string;
    slug?: string;
    daxeProjectId?: string | null;
    projectType?: StudioProjectType;
    adapterId?: string;
  }): Promise<StudioProjectRecord | null> {
    const cleanSlug = input.slug?.trim() ? slugifyProjectName(input.slug) : undefined;
    const body: Record<string, unknown> = {
      workspacePath: input.workspacePath,
      name: input.name.trim(),
      ...(cleanSlug ? { slug: cleanSlug } : {}),
      projectId: input.daxeProjectId ?? null,
      ...(input.projectType ? { projectType: input.projectType } : {}),
      ...(input.adapterId ? { adapterId: input.adapterId } : {}),
      upsert: true,
    };
    try {
      const registered = await client.post<unknown>('/api/studio/projects', body);
      return normalizeStudioProject(registered);
    } catch (error) {
      // 若 S3 路由尚未挂载（404）允许调用方回退本地对象；其他服务端错误原样抛出
      if (error instanceof ApiError && (error.status === 404 || error.status === 405)) {
        return null;
      }
      throw error;
    }
  }

  return {
    async listTemplates(projectType, signal) {
      try {
        const res = await client.get<unknown>('/api/studio/templates', {
          ...(projectType ? { query: { projectType } } : {}),
          ...(signal ? { signal } : {}),
        });
        const items = extractArray(res, ['items', 'templates'])
          .map(normalizeTemplateItem)
          .filter((item): item is StudioTemplateItem => item !== null);
        if (items.length > 0) return { items, fromFallback: false };
      } catch (error) {
        if (error instanceof ApiError && error.code === 'ABORTED') throw error;
      }
      const fallback = projectType
        ? FALLBACK_OFFICIAL_TEMPLATES.filter((t) => t.projectType === projectType)
        : [...FALLBACK_OFFICIAL_TEMPLATES];
      return { items: fallback, fromFallback: true };
    },

    async listDesignPresets(signal) {
      try {
        const res = await client.get<unknown>('/api/studio/design-presets', {
          ...(signal ? { signal } : {}),
        });
        const items = extractArray(res, ['items', 'presets', 'designPresets'])
          .map(normalizeDesignPreset)
          .filter((item): item is StudioDesignPreset => item !== null);
        if (items.length > 0) return { items, fromFallback: false };
      } catch (error) {
        if (error instanceof ApiError && error.code === 'ABORTED') throw error;
      }
      return { items: [...FALLBACK_DESIGN_PRESETS], fromFallback: true };
    },

    async checkEnv(signal) {
      try {
        const res = await client.post<unknown>('/api/studio/env/check', {}, signal ? { signal } : undefined);
        return normalizeStudioEnvReport(res);
      } catch (error) {
        if (error instanceof ApiError && (error.status === 404 || error.status === 405)) {
          const res = await client.get<unknown>('/api/studio/env/check', signal ? { signal } : undefined);
          return normalizeStudioEnvReport(res);
        }
        throw error;
      }
    },

    async listStudioProjects(signal) {
      const local = readLocalRecentProjects();
      try {
        const res = await client.get<unknown>('/api/studio/projects', signal ? { signal } : undefined);
        const remote = extractArray(res, ['items', 'projects'])
          .map(normalizeStudioProject)
          .filter((p): p is StudioProjectRecord => p !== null);
        const merged = new Map<string, StudioProjectRecord>();
        for (const item of remote) merged.set(item.id, item);
        for (const item of local) {
          const dupByRoot = [...merged.values()].some((r) => r.rootPath && r.rootPath === item.rootPath);
          if (!merged.has(item.id) && !dupByRoot) merged.set(item.id, item);
        }
        return [...merged.values()];
      } catch {
        return local;
      }
    },

    async listDaxeProjects(signal) {
      try {
        const res = await client.get<unknown>('/api/projects', signal ? { signal } : undefined);
        const rows = extractArray(res, ['items', 'projects']);
        return rows
          .map((r) => asRecord(r))
          .filter((r): r is Record<string, unknown> => Boolean(r && typeof r['id'] === 'string'))
          .map((r) => ({
            id: String(r['id']),
            name: String(r['name'] ?? r['id']),
            description: typeof r['description'] === 'string' ? r['description'] : null,
          }));
      } catch {
        return [];
      }
    },

    async getStudioProject(projectId, signal) {
      try {
        const res = await client.get<unknown>(
          `/api/studio/projects/${encodeURIComponent(projectId)}`,
          signal ? { signal } : undefined,
        );
        const project = normalizeStudioProject(res);
        if (project) rememberStudioProjectLocally(project);
        return project;
      } catch {
        return readLocalRecentProjects().find((p) => p.id === projectId) ?? null;
      }
    },

    async deleteStudioProject(projectId, rootPath) {
      try {
        await client.delete(`/api/studio/projects/${encodeURIComponent(projectId)}`);
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 404)) {
          throw error;
        }
      } finally {
        forgetStudioProjectLocally(projectId, rootPath);
      }
    },

    async createFromTemplate(input) {
      const targetDir =
        input.targetPath?.trim() || resolveTargetProjectPath(input.baseDirectory, input.slug);
      const cleanSlug = slugifyProjectName(input.slug || input.name);

      // 严格匹配 S2 ScaffoldFromTemplateBodySchema.strict()，绝不携带多余字段
      const scaffoldBody: Record<string, unknown> = {
        projectName: input.name.trim(),
        projectSlug: cleanSlug,
        targetDir,
        autoResolveTargetDir: true,
        templateId: input.templateId,
        designPresetId: input.designPresetId ?? null,
        variables: input.variables ?? {},
        initGit: input.options.gitInit,
        installDeps: input.options.installDeps,
        ...(input.daxeProjectId ? { daxeProjectId: input.daxeProjectId } : {}),
        writeProjectMemory: input.options.writeProjectMemory,
      };

      const scaffoldRes = await client.post<unknown>('/api/studio/projects/from-template', scaffoldBody, {
        timeoutMs: input.options.installDeps ? 180_000 : 45_000,
      });

      const scaffoldObj = asRecord(scaffoldRes);
      const scaffoldConfig = asRecord(scaffoldObj?.['config']);
      const scaffoldTemplate = asRecord(scaffoldObj?.['template']);
      const daxeLink = asRecord(scaffoldObj?.['daxeProject']);
      const resolvedTargetDir = String(scaffoldObj?.['targetDir'] ?? targetDir);
      const resolvedAdapter = String(scaffoldTemplate?.['adapter'] ?? 'vite-web');
      const resolvedDaxeProjectId =
        typeof daxeLink?.['projectId'] === 'string'
          ? daxeLink['projectId']
          : (input.daxeProjectId ?? null);

      // 紧接着向 S3 运行时注册该项目，获得真实 studioProjectId 供预览启动与文件树接口使用
      const registered = await registerProjectInRuntime({
        workspacePath: resolvedTargetDir,
        name: input.name.trim(),
        slug: cleanSlug,
        daxeProjectId: resolvedDaxeProjectId,
        projectType: input.projectType,
        adapterId: resolvedAdapter,
      });

      const project: StudioProjectRecord = registered ??
        normalizeStudioProject({
          ...scaffoldObj,
          workspacePath: resolvedTargetDir,
          name: input.name.trim(),
          slug: cleanSlug,
          projectType: input.projectType,
          adapterId: resolvedAdapter,
          projectId: resolvedDaxeProjectId,
          templateId: input.templateId,
          designPresetId: input.designPresetId ?? null,
          config: scaffoldConfig ?? undefined,
        }) ?? {
          id: `studio-${Date.now()}`,
          name: input.name.trim(),
          slug: cleanSlug,
          projectType: input.projectType,
          rootPath: resolvedTargetDir,
          daxeProjectId: resolvedDaxeProjectId,
          templateId: input.templateId,
          designPresetId: input.designPresetId ?? null,
          adapter: resolvedAdapter,
          packageManager: 'pnpm',
          previewKind: 'web',
          services: [{ id: 'web', role: 'frontend', adapter: resolvedAdapter, cwd: '.', packageManager: 'pnpm' }],
          updatedAt: new Date().toISOString(),
        };

      rememberStudioProjectLocally(project);
      const session = normalizeRuntimeStatus(scaffoldRes) ?? project.activeSession ?? null;
      return { project, session };
    },

    async detectLocalDirectory(projectRoot) {
      const cleanRoot = projectRoot.trim();
      // 1. 严格匹配 S2 ImportLocalProjectBodySchema.strict()：{ dirPath, dryRun: true }
      try {
        const res = await client.post<unknown>('/api/studio/projects/import', {
          dirPath: cleanRoot,
          dryRun: true,
        });
        const detected = normalizeS2Detection(res, cleanRoot);
        if (detected) return detected;
      } catch (error) {
        if (!(error instanceof ApiError && (error.status === 404 || error.status === 405))) {
          throw error;
        }
      }

      // 2. 仅当 S2 接口未挂载（404/405）时，退回只读 `/api/chat/file-preview` 探测
      const sep = cleanRoot.includes('\\') && !cleanRoot.includes('/') ? '\\' : '/';
      const joinPath = (rel: string) => `${cleanRoot.replace(/[\\/]+$/, '')}${sep}${rel.replace(/\//g, sep)}`;
      let packageJson: Record<string, unknown> | null = null;
      const foundFiles: string[] = [];

      const probeCandidates = [
        'package.json',
        'pnpm-lock.yaml',
        'yarn.lock',
        'bun.lockb',
        'vite.config.ts',
        'vite.config.js',
        'index.html',
        '.daxe/project.yaml',
      ];
      await Promise.all(
        probeCandidates.map(async (rel) => {
          try {
            const preview = await client.post<{
              content?: string;
              error?: string;
              isDirectory?: boolean;
            }>('/api/chat/file-preview', { href: joinPath(rel) });
            if (preview && !preview.error && !preview.isDirectory) {
              foundFiles.push(rel);
              if (rel === 'package.json' && typeof preview.content === 'string') {
                packageJson = JSON.parse(preview.content) as Record<string, unknown>;
              }
            }
          } catch {
            /* file does not exist */
          }
        }),
      );

      return inferWebProjectStructure({
        projectRoot: cleanRoot,
        files: foundFiles,
        packageJson,
        hasDaxeConfig: foundFiles.includes('.daxe/project.yaml'),
      });
    },

    async importLocalProject(input) {
      const cleanRoot = input.projectRoot.trim();
      // 严格匹配 S2 ImportLocalProjectBodySchema.strict()
      const importBody: Record<string, unknown> = {
        dirPath: cleanRoot,
        ...(input.name?.trim() ? { name: input.name.trim() } : {}),
        dryRun: false,
        ...(input.daxeProjectId ? { daxeProjectId: input.daxeProjectId } : {}),
      };

      const importRes = await client.post<unknown>('/api/studio/projects/import', importBody);
      const detection = normalizeS2Detection(importRes, cleanRoot);
      const importObj = asRecord(importRes);
      const daxeLink = asRecord(importObj?.['daxeProject']);
      const resolvedDir = String(importObj?.['dirPath'] ?? cleanRoot);
      const resolvedName =
        input.name?.trim() ||
        detection?.suggestedName ||
        (resolvedDir.split(/[\\/]/).filter(Boolean).at(-1) ?? '导入工作区');
      const resolvedAdapter = detection?.adapter ?? 'vite-web';
      const resolvedDaxeProjectId =
        typeof daxeLink?.['projectId'] === 'string'
          ? daxeLink['projectId']
          : (input.daxeProjectId ?? null);

      // 导入落盘 .daxe/project.yaml 后立即向 S3 注册，获得真实 studioProjectId
      const registered = await registerProjectInRuntime({
        workspacePath: resolvedDir,
        name: resolvedName,
        daxeProjectId: resolvedDaxeProjectId,
        projectType: 'web',
        adapterId: resolvedAdapter,
      });

      const project: StudioProjectRecord = registered ??
        normalizeStudioProject({
          ...importObj,
          workspacePath: resolvedDir,
          name: resolvedName,
          projectType: 'web',
          adapterId: resolvedAdapter,
          projectId: resolvedDaxeProjectId,
        }) ?? {
          id: `studio-import-${Date.now()}`,
          name: resolvedName,
          projectType: 'web',
          rootPath: resolvedDir,
          daxeProjectId: resolvedDaxeProjectId,
          adapter: resolvedAdapter,
          packageManager: detection?.packageManager ?? 'pnpm',
          previewKind: 'web',
          services: [
            {
              id: 'web',
              role: 'frontend',
              adapter: resolvedAdapter,
              cwd: '.',
              packageManager: detection?.packageManager ?? 'pnpm',
            },
          ],
          updatedAt: new Date().toISOString(),
        };

      rememberStudioProjectLocally(project);
      const session = normalizeRuntimeStatus(importRes) ?? project.activeSession ?? null;
      return { project, detection, session };
    },

    async startPreview(projectId, serviceId = 'web') {
      const idEnc = encodeURIComponent(projectId);
      // 严格匹配 S3 真实路由：POST /api/studio/projects/:id/sessions/start（备选别名 POST /api/studio/sessions/start）
      const attempts: Array<() => Promise<unknown>> = [
        () =>
          client.post(
            `/api/studio/projects/${idEnc}/sessions/start`,
            { serviceId },
            { timeoutMs: 60_000 },
          ),
        () =>
          client.post(
            '/api/studio/sessions/start',
            { studioProjectId: projectId, serviceId },
            { timeoutMs: 60_000 },
          ),
      ];
      let lastError: unknown;
      for (const run of attempts) {
        try {
          const res = await run();
          const status = normalizeRuntimeStatus(res);
          if (status) return status;
        } catch (error) {
          lastError = error;
          if (!(error instanceof ApiError && (error.status === 404 || error.status === 405))) {
            throw error;
          }
        }
      }
      throw lastError instanceof Error ? lastError : new Error('启动预览会话失败');
    },

    async stopPreview(sessionId) {
      await client.post(`/api/studio/sessions/${encodeURIComponent(sessionId)}/stop`, {});
    },

    async reloadPreview(sessionId, level = 'L2_RELOAD') {
      try {
        await client.post(`/api/studio/sessions/${encodeURIComponent(sessionId)}/reload`, { level });
      } catch (error) {
        if (error instanceof ApiError && (error.status === 404 || error.status === 405)) {
          await client.post(`/api/studio/sessions/${encodeURIComponent(sessionId)}/restart`, {});
          return;
        }
        throw error;
      }
    },

    async getRuntimeStatus(sessionId, _projectId, signal) {
      try {
        const res = await client.get<unknown>(
          `/api/studio/sessions/${encodeURIComponent(sessionId)}`,
          signal ? { signal } : undefined,
        );
        return normalizeRuntimeStatus(res);
      } catch {
        return null;
      }
    },

    async getDiagnostics(sessionId, _projectId, signal) {
      try {
        const res = await client.get<unknown>(
          `/api/studio/sessions/${encodeURIComponent(sessionId)}/diagnostics`,
          signal ? { signal } : undefined,
        );
        return extractArray(res, ['items', 'diagnostics', 'errors'])
          .map(normalizeDiagnostic)
          .filter((d): d is StudioDiagnostic => d !== null);
      } catch {
        return [];
      }
    },

    async getLogs(sessionId, limit = 200, signal) {
      try {
        const res = await client.get<unknown>(
          `/api/studio/sessions/${encodeURIComponent(sessionId)}/logs`,
          { query: { limit }, ...(signal ? { signal } : {}) },
        );
        return extractArray(res, ['items', 'logs'])
          .map((item) => normalizeLogEntry(item, 'runtime'))
          .filter((entry): entry is StudioLogEntry => entry !== null);
      } catch {
        return [];
      }
    },

    async listFiles(projectId, signal) {
      try {
        const res = await client.get<unknown>(
          `/api/studio/projects/${encodeURIComponent(projectId)}/files`,
          signal ? { signal } : undefined,
        );
        return normalizeFileNodes(res);
      } catch {
        return [];
      }
    },

    async writeFile(projectId, relativePath, content) {
      const cleanRel = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
      const res = await client.put<unknown>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/files/content`,
        { path: cleanRel, content },
      );
      const obj = asRecord(res);
      return {
        path: typeof obj?.['path'] === 'string' ? obj['path'] : cleanRel,
        content: typeof obj?.['content'] === 'string' ? obj['content'] : content,
        truncated: Boolean(obj?.['truncated']),
        binary: Boolean(obj?.['binary']),
      };
    },

    async readFile(projectId, relativePath, projectRoot, signal) {
      const cleanRel = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
      try {
        // 严格匹配 S3 真实路由：GET /api/studio/projects/:id/files/content?path=...
        const res = await client.get<unknown>(
          `/api/studio/projects/${encodeURIComponent(projectId)}/files/content`,
          { query: { path: cleanRel }, ...(signal ? { signal } : {}) },
        );
        const obj = asRecord(res);
        if (obj && (typeof obj['content'] === 'string' || obj['binary'] === true)) {
          return {
            path: cleanRel,
            content: typeof obj['content'] === 'string' ? obj['content'] : '',
            truncated: Boolean(obj['truncated']),
            binary: Boolean(obj['binary']),
          };
        }
      } catch (error) {
        if (!(error instanceof ApiError && (error.status === 404 || error.status === 405))) {
          throw error;
        }
      }
      if (projectRoot) {
        const sep = projectRoot.includes('\\') && !projectRoot.includes('/') ? '\\' : '/';
        const full = `${projectRoot.replace(/[\\/]+$/, '')}${sep}${cleanRel.replace(/\//g, sep)}`;
        const fallbackClient = createApiClient({ onError: () => {} });
        const preview = await fallbackClient.post<{
          content?: string;
          truncated?: boolean;
          binary?: boolean;
          error?: string;
        }>('/api/chat/file-preview', { href: full }, signal ? { signal } : undefined);
        if (preview.error) throw new Error(preview.error);
        return {
          path: cleanRel,
          content: preview.content ?? '',
          truncated: Boolean(preview.truncated),
          binary: Boolean(preview.binary),
        };
      }
      throw new Error(`无法读取文件：${cleanRel}`);
    },

    // ---- TAN-11270：AI 修改轮次 / Diff / 一键撤销 / 构建 / 产物预览 ----
    async beginAiTurn(projectId, sessionId, input = {}) {
      const base = sessionId
        ? `/api/studio/sessions/${encodeURIComponent(sessionId)}`
        : `/api/studio/projects/${encodeURIComponent(projectId)}`;
      const body: Record<string, unknown> = {};
      if (input.route) body['route'] = input.route;
      if (input.prompt) body['prompt'] = input.prompt.slice(0, 4000);
      if (sessionId) body['sessionId'] = sessionId;
      const res = await client.post<unknown>(`${base}/turns/begin`, body, { timeoutMs: 120_000 });
      const turn = normalizeAiTurn(res);
      if (!turn) throw new Error('开始 AI 修改轮次失败：服务端响应格式异常');
      return turn;
    },

    async finishAiTurn(projectId, sessionId, turnId) {
      const base = sessionId
        ? `/api/studio/sessions/${encodeURIComponent(sessionId)}`
        : `/api/studio/projects/${encodeURIComponent(projectId)}`;
      const res = await client.post<unknown>(
        `${base}/turns/finish`,
        turnId ? { turnId } : {},
        { timeoutMs: 120_000 },
      );
      const turn = normalizeAiTurn(res);
      if (!turn) throw new Error('结束 AI 修改轮次失败：服务端响应格式异常');
      return turn;
    },

    async getAiTurnChanges(projectId, sessionId, turnId, signal) {
      const base = sessionId
        ? `/api/studio/sessions/${encodeURIComponent(sessionId)}`
        : `/api/studio/projects/${encodeURIComponent(projectId)}`;
      const res = await client.get<unknown>(`${base}/changes`, {
        ...(turnId ? { query: { turnId } } : {}),
        ...(signal ? { signal } : {}),
      });
      return normalizeTurnChanges(res);
    },

    async getAiFileDiff(projectId, sessionId, path, turnId, signal) {
      const base = sessionId
        ? `/api/studio/sessions/${encodeURIComponent(sessionId)}`
        : `/api/studio/projects/${encodeURIComponent(projectId)}`;
      const res = await client.get<unknown>(`${base}/diff`, {
        query: { path, ...(turnId ? { turnId } : {}) },
        ...(signal ? { signal } : {}),
      });
      const diff = normalizeFileDiff(res);
      if (!diff) throw new Error('读取 Diff 失败：服务端响应格式异常');
      return diff;
    },

    async rollbackAiTurn(projectId, sessionId, turnId) {
      const base = sessionId
        ? `/api/studio/sessions/${encodeURIComponent(sessionId)}`
        : `/api/studio/projects/${encodeURIComponent(projectId)}`;
      const res = await client.post<unknown>(
        `${base}/rollback`,
        turnId ? { turnId } : {},
        { timeoutMs: 120_000 },
      );
      const result = normalizeRollbackResult(res);
      if (!result) throw new Error('一键撤销失败：服务端响应格式异常');
      return result;
    },

    async getBuildState(sessionId, signal) {
      try {
        const res = await client.get<unknown>(`/api/studio/sessions/${encodeURIComponent(sessionId)}/build`, {
          ...(signal ? { signal } : {}),
        });
        return normalizeBuildState(res);
      } catch {
        return null;
      }
    },

    async buildSession(sessionId) {
      const res = await client.post<unknown>(
        `/api/studio/sessions/${encodeURIComponent(sessionId)}/build`,
        {},
        { timeoutMs: 600_000 },
      );
      const result = normalizeBuildResult(res);
      if (!result) throw new Error('构建失败：服务端返回格式异常');
      return result;
    },

    async startArtifactPreview(sessionId) {
      const res = await client.post<unknown>(
        `/api/studio/sessions/${encodeURIComponent(sessionId)}/build/preview`,
        {},
        { timeoutMs: 90_000 },
      );
      const preview = normalizeArtifactPreview(res);
      if (!preview) throw new Error('启动产物预览失败：服务端返回格式异常');
      return preview;
    },

    async stopArtifactPreview(sessionId) {
      await client.delete(`/api/studio/sessions/${encodeURIComponent(sessionId)}/build/preview`);
    },

    async getArtifactPreview(sessionId, signal) {
      try {
        const res = await client.get<unknown>(
          `/api/studio/sessions/${encodeURIComponent(sessionId)}/build/preview`,
          { ...(signal ? { signal } : {}) },
        );
        return normalizeArtifactPreview(res);
      } catch {
        return null;
      }
    },

    async revealArtifacts(sessionId) {
      await client.post(
        `/api/studio/sessions/${encodeURIComponent(sessionId)}/build/reveal`,
        {},
      );
    },

    async subscribeSessionEvents(sessionId, handlers, signal) {
      const token = defaultToken();
      const teamId = readCurrentTeam(globalThis.localStorage ?? null);
      const response = await fetchWithSession(
        `/api/studio/sessions/${encodeURIComponent(sessionId)}/events`,
        {
          method: 'GET',
          signal,
          headers: {
            accept: 'text/event-stream',
            ...(token ? { 'x-daex-token': token } : {}),
            ...(teamId ? { 'x-daex-team': teamId } : {}),
          },
        },
      );
      if (!response.ok || !response.body) return;

      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      try {
        while (!signal.aborted) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += chunk.value.replace(/\r\n/g, '\n');
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            let eventName = 'message';
            const dataLines: string[] = [];
            for (const line of frame.split('\n')) {
              if (line.startsWith('event:')) eventName = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
            }
            if (!dataLines.length) continue;
            let parsed: unknown;
            try {
              parsed = JSON.parse(dataLines.join('\n'));
            } catch {
              continue;
            }
            dispatchStudioSseEvent(eventName, parsed, handlers);
          }
        }
      } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
    },

    // ─────────── TAN-11271：模板市场、模板管理、市场源与自定义 DESIGN.md ───────────

    async listMarketTemplates(query = {}, signal) {
      const cleanQuery: Record<string, string | number | boolean | undefined> = {};
      if (query.projectType) cleanQuery['projectType'] = query.projectType;
      if (query.sourceType) cleanQuery['sourceType'] = query.sourceType;
      if (query.visibility) cleanQuery['visibility'] = query.visibility;
      if (query.tag) cleanQuery['tag'] = query.tag;
      if (query.q) cleanQuery['q'] = query.q;
      if (query.sort) cleanQuery['sort'] = query.sort;
      if (query.limit) cleanQuery['limit'] = query.limit;
      if (query.cursor) cleanQuery['cursor'] = query.cursor;
      if (query.mine) cleanQuery['mine'] = '1';
      if (query.status) cleanQuery['status'] = query.status;
      const res = await client.get<unknown>('/api/studio/templates', {
        query: cleanQuery,
        ...(signal ? { signal } : {}),
      });
      const obj = asRecord(res);
      const items = extractArray(res, ['items', 'templates'])
        .map(normalizeTemplateItem)
        .filter((item): item is StudioTemplateItem => item !== null);
      return {
        items,
        total: typeof obj?.['total'] === 'number' ? obj['total'] : items.length,
        ...(typeof obj?.['nextCursor'] === 'string' ? { nextCursor: obj['nextCursor'] } : {}),
      };
    },

    async getTemplateDetail(id, signal) {
      const res = await client.get<unknown>(
        `/api/studio/templates/${encodeURIComponent(id)}`,
        signal ? { signal } : undefined,
      );
      const detail = normalizeTemplateDetail(res);
      if (!detail) throw new Error(`无法解析模板详情：${id}`);
      return detail;
    },

    async uploadTemplateZip(input) {
      const res = await client.post<unknown>('/api/studio/templates/upload', input, {
        timeoutMs: 90_000,
      });
      return normalizeTemplateMutation(res);
    },

    async createTemplateFromProject(input) {
      const res = await client.post<unknown>('/api/studio/templates/from-project', input, {
        timeoutMs: 90_000,
      });
      return normalizeTemplateMutation(res);
    },

    async createTemplateFromGit(input) {
      const res = await client.post<unknown>('/api/studio/templates/from-git', input, {
        timeoutMs: 180_000,
      });
      return normalizeTemplateMutation(res);
    },

    async updateTemplate(id, patch) {
      const res = await client.patch<unknown>(
        `/api/studio/templates/${encodeURIComponent(id)}`,
        patch,
      );
      const detail = normalizeTemplateDetail(res);
      if (!detail) throw new Error(`无法解析更新后的模板：${id}`);
      return detail;
    },

    async deleteTemplate(id) {
      const res = await client.delete<unknown>(`/api/studio/templates/${encodeURIComponent(id)}`);
      const obj = asRecord(res) ?? {};
      return {
        ok: obj['ok'] !== false,
        ...(obj['disabled'] === true ? { disabled: true } : {}),
        ...(obj['deleted'] === true ? { deleted: true } : {}),
      };
    },

    async addTemplateVersion(id, input) {
      const res = await client.post<unknown>(
        `/api/studio/templates/${encodeURIComponent(id)}/versions`,
        input,
        { timeoutMs: 90_000 },
      );
      return normalizeTemplateMutation(res);
    },

    async listRegistries(signal) {
      const res = await client.get<unknown>('/api/studio/registries', signal ? { signal } : undefined);
      const items = extractArray(res, ['items', 'registries'])
        .map(normalizeRegistryItem)
        .filter((item): item is StudioTemplateRegistryItem => item !== null);
      const obj = asRecord(res);
      return {
        items,
        total: typeof obj?.['total'] === 'number' ? obj['total'] : items.length,
      };
    },

    async createRegistry(input) {
      const res = await client.post<unknown>('/api/studio/registries', input);
      const item = normalizeRegistryItem(res);
      if (!item) throw new Error('无法解析新建的市场源响应');
      return item;
    },

    async deleteRegistry(id) {
      const res = await client.delete<unknown>(`/api/studio/registries/${encodeURIComponent(id)}`);
      const obj = asRecord(res) ?? {};
      return {
        ok: obj['ok'] !== false,
        ...(typeof obj['deletedTemplates'] === 'number'
          ? { deletedTemplates: obj['deletedTemplates'] }
          : {}),
      };
    },

    async syncRegistry(id) {
      const res = await client.post<unknown>(
        `/api/studio/registries/${encodeURIComponent(id)}/sync`,
        {},
        { timeoutMs: 120_000 },
      );
      const obj = asRecord(res) ?? {};
      const registry = normalizeRegistryItem(obj['registry']) ?? normalizeRegistryItem(res);
      if (!registry) throw new Error('无法解析市场源同步结果');
      return {
        registry,
        synced: typeof obj['synced'] === 'number' ? obj['synced'] : 0,
        created: typeof obj['created'] === 'number' ? obj['created'] : 0,
        updated: typeof obj['updated'] === 'number' ? obj['updated'] : 0,
        failed: Array.isArray(obj['failed'])
          ? (obj['failed'] as unknown[]).map((item) => {
              const f = asRecord(item) ?? {};
              return { id: String(f['id'] ?? ''), error: String(f['error'] ?? '') };
            })
          : [],
        total: typeof obj['total'] === 'number' ? obj['total'] : 0,
      };
    },

    async createDesignPreset(input) {
      const res = await client.post<unknown>('/api/studio/design-presets', input);
      const preset = normalizeDesignPreset(res);
      if (!preset) throw new Error('无法解析新建的视觉风格响应');
      return preset;
    },

    async deleteDesignPreset(id) {
      const res = await client.delete<unknown>(
        `/api/studio/design-presets/${encodeURIComponent(id)}`,
      );
      const obj = asRecord(res) ?? {};
      return { ok: obj['ok'] !== false, id: String(obj['id'] ?? id) };
    },

    async listAnnotations(projectId, filter = {}, signal) {
      try {
        const res = await client.get<{ items?: StudioAnnotationRecord[] }>(
          `/api/studio/projects/${encodeURIComponent(projectId)}/annotations`,
          {
            query: {
              ...(filter.status ? { status: filter.status } : {}),
              ...(filter.route ? { route: filter.route } : {}),
              ...(filter.sessionId ? { sessionId: filter.sessionId } : {}),
            },
            ...(signal ? { signal } : {}),
          },
        );
        return Array.isArray(res.items) ? res.items : [];
      } catch {
        return [];
      }
    },

    async createAnnotation(projectId, input) {
      return client.post<StudioAnnotationRecord>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/annotations`,
        input,
      );
    },

    async updateAnnotation(annotationId, patch) {
      return client.patch<StudioAnnotationRecord>(
        `/api/studio/annotations/${encodeURIComponent(annotationId)}`,
        patch,
      );
    },

    async deleteAnnotation(annotationId) {
      await client.delete(`/api/studio/annotations/${encodeURIComponent(annotationId)}`);
    },

    async captureElementScreenshot({ sessionId, previewUrl, hostRect, selector, viewport }) {
      const desktop = (
        globalThis as unknown as {
          daexDesktop?: {
            studioCaptureRect?: (rect: {
              x: number;
              y: number;
              width: number;
              height: number;
            }) => Promise<{ base64: string; mimeType: string; width: number; height: number }>;
          };
        }
      ).daexDesktop;

      // 1) Electron 桌面端优先走 S5 原生窗口精准裁剪截图并上传临时资产
      if (desktop?.studioCaptureRect && hostRect && hostRect.width >= 2 && hostRect.height >= 2) {
        try {
          const captured = await desktop.studioCaptureRect({
            x: Math.max(0, Math.floor(hostRect.x)),
            y: Math.max(0, Math.floor(hostRect.y)),
            width: Math.max(1, Math.ceil(hostRect.width)),
            height: Math.max(1, Math.ceil(hostRect.height)),
          });
          const uploaded = await client.post<StudioScreenshotUploadResult>(
            `/api/studio/sessions/${encodeURIComponent(sessionId)}/screenshots/native`,
            {
              base64: captured.base64,
              rect: {
                x: Math.max(0, Math.floor(hostRect.x)),
                y: Math.max(0, Math.floor(hostRect.y)),
                width: Math.max(1, Math.ceil(hostRect.width)),
                height: Math.max(1, Math.ceil(hostRect.height)),
              },
            },
            { timeoutMs: 15_000 },
          );
          return {
            assetId: uploaded.assetId,
            url: uploaded.url,
            dataUrl: `data:image/png;base64,${captured.base64}`,
          };
        } catch {
          // 降级到 Playwright 截图
        }
      }

      // 2) 浏览器环境或原生失败时降级到 S5 Playwright 精准选择器截图
      if (previewUrl) {
        try {
          const captured = await client.post<StudioScreenshotUploadResult>(
            `/api/studio/sessions/${encodeURIComponent(sessionId)}/screenshots/capture`,
            {
              url: previewUrl,
              mode: 'playwright',
              ...(selector ? { selector } : {}),
              ...(viewport ? { viewport } : {}),
            },
            { timeoutMs: 20_000 },
          );
          return {
            assetId: captured.assetId,
            url: captured.url,
            dataUrl: captured.url,
          };
        } catch {
          return null;
        }
      }

      return null;
    },

    async getDeployState(projectId, signal) {
      return client.get<StudioDeployState>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/deploy`,
        signal ? { signal } : undefined,
      );
    },

    async saveDeployConfig(projectId, config) {
      return client.put<StudioDeployState>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/deploy`,
        config,
      );
    },

    async testDeployConnection(projectId, config) {
      return client.post<{ ok: boolean; message: string; output: string }>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/deploy/test`,
        config ?? {},
        { timeoutMs: 20_000 },
      );
    },

    async runDeploy(projectId, options) {
      return client.post<{ record: StudioDeployRecord; state: StudioDeployState }>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/deploy/run`,
        options ?? {},
        { timeoutMs: 240_000 },
      );
    },

    async stopLocalDeploy(projectId) {
      return client.post<StudioDeployState>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/deploy/stop`,
        {},
      );
    },

    async getRepoStatus(projectId, signal) {
      return client.get<StudioRepoStatus>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/repo`,
        signal ? { signal } : undefined,
      );
    },

    async saveRepoConfig(projectId, patch) {
      return client.put<StudioRepoStatus>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/repo`,
        patch,
      );
    },

    async pushRepo(projectId, input) {
      return client.post<StudioRepoPushResult>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/repo/push`,
        input ?? {},
        { timeoutMs: 120_000 },
      );
    },

    async getDataAccessConfig(projectId, signal) {
      return client.get<StudioDataAccessState>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/data-access`,
        signal ? { signal } : undefined,
      );
    },

    async saveDataAccessConfig(projectId, config) {
      return client.put<StudioDataAccessState>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/data-access`,
        config,
      );
    },

    async listCustomRoutes(projectId, signal) {
      return client.get<{ routes: StudioCustomRoute[] }>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/routes`,
        signal ? { signal } : undefined,
      );
    },

    async createCustomRoute(projectId, input) {
      return client.post<{ route: StudioCustomRoute; routes: StudioCustomRoute[] }>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/routes`,
        input,
      );
    },

    async deleteCustomRoute(projectId, path) {
      return client.delete<{ routes: StudioCustomRoute[] }>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/routes?path=${encodeURIComponent(path)}`,
      );
    },

    async getDatabaseState(projectId, unlockToken, signal) {
      const headers = unlockToken ? { 'x-studio-db-token': unlockToken } : undefined;
      return client.get<StudioDatabaseState>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/database`,
        { ...(headers ? { headers } : {}), ...(signal ? { signal } : {}) },
      );
    },

    async setDatabaseAccessPassword(projectId, input) {
      return client.put<{ state: StudioDatabaseState; unlockToken?: string; expiresAt?: string }>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/database/access-password`,
        input,
      );
    },

    async unlockDatabase(projectId, password) {
      return client.post<StudioDatabaseUnlockResult>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/database/unlock`,
        { password },
      );
    },

    async lockDatabase(projectId, unlockToken) {
      const headers = unlockToken ? { 'x-studio-db-token': unlockToken } : undefined;
      return client.post<{ locked: true }>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/database/lock`,
        {},
        headers ? { headers } : undefined,
      );
    },

    async prepareDatabaseConfirm(projectId, input, unlockToken) {
      const headers = unlockToken ? { 'x-studio-db-token': unlockToken } : undefined;
      return client.post<StudioDatabaseConfirmChallenge>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/database/confirm/prepare`,
        input,
        headers ? { headers } : undefined,
      );
    },

    async saveDatabaseConfig(projectId, patch, unlockToken) {
      const headers = unlockToken ? { 'x-studio-db-token': unlockToken } : undefined;
      return client.put<StudioDatabaseState>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/database/config`,
        patch,
        headers ? { headers } : undefined,
      );
    },

    async testDatabaseConnection(projectId, input, unlockToken) {
      const headers = unlockToken ? { 'x-studio-db-token': unlockToken } : undefined;
      return client.post<StudioDatabaseTestResult>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/database/test-connection`,
        input ?? {},
        { ...(headers ? { headers } : {}), timeoutMs: 25_000 },
      );
    },

    async initTestDatabase(projectId, options, unlockToken) {
      const headers = unlockToken ? { 'x-studio-db-token': unlockToken } : undefined;
      return client.post<StudioDatabaseInitResult>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/database/test/init`,
        options ?? {},
        { ...(headers ? { headers } : {}), timeoutMs: 30_000 },
      );
    },

    async listDatabaseTables(projectId, target, unlockToken, signal) {
      const headers = unlockToken ? { 'x-studio-db-token': unlockToken } : undefined;
      return client.get<{
        target: StudioDatabaseTarget;
        readOnly: boolean;
        tables: StudioDatabaseTableInfo[];
      }>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/database/tables`,
        { query: { target }, ...(headers ? { headers } : {}), ...(signal ? { signal } : {}), timeoutMs: 25_000 },
      );
    },

    async listDatabaseRows(projectId, table, params, auth, signal) {
      const headers: Record<string, string> = {};
      if (auth?.unlockToken) headers['x-studio-db-token'] = auth.unlockToken;
      if (auth?.confirm?.confirmId) headers['x-studio-db-confirm-id'] = auth.confirm.confirmId;
      if (auth?.confirm?.confirmCode) headers['x-studio-db-confirm-code'] = auth.confirm.confirmCode;
      return client.get<StudioDatabaseRowsPage>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/database/tables/${encodeURIComponent(table)}/rows`,
        {
          query: {
            target: params.target,
            ...(params.page ? { page: params.page } : {}),
            ...(params.pageSize ? { pageSize: params.pageSize } : {}),
            ...(params.search ? { search: params.search } : {}),
            ...(params.orderBy ? { orderBy: params.orderBy } : {}),
            ...(params.orderDir ? { orderDir: params.orderDir } : {}),
          },
          ...(Object.keys(headers).length ? { headers } : {}),
          ...(signal ? { signal } : {}),
          timeoutMs: 25_000,
        },
      );
    },

    async insertDatabaseRow(projectId, table, input, auth) {
      const headers: Record<string, string> = {};
      if (auth?.unlockToken) headers['x-studio-db-token'] = auth.unlockToken;
      if (auth?.confirm?.confirmId) headers['x-studio-db-confirm-id'] = auth.confirm.confirmId;
      if (auth?.confirm?.confirmCode) headers['x-studio-db-confirm-code'] = auth.confirm.confirmCode;
      return client.post<{ ok: true; row: Record<string, unknown> }>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/database/tables/${encodeURIComponent(table)}/rows`,
        input,
        { ...(Object.keys(headers).length ? { headers } : {}), timeoutMs: 25_000 },
      );
    },

    async updateDatabaseRow(projectId, table, input, auth) {
      const headers: Record<string, string> = {};
      if (auth?.unlockToken) headers['x-studio-db-token'] = auth.unlockToken;
      if (auth?.confirm?.confirmId) headers['x-studio-db-confirm-id'] = auth.confirm.confirmId;
      if (auth?.confirm?.confirmCode) headers['x-studio-db-confirm-code'] = auth.confirm.confirmCode;
      return client.patch<{ ok: true; changes: number }>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/database/tables/${encodeURIComponent(table)}/rows`,
        input,
        { ...(Object.keys(headers).length ? { headers } : {}), timeoutMs: 25_000 },
      );
    },

    async deleteDatabaseRow(projectId, table, input, auth) {
      const headers: Record<string, string> = {};
      if (auth?.unlockToken) headers['x-studio-db-token'] = auth.unlockToken;
      if (auth?.confirm?.confirmId) headers['x-studio-db-confirm-id'] = auth.confirm.confirmId;
      if (auth?.confirm?.confirmCode) headers['x-studio-db-confirm-code'] = auth.confirm.confirmCode;
      return client.request<{ ok: true; changes: number }>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/database/tables/${encodeURIComponent(table)}/rows`,
        {
          method: 'DELETE',
          body: input,
          ...(Object.keys(headers).length ? { headers } : {}),
          timeoutMs: 25_000,
        },
      );
    },

    async executeDatabaseQuery(projectId, input, auth) {
      const headers: Record<string, string> = {};
      if (auth?.unlockToken) headers['x-studio-db-token'] = auth.unlockToken;
      if (auth?.confirm?.confirmId) headers['x-studio-db-confirm-id'] = auth.confirm.confirmId;
      if (auth?.confirm?.confirmCode) headers['x-studio-db-confirm-code'] = auth.confirm.confirmCode;
      return client.post<StudioDatabaseQueryResult>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/database/query`,
        input,
        { ...(Object.keys(headers).length ? { headers } : {}), timeoutMs: 30_000 },
      );
    },

    async listDatabaseBackups(projectId, target, unlockToken, signal) {
      const headers = unlockToken ? { 'x-studio-db-token': unlockToken } : undefined;
      return client.get<{ backups: StudioDatabaseBackupItem[] }>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/database/backups`,
        {
          ...(target ? { query: { target } } : {}),
          ...(headers ? { headers } : {}),
          ...(signal ? { signal } : {}),
        },
      );
    },

    async createDatabaseBackup(projectId, input, unlockToken) {
      const headers = unlockToken ? { 'x-studio-db-token': unlockToken } : undefined;
      return client.post<{ ok: true; backup: StudioDatabaseBackupItem }>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/database/backups`,
        input,
        { ...(headers ? { headers } : {}), timeoutMs: 130_000 },
      );
    },

    async deleteDatabaseBackup(projectId, backupId, unlockToken) {
      const headers = unlockToken ? { 'x-studio-db-token': unlockToken } : undefined;
      return client.request<{ ok: true; id: string }>(
        `/api/studio/projects/${encodeURIComponent(projectId)}/database/backups/${encodeURIComponent(backupId)}`,
        {
          method: 'DELETE',
          ...(headers ? { headers } : {}),
        },
      );
    },

    async downloadDatabaseBackup(projectId, backupId, fileName, unlockToken) {
      const url = `/api/studio/projects/${encodeURIComponent(projectId)}/database/backups/${encodeURIComponent(backupId)}/download`;
      const headers: Record<string, string> = {};
      const token = defaultToken();
      if (token) headers['x-daex-token'] = token;
      const team = readCurrentTeam(globalThis.localStorage ?? null);
      if (team) headers['x-daex-team'] = team;
      if (unlockToken) headers['x-studio-db-token'] = unlockToken;
      const res = await fetchWithSession(url, { method: 'GET', headers });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(text || `下载备份失败（HTTP ${res.status}）`);
      }
      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = fileName;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    },
  };
}
