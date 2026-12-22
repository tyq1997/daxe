import { randomUUID } from 'node:crypto';
import { acpActivity } from './turn-progress.ts';
import { acpModelSettings, acpSelect } from './acp-model-options.ts';
import { allowAcpToolOnce, approveNativeAcpMemory, extractAcpContentText, nativeAcpPrompt, nativeAcpMemoryServers, withNativeAcp, workBuddyMemoryAllowedTools } from './native-acp.ts';
import type { NativeChatTurn } from './codex-chat.ts';
import { createAcpTraceEmitter, type AcpSessionUpdatePayload } from './trace-steps.ts';

interface Configuration { sessionId?: string; configOptions?: unknown }
interface Options {
  node: string; entry: string; cwd: string; env: NodeJS.ProcessEnv;
  sessionId?: string; model?: string; effort?: string; turn?: NativeChatTurn;
  signal?: AbortSignal;
  allowUnavailableModel?: boolean;
  permission?: NativeChatTurn['permission'];
}

type Cli = Pick<Options, 'node' | 'entry' | 'cwd' | 'env'>;
function workBuddyProcess(options: Cli, memory?: NativeChatTurn['memory']) {
  const args = [options.entry, '--acp'];
  const tools = workBuddyMemoryAllowedTools(memory);
  if (tools.length) args.push('--settings', JSON.stringify({ permissions: { allow: tools } }));
  return { name: 'WorkBuddy', command: options.node, args, cwd: options.cwd, env: options.env };
}

export async function workBuddyCliAuth(options: Cli, openLoginPage?: (url: string) => Promise<void>, signal?: AbortSignal):
  Promise<'signed-in' | 'signed-out' | 'manual'> {
  let authorizing = false;
  let opened = false;
  return withNativeAcp(workBuddyProcess(options), channel => ({
    onNotification: message => {
      if (!authorizing || opened || message.method !== '_codebuddy.ai/authUrl') return;
      const raw = message.params?.['authUrl'];
      const url = typeof raw === 'string' ? URL.parse(raw) : null;
      if (!url || url.origin !== 'https://copilot.tencent.com' || url.pathname !== '/login' ||
        url.username || url.password) {
        channel.close(new Error('WorkBuddy CLI 返回了无效的国内站登录地址'));
        return;
      }
      opened = true;
      void openLoginPage?.(url.href).catch(() => channel.close(new Error('无法打开 WorkBuddy CLI 授权网页')));
    },
  }), signal, async (channel, init) => {
    const signedIn = async () => {
      const { result } = await channel.request('_codebuddy.ai/getUserInfo');
      if (!result || typeof result !== 'object') throw new Error('无法检查 WorkBuddy 登录状态');
      return Boolean((result as { userInfo?: { userId?: string } }).userInfo?.userId);
    };
    if (await signedIn()) return 'signed-in';
    if (!openLoginPage) return 'signed-out';
    if (!init.authMethods?.some(method => (method.methodId ?? method.id) === 'internal')) return 'manual';
    authorizing = true;
    await channel.request('authenticate', { methodId: 'internal' }, 120_000);
    return await signedIn() ? 'signed-in' : 'manual';
  });
}

export async function workBuddyAcpSession(options: Options) {
  const { cwd, sessionId, turn } = options;
  const signal = turn?.signal ?? options.signal;
  const idleMs = turn?.timeoutMs;
  const activity = acpActivity(idleMs);
  const traceEmitter = createAcpTraceEmitter(turn?.onTrace);
  let watchdog: ReturnType<typeof setInterval> | undefined;
  let target = sessionId;
  let prompting = false;
  let permissionRequested = false;
  return withNativeAcp(workBuddyProcess(options, turn?.memory), channel => ({
    onServerRequest: message => {
      if (message.method === 'session/request_permission') {
        const approved = approveNativeAcpMemory(message.params, prompting ? target : undefined, turn?.memory);
        if (approved) return approved;
        if (options.permission === 'danger-full-access') {
          const once = allowAcpToolOnce(message.params, prompting ? target : undefined);
          if (once) return once;
        }
        if (prompting && target && message.params?.['sessionId'] === target) {
          permissionRequested = true;
          setImmediate(() => channel.close(new Error('WorkBuddy 需要在客户端确认此授权，请确认后重试。')));
        }
        return { outcome: { outcome: 'cancelled' } };
      }
      throw new Error('不支持该客户端操作');
    },
    onNotification: message => {
      if (message.method !== 'session/update') return;
      const params = message.params;
      if (target && params?.['sessionId'] !== target) {
        channel.close(new Error('WorkBuddy 返回了其他会话的消息'));
        return;
      }
      if (!prompting) return;
      const update = params?.['update'] as AcpSessionUpdatePayload | undefined;
      const progress = activity.observe(update);
      traceEmitter.observe(update);
      if (progress === 'tool') turn?.onProgress?.({ kind: 'tool', detail: 'tool_call' });
      const chunkText = extractAcpContentText(update?.content);
      if (update?.sessionUpdate === 'agent_message_chunk' && chunkText) {
        turn?.onProgress?.({ kind: 'text' });
        turn?.onDelta(chunkText);
      }
    },
  }), signal, async (channel, init) => {
    if (sessionId && !init?.agentCapabilities?.loadSession) throw new Error('WorkBuddy CLI 未提供原会话续接');
    const opened = (await channel.request(sessionId ? 'session/load' : 'session/new', {
      cwd, mcpServers: nativeAcpMemoryServers(turn?.memory, init), ...(sessionId ? { sessionId } : {}),
    })).result as Configuration;
    if (!opened || (sessionId && opened.sessionId !== undefined && opened.sessionId !== sessionId)) {
      throw new Error('WorkBuddy 返回的会话与原会话不一致');
    }
    target = sessionId ?? opened.sessionId;
    if (!target || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(target)) throw new Error('WorkBuddy 未返回原生会话 ID');
    let config = opened.configOptions;
    const mode = options.permission === 'danger-full-access' ? 'fullAccess'
      : options.permission === 'read-only' ? 'plan' : options.permission === 'workspace-write' ? 'acceptEdits' : undefined;
    for (const [category, value] of [['mode', mode], ['model', options.model], ['thought_level', options.effort]] as const) {
      if (!value) continue;
      const option = acpSelect(config, category);
      if (!option?.choices.some(choice => choice.id === value)) {
        if (category === 'model' && options.allowUnavailableModel) continue;
        throw new Error(category === 'mode' ? 'WorkBuddy 官方接口未提供所选权限' : 'WorkBuddy 官方接口未提供所选模型或档位');
      }
      if (option.current === value) continue;
      const changed = (await channel.request('session/set_config_option', {
        sessionId: target, configId: option.id, value,
      })).result as Configuration;
      config = changed?.configOptions;
      if (acpSelect(config, category)?.current !== value) throw new Error('WorkBuddy 未确认所选模型或档位');
    }
    if (turn) {
      prompting = true;
      signal?.throwIfAborted();
      const turnId = randomUUID();
      turn.onSteerReady?.(turnId, async (text, media) => {
        if (!prompting || signal?.aborted || !target) return false;
        try {
          const { result } = await channel.request('session/steer', {
            sessionId: target, contentBlocks: nativeAcpPrompt(text, media?.images),
            clientUserMessageId: randomUUID(),
          }, 30_000);
          const receipt = result as { steered?: boolean };
          if (typeof receipt?.steered !== 'boolean') throw new Error('WorkBuddy steer receipt missing');
          return receipt.steered;
        } catch (error) {
          if (error instanceof Error && /method not found|unknown method|no active session|not steerable/i.test(error.message)) return false;
          throw error;
        }
      });
      // 接收回执应在 prompt 发出后立即产生；放到本轮结束会把“无响应”误判成正常等待。
      turn.onAccepted?.();
      if (idleMs && idleMs > 0) {
        const minutes = Math.max(1, Math.round(idleMs / 60_000));
        watchdog = setInterval(() => {
          if (activity.stale()) {
            channel.close(new Error(`WorkBuddy 连续 ${minutes} 分钟未收到有效输出或工具进展，请核实原会话`));
          }
        }, 15_000);
        watchdog.unref?.();
      }
      try {
        const reply = (await channel.request('session/prompt', { sessionId: target,
          prompt: nativeAcpPrompt(turn.prompt, turn.images),
        }, idleMs ?? 0)).result as { sessionId?: string; stopReason?: string };
        traceEmitter.finish();
        if (reply?.sessionId && reply.sessionId !== target) throw new Error('WorkBuddy 返回了其他会话的结果');
        if (permissionRequested) throw new Error('WorkBuddy 需要在客户端确认此授权，请确认后重试。');
        if (reply?.stopReason !== 'end_turn') {
          throw new Error('WorkBuddy 本轮未完成（' + String(reply?.stopReason ?? '缺少停止原因').slice(0, 60) + '）');
        }
      } finally {
        prompting = false;
        clearInterval(watchdog);
        watchdog = undefined;
      }
    }
    const settings = acpModelSettings(config);
    for (const model of settings.models) {
      if (model.id === 'hy4flash') model.label = 'Hy4 flash 付费版';
      else if (model.id === 'hy4flash-free') model.label = 'Hy4 flash 免费版';
    }
    return { id: target, settings };
  });
}
