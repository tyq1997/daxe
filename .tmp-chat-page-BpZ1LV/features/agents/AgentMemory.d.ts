import type { ApiClient } from '../../lib/api.ts';
import type { TeamOption } from '../teams/team-context.ts';
export declare function AgentMemory({ api, teams, currentTeamId }: {
    api: ApiClient;
    teams: TeamOption[];
    currentTeamId: string;
}): JSX.Element;
