/**
 * TAN-11006：团队主页文档与资源。
 *
 * 关联方式：team_resources 只保存团队与来源（知识库文档 / 外链 / 项目）的关联，
 * 不复制正文、不删除源文档。读取时按当前权限重新核对来源，来源消失或不再授权
 * 就返回失效占位（不回传原标题、refId、url），UI 给出断链提示；移除关联只删本表，源文档保留。
 * 文档深链为 `#/kb?doc=<documentId>`，知识库页据此定位并打开实际文档。
 *
 * 权限：读用 team.read，增删/分组/排序用 issue.write（member 具备，viewer 不具备）。
 * 跨团队统一 404，不泄漏其它团队资源是否存在。
 */
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { DbHandle } from '../../db/client.ts';
import { appError, AppError } from '../../http/errors.ts';
import { projectTeamIds } from '../projects/teams.ts';
import { TeamError, type TeamsService } from './service.ts';

export type TeamResourceKind = 'kb' | 'link' | 'project';

export interface TeamResourceView {
  id: string;
  teamId: string;
  kind: TeamResourceKind;
  /** 失效资源不返回 refId/url：避免泄漏无权访问的文档标题或引用 ID。 */
  refId?: string;
  title: string;
  url?: string;
  group: string;
  sortOrder: number;
  broken: boolean;
  brokenReason: string | null;
  createdAt: string;
  updatedAt: string;
}

const BROKEN_DOC_TITLE = '文档已失效';
const BROKEN_PROJECT_TITLE = '项目已失效';
const BROKEN_DOC_REASON = '文档已移除或当前团队无权访问';
const BROKEN_PROJECT_REASON = '项目已移除或不再归属当前团队';

export function kbDocumentHref(documentId: string): string {
  return `#/kb?doc=${encodeURIComponent(documentId)}`;
}

interface ResourceRow {
  id: string;
  team_id: string;
  kind: TeamResourceKind;
  ref_id: string;
  title: string;
  url: string;
  group_name: string;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

const CreateSchema = z
  .object({
    kind: z.enum(['kb', 'link', 'project']),
    refId: z.string().trim().min(1).max(300).optional(),
    url: z.string().trim().max(2000).optional(),
    title: z.string().trim().min(1).max(200).optional(),
    group: z.string().trim().min(1).max(60).optional(),
    sortOrder: z.number().int().min(0).max(100000).optional(),
  })
  .strict();

const UpdateSchema = z
  .object({
    group: z.string().trim().min(1).max(60).optional(),
    sortOrder: z.number().int().min(0).max(100000).optional(),
  })
  .strict()
  .refine((value) => value.group !== undefined || value.sortOrder !== undefined, {
    message: '至少提供 group 或 sortOrder',
  });

function normalizeLinkUrl(value: string): string {
  if (value.startsWith('#/')) return value;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('unsupported protocol');
    return parsed.toString();
  } catch {
    throw appError('VALIDATION_ERROR', '链接必须是 http(s) 地址或站内 #/ 路由');
  }
}

export class TeamResourceService {
  private readonly handle: DbHandle;
  private readonly teams: TeamsService;

  constructor(handle: DbHandle, teams: TeamsService) {
    this.handle = handle;
    this.teams = teams;
  }

  private get sqlite(): DbHandle['sqlite'] {
    return this.handle.sqlite;
  }

  list(teamId: string, actorId: string): TeamResourceView[] {
    this.teams.requirePermission(teamId, actorId, 'team.read');
    const rows = this.sqlite
      .prepare(
        `SELECT id, team_id, kind, ref_id, title, url, group_name, sort_order, created_at, updated_at
           FROM team_resources WHERE team_id = ?
          ORDER BY sort_order ASC, created_at ASC, id ASC`,
      )
      .all(teamId) as ResourceRow[];
    return rows.map((row) => this.hydrate(teamId, row));
  }

  /** 查找可添加的来源：仅本团队授权的知识库文档与本团队参与的项目。 */
  search(teamId: string, actorId: string, query: string, limit = 20): { items: Array<Record<string, unknown>> } {
    this.teams.requirePermission(teamId, actorId, 'team.read');
    const q = query.trim().slice(0, 120);
    const cap = Math.min(Math.max(Math.trunc(limit) || 20, 1), 50);
    const existing = new Set(
      (this.sqlite.prepare("SELECT kind || ':' || ref_id AS key FROM team_resources WHERE team_id = ?").all(teamId) as Array<{ key: string }>).map(
        (row) => row.key,
      ),
    );

    const docs = this.sqlite
      .prepare(
        `SELECT d.id AS refId, d.title AS title, c.name AS collectionName
           FROM kb_documents d
           JOIN kb_collections c ON c.id = d.collection_id
           JOIN kb_collection_acl a ON a.collection_id = c.id AND a.team_id = ?
          WHERE ? = '' OR instr(lower(d.title), lower(?)) > 0 OR instr(lower(c.name), lower(?)) > 0
          ORDER BY d.title ASC
          LIMIT ?`,
      )
      .all(teamId, q, q, q, cap) as Array<{ refId: string; title: string; collectionName: string }>;

    const projects = this.sqlite
      .prepare(
        `SELECT DISTINCT p.id AS refId, p.name AS title, p.description AS description
           FROM projects p LEFT JOIN project_teams pt ON pt.project_id = p.id
          WHERE (p.team_id = ? OR pt.team_id = ?)
            AND (? = '' OR instr(lower(p.name), lower(?)) > 0 OR instr(lower(coalesce(p.description, '')), lower(?)) > 0)
          ORDER BY p.name ASC
          LIMIT ?`,
      )
      .all(teamId, teamId, q, q, q, cap) as Array<{ refId: string; title: string; description: string | null }>;

    const items: Array<Record<string, unknown>> = [];
    for (const doc of docs) {
      if (existing.has(`kb:${doc.refId}`)) continue;
      items.push({ kind: 'kb', refId: doc.refId, title: doc.title, subtitle: doc.collectionName, url: kbDocumentHref(doc.refId) });
    }
    for (const project of projects) {
      if (existing.has(`project:${project.refId}`)) continue;
      items.push({
        kind: 'project',
        refId: project.refId,
        title: project.title,
        subtitle: project.description || '项目',
        url: `#/project/${encodeURIComponent(project.refId)}`,
      });
    }
    return { items: items.slice(0, cap) };
  }

  create(teamId: string, actorId: string, input: unknown): TeamResourceView {
    this.teams.requirePermission(teamId, actorId, 'issue.write');
    const body = CreateSchema.parse(input);
    const group = body.group ?? '资源';
    const now = new Date().toISOString();

    let refId: string;
    let title: string;
    let url: string;
    if (body.kind === 'kb') {
      refId = body.refId ?? '';
      const doc = this.authorizedDocument(teamId, refId);
      title = body.title?.trim() || doc.title;
      url = kbDocumentHref(refId);
    } else if (body.kind === 'project') {
      refId = body.refId ?? '';
      const project = this.authorizedProject(teamId, refId);
      title = body.title?.trim() || project.name;
      url = `#/project/${encodeURIComponent(refId)}`;
    } else {
      url = normalizeLinkUrl(body.url ?? '');
      refId = url;
      title = body.title?.trim() || url;
    }

    const duplicate = this.sqlite
      .prepare('SELECT id FROM team_resources WHERE team_id = ? AND kind = ? AND ref_id = ?')
      .get(teamId, body.kind, refId);
    if (duplicate) throw appError('CONFLICT', '该资源已添加到团队主页');

    const sortOrder = body.sortOrder ?? ((this.sqlite
      .prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM team_resources WHERE team_id = ?')
      .get(teamId) as { next: number }).next);
    const id = randomUUID();
    this.sqlite
      .prepare(
        `INSERT INTO team_resources
           (id, team_id, kind, ref_id, title, url, group_name, sort_order, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, teamId, body.kind, refId, title, url, group, sortOrder, actorId, now, now);
    this.teams.recordAudit(teamId, actorId, 'team.resource.add', { resourceId: id, kind: body.kind, refId });
    const row = this.row(teamId, id);
    return this.hydrate(teamId, row);
  }

  update(teamId: string, actorId: string, resourceId: string, input: unknown): TeamResourceView {
    this.teams.requirePermission(teamId, actorId, 'issue.write');
    const body = UpdateSchema.parse(input);
    const row = this.row(teamId, resourceId);
    this.sqlite
      .prepare('UPDATE team_resources SET group_name = ?, sort_order = ?, updated_at = ? WHERE id = ? AND team_id = ?')
      .run(body.group ?? row.group_name, body.sortOrder ?? row.sort_order, new Date().toISOString(), resourceId, teamId);
    this.teams.recordAudit(teamId, actorId, 'team.resource.update', {
      resourceId,
      group: body.group ?? row.group_name,
      sortOrder: body.sortOrder ?? row.sort_order,
    });
    return this.hydrate(teamId, this.row(teamId, resourceId));
  }

  /** 只移除关联，不触碰源文档/项目/外链目标。 */
  remove(teamId: string, actorId: string, resourceId: string): { ok: true; id: string } {
    this.teams.requirePermission(teamId, actorId, 'issue.write');
    const row = this.row(teamId, resourceId);
    this.sqlite.prepare('DELETE FROM team_resources WHERE id = ? AND team_id = ?').run(resourceId, teamId);
    this.teams.recordAudit(teamId, actorId, 'team.resource.remove', {
      resourceId,
      kind: row.kind,
      refId: row.ref_id,
    });
    return { ok: true, id: resourceId };
  }

  private row(teamId: string, resourceId: string): ResourceRow {
    const row = this.sqlite
      .prepare(
        `SELECT id, team_id, kind, ref_id, title, url, group_name, sort_order, created_at, updated_at
           FROM team_resources WHERE id = ? AND team_id = ?`,
      )
      .get(resourceId, teamId) as ResourceRow | undefined;
    if (!row) throw appError('NOT_FOUND', '团队资源不存在');
    return row;
  }

  /** 文档必须存在于本团队授权的集合中；跨团队一律 404。 */
  private authorizedDocument(teamId: string, documentId: string): { id: string; title: string } {
    const row = this.sqlite
      .prepare(
        `SELECT d.id, d.title FROM kb_documents d
           JOIN kb_collection_acl a ON a.collection_id = d.collection_id AND a.team_id = ?
          WHERE d.id = ?`,
      )
      .get(teamId, documentId) as { id: string; title: string } | undefined;
    if (!row) throw appError('NOT_FOUND', '文档不存在或无权访问');
    return row;
  }

  private authorizedProject(teamId: string, projectId: string): { id: string; name: string } {
    const row = this.sqlite.prepare('SELECT id, name FROM projects WHERE id = ?').get(projectId) as
      | { id: string; name: string }
      | undefined;
    if (!row || !projectTeamIds(this.sqlite, projectId).includes(teamId)) {
      throw appError('NOT_FOUND', '项目不存在或不属于该团队');
    }
    return row;
  }

  private hydrate(teamId: string, row: ResourceRow): TeamResourceView {
    const base: TeamResourceView = {
      id: row.id,
      teamId: row.team_id,
      kind: row.kind,
      refId: row.ref_id,
      title: row.title,
      url: row.url,
      group: row.group_name,
      sortOrder: row.sort_order,
      broken: false,
      brokenReason: null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
    if (row.kind === 'kb') {
      const doc = this.sqlite
        .prepare(
          `SELECT d.id, d.title FROM kb_documents d
             JOIN kb_collection_acl a ON a.collection_id = d.collection_id AND a.team_id = ?
            WHERE d.id = ?`,
        )
        .get(teamId, row.ref_id) as { id: string; title: string } | undefined;
      if (!doc) return this.placeholder(row, BROKEN_DOC_TITLE, BROKEN_DOC_REASON);
      return { ...base, title: doc.title, url: kbDocumentHref(doc.id) };
    }
    if (row.kind === 'project') {
      const project = this.sqlite.prepare('SELECT id, name FROM projects WHERE id = ?').get(row.ref_id) as
        | { id: string; name: string }
        | undefined;
      if (!project || !projectTeamIds(this.sqlite, project.id).includes(teamId)) {
        return this.placeholder(row, BROKEN_PROJECT_TITLE, BROKEN_PROJECT_REASON);
      }
      return { ...base, title: project.name, url: `#/project/${encodeURIComponent(project.id)}` };
    }
    return base;
  }

  /** 失效占位：只保留资源行本身的展示信息，不回传来源标题、refId 与 url。 */
  private placeholder(row: ResourceRow, title: string, reason: string): TeamResourceView {
    return {
      id: row.id,
      teamId: row.team_id,
      kind: row.kind,
      title,
      group: row.group_name,
      sortOrder: row.sort_order,
      broken: true,
      brokenReason: reason,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}

function bearerRaw(request: FastifyRequest): string {
  const header = request.headers.authorization;
  const value = Array.isArray(header) ? header[0] : header;
  const match = /^Bearer\s+(.+)$/i.exec(String(value ?? '').trim());
  return match?.[1] ?? '';
}

function fail(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof TeamError) {
    return reply.status(error.status).send({ error: { code: error.code, message: error.message } });
  }
  if (error instanceof AppError) {
    return reply.status(error.statusCode).send({ error: { code: error.code, message: error.message } });
  }
  if (error instanceof z.ZodError) {
    return reply.status(400).send({
      error: {
        code: 'VALIDATION_ERROR',
        message: error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join('; '),
      },
    });
  }
  throw error;
}

/** 团队主页资源 API；挂在 /api/teams 下，由路由显式做成员与角色校验。 */
export function registerTeamResourceRoutes(
  app: FastifyInstance,
  deps: {
    service: () => TeamResourceService;
    authenticate: (accessToken: string, request?: FastifyRequest) => string;
  },
): void {
  const actor = (request: FastifyRequest): string => deps.authenticate(bearerRaw(request), request);

  app.get('/api/teams/:id/resources', async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      return reply.send({ items: deps.service().list(id, actor(request)) });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/teams/:id/resource-candidates', async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const { q, limit } = request.query as { q?: string; limit?: string };
      return reply.send(
        deps.service().search(id, actor(request), q ?? '', limit ? Number.parseInt(limit, 10) : 20),
      );
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/teams/:id/resources', async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      return reply.status(201).send({ item: deps.service().create(id, actor(request), request.body ?? {}) });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.patch('/api/teams/:id/resources/:resourceId', async (request, reply) => {
    try {
      const { id, resourceId } = request.params as { id: string; resourceId: string };
      return reply.send({
        item: deps.service().update(id, actor(request), resourceId, request.body ?? {}),
      });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.delete('/api/teams/:id/resources/:resourceId', async (request, reply) => {
    try {
      const { id, resourceId } = request.params as { id: string; resourceId: string };
      return reply.send(deps.service().remove(id, actor(request), resourceId));
    } catch (error) {
      return fail(reply, error);
    }
  });
}
