/** 团队/成员/邀请的访问逻辑（TAN-9889 返工②）。 */
export declare const TEAM_ROLES: readonly ["owner", "admin", "member", "viewer"];
export type TeamRole = (typeof TEAM_ROLES)[number];
export interface TeamSummary {
    id: string;
    name: string;
    key: string;
    role: TeamRole;
    /** TAN-11021：团队分诊开关。 */
    triageEnabled?: boolean;
    /** TAN-11005：父团队 id（null = 根团队）。 */
    parentTeamId?: string | null;
    inheritStates?: boolean;
    inheritCycles?: boolean;
    inheritLabels?: boolean;
}
/** TAN-11005：团队层级与设置继承。 */
export type HierarchyDomain = 'states' | 'cycles' | 'labels';
export interface TeamRef {
    id: string;
    name: string;
    key: string;
    role: TeamRole | null;
}
export interface HierarchyChild extends TeamRef {
    inheritStates: boolean;
    inheritCycles: boolean;
    inheritLabels: boolean;
}
export interface ParentCandidate extends TeamRef {
    eligible: boolean;
    reason: 'ok' | 'self' | 'descendant' | 'no-access';
}
export interface DomainSource {
    domain: HierarchyDomain;
    sourceTeamId: string;
    from: {
        id: string;
        name: string;
        key: string;
    } | null;
    inherited: boolean;
    reason: 'own' | 'parent' | 'no-parent' | 'missing-parent' | 'cycle';
}
export interface TeamHierarchy {
    team: TeamRef;
    parent: TeamRef | null;
    ancestors: TeamRef[];
    children: HierarchyChild[];
    depth: number;
    settings: {
        inheritStates: boolean;
        inheritCycles: boolean;
        inheritLabels: boolean;
    };
    sources: Record<HierarchyDomain, DomainSource>;
    candidates: ParentCandidate[];
    permissions: {
        canEditSettings: boolean;
        canChangeParent: boolean;
    };
}
export interface SetParentInput {
    parentTeamId: string | null;
    inheritStates?: boolean;
    inheritCycles?: boolean;
    inheritLabels?: boolean;
}
export interface MemberView {
    userId: string;
    role: TeamRole;
    email: string | null;
    name: string | null;
}
export interface InviteView {
    id: string;
    email: string;
    role: TeamRole;
    expiresAt: string;
    acceptedAt: string | null;
    revokedAt: string | null;
}
export declare function canManage(role: TeamRole | undefined, action: string): boolean;
/** 从 hash 里取邀请 token（`#/teams/invite?token=...`）。 */
export declare function inviteTokenFromHash(hash: string | undefined): string | null;
export interface TeamsApiDeps {
    get<T>(path: string): Promise<T>;
    post<T>(path: string, body?: unknown): Promise<T>;
    patch<T>(path: string, body?: unknown): Promise<T>;
    /** TAN-11005：设置父团队用 PUT；未注入时该接口会返回明确错误而不是静默降级。 */
    put?<T>(path: string, body?: unknown): Promise<T>;
    del(path: string): Promise<void>;
}
export interface TeamsApi {
    listTeams(): Promise<TeamSummary[]>;
    listMembers(teamId: string): Promise<MemberView[]>;
    listInvites(teamId: string): Promise<InviteView[]>;
    invite(teamId: string, email: string, role: TeamRole): Promise<InviteView>;
    accept(token: string): Promise<{
        teamId: string;
        role: TeamRole;
    }>;
    removeMember(teamId: string, userId: string): Promise<void>;
    updateMemberRole(teamId: string, userId: string, role: TeamRole): Promise<void>;
    transferOwner(teamId: string, userId: string): Promise<void>;
    /** TAN-11021：更新团队分诊开关。 */
    updateSettings(teamId: string, input: {
        triageEnabled: boolean;
    }): Promise<{
        triageEnabled: boolean;
    }>;
    /** TAN-11005：读取团队层级与设置来源。 */
    getHierarchy(teamId: string): Promise<TeamHierarchy>;
    /** TAN-11005：设置/清除父团队（null = 升为根团队）。 */
    setParent(teamId: string, input: SetParentInput): Promise<TeamHierarchy>;
    /** TAN-11005：只改继承开关。 */
    setInheritance(teamId: string, input: {
        inheritStates?: boolean;
        inheritCycles?: boolean;
        inheritLabels?: boolean;
    }): Promise<TeamHierarchy>;
    listAudit(teamId: string, limit?: number): Promise<AuditEntry[]>;
}
export interface AuditEntry {
    id: string;
    actorId: string;
    action: string;
    at: string;
    [key: string]: unknown;
}
export declare function createTeamsApi(deps: TeamsApiDeps): TeamsApi;
