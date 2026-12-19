import { createApiClient, type ApiClient } from '../../lib/api.ts';
import { agentBelongsToTeam, codexDisplayAgents } from '../agents/logic.ts';
import type { AgentRecord } from '../agents/types.ts';
/** AssigneePicker 的纯逻辑（.ts 便于 node 单测；.tsx 组件引用并再导出）。 */

export type AgentRuntimeStatus = 'idle' | 'working' | 'offline' | 'error' | 'paused';

export interface AgentOption {
  id: string;
  name: string;
  status: AgentRuntimeStatus;
  enabled: boolean;
  acceptsOfflineAssignment?: boolean;
  teamId?: string | null;
  teamIds?: string[];
  /** team=本机团队智能体；remote=远程设备/云 Agent（M7-4/M8-2）。 */
  source?: 'team' | 'remote';
  avatarUrl?: string;
}

export interface PersonOption {
  id: string;
  name: string;
  avatarUrl?: string;
}

export interface AssigneeValue {
  type: 'user' | 'agent';
  id: string;
}

const STATUS_LABEL: Record<AgentRuntimeStatus, string> = {
  idle: '空闲',
  working: '工作中',
  offline: '离线',
  error: '异常',
  paused: '禁用',
};

/** 不可选：禁用（paused/disabled）或离线。异常（error）仍可选，由使用方决定。 */
export function isAgentUnavailable(agent: Pick<AgentOption, 'enabled' | 'status' | 'acceptsOfflineAssignment'>): boolean {
  if (agent.enabled === false) return true;
  return agent.status === 'paused' || (agent.status === 'offline' && !agent.acceptsOfflineAssignment);
}

export function statusLabel(status: AgentRuntimeStatus): string {
  return STATUS_LABEL[status] ?? status;
}

/** 头像文字：取前两个词首字母 / 中文前两字。 */
export function initials(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '?';
  const parts = trimmed.split(/\s+/);
  if (parts.length >= 2) return `${parts[0]![0] ?? ''}${parts[1]![0] ?? ''}`.toUpperCase();
  return [...trimmed].slice(0, 2).join('').toUpperCase();
}

/** 头像底色：按 id 稳定取色。 */
export function avatarColor(id: string): string {
  const palette = ['#5E6AD2', '#27AE60', '#EB5757', '#F2994A', '#9B51E0', '#2D9CDB'];
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) % 997;
  return palette[hash % palette.length]!;
}

export async function loadAgentsFromApi(fetchImpl: typeof fetch = fetch, teamId?: string): Promise<AgentOption[]> {
  try {
    return await loadIssueAgents(createApiClient({ fetchImpl, onError: () => {} }), undefined, teamId);
  } catch (cause) {
    if (cause instanceof Error && 'status' in cause && cause.status) throw new Error(`加载智能体失败（HTTP ${cause.status}）`);
    throw cause;
  }
}

export async function loadIssueAgents(client: ApiClient, signal?: AbortSignal, teamId?: string): Promise<AgentOption[]> {
  const [registry, status] = await Promise.all([
    client.get<{ items?: AgentRecord[] }>('/api/agents', { signal }),
    client.get<{ items?: Array<{ agentId: string; status: AgentRuntimeStatus }> }>('/api/agents/status', { signal }),
  ]);
  const statuses = new Map((status.items ?? []).map(({ agentId, status }) => [agentId, status]));
  const eligible = (registry.items ?? []).filter((agent) =>
    !teamId || agentBelongsToTeam(agent, teamId) || !agent.teamId);
  return codexDisplayAgents(eligible, teamId).items.map((agent) => ({
    id: agent.id,
    name: agent.name,
    status: statuses.get(agent.id) ?? (agent.enabled ? 'offline' : 'paused'),
    enabled: agent.enabled,
    teamId: agent.teamId,
    teamIds: agent.teamIds,
    ...(agent.adapterType === 'external' ? { acceptsOfflineAssignment: true } : {}),
    source: agent.adapterType === 'external' ? 'remote' : 'team',
  }));
}

/** The scoped status API already checks agent visibility, including agents shared into the team. */
export async function issueAssignees(client: ApiClient, teamId?: string): Promise<{ agents: AgentOption[]; people: PersonOption[] }> {
  const [agents, members] = await Promise.all([
    loadIssueAgents(client, undefined, teamId),
    teamId
      ? client.get<{ items?: Array<{ userId: string; name?: string; email?: string }> }>(
        `/api/teams/${encodeURIComponent(teamId)}/members`,
      )
      : Promise.resolve({ items: [] }),
  ]);
  return {
    agents,
    people: (members.items ?? []).flatMap((member) => member.userId ? [{
      id: member.userId, name: member.name || member.email || member.userId,
    }] : []),
  };
}
