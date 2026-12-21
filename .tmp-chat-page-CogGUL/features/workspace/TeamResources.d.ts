import { type CreateResourceInput, type ResourceCandidate, type TeamResource, type UpdateResourceInput } from './resources-api.ts';
export interface TeamResourcesState {
    items: TeamResource[];
    loading: boolean;
    error: string;
    reload(): Promise<void>;
    add(input: CreateResourceInput): Promise<TeamResource>;
    update(resourceId: string, input: UpdateResourceInput): Promise<TeamResource>;
    remove(resourceId: string): Promise<void>;
    search(query: string, limit?: number): Promise<ResourceCandidate[]>;
}
export declare function useTeamResources(teamId: string | null): TeamResourcesState;
export declare function TeamResourcesPanel({ teamId, state }: {
    teamId: string | null;
    state: TeamResourcesState;
}): JSX.Element;
export declare function TeamResourceGrid({ items, onAdd }: {
    items: TeamResource[];
    onAdd: () => void;
}): JSX.Element;
