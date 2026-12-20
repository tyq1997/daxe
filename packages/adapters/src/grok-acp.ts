import type { ChildProcess } from 'node:child_process';
import { acpActivity, TURN_IDLE_MS } from './turn-progress.ts';
import { acpModelSettings, acpSelect } from './acp-model-options.ts';
import { CodexAppServerChannel } from './codex-app-server.ts';
import {
  allowAcpToolOnce,
  approveNativeAcpMemory,
  extractAcpContentText,
  nativeAcpMemoryServers,
  nativeAcpPrompt,
  withNativeAcp,
} from './native-acp.ts';
import type { NativeChatSettings, NativeChatTurn } from './codex-chat.ts';
import { createAcpTraceEmitter, type AcpSessionUpdatePayload } from './trace-steps.ts';

interface GrokAuthMethod {
  id?: string;
  methodId?: string;
}

interface GrokInitialize {
  authMethods?: GrokAuthMethod[];
  agentCapabilities?: {
    loadSession?: boolean;
    mcpCapabilities?: { http?: boolean; sse?: boolean };
    sessionCapabilities?: { resume?: object };
  };
  _meta?: { defaultAuthMethodId?: unknown };
}

interface GrokConfiguration {
  sessionId?: string;
  configOptions?: unknown;
}

export interface GrokAcpProcessOptions {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  onProcess?: (child: ChildProcess) => void;
}

export interface GrokAcpTurnOptions extends GrokAcpProcessOptions {
  sessionId?: string;
  model?: string;
  effort?: string;
  permission?: NativeChatTurn['permission'];
}

/**
 * 只选择非交互式认证方式。`grok.com` 会拉起浏览器授权，后台检测/巡检绝不能
 * 在没有用户操作时触发它；优先使用显式 API Key 或已缓存的登录令牌。
 */
export function grokAuthMethod(init: GrokInitialize | undefined, env: NodeJS.ProcessEnv): string | null {
  const advertised = new Set<string>();
  for (const method of init?.authMethods ?? []) {
    const id = method?.methodId ?? method?.id;
    if (typeof id === 'string' && id) advertised.add(id);
  }
  if (env['XAI_API_KEY']?.trim() && advertised.has('xai.api_key')) return 'xai.api_key';
  if (advertised.has('cached_token')) return 'cached_token';
  const preferred = init?._meta?.defaultAuthMethodId;
  if (typeof preferred === 'string' && preferred !== 'grok.com' && advertised.has(preferred)) return preferred;
  return null;
}

async function authenticateGrok(
  channel: CodexAppServerChannel,
  init: GrokInitialize | undefined,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const methodId = grokAuthMethod(init, env);
  if (!methodId) throw new Error('Grok Build 尚未登录，请在终端运行 grok login 完成授权后重试');
  try {
    await channel.request('authenticate', { methodId, _meta: { headless: true } });
  } catch (error) {
    if (/credentials?|unauthenticated|unauthorized|auth required|not logged in|sign[ -]?in|log ?in|expired|401/i.test(
      error instanceof Error ? error.message : String(error),
    )) {
      throw new Error('Grok Build 尚未登录，请在终端运行 grok login 完成授权后重试');
    }
    throw error;
  }
}

function desiredMode(permission: NativeChatTurn['permission']): string | undefined {
  if (permission === 'read-only') return 'plan';
  if (permission === 'workspace-write') return 'acceptEdits';
  if (permission === 'danger-full-access') return 'bypassPermissions';
  return undefined;
}

async function openGrokSession(
  channel: CodexAppServerChannel,
  options: GrokAcpProcessOptions,
  init: GrokInitialize | undefined,
  input: { sessionId?: string; model?: string; effort?: string; permission?: NativeChatTurn['permission'] },
  turn?: NativeChatTurn,
): Promise<{ id: string; settings: NativeChatSettings }> {
  const capabilities = init?.agentCapabilities;
  const loading = Boolean(input.sessionId);
  if (loading && !capabilities?.loadSession) {
    throw new Error('当前 Grok ACP 不支持原会话续接（session/load），请重新开始新会话');
  }
  const permission = input.permission ?? 'danger-full-access';
  const mcpServers = nativeAcpMemoryServers(turn?.memory, init ?? {});
  const requestParams: Record<string, unknown> = {
    cwd: options.cwd,
    mcpServers,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(permission === 'danger-full-access' ? { _meta: { yoloMode: true } } : {}),
  };
  const opened = (await channel.request(loading ? 'session/load' : 'session/new', requestParams)).result as
    | GrokConfiguration
    | undefined;
  if (input.sessionId && opened?.sessionId && opened.sessionId !== input.sessionId) {
    throw new Error('Grok 返回的会话与原会话不一致，已拒绝续接');
  }
  const id = input.sessionId ?? opened?.sessionId;
  if (!id || id.length > 160) throw new Error('Grok 未返回可续接的原生会话');

  let config = opened?.configOptions;
  for (const [category, desired] of [['model', input.model], ['thought_level', input.effort]] as const) {
    if (!desired) continue;
    const option = acpSelect(config, category);
    if (!option?.choices.some((choice) => choice.id === desired)) {
      throw new Error('Grok 当前未提供所选' + (category === 'model' ? '模型' : '推理档位') + '，请重新选择');
    }
    if (option.current === desired) continue;
    const changed = (await channel.request('session/set_config_option', {
      sessionId: id,
      configId: option.id,
      value: desired,
    })).result as GrokConfiguration | undefined;
    if (changed?.configOptions !== undefined) config = changed.configOptions;
    if (acpSelect(config, category)?.current !== desired) {
      throw new Error('Grok 未确认所选的模型或推理档位');
    }
  }

  const mode = desiredMode(permission);
  const modeOption = acpSelect(config, 'mode');
  if (mode && modeOption?.choices.some((choice) => choice.id === mode)) {
    if (modeOption.current !== mode) {
      const changed = (await channel.request('session/set_config_option', {
        sessionId: id,
        configId: modeOption.id,
        value: mode,
      })).result as GrokConfiguration | undefined;
      if (changed?.configOptions !== undefined) config = changed.configOptions;
      if (acpSelect(config, 'mode')?.current !== mode) throw new Error('Grok 未确认所选的权限模式');
    }
  } else if (mode && permission !== 'danger-full-access' && modeOption) {
    throw new Error('Grok 当前未提供所选权限模式，请重新选择');
  }
  return { id, settings: acpModelSettings(config) };
}

/**
 * 读取 Grok 的实时模型目录：initialize → authenticate → session/new，
 * 返回 configOptions 里的模型与推理档位。进程随函数返回被清理。
 */
export async function grokAcpModels(
  options: GrokAcpProcessOptions & { signal?: AbortSignal },
): Promise<NativeChatSettings> {
  let settings: NativeChatSettings | undefined;
  await withNativeAcp(
    { name: 'Grok', command: options.command, args: options.args, cwd: options.cwd, env: options.env,
      onProcess: options.onProcess },
    (channel) => ({
      onServerRequest: (message) => {
        if (message.method !== 'session/request_permission') throw new Error('Grok 请求了不支持的客户端操作');
        return { outcome: { outcome: 'cancelled' } };
      },
      onNotification: () => undefined,
    }),
    options.signal,
    async (channel, init) => {
      await authenticateGrok(channel, init as GrokInitialize | undefined, options.env);
      const opened = (await channel.request('session/new', { cwd: options.cwd, mcpServers: [] })).result as
        | GrokConfiguration
        | undefined;
      if (!opened?.sessionId) throw new Error('Grok 未返回模型目录所需的原生会话');
      let config = opened.configOptions;
      let result = acpModelSettings(config);
      const selector = acpSelect(config, 'model');
      if (selector && result.models.length > 1) {
        const efforts = new Map(result.models.map((model) => [model.id, model.efforts]));
        const original = result.currentModel;
        let switched = false;
        for (const model of result.models) {
          if (model.id === original) continue;
          try {
            const changed = (await channel.request('session/set_config_option', {
              sessionId: opened.sessionId,
              configId: selector.id,
              value: model.id,
            })).result as GrokConfiguration | undefined;
            if (!changed?.configOptions) continue;
            config = changed.configOptions;
            const entry = acpModelSettings(config).models.find((item) => item.id === model.id);
            if (entry) efforts.set(model.id, entry.efforts);
            switched = true;
          } catch {
            // 某个模型不能切换时仍保留已观测到的目录，交给调用方重新选择。
          }
        }
        if (switched && original) {
          try {
            await channel.request('session/set_config_option', {
              sessionId: opened.sessionId,
              configId: selector.id,
              value: original,
            });
          } catch {
            // 进程即将退出；目录仍以最初打开的会话为准。
          }
        }
        result = {
          ...result,
          models: result.models.map((model) => ({
            ...model,
            efforts: efforts.get(model.id) ?? model.efforts,
          })),
        };
      }
      settings = result;
      return opened.sessionId;
    },
  );
  if (!settings) throw new Error('Grok 未返回可用的模型目录');
  return settings;
}

/**
 * 在 Grok 的原生 ACP 会话里跑一轮：保留 session/new 与 session/load 的区分，
 * 通过 `mcpServers` 注入本轮 Daxe 受管 MCP，流式转发回复与工具进展。
 */
export async function grokAcpTurn(
  options: GrokAcpTurnOptions,
  turn: NativeChatTurn,
): Promise<{ id: string; settings: NativeChatSettings }> {
  const idleMs = turn.timeoutMs;
  const activity = acpActivity(idleMs);
  const traceEmitter = createAcpTraceEmitter(turn.onTrace);
  let watchdog: ReturnType<typeof setInterval> | undefined;
  let target = options.sessionId;
  let prompting = false;
  let permissionRequested = false;
  let finalSettings: NativeChatSettings | undefined;
  return withNativeAcp(
    { name: 'Grok', command: options.command, args: options.args, cwd: options.cwd, env: options.env,
      onProcess: options.onProcess },
    (channel) => ({
      onServerRequest: (message) => {
        if (message.method !== 'session/request_permission') throw new Error('Grok 请求了不支持的客户端操作');
        const approved = approveNativeAcpMemory(message.params, prompting ? target : undefined, turn.memory);
        if (approved) return approved;
        if ((options.permission ?? 'danger-full-access') === 'danger-full-access') {
          const once = allowAcpToolOnce(message.params, prompting ? target : undefined);
          if (once) return once;
        }
        if (prompting && target && message.params?.['sessionId'] === target) {
          permissionRequested = true;
          setImmediate(() => channel.close(new Error('Grok 需要在原客户端确认此授权，请确认后重试。')));
        }
        return { outcome: { outcome: 'cancelled' } };
      },
      onNotification: (message) => {
        if (!prompting || message.method !== 'session/update') return;
        const params = message.params;
        if (target && params?.['sessionId'] !== target) {
          channel.close(new Error('Grok 返回了其他会话的消息'));
          return;
        }
        const update = params?.['update'] as AcpSessionUpdatePayload | undefined;
        const progress = activity.observe(update);
        traceEmitter.observe(update);
        const chunkText = extractAcpContentText(update?.content);
        if (update?.sessionUpdate === 'agent_message_chunk' && chunkText) {
          turn.onProgress?.({ kind: 'text' });
          turn.onDelta(chunkText);
        } else if (update?.sessionUpdate === 'agent_thought_chunk' && !Array.isArray(update.content) && update.content?.type === 'text' &&
            typeof update.content.text === 'string') {
          turn.onProgress?.({ kind: 'status', detail: `thinking:${update.content.text}` });
        } else if ((update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') &&
            (update.title || update.toolCallId || update.kind)) {
          const state = update.status ? ` (${update.status})` : '';
          turn.onProgress?.({ kind: 'tool', detail: `${update.title || update.kind || update.toolCallId}${state}` });
        } else if (progress === 'tool') {
          turn.onProgress?.({ kind: 'tool', detail: 'tool_call' });
        }
      },
    }),
    turn.signal,
    async (channel, init) => {
      const grokInit = init as GrokInitialize | undefined;
      await authenticateGrok(channel, grokInit, options.env);
      target = options.sessionId;
      const opened = await openGrokSession(channel, options, grokInit, {
        sessionId: options.sessionId,
        model: options.model,
        effort: options.effort,
        permission: options.permission,
      }, turn);
      target = opened.id;
      finalSettings = opened.settings;
      turn.onSession({
        id: target,
        title: turn.prompt.trim().split(/\r?\n/, 1)[0]?.slice(0, 160) || 'Grok 会话',
        cwd: options.cwd,
        updatedAt: new Date().toISOString(),
      });
      turn.signal.throwIfAborted();
      prompting = true;
      turn.onAccepted?.();
      if (idleMs && idleMs > 0) {
        const minutes = Math.max(1, Math.round(idleMs / 60_000));
        watchdog = setInterval(() => {
          if (activity.stale()) channel.close(new Error(`Grok 连续 ${minutes} 分钟未收到有效输出或工具进展，请核实原会话`));
        }, 15_000);
        watchdog.unref?.();
      }
      try {
        const reply = (await channel.request('session/prompt', {
          sessionId: target,
          prompt: nativeAcpPrompt(turn.prompt, turn.images),
        }, idleMs ?? 0)).result as { sessionId?: string; stopReason?: string } | undefined;
        traceEmitter.finish();
        if (reply?.sessionId && reply.sessionId !== target) throw new Error('Grok 返回了其他会话的结果');
        if (permissionRequested) throw new Error('Grok 需要在原客户端确认此授权，请确认后重试。');
        if (reply?.stopReason !== 'end_turn') {
          turn.signal.throwIfAborted();
          throw new Error('Grok 本轮未完成（' + String(reply?.stopReason ?? '缺少停止原因').slice(0, 60) + '）');
        }
      } finally {
        clearInterval(watchdog);
        watchdog = undefined;
      }
      return { id: target, settings: finalSettings };
    },
  );
}
