import { z } from 'zod';
import type { DbHandle } from '../../db/client.ts';

const choice = z.object({ id: z.string().trim().min(1).max(160), label: z.string().max(300) });
const model = choice.extend({
  group: z.string().max(200).optional(),
  efforts: z.array(choice).max(32).default([]),
  defaultEffort: z.string().max(80).optional(),
});
const metadata = z.object({
  key: z.string().min(1).max(512), name: z.string().min(1).max(256),
  isLocal: z.boolean(), online: z.boolean(),
  models: z.array(model).max(500),
  defaultModel: z.string().max(160).optional(),
});

// The physical host owns the authenticated tunnel. A desktop worker group is a display
// and selection key only and must never be accepted as a cloud execution device.
function table(db: DbHandle) {
  db.sqlite.exec(`CREATE TABLE IF NOT EXISTS desktop_agent_directory(
    agent_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, team_id TEXT NOT NULL,
    owner_id TEXT NOT NULL, metadata TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  return db.sqlite;
}

export function recordDesktopDirectory(db: DbHandle, host: string, owner: string,
  rows: { agentId: string; teamId: string | null; desktop: unknown }[], now: string) {
  const sql = table(db);
  sql.prepare('DELETE FROM desktop_agent_directory WHERE device_id=? AND owner_id=?').run(host, owner);
  const insert = sql.prepare('INSERT OR REPLACE INTO desktop_agent_directory VALUES(?,?,?,?,?,?)');
  for (const row of rows) {
    const parsed = metadata.safeParse(row.desktop);
    if (row.teamId && parsed.success)
      insert.run(row.agentId, host, row.teamId, owner, JSON.stringify(parsed.data), now);
  }
}

/** The latest desktop snapshot replaces historical probe rows for that host only. */
export function desktopAgentIds(db: DbHandle, deviceId: string, teamId: string, ownerId: string) {
  const rows = table(db).prepare(`SELECT agent_id FROM desktop_agent_directory
    WHERE device_id=? AND team_id=? AND owner_id=?`).all(deviceId, teamId, ownerId) as { agent_id: string }[];
  return new Set(rows.map(row => row.agent_id));
}

export function readDesktopDirectory(db: DbHandle, team: string, user: string) {
  const rows = table(db).prepare(`SELECT c.agent_id AS agentId, c.device_id AS deviceId,
    c.metadata, a.name AS agentName, a.adapter_type AS adapterType, a.enabled,
    a.chat_bridge_ready AS ready, c.updated_at AS updatedAt
    FROM desktop_agent_directory c JOIN devices d ON d.id=c.device_id AND d.owner_id=c.owner_id
    JOIN agents a ON a.id=c.agent_id AND a.owner_user_id=c.owner_id AND a.device_id=c.device_id
      AND a.team_id=c.team_id
    WHERE c.team_id=? AND c.owner_id=? AND (d.team_id IS NULL OR d.team_id=c.team_id)
      AND d.revoked_at IS NULL AND d.status!='revoked' ORDER BY c.device_id,a.name`)
    .all(team, user) as Array<{ metadata: string; enabled: number; ready: number; updatedAt: string }>;
  return rows.map(({ metadata, enabled, ready, ...row }) => ({
    ...row, desktop: JSON.parse(metadata), ready: Boolean(enabled && ready),
  }));
}
