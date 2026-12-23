import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createSessionApiClient } from '../auth/session.ts';
import { encodeFile } from '../../lib/encode-file.ts';
import {
  notifyPatrolStateChange,
  patrolPath,
  watchPatrolStateChange,
  type PatrolCapacityRow,
  type PatrolBlockerAction,
  type PatrolSettings,
  type PatrolSnapshot,
  type PatrolTask,
} from './patrol-api.ts';
import { PatrolBlockers } from './PatrolBlockers.tsx';
import {
  PatrolDashboard,
  type PatrolAgentLoad,
  type PatrolDeviceCapacity,
  type PatrolSignal,
  type PatrolTimelineEvent,
} from './PatrolDashboard.tsx';
import { PatrolLogPanel } from './PatrolLogPanel.tsx';

type ScopedIssue = { issueId: string; identifier: string; title: string; projectName: string; state: string };

type PatrolOverview = {
  id: string;
  teamId: string;
  teamName: string;
  name: string;
  enabled: boolean;
  nextAt: number | null;
  issueCount: number;
  doneCount: number;
  activeCount: number;
  blockedCount: number;
  mergeCount?: number;
  waitCount?: number;
};
type Archived = Pick<PatrolOverview, 'id' | 'teamId' | 'teamName' | 'name'>;

function CompactProgress({ task }: { task: PatrolOverview }) {
  const { issueCount: all, doneCount: done, activeCount: active, mergeCount: merge = 0, blockedCount: blocked } = task;
  const pct = all ? Math.round(done * 100 / all) : 0;
  const groups = [
    ['已完成', done, 'var(--success)'], ['处理中', active, '#4265bc'], ['待合并', merge, '#794bc1'],
    ['等待中', task.waitCount ?? Math.max(0, all - done - active - merge - blocked), 'var(--subtle)'],
    ['阻塞', blocked, 'var(--danger)'],
  ] as const;
  return <span className="patrol-mini">
    <span className="patrol-mini__meter"><span>{groups.map(([label, count, color]) =>
      count > 0 && <i key={label} style={{ flex: count, background: label === '等待中' ? 'var(--border)' : color }}/>)}</span>
      <b>{pct}%</b></span>
    <span className="patrol-mini__stats">
      <span>全部事项<b>{all}</b></span>
      {groups.map(([label, count, color]) => <span key={label}><i style={{ background: color }}/>{label}<b>{count}</b></span>)}
    </span>
  </span>;
}

type ScopeData = {
  teamId: string;
  patrol: PatrolSnapshot;
  issues?: ScopedIssue[];
  agents: Record<string, string>;
};

function modelLabel(model?: string): string {
  if (!model) return '自动选择';
  if (model === 'hy4flash') return 'Hy4 flash';
  if (model === 'hy4flash-free') return 'Hy4 flash 免费版';
  try {
    const [provider, id] = JSON.parse(model) as [string, string];
    if (provider === 'deepseek-account') return (id === 'deepseek-flash' ? 'DeepSeek V4.1 Flash' : id) + ' · DeepSeek 账号';
    if (provider === 'volcengine-ark' && id === 'deepseek-v4-1-flash-261017') return 'DeepSeek V4.1 Flash · 火山方舟';
    return id;
  } catch {
    return model;
  }
}

function errorMessage(cause: unknown, fallback: string): string {
  return cause instanceof Error && cause.message.trim() ? cause.message.trim() : fallback;
}

function withRetryHint(message: string): string {
  return /重试/.test(message) ? message : `${message.replace(/[。！!]+$/, '')}，请重试。`;
}

function deviceLabel(row: Pick<PatrolCapacityRow, 'device' | 'deviceName'>): string {
  if (row.deviceName?.trim()) return row.deviceName.trim();
  if (row.device === 'local') return '本机';
  if (row.device === 'unknown-remote') return '远端设备（未绑定）';
  return row.device;
}

function isRowStale(row: PatrolCapacityRow): boolean {
  return row.freshness === 'stale' || (!row.fresh && row.sampledAt !== null);
}

/**
 * 按实际执行主机分组构建设备共享并发与智能体负载。
 * 严格禁止把单个执行器限额相加推导设备额度，也禁止把本机负载套给远端主机；
 * 过期与未知值保持 null / stale，绝不显示为 0。
 */
export function buildCapacityProps(rows: PatrolCapacityRow[] | undefined): {
  capacity?: PatrolDeviceCapacity[];
  loads?: PatrolAgentLoad[];
  capacityAgents: Record<string, string>;
} {
  if (!rows?.length) return { capacityAgents: {} };
  const byDevice = new Map<string, PatrolCapacityRow[]>();
  const capacityAgents: Record<string, string> = {};
  for (const row of rows) {
    capacityAgents[row.agentId] = row.agentName;
    const list = byDevice.get(row.device) ?? [];
    list.push(row);
    byDevice.set(row.device, list);
  }

  const capacity: PatrolDeviceCapacity[] = [];
  for (const [, group] of byDevice) {
    const primary = group.find((row) => row.execute > 0 && row.deviceLimit !== undefined)
      ?? group.find((row) => row.deviceLimit !== undefined)
      ?? group.find((row) => row.fresh)
      ?? group[0]!;
    const stale = group.some(isRowStale);
    const unknown = !stale && group.some((row) => !row.fresh && (row.deviceLimit ?? row.effectiveLimit) === null);
    const hasExplicitDeviceLimit = group.some((row) => row.deviceLimit !== undefined);
    let limit: number | null;
    if (stale || unknown) {
      const explicitZero = group.find((row) => (row.deviceLimit ?? row.effectiveLimit) === 0);
      limit = explicitZero ? 0 : null;
    } else if (hasExplicitDeviceLimit) {
      const values = group.map((row) => row.deviceLimit).filter((v): v is number => typeof v === 'number');
      limit = values.length ? Math.min(...values) : null;
    } else {
      limit = primary.effectiveLimit;
    }
    const used = Math.max(...group.map((row) => row.deviceUsed ?? row.used));
    const freshMetricsRow = group.find((row) => row.fresh && (row.cpuPercent != null || row.availableGB != null));
    const latestAdjusted = Math.max(...group.map((row) => row.adjustedAt || 0));
    const reasonRow = stale
      ? group.find(isRowStale) ?? primary
      : limit === 0
        ? group.find((row) => (row.deviceLimit ?? row.effectiveLimit) === 0) ?? primary
        : primary;
    capacity.push({
      device: deviceLabel(primary),
      deviceId: primary.device,
      mode: primary.automatic ? 'auto' : 'manual',
      used,
      limit,
      reason: reasonRow.deviceReason ?? reasonRow.reason,
      ...(freshMetricsRow?.cpuPercent != null ? { cpuPercent: freshMetricsRow.cpuPercent } : {}),
      ...(freshMetricsRow?.availableGB != null ? { availableGB: freshMetricsRow.availableGB } : {}),
      ...(latestAdjusted > 0 ? { adjustedAt: new Date(latestAdjusted).toISOString() } : {}),
      stale,
    });
  }

  const loads: PatrolAgentLoad[] = rows.map((row) => ({
    agentId: row.agentId,
    used: row.used,
    limit: row.effectiveLimit,
    ...(row.model ? { model: row.model } : {}),
    device: deviceLabel(row),
    stale: isRowStale(row),
  }));

  return { capacity, loads, capacityAgents };
}

export function buildSignalsProps(patrol: PatrolSnapshot): Record<string, PatrolSignal> | undefined {
  const merged: Record<string, PatrolSignal> = {};
  if (patrol.signals) {
    for (const [issueId, signal] of Object.entries(patrol.signals)) {
      merged[issueId] = { ...signal };
    }
  }
  for (const task of patrol.tasks) {
    if (task.capacityWait && !merged[task.issueId]?.stage) {
      merged[task.issueId] = {
        ...merged[task.issueId],
        stage: 'capacity',
        reason: merged[task.issueId]?.reason ?? task.capacityWait,
      };
    }
  }
  if (!patrol.signals && !Object.keys(merged).length) return undefined;
  return merged;
}

export function PatrolTasks({
  teamId,
  onConfigure,
  initialPatrolId,
  notice,
  onDismissNotice,
}: {
  teamId: string;
  onConfigure: () => void;
  initialPatrolId?: string | null;
  notice?: string;
  onDismissNotice?: () => void;
}) {
  const listApi = useMemo(() => createSessionApiClient(teamId, { onError: () => {} }), [teamId]);
  const [rows, setRows] = useState<PatrolOverview[]>();
  const [listError, setListError] = useState('');
  const [archived, setArchived] = useState<Archived[]>();
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [archiveError, setArchiveError] = useState('');
  const initialQuery = useMemo(() => {
    const raw = typeof location === 'undefined' ? '' : location.hash;
    const idx = raw.indexOf('?');
    return new URLSearchParams(idx >= 0 ? raw.slice(idx + 1) : '');
  }, []);
  const [selected, setSelected] = useState<string | null>(() => initialPatrolId ?? initialQuery.get('patrolId'));
  useEffect(() => {
    if (initialPatrolId) setSelected(initialPatrolId);
  }, [initialPatrolId]);
  const initialFilter = useMemo(() => {
    const f = initialQuery.get('filter');
    return f === 'blocked' || f === 'active' || f === 'merge' || f === 'wait' || f === 'done' || f === 'unfinished' ? f : undefined;
  }, [initialQuery]);

  const selectedTask = rows?.find((task) => task.id === selected) ?? null;
  const activeTeamId = selectedTask?.teamId ?? teamId;
  const hasSelected = Boolean(selectedTask);
  const activeApi = useMemo(() => createSessionApiClient(activeTeamId, { onError: () => {} }), [activeTeamId]);
  // 选中某条轮巡时按轮巡 id 读取详情；未选中时按团队读取当前轮巡。
  const activePath = useMemo(() => patrolPath(selectedTask?.id ?? teamId), [selectedTask, teamId]);

  const [scopeData, setScopeData] = useState<ScopeData>();
  const [detailError, setDetailError] = useState('');
  const [controlPending, setControlPending] = useState(false);
  const [controlError, setControlError] = useState('');
  const [quotaRetryPending, setQuotaRetryPending] = useState(false);
  const [quotaRetryError, setQuotaRetryError] = useState('');

  const scopeEpochRef = useRef(0);
  const controlInFlightRef = useRef(false);
  const quotaInFlightRef = useRef(false);
  const refreshTriggerRef = useRef<() => Promise<void>>(async () => {});
  const listRefreshRef = useRef<() => Promise<void>>(async () => {});

  const refreshOverview = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await listApi.get<{ items: PatrolOverview[] }>('/api/automation/patrol', { signal });
      if (!signal?.aborted) {
        const ordered = [...response.items].sort((a, b) => Number(b.teamId === teamId) - Number(a.teamId === teamId));
        setRows(ordered);
        setListError('');
      }
    } catch (cause) {
      if (!signal?.aborted) setListError(errorMessage(cause, '无法读取轮巡任务'));
    }
  }, [listApi, teamId]);

  async function loadArchived() {
    setArchiveError('');
    try {
      const result = await listApi.get<{ items: Archived[] }>('/api/automation/patrol?archived=true');
      setArchived(result.items);
    } catch (e) { setArchiveError(errorMessage(e, '无法加载归档')); }
  }
  async function toggleArchive(task: Archived, archive: boolean) {
    if (archiveBusy || controlPending) return;
    if (archive && !window.confirm('归档「' + task.name + '」？将暂停后续轮巡，保留事项、记录和已开始的会话。')) return;
    setArchiveBusy(true);
    setArchiveError('');
    try {
      await createSessionApiClient(task.teamId).patch(patrolPath(task.id) + '/archive', { archived: archive });
      setSelected(null);
      if (!archive) setArchived(undefined);
      await refreshOverview();
    } catch (e) { setArchiveError(errorMessage(e, '轮巡归档操作失败')); }
    finally { setArchiveBusy(false); }
  }

  listRefreshRef.current = () => refreshOverview();

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function poll() {
      await refreshOverview(controller.signal);
      if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 5000);
    }
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [refreshOverview]);

  // 切换选中任务或团队作用域时，重置操作态并递增作用域纪元，防止旧回执串到当前任务。
  useEffect(() => {
    scopeEpochRef.current += 1;
    controlInFlightRef.current = false;
    quotaInFlightRef.current = false;
    setControlPending(false);
    setControlError('');
    setQuotaRetryPending(false);
    setQuotaRetryError('');
    setDetailError('');
    setScopeData((previous) => (previous?.teamId === activeTeamId ? previous : undefined));
  }, [activeTeamId, selected]);

  // 合并同一授权作用域下的快照请求：选中任务时与阻塞、日志共用一次快照，刷新失败保留最后可用数据。
  useEffect(() => {
    const controller = new AbortController();
    const epoch = scopeEpochRef.current;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function refreshScope() {
      try {
        const args = { signal: controller.signal };
        if (hasSelected) {
          const [patrol, scope, agentList] = await Promise.all([
            activeApi.get<PatrolSnapshot>(activePath, args),
            activeApi.get<{ items: ScopedIssue[] }>(activePath + '/scope', args),
            activeApi.get<{ items: { id: string; name: string }[] }>('/api/agents', args),
          ]);
          if (controller.signal.aborted || scopeEpochRef.current !== epoch) return;
          setScopeData({
            teamId: activeTeamId,
            patrol,
            issues: scope.items,
            agents: Object.fromEntries(agentList.items.map((agent) => [agent.id, agent.name])),
          });
          setDetailError('');
        } else {
          const patrol = await activeApi.get<PatrolSnapshot>(activePath, args);
          if (controller.signal.aborted || scopeEpochRef.current !== epoch) return;
          setScopeData((previous) => ({
            teamId: activeTeamId,
            patrol,
            issues: previous?.teamId === activeTeamId ? previous.issues : undefined,
            agents: previous?.teamId === activeTeamId ? previous.agents : {},
          }));
          setDetailError('');
        }
      } catch (cause) {
        if (!controller.signal.aborted && scopeEpochRef.current === epoch) {
          setDetailError(errorMessage(cause, '无法读取轮巡任务'));
        }
      }
    }

    refreshTriggerRef.current = () => refreshScope();

    async function poll() {
      await refreshScope();
      if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 5000);
    }
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [activeApi, activePath, activeTeamId, hasSelected]);

  // 与配置页等其他视图的启停回执即时同步。
  useEffect(() => watchPatrolStateChange((detail) => {
    setRows((current) => current?.map((item) => (
      item.teamId === detail.teamId
        ? { ...item, enabled: detail.enabled, ...(detail.nextAt !== undefined ? { nextAt: detail.nextAt } : {}) }
        : item
    )));
    setScopeData((current) => {
      if (!current || current.teamId !== detail.teamId || !current.patrol.settings) return current;
      return {
        ...current,
        patrol: {
          ...current.patrol,
          settings: detail.settings ?? { ...current.patrol.settings, enabled: detail.enabled },
          ...(detail.nextAt !== undefined ? { nextAt: detail.nextAt } : {}),
        },
      };
    });
  }), []);

  const handleSetEnabled = useCallback(async (enabled: boolean) => {
    if (!selectedTask || controlInFlightRef.current) return;
    const targetTeamId = selectedTask.teamId;
    const targetPath = patrolPath(selectedTask.id);
    const targetApi = createSessionApiClient(targetTeamId, { onError: () => {} });
    const targetEpoch = scopeEpochRef.current;

    controlInFlightRef.current = true;
    setControlPending(true);
    setControlError('');
    try {
      const receipt = await targetApi.patch<{ settings: PatrolSettings; changed: boolean; nextAt?: number | null }>(
        targetPath + '/state',
        { enabled },
      );
      notifyPatrolStateChange({
        teamId: targetTeamId,
        enabled: receipt.settings.enabled,
        settings: receipt.settings,
        ...(receipt.nextAt !== undefined ? { nextAt: receipt.nextAt } : {}),
      });
      if (scopeEpochRef.current === targetEpoch) {
        await Promise.all([listRefreshRef.current(), refreshTriggerRef.current()]);
      } else {
        await listRefreshRef.current();
      }
    } catch (cause) {
      if (scopeEpochRef.current === targetEpoch) {
        setControlError(withRetryHint(errorMessage(cause, enabled ? '开始轮巡失败' : '暂停轮巡失败')));
      }
    } finally {
      if (scopeEpochRef.current === targetEpoch) {
        controlInFlightRef.current = false;
        setControlPending(false);
      }
    }
  }, [selectedTask]);

  const handleRetryQuota = useCallback(async () => {
    if (quotaInFlightRef.current) return;
    const targetTeamId = activeTeamId;
    const targetPath = patrolPath(targetTeamId);
    const targetApi = createSessionApiClient(targetTeamId, { onError: () => {} });
    const targetEpoch = scopeEpochRef.current;

    quotaInFlightRef.current = true;
    setQuotaRetryPending(true);
    setQuotaRetryError('');
    try {
      await targetApi.post(targetPath + '/quota/retry');
      if (scopeEpochRef.current === targetEpoch) {
        await Promise.all([listRefreshRef.current(), refreshTriggerRef.current()]);
      }
    } catch (cause) {
      if (scopeEpochRef.current === targetEpoch) {
        setQuotaRetryError(withRetryHint(errorMessage(cause, '充值后重试失败')));
      }
    } finally {
      if (scopeEpochRef.current === targetEpoch) {
        quotaInFlightRef.current = false;
        setQuotaRetryPending(false);
      }
    }
  }, [activeTeamId]);

  const handleUpdateCapacity = useCallback(async (patch: {
    teamLimit?: number | null;
    devices?: Record<string, number | null>;
    automatic?: boolean;
  }) => {
    const targetEpoch = scopeEpochRef.current;
    await activeApi.patch(activePath + '/capacity', patch);
    if (scopeEpochRef.current === targetEpoch) {
      await Promise.all([listRefreshRef.current(), refreshTriggerRef.current()]);
    }
  }, [activeApi, activePath]);

  const handleVerify = useCallback(async () => {
    const epoch = scopeEpochRef.current;
    await activeApi.post(activePath + '/verify');
    if (epoch === scopeEpochRef.current) await refreshTriggerRef.current();
  }, [activeApi, activePath]);

  const handleRename = useCallback(async (nextName: string) => {
    const targetEpoch = scopeEpochRef.current;
    await activeApi.patch(activePath + '/name', { name: nextName });
    if (scopeEpochRef.current === targetEpoch) {
      await Promise.all([listRefreshRef.current(), refreshTriggerRef.current()]);
    }
  }, [activeApi, activePath]);

  const submit = async (id: string, text: string, files: File[], archiveConfirmed: boolean) => {
    const targetEpoch = scopeEpochRef.current;
    const found = snapshot?.tasks?.find((item) => item.issueId === id);
    const taskPatrolId = found?.patrolId ?? found?.blocker?.rawLogRef?.patrolId;
    const targetPath = taskPatrolId ? patrolPath(taskPatrolId) : activePath;
    await activeApi.post(targetPath + '/blockers/' + encodeURIComponent(id),
      { text, archiveConfirmed, attachments: await Promise.all(files.map(encodeFile)) });
    if (scopeEpochRef.current === targetEpoch) {
      await Promise.all([listRefreshRef.current(), refreshTriggerRef.current()]);
    }
  };

  const runBlockerAction = async (task: PatrolTask, action: PatrolBlockerAction) => {
    const targetEpoch = scopeEpochRef.current;
    const taskPatrolId = task.patrolId ?? task.blocker?.rawLogRef?.patrolId;
    const targetPath = taskPatrolId ? patrolPath(taskPatrolId) : activePath;
    await activeApi.post(targetPath + '/blockers/' + encodeURIComponent(task.issueId) + '/actions',
      { action: action.id });
    if (scopeEpochRef.current === targetEpoch) {
      await Promise.all([listRefreshRef.current(), refreshTriggerRef.current()]);
    }
  };

  const exportLog = async () => {
    try {
      const { content, filename } = await activeApi.get<{ content: string; filename: string }>(activePath + '/log');
      const url = URL.createObjectURL(new Blob([content], { type: 'text/plain;charset=utf-8' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch { /* 导出失败时保留列表，下一次刷新会恢复 */ }
  };

  const currentScope = scopeData?.teamId === activeTeamId &&
    (!selectedTask || !scopeData.patrol.id || scopeData.patrol.id === selectedTask.id) ? scopeData : undefined;
  const snapshot = currentScope?.patrol;
  const issueLabels = new Map((snapshot?.tasks ?? []).map(({ issueId, identifier }) => [issueId, identifier]));
  const { capacity, loads, capacityAgents } = useMemo(
    () => buildCapacityProps(snapshot?.capacity),
    [snapshot?.capacity],
  );
  const signals = useMemo(() => (snapshot ? buildSignalsProps(snapshot) : undefined), [snapshot]);
  const mergedAgents = useMemo(() => ({
    ...capacityAgents,
    ...Object.fromEntries((snapshot?.tasks ?? []).flatMap((task) => (task.agentId && task.agentName ? [[task.agentId, task.agentName]] : []))),
    ...(currentScope?.agents ?? {}),
  }), [capacityAgents, snapshot?.tasks, currentScope?.agents]);

  return <div className="patrol">
    <section className="auto-running patrol-task-page">
      <header className="auto-running__head"><h2>轮巡任务</h2><span>{(archived ?? rows)?.length ?? '…'} 个任务</span>
        <button className="lw-secondary" style={{ marginLeft: 'auto' }} disabled={archiveBusy} aria-pressed={!!archived}
          onClick={() => { setSelected(null); setArchiveError(''); if (archived) setArchived(undefined); else void loadArchived(); }}>
          {archived ? '返回轮巡' : '已归档'}</button>
      </header>
      {notice && <div role="status" className="patrol-task-page__notice">
        <span>{notice}</span>
        {onDismissNotice && <button type="button" className="patrol-task-page__notice-close" aria-label="关闭提示" onClick={onDismissNotice}>×</button>}
      </div>}
      {archiveError && <p role="alert" className="lw-error">{archiveError}</p>}
      {archived ? <div className="lw-card patrol-archive">
        {!archived.length && <p>暂无已归档轮巡。</p>}
        {archived.map(task => <div key={task.id}><span><strong>{task.name}</strong> · {task.teamName}</span>
          <button type="button" disabled={archiveBusy} className="lw-secondary" onClick={() => void toggleArchive(task, false)}>恢复为暂停</button>
        </div>)}
      </div> : <>
      {listError && <p role="alert" className="lw-error">{listError}</p>}
      {!rows && !listError && <p role="status">正在读取轮巡任务…</p>}
      {rows?.length === 0 && <div className="auto-running__empty">
        <p>还没有轮巡任务。</p>
        <button type="button" className="lw-secondary" onClick={onConfigure}>新建轮巡</button>
      </div>}
      {Boolean(rows?.length) && <ul className="lw-card patrol-task-page__list">
        {rows?.map((task) => {
          const open = selectedTask?.id === task.id;
          return <li key={task.id}>
            <button type="button" className="patrol-task-page__row" aria-expanded={open}
              aria-controls={open ? 'patrol-task-details' : undefined}
              onClick={() => setSelected(open ? null : task.id)}>
              <span className="patrol-task-page__caption">
                <strong>{task.name}</strong>
                <small>{task.teamName} · {task.doneCount}/{task.issueCount} 项完成</small>
              </span>
              <span className="patrol-task-page__metrics">
                <span className={task.enabled ? 'is-enabled' : ''}>{task.issueCount && task.doneCount === task.issueCount ? '已完成' : !task.enabled ? '已暂停' : task.activeCount ? '执行中' : '已启用'}</span>
                {task.blockedCount > 0 && <small>{task.blockedCount} 项阻塞</small>}
              </span>
              <span aria-hidden="true" className="patrol-task-page__chevron">{open ? '⌃' : '⌄'}</span>
              {!selectedTask && <CompactProgress task={task}/>}
            </button>
            <button className="patrol-archive-action" type="button" disabled={archiveBusy || controlPending}
              aria-label={'归档轮巡 ' + task.name} onClick={() => void toggleArchive(task, true)}>归档</button>
          </li>;
        })}
      </ul>}
      {selectedTask && (
        currentScope?.issues
          ? <PatrolDashboard
            key={selectedTask.id}
            name={selectedTask.name}
            patrol={currentScope.patrol}
            issues={currentScope.issues}
            agents={mergedAgents}
            signals={signals}
            capacity={capacity}
            loads={loads}
            modelLabel={modelLabel}
            error={detailError || undefined}
            onSetEnabled={(enabled) => void handleSetEnabled(enabled)}
            controlPending={controlPending}
            controlError={controlError || undefined}
            quota={currentScope.patrol.quota}
            onRetryQuota={() => void handleRetryQuota()}
            quotaRetryPending={quotaRetryPending}
            quotaRetryError={quotaRetryError || undefined}
            onConfigure={onConfigure}
            onUpdateCapacity={handleUpdateCapacity}
            onRename={handleRename}
            onVerify={handleVerify}
            onBlockerAction={runBlockerAction}
            initialFilter={initialFilter}
            loadTimeline={(issueId) => activeApi.get<{ events: PatrolTimelineEvent[] }>(
              patrolPath(selectedTask.id) + '/issues/' + encodeURIComponent(issueId) + '/timeline')
              .then((result) => result.events ?? [])}
          />
          : <p role={detailError ? 'alert' : 'status'}>{detailError || '正在读取轮巡任务…'}</p>
      )}
      </>}
    </section>
    {!archived && [...new Set((snapshot?.tasks ?? []).map(t => t.remoteWait).filter(Boolean))]
      .map(reason => <p key={reason} role="status" className="muted">{reason}</p>)}
    {!archived && <PatrolBlockers
      tasks={snapshot?.tasks ?? []}
      onAnswer={async (task, answer) => {
        const path = task.patrolId ? patrolPath(task.patrolId) : activePath;
        await activeApi.post(path + '/blockers/' + encodeURIComponent(task.issueId) + '/answer', answer);
        void refreshTriggerRef.current();
      }}
      submit={submit}
      onAction={runBlockerAction}
      loadLog={(issueId) => activeApi.get<{ events: PatrolTimelineEvent[] }>(
        activePath + '/issues/' + encodeURIComponent(issueId) + '/timeline')
        .then((result) => result.events ?? [])}
      loading={!snapshot}
      quota={snapshot?.quota}
      onRetryQuota={() => void handleRetryQuota()}
      quotaRetryPending={quotaRetryPending}
      quotaRetryError={quotaRetryError || undefined}
    />}
    {!archived && snapshot && <PatrolLogPanel
      key={activeTeamId}
      latest={{ logs: snapshot.logs, hasOlderLogs: snapshot.hasOlderLogs }}
      api={activeApi}
      path={activePath}
      issueLabels={issueLabels}
      exportLog={exportLog}
    />}
  </div>;
}
