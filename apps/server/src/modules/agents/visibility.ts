import type { DbHandle } from '../../db/client.ts';

export function allDeviceAgentIds(db: DbHandle): Set<string> {
  const rows = db.sqlite.prepare(`
    SELECT a.id FROM agents a
    WHERE a.seed_source IS NULL OR a.seed_source != 'seed'
  `).all() as Array<{ id: string }>;
  return new Set(rows.map(row => row.id));
}

export function visibleAgentIds(db: DbHandle, ownerId: string, teams?: readonly string[]): Set<string> {
  const teamIds = teams ? JSON.stringify(teams) : null;
  const rows = db.sqlite.prepare(`
    SELECT a.id FROM agents a
    WHERE (a.team_id IS NULL AND a.owner_user_id = ?)
       OR (a.team_id IS NOT NULL AND (? IS NULL OR a.team_id IN (SELECT value FROM json_each(?))))
       OR EXISTS (SELECT 1 FROM agent_team_memberships m WHERE m.agent_id = a.id
                  AND (? IS NULL OR m.team_id IN (SELECT value FROM json_each(?))))
  `).all(ownerId, teamIds, teamIds, teamIds, teamIds) as Array<{ id: string }>;
  return new Set(rows.map(row => row.id));
}
