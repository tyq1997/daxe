/**
 * AND-8：同步字段白名单与导入字段规范化。
 *
 * `ISSUE_FIELD_COLUMNS` 是 API camelCase → SQLite snake_case 的唯一映射；
 * push 更新、首次导入、快照和活动 diff 都从这里取，避免两套字段定义漂移。
 */

/** 可被在线/离线更新写入的事项字段（不含 id/version/审计列）。 */
export const ISSUE_FIELD_COLUMNS: Record<string, string> = {
  title: 'title',
  description: 'description',
  state: 'state',
  priority: 'priority',
  assigneeType: 'assignee_type',
  assigneeId: 'assignee_id',
  projectId: 'project_id',
  milestoneId: 'milestone_id',
  parentId: 'parent_id',
  estimate: 'estimate',
  dueAt: 'due_at',
};

export const ISSUE_FIELDS = new Set(Object.keys(ISSUE_FIELD_COLUMNS));

/** 首次导入额外允许携带的只读/创建字段。 */
export const ISSUE_IMPORT_FIELDS = new Set([
  'identifier',
  'teamId',
  'archivedAt',
  'createdAt',
  'updatedAt',
]);

export const ISSUE_STATES = [
  'backlog',
  'todo',
  'in_progress',
  'in_review',
  'done',
  'canceled',
] as const;
export const ISSUE_PRIORITIES = ['none', 'low', 'medium', 'high', 'urgent'] as const;

export type IssueState = (typeof ISSUE_STATES)[number];
export type IssuePriority = (typeof ISSUE_PRIORITIES)[number];

export interface NormalizedIssueFields {
  title: string;
  description: string | null;
  state: IssueState;
  priority: IssuePriority;
  assigneeType: 'user' | 'agent' | null;
  assigneeId: string | null;
  projectId: string | null;
  milestoneId: string | null;
  parentId: string | null;
  estimate: number | null;
  dueAt: string | null;
  archivedAt: string | null;
  identifier: string | null;
  createdAt: string;
  updatedAt: string;
}

export type NormalizeIssueResult =
  { ok: true; fields: NormalizedIssueFields } | { ok: false; error: string };

function text(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function timestamp(value: unknown, fallback: string): string {
  const candidate = text(value);
  if (!candidate) return fallback;
  const parsed = Date.parse(candidate);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : fallback;
}

/**
 * 把本地导出/客户端 create 的字段规范成可写入 issues 行的结构。
 * 只返回白名单字段；非法枚举/类型返回逐条错误，由调用方决定跳过还是整批失败。
 */
export function normalizeIssueFields(
  input: Record<string, unknown>,
  fallbackNow = new Date().toISOString(),
): NormalizeIssueResult {
  const title = text(input['title']);
  if (!title) return { ok: false, error: '缺少事项标题' };
  if (title.length > 2000) return { ok: false, error: '事项标题过长' };

  const state = text(input['state']) ?? 'backlog';
  if (!(ISSUE_STATES as readonly string[]).includes(state)) {
    return { ok: false, error: `未知状态：${state}` };
  }
  const priority = text(input['priority']) ?? 'none';
  if (!(ISSUE_PRIORITIES as readonly string[]).includes(priority)) {
    return { ok: false, error: `未知优先级：${priority}` };
  }

  const assigneeTypeRaw = text(input['assigneeType']);
  const assigneeType =
    assigneeTypeRaw === 'user' || assigneeTypeRaw === 'agent' ? assigneeTypeRaw : null;
  if (assigneeTypeRaw && !assigneeType)
    return { ok: false, error: `未知负责人类型：${assigneeTypeRaw}` };
  const assigneeId = text(input['assigneeId']);
  if ((assigneeType === null) !== (assigneeId === null)) {
    return { ok: false, error: '负责人类型与负责人 ID 必须同时存在' };
  }

  let estimate: number | null = null;
  if (input['estimate'] !== null && input['estimate'] !== undefined && input['estimate'] !== '') {
    estimate = Number(input['estimate']);
    if (!Number.isInteger(estimate) || estimate < 0 || estimate > 100) {
      return { ok: false, error: '估点必须是 0–100 的整数' };
    }
  }

  return {
    ok: true,
    fields: {
      title,
      description: text(input['description']),
      state: state as IssueState,
      priority: priority as IssuePriority,
      assigneeType,
      assigneeId,
      projectId: text(input['projectId']),
      milestoneId: text(input['milestoneId']),
      parentId: text(input['parentId']),
      estimate,
      dueAt: text(input['dueAt']),
      archivedAt: text(input['archivedAt']),
      identifier: text(input['identifier']),
      createdAt: timestamp(input['createdAt'], fallbackNow),
      updatedAt: timestamp(input['updatedAt'], fallbackNow),
    },
  };
}

/** 只挑选可更新字段；未知字段忽略，防止客户端越权写列。 */
export function pickIssueFields(input: Record<string, unknown>): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(input)) {
    if (ISSUE_FIELDS.has(field)) picked[field] = value;
  }
  return picked;
}

/* ------------------------------------------------------------------ *
 * TAN-11175：项目 / 里程碑 / 评论 / 团队映射的字段白名单与规范化。
 * 与 issue 一样，白名单是 API camelCase → SQLite snake_case 的唯一来源。
 * ------------------------------------------------------------------ */

export const PROJECT_FIELD_COLUMNS: Record<string, string> = {
  name: 'name',
  description: 'description',
  state: 'state',
  priority: 'priority',
  health: 'health',
  leadId: 'lead_id',
  startAt: 'start_at',
  targetAt: 'target_at',
  archivedAt: 'archived_at',
};

export const PROJECT_FIELDS = new Set(Object.keys(PROJECT_FIELD_COLUMNS));
export const PROJECT_IMPORT_FIELDS = new Set(['slug', 'teamIds', 'teamId']);

export const PROJECT_STATES = ['planned', 'in_progress', 'completed', 'canceled'] as const;
export const PROJECT_PRIORITIES = ['none', 'low', 'medium', 'high', 'urgent'] as const;
export const PROJECT_HEALTHS = ['on_track', 'at_risk', 'off_track'] as const;

export const MILESTONE_FIELD_COLUMNS: Record<string, string> = {
  name: 'name',
  description: 'description',
  targetAt: 'target_at',
  state: 'state',
  position: 'position',
};

export const MILESTONE_FIELDS = new Set(Object.keys(MILESTONE_FIELD_COLUMNS));
export const MILESTONE_IMPORT_FIELDS = new Set(['projectId']);
export const MILESTONE_STATES = ['open', 'done', 'canceled'] as const;

export const COMMENT_FIELD_COLUMNS: Record<string, string> = {
  body: 'body',
  authorType: 'author_type',
  authorId: 'author_id',
  editedAt: 'edited_at',
  deletedAt: 'deleted_at',
};

export const COMMENT_FIELDS = new Set(Object.keys(COMMENT_FIELD_COLUMNS));
export const COMMENT_IMPORT_FIELDS = new Set([
  'issueId',
  'parentId',
  'createdAt',
  'updatedAt',
  'deleted',
]);
export const COMMENT_AUTHOR_TYPES = ['user', 'agent', 'system'] as const;

export const TEAM_FIELD_COLUMNS: Record<string, string> = {
  name: 'name',
  key: 'key',
  icon: 'icon',
  timezone: 'timezone',
  cycleLengthDays: 'cycle_length_days',
};

export type TeamAuthorType = (typeof COMMENT_AUTHOR_TYPES)[number];

export interface NormalizedProjectFields {
  name: string;
  slug: string | null;
  description: string | null;
  state: (typeof PROJECT_STATES)[number];
  priority: (typeof PROJECT_PRIORITIES)[number];
  health: (typeof PROJECT_HEALTHS)[number];
  leadId: string | null;
  startAt: string | null;
  targetAt: string | null;
  archivedAt: string | null;
  teamIds: string[];
}

export interface NormalizedMilestoneFields {
  projectId: string | null;
  name: string;
  description: string | null;
  targetAt: string | null;
  state: (typeof MILESTONE_STATES)[number];
  position: number;
  createdAt: string;
  updatedAt: string;
}

export interface NormalizedCommentFields {
  issueId: string | null;
  body: string;
  authorType: TeamAuthorType;
  authorId: string;
  parentId: string | null;
  editedAt: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

function stringList(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  return [...new Set(raw.map((item) => text(item)).filter((item): item is string => !!item))];
}

/** slug 由客户端提供时必须合法；缺失时由创建方按名称生成。 */
export function isValidProjectSlug(slug: string): boolean {
  return /^[a-z0-9][a-z0-9-]*$/.test(slug) && slug.length <= 120;
}

export function normalizeProjectFields(
  input: Record<string, unknown>,
): { ok: true; fields: NormalizedProjectFields } | { ok: false; error: string } {
  const name = text(input['name']);
  if (!name) return { ok: false, error: '缺少项目名称' };
  if (name.length > 200) return { ok: false, error: '项目名称过长' };

  const slug = text(input['slug']);
  if (slug && !isValidProjectSlug(slug)) {
    return { ok: false, error: '项目 slug 只能是小写字母、数字与连字符' };
  }

  const state = text(input['state']) ?? 'planned';
  if (!(PROJECT_STATES as readonly string[]).includes(state)) {
    return { ok: false, error: `未知项目状态：${state}` };
  }
  const priority = text(input['priority']) ?? 'none';
  if (!(PROJECT_PRIORITIES as readonly string[]).includes(priority)) {
    return { ok: false, error: `未知项目优先级：${priority}` };
  }
  const health = text(input['health']) ?? 'on_track';
  if (!(PROJECT_HEALTHS as readonly string[]).includes(health)) {
    return { ok: false, error: `未知项目健康度：${health}` };
  }

  const teamIds = stringList(input['teamIds'] ?? input['teamId']);
  return {
    ok: true,
    fields: {
      name,
      slug,
      description: text(input['description']),
      state: state as NormalizedProjectFields['state'],
      priority: priority as NormalizedProjectFields['priority'],
      health: health as NormalizedProjectFields['health'],
      leadId: text(input['leadId']),
      startAt: text(input['startAt']),
      targetAt: text(input['targetAt']),
      archivedAt: text(input['archivedAt']),
      teamIds,
    },
  };
}

export function normalizeMilestoneFields(
  input: Record<string, unknown>,
  fallbackNow = new Date().toISOString(),
): { ok: true; fields: NormalizedMilestoneFields } | { ok: false; error: string } {
  const name = text(input['name']);
  if (!name) return { ok: false, error: '缺少里程碑名称' };
  if (name.length > 500) return { ok: false, error: '里程碑名称过长' };

  const state = text(input['state']) ?? 'open';
  if (!(MILESTONE_STATES as readonly string[]).includes(state)) {
    return { ok: false, error: `未知里程碑状态：${state}` };
  }
  let position = 0;
  if (input['position'] !== null && input['position'] !== undefined && input['position'] !== '') {
    position = Number(input['position']);
    if (!Number.isInteger(position) || position < 0) {
      return { ok: false, error: '里程碑顺序必须是非负整数' };
    }
  }
  return {
    ok: true,
    fields: {
      projectId: text(input['projectId']),
      name,
      description: text(input['description']),
      targetAt: text(input['targetAt']),
      state: state as NormalizedMilestoneFields['state'],
      position,
      createdAt: timestamp(input['createdAt'], fallbackNow),
      updatedAt: timestamp(input['updatedAt'], fallbackNow),
    },
  };
}

export function normalizeCommentFields(
  input: Record<string, unknown>,
  fallbackNow = new Date().toISOString(),
  defaultAuthorId = 'local-user',
): { ok: true; fields: NormalizedCommentFields } | { ok: false; error: string } {
  const body = text(input['body']);
  if (!body) return { ok: false, error: '评论不能为空' };
  if (body.length > 20000) return { ok: false, error: '评论过长' };

  const authorTypeRaw = text(input['authorType']) ?? 'user';
  if (!(COMMENT_AUTHOR_TYPES as readonly string[]).includes(authorTypeRaw)) {
    return { ok: false, error: `未知评论作者类型：${authorTypeRaw}` };
  }
  const authorId = text(input['authorId']) ?? defaultAuthorId;
  if (!authorId) return { ok: false, error: '缺少评论作者' };

  return {
    ok: true,
    fields: {
      issueId: text(input['issueId']),
      body,
      authorType: authorTypeRaw as TeamAuthorType,
      authorId,
      parentId: text(input['parentId']),
      editedAt: text(input['editedAt']),
      createdAt: timestamp(input['createdAt'], fallbackNow),
      updatedAt: timestamp(input['updatedAt'], fallbackNow),
      deletedAt: text(input['deletedAt']),
    },
  };
}

/** 团队映射条目只读取显式云端目标；不存在时按同 ID / 同 key 回退。 */
export function teamMappingTarget(input: Record<string, unknown>): {
  cloudTeamId: string | null;
  key: string | null;
  name: string | null;
} {
  return {
    cloudTeamId: text(input['cloudTeamId']) ?? text(input['teamId']),
    key: text(input['key']),
    name: text(input['name']),
  };
}
