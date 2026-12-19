import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import { LiveElapsed } from '../../components/LiveElapsed.tsx';
import { createSessionApiClient } from '../auth/session.ts';
import {
  patrolPath,
  watchPatrolStateChange,
  type PatrolSnapshot,
} from '../automation/patrol-api.ts';
import { workbenchHref } from '../navigation/routes.ts';
import {
  aggregateGlobalOverview,
  readOverviewCollapsed,
  writeOverviewCollapsed,
  type OverviewPatrolItem,
  type ProjectOverviewCard,
  type ScopedPatrolIssue,
} from './workbench-model.ts';

export interface GlobalRunOverviewProps {
  /** 可选团队上下文：存在时用于默认跳转参数，总览本身聚合所有可见运行项目。 */
  teamId?: string | null;
  /** 可选测试注入跳转回调。 */
  onNavigate?: (hash: string) => void;
}

function safeStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function navigateHash(hash: string, onNavigate?: (hash: string) => void): void {
  if (onNavigate) onNavigate(hash);
  else window.location.hash = hash;
}

function nextPollLabel(nextAt: number | null, now: number): string {
  if (nextAt === null) return '';
  const diffSec = Math.max(0, Math.ceil((nextAt - now) / 1000));
  if (diffSec === 0) return '即将巡检';
  if (diffSec < 60) return `下次巡检 ${diffSec}s`;
  return `下次巡检 ${Math.ceil(diffSec / 60)}m`;
}

function LivePollCountdown({ nextAt }: { nextAt: number }): ReactElement {
  // startedAt=0 时 LiveElapsed 计算出的 elapsedMs 即当前 epoch 毫秒，可直接用于倒计时。
  return <LiveElapsed startedAt={0} format={(elapsedMs) => nextPollLabel(nextAt, elapsedMs)} />;
}

function automationBlockerHref(card?: ProjectOverviewCard): string {
  const params = new URLSearchParams();
  params.set('filter', 'blocked');
  if (card?.teamId) params.set('teamId', card.teamId);
  if (card?.patrolId) params.set('patrolId', card.patrolId);
  if (card?.projectId) params.set('projectId', card.projectId);
  return `#/automation?${params.toString()}`;
}

export function GlobalRunOverview({ teamId, onNavigate }: GlobalRunOverviewProps): ReactElement {
  const [collapsed, setCollapsed] = useState<boolean>(() => readOverviewCollapsed(safeStorage()));
  const [patrols, setPatrols] = useState<OverviewPatrolItem[]>([]);
  const [snapshots, setSnapshots] = useState<Record<string, PatrolSnapshot>>({});
  const [scopedIssues, setScopedIssues] = useState<Record<string, ScopedPatrolIssue[]>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [reloadSeq, setReloadSeq] = useState(0);

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      writeOverviewCollapsed(safeStorage(), next);
      return next;
    });
  };

  const loadOverview = useCallback(async (signal?: AbortSignal) => {
    const client = createSessionApiClient(teamId ?? null, { onError: () => {} });
    try {
      const listRes = await client.get<{ items?: OverviewPatrolItem[] }>('/api/automation/patrol', { signal });
      if (signal?.aborted) return;
      const items = listRes.items ?? [];
      setPatrols(items);
      setError('');

      // 优先拉取启用中轮巡，无启用时拉取最近 4 条作为最近活跃进度展示
      const targets = items.filter((item) => item.enabled);
      const toFetch = (targets.length > 0 ? targets : items).slice(0, 6);

      if (toFetch.length === 0) {
        setSnapshots({});
        setScopedIssues({});
        return;
      }

      const details = await Promise.all(
        toFetch.map(async (patrol) => {
          const teamClient = createSessionApiClient(patrol.teamId, { onError: () => {} });
          const path = patrolPath(patrol.id);
          const [snap, scope] = await Promise.all([
            teamClient.get<PatrolSnapshot>(path, { signal }).catch(() => null),
            teamClient.get<{ items?: ScopedPatrolIssue[] }>(`${path}/scope`, { signal }).catch(() => null),
          ]);
          return { id: patrol.id, snap, scopeItems: scope?.items };
        }),
      );
      if (signal?.aborted) return;
      const nextSnaps: Record<string, PatrolSnapshot> = {};
      const nextScoped: Record<string, ScopedPatrolIssue[]> = {};
      for (const entry of details) {
        if (entry.snap) nextSnaps[entry.id] = entry.snap;
        if (entry.scopeItems) nextScoped[entry.id] = entry.scopeItems;
      }
      setSnapshots(nextSnaps);
      setScopedIssues(nextScoped);
    } catch (cause) {
      if (!signal?.aborted) {
        const msg = cause instanceof Error ? cause.message : '无法加载全局运行总览';
        setError(msg);
      }
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [teamId]);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      if (!document.hidden) {
        await loadOverview(controller.signal);
      }
      if (!controller.signal.aborted) {
        timer = setTimeout(() => void poll(), 5000);
      }
    };
    void poll();
    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [loadOverview, reloadSeq]);

  useEffect(() => watchPatrolStateChange(() => {
    setReloadSeq((s) => s + 1);
  }), []);

  const summary = useMemo(
    () => aggregateGlobalOverview(patrols, snapshots, scopedIssues),
    [patrols, snapshots, scopedIssues],
  );

  const firstBlockedCard = summary.projects.find((p) => p.blocked > 0);

  return (
    <section
      className={`overview-card${collapsed ? ' is-collapsed' : ''}`}
      data-testid="global-run-overview"
      aria-label="全局运行总览"
    >
      <div className="overview-head">
        <div className="wb-row">
          <h2>全局运行总览</h2>
          {summary.runningPatrolCount > 0 ? (
            <span className="wb-pill is-pulse" data-tone="active">
              {summary.runningPatrolCount} 个轮巡运行中
            </span>
          ) : (
            <span className="wb-pill" data-tone="wait">
              当前无运行中的自动轮巡
            </span>
          )}
          <span className="wb-pill no-dot" data-tone="wait">
            设备并发 {summary.totalSlots != null ? `${summary.usedSlots} / ${summary.totalSlots}` : summary.usedSlots} 路
          </span>
          {summary.mergeCount > 0 && (
            <span className="wb-pill" data-tone="merge">
              待合并 {summary.mergeCount}
            </span>
          )}
          {summary.blockedCount > 0 && (
            <button
              type="button"
              className="wb-pill is-clickable"
              data-tone="blocked"
              data-testid="overview-blocked-jump"
              onClick={() => navigateHash(automationBlockerHref(firstBlockedCard), onNavigate)}
            >
              阻塞 {summary.blockedCount} · 点击处理 ↗
            </button>
          )}
        </div>

        <div className="wb-row">
          {summary.nextAt !== null && !collapsed && (
            <span style={{ fontSize: 12, color: 'var(--muted)' }}>
              {summary.runningPatrolCount > 0
                ? <LivePollCountdown nextAt={summary.nextAt} />
                : nextPollLabel(summary.nextAt, Date.now())}
            </span>
          )}
          <button
            type="button"
            className="wb-btn wb-btn-sm"
            data-testid="overview-toggle"
            aria-expanded={!collapsed}
            onClick={toggleCollapsed}
          >
            {collapsed ? '展开总览' : '收起总览'}
          </button>
          <a
            className="wb-btn wb-btn-sm wb-btn-primary"
            href={workbenchHref({ teamId: teamId ?? undefined })}
            data-testid="overview-open-workbench"
          >
            打开执行工作台 →
          </a>
        </div>
      </div>

      {!collapsed && (
        <div className="overview-body">
          {loading && patrols.length === 0 ? (
            <div className="overview-skeleton-grid" role="status" aria-label="正在加载全局运行总览">
              <div className="overview-skeleton-card" />
              <div className="overview-skeleton-card" />
            </div>
          ) : error && patrols.length === 0 ? (
            <div className="wb-error-box" role="alert">
              <span>{error}</span>
              <div>
                <button type="button" className="wb-btn wb-btn-sm" onClick={() => setReloadSeq((s) => s + 1)}>
                  重试
                </button>
              </div>
            </div>
          ) : summary.projects.length === 0 ? (
            <div className="overview-empty-strip" data-testid="overview-empty">
              <span>当前无运行中的自动轮巡 · 配置轮巡后可在这里直览各项目进度与阻塞状态</span>
              <a className="wb-btn wb-btn-sm wb-btn-primary" href="#/automation">
                发起轮巡
              </a>
            </div>
          ) : (
            <>
              {summary.runningPatrolCount === 0 && (
                <div className="overview-empty-strip" style={{ marginBottom: 10 }}>
                  <span>当前无运行中的自动轮巡 · 展示最近活跃项目进度</span>
                  <a className="wb-btn wb-btn-sm" href="#/automation">
                    发起轮巡
                  </a>
                </div>
              )}
              <div className="overview-grid">
                {summary.projects.map((card) => {
                  const pct = (n: number) => (card.total > 0 ? `${(n / card.total) * 100}%` : '0%');
                  const targetWorkbench = workbenchHref({
                    teamId: card.teamId || undefined,
                    patrolId: card.patrolId || undefined,
                    projectId: card.projectId || undefined,
                  });
                  return (
                    <div
                      key={card.key}
                      className="overview-proj-card"
                      role="button"
                      tabIndex={0}
                      data-testid={`overview-project-${card.projectId || card.patrolId}`}
                      onClick={() => navigateHash(targetWorkbench, onNavigate)}
                      onKeyDown={(event) => {
                        if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
                          event.preventDefault();
                          navigateHash(targetWorkbench, onNavigate);
                        }
                      }}
                    >
                      <div className="wb-row">
                        <strong className="overview-proj-title">{card.projectName}</strong>
                        <span className="overview-proj-sub">{card.patrolName}</span>
                        <span
                          className={`wb-pill wb-spacer${card.enabled ? ' is-pulse' : ''}`}
                          data-tone={card.enabled ? 'active' : card.done === card.total && card.total > 0 ? 'done' : 'wait'}
                        >
                          {card.enabled ? '运行中' : card.done === card.total && card.total > 0 ? '已完成' : '已暂停'}
                        </span>
                      </div>

                      <div className="wb-row" style={{ gap: 10, flexWrap: 'nowrap' }}>
                        <div className="overview-seg-bar" aria-label={`进度 ${card.percent}%`}>
                          {card.done > 0 && <span className="c-done" style={{ width: pct(card.done) }} />}
                          {card.merge > 0 && <span className="c-merge" style={{ width: pct(card.merge) }} />}
                          {card.active > 0 && <span className="c-active" style={{ width: pct(card.active) }} />}
                          {card.blocked > 0 && <span className="c-blocked" style={{ width: pct(card.blocked) }} />}
                          {card.wait > 0 && <span className="c-wait" style={{ width: pct(card.wait) }} />}
                        </div>
                        <strong className="mono" style={{ fontSize: 12.5 }}>
                          {card.percent}%
                        </strong>
                      </div>

                      <div className="overview-proj-meta">
                        <span>
                          已完成 <strong style={{ color: 'var(--success)' }}>{card.done}</strong>/{card.total}
                        </span>
                        <span>
                          执行中 <strong style={{ color: 'var(--pd-blue)' }}>{card.active}</strong>
                        </span>
                        <span>
                          待合并 <strong style={{ color: 'var(--pd-purple)' }}>{card.merge}</strong>
                        </span>
                        {card.blocked > 0 ? (
                          <button
                            type="button"
                            className="wb-pill is-clickable"
                            data-tone="blocked"
                            style={{ padding: '1px 7px', fontSize: 11 }}
                            onClick={(event) => {
                              event.stopPropagation();
                              navigateHash(automationBlockerHref(card), onNavigate);
                            }}
                          >
                            阻塞 {card.blocked}
                          </button>
                        ) : (
                          <span>
                            阻塞 <strong>0</strong>
                          </span>
                        )}
                        <span className="wb-spacer" style={{ color: 'var(--pd-blue)', fontWeight: 600 }}>
                          进入工作台 →
                        </span>
                      </div>

                      <div className="overview-proj-agents">
                        {card.activeAgents.length > 0 ? (
                          <>
                            活跃智能体：
                            {card.activeAgents
                              .slice(0, 3)
                              .map((a, index) => (
                                <span key={`${a.issueId}:${a.agentId}:${index}`}>
                                  {index > 0 ? ' · ' : null}
                                  {a.agentName} ({a.identifier}
                                  {a.startedAt ? (
                                    <>
                                      {' · '}
                                      <LiveElapsed startedAt={a.startedAt} />
                                    </>
                                  ) : null}
                                  )
                                </span>
                              ))}
                          </>
                        ) : (
                          '暂无运行中的智能体'
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}
