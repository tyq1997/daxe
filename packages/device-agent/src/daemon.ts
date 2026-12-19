/** 设备守护：把隧道消息交给远程执行器，并把执行事件发回隧道。 */

import { RemoteRunExecutor, type RemoteExecutorOptions } from './executor.ts';
import { DeviceTunnel, type DeviceTunnelOptions } from './tunnel.ts';
import { sampleHost } from './resources.ts';

export interface DeviceDaemonOptions {
  serverUrl: string;
  token: string;
  command: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  version?: string;
  /** AND-4：本机 Agent 能力快照（服务端据此区分电脑在线/智能体离线）。 */
  agentSnapshot?: DeviceTunnelOptions['agentSnapshot'];
  /** TAN-11181：桌面库已配置智能体清单（名称/类型/启用/模型）。 */
  localAgentSnapshot?: DeviceTunnelOptions['localAgentSnapshot'];
  tunnel?: Partial<DeviceTunnelOptions>;
  executor?: Partial<RemoteExecutorOptions>;
}

export interface DeviceDaemon {
  tunnel: DeviceTunnel;
  executor: RemoteRunExecutor;
  start(): void;
  stop(): void;
}

/** 创建并接线：设备重连由 DeviceTunnel 负责，run.* 由 RemoteRunExecutor 负责。 */
export function createDeviceDaemon(options: DeviceDaemonOptions): DeviceDaemon {
  const holder: { tunnel: DeviceTunnel | null } = { tunnel: null };
  const executor = new RemoteRunExecutor({
    command: options.command,
    ...(options.args ? { args: options.args } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...options.executor,
    send: (message) => {
      holder.tunnel?.send(message);
    },
  });

  const tunnel = new DeviceTunnel({
    resources: sampleHost,
    serverUrl: options.serverUrl,
    token: options.token,
    ...(options.version ? { version: options.version } : {}),
    ...(options.agentSnapshot ? { agentSnapshot: options.agentSnapshot } : {}),
    ...(options.localAgentSnapshot ? { localAgentSnapshot: options.localAgentSnapshot } : {}),
    ...options.tunnel,
    onMessage: (message) => {
      if (typeof message['type'] === 'string' && message['type'].startsWith('run.')) {
        // 协议消息类型已由执行器 handle 校验
        executor.handle(message as never);
      }
    },
  });
  holder.tunnel = tunnel;

  return {
    tunnel,
    executor,
    start: () => tunnel.connect(),
    stop: () => {
      tunnel.stop();
    },
  };
}
