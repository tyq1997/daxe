import { type ReactElement } from 'react';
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
    teams: Array<{
        id: string;
        name: string;
        key: string;
    }>;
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
export declare function AgentSharing({ api, teams, currentTeamId, onChanged }: AgentSharingProps): ReactElement;
