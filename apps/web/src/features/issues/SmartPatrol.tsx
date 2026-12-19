import { useEffect, useRef, useState } from 'react';
import { notifyPatrolStateChange, type PatrolModel, type PatrolPermission, type PatrolRepositoryOptions, type PatrolSettings } from '../automation/patrol-api.ts';
import type { AgentOption } from './assignee-model.ts';

type Pair = { agentId: string; model: string };
type Target = Pair & { id: string; identifier: string; title: string };
type Options = {
  teamId: string; projectId: string; projectName: string; requestId: string;
  planner: Pair; items: Target[];
  agents: AgentOption[];
  catalogs: Record<string, { models: PatrolModel[]; error?: string }>;
  loadRepositories: (projectId: string, signal: AbortSignal) => Promise<PatrolRepositoryOptions>;
  launch: (input: { teamId: string; requestId: string; name: string; settings: PatrolSettings }) =>
    Promise<{ id: string; name: string; settings: PatrolSettings }>;
  onContinue: () => void;
};
const pairKey = ({ agentId, model }: Pair) => JSON.stringify([agentId, model]);

export function SmartPatrol({ teamId, projectId, projectName, requestId, planner, items, agents, catalogs, loadRepositories, launch, onContinue }: Options) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(() => (projectName + ' · ' + items[0]!.identifier + (items.length > 1 ? ' 等 ' + items.length + ' 项' : '')).slice(0, 80));
  const [dispatch, setDispatch] = useState(planner);
  const [targets, setTargets] = useState(items);
  const [teamLimit, setTeamLimit] = useState('1');
  const [local, setLocal] = useState('');
  const [automatic, setAutomatic] = useState(false);
  const [permission, setPermission] = useState<PatrolPermission>('workspace-write');
  const [reviewer, setReviewer] = useState<Pair | 'dispatch' | null>(null);
  const [repo, setRepo] = useState('');
  const [repoOptions, setRepoOptions] = useState<PatrolRepositoryOptions>();
  const repoLoading = open && !repoOptions;
  const [manualRepo, setManualRepo] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [started, setStarted] = useState<string>();
  const sending = useRef(false);
  useEffect(() => {
    if (!open || repoOptions) return;
    const controller = new AbortController();
    void loadRepositories(projectId, controller.signal).then(options => {
      if (controller.signal.aborted) return;
      setRepoOptions(options);
      if (options.preferred.length === 1) setRepo(current => current || options.preferred[0]!);
      if (!options.candidates.length) setManualRepo(true);
    }).catch(cause => {
      if (controller.signal.aborted) return;
      setRepoOptions({ candidates: [], preferred: [], source: 'none', error: cause instanceof Error ? cause.message : '无法识别仓库，请手动填写。' });
      setManualRepo(true);
    });
    return () => controller.abort();
  }, [open, projectId, repoOptions, loadRepositories]);
  const choices = agents.flatMap(a => (catalogs[a.id]?.models ?? []).map(m => ({
    agentId: a.id, model: m.id, label: [a.name, m.group, m.label].filter(Boolean).join(' · '),
    local: a.source !== 'remote',
  })));
  function picker(label: string, value: Pair, change: (pair: Pair) => void, dispatchOnly = false) {
    return <label>{label}
      <select aria-label={label} value={pairKey(value)} onChange={event => {
        const [agentId, model] = JSON.parse(event.target.value);
        change({ agentId, model });
      }}>
        {choices.filter(c => !dispatchOnly || c.local).map(c =>
          <option key={pairKey(c)} value={pairKey(c)}>{c.label}</option>)}
      </select>
    </label>;
  }

  async function confirm() {
    if (sending.current) return;
    if (repoLoading || !repo.trim()) {
      setError('请先选择或填写本次轮巡的仓库地址。');
      return;
    }
    sending.current = true;
    setBusy(true);
    setError('');
    const byAgent = new Map<string, Set<string>>();
    for (const { agentId, model } of targets) {
      if (!byAgent.has(agentId)) byAgent.set(agentId, new Set());
      byAgent.get(agentId)!.add(model);
    }
    const settings: PatrolSettings = {
      enabled: true, projects: [projectId], issueIds: items.map(item => item.id),
      dispatch: { ...dispatch, permission },
      executor: { agents: Array.from(byAgent, ([agentId, models]) => ({ agentId, models: [...models], permission })) },
      issueRoutes: targets.map(({ id, agentId, model }) => ({ issueId: id, agentId, model })),
      capacity: automatic ? { automatic } : { automatic, teamLimit: Number(teamLimit), devices: { local: Number(local || teamLimit) } },
      repositories: [{ projectId, address: repo.trim() }],
      reviewer: reviewer && reviewer !== 'dispatch' ? { ...reviewer, permission: 'read-only' } : reviewer,
      escalation: null, syncLinear: true,
    };
    try {
      const result = await launch({ teamId, requestId, name: name.trim(), settings });
      if (!result.id || !result.settings?.enabled) throw new Error('未收到启用回执，请在自动化中核对。');
      setStarted(result.name || name.trim());
      notifyPatrolStateChange({ teamId, enabled: true, settings: result.settings });
    } catch (cause) {
      sending.current = false;
      setError(cause instanceof Error ? cause.message : '未能开启轮巡，请重试。');
    } finally { setBusy(false); }
  }

  if (started) return <footer><p role="status">已启用「{started}」 · {items.length} 项，按依赖执行</p>
    <button onClick={onContinue}>继续新建</button><a href="#/automation">查看轮巡 ↗</a></footer>;
  if (!open) return <footer><button onClick={onContinue}>继续新建</button>
    <button className="si-primary" onClick={() => setOpen(true)}>一键开启自动轮巡</button></footer>;

  return <form onSubmit={e => { e.preventDefault(); void confirm(); }}>
    <fieldset disabled={busy}>
      <h2>确认自动轮巡</h2>
      <p>{projectName} · 仅本次 {items.length} 项，按依赖执行。开启后将暂停并保留本团队当前轮巡。</p>
      <div className="si-cols">
        <label>轮巡名称<input maxLength={80} required value={name} onChange={e => setName(e.target.value)}/></label>
        {picker('调度智能体与模型', dispatch, setDispatch, true)}
      </div>
      <div className="si-cols">
        <label>团队并发上限<input type="number" min={1} max={999} required disabled={automatic} value={teamLimit}
          onChange={e => setTeamLimit(e.target.value)}/></label>
        <label>本机并发<input type="number" min={1} max={Number(teamLimit) || 999} disabled={automatic} value={local}
          placeholder={'沿用团队上限 ' + teamLimit} onChange={e => setLocal(e.target.value)}/></label>
      </div>
      <label className="si-check"><input type="checkbox" checked={automatic} onChange={e => setAutomatic(e.target.checked)}/>按设备负载自动调整并发</label>
      <div className="si-cols">
        <label>调度与执行权限<select value={permission} onChange={e => setPermission(e.target.value as PatrolPermission)}>
          <option value="workspace-write">工作区可写</option><option value="read-only">只读</option><option value="danger-full-access">完全权限</option>
        </select></label>
        <label>审核智能体与模型<select aria-label="审核智能体与模型" value={reviewer === null ? '' : reviewer === 'dispatch' ? 'dispatch' : pairKey(reviewer)} onChange={event => {
          const value = event.target.value;
          if (!value || value === 'dispatch') setReviewer(value === 'dispatch' ? 'dispatch' : null);
          else {
            const [agentId, model] = JSON.parse(value);
            setReviewer({ agentId, model });
          }
        }}>
          <option value="">关闭自动审核</option>
          <option value="dispatch">沿用调度智能体与模型</option>
          {choices.map(choice => <option key={pairKey(choice)} value={pairKey(choice)}>{choice.label}</option>)}
        </select></label>
      </div>
      <div>
        <label>仓库地址（必选）
          {repoLoading ? <span role="status">正在识别项目仓库…</span> : repoOptions?.candidates.length ?
            <select aria-label="选择仓库地址" required value={manualRepo ? 'manual' : repo} onChange={event => {
              const manual = event.target.value === 'manual';
              setManualRepo(manual);
              setRepo(manual ? '' : event.target.value);
            }}>
              <option value="">请选择本次轮巡的目标仓库</option>
              {repoOptions.candidates.map(address => <option key={address} value={address}>{address}</option>)}
              <option value="manual">手动填写其他仓库地址</option>
            </select> : null}
          {!repoLoading && (manualRepo || !repoOptions?.candidates.length) &&
            <input aria-label="手动填写仓库地址" required value={repo} maxLength={2048} placeholder="HTTPS、SSH Git 地址或本机 Git 仓库绝对路径" onChange={e => setRepo(e.target.value)}/>}
        </label>
        {repoOptions?.error ? <p role="status">{repoOptions.error}</p> : repoOptions && <p>
          {repoOptions.preferred.length > 1 ? '识别到多个仓库，请明确选择本次交付的目标。' :
            repoOptions.preferred.length === 1 ? '已从' + (repoOptions.source === 'project' ? '项目介绍' : '项目记忆') + '识别主仓库，请确认。' : '未识别到仓库，请填写目标地址。'}
          {' '}轮巡将使用此仓库的 dev 分支。
        </p>}
      </div>
      <div className="si-lanes"><b>执行智能体与模型</b>
        <button type="button" onClick={() => setTargets(items.map(item => ({ ...item, ...dispatch })))}>全部沿用调度</button>
        <button type="button" onClick={() => setTargets(items)}>恢复建单选择</button>
      </div>
      <div className="si-pool">{targets.map((row, i) =>
        <div key={row.id}>{picker(row.identifier + ' · ' + row.title, row, pair =>
          setTargets(targets.map((item, n) => n === i ? { ...item, ...pair } : item)))}</div>)}
      </div>
      {agents.some(a => catalogs[a.id]?.error) && <p>部分智能体的模型列表读取失败，仅显示已获取的模型。</p>}
      {error && <p role="alert">{error}</p>}
      <footer><button type="button" onClick={() => setOpen(false)}>取消</button>
        <button type="submit" className="si-primary" disabled={!name.trim() || repoLoading || !repo.trim()}>{busy ? '正在开启…' : '确认并开启轮巡'}</button></footer>
    </fieldset>
  </form>;
}
