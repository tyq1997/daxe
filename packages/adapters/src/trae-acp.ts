/**
 * TAN-11241：字节跳动官方 TRAE CLI（traecli）ACP 接入。
 *
 * 协议事实（真实 traecli 0.120.x 抓包 + 官方文档）：
 * - `initialize` 返回 `agentCapabilities.loadSession=true` 与 HTTP/SSE MCP；
 * - `session/new` 返回 `sessionId` + `models.availableModels`（部分版本也提供
 *   `configOptions` select），模型切换用 `session/set_model`；
 * - 续接只走 `session/load`；
 * - `session/prompt` 流式回 `session/update`，工具审批走
 *   `session/request_permission`；无人值守可用 `acp serve --yolo`。
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { acpModelSettings, acpSelect } from './acp-model-options.ts';
import type { NativeChatSettings, NativeChatTurn } from './codex-chat.ts';
import { buildSpawnSpec } from './gemini.ts';
import {
  allowAcpToolOnce,
  approveNativeAcpMemory,
  extractAcpContentText,
  hasNativeAcpMemory,
  nativeAcpMemoryServers,
  nativeAcpPrompt,
  withNativeAcp,
} from './native-acp.ts';
import { acpActivity, TURN_IDLE_MS } from './turn-progress.ts';
import { createAcpTraceEmitter, type AcpSessionUpdatePayload } from './trace-steps.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function pathValue(env: NodeJS.ProcessEnv): string {
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === 'PATH' && typeof value === 'string' && value) return value;
  }
  return '';
}

function homeDirectory(env: NodeJS.ProcessEnv): string {
  return env['HOME']?.trim() || env['USERPROFILE']?.trim() || homedir();
}

function findOnPath(names: readonly string[], env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  const separator = platform === 'win32' ? ';' : ':';
  const directories = pathValue(env)
    .split(separator)
    .map((entry) => entry.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
  for (const directory of directories) {
    for (const name of names) {
      const candidate = join(directory, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function installCandidates(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  if (platform === 'win32') {
    const localAppData = env['LOCALAPPDATA']?.trim();
    const installDir = env['TRAECLI_INSTALL_DIR']?.trim() ||
      (localAppData ? join(localAppData, 'Programs', 'TraeCLI', 'bin') : '');
    if (!installDir) return [];
    return ['traex.exe', 'traecli.cmd', 'traecli.exe', 'traecli'].map((name) => join(installDir, name));
  }
  const installDir = env['TRAECLI_INSTALL_DIR']?.trim() ||
    env['XDG_BIN_HOME']?.trim() ||
    join(homeDirectory(env), '.local', 'bin');
  return ['traecli', 'traex'].map((name) => join(installDir, name));
}

/**
 * 解析 traecli 可执行文件：
 * 1. 显式路径 / `TRAECLI_BIN` / `TRAE_CLI_BIN`；
 * 2. PATH（Windows 兼容 `traecli.cmd`/`traex.exe`，POSIX 也支持 `traex`）；
 * 3. 官方安装器落点：Windows `%LOCALAPPDATA%\Programs\TraeCLI\bin`，
 *    macOS/Linux `$TRAECLI_INSTALL_DIR` / `$XDG_BIN_HOME` / `~/.local/bin`。
 */
export function resolveTraeExecutable(
  command = 'traecli',
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const configured = command.trim();
  if (!configured) return null;
  if (isAbsolute(configured) || /[\\/]/.test(configured)) {
    if (existsSync(configured)) return configured;
    if (platform === 'win32' && !/\.[a-z0-9]+$/i.test(configured)) {
      for (const extension of ['.exe', '.cmd', '.bat']) {
        if (existsSync(configured + extension)) return configured + extension;
      }
    }
    return null;
  }
  const override = env['TRAECLI_BIN']?.trim() || env['TRAE_CLI_BIN']?.trim();
  if (override) return existsSync(override) ? override : null;
  const name = basename(configured);
  const isDefault = /^traecli(?:\.(?:cmd|exe|bat))?$/i.test(name);
  const names = isDefault
    ? platform === 'win32'
      ? ['traecli.cmd', 'traecli.exe', 'traecli.bat', 'traecli', 'traex.exe', 'traex']
      : ['traecli', 'traex']
    : platform === 'win32' && !/\.[a-z0-9]+$/i.test(name)
      ? [`${name}.cmd`, `${name}.exe`, `${name}.bat`, name]
      : [name];
  const onPath = findOnPath(names, env, platform);
  if (onPath) return onPath;
  if (!isDefault) return null;
  for (const candidate of installCandidates(env, platform)) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** 从 `traecli --version` 输出解析版本号（例如 `trae-cli version 0.121.3 build ...`）。 */
export function parseTraeVersion(output: string): string | null {
  const first = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!first) return null;
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(first);
  return match?.[1] ?? first.slice(0, 120);
}

const TRAE_LOGGED_OUT = /not logged[ -]?in|logged[ -]?out|not signed[ -]?in|sign[ -]?in required|login required|unauthenticated|no (?:active )?(?:session|login)|未登录|未登陆/i;

/**
 * `traecli login status` 的分类口径：只有 0 退出码、有输出且不含登出措辞
 * 才算已登录；空输出不能当作已登录证据。
 */
export function isTraeLoggedIn(output: string, exitCode: number | null): boolean {
  const value = output.trim();
  return exitCode === 0 && value.length > 0 && !TRAE_LOGGED_OUT.test(value);
}

export function classifyTraeLogin(output: string, exitCode: number | null): 'signed-in' | 'needs-login' {
  return isTraeLoggedIn(output, exitCode) ? 'signed-in' : 'needs-login';
}

export function isTraeLoggedOutText(output: string): boolean {
  return TRAE_LOGGED_OUT.test(output);
}

/**
 * 构造 TRAE CLI 启动参数：
 * - 固定以 `acp serve` 开头（可继续追加用户的其他参数）；
 * - 仅 `danger-full-access` 自动追加 `--yolo`，避免无头执行卡在工具审批；
 * - 已显式携带 `--yolo` / `--permission-mode` 时不重复注入。
 */
export function traeAcpArgs(
  args: readonly string[] | undefined,
  permission?: NativeChatTurn['permission'],
): string[] {
  const input = args && args.length ? [...args] : ['acp', 'serve'];
  let result: string[];
  if (input.includes('acp') && input.includes('serve')) {
    result = input;
  } else if (input.includes('acp')) {
    result = [...input, 'serve'];
  } else if (input.includes('serve')) {
    result = ['acp', ...input];
  } else {
    // 配置里的全局参数（如 --profile）必须位于 acp serve 之前，追加子命令即可。
    result = [...input, 'acp', 'serve'];
  }
  const explicitPermission = result.includes('--yolo') ||
    result.some((value) => value === '--permission-mode' || value.startsWith('--permission-mode='));
  if (permission === 'danger-full-access' && !explicitPermission) result.push('--yolo');
  return result;
}

/** 从 session/new / session/load 结果解析模型目录（availableModels 或 configOptions 两种线上形态）。 */
export function traeModelSettings(result: unknown): NativeChatSettings {
  const record = isRecord(result) ? result : {};
  const config = acpModelSettings(record['configOptions']);
  const modelsRecord = isRecord(record['models']) ? record['models'] : undefined;
  const available = Array.isArray(modelsRecord?.['availableModels'])
    ? modelsRecord['availableModels']
    : Array.isArray(record['availableModels'])
      ? record['availableModels']
      : [];
  const models: NativeChatSettings['models'] = [];
  const seen = new Set<string>();
  for (const item of available) {
    const raw = isRecord(item) ? item : undefined;
    const id = typeof item === 'string' ? text(item) : text(raw?.['modelId']) ?? text(raw?.['value']) ?? text(raw?.['id']);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = text(raw?.['name']) ?? text(raw?.['label']) ?? id;
    const description = text(raw?.['description']);
    models.push({ id, label, ...(description ? { description } : {}), efforts: [] });
  }
  const discovered = models.length ? models : config.models;
  const currentModel = text(modelsRecord?.['currentModelId']) ??
    text(modelsRecord?.['currentModel']) ??
    text(record['currentModel']) ??
    config.currentModel;
  const chosen = currentModel && discovered.some((model) => model.id === currentModel)
    ? currentModel
    : currentModel ?? discovered[0]?.id;
  return {
    models: discovered,
    ...(chosen ? { defaultModel: chosen } : {}),
    ...(currentModel ? { currentModel } : {}),
    ...(config.currentEffort ? { currentEffort: config.currentEffort } : {}),
  };
}

interface TraeAcpMcpCapabilities {
  agentCapabilities?: { mcpCapabilities?: { http?: boolean; sse?: boolean } };
}

/**
 * TAN-11242：Trae 的 ACP `mcpServers` 注入。
 *
 * 官方文档当前声明支持 HTTP / Streamable HTTP（SSE 会返回 invalid params），
 * 所以优先使用 http；只有客户端只宣告 sse 能力时才按 ACP 旧版形态回退。
 * 两者都没有时沿用 native-acp 的明确报错，不静默丢弃 Daxe MCP。
 */
export function traeAcpMemoryServers(
  memory: NativeChatTurn['memory'],
  init: TraeAcpMcpCapabilities,
) {
  if (!hasNativeAcpMemory(memory)) return [];
  const capabilities = init.agentCapabilities?.mcpCapabilities;
  if (!capabilities?.http && capabilities?.sse && memory) {
    return [{
      type: 'sse' as const,
      name: 'daxe_memory',
      url: memory.url,
      headers: [{ name: 'Authorization', value: 'Bearer ' + memory.token }],
    }];
  }
  return nativeAcpMemoryServers(memory, init);
}

export interface TraeAcpOptions {
  /** 配置的命令/路径，默认 `traecli`。 */
  command?: string;
  /** 配置的运行参数，缺省 `['acp','serve']`。 */
  args?: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** 续接原会话；不传则 session/new。 */
  sessionId?: string;
  model?: string;
  effort?: string;
  permission?: NativeChatTurn['permission'];
  allowUnavailableModel?: boolean;
  /** 不带 turn 时只做发现/创建会话，不发送 prompt。 */
  turn?: NativeChatTurn;
  signal?: AbortSignal;
  onProcess?: (child: ChildProcess) => void;
}

export interface TraeAcpSessionResult {
  id: string;
  settings: NativeChatSettings;
}

interface TraeUpdate {
  sessionUpdate?: string;
  toolCallId?: string;
  title?: string;
  kind?: string;
  status?: string;
  content?: { type?: string; text?: string };
}

interface TraeConfiguration {
  sessionId?: string;
  configOptions?: unknown;
  models?: unknown;
  currentModel?: string;
}

export async function traeAcpSession(options: TraeAcpOptions): Promise<TraeAcpSessionResult> {
  const { cwd, turn } = options;
  const sessionId = options.sessionId;
  const signal = turn?.signal ?? options.signal;
  const idleMs = turn?.timeoutMs;
  const permission = options.permission ?? turn?.permission;
  const env = { ...process.env, ...options.env };
  const configured = options.command?.trim() || 'traecli';
  const binary = resolveTraeExecutable(configured, env);
  if (!binary) {
    throw new Error('未找到 Trae CLI（traecli），请先安装并运行 traecli login，或设置 TRAECLI_BIN/TRAECLI_INSTALL_DIR');
  }
  const launch = buildSpawnSpec(binary, traeAcpArgs(options.args, permission));
  const activity = acpActivity(idleMs);
  const traceEmitter = createAcpTraceEmitter(turn?.onTrace);
  const toolNames = new Map<string, string>();
  let watchdog: ReturnType<typeof setInterval> | undefined;
  let target = sessionId;
  let prompting = false;
  let permissionRequested = false;

  return withNativeAcp({
    name: 'Trae',
    command: launch.command,
    args: launch.args,
    windowsVerbatimArguments: Boolean(launch.windowsVerbatimArguments),
    cwd,
    env,
    onProcess: options.onProcess,
  }, (channel) => ({
    onServerRequest: (message) => {
      if (message.method !== 'session/request_permission') {
        throw new Error('Trae 请求了不支持的客户端操作');
      }
      const approved = approveNativeAcpMemory(message.params, prompting ? target : undefined, turn?.memory);
      if (approved) return approved;
      if (permission === 'danger-full-access') {
        const once = allowAcpToolOnce(message.params, prompting ? target : undefined);
        if (once) return once;
      }
      if (prompting && target && message.params?.['sessionId'] === target) {
        permissionRequested = true;
        setImmediate(() => channel.close(new Error('Trae 需要在客户端确认此授权，请确认后重试。')));
      }
      return { outcome: { outcome: 'cancelled' } };
    },
    onNotification: (message) => {
      if (message.method !== 'session/update') return;
      if (prompting && target && message.params?.['sessionId'] !== target) {
        channel.close(new Error('Trae 返回了其他会话的消息'));
        return;
      }
      if (!prompting) return;
      const update = message.params?.['update'] as TraeUpdate | undefined;
      const progress = activity.observe(update);
      traceEmitter.observe(update as AcpSessionUpdatePayload | undefined);
      const chunkText = extractAcpContentText(update?.content);
      if (update?.sessionUpdate === 'agent_message_chunk' && chunkText) {
        turn?.onProgress?.({ kind: 'text' });
        turn?.onDelta(chunkText);
      } else if (update?.sessionUpdate === 'agent_thought_chunk' && update.content?.type === 'text' &&
          typeof update.content.text === 'string') {
        turn?.onProgress?.({ kind: 'status', detail: `thinking:${update.content.text}` });
      } else if (update?.sessionUpdate === 'tool_call') {
        const name = text(update.title) ?? text(update.kind) ?? 'tool';
        if (update.toolCallId) toolNames.set(update.toolCallId, name);
        turn?.onProgress?.({ kind: 'tool', detail: `${name} (${update.status ?? 'running'})` });
      } else if (update?.sessionUpdate === 'tool_call_update') {
        const name = (update.toolCallId ? toolNames.get(update.toolCallId) : undefined) ??
          text(update.title) ?? text(update.kind) ?? 'tool';
        turn?.onProgress?.({ kind: 'tool', detail: `${name} (${update.status ?? 'update'})` });
      } else if (progress === 'tool') {
        turn?.onProgress?.({ kind: 'tool', detail: 'tool_call' });
      }
    },
  }), signal, async (channel, init) => {
    if (sessionId && !init?.agentCapabilities?.loadSession) {
      throw new Error('Trae ACP 未提供原会话续接');
    }
    const opened = (await channel.request(sessionId ? 'session/load' : 'session/new', {
      cwd,
      mcpServers: traeAcpMemoryServers(turn?.memory, init),
      ...(sessionId ? { sessionId } : {}),
    })).result as TraeConfiguration | undefined;
    if (sessionId && opened?.sessionId !== undefined && opened.sessionId !== sessionId) {
      throw new Error('Trae 返回的会话与原会话不一致');
    }
    target = sessionId ?? text(opened?.sessionId);
    if (!target || target.length > 160) throw new Error('Trae 未返回可续接的会话 ID');
    let configOptions = opened?.configOptions;
    let modelsPayload = opened?.models;
    let appliedModel: string | undefined;

    const desiredModel = options.model?.trim();
    if (desiredModel) {
      const modelSelect = acpSelect(configOptions, 'model');
      if (modelSelect) {
        if (!modelSelect.choices.some((choice) => choice.id === desiredModel)) {
          if (!options.allowUnavailableModel) throw new Error('Trae ACP 未提供所选模型');
        } else if (modelSelect.current !== desiredModel) {
          const changed = (await channel.request('session/set_config_option', {
            sessionId: target, configId: modelSelect.id, value: desiredModel,
          })).result as TraeConfiguration | undefined;
          if (changed?.configOptions !== undefined) configOptions = changed.configOptions;
          if (acpSelect(configOptions, 'model')?.current !== desiredModel) {
            throw new Error('Trae 未确认所选模型');
          }
          appliedModel = desiredModel;
        } else {
          appliedModel = desiredModel;
        }
      } else {
        const catalog = traeModelSettings({ configOptions, models: modelsPayload });
        if (catalog.models.length > 0 && !catalog.models.some((choice) => choice.id === desiredModel) &&
            !options.allowUnavailableModel) {
          throw new Error('Trae ACP 未提供所选模型');
        }
        if (catalog.currentModel !== desiredModel) {
          const changed = (await channel.request('session/set_model', {
            sessionId: target, modelId: desiredModel,
          })).result as TraeConfiguration | undefined;
          if (changed?.configOptions !== undefined) configOptions = changed.configOptions;
          if (changed?.models !== undefined) modelsPayload = changed.models;
        }
        appliedModel = desiredModel;
      }
    }

    const desiredEffort = options.effort?.trim();
    if (desiredEffort) {
      const effortSelect = acpSelect(configOptions, 'thought_level');
      if (!effortSelect || !effortSelect.choices.some((choice) => choice.id === desiredEffort)) {
        throw new Error('Trae ACP 未提供所选推理档位');
      }
      if (effortSelect.current !== desiredEffort) {
        const changed = (await channel.request('session/set_config_option', {
          sessionId: target, configId: effortSelect.id, value: desiredEffort,
        })).result as TraeConfiguration | undefined;
        if (changed?.configOptions !== undefined) configOptions = changed.configOptions;
        if (acpSelect(configOptions, 'thought_level')?.current !== desiredEffort) {
          throw new Error('Trae 未确认所选推理档位');
        }
      }
    }

    const buildSettings = () => {
      const settings = traeModelSettings({ configOptions, models: modelsPayload });
      if (appliedModel) {
        settings.currentModel = appliedModel;
        settings.defaultModel = appliedModel;
      }
      return settings;
    };

    if (turn) {
      turn.onSession({
        id: target,
        title: turn.prompt.trim().split(/\r?\n/, 1)[0]?.slice(0, 160) || 'Trae 会话',
        cwd,
        updatedAt: new Date().toISOString(),
      });
      prompting = true;
      turn.signal.throwIfAborted();
      turn.onAccepted?.();
      if (idleMs && idleMs > 0) {
        const minutes = Math.max(1, Math.round(idleMs / 60_000));
        watchdog = setInterval(() => {
          if (activity.stale()) {
            channel.close(new Error(`Trae 连续 ${minutes} 分钟未收到有效输出或工具进展，请核实原会话`));
          }
        }, 15_000);
        watchdog.unref?.();
      }
      try {
        const reply = (await channel.request('session/prompt', {
          sessionId: target,
          prompt: nativeAcpPrompt(turn.prompt, turn.images),
        }, idleMs ?? 0)).result as { sessionId?: string; stopReason?: string } | undefined;
        traceEmitter.finish();
        if (reply?.sessionId && reply.sessionId !== target) throw new Error('Trae 返回了其他会话的结果');
        if (permissionRequested) throw new Error('Trae 需要在客户端确认此授权，请确认后重试。');
        if (reply?.stopReason !== 'end_turn') {
          throw new Error('Trae 本轮未完成（' + String(reply?.stopReason ?? '缺少停止原因').slice(0, 60) + '）');
        }
      } finally {
        clearInterval(watchdog);
        watchdog = undefined;
      }
    }
    return { id: target, settings: buildSettings() };
  });
}
