import { type ReactElement } from 'react';
import { type ApiClient } from '../../lib/api.ts';
import { ProjectAgentsPanel, type AgentOption, type ProjectAgentsState, type ProjectAgentItem } from './ProjectAgentsPanel.ts';
export { ProjectAgentsPanel };
export type { AgentOption, ProjectAgentsState, ProjectAgentItem };
/** 容器：真实 API（项目默认 agent / 成员池 / 批量指派）。 */
export declare function ProjectAgents({ projectId, client: injected, }: {
    projectId: string;
    client?: ApiClient;
}): ReactElement;
