/** 团队/成员/邀请的访问逻辑（TAN-9889 返工②）。 */

export const TEAM_ROLES = ['owner', 'admin', 'member', 'viewer'] as const;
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
  from: { id: string; name: string; key: string } | null;
  inherited: boolean;
  reason: 'own' | 'parent' | 'no-parent' | 'missing-parent' | 'cycle';
}

export interface TeamHierarchy {
  team: TeamRef;
  parent: TeamRef | null;
  ancestors: TeamRef[];
  children: HierarchyChild[];
  depth: number;
  settings: { inheritStates: boolean; inheritCycles: boolean; inheritLabels: boolean };
  sources: Record<HierarchyDomain, DomainSource>;
  candidates: ParentCandidate[];
  permissions: { canEditSettings: boolean; canChangeParent: boolean };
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

/** 客户端权限判断（与服务端矩阵一致，仅用于隐藏按钮；真正的门禁在服务端）。 */
const MATRIX: Record<TeamRole, string[]> = {
  owner: ['member.invite', 'member.remove', 'member.role.update', 'owner.transfer', 'settings.update', 'issue.triage'],
  admin: ['member.invite', 'member.remove', 'member.role.update', 'settings.update', 'issue.triage'],
  member: ['member.invite'],
  viewer: [],
};

export function canManage(role: TeamRole | undefined, action: string): boolean {
  if (!role) return false;
  return MATRIX[role].includes(action);
}

/** 从 hash 里取邀请 token（`#/teams/invite?token=...`）。 */
export function inviteTokenFromHash(hash: string | undefined): string | null {
  const value = (hash ?? '').trim();
  const index = value.indexOf('?');
  if (index < 0) return null;
  const token = new URLSearchParams(value.slice(index + 1)).get('token');
  return token && token.trim() ? token.trim() : null;
}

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
  createTeam(input: { name: string; key: string }): Promise<Pick<TeamSummary, 'id' | 'name' | 'key'>>;
  renameTeam(teamId: string, name: string): Promise<Pick<TeamSummary, 'id' | 'name'>>;
  deleteTeam(teamId: string): Promise<void>;
  listMembers(teamId: string): Promise<MemberView[]>;
  listInvites(teamId: string): Promise<InviteView[]>;
  invite(teamId: string, email: string, role: TeamRole): Promise<InviteView>;
  accept(token: string): Promise<{ teamId: string; role: TeamRole }>;
  removeMember(teamId: string, userId: string): Promise<void>;
  updateMemberRole(teamId: string, userId: string, role: TeamRole): Promise<void>;
  transferOwner(teamId: string, userId: string): Promise<void>;
  /** TAN-11021：更新团队分诊开关。 */
  updateSettings(teamId: string, input: { triageEnabled: boolean }): Promise<{ triageEnabled: boolean }>;
  /** TAN-11005：读取团队层级与设置来源。 */
  getHierarchy(teamId: string): Promise<TeamHierarchy>;
  /** TAN-11005：设置/清除父团队（null = 升为根团队）。 */
  setParent(teamId: string, input: SetParentInput): Promise<TeamHierarchy>;
  /** TAN-11005：只改继承开关。 */
  setInheritance(
    teamId: string,
    input: { inheritStates?: boolean; inheritCycles?: boolean; inheritLabels?: boolean },
  ): Promise<TeamHierarchy>;
  listAudit(teamId: string, limit?: number): Promise<AuditEntry[]>;
}

export interface AuditEntry {
  id: string;
  actorId: string;
  action: string;
  at: string;
  [key: string]: unknown;
}

export function createTeamsApi(deps: TeamsApiDeps): TeamsApi {
  return {
    async listTeams() {
      const body = await deps.get<{ items?: TeamSummary[] }>('/api/teams');
      return body.items ?? [];
    },
    createTeam(input) {
      return deps.post('/api/teams', input);
    },
    renameTeam(teamId, name) {
      return deps.patch(`/api/teams/${encodeURIComponent(teamId)}`, { name });
    },
    deleteTeam(teamId) {
      return deps.del(`/api/teams/${encodeURIComponent(teamId)}`);
    },
    async listMembers(teamId) {
      const body = await deps.get<{ items?: MemberView[] }>(
        `/api/teams/${encodeURIComponent(teamId)}/members`,
      );
      return body.items ?? [];
    },
    async listInvites(teamId) {
      const body = await deps.get<{ items?: InviteView[] }>(
        `/api/teams/${encodeURIComponent(teamId)}/invites`,
      );
      return body.items ?? [];
    },
    async invite(teamId, email, role) {
      const body = await deps.post<{ invite: InviteView }>(
        `/api/teams/${encodeURIComponent(teamId)}/invites`,
        { email, role },
      );
      return body.invite;
    },
    async accept(token) {
      return deps.post<{ teamId: string; role: TeamRole }>('/api/teams/invites/accept', { token });
    },
    async removeMember(teamId, userId) {
      await deps.del(`/api/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(userId)}`);
    },
    async updateMemberRole(teamId, userId, role) {
      await deps.patch(`/api/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(userId)}`, { role });
    },
    async transferOwner(teamId, userId) {
      await deps.post(`/api/teams/${encodeURIComponent(teamId)}/transfer-owner`, { userId });
    },
    async updateSettings(teamId, input) {
      return deps.patch(`/api/teams/${encodeURIComponent(teamId)}/settings`, input);
    },
    async getHierarchy(teamId) {
      return deps.get<TeamHierarchy>(`/api/teams/${encodeURIComponent(teamId)}/hierarchy`);
    },
    async setParent(teamId, input) {
      if (!deps.put) throw new Error('当前客户端未提供 PUT，无法修改父团队');
      return deps.put<TeamHierarchy>(`/api/teams/${encodeURIComponent(teamId)}/parent`, input);
    },
    async setInheritance(teamId, input) {
      return deps.patch<TeamHierarchy>(`/api/teams/${encodeURIComponent(teamId)}/inheritance`, input);
    },
    async listAudit(teamId, limit = 50) {
      const body = await deps.get<{ items?: AuditEntry[] }>(
        `/api/teams/${encodeURIComponent(teamId)}/audit?limit=${limit}`,
      );
      return body.items ?? [];
    },
  };
}