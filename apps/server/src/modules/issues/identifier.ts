/**
 * 团队事项编号分配：`<TEAM_KEY>-<n>`。
 *
 * 抽成共享函数，供 REST 创建与 AND-8 首次导入共用；事务内 UPSERT 计数器并
 * RETURNING 旧值，SQLite 行锁保证并发创建不会拿到同一个编号。
 */
import type { DbHandle } from '../../db/client.ts';

export function allocateIssueIdentifier(sqlite: DbHandle['sqlite'], teamId: string): string {
  const team = sqlite.prepare('SELECT key FROM teams WHERE id = ?').get(teamId) as
    { key: string } | undefined;
  if (!team) throw new Error(`team 不存在：${teamId}`);
  const row = sqlite
    .prepare(
      `insert into issue_counters (team_id, next_value)
       select ?, coalesce(max(c.next_value), 1) + 1
       from teams t join issue_counters c on c.team_id = t.id where t.key = ?
       on conflict(team_id) do update set next_value = excluded.next_value
       returning next_value - 1 as value`,
    )
    .get(teamId, team.key) as { value: number } | undefined;
  if (!row) throw new Error('编号分配失败');
  return `${team.key}-${row.value}`;
}

/**
 * TAN-11178：全量导入会把本地已有编号原样带到云端；必须把计数器推进到
 * 最大已用编号之后，否则手机端下一次分配会撞 UNIQUE(identifier)。
 */
export function observeIssueIdentifier(
  sqlite: DbHandle['sqlite'],
  teamId: string,
  identifier: string | null | undefined,
): void {
  const value = identifier?.trim();
  if (!value) return;
  const team = sqlite.prepare('SELECT key FROM teams WHERE id = ?').get(teamId) as
    | { key: string }
    | undefined;
  if (!team) return;
  const match = new RegExp(`^${team.key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(\\d+)$`).exec(
    value,
  );
  if (!match) return;
  const used = Number(match[1]);
  if (!Number.isFinite(used) || used < 1) return;
  sqlite
    .prepare(
      `INSERT INTO issue_counters (team_id, next_value) VALUES (?, ?)
       ON CONFLICT(team_id) DO UPDATE SET next_value = MAX(issue_counters.next_value, excluded.next_value)`,
    )
    .run(teamId, used + 1);
}
