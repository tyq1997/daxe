import { resolvePlatformId } from '@daex/core';
import type { AgentView, PlatformConfig } from './schemas.ts';
import { remotePlatformFromConfig } from '../chat/remote-bridges.ts';

/** agents 表行（SQLite：布尔是 0/1，JSON 字段是 TEXT）。 */
export interface AgentRow {
  id: string;
  name: string;
  description: string | null;
  presetKey: string | null;
  adapterType: string;
  command: string | null;
  args: string;
  detectArgs: string;
  env: string;
  cwd: string | null;
  deviceId: string | null;
  scope: string;
  teamId: string | null;
  enabled: boolean | number;
  installedVersion: string | null;
  availableModels: string;
  health: string;
  healthDetail: string | null;
  lastHeartbeatAt: string | null;
  maxConcurrentRuns: number;
  unlimitedConcurrency: boolean | number;
  modelRef: string | null;
  autoProcessMode: string;
  autoProcessLabels: string;
  createdAt: string;
  updatedAt: string;
  version: number;
  /** TAN-10996：'seed' = 已退役的系统预置实例；NULL = 用户 agent。 */
  seedSource: string | null;
  platformId?: string | null;
  connectionState?: string;
  /** TAN-11033：平台专属配置（JSON 列，旧库迁移后默认 '{}'）。 */
  adapterConfig?: string;
  /** TAN-11037：OpenClaud 可选配置（JSON 列）。 */
  platformConfig?: string;
}

export function parseJson<T>(text: string, fallback: T): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/** 凭据掩码：只保留 key，值统一为 ***（不跨团队/不下发明文）。 */
function maskEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.keys(env).map((key) => [key, '***']));
}

/** 行 → API 视图：解析 JSON 列、布尔归一，避免路由层各写一遍。 */
export function toAgentView(row: AgentRow): AgentView {
  const adapterConfig = parseJson<Record<string, unknown>>(row.adapterConfig ?? '{}', {});
  const platformConfig = parseJson<PlatformConfig>(row.platformConfig ?? '{}', {});
  const remotePlatform = remotePlatformFromConfig(adapterConfig, platformConfig);
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    presetKey: row.presetKey,
    adapterType: row.adapterType,
    platformId: resolvePlatformId(row.platformId, row.adapterType),
    connectionState: row.connectionState ?? 'unknown',
    command: row.command,
    args: parseJson<string[]>(row.args, []),
    detectArgs: parseJson<string[]>(row.detectArgs, ['--version']),
    // 安全（TAN-9891）：凭据不返回明文，只返回 key，值一律掩码。
    envKeys: Object.keys(parseJson<Record<string, string>>(row.env, {})),
    env: maskEnv(parseJson<Record<string, string>>(row.env, {})),
    cwd: row.cwd,
    deviceId: row.deviceId,
    scope: row.scope,
    teamId: row.teamId ?? null,
    enabled: Boolean(row.enabled),
    installedVersion: row.installedVersion,
    models: parseJson<string[]>(row.availableModels, []),
    health: row.health,
    healthDetail: row.healthDetail,
    lastHeartbeatAt: row.lastHeartbeatAt,
    maxConcurrentRuns: row.unlimitedConcurrency ? null : row.maxConcurrentRuns,
    modelRef: row.modelRef,
    autoProcessMode: row.autoProcessMode as AgentView['autoProcessMode'],
    autoProcessLabels: parseJson<string[]>(row.autoProcessLabels, []),
    adapterConfig,
    remotePlatform,
    platformConfig,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    version: row.version,
  };
}
