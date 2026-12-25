import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { DbHandle } from '../../db/client.ts';
import {
  STUDIO_PROJECT_CONFIG_PATH,
  safeParseStudioProjectYaml,
  type ElementSelectionPayload,
  type PreviewKind,
  type RuntimePhase,
  type StudioAnnotation,
  type StudioAnnotationSeverity,
  type StudioAnnotationStatus,
  type StudioProjectConfig,
  type StudioProjectType,
} from '@daex/studio-core';

/** `.daxe/project.yaml` 落库摘要（只保存非敏感结构元信息，绝不含明文密钥）。 */
export interface StudioConfigSummary {
  hasConfigFile: boolean;
  schemaVersion?: number;
  templateId?: string;
  templateVersion?: string;
  designPresetId?: string;
  defaultServiceId?: string;
  defaultRoute?: string;
  idleTimeoutSec?: number;
  injectBridge?: boolean;
  platforms?: Array<{ id: string; target: string; enabled: boolean }>;
  services?: Array<{
    id: string;
    name?: string;
    role: string;
    adapter: string;
    cwd: string;
    packageManager: string;
    port?: number;
    autoStart: boolean;
  }>;
  parseError?: string;
}

export interface StudioProjectRecord {
  id: string;
  projectId: string | null;
  teamId: string | null;
  name: string;
  slug: string | null;
  workspacePath: string;
  projectType: StudioProjectType;
  previewKind: PreviewKind;
  adapterId: string;
  configSummary: StudioConfigSummary;
  configHash: string | null;
  lastOpenedAt: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export interface StudioSessionRecord {
  id: string;
  sessionId: string;
  studioProjectId: string;
  projectId: string | null;
  teamId: string | null;
  serviceId: string;
  adapterId: string;
  worktreeId: string | null;
  targetDeviceId: string;
  phase: RuntimePhase;
  upstreamPort: number | null;
  proxyPort: number | null;
  previewUrl: string | null;
  sessionNonce: string;
  pid: number | null;
  lastError: string | null;
  startedAt: string | null;
  stoppedAt: string | null;
  lastActiveAt: string;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export interface CreateStudioProjectInput {
  id?: string;
  projectId?: string | null;
  teamId?: string | null;
  name?: string;
  slug?: string | null;
  workspacePath: string;
  projectType?: StudioProjectType;
  previewKind?: PreviewKind;
  adapterId?: string;
  configSummary?: StudioConfigSummary;
  configHash?: string | null;
}

export interface UpdateStudioProjectPatch {
  projectId?: string | null;
  teamId?: string | null;
  name?: string;
  slug?: string | null;
  projectType?: StudioProjectType;
  previewKind?: PreviewKind;
  adapterId?: string;
  configSummary?: StudioConfigSummary;
  configHash?: string | null;
  lastOpenedAt?: string | null;
}

export interface CreateStudioSessionInput {
  id?: string;
  studioProjectId: string;
  projectId?: string | null;
  teamId?: string | null;
  serviceId?: string;
  adapterId?: string;
  worktreeId?: string | null;
  targetDeviceId?: string;
  phase?: RuntimePhase;
  upstreamPort?: number | null;
  proxyPort?: number | null;
  previewUrl?: string | null;
  sessionNonce?: string;
  pid?: number | null;
  lastError?: string | null;
  startedAt?: string | null;
  lastActiveAt?: string;
}

export interface UpdateStudioSessionPatch {
  phase?: RuntimePhase;
  adapterId?: string;
  upstreamPort?: number | null;
  proxyPort?: number | null;
  previewUrl?: string | null;
  sessionNonce?: string;
  pid?: number | null;
  lastError?: string | null;
  startedAt?: string | null;
  stoppedAt?: string | null;
  lastActiveAt?: string;
}

export interface CreateStudioAnnotationInput {
  id?: string;
  studioProjectId: string;
  projectId?: string | null;
  teamId?: string | null;
  sessionId?: string | null;
  route?: string;
  status?: StudioAnnotationStatus;
  severity?: StudioAnnotationSeverity;
  comment: string;
  resolutionNote?: string | null;
  element: ElementSelectionPayload;
  screenshotAssetId?: string | null;
  authorType?: 'user' | 'agent';
  authorId?: string | null;
}

export interface UpdateStudioAnnotationPatch {
  status?: StudioAnnotationStatus;
  severity?: StudioAnnotationSeverity;
  comment?: string;
  resolutionNote?: string | null;
  screenshotAssetId?: string | null;
  resolvedBy?: string | null;
}

interface RawStudioAnnotationRow {
  id: string;
  studio_project_id: string;
  project_id: string | null;
  team_id: string | null;
  session_id: string | null;
  route: string;
  status: string;
  severity: string;
  comment: string;
  resolution_note: string | null;
  element_json: string;
  screenshot_asset_id: string | null;
  author_type: string;
  author_id: string | null;
  resolved_by: string | null;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
  version: number;
}

interface RawStudioProjectRow {
  id: string;
  project_id: string | null;
  team_id: string | null;
  name: string;
  slug: string | null;
  workspace_path: string;
  project_type: string;
  preview_kind: string;
  adapter_id: string;
  config_summary_json: string;
  config_hash: string | null;
  last_opened_at: string | null;
  created_at: string;
  updated_at: string;
  version: number;
}

interface RawStudioSessionRow {
  id: string;
  studio_project_id: string;
  project_id: string | null;
  team_id: string | null;
  service_id: string;
  adapter_id: string;
  worktree_id: string | null;
  target_device_id: string;
  phase: string;
  upstream_port: number | null;
  proxy_port: number | null;
  preview_url: string | null;
  session_nonce: string;
  pid: number | null;
  last_error: string | null;
  started_at: string | null;
  stopped_at: string | null;
  last_active_at: string;
  created_at: string;
  updated_at: string;
  version: number;
}

/** 提炼 `.daxe/project.yaml` 非敏感配置摘要。 */
export function summarizeStudioProjectConfig(config: StudioProjectConfig): StudioConfigSummary {
  return {
    hasConfigFile: true,
    schemaVersion: config.schemaVersion,
    ...(config.project.templateId ? { templateId: config.project.templateId } : {}),
    ...(config.project.templateVersion ? { templateVersion: config.project.templateVersion } : {}),
    ...(config.design.presetId ? { designPresetId: config.design.presetId } : {}),
    defaultServiceId: config.preview.defaultServiceId ?? config.services[0]?.id,
    defaultRoute: config.preview.defaultRoute,
    idleTimeoutSec: config.preview.idleTimeoutSec,
    injectBridge: config.preview.injectBridge,
    platforms: config.platforms.map((p) => ({
      id: p.id,
      target: p.target,
      enabled: p.enabled,
    })),
    services: config.services.map((s) => ({
      id: s.id,
      ...(s.name ? { name: s.name } : {}),
      role: s.role,
      adapter: s.adapter,
      cwd: s.cwd,
      packageManager: s.packageManager,
      ...(s.port !== undefined ? { port: s.port } : {}),
      autoStart: s.autoStart,
    })),
  };
}

/** 规范化工作区绝对路径（Windows 下展开 8.3 短路径为真实长路径，避免 Vite fs.allow 误判 403）。 */
export function normalizeStudioWorkspacePath(workspacePath: string): string {
  const abs = resolve(workspacePath);
  try {
    return realpathSync.native(abs);
  } catch {
    return abs;
  }
}

/** 从工作区磁盘读取并校验 `.daxe/project.yaml`（不存在时返回 `{ exists: false }`）。 */
export function readStudioProjectConfigFromDisk(workspacePath: string): {
  exists: boolean;
  config: StudioProjectConfig | null;
  configHash: string | null;
  summary: StudioConfigSummary;
  error?: string;
} {
  const configFile = join(resolve(workspacePath), STUDIO_PROJECT_CONFIG_PATH);
  if (!existsSync(configFile)) {
    return {
      exists: false,
      config: null,
      configHash: null,
      summary: { hasConfigFile: false },
    };
  }
  const raw = readFileSync(configFile, 'utf8');
  const hash = createHash('sha256').update(raw).digest('hex');
  const parsed = safeParseStudioProjectYaml(raw);
  if (!parsed.success) {
    return {
      exists: true,
      config: null,
      configHash: hash,
      summary: {
        hasConfigFile: true,
        parseError: parsed.error.message,
      },
      error: parsed.error.message,
    };
  }
  return {
    exists: true,
    config: parsed.data,
    configHash: hash,
    summary: summarizeStudioProjectConfig(parsed.data),
  };
}

/** 生成 32 字节（64 十六进制字符）的会话安全 Nonce。 */
export function generateSessionNonce(): string {
  return randomBytes(24).toString('hex');
}

function parseJsonSummary(raw: string): StudioConfigSummary {
  try {
    const parsed = JSON.parse(raw) as StudioConfigSummary;
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {
    // 兜底空摘要
  }
  return { hasConfigFile: false };
}

function mapProjectRow(row: RawStudioProjectRow): StudioProjectRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    teamId: row.team_id,
    name: row.name,
    slug: row.slug,
    workspacePath: row.workspace_path,
    projectType: row.project_type as StudioProjectType,
    previewKind: row.preview_kind as PreviewKind,
    adapterId: row.adapter_id,
    configSummary: parseJsonSummary(row.config_summary_json),
    configHash: row.config_hash,
    lastOpenedAt: row.last_opened_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
  };
}

function mapSessionRow(row: RawStudioSessionRow): StudioSessionRecord {
  return {
    id: row.id,
    sessionId: row.id,
    studioProjectId: row.studio_project_id,
    projectId: row.project_id,
    teamId: row.team_id,
    serviceId: row.service_id,
    adapterId: row.adapter_id,
    worktreeId: row.worktree_id,
    targetDeviceId: row.target_device_id,
    phase: row.phase as RuntimePhase,
    upstreamPort: row.upstream_port,
    proxyPort: row.proxy_port,
    previewUrl: row.preview_url,
    sessionNonce: row.session_nonce,
    pid: row.pid,
    lastError: row.last_error,
    startedAt: row.started_at,
    stoppedAt: row.stopped_at,
    lastActiveAt: row.last_active_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
  };
}

function mapAnnotationRow(row: RawStudioAnnotationRow): StudioAnnotation {
  let element: ElementSelectionPayload;
  try {
    element = JSON.parse(row.element_json) as ElementSelectionPayload;
  } catch {
    element = {
      elementPath: 'body',
      tagName: 'body',
      classNames: [],
      componentStack: [],
      computedStyle: {},
      boundingBox: { x: 0, y: 0, width: 0, height: 0 },
    };
  }
  return {
    id: row.id,
    projectId: row.studio_project_id,
    ...(row.session_id ? { sessionId: row.session_id } : {}),
    route: row.route,
    status: row.status as StudioAnnotationStatus,
    severity: row.severity as StudioAnnotationSeverity,
    comment: row.comment,
    ...(row.resolution_note !== null ? { resolutionNote: row.resolution_note } : {}),
    element,
    ...(row.screenshot_asset_id ? { screenshotAssetId: row.screenshot_asset_id } : {}),
    authorType: row.author_type === 'agent' ? 'agent' : 'user',
    ...(row.author_id ? { authorId: row.author_id } : {}),
    ...(row.resolved_by ? { resolvedBy: row.resolved_by } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at,
  };
}

export class StudioStore {
  private readonly sqlite: DbHandle['sqlite'];

  constructor(handle: DbHandle) {
    this.sqlite = handle.sqlite;
  }

  createProject(input: CreateStudioProjectInput): StudioProjectRecord {
    const nowIso = new Date().toISOString();
    const id = input.id ?? randomUUID();
    const normalizedPath = normalizeStudioWorkspacePath(input.workspacePath);
    const name = input.name?.trim() || basename(normalizedPath) || 'studio-project';
    const summaryJson = JSON.stringify(input.configSummary ?? { hasConfigFile: false });

    this.sqlite
      .prepare(
        `INSERT INTO studio_projects (
          id, project_id, team_id, name, slug, workspace_path,
          project_type, preview_kind, adapter_id,
          config_summary_json, config_hash, last_opened_at,
          created_at, updated_at, version
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      )
      .run(
        id,
        input.projectId ?? null,
        input.teamId ?? null,
        name,
        input.slug ?? null,
        normalizedPath,
        input.projectType ?? 'web',
        input.previewKind ?? 'web',
        input.adapterId ?? 'vite-web',
        summaryJson,
        input.configHash ?? null,
        nowIso,
        nowIso,
        nowIso,
      );

    const created = this.getProject(id);
    if (!created) throw new Error(`创建 Studio 项目失败：${id}`);
    return created;
  }

  getProject(id: string): StudioProjectRecord | null {
    const row = this.sqlite
      .prepare('SELECT * FROM studio_projects WHERE id = ?')
      .get(id) as RawStudioProjectRow | undefined;
    return row ? mapProjectRow(row) : null;
  }

  getProjectByWorkspace(workspacePath: string): StudioProjectRecord | null {
    const normalized = normalizeStudioWorkspacePath(workspacePath);
    const row = this.sqlite
      .prepare('SELECT * FROM studio_projects WHERE workspace_path = ?')
      .get(normalized) as RawStudioProjectRow | undefined;
    return row ? mapProjectRow(row) : null;
  }

  listProjects(filter: {
    projectId?: string;
    teamId?: string;
    projectType?: StudioProjectType;
    q?: string;
    limit?: number;
  } = {}): StudioProjectRecord[] {
    const where: string[] = [];
    const params: unknown[] = [];

    if (filter.projectId) {
      where.push('project_id = ?');
      params.push(filter.projectId);
    }
    if (filter.teamId) {
      where.push('team_id = ?');
      params.push(filter.teamId);
    }
    if (filter.projectType) {
      where.push('project_type = ?');
      params.push(filter.projectType);
    }
    if (filter.q?.trim()) {
      const like = `%${filter.q.trim()}%`;
      where.push('(name LIKE ? OR workspace_path LIKE ? OR COALESCE(slug, \'\') LIKE ?)');
      params.push(like, like, like);
    }

    const limit = Math.max(1, Math.min(500, filter.limit ?? 200));
    const sqlText =
      `SELECT * FROM studio_projects` +
      (where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '') +
      ` ORDER BY COALESCE(last_opened_at, updated_at) DESC, created_at DESC LIMIT ?`;
    params.push(limit);

    const rows = this.sqlite.prepare(sqlText).all(...params) as RawStudioProjectRow[];
    return rows.map(mapProjectRow);
  }

  updateProject(id: string, patch: UpdateStudioProjectPatch): StudioProjectRecord | null {
    const existing = this.getProject(id);
    if (!existing) return null;

    const sets: string[] = [];
    const params: unknown[] = [];

    if (patch.projectId !== undefined) {
      sets.push('project_id = ?');
      params.push(patch.projectId);
    }
    if (patch.teamId !== undefined) {
      sets.push('team_id = ?');
      params.push(patch.teamId);
    }
    if (patch.name !== undefined) {
      sets.push('name = ?');
      params.push(patch.name.trim());
    }
    if (patch.slug !== undefined) {
      sets.push('slug = ?');
      params.push(patch.slug);
    }
    if (patch.projectType !== undefined) {
      sets.push('project_type = ?');
      params.push(patch.projectType);
    }
    if (patch.previewKind !== undefined) {
      sets.push('preview_kind = ?');
      params.push(patch.previewKind);
    }
    if (patch.adapterId !== undefined) {
      sets.push('adapter_id = ?');
      params.push(patch.adapterId);
    }
    if (patch.configSummary !== undefined) {
      sets.push('config_summary_json = ?');
      params.push(JSON.stringify(patch.configSummary));
    }
    if (patch.configHash !== undefined) {
      sets.push('config_hash = ?');
      params.push(patch.configHash);
    }
    if (patch.lastOpenedAt !== undefined) {
      sets.push('last_opened_at = ?');
      params.push(patch.lastOpenedAt);
    }

    const nowIso = new Date().toISOString();
    sets.push('updated_at = ?', 'version = version + 1');
    params.push(nowIso, id);

    this.sqlite
      .prepare(`UPDATE studio_projects SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params);

    return this.getProject(id);
  }

  deleteProject(id: string): boolean {
    const res = this.sqlite.prepare('DELETE FROM studio_projects WHERE id = ?').run(id);
    return res.changes > 0;
  }

  createSession(input: CreateStudioSessionInput): StudioSessionRecord {
    const nowIso = new Date().toISOString();
    const id = input.id ?? randomUUID();
    const nonce = input.sessionNonce ?? generateSessionNonce();

    this.sqlite
      .prepare(
        `INSERT INTO studio_sessions (
          id, studio_project_id, project_id, team_id,
          service_id, adapter_id, worktree_id, target_device_id,
          phase, upstream_port, proxy_port, preview_url,
          session_nonce, pid, last_error,
          started_at, stopped_at, last_active_at,
          created_at, updated_at, version
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 1)`,
      )
      .run(
        id,
        input.studioProjectId,
        input.projectId ?? null,
        input.teamId ?? null,
        input.serviceId ?? 'web',
        input.adapterId ?? 'vite-web',
        input.worktreeId ?? null,
        input.targetDeviceId ?? 'local',
        input.phase ?? 'idle',
        input.upstreamPort ?? null,
        input.proxyPort ?? null,
        input.previewUrl ?? null,
        nonce,
        input.pid ?? null,
        input.lastError ?? null,
        input.startedAt ?? null,
        input.lastActiveAt ?? nowIso,
        nowIso,
        nowIso,
      );

    const created = this.getSession(id);
    if (!created) throw new Error(`创建 Studio 运行会话失败：${id}`);
    return created;
  }

  getSession(sessionId: string): StudioSessionRecord | null {
    const row = this.sqlite
      .prepare('SELECT * FROM studio_sessions WHERE id = ?')
      .get(sessionId) as RawStudioSessionRow | undefined;
    return row ? mapSessionRow(row) : null;
  }

  listSessions(filter: {
    studioProjectId?: string;
    serviceId?: string;
    phases?: readonly RuntimePhase[];
    limit?: number;
  } = {}): StudioSessionRecord[] {
    const where: string[] = [];
    const params: unknown[] = [];

    if (filter.studioProjectId) {
      where.push('studio_project_id = ?');
      params.push(filter.studioProjectId);
    }
    if (filter.serviceId) {
      where.push('service_id = ?');
      params.push(filter.serviceId);
    }
    if (filter.phases && filter.phases.length > 0) {
      where.push(`phase IN (${filter.phases.map(() => '?').join(', ')})`);
      params.push(...filter.phases);
    }

    const limit = Math.max(1, Math.min(500, filter.limit ?? 200));
    const sqlText =
      `SELECT * FROM studio_sessions` +
      (where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '') +
      ` ORDER BY last_active_at DESC, created_at DESC LIMIT ?`;
    params.push(limit);

    const rows = this.sqlite.prepare(sqlText).all(...params) as RawStudioSessionRow[];
    return rows.map(mapSessionRow);
  }

  updateSession(sessionId: string, patch: UpdateStudioSessionPatch): StudioSessionRecord | null {
    const existing = this.getSession(sessionId);
    if (!existing) return null;

    const sets: string[] = [];
    const params: unknown[] = [];

    if (patch.phase !== undefined) {
      sets.push('phase = ?');
      params.push(patch.phase);
    }
    if (patch.adapterId !== undefined) {
      sets.push('adapter_id = ?');
      params.push(patch.adapterId);
    }
    if (patch.upstreamPort !== undefined) {
      sets.push('upstream_port = ?');
      params.push(patch.upstreamPort);
    }
    if (patch.proxyPort !== undefined) {
      sets.push('proxy_port = ?');
      params.push(patch.proxyPort);
    }
    if (patch.previewUrl !== undefined) {
      sets.push('preview_url = ?');
      params.push(patch.previewUrl);
    }
    if (patch.sessionNonce !== undefined) {
      sets.push('session_nonce = ?');
      params.push(patch.sessionNonce);
    }
    if (patch.pid !== undefined) {
      sets.push('pid = ?');
      params.push(patch.pid);
    }
    if (patch.lastError !== undefined) {
      sets.push('last_error = ?');
      params.push(patch.lastError);
    }
    if (patch.startedAt !== undefined) {
      sets.push('started_at = ?');
      params.push(patch.startedAt);
    }
    if (patch.stoppedAt !== undefined) {
      sets.push('stopped_at = ?');
      params.push(patch.stoppedAt);
    }
    if (patch.lastActiveAt !== undefined) {
      sets.push('last_active_at = ?');
      params.push(patch.lastActiveAt);
    }

    const nowIso = new Date().toISOString();
    sets.push('updated_at = ?', 'version = version + 1');
    params.push(nowIso, sessionId);

    this.sqlite
      .prepare(`UPDATE studio_sessions SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params);

    return this.getSession(sessionId);
  }

  touchSession(sessionId: string, timestamp: string = new Date().toISOString()): void {
    this.sqlite
      .prepare('UPDATE studio_sessions SET last_active_at = ?, updated_at = ? WHERE id = ?')
      .run(timestamp, timestamp, sessionId);
  }

  /** 服务重启后，将遗留在活跃状态的旧会话复位为 `stopped`（清除失效端口与 PID）。 */
  markStaleActiveSessionsStopped(nowIso: string = new Date().toISOString()): number {
    const res = this.sqlite
      .prepare(
        `UPDATE studio_sessions
            SET phase = 'stopped',
                pid = NULL,
                upstream_port = NULL,
                proxy_port = NULL,
                preview_url = NULL,
                stopped_at = ?,
                updated_at = ?,
                version = version + 1
          WHERE phase IN ('preparing', 'installing', 'starting', 'ready', 'reloading', 'building', 'stopping')`,
      )
      .run(nowIso, nowIso);
    return res.changes;
  }

  createAnnotation(input: CreateStudioAnnotationInput): StudioAnnotation {
    const nowIso = new Date().toISOString();
    const id = input.id ?? randomUUID();
    const status: StudioAnnotationStatus = input.status ?? 'pending';
    const resolvedAt = status === 'resolved' || status === 'dismissed' ? nowIso : null;

    this.sqlite
      .prepare(
        `INSERT INTO studio_annotations (
          id, studio_project_id, project_id, team_id, session_id,
          route, status, severity, comment, resolution_note,
          element_json, screenshot_asset_id, author_type, author_id,
          resolved_by, resolved_at, created_at, updated_at, version
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 1)`,
      )
      .run(
        id,
        input.studioProjectId,
        input.projectId ?? null,
        input.teamId ?? null,
        input.sessionId ?? null,
        input.route?.trim() || input.element.route || '/',
        status,
        input.severity ?? 'issue',
        input.comment.trim(),
        input.resolutionNote ?? null,
        JSON.stringify(input.element),
        input.screenshotAssetId ?? input.element.screenshotAssetId ?? null,
        input.authorType ?? 'user',
        input.authorId ?? null,
        resolvedAt,
        nowIso,
        nowIso,
      );

    const created = this.getAnnotation(id);
    if (!created) throw new Error(`创建 Studio 批注失败：${id}`);
    return created;
  }

  getAnnotation(id: string): StudioAnnotation | null {
    const row = this.sqlite
      .prepare('SELECT * FROM studio_annotations WHERE id = ?')
      .get(id) as RawStudioAnnotationRow | undefined;
    return row ? mapAnnotationRow(row) : null;
  }

  listAnnotations(filter: {
    studioProjectId: string;
    status?: StudioAnnotationStatus;
    route?: string;
    sessionId?: string;
    limit?: number;
  }): StudioAnnotation[] {
    const where: string[] = ['studio_project_id = ?'];
    const params: unknown[] = [filter.studioProjectId];

    if (filter.status) {
      where.push('status = ?');
      params.push(filter.status);
    }
    if (filter.route) {
      where.push('route = ?');
      params.push(filter.route);
    }
    if (filter.sessionId) {
      where.push('session_id = ?');
      params.push(filter.sessionId);
    }

    const limit = Math.max(1, Math.min(500, filter.limit ?? 200));
    const sqlText =
      `SELECT * FROM studio_annotations WHERE ${where.join(' AND ')} ` +
      `ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'in_progress' THEN 1 WHEN 'resolved' THEN 2 ELSE 3 END ASC, ` +
      `created_at DESC LIMIT ?`;
    params.push(limit);

    const rows = this.sqlite.prepare(sqlText).all(...params) as RawStudioAnnotationRow[];
    return rows.map(mapAnnotationRow);
  }

  updateAnnotation(id: string, patch: UpdateStudioAnnotationPatch): StudioAnnotation | null {
    const existing = this.getAnnotation(id);
    if (!existing) return null;

    const sets: string[] = [];
    const params: unknown[] = [];
    const nowIso = new Date().toISOString();

    if (patch.status !== undefined) {
      sets.push('status = ?');
      params.push(patch.status);
      if (patch.status === 'resolved' || patch.status === 'dismissed') {
        sets.push('resolved_at = ?');
        params.push(existing.resolvedAt ?? nowIso);
      } else {
        sets.push('resolved_at = NULL');
      }
    }
    if (patch.severity !== undefined) {
      sets.push('severity = ?');
      params.push(patch.severity);
    }
    if (patch.comment !== undefined) {
      sets.push('comment = ?');
      params.push(patch.comment.trim());
    }
    if (patch.resolutionNote !== undefined) {
      sets.push('resolution_note = ?');
      params.push(patch.resolutionNote);
    }
    if (patch.screenshotAssetId !== undefined) {
      sets.push('screenshot_asset_id = ?');
      params.push(patch.screenshotAssetId);
    }
    if (patch.resolvedBy !== undefined) {
      sets.push('resolved_by = ?');
      params.push(patch.resolvedBy);
    }

    sets.push('updated_at = ?', 'version = version + 1');
    params.push(nowIso, id);

    this.sqlite
      .prepare(`UPDATE studio_annotations SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params);

    return this.getAnnotation(id);
  }

  deleteAnnotation(id: string): boolean {
    const res = this.sqlite.prepare('DELETE FROM studio_annotations WHERE id = ?').run(id);
    return res.changes > 0;
  }
}
