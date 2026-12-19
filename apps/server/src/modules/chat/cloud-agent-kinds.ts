/**
 * TAN-11182：云聊原生线程类型契约。
 *
 * `desktop` 仅为 AND-17 客户端兼容保留；PC 云桥实际执行器只接受
 * dsh / workbuddy / codex / antigravity / external 五种适配器。
 */
export const CLOUD_NATIVE_AGENT_KINDS = [
  'dsh',
  'workbuddy',
  'codex',
  'antigravity',
  'external',
  'desktop',
] as const;

export type CloudNativeAgentKind = (typeof CLOUD_NATIVE_AGENT_KINDS)[number];

/** 本地云桥可执行的适配器类型；不含仅用于旧客户端兼容的 desktop。 */
export const CLOUD_BRIDGE_AGENT_KINDS = [
  'dsh',
  'workbuddy',
  'codex',
  'antigravity',
  'external',
] as const;

export type CloudBridgeAgentKind = (typeof CLOUD_BRIDGE_AGENT_KINDS)[number];

export const CLOUD_NATIVE_AGENT_KIND_TEXT =
  'dsh、workbuddy、codex、antigravity、external 或 desktop';

export function isCloudNativeAgentKind(value: string): value is CloudNativeAgentKind {
  return (CLOUD_NATIVE_AGENT_KINDS as readonly string[]).includes(value);
}

export function isCloudBridgeAgentKind(value: string): value is CloudBridgeAgentKind {
  return (CLOUD_BRIDGE_AGENT_KINDS as readonly string[]).includes(value);
}
