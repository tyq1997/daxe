/**
 * TAN-11182：原 DSH 专用云桥已重构为通用多适配器云桥。
 * 保留本文件仅为兼容既有导入；新代码请使用 `cloud-bridge.ts` 的 startCloudBridge。
 */
export {
  startCloudBridge,
  startCloudBridge as startDshCloudBridge,
  readCloudBridgeConfig,
  loadCloudBridgeAgent,
  cloudBridgeAgentKind,
  cloudBridgeChildEnv,
  createCloudBridgeRunner,
  type CloudBridgeConfig,
  type CloudBridgeProviderFactory,
  type CloudBridgeRunnerOptions,
  type StartCloudBridgeOptions,
} from './cloud-bridge.ts';

/**
 * TAN-11237：4 类远端平台的桥接包表驱动注册表。
 * 分发端（Relay v4 direct/exchange）与凭据签发端共用同一份 packet → 文件映射。
 */
export {
  REMOTE_BRIDGE_FILES,
  REMOTE_BRIDGE_PACKETS,
  REMOTE_BRIDGE_PLATFORMS,
  platformForBridgePacket,
  readRemoteBridgeSource,
  remoteBridgeSha256,
  type RemoteBridgePlatform,
} from './remote-bridges.ts';
