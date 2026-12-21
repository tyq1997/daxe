import { type ApiClient } from '../../lib/api.ts';
import { type MilestoneLike } from './progress.ts';
export interface ProjectDto {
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
    issueCounts: {
        total: number;
        done: number;
        canceled: number;
    };
    progressPercent: number;
    /** TAN-11013：主团队与全部归属团队；旧后端可能不返回这些字段。 */
    teamId?: string | null;
    primaryTeamId?: string | null;
    teamIds?: string[];
    /** TAN-11015：项目标签（独立于事项标签）与归档状态。 */
    labels?: Array<{
        id: string;
        name: string;
        color: string;
        teamId: string | null;
    }>;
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
export declare class ProjectLabelsApi {
    private readonly client;
    constructor(client?: ApiClient);
    list(params?: {
        includeInactive?: boolean;
        query?: string;
    }): Promise<ProjectLabelDto[]>;
    create(input: {
        name: string;
        color?: string;
        teamId?: string | null;
    }): Promise<ProjectLabelDto>;
    update(id: string, input: {
        version: number;
        name?: string;
        color?: string;
        isActive?: boolean;
    }): Promise<ProjectLabelDto>;
    affected(id: string): Promise<{
        items: Array<{
            id: string;
            name: string;
            slug: string;
        }>;
        requiresConfirm: boolean;
    }>;
    remove(id: string, confirm?: boolean): Promise<void>;
    projectLabels(projectId: string): Promise<ProjectLabelDto[]>;
    setProjectLabels(projectId: string, labelIds: string[]): Promise<ProjectLabelDto[]>;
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
export declare class ProjectsApi {
    private readonly client;
    constructor(client?: ApiClient);
    list(teamId?: string | null, filter?: {
        labelIds?: string[];
        archived?: boolean;
        q?: string;
    } | string): Promise<ProjectDto[]>;
    detail(id: string): Promise<ProjectDetailDto>;
    issues(id: string, state?: string): Promise<ProjectIssueDto[]>;
    updates(id: string): Promise<ProjectUpdateDto[]>;
    createUpdate(id: string, input: {
        body: string;
        health?: string;
        notify?: boolean;
    }): Promise<ProjectUpdateDto>;
    /** TAN-11020：编辑追加更正事件，不覆盖原更新。 */
    editUpdate(id: string, updateId: string, input: {
        version: number;
        body: string;
        health?: string;
        notify?: boolean;
    }): Promise<ProjectUpdateDto>;
    /** TAN-11020：撤销追加事件，原更新及历史保留。 */
    revokeUpdate(id: string, updateId: string, input: {
        version: number;
        reason?: string;
        notify?: boolean;
    }): Promise<ProjectUpdateDto>;
    /** TAN-11016：两端方向由服务端从同一行派生，刷新后 A/B 视角必然一致。 */
    dependencies(id: string): Promise<ProjectDependencyListDto>;
    addDependency(id: string, input: {
        relatedProjectId: string;
        direction: 'blocks' | 'blocked_by';
    }): Promise<ProjectDependencyDto>;
    removeDependency(id: string, relationId: string): Promise<void>;
    createProject(input: {
        name: string;
        slug: string;
        targetAt?: string;
        teamIds?: string[];
        teamId?: string;
        labelIds?: string[];
        memberIds?: string[];
        leadId?: string;
    }): Promise<ProjectDto>;
    updateProject(id: string, input: {
        version: number;
        /** TAN-11018：日期按 UTC 零点写入，服务端校验权限与版本。 */
        startAt?: string | null;
        targetAt?: string | null;
        teamIds?: string[];
        teamId?: string | null;
        detachRemovedTeamIssues?: boolean;
        labelIds?: string[];
        archived?: boolean;
    }): Promise<ProjectDto>;
    /** TAN-11014：人类项目成员与 Agent 成员池分开读取和编辑。 */
    members(id: string): Promise<ProjectMembersDto>;
    replaceMembers(id: string, input: {
        memberIds: string[];
        leadId?: string | null;
    }): Promise<ProjectMembersDto>;
    addMember(id: string, userId: string): Promise<ProjectMembersDto>;
    removeMember(id: string, userId: string): Promise<ProjectMembersDto>;
    setLead(id: string, leadId: string | null): Promise<ProjectMembersDto>;
    /** TAN-11017：项目概览清单项（可勾选、可重排、带乐观锁）。 */
    checklist(id: string): Promise<ProjectAssetsDto<ProjectChecklistItemDto>>;
    addChecklistItem(id: string, input: {
        title: string;
        position?: number;
    }): Promise<ProjectChecklistItemDto>;
    updateChecklistItem(id: string, itemId: string, input: {
        version: number;
        title?: string;
        isDone?: boolean;
        position?: number;
    }): Promise<ProjectChecklistItemDto>;
    removeChecklistItem(id: string, itemId: string, version: number): Promise<void>;
    reorderChecklist(id: string, items: Array<{
        id: string;
        version: number;
    }>): Promise<ProjectChecklistItemDto[]>;
    /** TAN-11017：文档与外部链接资源（添加/编辑/移除/重排）。 */
    resources(id: string): Promise<ProjectAssetsDto<ProjectResourceDto>>;
    kbDocumentOptions(id: string): Promise<KbDocumentOptionDto[]>;
    addResource(id: string, input: {
        kind: 'kb_document' | 'external_link';
        title?: string;
        url?: string;
        kbDocumentId?: string;
        position?: number;
    }): Promise<ProjectResourceDto>;
    updateResource(id: string, resourceId: string, input: {
        version: number;
        title?: string;
        url?: string;
        kbDocumentId?: string;
        position?: number;
    }): Promise<ProjectResourceDto>;
    removeResource(id: string, resourceId: string, version: number): Promise<void>;
    reorderResources(id: string, items: Array<{
        id: string;
        version: number;
    }>): Promise<ProjectResourceDto[]>;
    createMilestone(projectId: string, input: {
        name: string;
        targetAt?: string;
        state?: string;
    }): Promise<MilestoneDto>;
    updateMilestone(id: string, input: {
        version: number;
        name?: string;
        targetAt?: string | null;
        state?: string;
    }): Promise<MilestoneDto>;
    deleteMilestone(id: string): Promise<void>;
    /** 重排只提交顺序；服务端校验归属、重复和版本。 */
    reorderMilestones(projectId: string, ids: readonly string[]): Promise<MilestoneDto[]>;
    /** 事项在里程碑之间移动；projectId 显式带上，服务端按最终归属做跨项目校验。 */
    moveIssue(issueId: string, input: {
        version: number;
        projectId: string;
        milestoneId: string | null;
    }): Promise<unknown>;
}
/** 拉取项目详情并组装「按里程碑分组」的 issue 列表。 */
export declare function loadProjectBoard(api: ProjectsApi, projectId: string): Promise<{
    project: ProjectDetailDto;
    groups: Array<{
        id: string;
        name: string;
        issues: ProjectIssueDto[];
    }>;
}>;
