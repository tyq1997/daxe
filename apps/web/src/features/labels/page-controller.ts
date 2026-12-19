/**
 * Issue 页面数据控制器（M1-5 返工）：把 UI 动作接到真实 API，失败回滚。
 *
 * 依赖注入 `IssueApi` / `LabelApi`，便于在 Fastify inject 上做联调测试；
 * 页面只通过这里读写，不再直接改内存 seed 数组。
 */

import type { IssueApi, IssueRecord } from '../issues/issues-api.ts';
import type { LabelApi, LabelGroupApi } from '../labels/api.ts';
import type { IssuePriority, LabelGroupRecord, LabelRecord } from '../labels/types.ts';

export interface IssueRow {
  id: string;
  /** 人类可读编号（DCL-1），列表直接显示，不能用 UUID 截断。 */
  identifier: string;
  title: string;
  /** 列表展示用的简化状态（服务端 6 态折叠成 4 类）。 */
  status: 'in-progress' | 'todo' | 'done' | 'blocked';
  /** TAN-10993 返修：保留服务端原始状态，看板不能把 Backlog 折叠进 Todo。 */
  state?: string;
  priority: IssuePriority;
  labels: string[];
  assignee: string;
  assigneeType: string | null;
  assigneeId: string | null;
  projectId: string | null;
  updatedAt: string;
  version: number;
  /** TAN-10993 返修：看板整列排序必须沿用服务端 sortOrder，不能在此丢失。 */
  sortOrder?: number;
}

/** 服务端状态 → 列表状态（保持与旧演示数据一致的视觉）。 */
export function mapState(state: string): IssueRow['status'] {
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

const PRIORITIES: IssuePriority[] = ['none', 'low', 'medium', 'high', 'urgent'];

export function toIssueRow(record: IssueRecord): IssueRow {
  return {
    id: record.id,
    identifier: record.identifier,
    title: record.title,
    status: mapState(record.state),
    state: record.state,
    priority: PRIORITIES.includes(record.priority as IssuePriority)
      ? (record.priority as IssuePriority)
      : 'none',
    labels: record.labelIds,
    assignee: record.assigneeId ?? record.assigneeType ?? '未指派',
    assigneeType: record.assigneeType,
    assigneeId: record.assigneeId,
    projectId: record.projectId ?? null,
    updatedAt: record.updatedAt ?? '',
    version: record.version,
    ...(typeof record.sortOrder === 'number' ? { sortOrder: record.sortOrder } : {}),
  };
}

/** 服务端标签 → 视图（issueCount 由服务端带；缺省 0）。 */
export function toLabelRecord(label: LabelRecord & { issueCount?: number }): LabelRecord {
  return { ...label, issueCount: label.issueCount ?? 0 };
}

export interface LabelsPageState {
  issues: IssueRow[];
  labels: LabelRecord[];
  /** TAN-11011：标签组与组内标签一起加载，选择器按组展示。 */
  groups: LabelGroupRecord[];
  /** 后端不可用时的降级标记（页面会提示“示例数据”）。 */
  offline: boolean;
  error: string | null;
}

export interface IssueControllerDeps {
  issuesApi: IssueApi;
  labelsApi: LabelApi;
  /** TAN-11011：标签组 API；不注入时保持旧行为（无分组）。 */
  groupApi?: LabelGroupApi;
  /** 当前团队：用于“本团队 + 全局继承”的作用域筛选。 */
  teamId?: string;
  onState: (state: LabelsPageState) => void;
  /** 错误提示（页面接 toast）。 */
  onError?: (message: string) => void;
  /** 演示数据：仅当后端不可用时使用。 */
  fallback?: { issues: IssueRow[]; labels: LabelRecord[]; groups?: LabelGroupRecord[] };
}

/** 控制器：页面所有写操作都走这里，保证「先服务端成功、再改 UI」。 */
export class IssuePageController {
  private state: LabelsPageState = {
    issues: [],
    labels: [],
    groups: [],
    offline: false,
    error: null,
  };
  private readonly deps: IssueControllerDeps;

  constructor(deps: IssueControllerDeps) {
    this.deps = deps;
  }

  getState(): LabelsPageState {
    return this.state;
  }

  private emit(patch: Partial<LabelsPageState>): void {
    this.state = { ...this.state, ...patch };
    this.deps.onState(this.state);
  }

  private fail(message: string): void {
    this.emit({ error: message });
    this.deps.onError?.(message);
  }

  private scopeParams(): { teamId?: string; scope?: 'effective' } {
    return this.deps.teamId ? { teamId: this.deps.teamId, scope: 'effective' } : {};
  }

  /** 标签组是增强信息：异步加载，失败不影响 issue/标签展示。 */
  private async loadGroups(): Promise<void> {
    if (!this.deps.groupApi) return;
    try {
      const groups = await this.deps.groupApi.list(this.scopeParams());
      this.emit({ groups });
    } catch {
      // 组接口不可用时保持空分组，选择器退化为平铺多选。
    }
  }

  /** 启动加载：GET /api/labels + GET /api/issues；失败才用 fallback 并标记 offline。 */
  async load(): Promise<LabelsPageState> {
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
    } catch (error) {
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

  async refreshIssues(signal: AbortSignal): Promise<void> {
    const records = await this.deps.issuesApi.listAll({ signal });
    if (signal.aborted) return;
    const latest = new Map(records.map((record) => [record.id, toIssueRow(record)]));
    let changed = false;
    const issues = this.state.issues.map((current) => {
      const next = latest.get(current.id);
      if (!next || next.version <= current.version) return current;
      changed = true;
      return next;
    });
    if (changed) this.emit({ issues });
  }

  async createLabel(name: string, color: string): Promise<LabelRecord | null> {
    try {
      const created = toLabelRecord(await this.deps.labelsApi.create({ name, color }));
      this.emit({ labels: [...this.state.labels, created], error: null });
      return created;
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
      return null;
    }
  }

  async updateLabel(id: string, name: string, color: string): Promise<LabelRecord | null> {
    const current = this.state.labels.find((label) => label.id === id);
    if (!current) return null;
    try {
      const updated = toLabelRecord(
        await this.deps.labelsApi.update(id, { version: current.version, name, color }),
      );
      this.emit({
        labels: this.state.labels.map((label) => (label.id === id ? updated : label)),
        error: null,
      });
      return updated;
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
      return null;
    }
  }

  async deleteLabel(id: string): Promise<boolean> {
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
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  async mergeLabels(sourceId: string, targetId: string): Promise<boolean> {
    try {
      await this.deps.labelsApi.merge(sourceId, targetId);
      // 合并会改关联，重新拉一次保证与服务端一致。
      await this.load();
      return true;
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  /** TAN-11011：标签组写操作统一 reload，保证组内标签归属与服务端一致。 */
  private async reloadGroups(): Promise<boolean> {
    if (!this.deps.groupApi) return false;
    try {
      await this.load();
      await this.loadGroups();
      this.emit({ error: null });
      return true;
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  async createLabelGroup(name: string, isExclusive: boolean): Promise<boolean> {
    if (!this.deps.groupApi) return false;
    try {
      await this.deps.groupApi.create({
        name,
        isExclusive,
        ...(this.deps.teamId ? { teamId: this.deps.teamId } : {}),
      });
      return this.reloadGroups();
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  async updateLabelGroup(
    id: string,
    patch: {
      version: number;
      name?: string;
      position?: number;
      isExclusive?: boolean;
      isActive?: boolean;
      replacesGroupId?: string | null;
    },
  ): Promise<boolean> {
    if (!this.deps.groupApi) return false;
    try {
      await this.deps.groupApi.update(id, patch);
      return this.reloadGroups();
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  async mergeLabelGroups(sourceId: string, targetId: string): Promise<boolean> {
    if (!this.deps.groupApi) return false;
    try {
      await this.deps.groupApi.merge(sourceId, targetId);
      return this.reloadGroups();
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  async removeLabelGroup(id: string): Promise<boolean> {
    if (!this.deps.groupApi) return false;
    try {
      await this.deps.groupApi.remove(id);
      return this.reloadGroups();
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  async moveLabelToGroup(labelId: string, groupId: string | null): Promise<boolean> {
    try {
      await this.deps.labelsApi.moveToGroup(labelId, groupId);
      return this.reloadGroups();
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  /** popover 保存：PUT 整组；失败回滚（不改本地状态）并提示。 */
  async setIssueLabels(issueId: string, labelIds: string[]): Promise<boolean> {
    try {
      const saved = await this.deps.labelsApi.setIssueLabels(issueId, labelIds);
      const savedIds = saved.map((label) => label.id);
      this.emit({
        issues: this.state.issues.map((issue) =>
          issue.id === issueId ? { ...issue, labels: savedIds } : issue,
        ),
        error: null,
      });
      return true;
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  /**
   * 优先级：先 PATCH {version, priority}，成功再更新 UI；
   * 409 冲突时重新 load（回滚到服务端真相）并提示。
   * version 由调用方传入（页面行上有服务端版本，避免依赖 controller 是否已加载）。
   */
  async setPriority(issueId: string, version: number, priority: IssuePriority): Promise<boolean> {
    try {
      const updated = await this.deps.issuesApi.setPriority(issueId, version, priority);
      this.emit({
        issues: this.state.issues.map((issue) =>
          issue.id === issueId
            ? { ...issue, priority: toIssueRow(updated).priority, version: updated.version }
            : issue,
        ),
        error: null,
      });
      return true;
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status === 409) {
        await this.load();
        this.deps.onError?.('版本冲突：已刷新为服务端最新状态');
        return false;
      }
      this.fail(error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  /**
   * TAN-11088：详情 PATCH 成功后把服务端结果同步进 controller。
   * 否则下一次标签/优先级操作触发 emit 时，会用旧行覆盖详情刚写回的值。
   */
  applyIssuePatch(patch: Partial<IssueRow> & { id: string }): void {
    const next = this.state.issues.map((issue) => {
      if (issue.id !== patch.id) return issue;
      const merged: IssueRow = { ...issue };
      if (patch.priority !== undefined) merged.priority = patch.priority;
      if (patch.labels !== undefined) merged.labels = patch.labels;
      if (patch.version !== undefined) merged.version = patch.version;
      if (patch.title !== undefined) merged.title = patch.title;
      if (patch.state !== undefined) {
        merged.state = patch.state;
        merged.status = mapState(patch.state);
      }
      if (patch.projectId !== undefined) merged.projectId = patch.projectId;
      if (patch.updatedAt !== undefined) merged.updatedAt = patch.updatedAt;
      return merged;
    });
    this.emit({ issues: next, error: null });
  }

  /** 页面自己加载了数据（如 seed 性能模式）时注入 controller，保持单一数据源。 */
  hydrate(patch: Partial<Pick<LabelsPageState, 'issues' | 'labels' | 'offline'>>): void {
    this.emit({ ...patch, error: null });
  }
}
