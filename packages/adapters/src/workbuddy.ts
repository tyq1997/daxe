import { CustomCliAdapter, CustomCliConfigError, type CustomCliConfig } from './custom-cli.ts';

/**
 * WorkBuddy 预置。
 *
 * 结论（TAN-11032 核对，详见 docs/agent-integration/workbuddy-platform.md）：
 * - 桌面端 5.11.3 **没有公开 CLI**（`where workbuddy` 无结果），也没有可免交互调用的开放 HTTP API；
 * - 官方接入方式是 **MCP 服务端**（`~/.workbuddy/mcp.json`）+ **自动化**周期触发；
 * - 因此这里只提供「手动桥接」预置：命令名由用户自备的 shim 提供，输出按 JSONL 映射；
 * - 有 MCP 时优先用 MCP，不要为了「本机执行」去猜一个不存在的命令；
 * - TAN-11059 补充：官方**另有** WorkBuddy Code CLI HTTP Beta（`codebuddy --serve`），
 *   它不是桌面端 5.11.3 的内置能力；本机未检测到 codebuddy，真实连通标阻塞。
 *   可注入的 CLI/HTTP 契约见 `workbuddy-http.ts`，本预置的手动桥接语义不变。
 */
export const WORKBUDDY_BRIDGE_MODE = 'manual' as const;

export interface WorkBuddyConfig {
  /** 用户自备的 CLI shim 入口；默认 `workbuddy` 只是占位名，官方并没有这个可执行文件。 */
  command?: string;
  /** 传给 CLI 的参数模板。 */
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
}

export const WORKBUDDY_PRESET: CustomCliConfig = {
  id: 'workbuddy',
  name: 'WorkBuddy（手动桥接）',
  // TAN-11032：官方没有这个可执行文件；空命令只是占位，必须由用户提供 shim。
  command: '',
  // prompt 走 stdin（CLI 读取 stdin 作为任务描述）：避免 Windows 命令行注入。
  args: [],
  output: 'jsonl',
  timeoutMs: 10 * 60_000,
  // 没有官方 CLI，自然也没有可执行的探测参数。
  detectArgs: [],
  mapping: {
    'message.content': 'text',
    'tool.name': 'tool_call',
    'usage.input_tokens': 'usage',
    error: 'error',
  },
  // 这是本机 shim 的映射能力；平台自身的工具调用走 MCP，不属于这里的 capability。
  capabilities: { streaming: false, toolCalls: false, resumable: false },
};

/** 生成 WorkBuddy 适配器（未安装时 detect() 返回 false，UI 显示「需人工」）。 */
export function createWorkBuddyAdapter(
  config: WorkBuddyConfig = {},
  options: { spawnImpl?: ConstructorParameters<typeof CustomCliAdapter>[1] extends infer T ? T : never } = {},
): CustomCliAdapter {
  if (!config.command?.trim()) {
    throw new CustomCliConfigError(
      'WorkBuddy 桌面端没有公开 CLI：本机执行必须提供用户自备 shim 的命令；仅使用 MCP 时不要创建本机适配器',
    );
  }
  const merged: CustomCliConfig = {
    ...WORKBUDDY_PRESET,
    ...(config.command ? { command: config.command } : {}),
    ...(config.args ? { args: config.args } : {}),
    ...(config.cwd ? { cwd: config.cwd } : {}),
    ...(config.env ? { env: config.env } : {}),
    ...(config.timeoutMs ? { timeoutMs: config.timeoutMs } : {}),
  };
  return new CustomCliAdapter(merged, options as { spawnImpl?: never });
}

/** 能力结论：可用 / 不可用 / 需人工。 */
export type WorkBuddyVerdict = 'available' | 'unavailable' | 'manual';

export async function probeWorkBuddy(
  config: WorkBuddyConfig = {},
): Promise<{ verdict: WorkBuddyVerdict; detail: string }> {
  if (!config.command?.trim()) {
    return {
      verdict: 'manual',
      detail:
        'WorkBuddy 桌面端没有公开 CLI：未提供 shim 命令时本机执行不可用；'
        + '官方接入请用 MCP（~/.workbuddy/mcp.json）与自动化，见 docs/agent-integration/workbuddy-platform.md',
    };
  }
  const adapter = createWorkBuddyAdapter(config);
  const ok = await adapter.detect();
  if (ok) {
    return {
      verdict: 'available',
      detail: '检测到用户提供的 shim 命令；按 JSONL 映射接入（官方无 CLI，此命令不是 WorkBuddy 自带）',
    };
  }
  return {
    verdict: 'manual',
    detail:
      '未检测到 workbuddy CLI（桌面端 5.11.3 无公开 CLI）：本机执行属手动桥接，需自备 shim；'
      + '官方接入请用 MCP（~/.workbuddy/mcp.json）与自动化，见 docs/agent-integration/workbuddy-platform.md',
  };
}