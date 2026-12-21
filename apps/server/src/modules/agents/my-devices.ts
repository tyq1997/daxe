import { hostname, totalmem } from 'node:os';
import type { DbHandle } from '../../db/client.ts';
import type { AgentView } from './schemas.ts';
import { readRemoteLoad } from '../chat/remote-load.ts';

export interface MyDeviceAgentSummary {
  id: string;
  name: string;
  adapterType: string;
  remotePlatform?: string | null;
  online: boolean;
}

export interface MyDeviceView {
  key: string;
  name: string;
  defaultName: string;
  customName: string | null;
  isLocal: boolean;
  host: string | null;
  platform: string | null;
  totalMiB: number | null;
  online: boolean;
  agents: MyDeviceAgentSummary[];
}

const OFFLINE_MS = 90_000;
const PLATFORM_SUFFIX_RE =
  /[\s\-_]*(?:dsh|codex(?:\s*cli)?|workbuddy|codebuddy|antigravity|claude(?:\s*code)?|gemini(?:\s*cli)?|trae|grok|openclaw|coze|cli)\s*$/i;
const GENERIC_PREFIX_RE = /^(?:远程|remote|云端|外部|external)?$/i;

function ensureTables(db: DbHandle): void {
  db.sqlite.exec(`
    CREATE TABLE IF NOT EXISTS user_device_names (
      device_key TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS user_device_agent_map (
      agent_id TEXT PRIMARY KEY,
      device_key TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}

function inferDevicePrefix(agentName: string): string | null {
  const cleaned = agentName.trim().replace(PLATFORM_SUFFIX_RE, '').trim();
  if (!cleaned || GENERIC_PREFIX_RE.test(cleaned)) return null;
  return cleaned;
}

function readPresenceMap(db: DbHandle): Map<string, number> {
  const map = new Map<string, number>();
  try {
    const rows = db.sqlite
      .prepare('SELECT agent_id, last_poll FROM remote_chat_presence')
      .all() as Array<{ agent_id: string; last_poll: string }>;
    for (const row of rows) {
      const ts = Date.parse(row.last_poll);
      if (Number.isFinite(ts)) map.set(row.agent_id, ts);
    }
  } catch {
    // Table may not exist yet on fresh databases.
  }
  return map;
}

function readPairedDeviceNames(db: DbHandle): Map<string, string> {
  const map = new Map<string, string>();
  try {
    const rows = db.sqlite
      .prepare('SELECT id, name FROM devices')
      .all() as Array<{ id: string; name: string }>;
    for (const row of rows) {
      if (row.id && row.name) map.set(row.id, row.name);
    }
  } catch {
    // Table may not exist yet.
  }
  return map;
}

export function listMyDevices(db: DbHandle, agents: readonly AgentView[], now = Date.now()): MyDeviceView[] {
  ensureTables(db);
  const customNames = new Map<string, string>();
  const nameRows = db.sqlite
    .prepare('SELECT device_key, name FROM user_device_names')
    .all() as Array<{ device_key: string; name: string }>;
  for (const row of nameRows) customNames.set(row.device_key, row.name);

  const manualMap = new Map<string, string>();
  const mapRows = db.sqlite
    .prepare('SELECT agent_id, device_key FROM user_device_agent_map')
    .all() as Array<{ agent_id: string; device_key: string }>;
  for (const row of mapRows) manualMap.set(row.agent_id, row.device_key);

  const presenceMap = readPresenceMap(db);
  const pairedNames = readPairedDeviceNames(db);

  const localHost = hostname();
  const localTotalMiB = Math.floor(totalmem() / 1048576);
  const devices = new Map<string, MyDeviceView>();

  const getOrCreate = (
    key: string,
    init: {
      defaultName: string;
      isLocal: boolean;
      host: string | null;
      platform: string | null;
      totalMiB: number | null;
    },
  ): MyDeviceView => {
    const existing = devices.get(key);
    if (existing) {
      if (!existing.host && init.host) existing.host = init.host;
      if (!existing.platform && init.platform) existing.platform = init.platform;
      if (!existing.totalMiB && init.totalMiB) existing.totalMiB = init.totalMiB;
      return existing;
    }
    const customName = customNames.get(key) ?? null;
    const created: MyDeviceView = {
      key,
      name: customName || init.defaultName,
      defaultName: init.defaultName,
      customName,
      isLocal: init.isLocal,
      host: init.host,
      platform: init.platform,
      totalMiB: init.totalMiB,
      online: init.isLocal,
      agents: [],
    };
    devices.set(key, created);
    return created;
  };

  const localAgents = agents.filter(
    (agent) => agent.scope === 'local' && !agent.deviceId && agent.adapterType !== 'external',
  );
  const remoteAgents = agents.filter(
    (agent) => agent.scope === 'remote' || Boolean(agent.deviceId) || agent.adapterType === 'external',
  );

  // Always include the local machine entry.
  const localDevice = getOrCreate('local', {
    defaultName: `本机（${localHost}）`,
    isLocal: true,
    host: localHost,
    platform: process.platform,
    totalMiB: localTotalMiB,
  });
  for (const agent of localAgents) {
    localDevice.agents.push({
      id: agent.id,
      name: agent.name,
      adapterType: agent.adapterType,
      remotePlatform: agent.remotePlatform ?? null,
      online: agent.enabled && agent.health === 'connected',
    });
  }

  // First pass: collect remote load feedback and map agents with explicit host/device/prefix.
  const remoteMeta = remoteAgents.map((agent) => {
    const load = readRemoteLoad(db, agent.id, now);
    const pollTs = presenceMap.get(agent.id) ?? 0;
    const online = Boolean(
      (load && !load.stale) ||
        (pollTs > 0 && now - pollTs < OFFLINE_MS) ||
        (agent.enabled && agent.health === 'connected'),
    );
    const prefix = inferDevicePrefix(agent.name);
    return { agent, load, online, prefix };
  });

  // Track which named device key owns a given totalMiB hardware signature so generic-named
  // remote agents (e.g. "远程 Antigravity") on the same host merge cleanly even before
  // their bridge reports `host`.
  const deviceKeyByTotalMiB = new Map<number, string>();
  for (const item of remoteMeta) {
    if (!item.load?.totalMiB) continue;
    const manualKey = manualMap.get(item.agent.id);
    if (manualKey) {
      deviceKeyByTotalMiB.set(item.load.totalMiB, manualKey);
    } else if (item.load.host) {
      deviceKeyByTotalMiB.set(item.load.totalMiB, `host:${item.load.host.toLowerCase()}`);
    } else if (item.prefix && !deviceKeyByTotalMiB.has(item.load.totalMiB)) {
      deviceKeyByTotalMiB.set(item.load.totalMiB, `inferred:${item.prefix.toLowerCase()}`);
    }
  }

  for (const { agent, load, online, prefix } of remoteMeta) {
    const manualKey = manualMap.get(agent.id);
    let key: string;
    let defaultName: string;

    if (manualKey) {
      key = manualKey;
      defaultName = load?.host || prefix || agent.name;
    } else if (load?.host) {
      key = `host:${load.host.toLowerCase()}`;
      defaultName = load.host;
    } else if (agent.deviceId) {
      key = `device:${agent.deviceId}`;
      defaultName = pairedNames.get(agent.deviceId) || agent.deviceId;
    } else if (prefix) {
      key = `inferred:${prefix.toLowerCase()}`;
      defaultName = prefix;
    } else if (load?.totalMiB && deviceKeyByTotalMiB.has(load.totalMiB)) {
      key = deviceKeyByTotalMiB.get(load.totalMiB)!;
      defaultName = devices.get(key)?.defaultName || `远程设备 (${Math.round(load.totalMiB / 1024)}GB)`;
    } else if (load?.totalMiB) {
      key = `hw:${load.totalMiB}`;
      defaultName = `远程设备 (${Math.round(load.totalMiB / 1024)}GB)`;
    } else {
      key = `agent:${agent.id}`;
      defaultName = agent.name;
    }

    const device = getOrCreate(key, {
      defaultName,
      isLocal: false,
      host: load?.host ?? null,
      platform: load?.platform ?? null,
      totalMiB: load?.totalMiB ?? null,
    });
    if (online) device.online = true;
    device.agents.push({
      id: agent.id,
      name: agent.name,
      adapterType: agent.adapterType,
      remotePlatform: agent.remotePlatform ?? null,
      online,
    });
  }

  return [...devices.values()].sort((a, b) => {
    if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
    if (a.online !== b.online) return a.online ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-CN');
  });
}

export function renameMyDevice(db: DbHandle, deviceKey: string, name: string): { key: string; name: string } {
  ensureTables(db);
  const trimmedKey = deviceKey.trim();
  const trimmedName = name.trim();
  if (!trimmedKey || trimmedKey.length > 160) {
    throw new Error('无效的设备标识');
  }
  const now = new Date().toISOString();
  if (!trimmedName) {
    db.sqlite.prepare('DELETE FROM user_device_names WHERE device_key = ?').run(trimmedKey);
    return { key: trimmedKey, name: '' };
  }
  db.sqlite
    .prepare(
      `INSERT INTO user_device_names (device_key, name, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(device_key) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at`,
    )
    .run(trimmedKey, trimmedName.slice(0, 64), now);
  return { key: trimmedKey, name: trimmedName.slice(0, 64) };
}
