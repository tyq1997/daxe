import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';

/** Team IDs are unique. A short key must identify one team in the caller's scope. */
export function resolveTeamReference(handle: DbHandle, ref: string, allowed?: readonly string[]): string {
  const matches = handle.sqlite.prepare('SELECT id FROM teams WHERE id = ? OR key = ?')
    .all(ref, ref.toUpperCase()) as Array<{ id: string }>;
  const exact = matches.find(team => team.id === ref);
  const candidates = exact ? [exact] : matches;
  if (!candidates.length) throw appError('NOT_FOUND', `团队不存在：${ref}`);
  const visible = candidates.filter(team => !allowed || allowed.includes(team.id));
  if (!visible.length) throw appError('FORBIDDEN', '团队不在凭据授权范围内');
  if (visible.length > 1) throw appError('VALIDATION_ERROR', '多个团队使用这个标识，请指定团队 ID');
  return visible[0]!.id;
}
