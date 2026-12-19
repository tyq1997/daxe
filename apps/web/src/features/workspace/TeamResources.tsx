/** TAN-11006：团队主页文档与资源面板。 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ApiError } from '../../lib/api.ts';
import {
  createTeamResourcesApi,
  createWorkspaceApiClient,
  groupResources,
  resourceHref,
  resourceKindLabel,
  type CreateResourceInput,
  type ResourceCandidate,
  type TeamResource,
  type UpdateResourceInput,
} from './resources-api.ts';

function messageOf(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  return error instanceof Error ? error.message : '操作失败';
}

export interface TeamResourcesState {
  items: TeamResource[];
  loading: boolean;
  error: string;
  reload(): Promise<void>;
  add(input: CreateResourceInput): Promise<TeamResource>;
  update(resourceId: string, input: UpdateResourceInput): Promise<TeamResource>;
  remove(resourceId: string): Promise<void>;
  search(query: string, limit?: number): Promise<ResourceCandidate[]>;
}

export function useTeamResources(teamId: string | null): TeamResourcesState {
  const [items, setItems] = useState<TeamResource[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const api = useMemo(() => createTeamResourcesApi(createWorkspaceApiClient()), []);

  const reload = useCallback(async () => {
    if (!teamId) {
      setItems([]);
      setError('');
      return;
    }
    setLoading(true);
    setError('');
    try {
      setItems(await api.list(teamId));
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setLoading(false);
    }
  }, [api, teamId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const add = useCallback(
    async (input: CreateResourceInput) => {
      if (!teamId) throw new Error('请先选择团队');
      const item = await api.add(teamId, input);
      setItems((current) => [...current, item]);
      return item;
    },
    [api, teamId],
  );

  const update = useCallback(
    async (resourceId: string, input: UpdateResourceInput) => {
      if (!teamId) throw new Error('请先选择团队');
      const item = await api.update(teamId, resourceId, input);
      setItems((current) => current.map((row) => (row.id === item.id ? item : row)));
      return item;
    },
    [api, teamId],
  );

  const remove = useCallback(
    async (resourceId: string) => {
      if (!teamId) throw new Error('请先选择团队');
      await api.remove(teamId, resourceId);
      setItems((current) => current.filter((row) => row.id !== resourceId));
    },
    [api, teamId],
  );

  const search = useCallback(
    (query: string, limit = 20) => (teamId ? api.search(teamId, query, limit) : Promise.resolve([] as ResourceCandidate[])),
    [api, teamId],
  );

  return { items, loading, error, reload, add, update, remove, search };
}

type AddMode = 'kb' | 'project' | 'link';

export function TeamResourcesPanel({ teamId, state }: { teamId: string | null; state: TeamResourcesState }): JSX.Element {
  const [showAdd, setShowAdd] = useState(false);
  const [mode, setMode] = useState<AddMode>('kb');
  const [query, setQuery] = useState('');
  const [candidates, setCandidates] = useState<ResourceCandidate[]>([]);
  const [candidateLoading, setCandidateLoading] = useState(false);
  const [linkUrl, setLinkUrl] = useState('');
  const [linkTitle, setLinkTitle] = useState('');
  const [group, setGroup] = useState('资源');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');

  useEffect(() => {
    if (!showAdd || mode === 'link' || !teamId) return;
    let cancelled = false;
    setCandidateLoading(true);
    state
      .search(query, 20)
      .then((rows) => {
        if (!cancelled) setCandidates(rows);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setActionError(messageOf(cause));
      })
      .finally(() => {
        if (!cancelled) setCandidateLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [showAdd, mode, query, state.search, teamId]);

  const run = async (task: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    setActionError('');
    try {
      await task();
    } catch (cause) {
      setActionError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  };

  const addCandidate = (candidate: ResourceCandidate): void => {
    void run(async () => {
      await state.add({ kind: candidate.kind, refId: candidate.refId, group: group.trim() || '资源' });
      setShowAdd(false);
      setQuery('');
    });
  };

  const addLink = (): void => {
    void run(async () => {
      await state.add({
        kind: 'link',
        url: linkUrl.trim(),
        title: linkTitle.trim() || linkUrl.trim(),
        group: group.trim() || '资源',
      });
      setLinkUrl('');
      setLinkTitle('');
      setShowAdd(false);
    });
  };

  const move = (item: TeamResource, delta: number): void => {
    const siblings = state.items
      .filter((row) => row.group === item.group)
      .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt.localeCompare(b.createdAt));
    const index = siblings.findIndex((row) => row.id === item.id);
    const target = siblings[index + delta];
    if (!target) return;
    void run(async () => {
      await state.update(item.id, { sortOrder: target.sortOrder });
      await state.update(target.id, { sortOrder: item.sortOrder });
    });
  };

  const groups = groupResources(state.items);

  return (
    <div className="lw-resources-manager">
      <div className="lw-resources-toolbar">
        <div>
          <h3>文档与资源</h3>
          <p className="lw-section-hint">知识库文档、项目和链接按分组整理；移除关联不会删除源文档。</p>
        </div>
        <button className="lw-primary" type="button" onClick={() => setShowAdd((value) => !value)}>
          {showAdd ? '收起' : '+ 添加资源'}
        </button>
      </div>

      {state.error && (
        <div className="lw-error lw-resources-error">
          {state.error} <button type="button" onClick={() => void state.reload()}>重试</button>
        </div>
      )}
      {actionError && <div className="lw-error lw-resources-error">{actionError}</div>}

      {showAdd && (
        <div className="lw-resources-add">
          <div className="lw-resources-add__tabs">
            {(['kb', 'project', 'link'] as const).map((value) => (
              <button
                key={value}
                type="button"
                className={mode === value ? 'is-active' : ''}
                onClick={() => setMode(value)}
              >
                添加{resourceKindLabel(value)}
              </button>
            ))}
          </div>
          <label className="lw-resources-field">
            分组
            <input value={group} onChange={(event) => setGroup(event.target.value)} placeholder="资源" />
          </label>
          {mode === 'link' ? (
            <div className="lw-resources-link">
              <input value={linkUrl} onChange={(event) => setLinkUrl(event.target.value)} placeholder="https://example.com/docs" />
              <input value={linkTitle} onChange={(event) => setLinkTitle(event.target.value)} placeholder="显示标题（可选）" />
              <button type="button" disabled={busy || !linkUrl.trim()} onClick={addLink}>添加链接</button>
            </div>
          ) : (
            <div className="lw-resources-candidates">
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={mode === 'kb' ? '搜索本团队授权文档…' : '搜索本团队项目…'}
              />
              {candidateLoading && <div className="lw-muted">正在查找…</div>}
              {!candidateLoading && candidates.length === 0 && (
                <div className="lw-muted">没有可添加的{mode === 'kb' ? '文档' : '项目'}。</div>
              )}
              {candidates.map((candidate) => (
                <div className="lw-resources-candidate" key={`${candidate.kind}:${candidate.refId}`}>
                  <span className="lw-resources-candidate__kind">{resourceKindLabel(candidate.kind)}</span>
                  <span className="lw-resources-candidate__text">
                    <strong>{candidate.title}</strong>
                    <small>{candidate.subtitle}</small>
                  </span>
                  <button type="button" disabled={busy} onClick={() => addCandidate(candidate)}>添加</button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {state.loading ? (
        <div className="lw-muted lw-resources-empty">正在加载资源…</div>
      ) : groups.length === 0 ? (
        <div className="lw-resource-empty">还没有团队资源。添加已有文档、项目或链接后会出现在这里。</div>
      ) : (
        groups.map((entry) => (
          <section className="lw-resources-group" key={entry.name}>
            <h4>{entry.name} <span>{entry.items.length}</span></h4>
            {entry.items.map((item) => {
              const href = resourceHref(item);
              const siblings = entry.items;
              const index = siblings.findIndex((row) => row.id === item.id);
              return (
                <div className={`lw-res-row${item.broken ? ' is-broken' : ''}`} key={item.id}>
                  <span className="lw-res-row__icon">{item.kind === 'kb' ? '▤' : item.kind === 'project' ? '▦' : '↗'}</span>
                  <span className="lw-res-row__text">
                    {href ? (
                      <a href={href}>{item.title}</a>
                    ) : (
                      <strong>{item.title}</strong>
                    )}
                    <small>
                      {resourceKindLabel(item.kind)}
                      {item.broken && <span className="lw-res-row__broken"> · 断链：{item.brokenReason ?? '来源不可用'}</span>}
                    </small>
                  </span>
                  <input
                    className="lw-res-row__group"
                    key={`${item.id}:${item.group}`}
                    defaultValue={item.group}
                    aria-label={`${item.title} 的分组`}
                    onBlur={(event) => {
                      const next = event.target.value.trim() || '资源';
                      if (next !== item.group) void run(() => state.update(item.id, { group: next }));
                    }}
                  />
                  <span className="lw-res-row__actions">
                    <button type="button" disabled={busy || index === 0} onClick={() => move(item, -1)} aria-label="上移">↑</button>
                    <button type="button" disabled={busy || index === siblings.length - 1} onClick={() => move(item, 1)} aria-label="下移">↓</button>
                    <button type="button" disabled={busy} onClick={() => void run(() => state.remove(item.id))} aria-label="移除关联">移除</button>
                  </span>
                </div>
              );
            })}
          </section>
        ))
      )}
    </div>
  );
}

export function TeamResourceGrid({ items, onAdd }: { items: TeamResource[]; onAdd: () => void }): JSX.Element {
  const visible = [...items].sort((a, b) => a.sortOrder - b.sortOrder).slice(0, 6);
  return (
    <section className="lw-home__resources">
      <div className="lw-section-head">
        <h3>团队资源</h3>
        <button className="lw-primary lw-primary--link" type="button" onClick={onAdd}>+ 添加</button>
      </div>
      <p className="lw-section-hint">添加文档和链接，通过创建分区进行整理。</p>
      {visible.length === 0 ? (
        <div className="lw-resource-empty">还没有团队资源。添加文档、项目或链接后会出现在这里。</div>
      ) : (
        <div className="lw-resource-grid">
          {visible.map((item) => {
            const href = resourceHref(item);
            const content = (
              <>
                <span className="lw-resource__icon">{item.kind === 'kb' ? '▤' : item.kind === 'project' ? '▦' : '↗'}</span>
                <span className="lw-resource__text">
                  <strong>{item.title}</strong>
                  <small>{item.broken ? `断链：${item.brokenReason ?? '来源不可用'}` : resourceKindLabel(item.kind)}</small>
                </span>
              </>
            );
            return item.broken ? (
              <div className="lw-resource is-broken" aria-disabled="true" data-broken="true" key={item.id}>
                {content}
              </div>
            ) : (
              <a className="lw-resource" href={href} key={item.id}>
                {content}
              </a>
            );
          })}
        </div>
      )}
    </section>
  );
}
