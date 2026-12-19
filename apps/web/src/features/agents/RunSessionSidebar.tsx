import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import { ApiError, type ApiClient } from '../../lib/api.ts';

/**
 * TAN-11073 (D06)：连接详情旁的会话 / 运行侧栏。
 *
 * 所有内容来自真实 HTTP 接口；断线时先按 lastRunId 查原任务，找不到或欠费只给
 * 明确的恢复入口（重新绑定 / 按原会话续接），不新建同名会话。取消按钮只针对
 * 当前选中的 runId，不影响其它运行。
 */

interface SessionView {
  id: string;
  agentId: string;
  agentName: string;
  platformId: string;
  deviceId: string;
  cwd: string;
  accountRef: string;
  sessionKey: string;
  upstreamSessionId: string | null;
  state: string;
  lastRunId: string | null;
  lastJobId: string | null;
  probeStatus: string;
  probeDetail: string | null;
  capabilities: { model: string; mcp: string; honcho: string };
  originalRun: {
    id: string;
    issueId: string | null;
    state: string;
    exitCode: number | null;
    errorCode: string | null;
    errorMessage: string | null;
    startedAt: string | null;
    finishedAt: string | null;
    workdir: string | null;
  } | null;
  recovery: { kind: string; message: string; actions: string[] };
}

interface HistoryEvent {
  id: string;
  runId: string | null;
  jobId: string | null;
  kind: string;
  detail: unknown;
  createdAt: string;
}

interface RunView {
  id: string;
  issueId: string | null;
  agentId: string;
  state: string;
  exitCode: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  log: string | null;
  diff: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  workdir: string | null;
}

interface RunEventView {
  seq: number;
  type: string;
  payload: unknown;
  at: string;
}

interface ApprovalView {
  id: string;
  runId: string | null;
  action: string;
  target: string;
  reason: string | null;
  status: string;
  expiresAt: string;
}

interface RunSessionSidebarProps {
  client: ApiClient;
  connectionId: string;
  onClose: () => void;
}

function text(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function messageOf(cause: unknown): string {
  if (cause instanceof ApiError) return cause.message;
  return cause instanceof Error ? cause.message : '操作失败，请重试';
}

export function RunSessionSidebar({ client, connectionId, onClose }: RunSessionSidebarProps): ReactElement {
  const closeRef = useRef<HTMLButtonElement>(null);
  const [session, setSession] = useState<SessionView | null>(null);
  const [history, setHistory] = useState<HistoryEvent[]>([]);
  const [runs, setRuns] = useState<RunView[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [runDetail, setRunDetail] = useState<RunView | null>(null);
  const [events, setEvents] = useState<RunEventView[]>([]);
  const [approvals, setApprovals] = useState<ApprovalView[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [rebindOpen, setRebindOpen] = useState(false);
  const [upstreamInput, setUpstreamInput] = useState('');

  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  const loadRun = useCallback(
    async (runId: string): Promise<void> => {
      const [detail, eventBody, approvalBody] = await Promise.all([
        client.get<RunView>(`/api/runs/${encodeURIComponent(runId)}`),
        client.get<{ events?: RunEventView[] }>(`/api/runs/${encodeURIComponent(runId)}/events`),
        client.get<{ items?: ApprovalView[] }>('/api/policy/approvals', { query: { runId } }),
      ]);
      setRunDetail(detail);
      setEvents(eventBody.events ?? []);
      setApprovals(approvalBody.items ?? []);
    },
    [client],
  );

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError('');
    try {
      const [sessionBody, historyBody, runBody] = await Promise.all([
        client.get<SessionView>(`/api/agent-connections/${encodeURIComponent(connectionId)}/session`),
        client.get<{ items?: HistoryEvent[] }>(`/api/agent-connections/${encodeURIComponent(connectionId)}/history`),
        client.get<{ items?: RunView[] }>(`/api/agent-connections/${encodeURIComponent(connectionId)}/runs`),
      ]);
      setSession(sessionBody);
      setHistory(historyBody.items ?? []);
      setRuns(runBody.items ?? []);
      const preferred =
        runBody.items?.find((item) => item.id === sessionBody.lastRunId) ?? runBody.items?.[0] ?? null;
      setSelectedRunId((current) =>
        current && runBody.items?.some((item) => item.id === current) ? current : preferred?.id ?? null,
      );
      if (preferred) await loadRun(preferred.id);
      else {
        setRunDetail(null);
        setEvents([]);
        setApprovals([]);
      }
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setLoading(false);
    }
  }, [client, connectionId, loadRun]);

  useEffect(() => {
    void load();
  }, [load]);

  const act = async (label: string, action: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
      setNotice(`${label}已完成。`);
    } catch (cause) {
      const apiError = cause instanceof ApiError ? cause : null;
      const details = apiError?.body as { error?: { details?: { action?: string } } } | undefined;
      setError(`${label}失败：${messageOf(cause)}`);
      if (details?.error?.details?.action === 'rebind') {
        setRebindOpen(true);
        setNotice('需要先重新绑定原会话 ID；不会新建同名会话。');
      }
    } finally {
      setBusy(false);
    }
  };

  const lookup = (): Promise<void> => act('查找原任务', load);
  const resumeOriginal = (): Promise<void> =>
    act('按原会话续接', async () => {
      await client.post(`/api/agent-connections/${encodeURIComponent(connectionId)}/resume-original`, {});
      await load();
    });
  const rebind = (): Promise<void> =>
    act('重新绑定原会话', async () => {
      await client.post(`/api/agent-connections/${encodeURIComponent(connectionId)}/rebind`, {
        upstreamSessionId: upstreamInput.trim(),
      });
      setUpstreamInput('');
      setRebindOpen(false);
      await load();
    });
  const cancelRun = (runId: string): Promise<void> =>
    act('取消当前运行', async () => {
      await client.post(`/api/runs/${encodeURIComponent(runId)}/cancel`, {});
      await load();
    });
  const decide = (approvalId: string, decision: 'approved' | 'rejected' | 'session_allow'): Promise<void> =>
    act('提交审批', async () => {
      if (!selectedRunId) return;
      await client.post(`/api/runs/${encodeURIComponent(selectedRunId)}/approval`, { decision, approvalId });
      await load();
    });

  // 读取失败时仍保留恢复入口：先查原任务，再显式重绑；不因错误另开会话。
  const recovery = session?.recovery ?? {
    kind: 'run-missing',
    message: `会话详情读取失败（${error || '尚未加载'}）。可重新查询原任务；仍找不到时显式重新绑定原会话，不会新建同名会话。`,
    actions: ['点「查找原任务」重新查询', '仍找不到时重新绑定原会话并指定上游会话 ID'],
  };

  return (
    <aside
      className="d06-rail"
      data-testid="d06-rail"
      role="region"
      aria-label="会话与运行侧栏"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          onClose();
        }
      }}
    >
      <header className="d06-rail-head">
        <div>
          <h2>会话与运行</h2>
          <p className="muted">设备、cwd、会话 ID、回执、审批与日志</p>
        </div>
        <button
          ref={closeRef}
          type="button"
          data-testid="d06-rail-close"
          aria-label="关闭会话与运行侧栏"
          onClick={onClose}
        >
          关闭
        </button>
      </header>

      {loading && <p className="d06-muted" role="status">正在读取会话与原任务…</p>}
      {error && (
        <p className="d06-error" data-testid="d06-rail-error" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="d06-notice" data-testid="d06-notice" role="status" aria-live="polite">
          {notice}
        </p>
      )}

      {!loading && (
        <section className="d06-block" aria-labelledby="d06-recovery-title">
          <h3 id="d06-recovery-title">原任务与恢复</h3>
          <div className="d06-recovery" data-testid="d06-recovery" data-kind={recovery.kind} role="status">
            <strong>{recovery.kind}</strong>
            <p>{recovery.message}</p>
            <ul>
              {recovery.actions.map((action) => (
                <li key={action}>{action}</li>
              ))}
            </ul>
          </div>
          {session?.originalRun && (
            <p className="d06-muted" data-testid="d06-original-run">
              原任务 {session.originalRun.id} · {session.originalRun.state}
              {session.originalRun.errorCode ? ` · ${session.originalRun.errorCode}` : ''}
            </p>
          )}
          <div className="d06-actions">
            <button type="button" data-testid="d06-lookup" disabled={busy} onClick={() => void lookup()}>
              查找原任务
            </button>
            <button
              type="button"
              data-testid="d06-resume"
              disabled={busy}
              aria-describedby="d06-recovery-title"
              onClick={() => void resumeOriginal()}
            >
              按原会话续接
            </button>
            <button
              type="button"
              data-testid="d06-rebind-toggle"
              disabled={busy}
              aria-expanded={rebindOpen}
              aria-controls="d06-rebind-form"
              onClick={() => setRebindOpen((value) => !value)}
            >
              重新绑定原会话
            </button>
            <a href="#/settings/providers" data-testid="d06-quota-link">额度 / 密钥设置</a>
          </div>
          {rebindOpen && (
            <form
              id="d06-rebind-form"
              className="d06-rebind"
              onSubmit={(event) => {
                event.preventDefault();
                void rebind();
              }}
            >
              <label>
                <span>原上游会话 ID</span>
                <input
                  data-testid="d06-rebind-input"
                  value={upstreamInput}
                  onChange={(event) => setUpstreamInput(event.target.value)}
                  placeholder="填写原平台会话 ID"
                  required
                />
              </label>
              <button type="submit" data-testid="d06-rebind-submit" disabled={busy || !upstreamInput.trim()}>
                保存绑定
              </button>
              <span className="d06-muted">仅更新当前连接，找不到时返回错误，不新建会话。</span>
            </form>
          )}
        </section>
      )}

      {session && (
        <>
          <section className="d06-block" aria-labelledby="d06-identity-title">
            <h3 id="d06-identity-title">会话身份</h3>
            <dl className="d06-facts" data-testid="d06-session-facts">
              <div>
                <dt>设备</dt>
                <dd data-testid="d06-identity-device">{session.deviceId || '未记录'}</dd>
              </div>
              <div>
                <dt>cwd</dt>
                <dd data-testid="d06-identity-cwd">{session.cwd || '未记录'}</dd>
              </div>
              <div>
                <dt>会话 ID</dt>
                <dd data-testid="d06-identity-session">{session.sessionKey || '未记录'}</dd>
              </div>
              <div>
                <dt>上游会话 ID</dt>
                <dd data-testid="d06-identity-upstream">{session.upstreamSessionId || '尚未绑定'}</dd>
              </div>
              <div>
                <dt>回执</dt>
                <dd data-testid="d06-identity-receipt">
                  {session.lastRunId ? `run ${session.lastRunId}` : '暂无 run 回执'}
                  {session.lastJobId ? ` · job ${session.lastJobId}` : ''}
                </dd>
              </div>
              <div>
                <dt>平台 / 账号引用</dt>
                <dd>{session.platformId || '未记录'} · {session.accountRef || '未配置'}</dd>
              </div>
              <div>
                <dt>探测</dt>
                <dd>{session.probeStatus}{session.probeDetail ? ` · ${session.probeDetail}` : ''}</dd>
              </div>
              <div>
                <dt>能力</dt>
                <dd>模型 {session.capabilities.model} · MCP {session.capabilities.mcp} · 记忆 {session.capabilities.honcho}</dd>
              </div>
            </dl>
          </section>

          <section className="d06-block" aria-labelledby="d06-runs-title">
            <h3 id="d06-runs-title">运行回执</h3>
            {runs.length === 0 && <p className="d06-muted">该会话尚无运行回执。</p>}
            <ul className="d06-runs" data-testid="d06-runs">
              {runs.map((run) => (
                <li key={run.id}>
                  <button
                    type="button"
                    className={run.id === selectedRunId ? 'is-selected' : undefined}
                    data-testid="d06-run"
                    data-run-id={run.id}
                    aria-current={run.id === selectedRunId ? 'true' : undefined}
                    onClick={() => {
                      setSelectedRunId(run.id);
                      void loadRun(run.id).catch((cause) => setError(messageOf(cause)));
                    }}
                  >
                    <strong>{run.id}</strong>
                    <small>{run.state} · {run.issueId ?? '无事项'}</small>
                  </button>
                </li>
              ))}
            </ul>
          </section>

          {selectedRunId && (
            <section className="d06-block" aria-labelledby="d06-run-detail-title">
              <h3 id="d06-run-detail-title">运行 {selectedRunId}</h3>
              <div className="d06-actions">
                <button
                  type="button"
                  data-testid="d06-run-cancel"
                  data-run-id={selectedRunId}
                  disabled={busy || !['queued', 'running', 'awaiting_approval'].includes(runDetail?.state ?? '')}
                  onClick={() => void cancelRun(selectedRunId)}
                >
                  取消此运行
                </button>
                <button
                  type="button"
                  data-testid="d06-run-log"
                  disabled={busy}
                  onClick={() => {
                    void loadRun(selectedRunId).catch((cause) => setError(messageOf(cause)));
                  }}
                >
                  刷新日志与审批
                </button>
              </div>

              <h4>审批</h4>
              {approvals.length === 0 && <p className="d06-muted">当前运行没有审批单。</p>}
              <ul className="d06-approvals" data-testid="d06-approvals">
                {approvals.map((approval) => (
                  <li key={approval.id}>
                    <span>{approval.action} · {approval.target} · {approval.status}</span>
                    {approval.reason && <small>{approval.reason}</small>}
                    {approval.status === 'pending' && (
                      <span className="d06-actions">
                        <button
                          type="button"
                          data-testid="d06-approve"
                          disabled={busy}
                          onClick={() => void decide(approval.id, 'approved')}
                        >
                          批准
                        </button>
                        <button
                          type="button"
                          data-testid="d06-reject"
                          disabled={busy}
                          onClick={() => void decide(approval.id, 'rejected')}
                        >
                          拒绝
                        </button>
                        <button
                          type="button"
                          data-testid="d06-session-allow"
                          disabled={busy}
                          onClick={() => void decide(approval.id, 'session_allow')}
                        >
                          本次会话允许
                        </button>
                      </span>
                    )}
                  </li>
                ))}
              </ul>

              <h4>运行日志</h4>
              <ol className="d06-events" data-testid="d06-events">
                {events.map((event) => (
                  <li key={event.seq}>
                    <time>{event.at}</time>
                    <strong>{event.type}</strong>
                    <span>{text(event.payload)}</span>
                  </li>
                ))}
              </ol>

              <h4>会话历史</h4>
              <ol className="d06-events" data-testid="d06-history">
                {history.map((event) => (
                  <li key={event.id}>
                    <time>{event.createdAt}</time>
                    <strong>{event.kind}</strong>
                    <span>{text(event.detail)}</span>
                  </li>
                ))}
              </ol>

              <h4>结果</h4>
              <dl className="d06-facts" data-testid="d06-result">
                <div>
                  <dt>状态</dt>
                  <dd>{runDetail?.state ?? '—'}</dd>
                </div>
                <div>
                  <dt>退出码</dt>
                  <dd>{runDetail?.exitCode ?? '—'}</dd>
                </div>
                <div>
                  <dt>错误</dt>
                  <dd>{runDetail?.errorCode ? `${runDetail.errorCode} ${runDetail.errorMessage ?? ''}` : '—'}</dd>
                </div>
                <div>
                  <dt>日志</dt>
                  <dd>{runDetail?.log ? runDetail.log.slice(0, 1200) : '暂无日志内容'}</dd>
                </div>
                <div>
                  <dt>变更</dt>
                  <dd>{runDetail?.diff ? '有变更（已在运行详情中提供）' : '无变更'}</dd>
                </div>
              </dl>
            </section>
          )}
        </>
      )}
    </aside>
  );
}
