import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { DbHandle } from '../../db/client.ts';

/**
 * TAN-11237 / TAN-11244：远端桥接平台注册表（单一事实来源）。
 * 5 类平台（DSH / WorkBuddy / Codex / Antigravity / Trae）共用同一份 Relay v4
 * 分发/签发协议，只按表切换桥接单文件。
 */
export const REMOTE_BRIDGE_PLATFORMS = ['dsh', 'workbuddy', 'codex', 'antigravity', 'trae'] as const;
export type RemoteBridgePlatform = (typeof REMOTE_BRIDGE_PLATFORMS)[number];

/** 需要远程登录控制面的平台；DSH 的登录由远端本机自行完成。 */
export const REMOTE_LOGIN_PLATFORMS = ['workbuddy', 'codex', 'antigravity', 'trae'] as const;
export type RemoteLoginPlatform = (typeof REMOTE_LOGIN_PLATFORMS)[number];

export const REMOTE_BRIDGE_FILES: Readonly<Record<RemoteBridgePlatform, string>> = {
  dsh: 'dsh-remote-bridge.mjs',
  workbuddy: 'workbuddy-remote-bridge.mjs',
  codex: 'codex-remote-bridge.mjs',
  antigravity: 'antigravity-remote-bridge.mjs',
  trae: 'trae-remote-bridge.mjs',
};

export const REMOTE_BRIDGE_PACKETS: Readonly<Record<RemoteBridgePlatform, string>> = {
  dsh: 'bridge',
  workbuddy: 'bridge-workbuddy',
  codex: 'bridge-codex',
  antigravity: 'bridge-antigravity',
  trae: 'bridge-trae',
};

const PLATFORM_BY_PACKET = new Map<string, RemoteBridgePlatform>(
  (Object.entries(REMOTE_BRIDGE_PACKETS) as Array<[RemoteBridgePlatform, string]>).map(([platform, packet]) => [packet, platform]),
);

export function isRemoteBridgePlatform(value: unknown): value is RemoteBridgePlatform {
  return typeof value === 'string' && (REMOTE_BRIDGE_PLATFORMS as readonly string[]).includes(value);
}

export function isRemoteLoginPlatform(value: unknown): value is RemoteLoginPlatform {
  return typeof value === 'string' && (REMOTE_LOGIN_PLATFORMS as readonly string[]).includes(value);
}

/** 桥接包分发按 packet 精确查表，未知 packet 一律不是桥接包。 */
export function platformForBridgePacket(packet: string): RemoteBridgePlatform | null {
  return PLATFORM_BY_PACKET.get(packet) ?? null;
}

/** 实时读取磁盘上的单文件桥接包；签发 sha256 与中继分发使用同一份字节。 */
export function readRemoteBridgeSource(platform: RemoteBridgePlatform): string {
  return readFileSync(new URL(`./${REMOTE_BRIDGE_FILES[platform]}`, import.meta.url), 'utf8');
}

export function remoteBridgeSha256(platform: RemoteBridgePlatform): string {
  return createHash('sha256').update(readRemoteBridgeSource(platform)).digest('hex');
}

function parseConfig(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

/**
 * 从 adapterConfig / platformConfig 读取 remotePlatform。
 * 两个配置列都写同一标记；优先 adapterConfig，缺失时回落 platformConfig。
 */
export function remotePlatformFromConfig(
  adapterConfig: unknown,
  platformConfig: unknown,
): RemoteBridgePlatform | null {
  for (const raw of [adapterConfig, platformConfig]) {
    const platform = parseConfig(raw)['remotePlatform'];
    if (isRemoteBridgePlatform(platform)) return platform;
  }
  return null;
}

/** 读取外部智能体已记录的远端桥接平台（只有 adapterType=external 才认）。 */
export function readAgentRemotePlatform(db: DbHandle, agentId: string): RemoteBridgePlatform | null {
  try {
    const row = db.sqlite.prepare(
      `SELECT adapter_type AS adapterType, adapter_config AS adapterConfig,
              platform_config AS platformConfig FROM agents WHERE id = ?`,
    ).get(agentId) as { adapterType?: string; adapterConfig?: string | null; platformConfig?: string | null } | undefined;
    if (!row || row.adapterType !== 'external') return null;
    return remotePlatformFromConfig(row.adapterConfig, row.platformConfig);
  } catch {
    return null;
  }
}
