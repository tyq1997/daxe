import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualWindow } from './virtual-window.ts';
import { avatarColor, initials } from './assignee-model.ts';
import {
  ALL_COLUMNS,
  DEFAULT_VIEW,
  PRIORITY_LABEL,
  type IssueRow,
  type ViewConfig,
} from './types.ts';
import { stateLabel } from '../workflow-states/model.ts';
import { workflowStates } from '../workflow-states/api.ts';
import type { WorkflowState } from '../workflow-states/types.ts';
import {
  applyFilters,
  clearFilters,
  hasActiveFilters,
  removeChip,
  sortIssues,
  toChips,
  toggleFilterValue,
  type FilterChip,
} from './filters/model.ts';
import { flattenGroups, groupIssues } from './filters/grouping.ts';
import { parseView, toSearchParams } from './filters/url-state.ts';
import {
  clearViewCache,
  currentViewContext,
  extractSharedViewToken,
  loadViewCache,
  saveViewCache,
  ViewApi,
  ViewRequestGuard,
  type SavedView,
  type ViewContext,
  type ViewScope,
  viewContextKey,
} from './views.ts';
import { ApiIssueSource, type IssueSource } from './data.ts';
import { createVisibilityPoller } from '../../lib/visibility-poll.ts';
import {
  extractIssueParam,
  fetchIssueByReference,
  issueLookupMessage,
  readSafeReturnHash,
  resolveSelectedIssue,
  type IssueLookupStatus,
} from './issue-selection.ts';
import {
  createFocusMemory,
  focusIssueRow,
  rememberIssueFocus,
  scheduleIssueFocusRestore,
} from '../navigation/focus-return.ts';
import { issueDeepLink, issueReturnLink } from '../navigation/routes.ts';
import { IssueDetail } from './LazyIssueDetail.tsx';
import { createRunApi } from '../runs/api.ts';
import { PriorityBadge } from './priority.tsx';
import { LabelGroupManager, LabelPicker } from '../labels/label-components.tsx';
import type { LabelGroupRecord, LabelRecord } from '../labels/types.ts';
import { createLabelApi, createLabelGroupApi } from '../labels/api.ts';
import { createIssueApi } from './issues-api.ts';
import { LazyIssueBoardView as IssueBoardView } from './LazyIssueBoardView.tsx';
import { planReorder, type Swimlane } from './dnd/model.ts';
import type { IssueState } from './types.ts';
import {
  IssuePageController,
  type IssueRow as ControllerIssueRow,
} from '../labels/page-controller.ts';
import { LabelManager } from '../labels/label-components.tsx';
import { createApiClient, toast } from '../../lib/api.ts';
import { AUTH_CHANGED_EVENT, ACCESS_TOKEN_KEY, createSessionApiClient, createSharedTokenStorage } from '../auth/session.ts';
import { readCurrentTeam, TEAM_CHANGED_EVENT } from '../teams/team-context.ts';
import { mapApiIssue } from './data.ts';

export interface IssueListViewProps {
  /** 数据源；缺省用 1 万条确定性 seed（后端未就绪时也能验收性能）。 */
  source?: IssueSource;
  /** 测试注入；缺省走真实 /api/*。 */
  labelsApi?: ReturnType<typeof createLabelApi>;
  issuesApi?: ReturnType<typeof createIssueApi>;
  /** TAN-11011：测试可注入标签组 API；缺省走真实 /api/label-groups。 */
  groupApi?: ReturnType<typeof createLabelGroupApi>;
  /** 大列表默认启用轻量窗口化；显式 false 可回退为全量渲染（小列表/jsdom 回归用）。 */
  virtualize?: boolean;
  /** TAN-11004：团队状态配置（列名、标签、分组顺序）。 */
  states?: readonly WorkflowState[] | null;
  /** 初始 URL 查询串；缺省读 location.search。 */
  initialSearch?: string;
  /** 视图变化时同步 URL；缺省 history.replaceState。 */
  onUrlChange?: (params: URLSearchParams) => void;
  /** 团队入口传入：团队视图保存/筛选到该团队。 */
  teamId?: string | null;
}

const CONTROLLER_STATE: Record<ControllerIssueRow['status'], IssueRow['state']> = {
  'in-progress': 'in_progress',
  todo: 'todo',
  done: 'done',
  blocked: 'canceled',
};

/** controller 行 → 列表行（保持视图类型不变）。 */
function fromControllerRow(row: ControllerIssueRow): IssueRow {
  return {
    id: row.id,
    identifier: row.identifier,
    title: row.title,
    state: (row.state as IssueRow['state']) ?? CONTROLLER_STATE[row.status] ?? 'todo',
    priority: row.priority,
    assignee: row.assigneeId
      ? { type: (row.assigneeType as 'user' | 'agent') ?? 'user', id: row.assigneeId }
      : null,
    labelIds: row.labels,
    version: row.version,
    ...(typeof row.sortOrder === 'number' ? { sortOrder: row.sortOrder } : {}),
    projectId: row.projectId,
    updatedAt: row.updatedAt || new Date().toISOString(),
    createdAt: row.updatedAt || new Date().toISOString(),
  };
}

/** 列表行 → controller 行（seed/性能模式注入用）。 */
function toControllerRow(row: IssueRow): ControllerIssueRow {
  const status: ControllerIssueRow['status'] =
    row.state === 'in_progress' || row.state === 'in_review'
      ? 'in-progress'
      : row.state === 'done'
        ? 'done'
        : row.state === 'canceled'
          ? 'blocked'
          : 'todo';
  return {
    id: row.id,
    identifier: row.identifier,
    title: row.title,
    status,
    state: row.state,
    priority: row.priority,
    labels: row.labelIds ?? [],
    assignee: row.assignee?.id ?? '未指派',
    assigneeType: row.assignee?.type ?? null,
    assigneeId: row.assignee?.id ?? null,
    projectId: row.projectId ?? null,
    updatedAt: row.updatedAt,
    version: row.version ?? 1,
    ...(typeof row.sortOrder === 'number' ? { sortOrder: row.sortOrder } : {}),
  };
}

const ROW_HEIGHT = { compact: 32, comfortable: 42 } as const;
const GROUP_HEADER_HEIGHT = 36;
const OVERSCAN = 15;
/** 超过这个行数才启用虚拟滚动；小列表全量挂载没有任何收益。 */
const VIRTUALIZE_THRESHOLD = 80;

export function IssueListView({
  source,
  initialSearch,
  onUrlChange,
  labelsApi: injectedLabels,
  issuesApi: injectedIssues,
  groupApi: injectedGroups,
  virtualize = true,
  teamId = null,
  states: statesProp,
}: IssueListViewProps): JSX.Element {
  // 按当前团队加载状态配置；显式传入的 states 优先（测试/嵌入方可覆盖）。
  const [loadedStates, setLoadedStates] = useState<WorkflowState[]>([]);
  useEffect(() => {
    const statesTeamId =
      teamId ?? (typeof localStorage === 'undefined' ? null : readCurrentTeam(localStorage));
    if (!statesTeamId) {
      setLoadedStates([]);
      return;
    }
    let alive = true;
    workflowStates(statesTeamId)
      .then((items) => {
        if (alive) setLoadedStates(items);
      })
      .catch(() => {
        if (alive) setLoadedStates([]);
      });
    return () => {
      alive = false;
    };
  }, [teamId]);
  const states = statesProp ?? loadedStates;
  const search = initialSearch ?? (typeof location === 'undefined' ? '' : location.search);
  const [view, setView] = useState<ViewConfig>(() => parseView(new URLSearchParams(search)));
  const [issues, setIssues] = useState<IssueRow[]>([]);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState<string>('');
  const [viewContext, setViewContext] = useState<ViewContext>(() => currentViewContext(teamId));
  const [initialCache] = useState(() => loadViewCache(viewContext));
  const [views, setViews] = useState<SavedView[]>(initialCache.views);
  const [activeViewId, setActiveViewId] = useState<string | null>(initialCache.activeViewId);
  const [showColumns, setShowColumns] = useState(false);
  const [boardMode, setBoardMode] = useState(false);
  const [swimlane, setSwimlane] = useState<Swimlane>('none');
  const [hiddenColumns, setHiddenColumns] = useState<IssueState[]>([]);
  // 深链 `#/issues?issue=DCL-1`：加载完成后选中并打开详情。
  const [deepLinkIssue] = useState<string | null>(() =>
    extractIssueParam(search, typeof location === 'undefined' ? '' : location.hash),
  );
  const [selectedIssueId, setSelectedIssueId] = useState<string | null>(null);
  // 关闭深链详情后不要立刻被深链重新打开。
  const [dismissedDeepLink, setDismissedDeepLink] = useState(false);
  // 打开前的焦点；关闭抽屉后回到原卡片/行，键盘用户不会掉到 body。
  const focus = useMemo(
    () => (typeof document === 'undefined' ? null : createFocusMemory(document)),
    [],
  );
  // 深链目标可能不在当前分页/筛选结果里；单项查询的状态与结果单独保存。
  const [lookup, setLookup] = useState<{
    status: IssueLookupStatus;
    issue: IssueRow | null;
    reference: string | null;
  }>({ status: 'idle', issue: null, reference: null });
  const [lookupRetry, setLookupRetry] = useState(0);
  const lookupSeq = useRef(0);
  const api = useRef(new ViewApi());
  // TAN-11011 返修：标签接口按当前团队鉴权，每次请求动态读取登录态与当前团队。
  const labelAccessOptions = {
    bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
    getTeamId: () =>
      teamId ?? readCurrentTeam(typeof localStorage === 'undefined' ? null : localStorage),
  };
  const labelsApi = useRef(injectedLabels ?? createLabelApi(labelAccessOptions));
  // TAN-11008 返修④：登录后列表请求必须带团队上下文（JWT 下缺 x-daex-team 会被 ACL 拒）。
  // 动态读取当前团队：团队/登录态切换后下一次请求即使用新团队，不会沿用旧 ref。
  const listTeamRef = useRef<string | null>(teamId);
  listTeamRef.current =
    teamId ?? readCurrentTeam(typeof localStorage === 'undefined' ? null : localStorage);
  const issuesApi = useRef(
    injectedIssues ??
      createIssueApi({
        client: createSessionApiClient(() => listTeamRef.current),
      }),
  );
  const groupApi = useRef(injectedGroups ?? createLabelGroupApi(labelAccessOptions));
  const [showManager, setShowManager] = useState(false);
  const [showGroupManager, setShowGroupManager] = useState(false);
  const [showViewManager, setShowViewManager] = useState(false);
  const [viewName, setViewName] = useState('');
  const [viewScope, setViewScope] = useState<ViewScope>('personal');
  const [viewBusy, setViewBusy] = useState(false);
  const [viewError, setViewError] = useState('');
  const [sharedLink, setSharedLink] = useState('');

  const contextKey = viewContextKey(viewContext);
  const requestGuard = useRef(new ViewRequestGuard());
  const sharedGuard = useRef(new ViewRequestGuard());
  const appliedContext = useRef(contextKey);

  // 会话/团队变化立即换上下文：登录、退出、切团队、token 刷新都同步更新缓存键。
  useEffect(() => {
    const sync = () => {
      const next = currentViewContext(teamId);
      setViewContext((previous) => {
        if (viewContextKey(previous) === viewContextKey(next)) return previous;
        // 先让所有进行中的读/写请求作废，避免迟到响应落到新上下文。
        requestGuard.current.invalidate();
        sharedGuard.current.invalidate();
        return next;
      });
    };
    sync();
    if (typeof window === 'undefined') return;
    window.addEventListener(TEAM_CHANGED_EVENT, sync);
    window.addEventListener(AUTH_CHANGED_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(TEAM_CHANGED_EVENT, sync);
      window.removeEventListener(AUTH_CHANGED_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, [teamId]);

  // 服务端视图跨设备回读；按当前上下文隔离缓存，迟到请求直接丢弃。
  useEffect(() => {
    const request = requestGuard.current.begin(contextKey);
    const controller = new AbortController();
    const cached = loadViewCache(viewContext);
    const switched = appliedContext.current !== contextKey;
    appliedContext.current = contextKey;
    // 立即清掉上一上下文的界面状态，再装入当前上下文自己的缓存。
    setViews([]);
    setActiveViewId(null);
    setSharedLink('');
    if (switched) {
      // 账号/团队切换：旧筛选、选中项、分享/编辑面板都不能留给新上下文。
      setView(DEFAULT_VIEW);
      setSelectedIssueId(null);
      setDismissedDeepLink(true);
      setShowViewManager(false);
      setViewName('');
      setViewScope('personal');
      setViewError('');
      setViewBusy(false);
    }
    setViews(cached.views);
    setActiveViewId(cached.activeViewId);

    void api.current.listViews(teamId, controller.signal).then((result) => {
      if (!request.isCurrent()) return;
      if (!result.ok) {
        if (result.reason === 'unauthorized' || result.reason === 'forbidden') {
          // 401/403 后不再展示任何缓存，避免串到其他账号。
          clearViewCache(viewContext);
          setViews([]);
          setActiveViewId(null);
        } else if (result.reason === 'error') {
          setViews([]);
          setActiveViewId(null);
        }
        // offline：保留当前上下文缓存（loadViewCache 的结果），不显示别人的数据。
        return;
      }
      const active = result.views.some((item) => item.id === cached.activeViewId)
        ? cached.activeViewId
        : null;
      setViews(result.views);
      setActiveViewId(active);
      saveViewCache(viewContext, { views: result.views, activeViewId: active });
    });

    return () => {
      controller.abort();
    };
    // 筛选由 URL 自身驱动，列表刷新只跟上下文/团队走，避免 URL 回写时重拉并清空。
  }, [contextKey, teamId]);

  // 分享深链单独读取：只在同一代请求内应用共享配置。
  useEffect(() => {
    const token = extractSharedViewToken(
      search,
      typeof location === 'undefined' ? '' : location.hash,
    );
    if (!token) return;
    const request = sharedGuard.current.begin(contextKey);
    void api.current
      .getShared(token)
      .then((shared) => {
        if (!request.isCurrent()) return;
        setView(shared.config);
        setActiveViewId(null);
        toast(`已打开共享视图：${shared.name}`, 'info');
      })
      .catch((error: unknown) => {
        if (!request.isCurrent()) return;
        toast(error instanceof Error ? error.message : '无法打开共享视图');
      });
  }, [contextKey, search]);

  const effectiveTeamId =
    teamId ?? (typeof localStorage === 'undefined' ? null : readCurrentTeam(localStorage));

  // 深链目标没有随列表加载时，用当前会话做单项查询；local 集合未命中不算「不存在」。
  useEffect(() => {
    if (!deepLinkIssue || dismissedDeepLink) {
      lookupSeq.current += 1;
      setLookup({ status: 'idle', issue: null, reference: null });
      return;
    }
    if (resolveSelectedIssue(issues, deepLinkIssue)) {
      lookupSeq.current += 1;
      setLookup({ status: 'ready', issue: null, reference: deepLinkIssue });
      return;
    }
    if (state === 'loading') {
      setLookup({ status: 'loading', issue: null, reference: deepLinkIssue });
      return;
    }
    const seq = ++lookupSeq.current;
    const abort = new AbortController();
    setLookup({ status: 'loading', issue: null, reference: deepLinkIssue });
    void fetchIssueByReference(deepLinkIssue, {
      client: createSessionApiClient(listTeamRef.current),
      teamId: listTeamRef.current,
      signal: abort.signal,
    }).then((result) => {
      if (seq !== lookupSeq.current) return;
      setLookup({ status: result.status, issue: result.issue ?? null, reference: deepLinkIssue });
    });
    return () => abort.abort();
  }, [deepLinkIssue, dismissedDeepLink, issues, state, effectiveTeamId, lookupRetry]);

  const controller = useRef<IssuePageController>(
    new IssuePageController({
      issuesApi: issuesApi.current,
      labelsApi: labelsApi.current,
      groupApi: groupApi.current,
      teamId: effectiveTeamId ?? undefined,
      // 单一数据源：issues/labels/groups 都来自 controller state。
      onState: (next) => {
        setLabels(next.labels);
        setLabelGroups(next.groups);
        setIssues(next.issues.map(fromControllerRow));
        if (next.offline) setState('ready');
      },
      onError: (message) => toast(message),
    }),
  );
  const [labels, setLabels] = useState<LabelRecord[]>([]);
  const [labelGroups, setLabelGroups] = useState<LabelGroupRecord[]>([]);
  const [fallbackLabels, setFallbackLabels] = useState<LabelRecord[]>([]);
  const fallbackRequested = useRef(false);
  const displayLabels = labels.length > 0 ? labels : fallbackLabels;
  const displayGroups = labelGroups;
  const [assigneeNames, setAssigneeNames] = useState<Record<string, string>>({});
  const [labelEditorFor, setLabelEditorFor] = useState<string | null>(null);

  // 加载负责人姓名（agent + 当前团队成员），列表/看板显示真实名字而不是 id。
  useEffect(() => {
    let cancelled = false;
    const client = createApiClient({ onError: () => {} });
    void client.get<{ items?: Array<{ id?: string; name?: string }> }>('/api/agents')
      .then((body: { items?: Array<{ id?: string; name?: string }> }) => {
        if (cancelled) return;
        const next: Record<string, string> = {};
        for (const item of body.items ?? []) if (item.id && item.name) next[item.id] = item.name;
        setAssigneeNames((prev) => ({ ...prev, ...next }));
      })
      .catch(() => undefined);
    const team = typeof localStorage === 'undefined' ? null : readCurrentTeam(localStorage);
    if (team) {
      void client.get<{ items?: Array<{ userId?: string; id?: string; name?: string }> }>(
        `/api/teams/${encodeURIComponent(team)}/members`,
      )
        .then((body: { items?: Array<{ userId?: string; id?: string; name?: string }> }) => {
          if (cancelled) return;
          const next: Record<string, string> = {};
          for (const item of body.items ?? []) { const id = item.userId ?? item.id; if (id && item.name) next[id] = item.name; }
          setAssigneeNames((prev) => ({ ...prev, ...next }));
        })
        .catch(() => undefined);
    }
    return () => { cancelled = true; };
  }, []);

  // source 模式下 controller.load() 不会跑；标签必须回灌 controller，
  // 否则删除/编辑只改 controller 的空状态，而界面读的是这份 fallback 副本。
  useEffect(() => {
    if (labels.length > 0 || fallbackRequested.current) return;
    fallbackRequested.current = true;
    let cancelled = false;
    void labelsApi.current.list().then((items) => {
      if (cancelled) return;
      if (items.length > 0) {
        controller.current.hydrate({ labels: items });
        setFallbackLabels([]);
      }
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [labels.length]);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  // 数据加载：卸载/重新筛选时中断，避免旧响应覆盖新状态。
  // 默认走真实接口；seed 仅在显式传 source 时使用（演示/性能验收）。
  const activeSource = useMemo(() => source ?? new ApiIssueSource(), [source]);

  const activeSourceLoad = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const rows = await activeSource.load(signal);
        if (signal?.aborted) return undefined;
        setIssues(rows);
        setState('ready');
        return rows;
      } catch (e) {
        if (signal?.aborted) return;
        setError(e instanceof Error ? e.message : '加载失败');
        setState('error');
      }
    },
    [activeSource],
  );

  useEffect(() => {
    const abort = new AbortController();
    setState('loading');
    setError('');
    if (source) {
      // seed/性能模式：先等 source 返回，再注入 controller（不能用闭包里的旧 issues）。
      void activeSourceLoad(abort.signal).then((rows) => {
        if (abort.signal.aborted || !rows) return;
        // 只注入事项；标签由下面的 fallback 加载后注入，避免草稿态把已加载标签清空。
        controller.current.hydrate({ issues: rows.map(toControllerRow) });
      });
    } else {
      // 唯一数据源：issues（listAll 翻页）+ labels 都由 controller 加载。
      void controller.current.load().then(() => {
        if (!abort.signal.aborted)
          setState(controller.current.getState().error ? 'error' : 'ready');
      });
    }
    return () => abort.abort();
  }, [source, activeSourceLoad]);

  // 自动化和其他客户端会修改事项，保持当前列表及看板与服务器一致。
  useEffect(() => {
    if (source || state !== 'ready') return;
    const abort = new AbortController();
    // TAN-11220：同步通知/焦点优先触发刷新，30s 轮询仅作低频兜底；隐藏时暂停。
    const poller = createVisibilityPoller(
      () => controller.current.refreshIssues(abort.signal).catch(() => undefined),
      { intervalMs: 30_000, runOnStart: false },
    );
    const wake = () => poller.request();
    const refreshNow = () => poller.refresh();
    window.addEventListener('focus', wake);
    // TAN-11178：后台 worker 拉到手机端变更后广播，立即刷新而不是等下一轮轮询；
    // poller 的单飞约束保证通知密集时也不会并发叠加。
    window.addEventListener('daex:sync-changes', refreshNow);
    poller.start();
    return () => {
      poller.destroy();
      abort.abort();
      window.removeEventListener('focus', wake);
      window.removeEventListener('daex:sync-changes', refreshNow);
    };
  }, [source, state, contextKey]);

  // 标签：从 /api/labels 加载；失败只提示，不影响 issue 列表。

  // 优先级：PATCH 带 version；409 由 controller reload 回滚并提示（成功经 onState 同步）。
  const saveLabels = useCallback((issue: IssueRow, labelIds: string[]) => {
    void controller.current.setIssueLabels(issue.id, labelIds).then((ok) => {
      if (ok) setLabelEditorFor(null);
    });
  }, []);

  // 标签管理：新建/编辑/删除/合并都走 controller → /api/labels。
  const createLabel = useCallback((name: string, color: string) => {
    void controller.current.createLabel(name, color);
  }, []);
  const updateLabel = useCallback((id: string, name: string, color: string) => {
    void controller.current.updateLabel(id, name, color);
  }, []);
  const deleteLabel = useCallback((id: string) => {
    void controller.current.deleteLabel(id).then((ok) => {
      // 删除成功后同时清理过期筛选；失败时保持筛选与数据不变（controller 只提示）。
      if (!ok) return;
      setView((prev) =>
        prev.filters.labelIds.includes(id)
          ? { ...prev, filters: { ...prev.filters, labelIds: prev.filters.labelIds.filter((value) => value !== id) } }
          : prev,
      );
    });
  }, []);
  const mergeLabels = useCallback((sourceId: string, targetId: string) => {
    void controller.current.mergeLabels(sourceId, targetId);
  }, []);

  // TAN-11011：标签组管理（重命名/移动/互斥/停用/合并/迁移标签）。
  const createLabelGroup = useCallback((name: string, isExclusive: boolean) => {
    void controller.current.createLabelGroup(name, isExclusive);
  }, []);
  const updateLabelGroup = useCallback(
    (id: string, patch: Parameters<IssuePageController['updateLabelGroup']>[1]) => {
      void controller.current.updateLabelGroup(id, patch);
    },
    [],
  );
  const mergeLabelGroups = useCallback((sourceId: string, targetId: string) => {
    void controller.current.mergeLabelGroups(sourceId, targetId);
  }, []);
  const removeLabelGroup = useCallback((id: string) => {
    void controller.current.removeLabelGroup(id);
  }, []);
  const moveLabelToGroup = useCallback((labelId: string, groupId: string | null) => {
    void controller.current.moveLabelToGroup(labelId, groupId);
  }, []);

  // 视图 → URL（刷新保持）
  useEffect(() => {
    const params = toSearchParams(view);
    if (onUrlChange) onUrlChange(params);
    else if (typeof history !== 'undefined') {
      const qs = params.toString();
      history.replaceState(null, '', `${location.pathname}${qs ? `?${qs}` : ''}${location.hash}`);
    }
  }, [view, onUrlChange]);

  // 深链/点击选中：深链优先，数据变化后重新解析（例如刷新）。
  const [runStarting, setRunStarting] = useState(false);
  const runApi = useMemo(
    () => createRunApi({ token: () => localStorage.getItem('daex.token') }),
    [],
  );

  /** 手动运行：优先用 issue 的 agent 指派，否则取第一个已注册 agent。 */
  const startRunForIssue = async (target: IssueRow): Promise<void> => {
    setRunStarting(true);
    try {
      let agentId = target.assignee?.type === 'agent' ? target.assignee.id : null;
      if (!agentId) {
        const agents = await createApiClient().get<{ items: Array<{ id: string }> }>('/api/agents');
        agentId = agents.items[0]?.id ?? null;
      }
      if (!agentId) throw new Error('没有可用的智能体');
      const run = await runApi.start(target.id, { agentId });
      location.hash = `#/runs/${run.id}`;
    } catch (error) {
      setError(error instanceof Error ? error.message : '启动运行失败');
    } finally {
      setRunStarting(false);
    }
  };

  const deepLinkRef = dismissedDeepLink ? null : deepLinkIssue;
  const selectedIssue = useMemo(() => {
    const target = selectedIssueId ?? deepLinkRef;
    const local = resolveSelectedIssue(issues, target);
    if (local) return local;
    // 单项查询补回的目标（跨分页、被筛选、冷启动分享链接）。
    return lookup.issue && resolveSelectedIssue([lookup.issue], target) ? lookup.issue : null;
  }, [issues, selectedIssueId, deepLinkRef, lookup.issue]);
  const deepLinkNotice = useMemo(() => {
    if (!deepLinkIssue || dismissedDeepLink || selectedIssue) return null;
    const statusText = issueLookupMessage(lookup.status);
    if (!statusText) return null;
    // 本地集合未命中只是线索，不代表服务端不存在；后面跟单项查询的具体状态。
    return {
      message: `未找到 ${deepLinkIssue}（本地列表未命中）；${statusText}`,
      status: lookup.status,
    };
  }, [deepLinkIssue, dismissedDeepLink, selectedIssue, lookup.status]);

  /** 卡片/行的统一打开入口：记住焦点、写深链、选中详情。 */
  const openIssue = useCallback(
    (issue: IssueRow, trigger?: Element | null) => {
      const sourceTrigger = trigger ?? (typeof document === 'undefined' ? null : document.activeElement);
      focus?.remember(sourceTrigger);
      if (typeof document !== 'undefined') {
        rememberIssueFocus(document, issue, sourceTrigger, location.hash, effectiveTeamId);
      }
      setDismissedDeepLink(false);
      setSelectedIssueId(issue.identifier);
      const h = typeof window !== 'undefined' ? window.history : null;
      if (typeof location !== 'undefined' && h) {
        const next = issueDeepLink(location.hash, issue.identifier);
        if (next !== location.hash) h.replaceState(null, '', next);
      }
    },
    [focus, effectiveTeamId],
  );

  /** 关闭/返回：回到原范围，清掉 issue 参数，并把焦点还给原卡片/行。 */
  const closeIssue = useCallback(() => {
    const target = selectedIssueId ?? deepLinkIssue;
    setSelectedIssueId(null);
    setDismissedDeepLink(true);
    const h = typeof window !== 'undefined' ? window.history : null;
    if (typeof location !== 'undefined' && h) {
      const back = readSafeReturnHash(h.state);
      if (back) {
        location.hash = back;
        if (typeof document !== 'undefined') scheduleIssueFocusRestore(document, back);
      } else {
        const next = issueReturnLink(location.hash);
        if (next !== location.hash) h.replaceState(null, '', next);
      }
    }
    const restored = typeof document !== 'undefined' && Boolean(target)
      ? focusIssueRow(document, target ?? '')
      : false;
    if (!restored) focus?.restore();
  }, [focus, selectedIssueId, deepLinkIssue]);

  const filtered = useMemo(() => applyFilters(issues, view.filters), [issues, view.filters]);
  const sorted = useMemo(() => sortIssues(filtered, view.sortBy), [filtered, view.sortBy]);
  const groups = useMemo(() => groupIssues(sorted, view.groupBy, states), [sorted, view.groupBy, states]);
  const rows = useMemo(() => flattenGroups(groups), [groups]);

  const rowHeights = useMemo(
    () =>
      rows.map((row) =>
        row.kind === 'group' ? GROUP_HEADER_HEIGHT : ROW_HEIGHT[view.density],
      ),
    [rows, view.density],
  );
  const virtualized = virtualize && rows.length > VIRTUALIZE_THRESHOLD;
  const { items: windowItems, totalSize, scrollToIndex } = useVirtualWindow(scrollRef, {
    rowHeights,
    enabled: virtualized,
    overscan: OVERSCAN,
  });
  const renderedItems = useMemo(() => {
    if (virtualized) return windowItems;
    let start = 0;
    return rowHeights.map((size, index) => {
      const item = { index, start, size };
      start += size;
      return item;
    });
  }, [virtualized, windowItems, rowHeights]);

  // 筛选/排序/分组/密度变化后回到列表顶部，避免旧 scrollTop 落在新列表高度之外。
  const listQueryKey = `${view.sortBy}\u0000${view.groupBy}\u0000${view.density}\u0000${JSON.stringify(view.filters)}`;
  const previousQueryKey = useRef(listQueryKey);
  useEffect(() => {
    if (previousQueryKey.current === listQueryKey) return;
    previousQueryKey.current = listQueryKey;
    scrollToIndex(0, 'start');
  }, [listQueryKey, scrollToIndex]);

  // 深链打开不在首屏的事项时，先把目标行滚入虚拟窗口，关闭详情后仍能回到原行。
  const selectedIssueRowId = selectedIssue?.id ?? null;
  useEffect(() => {
    if (!selectedIssueRowId) return;
    const index = rows.findIndex(
      (row) => row.kind === 'issue' && row.issue.id === selectedIssueRowId,
    );
    if (index >= 0) scrollToIndex(index);
  }, [selectedIssueRowId, scrollToIndex]);

  // 仅渲染窗口内的行，键盘上下移动跨出窗口后等目标行挂载再聚焦。
  const pendingFocusIndex = useRef<number | null>(null);
  useEffect(() => {
    const index = pendingFocusIndex.current;
    if (index === null) return;
    const target = scrollRef.current?.querySelector<HTMLElement>(
      `[data-index="${index}"] .issue-item`,
    );
    if (!target) return;
    pendingFocusIndex.current = null;
    target.focus({ preventScroll: true });
  });

  const focusListRow = (index: number): void => {
    const container = scrollRef.current;
    if (!container) return;
    scrollToIndex(index);
    const existing = container.querySelector<HTMLElement>(
      `[data-index="${index}"] .issue-item`,
    );
    if (existing) {
      pendingFocusIndex.current = null;
      existing.focus({ preventScroll: true });
    } else {
      pendingFocusIndex.current = index;
    }
  };

  const onListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const target = event.target as HTMLElement;
    if (!target.classList.contains('issue-item')) return;
    const currentAttr = target.closest<HTMLElement>('[data-index]')?.getAttribute('data-index');
    if (currentAttr == null) return;
    const current = Number(currentAttr);
    if (!Number.isInteger(current)) return;
    const step = event.key === 'ArrowDown' ? 1 : -1;
    let next = current + step;
    // 分组标题行不可聚焦，方向键直接落到下一条事项。
    while (next >= 0 && next < rows.length && rows[next]?.kind !== 'issue') next += step;
    if (next < 0 || next >= rows.length) return;
    event.preventDefault();
    focusListRow(next);
  };

  const chips = toChips(view.filters);
  const activeFilters = hasActiveFilters(view.filters);

  const patch = useCallback((next: Partial<ViewConfig>) => {
    setView((prev) => ({ ...prev, ...next }));
  }, []);

  const onChipRemove = useCallback((chip: FilterChip) => {
    setView((prev) => ({ ...prev, filters: removeChip(prev.filters, chip) }));
  }, []);

  const mergeView = useCallback(
    (saved: SavedView) => {
      const next = [...views.filter((v) => v.id !== saved.id), saved];
      setViews(next);
      saveViewCache(viewContext, { views: next, activeViewId });
    },
    [views, viewContext, activeViewId],
  );

  const messageOf = (error: unknown): string =>
    error instanceof Error ? error.message : '操作失败，请稍后重试';

  const onSaveView = useCallback(async () => {
    const name = viewName.trim();
    if (!name) {
      setViewError('请先填写视图名称');
      return;
    }
    const write = requestGuard.current.begin(contextKey);
    setViewBusy(true);
    setViewError('');
    try {
      const created = await api.current.save(name, view, viewScope, teamId);
      if (!write.isCurrent()) return;
      mergeView(created);
      setActiveViewId(created.id);
      saveViewCache(viewContext, {
        views: [...views.filter((v) => v.id !== created.id), created],
        activeViewId: created.id,
      });
      setViewName('');
      setShowViewManager(false);
      toast('视图已保存，可跨设备回读', 'info');
    } catch (error) {
      if (!write.isCurrent()) return;
      setViewError(messageOf(error));
      toast(messageOf(error));
    } finally {
      if (write.isCurrent()) setViewBusy(false);
    }
  }, [viewName, view, viewScope, teamId, contextKey, mergeView, viewContext, views]);

  const onApplyView = useCallback(
    (id: string) => {
      const target = views.find((v) => v.id === id);
      if (!target) return;
      setActiveViewId(id);
      saveViewCache(viewContext, { views, activeViewId: id });
      setView(target.config);
    },
    [views, viewContext],
  );

  const onRenameView = useCallback(
    async (target: SavedView) => {
      if (target.id.startsWith('local-')) {
        toast('该视图尚未保存到服务端，请先重新保存');
        return;
      }
      const name = typeof prompt === 'function' ? prompt('重命名视图', target.name) : null;
      if (!name?.trim()) return;
      const write = requestGuard.current.begin(contextKey);
      try {
        const updated = await api.current.update(target.id, {
          name: name.trim(),
          version: target.version,
        });
        if (!write.isCurrent()) return;
        mergeView(updated);
        toast('视图已重命名', 'info');
      } catch (error) {
        if (!write.isCurrent()) return;
        toast(messageOf(error));
      }
    },
    [contextKey, mergeView],
  );

  const onDuplicateView = useCallback(
    async (target: SavedView) => {
      if (target.id.startsWith('local-')) {
        toast('该视图尚未保存到服务端，请先重新保存');
        return;
      }
      const write = requestGuard.current.begin(contextKey);
      try {
        const copied = await api.current.duplicate(target.id);
        if (!write.isCurrent()) return;
        mergeView(copied);
        toast(`已复制为「${copied.name}」`, 'info');
      } catch (error) {
        if (!write.isCurrent()) return;
        toast(messageOf(error));
      }
    },
    [contextKey, mergeView],
  );

  const onDeleteView = useCallback(
    async (target: SavedView) => {
      const write = requestGuard.current.begin(contextKey);
      if (!target.id.startsWith('local-')) {
        try {
          await api.current.remove(target.id);
        } catch (error) {
          if (write.isCurrent()) toast(messageOf(error));
          return;
        }
      }
      if (!write.isCurrent()) return;
      const next = views.filter((v) => v.id !== target.id);
      const nextActive = activeViewId === target.id ? null : activeViewId;
      setViews(next);
      setActiveViewId(nextActive);
      saveViewCache(viewContext, { views: next, activeViewId: nextActive });
      toast('视图已删除', 'info');
    },
    [views, activeViewId, viewContext, contextKey],
  );

  const onFavoriteView = useCallback(
    async (target: SavedView) => {
      if (target.id.startsWith('local-')) {
        const next = views.map((v) => (v.id === target.id ? { ...v, favorite: !v.favorite } : v));
        setViews(next);
        saveViewCache(viewContext, { views: next, activeViewId });
        return;
      }
      const write = requestGuard.current.begin(contextKey);
      try {
        const updated = await api.current.setFavorite(target.id, !target.favorite);
        if (!write.isCurrent()) return;
        mergeView(updated);
      } catch (error) {
        if (!write.isCurrent()) return;
        toast(messageOf(error));
      }
    },
    [views, mergeView, viewContext, activeViewId, contextKey],
  );

  const onShareView = useCallback(
    async (target: SavedView) => {
      if (target.id.startsWith('local-')) {
        toast('该视图尚未保存到服务端，请先重新保存');
        return;
      }
      const write = requestGuard.current.begin(contextKey);
      try {
        const result = await api.current.setShare(target.id, !target.shared);
        if (!write.isCurrent()) return;
        mergeView(result.view);
        if (!result.shareUrl) {
          setSharedLink('');
          toast('分享链接已撤销', 'info');
          return;
        }
        setSharedLink(result.shareUrl);
        try {
          await navigator.clipboard?.writeText(new URL(result.shareUrl, location.href).href);
          if (write.isCurrent()) toast('分享链接已复制到剪贴板', 'info');
        } catch {
          if (write.isCurrent()) toast('分享链接已生成，请在下方复制', 'info');
        }
      } catch (error) {
        if (!write.isCurrent()) return;
        toast(messageOf(error));
      }
    },
    [contextKey, mergeView],
  );

  return (
    <div className="issue-view" data-testid="issue-view">
      <Toolbar
        view={view}
        views={views}
        activeViewId={activeViewId}
        onPatch={patch}
        onApplyView={onApplyView}
        onOpenViewManager={() => setShowViewManager((open) => !open)}
        showColumns={showColumns}
        onToggleColumns={() => setShowColumns((v) => !v)}
      />

      {showViewManager && (
        <ViewManager
          views={views}
          name={viewName}
          scope={viewScope}
          teamId={teamId}
          busy={viewBusy}
          error={viewError}
          sharedLink={sharedLink}
          onNameChange={setViewName}
          onScopeChange={setViewScope}
          onSave={onSaveView}
          onApply={onApplyView}
          onRename={onRenameView}
          onDuplicate={onDuplicateView}
          onDelete={onDeleteView}
          onFavorite={onFavoriteView}
          onShare={onShareView}
        />
      )}

      {/* 标签/标签组管理：新建/删除/合并都落库（/api/labels、/api/label-groups） */}
      <div className="label-manager-bar">
        <button
          type="button"
          className={`btn${showManager ? ' is-active' : ''}`}
          aria-expanded={showManager}
          onClick={() => setShowManager((value) => !value)}
        >
          标签管理
        </button>
        <button
          type="button"
          className={`btn${showGroupManager ? ' is-active' : ''}`}
          aria-expanded={showGroupManager}
          onClick={() => setShowGroupManager((value) => !value)}
        >
          标签组
        </button>
        {showManager && (
          <LabelManager
            labels={displayLabels}
            onCreate={createLabel}
            onUpdate={updateLabel}
            onDelete={deleteLabel}
            onMerge={mergeLabels}
          />
        )}
        {showGroupManager && (
          <LabelGroupManager
            groups={displayGroups}
            labels={displayLabels}
            onCreate={createLabelGroup}
            onUpdate={updateLabelGroup}
            onMerge={mergeLabelGroups}
            onRemove={removeLabelGroup}
            onMoveLabel={moveLabelToGroup}
          />
        )}
      </div>

      {chips.length > 0 && (
        <div className="filter-chips" data-testid="filter-chips">
          {chips.map((chip) => (
            <button
              key={chip.key}
              type="button"
              className="chip"
              onClick={() => onChipRemove(chip)}
              title="移除该筛选"
            >
              {chip.label} <span aria-hidden="true">×</span>
            </button>
          ))}
          <button
            type="button"
            className="chip chip-clear"
            onClick={() => setView((prev) => ({ ...prev, filters: clearFilters() }))}
          >
            清除全部
          </button>
        </div>
      )}

      <QuickFilters view={view} onPatch={patch} states={states} labels={displayLabels} />

      <div className="issue-board-bar">
        <button
          type="button"
          className={`btn${boardMode ? ' is-active' : ''}`}
          data-testid="toggle-board"
          onClick={() => setBoardMode((value) => !value)}
        >
          {boardMode ? '列表视图' : '看板视图'}
        </button>
        {boardMode && (
          <label>
            泳道
            <select value={swimlane} onChange={(event) => setSwimlane(event.target.value as Swimlane)}>
              <option value="none">无</option>
              <option value="priority">优先级</option>
              <option value="assignee">负责人</option>
              <option value="label">标签</option>
            </select>
          </label>
        )}
      </div>

      {state === 'ready' && boardMode && (
        <IssueBoardView
          issues={sorted}
          states={states}
          swimlane={swimlane}
          hidden={hiddenColumns}
          labels={displayLabels}
          names={assigneeNames}
          onOpen={openIssue}
          onToggleColumn={(column) =>
            setHiddenColumns((previous) =>
              previous.includes(column) ? previous.filter((item) => item !== column) : [...previous, column],
            )
          }
          onQuickCreate={async (title, state) => {
            const teamId = typeof localStorage === 'undefined' ? null : readCurrentTeam(localStorage);
            if (!teamId) throw new Error('请先在团队设置中选择团队');
            const created = await issuesApi.current.create({ teamId, title, state });
            setIssues((previous) => [...previous, mapApiIssue(created as never)]);
          }}
          onMove={async (issue, from, to, _index, nextVisible) => {
            // 一次移动 = 一次原子写：把受影响列（含被筛选隐藏的卡片）的完整顺序交给服务端整单校验。
            const planned = planReorder(issues, nextVisible, [from, to]);
            const affected = planned.filter((item) => item.state === from || item.state === to);
            const updated = await issuesApi.current.reorder(
              affected.map((item) => ({
                id: item.id,
                version: item.version ?? 1,
                state: item.state,
                sortOrder: item.sortOrder ?? 0,
              })),
            );
            const byId = new Map(updated.map((item) => [item.id, item]));
            setIssues((previous) =>
              previous.map((item) => {
                const saved = byId.get(item.id);
                return saved
                  ? {
                      ...item,
                      state: saved.state,
                      sortOrder: saved.sortOrder,
                      version: saved.version,
                      updatedAt: saved.updatedAt ?? item.updatedAt,
                    }
                  : item;
              }),
            );
          }}
        />
      )}

      {state === 'loading' && <SkeletonRows density={view.density} />}
      {state === 'error' && (
        <div className="issue-error" role="alert" data-testid="issue-error">
          <strong>加载失败</strong>
          <p>{error || '请稍后重试'}</p>
        </div>
      )}
      {state === 'ready' && rows.length === 0 && (
        <div className="issue-empty" data-testid="issue-empty">
          {activeFilters ? <>
            没有匹配的事项
            <button type="button" className="issue-empty__clear" onClick={(event) => {
              setView((prev) => ({ ...prev, filters: clearFilters() }));
              event.currentTarget.closest('.issue-view')?.querySelector<HTMLButtonElement>('[data-testid="toggle-board"]')?.focus();
            }}>清除筛选</button>
          </> : '还没有事项。'}
        </div>
      )}

      {state === 'ready' && !boardMode && rows.length > 0 && (
        <>
        <div className="issue-list-header" aria-hidden="true"><span>ID</span><span>状态</span><span>标题</span><span>标签</span><span>优先级</span><span>负责人</span><span>更新时间</span></div>
        <div
          className={`issue-scroll${labelEditorFor ? ' is-label-editing' : ''}`}
          ref={scrollRef}
          data-testid="issue-scroll"
          data-virtualized={virtualized ? 'true' : 'false'}
          data-rendered-rows={renderedItems.length}
          onKeyDown={onListKeyDown}
        >
          <div
            className="issue-list-content"
            data-testid="issue-list-content"
            style={{ height: totalSize, position: 'relative' }}
          >
            {renderedItems.map(
              (item) => {
                const row = rows[item.index];
                if (!row) return null;
                return (
                  <div
                    key={row.key}
                    className={[
                      row.kind === 'group' ? 'group-row' : 'issue-row',
                      row.kind !== 'group' && labelEditorFor === row.issue.id ? 'is-label-editing' : '',
                    ].filter(Boolean).join(' ')}
                    data-index={item.index}
                    data-row-kind={row.kind}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      height: item.size,
                      transform: `translateY(${item.start}px)`,
                    }}
                  >
                    {row.kind === 'group' ? (
                      <span className="group-title">
                        {row.label} <span className="group-count">{row.count}</span>
                      </span>
                    ) : (
                      <IssueRowView
                        issue={row.issue}
                        columns={view.columns}
                        density={view.density}
                        labels={displayLabels}
                        groups={displayGroups}
                        assigneeNames={assigneeNames}
                        editingLabels={labelEditorFor === row.issue.id}
                        onToggleLabelEditor={() =>
                          setLabelEditorFor((current) =>
                            current === row.issue.id ? null : row.issue.id,
                          )
                        }
                        onSaveLabels={(ids) => saveLabels(row.issue, ids)}
                        onSelect={openIssue}
                        onToggleLabelFilter={(id) =>
                          patch({ filters: toggleFilterValue(view.filters, 'labelIds', id) })
                        }
                        selectedLabelIds={view.filters.labelIds}
                        states={states}
                      />
                    )}
                  </div>
                );
              },
            )}
          </div>
        </div>
        </>
      )}

      {!selectedIssue && deepLinkNotice && (
        <p
          className="issue-detail-notice"
          role="status"
          data-testid="issue-detail-status"
          data-status={deepLinkNotice.status}
        >
          {deepLinkNotice.message}
          {(deepLinkNotice.status === 'offline'
            || deepLinkNotice.status === 'error'
            || deepLinkNotice.status === 'unverified') && (
            <button
              type="button"
              onClick={() => setLookupRetry((value) => value + 1)}
              data-testid="issue-detail-retry"
            >
              重试
            </button>
          )}
        </p>
      )}

      {selectedIssue && (
        <IssueDetail
          states={states}
          running={runStarting}
          onRun={() => void startRunForIssue(selectedIssue)}
          issue={selectedIssue}
          onClose={closeIssue}
          onSaved={(next) => {
            if (!next) return;
            const targetId = selectedIssue.id;
            setIssues((prev) => prev.map((item) => (item.id === targetId ? { ...item, ...next } : item)));
            // TAN-11088：详情写回也同步到 controller，避免下一次 emit 把旧标签/优先级带回来。
            controller.current.applyIssuePatch({
              id: targetId,
              ...(next.priority ? { priority: next.priority } : {}),
              ...(next.labelIds ? { labels: next.labelIds } : {}),
              ...(next.version !== undefined ? { version: next.version } : {}),
              ...(next.title ? { title: next.title } : {}),
              ...(next.state ? { state: next.state } : {}),
              ...(next.projectId !== undefined ? { projectId: next.projectId } : {}),
            });
          }}
        />
      )}

      <div className="issue-footer" data-testid="issue-footer">
        共 {issues.length} 条 · 筛选后 {filtered.length} 条 · 渲染行 {rows.length}
      </div>
    </div>
  );
}

function scopeLabel(scope?: ViewScope): string {
  return scope === 'team' ? '团队' : scope === 'workspace' ? '工作区' : '个人';
}

function ViewManager(props: {
  views: SavedView[];
  name: string;
  scope: ViewScope;
  teamId: string | null;
  busy: boolean;
  error: string;
  sharedLink: string;
  onNameChange: (name: string) => void;
  onScopeChange: (scope: ViewScope) => void;
  onSave: () => void;
  onApply: (id: string) => void;
  onRename: (view: SavedView) => void;
  onDuplicate: (view: SavedView) => void;
  onDelete: (view: SavedView) => void;
  onFavorite: (view: SavedView) => void;
  onShare: (view: SavedView) => void;
}): JSX.Element {
  return (
    <section className="view-manager" data-testid="view-manager" aria-label="视图管理">
      <div className="view-manager-save">
        <input
          aria-label="视图名称"
          placeholder="视图名称"
          value={props.name}
          onChange={(event) => props.onNameChange(event.target.value)}
        />
        <select
          aria-label="共享范围"
          value={props.scope}
          onChange={(event) => props.onScopeChange(event.target.value as ViewScope)}
        >
          <option value="personal">个人</option>
          <option value="team" disabled={!props.teamId}>
            团队
          </option>
          <option value="workspace">工作区</option>
        </select>
        <button type="button" disabled={props.busy} onClick={props.onSave}>
          保存当前视图
        </button>
      </div>
      {props.error && (
        <p className="view-manager-error" role="alert">
          {props.error}
        </p>
      )}
      {props.sharedLink && (
        <p className="view-manager-link">
          <a href={props.sharedLink}>{props.sharedLink}</a>
        </p>
      )}
      <ul className="view-manager-list">
        {props.views.map((view) => (
          <li key={view.id}>
            <button type="button" onClick={() => props.onApply(view.id)}>
              {view.favorite ? '★ ' : ''}
              {view.name}
            </button>
            <span className="view-manager-scope">{scopeLabel(view.scope)}</span>
            {view.viaShare && <span className="view-manager-scope">只读分享</span>}
            <button
              type="button"
              disabled={view.viaShare === true}
              onClick={() => props.onFavorite(view)}
            >
              {view.favorite ? '取消收藏' : '收藏'}
            </button>
            <button
              type="button"
              disabled={view.canEdit === false}
              onClick={() => props.onRename(view)}
            >
              重命名
            </button>
            <button
              type="button"
              disabled={view.viaShare === true}
              onClick={() => props.onDuplicate(view)}
            >
              复制
            </button>
            <button
              type="button"
              disabled={view.canEdit === false}
              onClick={() => props.onShare(view)}
            >
              {view.shared ? '撤销分享' : '分享链接'}
            </button>
            <button
              type="button"
              disabled={view.canEdit === false}
              onClick={() => props.onDelete(view)}
            >
              删除
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Toolbar(props: {
  view: ViewConfig;
  views: SavedView[];
  activeViewId: string | null;
  onPatch: (next: Partial<ViewConfig>) => void;
  onApplyView: (id: string) => void;
  onOpenViewManager: () => void;
  showColumns: boolean;
  onToggleColumns: () => void;
}): JSX.Element {
  const { view, onPatch } = props;
  return (
    <div className="issue-toolbar">
      <input
        className="issue-search"
        type="search"
        placeholder="搜索事项…"
        defaultValue={view.filters.search}
        onChange={(e) => onPatch({ filters: { ...view.filters, search: e.target.value } })}
      />

      <label>
        分组
        <select
          value={view.groupBy}
          onChange={(e) => onPatch({ groupBy: e.target.value as ViewConfig['groupBy'] })}
        >
          <option value="status">状态</option>
          <option value="priority">优先级</option>
          <option value="assignee">负责人</option>
          <option value="label">标签</option>
          <option value="project">项目</option>
          <option value="none">不分组</option>
        </select>
      </label>

      <label>
        排序
        <select
          value={view.sortBy}
          onChange={(e) => onPatch({ sortBy: e.target.value as ViewConfig['sortBy'] })}
        >
          <option value="priority">优先级</option>
          <option value="updated">更新时间</option>
          <option value="created">创建时间</option>
          <option value="manual">手动</option>
        </select>
      </label>

      <label>
        密度
        <select
          value={view.density}
          onChange={(e) => onPatch({ density: e.target.value as ViewConfig['density'] })}
        >
          <option value="comfortable">舒适</option>
          <option value="compact">紧凑</option>
        </select>
      </label>

      <button type="button" onClick={props.onToggleColumns}>
        列
      </button>
      {props.showColumns && (
        <div className="column-menu" data-testid="column-menu">
          {ALL_COLUMNS.map((col) => (
            <label key={col.key} className="column-item">
              <input
                type="checkbox"
                checked={view.columns.includes(col.key)}
                onChange={() => {
                  const has = view.columns.includes(col.key);
                  const columns = has
                    ? view.columns.filter((c) => c !== col.key)
                    : [...view.columns, col.key];
                  onPatch({ columns });
                }}
              />
              {col.label}
            </label>
          ))}
        </div>
      )}

      <select
        className="view-select"
        value={props.activeViewId ?? ''}
        onChange={(e) => props.onApplyView(e.target.value)}
        title="切换已保存视图"
      >
        <option value="">自定义视图</option>
        {props.views.map((v) => (
          <option key={v.id} value={v.id}>
            {v.name}
          </option>
        ))}
      </select>
      <button type="button" onClick={props.onOpenViewManager}>
        视图管理
      </button>
      <button
        type="button"
        onClick={() =>
          onPatch({
            filters: { ...DEFAULT_VIEW.filters },
            groupBy: DEFAULT_VIEW.groupBy,
            sortBy: DEFAULT_VIEW.sortBy,
          })
        }
      >
        重置
      </button>
    </div>
  );
}

function QuickFilters({
  view,
  onPatch,
  states,
  labels,
}: {
  view: ViewConfig;
  onPatch: (next: Partial<ViewConfig>) => void;
  states?: readonly WorkflowState[] | null;
  labels: LabelRecord[];
}): JSX.Element {
  const [labelMenuOpen, setLabelMenuOpen] = useState(false);
  const selected = view.filters.labelIds;
  return (
    <div className="quick-filters">
      {(['todo', 'in_progress', 'in_review'] as const).map((s) => (
        <button
          key={s}
          type="button"
          className={view.filters.states.includes(s) ? 'chip is-active' : 'chip'}
          onClick={() => onPatch({ filters: toggleFilterValue(view.filters, 'states', s) })}
        >
          {stateLabel(s, states)}
        </button>
      ))}
      {(['urgent', 'high'] as const).map((p) => (
        <button
          key={p}
          type="button"
          className={view.filters.priorities.includes(p) ? 'chip is-active' : 'chip'}
          onClick={() => onPatch({ filters: toggleFilterValue(view.filters, 'priorities', p) })}
        >
          {PRIORITY_LABEL[p]}
        </button>
      ))}
      {/* TAN-10995：标签筛选的可见入口；URL 由 view→URL effect 同步，刷新可还原。 */}
      <div className="label-filter">
        <button
          type="button"
          className={selected.length ? 'chip is-active' : 'chip'}
          data-testid="label-filter-toggle"
          aria-label="按标签筛选"
          aria-expanded={labelMenuOpen}
          onClick={() => setLabelMenuOpen((open) => !open)}
        >
          标签{selected.length ? ` · ${selected.length}` : ''} ▾
        </button>
        {labelMenuOpen && (
          <div className="label-filter__menu" role="menu" aria-label="标签筛选">
            {labels.length === 0 && <span className="label-filter__empty">暂无标签</span>}
            {labels.map((label) => (
              <button
                key={label.id}
                type="button"
                role="menuitemcheckbox"
                aria-checked={selected.includes(label.id)}
                data-testid={`label-filter-option-${label.id}`}
                className="label-filter__item"
                onClick={() => onPatch({ filters: toggleFilterValue(view.filters, 'labelIds', label.id) })}
              >
                <span className="label-popover__dot" style={{ background: label.color }} aria-hidden="true" />
                <span>{label.name}</span>
                {selected.includes(label.id) && <span aria-hidden="true"> ✓</span>}
              </button>
            ))}
            {selected.length > 0 && (
              <button
                type="button"
                className="label-filter__clear"
                data-testid="label-filter-clear"
                onClick={() => onPatch({ filters: { ...view.filters, labelIds: [] } })}
              >
                清除标签筛选
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function IssueRowView({
  issue,
  columns,
  density,
  labels,
  groups = [],
  assigneeNames,
  editingLabels,
  onToggleLabelEditor,
  onSaveLabels,
  onSelect,
  onToggleLabelFilter,
  selectedLabelIds,
  states,
}: {
  issue: IssueRow;
  columns: string[];
  density: ViewConfig['density'];
  labels: LabelRecord[];
  groups?: LabelGroupRecord[];
  assigneeNames: Record<string, string>;
  editingLabels: boolean;
  onToggleLabelEditor: () => void;
  onSaveLabels: (ids: string[]) => void;
  onSelect: (issue: IssueRow, trigger?: Element | null) => void;
  onToggleLabelFilter: (id: string) => void;
  selectedLabelIds: string[];
  states?: readonly WorkflowState[] | null;
}): JSX.Element {
  // 行内的标签/编辑控件不能被当成「打开详情」。
  const selectFromRow = (event: React.MouseEvent | React.KeyboardEvent): void => {
    const target = event.target as HTMLElement;
    if (event.currentTarget !== target && target.closest('button, input, select, textarea, a, [role="button"]')) return;
    onSelect(issue, event.currentTarget);
  };
  return (
    <div
      className={`issue-item density-${density}`}
      onClick={selectFromRow}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          selectFromRow(event);
        }
      }}
      role="button"
      tabIndex={0}
      data-issue-id={issue.id}
      data-issue-identifier={issue.identifier}
    >
      {columns.includes('id') && <span className="issue-id mono">{issue.identifier}</span>}
      {columns.includes('status') && (
        <span className={`status status-${issue.state}`}>{stateLabel(issue.state, states)}</span>
      )}
      {columns.includes('title') && <span className="issue-title">{issue.title}</span>}
      {columns.includes('labels') && (
        <span className="issue-labels">
          {(issue.labelIds ?? []).map((id) => {
            const label = labels.find((item) => item.id === id);
            return (
              <span
                key={id}
                className={`label-pill${selectedLabelIds.includes(id) ? ' is-filter-active' : ''}`}
                style={label ? { borderColor: label.color } : undefined}
                title={editingLabels ? (label?.name ?? id) : `点击按标签筛选：${label?.name ?? id}`}
                role={editingLabels ? undefined : 'button'}
                aria-pressed={editingLabels ? undefined : selectedLabelIds.includes(id)}
                data-testid={`label-filter-pill-${id}`}
                onClick={(event) => {
                  if (editingLabels) return;
                  event.stopPropagation();
                  onToggleLabelFilter(id);
                }}
              >
                <span
                  className="label-pill__dot"
                  style={{ background: label?.color ?? 'var(--muted)' }}
                  aria-hidden="true"
                />
                <span className="label-pill__name">{label?.name ?? id}</span>
              </span>
            );
          })}
          <button
            type="button"
            className="label-chip label-chip--edit"
            aria-label="编辑标签"
            onClick={onToggleLabelEditor}
          >
            +
          </button>
          {editingLabels && (
            <LabelPicker
              labels={labels}
              groups={groups}
              selectedIds={issue.labelIds ?? []}
              onSave={onSaveLabels}
            />
          )}
        </span>
      )}
      {columns.includes('priority') && (
        <span className="issue-priority">
          <PriorityBadge priority={issue.priority} />
        </span>
      )}
      {columns.includes('assignee') && (
        <span className="issue-assignee" title={issue.assignee?.name ?? assigneeNames[issue.assignee?.id ?? ''] ?? issue.assignee?.id ?? '未指派'}>
          {issue.assignee ? (
            <span
              className="assignee-avatar"
              style={{ background: avatarColor(issue.assignee.id) }}
              aria-hidden="true"
            >
              {initials(issue.assignee.name ?? assigneeNames[issue.assignee.id] ?? issue.assignee.id)}
            </span>
          ) : null}
          {issue.assignee?.name ?? assigneeNames[issue.assignee?.id ?? ''] ?? issue.assignee?.id ?? '—'}
        </span>
      )}
      {columns.includes('updated') && (
        <span className="issue-updated mono">{issue.updatedAt.slice(0, 16).replace('T', ' ')}</span>
      )}
    </div>
  );
}

export function SkeletonRows({ density }: { density: ViewConfig['density'] }): JSX.Element {
  const height = ROW_HEIGHT[density];
  return (
    <div className="skeleton" data-testid="issue-skeleton" aria-busy="true">
      {Array.from({ length: 12 }, (_, i) => (
        <div key={i} className="skeleton-row" style={{ height }} />
      ))}
    </div>
  );
}
