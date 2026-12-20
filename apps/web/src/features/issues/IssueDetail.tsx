import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, createApiClient, type ApiClient, type RequestOptions } from '../../lib/api.ts';
import { ACCESS_TOKEN_KEY, createSessionApiClient, createSharedTokenStorage } from '../auth/session.ts';
import { PRIORITY_LABEL, type IssuePriority, type IssueRow, type IssueState } from './types.ts';
import { boardColumns, isCanceledState, isCompletedState, stateLabel } from '../workflow-states/model.ts';
import type { WorkflowState } from '../workflow-states/types.ts';
import { createIssueRelationsApi, type AttachmentMeta } from './relations/api.ts';
import { AssigneePicker } from './AssigneePicker.tsx';
import { IssuePicker, type IssueOption } from './IssuePicker.tsx';
import { ALLOWED_ATTACHMENT_EXT, renderMarkdownPreview, validateAttachment } from './relations/render.ts';
import { RELATION_LABEL, RELATION_TYPES, subtaskProgressByState, type RelationType, type RelationView } from './relations/types.ts';
import { CommentThread } from '../comments/CommentThread.tsx';
import { createCommentsApi } from '../comments/api.ts';
import { LabelPicker } from '../labels/label-components.tsx';
import { createLabelApi, createLabelGroupApi } from '../labels/api.ts';
import {
  archivedLabelIdsOf,
  mergeIssueLabels,
  type LabelGroupRecord,
  type LabelRecord,
} from '../labels/types.ts';
import {
  DeliverySummaryBar,
  IssueCodeReview,
  RollbackModal,
  createIssueDeliveryApi,
  parseDispatchSessionLink,
  readResolvedCommentIds,
  writeResolvedCommentIds,
  type CodeReviewCommentRecord,
  type CreateCodeReviewCommentInput,
  type IssueDeliverySummary,
  type IssueDiffResponse,
  type ReviewTabKey,
  type RollbackRecord,
  type TestFailure,
} from './review/index.ts';
import { RelayTrajectory } from '../accounts/RelayTrajectory.tsx';
import { extractRelayEvents, type RelayEventLogRow } from '../accounts/relay-events.ts';
import type { AccountRelayEvent } from '../accounts/model.ts';

/**
 * Issue 详情抽屉（M1-4）。
 *
 * - 480px 右侧抽屉；`#/issue/DCL-1` 直开；Esc 关闭
 * - 行内编辑：标题/描述（编辑·预览）、state、priority、assignee、labels、project、milestone、estimate、dueDate
 * - 子 issue 进度、四类关系增删、附件（20MB/白名单）、活动时间线与评论
 */

const ALLOWED_EXT = ALLOWED_ATTACHMENT_EXT;

/** 与其余页面共用的登录态客户端：团队接口只认 Bearer，静态 token 仅作桌面门禁。 */
export function createIssueDetailClient(): ApiClient {
  return createApiClient({
    bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
    onError: () => {},
  });
}

export interface IssueDetailProps {
  issue: IssueRow;
  /** 手动运行（M2-10）：点按后用当前 issue 启动一次 run，并跳到运行控制台。 */
  onRun?(): void;
  running?: boolean;
  onClose(): void;
  /** 保存成功后回调，列表用返回值就地更新。 */
  onSaved?(next: Partial<IssueRow>): void;
  api?: ReturnType<typeof createApiClient>;
  /** TAN-11004：团队在用状态；状态下拉只暴露启用项。 */
  states?: readonly WorkflowState[] | null;
}

interface IssueDetailData {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  state: IssueState;
  priority: IssuePriority;
  assigneeType: string | null;
  assigneeId: string | null;
  /** TAN-11088：服务端真值；详情、列表、看板都以此为准。 */
  labelIds: string[];
  projectId: string | null;
  teamId?: string;
  milestoneId: string | null;
  parentId: string | null;
  estimate: number | null;
  dueAt: string | null;
  updatedAt: string;
  version: number;
}


/**
 * 取全部子 issue：服务端 `parentId` 过滤 + `nextCursor` 翻页，最多 20 页（2000 条）。
 * 不依赖首页是否包含父 issue，也不会因 >100 条而截断。
 */
async function loadSubtasks(client: ApiClient, parentId: string): Promise<IssueRow[]> {
  const rows: IssueRow[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page += 1) {
    const data = await client.get<{ items?: IssueRow[]; nextCursor?: string | null }>('/api/issues', {
      query: { limit: 100, parentId, includeArchived: true, ...(cursor ? { cursor } : {}) },
    });
    const items = data.items ?? [];
    rows.push(...items);
    const next = data.nextCursor ?? null;
    if (!next || items.length === 0) break;
    cursor = next;
  }
  return rows;
}

/**
 * TAN-11008 返修④：详情请求作用域。
 *
 * 一个详情实例可能被复用切到另一团队的事项（A → B）。所有读写必须绑定到
 * 「发起时的 issueId + 当时已知的实际团队」，而不是共享一个会被刷新覆盖的 ref：
 * - `client(teamId)` 每次请求返回一个把该团队写进 x-daex-team 的客户端；
 * - `isCurrent(scope)` 在响应回来时校验作用域，切换后旧响应一律丢弃。
 */
interface DetailScope {
  issueId: string;
  teamId: string | null;
  generation: number;
}

/**
 * TAN-11088 主审返修：409 重试必须重放「本次差量」而不是整个旧结果集。
 * 否则同事在冲突期间新增的标签会被旧 labelIds 一起删掉。
 */
interface LabelRetryIntent {
  added: string[];
  removed: string[];
  /** 启用的互斥组里用户明确要保留的标签；null 表示用户清空了该组。 */
  exclusive: Record<string, string | null>;
}

type RetryIntent =
  | { kind: 'property'; input: Record<string, unknown> }
  | { kind: 'labels'; delta: LabelRetryIntent };

interface PendingRetry {
  scope: DetailScope;
  intent: RetryIntent;
}

function sameLabelSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const left = new Set(a);
  const right = new Set(b);
  return [...left].every((id) => right.has(id));
}

function buildRetryIntent(
  input: Record<string, unknown>,
  beforeIds: readonly string[],
  labels: readonly LabelRecord[],
  groups: readonly LabelGroupRecord[],
): RetryIntent {
  if (!Array.isArray(input['labelIds'])) return { kind: 'property', input: { ...input } };
  const afterIds = [...new Set(
    (input['labelIds'] as unknown[]).filter((id): id is string => typeof id === 'string' && id.length > 0),
  )];
  const beforeSet = new Set(beforeIds);
  const afterSet = new Set(afterIds);
  const byId = new Map(labels.map((label) => [label.id, label]));

  // 互斥组用「用户选了哪项」表达，重试时先按组清空再落用户选择，
  // 避免同事后来加入的同组标签被服务端按不稳定顺序保留下来。
  const exclusive: Record<string, string | null> = {};
  for (const group of groups) {
    if (!group.isExclusive || !group.isActive) continue;
    const beforeInGroup = beforeIds.filter((id) => byId.get(id)?.groupId === group.id);
    const afterInGroup = afterIds.filter((id) => byId.get(id)?.groupId === group.id);
    if (sameLabelSet(beforeInGroup, afterInGroup)) continue;
    exclusive[group.id] = afterInGroup[0] ?? null;
  }

  return {
    kind: 'labels',
    delta: {
      added: afterIds.filter((id) => !beforeSet.has(id)),
      removed: beforeIds.filter((id) => !afterSet.has(id)),
      exclusive,
    },
  };
}

function materializeRetryInput(
  intent: RetryIntent,
  latestIds: readonly string[],
  labels: readonly LabelRecord[],
): Record<string, unknown> {
  if (intent.kind === 'property') return { ...intent.input };
  const byId = new Map(labels.map((label) => [label.id, label]));
  const next = new Set(latestIds);
  for (const [groupId, chosen] of Object.entries(intent.delta.exclusive)) {
    for (const id of [...next]) if (byId.get(id)?.groupId === groupId) next.delete(id);
    if (chosen) next.add(chosen);
  }
  for (const id of intent.delta.removed) next.delete(id);
  for (const id of intent.delta.added) next.add(id);
  return { labelIds: [...next] };
}

const ACTIVITY_NAMES: Record<string, string> = {
  'issue.created': '创建事项',
  'issue.updated': '更新事项',
  'issue.state_changed': '更改状态',
  'issue.priority_changed': '更改优先级',
  'issue.assignee_changed': '更换负责人',
  'issue.moved': '移动事项',
  'issue.commented': '发表评论',
  'issue.parent_attached': '设置父事项',
  'issue.parent_detached': '解除父事项',
  'issue.relation_added': '添加关联',
  'issue.relation_removed': '移除关联',
  'issue.deleted': '删除事项',
  'issue.triage_enqueue': '移入分诊',
  'issue.triage_accept': '接受分诊',
  'issue.triage_decline': '拒绝分诊',
  'issue.triage_snooze': '暂缓分诊',
  'issue.triage_move': '移动分诊事项',
};

export function IssueDetail({ issue, onRun, running = false, onClose, onSaved, api, states }: IssueDetailProps): JSX.Element {
  const backButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const host = backButton.current?.closest('#content');
    if (host) host.scrollTop = 0;
    backButton.current?.focus({ preventScroll: true });
  }, [issue.id]);
  const stateColumns = boardColumns(states);
  // TAN-11008 返修④：按「事项 ID + 实际团队」绑定每次请求。
  // generation 在切项时自增；旧作用域的响应一律丢弃，避免覆盖新事项记录。
  const scopeRef = useRef<DetailScope>({
    issueId: issue.id,
    teamId: issue.teamId ?? null,
    generation: 0,
  });
  const currentScope = scopeRef.current;
  if (currentScope.issueId !== issue.id) {
    // 实例复用切项：立刻换作用域（含新事项的团队），generation 自增使旧响应作废。
    scopeRef.current = {
      issueId: issue.id,
      teamId: issue.teamId ?? null,
      generation: currentScope.generation + 1,
    };
  }

  // 用一个稳定的客户端工厂：每次请求显式带上当时作用域的团队，绝不再共享可变 ref。
  // 即便调用方注入了 api（我的事项/团队事项的分诊详情入口），也按事项实际归属加团队头。
  const baseClient = useMemo(() => api ?? null, [api]);
  const clientFor = useCallback(
    (scope: DetailScope): ApiClient => {
      const base = baseClient ?? createSessionApiClient(scope.teamId);
      const signedIn = Boolean(createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY));
      if (!baseClient || !scope.teamId || !signedIn) return base;
      const withTeam = (options?: RequestOptions): RequestOptions => ({
        ...options,
        headers: { ...options?.headers, 'x-daex-team': scope.teamId ?? '' },
      });
      return {
        request: (path, options) => base.request(path, withTeam(options)),
        get: (path, options) => base.get(path, withTeam(options)),
        post: (path, body, options) => base.post(path, body, withTeam(options)),
        patch: (path, body, options) => base.patch(path, body, withTeam(options)),
        put: (path, body, options) => base.put(path, body, withTeam(options)),
        delete: (path, options) => base.delete(path, withTeam(options)),
      };
    },
    [baseClient],
  );
  const isCurrent = useCallback(
    (scope: DetailScope) =>
      scopeRef.current.generation === scope.generation &&
      scopeRef.current.issueId === scope.issueId,
    [],
  );

  // UI/选择器用的客户端随作用域（事项 ID + 实际团队）变化而重建；
  // 切到新事项后选择器首轮搜索即带新团队，不会复用旧团队的客户端。
  const scopeKey = `${scopeRef.current.issueId}|${scopeRef.current.teamId ?? ''}`;
  const client = useMemo(() => clientFor(scopeRef.current), [clientFor, scopeKey]);
  const commentsApi = useMemo(() => createCommentsApi(client), [client]);
  const relationsApi = useMemo(() => createIssueRelationsApi(client), [client]);
  // TAN-11088：标签与标签组复用同一个「事项实际团队」会话客户端，
  // 不从全局当前团队读候选，避免切团队后把别的团队标签写进本事项。
  const labelApi = useMemo(() => createLabelApi({ client }), [client]);
  const labelGroupApi = useMemo(() => createLabelGroupApi({ client }), [client]);

  const [detail, setDetail] = useState<IssueDetailData | null>(null);
  // TAN-11019：候选查询与写回用事项真实团队（详情返回优先），不跟随当前选中团队。
  const issueTeamId = detail?.teamId ?? issue.teamId ?? '';
  const currentProjectId = detail ? detail.projectId : issue.projectId;
  const currentMilestoneId = detail ? detail.milestoneId : issue.milestoneId;
  const [subtasks, setSubtasks] = useState<IssueRow[]>([]);
  const [relations, setRelations] = useState<RelationView[]>([]);
  const [attachments, setAttachments] = useState<AttachmentMeta[]>([]);
  const [activities, setActivities] = useState<Array<{
    id: string;
    kind: string;
    createdAt: string;
    /** TAN-11021：展示分诊原因与操作人。 */
    metadata?: Record<string, unknown> | null;
    actorId?: string;
  }>>([]);
  const [relayEvents, setRelayEvents] = useState<AccountRelayEvent[]>([]);
  const [error, setError] = useState('');
  const [editingDesc, setEditingDesc] = useState(false);
  const [draftTitle, setDraftTitle] = useState(issue.title);
  const [draftDesc, setDraftDesc] = useState('');
  const [relationType, setRelationType] = useState<RelationType>('blocks');
  const [relationTarget, setRelationTarget] = useState<IssueOption | null>(null);
  const [relationPickerKey, setRelationPickerKey] = useState(0);
  const [parentPickerKey, setParentPickerKey] = useState(0);
  const [newSubtaskTitle, setNewSubtaskTitle] = useState('');
  const [busyAction, setBusyAction] = useState(false);
  const [uploadError, setUploadError] = useState('');
  const [projects, setProjects] = useState<Array<{ id: string; name: string }>>([]);
  const [milestones, setMilestones] = useState<Array<{ id: string; name: string }>>([]);
  const [detailLabels, setDetailLabels] = useState<LabelRecord[]>([]);
  const [labelGroups, setLabelGroups] = useState<LabelGroupRecord[]>([]);
  const [labelPickerOpen, setLabelPickerOpen] = useState(false);
  const [labelPickerKey, setLabelPickerKey] = useState(0);
  const [labelSaving, setLabelSaving] = useState(false);
  // TAN-11196：代码审查、Diff、测试报告与回滚状态
  const [reviewTab, setReviewTab] = useState<ReviewTabKey>('overview');
  const [delivery, setDelivery] = useState<IssueDeliverySummary | null>(null);
  const [deliveryLoading, setDeliveryLoading] = useState(false);
  const [deliveryError, setDeliveryError] = useState<string | null>(null);
  const [diffData, setDiffData] = useState<IssueDiffResponse | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [reviewComments, setReviewComments] = useState<CodeReviewCommentRecord[]>([]);
  const [resolvedCommentIds, setResolvedCommentIds] = useState<Set<string>>(() =>
    readResolvedCommentIds(issue.id),
  );
  const [rollbackHistory, setRollbackHistory] = useState<RollbackRecord[]>([]);
  const [rollbackModalOpen, setRollbackModalOpen] = useState(false);
  const [rollbackBusy, setRollbackBusy] = useState(false);
  const [rollbackError, setRollbackError] = useState<string | null>(null);
  const [rollbackConflict, setRollbackConflict] = useState<string | null>(null);
  const [availableAgents, setAvailableAgents] = useState<Array<{ id: string; name: string }>>([]);
  const rollbackTriggerRef = useRef<HTMLButtonElement | null>(null);
  const retryRef = useRef<PendingRetry | null>(null);
  const [canRetry, setCanRetry] = useState(false);
  // 切换事项/团队后，旧事项的失败操作不能再被重试到新作用域上。
  useEffect(() => {
    retryRef.current = null;
    setCanRetry(false);
  }, [scopeKey, issue.teamId]);
  useEffect(() => {
    setReviewTab('overview');
    setDelivery(null);
    setDeliveryError(null);
    setDiffData(null);
    setDiffError(null);
    setReviewComments([]);
    setResolvedCommentIds(readResolvedCommentIds(issue.id));
    setRollbackHistory([]);
    setRollbackModalOpen(false);
    setRollbackError(null);
    setRollbackConflict(null);
  }, [issue.id]);
  useEffect(() => {
    const scope = scopeRef.current;
    const relayClient = clientFor(scope);
    let active = true;
    setRelayEvents([]);
    void relayClient
      .get<{ items?: RelayEventLogRow[] }>('/api/account-relay-events', {
        query: { issueId: scope.issueId, limit: 20 },
        retries: 0,
      })
      .then((result) => {
        if (active && isCurrent(scope)) setRelayEvents(extractRelayEvents(result.items ?? []));
      })
      .catch(() => {
        if (active && isCurrent(scope)) setRelayEvents([]);
      });
    return () => {
      active = false;
    };
  }, [scopeKey, clientFor, isCurrent]);
  const titleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const descTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const currentState = detail?.state ?? issue.state;
  const stateOptions = stateColumns.some((column) => column.state === currentState)
    ? stateColumns
    : [...stateColumns, { state: currentState, label: stateLabel(currentState, states) }];

  const refresh = useCallback(async () => {
    // 捕获当前作用域：切项后 generation 变化，旧响应直接丢弃，不覆盖新事项。
    const scope = scopeRef.current;
    const client = clientFor(scope);
    const relationsApi = createIssueRelationsApi(client);
    try {
      const [full, subtaskRows, rel, att, act, projectList] = await Promise.all([
        client.get<IssueDetailData>(`/api/issues/${encodeURIComponent(scope.issueId)}`),
        loadSubtasks(client, scope.issueId).catch(() => []),
        relationsApi.listRelations(scope.issueId, { includeReverse: true }).catch(() => []),
        relationsApi.listAttachments(scope.issueId).catch(() => []),
        client.get<{ items?: Array<{
          id: string;
          kind: string;
          createdAt: string;
          metadata?: Record<string, unknown> | null;
          actorId?: string;
        }> }>(`/api/issues/${encodeURIComponent(scope.issueId)}/activities`).catch(() => ({ items: [] })),
        client
          .get<Array<{ id: string; name: string }>>('/api/projects', {
            ...(issueTeamId ? { query: { teamId: issueTeamId, limit: 100 } } : {}),
          })
          .catch(() => []),
      ]);
      if (!isCurrent(scope)) return;
      // 服务端返回的归属团队为准；只更新仍活跃的作用域。
      scopeRef.current = {
        ...scopeRef.current,
        teamId: full.teamId ?? scope.teamId ?? null,
      };
      // 旧客户端/测试桩可能返回 {items:[]}；属性区只接受数组，避免项目下拉把详情整页打挂。
      setProjects(Array.isArray(projectList) ? projectList : []);
      setDetail(full);
      setDraftTitle(full.title);
      setDraftDesc(full.description ?? '');
      setSubtasks(subtaskRows);
      setRelations(rel);
      setAttachments(att);
      setActivities(act.items ?? []);
      setError('');
    } catch (e) {
      if (!isCurrent(scope)) return;
      setError(e instanceof ApiError ? e.message : e instanceof Error ? e.message : '加载详情失败');
    }
  }, [clientFor, isCurrent, issueTeamId]);

  // 切项后必须重新读取：refresh 本身稳定，显式依赖 issue.id 触发首轮读取。
  useEffect(() => {
    void refresh();
  }, [refresh, issue.id]);

  const loadDelivery = useCallback(async () => {
    const scope = scopeRef.current;
    const deliveryApi = createIssueDeliveryApi(clientFor(scope));
    setDeliveryLoading(true);
    setDeliveryError(null);
    try {
      const [summary, commentItems] = await Promise.all([
        deliveryApi.getDelivery(scope.issueId),
        deliveryApi.listComments(scope.issueId).catch(() => [] as CodeReviewCommentRecord[]),
      ]);
      if (!isCurrent(scope)) return;
      setDelivery(summary);
      setReviewComments(commentItems);
    } catch (e) {
      if (!isCurrent(scope)) return;
      setDeliveryError(e instanceof Error ? e.message : '加载交付信息失败');
    } finally {
      if (isCurrent(scope)) setDeliveryLoading(false);
    }
  }, [clientFor, isCurrent]);

  useEffect(() => {
    void loadDelivery();
  }, [loadDelivery, issue.id]);

  const loadDiff = useCallback(async () => {
    if (!delivery) return;
    const scope = scopeRef.current;
    const deliveryApi = createIssueDeliveryApi(clientFor(scope));
    setDiffLoading(true);
    setDiffError(null);
    try {
      const res = await deliveryApi.getDiff(scope.issueId);
      if (!isCurrent(scope)) return;
      setDiffData(res);
    } catch (e) {
      if (!isCurrent(scope)) return;
      setDiffError(e instanceof Error ? e.message : '加载 Git Diff 失败');
    } finally {
      if (isCurrent(scope)) setDiffLoading(false);
    }
  }, [clientFor, delivery, isCurrent]);

  useEffect(() => {
    if (reviewTab !== 'diff' || !delivery || diffData || diffLoading || diffError) return;
    void loadDiff();
  }, [reviewTab, delivery, diffData, diffLoading, diffError, loadDiff]);

  useEffect(() => {
    if (reviewTab !== 'diff') return;
    const hasBoundAgent = Boolean(
      (detail?.assigneeType === 'agent' && detail.assigneeId) ||
      (issue.assignee?.type === 'agent' && issue.assignee.id) ||
      delivery?.merge.mergedBy,
    );
    if (hasBoundAgent || availableAgents.length > 0) return;
    const scope = scopeRef.current;
    const deliveryApi = createIssueDeliveryApi(clientFor(scope));
    void deliveryApi.listAgents(issueTeamId || undefined).then((list) => {
      if (isCurrent(scope) && list.length > 0) setAvailableAgents(list);
    });
  }, [reviewTab, detail?.assigneeType, detail?.assigneeId, issue.assignee, delivery?.merge.mergedBy, availableAgents.length, clientFor, issueTeamId, isCurrent]);

  // TAN-11019：里程碑候选只来自事项当前项目；换项目时同步清空旧里程碑。
  useEffect(() => {
    let active = true;
    const scope = scopeRef.current;
    const projectId = currentProjectId;
    if (!projectId) {
      setMilestones([]);
      return;
    }
    void client
      .get<{ milestones?: Array<{ id: string; name: string }> }>(
        `/api/projects/${encodeURIComponent(projectId)}`,
      )
      .then((body) => {
        if (active && isCurrent(scope)) setMilestones(body.milestones ?? []);
      })
      .catch(() => {
        if (active && isCurrent(scope)) setMilestones([]);
      });
    return () => { active = false; };
  }, [client, currentProjectId, isCurrent]);

  // TAN-11088：候选标签按事项实际团队加载；当前关联额外回读一次，
  // 让历史/归档标签即使不在团队有效列表里也能显示名称与颜色。
  useEffect(() => {
    let active = true;
    const scope = scopeRef.current;
    setDetailLabels([]);
    setLabelGroups([]);
    if (!issueTeamId) return () => { active = false; };
    void Promise.all([
      labelApi.list({ scope: 'effective' }).catch(() => [] as LabelRecord[]),
      labelGroupApi.list({ scope: 'effective' }).catch(() => [] as LabelGroupRecord[]),
      labelApi.issueLabels(scope.issueId).catch(() => [] as LabelRecord[]),
    ]).then(([effective, groups, attached]) => {
      if (!active || !isCurrent(scope)) return;
      setLabelGroups(groups);
      setDetailLabels(mergeIssueLabels(effective, attached));
    });
    return () => { active = false; };
  }, [client, issueTeamId, isCurrent, labelApi, labelGroupApi]);

  // Esc 关闭（若回滚弹窗开启，由弹窗优先拦截 Esc）
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !event.defaultPrevented && !rollbackModalOpen) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, rollbackModalOpen]);

  const patch = useCallback(
    async (input: Record<string, unknown>): Promise<boolean> => {
      if (!detail) return false;
      const scope = scopeRef.current;
      const client = clientFor(scope);
      const isLabelWrite = input['labelIds'] !== undefined;
      if (isLabelWrite) setLabelSaving(true);
      try {
        const saved = await client.patch<IssueDetailData>(
          `/api/issues/${encodeURIComponent(scope.issueId)}`,
          { ...input, version: detail.version },
        );
        if (!isCurrent(scope)) return false;
        // 服务端结果是唯一真值；mock/旧接口缺 labelIds 时至少不把详情写成 undefined。
        const next: IssueDetailData = {
          ...saved,
          labelIds: saved.labelIds ?? detail.labelIds ?? issue.labelIds ?? [],
        };
        setDetail(next);
        retryRef.current = null;
        setCanRetry(false);
        if (isLabelWrite) {
          setLabelPickerOpen(false);
          setLabelPickerKey((key) => key + 1);
        }
        onSaved?.({
          id: next.id,
          title: next.title,
          state: next.state,
          priority: next.priority,
          labelIds: next.labelIds,
          projectId: next.projectId,
          milestoneId: next.milestoneId,
          assignee: next.assigneeType && next.assigneeId
            ? { type: next.assigneeType as 'user' | 'agent', id: next.assigneeId }
            : null,
          updatedAt: next.updatedAt,
          teamId: next.teamId,
          version: next.version,
        });
        setError('');
        return true;
      } catch (e) {
        if (!isCurrent(scope)) return false;
        // 兼容跨模块加载的 ApiError（测试/微前端场景）：同时看 status 与 code。
        const status = e instanceof ApiError ? e.status : (e as { status?: number } | null)?.status;
        const code = e instanceof ApiError ? e.code : (e as { code?: string } | null)?.code;
        const conflict = status === 409 || code === 'CONFLICT';
        const message = conflict
          ? '该事项已被其他人修改，已刷新为最新状态；请按最新值重试'
          : `${e instanceof Error ? e.message : '保存失败'}，请重试`;
        // 失败/冲突都不覆盖详情；保存本次差量而不是旧结果集，
        // 等冲突重读完成后才允许重试，避免用户点到尚未刷新的版本。
        retryRef.current = {
          scope,
          intent: buildRetryIntent(
            input,
            detail.labelIds ?? issue.labelIds ?? [],
            detailLabels,
            labelGroups,
          ),
        };
        setCanRetry(false);
        if (isLabelWrite) setLabelPickerKey((key) => key + 1);
        setError(message);
        if (conflict) {
          await refresh();
          if (isCurrent(scope)) {
            setError(message);
            setCanRetry(true);
          }
        } else {
          setCanRetry(true);
        }
        return false;
      } finally {
        if (isCurrent(scope) && isLabelWrite) setLabelSaving(false);
      }
    },
    [clientFor, detail, detailLabels, isCurrent, issue.labelIds, labelGroups, onSaved, refresh],
  );

  const teamId = detail?.teamId ?? issue.teamId ?? '';
  const relationExcludeIds = useMemo(
    () => [issue.id, ...relations.map((relation) => relation.relatedIssueId)],
    [issue.id, relations],
  );
  const parentExcludeIds = useMemo(
    () => [issue.id, ...subtasks.map((task) => task.id)],
    [issue.id, subtasks],
  );

  // TAN-11088：当前值来自服务端详情；候选即使加载失败，也用名字而非裸 ID 呈现。
  const selectedLabelIds = detail?.labelIds ?? issue.labelIds ?? [];
  const archivedLabels = useMemo(
    () => archivedLabelIdsOf(detailLabels, labelGroups),
    [detailLabels, labelGroups],
  );
  const selectedLabels = selectedLabelIds.map((id) => {
    const label = detailLabels.find((item) => item.id === id);
    return {
      id,
      name: label?.name ?? (id.startsWith('label-') ? '历史标签' : id),
      color: label?.color ?? 'var(--muted)',
      archived: archivedLabels.includes(id),
    };
  });
  const saveLabels = useCallback(
    (labelIds: string[]) => {
      void patch({ labelIds });
    },
    [patch],
  );

  const runAction = useCallback(
    async (action: () => Promise<void>, failureMessage: string): Promise<void> => {
      // 动作绑定到发起时的事项；切换后旧动作不能刷新/覆盖新事项数据。
      const scope = scopeRef.current;
      setBusyAction(true);
      setError('');
      try {
        await action();
        if (!isCurrent(scope)) return;
        await refresh();
      } catch (e) {
        if (!isCurrent(scope)) return;
        setError(e instanceof ApiError ? e.message : e instanceof Error ? e.message : failureMessage);
      } finally {
        if (isCurrent(scope)) setBusyAction(false);
      }
    },
    [isCurrent, refresh],
  );

  const createSubtask = useCallback(async (): Promise<void> => {
    const title = newSubtaskTitle.trim();
    if (!title) {
      setError('请输入子事项标题');
      return;
    }
    if (!teamId) {
      setError('当前事项缺少团队，无法新建子事项');
      return;
    }
    await runAction(async () => {
      await client.post('/api/issues', { teamId, title, parentId: issue.id });
      setNewSubtaskTitle('');
    }, '新建子事项失败');
  }, [client, issue.id, newSubtaskTitle, runAction, teamId]);

  const attachSubtask = useCallback(
    async (target: IssueOption): Promise<void> => {
      await runAction(async () => {
        await client.patch(`/api/issues/${encodeURIComponent(target.id)}`, {
          parentId: issue.id,
          version: target.version ?? 1,
        });
        setParentPickerKey((key) => key + 1);
      }, '挂接子事项失败');
    },
    [client, issue.id, runAction],
  );

  const detachSubtask = useCallback(
    async (task: IssueRow): Promise<void> => {
      await runAction(async () => {
        await client.patch(`/api/issues/${encodeURIComponent(task.id)}`, {
          parentId: null,
          version: task.version ?? 1,
        });
      }, '解除子事项归属失败');
    },
    [client, runAction],
  );

  const addRelation = useCallback(async (): Promise<void> => {
    if (!relationTarget) {
      setError('请先搜索并选择要关联的事项');
      return;
    }
    await runAction(async () => {
      await relationsApi.addRelation(issue.id, relationType, relationTarget.id);
      setRelationTarget(null);
      setRelationPickerKey((key) => key + 1);
    }, '添加关联失败');
  }, [issue.id, relationTarget, relationType, relationsApi, runAction]);

  // 标题/描述：300ms 防抖落库
  const onTitleChange = (value: string): void => {
    setDraftTitle(value);
    if (titleTimer.current) clearTimeout(titleTimer.current);
    titleTimer.current = setTimeout(() => void patch({ title: value.trim() || '未命名' }), 300);
  };
  const onDescChange = (value: string): void => {
    setDraftDesc(value);
    if (descTimer.current) clearTimeout(descTimer.current);
    descTimer.current = setTimeout(() => void patch({ description: value }), 300);
  };

  const progress = subtaskProgressByState(
    subtasks,
    (state) => isCompletedState(state, states),
    (state) => isCanceledState(state, states),
  );

  const boundAgentId =
    detail?.assigneeType === 'agent' && detail.assigneeId
      ? detail.assigneeId
      : issue.assignee?.type === 'agent'
        ? issue.assignee.id
        : null;
  const boundAgentLabel =
    (issue.assignee?.type === 'agent' ? issue.assignee.name : null) ??
    boundAgentId ??
    delivery?.merge.mergedBy ??
    null;

  const handleLoadFileDiff = useCallback(
    async (filePath: string): Promise<string | null> => {
      const scope = scopeRef.current;
      const deliveryApi = createIssueDeliveryApi(clientFor(scope));
      const res = await deliveryApi.getDiff(scope.issueId, { file: filePath });
      return isCurrent(scope) ? res.diff : null;
    },
    [clientFor, isCurrent],
  );

  const handleSubmitReviewComment = useCallback(
    async (input: CreateCodeReviewCommentInput): Promise<CodeReviewCommentRecord | void> => {
      const scope = scopeRef.current;
      const deliveryApi = createIssueDeliveryApi(clientFor(scope));
      const result = await deliveryApi.addComment(scope.issueId, input);
      if (!isCurrent(scope)) return;
      setReviewComments((prev) => [...prev, result.comment]);
      if (input.dispatchToAgent && result.dispatch.status !== 'failed') {
        void loadDelivery();
      }
      return result.comment;
    },
    [clientFor, isCurrent, loadDelivery],
  );

  const handleToggleResolveComment = useCallback(
    (commentId: string): void => {
      setResolvedCommentIds((prev) => {
        const next = new Set(prev);
        if (next.has(commentId)) next.delete(commentId);
        else next.add(commentId);
        writeResolvedCommentIds(issue.id, next);
        return next;
      });
    },
    [issue.id],
  );

  const handleFixTestFailure = useCallback(
    async (failure: TestFailure): Promise<{ ok: boolean; label: string; href?: string }> => {
      const scope = scopeRef.current;
      const apiClient = clientFor(scope);
      const deliveryApi = createIssueDeliveryApi(apiClient);
      const firstFile = delivery?.files.items[0];
      if (firstFile) {
        const res = await deliveryApi.addComment(scope.issueId, {
          filePath: firstFile.path,
          lineNumber: 1,
          side: firstFile.status === 'D' ? 'old' : 'new',
          body: `测试失败修复请求：${failure.test}\n${failure.message}`,
          dispatchToAgent: true,
        });
        if (isCurrent(scope)) {
          setReviewComments((prev) => [...prev, res.comment]);
        }
        const link = parseDispatchSessionLink(res.comment, boundAgentId);
        return {
          ok: res.dispatch.status !== 'failed',
          label:
            res.dispatch.status === 'failed'
              ? res.dispatch.error ?? '派发失败'
              : '已发回智能体修复',
          ...(link ? { href: link.href } : {}),
        };
      }
      if (boundAgentId) {
        const run = await apiClient.post<{ id?: string }>(
          `/api/issues/${encodeURIComponent(scope.issueId)}/run`,
          {
            agentId: boundAgentId,
            prompt: `请修复以下测试失败并重新验证：\n用例：${failure.test}\n错误：${failure.message}`,
          },
        );
        return {
          ok: true,
          label: '已启动修复运行',
          ...(run?.id ? { href: `#/run/${encodeURIComponent(run.id)}` } : {}),
        };
      }
      return { ok: false, label: '未关联执行智能体，请先指派智能体后重试' };
    },
    [boundAgentId, clientFor, delivery, isCurrent],
  );

  const handleOpenRollbackModal = useCallback((): void => {
    rollbackTriggerRef.current = document.activeElement instanceof HTMLButtonElement
      ? document.activeElement
      : null;
    setRollbackError(null);
    setRollbackConflict(null);
    setRollbackModalOpen(true);
  }, []);

  const handleCloseRollbackModal = useCallback((): void => {
    setRollbackModalOpen(false);
    setRollbackError(null);
    rollbackTriggerRef.current?.focus();
  }, []);

  const handleConfirmRollback = useCallback(
    async ({ returnToRework }: { returnToRework: boolean }): Promise<void> => {
      if (!delivery) return;
      const scope = scopeRef.current;
      const apiClient = clientFor(scope);
      const deliveryApi = createIssueDeliveryApi(apiClient);
      setRollbackBusy(true);
      setRollbackError(null);
      setRollbackConflict(null);
      try {
        const res = await deliveryApi.rollback(scope.issueId, {
          targetBranch: delivery.merge.targetBranch || 'dev',
          ...(delivery.merge.mergedSha ? { revertSha: delivery.merge.mergedSha } : {}),
        });
        if (!isCurrent(scope)) return;
        const record: RollbackRecord = {
          id: res.rollbackId,
          issueId: scope.issueId,
          mode: res.mode,
          status: 'completed',
          targetBranch: res.targetBranch,
          baselineSha: res.baselineSha,
          deliverySha: res.deliverySha,
          mergedSha: res.mergedSha ?? null,
          previousSha: res.previousSha,
          rollbackSha: res.rollbackSha,
          worktree: delivery.worktree,
          detail:
            res.mode === 'merged-revert'
              ? `已 revert ${res.mergedSha ?? res.deliverySha} 并提交 ${res.rollbackSha} 至 ${res.targetBranch}`
              : `隔离工作树已重置至基线 ${res.baselineSha}`,
          actorType: 'user',
          actorId: '当前操作者',
          createdAt: res.verifiedAt ?? new Date().toISOString(),
          completedAt: res.verifiedAt ?? new Date().toISOString(),
        };
        setRollbackHistory((prev) => [record, ...prev]);
        setRollbackModalOpen(false);
        rollbackTriggerRef.current?.focus();
        if (returnToRework) {
          void commentsApi
            .create(
              scope.issueId,
              `已执行安全回滚（${res.rollbackSha.slice(0, 7)}），请原执行智能体基于回滚后基线返修。`,
            )
            .catch(() => {});
        }
        await Promise.all([loadDelivery(), refresh()]);
      } catch (e) {
        if (!isCurrent(scope)) return;
        const message = e instanceof Error ? e.message : '回滚执行失败';
        const body = e instanceof ApiError ? (e.body as { error?: { details?: Record<string, unknown> } } | undefined) : undefined;
        const details = body?.error?.details;
        const conflictDetail =
          typeof details?.['conflicts'] === 'string'
            ? details['conflicts']
            : typeof details?.['suggestion'] === 'string'
              ? details['suggestion']
              : null;
        if (conflictDetail) setRollbackConflict(conflictDetail);
        setRollbackError(message);
      } finally {
        if (isCurrent(scope)) setRollbackBusy(false);
      }
    },
    [clientFor, commentsApi, delivery, isCurrent, loadDelivery, refresh],
  );

  const rolledBack =
    rollbackHistory.some((r) => r.status === 'completed') ||
    delivery?.lastRollback?.status === 'completed';
  const mergeRecordCount = delivery
    ? 1 +
      (delivery.lastRollback ? 1 : 0) +
      rollbackHistory.filter((r) => r.id !== delivery.lastRollback?.id).length
    : 0;
  const workbenchHref = `#/workbench?issue=${encodeURIComponent(detail?.identifier ?? issue.identifier)}${issueTeamId ? `&teamId=${encodeURIComponent(issueTeamId)}` : ''}${currentProjectId ? `&projectId=${encodeURIComponent(currentProjectId)}` : ''}`;

  return (
    <article className="issue-detail" data-testid="issue-detail" aria-label="事项详情">
      <header className="issue-detail-head">
        <button ref={backButton} type="button" className="issue-detail-back" aria-label="返回事项" onClick={onClose} data-testid="issue-detail-close">
          <span aria-hidden="true">←</span> 返回事项
        </button>
        <span className="mono">{detail?.identifier ?? issue.identifier}</span>
        {delivery && (
          <span
            className="ir-pill"
            data-tone={rolledBack ? 'warn' : delivery.merge.merged ? 'done' : 'merge'}
            data-testid="issue-detail-delivery-pill"
          >
            {rolledBack
              ? '已回滚 · 待返修'
              : delivery.merge.merged
                ? `已合并至 ${delivery.merge.targetBranch || 'dev'}`
                : '待合并'}
          </span>
        )}
        <div className="issue-detail-head__actions">
          <a className="ir-btn ir-btn-sm" href={workbenchHref} data-testid="issue-detail-open-workbench">
            在工作台打开
          </a>
          {onRun && (
            <button
              type="button"
              className="btn btn-primary"
              data-testid="issue-detail-run"
              onClick={onRun}
              disabled={running}
            >
              {running ? '运行中…' : '运行'}
            </button>
          )}
        </div>
      </header>

      <nav className="ir-review-tabs" role="tablist" aria-label="事项内容导航" data-testid="issue-detail-tabs">
        <button
          type="button"
          role="tab"
          aria-selected={reviewTab === 'overview'}
          className={`ir-review-tab ${reviewTab === 'overview' ? 'is-active' : ''}`}
          data-testid="issue-tab-overview"
          onClick={() => setReviewTab('overview')}
        >
          概览与描述
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={reviewTab === 'diff'}
          className={`ir-review-tab ${reviewTab === 'diff' ? 'is-active' : ''}`}
          data-testid="issue-tab-diff"
          onClick={() => setReviewTab('diff')}
        >
          <span>代码变更</span>
          {delivery && (
            <span className="ir-tab-meta mono">
              {delivery.files.total} 文件 +{delivery.files.additions} -{delivery.files.deletions}
            </span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={reviewTab === 'tests'}
          className={`ir-review-tab ${reviewTab === 'tests' ? 'is-active' : ''}`}
          data-testid="issue-tab-tests"
          onClick={() => setReviewTab('tests')}
        >
          <span>测试报告</span>
          {delivery?.testReport && (
            <span className="ir-tab-meta mono">
              {delivery.testReport.status === 'passed'
                ? `${delivery.testReport.passed ?? 0}/${delivery.testReport.total ?? 0} 通过`
                : delivery.testReport.status === 'failed'
                  ? `${delivery.testReport.failed ?? delivery.testReport.failures.length} 失败`
                  : '待确认'}
            </span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={reviewTab === 'merges'}
          className={`ir-review-tab ${reviewTab === 'merges' ? 'is-active' : ''}`}
          data-testid="issue-tab-merges"
          onClick={() => setReviewTab('merges')}
        >
          <span>合并与回滚</span>
          {delivery && <span className="ir-tab-meta mono">({mergeRecordCount})</span>}
        </button>
      </nav>

      <span className="sr-only" data-testid="issue-detail-title">
        {draftTitle}
      </span>

      {error && (
        <div className="issue-detail-error" role="alert" data-testid="detail-error">
          <span>{error}</span>
          {canRetry && (
            <button
              type="button"
              data-testid="detail-retry"
              onClick={() => {
                const pending = retryRef.current;
                if (!pending || !isCurrent(pending.scope) || !detail) return;
                const input = materializeRetryInput(
                  pending.intent,
                  detail.labelIds ?? issue.labelIds ?? [],
                  detailLabels,
                );
                void patch(input);
              }}
            >
              重试
            </button>
          )}
        </div>
      )}

      {reviewTab !== 'overview' ? (
        <div className="issue-detail-review-wrap">
          <IssueCodeReview
            issueId={issue.id}
            activeTab={reviewTab}
            delivery={delivery}
            deliveryLoading={deliveryLoading}
            deliveryError={deliveryError}
            diffData={diffData}
            diffLoading={diffLoading}
            diffError={diffError}
            comments={reviewComments}
            resolvedCommentIds={resolvedCommentIds}
            rollbackHistory={rollbackHistory}
            defaultAgentLabel={boundAgentLabel}
            availableAgents={availableAgents}
            onSwitchTab={(tab) => setReviewTab(tab)}
            onRetryDelivery={() => void loadDelivery()}
            onRetryDiff={() => void loadDiff()}
            onLoadFileDiff={handleLoadFileDiff}
            onSubmitComment={handleSubmitReviewComment}
            onToggleResolve={handleToggleResolveComment}
            onFixTestFailure={handleFixTestFailure}
            onOpenRollbackModal={handleOpenRollbackModal}
          />
        </div>
      ) : (
        <div className="issue-detail-body">
          <section className="issue-detail-story" aria-label="事项正文">
            <textarea
              rows={1}
              className="detail-title"
              aria-label="标题"
              value={draftTitle}
              onChange={(event) => onTitleChange(event.target.value.replace(/[\r\n]+/g, ' '))}
              onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.preventDefault(); }}
            />

            <div className="detail-desc">
              <div className="detail-desc-bar">
                <button type="button" onClick={() => setEditingDesc((v) => !v)} data-testid="desc-toggle">
                  {editingDesc ? '预览' : '编辑'}
                </button>
              </div>
              {editingDesc ? (
                <textarea
                  aria-label="描述"
                  value={draftDesc}
                  onChange={(event) => onDescChange(event.target.value)}
                  rows={8}
                />
              ) : (
                <div
                  className="markdown"
                  data-testid="desc-preview"
                  dangerouslySetInnerHTML={{ __html: renderMarkdownPreview(draftDesc) }}
                />
              )}
            </div>

            <DeliverySummaryBar
              delivery={delivery}
              loading={deliveryLoading}
              onViewDiff={() => setReviewTab('diff')}
              onViewTests={() => setReviewTab('tests')}
              onViewMerges={() => setReviewTab('merges')}
            />
          </section>
        <aside className="detail-props" aria-label="事项属性">
          <h3>属性</h3>
          <label>
            状态
            <select
              aria-label="状态"
              value={currentState}
              onChange={(event) => void patch({ state: event.target.value })}
            >
              {stateOptions.map(({ state, label }) => (
                <option key={state} value={state}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label>
            优先级
            <select
              aria-label="优先级"
              value={detail?.priority ?? issue.priority}
              onChange={(event) => void patch({ priority: event.target.value })}
            >
              {Object.entries(PRIORITY_LABEL).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <div className="detail-assignee">
            <span className="detail-assignee__label">负责人</span>
            <AssigneePicker
              key={issue.id}
              compact
              {...(issueTeamId ? { teamId: issueTeamId } : {})}
              value={detail
                ? detail.assigneeType && detail.assigneeId
                  ? { type: detail.assigneeType as 'user' | 'agent', id: detail.assigneeId }
                  : null
                : issue.assignee ?? null}
              onChange={(next) =>
                void patch({ assigneeType: next?.type ?? null, assigneeId: next?.id ?? null })
              }
            />
          </div>
          <label>
            项目
            <select
              aria-label="项目"
              value={currentProjectId ?? ''}
              onChange={(event) => {
                const projectId = event.target.value || null;
                void patch({ projectId, milestoneId: null });
              }}
            >
              <option value="">无项目</option>
              {currentProjectId && !projects.some(project => project.id === currentProjectId) && (
                <option value={currentProjectId}>已关联项目</option>
              )}
              {projects.map((project) => (
                <option key={project.id} value={project.id}>{project.name}</option>
              ))}
            </select>
          </label>
          <label>
            里程碑
            <select
              aria-label="里程碑"
              value={currentMilestoneId ?? ''}
              disabled={!currentProjectId}
              onChange={(event) => void patch({ milestoneId: event.target.value || null })}
            >
              <option value="">未分配</option>
              {currentMilestoneId && !milestones.some(milestone => milestone.id === currentMilestoneId) && (
                <option value={currentMilestoneId}>已分配（名称暂不可用）</option>
              )}
              {milestones.map((milestone) => (
                <option key={milestone.id} value={milestone.id}>{milestone.name}</option>
              ))}
            </select>
          </label>
          <label>
            估点
            <input
              aria-label="估点"
              type="number"
              min={0}
              defaultValue={detail?.estimate ?? ''}
              onBlur={(event) => void patch({ estimate: event.target.value === '' ? null : Number(event.target.value) })}
            />
          </label>
          <label>
            截止日期
            <input
              aria-label="截止日期"
              type="date"
              defaultValue={detail?.dueAt?.slice(0, 10) ?? ''}
              onBlur={(event) => void patch({ dueAt: event.target.value || null })}
            />
          </label>
          <div className="detail-label-field" data-testid="detail-label-field">
            <span className="detail-label-field__label">标签</span>
            <div className="detail-label-values" data-testid="detail-label-values">
              {selectedLabels.length === 0 ? (
                <span className="muted">暂无标签</span>
              ) : (
                selectedLabels.map((label) => (
                  <span
                    key={label.id}
                    className="detail-label-value"
                    data-testid={`detail-label-value-${label.id}`}
                    title={`${label.name}${label.archived ? '（已归档）' : ''} · ${label.id}`}
                  >
                    <span className="label-popover__dot" style={{ background: label.color }} aria-hidden="true" />
                    <span className="detail-label-value__name">{label.name}</span>
                    {label.archived && <span className="label-popover__archived">已归档</span>}
                    <button
                      type="button"
                      aria-label={`移除标签 ${label.name}`}
                      data-testid={`detail-label-remove-${label.id}`}
                      disabled={labelSaving}
                      onClick={() => saveLabels(selectedLabelIds.filter((id) => id !== label.id))}
                    >
                      ×
                    </button>
                  </span>
                ))
              )}
            </div>
            <button
              type="button"
              className="detail-label-field__toggle"
              data-testid="detail-label-toggle"
              aria-expanded={labelPickerOpen}
              onClick={() => setLabelPickerOpen((open) => !open)}
            >
              {labelPickerOpen ? '收起标签选择' : '按名称选择标签'}
            </button>
            {labelPickerOpen && (
              <LabelPicker
                key={labelPickerKey}
                labels={detailLabels}
                groups={labelGroups}
                selectedIds={selectedLabelIds}
                onSave={saveLabels}
                saving={labelSaving}
                testIdPrefix="detail-label"
                archivedLabelIds={archivedLabels}
              />
            )}
          </div>
        </aside>
        <div className="issue-detail-activity">
          <section className="detail-subtasks" data-testid="subtasks">
            <div className="detail-section__head">
              <h3>
                子事项 <span className="count">{progress.done}/{progress.total}</span>
              </h3>
              <span className="muted">{progress.percent}%</span>
            </div>
            <div className="progress-bar" aria-label={`子任务完成 ${progress.percent}%`}>
              <span style={{ width: `${progress.percent}%` }} />
            </div>
            <ul className="detail-subtasks__list">
              {subtasks.map((task) => (
                <li key={task.id} data-testid={`subtask-${task.identifier}`}>
                  <a
                    className="mono detail-subtask__link"
                    href={`#/issue/${encodeURIComponent(task.identifier)}`}
                    data-testid={`subtask-link-${task.identifier}`}
                  >
                    {task.identifier}
                  </a>
                  <span className={`status status-${task.state}`}>{stateLabel(task.state, states)}</span>
                  <span className="detail-subtask__title">{task.title}</span>
                  {task.archivedAt && <span className="badge">已归档</span>}
                  <button
                    type="button"
                    className="detail-subtask__detach"
                    data-testid={`subtask-detach-${task.identifier}`}
                    disabled={busyAction}
                    onClick={() => void detachSubtask(task)}
                  >
                    解除归属
                  </button>
                </li>
              ))}
              {subtasks.length === 0 && <li className="muted">暂无子事项</li>}
            </ul>
            <div className="detail-subtasks__create">
              <input
                aria-label="新子事项标题"
                placeholder="新子事项标题"
                value={newSubtaskTitle}
                onChange={(event) => setNewSubtaskTitle(event.target.value)}
              />
              <button
                type="button"
                data-testid="subtask-create"
                disabled={busyAction || !newSubtaskTitle.trim()}
                onClick={() => void createSubtask()}
              >
                新建子事项
              </button>
            </div>
            <details className="detail-subtasks__attach">
              <summary>挂接已有事项</summary>
              <IssuePicker
                key={parentPickerKey}
                client={client}
                teamId={teamId || undefined}
                excludeIds={parentExcludeIds}
                onSelect={(option) => void attachSubtask(option)}
                placeholder="搜索编号或标题以挂接子事项"
                testIdPrefix="parent-issue-picker"
              />
            </details>
          </section>

          <section className="detail-relations" data-testid="relations">
            <div className="detail-section__head">
              <h3>关联</h3>
              <span className="muted">含反向关系</span>
            </div>
            <ul>
              {relations.map((relation) => (
                <li key={`${relation.id}-${relation.direction}`} data-testid={`relation-${relation.id}`}>
                  <span className="badge">{RELATION_LABEL[relation.type]}</span>
                  {relation.direction === 'incoming' && <span className="muted">（反向）</span>}
                  <a
                    className="mono detail-relation__link"
                    href={`#/issue/${encodeURIComponent(relation.relatedIdentifier)}`}
                    title="跳转到关联事项"
                    data-testid={`relation-link-${relation.relatedIdentifier}`}
                  >
                    {relation.relatedIdentifier}
                  </a>
                  <span className="detail-relation__title">{relation.relatedTitle}</span>
                  <button
                    type="button"
                    aria-label="删除关系"
                    data-testid={`relation-remove-${relation.id}`}
                    disabled={busyAction}
                    onClick={() =>
                      void runAction(
                        () => relationsApi.removeRelation(issue.id, relation.id),
                        '删除关系失败',
                      ).then(refresh)
                    }
                  >
                    ×
                  </button>
                </li>
              ))}
              {relations.length === 0 && <li className="muted">暂无关联</li>}
            </ul>
            <div className="relation-add">
              <select aria-label="关系类型" value={relationType} onChange={(event) => setRelationType(event.target.value as RelationType)}>
                {RELATION_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {RELATION_LABEL[type]}
                  </option>
                ))}
              </select>
              <IssuePicker
                key={relationPickerKey}
                client={client}
                teamId={teamId || undefined}
                excludeIds={relationExcludeIds}
                selectedId={relationTarget?.id ?? null}
                onSelect={setRelationTarget}
                placeholder="搜索编号或标题选择事项"
                testIdPrefix="relation-issue-picker"
              />
              {relationTarget && (
                <p className="relation-add__selected" data-testid="relation-selected">
                  已选择 <span className="mono">{relationTarget.identifier}</span> {relationTarget.title}
                </p>
              )}
              <button
                type="button"
                data-testid="relation-add"
                disabled={!relationTarget || busyAction}
                onClick={() => void addRelation()}
              >
                添加
              </button>
            </div>
          </section>

          <section className="detail-attachments" data-testid="attachments">
            <h3>附件（≤20MB）</h3>
            <input
              type="file"
              aria-label="上传附件"
              accept={ALLOWED_EXT.join(',')}
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (!file) return;
                const message = validateAttachment(file);
                if (message) {
                  setUploadError(message);
                  return;
                }
                setUploadError('');
                void relationsApi
                  .uploadAttachment(issue.id, file)
                  .then(refresh)
                  .catch((e: unknown) => setUploadError(e instanceof Error ? e.message : '上传失败'));
              }}
            />
            {uploadError && (
              <p className="issue-detail-error" role="alert" data-testid="attachment-error">
                {uploadError}
              </p>
            )}
            <ul>
              {attachments.map((file) => (
                <li key={file.id}>
                  <a href={`/api/issues/${issue.id}/attachments/${file.id}`} target="_blank" rel="noreferrer">
                    {file.name}
                  </a>
                  <span className="muted">{(file.size / 1024).toFixed(0)} KB</span>
                  <button type="button" aria-label="删除附件" onClick={() => void relationsApi.removeAttachment(issue.id, file.id).then(refresh)}>
                    ×
                  </button>
                </li>
              ))}
            </ul>
          </section>

          <section className="detail-timeline" data-testid="timeline">
            <RelayTrajectory events={relayEvents} compact title="账号接力轨迹" />
            <h3>活动</h3>
            <ul>
              {activities.slice(0, 20).map((activity) => {
                const reason = activity.metadata?.['reason'];
                return (
                  <li key={activity.id}>
                    <span className="mono">{activity.createdAt.slice(0, 16).replace('T', ' ')}</span>{' '}
                    {ACTIVITY_NAMES[activity.kind] ?? '事项动态'}
                    {typeof reason === 'string' && reason.trim()
                      ? <span className="activity-reason" title="操作原因"> · 原因：{reason}</span>
                      : null}
                    {activity.actorId && <span className="activity-actor"> · {activity.actorId}</span>}
                  </li>
                );
              })}
            </ul>
            <h3>评论</h3>
            <CommentThread issueId={issue.id} api={commentsApi} />
          </section>
        </div>
      </div>
      )}
      {delivery && (
        <RollbackModal
          open={rollbackModalOpen}
          delivery={delivery}
          agentLabel={boundAgentLabel}
          busy={rollbackBusy}
          error={rollbackError}
          conflictWarning={rollbackConflict}
          onCancel={handleCloseRollbackModal}
          onConfirm={handleConfirmRollback}
        />
      )}
    </article>
  );
}


