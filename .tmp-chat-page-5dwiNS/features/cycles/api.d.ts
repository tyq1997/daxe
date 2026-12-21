/** TAN-11022：团队周期前端访问封装。 */
export interface CycleRecord {
    id: string;
    teamId: string;
    name: string;
    number: number;
    startsAt: string;
    endsAt: string;
    timezone: string;
    status: 'upcoming' | 'active' | 'completed';
    enabled: boolean;
    carryoverRule: 'rollover' | 'none';
    issueCount: number;
    completedCount: number;
    progress: number;
    createdAt: string;
    updatedAt: string;
    version: number;
}
export interface CycleHistory {
    id: string;
    kind: string;
    actorId: string;
    reason: string | null;
    createdAt: string;
}
export interface CyclesApiDeps {
    get<T>(path: string): Promise<T>;
    post<T>(path: string, body?: unknown): Promise<T>;
    patch<T>(path: string, body?: unknown): Promise<T>;
}
export declare function createCyclesApi(deps: CyclesApiDeps): {
    list(teamId: string): Promise<CycleRecord[]>;
    create(teamId: string, input: {
        name?: string;
        startsAt?: string;
        cycleLengthDays?: number;
        timezone?: string;
    }): Promise<CycleRecord>;
    update(id: string, input: {
        version: number;
        name?: string;
        enabled?: boolean;
        carryoverRule?: "rollover" | "none";
    }): Promise<CycleRecord>;
    setIssue(cycleId: string, issueId: string, cycle: string | null, reason?: string): Promise<void>;
    history(id: string): Promise<CycleHistory[]>;
};
