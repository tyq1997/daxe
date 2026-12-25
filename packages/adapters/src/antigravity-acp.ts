import { randomUUID } from 'node:crypto';
import { acpActivity } from './turn-progress.ts';
import { ANTIGRAVITY_CLI_BIN } from '@daex/core';
import type { AntigravityAdapterOptions } from './antigravity.ts';
import type { NativeChatTurn } from './codex-chat.ts';
import { acpSelect } from './acp-model-options.ts';
import { buildSpawnSpec, resolveBinPath } from './gemini.ts';
import { allowAcpToolOnce, approveNativeAcpMemory, extractAcpContentText, nativeAcpPrompt, nativeAcpMemoryServers, withNativeAcp } from './native-acp.ts';
import { createAcpTraceEmitter, type AcpSessionUpdatePayload } from './trace-steps.ts';

interface SessionState { sessionId?: string; configOptions?: unknown }

export async function antigravityAcpTurn(options: AntigravityAdapterOptions & { cwd: string }, turn: NativeChatTurn) {
  const args = ['acp'];
  if (options.sandbox) args.push('--sandbox');
  if (options.skipPermissions) args.push('--dangerously-skip-permissions');
  const command = options.binary ?? ANTIGRAVITY_CLI_BIN;
  const binary = (options.resolveCommand ?? resolveBinPath)(command) ?? command;
  const plan = buildSpawnSpec(binary, args);
  const env = { ...process.env, ...options.env };
  const idleMs = turn.timeoutMs;
  const activity = acpActivity(idleMs);
  const traceEmitter = createAcpTraceEmitter(turn.onTrace);
  let watchdog: ReturnType<typeof setInterval> | undefined;
  let sessionId = turn.sessionId;
  let prompting = false;
  let denied = false;
  const pendingSteers = new Set<Promise<boolean>>();
  let steerEcho: { text: string; received: string; accept: () => void } | undefined;
  return withNativeAcp({ name: 'Antigravity', command: plan.command, args: plan.args, cwd: options.cwd, env,
    windowsVerbatimArguments: Boolean(plan.windowsVerbatimArguments),
    onProcess: options.onProcess },
    (channel) => ({
      onServerRequest: message => {
        if (message.method !== 'session/request_permission') throw new Error('Antigravity 请求了不支持的客户端操作');
        const approved = approveNativeAcpMemory(message.params, prompting ? sessionId : undefined, turn.memory);
        if (approved) return approved;
        if (turn.permission !== 'read-only') {
          const once = allowAcpToolOnce(message.params, prompting ? sessionId : undefined);
          if (once) return once;
        }
        if (prompting && sessionId && message.params?.['sessionId'] === sessionId) {
          denied = true;
          setImmediate(() => channel.close(new Error('Antigravity 需要在原客户端确认此授权，请确认后重试。')));
        }
        return { outcome: { outcome: 'cancelled' } };
      },
      onNotification: message => {
        if (!prompting || message.method !== 'session/update' || message.params?.['sessionId'] !== sessionId) return;
        const update = message.params?.['update'] as AcpSessionUpdatePayload | undefined;
        const progress = activity.observe(update);
        traceEmitter.observe(update);
        // 工具调用是真正的“在干活”证据；正文由 onDelta 续期，心跳不续期。
        const chunkText = extractAcpContentText(update?.content);
        if (update?.sessionUpdate === 'user_message_chunk' && steerEcho && chunkText) {
          steerEcho.received += chunkText;
          if (steerEcho.received.includes(steerEcho.text)) steerEcho.accept();
        }
        if (update?.sessionUpdate === 'agent_message_chunk' && chunkText) {
          turn.onProgress?.({ kind: 'text' });
          turn.onDelta(chunkText);
        } else if (update?.sessionUpdate === 'agent_thought_chunk' && chunkText) {
          turn.onProgress?.({ kind: 'status', detail: `thinking:${chunkText}` });
        } else if ((update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') && (update.title || update.toolCallId)) {
          const state = update.status ? ` (${update.status})` : '';
          turn.onProgress?.({ kind: 'tool', detail: `${update.title || update.toolCallId}${state}` });
        } else if (progress === 'tool') {
          turn.onProgress?.({ kind: 'tool', detail: 'tool_call' });
        }
      },
    }), turn.signal, async (channel, init) => {
      const capabilities = init.agentCapabilities;
      const resume = capabilities?.sessionCapabilities?.resume !== undefined;
      if (sessionId && !resume && !capabilities?.loadSession) throw new Error('Antigravity ACP 未提供原会话续接');
      const opened = (await channel.request(sessionId ? (resume ? 'session/resume' : 'session/load') : 'session/new', {
        cwd: options.cwd, mcpServers: nativeAcpMemoryServers(turn.memory, init), ...(sessionId ? { sessionId } : {}),
      })).result as SessionState | undefined;
      if (sessionId && opened?.sessionId && sessionId !== opened.sessionId) throw new Error('Antigravity 返回了其他会话');
      sessionId ??= opened?.sessionId;
      if (!sessionId || sessionId.length > 160) throw new Error('Antigravity 未返回可续接的会话');
      let config = opened?.configOptions;
      let desiredModel = options.model;
      let desiredEffort: string | undefined = options.effort;
      if (desiredModel) {
        const modelOpt = acpSelect(config, 'model');
        if (modelOpt && !modelOpt.choices.some(choice => choice.id === desiredModel)) {
          // `agy models` outputs combined IDs such as `gemini-helium-low` or `claude-opus-5-5-medium`,
          // while ACP splits `model` (`gemini-helium`) and `thought_level` (`low`) into two configOptions.
          const suffixMatch = /^(.*)-(xhigh|high|medium|low)$/i.exec(desiredModel);
          if (suffixMatch) {
            const baseModel = suffixMatch[1]!;
            const level = suffixMatch[2]!.toLowerCase();
            if (modelOpt.choices.some(choice => choice.id === baseModel)) {
              desiredModel = baseModel;
              desiredEffort ??= level;
            }
          }
        }
      }
      for (const [category, desired] of [['model', desiredModel], ['thought_level', desiredEffort], ['mode', options.mode]] as const) {
        if (!desired) continue;
        const option = acpSelect(config, category);
        if (!option) continue;
        // The CLI also falls back to default when the terminal sandbox does not offer Auto mode.
        const value = category === 'mode' && desired === 'auto' && !option.choices.some(choice => choice.id === desired)
          ? 'default' : desired;
        if (option.current === value) continue;
        if (!option.choices.some(choice => choice.id === value)) throw new Error('Antigravity ACP 未提供所选' +
          (category === 'model' ? '模型' : category === 'mode' ? '权限模式' : '推理档位'));
        config = ((await channel.request('session/set_config_option', { sessionId, configId: option.id, value })).result as SessionState)?.configOptions;
        if (acpSelect(config, category)?.current !== value) throw new Error('Antigravity ACP 未确认当前会话配置');
      }
      options.onConversationId?.(sessionId);
      turn.onSession({
        id: sessionId,
        title: turn.prompt.trim().split(/\r?\n/, 1)[0]?.slice(0, 160) || 'Antigravity 会话',
        cwd: options.cwd,
        updatedAt: new Date().toISOString(),
      });
      turn.signal.throwIfAborted();
      prompting = true;
      // Publish the steering handle only after the initial prompt is on the wire.
      const first = channel.request('session/prompt', {
        sessionId, prompt: nativeAcpPrompt(turn.prompt, turn.images),
      }, idleMs ?? 0);
      turn.onSteerReady?.(randomUUID(), async (text, media, onSubmitted) => {
        if (!prompting || turn.signal.aborted || !sessionId || (!onSubmitted && steerEcho)) return false;
        // agy ACP explicitly supports steering by sending the next session/prompt
        // on the same connection while the first prompt is active.
        // Some agy builds omit user_message_chunk and defer all prompt
        // responses until end_turn. Correlate concurrent sends by RPC id, not text.
        const echoed = onSubmitted ? undefined : new Promise<boolean>(resolve => {
          steerEcho = { text, received: '', accept: () => resolve(true) };
        });
        const receipt = channel.request('session/prompt', {
          sessionId, prompt: nativeAcpPrompt(text, media?.images),
        }, 0, onSubmitted).then(({ result }) => {
          const response = result as { sessionId?: string; stopReason?: string };
          if (response?.sessionId && response.sessionId !== sessionId) throw new Error('Antigravity steer session mismatch');
          if (response?.stopReason !== 'end_turn') throw new Error('Antigravity steer completion was not confirmed');
          return true;
        });
        pendingSteers.add(receipt);
        void receipt.finally(() => pendingSteers.delete(receipt)).catch(() => undefined);
        try { return await (echoed ? Promise.race([echoed, receipt]) : receipt); }
        catch (error) {
          if (error instanceof Error && /already in flight|no active|not steerable|method not found/i.test(error.message)) return false;
          throw error;
        } finally { if (!onSubmitted) steerEcho = undefined; }
      });
      turn.onAccepted?.();
      if (idleMs && idleMs > 0) {
        const minutes = Math.max(1, Math.round(idleMs / 60_000));
        watchdog = setInterval(() => {
          if (activity.stale()) {
            channel.close(new Error(`Antigravity 连续 ${minutes} 分钟未收到有效输出或工具进展，请核实原会话`));
          }
        }, 15_000);
        watchdog.unref?.();
      }
      try {
        const reply = (await first).result as { sessionId?: string; stopReason?: string } | undefined;
        while (pendingSteers.size) await Promise.allSettled([...pendingSteers]);
        traceEmitter.finish();
        if (reply?.sessionId && reply.sessionId !== sessionId) throw new Error('Antigravity 返回了其他会话的结果');
        if (denied) throw new Error('Antigravity 需要在原客户端确认此授权，请确认后重试。');
        if (reply?.stopReason !== 'end_turn') {
          throw new Error('Antigravity ACP 本轮未完成');
        }
      } finally {
        prompting = false;
        clearInterval(watchdog);
        watchdog = undefined;
      }
      return sessionId;
    });
}
