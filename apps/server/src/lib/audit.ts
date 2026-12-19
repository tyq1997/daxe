/**
 * 敏感操作审计（TAN-9890 / M7-3）：谁在何时对哪个资源做了什么，含前后值。
 *
 * 单独 `audit_log` 表（不挤进 issue activities），支持按 team/resource 查询。
 */
import { randomUUID } from 'node:crypto';
import type { DbHandle } from '../db/client.ts';

export interface AuditEntry {
  teamId: string;
  actorType: 'user' | 'agent' | 'system';
  actorId: string;
  action: string;
  resourceType: string;
  resourceId: string;
  before?: unknown;
  after?: unknown;
  at?: string;
}

export interface AuditView {
  id: string;
  teamId: string;
  actorType: string;
  actorId: string;
  action: string;
  resourceType: string;
  resourceId: string;
  before: unknown;
  after: unknown;
  createdAt: string;
}

export function writeAudit(handle: DbHandle, entry: AuditEntry): AuditView {
  const id = randomUUID();
  const createdAt = entry.at ?? new Date().toISOString();
  handle.sqlite
    .prepare(
      `INSERT INTO audit_log (id, team_id, actor_type, actor_id, action, resource_type, resource_id, before_json, after_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      entry.teamId,
      entry.actorType,
      entry.actorId,
      entry.action,
      entry.resourceType,
      entry.resourceId,
      JSON.stringify(entry.before ?? null),
      JSON.stringify(entry.after ?? null),
      createdAt,
    );
  return {
    id,
    teamId: entry.teamId,
    actorType: entry.actorType,
    actorId: entry.actorId,
    action: entry.action,
    resourceType: entry.resourceType,
    resourceId: entry.resourceId,
    before: entry.before ?? null,
    after: entry.after ?? null,
    createdAt,
  };
}

export interface AuditQuery {
  teamId?: string;
  resourceType?: string;
  resourceId?: string;
  actorId?: string;
  limit?: number;
}

/** 按资源/团队查询审记（新的在前）。 */
export function listAudit(handle: DbHandle, query: AuditQuery = {}): AuditView[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (query.teamId) {
    where.push('team_id = ?');
    params.push(query.teamId);
  }
  if (query.resourceType) {
    where.push('resource_type = ?');
    params.push(query.resourceType);
  }
  if (query.resourceId) {
    where.push('resource_id = ?');
    params.push(query.resourceId);
  }
  if (query.actorId) {
    where.push('actor_id = ?');
    params.push(query.actorId);
  }
  const limit = Math.min(Math.max(query.limit ?? 100, 1), 500);
  const sql = `SELECT * FROM audit_log${where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`;
  const rows = handle.sqlite.prepare(sql).all(...params, limit) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    id: String(row['id']),
    teamId: String(row['team_id']),
    actorType: String(row['actor_type']),
    actorId: String(row['actor_id']),
    action: String(row['action']),
    resourceType: String(row['resource_type']),
    resourceId: String(row['resource_id']),
    before: JSON.parse(String(row['before_json'] ?? 'null')) as unknown,
    after: JSON.parse(String(row['after_json'] ?? 'null')) as unknown,
    createdAt: String(row['created_at']),
  }));
}