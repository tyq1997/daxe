/**
 * TAN-11004 返修：派单与结果回写共用的团队状态规则。
 *
 * 规则全部来自 workflow_states：未开始类别可领取、进行中类别作为成功目标、
 * 已完成/已取消类别作为终态。团队尚无配置时退回旧六态语义，配置存在但没有
 * 可用目标时返回空值，让调用方给出可预测的结果（不派单 / 不改状态）。
 */
import type { DbHandle } from '../../db/client.ts';

export interface TeamStateRules {
  claimKeys(teamId: string): string[];
  reviewKey(teamId: string): string | null;
  terminalKeys(teamId: string): string[];
}

export function createTeamStateRules(handle: DbHandle): TeamStateRules {
  const db = handle.sqlite;

  const configured = (teamId: string): boolean => {
    const row = db
      .prepare('SELECT COUNT(*) AS n FROM workflow_states WHERE team_id = ?')
      .get(teamId) as { n: number } | undefined;
    return (row?.n ?? 0) > 0;
  };

  const activeKeys = (teamId: string, categories: readonly string[]): string[] => {
    if (categories.length === 0) return [];
    const placeholders = categories.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT key FROM workflow_states
          WHERE team_id = ? AND is_active = 1 AND category IN (${placeholders})
          ORDER BY position ASC, key ASC`,
      )
      .all(teamId, ...categories) as Array<{ key: string }>;
    return rows.map((row) => row.key);
  };

  return {
    claimKeys(teamId) {
      const keys = activeKeys(teamId, ['unstarted']);
      if (keys.length > 0) return keys;
      return configured(teamId) ? [] : ['todo'];
    },
    reviewKey(teamId) {
      const keys = activeKeys(teamId, ['started']);
      if (keys.length > 0) return keys[0] ?? null;
      return configured(teamId) ? null : 'in_review';
    },
    terminalKeys(teamId) {
      const keys = activeKeys(teamId, ['completed', 'canceled']);
      return keys.length > 0 ? keys : ['done', 'canceled'];
    },
  };
}
