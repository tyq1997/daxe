import { useEffect, useState, type ReactElement } from 'react';
import { createApiClient } from '../../lib/api.ts';
import { useAgentRegistryRevision } from '../../hooks/use-agent-registry-revision.ts';
import { readCurrentTeam } from '../teams/team-context.ts';
import type { AgentRecord } from '../agents/types.ts';
import { NativeChatPage } from './NativeChatPage.tsx';
import { codexDisplayAgents } from '../agents/logic.ts';
import { readChatDraft, writeChatDraft } from './native-state.ts';

export function ChatPage(): ReactElement {
  const params = new URLSearchParams(location.hash.split('?')[1] ?? '');
  const team = readCurrentTeam(globalThis.localStorage) ?? undefined;
  const selectionKey = 'daxe.chat.agent.' + (team ?? 'personal');
  const requested = params.get('agent');
  const saved = requested ?? readChatDraft(selectionKey);
  const [agents, setAgents] = useState<AgentRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const registryRevision = useAgentRegistryRevision();
  useEffect(() => {
    const controller = new AbortController();
    void createApiClient({ onError: () => {} })
      .get<{ items: AgentRecord[] }>('/api/agents', { signal: controller.signal })
      .then(({ items }) => { if (!controller.signal.aborted) { setAgents(items); setError(''); } })
      .catch((cause) => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '无法读取智能体');
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [registryRevision]);

  const { items, primary, aliases } = codexDisplayAgents(agents, team);
  const requestedId = saved && aliases.has(saved) ? primary?.id : saved;
  const current = items.find((agent) => agent.id === requestedId)
    ?? items.find((agent) => agent.enabled) ?? items[0];
  const currentId = current?.id;
  useEffect(() => {
    if (currentId) writeChatDraft(selectionKey, currentId);
  }, [currentId, selectionKey]);
  if (!current) {
    return <section className="chat-page__empty">
      {loading ? <p role="status">正在读取智能体…</p> : error ? <p role="alert">{error}</p> : <>
        <h1>还没有智能体</h1>
        <a href="#/agents?add=1" className="lw-secondary">添加智能体</a>
      </>}
    </section>;
  }

  const session = requested && current.id === requestedId ? params.get('session') : null;
  const agentSummaries = items.map((agent) => ({
    id: agent.id,
    name: agent.name,
    adapterType: agent.adapterType,
    platformId: agent.platformId ?? null,
    scope: agent.scope,
    deviceId: agent.deviceId ?? null,
    remotePlatform: agent.remotePlatform ?? null,
  }));
  return (
    <NativeChatPage
      key={team ?? 'personal'}
      agentId={current.id}
      name={current.name}
      initialSession={session}
      agents={agentSummaries}
    />
  );
}
