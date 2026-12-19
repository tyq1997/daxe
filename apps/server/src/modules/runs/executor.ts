import {
  AcpAdapter,
  AntigravityAdapter,
  ClaudeCodeAdapter,
  CodexAdapter,
  CodexAppServerAdapter,
  CustomCliAdapter,
  DshAdapter,
  GeminiCliAdapter,
  MAPPABLE_EVENT_TYPES,
  SuperAgentAdapter,
  resolveGrokExecutable,
  type AgentAdapter,
  type OutputMapping,
} from '@daex/adapters';
import {
  assertCwdAllowed,
  isCodexAppServerConfig,
  parseAgyArgs,
  parseCodexExecArgs,
  parseDshRunArgs,
  parseSuperAgentArgs,
  resolveAgentAccess,
  RuntimeAccessError,
} from '@daex/core';
import { dirname, join } from 'node:path';
import { eq } from 'drizzle-orm';
import type { RunEventType } from '@daex/protocol';
import type { DbHandle } from '../../db/client.ts';
import { agents } from '../../db/schema.ts';
import { safeCommandSpec } from '../../lib/security.ts';
import { parseJson } from '../agents/view.ts';
import { dshProbeEnv, dshRuntimeEnv, resolveLocalDsh } from '../agents/dsh-runtime.ts';
import { RunServiceError } from './schemas.ts';
import { nativeChatProvider } from '../chat/native-sessions.ts';
import { WorkBuddyDesktopChat } from '../chat/workbuddy-desktop.ts';
import type { RunExecutor, RunExecutorResult } from './service.ts';
import {
  createWorkBuddyGatewayExecutor,
  type WorkBuddyGatewayExecutorConfig,
} from './workbuddy-gateway.ts';

const defaultPermission = 'danger-full-access';

function configuredOption(args: string[], name: string): string | undefined {
  for (let index = args.length - 1; index >= 0; index--) {
    const arg = args[index]!;
    if (arg === name) return args[index + 1];
    if (arg.startsWith(name + '=')) return arg.slice(name.length + 1);
  }
  return undefined;
}

/** 从 agent registry 的 adapterType/command 构造真实适配器；至少接 Claude/Codex。 */
export function createAgentExecutor(
  handle: DbHandle,
  options: { workbuddyGateway?: WorkBuddyGatewayExecutorConfig; env?: NodeJS.ProcessEnv } = {},
): RunExecutor {
  return async (input): Promise<RunExecutorResult> => {
    const row = handle.db.select().from(agents).where(eq(agents.id, input.agentId)).get() as
      | {
          id: string;
          name: string;
          enabled: boolean;
          scope: string;
          deviceId: string | null;
          health: string;
          args: string;
          detectArgs: string;
          adapterType: string;
          platformId: string | null;
          command: string | null;
          cwd: string | null;
          env: string;
          modelRef: string | null;
          adapterConfig: string;
          teamId: string | null;
        }
      | undefined;
    if (!row) throw new RunServiceError('VALIDATION_ERROR', `agent 不存在：${input.agentId}`);

    // TAN-11067：接入模式来自运行定义自身；MCP 工具通道只决定 Agent 怎么调 Daxe 工具，
    // 不决定本次 run 由谁执行。这里先校验二者一致性，再做 cwd 边界检查。
    let access;
    try {
      access = resolveAgentAccess(row.adapterType, parseJson(row.adapterConfig, {}));
    } catch (error) {
      throw new RunServiceError(
        'VALIDATION_ERROR',
        error instanceof RuntimeAccessError || error instanceof Error
          ? error.message
          : 'Agent 接入配置无效',
      );
    }
    const allowedDirs = access.allowedDirs ?? [];
    // TAN-11067 返修：显式限制「缺省 cwd」与「实际 spawn cwd」。
    // input.workdir 为空时进程会落到 process.cwd()；这个值也必须过白名单，不能悄悄放行。
    const spawnCwd = input.workdir || process.cwd();
    checkSpawnCwd(spawnCwd, allowedDirs);

    if (access.accessMode === 'authorized-worker') {
      throw new RunServiceError(
        'VALIDATION_ERROR',
        `Agent ${row.name} 是授权 Worker：请通过 worker key 注册后使用 MCP/HTTP 的 claim/report 运行任务，不能作为本机 CLI 执行。`,
      );
    }

    // TAN-11059 / R3：在 TAN-11067 的访问模式与 cwd 门禁之后才进入 WorkBuddy 网关分支。
    // 本机托管 CLI 与聊天共用 ACP，保留远端网关和显式 shim 的路由。
    const localWorkBuddy = row.adapterType === 'workbuddy' && row.scope !== 'remote' && !row.deviceId;
    const managedWorkBuddy = localWorkBuddy && !row.command?.trim();
    if (row.adapterType === 'workbuddy' && options.workbuddyGateway && !managedWorkBuddy && !(input.delegated && localWorkBuddy)) {
      return createWorkBuddyGatewayExecutor(options.workbuddyGateway)(input);
    }

    if ((managedWorkBuddy || (input.delegated && input.model)) && row.enabled && row.scope === 'local' && !row.deviceId &&
        (row.adapterType === 'dsh' || localWorkBuddy)) {
      const provider = nativeChatProvider(handle, { ...row, enabled: 1,
        cwd: localWorkBuddy ? row.cwd : spawnCwd }, options.env ?? process.env);
      if (!provider) throw new RunServiceError('VALIDATION_ERROR', '该智能体的本机会话接口不可用');
      const prepared = provider instanceof WorkBuddyDesktopChat
        ? await provider.preparePatrolSession(spawnCwd, input.signal)
        : await provider.prepareNewSession?.();
      if (!prepared || (input.model && !prepared.settings.models.some(model => model.id === input.model))) {
        throw new RunServiceError('VALIDATION_ERROR', '新会话中所选模型不可用');
      }
      // Native sessions may already be bound at prepare time and never emit onSession.
      let sessionId = prepared.session.id;
      if (sessionId) input.emit('new_session', { sessionId });
      let stdout = '';
      await provider.send({
        sessionId: prepared.session.id, prompt: input.prompt, model: input.model, signal: input.signal,
        timeoutMs: input.delegated && input.timeoutMs === 0 ? undefined : input.timeoutMs,
        onSession: session => {
          if (!session.id || session.id === sessionId) return;
          sessionId = session.id;
          input.emit('new_session', { sessionId });
        },
        onDelta: text => { stdout = (stdout + text).slice(-40_000); },
        onFinalText: text => { if (text.trim()) stdout = text.slice(-40_000); },
      });
      if (!stdout.trim()) throw new RunServiceError('VALIDATION_ERROR', '新会话未返回执行结果');
      input.emit('text', { text: stdout });
      return { exitCode: 0, stdout };
    }

    const isSuperAgent = row.adapterType === 'superagent';
    // TAN-11057：默认登录 profile 无需 command，显式 transport=app-server 时启用。
    const appServerMode =
      row.adapterType === 'codex' && isCodexAppServerConfig(parseJson(row.adapterConfig, {}));
    const supported = [
      'claude',
      'codex',
      'gemini',
      'dsh',
      'custom',
      'acp',
      'workbuddy',
      'antigravity',
      'superagent',
    ].includes(row.adapterType);
    if (
      !row.enabled ||
      (row.scope !== 'local' && !isSuperAgent) ||
      (row.adapterType === 'dsh' && (row.deviceId || row.health === 'missing' || row.health === 'unauthenticated')) ||
      !supported ||
      (!isSuperAgent && !row.command && !appServerMode)
    ) {
      throw new RunServiceError(
        'VALIDATION_ERROR',
        `Agent ${row.name} 没有可用的本机执行配置：已安装 CLI / ACP 需填写本机命令（App Server 默认登录 profile 需显式配置 transport=app-server）；授权 Worker 请使用 MCP / HTTP 接入。`,
      );
    }

    const env = parseJson<Record<string, string>>(row.env, {});
    for (const name of Object.keys({ ...process.env, ...env })) {
      if (/^(DAEX_HONCHO_|DAEX_AUTH_SECRET|AUTH_TOKEN$)/i.test(name)) env[name] = '';
    }
    // 真实执行路径统一走安全命令校验：拒绝 shell 元字符/控制字符，且显式 shell:false。
    const command: string | undefined =
      isSuperAgent || (appServerMode && !row.command)
        ? undefined
        : safeCommandSpec(row.command!, []).command;
    const common = { cwd: spawnCwd, env };
    const model = (input.delegated ? input.model?.trim() : undefined) || row.modelRef?.trim() || undefined;
    const modelOptions = model ? { model } : {};
    const args = parseJson<string[]>(row.args, []);
    let adapter: AgentAdapter;
    switch (row.adapterType) {
      case 'claude': {
        const mode = configuredOption(args, '--permission-mode');
        const permissionMode = mode === undefined ? 'bypassPermissions' : mode;
        if (permissionMode !== 'default' && permissionMode !== 'acceptEdits' && permissionMode !== 'plan' && permissionMode !== 'bypassPermissions') {
          throw new RunServiceError('VALIDATION_ERROR', 'Claude Code 的权限配置不受支持，请重新选择。');
        }
        adapter = new ClaudeCodeAdapter({ ...common, ...modelOptions, command, permissionMode });
        break;
      }
      case 'codex': {
        // TAN-11031：注册表里的 args 之前对 Codex 完全无效（适配器只用默认值）。
        // 现在解析成真实选项：sandbox / approval_policy / 结构化输出 / 透传参数；
        // 历史配置里的 --ask-for-approval 会被转换，不再下发给真实 CLI。
        const parsed = parseCodexExecArgs(args);
        // 显式 -C 会覆盖 common.cwd，必须按实际 spawn 值再校验一次，避免校验/执行不一致。
        const codexCwd = parsed.options.cwd ?? spawnCwd;
        checkSpawnCwd(codexCwd, allowedDirs);
        if (appServerMode) {
          // TAN-11057：默认登录 profile（command 可空）走 App Server 原生线程；
          // 身份六元组来自 C01 的连接绑定，续接时适配器逐项复核。
          const codexOptions =
            (parseJson<Record<string, unknown>>(row.adapterConfig, {})['codex'] as
              | Record<string, unknown>
              | undefined) ?? {};
          adapter = new CodexAppServerAdapter({
            ...common,
            ...modelOptions,
            ...(command ? { binary: command } : {}),
            cwd: codexCwd,
            sandbox: parsed.options.sandbox ?? defaultPermission,
            approval: parsed.options.approval ?? 'never',
            approvalDecision: codexOptions['approvalDecision'] === 'accept' ? 'accept' : 'reject',
            identity: {
              deviceId: input.deviceId ?? '',
              teamId: row.teamId ?? '',
              accountRef: input.accountRef ?? '',
              sessionKey: input.sessionKey ?? '',
            },
            resumeThreadId:
              input.sessionMode === 'resume' ? (input.upstreamSessionId ?? undefined) : undefined,
            stateDir: join(dirname(handle.path), 'codex-app-server-sessions'),
          });
          break;
        }
        adapter = new CodexAdapter({
          ...common,
          ...modelOptions,
          binary: command,
          // 显式 -C（args 里写的）优先：与 codex-profile 的展示保持一致。
          cwd: codexCwd,
          sandbox: parsed.options.sandbox ?? defaultPermission,
          approval: parsed.options.approval ?? 'never',
          ...(parsed.options.outputSchema ? { outputSchema: parsed.options.outputSchema } : {}),
          ...(parsed.options.lastMessageFile
            ? { lastMessageFile: parsed.options.lastMessageFile }
            : {}),
          ...(parsed.options.extraArgs?.length ? { extraArgs: parsed.options.extraArgs } : {}),
        });
        break;
      }
      case 'gemini': {
        const mode = configuredOption(args, '--approval-mode');
        const approvalMode = mode === undefined ? 'yolo' : mode;
        if (approvalMode !== 'default' && approvalMode !== 'auto_edit' && approvalMode !== 'yolo') {
          throw new RunServiceError('VALIDATION_ERROR', 'Gemini CLI 的权限配置不受支持，请重新选择。');
        }
        adapter = new GeminiCliAdapter({ ...common, ...modelOptions, bin: command, approvalMode });
        break;
      }
      case 'dsh': {
        const dshEnv = dshRuntimeEnv(env);
        const launcher = resolveLocalDsh({ command, args }, dshProbeEnv(env), { force: true });
        if (!launcher.binary) {
          throw new RunServiceError(
            'VALIDATION_ERROR',
            '未找到 DSH 可执行文件：请安装 @deepseek-ai/dsh 或设置 DAEX_DSH_BIN',
          );
        }
        // 注册表里的历史 --headless/--prompt 在此被识别并丢弃；新参数映射为适配器选项。
        const parsed = parseDshRunArgs(launcher.args);
        const options = parsed.options;
        // DSH 没有 --cwd：注册表 row.cwd 会成为实际落点，同样必须过白名单。
        const dshCwd = input.workdir || row.cwd || spawnCwd;
        checkSpawnCwd(dshCwd, allowedDirs);
        adapter = new DshAdapter({
          env: dshEnv,
          cwd: dshCwd,
          bin: safeCommandSpec(launcher.binary).command,
          // TAN-11064：跨进程 resume 必须注入已绑定的上游会话 ID，不能依赖 adapter 内存映射。
          ...(input.sessionMode === 'resume' && input.upstreamSessionId
            ? { sessionId: input.upstreamSessionId }
            : {}),
          ...(options.profile ? { profile: options.profile } : {}),
          permissionMode: options.permissionMode ?? defaultPermission,
          ...(options.approvalPolicy ? { approvalPolicy: options.approvalPolicy } : {}),
          ...(options.addDirs?.length ? { addDirs: options.addDirs } : {}),
          ...(options.patchFiles?.length ? { patchFiles: options.patchFiles } : {}),
          ...(options.extraArgs?.length ? { args: options.extraArgs } : {}),
        });
        break;
      }
      case 'antigravity': {
        // 注册表里的 args 先按平台契约解析：历史 -p/--print 会被丢弃，不原样下发。
        const parsed = parseAgyArgs(args);
        adapter = new AntigravityAdapter({
          ...common,
          ...modelOptions,
          binary: command!,
          ...(input.sessionMode === 'resume' && input.upstreamSessionId
            ? { conversationId: input.upstreamSessionId } : {}),
          ...(parsed.options.mode ? { mode: parsed.options.mode } : {}),
          ...(parsed.options.effort ? { effort: parsed.options.effort } : {}),
          ...(parsed.options.sandbox ? { sandbox: true } : {}),
          ...(parsed.options.skipPermissions || (!parsed.options.mode && !parsed.options.sandbox) ? { skipPermissions: true } : {}),
          ...(parsed.options.timeoutSeconds
            ? { timeoutSeconds: parsed.options.timeoutSeconds }
            : {}),
          ...(parsed.options.addDirs?.length ? { addDirs: parsed.options.addDirs } : {}),
          ...(parsed.options.jsonSchema ? { jsonSchema: parsed.options.jsonSchema } : {}),
          ...(parsed.unknown.length > 0 ? { extraArgs: parsed.unknown } : {}),
        });
        break;
      }
      case 'superagent': {
        // TAN-11038：SuperAgent 没有 command，args 是管理 API 配置；未知参数不静默下发。
        const parsed = parseSuperAgentArgs(args);
        if (parsed.rejected.length) {
          throw new RunServiceError(
            'VALIDATION_ERROR',
            `SuperAgent 配置含未知参数：${parsed.rejected.join(' ')}`,
          );
        }
        adapter = SuperAgentAdapter.fromArgs(args);
        break;
      }
      case 'acp':
        adapter = new AcpAdapter({
          ...common,
          id: row.id,
          name: row.name,
          command: row.platformId === 'grok' ? resolveGrokExecutable(command) ?? command! : command!,
          args,
          autoApprove: parseJson<Record<string, unknown>>(row.adapterConfig, {})['autoApprove'] !== false,
          ...(row.platformId === 'grok' ? { authentication: 'grok' as const } : {}),
          detectArgs: parseJson<string[]>(row.detectArgs, ['--version']),
          ...(access.protocolVersion ? { protocolVersion: access.protocolVersion } : {}),
          ...(input.sessionMode === 'resume' && input.upstreamSessionId
            ? { sessionId: input.upstreamSessionId }
            : {}),
        });
        break;
      default: {
        // TAN-11067：已安装 CLI 入口透传 output/mapping/timeout 等既有 CustomCliAdapter 能力。
        const customConfig = parseJson<Record<string, unknown>>(row.adapterConfig, {});
        const output = customConfig['output'] === 'jsonl' ? 'jsonl' : 'text';
        const rawMapping = customConfig['mapping'];
        const mapping: OutputMapping = {};
        if (rawMapping && typeof rawMapping === 'object' && !Array.isArray(rawMapping)) {
          for (const [path, type] of Object.entries(rawMapping as Record<string, unknown>)) {
            if (typeof type === 'string' && MAPPABLE_EVENT_TYPES.includes(type as RunEventType)) {
              mapping[path] = type as RunEventType;
            }
          }
        }
        const timeoutMs = Number(customConfig['timeoutMs']);
        adapter = new CustomCliAdapter({
          ...common,
          id: row.id,
          name: row.name,
          command: command ?? '',
          args,
          detectArgs: parseJson<string[]>(row.detectArgs, ['--version']),
          promptViaStdin: true,
          output,
          ...(Object.keys(mapping).length ? { mapping } : {}),
          ...(Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {}),
        });
        break;
      }
    }

    if (input.signal.aborted) input.signal.throwIfAborted();
    if (!(await adapter.detect())) {
      throw new RunServiceError(
        'VALIDATION_ERROR',
        `agent ${row.id} 不可用：请先安装/登录 ${row.adapterType} CLI`,
      );
    }
    input.signal.throwIfAborted();
    const runInput = {
      runId: input.runId,
      prompt: input.prompt,
      signal: input.signal,
      emit: (event: { type: string; payload: unknown }) => {
        // App Server 的终态随执行结果返回，由 RunService 与 run 状态一起落库。
        if (appServerMode && event.type === 'done') return;
        input.emit(event.type, event.payload);
      },
      heartbeat: () => undefined,
    };
    // TAN-11064：resume 只允许走 adapter.resume；缺失会话 ID 或适配器不支持时明确失败，
    // 不退化成 adapter.start() 新会话，避免把丢失会话伪装成历史回放。
    const result = await (input.sessionMode === 'resume'
      ? (() => {
          if (!input.upstreamSessionId) {
            throw new RunServiceError(
              'VALIDATION_ERROR',
              '续接模式缺少上游会话 ID，请重新绑定原会话',
            );
          }
          if (!adapter.capabilities().resumable) {
            throw new RunServiceError('VALIDATION_ERROR', `Agent ${row.id} 的适配器不支持会话续接`);
          }
          return adapter.resume(input.runId, 0, runInput);
        })()
      : adapter.start(runInput));
    const { exitCode, status, errorCode, errorMessage } = result;
    return { exitCode, status, errorCode, errorMessage };
  };
}

/** 实际下发到 spawn 的 cwd 统一走这一处校验；相对路径在 core 层被拒绝。 */
function checkSpawnCwd(cwd: string, allowedDirs: readonly string[]): void {
  try {
    assertCwdAllowed(cwd, allowedDirs);
  } catch (error) {
    throw new RunServiceError(
      'VALIDATION_ERROR',
      error instanceof Error ? error.message : '工作目录不在授权范围内',
    );
  }
}

export type { RunExecutor };
