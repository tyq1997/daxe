import { z } from 'zod';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import type { MemoryScopeKey } from './backend.ts';

export const LibraryToolFields = {
  memoryScope: z.enum(['team', 'project']).optional(),
  projectId: z.string().trim().min(1).max(128).nullish(),
};

export function resolveLibraryToolScope(
  db: DbHandle, teamId: string, userId: string,
  input: { memoryScope?: 'team' | 'project'; projectId?: string | null },
  current?: MemoryScopeKey,
): MemoryScopeKey | undefined {
  if (!input.memoryScope) return current;
  if ((input.memoryScope === 'project') !== Boolean(input.projectId)) {
    throw appError('VALIDATION_ERROR', '项目记忆需要提供项目 ID，团队记忆不接受项目 ID');
  }
  if (current?.projectId && current.projectId !== input.projectId) {
    throw appError('FORBIDDEN', '所选记忆范围与当前连接的项目授权不一致');
  }
  if (input.projectId && !db.sqlite.prepare(
    `SELECT 1 FROM projects WHERE id = ? AND (team_id = ? OR EXISTS (
      SELECT 1 FROM project_teams WHERE project_id = ? AND team_id = ?))`,
  ).get(input.projectId, teamId, input.projectId, teamId)) {
    throw appError('FORBIDDEN', '项目不属于当前团队');
  }
  return { teamId, userId, projectId: input.projectId ?? null, shared: true };
}
