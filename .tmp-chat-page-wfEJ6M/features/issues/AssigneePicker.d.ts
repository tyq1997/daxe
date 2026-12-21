import { type AgentOption, type AssigneeValue, type PersonOption } from './assignee-model.ts';
export { avatarColor, initials, isAgentUnavailable, loadAgentsFromApi, statusLabel, type AgentOption, type AgentRuntimeStatus, type AssigneeValue, type PersonOption, } from './assignee-model.ts';
export interface AssigneePickerProps {
    value?: AssigneeValue | null;
    onChange: (next: AssigneeValue | null) => void;
    /** 测试/宿主注入；缺省用 loadAgentsFromApi() 拉 /api/agents/status。 */
    agents?: AgentOption[];
    people?: PersonOption[];
    loadAgents?: () => Promise<AgentOption[]>;
    searchPlaceholder?: string;
    teamId?: string;
}
export declare function AssigneePicker({ value, onChange, agents: injectedAgents, people, loadAgents, teamId, searchPlaceholder, }: AssigneePickerProps): JSX.Element;
