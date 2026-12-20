import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
} from 'react';
import { LiveElapsed } from '../../components/LiveElapsed.tsx';
import { defaultToken, normalizeResponseError } from '../../lib/api.ts';
import { fetchWithSession } from '../../lib/session-fetch.ts';
import { agentTeamHeaders } from '../agents/team-auth.ts';
import { createSessionApiClient } from '../auth/session.ts';
import {
  patrolPath,
  type PatrolBlockerAction,
  type PatrolCapacityRow,
  type PatrolSnapshot,
} from '../automation/patrol-api.ts';
import type { ChatMessage } from '../chat/chatStore.ts';
import { renderMarkdown } from '../chat/markdown.ts';
import { visibleUserText } from '../chat/native-state.ts';
import { ApiIssueSource } from '../issues/data.ts';
import { createIssueRelationsApi, type AttachmentMeta } from '../issues/relations/api.ts';
import type { IssueRow } from '../issues/types.ts';
import { parseRoute, withQueryParam } from '../navigation/routes.ts';
import type { RunEvent, RunView } from '../runs/api.ts';
import { readCurrentTeam } from '../teams/team-context.ts';
import { DeliverablesPanel } from './DeliverablesPanel.tsx';
import { DiffInspector } from './DiffInspector.tsx';
import { TerminalLogsPanel } from './TerminalLogsPanel.tsx';
import { RelayTrajectory } from '../accounts/RelayTrajectory.tsx';
import { extractRelayEvents, isAccountRelayLogAction } from '../accounts/relay-events.ts';
import {
  adjacentQueueIssue,
  buildTerminalLines,
  buildWorkbenchQueue,
  clampRightPaneWidth,
  extractDeliverables,
  readLeftCollapsed,
  readRightPaneWidth,
  shortModelLabel,
  WORKBENCH_GROUP_ORDER,
  writeLeftCollapsed,
  writeRightPaneWidth,
  type CodeReviewComment,
  type IssueDeliveryResponse,
  type OverviewPatrolItem,
  type ScopedPatrolIssue,
  type WorkbenchQueueItem,
  type WorkbenchRightTab,
  type WorkbenchUrgencyGroup,
} from './workbench-model.ts';

export interface UnifiedWorkbenchProps {
  teams?: readonly { id: string; name: string; key?: string }[];
  currentTeamId?: string | null;
}

type TimelineEvent = { id: number; action: string; detail: string; createdAt: string };

type NativeSessionPayload = {
  session?: { id: string; title: string; cwd: string; updatedAt: string; busy?: boolean };
  messages?: ChatMessage[];
  busy?: boolean;
};

function safeStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function worktreeShortName(path: string | null | undefined): string {
  if (!path) return '';
  const clean = path.replace(/[\\/]+$/, '');
  const parts = clean.split(/[\\/]/);
  return parts.slice(-2).join('/') || clean;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function toneForGroup(group: WorkbenchUrgencyGroup): string {
  if (group === 'blocked') return 'blocked';
  if (group === 'active') return 'active';
  if (group === 'merge') return 'merge';
  if (group === 'done') return 'done';
  return 'wait';
}

export function UnifiedWorkbench({ currentTeamId }: UnifiedWorkbenchProps): ReactElement {
  const initialRoute = useMemo(() => parseRoute(typeof location === 'undefined' ? '' : location.hash), []);
  const initialTabParam = initialRoute.query.get('tab');
  const initialRightTab: WorkbenchRightTab =
    initialTabParam === 'terminal' || initialTabParam === 'deliverables' ? initialTabParam : 'diff';

  const [patrols, setPatrols] = useState<OverviewPatrolItem[]>([]);
  const [snapshots, setSnapshots] = useState<Record<string, PatrolSnapshot>>({});
  const [scopedIssues, setScopedIssues] = useState<Record<string, ScopedPatrolIssue[]>>({});
  const [issues, setIssues] = useState<IssueRow[]>([]);
  const [projectNames, setProjectNames] = useState<Record<string, string>>({});
  const [agentNames, setAgentNames] = useState<Record<string, string>>({});
  const [queueLoading, setQueueLoading] = useState(true);
  const [queueError, setQueueError] = useState('');
  const [reloadTick, setReloadTick] = useState(0);

  const [projectFilter, setProjectFilter] = useState<string>(() => initialRoute.query.get('projectId') ?? '');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedRef, setSelectedRef] = useState<string | null>(() => initialRoute.query.get('issue'));
  const [collapsedGroups, setCollapsedGroups] = useState<Record<WorkbenchUrgencyGroup, boolean>>({
    blocked: false,
    active: false,
    merge: false,
    wait: false,
    done: true,
  });

  const [leftCollapsed, setLeftCollapsed] = useState<boolean>(() => {
    return Boolean(initialRoute.query.get('issue')) && readLeftCollapsed(safeStorage());
  });
  const [rightWidth, setRightWidth] = useState<number>(() => readRightPaneWidth(safeStorage()));
  const [draggingResizer, setDraggingResizer] = useState(false);
  const [rightTab, setRightTab] = useState<WorkbenchRightTab>(initialRightTab);
  const [mobilePane, setMobilePane] = useState<'left' | 'middle' | 'right'>(() =>
    initialRoute.query.get('issue') ? (initialRoute.query.get('tab') ? 'right' : 'middle') : 'left');

  // 选中事项实时详情数据（会话流 / 交付 / Diff / 评论 / 附件 / 运行日志）
  const [sessionMessages, setSessionMessages] = useState<ChatMessage[]>([]);
  const [sessionCwd, setSessionCwd] = useState<string>('');
  const [sessionBusy, setSessionBusy] = useState(false);
  const [sessionLoading, setSessionLoading] = useState(false);
  const sessionScrollRef = useRef<HTMLDivElement | null>(null);
  const sessionFollowRef = useRef(true);
  const [timeline, setTimeline] = useState<TimelineEvent[]>([]);
  const [delivery, setDelivery] = useState<IssueDeliveryResponse | null>(null);
  const [rawDiff, setRawDiff] = useState('');
  const [diffTruncated, setDiffTruncated] = useState(false);
  const [comments, setComments] = useState<CodeReviewComment[]>([]);
  const [attachments, setAttachments] = useState<AttachmentMeta[]>([]);
  const [runDetail, setRunDetail] = useState<RunView | null>(null);
  const [runEvents, setRunEvents] = useState<RunEvent[]>([]);
  const [inspectorLoading, setInspectorLoading] = useState(false);
  const [inspectorError, setInspectorError] = useState('');
  const [detailTick, setDetailTick] = useState(0);

  // 快捷插话与阻塞恢复动作
  const [composerText, setComposerText] = useState('');
  const [sending, setSending] = useState(false);
  const [composerNotice, setComposerNotice] = useState('');
  const [composerError, setComposerError] = useState('');
  const [blockerActionBusy, setBlockerActionBusy] = useState('');
  const [blockerActionError, setBlockerActionError] = useState('');

  const streamAbortRef = useRef<AbortController | null>(null);
  const detailEpochRef = useRef(0);

  const toggleLeftCollapsed = useCallback(() => {
    setLeftCollapsed((prev) => {
      const next = !prev;
      writeLeftCollapsed(safeStorage(), next);
      return next;
    });
  }, []);

  // 轮巡快照优先呈现，团队事项分页和名称补全独立更新。
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const client = createSessionApiClient(currentTeamId ?? readCurrentTeam(safeStorage()), { onError: () => {} });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const metadata = async () => {
      if (!document.hidden) {
        type Names = Array<{ id: string; name: string }>;
        const names = (rows: Names) => Object.fromEntries(rows.map(row => [row.id, row.name]));
        await Promise.allSettled([
          client.get<{ items?: Names }>('/api/agents', { signal }).then(body => {
            if (!signal.aborted) setAgentNames(names(body.items ?? []));
          }),
          client.get<Names | { items?: Names }>('/api/projects', { signal }).then(body => {
            if (!signal.aborted) setProjectNames(names(Array.isArray(body) ? body : body.items ?? []));
          }),
          new ApiIssueSource(client).load(signal).then(rows => {
            if (!signal.aborted) setIssues(rows);
          }),
        ]);
      }
      if (!signal.aborted) timer = setTimeout(() => void metadata(), 30_000);
    };
    void metadata();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [currentTeamId, reloadTick]);

  useEffect(() => {
    setSnapshots({});
    setScopedIssues({});
    setPatrols([]);
    setIssues([]);
    setAgentNames({});
    setProjectNames({});
    setQueueLoading(true);
    setQueueError('');
  }, [currentTeamId]);

  const loadWorkspace = useCallback(async (signal: AbortSignal) => {
    const client = createSessionApiClient(currentTeamId ?? readCurrentTeam(safeStorage()), { onError: () => {} });
    try {
      const body = await client.get<{ items?: OverviewPatrolItem[] }>('/api/automation/patrol', { signal, timeoutMs: 30_000 });
      if (signal.aborted) return;
      const items = body.items ?? [];
      setPatrols(items);
      const targets = items.slice().sort((a, b) => Number(b.enabled) - Number(a.enabled)).slice(0, 8);
      const keep = new Set(targets.map(item => item.id));
      setSnapshots(prev => Object.fromEntries(Object.entries(prev).filter(([id]) => keep.has(id))));
      setScopedIssues(prev => Object.fromEntries(Object.entries(prev).filter(([id]) => keep.has(id))));
      let loaded = 0;
      // 最多两条轮巡并行，避免 16 个详情请求同时抢占连接。
      const worker = async () => {
        while (!signal.aborted) {
          const patrol = targets.shift();
          if (!patrol) return;
          const teamClient = createSessionApiClient(patrol.teamId, { onError: () => {} });
          const path = patrolPath(patrol.id);
          await Promise.allSettled([
            teamClient.get<PatrolSnapshot>(path, { signal, timeoutMs: 30_000 }).then(snap => {
              if (signal.aborted) return;
              loaded++;
              setSnapshots(prev => ({ ...prev, [patrol.id]: snap }));
              if (snap.tasks.length) setQueueLoading(false);
            }),
            teamClient.get<{ items?: ScopedPatrolIssue[] }>(path + '/scope', { signal }).then(scope => {
              if (!signal.aborted) setScopedIssues(prev => ({ ...prev, [patrol.id]: scope.items ?? [] }));
            }),
          ]);
        }
      };
      await Promise.all([worker(), worker()]);
      if (!signal.aborted) setQueueError(items.length && !loaded ? '暂时无法读取轮巡详情，请重试。' : '');
    } catch (cause) {
      if (!signal.aborted) setQueueError(cause instanceof Error ? cause.message : '无法加载工作台队列');
    } finally {
      if (!signal.aborted) setQueueLoading(false);
    }
  }, [currentTeamId]);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      if (!document.hidden) await loadWorkspace(controller.signal);
      if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 4500);
    };
    void poll();
    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [loadWorkspace, reloadTick]);

  // 合并项目筛选选项与代理负载
  const projectOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const [id, name] of Object.entries(projectNames)) map.set(id, name);
    for (const snap of Object.values(snapshots)) {
      for (const proj of snap.projects) map.set(proj.id, proj.name);
    }
    return [...map.entries()].map(([id, name]) => ({ id, name }));
  }, [projectNames, snapshots]);

  const capacityRows = useMemo(() => {
    const seen = new Map<string, PatrolCapacityRow>();
    for (const snap of Object.values(snapshots)) {
      for (const row of snap.capacity ?? []) {
        if (!seen.has(row.agentId)) seen.set(row.agentId, row);
      }
    }
    return [...seen.values()];
  }, [snapshots]);

  const { groups: queueGroups, flat: flatQueue } = useMemo(
    () =>
      buildWorkbenchQueue({
        patrols,
        snapshots,
        scopedIssuesByPatrol: scopedIssues,
        issues,
        projects: projectNames,
        agents: agentNames,
        filterProjectId: projectFilter,
        search: searchQuery,
      }),
    [patrols, snapshots, scopedIssues, issues, projectNames, agentNames, projectFilter, searchQuery],
  );

  // 当前选中事项（支持通过 issueId 或 identifier 匹配）
  const selectedItem: WorkbenchQueueItem | null = useMemo(() => {
    if (!flatQueue.length) return null;
    if (selectedRef) {
      const hit = flatQueue.find(
        (item) =>
          item.issueId === selectedRef ||
          item.identifier === selectedRef ||
          item.identifier.toLowerCase() === selectedRef.toLowerCase(),
      );
      if (hit) return hit;
    }
    return null;
  }, [flatQueue, selectedRef]);

  const selectedIssueId = selectedItem?.issueId;
  const selectedIdentifier = selectedItem?.identifier;
  const selectedTeamId = selectedItem?.teamId;

  const selectIssue = useCallback((item: WorkbenchQueueItem) => {
    setSelectedRef(item.identifier);
    setComposerNotice('');
    setComposerError('');
    setBlockerActionError('');
    if (typeof history !== 'undefined' && typeof location !== 'undefined') {
      const nextHash = withQueryParam(location.hash || '#/workbench', 'issue', item.identifier);
      if (nextHash !== location.hash) history.replaceState(null, '', nextHash);
    }
    if (typeof window !== 'undefined' && window.innerWidth <= 1023) {
      setMobilePane('middle');
    }
  }, []);

  const switchRightTab = useCallback((tab: WorkbenchRightTab) => {
    setRightTab(tab);
    if (typeof history !== 'undefined' && typeof location !== 'undefined') {
      const nextHash = withQueryParam(location.hash || '#/workbench', 'tab', tab);
      if (nextHash !== location.hash) history.replaceState(null, '', nextHash);
    }
  }, []);

  const handleRetryInspector = useCallback(() => {
    setDetailTick((t) => t + 1);
  }, []);

  const handleOpenFullReview = useCallback(() => {
    if (!selectedIdentifier) return;
    window.location.hash = `#/issues?issue=${encodeURIComponent(selectedIdentifier)}`;
  }, [selectedIdentifier]);

  // 键盘快捷键：[ / ] 切事项，1/2/3 切右栏，⌘/Ctrl+B 折叠左栏
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'b') {
        event.preventDefault();
        toggleLeftCollapsed();
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey || isEditableElement(event.target)) return;
      if (event.key === '[') {
        const prev = adjacentQueueIssue(flatQueue, selectedItem?.issueId ?? null, -1);
        if (prev) {
          event.preventDefault();
          selectIssue(prev);
        }
      } else if (event.key === ']') {
        const next = adjacentQueueIssue(flatQueue, selectedItem?.issueId ?? null, 1);
        if (next) {
          event.preventDefault();
          selectIssue(next);
        }
      } else if (event.key === '1') {
        event.preventDefault();
        switchRightTab('diff');
      } else if (event.key === '2') {
        event.preventDefault();
        switchRightTab('terminal');
      } else if (event.key === '3') {
        event.preventDefault();
        switchRightTab('deliverables');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [flatQueue, selectedItem?.issueId, selectIssue, switchRightTab, toggleLeftCollapsed]);

  // 拖拽调整右栏宽度（360-720px）
  const startResize = (event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDraggingResizer(true);
    const startX = event.clientX;
    const startWidth = rightWidth;

    const onMove = (moveEvent: MouseEvent) => {
      const delta = startX - moveEvent.clientX;
      setRightWidth(clampRightPaneWidth(startWidth + delta));
    };
    const onUp = (upEvent: MouseEvent) => {
      const finalWidth = clampRightPaneWidth(startWidth + (startX - upEvent.clientX));
      setRightWidth(finalWidth);
      writeRightPaneWidth(safeStorage(), finalWidth);
      setDraggingResizer(false);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  // 拉取选中事项的会话流、时间轴、交付 Diff、评论、附件与运行事件
  useEffect(() => {
    if (!selectedItem) {
      setSessionMessages([]);
      setSessionCwd('');
      setSessionBusy(false);
      setTimeline([]);
      setDelivery(null);
      setRawDiff('');
      setComments([]);
      setAttachments([]);
      setRunDetail(null);
      setRunEvents([]);
      return;
    }

    const epoch = ++detailEpochRef.current;
    const controller = new AbortController();
    const issueClient = createSessionApiClient(selectedItem.teamId || currentTeamId || null, { onError: () => {} });
    const relationsApi = createIssueRelationsApi(issueClient);
    const isFresh = () => !controller.signal.aborted && detailEpochRef.current === epoch;

    setInspectorLoading(true);
    setInspectorError('');
    setSessionLoading(Boolean(selectedItem.sessionId && selectedItem.agentId));

    const fetchSession = async () => {
      if (!selectedItem.sessionId || !selectedItem.agentId) {
        if (isFresh()) {
          setSessionMessages([]);
          setSessionCwd('');
          setSessionBusy(false);
          setSessionLoading(false);
        }
        return;
      }
      try {
        const res = await issueClient.get<NativeSessionPayload>(
          `/api/chat/native/${encodeURIComponent(selectedItem.agentId)}/sessions/${encodeURIComponent(selectedItem.sessionId)}`,
          { signal: controller.signal, headers: agentTeamHeaders(selectedItem.teamId), timeoutMs: 45_000 },
        );
        if (!isFresh()) return;
        const msgs = (res.messages ?? []).map((m) =>
          m.role === 'user' ? { ...m, content: visibleUserText(m.content) } : m,
        );
        setSessionMessages(msgs);
        setSessionCwd(res.session?.cwd ?? '');
        setSessionBusy(Boolean(res.busy ?? res.session?.busy));
      } catch {
        if (isFresh()) {
          setSessionMessages([]);
          setSessionBusy(false);
        }
      } finally {
        if (isFresh()) setSessionLoading(false);
      }
    };

    const fetchInspector = async () => {
      const idEnc = encodeURIComponent(selectedItem.issueId);
      const [delivRes, diffRes, commentsRes, attRes, timelineRes, runRes, runEvtsRes] = await Promise.all([
        issueClient.get<IssueDeliveryResponse>(`/api/issues/${idEnc}/delivery`, { signal: controller.signal }).catch(() => null),
        issueClient.get<{ diff?: string; truncated?: boolean }>(`/api/issues/${idEnc}/diff`, { signal: controller.signal }).catch(() => null),
        issueClient.get<{ items?: CodeReviewComment[] }>(`/api/issues/${idEnc}/code-review-comments`, { signal: controller.signal }).catch(() => ({ items: [] })),
        relationsApi.listAttachments(selectedItem.issueId).catch(() => []),
        selectedItem.patrolId
          ? issueClient
              .get<{ events?: TimelineEvent[] }>(
                `${patrolPath(selectedItem.patrolId)}/issues/${idEnc}/timeline`,
                { signal: controller.signal },
              )
              .catch(() => ({ events: [] }))
          : Promise.resolve({ events: [] as TimelineEvent[] }),
        selectedItem.runId
          ? issueClient.get<RunView>(`/api/runs/${encodeURIComponent(selectedItem.runId)}`, { signal: controller.signal }).catch(() => null)
          : Promise.resolve(null),
        selectedItem.runId
          ? issueClient
              .get<{ events?: RunEvent[] }>(`/api/runs/${encodeURIComponent(selectedItem.runId)}/events?after=0`, { signal: controller.signal })
              .catch(() => ({ events: [] }))
          : Promise.resolve({ events: [] as RunEvent[] }),
      ]);

      if (!isFresh()) return;
      setDelivery(delivRes);
      setRawDiff(diffRes?.diff ?? runRes?.diff ?? '');
      setDiffTruncated(Boolean(diffRes?.truncated));
      setComments(commentsRes.items ?? []);
      setAttachments(attRes);
      setTimeline(timelineRes.events ?? []);
      setRunDetail(runRes);
      setRunEvents(runEvtsRes.events ?? []);
      setInspectorLoading(false);
    };

    void fetchInspector();

    // 当事项处于活跃执行中时定期同步会话与时间轴
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    const tick = async (initial = false) => {
      if (!isFresh()) return;
      if (initial || !document.hidden) await fetchSession();
      if (isFresh() && (selectedItem.group === 'active' || selectedItem.queued)) {
        pollTimer = setTimeout(() => void tick(), 3500);
      }
    };
    void tick(true);

    return () => {
      controller.abort();
      if (pollTimer) clearTimeout(pollTimer);
    };
  }, [selectedItem?.issueId, selectedItem?.sessionId, selectedItem?.agentId, selectedItem?.patrolId, selectedItem?.runId, selectedItem?.group, selectedItem?.queued, currentTeamId, detailTick]);

  // 行级评论提交
  const handleSubmitDiffComment = useCallback(async (input: {
    filePath: string;
    lineNumber: number;
    side: 'new' | 'old';
    body: string;
    dispatchToAgent: boolean;
  }) => {
    if (!selectedIssueId) return;
    const client = createSessionApiClient(selectedTeamId || currentTeamId || null, { onError: () => {} });
    await client.post(`/api/issues/${encodeURIComponent(selectedIssueId)}/code-review-comments`, input);
    setDetailTick((t) => t + 1);
  }, [selectedIssueId, selectedTeamId, currentTeamId]);

  // 阻塞推荐动作一键执行
  const handleBlockerAction = async (action: PatrolBlockerAction) => {
    if (!selectedItem || !selectedItem.patrolId) return;
    if (action.kind === 'navigate') {
      if (action.id === 'open-agent-settings') {
        window.location.hash = `#/agents?agent=${encodeURIComponent(selectedItem.agentId ?? '')}`;
      } else if (selectedItem.agentId && selectedItem.sessionId) {
        window.location.hash = `#/chat?agent=${encodeURIComponent(selectedItem.agentId)}&session=${encodeURIComponent(selectedItem.sessionId)}`;
      }
      return;
    }
    setBlockerActionBusy(action.id);
    setBlockerActionError('');
    try {
      const client = createSessionApiClient(selectedItem.teamId, { onError: () => {} });
      await client.post(
        `${patrolPath(selectedItem.patrolId)}/blockers/${encodeURIComponent(selectedItem.issueId)}/actions`,
        { action: action.id },
      );
      setReloadTick((t) => t + 1);
      setDetailTick((t) => t + 1);
    } catch (cause) {
      setBlockerActionError(cause instanceof Error ? cause.message : '操作执行失败');
    } finally {
      setBlockerActionBusy('');
    }
  };

  // 安全暂停 / 中断
  const handlePauseTask = async () => {
    if (!selectedItem) return;
    streamAbortRef.current?.abort();
    if (!selectedItem.patrolId) return;
    try {
      const client = createSessionApiClient(selectedItem.teamId, { onError: () => {} });
      await client.post(`${patrolPath(selectedItem.patrolId)}/tasks/${encodeURIComponent(selectedItem.issueId)}/cancel`, {});
      setComposerNotice('已请求安全暂停当前任务');
      setReloadTick((t) => t + 1);
    } catch (cause) {
      setComposerError(cause instanceof Error ? cause.message : '暂停请求失败');
    }
  };

  // 快捷插话发送指令
  const handleSendComposer = async () => {
    const text = composerText.trim();
    if (!selectedItem || !text || sending) return;
    setSending(true);
    setComposerError('');
    setComposerNotice('');

    try {
      if (selectedItem.group === 'blocked' && selectedItem.patrolId && !selectedItem.sessionId) {
        const client = createSessionApiClient(selectedItem.teamId, { onError: () => {} });
        await client.post(`${patrolPath(selectedItem.patrolId)}/blockers/${encodeURIComponent(selectedItem.issueId)}`, {
          text,
          attachments: [],
          archiveConfirmed: false,
        });
        setComposerText('');
        setComposerNotice('阻塞处理说明已入队，等待调度复核');
        setReloadTick((t) => t + 1);
        return;
      }

      if (selectedItem.agentId && selectedItem.sessionId) {
        streamAbortRef.current?.abort();
        const controller = new AbortController();
        streamAbortRef.current = controller;
        const createdAt = new Date().toISOString();
        const answerId = `wb-ans-${Date.now()}`;
        const userMsg: ChatMessage = {
          id: `wb-usr-${Date.now()}`,
          role: 'user',
          content: text,
          status: 'done',
          createdAt,
        };
        const answerMsg: ChatMessage = {
          id: answerId,
          role: 'assistant',
          content: '',
          status: 'streaming',
          createdAt,
        };
        setSessionMessages((prev) => [...prev, userMsg, answerMsg]);
        setComposerText('');
        setSessionBusy(true);

        const token = defaultToken();
        const teamId = selectedItem.teamId || readCurrentTeam(safeStorage());
        const response = await fetchWithSession(
          `/api/chat/native/${encodeURIComponent(selectedItem.agentId)}/turns`,
          {
            method: 'POST',
            signal: controller.signal,
            headers: {
              'content-type': 'application/json',
              ...(token ? { 'x-daex-token': token } : {}),
              ...agentTeamHeaders(teamId),
            },
            body: JSON.stringify({
              prompt: text,
              attachments: [],
              sessionId: selectedItem.sessionId,
              ...(teamId ? { teamId } : {}),
            }),
          },
        );
        if (!response.ok) throw await normalizeResponseError(response);
        if (response.body) {
          const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
          let buffer = '';
          let queued = false;
          try {
            while (true) {
              const chunk = await reader.read();
              if (chunk.done) break;
              buffer += chunk.value;
              const frames = buffer.split('\n\n');
              buffer = frames.pop() ?? '';
              for (const frame of frames) {
                if (!frame.startsWith('data: ')) continue;
                const evt = JSON.parse(frame.slice(6)) as { type: string; text?: string; message?: string };
                if (evt.type === 'error') throw new Error(evt.message || '发送失败');
                if (evt.type === 'queued') {
                  queued = true;
                  setComposerNotice('智能体正忙，补充指令已排队');
                }
                if (evt.type === 'delta' && evt.text) {
                  setSessionMessages((prev) =>
                    prev.map((m) => (m.id === answerId ? { ...m, content: m.content + evt.text } : m)),
                  );
                }
                if (evt.type === 'done') break;
              }
            }
          } finally {
            reader.releaseLock();
          }
          setSessionMessages((prev) =>
            prev.map((m) =>
              m.id === answerId
                ? {
                    ...m,
                    status: 'done',
                    content: m.content || (queued ? '（已加入执行队列）' : m.content),
                  }
                : m,
            ),
          );
          if (!queued) setComposerNotice('补充指令已送达当前会话');
        }
        return;
      }

      // 兜底：写入事项评论
      const client = createSessionApiClient(selectedItem.teamId || currentTeamId || null, { onError: () => {} });
      await client.post(`/api/issues/${encodeURIComponent(selectedItem.issueId)}/comments`, { body: text });
      setComposerText('');
      setComposerNotice('已保存为事项评论（当前事项尚未绑定实时会话）');
      setDetailTick((t) => t + 1);
    } catch (cause) {
      setComposerError(cause instanceof Error ? cause.message : '指令投递失败');
    } finally {
      setSending(false);
      setSessionBusy(false);
    }
  };

  const terminalLines = useMemo(
    () =>
      buildTerminalLines({
        testReport: delivery?.testReport,
        runEvents,
        runLog: runDetail?.log,
        timeline,
      }),
    [delivery?.testReport, runEvents, runDetail?.log, timeline],
  );

  const relayEvents = useMemo(() => extractRelayEvents(timeline), [timeline]);

  const deliverables = useMemo(
    () =>
      extractDeliverables({
        delivery,
        messages: sessionMessages,
        attachments,
        run: runDetail,
      }),
    [delivery, sessionMessages, attachments, runDetail],
  );

  const diffCount = delivery?.files.total ?? 0;
  const worktreePath = delivery?.worktree || delivery?.repository || sessionCwd || '';
  const totalLoadUsed = capacityRows.reduce((s, r) => s + r.used, 0);
  const totalLoadLimit = capacityRows.some((r) => r.effectiveLimit != null)
    ? capacityRows.reduce((s, r) => s + (r.effectiveLimit ?? 0), 0)
    : null;

  const gridStyle = {
    '--wb-right-w': `${rightWidth}px`,
  } as CSSProperties;

  useEffect(() => {
    sessionFollowRef.current = true;
  }, [selectedIssueId, selectedItem?.sessionId]);

  useEffect(() => {
    if (!sessionFollowRef.current) return;
    const el = sessionScrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    const raf = requestAnimationFrame(() => {
      if (sessionFollowRef.current && sessionScrollRef.current) {
        sessionScrollRef.current.scrollTop = sessionScrollRef.current.scrollHeight;
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [selectedIssueId, selectedItem?.sessionId, sessionMessages]);

  return (
    <div className="wb-root" data-testid="unified-workbench">
      <div className="wb-mobile-tabs" role="tablist" aria-label="工作台视图切换">
        <button
          type="button"
          role="tab"
          aria-selected={mobilePane === 'left'}
          className={`wb-btn wb-btn-sm ${mobilePane === 'left' ? 'wb-btn-primary' : ''}`}
          onClick={() => setMobilePane('left')}
        >
          执行队列 ({flatQueue.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mobilePane === 'middle'}
          className={`wb-btn wb-btn-sm ${mobilePane === 'middle' ? 'wb-btn-primary' : ''}`}
          onClick={() => setMobilePane('middle')}
        >
          实时会话流
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mobilePane === 'right'}
          className={`wb-btn wb-btn-sm ${mobilePane === 'right' ? 'wb-btn-primary' : ''}`}
          onClick={() => setMobilePane('right')}
        >
          检视抽屉
        </button>
      </div>

      <div
        className={`wb-grid${!selectedItem ? ' is-queue' : leftCollapsed ? ' is-left-collapsed' : ''}`}
        style={gridStyle}
      >
        {/* ============ 左栏：任务队列 + 并发负载 ============ */}
        <aside
          className={`wb-pane wb-pane-left${selectedItem && leftCollapsed ? ' is-collapsed' : ''}${mobilePane !== 'left' && selectedItem ? ' is-mobile-hidden' : ''}`}
          aria-label="执行队列"
          data-testid="wb-left-pane"
        >
          <div className="wb-pane-head">
            <strong style={{ fontSize: 13 }}>执行队列</strong>
            <div className="wb-row" style={{ gap: 6 }}>
              <select
                className="wb-select"
                aria-label="按项目筛选队列"
                style={{ maxWidth: 126, height: 26 }}
                value={projectFilter}
                onChange={(event) => setProjectFilter(event.target.value)}
              >
                <option value="">全部项目</option>
                {projectOptions.map((proj) => (
                  <option key={proj.id} value={proj.id}>
                    {proj.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="wb-btn wb-btn-sm wb-btn-ghost"
                hidden={!selectedItem}
                title="折叠左栏 (⌘/Ctrl+B)"
                aria-label="折叠左栏"
                onClick={toggleLeftCollapsed}
              >
                «
              </button>
            </div>
          </div>

          <div className="wb-queue-controls">
            <input
              type="search"
              className="wb-input"
              aria-label="搜索队列事项"
              placeholder="搜索编号 / 标题 / 智能体…"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
            />
          </div>

          <div className="wb-scroll">
            {queueLoading && flatQueue.length === 0 ? (
              <div className="wb-empty" role="status">
                <span>正在加载执行队列…</span>
              </div>
            ) : queueError && flatQueue.length === 0 ? (
              <div className="wb-error-box" role="alert">
                <span>{queueError}</span>
                <button type="button" className="wb-btn wb-btn-sm" onClick={() => setReloadTick((t) => t + 1)}>
                  重试
                </button>
              </div>
            ) : flatQueue.length === 0 ? (
              <div className="wb-empty" data-testid="wb-queue-empty">
                <strong>队列暂无匹配事项</strong>
                <span style={{ fontSize: 12 }}>可清空搜索词或在「自动化」发起轮巡。</span>
                <a className="wb-btn wb-btn-sm" href="#/automation">
                  前往自动化
                </a>
              </div>
            ) : (
              WORKBENCH_GROUP_ORDER.map((groupKey) => {
                const group = queueGroups.find((g) => g.group === groupKey);
                if (!group || group.items.length === 0) return null;
                const isGroupCollapsed = collapsedGroups[groupKey];
                return (
                  <div key={groupKey} data-testid={`wb-group-${groupKey}`}>
                    <button
                      type="button"
                      className="wb-group-toggle"
                      aria-expanded={!isGroupCollapsed}
                      onClick={() =>
                        setCollapsedGroups((prev) => ({ ...prev, [groupKey]: !isGroupCollapsed }))
                      }
                    >
                      <span>
                        {isGroupCollapsed ? '▸' : '▾'} {group.label}
                      </span>
                      <span className="mono">{group.items.length}</span>
                    </button>
                    {!isGroupCollapsed &&
                      group.items.map((item) => {
                        const selected = selectedItem?.issueId === item.issueId;
                        return (
                          <button
                            key={item.issueId}
                            type="button"
                            className={`wb-qitem${selected ? ' is-selected' : ''}`}
                            data-testid={`wb-queue-item-${item.identifier}`}
                            onClick={() => selectIssue(item)}
                          >
                            <div className="wb-row" style={{ justifyContent: 'space-between', flexWrap: 'nowrap' }}>
                              <span className="mono" style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                                {item.identifier}
                              </span>
                              <span
                                className={`wb-pill${item.group === 'active' ? ' is-pulse' : ''}`}
                                data-tone={toneForGroup(item.group)}
                                style={{ padding: '1px 6px', fontSize: 11 }}
                              >
                                {item.statusLabel}
                                {item.group === 'active' && item.startedAt ? (
                                  <>
                                    {' '}
                                    <LiveElapsed startedAt={item.startedAt} />
                                  </>
                                ) : null}
                              </span>
                            </div>
                            <span className="wb-qitem-title">{item.title}</span>
                            <span style={{ fontSize: 11, color: 'var(--subtle)' }}>
                              {item.agentName}
                              {item.model ? ` · ${shortModelLabel(item.model)}` : ''}
                            </span>
                          </button>
                        );
                      })}
                  </div>
                );
              })
            )}
          </div>

          <div className="wb-load-foot" data-testid="wb-agent-load">
            <div style={{ fontSize: 11.5, fontWeight: 650 }}>
              智能体并发负载（{totalLoadLimit != null ? `${totalLoadUsed} / ${totalLoadLimit}` : totalLoadUsed} 路）
            </div>
            {capacityRows.length === 0 ? (
              <div style={{ fontSize: 11.5, color: 'var(--subtle)', marginTop: 4 }}>暂无并发采样数据</div>
            ) : (
              capacityRows.slice(0, 4).map((row) => {
                const pct =
                  row.effectiveLimit && row.effectiveLimit > 0
                    ? Math.min(100, Math.round((row.used / row.effectiveLimit) * 100))
                    : row.used > 0
                      ? 50
                      : 0;
                return (
                  <div key={`${row.device}-${row.agentId}`} className="wb-load-row">
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {row.agentName}
                    </span>
                    <span className="wb-load-track">
                      <i style={{ width: `${pct}%` }} />
                    </span>
                    <span className="mono" style={{ color: 'var(--muted)', textAlign: 'right' }}>
                      {row.effectiveLimit != null ? `${row.used}/${row.effectiveLimit}` : row.used}
                    </span>
                  </div>
                );
              })
            )}
          </div>
        </aside>

        {/* ============ 中栏：56px 上下文顶栏 + 实时会话流 + 快捷插话 ============ */}
        <section
          className={`wb-pane wb-pane-middle${mobilePane !== 'middle' ? ' is-mobile-hidden' : ''}`}
          aria-label="实时会话流"
          data-testid="wb-middle-pane"
        >
          <div className="wb-pane-head wb-context-bar">
            {selectedItem && <button className="wb-btn wb-btn-sm" type="button" onClick={() => {
              setSelectedRef(null);
              setLeftCollapsed(false);
              setMobilePane('left');
              history.replaceState(null, '', withQueryParam(withQueryParam(location.hash, 'issue', null), 'tab', null));
            }}>返回队列</button>}
            {leftCollapsed && (
              <button
                type="button"
                className="wb-btn wb-btn-sm"
                data-testid="wb-expand-left"
                title="展开队列 (⌘/Ctrl+B)"
                onClick={toggleLeftCollapsed}
              >
                » 队列
              </button>
            )}
            {selectedItem ? (
              <>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="wb-row" style={{ gap: 6, flexWrap: 'nowrap' }}>
                    <a
                      href={`#/issues?issue=${encodeURIComponent(selectedItem.identifier)}`}
                      className="mono"
                      style={{ fontSize: 12, color: 'var(--muted)', textDecoration: 'none', flex: 'none' }}
                    >
                      {selectedItem.identifier}
                    </a>
                    <strong translate="no"
                      style={{
                        fontSize: 13.5,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                      title={selectedItem.title}
                    >
                      {selectedItem.title}
                    </strong>
                  </div>
                  <div className="wb-row" style={{ gap: 8, marginTop: 2, fontSize: 11.5 }}>
                    <span
                      className={`wb-pill${selectedItem.group === 'active' ? ' is-pulse' : ''}`}
                      data-tone={toneForGroup(selectedItem.group)}
                    >
                      {selectedItem.statusLabel}
                    </span>
                    <span style={{ color: 'var(--muted)' }}>
                      {selectedItem.agentName}
                      {selectedItem.model ? ` · ${shortModelLabel(selectedItem.model)}` : ''}
                    </span>
                    {worktreePath && (
                      <span className="mono" style={{ color: 'var(--subtle)' }} title={worktreePath}>
                        ⎇ {worktreeShortName(worktreePath)}
                      </span>
                    )}
                  </div>
                </div>
                <div className="wb-row" style={{ gap: 6, flex: 'none' }}>
                  {selectedItem.agentId && selectedItem.sessionId && (
                    <a
                      className="wb-btn wb-btn-sm"
                      href={`#/chat?agent=${encodeURIComponent(selectedItem.agentId)}&session=${encodeURIComponent(selectedItem.sessionId)}`}
                    >
                      打开原会话 ↗
                    </a>
                  )}
                  <a
                    className="wb-btn wb-btn-sm"
                    href={`#/issues?issue=${encodeURIComponent(selectedItem.identifier)}`}
                  >
                    事项详情
                  </a>
                </div>
              </>
            ) : (
              <div style={{ color: 'var(--muted)', fontSize: 12.5 }}>请选择左侧队列中的事项</div>
            )}
          </div>

          <div
            className="wb-scroll"
            ref={sessionScrollRef}
            onScroll={() => {
              const el = sessionScrollRef.current;
              if (!el) return;
              sessionFollowRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
            }}
          >
            {!selectedItem ? (
              <div className="wb-empty">
                <strong>未选中事项</strong>
                <span style={{ fontSize: 12 }}>从左侧任务队列选择一条事项，即可在此同步查看会话、Diff、终端输出与交付物。</span>
              </div>
            ) : (
              <>
                {selectedItem.group === 'blocked' && selectedItem.blocker && (
                  <div className="wb-blocker-banner" data-testid="wb-blocker-banner">
                    <div className="wb-row" style={{ justifyContent: 'space-between' }}>
                      <strong style={{ color: 'var(--danger)', fontSize: 12.5 }}>
                        阻塞归因：{selectedItem.blocker.categoryLabel || '执行受阻'}
                      </strong>
                      <div className="wb-row" style={{ gap: 6 }}>
                        {(selectedItem.blocker.suggestedActions ?? [])
                          .filter((a) => a.kind !== 'form' && a.kind !== 'details')
                          .slice(0, 2)
                          .map((action) => (
                            <button
                              key={action.id}
                              type="button"
                              className={`wb-btn wb-btn-sm ${action.primary ? 'wb-btn-primary' : ''}`}
                              disabled={Boolean(blockerActionBusy) || selectedItem.queued}
                              onClick={() => void handleBlockerAction(action)}
                            >
                              {blockerActionBusy === action.id ? '处理中…' : action.label}
                            </button>
                          ))}
                        <a className="wb-btn wb-btn-sm" href={`#/automation?filter=blocked`}>
                          阻塞详情 ↗
                        </a>
                      </div>
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                      {selectedItem.blocker.summary || selectedItem.blocker.reason}
                    </div>
                    {blockerActionError && (
                      <div style={{ fontSize: 11.5, color: 'var(--danger)' }} role="alert">
                        {blockerActionError}
                      </div>
                    )}
                  </div>
                )}

                {sessionLoading && sessionMessages.length === 0 ? (
                  <div className="wb-empty" role="status">
                    <span>正在加载执行会话流…</span>
                  </div>
                ) : sessionMessages.length > 0 ? (
                  <>
                    {sessionMessages.map((msg) => {
                      if (msg.role === 'tool' && msg.tool) {
                        const ok = msg.tool.ok !== false;
                        return (
                          <details key={msg.id} className="wb-tool">
                            <summary>
                              <span
                                className="wb-pill no-dot"
                                data-tone={ok ? 'done' : 'blocked'}
                                style={{ padding: '1px 6px', fontSize: 11 }}
                              >
                                {ok ? '✓ 工具' : '✕ 失败'}
                              </span>
                              <span className="mono" style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                {msg.tool.name}
                              </span>
                            </summary>
                            {msg.tool.arguments !== undefined && (
                              <pre>{typeof msg.tool.arguments === 'string' ? msg.tool.arguments : JSON.stringify(msg.tool.arguments, null, 2)}</pre>
                            )}
                            {msg.tool.error ? (
                              <pre style={{ color: 'var(--danger)' }}>{msg.tool.error}</pre>
                            ) : msg.tool.result !== undefined ? (
                              <pre>{typeof msg.tool.result === 'string' ? msg.tool.result : JSON.stringify(msg.tool.result, null, 2)}</pre>
                            ) : null}
                          </details>
                        );
                      }
                      return (
                        <article
                          key={msg.id}
                          className={`wb-msg${msg.role === 'user' ? ' is-user' : ''}`}
                        >
                          <div className="wb-row" style={{ justifyContent: 'space-between', marginBottom: 4 }}>
                            <strong style={{ fontSize: 12 }}>
                              {msg.role === 'user' ? '派单 / 用户' : selectedItem.agentName}
                            </strong>
                            {msg.status === 'streaming' && (
                              <span className="wb-pill is-pulse" data-tone="active">
                                输出中
                              </span>
                            )}
                          </div>
                          <div>{renderMarkdown(msg.content)}</div>
                        </article>
                      );
                    })}
                    {(sessionBusy || selectedItem.group === 'active') && (
                      <div className="wb-thinking-bar" role="status">
                        <span className="wb-pill is-pulse" data-tone="active" style={{ padding: '1px 6px' }}>
                          执行中
                        </span>
                        <span>
                          正在思考与执行中
                          {selectedItem.startedAt ? (
                            <>
                              {' · '}
                              <LiveElapsed startedAt={selectedItem.startedAt} />
                            </>
                          ) : null}
                        </span>
                      </div>
                    )}
                  </>
                ) : (
                  <>
                    <div className="wb-msg is-user">
                      <div style={{ fontSize: 11, color: 'var(--subtle)', marginBottom: 4 }}>执行摘要</div>
                      <div>
                        当前事项 <strong>{selectedItem.identifier}</strong> 处于「{selectedItem.statusLabel}」阶段。
                        {timeline.length > 0
                          ? ` 已记录 ${timeline.length} 条调度与执行时间轴事件。`
                          : ' 暂无原生对话记录，下方展示可用执行动态。'}
                      </div>
                    </div>
                    {relayEvents.length > 0 && (
                      <RelayTrajectory events={relayEvents} compact />
                    )}
                    {timeline.filter((evt) => !isAccountRelayLogAction(evt.action)).map((evt) => (
                      <div key={evt.id} className="wb-tool">
                        <div className="wb-row" style={{ justifyContent: 'space-between' }}>
                          <strong>{evt.action}</strong>
                          <span className="mono" style={{ fontSize: 11, color: 'var(--subtle)' }}>
                            {evt.createdAt.slice(11, 19)}
                          </span>
                        </div>
                        <div style={{ fontSize: 12, color: 'var(--muted)' }}>{evt.detail}</div>
                      </div>
                    ))}
                  </>
                )}
              </>
            )}
          </div>

          <div className="wb-composer">
            <textarea
              className="wb-textarea"
              rows={2}
              aria-label="向当前执行会话发送补充指令"
              placeholder={
                selectedItem?.sessionId
                  ? `向 ${selectedItem.agentName} 补充指令（Enter 发送，Shift+Enter 换行）…`
                  : '记录审查批注或阻塞恢复说明…'
              }
              disabled={!selectedItem || sending}
              value={composerText}
              onChange={(event) => setComposerText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void handleSendComposer();
                }
              }}
            />
            {composerError && (
              <div style={{ fontSize: 11.5, color: 'var(--danger)' }} role="alert">
                {composerError}
              </div>
            )}
            {composerNotice && (
              <div style={{ fontSize: 11.5, color: 'var(--success)' }} role="status">
                {composerNotice}
              </div>
            )}
            <div className="wb-row" style={{ justifyContent: 'space-between' }}>
              <span style={{ fontSize: 11.5, color: 'var(--subtle)' }}>
                快捷键：[ / ] 切事项 · 1/2/3 切右栏 · ⌘/Ctrl+B 折叠左栏
              </span>
              <div className="wb-row" style={{ gap: 6 }}>
                {selectedItem?.group === 'active' && (
                  <button
                    type="button"
                    className="wb-btn wb-btn-sm"
                    onClick={() => void handlePauseTask()}
                  >
                    安全暂停
                  </button>
                )}
                <button
                  type="button"
                  className="wb-btn wb-btn-sm wb-btn-primary"
                  disabled={!selectedItem || sending || !composerText.trim()}
                  onClick={() => void handleSendComposer()}
                >
                  {sending ? '发送中…' : '发送指令'}
                </button>
              </div>
            </div>
          </div>
        </section>

        {/* ============ 拖拽调节手柄 ============ */}
        <div
          className={`wb-resizer${draggingResizer ? ' is-dragging' : ''}`}
          role="separator"
          aria-orientation="vertical"
          aria-label="拖拽调节右栏宽度"
          onMouseDown={startResize}
        />

        {/* ============ 右栏：三合一检视抽屉（代码 Diff / 终端日志 / 交付物预览） ============ */}
        <aside
          className={`wb-pane wb-pane-right${mobilePane !== 'right' ? ' is-mobile-hidden' : ''}`}
          aria-label="检查器与交付抽屉"
          data-testid="wb-right-pane"
        >
          <div className="wb-pane-head">
            <div className="wb-seg" role="tablist" aria-label="右栏检视标签">
              <button
                type="button"
                role="tab"
                aria-selected={rightTab === 'diff'}
                data-testid="wb-tab-diff"
                className={rightTab === 'diff' ? 'is-active' : ''}
                onClick={() => switchRightTab('diff')}
              >
                代码 Diff{diffCount > 0 ? ` (${diffCount})` : ''}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={rightTab === 'terminal'}
                data-testid="wb-tab-terminal"
                className={rightTab === 'terminal' ? 'is-active' : ''}
                onClick={() => switchRightTab('terminal')}
              >
                终端日志
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={rightTab === 'deliverables'}
                data-testid="wb-tab-deliverables"
                className={rightTab === 'deliverables' ? 'is-active' : ''}
                onClick={() => switchRightTab('deliverables')}
              >
                交付物与预览
              </button>
            </div>
          </div>

          <div className="wb-scroll">
            {!selectedItem ? (
              <div className="wb-empty">
                <span>选择左侧事项以检视代码 Diff、终端日志与交付物</span>
              </div>
            ) : rightTab === 'diff' ? (
              <DiffInspector
                issueId={selectedItem.issueId}
                identifier={selectedItem.identifier}
                delivery={delivery}
                rawDiff={rawDiff}
                truncated={diffTruncated}
                comments={comments}
                loading={inspectorLoading}
                error={inspectorError}
                onRetry={handleRetryInspector}
                onSubmitComment={handleSubmitDiffComment}
                onOpenFullReview={handleOpenFullReview}
              />
            ) : rightTab === 'terminal' ? (
              <TerminalLogsPanel
                lines={terminalLines}
                testReport={delivery?.testReport}
                loading={inspectorLoading}
                error={inspectorError}
                onRetry={handleRetryInspector}
              />
            ) : (
              <DeliverablesPanel
                identifier={selectedItem.identifier}
                bundle={deliverables}
                loading={inspectorLoading}
                error={inspectorError}
                onRetry={handleRetryInspector}
                onSwitchTab={switchRightTab}
              />
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
