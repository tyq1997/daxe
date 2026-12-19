import { createApiClient, type ApiClient } from '../../lib/api.ts';
import type { WorkflowState, WorkflowStateCategory } from './types.ts';

let client: ApiClient = createApiClient();
/** 主入口在登录后注入带 Bearer 的客户端，保证状态配置 API 走真实身份。 */
export function configureWorkflowStatesApi(next: ApiClient): void {
  client = next;
}
const cache = new Map<string, WorkflowState[]>();
const pending = new Map<string, Promise<WorkflowState[]>>();

/** 团队状态配置；按团队缓存，切换团队后不会串用另一套状态。缓存含停用项，UI 按需过滤。 */
function load(teamId: string): Promise<WorkflowState[]> {
  const cached = cache.get(teamId);
  if (cached) return Promise.resolve(cached);
  const inFlight = pending.get(teamId);
  if (inFlight) return inFlight;
  const request = client
    .get<{ items: WorkflowState[] }>(`/api/teams/${encodeURIComponent(teamId)}/workflow-states`)
    .then((result) => {
      cache.set(teamId, result.items);
      return result.items;
    })
    .finally(() => pending.delete(teamId));
  pending.set(teamId, request);
  return request;
}

/** 使用者视角：只取启用中的状态。 */
export function workflowStates(teamId: string): Promise<WorkflowState[]> {
  return load(teamId).then((items) => items.filter((state) => state.isActive));
}

/** 管理员视角：含停用状态，用于工作流设置。 */
export function allWorkflowStates(teamId: string): Promise<WorkflowState[]> {
  return load(teamId);
}

export function cachedWorkflowStates(teamId: string): WorkflowState[] {
  return (cache.get(teamId) ?? []).filter((state) => state.isActive);
}

export function clearWorkflowStatesCache(teamId?: string): void {
  if (teamId) cache.delete(teamId);
  else cache.clear();
}

export interface WorkflowStateCreateInput {
  key: string;
  name: string;
  category: WorkflowStateCategory;
  position: number;
  color?: string;
  isActive?: boolean;
  isDefault?: boolean;
  replacesKey?: string | null;
}

export async function createWorkflowState(
  teamId: string,
  input: WorkflowStateCreateInput,
): Promise<WorkflowState> {
  const result = await client.post<WorkflowState>('/api/workflow-states', { teamId, ...input });
  clearWorkflowStatesCache(teamId);
  return result;
}

export async function updateWorkflowState(
  id: string,
  patch: Partial<
    Pick<WorkflowState, 'name' | 'category' | 'position' | 'color' | 'isActive' | 'isDefault' | 'replacesKey'>
  >,
): Promise<WorkflowState> {
  const result = await client.patch<WorkflowState>(`/api/workflow-states/${encodeURIComponent(id)}`, patch);
  clearWorkflowStatesCache();
  return result;
}

export async function deleteWorkflowState(id: string): Promise<void> {
  await client.delete(`/api/workflow-states/${encodeURIComponent(id)}`);
  clearWorkflowStatesCache();
}
