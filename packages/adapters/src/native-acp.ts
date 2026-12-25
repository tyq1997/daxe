import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import { CodexAppServerChannel, type CodexAppServerChannelOptions } from './codex-app-server.ts';
import { killProcessTree } from './supervisor.ts';
import type { NativeChatTurn } from './codex-chat.ts';

interface NativeAcpProcess {
  onProcess?: (child: ChildProcess) => void;
  name: string;
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Windows 批处理 shim 经 cmd.exe 启动时，参数串需要原样传给 cmd /s /c。 */
  windowsVerbatimArguments?: boolean;
}

interface AcpInitialize {
  agentCapabilities?: {
    loadSession?: boolean;
    mcpCapabilities?: { http?: boolean };
    sessionCapabilities?: { resume?: object };
  };
  authMethods?: { id?: string; methodId?: string }[];
}

export function extractAcpContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(extractAcpContentText).join('');
  if (!content || typeof content !== 'object') return '';
  const block = content as { type?: unknown; text?: unknown; uri?: unknown; name?: unknown };
  if ((!block.type || block.type === 'text') && typeof block.text === 'string') return block.text;
  if (block.type === 'resource_link' && typeof block.uri === 'string' && !/[<>\r\n]/.test(block.uri)) {
    const label = typeof block.name === 'string' ? block.name.replace(/[[\]\r\n]/g, '') : 'File';
    return '\n\n[' + label + '](<' + block.uri + '>)\n\n';
  }
  return '';
}

export function nativeAcpPrompt(text: string, images: NativeChatTurn['images'] = []) {
  return [{ type: 'text' as const, text }, ...images.map(({ mimeType, data }) => ({ type: 'image' as const, mimeType, data }))];
}

export function allowAcpToolOnce(params: Record<string, unknown> | undefined, sessionId: string | undefined) {
  if (!sessionId || params?.['sessionId'] !== sessionId) return undefined;
  const options = params['options'];
  if (!Array.isArray(options)) return undefined;
  const option =
    options.find(entry => entry?.kind === 'allow_once' && typeof entry.optionId === 'string' && entry.optionId) ??
    options.find(entry => (entry?.kind === 'allow_always' || entry?.kind === 'allow') && typeof entry.optionId === 'string' && entry.optionId);
  return option ? { outcome: { outcome: 'selected', optionId: option.optionId as string } } : undefined;
}

type Handlers = Pick<CodexAppServerChannelOptions, 'onNotification' | 'onServerRequest'>;
export async function withNativeAcp<T>(processSpec: NativeAcpProcess, handlersFor: (channel: CodexAppServerChannel) => Handlers,
  signal: AbortSignal | undefined, run: (channel: CodexAppServerChannel, init: AcpInitialize) => Promise<T>) {
  signal?.throwIfAborted();
  const child = spawn(processSpec.command, processSpec.args, {
    cwd: processSpec.cwd, env: processSpec.env, windowsHide: true, stdio: 'pipe', detached: process.platform !== 'win32',
    ...(processSpec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
  processSpec.onProcess?.(child);
  // eslint-disable-next-line prefer-const -- handlers is assigned after the channel closure is created
  let handlers: Handlers;
  const channel = new CodexAppServerChannel({
    requestTimeoutMs: 25_000,
    write: (line, onWritten) => {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...JSON.parse(line) }) + '\n', error => {
        if (error) channel.close(error);
        else onWritten?.();
      });
    },
    onServerRequest: message => handlers.onServerRequest?.(message) ?? {},
    onNotification: message => handlers.onNotification?.(message),
  });
  handlers = handlersFor(channel);
  child.stdout.setEncoding('utf8').on('data', (s: string) => channel.feed(s));
  child.stderr.resume();
  child.on('error', err => channel.close(err));
  child.stdin.on('error', err => channel.close(err));
  child.once('close', () => { channel.flush(); channel.close(new Error(processSpec.name + ' ACP 已退出')); });
  const abort = () => {
    const reason = signal?.reason;
    const isTimeout = reason instanceof Error && reason.name === 'TimeoutError';
    channel.close(new Error(isTimeout ? processSpec.name + ' 执行超时' : processSpec.name + ' 操作已取消'));
  };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    signal?.throwIfAborted();
    const init = (await channel.request('initialize', {
      protocolVersion: 1, clientInfo: { name: 'Daxe', version: '1' }, clientCapabilities: {},
    })).result as AcpInitialize;
    return await run(channel, init);
  } finally {
    signal?.removeEventListener('abort', abort);
    channel.close();
    child.stdin.end();
    if (child.pid && child.exitCode === null && child.signalCode === null) killProcessTree(child);
  }
}

const memoryServer = 'daxe_memory';
const searchTool = 'search_team_memory';
const saveTool = 'save_team_memory';
const delegationTools = [
  'list_runs', 'get_run', 'list_run_events', 'cancel_run', 'get_patrol_health', 'get_patrol_queue',
  'scan_patrol', 'rename_patrol', 'set_patrol_archived', 'run_patrol_blocker_action',
  'cancel_patrol_execution', 'stop_failed_patrol_review',
  'list_agents', 'list_agent_models', 'list_agent_sessions', 'read_agent_session',
  'get_dispatch_status', 'get_patrol_status', 'list_patrol_tasks', 'list_patrol_blockers', 'list_patrol_logs',
  'resolve_patrol_blocker', 'create_patrol_task', 'update_patrol_capacity', 'set_patrol_enabled', 'dispatch_issue_to_agent',
];

type TurnMemory = NativeChatTurn['memory'];

function workBuddyToolId(name: string) {
  return 'mcp__' + memoryServer + '__' + name;
}

export function workBuddyMemoryAllowedTools(memory: TurnMemory) {
  if (!memory) return [];
  return [...delegationTools, ...(memory.teamMemory ? [searchTool, ...(memory.writable ? [saveTool] : [])] : [])]
    .filter(tool => memory.tools?.includes(tool)).map(workBuddyToolId);
}

export function hasNativeAcpMemory(memory: TurnMemory) {
  return Boolean(memory?.teamMemory || memory?.tools?.some(tool => delegationTools.includes(tool)));
}

export function nativeAcpMemoryServers(memory: TurnMemory, init: AcpInitialize) {
  if (!memory || !hasNativeAcpMemory(memory)) return [];
  if (!init.agentCapabilities?.mcpCapabilities?.http) throw new Error('当前 ACP 版本未提供 HTTP MCP 支持');
  return [{ type: 'http', name: memoryServer, url: memory.url,
    headers: [{ name: 'Authorization', value: 'Bearer ' + memory.token }] }];
}

export function approveNativeAcpMemory(input: Record<string, unknown> | undefined, target: string | undefined, memory: TurnMemory) {
  if (!target || input?.['sessionId'] !== target || !memory) return;
  const toolCall = input['toolCall'] as { rawInput?: Record<string, unknown>; _meta?: Record<string, unknown> } | undefined;
  const raw = toolCall?.rawInput;
  const workBuddyTool = toolCall?._meta?.['codebuddy.ai/toolName'];
  const nativeName = workBuddyTool === 'DeferExecuteTool' ? raw?.['toolName'] : workBuddyTool;
  const name = raw?.['ServerName'] === memoryServer ? raw['ToolName']
    : [searchTool, saveTool, ...delegationTools].find(tool => nativeName === workBuddyToolId(tool));
  if (typeof name !== 'string' || (!delegationTools.includes(name) &&
      !(memory.teamMemory && (name === searchTool || (name === saveTool && memory.writable))))) return;
  if (!memory.tools?.includes(name)) return;
  const options = input['options'];
  const once = Array.isArray(options) ? options.find(option => option?.kind === 'allow_once' && typeof option.optionId === 'string') : undefined;
  if (once) return { outcome: { outcome: 'selected', optionId: once.optionId } };
}
