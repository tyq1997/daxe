import { createApiClient } from "../../lib/api.js";
import { ACCESS_TOKEN_KEY, createSharedTokenStorage } from "../auth/session.js";
import { groupIssuesByMilestone } from "./progress.js";
/** 项目标签管理/关联 API，与事项标签 /api/labels 完全隔离。 */
export class ProjectLabelsApi {
    client;
    constructor(client = createApiClient({
        onError: () => { },
        bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
    })) {
        this.client = client;
    }
    list(params = {}) {
        return this.client
            .get('/api/project-labels', {
            query: {
                ...(params.includeInactive ? { includeInactive: 'true' } : {}),
                ...(params.query ? { query: params.query } : {}),
            },
        })
            .then((body) => body.items ?? []);
    }
    create(input) {
        return this.client.post('/api/project-labels', input);
    }
    update(id, input) {
        return this.client.patch(`/api/project-labels/${encodeURIComponent(id)}`, input);
    }
    affected(id) {
        return this.client
            .get(`/api/project-labels/${encodeURIComponent(id)}/affected`)
            .then((body) => ({
            items: body.items ?? [],
            requiresConfirm: body.requiresConfirm === true,
        }));
    }
    remove(id, confirm = false) {
        return this.client.delete(`/api/project-labels/${encodeURIComponent(id)}`, {
            query: confirm ? { confirm: 'true' } : {},
        });
    }
    projectLabels(projectId) {
        return this.client
            .get(`/api/projects/${encodeURIComponent(projectId)}/labels`)
            .then((body) => body.items ?? []);
    }
    setProjectLabels(projectId, labelIds) {
        return this.client
            .put(`/api/projects/${encodeURIComponent(projectId)}/labels`, { labelIds })
            .then((body) => body.items ?? []);
    }
}
/** 项目/里程碑 API 客户端：只走同源 `/api/projects*`。 */
export class ProjectsApi {
    client;
    constructor(client = createApiClient({
        onError: () => { },
        // 项目详情/子资源在服务端按真实登录身份校验；只靠桌面静态 token 会被当作 admin，
        // 无法验证成员团队与参与团队的可见性。
        bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
    })) {
        this.client = client;
    }
    list(teamId, filter = {}) {
        const options = typeof filter === 'string' ? { q: filter } : filter;
        return this.client.get('/api/projects', {
            query: {
                ...(teamId ? { teamId } : {}),
                ...(options.labelIds?.length ? { labelIds: options.labelIds.join(',') } : {}),
                ...(options.archived ? { archived: 'true' } : {}),
                ...(options.q?.trim() ? { q: options.q.trim() } : {}),
            },
        });
    }
    detail(id) {
        return this.client.get(`/api/projects/${encodeURIComponent(id)}`);
    }
    issues(id, state) {
        return this.client.get(`/api/projects/${encodeURIComponent(id)}/issues`, {
            query: state ? { state } : {},
        });
    }
    updates(id) {
        return this.client.get(`/api/projects/${encodeURIComponent(id)}/updates`).then((body) => body.items ?? []);
    }
    createUpdate(id, input) {
        return this.client.post(`/api/projects/${encodeURIComponent(id)}/updates`, input);
    }
    /** TAN-11020：编辑追加更正事件，不覆盖原更新。 */
    editUpdate(id, updateId, input) {
        return this.client.patch(`/api/projects/${encodeURIComponent(id)}/updates/${encodeURIComponent(updateId)}`, input);
    }
    /** TAN-11020：撤销追加事件，原更新及历史保留。 */
    revokeUpdate(id, updateId, input) {
        return this.client.post(`/api/projects/${encodeURIComponent(id)}/updates/${encodeURIComponent(updateId)}/revoke`, input);
    }
    /** TAN-11016：两端方向由服务端从同一行派生，刷新后 A/B 视角必然一致。 */
    dependencies(id) {
        return this.client.get(`/api/projects/${encodeURIComponent(id)}/dependencies`);
    }
    addDependency(id, input) {
        return this.client.post(`/api/projects/${encodeURIComponent(id)}/dependencies`, input);
    }
    removeDependency(id, relationId) {
        return this.client.delete(`/api/projects/${encodeURIComponent(id)}/dependencies/${encodeURIComponent(relationId)}`);
    }
    createProject(input) {
        return this.client.post('/api/projects', input);
    }
    updateProject(id, input) {
        return this.client.patch(`/api/projects/${encodeURIComponent(id)}`, input);
    }
    /** TAN-11014：人类项目成员与 Agent 成员池分开读取和编辑。 */
    members(id) {
        return this.client.get(`/api/projects/${encodeURIComponent(id)}/members`);
    }
    replaceMembers(id, input) {
        return this.client.request(`/api/projects/${encodeURIComponent(id)}/members`, { method: 'PUT', body: input });
    }
    addMember(id, userId) {
        return this.client.post(`/api/projects/${encodeURIComponent(id)}/members`, { userId });
    }
    removeMember(id, userId) {
        return this.client.request(`/api/projects/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`, { method: 'DELETE' });
    }
    setLead(id, leadId) {
        return this.client.patch(`/api/projects/${encodeURIComponent(id)}/lead`, { leadId });
    }
    /** TAN-11017：项目概览清单项（可勾选、可重排、带乐观锁）。 */
    checklist(id) {
        return this.client
            .get(`/api/projects/${encodeURIComponent(id)}/checklist`)
            .then((body) => ({ items: body.items ?? [], canWrite: body.canWrite !== false }));
    }
    addChecklistItem(id, input) {
        return this.client.post(`/api/projects/${encodeURIComponent(id)}/checklist`, input);
    }
    updateChecklistItem(id, itemId, input) {
        return this.client.patch(`/api/projects/${encodeURIComponent(id)}/checklist/${encodeURIComponent(itemId)}`, input);
    }
    removeChecklistItem(id, itemId, version) {
        return this.client.delete(`/api/projects/${encodeURIComponent(id)}/checklist/${encodeURIComponent(itemId)}`, { query: { version } });
    }
    reorderChecklist(id, items) {
        return this.client
            .put(`/api/projects/${encodeURIComponent(id)}/checklist/order`, { items })
            .then((body) => body.items ?? []);
    }
    /** TAN-11017：文档与外部链接资源（添加/编辑/移除/重排）。 */
    resources(id) {
        return this.client
            .get(`/api/projects/${encodeURIComponent(id)}/resources`)
            .then((body) => ({ items: body.items ?? [], canWrite: body.canWrite !== false }));
    }
    kbDocumentOptions(id) {
        return this.client
            .get(`/api/projects/${encodeURIComponent(id)}/resources/kb-documents`)
            .then((body) => body.items ?? []);
    }
    addResource(id, input) {
        return this.client.post(`/api/projects/${encodeURIComponent(id)}/resources`, input);
    }
    updateResource(id, resourceId, input) {
        return this.client.patch(`/api/projects/${encodeURIComponent(id)}/resources/${encodeURIComponent(resourceId)}`, input);
    }
    removeResource(id, resourceId, version) {
        return this.client.delete(`/api/projects/${encodeURIComponent(id)}/resources/${encodeURIComponent(resourceId)}`, { query: { version } });
    }
    reorderResources(id, items) {
        return this.client
            .put(`/api/projects/${encodeURIComponent(id)}/resources/order`, { items })
            .then((body) => body.items ?? []);
    }
    createMilestone(projectId, input) {
        return this.client.post(`/api/projects/${encodeURIComponent(projectId)}/milestones`, input);
    }
    updateMilestone(id, input) {
        return this.client.patch(`/api/milestones/${encodeURIComponent(id)}`, input);
    }
    deleteMilestone(id) {
        return this.client.delete(`/api/milestones/${encodeURIComponent(id)}`);
    }
    /** 重排只提交顺序；服务端校验归属、重复和版本。 */
    reorderMilestones(projectId, ids) {
        return this.client
            .request(`/api/projects/${encodeURIComponent(projectId)}/milestones/order`, { method: 'PUT', body: { ids: [...ids] } })
            .then((body) => body.items ?? []);
    }
    /** 事项在里程碑之间移动；projectId 显式带上，服务端按最终归属做跨项目校验。 */
    moveIssue(issueId, input) {
        return this.client.patch(`/api/issues/${encodeURIComponent(issueId)}`, input);
    }
}
/** 拉取项目详情并组装「按里程碑分组」的 issue 列表。 */
export async function loadProjectBoard(api, projectId) {
    const [project, issues] = await Promise.all([api.detail(projectId), api.issues(projectId)]);
    const normalized = issues.map((issue) => ({ ...issue, milestoneId: issue.milestone_id }));
    const groups = groupIssuesByMilestone(normalized, project.milestones);
    // TAN-11019：未分配组常驻，事项才能从任意里程碑移回“未分配”。
    if (!groups.some((group) => group.id === '__none__')) {
        groups.push({ id: '__none__', name: '未分配', issues: [] });
    }
    return { project, groups };
}
//# sourceMappingURL=api.js.map