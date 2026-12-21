import { createElement, useEffect, useState } from 'react';
/**
 * 个人/团队 Agent 共享（TAN-9891）。
 *
 * - 显示每个 Agent 的归属（个人 / 团队名）；
 * - 「共享到团队」「收回个人」调用服务端；
 * - 凭据只显示 key 与 🔒 掩码，永远不展示值（服务端也已掩码）。
 */
export function AgentSharing({ api, teams, currentTeamId = null, onChanged }) {
    const [agents, setAgents] = useState([]);
    const [filterTeam, setFilterTeam] = useState(currentTeamId);
    const [error, setError] = useState(null);
    const [busy, setBusy] = useState(false);
    const reload = async (teamId) => {
        setAgents(await api.list(teamId));
    };
    useEffect(() => {
        let cancelled = false;
        void (async () => {
            try {
                const list = await api.list(filterTeam);
                if (!cancelled)
                    setAgents(list);
            }
            catch (cause) {
                if (!cancelled)
                    setError(cause instanceof Error ? cause.message : '加载 Agent 失败');
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [filterTeam]);
    const toggle = async (agent) => {
        setBusy(true);
        setError(null);
        try {
            const next = agent.teamId ? null : teams[0]?.id ?? null;
            if (agent.teamId === null && !next)
                throw new Error('没有可共享的团队');
            await api.share(agent.id, next);
            await reload(filterTeam);
            onChanged?.();
        }
        catch (cause) {
            setError(cause instanceof Error ? cause.message : '共享失败');
        }
        finally {
            setBusy(false);
        }
    };
    const teamName = (id) => id ? (teams.find((team) => team.id === id)?.name ?? id) : '个人';
    return createElement('section', { className: 'agent-sharing', 'data-testid': 'agent-sharing' }, createElement('h2', null, 'Agent 共享'), createElement('select', {
        'aria-label': '按团队筛选 Agent',
        value: filterTeam ?? '',
        onChange: (event) => setFilterTeam(event.target.value || null),
    }, createElement('option', { value: '' }, '全部'), ...teams.map((team) => createElement('option', { key: team.id, value: team.id }, team.name))), error ? createElement('p', { role: 'alert' }, error) : null, agents.length === 0
        ? createElement('p', null, '没有 Agent')
        : createElement('ul', { 'data-testid': 'agent-sharing-list' }, ...agents.map((agent) => createElement('li', { key: agent.id, 'data-team': agent.teamId ?? 'personal' }, `${agent.name} · ${teamName(agent.teamId)}`, agent.envKeys.length > 0
            ? createElement('span', { className: 'agent-sharing__creds' }, ` 🔒 ${agent.envKeys.join(', ')}（值隐藏）`)
            : null, createElement('button', { type: 'button', disabled: busy, onClick: () => void toggle(agent) }, agent.teamId ? '收回个人' : '共享到团队')))));
}
//# sourceMappingURL=AgentSharing.js.map