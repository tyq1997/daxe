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
