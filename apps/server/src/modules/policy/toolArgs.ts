import type { PolicyRequest } from './schemas.ts';

/**
 * 把适配器上报的 tool_call 归一成策略请求。
 *
 * 真实适配器的 payload 形状（见 claude.ts / codex.ts / gemini.ts）：
 * `{ callId, name, arguments }`，其中 `arguments` 是工具参数对象，
 * 路径藏在 `file_path` / `path` / `dir` 等字段里，命令藏在 `command` / `cmd` 里。
 *
 * 旧实现只读 `payload.path`（顶层），真实 payload 永远取不到，导致越界写入漏检。
 */
export interface ToolCallLike {
  name?: unknown;
  arguments?: unknown;
}

/** 参数里可能是「写入目标」的字段名（按常见 agent 工具契约）。 */
const PATH_KEYS = [
  'file_path',
  'filePath',
  'path',
  'paths',
  'dir',
  'directory',
  'target',
  'target_path',
  'output_path',
  'destination',
  'cwd',
] as const;

/** 参数里可能是「要执行的命令」的字段名。 */
const COMMAND_KEYS = ['command', 'cmd', 'script', 'shell_command'] as const;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function strings(value: unknown): string[] {
  if (typeof value === 'string') return value.trim() ? [value] : [];
  if (Array.isArray(value)) return value.flatMap((item) => strings(item));
  return [];
}

/**
 * 归一化：返回需要逐个过策略的步骤（可能多条：既有命令又有文件路径）。
 * 找不到已知字段时退化成「命令 + 序列化参数」，保证 `rm -rf` 这类字符串仍能被正则捕获。
 */
export function normalizeToolCall(tool: ToolCallLike): PolicyRequest[] {
  const name = typeof tool.name === 'string' && tool.name.trim() ? tool.name : 'tool';
  const args = asRecord(tool.arguments);
  const steps: PolicyRequest[] = [];

  for (const key of COMMAND_KEYS) {
    for (const value of strings(args[key])) {
      steps.push({ kind: 'command', value });
    }
  }

  for (const key of PATH_KEYS) {
    for (const value of strings(args[key])) {
      steps.push({ kind: 'path', value });
    }
  }

  if (steps.length === 0) {
    // 没有可识别字段：把整条调用交给命令规则（覆盖 rm -rf / git push --force 等字面量）。
    steps.push({ kind: 'command', value: `${name} ${JSON.stringify(tool.arguments ?? {})}` });
  }

  return steps;
}