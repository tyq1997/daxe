import { and, desc, eq, lt, or, sql } from 'drizzle-orm';
import { inArray } from 'drizzle-orm';
import type { DbHandle } from '../../db/client.ts';
import { activities, issueLabels, issues } from '../../db/schema.ts';
import {
  IssueServiceError,
  type ActivityView,
  type IssuePage,
  type IssueRowView,
  type IssueView,
  type ListIssuesQuery,
} from './schemas.ts';

const encodeCursor = (row: Pick<IssueRowView, 'createdAt' | 'id'>): string =>
  Buffer.from(JSON.stringify([row.createdAt, row.id]), 'utf8').toString('base64url');

export function decodeCursor(cursor: string): [string, string] {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      parsed.every((item) => typeof item === 'string')
    ) {
      return [parsed[0] as string, parsed[1] as string];
    }
  } catch {
    // 落到统一错误
  }
  throw new IssueServiceError('VALIDATION_ERROR', 'cursor 无效');
}

/** 只读查询：列表（cursor 分页）与活动流；写路径见 service.ts。 */
export class IssueQueryService {
  private readonly handle: DbHandle;

  constructor(handle: DbHandle) {
    this.handle = handle;
  }

  labelsOf(issueId: string): string[] {
    return this.handle.db
      .select({ labelId: issueLabels.labelId })
      .from(issueLabels)
      .where(eq(issueLabels.issueId, issueId))
      .all()
      .map((row) => row.labelId);
  }

  findRow(id: string): IssueRowView | undefined {
    return this.handle.db.select().from(issues).where(eq(issues.id, id)).get() as
      IssueRowView | undefined;
  }

  view(row: IssueRowView, labelIds: string[]): IssueView {
    return { ...row, labelIds };
  }

  list(query: ListIssuesQuery, visibleTeamIds?: string[]): IssuePage {
    const filters = [];
    if (visibleTeamIds) {
      if (visibleTeamIds.length === 0) return { items: [], nextCursor: null };
      filters.push(inArray(issues.teamId, visibleTeamIds));
    }
    if (query.teamId) filters.push(eq(issues.teamId, query.teamId));
    if (query.state) filters.push(eq(issues.state, query.state));
    if (query.assigneeType) filters.push(eq(issues.assigneeType, query.assigneeType));
    if (query.assigneeId) filters.push(eq(issues.assigneeId, query.assigneeId));
    if (query.parentId) filters.push(eq(issues.parentId, query.parentId));
    if (query.search) {
      const term = `%${query.search.toLowerCase()}%`;
      filters.push(
        sql`(lower(${issues.identifier}) like ${term} or lower(${issues.title}) like ${term})`,
      );
    }
    if (!query.includeArchived) filters.push(sql`${issues.archivedAt} is null`);
    if (query.cursor) {
      const [createdAt, id] = decodeCursor(query.cursor);
      filters.push(
        or(
          lt(issues.createdAt, createdAt),
          and(eq(issues.createdAt, createdAt), lt(issues.id, id)),
        )!,
      );
    }

    const rows = this.handle.db
      .select()
      .from(issues)
      .where(and(...filters))
      .orderBy(desc(issues.createdAt), desc(issues.id))
      .limit(query.limit + 1)
      .all() as IssueRowView[];

    const hasMore = rows.length > query.limit;
    const page = hasMore ? rows.slice(0, query.limit) : rows;
    const items = page.map((row) => this.view(row, this.labelsOf(row.id)));
    const last = page.at(-1);
    return { items, nextCursor: hasMore && last ? encodeCursor(last) : null };
  }

  listActivities(issueId: string, limit = 100): ActivityView[] {
    const rows = this.handle.db
      .select()
      .from(activities)
      .where(eq(activities.issueId, issueId))
      .orderBy(desc(activities.createdAt), desc(activities.id))
      .limit(limit)
      .all();
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      actorType: row.actorType,
      actorId: row.actorId,
      issueId: row.issueId,
      changes: JSON.parse(row.changes) as ActivityView['changes'],
      metadata: JSON.parse(row.metadata) as ActivityView['metadata'],
      createdAt: row.createdAt,
    }));
  }
}
