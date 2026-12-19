import { createApiClient, type ApiClient } from '../../lib/api.ts';
import { ACCESS_TOKEN_KEY, createSharedTokenStorage } from '../auth/session.ts';
import { groupIssuesByMilestone, type MilestoneLike } from './progress.ts';

export interface ProjectDto {
  teamNames?: Record<string, string>;
  id: string;
  name: string;
  slug: string;
  description: string | null;
  state: string;
  priority: string;
  health: string;
  leadId: string | null;
  startAt: string | null;
  targetAt: string | null;
  version: number;
  /** TAN-11020：服务端派生的更新新鲜度与到期提醒，列表/详情共用。 */
  lastUpdateAt?: string | null;
  healthStale?: boolean;
  dueReminder?: boolean;
  issueCounts: { total: number; done: number; canceled: number };
  startedIssueCount?: number;
  progressPercent: number;
  /** TAN-11013：主团队与全部归属团队；旧后端可能不返回这些字段。 */
  teamId?: string | null;
  primaryTeamId?: string | null;
  teamIds?: string[];
  /** TAN-11015：项目标签（独立于事项标签）与归档状态。 */
  labels?: Array<{ id: string; name: string; color: string; teamId: string | null }>;
  labelIds?: string[];
  archivedAt?: string | null;
  /** TAN-11014：已保存的人类项目成员。 */
  memberIds?: string[];
  /** TAN-11018：当前身份是否可调整项目日期（服务端按团队角色判定）。 */
  canEditDates?: boolean;
}

export interface ProjectMemberDto {
  userId: string;
  name: string;
  email: string | null;
  teams: string[];
  isLead: boolean;
}

export interface ProjectMemberCandidateDto {
  userId: string;
  name: string;
  email: string | null;
  teams: string[];
}

export interface ProjectMembersDto {
  projectId: string;
  leadId: string | null;
  items: ProjectMemberDto[];
  candidates: ProjectMemberCandidateDto[];
  agents: Array<{
    agentId: string;
    name: string;
    role: 'lead' | 'member';
    status: string;
    activeRuns: number;
  }>;
}

export interface ProjectLabelDto {
  id: string;
  name: string;
  color: string;
  description: string | null;
  teamId: string | null;
  isActive: boolean;
  version: number;
  projectCount: number;
}

/** 项目标签管理/关联 API，与事项标签 /api/labels 完全隔离。 */
export class ProjectLabelsApi {
  private readonly client: ApiClient;

  constructor(
    client: ApiClient = createApiClient({
      onError: () => {},
      bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
    }),
  ) {
    this.client = client;
  }

  list(params: { includeInactive?: boolean; query?: string } = {}): Promise<ProjectLabelDto[]> {
    return this.client
      .get<{ items?: ProjectLabelDto[] }>('/api/project-labels', {
        query: {
          ...(params.includeInactive ? { includeInactive: 'true' } : {}),
          ...(params.query ? { query: params.query } : {}),
        },
      })
      .then((body) => body.items ?? []);
  }

  create(input: { name: string; color?: string; teamId?: string | null }): Promise<ProjectLabelDto> {
    return this.client.post<ProjectLabelDto>('/api/project-labels', input);
  }

  update(id: string, input: { version: number; name?: string; color?: string; isActive?: boolean }): Promise<ProjectLabelDto> {
    return this.client.patch<ProjectLabelDto>(`/api/project-labels/${encodeURIComponent(id)}`, input);
  }

  affected(id: string): Promise<{
    items: Array<{ id: string; name: string; slug: string }>;
    requiresConfirm: boolean;
  }> {
    return this.client
      .get<{
        items?: Array<{ id: string; name: string; slug: string }>;
        requiresConfirm?: boolean;
      }>(`/api/project-labels/${encodeURIComponent(id)}/affected`)
      .then((body) => ({
        items: body.items ?? [],
        requiresConfirm: body.requiresConfirm === true,
      }));
  }

  remove(id: string, confirm = false): Promise<void> {
    return this.client.delete<void>(`/api/project-labels/${encodeURIComponent(id)}`, {
      query: confirm ? { confirm: 'true' } : {},
    });
  }

  projectLabels(projectId: string): Promise<ProjectLabelDto[]> {
    return this.client
      .get<{ items?: ProjectLabelDto[] }>(`/api/projects/${encodeURIComponent(projectId)}/labels`)
      .then((body) => body.items ?? []);
  }

  setProjectLabels(projectId: string, labelIds: string[]): Promise<ProjectLabelDto[]> {
    return this.client
      .put<{ items?: ProjectLabelDto[] }>(`/api/projects/${encodeURIComponent(projectId)}/labels`, { labelIds })
      .then((body) => body.items ?? []);
  }
}

export interface MilestoneDto extends MilestoneLike {
  projectId: string;
  description: string | null;
  position: number;
  version: number;
  progressPercent: number;
  overdue: boolean;
}

export interface ProjectDetailDto extends ProjectDto {
  milestones: MilestoneDto[];
  /** TAN-11016：项目详情直出依赖，创建/删除后由前端重新拉取。 */
  dependencies?: ProjectDependencyListDto;
  /** TAN-11017：预置时跳过概览清单/资源的初始拉取（离线渲染与测试用）。 */
  checklist?: ProjectChecklistItemDto[];
  resources?: ProjectResourceDto[];
}

/** TAN-11016：direction 从当前项目视角描述。 */
export interface ProjectDependencyDto {
  id: string;
  projectId: string;
  relatedProjectId: string;
  direction: 'blocks' | 'blocked_by';
  name: string;
  slug: string;
  state: string;
  priority: string;
  health: string;
  startAt: string | null;
  targetAt: string | null;
  archived: boolean;
  createdAt: string;
}

export interface ProjectDependencyListDto {
  items: ProjectDependencyDto[];
  blockedBy: ProjectDependencyDto[];
  blocks: ProjectDependencyDto[];
}

export interface ProjectUpdateDto {
  id: string;
  projectId: string;
  body: string;
  health: string;
  /** TAN-11016：dependency_added / dependency_removed 为依赖变更事件。 */
  kind?: string;
  authorId: string | null;
  /** TAN-11020：作者姓名由服务端 join；系统事件显示「系统」。 */
  authorName?: string | null;
  /** 编辑/撤销事件指向的原更新 ID。 */
  supersedesId?: string | null;
  /** 本次选定的通知对象 ID；仅保存，不代表已投递。 */
  selectedRecipientIds?: string[];
  /** TAN-11090：关联目标稳定 ID 与按权限过滤后的目标详情。 */
  milestoneId?: string | null;
  milestoneName?: string | null;
  milestoneAvailable?: boolean;
  milestoneState?: 'none' | 'available' | 'missing';
  issueId?: string | null;
  issueIdentifier?: string | null;
  issueTitle?: string | null;
  issueTeamId?: string | null;
  issueArchived?: boolean;
  issueAvailable?: boolean;
  issueState?: 'none' | 'available' | 'archived' | 'missing' | 'forbidden';
  editable?: boolean;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export interface ProjectIssueDto {
  id: string;
  identifier: string;
  title: string;
  state: string;
  teamId?: string;
  priority?: string;
  labelIds?: string[];
  sort_order?: number;
  created_at?: string;
  updated_at?: string;
  assignee_type?: 'agent' | 'user' | null;
  assignee_id?: string | null;
  milestone_id: string | null;
  version: number;
}

/** TAN-11017：概览清单项，只属于项目概览，不是正式事项（无编号/状态/负责人）。 */
export interface ProjectChecklistItemDto {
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

/** TAN-11017：资源来源与链接状态由服务端派生，前端不自行猜测。 */
export interface ProjectResourceDto {
  id: string;
  projectId: string;
  kind: 'kb_document' | 'external_link';
  title: string;
  url: string | null;
  kbDocumentId: string | null;
  sourcePath: string | null;
  source: 'kb' | 'external';
  linkStatus: 'linked' | 'source_missing' | 'invalid';
  position: number;
  createdById: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
}

/**
 * TAN-11093（UX07）：与 TAN-11092 服务端 progress-history 严格同构的只读 DTO。
 * measured = 当天有真实写入；continued = 当日无写入、沿用上次实测，不是新测量。
 */
export interface ProjectProgressCountsDto {
  total: number;
  done: number;
  started: number;
  canceled: number;
  progressPercent: number;
}

export interface ProjectProgressPointDto extends ProjectProgressCountsDto {
  date: string;
  measurement: 'measured' | 'continued';
  measuredAt: string | null;
}

export interface ProjectProgressScopeDto {
  key: string;
  type: 'project' | 'milestone' | 'unassigned';
  id: string | null;
  name: string;
  coverageStart: string | null;
  partialCoverage: boolean;
  points: ProjectProgressPointDto[];
  current: ProjectProgressCountsDto;
}

export interface ProjectProgressHistoryDto {
  projectId: string;
  timezone: string;
  from: string;
  to: string;
  generatedAt: string;
  coverageStart: string | null;
  partialCoverage: boolean;
  coverageNote: string | null;
  scopes: ProjectProgressScopeDto[];
}

/** 列表响应同时下发当前身份的写权限，前端据此隐藏无权限的编辑入口。 */
export interface ProjectAssetsDto<T> {
  items: T[];
  canWrite: boolean;
}

/** Daxe 知识库已有文档的可关联选项（只含元数据，不含正文）。 */
export interface KbDocumentOptionDto {
  id: string;
  title: string;
  sourcePath: string;
  collectionId: string;
}

/** 项目/里程碑 API 客户端：只走同源 `/api/projects*`。 */
export class ProjectsApi {
  private readonly client: ApiClient;

  constructor(
    client: ApiClient = createApiClient({
      onError: () => {},
      // 项目详情/子资源在服务端按真实登录身份校验；只靠桌面静态 token 会被当作 admin，
      // 无法验证成员团队与参与团队的可见性。
      bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
    }),
  ) {
    this.client = client;
  }

  list(
    teamId?: string | null,
    filter: { labelIds?: string[]; archived?: boolean; q?: string } | string = {},
  ): Promise<ProjectDto[]> {
    const options = typeof filter === 'string' ? { q: filter } : filter;
    return this.client.get<ProjectDto[]>('/api/projects', {
      query: {
        ...(teamId ? { teamId } : {}),
        ...(options.labelIds?.length ? { labelIds: options.labelIds.join(',') } : {}),
        ...(options.archived ? { archived: 'true' } : {}),
        ...(options.q?.trim() ? { q: options.q.trim() } : {}),
      },
    });
  }

  detail(id: string): Promise<ProjectDetailDto> {
    return this.client.get<ProjectDetailDto>(`/api/projects/${encodeURIComponent(id)}`);
  }

  issues(id: string, state?: string): Promise<ProjectIssueDto[]> {
    return this.client.get<ProjectIssueDto[]>(`/api/projects/${encodeURIComponent(id)}/issues`, {
      query: state ? { state } : {},
    });
  }

  /**
   * TAN-11093：只读取服务端真实历史序列。signal 用于 A→B 切换时取消旧请求；
   * 不传 milestoneId 取项目范围，传里程碑 ID 只取该范围，未分配用 groupBy 取 __none__ scope。
   */
  progressHistory(
    id: string,
    params: { from: string; to: string; timezone?: string; milestoneId?: string; groupBy?: 'milestone' },
    signal?: AbortSignal,
  ): Promise<ProjectProgressHistoryDto> {
    return this.client.get<ProjectProgressHistoryDto>(
      `/api/projects/${encodeURIComponent(id)}/progress-history`,
      {
        query: {
          from: params.from,
          to: params.to,
          ...(params.timezone ? { timezone: params.timezone } : {}),
          ...(params.milestoneId ? { milestoneId: params.milestoneId } : {}),
          ...(params.groupBy ? { groupBy: params.groupBy } : {}),
        },
        ...(signal ? { signal } : {}),
        // 切换范围时旧的迟到结果必须被丢弃；重试交给界面上的显式按钮。
        retries: 0,
      },
    );
  }

  /** TAN-11090：按 keyset 游标分页；游标与服务端排序键 (createdAt, id) 一致。 */
  updatesPage(
    id: string,
    options: { limit?: number; before?: string | null; signal?: AbortSignal } = {},
  ): Promise<{ items: ProjectUpdateDto[]; nextCursor: string | null }> {
    return this.client.get<{ items?: ProjectUpdateDto[]; nextCursor?: string | null }>(
      `/api/projects/${encodeURIComponent(id)}/updates`,
      {
        query: {
          ...(options.limit ? { limit: options.limit } : {}),
          ...(options.before ? { before: options.before } : {}),
        },
        ...(options.signal ? { signal: options.signal } : {}),
      },
    ).then((body) => ({
      items: body.items ?? [],
      nextCursor: body.nextCursor ?? null,
    }));
  }

  /** 保留原调用方：默认取第一页。 */
  updates(id: string): Promise<ProjectUpdateDto[]> {
    return this.updatesPage(id).then((page) => page.items);
  }

  createUpdate(
    id: string,
    input: {
      body: string;
      health?: string;
      notify?: boolean;
      issueId?: string;
      milestoneId?: string;
    },
  ): Promise<ProjectUpdateDto> {
    return this.client.post<ProjectUpdateDto>(
      `/api/projects/${encodeURIComponent(id)}/updates`,
      input,
    );
  }

  /** TAN-11020：编辑追加更正事件，不覆盖原更新。 */
  editUpdate(
    id: string,
    updateId: string,
    input: { version: number; body: string; health?: string; notify?: boolean },
  ): Promise<ProjectUpdateDto> {
    return this.client.patch<ProjectUpdateDto>(
      `/api/projects/${encodeURIComponent(id)}/updates/${encodeURIComponent(updateId)}`,
      input,
    );
  }

  /** TAN-11020：撤销追加事件，原更新及历史保留。 */
  revokeUpdate(
    id: string,
    updateId: string,
    input: { version: number; reason?: string; notify?: boolean },
  ): Promise<ProjectUpdateDto> {
    return this.client.post<ProjectUpdateDto>(
      `/api/projects/${encodeURIComponent(id)}/updates/${encodeURIComponent(updateId)}/revoke`,
      input,
    );
  }

  /** TAN-11016：两端方向由服务端从同一行派生，刷新后 A/B 视角必然一致。 */
  dependencies(id: string): Promise<ProjectDependencyListDto> {
    return this.client.get<ProjectDependencyListDto>(
      `/api/projects/${encodeURIComponent(id)}/dependencies`,
    );
  }

  addDependency(
    id: string,
    input: { relatedProjectId: string; direction: 'blocks' | 'blocked_by' },
  ): Promise<ProjectDependencyDto> {
    return this.client.post<ProjectDependencyDto>(
      `/api/projects/${encodeURIComponent(id)}/dependencies`,
      input,
    );
  }

  removeDependency(id: string, relationId: string): Promise<void> {
    return this.client.delete<void>(
      `/api/projects/${encodeURIComponent(id)}/dependencies/${encodeURIComponent(relationId)}`,
    );
  }

  createProject(input: {
    name: string;
    slug: string;
    targetAt?: string;
    teamIds?: string[];
    teamId?: string;
    labelIds?: string[];
    memberIds?: string[];
    leadId?: string;
  }): Promise<ProjectDto> {
    return this.client.post<ProjectDto>('/api/projects', input);
  }

  updateProject(
    id: string,
    input: {
      version: number;
      /** TAN-11018：日期按 UTC 零点写入，服务端校验权限与版本。 */
      startAt?: string | null;
      targetAt?: string | null;
      teamIds?: string[];
      teamId?: string | null;
      detachRemovedTeamIssues?: boolean;
      labelIds?: string[];
      archived?: boolean;
    },
  ): Promise<ProjectDto> {
    return this.client.patch<ProjectDto>(`/api/projects/${encodeURIComponent(id)}`, input);
  }

  /** TAN-11014：人类项目成员与 Agent 成员池分开读取和编辑。 */
  members(id: string): Promise<ProjectMembersDto> {
    return this.client.get<ProjectMembersDto>(`/api/projects/${encodeURIComponent(id)}/members`);
  }

  replaceMembers(
    id: string,
    input: { memberIds: string[]; leadId?: string | null },
  ): Promise<ProjectMembersDto> {
    return this.client.request<ProjectMembersDto>(
      `/api/projects/${encodeURIComponent(id)}/members`,
      { method: 'PUT', body: input },
    );
  }

  addMember(id: string, userId: string): Promise<ProjectMembersDto> {
    return this.client.post<ProjectMembersDto>(
      `/api/projects/${encodeURIComponent(id)}/members`,
      { userId },
    );
  }

  removeMember(id: string, userId: string): Promise<ProjectMembersDto> {
    return this.client.request<ProjectMembersDto>(
      `/api/projects/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`,
      { method: 'DELETE' },
    );
  }

  setLead(id: string, leadId: string | null): Promise<ProjectMembersDto> {
    return this.client.patch<ProjectMembersDto>(
      `/api/projects/${encodeURIComponent(id)}/lead`,
      { leadId },
    );
  }

  /** TAN-11017：项目概览清单项（可勾选、可重排、带乐观锁）。 */
  checklist(id: string): Promise<ProjectAssetsDto<ProjectChecklistItemDto>> {
    return this.client
      .get<{ items?: ProjectChecklistItemDto[]; canWrite?: boolean }>(
        `/api/projects/${encodeURIComponent(id)}/checklist`,
      )
      .then((body) => ({ items: body.items ?? [], canWrite: body.canWrite !== false }));
  }

  addChecklistItem(id: string, input: { title: string; position?: number }): Promise<ProjectChecklistItemDto> {
    return this.client.post<ProjectChecklistItemDto>(
      `/api/projects/${encodeURIComponent(id)}/checklist`,
      input,
    );
  }

  updateChecklistItem(
    id: string,
    itemId: string,
    input: { version: number; title?: string; isDone?: boolean; position?: number },
  ): Promise<ProjectChecklistItemDto> {
    return this.client.patch<ProjectChecklistItemDto>(
      `/api/projects/${encodeURIComponent(id)}/checklist/${encodeURIComponent(itemId)}`,
      input,
    );
  }

  removeChecklistItem(id: string, itemId: string, version: number): Promise<void> {
    return this.client.delete<void>(
      `/api/projects/${encodeURIComponent(id)}/checklist/${encodeURIComponent(itemId)}`,
      { query: { version } },
    );
  }

  reorderChecklist(
    id: string,
    items: Array<{ id: string; version: number }>,
  ): Promise<ProjectChecklistItemDto[]> {
    return this.client
      .put<{ items?: ProjectChecklistItemDto[] }>(
        `/api/projects/${encodeURIComponent(id)}/checklist/order`,
        { items },
      )
      .then((body) => body.items ?? []);
  }

  /** TAN-11017：文档与外部链接资源（添加/编辑/移除/重排）。 */
  resources(id: string): Promise<ProjectAssetsDto<ProjectResourceDto>> {
    return this.client
      .get<{ items?: ProjectResourceDto[]; canWrite?: boolean }>(
        `/api/projects/${encodeURIComponent(id)}/resources`,
      )
      .then((body) => ({ items: body.items ?? [], canWrite: body.canWrite !== false }));
  }

  kbDocumentOptions(id: string): Promise<KbDocumentOptionDto[]> {
    return this.client
      .get<{ items?: KbDocumentOptionDto[] }>(
        `/api/projects/${encodeURIComponent(id)}/resources/kb-documents`,
      )
      .then((body) => body.items ?? []);
  }

  addResource(
    id: string,
    input: {
      kind: 'kb_document' | 'external_link';
      title?: string;
      url?: string;
      kbDocumentId?: string;
      position?: number;
    },
  ): Promise<ProjectResourceDto> {
    return this.client.post<ProjectResourceDto>(
      `/api/projects/${encodeURIComponent(id)}/resources`,
      input,
    );
  }

  updateResource(
    id: string,
    resourceId: string,
    input: { version: number; title?: string; url?: string; kbDocumentId?: string; position?: number },
  ): Promise<ProjectResourceDto> {
    return this.client.patch<ProjectResourceDto>(
      `/api/projects/${encodeURIComponent(id)}/resources/${encodeURIComponent(resourceId)}`,
      input,
    );
  }

  removeResource(id: string, resourceId: string, version: number): Promise<void> {
    return this.client.delete<void>(
      `/api/projects/${encodeURIComponent(id)}/resources/${encodeURIComponent(resourceId)}`,
      { query: { version } },
    );
  }

  reorderResources(
    id: string,
    items: Array<{ id: string; version: number }>,
  ): Promise<ProjectResourceDto[]> {
    return this.client
      .put<{ items?: ProjectResourceDto[] }>(
        `/api/projects/${encodeURIComponent(id)}/resources/order`,
        { items },
      )
      .then((body) => body.items ?? []);
  }

  createMilestone(
    projectId: string,
    input: { name: string; targetAt?: string; state?: string },
  ): Promise<MilestoneDto> {
    return this.client.post<MilestoneDto>(
      `/api/projects/${encodeURIComponent(projectId)}/milestones`,
      input,
    );
  }

  updateMilestone(
    id: string,
    input: { version: number; name?: string; targetAt?: string | null; state?: string },
  ): Promise<MilestoneDto> {
    return this.client.patch<MilestoneDto>(`/api/milestones/${encodeURIComponent(id)}`, input);
  }

  deleteMilestone(id: string): Promise<void> {
    return this.client.delete<void>(`/api/milestones/${encodeURIComponent(id)}`);
  }

  /** 重排只提交顺序；服务端校验归属、重复和版本。 */
  reorderMilestones(projectId: string, ids: readonly string[]): Promise<MilestoneDto[]> {
    return this.client
      .request<{ items: MilestoneDto[] }>(
        `/api/projects/${encodeURIComponent(projectId)}/milestones/order`,
        { method: 'PUT', body: { ids: [...ids] } },
      )
      .then((body) => body.items ?? []);
  }

  /** 事项在里程碑之间移动；projectId 显式带上，服务端按最终归属做跨项目校验。 */
  moveIssue(
    issueId: string,
    input: { version: number; projectId: string; milestoneId: string | null },
  ): Promise<unknown> {
    return this.client.patch(`/api/issues/${encodeURIComponent(issueId)}`, input);
  }
}

/** 拉取项目详情并组装「按里程碑分组」的 issue 列表。 */
export async function loadProjectBoard(
  api: ProjectsApi,
  projectId: string,
): Promise<{ project: ProjectDetailDto; groups: Array<{ id: string; name: string; issues: ProjectIssueDto[] }> }> {
  const [project, issues] = await Promise.all([api.detail(projectId), api.issues(projectId)]);
  const normalized = issues.map((issue) => ({ ...issue, milestoneId: issue.milestone_id }));
  const groups = groupIssuesByMilestone(normalized, project.milestones);
  // TAN-11019：未分配组常驻，事项才能从任意里程碑移回“未分配”。
  if (!groups.some((group) => group.id === '__none__')) {
    groups.push({ id: '__none__', name: '未分配', issues: [] });
  }
  return { project, groups };
}
