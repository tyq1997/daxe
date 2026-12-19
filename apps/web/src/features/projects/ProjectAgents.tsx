import { useEffect, useMemo, useState, type ReactElement } from 'react';
import { createApiClient, type ApiClient } from '../../lib/api.ts';
import { useAgentRegistryRevision } from '../../hooks/use-agent-registry-revision.ts';
import { loadIssueAgents } from '../issues/assignee-model.ts';
import { ProjectAgentsPanel,
  type AgentOption,
  type ProjectAgentsState,
  type ProjectAgentItem,
} from './ProjectAgentsPanel.ts';

export { ProjectAgentsPanel };
export type { AgentOption, ProjectAgentsState, ProjectAgentItem };

/** 容器：真实 API（项目默认 agent / 成员池 / 批量指派）。 */
export function ProjectAgents({
  projectId,
  client: injected,
}: {
  projectId: string;
  client?: ApiClient;
}): ReactElement {
  const client = useMemo(() => injected ?? createApiClient({ onError: () => {} }), [injected]);
  const [state, setState] = useState<ProjectAgentsState>({
    agents: [],
    defaultAgentId: null,
    autoAssignNewIssues: false,
  });
  const [options, setOptions] = useState<AgentOption[]>([]);
  const [previewCount, setPreviewCount] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  const registryRevision = useAgentRegistryRevision();
  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([
      client.get<{
        items: ProjectAgentItem[];
        defaultAgentId?: string | null;
        autoAssignNewIssues?: boolean;
      }>(`/api/projects/${encodeURIComponent(projectId)}/agents`, { signal: controller.signal }),
      loadIssueAgents(client, controller.signal),
    ])
      .then(([agents, registry]) => {
        if (controller.signal.aborted) return;
        setState((current) => ({
          ...current,
          agents: agents.items ?? [],
          defaultAgentId: agents.defaultAgentId ?? null,
          autoAssignNewIssues: Boolean(agents.autoAssignNewIssues),
        }));
        setOptions(registry);
      })
      .catch(() => { if (!controller.signal.aborted) setNotice('加载项目智能体失败'); });
    return () => controller.abort();
  }, [client, projectId, registryRevision]);

  const save = (next: ProjectAgentsState): void => {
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

  return (
    <ProjectAgentsPanel
      state={state}
      options={options}
      previewCount={previewCount}
      busy={busy}
      notice={notice}
      onToggleAuto={(enabled) => {
        const next = { ...state, autoAssignNewIssues: enabled };
        setState(next);
        save(next);
      }}
      onToggleDefault={(agentId) => {
        const next = { ...state, defaultAgentId: agentId };
        setState(next);
        save(next);
      }}
      onToggleMember={(agentId) => {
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
                  role: 'member' as const,
                  status: 'idle',
                  enabled: true,
                  activeRuns: 0,
                },
              ],
        };
        setState(next);
        save(next);
      }}
      onPreview={() => {
        void client
          .get<{ total: number }>(`/api/projects/${encodeURIComponent(projectId)}/agents/preview`)
          .then((preview) => setPreviewCount(preview.total))
          .catch(() => setNotice('预览失败'));
      }}
      onAssign={() => {
        setBusy(true);
        void client
          .post<{ assigned: number }>(`/api/projects/${encodeURIComponent(projectId)}/agents/assign`, {})
          .then((result) => setNotice(`已指派 ${result.assigned} 条`))
          .catch(() => setNotice('批量指派失败'))
          .finally(() => setBusy(false));
      }}
    />
  );
}