/**
 * Issue 页面数据控制器（M1-5 返工）：把 UI 动作接到真实 API，失败回滚。
 *
 * 依赖注入 `IssueApi` / `LabelApi`，便于在 Fastify inject 上做联调测试；
 * 页面只通过这里读写，不再直接改内存 seed 数组。
 */
/** 服务端状态 → 列表状态（保持与旧演示数据一致的视觉）。 */
export function mapState(state) {
    switch (state) {
        case 'in_progress':
        case 'in_review':
            return 'in-progress';
        case 'done':
            return 'done';
        case 'canceled':
            return 'blocked';
        default:
            return 'todo';
    }
}
const PRIORITIES = ['none', 'low', 'medium', 'high', 'urgent'];
export function toIssueRow(record) {
    return {
        id: record.id,
        identifier: record.identifier,
        title: record.title,
        status: mapState(record.state),
        priority: PRIORITIES.includes(record.priority)
            ? record.priority
            : 'none',
        labels: record.labelIds,
        assignee: record.assigneeId ?? record.assigneeType ?? '未指派',
        assigneeType: record.assigneeType,
        assigneeId: record.assigneeId,
        projectId: record.projectId ?? null,
        updatedAt: record.updatedAt ?? '',
        version: record.version,
    };
}
/** 服务端标签 → 视图（issueCount 由服务端带；缺省 0）。 */
export function toLabelRecord(label) {
    return { ...label, issueCount: label.issueCount ?? 0 };
}
/** 控制器：页面所有写操作都走这里，保证「先服务端成功、再改 UI」。 */
export class IssuePageController {
    state = {
        issues: [],
        labels: [],
        groups: [],
        offline: false,
        error: null,
    };
    deps;
    constructor(deps) {
        this.deps = deps;
    }
    getState() {
        return this.state;
    }
    emit(patch) {
        this.state = { ...this.state, ...patch };
        this.deps.onState(this.state);
    }
    fail(message) {
        this.emit({ error: message });
        this.deps.onError?.(message);
    }
    scopeParams() {
        return this.deps.teamId ? { teamId: this.deps.teamId, scope: 'effective' } : {};
    }
    /** 标签组是增强信息：异步加载，失败不影响 issue/标签展示。 */
    async loadGroups() {
        if (!this.deps.groupApi)
            return;
        try {
            const groups = await this.deps.groupApi.list(this.scopeParams());
            this.emit({ groups });
        }
        catch {
            // 组接口不可用时保持空分组，选择器退化为平铺多选。
        }
    }
    /** 启动加载：GET /api/labels + GET /api/issues；失败才用 fallback 并标记 offline。 */
    async load() {
        try {
            // listAll：按 nextCursor 翻完（服务端 limit 上限 100），不再只取第一页。
            const [issues, labels] = await Promise.all([
                this.deps.issuesApi.listAll(),
                this.deps.labelsApi.list(this.scopeParams()),
            ]);
            this.emit({
                issues: issues.map(toIssueRow),
                labels: labels.map(toLabelRecord),
                offline: false,
                error: null,
            });
            void this.loadGroups();
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const fallback = this.deps.fallback;
            this.emit({
                issues: fallback?.issues ?? [],
                labels: fallback?.labels ?? [],
                groups: fallback?.groups ?? [],
                offline: fallback !== undefined,
                error: message,
            });
            this.deps.onError?.(`后端未就绪，已使用示例数据：${message}`);
        }
        return this.state;
    }
    async createLabel(name, color) {
        try {
            const created = toLabelRecord(await this.deps.labelsApi.create({ name, color }));
            this.emit({ labels: [...this.state.labels, created], error: null });
            return created;
        }
        catch (error) {
            this.fail(error instanceof Error ? error.message : String(error));
            return null;
        }
    }
    async updateLabel(id, name, color) {
        const current = this.state.labels.find((label) => label.id === id);
        if (!current)
            return null;
        try {
            const updated = toLabelRecord(await this.deps.labelsApi.update(id, { version: current.version, name, color }));
            this.emit({
                labels: this.state.labels.map((label) => (label.id === id ? updated : label)),
                error: null,
            });
            return updated;
        }
        catch (error) {
            this.fail(error instanceof Error ? error.message : String(error));
            return null;
        }
    }
    async deleteLabel(id) {
        try {
            await this.deps.labelsApi.remove(id);
            this.emit({
                labels: this.state.labels.filter((label) => label.id !== id),
                issues: this.state.issues.map((issue) => ({
                    ...issue,
                    labels: issue.labels.filter((labelId) => labelId !== id),
                })),
                error: null,
            });
            return true;
        }
        catch (error) {
            this.fail(error instanceof Error ? error.message : String(error));
            return false;
        }
    }
    async mergeLabels(sourceId, targetId) {
        try {
            await this.deps.labelsApi.merge(sourceId, targetId);
            // 合并会改关联，重新拉一次保证与服务端一致。
            await this.load();
            return true;
        }
        catch (error) {
            this.fail(error instanceof Error ? error.message : String(error));
            return false;
        }
    }
    /** TAN-11011：标签组写操作统一 reload，保证组内标签归属与服务端一致。 */
    async reloadGroups() {
        if (!this.deps.groupApi)
            return false;
        try {
            await this.load();
            await this.loadGroups();
            this.emit({ error: null });
            return true;
        }
        catch (error) {
            this.fail(error instanceof Error ? error.message : String(error));
            return false;
        }
    }
    async createLabelGroup(name, isExclusive) {
        if (!this.deps.groupApi)
            return false;
        try {
            await this.deps.groupApi.create({
                name,
                isExclusive,
                ...(this.deps.teamId ? { teamId: this.deps.teamId } : {}),
            });
            return this.reloadGroups();
        }
        catch (error) {
            this.fail(error instanceof Error ? error.message : String(error));
            return false;
        }
    }
    async updateLabelGroup(id, patch) {
        if (!this.deps.groupApi)
            return false;
        try {
            await this.deps.groupApi.update(id, patch);
            return this.reloadGroups();
        }
        catch (error) {
            this.fail(error instanceof Error ? error.message : String(error));
            return false;
        }
    }
    async mergeLabelGroups(sourceId, targetId) {
        if (!this.deps.groupApi)
            return false;
        try {
            await this.deps.groupApi.merge(sourceId, targetId);
            return this.reloadGroups();
        }
        catch (error) {
            this.fail(error instanceof Error ? error.message : String(error));
            return false;
        }
    }
    async removeLabelGroup(id) {
        if (!this.deps.groupApi)
            return false;
        try {
            await this.deps.groupApi.remove(id);
            return this.reloadGroups();
        }
        catch (error) {
            this.fail(error instanceof Error ? error.message : String(error));
            return false;
        }
    }
    async moveLabelToGroup(labelId, groupId) {
        try {
            await this.deps.labelsApi.moveToGroup(labelId, groupId);
            return this.reloadGroups();
        }
        catch (error) {
            this.fail(error instanceof Error ? error.message : String(error));
            return false;
        }
    }
    /** popover 保存：PUT 整组；失败回滚（不改本地状态）并提示。 */
    async setIssueLabels(issueId, labelIds) {
        try {
            const saved = await this.deps.labelsApi.setIssueLabels(issueId, labelIds);
            const savedIds = saved.map((label) => label.id);
            this.emit({
                issues: this.state.issues.map((issue) => issue.id === issueId ? { ...issue, labels: savedIds } : issue),
                error: null,
            });
            return true;
        }
        catch (error) {
            this.fail(error instanceof Error ? error.message : String(error));
            return false;
        }
    }
    /**
     * 优先级：先 PATCH {version, priority}，成功再更新 UI；
     * 409 冲突时重新 load（回滚到服务端真相）并提示。
     * version 由调用方传入（页面行上有服务端版本，避免依赖 controller 是否已加载）。
     */
    async setPriority(issueId, version, priority) {
        try {
            const updated = await this.deps.issuesApi.setPriority(issueId, version, priority);
            this.emit({
                issues: this.state.issues.map((issue) => issue.id === issueId
                    ? { ...issue, priority: toIssueRow(updated).priority, version: updated.version }
                    : issue),
                error: null,
            });
            return true;
        }
        catch (error) {
            const status = error.status;
            if (status === 409) {
                await this.load();
                this.deps.onError?.('版本冲突：已刷新为服务端最新状态');
                return false;
            }
            this.fail(error instanceof Error ? error.message : String(error));
            return false;
        }
    }
    /** 页面自己加载了数据（如 seed 性能模式）时注入 controller，保持单一数据源。 */
    hydrate(patch) {
        this.emit({ ...patch, error: null });
    }
}
//# sourceMappingURL=page-controller.js.map