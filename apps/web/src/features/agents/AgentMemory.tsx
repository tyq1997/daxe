import { WorkbenchIcon } from './WorkbenchIcon.ts';
import { useEffect, useState } from 'react';
import type { ApiClient } from '../../lib/api.ts';
import { agentTeamHeaders } from './team-auth.ts';
import type { TeamOption } from '../teams/team-context.ts';

interface MemoryStatus {
  configured: boolean;
  workspace: string;
  injectContext: boolean;
  engine?: 'honcho' | 'sqlite-fts5';
  message?: string;
}

interface MemoryNote {
  id: string;
  content: string;
  peerId: string;
}

export function AgentMemory({ api, teams, currentTeamId }: {
  api: ApiClient;
  teams: TeamOption[];
  currentTeamId: string;
}): JSX.Element {
  const [team, setTeam] = useState('');
  const teamId = team || currentTeamId;
  const [status, setStatus] = useState<MemoryStatus | null>(null);
  const [query, setQuery] = useState('');
  const [content, setContent] = useState('');
  const [notes, setNotes] = useState<MemoryNote[] | null>(null);
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    setStatus(null);
    setNotes(null);
    setFeedback('');
    setQuery('');
    setContent('');
    if (teamId) {
      void api.get<MemoryStatus>('/api/agent-memory/status', { query: { teamId }, signal: controller.signal, headers: agentTeamHeaders(teamId) })
        .then((result) => { if (!controller.signal.aborted) setStatus(result); })
        .catch((error: unknown) => { if (!controller.signal.aborted) setFeedback(message(error)); });
    }
    return () => controller.abort();
  }, [api, teamId]);

  const submit = async (kind: 'search' | 'remember') => {
    setBusy(true);
    setFeedback('');
    try {
      if (kind === 'search') {
        const result = await api.post<{ items: MemoryNote[] }>('/api/agent-memory/search', { teamId, query }, { headers: agentTeamHeaders(teamId) });
        setNotes(result.items);
      } else {
        await api.post('/api/agent-memory/remember', { teamId, content }, { headers: agentTeamHeaders(teamId) });
        setContent('');
        setFeedback('已保存到团队记忆');
      }
    } catch (error) {
      setFeedback(message(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <details className="agent-form workbench-memory" aria-label="团队共享记忆">
      <summary><WorkbenchIcon name="memory" /><strong>共享记忆</strong>
        <span>{status?.engine === 'sqlite-fts5' ? '内置 SQLite' : 'Honcho'}</span>
        <WorkbenchIcon name="chevron" /></summary>
      {!teams.length && <p className="muted">创建或加入团队后，即可设置共享记忆。</p>}
      <label className="agent-field">
        <span>团队</span>
        <select value={teamId} disabled={busy || !teams.length} onChange={(event) => setTeam(event.target.value)}>
          <option value="" disabled>选择团队</option>
          {teams.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </label>
      {status && <p className="muted">
        {status.configured
          ? status.message ?? (status.engine === 'sqlite-fts5' ? '内置轻量记忆引擎 · 在线' : '已配置')
          : '请在 Daxe 服务端配置 Honcho'} · 工作区 <code>{status.workspace}</code>
      </p>}
      {status?.configured && <>
        <form onSubmit={(event) => { event.preventDefault(); if (query.trim()) void submit('search'); }}>
          <label className="agent-field">
            <span>搜索团队记忆</span>
            <input value={query} maxLength={1000} onChange={(event) => setQuery(event.target.value)} />
          </label>
          <button type="submit" disabled={busy || !query.trim()}>搜索</button>
        </form>
        {notes && (notes.length
          ? <ul>{notes.map((item) => <li key={item.id}>{item.content}</li>)}</ul>
          : <p>没有匹配的记忆</p>)}
        <form onSubmit={(event) => { event.preventDefault(); if (content.trim()) void submit('remember'); }}>
          <label className="agent-field">
            <span>添加项目知识或交接摘要</span>
            <textarea value={content} maxLength={4000} rows={3} onChange={(event) => setContent(event.target.value)} />
          </label>
          <button type="submit" disabled={busy || !content.trim()}>保存到记忆</button>
        </form>
      </>}
      {feedback && <p role="status">{feedback}</p>}
    </details>
  );
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : '共享记忆请求失败';
}
