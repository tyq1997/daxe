/**
 * TAN-11008：子事项与关系的写路径校验。
 *
 * 收口父子挂载和四类关系的约束：自关联、重复、跨团队、归档、父子循环、
 * 阻塞循环。所有校验都读同一 DbHandle，调用方在事务内使用，避免竞态。
 */
import type { DbHandle } from '../../db/client.ts';
import { IssueServiceError, type RelationType } from './schemas.ts';

interface IssueLinkRow {
  id: string;
  teamId: string;
  parentId: string | null;
  archivedAt: string | null;
  identifier: string;
  title: string;
  version: number;
}

interface RelationRow {
  id: string;
  type: RelationType;
  issueId: string;
  relatedIssueId: string;
}

const MAX_DEPTH = 1000;
const INVERSE: Record<RelationType, RelationType> = {
  blocks: 'blocked_by',
  blocked_by: 'blocks',
  related: 'related',
  duplicate: 'duplicate',
};

export function inverseRelationType(type: RelationType): RelationType {
  return INVERSE[type];
}

function findIssue(handle: DbHandle, id: string): IssueLinkRow | undefined {
  return handle.sqlite
    .prepare(
      `select id, team_id as teamId, parent_id as parentId, archived_at as archivedAt,
              identifier, title, version
         from issues where id = ?`,
    )
    .get(id) as IssueLinkRow | undefined;
}

/** 阻塞语义规范化：blocks A→B 与 blocked_by B→A 是同一个有向边。 */
function blockingEdge(
  type: RelationType,
  issueId: string,
  relatedIssueId: string,
): { blocker: string; blocked: string } | null {
  if (type === 'blocks') return { blocker: issueId, blocked: relatedIssueId };
  if (type === 'blocked_by') return { blocker: relatedIssueId, blocked: issueId };
  return null;
}

function duplicateKey(
  type: RelationType,
  issueId: string,
  relatedIssueId: string,
): string {
  const edge = blockingEdge(type, issueId, relatedIssueId);
  if (edge) return `blocking:${edge.blocker}:${edge.blocked}`;
  const pair = [issueId, relatedIssueId].sort();
  return `${type}:${pair[0]}:${pair[1]}`;
}

function blockingAdjacency(handle: DbHandle): Map<string, string[]> {
  const rows = handle.sqlite
    .prepare(
      `select id, type, issue_id as issueId, related_issue_id as relatedIssueId
         from issue_relations where deleted_at is null and type in ('blocks', 'blocked_by')`,
    )
    .all() as RelationRow[];
  const adjacency = new Map<string, string[]>();
  for (const row of rows) {
    const edge = blockingEdge(row.type, row.issueId, row.relatedIssueId);
    if (!edge) continue;
    const list = adjacency.get(edge.blocker) ?? [];
    list.push(edge.blocked);
    adjacency.set(edge.blocker, list);
  }
  return adjacency;
}

/** 从 from 出发沿「阻塞」边能否到达 target（用于新增前的循环检测）。 */
function reachesBlockingTarget(adjacency: Map<string, string[]>, from: string, target: string): boolean {
  const seen = new Set<string>();
  const queue = [from];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    if (current === target) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    for (const next of adjacency.get(current) ?? []) queue.push(next);
  }
  return false;
}

export interface AssertParentInput {
  /** 新建事项时为 undefined；更新时为事项自身 id。 */
  id?: string;
  teamId: string;
  parentId: string | null | undefined;
}

/** 父子挂载校验：父事项存在、同团队、未归档，且不会形成父子循环。 */
export function assertIssueParent(handle: DbHandle, input: AssertParentInput): void {
  const parentId = input.parentId;
  if (parentId == null) return;
  if (input.id && parentId === input.id) {
    throw new IssueServiceError('VALIDATION_ERROR', '不能把自己设为子事项', { parentId });
  }
  const parent = findIssue(handle, parentId);
  if (!parent) {
    throw new IssueServiceError('NOT_FOUND', `父事项不存在：${parentId}`, { parentId });
  }
  if (parent.teamId !== input.teamId) {
    throw new IssueServiceError('VALIDATION_ERROR', '不能跨团队挂接子事项', {
      parentId,
      teamId: input.teamId,
      parentTeamId: parent.teamId,
    });
  }
  if (parent.archivedAt) {
    throw new IssueServiceError('VALIDATION_ERROR', `不能挂接到已归档事项：${parent.identifier}`, {
      parentId,
    });
  }

  const visited = new Set<string>();
  let cursor: string | null = parentId;
  for (let depth = 0; cursor && depth < MAX_DEPTH; depth += 1) {
    if (input.id && cursor === input.id) {
      throw new IssueServiceError('VALIDATION_ERROR', '子事项关系不能形成循环', {
        issueId: input.id,
        parentId,
      });
    }
    if (visited.has(cursor)) break;
    visited.add(cursor);
    cursor = findIssue(handle, cursor)?.parentId ?? null;
  }
}

export interface AssertRelationInput {
  issueId: string;
  type: RelationType;
  relatedIssueId: string;
}

/** 关系校验：自关联、存在性、同团队、未归档、重复与阻塞循环。 */
export function assertIssueRelation(handle: DbHandle, input: AssertRelationInput): void {
  const { issueId, type, relatedIssueId } = input;
  if (issueId === relatedIssueId) {
    throw new IssueServiceError('VALIDATION_ERROR', '不能关联自己', { issueId });
  }
  const source = findIssue(handle, issueId);
  const related = findIssue(handle, relatedIssueId);
  if (!source || !related) {
    throw new IssueServiceError('NOT_FOUND', 'issue 不存在', { issueId, relatedIssueId });
  }
  if (source.teamId !== related.teamId) {
    throw new IssueServiceError('VALIDATION_ERROR', '不能跨团队关联事项', {
      issueId,
      relatedIssueId,
      teamId: source.teamId,
      relatedTeamId: related.teamId,
    });
  }
  if (source.archivedAt || related.archivedAt) {
    throw new IssueServiceError('VALIDATION_ERROR', '归档事项不能新增关联', {
      issueId,
      relatedIssueId,
    });
  }

  const rows = handle.sqlite
    .prepare(
      `select id, type, issue_id as issueId, related_issue_id as relatedIssueId
         from issue_relations
        where deleted_at is null
          and ((issue_id = ? and related_issue_id = ?)
           or (issue_id = ? and related_issue_id = ?))`,
    )
    .all(issueId, relatedIssueId, relatedIssueId, issueId) as RelationRow[];
  const wanted = duplicateKey(type, issueId, relatedIssueId);
  if (rows.some((row) => duplicateKey(row.type, row.issueId, row.relatedIssueId) === wanted)) {
    throw new IssueServiceError('CONFLICT', '关系已存在', { issueId, relatedIssueId, type });
  }

  const edge = blockingEdge(type, issueId, relatedIssueId);
  if (edge) {
    const adjacency = blockingAdjacency(handle);
    if (reachesBlockingTarget(adjacency, edge.blocked, edge.blocker)) {
      throw new IssueServiceError('VALIDATION_ERROR', '该关联会形成阻塞循环', {
        issueId,
        relatedIssueId,
        type,
      });
    }
  }
}
