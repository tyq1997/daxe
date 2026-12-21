import { type ReactElement } from 'react';
export interface ProjectAgentItem {
    agentId: string;
    name: string;
    role: 'lead' | 'member';
    status: string;
    enabled: boolean;
    activeRuns: number;
}
export interface ProjectAgentsState {
    agents: ProjectAgentItem[];
    defaultAgentId: string | null;
    autoAssignNewIssues: boolean;
}
export interface AgentOption {
    id: string;
    name: string;
    status: string;
    enabled: boolean;
}
export interface ProjectAgentsPanelProps {
    state: ProjectAgentsState;
    options: AgentOption[];
    previewCount?: number;
    busy?: boolean;
    notice?: string;
    onToggleDefault?: (agentId: string | null) => void;
    onToggleAuto?: (enabled: boolean) => void;
    onToggleMember?: (agentId: string) => void;
    onPreview?: () => void;
    onAssign?: () => void;
}
/** 纯展示面板（.ts + createElement，便于 Node 直接渲染测试）。 */
export declare function ProjectAgentsPanel(props: ProjectAgentsPanelProps): ReactElement;
