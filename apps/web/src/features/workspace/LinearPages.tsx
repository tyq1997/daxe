/**
 * Linear 风格工作区页面组。
 *
 * 侧栏三个入口在旧版里都指向 #/issues，视觉上却应该是三种不同语义：
 * - 团队「问题」：活跃问题分组列表（可筛选/排序/切分组）
 * - 团队「主页」：团队概览、资源、成员与快捷入口
 * - 「我的事项」：已分配 / 已创建 / 已订阅 / 动态
 *
 * 三页共用同一份真实数据加载器，避免重复请求和静态假数据。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createApiClient } from '../../lib/api.ts';
import { agentTeamHeaders } from '../agents/team-auth.ts';
import type { AgentRecord } from '../agents/types.ts';
import { createCommentsApi } from '../comments/api.ts';
import { ACCESS_TOKEN_KEY, createSessionApiClient, createSharedTokenStorage } from '../auth/session.ts';
import { ApiIssueSource } from '../issues/data.ts';
import { createCyclesApi, type CycleRecord } from '../cycles/api.ts';
import { groupCycles, progressPercent } from '../cycles/view.ts';
import {
  createTriageApi,
  groupByTriageState,
  TRIAGE_STATE_LABEL,
  type TriageRequest,
} from '../issues/triage-api.ts';
import { IssueDetail } from '../issues/LazyIssueDetail.tsx';
import { useAgentRegistryRevision } from '../../hooks/use-agent-registry-revision.ts';
import { agentBelongsToTeam, codexDisplayAgents } from '../agents/logic.ts';
import { IssueQuickActions } from '../issues/IssueQuickActions.tsx';
import { activeStates, LEGACY_STATES, stateLabel } from '../workflow-states/model.ts';
import { LazyIssueBoardView as IssueBoardView } from '../issues/LazyIssueBoardView.tsx';
import { persistBoardMove } from '../issues/dnd/persist.ts';
import { workflowStates } from '../workflow-states/api.ts';
import type { WorkflowState } from '../workflow-states/types.ts';
import {
  STATE_ORDER,
  type IssuePriority,
  type IssueRow,
  type IssueState,
} from '../issues/types.ts';
import { readCurrentTeam, TEAM_CHANGED_EVENT } from '../teams/team-context.ts';
import { canManage, type TeamRole } from '../teams/api.ts';
import { labelTeamHeaders } from '../labels/team-auth.ts';
import { myIssues, teamIssues } from './issue-scopes.ts';
import { effectiveScope, issueDeepLink, issueReturnLink, parseRoute, teamHref } from '../navigation/routes.ts';
import {
  createFocusMemory,
  focusIssueRow,
  rememberIssueFocus,
  scheduleIssueFocusRestore,
} from '../navigation/focus-return.ts';
import {
  fetchIssueByReference,
  issueLookupMessage,
  readSafeReturnHash,
  type IssueLookupStatus,
} from '../issues/issue-selection.ts';
import { TeamResourceGrid, TeamResourcesPanel, useTeamResources } from './TeamResources.tsx';
import { GlobalRunOverview } from '../workbench/GlobalRunOverview.tsx';

interface LabelRecord {
  id: string;
  name: string;
  color: string;
}

interface TeamRecord {
  id: string;
  name: string;
  key: string;
  role?: TeamRole;
}

interface MemberRecord {
  userId?: string;
  id?: string;
  name?: string;
  email?: string;
}

interface ProjectRecord {
  id: string;
  name: string;
  description?: string | null;
  teamId?: string | null;
  primaryTeamId?: string | null;
  teamIds?: string[];
}

interface MeRecord {
  id?: string;
  name?: string;
  email?: string;
}

interface WorkspaceData {
  issues: IssueRow[];
  labels: LabelRecord[];
  teams: TeamRecord[];
  members: MemberRecord[];
  projects: ProjectRecord[];
  names: Record<string, string>;
  me: MeRecord | null;
  /** TAN-11009：当前用户的订阅 issue ID，来自分页 API。 */
  subscriptions: string[];
  /** TAN-11022：当前团队周期。 */
  cycles: CycleRecord[];
}

const EMPTY_DATA: WorkspaceData = {
  issues: [],
  labels: [],
  teams: [],
  members: [],
  projects: [],
  names: {},
  me: null,
  subscriptions: [],
  cycles: [],
};

/** 三页共享：一次拉取 issue / 标签 / 团队 / 项目 / 成员 / 当前用户。 */
function useWorkspaceData(): WorkspaceData & {
  loading: boolean;
  error: string;
  reload(): void;
  updateIssue(issue: IssueRow, labels?: LabelRecord[]): void;
  toggleSubscription(issueId: string, currentlySubscribed: boolean): Promise<void>;
} {
  const [data, setData] = useState<WorkspaceData>(EMPTY_DATA);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [version, setVersion] = useState(0);

  const reload = useCallback(() => setVersion((value) => value + 1), []);

  useEffect(() => {
    let cancelled = false;
    // 没有当前团队时，事项 API 从登录用户的成员关系计算范围。
    const client = createSessionApiClient(() => readCurrentTeam(localStorage), { onError: () => {} });
    const teamId = readCurrentTeam(localStorage);

    void (async () => {
      setLoading(true);
      setError('');
      try {
        const issues = await new ApiIssueSource(client).load();
        const signedIn = Boolean(createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY));
        let labelError = '';
        const [labelsBody, agentsBody, teamsBody, projectsBody, membersBody, meBody, subscriptionBody, cyclesBody] = await Promise.all([
          (teamId || !signedIn ? client
            .get<{ items?: LabelRecord[] }>('/api/labels', { headers: labelTeamHeaders(teamId) })
            .catch((cause: unknown) => {
              labelError = cause instanceof Error ? cause.message : '标签加载失败';
              return { items: [] };
            }) : Promise.resolve({ items: [] as LabelRecord[] })),
          client.get<{ items?: Array<{ id: string; name: string }> }>('/api/agents').catch(() => ({ items: [] })),
          client.get<{ items?: TeamRecord[] }>('/api/teams').catch(() => ({ items: [] })),
          client.get<ProjectRecord[] | { items?: ProjectRecord[] }>('/api/projects').catch(() => []),
          teamId
            ? client.get<{ items?: MemberRecord[] }>(`/api/teams/${encodeURIComponent(teamId)}/members`).catch(() => ({ items: [] }))
            : Promise.resolve({ items: [] as MemberRecord[] }),
          signedIn
            ? client.get<{ user: MeRecord }>('/api/auth/me').catch(() => ({ user: null }))
            : Promise.resolve({ user: { id: 'local-user', name: '本地用户' } as MeRecord }),
          signedIn
            ? createCommentsApi(client).subscribedIssues().catch(() => [] as string[])
            : Promise.resolve([] as string[]),
          teamId
            ? createCyclesApi(client).list(teamId).catch(() => [] as CycleRecord[])
            : Promise.resolve([] as CycleRecord[]),
        ]);

        if (cancelled) return;
        if (labelError) setError(`标签加载失败：${labelError}`);
        const names: Record<string, string> = {};
        for (const agent of agentsBody.items ?? []) if (agent.id && agent.name) names[agent.id] = agent.name;
        const members = membersBody.items ?? [];
        for (const member of members) {
          const id = member.userId ?? member.id;
          if (id && member.name) names[id] = member.name;
        }
        // 跨团队归属可能在多个团队视图出现；按项目 ID 去重，保证同一 ID 只渲染一次。
        const rawProjects = Array.isArray(projectsBody) ? projectsBody : (projectsBody.items ?? []);
        const projects = [...new Map(rawProjects.map((project) => [project.id, project])).values()];
        setData({
          issues,
          labels: labelsBody.items ?? [],
          teams: teamsBody.items ?? [],
          members,
          projects,
          names,
          me: meBody.user,
          subscriptions: subscriptionBody,
          cycles: cyclesBody,
        });
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : '数据加载失败');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [version]);

  useEffect(() => {
    const onTeamChanged = (): void => reload();
    const onSubChanged = (event: Event): void => {
      const detail = (event as CustomEvent<{ issueId?: string; subscribed?: boolean }>).detail;
      if (!detail?.issueId) return;
      setData((current) => {
        const next = new Set(current.subscriptions);
        if (detail.subscribed) next.add(detail.issueId!);
        else next.delete(detail.issueId!);
        return { ...current, subscriptions: [...next] };
      });
    };
    window.addEventListener(TEAM_CHANGED_EVENT, onTeamChanged);
    window.addEventListener('daxe:subscription-changed', onSubChanged);
    return () => {
      window.removeEventListener(TEAM_CHANGED_EVENT, onTeamChanged);
      window.removeEventListener('daxe:subscription-changed', onSubChanged);
    };
  }, [reload]);

  const updateIssue = useCallback((issue: IssueRow, labels?: LabelRecord[]) => {
    setData((current) => {
      const catalog = new Map(current.labels.map((label) => [label.id, label]));
      for (const label of labels ?? []) catalog.set(label.id, label);
      return { ...current, issues: current.issues.map((item) => item.id === issue.id ? issue : item),
        labels: [...catalog.values()] };
    });
  }, []);

  const toggleSubscription = useCallback(async (issueId: string, currentlySubscribed: boolean) => {
    const nextSubscribed = !currentlySubscribed;
    setData((current) => {
      const next = new Set(current.subscriptions);
      if (nextSubscribed) next.add(issueId);
      else next.delete(issueId);
      return { ...current, subscriptions: [...next] };
    });
    try {
      const client = createSessionApiClient(readCurrentTeam(localStorage), { onError: () => {} });
      const commentsApi = createCommentsApi(client);
      if (nextSubscribed) await commentsApi.subscribe(issueId);
      else await commentsApi.unsubscribe(issueId);
      window.dispatchEvent(new CustomEvent('daxe:subscription-changed', { detail: { issueId, subscribed: nextSubscribed } }));
    } catch {
      setData((current) => {
        const reverted = new Set(current.subscriptions);
        if (currentlySubscribed) reverted.add(issueId);
        else reverted.delete(issueId);
        return { ...current, subscriptions: [...reverted] };
      });
    }
  }, []);

  return { ...data, loading, error, reload, updateIssue, toggleSubscription };
}

function openCreateIssue(): void {
  document.querySelector<HTMLButtonElement>('#create-btn')?.click();
}

/**
 * 当前页面的团队（TAN-11007）：团队页允许兜底到第一个团队，事项列表沿用
 * 「URL > 上次切换」的实际取数顺序，项目页只看 URL。与 main.ts 面包屑共用同一判定。
 */
function scopeTeam(teams: TeamRecord[]): TeamRecord | null {
  const route = parseRoute(location.hash);
  const scope = effectiveScope({
    page: route.page,
    routeTeamId: route.teamId,
    storedTeamId: readCurrentTeam(localStorage),
    teamIds: teams.map((team) => team.id),
  });
  return teams.find((team) => team.id === scope.teamId) ?? null;
}

/**
 * 事项详情选中态：深链接可分享（`?issue=`）、关闭后回到原范围并把焦点还给原行。
 * 打开/关闭都只改 hash 查询串，不产生新的历史记录项，返回上一层仍是上一页。
 */
function useIssueSelection(issues: IssueRow[], loading: boolean) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [lookupIssue, setLookupIssue] = useState<IssueRow | null>(null);
  const [lookup, setLookup] = useState<{ status: IssueLookupStatus; reference: string | null }>({
    status: 'idle',
    reference: null,
  });
  const [lookupRetry, setLookupRetry] = useState(0);
  const lookupSeq = useRef(0);
  const focus = useMemo(
    () => (typeof document === 'undefined' ? null : createFocusMemory(document)),
    [],
  );

  // 深链接 `?issue=IDENTIFIER`：数据到位后自动打开；列表没有目标时用当前会话单项核对。
  useEffect(() => {
    if (loading || selectedId) return;
    const route = parseRoute(location.hash);
    const target = route.issue;
    if (!target) return;
    const match = issues.find(
      (issue) =>
        issue.identifier === target
        || issue.id === target
        || issue.identifier.toLowerCase() === target.toLowerCase(),
    );
    if (match) {
      lookupSeq.current += 1;
      setLookup({ status: 'ready', reference: target });
      setSelectedId(match.id);
      return;
    }
    const teamId =
      route.teamId ?? (typeof localStorage === 'undefined' ? null : readCurrentTeam(localStorage));
    const seq = ++lookupSeq.current;
    const abort = new AbortController();
    setLookup({ status: 'loading', reference: target });
    void fetchIssueByReference(target, {
      client: createSessionApiClient(teamId),
      teamId,
      signal: abort.signal,
    }).then((result) => {
      if (seq !== lookupSeq.current) return;
      setLookup({ status: result.status, reference: target });
      if (result.status === 'ready' && result.issue) {
        setLookupIssue(result.issue);
        setSelectedId(result.issue.id);
      }
    });
    return () => abort.abort();
  }, [loading, issues, selectedId, lookupRetry]);

  const open = useCallback((issue: IssueRow, trigger?: Element | null) => {
    const sourceTrigger = trigger ?? (typeof document === 'undefined' ? null : document.activeElement);
    focus?.remember(sourceTrigger);
    if (typeof document !== 'undefined') {
      rememberIssueFocus(
        document,
        issue,
        sourceTrigger,
        location.hash,
        parseRoute(location.hash).teamId,
      );
    }
    const next = issueDeepLink(location.hash, issue.identifier);
    if (next !== location.hash) history.replaceState(null, '', next);
    setSelectedId(issue.id);
  }, [focus]);

  const close = useCallback((issue: IssueRow | null) => {
    lookupSeq.current += 1;
    setSelectedId(null);
    setLookupIssue(null);
    setLookup({ status: 'idle', reference: null });
    const back = readSafeReturnHash(history.state);
    if (back) {
      // 从项目卡片进来：回到原项目范围，而不是留在事项列表。
      location.hash = back;
      if (typeof document !== 'undefined') scheduleIssueFocusRestore(document, back);
    } else {
      const next = issueReturnLink(location.hash);
      if (next !== location.hash) history.replaceState(null, '', next);
    }
    // 焦点优先回到原来的行；行已不在（筛选/刷新丢失）时退回打开前的触发元素。
    if (!back) window.requestAnimationFrame(() => {
      if (!scheduleIssueFocusRestore(document, location.hash) &&
        !focusIssueRow(document, issue?.id ?? '')) focus?.restore();
    });
  }, [focus]);

  const selected = selectedId
    ? issues.find((issue) => issue.id === selectedId) ?? (lookupIssue?.id === selectedId ? lookupIssue : null)
    : null;
  const target = typeof location === 'undefined' ? null : parseRoute(location.hash).issue;
  const statusText = !selected && target && lookup.reference === target
    ? issueLookupMessage(lookup.status)
    : null;
  const notice = statusText && target ? `未找到 ${target}（本地列表未命中）；${statusText}` : null;
  const retry = useCallback(() => setLookupRetry((value) => value + 1), []);
  return { selected, open, close, notice, status: lookup.status, retry };
}

/** 深链单项查询的状态：加载 / 403 / 404 / 断网都有可读反馈与重试。 */
function IssueLookupNotice({
  notice,
  status,
  retry,
}: {
  notice: string | null;
  status: IssueLookupStatus;
  retry(): void;
}): JSX.Element | null {
  if (!notice) return null;
  return (
    <div className="lw-error" role="status" data-testid="issue-detail-status" data-status={status}>
      <span>{notice}</span>
      {(status === 'offline' || status === 'error' || status === 'unverified') && (
        <button type="button" onClick={retry} data-testid="issue-detail-retry">重试</button>
      )}
    </div>
  );
}

/** 团队页在没有团队时的空态：给出真实可执行的下一步，而不是借用第一个团队的数据。 */
function NoTeamState({ title }: { title: string }): JSX.Element {
  return (
    <div className="lw-empty" data-testid="no-team-state">
      <svg className="lw-empty__art" viewBox="0 0 140 120" aria-hidden="true" fill="none" stroke="currentColor" strokeLinecap="round">
        <g strokeWidth="2.2" opacity=".5">
          <rect x="34" y="40" width="72" height="46" rx="8" />
          <path d="M52 40v-8h36v8" />
          <path d="M46 62h18M46 72h34" />
        </g>
        <g strokeWidth="2.4" opacity=".8">
          <circle cx="104" cy="86" r="12" />
          <path d="M104 80v12M98 86h12" />
        </g>
      </svg>
      <p className="lw-empty__title">{title}</p>
      <p className="lw-empty__hint">创建或加入一个团队后，团队主页、事项与分诊都会按该团队展示。</p>
      <div className="lw-empty__actions">
        <button
          className="lw-primary"
          type="button"
          onClick={() => document.querySelector<HTMLElement>('#team-add')?.click()}
        >
          新建团队
        </button>
        <a className="lw-secondary" href="#/teams">前往团队页</a>
      </div>
    </div>
  );
}

function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

function initial(value: string): string {
  return value.trim().slice(0, 1).toUpperCase() || '?';
}

/* ---------------- 基础视觉原子 ---------------- */

function StateGlyph({ state, states }: { state: IssueState; states?: readonly WorkflowState[] | null }): JSX.Element {
  const color = activeStates(states).find(({ key }) => key === state)?.color
    ?? LEGACY_STATES.find(({ key }) => key === state)?.color;
  return <span className="issue-card__state" style={{ backgroundColor: color }} aria-hidden="true" />;
}

const PRIORITY_LEVEL: Record<IssuePriority, number> = { urgent: 4, high: 3, medium: 2, low: 1, none: 0 };

function Avatar({ name, id }: { name?: string; id?: string }): JSX.Element {
  const text = name || (id ? initial(id) : '·');
  return (
    <span className={`lw-avatar${name ? '' : ' lw-avatar--empty'}`} title={name || '未指派'} aria-label={name || '未指派'}>
      {initial(text)}
    </span>
  );
}

function SubscribeBellIcon({ active }: { active: boolean }): JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill={active ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 2a3.6 3.6 0 0 0-3.6 3.6v2.1c0 .7-.3 1.4-.8 1.9l-.6.6h10l-.6-.6c-.5-.5-.8-1.2-.8-1.9V5.6A3.6 3.6 0 0 0 8 2Z" />
      <path d="M6.4 12.2a1.7 1.7 0 0 0 3.2 0" />
      {active && <path d="M2.2 4.8a6 6 0 0 1 1.4-2.2M13.8 4.8a6 6 0 0 0-1.4-2.2" fill="none" />}
    </svg>
  );
}

interface RowProps {
  issue: IssueRow;
  labels: LabelRecord[];
  names: Record<string, string>;
  subscribed?: boolean;
  onToggleSubscription?: (issueId: string, currentlySubscribed: boolean) => void;
  /** trigger：触发元素，关闭抽屉后把焦点还回去（TAN-11007）。 */
  onSelect(issue: IssueRow, trigger?: Element | null): void;
  onIssueSaved: (issue: IssueRow, labels?: LabelRecord[]) => void;
}

function IssueRowView({ issue, labels, names, subscribed, onToggleSubscription, onSelect, onIssueSaved }: RowProps): JSX.Element {
  const assigneeName = issue.assignee ? issue.assignee.name ?? names[issue.assignee.id] : undefined;
  const isSubscribed = Boolean(subscribed);
  return (
    <div className="lw-row lw-row--editable" tabIndex={0} role="group" aria-label={`${issue.identifier} ${issue.title}`}
      data-issue-id={issue.id} data-issue-identifier={issue.identifier}
      onClick={(event) => onSelect(issue, event.currentTarget)}
      onKeyDown={(event) => {
        if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          onSelect(issue, event.currentTarget);
        }
      }}>
      <IssueQuickActions issue={issue} labels={labels} onSaved={onIssueSaved} layout="list"
        {...(assigneeName ? { assigneeName } : {})}
        compose={(controls) => (
          <>
            {controls.state}
            <span className="lw-row__id">{issue.identifier}</span>
            <span className="lw-row__title" title={issue.title}>{issue.title}</span>
            <div className="lw-row__actions">
              {onToggleSubscription && (
                <button
                  type="button"
                  className={`lw-subscribe-btn${isSubscribed ? ' is-subscribed' : ''}`}
                  aria-pressed={isSubscribed}
                  aria-label={isSubscribed ? '取消订阅' : '订阅事项'}
                  title={isSubscribed ? '已订阅 · 点击取消订阅' : '未订阅 · 点击订阅'}
                  onClick={(event) => {
                    event.stopPropagation();
                    onToggleSubscription(issue.id, isSubscribed);
                  }}
                >
                  <SubscribeBellIcon active={isSubscribed} />
                </button>
              )}
              {controls.labels}{controls.priority}{controls.assignee}
            </div>
            <span className="lw-row__date">{formatDate(issue.updatedAt)}</span>
          </>
        )} />
    </div>
  );
}

function IssueGroup({
  state,
  items,
  labels,
  names,
  subscriptions,
  onToggleSubscription,
  onSelect,
  onIssueSaved,
  states,
}: {
  state: IssueState;
  items: IssueRow[];
  labels: LabelRecord[];
  names: Record<string, string>;
  subscriptions?: readonly string[];
  onToggleSubscription?: (issueId: string, currentlySubscribed: boolean) => void;
  onSelect(issue: IssueRow, trigger?: Element | null): void;
  onIssueSaved: RowProps["onIssueSaved"];
  states?: readonly WorkflowState[] | null;
}): JSX.Element {
  const [open, setOpen] = useState(true);
  const subSet = useMemo(() => new Set(subscriptions ?? []), [subscriptions]);
  return (
    <section className="lw-group">
      <div className="lw-group__head">
        <button className="lw-group__toggle" type="button" onClick={() => setOpen((value) => !value)} aria-expanded={open}>
          <span className="lw-caret" aria-hidden="true">{open ? '⌄' : '›'}</span>
          <StateGlyph state={state} states={states ?? null} />
          <strong>{stateLabel(state, states)}</strong>
          <span className="lw-group__count">{items.length}</span>
        </button>
        <button className="lw-group__add" type="button" title="在此状态下新建问题" onClick={openCreateIssue}>+</button>
      </div>
      {open && items.map((issue) => (
        <IssueRowView key={issue.id} issue={issue} labels={labels} names={names}
          subscribed={subSet.has(issue.id)} onToggleSubscription={onToggleSubscription}
          onSelect={onSelect} onIssueSaved={onIssueSaved} />
      ))}
    </section>
  );
}

function EmptyState({
  title,
  hint,
  action,
}: {
  title: string;
  hint?: string;
  action?: string;
}): JSX.Element {
  return (
    <div className="lw-empty">
      <svg className="lw-empty__art" viewBox="0 0 140 120" aria-hidden="true" fill="none" stroke="currentColor" strokeLinecap="round">
        <g strokeWidth="3" opacity=".42">
          <path d="M47 33a34 34 0 0 0-14 14" />
          <path d="M93 33a34 34 0 0 1 14 14" />
          <path d="M47 87a34 34 0 0 1-14-14" />
          <path d="M93 87a34 34 0 0 0 14-14" />
        </g>
        <g strokeWidth="2.4" opacity=".62">
          <path d="m29 42 4 8 8-4" />
          <path d="m111 42-4 8-8-4" />
          <path d="m29 78 4-8 8 4" />
          <path d="m111 78-4-8-8 4" />
        </g>
        <g opacity=".82">
          <circle cx="70" cy="60" r="21" strokeWidth="2" opacity=".3" />
          <circle cx="70" cy="60" r="14" strokeWidth="2" opacity=".55" />
          <circle cx="70" cy="60" r="7" strokeWidth="2.4" />
        </g>
      </svg>
      <p className="lw-empty__title">{title}</p>
      {hint && <p className="lw-empty__hint">{hint}</p>}
      {action && <button className="lw-primary" type="button" onClick={openCreateIssue}>{action}</button>}
    </div>
  );
}

function PageTabs<T extends string>({
  items,
  active,
  onChange,
}: {
  items: Array<{ key: T; label: string }>;
  active: T;
  onChange(key: T): void;
}): JSX.Element {
  return (
    <div className="lw-tabs" role="tablist">
      {items.map((item) => (
        <button
          key={item.key}
          type="button"
          role="tab"
          aria-selected={active === item.key}
          className={`lw-tab${active === item.key ? ' is-active' : ''}`}
          onClick={() => onChange(item.key)}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

function PageHeader({ title, crumb, action }: { title: string; crumb?: string; action?: string }): JSX.Element {
  return (
    <div className="lw-head">
      {crumb && <div className="lw-crumb">{crumb}</div>}
      <div className="lw-head__row">
        <h1>{title}</h1>
        {action && (
          <button className="lw-primary" type="button" onClick={openCreateIssue}>
            <span aria-hidden="true">+</span> {action}
          </button>
        )}
      </div>
    </div>
  );
}

function LoadingCard(): JSX.Element {
  return (
    <div className="lw-card lw-loading" role="status" aria-label="正在加载">
      <div className="lw-skeleton" /><div className="lw-skeleton w80" /><div className="lw-skeleton w60" />
    </div>
  );
}

/* ---------------- 页面 1：团队「问题」（活跃问题列表） ---------------- */

type IssuesTab = 'active' | 'special' | 'all';

export function TeamIssuesPage(): JSX.Element {
  const { issues, labels, teams, projects, names, subscriptions, loading, error, reload, updateIssue, toggleSubscription } = useWorkspaceData();
  const [tab, setTab] = useState<IssuesTab>('all');
  const [layout, setLayout] = useState<'board' | 'list'>(() =>
    localStorage.getItem('daex.workspace.issueLayout') === 'list' ? 'list' : 'board',
  );
  const [hiddenColumns, setHiddenColumns] = useState<IssueState[]>([]);
  const [states, setStates] = useState<WorkflowState[] | null>(null);
  const [stateFilter, setStateFilter] = useState<IssueState | 'all'>('all');
  const [sortBy, setSortBy] = useState<'updated' | 'priority' | 'id'>('updated');
  const [grouped, setGrouped] = useState(true);
  const [toolOpen, setToolOpen] = useState(false);
  const { selected, open, close, notice, status, retry } = useIssueSelection(issues, loading);

  const team = scopeTeam(teams);
  useEffect(() => {
    setStates(null);
    if (!team) return;
    let current = true;
    void workflowStates(team.id).then((items) => { if (current) setStates(items); }).catch(() => {});
    return () => { current = false; };
  }, [team?.id]);
  const knownStates = [...new Set([...(states?.map((state) => state.key) ?? STATE_ORDER), ...issues.map((issue) => issue.state)])];
  const projectNames = useMemo(() => Object.fromEntries(projects.map((item) => [item.id, item.name])), [projects]);
  // 团队范围用服务端真实 teamId 过滤；无团队时退回工作区范围（全部可见事项）。
  const inScope = team ? teamIssues(issues, team.id) : issues;
  const scope = tab === 'all' ? inScope : inScope.filter((issue) => issue.state !== 'done' && issue.state !== 'canceled');
  const filtered = stateFilter === 'all' ? scope : scope.filter((issue) => issue.state === stateFilter);
  const ordered = useMemo(() => {
    const rows = [...filtered];
    if (sortBy === 'priority') rows.sort((a, b) => PRIORITY_LEVEL[b.priority] - PRIORITY_LEVEL[a.priority]);
    else if (sortBy === 'id') rows.sort((a, b) => a.identifier.localeCompare(b.identifier));
    else rows.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    return rows;
  }, [filtered, sortBy]);

  const groups = useMemo(() => {
    const result: Array<{ state: IssueState; items: IssueRow[] }> = [];
    for (const state of knownStates) {
      const items = ordered.filter((issue) => issue.state === state);
      if (items.length > 0) result.push({ state, items });
    }
    return result;
  }, [ordered, states, issues]);

  return (
    <div className={selected ? 'lw-page' : 'lw-page lw-page--issue-workspace'}>
      <PageHeader
        title="事项"
        crumb={team ? `${team.name} › 事项` : '工作区 › 全部事项'}
        action="新建事项"
      />
      <div className="lw-card lw-card--issues">
        <div className="lw-card__bar">
          <PageTabs<IssuesTab>
            active={tab}
            onChange={setTab}
            items={[
              { key: 'active', label: '活跃' },
              { key: 'special', label: '特别列表' },
              { key: 'all', label: '所有问题' },
            ]}
          />
          <div className="lw-tools">
            <div className="projects-layout-switch" role="group" aria-label="事项显示方式">
              {(['board', 'list'] as const).map((mode) => (
                <button key={mode} type="button" aria-pressed={layout === mode} onClick={() => {
                  setLayout(mode);
                  localStorage.setItem('daex.workspace.issueLayout', mode);
                }}>{mode === 'board' ? '卡片' : '列表'}</button>
              ))}
            </div>
            <div className="lw-tool-wrap">
              <button
                className={`lw-tool${toolOpen ? ' is-active' : ''}`}
                type="button"
                title="筛选状态"
                aria-label="筛选状态"
                onClick={() => setToolOpen((value) => !value)}
              >
                <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.5">
                  <path d="M2 4h12M4 8h8M6 12h4" />
                </svg>
              </button>
              {toolOpen && (
                <div className="lw-popover">
                  <button type="button" className={stateFilter === 'all' ? 'is-active' : ''} onClick={() => { setStateFilter('all'); setToolOpen(false); }}>全部状态</button>
                  {knownStates.map((state) => (
                    <button
                      key={state}
                      type="button"
                      className={stateFilter === state ? 'is-active' : ''}
                      onClick={() => { setStateFilter(state); setToolOpen(false); }}
                    >
                      <StateGlyph state={state} states={states ?? null} /> {stateLabel(state, states)}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <button
              hidden={layout === 'board'}
              className="lw-tool"
              type="button"
              title={`排序：${sortBy === 'updated' ? '最近更新' : sortBy === 'priority' ? '优先级' : '编号'}`}
              aria-label="切换排序"
              onClick={() => setSortBy((value) => value === 'updated' ? 'priority' : value === 'priority' ? 'id' : 'updated')}
            >
              <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.5">
                <path d="M3 5h10M5 8h8M8 11h5" />
              </svg>
            </button>
            <button
              hidden={layout === 'board'}
              className={`lw-tool${grouped ? ' is-active' : ''}`}
              type="button"
              title={grouped ? '按状态分组' : '平铺列表'}
              aria-label="切换分组"
              onClick={() => setGrouped((value) => !value)}
            >
              <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.5">
                <rect x="2" y="3" width="12" height="10" rx="2" /><path d="M2 7h12" />
              </svg>
            </button>
          </div>
        </div>

        {loading && <LoadingCard />}
        {!loading && error && <div className="lw-error">{error} <button type="button" onClick={reload}>重试</button></div>}
        {!loading && !error && tab === 'special' && (
          <EmptyState title="还没有特别列表" hint="特别列表会把跨项目的问题放在一起，方便集中跟进。" />
        )}
        {!loading && !error && tab !== 'special' && ordered.length === 0 && (
          <EmptyState title="这里还没有问题" hint="创建第一个问题，开始推进团队工作。" action="新建问题" />
        )}
        {!loading && !error && tab !== 'special' && ordered.length > 0 && layout === 'board' && (
          <IssueBoardView
            fillHeight issues={ordered} states={states} labels={labels} names={names} projectNames={projectNames}
            hidden={hiddenColumns}
            onToggleColumn={(state) => setHiddenColumns((previous) =>
              previous.includes(state) ? previous.filter((item) => item !== state) : [...previous, state],
            )}
            onOpen={open}
            onIssueSaved={updateIssue}
            onMove={async (issue, from, to, _index, visible) => {
              await persistBoardMove(issue, from, to, visible, issues);
              reload();
            }}
          />
        )}
        {!loading && !error && tab !== 'special' && ordered.length > 0 && layout === 'list' && (
          <div className="lw-list">
            {grouped ? groups.map((group) => (
              <IssueGroup
                key={group.state}
                state={group.state}
                items={group.items}
                labels={labels}
                names={names}
                subscriptions={subscriptions}
                onToggleSubscription={(issueId, subscribed) => void toggleSubscription(issueId, subscribed)}
                onSelect={open}
                onIssueSaved={updateIssue}
                states={states}
              />
            )) : (
              <div className="lw-group lw-group--flat">
                {ordered.map((issue) => (
                  <IssueRowView key={issue.id} issue={issue} labels={labels} names={names}
                    subscribed={subscriptions.includes(issue.id)}
                    onToggleSubscription={(issueId, subscribed) => void toggleSubscription(issueId, subscribed)}
                    onSelect={open} onIssueSaved={updateIssue} />
                ))}
              </div>
            )}
          </div>
        )}
      </div>
      <IssueLookupNotice notice={notice} status={status} retry={retry} />
      {selected && (
        <IssueDetail
          issue={selected}
          states={states}
          onClose={() => close(selected)}
          onSaved={(next) => updateIssue({ ...selected, ...next })}
        />
      )}
    </div>
  );
}

/* ---------------- 页面 2：「我的事项」 ---------------- */

type MyTab = 'assigned' | 'created' | 'subscribed' | 'activity';

const MY_ISSUES_PAGE_SIZE = 20;

export function MyIssuesPage(): JSX.Element {
  const { issues, labels, names, me, subscriptions, loading, error, reload, updateIssue, toggleSubscription } = useWorkspaceData();
  const [tab, setTab] = useState<MyTab>('subscribed');
  const [visible, setVisible] = useState(MY_ISSUES_PAGE_SIZE);

  const myId = me?.id ?? null;
  const rows = useMemo(() => myIssues(issues, myId, tab, subscriptions), [issues, myId, tab, subscriptions]);
  const visibleRows = useMemo(() => rows.slice(0, visible), [rows, visible]);
  const groups = useMemo(() => {
    const result: Array<{ state: IssueState; items: IssueRow[] }> = [];
    for (const state of STATE_ORDER) {
      const items = visibleRows.filter((issue) => issue.state === state);
      if (items.length > 0) result.push({ state, items });
    }
    return result;
  }, [visibleRows]);
  // 深链接与返回路径按完整事项集合解析，当前页签过滤不影响抽屉定位。
  const { selected, open, close, notice, status, retry } = useIssueSelection(issues, loading);

  const changeTab = (next: MyTab): void => {
    setTab(next);
    setVisible(MY_ISSUES_PAGE_SIZE);
  };

  const emptyCopy: Record<MyTab, { title: string; hint: string }> = {
    assigned: { title: '没有分配给你的问题', hint: myId ? '被分配的问题会出现在这里。' : '登录后即可查看分配给你的问题。' },
    created: { title: '还没有你创建的问题', hint: '你创建的问题会自动出现在这里。' },
    subscribed: { title: '还没有订阅的问题', hint: '订阅问题后，动态会在这里汇总。' },
    activity: { title: '暂无近期动态', hint: '问题被更新后会显示在这里。' },
  };

  return (
    <div className={selected ? 'lw-page' : 'lw-page lw-page--issue-workspace'}>
      <PageHeader title="我的事项" action="新建事项" />
      <GlobalRunOverview />
      <div className="lw-card lw-card--issues">
        <div className="lw-card__bar">
          <PageTabs<MyTab>
            active={tab}
            onChange={changeTab}
            items={[
              { key: 'subscribed', label: '已订阅' },
              { key: 'assigned', label: '已分配' },
              { key: 'created', label: '已创建' },
              { key: 'activity', label: '动态' },
            ]}
          />
          <span className="lw-card__count">{rows.length} 个问题</span>
        </div>
        {loading && <LoadingCard />}
        {!loading && error && <div className="lw-error">{error} <button type="button" onClick={reload}>重试</button></div>}
        {!loading && !error && rows.length === 0 && (
          <EmptyState title={emptyCopy[tab].title} hint={emptyCopy[tab].hint} action="创建新事项" />
        )}
        {!loading && !error && rows.length > 0 && (
          <>
            <div className="lw-list">
              {groups.map((group) => (
                <IssueGroup
                  key={group.state}
                  state={group.state}
                  items={group.items}
                  labels={labels}
                  names={names}
                  subscriptions={subscriptions}
                  onToggleSubscription={(issueId, subscribed) => void toggleSubscription(issueId, subscribed)}
                  onSelect={open}
                  onIssueSaved={updateIssue}
                />
              ))}
            </div>
            {visible < rows.length && (
              <div className="lw-more">
                <button type="button" onClick={() => setVisible((value) => value + MY_ISSUES_PAGE_SIZE)}>
                  显示更多（剩余 {rows.length - visible}）
                </button>
              </div>
            )}
          </>
        )}
      </div>
      <IssueLookupNotice notice={notice} status={status} retry={retry} />
      {selected && (
        <IssueDetail
          issue={selected}
          onClose={() => close(selected)}
          onSaved={(next) => updateIssue({ ...selected, ...next })}
        />
      )}
    </div>
  );
}

/* ---------------- 页面 3：团队「主页」（概览） ---------------- */

type HomeTab = 'overview' | 'docs' | 'cycles' | 'members';

const DESC_KEY_PREFIX = 'daex.team.description.';

export function TeamHomePage(): JSX.Element {
  const { issues, teams, members, projects, cycles, loading, error, reload } = useWorkspaceData();
  const [tab, setTab] = useState<HomeTab>('overview');
  const team = scopeTeam(teams);
  const teamId = team?.id;
  const registryRevision = useAgentRegistryRevision(Boolean(teamId && (tab === 'members' || tab === 'overview')));
  const [allAgents, setAllAgents] = useState<AgentRecord[]>([]);
  const [teamAgents, setTeamAgents] = useState<AgentRecord[]>([]);
  const [agentsState, setAgentsState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [agentBusyId, setAgentBusyId] = useState<string | null>(null);
  const [agentError, setAgentError] = useState('');
  useEffect(() => {
    if ((tab !== 'members' && tab !== 'overview') || !teamId) return;
    const controller = new AbortController();
    setAgentsState('loading');
    setAgentError('');
    void createApiClient({ onError: () => {} }).get<{ items: AgentRecord[] }>(
      '/api/agents',
      { signal: controller.signal, headers: agentTeamHeaders(teamId) },
    ).then(({ items }) => {
      if (controller.signal.aborted) return;
      setAllAgents(items);
      setTeamAgents(codexDisplayAgents(items.filter((agent) => agentBelongsToTeam(agent, teamId)), teamId).items);
      setAgentsState('ready');
    }).catch(() => { if (!controller.signal.aborted) setAgentsState('failed'); });
    return () => controller.abort();
  }, [registryRevision, tab, teamId]);
  const availableDeviceAgents = teamId
    ? allAgents.filter((agent) => !agentBelongsToTeam(agent, teamId) && agent.scope === 'local' && agent.adapterType !== 'external')
    : [];
  const toggleTeamAgent = async (agentId: string, attach: boolean): Promise<void> => {
    if (!teamId) return;
    setAgentBusyId(agentId);
    setAgentError('');
    try {
      const client = createApiClient({ onError: () => {} });
      const path = `/api/agents/${encodeURIComponent(agentId)}/teams/${encodeURIComponent(teamId)}`;
      if (attach) await client.put(path, {}, { headers: agentTeamHeaders(teamId) });
      else await client.delete(path, { headers: agentTeamHeaders(teamId) });
    } catch (cause) {
      setAgentError(cause instanceof Error ? cause.message : '操作失败');
    } finally {
      setAgentBusyId(null);
    }
  };
  const attachAllDeviceAgents = async (): Promise<void> => {
    if (!teamId || !availableDeviceAgents.length) return;
    setAgentBusyId('__all__');
    setAgentError('');
    try {
      const client = createApiClient({ onError: () => {} });
      await Promise.all(availableDeviceAgents.map((agent) =>
        client.put(`/api/agents/${encodeURIComponent(agent.id)}/teams/${encodeURIComponent(teamId)}`, {}, { headers: agentTeamHeaders(teamId) })));
    } catch (cause) {
      setAgentError(cause instanceof Error ? cause.message : '批量添加失败');
    } finally {
      setAgentBusyId(null);
    }
  };
  const resources = useTeamResources(team?.id ?? null);
  const storageKey = team ? DESC_KEY_PREFIX + team.id : DESC_KEY_PREFIX + 'default';
  const [description, setDescription] = useState(() => {
    try { return localStorage.getItem(storageKey) ?? ''; } catch { return ''; }
  });

  useEffect(() => {
    try { setDescription(localStorage.getItem(storageKey) ?? ''); } catch { setDescription(''); }
  }, [storageKey]);

  const saveDescription = (value: string): void => {
    setDescription(value);
    try {
      if (value.trim()) localStorage.setItem(storageKey, value);
      else localStorage.removeItem(storageKey);
    } catch { /* 隐私模式忽略 */ }
  };

  // 项目可跨团队共享：团队页只列出当前团队参与的项目，并按项目 ID 去重。
  const teamProjects = team
    ? [...new Map(projects.filter((project) => (
        project.teamIds?.length
          ? project.teamIds.includes(team.id)
          : (project.teamId ?? null) === team.id
      )).map((project) => [project.id, project])).values()]
    : projects;
  const teamProjectIssues = team
    ? issues.filter((issue) => issue.projectId && teamProjects.some((p) => p.id === issue.projectId))
    : issues;
  const memberRows = members.map((member) => ({
    id: member.userId ?? member.id ?? '',
    name: member.name ?? member.email ?? '成员',
    email: member.email ?? '',
  }));

  return (
    <div className="lw-page">
      <PageHeader title={team?.name ?? '团队主页'} crumb={team ? `${team.name} › 概览` : '团队 › 概览'} />
      <GlobalRunOverview teamId={team?.id ?? null} />
      <div className="lw-card lw-home">
        <div className="lw-card__bar">
          <PageTabs<HomeTab>
            active={tab}
            onChange={setTab}
            items={[
              { key: 'overview', label: '概览' },
              { key: 'docs', label: '文档' },
              { key: 'cycles', label: '循环' },
              { key: 'members', label: '成员' },
            ]}
          />
        </div>

        {loading && <LoadingCard />}
        {!loading && error && <div className="lw-error">{error} <button type="button" onClick={reload}>重试</button></div>}
        {!loading && !error && !team && <NoTeamState title="还没有可展示的团队" />}

        {!loading && !error && tab === 'docs' && (
          <TeamResourcesPanel teamId={team?.id ?? null} state={resources} />
        )}
        {!loading && !error && tab === 'cycles' && team && (
          <CycleViewSection teamId={team.id} cycles={cycles} issues={issues} reload={reload} />
        )}
        {!loading && !error && team && tab === 'members' && (
          <div className="lw-member-list">
            {(canManage(team.role, 'member.invite') || canManage(team.role, 'settings.update')) && (
              <div className="lw-member-actions">
                <a className="lw-secondary" href={`#/teams/settings?teamId=${encodeURIComponent(team.id)}&section=invite`}>添加成员</a>
              </div>
            )}
            {memberRows.length === 0 && <p className="lw-muted">暂无人工成员</p>}
            {memberRows.map((member) => (
              <div className="lw-member-row" key={member.id}>
                <Avatar name={member.name} id={member.id} />
                <span className="lw-member-row__name">{member.name}</span>
                <span className="lw-member-row__email">{member.email}</span>
              </div>
            ))}
            <section className="lw-member-agents" aria-label="团队智能体">
              <h3>团队智能体</h3>
              {agentError && <p className="lw-error" role="alert">{agentError}</p>}
              {agentsState === 'loading' && <p className="lw-muted" role="status">正在读取智能体…</p>}
              {agentsState === 'failed' && <p className="lw-error" role="alert">无法读取团队智能体。</p>}
              {agentsState === 'ready' && teamAgents.length === 0 && <p className="lw-muted">暂无团队智能体</p>}
              {agentsState === 'ready' && teamAgents.map((agent) => (
                <div className="lw-member-row" key={agent.id}>
                  <Avatar name={agent.name} id={agent.id} />
                  <span className="lw-member-row__name">{agent.name}</span>
                  {agent.teamId === teamId ? <span className="lw-member-row__email">主团队</span>
                    : <button type="button" className="lw-secondary" disabled={agentBusyId !== null}
                        onClick={() => void toggleTeamAgent(agent.id, false)}>移出</button>}
                </div>
              ))}
              {agentsState === 'ready' && availableDeviceAgents.length > 0 && (
                <div className="lw-member-agents" style={{ marginTop: 12 }}>
                  <div className="lw-member-actions" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                    <h4>本设备可添加的智能体</h4>
                    <button type="button" className="lw-secondary" disabled={agentBusyId !== null}
                      onClick={() => void attachAllDeviceAgents()}>全部添加到团队</button>
                  </div>
                  {availableDeviceAgents.map((agent) => (
                    <div className="lw-member-row" key={agent.id}>
                      <Avatar name={agent.name} id={agent.id} />
                      <span className="lw-member-row__name">{agent.name}</span>
                      <button type="button" className="lw-secondary" disabled={agentBusyId !== null}
                        onClick={() => void toggleTeamAgent(agent.id, true)}>添加到团队</button>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        )}

        {!loading && !error && team && tab === 'overview' && (
          <div className="lw-home__grid">
            <div className="lw-home__main">
              <div className="lw-home__identity">
                <span className="lw-home__avatar">{(team?.key ?? 'DA').slice(0, 2).toUpperCase()}</span>
                <div className="lw-home__identity-text">
                  <h2>{team?.name ?? 'daxe 工作区'}</h2>
                  <input
                    className="lw-home__desc"
                    value={description}
                    placeholder="添加描述…"
                    aria-label="团队描述"
                    onChange={(event) => setDescription(event.target.value)}
                    onBlur={(event) => saveDescription(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') event.currentTarget.blur();
                    }}
                  />
                </div>
              </div>

              <div className="lw-home__stats">
                <div className="lw-stat"><strong>{memberRows.length}</strong><span>成员</span></div>
                <div className="lw-stat"><strong>{teamProjects.length}</strong><span>项目</span></div>
                <div className="lw-stat"><strong>{teamProjectIssues.length}</strong><span>事项</span></div>
                <button className="lw-stat lw-stat--button" type="button" onClick={() => setTab('members')}
                  title={agentsState === 'failed' ? '智能体数量暂不可用，打开成员页重试' : '查看团队智能体'}>
                  <strong>{agentsState === 'ready' ? teamAgents.length : agentsState === 'loading' ? '…' : '—'}</strong>
                  <span>智能体</span>
                </button>
              </div>

              <TeamResourceGrid items={resources.items} onAdd={() => setTab('docs')} />
            </div>

            <aside className="lw-home__side">
              <div className="lw-side-card">
                <div className="lw-side-card__head">
                  <h4>成员</h4>
                  <button type="button" onClick={() => setTab('members')}>查看全部</button>
                </div>
                <div className="lw-side-avatars">
                  {memberRows.length === 0 && <span className="lw-muted">暂无成员</span>}
                  {memberRows.slice(0, 8).map((member) => <Avatar key={member.id} name={member.name} id={member.id} />)}
                </div>
              </div>
              <div className="lw-side-card">
                <h4>前往</h4>
                <nav className="lw-shortcuts">
                  <a href="#/chat"><span>◎</span> 连接频道</a>
                  <a href={`#/teams/settings?teamId=${encodeURIComponent(team.id)}`}><span>⚙</span> 团队设置</a>
                  <a href={teamHref(team?.id ?? null, 'issues')}><span>◉</span> 事项</a>
                  <a href={teamHref(team?.id ?? null, 'projects')}><span>▦</span> 项目</a>
                </nav>
              </div>
            </aside>
          </div>
        )}
      </div>
    </div>
  );
}

/* ---------------- TAN-11022：团队周期视图 ---------------- */

function CycleViewSection({
  teamId,
  cycles,
  issues,
  reload,
}: {
  teamId: string;
  cycles: CycleRecord[];
  issues: IssueRow[];
  reload(): void;
}): JSX.Element {
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [historyItems, setHistoryItems] = useState<Array<{ id: string; kind: string; reason: string | null; createdAt: string }>>([]);
  const groups = groupCycles(cycles);
  const api = useMemo(
    () =>
      createCyclesApi({
        get: (path) =>
          createApiClient({
            onError: () => {},
            bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
          }).get(path),
        post: (path, body) =>
          createApiClient({
            onError: () => {},
            bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
          }).post(path, body),
        patch: (path, body) =>
          createApiClient({
            onError: () => {},
            bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
          }).patch(path, body),
      }),
    [],
  );

  const create = async (): Promise<void> => {
    setBusy(true);
    setMessage(null);
    try {
      await api.create(teamId, {});
      setMessage('已创建周期');
      reload();
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : '创建失败');
    } finally {
      setBusy(false);
    }
  };

  const toggleIssue = async (cycle: CycleRecord, issue: IssueRow): Promise<void> => {
    setMessage(null);
    const adding = issue.cycleId !== cycle.id;
    try {
      await api.setIssue(cycle.id, issue.id, adding ? cycle.id : null);
      reload();
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : '更新事项归属失败');
    }
  };

  const showHistory = async (cycle: CycleRecord): Promise<void> => {
    if (expanded === cycle.id) {
      setExpanded(null);
      return;
    }
    setExpanded(cycle.id);
    try {
      setHistoryItems(await api.history(cycle.id));
    } catch {
      setHistoryItems([]);
    }
  };

  const renderCycle = (cycle: CycleRecord): JSX.Element => (
    <div className="lw-cycle-card" key={cycle.id} data-testid="cycle-card" data-status={cycle.status}>
      <div className="lw-cycle-card__head">
        <strong>{cycle.name}</strong>
        <span className="lw-cycle-card__range">
          {cycle.startsAt.slice(0, 10)} → {cycle.endsAt.slice(0, 10)} · {cycle.timezone}
        </span>
        <span className="lw-cycle-card__status">{cycle.status === 'active' ? '进行中' : cycle.status === 'upcoming' ? '未开始' : '已结束'}</span>
        <span className="lw-cycle-card__progress">进度 {progressPercent(cycle)}%（{cycle.completedCount}/{cycle.issueCount}）</span>
        <button type="button" onClick={() => void showHistory(cycle)}>{expanded === cycle.id ? '收起历史' : '变更历史'}</button>
      </div>
      {cycle.status !== 'completed' && (
        <div className="lw-cycle-card__issues">
          {issues.filter((issue) => issue.teamId === teamId).map((issue) => (
            <label key={issue.id} className="lw-cycle-issue">
              <input
                type="checkbox"
                checked={issue.cycleId === cycle.id}
                onChange={() => void toggleIssue(cycle, issue)}
              />
              <span className="lw-row__id">{issue.identifier}</span>
              <span className="lw-row__title">{issue.title}</span>
            </label>
          ))}
        </div>
      )}
      {expanded === cycle.id && (
        <ul className="lw-cycle-history" data-testid="cycle-history">
          {historyItems.length === 0 && <li className="muted">暂无变更</li>}
          {historyItems.map((item) => (
            <li key={item.id}>
              <span className="mono">{item.createdAt.slice(0, 16).replace('T', ' ')}</span> {item.kind}
              {item.reason ? ` · ${item.reason}` : ''}
            </li>
          ))}
        </ul>
      )}
    </div>
  );

  if (cycles.length === 0) {
    return (
      <div className="lw-cycles">
        <EmptyState title="暂无周期" hint="创建周期后，可以按周期跟踪团队进度。" />
        <button className="lw-primary" type="button" disabled={busy} onClick={() => void create()}>创建周期</button>
        {message && <p className="lw-triage-message" role="status">{message}</p>}
      </div>
    );
  }

  return (
    <div className="lw-cycles" data-testid="cycles-view">
      <div className="lw-cycles__bar">
        <button className="lw-primary" type="button" disabled={busy} onClick={() => void create()}>新建周期</button>
        {message && <span className="lw-triage-message" role="status">{message}</span>}
      </div>
      <section className="lw-cycle-section">
        <h3>当前周期</h3>
        {groups.active.length === 0 ? <p className="muted">无进行中的周期</p> : groups.active.map(renderCycle)}
      </section>
      <section className="lw-cycle-section">
        <h3>未来周期</h3>
        {groups.upcoming.length === 0 ? <p className="muted">无未来周期</p> : groups.upcoming.map(renderCycle)}
      </section>
      <section className="lw-cycle-section">
        <h3>历史周期</h3>
        {groups.history.length === 0 ? <p className="muted">无历史周期</p> : groups.history.map(renderCycle)}
      </section>
    </div>
  );
}

/* ---------------- TAN-11021：团队 Triage 分诊队列 ---------------- */

const TRIAGE_ACTION_LABEL: Record<string, string> = {
  accept: '接受',
  defer: '延后',
  duplicate: '标记重复',
  reject: '拒绝',
};

/**
 * 团队分诊队列：仅展示当前团队处于分诊状态的事项。
 * - 按分诊状态分组（待分诊/已接受/已延后/重复/已拒绝）；
 * - 每个事项可执行接受/延后/拒绝/标记重复，接受时可设状态、负责人、优先级；
 * - 每次操作要求填写原因，写入服务端活动与 issue.triage_reason；
 * - 团队未开启分诊或队列为空时展示空态。
 */
export function TeamTriagePage(): JSX.Element {
  const { issues, teams, loading, error, reload } = useWorkspaceData();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [reason, setReason] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<string | null>(null);
  const [acceptState, setAcceptState] = useState<Record<string, string>>({});
  const [acceptPriority, setAcceptPriority] = useState<Record<string, string>>({});
  const [duplicateOf, setDuplicateOf] = useState<Record<string, string>>({});
  const [detailId, setDetailId] = useState<string | null>(null);

  const team = scopeTeam(teams);
  const triageEnabled = Boolean((team as (TeamRecord & { triageEnabled?: boolean }) | null)?.triageEnabled);

  const triageIssues = issues.filter(
    (issue) => issue.teamId === team?.id && Boolean(issue.triageState),
  );
  const groups = groupByTriageState(triageIssues);

  const api = useMemo(
    () =>
      createTriageApi({
        post: (path, body) =>
          createApiClient({
            onError: () => {},
            bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
          }).post(path, body),
      }),
    [],
  );

  const perform = async (issue: IssueRow, action: TriageRequest['action']): Promise<void> => {
    setBusyId(issue.id);
    setMessage(null);
    const input: TriageRequest = { action, reason: reason[issue.id]?.trim() || undefined };
    if (action === 'accept') {
      if (acceptState[issue.id]) input.state = acceptState[issue.id];
      if (acceptPriority[issue.id]) input.priority = acceptPriority[issue.id] as TriageRequest['priority'];
    }
    if (action === 'duplicate') {
      const original = duplicateOf[issue.id]?.trim();
      if (!original) {
        setMessage('请先选择要跳转的原事项');
        setBusyId(null);
        return;
      }
      input.duplicateOfId = original;
    }
    try {
      await api.act(issue.id, issue.version ?? 1, input);
      setReason((prev) => ({ ...prev, [issue.id]: '' }));
      setMessage(`${issue.identifier} 已${TRIAGE_ACTION_LABEL[action]}`);
      reload();
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : '操作失败');
    } finally {
      setBusyId(null);
    }
  };

  const selectedDetail = triageIssues.find((issue) => issue.id === detailId) ?? null;

  return (
    <div className="lw-page" data-testid="team-triage-page">
      <PageHeader title="分诊队列" crumb={team ? `${team.name} › 分诊` : '团队 › 分诊'} />
      {message && <p className="lw-triage-message" role="status">{message}</p>}

      {loading ? (
        <LoadingCard />
      ) : error ? (
        <p className="lw-error" role="alert">{error}</p>
      ) : !team ? (
        <NoTeamState title="还没有可展示的团队" />
      ) : !triageEnabled ? (
        <EmptyState
          title="团队分诊未启用"
          hint="在团队设置中开启「分诊队列」后即可使用。"
          action={undefined}
        />
      ) : groups.length === 0 ? (
        <EmptyState
          title="分诊队列为空"
          hint="新建事项时选择进入分诊队列，或把事项来源设为 Inbox。"
        />
      ) : (
        <div className="lw-triage-groups" data-testid="triage-groups">
          {groups.map((group) => (
            <section className="lw-group" key={group.state}>
              <div className="lw-group__head">
                <strong>{TRIAGE_STATE_LABEL[group.state] ?? group.state}</strong>
                <span className="lw-group__count">{group.items.length}</span>
              </div>
              {group.items.map((issue) => (
                <div className="lw-triage-row" key={issue.id} data-testid="triage-row" data-state={issue.triageState ?? ''}>
                  <div className="lw-triage-row__main">
                    <span className="lw-row__id">{issue.identifier}</span>
                    <span className="lw-row__title">{issue.title}</span>
                    {issue.triageSource && <span className="lw-triage-source">来源：{issue.triageSource}</span>}
                    {issue.triageReason && <span className="lw-triage-reason">原因：{issue.triageReason}</span>}
                    <button className="lw-link" type="button" onClick={() => setDetailId(issue.id)}>详情</button>
                  </div>
                  <div className="lw-triage-row__actions">
                    <input
                      className="lw-triage-reason-input"
                      aria-label={`${issue.identifier} 操作原因`}
                      placeholder="填写原因（可选）"
                      value={reason[issue.id] ?? ''}
                      onChange={(event) => setReason((prev) => ({ ...prev, [issue.id]: event.target.value }))}
                    />
                    {issue.triageState === 'pending' && (
                      <>
                        <select
                          aria-label={`${issue.identifier} 接受后状态`}
                          value={acceptState[issue.id] ?? ''}
                          onChange={(event) => setAcceptState((prev) => ({ ...prev, [issue.id]: event.target.value }))}
                        >
                          <option value="">保持状态</option>
                          <option value="todo">Todo</option>
                          <option value="in_progress">In Progress</option>
                          <option value="in_review">In Review</option>
                        </select>
                        <select
                          aria-label={`${issue.identifier} 接受后优先级`}
                          value={acceptPriority[issue.id] ?? ''}
                          onChange={(event) => setAcceptPriority((prev) => ({ ...prev, [issue.id]: event.target.value }))}
                        >
                          <option value="">保持优先级</option>
                          <option value="low">Low</option>
                          <option value="medium">Medium</option>
                          <option value="high">High</option>
                          <option value="urgent">Urgent</option>
                        </select>
                        <button type="button" disabled={busyId === issue.id} onClick={() => void perform(issue, 'accept')}>接受</button>
                      </>
                    )}
                    {issue.triageState !== 'rejected' && (
                      <button type="button" disabled={busyId === issue.id} onClick={() => void perform(issue, 'defer')}>延后</button>
                    )}
                    <button
                      type="button"
                      disabled={busyId === issue.id}
                      onClick={() => {
                        window.location.hash = `#/issue/${encodeURIComponent(issue.identifier)}`;
                      }}
                      title="打开事项详情以指派负责人"
                    >
                      指派
                    </button>
                    <button type="button" disabled={busyId === issue.id} onClick={() => void perform(issue, 'reject')}>拒绝</button>
                    <div className="lw-triage-duplicate">
                      <input
                        aria-label={`${issue.identifier} 重复原事项`}
                        placeholder="原事项 ID"
                        value={duplicateOf[issue.id] ?? ''}
                        onChange={(event) => setDuplicateOf((prev) => ({ ...prev, [issue.id]: event.target.value }))}
                      />
                      <button type="button" disabled={busyId === issue.id} onClick={() => void perform(issue, 'duplicate')}>标记重复</button>
                    </div>
                  </div>
                </div>
              ))}
            </section>
          ))}
        </div>
      )}

      {selectedDetail && (
          <IssueDetail
            issue={selectedDetail}
            onClose={() => setDetailId(null)}
            onSaved={() => reload()}
            api={createApiClient({
              onError: () => {},
              bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
            })}
          />
      )}
    </div>
  );
}
