import { useRef, useState, type FormEvent } from 'react';
import { RemoteQuestionCard, type RemoteAnswer } from '../chat/RemoteQuestionCard.tsx';
import {
  formatPatrolDate, processingTime,
  type PatrolBlockerAction, type PatrolQuotaStatus, type PatrolTask,
} from './patrol-api.ts';

const errorText = (error: unknown) => error instanceof Error ? error.message : '操作失败';

export type BlockerSubmit = (id: string, text: string, files: File[], archiveConfirmed: boolean) => Promise<void>;
export type BlockerActionRun = (task: PatrolTask, action: PatrolBlockerAction) => Promise<void>;
export type BlockerLogEvent = { id: number; action: string; detail: string; createdAt: string };

const CATEGORY_LABELS: Record<string, string> = {
  quota_exceeded: '额度不足 / 限流',
  dependency_missing: '依赖 / 环境缺失',
  auth_expired: '登录 / 鉴权过期',
  baseline_failure: '基线验证失败',
  merge_conflict: 'Git 合并冲突',
  turn_timeout: '单轮超时 / 卡死',
  mcp_disconnected: 'MCP 失效',
  git_repository: 'Git 仓库异常',
  archive_verify: '原平台归档校验',
  unknown: '未归类错误',
};

/** 兼容旧 PC 回传：没有 category 时按原因码/关键词做一次轻量兜底。 */
function inferCategory(blocker: NonNullable<PatrolTask['blocker']>) {
  if (blocker.category && CATEGORY_LABELS[blocker.category]) return blocker.category;
  if (blocker.code === 'quota-exhausted' || blocker.code === 'rate-limited') return 'quota_exceeded';
  if (blocker.code === 'credentials-missing') return 'auth_expired';
  if (blocker.code === 'dependency-waiting') return 'dependency_missing';
  if (blocker.code === 'execution-stalled' || blocker.code === 'session-interrupted') return 'turn_timeout';
  const reason = blocker.reason;
  if (/归档/.test(reason)) return 'archive_verify';
  if (/\bMCP\b|mcp/i.test(reason)) return 'mcp_disconnected';
  if (/\b401\b|未登录|登录.{0,8}(?:过期|失效)|unauthorized/i.test(reason)) return 'auth_expired';
  if (/\b429\b|quota|额度|限流|rate[ _-]?limit/i.test(reason)) return 'quota_exceeded';
  if (/merge conflict|合并冲突|CONFLICT \(content\)/i.test(reason)) return 'merge_conflict';
  if (/基线|baseline/i.test(reason)) return 'baseline_failure';
  if (/cannot find module|command not found|依赖.{0,8}(?:缺失|失败)|ENOENT/i.test(reason)) return 'dependency_missing';
  if (/超时|卡死|timeout|timed out|无进展/i.test(reason)) return 'turn_timeout';
  return 'unknown';
}

function categoryTone(category: string) {
  if (category === 'quota_exceeded' || category === 'auth_expired') return 'warn';
  if (category === 'dependency_missing' || category === 'mcp_disconnected') return 'blocked';
  if (category === 'baseline_failure' || category === 'merge_conflict') return 'merge';
  if (category === 'turn_timeout') return 'active';
  return 'wait';
}

function fallbackEvidence(reason: string) {
  const lines = reason.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.slice(-3).map((line) => line.length > 320 ? line.slice(0, 319) + '…' : line);
}

function fallbackActions(category: string): PatrolBlockerAction[] {
  const primary = category === 'quota_exceeded' ? { id: 'switch-model', label: '切换备用模型并立即重试' }
    : category === 'dependency_missing' ? { id: 'show-dependency', label: '查看缺失依赖与修复命令', kind: 'details' as const }
      : category === 'auth_expired' ? { id: 'open-agent-settings', label: '前往智能体重新登录', kind: 'navigate' as const }
        : category === 'baseline_failure' ? { id: 'repair-baseline', label: '一键派单修复基线' }
          : category === 'merge_conflict' ? { id: 'repair-merge', label: '派发冲突修复任务' }
            : category === 'mcp_disconnected' ? { id: 'reconnect-mcp', label: '重连 MCP 并恢复' }
              : { id: 'retry', label: category === 'turn_timeout' ? '续接会话继续执行' : '重试当前阶段' };
  return [
    { ...primary, kind: ('kind' in primary ? primary.kind : 'recovery') as PatrolBlockerAction['kind'], primary: true },
    { id: 'open-session', label: '打开对应会话', kind: 'navigate' },
    ...(category === 'archive_verify' ? [{ id: 'form', label: '填写归档确认说明', kind: 'form' as const }] : []),
  ];
}

function sessionHref(task: PatrolTask) {
  const session = task.resolutionSession ?? (task.sessionId && task.agentId
    ? { id: task.sessionId, agentId: task.agentId } : undefined);
  return session ? '#/chat?agent=' + encodeURIComponent(session.agentId) + '&session=' + encodeURIComponent(session.id) : undefined;
}

function actionHref(task: PatrolTask, action: PatrolBlockerAction) {
  if (action.id === 'open-session') return sessionHref(task);
  if (action.id === 'open-agent-settings') return '#/agents?agent=' + encodeURIComponent(task.agentId ?? '');
  return undefined;
}

function BlockerRow({ task, submit, onAction, loadLog }: {
  task: PatrolTask;
  submit: BlockerSubmit;
  onAction?: BlockerActionRun;
  loadLog?: (issueId: string) => Promise<BlockerLogEvent[]>;
}) {
  const blocker = task.blocker!;
  const [text, setText] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [actionBusy, setActionBusy] = useState('');
  const [actionError, setActionError] = useState('');
  const [archiveConfirmed, setArchiveConfirmed] = useState(false);
  const [error, setError] = useState('');
  const [logEvents, setLogEvents] = useState<BlockerLogEvent[] | null>(null);
  const [logError, setLogError] = useState('');
  const [logLoading, setLogLoading] = useState(false);
  const manualRef = useRef<HTMLDetailsElement>(null);
  const logRef = useRef<HTMLDetailsElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const category = inferCategory(blocker);
  const categoryLabel = task.remoteWait ? '等待远程桥接' : blocker.categoryLabel ?? CATEGORY_LABELS[category] ?? '未归类错误';
  const summary = task.remoteWait ?? blocker.summary ?? blocker.reason.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? blocker.reason;
  const evidence = blocker.rootCauseEvidence?.length ? blocker.rootCauseEvidence : fallbackEvidence(blocker.reason);
  const actions = blocker.suggestedActions?.length ? blocker.suggestedActions : fallbackActions(category);
  const receipt = task.resolutionReceipt;
  const session = task.resolutionSession;
  const receiptStatus = receipt?.failure ? '处理失败' : task.queued
    ? receipt?.receivedAt ? '调度智能体已接收' : '处理说明已入队'
    : receipt?.completedAt ? '调度复核已完成' : '等待处理';
  const disabled = busy || task.queued;

  const loadRawLog = () => {
    if (!loadLog || logEvents || logLoading) return;
    setLogLoading(true);
    setLogError('');
    void loadLog(task.issueId)
      .then((events) => setLogEvents([...events].reverse()))
      .catch(() => setLogError('原始日志读取失败，下方已保留阻塞时的报错快照。'))
      .finally(() => setLogLoading(false));
  };

  const revealLog = () => {
    if (logRef.current && !logRef.current.open) logRef.current.open = true;
    loadRawLog();
    logRef.current?.scrollIntoView?.({ block: 'nearest' });
  };

  const revealForm = () => {
    if (manualRef.current && !manualRef.current.open) manualRef.current.open = true;
    manualRef.current?.scrollIntoView?.({ block: 'nearest' });
    window.setTimeout(() => textareaRef.current?.focus(), 0);
  };

  const send = async (event: FormEvent) => {
    event.preventDefault();
    setError('');
    setBusy(true);
    try {
      await submit(task.issueId, text.trim(), files, Boolean(blocker.manualArchive && archiveConfirmed));
      setText(''); setFiles([]); setArchiveConfirmed(false);
    }
    catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  };

  const run = async (action: PatrolBlockerAction) => {
    if (action.kind === 'details') { revealLog(); return; }
    if (action.kind === 'form') { revealForm(); return; }
    const href = actionHref(task, action);
    if (action.kind === 'navigate') {
      if (href) window.location.hash = href;
      return;
    }
    if (!onAction) return;
    setActionError('');
    setActionBusy(action.id);
    try { await onAction(task, action); }
    catch (cause) { setActionError(errorText(cause)); }
    finally { setActionBusy(''); }
  };

  const rawLog = [blocker.reason,
    task.recovery?.last?.summary && task.recovery.last.summary !== blocker.reason
      ? `最近一次失败：${task.recovery.last.summary}` : ''].filter(Boolean).join('\n\n');
  const lineCount = blocker.rawLogRef?.lineCount ?? rawLog.split(/\r?\n/).length;

  return <article className="patrol__blocker" data-category={category}>
    <header className="patrol__blocker-head">
      <span className="patrol__blocker-category" data-tone={categoryTone(category)}>{categoryLabel}</span>
      <strong className="patrol__blocker-id">{task.identifier}</strong>
      <strong className="patrol__blocker-title">{task.title}</strong>
      <span className="patrol__blocker-meta">
        阻塞已 {processingTime(blocker.at)} · {task.projectName} · {receiptStatus}
      </span>
    </header>

    <div className="patrol__blocker-summary">
      <div className="patrol__blocker-label">原因总结</div>
      <p>{summary}</p>
      {blocker.suggestion && <p className="patrol__blocker-suggestion">{blocker.suggestion}</p>}
    </div>

    {evidence.length > 0 && <div className="patrol__blocker-evidence-wrap">
      <div className="patrol__blocker-label">关键报错摘录</div>
      <pre className="patrol__blocker-evidence" aria-label="关键报错摘录">{evidence.join('\n')}</pre>
    </div>}

    <div className="patrol__blocker-actions" role="group" aria-label="推荐解决方案">
      {actions.filter(action => action.kind !== 'form').map((action) => {
        const href = actionHref(task, action);
        const label = actionBusy === action.id ? '正在执行…' : action.label;
        if (action.kind === 'navigate') {
          return href ? <a key={action.id} className={'patrol__blocker-action' + (action.primary ? ' is-primary' : '')}
            href={href}>{action.label}</a> : null;
        }
        return <button key={action.id} type="button"
          className={'patrol__blocker-action' + (action.primary ? ' is-primary' : '')}
          disabled={action.kind === 'recovery' && (disabled || Boolean(actionBusy))}
          onClick={() => void run(action)}
          title={action.description}>{label}</button>;
      })}
      {session && !actions.some((action) => action.id === 'open-session') &&
        <a className="patrol__blocker-action" href={sessionHref(task)}>打开阻塞复核会话</a>}
      <button type="button" className="patrol__blocker-action" onClick={revealForm}
        disabled={disabled}>填写人工处理说明</button>
    </div>
    {actionError && <p className="lw-error" role="alert">{actionError}</p>}
    {receipt?.failure && <p className="lw-error" role="alert">{receipt.failure}</p>}

    <div className="patrol__blocker-details">
      <details ref={logRef} onToggle={(event) => { if (event.currentTarget.open) loadRawLog(); }}>
        <summary>展开原始技术日志（{lineCount} 行）</summary>
        <pre className="patrol__blocker-log-content">{rawLog}</pre>
        {logLoading && <p className="lw-muted" role="status">正在读取相关日志…</p>}
        {logError && <p className="lw-error" role="alert">{logError}</p>}
        {logEvents?.length ? <div className="patrol__blocker-log-events">
          <div className="patrol__blocker-label">轮巡时间轴</div>
          {logEvents.map((event) => <div key={event.id} className="patrol__blocker-log-event">
            <time>{formatPatrolDate(event.createdAt)}</time>
            <strong>{event.action}</strong>
            <span>{event.detail}</span>
          </div>)}
        </div> : null}
      </details>

      <details ref={manualRef}>
        <summary>填写人工处理说明 / 上传截图提交调度智能体</summary>
        <form onSubmit={(event) => void send(event)} className="patrol__resolution">
          <label>处理说明<textarea ref={textareaRef} rows={3} value={text} maxLength={8000} disabled={disabled}
            placeholder="说明已做的操作和验证结果" onChange={(event) => setText(event.target.value)} /></label>
          <label>图片或文档<input type="file" multiple aria-label={task.identifier + '处理附件'}
            accept="image/png,image/jpeg,image/webp,image/gif,.md,.txt,.pdf,.docx,.json,.csv"
            disabled={disabled} onChange={(event) => {
              setError('');
              const next = Array.from(event.target.files ?? []);
              if (next.length > 4 || next.some((file) => file.size > 5 * 1024 * 1024)) {
                setFiles([]); event.target.value = ''; setError('最多 4 个文件，每个不超过 5 MB。'); return;
              }
              setFiles(next);
            }} /></label>
          {error && <p className="lw-error" role="alert">{error}</p>}
          {blocker.manualArchive && <label className="patrol__check"><input type="checkbox" checked={archiveConfirmed}
            disabled={disabled} onChange={(event) => setArchiveConfirmed(event.target.checked)} />已在原平台归档</label>}
          <button className="lw-primary" type="submit" disabled={disabled || (!text.trim() && !files.length)}>
            {task.queued ? receiptStatus : busy ? '正在提交…' : receipt?.failure ? '重新发送给调度智能体' : '发送给调度智能体'}</button>
        </form>
      </details>
    </div>
  </article>;
}

export function PatrolBlockers({ tasks, submit, onAnswer, onAction, loadLog, loading, quota, onRetryQuota, quotaRetryPending, quotaRetryError }: {
  onAnswer?: (task: PatrolTask, answer: RemoteAnswer) => Promise<void>;
  tasks: PatrolTask[];
  submit: BlockerSubmit;
  onAction?: BlockerActionRun;
  loadLog?: (issueId: string) => Promise<BlockerLogEvent[]>;
  loading?: boolean;
  quota?: PatrolQuotaStatus;
  onRetryQuota?: () => void;
  quotaRetryPending?: boolean;
  quotaRetryError?: string;
}) {
  const blockers = tasks.filter(task => Boolean(task.blocker));
  if (!blockers.length && !quota?.allAccountsExhausted && !loading) return null;
  return <section className="lw-card patrol__panel patrol__blockers">
    <div className="patrol__header"><h2>阻塞智能归因 <span>{blockers.length}</span></h2></div>
    <p className="lw-muted patrol__blockers-hint">以下事项遇到阻塞（含自动恢复中），可随时人工介入或一键修复。</p>
    {quota?.allAccountsExhausted && <div className="patrol__quota-alert" role="alert">
      <p>
        <strong>可用账号额度已用完，请充值或更换账号</strong>
        {quota.resetAt && <span> · 预计重置时间 {formatPatrolDate(quota.resetAt)}</span>}
      </p>
      <div className="patrol__quota-actions">
        <a href={quota.settingsHref ?? '#/settings/providers'}>账号配置 ↗</a>
        {onRetryQuota && <button type="button" className="lw-secondary" disabled={quotaRetryPending}
          onClick={() => onRetryQuota()}>{quotaRetryPending ? '正在重试…' : '充值后重试'}</button>}
      </div>
      {quotaRetryError && <p className="lw-error" role="alert">{quotaRetryError}</p>}
    </div>}
    {loading ? <p className="lw-muted" role="status">正在读取阻塞…</p>
      : blockers.length ? blockers.map((task) => task.remoteQuestion && onAnswer
        ? <RemoteQuestionCard key={task.remoteQuestion.id} question={task.remoteQuestion}
          title={task.identifier + ' · ' + task.title} submit={answer => onAnswer(task, answer)} />
        : <BlockerRow key={task.issueId} task={task} submit={submit}
        onAction={onAction} loadLog={loadLog} />)
        : <p className="lw-muted">当前没有阻塞。</p>}
  </section>;
}
