import { randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';
import { z } from 'zod';
import { ProjectServiceError } from './errors.ts';

/**
 * TAN-11017：项目概览的清单项与资源。
 *
 * 边界（与正式事项区分）：
 * - 清单项只存在于 project_checklist_items，不进入 issues 表，不分配 DCL 编号，
 *   没有工作流状态 / 负责人 / 团队；它只是项目概览里可勾选、可排序的一行。
 * - 资源是对「Daxe 知识库已有文档」的引用或外部链接登记，不拷贝文档正文。
 *   移除资源只删除 project_resources 一行，kb_sources / kb_documents 源文档保持不动。
 * - 所有写操作都带 version 乐观锁；并发冲突以 ProjectServiceError('CONFLICT') 上抛，
 *   路由层映射为 409，details 带回 currentVersion / currentItems 供协作者刷新。
 */
type Sqlite = DbHandle['sqlite'];

const TitleSchema = z.string().trim().min(1).max(300);
const VersionSchema = z.number().int().min(1);
const PositionSchema = z.number().int().min(0).max(10_000);
const IdSchema = z.string().trim().min(1).max(128);

export const CreateChecklistItemSchema = z
  .object({ title: TitleSchema, position: PositionSchema.optional() })
  .strict();
export const UpdateChecklistItemSchema = z
  .object({
    version: VersionSchema,
    title: TitleSchema.optional(),
    isDone: z.boolean().optional(),
    position: PositionSchema.optional(),
  })
  .strict();
export const CreateResourceSchema = z
  .object({
    kind: z.enum(['kb_document', 'external_link']),
    title: TitleSchema.optional(),
    url: z.string().trim().max(2048).optional(),
    kbDocumentId: IdSchema.optional(),
    position: PositionSchema.optional(),
  })
  .strict();
export const UpdateResourceSchema = z
  .object({
    version: VersionSchema,
    title: TitleSchema.optional(),
    url: z.string().trim().max(2048).optional(),
    kbDocumentId: IdSchema.optional(),
    position: PositionSchema.optional(),
  })
  .strict();
/** 重排必须提交完整顺序 + 每项 version，服务端事务内一次性校验。 */
export const ReorderSchema = z
  .object({
    items: z
      .array(z.object({ id: IdSchema, version: VersionSchema }).strict())
      .min(1)
      .max(500),
  })
  .strict();

export type CreateChecklistItemInput = z.infer<typeof CreateChecklistItemSchema>;
export type UpdateChecklistItemInput = z.infer<typeof UpdateChecklistItemSchema>;
export type CreateResourceInput = z.infer<typeof CreateResourceSchema>;
export type UpdateResourceInput = z.infer<typeof UpdateResourceSchema>;
export type ReorderInput = z.infer<typeof ReorderSchema>;

export interface ProjectChecklistItemView {
  id: string;
  projectId: string;
  title: string;
  isDone: boolean;
  position: number;
  createdById: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export type ProjectResourceKind = 'kb_document' | 'external_link';
export type ProjectResourceSource = 'kb' | 'external';
/** linked=可访问；source_missing=引用的知识库文档已不存在；invalid=外部链接格式非法。 */
export type ProjectResourceLinkStatus = 'linked' | 'source_missing' | 'invalid';

export interface ProjectResourceView {
  id: string;
  projectId: string;
  kind: ProjectResourceKind;
  /** 展示名；关联知识库文档时允许覆盖，默认取文档标题。 */
  title: string;
  url: string | null;
  kbDocumentId: string | null;
  /** 知识库源文件路径快照，用于概览展示「来源」。 */
  sourcePath: string | null;
  source: ProjectResourceSource;
  linkStatus: ProjectResourceLinkStatus;
  position: number;
  createdById: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export interface KbDocumentOption {
  id: string;
  title: string;
  sourcePath: string;
  collectionId: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function conflict(message: string, details?: unknown): ProjectServiceError {
  return new ProjectServiceError('CONFLICT', message, details);
}

/** 静默判定：只接受 http/https，且不把 javascript:/data: 之类当成合法链接。 */
function isHttpUrl(raw: string | null): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname)
    );
  } catch {
    return false;
  }
}

/** 写入时归一化外部链接；非法 URL 抛 VALIDATION（路由层 400）。 */
export function normalizeExternalUrl(raw: string): string {
  const value = raw.trim();
  if (!value) throw new ProjectServiceError('VALIDATION', '外部链接不能为空');
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ProjectServiceError('VALIDATION', '外部链接格式无效，请填写完整的 http(s) 地址');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ProjectServiceError('VALIDATION', '外部链接只支持 http 或 https 协议');
  }
  if (!parsed.hostname) {
    throw new ProjectServiceError('VALIDATION', '外部链接缺少主机名');
  }
  return parsed.toString();
}

interface ChecklistRow {
  id: string;
  projectId: string;
  title: string;
  isDone: number;
  position: number;
  createdById: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
}

const CHECKLIST_COLUMNS = `
  SELECT id, project_id AS projectId, title, is_done AS isDone, position,
         created_by_id AS createdById, created_at AS createdAt, updated_at AS updatedAt, version
    FROM project_checklist_items`;
const CHECKLIST_SELECT = `${CHECKLIST_COLUMNS} WHERE project_id = ? ORDER BY position, created_at, id`;
const CHECKLIST_ONE = `${CHECKLIST_COLUMNS} WHERE project_id = ? AND id = ?`;

function checklistView(row: ChecklistRow): ProjectChecklistItemView {
  return { ...row, isDone: row.isDone === 1 };
}

function nextPosition(
  sqlite: Sqlite,
  table: 'project_checklist_items' | 'project_resources',
  projectId: string,
): number {
  const row = sqlite
    .prepare(`SELECT COALESCE(MAX(position), -1) + 1 AS next FROM ${table} WHERE project_id = ?`)
    .get(projectId) as { next: number };
  return row.next;
}

function assertVersionOrThrow(
  sqlite: Sqlite,
  table: 'project_checklist_items' | 'project_resources',
  projectId: string,
  id: string,
  version: number,
  label: string,
): void {
  const row = sqlite
    .prepare(`SELECT version FROM ${table} WHERE id = ? AND project_id = ?`)
    .get(id, projectId) as { version: number } | undefined;
  if (!row) throw new ProjectServiceError('NOT_FOUND', `${label}不存在：${id}`);
  if (row.version !== version) {
    throw conflict(`${label}已被其他协作者更新，请刷新后重试`, {
      currentVersion: row.version,
      requestedVersion: version,
    });
  }
}

/** 重排：完整顺序 + 每项 version 在事务内一次性比对，任一版本过期即整单回滚。 */
function reorderRows(
  sqlite: Sqlite,
  table: 'project_checklist_items' | 'project_resources',
  projectId: string,
  input: ReorderInput,
  label: string,
): void {
  sqlite.transaction(() => {
    const rows = sqlite
      .prepare(`SELECT id, version FROM ${table} WHERE project_id = ?`)
      .all(projectId) as Array<{ id: string; version: number }>;
    const current = new Map(rows.map((row) => [row.id, row.version]));
    const conflictDetails = {
      currentItems: rows.map((row) => ({ id: row.id, version: row.version })),
    };
    if (input.items.length !== rows.length) {
      throw new ProjectServiceError(
        'VALIDATION',
        `${label}顺序与当前列表不一致，请刷新后重试`,
        conflictDetails,
      );
    }
    const seen = new Set<string>();
    for (const item of input.items) {
      if (seen.has(item.id)) {
        throw new ProjectServiceError('VALIDATION', `${label}顺序中有重复项`, conflictDetails);
      }
      seen.add(item.id);
      const version = current.get(item.id);
      if (version === undefined) {
        throw new ProjectServiceError(
          'VALIDATION',
          `${label}中有已删除的项，请刷新后重试`,
          conflictDetails,
        );
      }
      if (version !== item.version) {
        throw conflict(`${label}已被其他协作者更新，请刷新后重试`, conflictDetails);
      }
    }
    const update = sqlite.prepare(
      `UPDATE ${table} SET position = ?, version = version + 1, updated_at = ?
        WHERE id = ? AND project_id = ? AND version = ?`,
    );
    const at = nowIso();
    for (const [index, item] of input.items.entries()) {
      const result = update.run(index, at, item.id, projectId, item.version);
      if (result.changes !== 1) {
        throw conflict(`${label}已被其他协作者更新，请刷新后重试`, conflictDetails);
      }
    }
  })();
}

// ---- 清单项 ----

export function listChecklistItems(sqlite: Sqlite, projectId: string): ProjectChecklistItemView[] {
  return (sqlite.prepare(CHECKLIST_SELECT).all(projectId) as ChecklistRow[]).map(checklistView);
}

export function createChecklistItem(
  sqlite: Sqlite,
  projectId: string,
  input: CreateChecklistItemInput,
  actorId: string | null,
): ProjectChecklistItemView {
  const id = randomUUID();
  const at = nowIso();
  const position = input.position ?? nextPosition(sqlite, 'project_checklist_items', projectId);
  sqlite
    .prepare(
      `INSERT INTO project_checklist_items
         (id, project_id, title, is_done, position, created_by_id, created_at, updated_at, version)
       VALUES (?, ?, ?, 0, ?, ?, ?, ?, 1)`,
    )
    .run(id, projectId, input.title, position, actorId, at, at);
  const row = sqlite.prepare(CHECKLIST_ONE).get(projectId, id) as ChecklistRow | undefined;
  if (!row) throw new ProjectServiceError('NOT_FOUND', `清单项不存在：${id}`);
  return checklistView(row);
}

export function updateChecklistItem(
  sqlite: Sqlite,
  projectId: string,
  itemId: string,
  input: UpdateChecklistItemInput,
): ProjectChecklistItemView {
  assertVersionOrThrow(
    sqlite,
    'project_checklist_items',
    projectId,
    itemId,
    input.version,
    '清单项',
  );
  const at = nowIso();
  const result = sqlite
    .prepare(
      `UPDATE project_checklist_items
          SET title = COALESCE(?, title),
              is_done = COALESCE(?, is_done),
              position = COALESCE(?, position),
              updated_at = ?, version = version + 1
        WHERE id = ? AND project_id = ? AND version = ?`,
    )
    .run(
      input.title ?? null,
      input.isDone === undefined ? null : input.isDone ? 1 : 0,
      input.position ?? null,
      at,
      itemId,
      projectId,
      input.version,
    );
  if (result.changes !== 1) {
    throw conflict('清单项已被其他协作者更新，请刷新后重试');
  }
  const row = sqlite.prepare(CHECKLIST_ONE).get(projectId, itemId) as ChecklistRow | undefined;
  if (!row) throw new ProjectServiceError('NOT_FOUND', `清单项不存在：${itemId}`);
  return checklistView(row);
}

export function deleteChecklistItem(
  sqlite: Sqlite,
  projectId: string,
  itemId: string,
  version: number,
): void {
  assertVersionOrThrow(sqlite, 'project_checklist_items', projectId, itemId, version, '清单项');
  const result = sqlite
    .prepare('DELETE FROM project_checklist_items WHERE id = ? AND project_id = ? AND version = ?')
    .run(itemId, projectId, version);
  if (result.changes !== 1) throw conflict('清单项已被其他协作者更新，请刷新后重试');
}

export function reorderChecklistItems(
  sqlite: Sqlite,
  projectId: string,
  input: ReorderInput,
): ProjectChecklistItemView[] {
  reorderRows(sqlite, 'project_checklist_items', projectId, input, '清单项');
  return listChecklistItems(sqlite, projectId);
}

// ---- 资源 ----

interface ResourceRow {
  id: string;
  projectId: string;
  kind: ProjectResourceKind;
  title: string;
  url: string | null;
  kbDocumentId: string | null;
  sourcePath: string | null;
  position: number;
  createdById: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
  /** LEFT JOIN 命中说明引用的知识库文档当前仍存在。 */
  liveDocumentId: string | null;
}

const RESOURCE_COLUMNS = `
  SELECT r.id, r.project_id AS projectId, r.kind, r.title, r.url,
         r.kb_document_id AS kbDocumentId, r.kb_source_path AS sourcePath,
         r.position, r.created_by_id AS createdById,
         r.created_at AS createdAt, r.updated_at AS updatedAt, r.version,
         d.id AS liveDocumentId
    FROM project_resources r
    LEFT JOIN kb_documents d ON d.id = r.kb_document_id`;
const RESOURCE_SELECT = `${RESOURCE_COLUMNS} WHERE r.project_id = ? ORDER BY r.position, r.created_at, r.id`;
const RESOURCE_ONE = `${RESOURCE_COLUMNS} WHERE r.project_id = ? AND r.id = ?`;

function resourceView(row: ResourceRow): ProjectResourceView {
  const linkStatus: ProjectResourceLinkStatus =
    row.kind === 'kb_document'
      ? row.liveDocumentId
        ? 'linked'
        : 'source_missing'
      : isHttpUrl(row.url)
        ? 'linked'
        : 'invalid';
  return {
    id: row.id,
    projectId: row.projectId,
    kind: row.kind,
    title: row.title,
    url: row.url,
    kbDocumentId: row.kbDocumentId,
    sourcePath: row.sourcePath,
    position: row.position,
    createdById: row.createdById,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    version: row.version,
    source: row.kind === 'kb_document' ? 'kb' : 'external',
    linkStatus,
  };
}

/** 知识库已有文档 selectors：按团队 ACL 过滤，避免列出无权集合的文档。 */
export function listKbDocumentOptions(sqlite: Sqlite, teamId: string | null): KbDocumentOption[] {
  return sqlite
    .prepare(
      `SELECT d.id, d.title, s.path AS sourcePath, d.collection_id AS collectionId
         FROM kb_documents d
         JOIN kb_sources s ON s.id = d.source_id
        WHERE ? IS NULL
           OR EXISTS (
                SELECT 1 FROM kb_collection_acl a
                 WHERE a.collection_id = d.collection_id AND a.team_id = ?
              )
        ORDER BY d.title, d.id`,
    )
    .all(teamId, teamId) as KbDocumentOption[];
}

function lookupKbDocument(
  sqlite: Sqlite,
  documentId: string,
): { id: string; title: string; sourcePath: string } {
  const row = sqlite
    .prepare(
      `SELECT d.id, d.title, s.path AS sourcePath
         FROM kb_documents d JOIN kb_sources s ON s.id = d.source_id
        WHERE d.id = ?`,
    )
    .get(documentId) as { id: string; title: string; sourcePath: string } | undefined;
  if (!row) throw new ProjectServiceError('NOT_FOUND', `知识库文档不存在：${documentId}`);
  return row;
}

export function listResources(sqlite: Sqlite, projectId: string): ProjectResourceView[] {
  return (sqlite.prepare(RESOURCE_SELECT).all(projectId) as ResourceRow[]).map(resourceView);
}

export function createResource(
  sqlite: Sqlite,
  projectId: string,
  input: CreateResourceInput,
  actorId: string | null,
): ProjectResourceView {
  let title: string;
  let url: string | null = null;
  let kbDocumentId: string | null = null;
  let sourcePath: string | null = null;

  if (input.kind === 'external_link') {
    if (input.kbDocumentId !== undefined) {
      throw new ProjectServiceError('VALIDATION', '外部链接不能同时指定知识库文档');
    }
    if (input.url === undefined) {
      throw new ProjectServiceError('VALIDATION', '外部链接必须提供 url');
    }
    url = normalizeExternalUrl(input.url);
    title = input.title ?? new URL(url).hostname;
  } else {
    if (input.url !== undefined) {
      throw new ProjectServiceError('VALIDATION', '知识库文档资源不能带外部链接');
    }
    if (input.kbDocumentId === undefined) {
      throw new ProjectServiceError('VALIDATION', '知识库文档资源必须提供 kbDocumentId');
    }
    const document = lookupKbDocument(sqlite, input.kbDocumentId);
    kbDocumentId = document.id;
    title = input.title ?? document.title;
    sourcePath = document.sourcePath;
  }

  const id = randomUUID();
  const at = nowIso();
  const position = input.position ?? nextPosition(sqlite, 'project_resources', projectId);
  sqlite
    .prepare(
      `INSERT INTO project_resources
         (id, project_id, kind, title, url, kb_document_id, kb_source_path, position,
          created_by_id, created_at, updated_at, version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    )
    .run(
      id,
      projectId,
      input.kind,
      title,
      url,
      kbDocumentId,
      sourcePath,
      position,
      actorId,
      at,
      at,
    );
  const row = sqlite.prepare(RESOURCE_ONE).get(projectId, id) as ResourceRow | undefined;
  if (!row) throw new ProjectServiceError('NOT_FOUND', `资源不存在：${id}`);
  return resourceView(row);
}

export function updateResource(
  sqlite: Sqlite,
  projectId: string,
  resourceId: string,
  input: UpdateResourceInput,
): ProjectResourceView {
  assertVersionOrThrow(sqlite, 'project_resources', projectId, resourceId, input.version, '资源');
  const existing = sqlite
    .prepare(
      'SELECT kind, url, kb_document_id AS kbDocumentId FROM project_resources WHERE id = ? AND project_id = ?',
    )
    .get(resourceId, projectId) as
    { kind: ProjectResourceKind; url: string | null; kbDocumentId: string | null } | undefined;
  if (!existing) throw new ProjectServiceError('NOT_FOUND', `资源不存在：${resourceId}`);

  let url = existing.url;
  let kbDocumentId = existing.kbDocumentId;
  let sourcePath: string | null = null;

  if (existing.kind === 'external_link') {
    if (input.kbDocumentId !== undefined) {
      throw new ProjectServiceError('VALIDATION', '外部链接不能改成知识库文档，请先移除后重新添加');
    }
    if (input.url !== undefined) url = normalizeExternalUrl(input.url);
  } else {
    if (input.url !== undefined) {
      throw new ProjectServiceError(
        'VALIDATION',
        '知识库文档资源不能改成外部链接，请先移除后重新添加',
      );
    }
    if (input.kbDocumentId !== undefined) {
      const document = lookupKbDocument(sqlite, input.kbDocumentId);
      kbDocumentId = document.id;
      sourcePath = document.sourcePath;
    } else {
      const current = sqlite
        .prepare('SELECT kb_source_path AS sourcePath FROM project_resources WHERE id = ?')
        .get(resourceId) as { sourcePath: string | null };
      sourcePath = current.sourcePath;
    }
  }

  const at = nowIso();
  const result = sqlite
    .prepare(
      `UPDATE project_resources
          SET title = COALESCE(?, title), url = ?, kb_document_id = ?,
              kb_source_path = ?, position = COALESCE(?, position),
              updated_at = ?, version = version + 1
        WHERE id = ? AND project_id = ? AND version = ?`,
    )
    .run(
      input.title ?? null,
      url,
      kbDocumentId,
      sourcePath,
      input.position ?? null,
      at,
      resourceId,
      projectId,
      input.version,
    );
  if (result.changes !== 1) throw conflict('资源已被其他协作者更新，请刷新后重试');
  const row = sqlite.prepare(RESOURCE_ONE).get(projectId, resourceId) as ResourceRow | undefined;
  if (!row) throw new ProjectServiceError('NOT_FOUND', `资源不存在：${resourceId}`);
  return resourceView(row);
}

/** 只删除关联行：绝不触碰 kb_sources / kb_documents，源文档必须保留。 */
export function deleteResource(
  sqlite: Sqlite,
  projectId: string,
  resourceId: string,
  version: number,
): void {
  assertVersionOrThrow(sqlite, 'project_resources', projectId, resourceId, version, '资源');
  const result = sqlite
    .prepare('DELETE FROM project_resources WHERE id = ? AND project_id = ? AND version = ?')
    .run(resourceId, projectId, version);
  if (result.changes !== 1) throw conflict('资源已被其他协作者更新，请刷新后重试');
}

export function reorderResources(
  sqlite: Sqlite,
  projectId: string,
  input: ReorderInput,
): ProjectResourceView[] {
  reorderRows(sqlite, 'project_resources', projectId, input, '资源');
  return listResources(sqlite, projectId);
}
