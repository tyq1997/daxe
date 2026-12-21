/** TAN-11021：分诊队列的前端访问封装（后端契约见 issues/schemas.ts TriageInputSchema）。 */
export declare const TRIAGE_STATE_LABEL: Record<string, string>;
export declare const TRIAGE_STATE_ORDER: readonly ["pending", "accepted", "deferred", "duplicate", "rejected"];
export interface TriageRequest {
    action: 'enqueue' | 'accept' | 'defer' | 'duplicate' | 'reject';
    reason?: string;
    source?: 'manual' | 'inbox' | 'import' | 'api' | 'agent';
    state?: string;
    priority?: 'none' | 'low' | 'medium' | 'high' | 'urgent';
    assigneeType?: 'user' | 'agent' | null;
    assigneeId?: string | null;
    duplicateOfId?: string;
}
export interface TriageApiDeps {
    post<T>(path: string, body?: unknown): Promise<T>;
}
export interface TriageResult {
    id: string;
    triageState: string | null;
    triageReason: string | null;
    version: number;
    [key: string]: unknown;
}
export declare function createTriageApi(deps: TriageApiDeps): {
    act(issueId: string, version: number, input: TriageRequest): Promise<TriageResult>;
};
/** 纯函数：按分诊状态分组，供视图与单测复用。 */
export declare function groupByTriageState<T extends {
    triageState?: string | null;
}>(issues: T[]): Array<{
    state: string;
    items: T[];
}>;
