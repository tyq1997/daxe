import { z } from 'zod';
import type { DbHandle } from '../../db/client.ts';

const mib = z.number().int().nonnegative().max(2 ** 32);
export const RemoteLoad = z.object({
  cpu: z.number().min(0).max(100).nullable(),
  pid: mib.positive().optional(), heapLimitMiB: mib.positive().optional(),
  totalMiB: mib.positive(), availableMiB: mib, rssMiB: mib, heapPercent: z.number().min(0).max(100),
  pressure: z.enum(['memory', 'cpu', 'recovering', 'normal']),
  active: z.number().int().min(0).max(10000), slots: z.number().int().min(0).max(100),
  instance: z.string().uuid(),
  host: z.string().trim().min(1).max(128).optional(),
  platform: z.string().trim().min(1).max(64).optional(),
}).strict().refine(s => s.availableMiB <= s.totalMiB);
type Sample = z.infer<typeof RemoteLoad>;
type Snapshot = Sample & { at: string; incident?: string; incidentAt?: string };
const offlineMs = 90000;
export function readRemoteLoad(db: DbHandle, id: string, now = Date.now()) {
  try {
    const raw = db.sqlite.prepare('SELECT sample FROM remote_bridge_load WHERE agent_id=?').get(id) as { sample: string } | undefined;
    if (!raw) return;
    const sample = JSON.parse(raw.sample) as Snapshot;
    const stale = now - Date.parse(sample.at) > offlineMs;
    return { ...sample, stale };
  } catch { return undefined; } // Legacy bridge has no resource samples.
}

function pressureLabel(sample?: Snapshot) {
  if (sample?.pressure === 'memory') return '失联前内存紧张，剩余 ' + sample.availableMiB + ' MiB，宿主堆使用率 ' + sample.heapPercent + '%';
  if (sample?.pressure === 'cpu') return '失联前 CPU 负载 ' + sample.cpu + '%';
  return '断线原因待确认';
}
export function recordRemoteLoad(db: DbHandle, id: string, sample: Sample, now = Date.now()) {
  db.sqlite.exec(`CREATE TABLE IF NOT EXISTS remote_bridge_load (
    agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE, sample TEXT NOT NULL)`);
  const last = readRemoteLoad(db, id, now);
  const at = new Date(now).toISOString();
  const restarted = last && last.instance !== sample.instance;
  const incident = last && (last.stale || restarted) && last.active
    ? { incident: (restarted ? '桥接已重新启动' : '桥接断线后重连') + '，此前有 ' + last.active + ' 个会话运行。' + pressureLabel(last), incidentAt: at }
    : last?.incident && last.incidentAt && now - Date.parse(last.incidentAt) < 3600000
      ? { incident: last.incident, incidentAt: last.incidentAt } : {};
  db.sqlite.prepare('INSERT OR REPLACE INTO remote_bridge_load(agent_id,sample) VALUES(?,?)')
    .run(id, JSON.stringify({ ...sample, at, ...incident }));
}

// Never infer that a remote process stopped merely because a heartbeat was lost.
export function remoteTurn(db: DbHandle, agentId: string, sessionId: string, now: number) {
  try {
    const row = db.sqlite.prepare(`SELECT o.id, o.status, o.created_at AS createdAt, o.updated_at AS updatedAt, p.last_poll AS poll,
      (o.error = 'DSH 未返回本次请求的文本回复') AS missingReply
      FROM remote_chat_outbox o LEFT JOIN remote_chat_presence p ON p.agent_id=o.agent_id
      WHERE o.agent_id=? AND o.session_id=? ORDER BY o.created_at DESC, o.rowid DESC LIMIT 1`)
      .get(agentId, sessionId) as { id: string; status: string; createdAt: string; updatedAt: string; poll: string | null; missingReply: number } | undefined;
    if (!row) return;
    const fresh = now - Date.parse(row.updatedAt) < offlineMs;
    const offline = !row.poll || now - Date.parse(row.poll) >= offlineMs;
    const load = readRemoteLoad(db, agentId, now);
    const pressure = load && !load.stale && load.pressure !== 'normal';
    const active = row.status === 'running' || row.status === 'pending';
    let reason: string | undefined;
    if (active && offline && !fresh) {
      reason = '远程桥接失联，' + pressureLabel(load) + '。请检查远端桥接进程及中继网络，重连后将核对原会话。';
    } else if (row.status === 'pending') {
      reason = pressure ? '等待远端领取，设备负载较高，桥接正在限流。' : '等待远端领取，尚未开始执行。';
    } else if (active && !fresh && !offline) {
      reason = pressure ? '远端资源紧张，等待原会话恢复。' : '远端桥接在线，等待原请求被领取或续租。';
    }
    return { ...row, fresh, offline, reason };
  } catch { return undefined; }
}
