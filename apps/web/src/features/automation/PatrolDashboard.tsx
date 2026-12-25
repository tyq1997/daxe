import { useEffect, useRef, useState } from 'react';
import {
  formatPatrolDate, processingTime,
  type PatrolBlockerAction, type PatrolFinalVerification, type PatrolQuotaStatus, type PatrolSnapshot, type PatrolTask,
} from './patrol-api.ts';
import { patrolTaskStatusLabel } from './patrol-labels.ts';
import { IssueRelayTrajectory } from '../accounts/IssueRelayTrajectory.tsx';

/** 时间轴事件：与后端 automation_patrol_log 一致。 */
export type PatrolTimelineEvent = {
  id: number; action: string; detail: string; createdAt: string;
};
const timelinePageSize = 5;
function compactTimeline(events: PatrolTimelineEvent[]) {
  const groups: PatrolTimelineEvent[][] = [];
  for (const event of events) {
    const prior = groups.at(-1);
    if (prior?.[0]?.action === event.action) prior.push(event);
    else groups.push([event]);
  }
  return groups;
}
function eventTime(value: string) {
  const date = new Date(value);
  return Number.isFinite(+date) ? date.toLocaleString('zh-CN', {
    hour: '2-digit', minute: '2-digit', hour12: false,
    ...(date.toDateString() !== new Date().toDateString() ? { month: '2-digit', day: '2-digit' } : {}),
  }) : value;
}

/**
 * 状态标签 + 悬停时间轴。
 * 悬停时异步取该事项从最开始到现在的记录；浮层内可用滚轮上下翻页，
 * 滚到边界后不把滚动传给页面。鼠标移开即隐藏并重置。
 */
const blockerStateLabels: Record<string, string> = {
  backlog: '待办池',
  todo: '待办',
  in_progress: '进行中',
  in_review: '评审中',
  done: '已完成',
  canceled: '已取消',
};

function TimelinePill({ label, group, issueId, identifier, signal, loadTimeline }: {
  label: string; group: Group; issueId: string; identifier: string;
  signal?: PatrolSignal;
  loadTimeline?: (issueId: string) => Promise<PatrolTimelineEvent[]>;
}) {
  /** 悬停临时展开；点击后常驻，再点一次或点别处收起。 */
  const [hover, setHover] = useState(false);
  const [pinned, setPinned] = useState(false);
  const open = hover || pinned;
  const [events, setEvents] = useState<PatrolTimelineEvent[] | null>(null);
  const [error, setError] = useState('');
  const [offset, setOffset] = useState(0);
  const alive = useRef(true);
  const wrap = useRef<HTMLSpanElement>(null);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => () => { alive.current = false; }, []);

  // 展开时按需拉取一次；失败保留错误文案，不反复重试。
  // 后端按时间正序返回（最早在前），这里翻成最新在前，符合「近期排前面」的阅读习惯。
  useEffect(() => {
    if (!open || !loadTimeline || events || error) return;
    void loadTimeline(issueId)
      .then((list) => { if (alive.current) setEvents([...list].reverse()); })
      .catch(() => { if (alive.current) setError('时间轴读取失败'); });
  }, [open, loadTimeline, events, error, issueId]);

  // 常驻时点击浮层外或按 Esc 收起。
  useEffect(() => {
    if (!pinned) return;
    const onDown = (event: MouseEvent) => {
      if (!wrap.current?.contains(event.target as Node)) setPinned(false);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setPinned(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [pinned]);

  const groups = compactTimeline(events ?? []);
  const total = groups.length;
  const maxOffset = Math.max(0, total - timelinePageSize);
  const slice = groups.slice(offset, offset + timelinePageSize);
  const latest = groups[0]?.[0];
  const elapsed = latest ? Math.max(0, Math.floor((Date.now() - Date.parse(latest.createdAt)) / 60000)) : 0;
  const hint = group === 'blocked' ? '展开查看原因' : label === '验证中' ? '通过后进入合并'
    : group === 'merge' ? '等待合并检查' : group === 'active' ? '等待执行回执' : '';

  const waitingDeps = signal?.stage === 'dependency' ? (signal.blockers ?? []) : [];
  const hasWaitingDeps = signal?.stage === 'dependency' && (waitingDeps.length > 0 || Boolean(signal.reason));
  const pillTitle = signal?.stage === 'dependency'
    ? (waitingDeps.length
      ? '等待依赖：' + waitingDeps.map(b => `${b.identifier}（${blockerStateLabels[b.state] ?? b.state}）${b.title ? ' ' + b.title : ''}`).join('；')
      : signal.reason)
    : undefined;

  return (
    <span className="pd-pill-wrap" ref={wrap}
      onClick={(event) => event.stopPropagation()}
      onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
      <span className="pd-pill" data-tone={group} data-pinned={pinned || undefined}
        title={pillTitle}
        role="button" tabIndex={0}
        aria-expanded={open}
        aria-describedby={open ? `timeline-${issueId}` : undefined}
        onClick={(event) => { event.stopPropagation(); setPinned((value) => !value); }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); event.stopPropagation(); setPinned((value) => !value); }
        }}>{label}</span>
      {open && (
        <div className="pd-timeline" id={`timeline-${issueId}`} ref={box} role="region" aria-label="事项时间轴"
          data-pinned={pinned || undefined}
          onClick={(event) => event.stopPropagation()}
          onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
          <header>
            <strong>{identifier} {hasWaitingDeps && total === 0 ? '等待依赖' : '时间轴'}</strong>
            <span>{events && events.length > 0 ? `${events.length} 条` : hasWaitingDeps ? `${waitingDeps.length || 1} 项前置` : ''}{pinned ? ' · 已常驻' : ''}</span>
          </header>
          {hasWaitingDeps && (
            <div className="pd-timeline-deps">
              <div className="pd-timeline-deps__title">正在等待以下前置依赖完成</div>
              {waitingDeps.length > 0 ? (
                <ul className="pd-timeline-deps__list">
                  {waitingDeps.map((dep) => (
                    <li key={dep.id}>
                      <a href={`#/issue/${encodeURIComponent(dep.id)}`} onClick={(e) => e.stopPropagation()}>
                        <strong>{dep.identifier}</strong>
                        <span className="pd-timeline-deps__state" data-state={dep.state}>{blockerStateLabels[dep.state] ?? dep.state}</span>
                        {dep.title && <span className="pd-timeline-deps__name">{dep.title}</span>}
                      </a>
                    </li>
                  ))}
                </ul>
              ) : (
                <p>{signal?.reason}</p>
              )}
            </div>
          )}
          {error && <p role="alert">{error}</p>}
          {!error && !events && !hasWaitingDeps && <p role="status">读取中…</p>}
          {!error && events?.length === 0 && !hasWaitingDeps && <p>还没有记录。</p>}
          {!error && total > 0 && (
            <>
              <div className="pd-timeline-now"><b>{label}</b>
                <span>{elapsed ? elapsed + ' 分钟前更新' : '刚刚更新'}</span>{hint && <span>{hint}</span>}
              </div>
              <ol>
                {slice.map((items) => {
                  const event = items[0]!;
                  return <li key={event.id}>
                    <time title={formatPatrolDate(event.createdAt)}>{eventTime(event.createdAt)}</time>
                    <details>
                      <summary><strong>{event.action}</strong>{items.length > 1 && <em>×{items.length}</em>}</summary>
                      {items.map(item => <p key={item.id}>{items.length > 1 && formatPatrolDate(item.createdAt) + ' · '}{item.detail}</p>)}
                    </details>
                  </li>;
                })}
              </ol>
              {total > timelinePageSize && <footer>
                <button type="button" disabled={offset >= maxOffset}
                  onClick={() => setOffset(Math.min(maxOffset, offset + timelinePageSize))}>更早</button>
                <span>{total === 0 ? '' : `${offset + 1}–${Math.min(total, offset + timelinePageSize)} / ${total}`}</span>
                <button type="button" disabled={offset === 0} onClick={() => setOffset(0)}>回到最新</button>
              </footer>}
            </>
          )}
        </div>
      )}
    </span>
  );
}

const stats = { all: '全部事项', done: '已完成', active: '处理中', merge: '待合并', wait: '等待中', blocked: '阻塞' };
type Group = keyof typeof stats;
const stages = {
  dependency: '等待依赖', capacity: '等待名额', dispatch: '调度中', executing: '执行中',
  verifying: '验证中', merging: '合并中', retry: '等待自动恢复', repair: '返修中',
};
export type PatrolSignal = {
  stage?: keyof typeof stages;
  reason?: string;
  blockers?: Array<{ id: string; identifier: string; title?: string; state: string }>;
  downstream?: number;
  eta?: string;
  agent?: string;
};
export type PatrolDeviceCapacity = {
  device: string;
  deviceId?: string;
  mode: 'auto' | 'manual';
  used: number;
  limit: number | null;
  reason?: string;
  cpuPercent?: number;
  availableGB?: number;
  adjustedAt?: string;
  stale?: boolean;
};
export type PatrolAgentLoad = {
  agentId: string;
  used: number;
  limit: number | null;
  model?: string;
  device?: string;
  stale?: boolean;
};
export type PatrolDashboardProps = {
  name: string;
  patrol: PatrolSnapshot;
  issues: { issueId: string; identifier: string; title: string; projectName: string; state: string }[];
  agents: Record<string, string>;
  signals?: Readonly<Record<string, PatrolSignal>>;
  capacity?: PatrolDeviceCapacity | PatrolDeviceCapacity[];
  loads?: PatrolAgentLoad[];
  modelLabel: (id?: string) => string;
  error?: string;
  onVerify?: () => Promise<void>;
  onSetEnabled?: (enabled: boolean) => void;
  controlPending?: boolean;
  controlError?: string;
  quota?: PatrolQuotaStatus;
  onRetryQuota?: () => void;
  quotaRetryPending?: boolean;
  quotaRetryError?: string;
  /** 打开配置页；给定后执行中也允许修改并发与执行配置。 */
  onConfigure?: () => void;
  /** 悬停状态时按事项取完整时间轴（从最开始到现在）。 */
  loadTimeline?: (issueId: string) => Promise<PatrolTimelineEvent[]>;
  /** 实时调整并发：团队上限 + 每设备上限（写入后立即生效）。 */
  onUpdateCapacity?: (patch: ManualCapacityPatch) => Promise<void>;
  /** 给轮巡自定义名称。 */
  onRename?: (name: string) => Promise<void>;
  /** TAN-11199：在事项详情直接执行阻塞卡片的推荐动作。 */
  onBlockerAction?: (task: PatrolTask, action: PatrolBlockerAction) => Promise<void>;
  /** TAN-11197：外部深链接传入的初始状态筛选（如 blocked）。 */
  initialFilter?: Group | 'unfinished';
};

type ManualCapacityPatch = { automatic: false; teamLimit: number | null; devices: Record<string, number | null> };

function CapacityEditor({ config, devices, onSave }: {
  config: PatrolSnapshot['settings'];
  devices: Array<{ id: string; label: string }>;
  onSave: (patch: ManualCapacityPatch) => Promise<void>;
}) {
  const capacity = config?.capacity;
  const [team, setTeam] = useState(capacity?.teamLimit === undefined ? '' : String(capacity.teamLimit));
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(
    devices.map(d => [d.id, capacity?.devices?.[d.id] === undefined ? '' : String(capacity.devices?.[d.id])])));
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const save = async (patch: ManualCapacityPatch) => {
    setSaving(true); setNotice('');
    try { await onSave(patch); setNotice('手动并发已生效'); }
    catch { setNotice('保存失败，请重试'); }
    finally { setSaving(false); }
  };
  return <details className="pd-capacity-edit">
    <summary><strong>设置并发</strong></summary>
    {capacity?.automatic && <small>应用后将关闭自动调整，按手动上限运行。</small>}
    <form onSubmit={(event) => {
      event.preventDefault();
      void save({
        automatic: false,
        teamLimit: team === '' ? null : Number(team),
        devices: Object.fromEntries(devices.map(d => [d.id, values[d.id] === undefined || values[d.id] === '' ? null : Number(values[d.id])])),
      });
    }}>
      <label>团队并发上限 <input type="number" min={0} value={team} aria-label="团队并发上限"
        onChange={event => { setNotice(''); setTeam(event.target.value.replace(/[^\d]/g, '')); }} /></label>
      {devices.map(d => <label key={d.id}>{d.label} 并发 <input type="number" min={0} aria-label={d.label + ' 并发'}
        value={values[d.id] ?? ''} onChange={event => { setNotice(''); setValues(current => ({ ...current, [d.id]: event.target.value.replace(/[^\d]/g, '') })); }} /></label>)}
      <button type="submit" className="pd-inline-btn" disabled={saving}>{saving ? '保存中…' : '应用'}</button>
      {notice && <span role="status">{notice}</span>}
    </form>
  </details>;
}

function groupOf(phase: string, stage?: PatrolSignal['stage']): Group {
  if (phase === 'done') return 'done';
  // 自动恢复由队列单独显示，阻塞数仅统计需要介入的事项。
  if (phase === 'blocked') return 'blocked';
  if (stage === 'retry' || stage === 'dependency' || stage === 'capacity') return 'wait';
  if (stage) return 'active';
  if (phase === 'approved') return 'merge';
  return ['working', 'reviewing', 'merged'].includes(phase) ? 'active' : 'wait';
}

function chat(agent: string, session: string) {
  return '#/chat?agent=' + encodeURIComponent(agent) + '&session=' + encodeURIComponent(session);
}

function blockerCategoryLabel(task: PatrolTask) {
  if (task.remoteWait) return '等待远程桥接';
  const blocker = task.blocker;
  if (!blocker) return '阻塞';
  if (blocker.categoryLabel) return blocker.categoryLabel;
  if (blocker.code === 'quota-exhausted' || blocker.code === 'rate-limited') return '额度不足 / 限流';
  if (blocker.code === 'credentials-missing') return '登录 / 鉴权过期';
  if (blocker.code === 'dependency-waiting') return '依赖 / 环境缺失';
  if (blocker.code === 'execution-stalled') return '单轮超时 / 卡死';
  if (/归档/.test(blocker.reason)) return '原平台归档校验';
  if (/\bMCP\b|mcp/i.test(blocker.reason)) return 'MCP 失效';
  if (/基线|baseline/i.test(blocker.reason)) return '基线验证失败';
  if (/merge conflict|合并冲突/i.test(blocker.reason)) return 'Git 合并冲突';
  if (/\b429\b|额度|限流|quota/i.test(blocker.reason)) return '额度不足 / 限流';
  if (/\b401\b|登录|unauthorized/i.test(blocker.reason)) return '登录 / 鉴权过期';
  if (/超时|卡死|timeout/i.test(blocker.reason)) return '单轮超时 / 卡死';
  return '未归类错误';
}

function blockerTone(task: PatrolTask) {
  const label = blockerCategoryLabel(task);
  if (label.includes('额度') || label.includes('登录')) return 'warn';
  if (label.includes('依赖') || label.includes('MCP')) return 'blocked';
  if (label.includes('基线') || label.includes('合并')) return 'merge';
  if (label.includes('超时')) return 'active';
  return 'wait';
}

function DashboardBlocker({ task, busy, error, onAction }: {
  task: PatrolTask; busy: string; error: string;
  onAction?: (task: PatrolTask, action: PatrolBlockerAction) => Promise<void>;
}) {
  const blocker = task.blocker!;
  const [showRaw, setShowRaw] = useState(false);
  const label = blockerCategoryLabel(task);
  const summary = blocker.summary ?? blocker.reason.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? blocker.reason;
  const evidence = blocker.rootCauseEvidence?.length ? blocker.rootCauseEvidence
    : blocker.reason.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-3);
  const actions = (blocker.suggestedActions ?? []).filter((action) => action.kind !== 'form');
  const session = task.resolutionSession ?? (task.sessionId && task.agentId
    ? { id: task.sessionId, agentId: task.agentId } : undefined);
  return <div className="pd-blocker" data-category={blocker.category ?? 'unknown'}>
    <div className="pd-blocker-head">
      <span className="pd-pill" data-tone={blockerTone(task)}>{label}</span>
      <span className="pd-blocker-age">阻塞已 {processingTime(blocker.at)}</span>
    </div>
    <div className="pd-blocker-summary">
      <div className="pd-blocker-label">原因总结</div>
      <p>{summary}</p>
    </div>
    {evidence.length > 0 && <div>
      <div className="pd-blocker-label">关键报错摘录</div>
      <pre className="pd-blocker-evidence">{evidence.join('\n')}</pre>
    </div>}
    <div className="pd-blocker-actions">
      {actions.map((action) => {
        if (action.kind === 'navigate') {
          const href = action.id === 'open-agent-settings'
            ? '#/agents?agent=' + encodeURIComponent(task.agentId ?? '')
            : session ? chat(session.agentId, session.id) : undefined;
          return href ? <a key={action.id} className={action.primary ? 'lw-primary' : 'lw-secondary'} href={href}>{action.label}</a> : null;
        }
        return <button key={action.id} type="button" className={action.primary ? 'lw-primary' : 'lw-secondary'}
          disabled={task.queued || Boolean(busy)} title={action.description}
          onClick={() => {
            if (action.kind === 'details') { setShowRaw(true); return; }
            if (onAction) void onAction(task, action);
          }}>{busy === action.id ? '正在执行…' : action.label}</button>;
      })}
      {!actions.length && session && <a className="lw-secondary" href={chat(session.agentId, session.id)}>打开对应会话</a>}
    </div>
    {error && <p className="lw-error" role="alert">{error}</p>}
    <details className="pd-blocker-raw" open={showRaw} onToggle={(event) => setShowRaw(event.currentTarget.open)}>
      <summary>展开原始技术日志（{blocker.rawLogRef?.lineCount ?? blocker.reason.split(/\r?\n/).length} 行）</summary>
      <pre>{blocker.reason}</pre>
      {blocker.suggestion && <p>{blocker.suggestion}</p>}
    </details>
  </div>;
}

const verificationStages = {
  pending: '等待中', fetch: '核对远端提交', install: '准备依赖', verify: '执行项目验证',
  passed: '通过', failed: '失败', stale: '版本已变化',
};

function VerificationReport({ report }: { report: PatrolFinalVerification }) {
  const running = report.status === 'running';
  const tone = report.status === 'passed' ? 'done' : report.status === 'failed' ? 'blocked' : running ? 'active' : 'wait';
  const elapsed = processingTime(report.startedAt, report.finishedAt ? Date.parse(report.finishedAt) : Date.now());
  return <section className="pd-verification" aria-label="轮巡验证报告" data-tone={tone}>
    <div role="status">
      <strong>{report.status === 'running' ? '正在验证 dev' : '一键验证' + verificationStages[report.status]}</strong>
      <span>{running ? '已运行 ' : '用时 '}{elapsed}</span>
      <span>{formatPatrolDate(report.startedAt)}</span>
    </div>
    {report.error && <p>{report.error}</p>}
    {report.items.map((item, index) => <div key={index}>
      <b>{item.project}</b>
      {item.sha && <code title={item.sha}>dev · {item.sha.slice(0, 8)}</code>}
      {item.command && <code>{item.command}</code>}
      <span>{verificationStages[item.status]}</span>
      {item.cached && <span>复用已通过的验证</span>}
      {item.suiteHits && <span>测试缓存命中 {item.suiteHits}</span>}
      {item.detail && <details>
        <summary>{item.status === 'stale' ? '查看版本变化' : '查看失败原因'}</summary>
        <pre>{item.detail}</pre>
      </details>}
    </div>)}
  </section>;
}

export function PatrolDashboard({ name, onVerify, patrol, issues, agents, signals, capacity, loads, modelLabel, error, onSetEnabled, controlPending, controlError, quota, onRetryQuota, quotaRetryPending, quotaRetryError, onConfigure, onUpdateCapacity, onRename, loadTimeline, onBlockerAction, initialFilter }: PatrolDashboardProps) {
  const queue = useRef<HTMLElement>(null);
  const [filter, setFilter] = useState<Group | 'unfinished'>(initialFilter ?? 'all');
  const [query, setQuery] = useState('');
  const [focus, setFocus] = useState('');
  const [open, setOpen] = useState('');
  const [blockerActionBusy, setBlockerActionBusy] = useState('');
  const [blockerActionError, setBlockerActionError] = useState('');
  const [requesting, setRequesting] = useState(false);
  const [verifyError, setVerifyError] = useState('');
  const verifyLock = useRef(false);
  const verification = patrol.finalVerification;
  const verifying = requesting || verification?.report?.status === 'running';
  const startVerification = async () => {
    if (!onVerify || !verification?.available || verifying || verifyLock.current) return;
    verifyLock.current = true;
    setRequesting(true);
    setVerifyError('');
    try { await onVerify(); }
    catch (cause) { setVerifyError(cause instanceof Error ? cause.message : '无法启动验证，请重试。'); }
    finally { verifyLock.current = false; setRequesting(false); }
  };
  const config = patrol.settings;
  if (!config) return <p role="status">还没有轮巡配置，请先设置自动派单。</p>;
  const tasks = new Map(patrol.tasks.map(t => [t.issueId, t]));
  const rows = issues.filter(i => i.state !== 'canceled').map(issue => {
    const task = tasks.get(issue.issueId);
    const info = signals?.[issue.issueId];
    const phase = task?.phase ?? (issue.state === 'done' ? 'done' : 'unfinished');
    const stage = phase === 'done' ? undefined : task?.automaticRecovery ? 'retry'
      : task?.mergeRepairing ? 'repair' : info?.stage;
    const label = task?.remoteQuestion ? task.remoteQuestion.submitted ? '等待接收回答' : '待你回答'
      : task?.automaticRecovery || task?.remotePending ? patrolTaskStatusLabel(task)
      : phase === 'done' && task?.blocker ? '已完成（收尾异常）'
        : stage ? stages[stage] : task ? patrolTaskStatusLabel(task) : phase === 'done' ? '已完成' : '未轮巡';
    const group = phase === 'blocked' ? 'blocked'
      : task?.automaticRecovery || task?.remotePending || task?.capacityWait ? 'wait'
      : task?.mergeRepairing ? 'active'
      : task?.mergeRepairPending && !stage && phase === 'approved' ? 'wait'
      : groupOf(phase, stage);
    const agent = task?.agentName ?? (task?.agentId ? agents[task.agentId] : undefined) ?? info?.agent;
    return { ...issue, group, label, task, info, agent, phase };
  });
  const counts = { all: rows.length, active: 0, done: 0, merge: 0, wait: 0, blocked: 0 };
  for (const row of rows) counts[row.group]++;
  const pct = counts.all ? Math.round(100 * counts.done / counts.all) : 0;
  const key = rows.filter(r => r.group !== 'done' && (r.info?.downstream ?? 0) > 0)
    .sort((a, b) => b.info!.downstream! - a.info!.downstream!)[0];
  const needle = query.trim().toLowerCase();
  const visible = rows.filter(r => (!focus || focus === r.issueId)
    && (filter === 'all' || (filter === 'unfinished' ? r.group !== 'done' : r.group === filter))
    && [r.identifier, r.title, r.agent, r.projectName].some(value => value?.toLowerCase().includes(needle)));
  const pick = (value: typeof filter, issueId = '') => {
    setFilter(value); setQuery(''); setFocus(issueId); setOpen(issueId);
  };
  const role = (r: { agentId: string; model?: string; effort?: string }) =>
    [agents[r.agentId] ?? r.agentId, modelLabel(r.model), r.effort].filter(Boolean).join(' · ');
  const runBlockerAction = async (task: PatrolTask, action: PatrolBlockerAction) => {
    if (!onBlockerAction) return;
    setBlockerActionError('');
    setBlockerActionBusy(action.id);
    try { await onBlockerAction(task, action); }
    catch (cause) { setBlockerActionError(cause instanceof Error ? cause.message : '操作失败'); }
    finally { setBlockerActionBusy(''); }
  };
  const ids = config.executor.agentIds ?? (config.executor.agentId ? [config.executor.agentId] : []);
  const executors = config.executor.agents ?? ids.map(agentId => ({ ...config.executor, agentId }));
  const reviewer = config.reviewer === 'dispatch' ? config.dispatch : config.reviewer;
  const deviceCapacities = !capacity ? [] : Array.isArray(capacity) ? capacity : [capacity];
  const multiDevice = deviceCapacities.length > 1;
  const status = error ? '同步异常' : !config.enabled ? '已暂停' : !counts.all ? '暂无事项'
    : counts.done === counts.all ? '已完成' : counts.active ? '运行中' : '已启用';
  return <section className="pd" id="patrol-task-details" aria-labelledby="patrol-task-detail-title">
    {error && <p role="alert">刷新失败，保留上次数据。{error}</p>}
    <div className="pd-card">
      <header className="pd-top">
        <h3 id="patrol-task-detail-title">{name}</h3>
        {onRename && <button type="button" className="pd-inline-btn" onClick={() => {
          const next = window.prompt('轮巡名称', name);
          if (next && next.trim() && next.trim() !== name) void onRename(next.trim());
        }}>重命名</button>}
        <span className="pd-pill" data-tone={error ? 'blocked' : config.enabled ? 'done' : 'wait'}>{status}</span>
        <span className="pd-next">{config.enabled && patrol.nextAt ? '下次轮巡 ' + formatPatrolDate(patrol.nextAt) : ''}</span>
        <div className="pd-controls" role="group" aria-label="轮巡控制" aria-busy={Boolean(controlPending)}>
          <button type="button" disabled={!onSetEnabled || controlPending || config.enabled}
            onClick={() => onSetEnabled?.(true)}><i aria-hidden="true" />开始轮巡</button>
          <button type="button" disabled={!onSetEnabled || controlPending || !config.enabled}
            onClick={() => onSetEnabled?.(false)}><i aria-hidden="true" />暂停轮巡</button>
          {onVerify && verification && <button type="button" disabled={!verification.available || verifying || Boolean(error)}
            title={verification.available ? '在隔离工作树验证最新 dev，结果不改变事项状态' : '本轮事项全部完成且有本机交付后可验证'}
            onClick={() => void startVerification()}>
            {verifying ? '验证中…' : '一键验证'}
          </button>}
        </div>
      </header>
      {verifyError && <p className="pd-notice" role="alert">{verifyError}</p>}
      {verification?.report && <VerificationReport report={verification.report} />}
      {controlError && <p className="pd-notice pd-control-error" role="alert">
        {controlError}
        {onSetEnabled && !controlPending && <button type="button" className="pd-inline-btn"
          onClick={() => onSetEnabled(!config.enabled)}>重试</button>}
      </p>}
      {(controlPending || !config.enabled) && <p className="pd-notice" role="status">
        {controlPending ? '正在提交轮巡状态…' : '已暂停新派单，正在执行的会话会继续。'}
      </p>}
      {quota?.allAccountsExhausted ? <div className="pd-quota" role="alert" data-tone="blocked">
        <p>
          <strong>可用账号额度已用完，请充值或更换账号</strong>
          {quota.resetAt && <span> · 预计重置时间 {formatPatrolDate(quota.resetAt)}</span>}
        </p>
        <div className="pd-quota__actions">
          <a href={quota.settingsHref ?? '#/settings/providers'}>账号配置 ↗</a>
          {onRetryQuota && <button type="button" className="pd-inline-btn" disabled={quotaRetryPending}
            onClick={() => onRetryQuota()}>{quotaRetryPending ? '正在重试…' : '充值后重试'}</button>}
        </div>
        {quotaRetryError && <p className="pd-quota__error" role="alert">{quotaRetryError}</p>}
      </div> : quota?.switched ? <p className="pd-notice pd-quota-switch" role="status">
        已切换线路：{quota.switched.line} · {quota.switched.reason}
      </p> : null}
      {Boolean(patrol.baselineRepairs?.length) && <div className="pd-baseline-repair" role="status">
        {patrol.baselineRepairs!.map((item) => (
          <div className="pd-baseline-repair__item" key={`${item.repositoryKey}-${item.base}`}>
            <span className="pd-baseline-repair__dot" aria-hidden="true" />
            <div className="pd-baseline-repair__body">
              <strong>
                正在自动修复 dev 基线 · {item.agentName || agents[item.agentId] || item.agentId}
                （第 {item.attempt}/{item.maxAttempts} 次 · {item.stage === 'verifying' ? '合并验证中' : '修复中'}）
              </strong>
              <span>{item.summary} · 已运行 {processingTime(item.startedAt)} · 修复合入后将自动唤醒待合并事项</span>
            </div>
          </div>
        ))}
      </div>}
      <div className="pd-progress">
        <div role="group" aria-label={'按进度筛选，已完成 ' + pct + '%'}>
          {(['done', 'active', 'merge', 'blocked', 'wait'] as const).map(k =>
            counts[k] > 0 && <button type="button" key={k} data-tone={k} style={{ flex: counts[k] }}
              aria-pressed={filter === k && !focus}
              aria-label={stats[k] + ' ' + counts[k] + ' 项'}
              title={stats[k] + ' · ' + counts[k] + ' 项 · ' + Math.round(100 * counts[k] / rows.length) + '%'}
              onClick={() => {
                pick(filter === k && !focus ? 'all' : k);
                queue.current?.scrollIntoView?.({ block: 'nearest' });
              }} />)}
        </div>
        <button type="button" className="pd-percent" title="查看全部事项" aria-label={'已完成 ' + pct + '%，查看全部事项'}
          onClick={() => pick('all')}>{pct}%</button>
      </div>
      <div className="pd-stats" role="group" aria-label="按状态筛选">
        {(Object.keys(stats) as Group[]).map(k => <button type="button" key={k} data-tone={k}
          aria-pressed={filter === k && !focus} onClick={() => pick(filter === k && !focus ? 'all' : k)}>
          <span>{stats[k]}</span><b>{counts[k]}</b>
        </button>)}
      </div>
      {deviceCapacities.map((item, idx) => <details className="pd-capacity" key={`${item.device}-${idx}`}>
        <summary>
          <strong>设备并发</strong> {item.mode === 'auto' ? '自动' : '手动'} · {item.device}
          <b>{item.stale ? '数据已过期' : item.limit === null ? '上限未知'
            : item.used + ' / ' + item.limit + ' 路'}</b>
          {!item.stale && item.limit === 0 && <span>等待资源</span>}
          {!item.stale && item.limit !== null && item.used > item.limit && <span>暂停新增，等待运行中任务结束</span>}
          {item.reason && <span>{item.reason}</span>}
        </summary>
        <div>{[item.cpuPercent != null && 'CPU ' + item.cpuPercent + '%',
          item.availableGB != null && '可用内存 ' + item.availableGB + ' GB',
          item.adjustedAt && '上次调整 ' + formatPatrolDate(item.adjustedAt)].filter(Boolean).join(' · ') || '暂无采样记录'}</div>
      </details>)}
      {onUpdateCapacity && <CapacityEditor
        key={[config.capacity?.teamLimit, JSON.stringify(config.capacity?.devices ?? {}), deviceCapacities.map(d => d.deviceId).join(',')].join('|')}
        config={config}
        devices={deviceCapacities.map(item => ({ id: item.deviceId ?? item.device, label: item.device }))}
        onSave={onUpdateCapacity} />}
      <div className="pd-columns">
        <section><h4>智能体负载</h4>
          {loads?.length ? loads.map(load => {
            const pctLoad = !load.stale && load.limit != null && load.limit > 0
              ? Math.min(100, 100 * load.used / load.limit) : 0;
            const label = load.stale ? '已过期' : load.limit === null ? load.used + ' / 未知' : load.used + ' / ' + load.limit;
            const tip = [load.device, load.model && modelLabel(load.model)].filter(Boolean).join(' · ') || undefined;
            const agentTitle = agents[load.agentId] ?? load.agentId;
            return <div className="pd-load" key={load.agentId} title={tip}>
              <span>{multiDevice && load.device ? `${agentTitle} · ${load.device}` : agentTitle}</span>
              <i><i style={{ width: pctLoad + '%' }} /></i>
              <small>{label}</small>
            </div>;
          }) : <p>暂无并发数据</p>}
        </section>
        <section><h4>关键事项</h4>
          {key ? <button className="pd-key" type="button" onClick={() => pick('all', key.issueId)}>
            <strong>{key.identifier} {key.title}</strong>
            <span>影响后续 {key.info?.downstream} 项 查看详情 ↗</span>
          </button> : <p>{signals ? '暂无关键依赖' : '暂无依赖数据'}</p>}
        </section>
      </div>
      <details className="pd-roles"><summary>调度与执行配置</summary>
        <div>调度 {role(config.dispatch)}</div>
        <div>执行 {executors.map(role).join('、') || '沿用项目配置'}</div>
        <div>审核 {reviewer ? role(reviewer) : '未启用'}</div>
        {onConfigure && (
          <div className="pd-roles__edit">
            <button type="button" className="lw-secondary" onClick={onConfigure}>修改并发与执行配置</button>
            <small>执行中也可修改，改动只影响后续派单，不会中断正在跑的会话。</small>
          </div>
        )}
      </details>
    </div>
    <section className="pd-card">
      <header ref={queue} className="pd-queue">
        <h4>事项队列 {filter !== 'all' && <span className="pd-selection">{filter === 'unfinished' ? '未完成' : stats[filter]}</span>} <small aria-live="polite">{visible.length} / {counts.all}</small></h4>
        {(focus || query || filter !== 'all') && <button type="button" onClick={() => pick('all')}>清除筛选</button>}
        <input type="search" aria-label="搜索事项或智能体" placeholder="搜索编号、标题或智能体" value={query}
          onChange={e => { setFocus(''); setQuery(e.currentTarget.value); }} />
        <button type="button" aria-pressed={filter === 'unfinished'} onClick={() => pick(filter === 'unfinished' ? 'all' : 'unfinished')}>
          {filter === 'unfinished' ? '显示全部事项' : '仅看未完成'}
        </button>
      </header>
      {!visible.length && <p className="pd-empty">{counts.all ? '没有符合条件的事项' : '轮巡范围内暂无有效事项'}</p>}
      {visible.map(({ issueId, identifier, projectName, title, task, info, label, group, agent }) =>
        <article key={issueId} data-issue={identifier}>
          <button type="button" className="pd-row" aria-expanded={open === issueId}
            onClick={() => setOpen(open === issueId ? '' : issueId)}>
            <span className="pd-id">{identifier}</span>
            <strong>{title}</strong>
            <span className="pd-owner">{agent ?? '—'}</span>
            <TimelinePill label={label} group={group} issueId={issueId} identifier={identifier}
              signal={info} loadTimeline={loadTimeline} />
            <i aria-hidden="true" />
          </button>
          {open === issueId && <div className="pd-detail">
            <strong>{identifier} · {title}</strong>
            <div>{[projectName, agent, task?.model && modelLabel(task.model), task?.effort,
              task?.startedAt && '开始于 ' + formatPatrolDate(task.startedAt),
              info?.eta && '预计剩余 ' + info.eta].filter(Boolean).join(' · ')}</div>
            {info?.reason && <p>{info.reason}</p>}
            {task?.blocker && <DashboardBlocker task={task} busy={blockerActionBusy} error={blockerActionError}
              onAction={onBlockerAction ? runBlockerAction : undefined} />}
            {task?.sessionId && <div>会话 ID {task.sessionId}</div>}
            <IssueRelayTrajectory issueId={issueId} loadTimeline={loadTimeline} />
            <nav>
              <a href={'#/workbench?issue=' + encodeURIComponent(identifier) + (patrol.id ? '&patrolId=' + encodeURIComponent(patrol.id) : '')}>在工作台打开 ↗</a>
              <a href={'#/issues?issue=' + encodeURIComponent(identifier)}>查看事项 ↗</a>
              {task?.sessionId && task.agentId && <a href={chat(task.agentId, task.sessionId)}>打开会话 ↗</a>}
              {task?.resolutionSession && <a href={chat(task.resolutionSession.agentId, task.resolutionSession.id)}>打开阻塞复核会话 ↗</a>}
            </nav>
          </div>}
        </article>)}
    </section>
  </section>;
}
