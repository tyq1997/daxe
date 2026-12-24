import { z } from 'zod';
import type { DbHandle } from '../../db/client.ts';
import type { PatrolService } from './service.ts';

const count = z.number().int().nonnegative();
export const desktopOverview = z.object({
  teamId: z.string().min(1).max(160),
  items: z.array(z.object({
    id: z.string().min(1).max(200), name: z.string().max(500), enabled: z.boolean(),
    archived: z.boolean(), issueCount: count.optional(), doneCount: count.optional(),
    activeCount: count.optional(), mergeCount: count.optional(), waitCount: count.optional(),
    blockedCount: count.optional(),
  })).max(5000),
});
type Snapshot = z.infer<typeof desktopOverview>;

// Only counters and names leave the executor. Never import writable configs or acquire a lease.
export function desktopRows(service: PatrolService, teamId: string): Snapshot['items'] {
  return desktopOverview.shape.items.parse([false, true].flatMap(archived => service.configuredPatrols(archived)
    .filter(row => row.teamId === teamId)
    .map(row => {
      // One stale config must not suppress the rest of the desktop's list.
      let summary;
      try { summary = archived ? null : service.overview(row.id); }
      catch { summary = null; }
      return { id: row.id, name: row.name || '项目轮巡', enabled: !archived && Boolean(row.enabled), ...summary, archived };
    })));
}

function store(db: DbHandle) {
  db.sqlite.exec(`CREATE TABLE IF NOT EXISTS desktop_patrol_overviews(
    device_id TEXT PRIMARY KEY, team_id TEXT NOT NULL, owner_id TEXT NOT NULL,
    items TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  return db.sqlite;
}

export function saveDesktopRows(db: DbHandle, device: string, owner: string, input: Snapshot) {
  store(db).prepare(`INSERT OR REPLACE INTO desktop_patrol_overviews
    (device_id,team_id,owner_id,items,updated_at) VALUES(?,?,?,?,?)`)
    .run(device, input.teamId, owner, JSON.stringify(input.items), new Date().toISOString());
}

export function readDesktopRows(db: DbHandle, team: string, actor: string, archived: boolean) {
  const rows = store(db).prepare(`SELECT p.items, p.updated_at, d.id, d.name FROM desktop_patrol_overviews p
    JOIN devices d ON p.device_id=d.id AND d.owner_id=p.owner_id AND d.team_id=p.team_id
    WHERE p.team_id=? AND p.owner_id=? AND d.revoked_at IS NULL AND d.status!='revoked'
    ORDER BY p.updated_at DESC`).all(team, actor) as Array<{ items: string; updated_at: string; id: string; name: string }>;
  return rows.flatMap(row => (JSON.parse(row.items) as Snapshot['items'])
    .filter(item => item.archived === archived)
    .map(item => ({ ...item, teamId: team, desktopOnly: true, deviceId: row.id,
      deviceName: row.name, reportedAt: row.updated_at })));
}
