import { DaexClient } from './client.ts';
import { toToolError, tools, type ToolContext } from './tools.ts';
import { isMcpRichToolResult } from './tool-result.ts';

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const READ_ONLY_TOOLS = new Set([
  'list_issues',
  'get_issue',
  'get_run',
  'list_runs',
  'search_issues',
  'get_activity',
  'list_labels',
  'list_projects',
]);

/**
 * 缺省策略：**默认开启（fail-closed）**。
 *
 * 只有显式 `DAEX_MCP_POLICY=0` 且非 production 才放行直连（本地调试用）；
 * 未设置 env 时也必须走服务端策略，避免「用户忘了配 env 就直接写入」。
 */
function defaultPolicyHook(client: DaexClient): PolicyHook | undefined {
  const disabled =
    process.env['DAEX_MCP_POLICY'] === '0' && process.env['NODE_ENV'] !== 'production';
  if (disabled) return undefined;
  return async (input) => {
    if (READ_ONLY_TOOLS.has(input.tool)) return { decision: 'allow' };
    const result = await client.evaluatePolicy({
      tool: input.tool,
      args: input.args,
      callId: input.callId,
      ...(input.confirmationId ? { confirmationId: input.confirmationId } : {}),
    });
    return {
      decision: result.decision,
      confirmationId: result.confirmationId,
      reason: result.reason,
    };
  };
}

export const PROTOCOL_VERSION = '2024-11-05';
export const SERVER_INFO = { name: 'daex-mcp', version: '0.1.0' };

/**
 * 工具策略钩子（TAN-9855/TAN-10027）：MCP tools/call 在真正调用 handler 前执行。
 * - allow：继续执行；
 * - confirm：返回确认单并**不调用 handler**（未批准不产生写入）。
 */
export interface PolicyHookInput {
  tool: string;
  args: Record<string, unknown>;
  callId: string | number | null;
  /** 批准后重放：上一次 confirm 返回的确认单 id（可选）。 */
  confirmationId?: string | null;
}

export interface PolicyHookResult {
  decision: 'allow' | 'confirm';
  confirmationId?: string | null;
  reason?: string | null;
}

export type PolicyHook = (input: PolicyHookInput) => Promise<PolicyHookResult> | PolicyHookResult;

export interface McpServerOptions {
  client?: DaexClient;
  /** 工具策略门禁；缺省按 env DAEX_MCP_POLICY=1 走服务端 /api/mcp-policy/evaluate。 */
  policy?: PolicyHook;
}

/** 处理单条 JSON-RPC 消息；通知（无 id）返回 null。 */
export async function handleMessage(
  message: JsonRpcRequest,
  options: McpServerOptions = {},
): Promise<JsonRpcResponse | null> {
  const isNotification = message.id === undefined || message.id === null;
  const id = message.id ?? null;
  const baseClient = options.client ?? new DaexClient();
  // 同一 JSON-RPC id（客户端重试/DSH 重放）→ 同一个幂等键；不同调用不会互相吞请求。
  const ctx: ToolContext = {
    client: baseClient.forCall({ runId: process.env['DAEX_RUN_ID'] ?? null, callId: id }),
  };

  try {
    switch (message.method) {
      case 'initialize':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: SERVER_INFO,
          },
        };

      case 'notifications/initialized':
      case 'initialized':
        return null;

      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };

      case 'tools/list':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            tools: tools.map((tool) => ({
              name: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema,
            })),
          },
        };

      case 'tools/call': {
        const params = (message.params ?? {}) as {
          name?: string;
          arguments?: unknown;
          confirmationId?: string;
          _meta?: { confirmationId?: string };
        };
        const tool = tools.find((item) => item.name === params.name);
        if (!tool) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: `未知工具：${params.name ?? '(missing)'}` },
          };
        }
        const args = (params.arguments ?? {}) as Record<string, unknown>;

        // 写/危险/批量工具：先过策略。confirm 时返回确认单，不执行 handler。
        const policy = options.policy ?? defaultPolicyHook(baseClient);
        if (policy) {
          const confirmationId = params._meta?.confirmationId ?? params.confirmationId ?? null;
          const verdict = await policy({
            tool: tool.name,
            args,
            callId: id,
            ...(confirmationId ? { confirmationId } : {}),
          });
          if (verdict.decision === 'confirm') {
            return {
              jsonrpc: '2.0',
              id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      status: 'confirmation_required',
                      tool: tool.name,
                      confirmationId: verdict.confirmationId ?? null,
                      reason: verdict.reason ?? '该工具调用需要人工确认',
                    }),
                  },
                ],
                isError: false,
              },
            };
          }
        }
        const candidateRunId =
          typeof args['runId'] === 'string'
            ? args['runId']
            : typeof args['id'] === 'string' && tool.name.includes('run')
              ? args['id']
              : undefined;
        try {
          const rawResult = await tool.handler(args, ctx);
          const richResult = isMcpRichToolResult(rawResult);
          const result = richResult ? rawResult.structuredContent : rawResult;
          const resultRunId =
            candidateRunId ??
            (result &&
            typeof result === 'object' &&
            typeof (result as { id?: unknown }).id === 'string'
              ? (result as { id: string }).id
              : undefined);
          await ctx.client.audit({
            tool: tool.name,
            decision: 'allowed',
            ...(resultRunId ? { runId: resultRunId } : {}),
          });
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: richResult
                ? rawResult.content
                : [{ type: 'text', text: JSON.stringify(result, null, 2) }],
              structuredContent: result,
            },
          };
        } catch (error) {
          const payload = toToolError(error);
          await ctx.client.audit({
            tool: tool.name,
            decision: 'error',
            detail: payload,
            ...(candidateRunId ? { runId: candidateRunId } : {}),
          });
          return {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
              structuredContent: payload,
            },
          };
        }
      }

      default:
        if (isNotification) return null;
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `未实现的方法：${message.method}` },
        };
    }
  } catch (error) {
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
    };
  }
}
