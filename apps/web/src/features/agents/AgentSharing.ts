import { createElement, useEffect, useState, type ReactElement } from 'react';
import { WorkbenchIcon } from './WorkbenchIcon.ts';

export interface SharedAgent {
  id: string;
  name: string;
  adapterType: string;
  teamId: string | null;
  envKeys: string[];
  /** 环境变量值已被服务端掩码为 ***。 */
  env?: Record<string, string>;
}

export interface AgentSharingApi {
  list(teamId: string | null): Promise<SharedAgent[]>;
  share(agentId: string, teamId: string | null): Promise<SharedAgent>;
}

export interface AgentSharingProps {
  api: AgentSharingApi;
  teams: Array<{ id: string; name: string; key: string }>;
  currentTeamId?: string | null;
  onChanged?: () => void;
}

/**
 * 个人/团队 Agent 共享（TAN-9891）。
 *
 * - 显示每个 Agent 的归属（个人 / 团队名）；
 * - 「共享到团队」「收回个人」调用服务端；
 * - 凭据只显示 key 与 🔒 掩码，永远不展示值（服务端也已掩码）。
 */
export function AgentSharing({ api, teams, currentTeamId = null, onChanged }: AgentSharingProps): ReactElement {
  const [agents, setAgents] = useState<SharedAgent[]>([]);
  const [filterTeam, setFilterTeam] = useState<string | null>(currentTeamId);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = async (teamId: string | null): Promise<void> => {
    setAgents(await api.list(teamId));
  };

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const list = await api.list(filterTeam);
        if (!cancelled) setAgents(list);
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : '加载 Agent 失败');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [filterTeam]);

  const toggle = async (agent: SharedAgent): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const next = agent.teamId ? null : teams[0]?.id ?? null;
      if (agent.teamId === null && !next) throw new Error('没有可共享的团队');
      await api.share(agent.id, next);
      await reload(filterTeam);
      onChanged?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '共享失败');
    } finally {
      setBusy(false);
    }
  };

  const teamName = (id: string | null): string =>
    id ? (teams.find((team) => team.id === id)?.name ?? id) : '个人';

  return createElement(
    'details',
    { className: 'agent-sharing', 'data-testid': 'agent-sharing' },
    createElement(
      'summary', null,
      createElement(WorkbenchIcon, { name: 'shared' }),
      createElement('strong', null, '团队共享'),
      createElement(WorkbenchIcon, { name: 'chevron' }),
    ),
    createElement(
      'select',
      {
        'aria-label': '按团队筛选 Agent',
        value: filterTeam ?? '',
        onChange: (event: { target: { value: string } }) => setFilterTeam(event.target.value || null),
      },
      createElement('option', { value: '' }, '全部'),
      ...teams.map((team) => createElement('option', { key: team.id, value: team.id }, team.name)),
    ),
    error ? createElement('p', { role: 'alert' }, error) : null,
    agents.length === 0
      ? createElement('p', null, '当前范围内没有可共享的智能体。')
      : createElement(
          'ul',
          { 'data-testid': 'agent-sharing-list' },
          ...agents.map((agent) =>
            createElement(
              'li',
              { key: agent.id, 'data-team': agent.teamId ?? 'personal' },
              `${agent.name} · ${teamName(agent.teamId)}`,
              agent.envKeys.length > 0
                ? createElement(
                    'span',
                    { className: 'agent-sharing__creds' },
                    ` 🔒 ${agent.envKeys.join(', ')}（值隐藏）`,
                  )
                : null,
              createElement(
                'button',
                { type: 'button', disabled: busy || (!agent.teamId && teams.length === 0), onClick: () => void toggle(agent) },
                agent.teamId ? '收回个人' : '共享到团队',
              ),
            ),
          ),
        ),
  );
}
