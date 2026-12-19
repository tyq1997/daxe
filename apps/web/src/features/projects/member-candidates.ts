import { createApiClient } from '../../lib/api.ts';
import { ACCESS_TOKEN_KEY, createSharedTokenStorage } from '../auth/session.ts';

export interface ProjectMemberCandidate {
  userId: string;
  name: string;
  email?: string | null;
}

export interface CandidateSelection {
  leadId: string;
  memberIds: string[];
}

export interface CandidateRefresherOptions {
  /** 测试可注入 mock loader；默认读取团队成员 API。 */
  load?: (teamIds: string[]) => Promise<ProjectMemberCandidate[]>;
  /** 清空旧选项并保存切换前的选择。 */
  prepare: () => CandidateSelection;
  apply: (candidates: ProjectMemberCandidate[], previous: CandidateSelection) => void;
  fail?: (error: unknown) => void;
}

/**
 * TAN-11014 返工：团队快速切换时，只有最新一次请求可以写回 UI。
 * 早一轮请求的迟到响应（成功或失败）直接丢弃，避免旧团队候选覆盖新团队候选。
 */
export function createCandidateRefresher(
  options: CandidateRefresherOptions,
): (teamIds: string[]) => void {
  let generation = 0;
  return (teamIds) => {
    const token = ++generation;
    const previous = options.prepare();
    const load = options.load ?? loadProjectMemberCandidates;
    void Promise.resolve()
      .then(() => load(teamIds))
      .then((candidates) => {
        if (token === generation) options.apply(candidates, previous);
      })
      .catch((error: unknown) => {
        if (token === generation) options.fail?.(error);
      });
  };
}

/**
 * TAN-11014：创建弹窗与项目详情共用同一套候选加载逻辑。
 * 候选只来自项目参与团队；同一用户属于多个团队时去重，保留可展示姓名。
 */
export async function loadProjectMemberCandidates(
  teamIds: string[],
): Promise<ProjectMemberCandidate[]> {
  const ids = [...new Set(teamIds.filter(Boolean))];
  if (ids.length === 0) return [];
  const client = createApiClient({
    bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
    onError: () => {},
  });
  const groups = await Promise.all(
    ids.map((teamId) =>
      client.get<{ items?: Array<{ userId?: string; id?: string; name?: string; email?: string }> }>(
        `/api/teams/${encodeURIComponent(teamId)}/members`,
      ),
    ),
  );
  const result = new Map<string, ProjectMemberCandidate>();
  for (const body of groups) {
    for (const item of body.items ?? []) {
      const userId = item.userId ?? item.id;
      if (!userId) continue;
      const existing = result.get(userId);
      if (existing) continue;
      result.set(userId, {
        userId,
        name: item.name?.trim() || item.email || userId,
        email: item.email ?? null,
      });
    }
  }
  return [...result.values()].sort((a, b) => a.name.localeCompare(b.name));
}
