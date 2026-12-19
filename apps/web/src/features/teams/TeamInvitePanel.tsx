import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { canManage, type TeamSummary, type TeamsApi } from './api.ts';
import { createApiClient } from '../../lib/api.ts';
import { agentTeamHeaders } from '../agents/team-auth.ts';
import { useAgentRegistryRevision } from '../../hooks/use-agent-registry-revision.ts';
import { agentBelongsToTeam, codexDisplayAgents, usesDefaultCodexHistory } from '../agents/logic.ts';
import type { AgentRecord } from '../agents/types.ts';

export function TeamInvitePanel({ api, team, signedIn }: { api: TeamsApi; team: TeamSummary; signedIn: boolean }) {
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'member' | 'admin' | 'viewer'>('member');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [availableAgents, setAvailableAgents] = useState<AgentRecord[]>([]);
  const [agentListState, setAgentListState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [selectedAgent, setSelectedAgent] = useState('');
  const [addingAgent, setAddingAgent] = useState(false);
  const agentApi = useMemo(() => createApiClient({ onError: () => {} }), []);
  const emailField = useRef<HTMLInputElement>(null);
  const canInvite = canManage(team.role, 'member.invite');
  const canAddAgent = canManage(team.role, 'settings.update');
  const teamId = encodeURIComponent(team.id);
  const registryRevision = useAgentRegistryRevision(canAddAgent);

  useEffect(() => { if (signedIn && canInvite) emailField.current?.focus(); }, [signedIn, canInvite]);
  useEffect(() => {
    if (!canAddAgent) return;
    const controller = new AbortController();
    void agentApi.get<{ items: AgentRecord[] }>('/api/agents', {
      signal: controller.signal, headers: agentTeamHeaders(),
    }).then(({ items }) => {
      if (controller.signal.aborted) return;
      const hasCodex = items.some((agent) => agentBelongsToTeam(agent, team.id) && usesDefaultCodexHistory(agent));
      const available = codexDisplayAgents(items.filter((agent) => !agentBelongsToTeam(agent, team.id) &&
        !(hasCodex && usesDefaultCodexHistory(agent)))).items;
      setAvailableAgents(available);
      setSelectedAgent((id) => available.some((agent) => agent.id === id) ? id : '');
      setAgentListState('ready');
    }).catch(() => {
      if (controller.signal.aborted) return;
      setAvailableAgents([]);
      setSelectedAgent('');
      setAgentListState('failed');
    });
    return () => controller.abort();
  }, [agentApi, canAddAgent, registryRevision, signedIn, team.id]);

  const send = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy || !canInvite || !signedIn || !email.trim()) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const invite = await api.invite(team.id, email.trim(), role);
      setNotice(`已创建发给 ${invite.email} 的邀请`);
      setEmail('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '邀请失败，请重试');
    } finally {
      setBusy(false);
    }
  };

  const addExisting = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (addingAgent || !canAddAgent || !availableAgents.some(({ id }) => id === selectedAgent)) return;
    setAddingAgent(true);
    setError('');
    setNotice('');
    try {
      const added = await agentApi.put<AgentRecord>(`/api/agents/${encodeURIComponent(selectedAgent)}/teams/${teamId}`,
        {}, { headers: agentTeamHeaders(team.id) });
      setAvailableAgents((items) => items.filter((agent) => agent.id !== added.id));
      setSelectedAgent('');
      setNotice(`${added.name} 已加入 ${team.name}`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '添加智能体失败');
    } finally {
      setAddingAgent(false);
    }
  };

  return <section className="team-invite-panel" aria-labelledby="team-invite-title">
    <header>
      <div><h1 id="team-invite-title">添加成员</h1><p>{team.name}</p></div>
      <a className="lw-secondary" href={`#/teams/settings?teamId=${teamId}`}>团队设置</a>
    </header>
    {canInvite && signedIn && <form onSubmit={(event) => void send(event)}>
      <label>邀请邮箱<input ref={emailField} type="email" required value={email}
        placeholder="name@example.com" onChange={(event) => setEmail(event.target.value)} /></label>
      <label>角色<select value={role} onChange={(event) => setRole(event.target.value as typeof role)}>
        <option value="member">成员</option><option value="admin">管理员</option><option value="viewer">仅查看</option>
      </select></label>
      <button className="lw-primary" type="submit" disabled={busy}>{busy ? '发送中…' : '发送邀请'}</button>
    </form>}
    {canInvite && !signedIn && <p className="team-invite-panel__login">登录后即可发送邮件邀请。 <a href="#/login">前往登录</a></p>}
    {!canInvite && <p>当前角色没有邀请权限。</p>}
    {error && <p role="alert" className="teams-error">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {canAddAgent && <section className="team-invite-panel__agent">
      <h2>添加已接入的智能体</h2>
      {agentListState === 'loading' && <p className="lw-muted" role="status">正在读取智能体…</p>}
      {agentListState === 'failed' && <p role="alert" className="teams-error">读取智能体失败，请刷新后重试。</p>}
      {agentListState === 'ready' && availableAgents.length === 0 &&
        <p className="lw-muted">暂无可加入的智能体。在「智能体」页面接入后，可从这里选择。</p>}
      {availableAgents.length > 0 && <form className="team-invite-panel__agent-form" onSubmit={(event) => void addExisting(event)}>
        <label>现有智能体<select value={selectedAgent} onChange={(event) => setSelectedAgent(event.target.value)}>
          <option value="">选择已接入的智能体</option>
          {availableAgents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
        </select></label>
        <button className="lw-primary" type="submit" disabled={!selectedAgent || addingAgent}>加入团队</button>
      </form>}
    </section>}
  </section>;
}
