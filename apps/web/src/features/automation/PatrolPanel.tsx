import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useAgentRegistryRevision } from '../../hooks/use-agent-registry-revision.ts';
import { isMilestoneCompleted } from '../projects/sidebar.ts';
import { createSessionApiClient } from '../auth/session.ts';
import { toast } from '../../lib/api.ts';
import { createVisibilityPoller } from '../../lib/visibility-poll.ts';
import { loadIssueAgents, type AgentOption, statusLabel } from '../issues/assignee-model.ts';
import { ApiIssueSource } from '../issues/data.ts';
import type { IssueRow } from '../issues/types.ts';
import { listAccountProfiles } from '../accounts/api.ts';
import type { AccountProfile } from '../accounts/model.ts';
import { notifyPatrolStateChange, patrolPath, watchPatrolStateChange, type PatrolExecutor, type PatrolExecutorProfile, type PatrolModel, type PatrolRunner, type PatrolSettings, type PatrolSnapshot } from './patrol-api.ts';

const defaultRunner = (agentId = ''): PatrolRunner => ({ agentId, permission: 'danger-full-access' });
const defaults = (): PatrolSettings => ({
  dispatch: defaultRunner(), executor: {}, reviewer: null, escalation: null, projects: [], issueIds: [], instructions: '', repositories: [], enabled: false, syncLinear: true,
});
export function freshPatrol(previous?: PatrolSettings | null): PatrolSettings {
  if (!previous) return defaults();
  // Whitelist reusable preferences. Never carry forward hidden scope or per-issue routes.
  const { dispatch, executor, reviewer, escalation, capacity, syncLinear } = previous;
  return { ...defaults(), dispatch, executor, reviewer, escalation, capacity, syncLinear };
}
export function newPatrolSettings(draft: PatrolSettings, ids: string[]): PatrolSettings {
  return {
    ...freshPatrol(draft), enabled: true, projects: draft.projects, issueIds: draft.issueIds === null ? null : ids,
    instructions: draft.instructions?.trim() || undefined,
    repositories: draft.repositories.filter(({ projectId, address }) =>
      (!draft.projects || draft.projects.includes(projectId)) && address.trim()),
  };
}
const ISSUE_STATE_LABELS: Record<string, string> = {
  todo: '待办', in_progress: '进行中', in_review: '待审核', backlog: '积压', triage: '分诊', done: '已完成', canceled: '已取消',
};
const errorText = (error: unknown) => error instanceof Error ? error.message : '操作失败';

type CatalogLoader = (id: string) => Promise<PatrolModel[]>;
type Catalogs = { key: string; items: PatrolModel[][]; error?: string };
const selectedExecutors = (value: PatrolExecutor) =>
  value.agents?.map(({ agentId }) => agentId) ?? value.agentIds ?? (value.agentId ? [value.agentId] : []);

function executorIds(settings: PatrolSettings, projects: PatrolSnapshot['projects']) {
  const ids = selectedExecutors(settings.executor ?? {});
  if (ids.length) return ids;
  return [...new Set(projects.filter((project) => !settings.projects || settings.projects.includes(project.id))
    .map((project) => project.defaultAgentId || settings.dispatch.agentId).filter(Boolean))].sort();
}

function withPermission(choice: PatrolExecutor, previous: PatrolRunner): PatrolRunner {
  return { ...choice, agentId: choice.agentId ?? '', permission: previous.permission };
}

function permissionField(label: string, value: PatrolRunner, onChange: (runner: PatrolRunner) => void) {
  return <label>{label}<select value={value.permission}
    onChange={(event) => onChange({ ...value, permission: event.target.value as PatrolRunner['permission'] })}>
    <option value="danger-full-access">完全权限</option><option value="workspace-write">工作区写入</option>
    <option value="read-only">只读</option>
  </select></label>;
}

function ExecutorPicker({ checked, agents, onChange }: {
  checked: string[]; agents: AgentOption[]; onChange: (ids: string[]) => void;
}) {
  return <div className="patrol__executor-picker">
    <span id="patrol-executors-label">执行智能体（可多选{checked.length ? ` · 已选 ${checked.length} 个` : ' · 未选则沿用项目配置'}）</span>
    <div className="patrol__executor-chips" role="group" aria-labelledby="patrol-executors-label">
      {agents.map(agent => (
        <label key={agent.id} className={`patrol__check patrol__executor-chip${checked.includes(agent.id) ? ' is-selected' : ''}`}>
          <input type="checkbox" checked={checked.includes(agent.id)} disabled={!agent.enabled && !checked.includes(agent.id)}
            onChange={event => onChange(event.target.checked ? [...checked, agent.id] : checked.filter(id => id !== agent.id))} />
          <span>{agent.name}</span>
        </label>
      ))}
      {!agents.length && <p className="lw-muted">暂无可选智能体</p>}
    </div>
  </div>;
}

function RunnerSettings({ role, value, onChange, agents, targetIds, loadCatalog, automaticEffort = false, agentCell, permissionCell }: {
  role: '调度' | '执行' | '审核' | '升级';
  value: PatrolExecutor;
  onChange: (next: PatrolExecutor) => void;
  agents: AgentOption[];
  targetIds: string[];
  loadCatalog: CatalogLoader;
  automaticEffort?: boolean;
  agentCell?: ReactNode;
  permissionCell?: ReactNode;
}) {
  const isExecutor = role === '执行';
  const key = JSON.stringify(targetIds);
  const [catalogs, setCatalogs] = useState<Catalogs>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    const ids: string[] = JSON.parse(key);
    void Promise.all(ids.map(loadCatalog))
      .then((items) => { if (current) setCatalogs({ key, items }); })
      .catch((error) => { if (current) setCatalogs({ key, items: [], error: errorText(error) }); });
    return () => { current = false; };
  }, [key, loadCatalog, attempt]);

  const available = catalogs?.key === key ? catalogs : undefined;
  const catalogsByAgent = available?.items ?? [];
  const models = (catalogsByAgent[0] ?? []).filter((model) =>
    catalogsByAgent.every((catalog) => catalog.some(({ id }) => id === model.id)));
  const activeModels = isExecutor ? (value.models ?? (value.model ? [value.model] : [])) : (value.model ? [value.model] : []);
  const effortLists = catalogsByAgent.map((catalog) => catalog.filter((model) => !activeModels.length || activeModels.includes(model.id))
    .flatMap(({ efforts }) => efforts));
  const efforts = Array.from(new Map((effortLists[0] ?? []).map((effort) => [effort.id, effort])).values())
    .filter((effort) => effortLists.every((list) => list.some(({ id }) => id === effort.id)));
  const modelLabel = role + '模型';
  const effortLabel = role + '档位';
  const modelAuto = isExecutor ? '由调度智能体选择' : '自动选择';
  const effortAuto = isExecutor ? '由调度智能体选择' : '自动选择档位';
  const changeModel = (id: string) => {
    const model = id || undefined;
    const supportsEffort = value.effort && catalogsByAgent.length > 0 && catalogsByAgent.every((catalog) =>
      catalog.some((candidate) => (!model || candidate.id === model) && candidate.efforts.some(({ id }) => id === value.effort)));
    onChange({ ...value, model, effort: supportsEffort ? value.effort : undefined });
  };
  const changeModels = (nextModels: string[]) => {
    const deduped = [...new Set(nextModels)];
    const model = deduped.length === 1 ? deduped[0] : undefined;
    const modelsField = deduped.length ? deduped : undefined;
    const supportsEffort = value.effort && catalogsByAgent.length > 0 && catalogsByAgent.every((catalog) =>
      catalog.some((candidate) => (!deduped.length || deduped.includes(candidate.id)) && candidate.efforts.some(({ id }) => id === value.effort)));
    onChange({ ...value, model, models: modelsField, effort: supportsEffort ? value.effort : undefined });
  };
  const customModel = !isExecutor && Boolean(value.agentId) && available && !models.length;
  const customEffort = customModel && !efforts.length;
  const existingModel = value.model && !models.some(({ id }) => id === value.model);
  const missingModels = activeModels.filter((id) => !models.some((model) => model.id === id));
  const existingEffort = value.effort && !efforts.some(({ id }) => id === value.effort);

  const modelGroups = new Map<string, PatrolModel[]>();
  const ungroupedModels: PatrolModel[] = [];
  for (const model of models) {
    if (model.group) {
      const list = modelGroups.get(model.group) ?? [];
      list.push(model);
      modelGroups.set(model.group, list);
    } else {
      ungroupedModels.push(model);
    }
  }

  return <div className="patrol__runner">
    {isExecutor ? agentCell : <label>{role}智能体<select aria-label={role + '智能体'} value={value.agentId ?? ''} onChange={(event) => onChange({ agentId: event.target.value || undefined })}>
      <option value="">选择智能体</option>
      {value.agentId && !agents.some(({ id }) => id === value.agentId) && <option value={value.agentId} disabled>请选择可用智能体</option>}
      {agents.map((agent) => <option key={agent.id} value={agent.id} disabled={!agent.enabled}>{agent.name} · {statusLabel(agent.status)}</option>)}
    </select></label>}
    {isExecutor ? <div className="patrol__executor-picker">
      <span>{modelLabel}（可多选）</span>
      <details className="patrol__project-picker">
        <summary>
          {!activeModels.length ? '由调度智能体选择（不限）'
            : activeModels.length === 1 ? (models.find(({ id }) => id === activeModels[0])?.label ?? activeModels[0])
            : `已选 ${activeModels.length} 个模型`}
        </summary>
        <div className="patrol__project-options">
          <label className="patrol__check">
            <input type="checkbox" checked={!activeModels.length} onChange={(event) => { if (event.target.checked) changeModels([]); }} />
            <span>由调度智能体选择（不限）</span>
          </label>
          {missingModels.map((id) => <label key={id} className="patrol__check">
            <input type="checkbox" checked onChange={() => changeModels(activeModels.filter((item) => item !== id))} />
            <span>{id}（已配置）</span>
          </label>)}
          {ungroupedModels.map(({ id, label }) => <label key={id} className="patrol__check">
            <input type="checkbox" checked={activeModels.includes(id)} onChange={(event) => changeModels(
              event.target.checked ? [...activeModels, id] : activeModels.filter((item) => item !== id),
            )} />
            <span>{label}</span>
          </label>)}
          {[...modelGroups.entries()].map(([group, groupModels]) => (
            <div key={group}>
              <div className="patrol__issue-group">{group}</div>
              {groupModels.map(({ id, label }) => <label key={id} className="patrol__check">
                <input type="checkbox" checked={activeModels.includes(id)} onChange={(event) => changeModels(
                  event.target.checked ? [...activeModels, id] : activeModels.filter((item) => item !== id),
                )} />
                <span>{label}</span>
              </label>)}
            </div>
          ))}
          {!models.length && <p className="lw-muted">{available?.error ? '无法读取模型' : '暂无可选模型'}</p>}
        </div>
      </details>
    </div> : <label>{modelLabel}{customModel ? <input aria-label={modelLabel} value={value.model ?? ''} placeholder="自动选择或填写模型 ID"
      onChange={(event) => changeModel(event.target.value)} /> : <select aria-label={modelLabel} value={value.model ?? ''}
      onChange={(event) => changeModel(event.target.value)}>
      <option value="">{modelAuto}</option>
      {existingModel && <option value={value.model} disabled>{value.model}（已配置）</option>}
      {ungroupedModels.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
      {[...modelGroups.entries()].map(([group, groupModels]) => (
        <optgroup key={group} label={group}>
          {groupModels.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
        </optgroup>
      ))}
    </select>}</label>}
    {!automaticEffort && <label>{effortLabel}{customEffort ? <input aria-label={effortLabel} value={value.effort ?? ''} placeholder="自动选择或填写档位"
      onChange={(event) => onChange({ ...value, effort: event.target.value || undefined })} /> : <select aria-label={effortLabel} value={value.effort ?? ''}
      onChange={(event) => onChange({ ...value, effort: event.target.value || undefined })}>
      <option value="">{effortAuto}</option>
      {existingEffort && <option value={value.effort} disabled>{value.effort}（已配置）</option>}
      {efforts.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
    </select>}</label>}
    {permissionCell}
    {available?.error ? <p className="patrol__catalog-note lw-muted" role="status">无法读取{role}模型。
      <button type="button" title={available.error} onClick={() => setAttempt((value) => value + 1)}>重试</button></p> :
      isExecutor && targetIds.length === 1 && available && !models.length && <p className="patrol__catalog-note lw-muted">
        执行智能体尚未提供模型目录。<button type="button" onClick={() => setAttempt((value) => value + 1)}>刷新</button></p>}
  </div>;
}

export interface CreatedPatrolFeedback {
  id: string;
  name: string;
  enabled: boolean;
  message: string;
}

export function PatrolPanel({ teamId, onCreated }: { teamId: string; onCreated?: (created: CreatedPatrolFeedback) => void }) {
  const api = useMemo(() => createSessionApiClient(teamId, { onError: () => {} }), [teamId]);
  const path = patrolPath(teamId);
  const loadCatalog = useMemo<CatalogLoader>(() => {
    const catalogs = new Map<string, Promise<PatrolModel[]>>();
    return (id) => {
      let result = catalogs.get(id);
      if (!result) {
        result = api.get<{ models: PatrolModel[] }>(path + '/models/' + encodeURIComponent(id))
          .then(({ models }) => {
            if (!models.length) catalogs.delete(id);
            return models;
          })
          .catch((error) => { catalogs.delete(id); throw error; });
        catalogs.set(id, result);
      }
      return result;
    };
  }, [api, path]);
  const [snapshot, setSnapshot] = useState<PatrolSnapshot>();
  const [draft, setDraft] = useState<PatrolSettings>();
  const [patrolName, setPatrolName] = useState('');
  const [agents, setAgents] = useState<AgentOption[]>([]);
  const [accountProfiles, setAccountProfiles] = useState<AccountProfile[]>([]);
  const [teamIssues, setTeamIssues] = useState<IssueRow[]>([]);
  const [milestonesByProject, setMilestonesByProject] = useState<
    Record<string, Array<{ id: string; name: string; state?: string; issueCounts?: { total: number; done: number } }>>
  >({});
  const [issueStateFilter, setIssueStateFilter] = useState<string>('active');
  const [issueMilestoneFilter, setIssueMilestoneFilter] = useState<string>('all');
  const [issueSearch, setIssueSearch] = useState('');
  const [issueModalOpen, setIssueModalOpen] = useState(false);
  const registryRevision = useAgentRegistryRevision();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const refresh = useCallback(async (signal?: AbortSignal) => {
    try {
      const result = await api.get<PatrolSnapshot>(path, { signal });
      if (!signal?.aborted) {
        setSnapshot(result);
        setDraft(previous => previous ?? freshPatrol(result.settings));
      }
    } catch (cause) { if (!signal?.aborted) setError(errorText(cause)); }
  }, [api, path]);
  useEffect(() => {
    const controller = new AbortController();
    const poller = createVisibilityPoller(() => refresh(controller.signal), {
      intervalMs: 8_000,
    });
    const unwatch = watchPatrolStateChange((detail) => {
      if (detail.teamId !== teamId) return;
      setSnapshot((current) => current && current.settings ? {
        ...current,
        settings: detail.settings ?? { ...current.settings, enabled: detail.enabled },
        ...(detail.nextAt !== undefined ? { nextAt: detail.nextAt } : {}),
      } : current);
      setDraft((current) => current ? { ...current, enabled: detail.enabled } : current);
      poller.refresh();
    });
    poller.start();
    return () => { poller.destroy(); unwatch(); controller.abort(); };
  }, [refresh, teamId]);

  const [rosterLoaded, setRosterLoaded] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void loadIssueAgents(api, controller.signal, teamId).then((items) => {
      if (!controller.signal.aborted) { setAgents(items); setRosterLoaded(true); }
    }).catch((cause) => { if (!controller.signal.aborted) setError(errorText(cause)); });
    void listAccountProfiles(api, { teamId }).then((items) => {
      if (!controller.signal.aborted) setAccountProfiles(items.filter((p) => p.enabled));
    }).catch(() => undefined);
    void new ApiIssueSource(api, teamId).load(controller.signal).then((rows) => {
      if (!controller.signal.aborted) setTeamIssues(rows);
    }).catch(() => undefined);
    return () => controller.abort();
  }, [api, registryRevision, teamId]);

  const selectedProjectKey = JSON.stringify(draft?.projects ?? snapshot?.projects.map(({ id }) => id) ?? []);
  useEffect(() => {
    const ids: string[] = JSON.parse(selectedProjectKey);
    if (!ids.length) return;
    const controller = new AbortController();
    void Promise.all(ids.map((projectId) =>
      api.get<{ milestones?: Array<{ id: string; name: string; state?: string; issueCounts?: { total: number; done: number } }> }>(
        `/api/projects/${encodeURIComponent(projectId)}`,
        { signal: controller.signal },
      )
        .then(({ milestones }) => [projectId, milestones ?? []] as const)
        .catch(() => [projectId, []] as const)))
      .then((entries) => {
        if (!controller.signal.aborted) {
          setMilestonesByProject((prev) => ({ ...prev, ...Object.fromEntries(entries) }));
        }
      });
    return () => controller.abort();
  }, [api, selectedProjectKey]);

  const save = async () => {
    if (!draft || busy) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const { id, settings, name } = await api.post<{ id: string; name?: string; settings: PatrolSettings }>(
        '/api/automation/patrols', {
          teamId,
          name: patrolName.trim() || undefined,
          settings: newPatrolSettings(draft, selectedIssueIds),
        });
      const createdName = name || '未命名';
      const createdMessage = settings.enabled
        ? `新建轮巡成功：「${createdName}」已启用；此前的轮巡已暂停保留。`
        : `新建轮巡成功：「${createdName}」（暂停状态）；此前的轮巡已暂停保留。`;
      setDraft(freshPatrol(settings));
      setPatrolName('');
      setIssueSearch('');
      setIssueMilestoneFilter('all');
      setIssueStateFilter('active');
      toast(createdMessage, 'info');
      setNotice(onCreated ? '' : createdMessage);
      notifyPatrolStateChange({ teamId, enabled: settings.enabled, settings });
      onCreated?.({ id, name: createdName, enabled: settings.enabled, message: createdMessage });
      void refresh();
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  };
  if (!snapshot || !draft) return <section className="lw-card patrol__panel">
    <p role={error ? 'alert' : 'status'}>{error || '正在读取轮巡配置…'}</p>
    {error && <button type="button" className="lw-secondary" onClick={() => { setError(''); void refresh(); }}>重试</button>}
  </section>;

  const selected = draft.projects ?? snapshot.projects.map(({ id }) => id);
  const targets = executorIds(draft, snapshot.projects);
  const checkedExecutors = selectedExecutors(draft.executor);
  const missingExecutors = rosterLoaded ? checkedExecutors.filter(id => !agents.some(agent => agent.id === id)) : [];
  const profiles = draft.executor.agents ?? checkedExecutors.map(agentId => ({
    agentId, model: draft.executor.model, models: draft.executor.models, effort: draft.executor.effort, permission: draft.dispatch.permission,
  }));
  const saveExecutors = (ids: string[]) => setDraft({ ...draft,
    executor: { agents: ids.map(agentId => profiles.find(entry => entry.agentId === agentId) ?? { agentId, permission: 'auto' }) },
  });
  const saveProfile = (profile: PatrolExecutorProfile) => setDraft({ ...draft,
    executor: { agents: profiles.map(item => item.agentId === profile.agentId ? profile : item) },
  });
  const executorPicker = <ExecutorPicker checked={checkedExecutors.filter(id => !missingExecutors.includes(id))} agents={agents} onChange={saveExecutors} />;
  const reviewer = draft.reviewer && draft.reviewer !== 'dispatch' ? draft.reviewer : null;
  const escalation = draft.escalation;
  const changeScope = (next: PatrolSettings) => {
    const nextProjects = new Set(next.projects ?? snapshot.projects.map(({ id }) => id));
    const prunedIssueIds = next.issueIds
      ? next.issueIds.filter((id) => {
        const issue = teamIssues.find((item) => item.id === id);
        return issue?.projectId ? nextProjects.has(issue.projectId) : false;
      })
      : next.issueIds;
    const normalized: PatrolSettings = { ...next, issueIds: prunedIssueIds,
      repositories: next.repositories.filter(repo => nextProjects.has(repo.projectId)) };
    const changedTargets = JSON.stringify(targets) !== JSON.stringify(executorIds(normalized, snapshot.projects));
    setDraft(!selectedExecutors(normalized.executor).length && changedTargets ? { ...normalized, executor: {} } : normalized);
  };
  const scopedIssues = teamIssues.filter((issue) => issue.projectId && selected.includes(issue.projectId));
  const activeScopedIssues = scopedIssues.filter((issue) => issue.state !== 'done' && issue.state !== 'canceled');
  const milestoneMap = new Map<string, string>();
  const activeMilestones: Array<{ id: string; name: string }> = [];
  const completedMilestones: Array<{ id: string; name: string }> = [];
  for (const projectId of selected) {
    for (const milestone of milestonesByProject[projectId] ?? []) {
      milestoneMap.set(milestone.id, milestone.name);
      if (isMilestoneCompleted(milestone)) completedMilestones.push({ id: milestone.id, name: milestone.name });
      else activeMilestones.push({ id: milestone.id, name: milestone.name });
    }
  }
  const filteredIssues = scopedIssues.filter((issue) => {
    if (issueStateFilter === 'active') {
      if (issue.state === 'done' || issue.state === 'canceled') return false;
    } else if (issueStateFilter !== 'all' && issue.state !== issueStateFilter) {
      return false;
    }
    if (issueMilestoneFilter === 'none') {
      if (issue.milestoneId) return false;
    } else if (issueMilestoneFilter !== 'all' && issue.milestoneId !== issueMilestoneFilter) {
      return false;
    }
    const q = issueSearch.trim().toLowerCase();
    if (q && !`${issue.identifier} ${issue.title}`.toLowerCase().includes(q)) return false;
    return true;
  });
  const selectedIssueIds = draft.issueIds?.filter(id => scopedIssues.some(i => i.id === id)) ?? activeScopedIssues.map(({ id }) => id);
  const ready = !busy && !!draft.dispatch.agentId && selected.length > 0 && selectedIssueIds.length > 0;
  const saveAddress = (projectId: string, address: string) => setDraft((value) => value && ({
    ...value, repositories: [...value.repositories.filter((item) => item.projectId !== projectId), { projectId, address }],
  }));

  return <div className="patrol">
    <section className="lw-card patrol__panel patrol__settings">
      <header className="patrol__header"><div><h2>新建轮巡</h2>
        <p className="lw-muted">选择项目和事项，再确认智能体。{snapshot.settings?.enabled ? '创建后将暂停本团队当前轮巡。' : ''}</p>
        <label className="patrol__name">轮巡名称
          <input aria-label="轮巡名称" value={patrolName} maxLength={80} placeholder="给这条轮巡起个名字（默认项目轮巡）"
            onChange={event => setPatrolName(event.target.value)} /></label></div>
      </header>
      {error && <p className="lw-error" role="alert">{error}</p>}
      {notice && <p className="lw-muted" role="status">{notice}</p>}
      {missingExecutors.length > 0 && <p className="lw-error" role="status">部分已选执行智能体不可用。
        <button type="button" className="lw-secondary" onClick={() =>
          saveExecutors(checkedExecutors.filter(id => !missingExecutors.includes(id)))}>移除不可用配置</button>
      </p>}
      <fieldset disabled={busy}>
        <details className="patrol__fold" aria-label="并发与设备负载">
          <summary>并发与设备负载 · {draft.capacity?.automatic ? '自动调整' : '手动上限 ' + (draft.capacity?.teamLimit ?? 1) + ' 路'}</summary>
          <label>团队并发上限<input type="number" min="0" step="1" placeholder="未设置时按 1 路"
            value={draft.capacity?.teamLimit ?? ''} onChange={e => {
              const value = e.target.valueAsNumber;
              if (e.target.value && (!Number.isSafeInteger(value) || value < 0)) return;
              setDraft({ ...draft, capacity: { ...draft.capacity, automatic: false,
                teamLimit: e.target.value ? value : undefined } });
            }} /></label>
          <label><input type="checkbox" checked={draft.capacity?.automatic ?? false}
            onChange={e => setDraft({ ...draft, capacity: { ...draft.capacity, automatic: e.target.checked } })} />
            按设备负载自动调整（关闭时并发完全按上面的人工上限）</label>
          <p className="patrol__hint">{draft.capacity?.automatic ? '根据设备负载调节并发，遵守手动上限。' : '设备指标仅作参考，并发数量以手动上限为准。'}</p>
        </details>
        <div className="patrol__projects">
          <h3 id="patrol-projects-title">轮巡项目</h3>
          {snapshot.projects.length ? <details className="patrol__project-picker">
            <summary aria-describedby="patrol-projects-title">
              {draft.projects === null ? `全部项目 · ${snapshot.projects.length}` :
                selected.length ? `已选 ${selected.length} 个项目` : '选择项目'}
            </summary>
            <div className="patrol__project-options">
              <label className="patrol__check"><input type="checkbox" aria-label="全选轮巡项目" checked={draft.projects === null}
                onChange={(event) => changeScope({ ...draft, projects: event.target.checked ? null : [] })} /><span>全选</span></label>
              {snapshot.projects.map(({ id, name }) => <label key={id} className="patrol__check">
                <input type="checkbox" checked={selected.includes(id)} onChange={(event) => changeScope({ ...draft,
                  projects: event.target.checked ? [...selected, id] : selected.filter((key) => key !== id),
                })} /><span>{name}</span></label>)}
            </div>
          </details> : <p className="lw-muted">当前团队还没有可轮巡的项目。</p>}
        </div>
        <div className="patrol__projects">
          <h3 id="patrol-issues-title">轮巡事项</h3>
          {scopedIssues.length ? <button type="button" className="patrol__issue-trigger" aria-describedby="patrol-issues-title"
            onClick={() => setIssueModalOpen(true)}>
            <span>{!draft.issueIds ? `全部未完成事项 · ${activeScopedIssues.length}` :
              selectedIssueIds.length ? `已选 ${selectedIssueIds.length} 个事项` : '点击选择事项'}</span>
            <span className="lw-muted">打开列表选择</span>
          </button> : <p className="lw-muted">{selected.length ? '所选项目下暂无可轮巡的事项。' : '请先选择轮巡项目。'}</p>}
        </div>
        {selected.length > 0 && <details className="patrol__fold patrol__repo-settings">
          <summary>仓库设置</summary>
          <div className="patrol__repositories">
            {snapshot.projects.filter(({ id }) => selected.includes(id)).map(({ id, name }) => <label key={id} className="patrol__repository">
              <span>{name}</span>
              <input value={draft.repositories.find(({ projectId }) => projectId === id)?.address ?? ''}
                aria-label={name + '仓库地址'} placeholder="仓库地址（可选）" onChange={(event) => saveAddress(id, event.target.value)} />
            </label>)}
          </div>
          <p className="lw-muted">留空时读取项目介绍和项目记忆。没有仓库记录时，会在本地工作目录初始化 Git。</p>
        </details>}
        <RunnerSettings role="调度" value={draft.dispatch} targetIds={draft.dispatch.agentId ? [draft.dispatch.agentId] : []}
          agents={agents} loadCatalog={loadCatalog} onChange={(choice) => changeScope({ ...draft, dispatch: withPermission(choice, draft.dispatch) })} />
        {profiles.length ? <div className="patrol__executor-section">
          {executorPicker}
          <div className="patrol__executor-rows">
            {profiles.filter(profile => !missingExecutors.includes(profile.agentId)).map(profile => <section key={profile.agentId} className="patrol__executor-profile"
              aria-label={agents.find(agent => agent.id === profile.agentId)?.name ?? '智能体当前不可见'}>
              <h4>{agents.find(agent => agent.id === profile.agentId)?.name ?? '智能体当前不可见'}</h4>
              <RunnerSettings role="执行" value={profile} targetIds={[profile.agentId]} agents={agents} loadCatalog={loadCatalog}
                onChange={({ model, models, effort }) => saveProfile({ ...profile, model, models, effort })}
                permissionCell={<label>执行权限<select value={profile.permission}
                  onChange={event => saveProfile({ ...profile, permission: event.target.value as PatrolExecutorProfile['permission'] })}>
                  <option value="auto">由调度智能体选择</option>
                  <option value="danger-full-access">完全权限</option><option value="workspace-write">工作区写入</option>
                  <option value="read-only">只读</option>
                </select></label>} />
            </section>)}
          </div>
        </div> : <RunnerSettings role="执行" value={draft.executor} agentCell={executorPicker}
          targetIds={targets} agents={agents} loadCatalog={loadCatalog} onChange={(executor) => setDraft({ ...draft, executor })} />}
        {(() => {
          const relevantProfiles = targets.length
            ? accountProfiles.filter((p) => targets.includes(p.agentId))
            : accountProfiles;
          if (!relevantProfiles.length) return null;
          const allIds = relevantProfiles.map((p) => p.id);
          const selectedIds = draft.executor.accountProfileIds ?? allIds;
          const toggleProfile = (profileId: string) => {
            const next = selectedIds.includes(profileId)
              ? selectedIds.filter((id) => id !== profileId)
              : [...selectedIds, profileId];
            setDraft({
              ...draft,
              executor: {
                ...draft.executor,
                accountProfileIds: next.length === allIds.length ? null : next,
              },
            });
          };
          return (
            <div className="patrol__executor-picker" style={{ marginTop: 8 }}>
              <span>
                参与轮巡的账号（默认全选 · 额度耗尽自动切换下一个同厂商账号 · 已选 {selectedIds.length}/{allIds.length}）
              </span>
              <div className="patrol__executor-chips" role="group" aria-label="参与轮巡的账号">
                {relevantProfiles.map((profile) => {
                  const checked = selectedIds.includes(profile.id);
                  const ag = agents.find((a) => a.id === profile.agentId)?.name;
                  return (
                    <label key={profile.id} className={checked ? 'patrol__chip is-selected' : 'patrol__chip'}>
                      <input type="checkbox" checked={checked} onChange={() => toggleProfile(profile.id)} />
                      <span>{profile.label}{ag ? ` (${ag})` : ''}</span>
                    </label>
                  );
                })}
              </div>
            </div>
          );
        })()}
        <label className="patrol__instructions">
          <span>指令备注</span>
          <textarea
            rows={2}
            maxLength={4000}
            value={draft.instructions ?? ''}
            placeholder="可选，补充本次轮巡的调度或执行要求"
            onChange={(event) => setDraft({ ...draft, instructions: event.target.value })}
          />
        </label>
        <section aria-label="审核配置" className="patrol__review">
          <div className="patrol__review-choice">
            <label>审核方式<select value={draft.reviewer === null ? 'none' : draft.reviewer === 'dispatch' ? 'dispatch' : 'custom'}
              onChange={(event) => setDraft({ ...draft, reviewer: event.target.value === 'none' ? null
                : event.target.value === 'dispatch' ? 'dispatch' : defaultRunner(draft.dispatch.agentId) })}>
              <option value="dispatch">沿用调度智能体</option><option value="custom">另选智能体</option><option value="none">关闭自动审核</option>
            </select></label>
            {reviewer && permissionField('审核权限', reviewer, (runner) => setDraft({ ...draft, reviewer: runner }))}
          </div>
          {reviewer && <RunnerSettings role="审核" value={reviewer} targetIds={reviewer.agentId ? [reviewer.agentId] : []}
            agents={agents} loadCatalog={loadCatalog} onChange={(choice) => setDraft({ ...draft, reviewer: withPermission(choice, reviewer) })} />}
        </section>
        <details className="patrol__fold patrol__advanced">
          <summary>更多设置<span>权限与返修</span></summary>
          {permissionField('调度与执行权限', draft.dispatch, (dispatch) => setDraft({ ...draft, dispatch }))}
          <label className="patrol__check"><input type="checkbox" checked={draft.syncLinear}
            onChange={(event) => setDraft({ ...draft, syncLinear: event.target.checked })} /><span>同步已关联的 Linear 事项</span></label>
          <details className="patrol__escalation">
            <summary>返修升级</summary>
            <p className="lw-muted">超过 3 次返修后，使用指定的更强模型新建会话，档位按任务难度匹配。</p>
            {escalation ? <>
              <RunnerSettings role="升级" value={escalation} targetIds={escalation.agentId ? [escalation.agentId] : []}
                agents={agents} loadCatalog={loadCatalog} automaticEffort
                onChange={(choice) => setDraft({ ...draft, escalation: withPermission(choice, escalation) })} />
              {permissionField('升级权限', escalation, (runner) => setDraft({ ...draft, escalation: runner }))}
              <button type="button" className="lw-secondary" onClick={() => setDraft({ ...draft, escalation: null })}>清除升级配置</button>
            </> : <button type="button" className="lw-secondary" onClick={() => setDraft({ ...draft, escalation: defaultRunner() })}>选择升级智能体</button>}
          </details>
        </details>
      </fieldset>
      <footer className="patrol__submit">
        <small className="lw-muted">{selected.length} 个项目 · {selectedIssueIds.length} 个事项
          {!ready && !busy && (!selected.length ? ' · 请选择项目' : !selectedIssueIds.length ? ' · 请选择事项' : ' · 请选择调度智能体')}</small>
        <button type="button" className="lw-primary" disabled={!ready}
          onClick={() => void save()}>{busy ? '正在创建…' : '新建轮巡'}</button>
      </footer>
    </section>
    {issueModalOpen && <div className="create-project-overlay" role="dialog" aria-modal="true" aria-labelledby="patrol-issue-modal-title"
      onClick={(event) => { if (event.target === event.currentTarget) setIssueModalOpen(false); }}>
      <div className="patrol-issue-modal">
        <div className="patrol-issue-modal__head">
          <h3 id="patrol-issue-modal-title">选择轮巡事项</h3>
          <button type="button" className="create-project-dialog__close" aria-label="关闭" onClick={() => setIssueModalOpen(false)}>×</button>
        </div>
        <div className="patrol__issue-filters">
          <select aria-label="按状态筛选" value={issueStateFilter} onChange={(event) => setIssueStateFilter(event.target.value)}>
            <option value="active">未完成（默认）</option>
            <option value="all">全部状态</option>
            <option value="todo">待办</option>
            <option value="in_progress">进行中</option>
            <option value="in_review">待审核</option>
            <option value="backlog">积压</option>
            <option value="triage">分诊</option>
            <option value="done">已完成</option>
            <option value="canceled">已取消</option>
          </select>
          <select aria-label="按里程碑筛选" value={issueMilestoneFilter} onChange={(event) => setIssueMilestoneFilter(event.target.value)}>
            <option value="all">全部里程碑</option>
            <option value="none">无里程碑</option>
            {activeMilestones.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
            {completedMilestones.length > 0 && (
              <optgroup label={`已完成 · ${completedMilestones.length}`}>
                {completedMilestones.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
              </optgroup>
            )}
          </select>
          <input type="search" aria-label="搜索事项" placeholder="搜索编号或标题" value={issueSearch} onChange={(event) => setIssueSearch(event.target.value)} />
        </div>
        <div className="patrol__issue-toolbar">
          <span>显示 {filteredIssues.length} / {scopedIssues.length} 条 · 已选 {!draft.issueIds ? activeScopedIssues.length : selectedIssueIds.length} 条</span>
          <div className="patrol__issue-actions">
            <label className="patrol__check"><input type="checkbox" aria-label="全选轮巡事项" checked={!draft.issueIds}
              onChange={(event) => setDraft({ ...draft, issueIds: event.target.checked ? null : [] })} /><span>全部未完成</span></label>
            <button type="button" className="lw-secondary" onClick={() => setDraft({
              ...draft,
              issueIds: [...new Set([...selectedIssueIds, ...filteredIssues.map(({ id }) => id)])],
            })}>全选当前筛选</button>
            <button type="button" className="lw-secondary" onClick={() => setDraft({ ...draft, issueIds: [] })}>清空</button>
          </div>
        </div>
        <div className="patrol-issue-modal__list">
          {filteredIssues.map((issue) => <label key={issue.id} className="patrol__check patrol-issue-modal__row">
            <input type="checkbox" checked={selectedIssueIds.includes(issue.id)} onChange={(event) => setDraft({
              ...draft,
              issueIds: event.target.checked ? [...selectedIssueIds, issue.id] : selectedIssueIds.filter((id) => id !== issue.id),
            })} />
            <span>
              {issue.identifier} · {issue.title}
              <span className="patrol-issue-modal__meta">
                {ISSUE_STATE_LABELS[issue.state] ?? issue.state}{issue.milestoneId && milestoneMap.get(issue.milestoneId) ? ` · ${milestoneMap.get(issue.milestoneId)}` : ''}
              </span>
            </span>
          </label>)}
          {!filteredIssues.length && <p className="lw-muted">当前筛选条件下没有匹配的事项。</p>}
        </div>
        <div className="patrol-issue-modal__foot">
          <button type="button" className="lw-primary" onClick={() => setIssueModalOpen(false)}>完成</button>
        </div>
      </div>
    </div>}
  </div>;
}
