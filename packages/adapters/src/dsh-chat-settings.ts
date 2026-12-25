import { TURN_IDLE_MS } from './turn-progress.ts';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { DSH_IDLE_MINUTES, dshActivity, dshHandshakeMs, recordHandshake } from './dsh-timeouts.ts';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CodexAppServerChannel } from './codex-app-server.ts';
import { acpModelSettings, acpSelect } from './acp-model-options.ts';
import { buildSpawnSpec, resolveBinPath } from './gemini.ts';
import { killProcessTree } from './supervisor.ts';
import type { NativeChatTurn } from './codex-chat.ts';
import { allowAcpToolOnce, extractAcpContentText, nativeAcpPrompt } from './native-acp.ts';
import { createAcpTraceEmitter, type AcpSessionUpdatePayload } from './trace-steps.ts';

interface DshChatSettingsOptions {
  binary: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  patchFiles?: readonly string[];
  addDirs?: readonly string[];
}

type Configuration = { configOptions?: unknown; sessionId?: string };

export class DshWriterBusyError extends Error {
  readonly code = 'DSH_WRITER_LOCKED';

  constructor() {
    super('DSH 原会话仍被占用。可在 DSH 中继续，或等任务结束后从托盘退出 DSH，再回到 Daxe 重试。');
  }
}

// ACP takes a write handle even when only reading the model settings.
const sessionOperations = new Map<string, Promise<unknown>>();

async function configureDshSession(options: DshChatSettingsOptions, existingId: string | undefined,
  selection: { model?: string; effort?: string }, signal?: AbortSignal, catalog = false, turn?: NativeChatTurn) {
  const run = () => runDshSession(options, existingId, selection, signal, catalog, turn);
  if (!existingId) return run();
  const home = resolve(options.env['DSH_HOME'] ?? join(options.env['USERPROFILE'] ?? options.env['HOME'] ?? options.cwd, '.dsh'));
  const key = JSON.stringify([process.platform === 'win32' ? home.toLowerCase() : home, existingId]);
  const previous = sessionOperations.get(key);
  const operation = previous ? previous.then(run, run) : run();
  sessionOperations.set(key, operation);
  try {
    return await operation;
  } finally {
    if (sessionOperations.get(key) === operation) sessionOperations.delete(key);
  }
}

function parseDshModelTuple(modelId?: string): { provider: string; model: string } | null {
  if (!modelId) return null;
  try {
    const parsed = JSON.parse(modelId) as unknown;
    if (Array.isArray(parsed) && typeof parsed[0] === 'string' && typeof parsed[1] === 'string' && parsed[0] && parsed[1]) {
      return { provider: parsed[0], model: parsed[1] };
    }
  } catch {
    // 非 JSON 元组格式忽略
  }
  return null;
}

async function withAcpModelPatch<T>(
  tuple: { provider: string; model: string } | null,
  run: (patchFile?: string) => Promise<T>,
): Promise<T> {
  if (!tuple) return run(undefined);
  const dir = await mkdtemp(join(tmpdir(), 'daxe-dsh-acp-patch-'));
  const patchFile = join(dir, 'acp-model.patch.yml');
  const yaml = `- id: acp\n  config:\n    provider: ${JSON.stringify(tuple.provider)}\n    model: ${JSON.stringify(tuple.model)}\n`;
  await writeFile(patchFile, yaml, 'utf8');
  try {
    return await run(patchFile);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function runDshSession(options: DshChatSettingsOptions, existingId: string | undefined,
  selection: { model?: string; effort?: string }, signal?: AbortSignal, catalog = false, turn?: NativeChatTurn,
  imageRouteOverride?: { provider: string; model: string }): Promise<{ sessionId: string; settings: ReturnType<typeof acpModelSettings> }> {
  signal?.throwIfAborted();
  const initialTuple = turn?.images?.length ? (imageRouteOverride ?? parseDshModelTuple(selection.model)) : null;
  let retryImageRoute: { sessionId: string; model: string; tuple: { provider: string; model: string } } | undefined;
  const outcome = await withAcpModelPatch(initialTuple, async (extraPatch) => {
  const binary = resolveBinPath(options.binary, options.env);
  const patchFiles = [...(options.patchFiles ?? []), ...(extraPatch ? [extraPatch] : [])];
  const spec = buildSpawnSpec(binary, [
    ...patchFiles.flatMap((file) => ['--patch', file]), '--profile', 'acp',
    ...(options.addDirs ?? []).flatMap((dir) => ['--add-dir', dir]),
  ]);
  const startup = Date.now();
  const handshakeMs = dshHandshakeMs();
  const child = spawn(spec.command, spec.args, {
    cwd: options.cwd, env: options.env, stdio: 'pipe', windowsHide: true,
    windowsVerbatimArguments: Boolean(spec.windowsVerbatimArguments), detached: process.platform !== 'win32',
  });
  let sessionId: string | undefined;
  let prompting = false;
  let activity: ReturnType<typeof dshActivity> | undefined;
  let watch: NodeJS.Timeout | undefined;
  let replied = false;
  let accepted = false;
  const traceEmitter = createAcpTraceEmitter(turn?.onTrace);
  const acknowledge = () => {
    if (accepted) return;
    accepted = true;
    turn?.onAccepted?.();
  };
  const channel = new CodexAppServerChannel({
    requestTimeoutMs: handshakeMs,
    write: (line) => { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...JSON.parse(line) })}\n`); },
    onServerRequest: ({ method, params }) => {
      if (method === 'session/request_permission' && turn?.permission === 'danger-full-access') {
        const once = allowAcpToolOnce(params, prompting ? sessionId : undefined);
        if (once) return once;
      }
      if (method === 'session/request_permission' && prompting && sessionId && params?.['sessionId'] === sessionId) {
        setImmediate(() => channel.close(new Error('DSH 需要在原客户端确认此授权，请确认后重试。')));
      }
      return { outcome: { outcome: 'cancelled' } };
    },
    onNotification: ({ method, params }) => {
      if (!turn || !prompting || method !== 'session/update' || params?.['sessionId'] !== sessionId) return;
      const update = params?.['update'] as AcpSessionUpdatePayload | undefined;
      const contentText = extractAcpContentText(update?.content) || undefined;
      activity?.observe(update?.sessionUpdate, update?.toolCallId, update?.status, contentText);
      traceEmitter.observe(update);
      if ((update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') && update.toolCallId) {
        acknowledge();
        turn?.onProgress?.({ kind: 'tool', detail: 'tool_call' });
      }
      if (update?.sessionUpdate === 'agent_thought_chunk' && contentText) {
        acknowledge();
      }
      if (update?.sessionUpdate === 'agent_message_chunk' && contentText) {
        replied = true;
        turn.onProgress?.({ kind: 'text' });
        turn.onDelta(contentText);
      }
    },
  });
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => channel.feed(chunk));
  child.stderr.resume();
  child.on('error', (error) => channel.close(error));
  child.stdin.on('error', (error) => channel.close(error));
  child.once('close', (code, reason) => {
    const phase = !sessionId ? '准备会话' : !prompting ? '配置会话' : replied ? '已收到响应' : '等待首响应';
    channel.close(new Error('DSH 会话控制进程已退出（' + phase + '，code=' + code + '，signal=' + reason + '）'));
  });
  const abort = () => channel.close(new Error(signal?.reason?.name === 'TimeoutError'
    ? (prompting ? 'DSH 执行达到单轮时间上限' : 'DSH 会话准备阶段总等待超时') : 'DSH 会话设置操作已取消'));
  signal?.addEventListener('abort', abort, { once: true });
  try {
    signal?.throwIfAborted();
    const init = (await channel.request('initialize', {
      protocolVersion: 1, clientInfo: { name: 'daxe', version: '1' }, clientCapabilities: {},
    })).result as {
      agentCapabilities?: {
        sessionCapabilities?: { resume?: unknown };
        promptCapabilities?: { image?: boolean };
      };
    } | undefined;
    recordHandshake(Date.now() - startup);
    if (!init?.agentCapabilities?.sessionCapabilities?.resume) {
      throw new Error('当前 DSH 版本不支持在会话中选择模型');
    }
    const imageAdvertised = init.agentCapabilities?.promptCapabilities?.image === true;
    const result = (await channel.request(existingId ? 'session/resume' : 'session/new', {
      ...(existingId ? { sessionId: existingId } : {}), cwd: options.cwd, mcpServers: [],
    })).result as Configuration | undefined;
    if (existingId && result?.sessionId && result.sessionId !== existingId) throw new Error('DSH 返回的会话与原会话不一致');
    const id = existingId ?? result?.sessionId;
    if (!id) throw new Error('DSH 未返回新会话 ID');
    sessionId = id;
    let config = result?.configOptions;
    const initialModel = acpSelect(config, 'model');
    const accountFlash = '["deepseek-account","deepseek-flash"]';
    const preferAccount = !catalog && (!existingId || turn) && initialModel?.current &&
      ['["deepseek-official","deepseek-v4-flash"]', '["deepseek-official","deepseek-flash"]'].includes(initialModel.current) &&
      initialModel.choices.some(({ id }) => id === accountFlash);
    for (const [category, value] of [['model', selection.model ?? (preferAccount ? accountFlash : undefined)], ['thought_level', selection.effort]] as const) {
      if (!value) continue;
      const option = acpSelect(config, category);
      if (!option?.choices.some(({ id }) => id === value)) throw new Error('DSH 当前模型或推理档位已变更，请重新选择');
      if (option.current === value) continue;
      const updated = (await channel.request('session/set_config_option', {
        sessionId, configId: option.id, value,
      })).result as Configuration | undefined;
      config = updated?.configOptions;
      if (acpSelect(config, category)?.current !== value) throw new Error('DSH 未确认所选的模型或推理档位');
    }
    const settings = acpModelSettings(config);
    if (catalog) {
      const selector = acpSelect(config, 'model');
      for (const model of settings.models) {
        if (!selector || model.id === settings.currentModel) continue;
        const updated = (await channel.request('session/set_config_option', {
          sessionId, configId: selector.id, value: model.id,
        })).result as Configuration | undefined;
        const selected = acpModelSettings(updated?.configOptions);
        if (selected.currentModel !== model.id) throw new Error('DSH 未确认模型目录中的档位');
        model.efforts = selected.models.find((entry) => entry.id === model.id)?.efforts ?? [];
      }
    }
    if (turn) {
      const activeTuple = parseDshModelTuple(settings.currentModel);
      if (turn.images?.length && !imageAdvertised && !imageRouteOverride && activeTuple && settings.currentModel) {
        retryImageRoute = { sessionId, model: settings.currentModel, tuple: activeTuple };
        return undefined;
      }
      prompting = true;
      if (turn.timeoutMs && turn.timeoutMs > 30 * 60_000) {
        activity = dshActivity();
        watch = setInterval(() => {
          if (activity?.stale()) channel.close(new Error(`DSH 连续 ${DSH_IDLE_MINUTES} 分钟未收到有效输出或工具进展，请核实原会话`));
        }, 15_000);
        watch.unref();
      }
      const { result } = await channel.request('session/prompt', {
        sessionId, prompt: nativeAcpPrompt(turn.prompt, turn.images),
      }, turn.timeoutMs ?? 0);
      traceEmitter.finish();
      const reason = (result as { stopReason?: string } | undefined)?.stopReason;
      if (reason !== 'end_turn') throw new Error('DSH 本轮停止（' + (reason ?? '未返回原因') + '）');
      if (!replied) throw new Error('DSH 已结束本轮，但未返回回复，请检查当前模型或会话状态。');
      acknowledge();
    }
    const providerGroups: Record<string, string> = {
      'deepseek-account': 'DeepSeek 账号',
      'deepseek-official': 'DeepSeek 官方 API',
      'volcengine-ark': '火山方舟',
    };
    for (const model of settings.models) {
      let provider: string | undefined;
      try {
        const parsed = JSON.parse(model.id) as unknown;
        if (Array.isArray(parsed) && typeof parsed[0] === 'string') provider = parsed[0];
      } catch {
        // 非 JSON 元组格式的模型 ID 保留原始分组
      }
      if (provider) {
        model.group = providerGroups[provider] ?? model.group ?? provider;
      }
    }
    return { sessionId, settings };
  } catch (error) {
    if (error instanceof Error) {
      if (!prompting && /^app-server 请求超时：(?:initialize|session\/(?:new|resume))$/.test(error.message)) {
        recordHandshake(handshakeMs);
        throw new Error('DSH 会话初始化超时（' + error.message.split('：')[1] + '，等待 ' + Math.ceil(handshakeMs / 1000) + ' 秒）');
      }
      const details = (error.cause as { details?: unknown } | undefined)?.details;
      const diagnostic = typeof details === 'string' ? details : error.message;
      if (/already owned by an active write handle|session\/writer-held/i.test(diagnostic)) {
        throw new DshWriterBusyError();
      }
      if (turn?.images?.length && /does not (?:declare|support) image|inline image prompts were not advertised|MODEL_DOES_NOT_SUPPORT_IMAGES/i.test(diagnostic)) {
        throw new Error('当前 DSH 模型或 ACP 配置不支持图片输入。请换成支持图片的模型后重试。');
      }
      if (turn && /(?:missing|no|provide|requires?).{0,60}api[ _-]?key|api[ _-]?key.{0,60}(?:missing|set|not configured)/i.test(diagnostic)) {
        throw new Error('DSH 当前选用的模型线路缺少 API 凭据。请核对 DSH 桌面实际使用的供应商与模型。');
      }
      if (prompting && error.message === 'app-server 请求超时：session/prompt') {
        const mins = Math.max(1, Math.round((turn?.timeoutMs ?? TURN_IDLE_MS) / 60_000));
        throw new Error(`会话无有效进展（超过 ${mins} 分钟）`);
      }
      if (/^Internal error$/i.test(error.message)) {
        throw new Error(prompting ? 'DSH 处理本轮消息时发生错误，请在 DSH 中检查该会话。'
          : 'DSH 无法打开会话或读取模型设置，请在 DSH 中检查该会话。');
      }
    }
    throw error;
  } finally {
    clearInterval(watch);
    if (sessionId) await channel.request('session/close', { sessionId }, 1800).catch(() => undefined);
    signal?.removeEventListener('abort', abort);
    channel.close();
    child.stdin.end();
    if (child.pid && child.exitCode === null) killProcessTree(child);
  }
  });
  if (retryImageRoute) {
    return runDshSession(
      options,
      retryImageRoute.sessionId,
      { ...selection, model: retryImageRoute.model },
      signal,
      catalog,
      turn,
      retryImageRoute.tuple,
    );
  }
  return outcome!;
}

/** Drive the same persisted session that ACP used to read and save the model selection. */
export async function sendDshChatTurn(options: DshChatSettingsOptions, turn: NativeChatTurn): Promise<string> {
  const send = (launch: DshChatSettingsOptions) => configureDshSession(launch, turn.sessionId,
    { model: turn.model, effort: turn.effort }, turn.signal, false, turn);
  if (!turn.permission) return (await send(options)).sessionId;
  // The ACP profile does not consume the headless --permission-mode flag. Apply
  // its native session preset inside the Daxe-owned ACP process, before prompting.
  const root = await mkdtemp(join(tmpdir(), 'daxe-dsh-permission-'));
  try {
    const plugin = join(root, 'session-permission.mjs');
    const patch = join(root, 'permission.yml');
    await writeFile(plugin, [
      'export const name = "daxe-session-permission";',
      'export const inject = ["permissionPresets"];',
      'export function apply(ctx) {',
      '  ctx.on("agent/created", ({ agent }) => ctx.permissionPresets.set(agent.session, ' + JSON.stringify(turn.permission) + '));',
      '}',
    ].join('\n'), { mode: 0o600 });
    await writeFile(patch, JSON.stringify([{ insert: [{ id: 'daxe-session-permission', name: pathToFileURL(plugin).href }] }]), { mode: 0o600 });
    return (await send({ ...options, patchFiles: [...(options.patchFiles ?? []), patch] })).sessionId;
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Read or configure an existing session without starting a model turn. */
export async function dshChatSettings(options: DshChatSettingsOptions, sessionId: string,
  selection: { model?: string; effort?: string } = {}, signal?: AbortSignal) {
  return (await configureDshSession(options, sessionId, selection, signal)).settings;
}

/** Prepare exactly one persistent DSH session when the user clicks New. */
export function createDshChatSession(options: DshChatSettingsOptions, signal?: AbortSignal) {
  return configureDshSession(options, undefined, {}, signal);
}

/** Inspect each model's ACP thought levels using the agent's real ACP profile. No prompt is sent. */
export async function dshModelCatalog(options: DshChatSettingsOptions, signal?: AbortSignal) {
  return (await configureDshSession(options, undefined, {}, signal, true)).settings;
}
