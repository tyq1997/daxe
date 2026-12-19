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

export function createCyclesApi(deps: CyclesApiDeps) {
  return {
    async list(teamId: string): Promise<CycleRecord[]> {
      const body = await deps.get<{ items?: CycleRecord[] }>(
        `/api/cycles?teamId=${encodeURIComponent(teamId)}`,
      );
      return body.items ?? [];
    },
    async create(teamId: string, input: { name?: string; startsAt?: string; cycleLengthDays?: number; timezone?: string }): Promise<CycleRecord> {
      return deps.post(`/api/cycles`, { teamId, ...input });
    },
    async update(id: string, input: { version: number; name?: string; enabled?: boolean; carryoverRule?: 'rollover' | 'none' }): Promise<CycleRecord> {
      return deps.patch(`/api/cycles/${encodeURIComponent(id)}`, input);
    },
    async setIssue(cycleId: string, issueId: string, cycle: string | null, reason?: string): Promise<void> {
      await deps.post(`/api/cycles/${encodeURIComponent(cycleId)}/issues`, { issueId, cycleId: cycle, reason });
    },
    async history(id: string): Promise<CycleHistory[]> {
      const body = await deps.get<{ items?: CycleHistory[] }>(
        `/api/cycles/${encodeURIComponent(id)}/history`,
      );
      return body.items ?? [];
    },
  };
}
