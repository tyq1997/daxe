import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import {
  DesignPresetSchema,
  SemverSchema,
  StudioSlugSchema,
  TemplateManifestSchema,
  TemplateRegistryIndexSchema,
  TemplateSourceDescriptorSchema,
  type DesignPreset,
  type ResolvedTemplateFile,
  type ResolvedTemplateSource,
  type TemplateManifest,
  type TemplateRegistryEntry,
  type TemplateSourceDescriptor,
  type TemplateSourceResolver,
  type TemplateSourceType,
  type TemplateVisibility,
} from '@daex/studio-core';
import {
  getBuiltinDesignPreset,
  getBuiltinTemplate,
  listBuiltinDesignPresets,
  listBuiltinTemplates,
  readBuiltinTemplateFiles,
  type DesignPresetFilter,
} from '@daex/studio-templates';
import type { DbHandle } from '../../../db/client.ts';
import { actorTeamIds, type ProjectActor } from '../../projects/teams.ts';
import {
  buildTemplateManifestFromFiles,
  manifestToRecordFields,
} from './manifest.ts';
import {
  DesignPresetCreateBodySchema,
  RegistryCreateBodySchema,
  StudioTemplateError,
  TemplateFromGitBodySchema,
  TemplateFromProjectBodySchema,
  TemplateListQuerySchema,
  TemplatePatchBodySchema,
  TemplateUploadBodySchema,
  TemplateVersionBodySchema,
  type DesignPresetCreateBody,
  type RegistryCreateBody,
  type TemplateFromGitBody,
  type TemplateFromProjectBody,
  type TemplateListQueryInput,
  type TemplatePatchBody,
  type TemplateUploadBody,
  type TemplateUploadQuery,
  type TemplateVersionBody,
} from './schemas.ts';
import {
  decodeTemplateSnapshot,
  encodeTemplateSnapshot,
  isIgnoredTemplatePath,
  isSensitiveTemplatePath,
  parseZipArchive,
  readLocalTemplateDirectory,
  safeSnapshotFilePath,
  snapshotFilesToResolved,
  stripCommonRoot,
  TEMPLATE_ARCHIVE_LIMITS,
  TemplateArchiveError,
  validateTemplatePath,
  type ParsedZipResult,
} from './security.ts';
import {
  StudioTemplateStore,
  studioTemplateNow,
  type DesignPresetRow,
  type RegistryRow,
  type TemplateRow,
  type TemplateVersionRow,
} from './store.ts';

const execFileAsync = promisify(execFile);

type Sqlite = DbHandle['sqlite'];

export interface GitRepoFilesResult {
  files: Map<string, Buffer>;
  filtered: string[];
}

export type GitRepoFilesRunner = (input: {
  repoUrl: string;
  ref?: string;
  subdir?: string;
}) => Promise<GitRepoFilesResult>;

export interface StudioTemplateMarketServiceDeps {
  sqlite: Sqlite;
  storageDir: string;
  fetchImpl?: typeof fetch;
  gitCloneRunner?: GitRepoFilesRunner;
  limits?: typeof TEMPLATE_ARCHIVE_LIMITS;
}

export interface TemplateFileTreeNode {
  name: string;
  path: string;
  type: 'file' | 'directory';
  children?: TemplateFileTreeNode[];
}

export interface MarketTemplateItem {
  id: string;
  name: string;
  description: string;
  version: string;
  projectType: string;
  platforms: readonly string[];
  adapter: string;
  previewKind: string;
  sourceType: TemplateSourceType;
  visibility: TemplateVisibility;
  status: string;
  category?: string;
  tags: readonly string[];
  author?: unknown;
  license?: string;
  homepage?: string;
  previewImage?: string;
  supportsDesignPreset: boolean;
  defaultDesignPresetId?: string;
  variables: readonly unknown[];
  filesRoot: string;
  ignorePatterns: readonly string[];
  postScaffoldCommands: readonly string[];
  declarations: TemplateManifest['declarations'];
  minNodeVersion?: string;
  ownerId: string | null;
  teamId: string | null;
  registryId: string | null;
  externalId: string | null;
  usageCount: number;
  createdAt: string | null;
  updatedAt: string | null;
  manifest: TemplateManifest;
}

export interface MarketTemplateDetail extends MarketTemplateItem {
  files: string[];
  fileTree: TemplateFileTreeNode[];
  versions: Array<{
    id: string;
    templateId: string;
    version: string;
    changelog?: string;
    source: unknown;
    manifest: TemplateManifest;
    sha256?: string;
    sizeBytes?: number;
    fileCount?: number;
    publishedAt: string;
    createdBy?: string;
  }>;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function slugifyTemplateId(raw: string): string {
  const ascii = raw
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, ' ')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 44)
    .replace(/-+$/g, '');
  return ascii || 'template';
}

function nextPatchVersion(version: string): string {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version);
  if (!match) return '1.0.1';
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
}

function decodeBase64Content(raw: string): Buffer {
  const stripped = raw.replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(stripped)) {
    throw new StudioTemplateError('VALIDATION_ERROR', '内容不是合法的 base64 编码');
  }
  const buffer = Buffer.from(stripped, 'base64');
  if (buffer.length === 0) {
    throw new StudioTemplateError('VALIDATION_ERROR', '上传内容为空');
  }
  return buffer;
}

function sanitizeUrlForMessage(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) {
      parsed.username = '***';
      parsed.password = '';
    }
    return parsed.toString();
  } catch {
    return url.replace(/\/\/[^/@]+@/, '//***@');
  }
}

/** 从 Git 仓库浅克隆并读取指定子目录的文件（默认用于 `.git` / node_modules 过滤）。 */
export async function collectGitRepoFiles(input: {
  repoUrl: string;
  ref?: string;
  subdir?: string;
}): Promise<GitRepoFilesResult> {
  const tempRoot = mkdtempSync(join(tmpdir(), 'daex-studio-git-'));
  const gitEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_LFS_SKIP_SMUDGE: '1',
  };
  const run = async (args: string[], cwd: string): Promise<void> => {
    try {
      await execFileAsync('git', args, {
        cwd,
        env: gitEnv,
        timeout: 120_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      });
    } catch (error) {
      const err = error as { stderr?: string; message?: string };
      const detail = `${err.stderr ?? ''} ${err.message ?? ''}`.trim().slice(0, 600);
      throw new StudioTemplateError(
        'UPSTREAM_ERROR',
        `Git 仓库拉取失败（${sanitizeUrlForMessage(input.repoUrl)}）：${detail || 'git 执行失败'}`,
      );
    }
  };

  try {
    const cloneArgs = ['clone', '--depth', '1', '--no-tags', '--quiet'];
    if (input.ref) cloneArgs.push('--branch', input.ref);
    cloneArgs.push('--', input.repoUrl, '.');
    let cloned = false;
    try {
      await run(cloneArgs, tempRoot);
      cloned = true;
    } catch (firstError) {
      if (!input.ref) throw firstError;
      rmSync(join(tempRoot, '.git'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      await run(['init', '--quiet'], tempRoot);
      await run(['remote', 'add', 'origin', input.repoUrl], tempRoot);
      await run(['fetch', '--depth', '1', '--quiet', 'origin', input.ref], tempRoot);
      await run(['-c', 'advice.detachedHead=false', 'checkout', '--quiet', 'FETCH_HEAD'], tempRoot);
    }
    if (!cloned && !existsSync(join(tempRoot, '.git'))) {
      throw new StudioTemplateError('UPSTREAM_ERROR', 'Git 仓库拉取失败：工作目录为空');
    }

    let root = tempRoot;
    if (input.subdir) {
      const segments = input.subdir.replace(/\\/g, '/').split('/').filter(Boolean);
      if (segments.some((segment) => segment === '..')) {
        throw new StudioTemplateError('PATH_UNSAFE', 'Git 子目录包含非法路径穿越');
      }
      root = resolve(tempRoot, ...segments);
      const rootResolved = resolve(tempRoot);
      if (root !== rootResolved && !root.startsWith(`${rootResolved}${sep}`)) {
        throw new StudioTemplateError('PATH_UNSAFE', 'Git 子目录越界');
      }
      if (!existsSync(root)) {
        throw new StudioTemplateError('NOT_FOUND', `Git 仓库中不存在子目录：${input.subdir}`);
      }
      if (lstatSync(root).isSymbolicLink() || !lstatSync(root).isDirectory()) {
        throw new StudioTemplateError('PATH_UNSAFE', `Git 子目录不是安全目录：${input.subdir}`);
      }
    }
    const parsed = readLocalTemplateDirectory(root);
    return { files: parsed.files, filtered: parsed.filtered };
  } finally {
    try {
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    } catch {
      // Windows 临时句柄兜底
    }
  }
}

function buildFileTree(paths: readonly string[]): TemplateFileTreeNode[] {
  interface MutableNode {
    name: string;
    path: string;
    type: 'file' | 'directory';
    children?: Map<string, MutableNode>;
  }
  const root = new Map<string, MutableNode>();
  for (const raw of paths) {
    const segments = raw.split('/').filter(Boolean);
    let level = root;
    let prefix = '';
    segments.forEach((segment, index) => {
      const isLast = index === segments.length - 1;
      prefix = prefix ? `${prefix}/${segment}` : segment;
      let node = level.get(segment);
      if (!node) {
        node = {
          name: segment,
          path: prefix,
          type: isLast ? 'file' : 'directory',
          ...(isLast ? {} : { children: new Map<string, MutableNode>() }),
        };
        level.set(segment, node);
      }
      if (!isLast) {
        if (!node.children) node.children = new Map<string, MutableNode>();
        level = node.children;
      }
    });
  }
  const toArray = (level: Map<string, MutableNode>): TemplateFileTreeNode[] =>
    [...level.values()]
      .sort((a, b) => {
        if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
        return a.name.localeCompare(b.name);
      })
      .map((node) =>
        node.type === 'directory'
          ? {
              name: node.name,
              path: node.path,
              type: node.type,
              children: toArray(node.children ?? new Map()),
            }
          : { name: node.name, path: node.path, type: node.type },
      );
  return toArray(root);
}

function matchIgnorePattern(relativePath: string, patterns: readonly string[]): boolean {
  if (patterns.length === 0) return false;
  const normalized = relativePath.replace(/\\/g, '/');
  const baseName = normalized.split('/').pop() ?? normalized;
  for (const raw of patterns) {
    const pattern = raw.trim().replace(/\\/g, '/');
    if (!pattern) continue;
    if (pattern.endsWith('/')) {
      const prefix = pattern.slice(0, -1);
      if (normalized === prefix || normalized.startsWith(`${prefix}/`)) return true;
      continue;
    }
    if (!pattern.includes('*') && !pattern.includes('?')) {
      if (normalized === pattern || baseName === pattern) return true;
      continue;
    }
    const escaped = pattern
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '::DOUBLE_STAR::')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '[^/]')
      .replace(/::DOUBLE_STAR::/g, '.*');
    const regex = new RegExp(`^${escaped}$`);
    if (regex.test(normalized) || regex.test(baseName)) return true;
  }
  return false;
}

/**
 * 用户模板市场服务：模板 CRUD / ZIP・Git・另存为・远程市场源 / 版本 / 自定义 DESIGN.md。
 * 所有 SQL 使用受控列名更新，权限严格按 owner / team / visibility 校验。
 */
export class StudioTemplateMarketService {
  readonly store: StudioTemplateStore;
  readonly storageDir: string;
  private readonly sqlite: Sqlite;
  private readonly fetchImpl: typeof fetch;
  private readonly gitCloneRunner?: GitRepoFilesRunner;
  private readonly limits: typeof TEMPLATE_ARCHIVE_LIMITS;

  constructor(deps: StudioTemplateMarketServiceDeps) {
    this.sqlite = deps.sqlite;
    this.store = new StudioTemplateStore(deps.sqlite);
    this.storageDir = deps.storageDir;
    this.fetchImpl = deps.fetchImpl ?? ((...args) => fetch(...args));
    this.gitCloneRunner = deps.gitCloneRunner;
    this.limits = deps.limits ?? TEMPLATE_ARCHIVE_LIMITS;
  }

  // ─────────────────────────── 权限与数据辅助 ───────────────────────────

  private teamSet(actor: ProjectActor): Set<string> {
    return new Set(actorTeamIds(actor));
  }

  private isOwner(row: { owner_id: string | null }, actor: ProjectActor): boolean {
    return Boolean(row.owner_id) && row.owner_id === actor.actorId;
  }

  private canReadRow(
    row: { owner_id: string | null; visibility: string; team_id: string | null },
    actor: ProjectActor | null,
  ): boolean {
    if (row.visibility === 'public') return true;
    if (!actor) return false;
    if (actor.admin || this.isOwner(row, actor)) return true;
    if (row.visibility === 'team' && row.team_id && this.teamSet(actor).has(row.team_id)) return true;
    return false;
  }

  private canManageRow(row: { owner_id: string | null }, actor: ProjectActor): boolean {
    return actor.admin || this.isOwner(row, actor);
  }

  private requireActor(actor: ProjectActor | null): ProjectActor {
    if (!actor) {
      throw new StudioTemplateError('FORBIDDEN', '该操作需要登录身份（请提供有效会话或本地鉴权令牌）');
    }
    return actor;
  }

  private resolveTeamId(
    actor: ProjectActor,
    requestedTeamId: string | undefined | null,
    visibility: string,
  ): string | null {
    if (requestedTeamId !== undefined && requestedTeamId !== null) {
      if (requestedTeamId && !actor.admin && !this.teamSet(actor).has(requestedTeamId)) {
        throw new StudioTemplateError('FORBIDDEN', '无权将模板归属到该团队');
      }
      return requestedTeamId || null;
    }
    if (visibility === 'team') {
      const fallback = actor.teamId ?? actorTeamIds(actor)[0];
      if (!fallback) {
        throw new StudioTemplateError('VALIDATION_ERROR', 'team 可见性需要提供 teamId 或当前账号已加入团队');
      }
      return fallback;
    }
    return actor.teamId ?? null;
  }

  private allocateTemplateId(preferredBase: string, explicitId?: string): string {
    const reserved = (id: string): boolean => {
      if (getBuiltinTemplate(id)) return true;
      return this.store.getTemplate(id) !== null;
    };
    if (explicitId) {
      const parsed = StudioSlugSchema.safeParse(explicitId);
      if (!parsed.success) {
        throw new StudioTemplateError('VALIDATION_ERROR', '模板 id 仅允许小写字母、数字与单个连字符');
      }
      if (reserved(parsed.data)) {
        throw new StudioTemplateError('CONFLICT', `模板 ID "${parsed.data}" 已存在`);
      }
      return parsed.data;
    }
    const base = slugifyTemplateId(preferredBase);
    let candidate = base;
    for (let attempt = 0; attempt < 8 && reserved(candidate); attempt++) {
      candidate = `${base.slice(0, 44)}-${randomBytes(2).toString('hex')}`;
    }
    if (reserved(candidate)) candidate = `template-${randomUUID().slice(0, 8)}`;
    return candidate;
  }

  private rowToManifest(row: TemplateRow): TemplateManifest {
    const parsed = TemplateManifestSchema.safeParse(parseJson<unknown>(row.manifest_json, null));
    if (parsed.success) return parsed.data;
    // 兜底：从列重建（仅在历史脏数据时触发）
    const rebuilt: Record<string, unknown> = {
      schemaVersion: 1,
      id: row.id,
      name: row.name,
      description: row.description,
      version: row.version,
      projectType: row.project_type,
      platforms: parseJson(row.platforms_json, ['web']),
      adapter: row.adapter,
      previewKind: row.preview_kind,
      sourceType: row.source_type,
      visibility: row.visibility,
      status: row.status,
      tags: parseJson(row.tags_json, []),
      variables: parseJson(row.variables_json, []),
      filesRoot: row.files_root,
      ignorePatterns: parseJson(row.ignore_patterns_json, []),
      postScaffoldCommands: parseJson(row.post_scaffold_commands_json, []),
      declarations: parseJson(row.declarations_json, {}),
      ...(row.category ? { category: row.category } : {}),
      ...(row.min_node_version ? { minNodeVersion: row.min_node_version } : {}),
    };
    return TemplateManifestSchema.parse(rebuilt);
  }

  private rowToItem(row: TemplateRow): MarketTemplateItem {
    const manifest = this.rowToManifest(row);
    return {
      ...manifest,
      id: row.id,
      sourceType: row.source_type as TemplateSourceType,
      visibility: row.visibility as TemplateVisibility,
      status: row.status,
      ownerId: row.owner_id,
      teamId: row.team_id,
      registryId: row.registry_id,
      externalId: row.external_id,
      usageCount: row.usage_count,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      manifest,
    };
  }

  private builtinToItem(manifest: TemplateManifest, row?: TemplateRow): MarketTemplateItem {
    return {
      ...manifest,
      status: row?.status ?? 'published',
      ownerId: null,
      teamId: null,
      registryId: null,
      externalId: null,
      usageCount: row?.usage_count ?? 0,
      createdAt: null,
      updatedAt: row?.updated_at ?? null,
      manifest: row ? { ...manifest, status: row.status as TemplateManifest['status'] } : manifest,
    };
  }

  private rowToDetail(row: TemplateRow): MarketTemplateDetail {
    const item = this.rowToItem(row);
    const versions = this.store.listVersions(row.id).map((ver) => {
      const manifest = TemplateManifestSchema.parse(parseJson<unknown>(ver.manifest_json, null));
      return {
        id: ver.id,
        templateId: ver.template_id,
        version: ver.version,
        ...(ver.changelog ? { changelog: ver.changelog } : {}),
        source: parseJson<unknown>(ver.source_json, { sourceType: ver.source_type }),
        manifest,
        ...(ver.sha256 ? { sha256: ver.sha256 } : {}),
        ...(ver.size_bytes !== null ? { sizeBytes: ver.size_bytes } : {}),
        ...(ver.file_count !== null ? { fileCount: ver.file_count } : {}),
        publishedAt: ver.published_at,
        ...(ver.created_by ? { createdBy: ver.created_by } : {}),
      };
    });
    const latest = this.store.getLatestVersion(row.id);
    let files: string[] = [];
    if (latest?.archive_id) {
      try {
        files = [...this.readArchive(latest.archive_id).keys()].sort();
      } catch {
        files = [];
      }
    }
    return { ...item, files, fileTree: buildFileTree(files), versions };
  }

  // ─────────────────────────── 归档快照存储 ───────────────────────────

  private archivePath(archiveId: string): string {
    return safeSnapshotFilePath(this.storageDir, archiveId);
  }

  private storeArchive(files: Map<string, Buffer>): string {
    const archiveId = randomUUID();
    mkdirSync(join(this.storageDir, 'archives'), { recursive: true });
    writeFileSync(this.archivePath(archiveId), encodeTemplateSnapshot(files), 'utf8');
    return archiveId;
  }

  private readArchive(archiveId: string): Map<string, Buffer> {
    const path = this.archivePath(archiveId);
    if (!existsSync(path)) {
      throw new StudioTemplateError('NOT_FOUND', `模板归档快照不存在：${archiveId}`);
    }
    return decodeTemplateSnapshot(readFileSync(path, 'utf8'));
  }

  private deleteArchive(archiveId: string | null): void {
    if (!archiveId) return;
    try {
      const path = this.archivePath(archiveId);
      if (existsSync(path)) unlinkSync(path);
    } catch {
      // 清理失败不阻塞删除流程
    }
  }

  private filterIgnoredFiles(files: Map<string, Buffer>, patterns: readonly string[]): Map<string, Buffer> {
    if (patterns.length === 0) return files;
    const output = new Map<string, Buffer>();
    for (const [path, content] of files) {
      if (matchIgnorePattern(path, patterns)) continue;
      output.set(path, content);
    }
    return output;
  }

  // ─────────────────────────── 市场列表与详情 ───────────────────────────

  async listTemplates(
    queryInput: Partial<TemplateListQueryInput> & Record<string, unknown> = {},
    actor: ProjectActor | null = null,
  ): Promise<{ items: MarketTemplateItem[]; total: number; nextCursor?: string }> {
    const query = TemplateListQuerySchema.parse(queryInput);
    const rows = this.store.listTemplates();
    const builtinRows = new Map<string, TemplateRow>();
    for (const row of rows) {
      if (row.source_type === 'builtin') builtinRows.set(row.id, row);
    }

    const items: MarketTemplateItem[] = [];
    for (const manifest of listBuiltinTemplates({ limit: 100 })) {
      if (query.mine === '1' || query.mine === true) continue;
      const override = builtinRows.get(manifest.id);
      const status = override?.status ?? manifest.status;
      if (status === 'disabled' || status === 'archived') {
        const canSeeHidden = Boolean(actor?.admin && query.status === status);
        if (!canSeeHidden) continue;
      }
      if (query.status && status !== query.status) continue;
      items.push(this.builtinToItem(manifest, override));
    }

    for (const row of rows) {
      if (row.source_type === 'builtin') continue;
      const isOwner = actor ? this.isOwner(row, actor) : false;
      if (!this.canReadRow(row, actor)) continue;
      if (!actor?.admin && !isOwner && row.status !== 'published') continue;
      if (query.mine === '1' || query.mine === true) {
        if (!actor || !isOwner) continue;
      }
      if (query.status && row.status !== query.status) continue;
      items.push(this.rowToItem(row));
    }

    const tag = query.tag?.trim().toLowerCase() ?? '';
    const keyword = query.q?.trim().toLowerCase() ?? '';
    const filtered = items.filter((item) => {
      if (query.projectType && item.projectType !== query.projectType) return false;
      if (query.sourceType && item.sourceType !== query.sourceType) return false;
      if (query.visibility && item.visibility !== query.visibility) return false;
      if (tag && !item.tags.some((t) => t.toLowerCase() === tag)) return false;
      if (keyword) {
        const authorName =
          typeof item.author === 'string'
            ? item.author
            : item.author && typeof item.author === 'object'
              ? String((item.author as { name?: unknown }).name ?? '')
              : '';
        const haystack = [
          item.id,
          item.name,
          item.description,
          item.category ?? '',
          ...item.tags,
          authorName,
        ]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(keyword)) return false;
      }
      return true;
    });

    if (query.sort === 'name') {
      filtered.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    } else if (query.sort === 'popular') {
      filtered.sort(
        (a, b) =>
          b.usageCount - a.usageCount ||
          (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') ||
          a.name.localeCompare(b.name, 'zh-CN'),
      );
    } else {
      filtered.sort(
        (a, b) =>
          (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') ||
          a.name.localeCompare(b.name, 'zh-CN'),
      );
    }

    const offset = Math.max(0, Number.parseInt(query.cursor ?? '0', 10) || 0);
    const page = filtered.slice(offset, offset + query.limit);
    const nextOffset = offset + page.length;
    return {
      items: page,
      total: filtered.length,
      ...(nextOffset < filtered.length ? { nextCursor: String(nextOffset) } : {}),
    };
  }

  async getTemplateDetail(idInput: string, actor: ProjectActor | null = null): Promise<MarketTemplateDetail> {
    const id = StudioSlugSchema.parse(idInput);
    const row = this.store.getTemplate(id);
    if (row) {
      if (row.source_type === 'builtin') {
        return this.getBuiltinDetail(id, row, actor);
      }
      if (!this.canReadRow(row, actor)) {
        if (!actor?.admin) throw new StudioTemplateError('NOT_FOUND', `未找到模板：${id}`);
      }
      const isOwner = actor ? this.isOwner(row, actor) : false;
      if (!actor?.admin && !isOwner && row.status !== 'published') {
        throw new StudioTemplateError('NOT_FOUND', `未找到模板：${id}`);
      }
      return this.rowToDetail(row);
    }
    return this.getBuiltinDetail(id, undefined, actor);
  }

  private getBuiltinDetail(
    id: string,
    row: TemplateRow | undefined,
    actor: ProjectActor | null,
  ): MarketTemplateDetail {
    const record = getBuiltinTemplate(id);
    if (!record) throw new StudioTemplateError('NOT_FOUND', `未找到模板：${id}`);
    const status = row?.status ?? 'published';
    if ((status === 'disabled' || status === 'archived') && !actor?.admin) {
      throw new StudioTemplateError('NOT_FOUND', `未找到模板：${id}`);
    }
    const files = readBuiltinTemplateFiles(id)
      .map((file) => file.relativePath)
      .sort();
    const manifest: TemplateManifest = {
      ...record.manifest,
      status: status as TemplateManifest['status'],
    };
    return {
      ...this.builtinToItem(manifest, row),
      files,
      fileTree: buildFileTree(files),
      versions: [
        {
          id: `builtin:${id}@${record.manifest.version}`,
          templateId: id,
          version: record.manifest.version,
          source: { sourceType: 'builtin', uri: `builtin://${id}` },
          manifest: record.manifest,
          publishedAt: row?.created_at ?? new Date().toISOString(),
        },
      ],
    };
  }

  // ─────────────────────────── 新增模板入口 ───────────────────────────

  private async parseUploadBuffer(buffer: Buffer): Promise<ParsedZipResult> {
    const parsed = await parseZipArchive(buffer, this.limits);
    const stripped = stripCommonRoot(parsed.files);
    return { files: stripped.files, filtered: parsed.filtered };
  }

  private buildRowFromManifest(args: {
    manifest: TemplateManifest;
    ownerId: string | null;
    teamId: string | null;
    registryId?: string | null;
    externalId?: string | null;
    status?: string;
    createdAt?: string;
    updatedAt?: string;
  }): TemplateRow {
    const fields = manifestToRecordFields(args.manifest);
    const now = studioTemplateNow();
    return {
      ...fields,
      status: args.status ?? args.manifest.status,
      owner_id: args.ownerId,
      team_id: args.teamId,
      registry_id: args.registryId ?? null,
      external_id: args.externalId ?? null,
      usage_count: 0,
      created_at: args.createdAt ?? now,
      updated_at: args.updatedAt ?? now,
      revision: 1,
    };
  }

  private insertVersion(args: {
    templateId: string;
    version: string;
    source: TemplateSourceDescriptor | Record<string, unknown>;
    manifest: TemplateManifest;
    archiveId: string;
    changelog?: string;
    createdBy?: string | null;
    sha256?: string;
    sizeBytes?: number;
    fileCount: number;
    publishedAt?: string;
  }): TemplateVersionRow {
    const now = args.publishedAt ?? studioTemplateNow();
    const row: TemplateVersionRow = {
      id: randomUUID(),
      template_id: args.templateId,
      version: args.version,
      changelog: args.changelog ?? null,
      source_type: String(args.source['sourceType'] ?? args.manifest.sourceType),
      source_json: JSON.stringify(args.source),
      manifest_json: JSON.stringify(args.manifest),
      archive_id: args.archiveId,
      sha256: args.sha256 ?? null,
      size_bytes: args.sizeBytes ?? null,
      file_count: args.fileCount,
      created_by: args.createdBy ?? null,
      published_at: now,
      created_at: now,
    };
    this.store.insertVersion(row);
    return row;
  }

  private uploadMetaFromBody(
    body: TemplateUploadBody | (TemplateUploadQuery & Record<string, unknown>),
  ): {
    id?: string;
    name?: string;
    description?: string;
    version?: string;
    projectType?: string;
    visibility?: TemplateVisibility;
    teamId?: string;
    tags?: string[];
    category?: string;
    changelog?: string;
  } {
    let tags: string[] | undefined;
    if (Array.isArray(body.tags)) tags = body.tags;
    else if (typeof body.tags === 'string' && body.tags.trim()) {
      tags = body.tags
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
    }
    return {
      ...(body.id ? { id: body.id } : {}),
      ...(body.name ? { name: body.name } : {}),
      ...(body.description !== undefined ? { description: body.description } : {}),
      ...(body.version ? { version: body.version } : {}),
      ...(body.projectType ? { projectType: body.projectType } : {}),
      ...(body.visibility ? { visibility: body.visibility } : {}),
      ...(body.teamId ? { teamId: body.teamId } : {}),
      ...(tags ? { tags } : {}),
      ...(body.category ? { category: body.category } : {}),
      ...(body.changelog ? { changelog: body.changelog } : {}),
    };
  }

  /** 上传 ZIP（缺失 template.json 时自动探测）→ 创建模板与首个版本。 */
  async uploadZip(
    bodyInput: TemplateUploadBody | (TemplateUploadQuery & Record<string, unknown>),
    actorInput: ProjectActor | null,
    rawZip?: Buffer,
  ): Promise<{
    template: MarketTemplateDetail;
    filteredFiles: string[];
    warnings: string[];
    version: string;
  }> {
    const actor = this.requireActor(actorInput);
    const meta = this.uploadMetaFromBody(bodyInput);
    let buffer: Buffer;
    let fileName = 'template.zip';
    if (rawZip) {
      buffer = rawZip;
      fileName = ('fileName' in bodyInput ? bodyInput.fileName : undefined) ?? 'template.zip';
    } else {
      const body = TemplateUploadBodySchema.parse(bodyInput);
      buffer = decodeBase64Content(body.contentBase64);
      fileName = body.fileName ?? 'template.zip';
    }
    if (buffer.length > this.limits.maxArchiveBytes) {
      throw new StudioTemplateError('ARCHIVE_TOO_LARGE', 'ZIP 文件超过上传大小上限');
    }
    const parsed = await this.parseUploadBuffer(buffer);
    const preferredName = meta.name ?? fileName.replace(/\.zip$/i, '');
    const id = this.allocateTemplateId(meta.id ?? preferredName, meta.id);
    const visibility = meta.visibility ?? 'private';
    const teamId = this.resolveTeamId(actor, meta.teamId, visibility);
    const built = buildTemplateManifestFromFiles(parsed.files, {
      id,
      ...(meta.name ? { name: meta.name } : {}),
      ...(meta.description !== undefined ? { description: meta.description } : {}),
      ...(meta.version ? { version: meta.version } : {}),
      ...(meta.projectType ? { projectType: meta.projectType as TemplateManifest['projectType'] } : {}),
      visibility,
      sourceType: 'upload_zip',
      ...(meta.tags ? { tags: meta.tags } : {}),
      ...(meta.category ? { category: meta.category } : {}),
    });
    const manifest: TemplateManifest = { ...built.manifest, visibility };
    const archiveId = this.storeArchive(built.templateFiles);
    const sha256 = sha256Hex(buffer);
    const now = studioTemplateNow();
    const row = this.buildRowFromManifest({
      manifest,
      ownerId: actor.actorId,
      teamId,
      status: 'published',
      createdAt: now,
      updatedAt: now,
    });
    this.store.insertTemplate(row);
    this.insertVersion({
      templateId: id,
      version: manifest.version,
      source: {
        sourceType: 'upload_zip',
        archiveId,
        fileName,
        sha256,
        sizeBytes: buffer.length,
      },
      manifest,
      archiveId,
      ...(meta.changelog ? { changelog: meta.changelog } : {}),
      createdBy: actor.actorId,
      sha256,
      sizeBytes: buffer.length,
      fileCount: built.templateFiles.size,
    });
    const warnings: string[] = [];
    if (parsed.filtered.length > 0) {
      warnings.push(`已自动过滤 ${parsed.filtered.length} 个敏感/忽略文件`);
    }
    if (!built.hasManifestFile) {
      warnings.push('未检测到 template.json，已根据项目文件自动生成模板清单');
    }
    return {
      template: this.rowToDetail(this.store.getTemplate(id)!),
      filteredFiles: parsed.filtered,
      warnings,
      version: manifest.version,
    };
  }

  /** 将现有 Studio 项目或本地目录另存为模板（自动剥离 node_modules/.git/.env/密钥）。 */
  async fromProject(
    bodyInput: TemplateFromProjectBody,
    actorInput: ProjectActor | null,
  ): Promise<{
    template: MarketTemplateDetail;
    filteredFiles: string[];
    warnings: string[];
    version: string;
  }> {
    const actor = this.requireActor(actorInput);
    const body = TemplateFromProjectBodySchema.parse(bodyInput);
    let dirPath: string;
    let sourceProjectId: string | undefined;
    const requestedProjectId = body.sourceProjectId ?? body.studioProjectId ?? body.projectId;
    const requestedSourcePath = body.sourcePath ?? body.dirPath ?? body.path;
    if (requestedProjectId) {
      sourceProjectId = requestedProjectId;
      const projectRow = this.sqlite
        .prepare('SELECT workspace_path AS workspacePath, team_id AS teamId FROM studio_projects WHERE id = ?')
        .get(requestedProjectId) as { workspacePath: string; teamId: string | null } | undefined;
      if (!projectRow) {
        if (requestedSourcePath) {
          // 本地最近项目可能尚未注册到 studio_projects（仅前端本地缓存），回退到 sourcePath。
          sourceProjectId = undefined;
          dirPath = resolve(requestedSourcePath);
        } else {
          throw new StudioTemplateError('NOT_FOUND', `未找到 Studio 项目：${requestedProjectId}`);
        }
      } else {
        if (projectRow.teamId && !actor.admin && !this.teamSet(actor).has(projectRow.teamId)) {
          throw new StudioTemplateError('FORBIDDEN', '无权导出该团队项目为模板');
        }
        dirPath = projectRow.workspacePath;
      }
    } else if (requestedSourcePath) {
      dirPath = resolve(requestedSourcePath);
    } else {
      throw new StudioTemplateError('VALIDATION_ERROR', '必须提供 sourceProjectId 或 sourcePath');
    }
    if (!existsSync(dirPath)) {
      throw new StudioTemplateError('NOT_FOUND', `本地项目目录不存在：${dirPath}`);
    }
    let parsed: ParsedZipResult;
    try {
      parsed = readLocalTemplateDirectory(dirPath, this.limits);
    } catch (error) {
      throw this.mapArchiveError(error);
    }
    const preferredName = body.name ?? basename(dirPath) ?? 'project-template';
    const id = this.allocateTemplateId(body.id ?? preferredName, body.id);
    const visibility = body.visibility ?? 'private';
    const teamId = this.resolveTeamId(actor, body.teamId, visibility);
    const built = buildTemplateManifestFromFiles(parsed.files, {
      id,
      name: body.name ?? basename(dirPath),
      ...(body.description !== undefined ? { description: body.description } : {}),
      ...(body.version ? { version: body.version } : {}),
      ...(body.projectType ? { projectType: body.projectType } : {}),
      visibility,
      sourceType: 'local_project',
      ...(body.tags ? { tags: body.tags } : {}),
      ...(body.category ? { category: body.category } : {}),
    });
    const manifest: TemplateManifest = { ...built.manifest, visibility };
    const archiveId = this.storeArchive(built.templateFiles);
    const now = studioTemplateNow();
    const row = this.buildRowFromManifest({
      manifest,
      ownerId: actor.actorId,
      teamId,
      status: 'published',
      createdAt: now,
      updatedAt: now,
    });
    this.store.insertTemplate(row);
    this.insertVersion({
      templateId: id,
      version: manifest.version,
      source: {
        sourceType: 'local_project',
        ...(sourceProjectId ? { sourceProjectId } : {}),
      },
      manifest,
      archiveId,
      ...(body.changelog ? { changelog: body.changelog } : {}),
      createdBy: actor.actorId,
      sizeBytes: [...built.templateFiles.values()].reduce((sum, item) => sum + item.length, 0),
      fileCount: built.templateFiles.size,
    });
    return {
      template: this.rowToDetail(this.store.getTemplate(id)!),
      filteredFiles: parsed.filtered,
      warnings:
        parsed.filtered.length > 0
          ? [`已自动剥离 ${parsed.filtered.length} 个敏感/忽略文件（node_modules/.git/.env/私钥等）`]
          : [],
      version: manifest.version,
    };
  }

  private async materializeGit(input: { repoUrl: string; ref?: string; subdir?: string }): Promise<GitRepoFilesResult> {
    if (this.gitCloneRunner) return this.gitCloneRunner(input);
    return collectGitRepoFiles(input);
  }

  /** 登记 GitHub / Gitee / 自建 Git 仓库模板（支持子目录与分支/Tag）。 */
  async fromGit(
    bodyInput: TemplateFromGitBody,
    actorInput: ProjectActor | null,
  ): Promise<{
    template: MarketTemplateDetail;
    filteredFiles: string[];
    warnings: string[];
    version: string;
  }> {
    const actor = this.requireActor(actorInput);
    const body = TemplateFromGitBodySchema.parse(bodyInput);
    const repoUrl = body.repoUrl ?? body.url;
    if (!repoUrl) {
      throw new StudioTemplateError('VALIDATION_ERROR', '必须提供 repoUrl（或别名 url）');
    }
    const gitRef = body.ref ?? body.branch ?? body.tag;
    const gitSubdir = body.subdir ?? body.dir;
    let repoFiles: GitRepoFilesResult;
    try {
      repoFiles = await this.materializeGit({
        repoUrl,
        ...(gitRef ? { ref: gitRef } : {}),
        ...(gitSubdir ? { subdir: gitSubdir } : {}),
      });
    } catch (error) {
      if (error instanceof StudioTemplateError) throw error;
      if (error instanceof TemplateArchiveError) throw this.mapArchiveError(error);
      throw new StudioTemplateError(
        'UPSTREAM_ERROR',
        error instanceof Error ? error.message : 'Git 仓库读取失败',
      );
    }
    const preferredName =
      body.name ??
      basename(gitSubdir ?? repoUrl.replace(/\.git$/i, '').replace(/\/+$/, '')) ??
      'git-template';
    const id = this.allocateTemplateId(body.id ?? preferredName, body.id);
    const visibility = body.visibility ?? 'private';
    const teamId = this.resolveTeamId(actor, body.teamId, visibility);
    const built = buildTemplateManifestFromFiles(repoFiles.files, {
      id,
      name: body.name ?? preferredName.replace(/[-_]+/g, ' '),
      ...(body.description !== undefined ? { description: body.description } : {}),
      ...(body.version ? { version: body.version } : {}),
      ...(body.projectType ? { projectType: body.projectType } : {}),
      visibility,
      sourceType: 'git_repo',
      ...(body.tags ? { tags: body.tags } : {}),
      ...(body.category ? { category: body.category } : {}),
    });
    const manifest: TemplateManifest = { ...built.manifest, visibility };
    const archiveId = this.storeArchive(built.templateFiles);
    const now = studioTemplateNow();
    const row = this.buildRowFromManifest({
      manifest,
      ownerId: actor.actorId,
      teamId,
      status: 'published',
      createdAt: now,
      updatedAt: now,
    });
    this.store.insertTemplate(row);
    this.insertVersion({
      templateId: id,
      version: manifest.version,
      source: {
        sourceType: 'git_repo',
        repoUrl,
        ...(gitRef ? { ref: gitRef } : {}),
        ...(gitSubdir ? { subdir: gitSubdir } : {}),
      },
      manifest,
      archiveId,
      ...(body.changelog ? { changelog: body.changelog } : {}),
      createdBy: actor.actorId,
      sizeBytes: [...built.templateFiles.values()].reduce((sum, item) => sum + item.length, 0),
      fileCount: built.templateFiles.size,
    });
    return {
      template: this.rowToDetail(this.store.getTemplate(id)!),
      filteredFiles: repoFiles.filtered,
      warnings:
        repoFiles.filtered.length > 0
          ? [`已自动过滤 ${repoFiles.filtered.length} 个敏感/忽略文件`]
          : [],
      version: manifest.version,
    };
  }

  // ─────────────────────────── 管理 / 版本 ───────────────────────────

  async updateTemplate(
    idInput: string,
    bodyInput: TemplatePatchBody,
    actorInput: ProjectActor | null,
  ): Promise<MarketTemplateDetail> {
    const actor = this.requireActor(actorInput);
    const id = StudioSlugSchema.parse(idInput);
    const body = TemplatePatchBodySchema.parse(bodyInput);
    const row = this.store.getTemplate(id);
    const builtin = getBuiltinTemplate(id);

    if ((row && row.source_type === 'builtin') || (!row && builtin)) {
      if (!actor.admin) {
        throw new StudioTemplateError('FORBIDDEN', '官方内置模板仅管理员可禁用');
      }
      const disallowedKeys = Object.keys(body).filter((key) => key !== 'status');
      if (disallowedKeys.length > 0) {
        throw new StudioTemplateError('FORBIDDEN', '官方内置模板仅允许禁用/启用，不允许修改元数据');
      }
      if (!body.status || (body.status !== 'disabled' && body.status !== 'published')) {
        throw new StudioTemplateError('VALIDATION_ERROR', '官方内置模板仅支持 status=disabled 或 status=published');
      }
      const manifest = builtin
        ? { ...builtin.manifest, status: body.status }
        : { ...this.rowToManifest(row!), status: body.status };
      const now = studioTemplateNow();
      if (row) {
        this.store.updateTemplate(id, {
          status: body.status,
          manifest_json: JSON.stringify(manifest),
        });
      } else {
        this.store.insertTemplate(
          this.buildRowFromManifest({
            manifest,
            ownerId: null,
            teamId: null,
            status: body.status,
            createdAt: now,
            updatedAt: now,
          }),
        );
      }
      return this.getTemplateDetail(id, actor);
    }

    if (!row) throw new StudioTemplateError('NOT_FOUND', `未找到模板：${id}`);
    if (!this.canManageRow(row, actor)) {
      throw new StudioTemplateError('FORBIDDEN', '仅模板所有者或管理员可修改模板');
    }
    const nextVisibility = body.visibility ?? row.visibility;
    const nextTeamId = body.teamId !== undefined ? body.teamId : row.team_id;
    if (nextVisibility === 'team' && !nextTeamId) {
      throw new StudioTemplateError('VALIDATION_ERROR', 'team 可见性必须绑定团队 teamId');
    }
    if (body.teamId !== undefined && body.teamId !== row.team_id) {
      this.resolveTeamId(actor, body.teamId, nextVisibility);
    }
    const currentManifest = this.rowToManifest(row);
    const nextManifest = TemplateManifestSchema.parse({
      ...currentManifest,
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.description !== undefined ? { description: body.description } : {}),
      ...(body.visibility !== undefined ? { visibility: body.visibility } : {}),
      ...(body.status !== undefined ? { status: body.status } : {}),
      ...(body.projectType !== undefined ? { projectType: body.projectType } : {}),
      ...(body.tags !== undefined ? { tags: body.tags } : {}),
      ...(body.category !== undefined ? { category: body.category ?? undefined } : {}),
    });
    this.store.updateTemplate(id, {
      name: nextManifest.name,
      description: nextManifest.description,
      visibility: nextVisibility,
      status: nextManifest.status,
      team_id: nextTeamId,
      project_type: nextManifest.projectType,
      category: nextManifest.category ?? null,
      tags_json: JSON.stringify(nextManifest.tags),
      manifest_json: JSON.stringify(nextManifest),
    });
    return this.getTemplateDetail(id, actor);
  }

  async deleteTemplate(
    idInput: string,
    actorInput: ProjectActor | null,
  ): Promise<{ ok: true; id: string; disabled?: boolean; deleted?: boolean }> {
    const actor = this.requireActor(actorInput);
    const id = StudioSlugSchema.parse(idInput);
    const row = this.store.getTemplate(id);
    const builtin = getBuiltinTemplate(id);
    if ((row && row.source_type === 'builtin') || (!row && builtin)) {
      if (!actor.admin) {
        throw new StudioTemplateError('FORBIDDEN', '官方内置模板仅管理员可禁用');
      }
      const now = studioTemplateNow();
      if (row) {
        const manifest = { ...this.rowToManifest(row), status: 'disabled' as const };
        this.store.updateTemplate(id, { status: 'disabled', manifest_json: JSON.stringify(manifest) });
      } else if (builtin) {
        this.store.insertTemplate(
          this.buildRowFromManifest({
            manifest: { ...builtin.manifest, status: 'disabled' },
            ownerId: null,
            teamId: null,
            status: 'disabled',
            createdAt: now,
            updatedAt: now,
          }),
        );
      }
      return { ok: true, id, disabled: true };
    }
    if (!row) throw new StudioTemplateError('NOT_FOUND', `未找到模板：${id}`);
    if (!this.canManageRow(row, actor)) {
      throw new StudioTemplateError('FORBIDDEN', '仅模板所有者或管理员可删除模板');
    }
    const versions = this.store.listVersions(id);
    this.store.deleteTemplate(id);
    for (const ver of versions) this.deleteArchive(ver.archive_id);
    return { ok: true, id, deleted: true };
  }

  private async downloadZip(
    url: string,
    expectedSha256?: string,
  ): Promise<{ files: Map<string, Buffer>; filtered: string[]; sha256: string; sizeBytes: number }> {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      throw new StudioTemplateError('VALIDATION_ERROR', `下载地址非法：${url}`);
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new StudioTemplateError('VALIDATION_ERROR', `下载地址仅支持 http/https：${url}`);
    }
    let response: Response;
    try {
      response = await this.fetchImpl(parsedUrl.toString(), {
        method: 'GET',
        redirect: 'follow',
        signal: AbortSignal.timeout(30_000),
        headers: { accept: 'application/zip, application/octet-stream, */*' },
      });
    } catch (error) {
      throw new StudioTemplateError(
        'UPSTREAM_ERROR',
        `下载远程模板包失败：${sanitizeUrlForMessageparsed(parsedUrl)} ${error instanceof Error ? error.message : ''}`.trim(),
      );
    }
    if (!response.ok) {
      throw new StudioTemplateError('UPSTREAM_ERROR', `下载远程模板包失败（HTTP ${response.status}）`);
    }
    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    if (buffer.length > this.limits.maxArchiveBytes) {
      throw new StudioTemplateError('ARCHIVE_TOO_LARGE', '远程模板 ZIP 超过大小上限');
    }
    const actualSha = sha256Hex(buffer);
    if (expectedSha256 && expectedSha256.toLowerCase() !== actualSha) {
      throw new StudioTemplateError('UPSTREAM_ERROR', '远程模板包 sha256 校验不匹配');
    }
    let parsed: ParsedZipResult;
    try {
      parsed = await parseZipArchive(buffer, this.limits);
    } catch (error) {
      throw this.mapArchiveError(error);
    }
    const stripped = stripCommonRoot(parsed.files);
    return {
      files: stripped.files,
      filtered: parsed.filtered,
      sha256: actualSha,
      sizeBytes: buffer.length,
    };
  }

  private async addVersionFromSource(
    row: TemplateRow,
    source: TemplateSourceDescriptor,
  ): Promise<{
    files: Map<string, Buffer>;
    filtered: string[];
    sourceJson: Record<string, unknown>;
    archiveId?: string;
    sha256?: string;
    sizeBytes?: number;
  }> {
    if (source.sourceType === 'upload_zip') {
      const archivePath = this.archivePath(source.archiveId);
      if (!existsSync(archivePath)) {
        throw new StudioTemplateError('NOT_FOUND', `未找到上传归档：${source.archiveId}`);
      }
      const files = this.readArchive(source.archiveId);
      return {
        files,
        filtered: [],
        sourceJson: { ...source },
        archiveId: source.archiveId,
        ...(source.sha256 ? { sha256: source.sha256 } : {}),
        ...(source.sizeBytes !== undefined ? { sizeBytes: source.sizeBytes } : {}),
      };
    }
    if (source.sourceType === 'local_project') {
      let dirPath: string | undefined;
      if (source.sourceProjectId) {
        const projectRow = this.sqlite
          .prepare('SELECT workspace_path AS workspacePath FROM studio_projects WHERE id = ?')
          .get(source.sourceProjectId) as { workspacePath: string } | undefined;
        if (!projectRow) throw new StudioTemplateError('NOT_FOUND', `未找到 Studio 项目：${source.sourceProjectId}`);
        dirPath = projectRow.workspacePath;
      } else if (source.sourcePath) {
        dirPath = resolve(source.sourcePath);
      }
      if (!dirPath || !existsSync(dirPath)) {
        throw new StudioTemplateError('NOT_FOUND', '本地模板源目录不存在');
      }
      const parsed = readLocalTemplateDirectory(dirPath, this.limits);
      const archiveId = this.storeArchive(parsed.files);
      return {
        files: parsed.files,
        filtered: parsed.filtered,
        sourceJson: {
          sourceType: 'local_project',
          ...(source.sourceProjectId ? { sourceProjectId: source.sourceProjectId } : {}),
        },
        archiveId,
        sizeBytes: [...parsed.files.values()].reduce((sum, item) => sum + item.length, 0),
      };
    }
    if (source.sourceType === 'git_repo') {
      const repoFiles = await this.materializeGit({
        repoUrl: source.repoUrl,
        ...(source.ref ? { ref: source.ref } : {}),
        ...(source.subdir ? { subdir: source.subdir } : {}),
      });
      const archiveId = this.storeArchive(repoFiles.files);
      return {
        files: repoFiles.files,
        filtered: repoFiles.filtered,
        sourceJson: { ...source },
        archiveId,
        sizeBytes: [...repoFiles.files.values()].reduce((sum, item) => sum + item.length, 0),
      };
    }
    // registry_remote
    if (source.sourceType !== 'registry_remote') {
      throw new StudioTemplateError('VALIDATION_ERROR', `不支持的模板来源类型：${source.sourceType}`);
    }
    const templateUrl = source.templateUrl;
    if (!templateUrl) {
      const registry = this.store.getRegistry(source.registryId);
      if (!registry) throw new StudioTemplateError('NOT_FOUND', `未找到模板市场源：${source.registryId}`);
      const index = await this.fetchRegistryIndex(registry.url);
      const entry = index.templates.find((item) => item.id === row.external_id);
      if (!entry) throw new StudioTemplateError('NOT_FOUND', '远程市场索引中未找到对应模板条目');
      const materialized = await this.materializeRegistryEntry(entry, registry);
      const archiveId = this.storeArchive(materialized.files);
      return {
        files: materialized.files,
        filtered: materialized.filtered,
        sourceJson: materialized.sourceJson,
        archiveId,
        sha256: materialized.sha256,
        sizeBytes: materialized.sizeBytes,
      };
    }
    const downloaded = await this.downloadZip(templateUrl, source.sha256);
    const archiveId = this.storeArchive(downloaded.files);
    return {
      files: downloaded.files,
      filtered: downloaded.filtered,
      sourceJson: { ...source },
      archiveId,
      sha256: downloaded.sha256,
      sizeBytes: downloaded.sizeBytes,
    };
  }

  async addVersion(
    templateIdInput: string,
    bodyInput: TemplateVersionBody,
    actorInput: ProjectActor | null,
  ): Promise<{ template: MarketTemplateDetail; version: string; filteredFiles: string[] }> {
    const actor = this.requireActor(actorInput);
    const templateId = StudioSlugSchema.parse(templateIdInput);
    const body = TemplateVersionBodySchema.parse(bodyInput);
    const row = this.store.getTemplate(templateId);
    if (!row) {
      const builtin = getBuiltinTemplate(templateId);
      if (builtin) {
        throw new StudioTemplateError('FORBIDDEN', '官方内置模板版本由官方维护，不支持用户新增版本');
      }
      throw new StudioTemplateError('NOT_FOUND', `未找到模板：${templateId}`);
    }
    if (row.source_type === 'builtin') {
      throw new StudioTemplateError('FORBIDDEN', '官方内置模板版本由官方维护，不支持用户新增版本');
    }
    if (!this.canManageRow(row, actor)) {
      throw new StudioTemplateError('FORBIDDEN', '仅模板所有者或管理员可上传新版本');
    }
    const version = body.version ?? nextPatchVersion(row.version);
    const semver = SemverSchema.safeParse(version);
    if (!semver.success) {
      throw new StudioTemplateError('VALIDATION_ERROR', 'version 必须符合 SemVer 规范（如 1.2.0）');
    }
    if (this.store.getVersion(templateId, version)) {
      throw new StudioTemplateError('CONFLICT', `模板版本 ${version} 已存在`);
    }

    let files: Map<string, Buffer>;
    let filtered: string[] = [];
    let sourceType: TemplateSourceType;
    let sourceJson: Record<string, unknown>;
    let archiveId: string;
    let sha256: string | undefined;
    let sizeBytes: number | undefined;

    if (body.contentBase64) {
      const buffer = decodeBase64Content(body.contentBase64);
      if (buffer.length > this.limits.maxArchiveBytes) {
        throw new StudioTemplateError('ARCHIVE_TOO_LARGE', 'ZIP 文件超过上传大小上限');
      }
      let parsed: ParsedZipResult;
      try {
        parsed = await this.parseUploadBuffer(buffer);
      } catch (error) {
        throw this.mapArchiveError(error);
      }
      files = parsed.files;
      filtered = parsed.filtered;
      sourceType = 'upload_zip';
      archiveId = this.storeArchive(files);
      sha256 = sha256Hex(buffer);
      sizeBytes = buffer.length;
      sourceJson = {
        sourceType: 'upload_zip',
        archiveId,
        fileName: body.fileName ?? 'template.zip',
        sha256,
        sizeBytes,
      };
    } else if (body.source) {
      const source = body.source;
      if (source.sourceType === 'builtin') {
        throw new StudioTemplateError('VALIDATION_ERROR', '用户模板版本不能引用 builtin 来源');
      }
      try {
        const materialized = await this.addVersionFromSource(row, source);
        files = materialized.files;
        filtered = materialized.filtered;
        sourceType = source.sourceType;
        sourceJson = materialized.sourceJson;
        archiveId = materialized.archiveId ?? this.storeArchive(files);
        sha256 = materialized.sha256;
        sizeBytes = materialized.sizeBytes;
      } catch (error) {
        if (error instanceof TemplateArchiveError) throw this.mapArchiveError(error);
        throw error;
      }
    } else {
      throw new StudioTemplateError('VALIDATION_ERROR', '必须提供 contentBase64 或 source');
    }

    const built = buildTemplateManifestFromFiles(files, {
      id: templateId,
      name: body.name ?? row.name,
      ...(body.description !== undefined ? { description: body.description } : { description: row.description }),
      version,
      ...(row.project_type ? { projectType: row.project_type as TemplateManifest['projectType'] } : {}),
      visibility: row.visibility as TemplateVisibility,
      sourceType,
      ...(body.tags ? { tags: body.tags } : { tags: parseJson<string[]>(row.tags_json, []) }),
      ...(body.category ? { category: body.category } : row.category ? { category: row.category } : {}),
    });
    const manifest: TemplateManifest = { ...built.manifest, visibility: row.visibility as TemplateVisibility };
    this.insertVersion({
      templateId,
      version,
      source: sourceJson,
      manifest,
      archiveId,
      ...(body.changelog ? { changelog: body.changelog } : {}),
      createdBy: actor.actorId,
      ...(sha256 ? { sha256 } : {}),
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      fileCount: built.templateFiles.size,
    });
    const fields = manifestToRecordFields(manifest);
    this.store.updateTemplate(templateId, {
      name: fields.name,
      description: fields.description,
      version: fields.version,
      project_type: fields.project_type,
      platforms_json: fields.platforms_json,
      adapter: fields.adapter,
      preview_kind: fields.preview_kind,
      category: fields.category,
      tags_json: fields.tags_json,
      author_json: fields.author_json,
      license: fields.license,
      homepage: fields.homepage,
      preview_image: fields.preview_image,
      supports_design_preset: fields.supports_design_preset,
      default_design_preset_id: fields.default_design_preset_id,
      variables_json: fields.variables_json,
      files_root: fields.files_root,
      ignore_patterns_json: fields.ignore_patterns_json,
      post_scaffold_commands_json: fields.post_scaffold_commands_json,
      declarations_json: fields.declarations_json,
      min_node_version: fields.min_node_version,
      manifest_json: fields.manifest_json,
    });
    return {
      template: this.rowToDetail(this.store.getTemplate(templateId)!),
      version,
      filteredFiles: filtered,
    };
  }

  // ─────────────────────────── 市场源（registry.json） ───────────────────────────

  private async fetchRegistryIndex(url: string): Promise<ReturnType<typeof TemplateRegistryIndexSchema.parse>> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'GET',
        redirect: 'follow',
        signal: AbortSignal.timeout(20_000),
        headers: { accept: 'application/json' },
      });
    } catch (error) {
      throw new StudioTemplateError(
        'UPSTREAM_ERROR',
        `获取市场源索引失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!response.ok) {
      throw new StudioTemplateError('UPSTREAM_ERROR', `获取市场源索引失败（HTTP ${response.status}）`);
    }
    const text = await response.text();
    if (text.length > 5 * 1024 * 1024) {
      throw new StudioTemplateError('UPSTREAM_ERROR', '市场源索引文件过大');
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new StudioTemplateError('UPSTREAM_ERROR', '市场源索引不是合法 JSON');
    }
    // 外部 registry.json 常使用相对下载地址（如 ./files/demo.zip）；在 Zod 校验前基于 registry.json 地址归一为绝对 URL。
    const normalizeEntryUrls = (entry: unknown): unknown => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
      const copy: Record<string, unknown> = { ...(entry as Record<string, unknown>) };
      for (const key of ['downloadUrl', 'manifestUrl', 'homepage', 'previewImage']) {
        const value = copy[key];
        if (typeof value === 'string' && value.trim() && !/^https?:\/\//i.test(value)) {
          try {
            copy[key] = new URL(value, url).toString();
          } catch {
            // 保留原值，交由 Zod 报出可读校验错误
          }
        }
      }
      return copy;
    };
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const obj = raw as Record<string, unknown>;
      const normalized: Record<string, unknown> = { ...obj };
      for (const key of ['templates', 'items']) {
        if (Array.isArray(obj[key])) {
          normalized[key] = (obj[key] as unknown[]).map(normalizeEntryUrls);
        }
      }
      raw = normalized;
    }
    const parsed = TemplateRegistryIndexSchema.safeParse(raw);
    if (!parsed.success) {
      throw new StudioTemplateError(
        'VALIDATION_ERROR',
        `registry.json 校验失败：${parsed.error.issues
          .slice(0, 8)
          .map((issue) => `${issue.path.join('.') || 'index'}: ${issue.message}`)
          .join('; ')}`,
      );
    }
    return parsed.data;
  }

  private async materializeRegistryEntry(
    entry: TemplateRegistryEntry,
    registry: RegistryRow,
  ): Promise<{
    files: Map<string, Buffer>;
    filtered: string[];
    sourceJson: Record<string, unknown>;
    sha256?: string;
    sizeBytes?: number;
  }> {
    const base: Record<string, unknown> = {
      sourceType: 'registry_remote',
      registryId: registry.id,
      registryUrl: registry.url,
    };
    if (entry.downloadUrl) {
      const templateUrl = new URL(entry.downloadUrl, registry.url).toString();
      const downloaded = await this.downloadZip(templateUrl, entry.sha256);
      return {
        files: downloaded.files,
        filtered: downloaded.filtered,
        sourceJson: { ...base, templateUrl, ...(entry.sha256 ? { sha256: entry.sha256 } : {}) },
        ...(entry.sha256 ? { sha256: entry.sha256 } : {}),
        sizeBytes: downloaded.sizeBytes,
      };
    }
    if (entry.gitRepo) {
      const repoFiles = await this.materializeGit({
        repoUrl: entry.gitRepo.url,
        ...(entry.gitRepo.ref ? { ref: entry.gitRepo.ref } : {}),
        ...(entry.gitRepo.subdir ? { subdir: entry.gitRepo.subdir } : {}),
      });
      return {
        files: repoFiles.files,
        filtered: repoFiles.filtered,
        sourceJson: { ...base },
        sizeBytes: [...repoFiles.files.values()].reduce((sum, item) => sum + item.length, 0),
      };
    }
    if (entry.manifestUrl) {
      const manifestUrl = new URL(entry.manifestUrl, registry.url).toString();
      let response: Response;
      try {
        response = await this.fetchImpl(manifestUrl, {
          method: 'GET',
          redirect: 'follow',
          signal: AbortSignal.timeout(20_000),
        });
      } catch (error) {
        throw new StudioTemplateError(
          'UPSTREAM_ERROR',
          `获取远程模板清单失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (!response.ok) {
        throw new StudioTemplateError('UPSTREAM_ERROR', `获取远程模板清单失败（HTTP ${response.status}）`);
      }
      const contentType = response.headers.get('content-type') ?? '';
      const body = Buffer.from(await response.arrayBuffer());
      if (/zip|octet-stream/i.test(contentType)) {
        let parsed: ParsedZipResult;
        try {
          parsed = await parseZipArchive(body, this.limits);
        } catch (error) {
          throw this.mapArchiveError(error);
        }
        const stripped = stripCommonRoot(parsed.files);
        return {
          files: stripped.files,
          filtered: parsed.filtered,
          sourceJson: { ...base, templateUrl: manifestUrl },
          sha256: sha256Hex(body),
          sizeBytes: body.length,
        };
      }
      let raw: unknown;
      try {
        raw = JSON.parse(body.toString('utf8'));
      } catch {
        throw new StudioTemplateError('UPSTREAM_ERROR', '远程模板清单不是合法 JSON/ZIP');
      }
      // 兼容 shadcn registry item：{ files: [{ path, content }] }
      const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
      const rawFiles = Array.isArray(obj?.['files']) ? (obj['files'] as unknown[]) : null;
      if (!rawFiles) {
        throw new StudioTemplateError('UPSTREAM_ERROR', '远程模板清单缺少 files[].content（shadcn 风格）或 ZIP 包');
      }
      const files = new Map<string, Buffer>();
      const filtered: string[] = [];
      let total = 0;
      for (const item of rawFiles) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const fileObj = item as Record<string, unknown>;
        if (typeof fileObj['path'] !== 'string' || typeof fileObj['content'] !== 'string') continue;
        const relativePath = validateTemplatePath(fileObj['path']);
        if (isIgnoredTemplatePath(relativePath)) {
          filtered.push(relativePath);
          continue;
        }
        const content = Buffer.from(fileObj['content'], 'utf8');
        if (content.length > this.limits.maxFileBytes) {
          throw new StudioTemplateError('ARCHIVE_TOO_LARGE', `远程模板文件超过大小上限：${relativePath}`);
        }
        if (isSensitiveTemplatePath(relativePath, content)) {
          filtered.push(relativePath);
          continue;
        }
        total += content.length;
        if (total > this.limits.maxTotalBytes) {
          throw new StudioTemplateError('ARCHIVE_TOO_LARGE', '远程模板文件总大小超过上限');
        }
        files.set(relativePath, content);
      }
      if (files.size === 0) {
        throw new StudioTemplateError('UPSTREAM_ERROR', '远程模板清单未包含可用文件');
      }
      return {
        files,
        filtered,
        sourceJson: { ...base, templateUrl: manifestUrl },
        sizeBytes: total,
      };
    }
    throw new StudioTemplateError('UPSTREAM_ERROR', `市场模板 "${entry.id}" 缺少可下载的模板包`);
  }

  private registryToItem(row: RegistryRow, actor: ProjectActor | null) {
    return {
      id: row.id,
      name: row.name,
      url: row.url,
      description: row.description ?? '',
      homepage: row.homepage,
      visibility: row.visibility,
      ownerId: row.owner_id,
      teamId: row.team_id,
      enabled: row.enabled === 1,
      lastSyncedAt: row.last_synced_at,
      lastSyncStatus: row.last_sync_status,
      lastSyncError: row.last_sync_error,
      templateCount: row.template_count,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      canManage: actor ? this.canManageRow(row, actor) : false,
    };
  }

  async listRegistries(actor: ProjectActor | null = null) {
    const rows = this.store.listRegistries().filter((row) => this.canReadRow(row, actor));
    return { items: rows.map((row) => this.registryToItem(row, actor)), total: rows.length };
  }

  async createRegistry(bodyInput: RegistryCreateBody, actorInput: ProjectActor | null) {
    const actor = this.requireActor(actorInput);
    const body = RegistryCreateBodySchema.parse(bodyInput);
    const visibility = body.visibility ?? (body.teamId ? 'team' : 'private');
    const teamId = this.resolveTeamId(actor, body.teamId, visibility);
    const now = studioTemplateNow();
    const id = `reg-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    let defaultName = id;
    try {
      defaultName = new URL(body.url).hostname;
    } catch {
      // 保持 id 兜底
    }
    const row: RegistryRow = {
      id,
      name: body.name ?? defaultName,
      url: body.url,
      description: body.description ?? null,
      homepage: body.homepage ?? null,
      visibility,
      owner_id: actor.actorId,
      team_id: teamId,
      enabled: 1,
      last_synced_at: null,
      last_sync_status: null,
      last_sync_error: null,
      template_count: 0,
      created_at: now,
      updated_at: now,
    };
    this.store.insertRegistry(row);
    return this.registryToItem(row, actor);
  }

  async deleteRegistry(idInput: string, actorInput: ProjectActor | null) {
    const actor = this.requireActor(actorInput);
    const id = idInput.trim();
    const row = this.store.getRegistry(id);
    if (!row) throw new StudioTemplateError('NOT_FOUND', `未找到模板市场源：${id}`);
    if (!this.canManageRow(row, actor)) {
      throw new StudioTemplateError('FORBIDDEN', '仅市场源所有者或管理员可删除');
    }
    const templates = this.store.listTemplates().filter((item) => item.registry_id === id);
    for (const template of templates) {
      const versions = this.store.listVersions(template.id);
      this.store.deleteTemplate(template.id);
      for (const ver of versions) this.deleteArchive(ver.archive_id);
    }
    this.store.deleteRegistry(id);
    return { ok: true, id, deletedTemplates: templates.length };
  }

  async syncRegistry(idInput: string, actorInput: ProjectActor | null) {
    const actor = this.requireActor(actorInput);
    const id = idInput.trim();
    const row = this.store.getRegistry(id);
    if (!row) throw new StudioTemplateError('NOT_FOUND', `未找到模板市场源：${id}`);
    if (!this.canManageRow(row, actor)) {
      throw new StudioTemplateError('FORBIDDEN', '仅市场源所有者或管理员可同步');
    }
    let index: ReturnType<typeof TemplateRegistryIndexSchema.parse>;
    try {
      index = await this.fetchRegistryIndex(row.url);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.store.updateRegistry(id, {
        last_synced_at: studioTemplateNow(),
        last_sync_status: 'error',
        last_sync_error: message.slice(0, 1000),
      });
      throw error;
    }
    let synced = 0;
    let created = 0;
    let updated = 0;
    const failed: Array<{ id: string; error: string }> = [];

    for (const entry of index.templates) {
      try {
        const existing = this.store.findTemplateByExternal(id, entry.id);
        let templateId: string;
        if (existing) {
          templateId = existing.id;
        } else {
          let candidate = slugifyTemplateId(entry.id);
          if (getBuiltinTemplate(candidate) || this.store.getTemplate(candidate)) {
            const suffix = createHash('sha256').update(`${id}:${entry.id}`).digest('hex').slice(0, 6);
            candidate = `${candidate.slice(0, 44)}-${suffix}`;
          }
          templateId = candidate;
        }
        const materialized = await this.materializeRegistryEntry(entry, row);
        const archiveId = this.storeArchive(materialized.files);
        const visibility = row.visibility as TemplateVisibility;
        const author =
          typeof entry.author === 'string'
            ? { name: entry.author }
            : entry.author && typeof entry.author === 'object'
              ? entry.author
              : undefined;
        let previewImage = entry.previewImage;
        if (previewImage && !/^https?:\/\//i.test(previewImage)) {
          try {
            previewImage = new URL(previewImage, row.url).toString();
          } catch {
            // 保留原值
          }
        }
        const built = buildTemplateManifestFromFiles(materialized.files, {
          id: templateId,
          name: entry.name,
          description: entry.description,
          version: entry.version,
          projectType: entry.projectType,
          visibility,
          sourceType: 'registry_remote',
          tags: entry.tags,
          ...(entry.category ? { category: entry.category } : {}),
        });
        const mergedManifest = TemplateManifestSchema.parse({
          ...built.manifest,
          visibility,
          adapter: entry.adapter ?? built.manifest.adapter,
          previewKind: entry.previewKind ?? built.manifest.previewKind,
          platforms: entry.platforms ?? built.manifest.platforms,
          ...(entry.homepage ? { homepage: entry.homepage } : {}),
          ...(previewImage ? { previewImage } : {}),
          ...(author ? { author } : {}),
          ...(entry.declarations ? { declarations: entry.declarations } : {}),
        });
        const now = studioTemplateNow();
        const recordFields = manifestToRecordFields(mergedManifest);
        if (!existing) {
          this.store.insertTemplate(
            this.buildRowFromManifest({
              manifest: mergedManifest,
              ownerId: row.owner_id,
              teamId: row.team_id,
              registryId: id,
              externalId: entry.id,
              status: 'published',
              createdAt: now,
              updatedAt: now,
            }),
          );
          this.insertVersion({
            templateId,
            version: entry.version,
            source: materialized.sourceJson,
            manifest: mergedManifest,
            archiveId,
            createdBy: row.owner_id,
            ...(materialized.sha256 ? { sha256: materialized.sha256 } : {}),
            ...(materialized.sizeBytes !== undefined ? { sizeBytes: materialized.sizeBytes } : {}),
            fileCount: materialized.files.size,
          });
          created += 1;
        } else {
          const hadVersion = Boolean(this.store.getVersion(templateId, entry.version));
          if (!hadVersion) {
            this.insertVersion({
              templateId,
              version: entry.version,
              source: materialized.sourceJson,
              manifest: mergedManifest,
              archiveId,
              createdBy: row.owner_id,
              ...(materialized.sha256 ? { sha256: materialized.sha256 } : {}),
              ...(materialized.sizeBytes !== undefined ? { sizeBytes: materialized.sizeBytes } : {}),
              fileCount: materialized.files.size,
            });
          } else {
            // 同版本重复同步：清理新下载快照，保持已有版本归档引用不变。
            this.deleteArchive(archiveId);
          }
          this.store.updateTemplate(templateId, {
            ...recordFields,
            visibility,
            status: 'published',
            team_id: row.team_id,
            owner_id: row.owner_id,
            registry_id: id,
            external_id: entry.id,
            manifest_json: fieldsWithStatus(mergedManifest, 'published'),
          });
          updated += 1;
        }
        synced += 1;
      } catch (error) {
        failed.push({
          id: entry.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const status = failed.length === 0 ? 'ok' : synced > 0 ? 'partial' : 'error';
    const errorSummary =
      failed.length > 0
        ? failed
            .slice(0, 10)
            .map((item) => `${item.id}: ${item.error}`)
            .join('; ')
            .slice(0, 1000)
        : null;
    this.store.updateRegistry(id, {
      last_synced_at: studioTemplateNow(),
      last_sync_status: status,
      last_sync_error: errorSummary,
      template_count: synced,
    });
    const registry = this.store.getRegistry(id)!;
    return {
      registry: this.registryToItem(registry, actor),
      synced,
      created,
      updated,
      failed,
      total: index.templates.length,
    };
  }

  // ─────────────────────────── 自定义 DESIGN.md ───────────────────────────

  private presetRowToPreset(row: DesignPresetRow): DesignPreset {
    return DesignPresetSchema.parse({
      id: row.id,
      name: row.name,
      description: row.description,
      category: row.category,
      tags: parseJson(row.tags_json, []),
      themeMode: row.theme_mode,
      sourceType: row.source_type,
      visibility: row.visibility,
      palette: parseJson(row.palette_json, {}),
      typography: parseJson(row.typography_json, {}),
      previewSwatches: parseJson(row.preview_swatches_json, []),
      designMarkdown: row.design_markdown,
      ...(row.tailwind_theme_css ? { tailwindThemeCss: row.tailwind_theme_css } : {}),
      ...(row.author ? { author: row.author } : {}),
      version: row.version,
      ...(row.owner_id ? { ownerId: row.owner_id } : {}),
      ...(row.team_id ? { teamId: row.team_id } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  }

  listCustomDesignPresets(actor: ProjectActor | null = null): DesignPreset[] {
    return this.store
      .listDesignPresets()
      .filter((row) => this.canReadRow(row, actor))
      .map((row) => this.presetRowToPreset(row));
  }

  getCustomDesignPreset(id: string, actor: ProjectActor | null = null): DesignPreset | null {
    const row = this.store.getDesignPreset(id);
    if (!row) return null;
    if (!this.canReadRow(row, actor)) return null;
    return this.presetRowToPreset(row);
  }

  /** 供脚手架服务合并内置 + 自定义预设使用（带筛选）。 */
  listDesignPresetsForScaffold(
    filter: DesignPresetFilter = {},
    actor: ProjectActor | null = null,
    builtinFilter?: (presets: DesignPreset[]) => DesignPreset[],
  ): DesignPreset[] {
    const builtin = listBuiltinDesignPresets(filter);
    const custom = this.listCustomDesignPresets(actor);
    const keyword = filter.q?.trim().toLowerCase() ?? '';
    const filteredCustom = custom.filter((preset) => {
      if (filter.category && preset.category !== filter.category) return false;
      if (
        filter.themeMode &&
        filter.themeMode !== 'both' &&
        preset.themeMode !== 'both' &&
        preset.themeMode !== filter.themeMode
      ) {
        return false;
      }
      if (keyword) {
        const haystack = [preset.id, preset.name, preset.description, preset.category, ...preset.tags]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(keyword)) return false;
      }
      return true;
    });
    // custom presets 的 id 不能与内置冲突（创建时已校验）；这里直接拼接。
    return builtinFilter ? [...builtinFilter(builtin), ...filteredCustom] : [...builtin, ...filteredCustom];
  }

  async createDesignPreset(
    bodyInput: DesignPresetCreateBody,
    actorInput: ProjectActor | null,
  ): Promise<DesignPreset> {
    const actor = this.requireActor(actorInput);
    const body = DesignPresetCreateBodySchema.parse(bodyInput);
    let id: string;
    if (body.id) {
      if (getBuiltinDesignPreset(body.id) || this.store.getDesignPreset(body.id)) {
        throw new StudioTemplateError('CONFLICT', `视觉风格 ID "${body.id}" 已存在`);
      }
      id = body.id;
    } else {
      const base = `custom-${slugifyTemplateId(body.name)}`;
      let candidate = base.slice(0, 60);
      for (let attempt = 0; attempt < 8; attempt++) {
        if (!getBuiltinDesignPreset(candidate) && !this.store.getDesignPreset(candidate)) break;
        candidate = `${base.slice(0, 48)}-${randomBytes(2).toString('hex')}`;
      }
      id = candidate;
    }
    const visibility = body.visibility ?? 'private';
    const teamId = this.resolveTeamId(actor, body.teamId, visibility);
    const palette = {
      background: '#f7f7f5',
      foreground: '#181919',
      primary: '#242526',
      primaryForeground: '#ffffff',
      ...(body.palette ?? {}),
    };
    const typography = {
      fontSans: 'Inter, system-ui, sans-serif',
      baseSizePx: 14,
      radius: '0.5rem',
      ...(body.typography ?? {}),
    };
    const previewSwatches =
      body.previewSwatches && body.previewSwatches.length > 0
        ? body.previewSwatches
        : [palette.foreground, palette.primary, palette.border ?? '#e1e1dc', palette.background];
    const now = studioTemplateNow();
    const preset = DesignPresetSchema.parse({
      id,
      name: body.name,
      description: body.description ?? '',
      category: body.category ?? 'custom',
      tags: body.tags ?? [],
      themeMode: body.themeMode ?? 'both',
      sourceType: 'custom',
      visibility,
      palette,
      typography,
      previewSwatches,
      designMarkdown: body.designMarkdown,
      ...(body.tailwindThemeCss ? { tailwindThemeCss: body.tailwindThemeCss } : {}),
      ...(body.author ? { author: body.author } : {}),
      version: '1.0.0',
      ownerId: actor.actorId,
      ...(teamId ? { teamId } : {}),
      createdAt: now,
      updatedAt: now,
    });
    this.store.insertDesignPreset({
      id,
      name: preset.name,
      description: preset.description,
      category: preset.category,
      tags_json: JSON.stringify(preset.tags),
      theme_mode: preset.themeMode,
      source_type: 'custom',
      visibility: preset.visibility,
      palette_json: JSON.stringify(preset.palette),
      typography_json: JSON.stringify(preset.typography),
      preview_swatches_json: JSON.stringify(preset.previewSwatches),
      design_markdown: preset.designMarkdown,
      tailwind_theme_css: preset.tailwindThemeCss ?? null,
      author: preset.author ?? null,
      version: preset.version,
      owner_id: actor.actorId,
      team_id: teamId,
      created_at: now,
      updated_at: now,
    });
    return preset;
  }

  async deleteDesignPreset(
    idInput: string,
    actorInput: ProjectActor | null,
  ): Promise<{ ok: true; id: string; deleted: boolean }> {
    const actor = this.requireActor(actorInput);
    const id = StudioSlugSchema.parse(idInput);
    if (getBuiltinDesignPreset(id)) {
      throw new StudioTemplateError('FORBIDDEN', '官方内置视觉风格不允许删除');
    }
    const row = this.store.getDesignPreset(id);
    if (!row) throw new StudioTemplateError('NOT_FOUND', `未找到视觉风格：${id}`);
    if (!this.canManageRow(row, actor)) {
      throw new StudioTemplateError('FORBIDDEN', '仅视觉风格所有者或管理员可删除');
    }
    this.store.deleteDesignPreset(id);
    return { ok: true, id, deleted: true };
  }

  // ─────────────────────────── 脚手架对接与解析器 ───────────────────────────

  resolveForScaffold(
    templateId: string,
    version?: string,
    actor?: ProjectActor | null,
  ): { source: TemplateSourceDescriptor; version: string; manifest: TemplateManifest } | null {
    const row = this.store.getTemplate(templateId);
    if (!row || row.source_type === 'builtin') return null;
    if (row.status === 'archived' || row.status === 'disabled') {
      throw new StudioTemplateError('NOT_FOUND', `模板 "${templateId}" 已归档或禁用`);
    }
    if (!actor?.admin && !this.canReadRow(row, actor ?? null)) {
      throw new StudioTemplateError('FORBIDDEN', `无权使用模板 "${templateId}"`);
    }
    if (row.status === 'draft' && !actor?.admin && (!actor || !this.isOwner(row, actor))) {
      throw new StudioTemplateError('FORBIDDEN', `模板 "${templateId}" 尚未发布`);
    }
    const ver = version
      ? this.store.getVersion(templateId, version)
      : this.store.getLatestVersion(templateId);
    if (!ver) {
      throw new StudioTemplateError(
        'NOT_FOUND',
        version ? `模板 "${templateId}" 不存在版本 ${version}` : `模板 "${templateId}" 缺少可用版本`,
      );
    }
    const sourceParsed = TemplateSourceDescriptorSchema.safeParse(
      parseJson<unknown>(ver.source_json, null),
    );
    if (!sourceParsed.success) {
      throw new StudioTemplateError('VALIDATION_ERROR', `模板 "${templateId}" 的来源描述符损坏`);
    }
    const manifestParsed = TemplateManifestSchema.safeParse(parseJson<unknown>(ver.manifest_json, null));
    const manifest = manifestParsed.success ? manifestParsed.data : this.rowToManifest(row);
    return {
      source: sourceParsed.data,
      version: ver.version,
      manifest: { ...manifest, id: row.id },
    };
  }

  recordUsage(templateId: string): void {
    const row = this.store.getTemplate(templateId);
    if (!row || row.source_type === 'builtin') return;
    this.store.incrementUsage(templateId);
  }

  private resolveStoredVersion(
    ctx: { templateId: string; version?: string },
  ): { row: TemplateRow | null; version: TemplateVersionRow | null; manifest: TemplateManifest | null } {
    const row = this.store.getTemplate(ctx.templateId);
    let version: TemplateVersionRow | null = null;
    if (ctx.version) {
      version = this.store.getVersion(ctx.templateId, ctx.version);
    } else if (row) {
      version = this.store.getVersion(ctx.templateId, row.version) ?? this.store.getLatestVersion(ctx.templateId);
    } else {
      version = this.store.getLatestVersion(ctx.templateId);
    }
    if (!version) return { row, version: null, manifest: null };
    if (ctx.version && version.version !== ctx.version) {
      throw new Error(`模板 "${ctx.templateId}" 不存在版本 ${ctx.version}`);
    }
    const manifestParsed = TemplateManifestSchema.safeParse(parseJson<unknown>(version.manifest_json, null));
    if (!manifestParsed.success) {
      throw new Error(`模板 "${ctx.templateId}" 的版本清单损坏`);
    }
    const manifest = row ? { ...manifestParsed.data, id: row.id, sourceType: row.source_type as TemplateSourceType } : manifestParsed.data;
    return { row, version, manifest };
  }

  private resolveFromStoredArchive(
    ctx: { templateId: string; version?: string },
    expectedType: TemplateSourceType,
  ): ResolvedTemplateSource | null {
    const { row, version, manifest } = this.resolveStoredVersion(ctx);
    if (!version || !version.archive_id || !manifest) return null;
    const files = this.readArchive(version.archive_id);
    const filtered = this.filterIgnoredFiles(files, manifest.ignorePatterns ?? []);
    const resolvedFiles: ResolvedTemplateFile[] = snapshotFilesToResolved(filtered);
    return {
      manifest: { ...manifest, sourceType: expectedType, ...(row ? { visibility: row.visibility as TemplateVisibility } : {}) },
      sourceType: expectedType,
      files: resolvedFiles,
    };
  }

  /** 创建 upload_zip / local_project / git_repo / registry_remote 四个解析器并注册进脚手架引擎。 */
  createSourceResolvers(): TemplateSourceResolver[] {
    const uploadZip: TemplateSourceResolver = {
      sourceType: 'upload_zip',
      canResolve: (source) =>
        source.sourceType === 'upload_zip' && Boolean(source.archiveId),
      resolve: async (ctx): Promise<ResolvedTemplateSource> => {
        if (ctx.source.sourceType !== 'upload_zip') {
          throw new Error(`upload_zip 解析器不支持来源类型：${ctx.source.sourceType}`);
        }
        const stored = this.resolveFromStoredArchive(ctx, 'upload_zip');
        if (stored) return stored;
        const raw = this.readArchive(ctx.source.archiveId);
        const built = buildTemplateManifestFromFiles(stripCommonRoot(raw).files, {
          id: ctx.templateId,
          sourceType: 'upload_zip',
          ...(ctx.version ? { version: ctx.version } : {}),
        });
        return {
          manifest: { ...built.manifest, sourceType: 'upload_zip' },
          sourceType: 'upload_zip',
          files: snapshotFilesToResolved(built.templateFiles),
        };
      },
    };

    const localProject: TemplateSourceResolver = {
      sourceType: 'local_project',
      canResolve: (source) => source.sourceType === 'local_project',
      resolve: async (ctx): Promise<ResolvedTemplateSource> => {
        if (ctx.source.sourceType !== 'local_project') {
          throw new Error(`local_project 解析器不支持来源类型：${ctx.source.sourceType}`);
        }
        const stored = this.resolveFromStoredArchive(ctx, 'local_project');
        if (stored) return stored;
        let dirPath: string | undefined;
        if (ctx.source.sourceProjectId) {
          const projectRow = this.sqlite
            .prepare('SELECT workspace_path AS workspacePath FROM studio_projects WHERE id = ?')
            .get(ctx.source.sourceProjectId) as { workspacePath: string } | undefined;
          if (!projectRow) throw new Error(`未找到 Studio 项目：${ctx.source.sourceProjectId}`);
          dirPath = projectRow.workspacePath;
        } else if (ctx.source.sourcePath) {
          dirPath = resolve(ctx.source.sourcePath);
        }
        if (!dirPath) throw new Error('local_project 来源缺少 sourceProjectId/sourcePath');
        const parsed = readLocalTemplateDirectory(dirPath, this.limits);
        const built = buildTemplateManifestFromFiles(parsed.files, {
          id: ctx.templateId,
          sourceType: 'local_project',
          ...(ctx.version ? { version: ctx.version } : {}),
        });
        return {
          manifest: { ...built.manifest, sourceType: 'local_project' },
          sourceType: 'local_project',
          files: snapshotFilesToResolved(built.templateFiles),
        };
      },
    };

    const gitRepo: TemplateSourceResolver = {
      sourceType: 'git_repo',
      canResolve: (source) => source.sourceType === 'git_repo' && Boolean(source.repoUrl),
      resolve: async (ctx): Promise<ResolvedTemplateSource> => {
        if (ctx.source.sourceType !== 'git_repo') {
          throw new Error(`git_repo 解析器不支持来源类型：${ctx.source.sourceType}`);
        }
        const stored = this.resolveFromStoredArchive(ctx, 'git_repo');
        if (stored) return stored;
        const repoFiles = await this.materializeGit({
          repoUrl: ctx.source.repoUrl,
          ...(ctx.source.ref ? { ref: ctx.source.ref } : {}),
          ...(ctx.source.subdir ? { subdir: ctx.source.subdir } : {}),
        });
        const built = buildTemplateManifestFromFiles(repoFiles.files, {
          id: ctx.templateId,
          sourceType: 'git_repo',
          ...(ctx.version ? { version: ctx.version } : {}),
        });
        return {
          manifest: { ...built.manifest, sourceType: 'git_repo' },
          sourceType: 'git_repo',
          files: snapshotFilesToResolved(built.templateFiles),
        };
      },
    };

    const registryRemote: TemplateSourceResolver = {
      sourceType: 'registry_remote',
      canResolve: (source) =>
        source.sourceType === 'registry_remote' &&
        Boolean(source.registryId) &&
        Boolean(source.registryUrl),
      resolve: async (ctx): Promise<ResolvedTemplateSource> => {
        if (ctx.source.sourceType !== 'registry_remote') {
          throw new Error(`registry_remote 解析器不支持来源类型：${ctx.source.sourceType}`);
        }
        const stored = this.resolveFromStoredArchive(ctx, 'registry_remote');
        if (stored) return stored;
        if (!ctx.source.templateUrl) {
          throw new Error('远程模板缺少 templateUrl，请先同步模板市场源');
        }
        const downloaded = await this.downloadZip(ctx.source.templateUrl, ctx.source.sha256);
        const built = buildTemplateManifestFromFiles(downloaded.files, {
          id: ctx.templateId,
          sourceType: 'registry_remote',
          ...(ctx.version ? { version: ctx.version } : {}),
        });
        return {
          manifest: { ...built.manifest, sourceType: 'registry_remote' },
          sourceType: 'registry_remote',
          files: snapshotFilesToResolved(built.templateFiles),
        };
      },
    };

    return [uploadZip, localProject, gitRepo, registryRemote];
  }

  private mapArchiveError(error: unknown): StudioTemplateError {
    if (error instanceof StudioTemplateError) return error;
    if (error instanceof TemplateArchiveError) {
      if (error.code === 'ARCHIVE_TOO_LARGE') return new StudioTemplateError('ARCHIVE_TOO_LARGE', error.message);
      if (error.code === 'PATH_UNSAFE' || error.code === 'SYMLINK_FORBIDDEN') {
        return new StudioTemplateError('PATH_UNSAFE', error.message);
      }
      return new StudioTemplateError('INVALID_ARCHIVE', error.message);
    }
    return new StudioTemplateError(
      'VALIDATION_ERROR',
      error instanceof Error ? error.message : String(error),
    );
  }

}

function sanitizeUrlForMessageparsed(url: URL): string {
  const copy = new URL(url.toString());
  if (copy.username || copy.password) {
    copy.username = '***';
    copy.password = '';
  }
  return copy.toString();
}

function fieldsWithStatus(manifest: TemplateManifest, status: string): string {
  return JSON.stringify({ ...manifest, status });
}
