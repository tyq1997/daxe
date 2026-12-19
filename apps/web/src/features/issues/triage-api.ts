/** TAN-11021：分诊队列的前端访问封装（后端契约见 issues/schemas.ts TriageInputSchema）。 */

export const TRIAGE_STATE_LABEL: Record<string, string> = {
  pending: '待分诊',
  accepted: '已接受',
  deferred: '已延后',
  rejected: '已拒绝',
  duplicate: '重复',
};

export const TRIAGE_STATE_ORDER = ['pending', 'accepted', 'deferred', 'duplicate', 'rejected'] as const;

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

export function createTriageApi(deps: TriageApiDeps) {
  return {
    async act(issueId: string, version: number, input: TriageRequest): Promise<TriageResult> {
      return deps.post(`/api/issues/${encodeURIComponent(issueId)}/triage`, { version, ...input });
    },
  };
}

/** 纯函数：按分诊状态分组，供视图与单测复用。 */
export function groupByTriageState<T extends { triageState?: string | null }>(
  issues: T[],
): Array<{ state: string; items: T[] }> {
  return TRIAGE_STATE_ORDER.map((state) => ({
    state,
    items: issues.filter((issue) => issue.triageState === state),
  })).filter((group) => group.items.length > 0);
}
