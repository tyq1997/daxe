import { jsx as _jsx } from "react/jsx-runtime";
import { useEffect, useMemo, useState } from 'react';
import { createApiClient } from "../../lib/api.js";
import { ProjectAgentsPanel, } from "./ProjectAgentsPanel.js";
export { ProjectAgentsPanel };
/** 容器：真实 API（项目默认 agent / 成员池 / 批量指派）。 */
export function ProjectAgents({ projectId, client: injected, }) {
    const client = useMemo(() => injected ?? createApiClient({ onError: () => { } }), [injected]);
    const [state, setState] = useState({
        agents: [],
        defaultAgentId: null,
        autoAssignNewIssues: false,
    });
    const [options, setOptions] = useState([]);
    const [previewCount, setPreviewCount] = useState(0);
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState('');
    useEffect(() => {
        void Promise.all([
            client.get(`/api/projects/${encodeURIComponent(projectId)}/agents`),
            client.get('/api/agents'),
        ])
            .then(([agents, registry]) => {
            setState((current) => ({
                ...current,
                agents: agents.items ?? [],
                defaultAgentId: agents.defaultAgentId ?? null,
                autoAssignNewIssues: Boolean(agents.autoAssignNewIssues),
            }));
            setOptions(registry.items ?? []);
        })
            .catch(() => setNotice('加载项目智能体失败'));
    }, [client, projectId]);
    const save = (next) => {
        setBusy(true);
        void client
            .request(`/api/projects/${encodeURIComponent(projectId)}/agents`, {
            method: 'PUT',
            body: {
                defaultAgentId: next.defaultAgentId,
                autoAssignNewIssues: next.autoAssignNewIssues,
                agents: next.agents.map((agent) => ({ agentId: agent.agentId, role: agent.role })),
            },
        })
            .then(() => setNotice('已保存'))
            .catch(() => setNotice('保存失败'))
            .finally(() => setBusy(false));
    };
    return (_jsx(ProjectAgentsPanel, { state: state, options: options, previewCount: previewCount, busy: busy, notice: notice, onToggleAuto: (enabled) => {
            const next = { ...state, autoAssignNewIssues: enabled };
            setState(next);
            save(next);
        }, onToggleDefault: (agentId) => {
            const next = { ...state, defaultAgentId: agentId };
            setState(next);
            save(next);
        }, onToggleMember: (agentId) => {
            const exists = state.agents.some((agent) => agent.agentId === agentId);
            const next = {
                ...state,
                agents: exists
                    ? state.agents.filter((agent) => agent.agentId !== agentId)
                    : [
                        ...state.agents,
                        {
                            agentId,
                            name: options.find((option) => option.id === agentId)?.name ?? agentId,
                            role: 'member',
                            status: 'idle',
                            enabled: true,
                            activeRuns: 0,
                        },
                    ],
            };
            setState(next);
            save(next);
        }, onPreview: () => {
            void client
                .get(`/api/projects/${encodeURIComponent(projectId)}/agents/preview`)
                .then((preview) => setPreviewCount(preview.total))
                .catch(() => setNotice('预览失败'));
        }, onAssign: () => {
            setBusy(true);
            void client
                .post(`/api/projects/${encodeURIComponent(projectId)}/agents/assign`, {})
                .then((result) => setNotice(`已指派 ${result.assigned} 条`))
                .catch(() => setNotice('批量指派失败'))
                .finally(() => setBusy(false));
        } }));
}
//# sourceMappingURL=ProjectAgents.js.map