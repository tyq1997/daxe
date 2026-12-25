import { desktopChatProvider } from './desktop-chat-provider.ts';
import { ManualDirectory } from './manual-directory.ts';
/**
 * TAN-11182：通用多适配器本地云桥执行器。
 *
 * 复用 `native-sessions.ts` 的 ChatProvider（DSH / WorkBuddy / Codex /
 * Antigravity / 远程 external），按云端会话绑定的 `adapterType` 分发：
 * - 手机首发：能预建线程的适配器先建空线程并绑定，再执行首条提示；
 * - 不能预建的适配器在原生会话首次出现时延迟绑定，绝不重开线程；
 * - 只把用户可见 prompt/reply/delta 上行，系统提示、环境变量和工具原始输出留在本机；
 * - 取消通过 observe 轮询转成 AbortSignal，单回合失败不影响其它回合接单。
 */
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { assertCwdAllowed, resolveAgentAccess } from '@daex/core';
import type { DbHandle } from '../../db/client.ts';
import { applyInheritedDshEnv } from '../agents/dsh-credential-env.ts';
import { submitAntigravitySteer } from './antigravity-chat.ts';
import { ChatAttachments } from './attachments.ts';
import { findDesktopSteer, startPhoneLiveTurn } from './live-bridge-turns.ts';
import { isCloudBridgeAgentKind, type CloudBridgeAgentKind } from './cloud-agent-kinds.ts';
import {
  CloudChatBridgeClient,
  CloudBridgeRunError,
  runClaimedTurns,
  type CloudBridgeRunner,
} from './cloud-bridge-client.ts';
import { nativeChatProvider, type AgentRecord, type ChatProvider } from './native-sessions.ts';
import { chatBridgeReady } from './remote-chat.ts';

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
const ADAPTER_LABELS: Record<CloudBridgeAgentKind, string> = {
  dsh: 'DSH',
  workbuddy: 'WorkBuddy',
  codex: 'Codex CLI',
  antigravity: 'Antigravity',
  external: '远程 DSH',
};

export interface CloudBridgeConfig {
  baseUrl: string;
  deviceToken: string;
  teamId: string;
  agentId: string;
  cwd: string;
  model?: string;
}

/** 读取并校验云桥环境；未配置 URL 时返回 null（功能保持关闭）。 */
export function readCloudBridgeConfig(env: NodeJS.ProcessEnv): CloudBridgeConfig | null {
  const baseUrl = env['DAEX_CHAT_CLOUD_URL']?.trim();
  if (!baseUrl) return null;
  const deviceToken = env['DAEX_CHAT_DEVICE_TOKEN']?.trim();
  const teamId = env['DAEX_CHAT_TEAM_ID']?.trim();
  const agentId = env['DAEX_CHAT_AGENT_ID']?.trim();
  const cwd = env['DAEX_CHAT_CWD']?.trim();
  if (!deviceToken || !teamId || !agentId || !cwd) {
    throw new Error(
      '云聊桥配置不完整：需要 DAEX_CHAT_DEVICE_TOKEN、DAEX_CHAT_TEAM_ID、DAEX_CHAT_AGENT_ID、DAEX_CHAT_CWD',
    );
  }
  const url = new URL(baseUrl);
  if (
    !isAbsolute(cwd) ||
    url.username ||
    url.password ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && LOOPBACK_HOSTS.includes(url.hostname)))
  ) {
    throw new Error('云聊桥需要本机绝对目录以及 HTTPS 或本地回环地址');
  }
  const model = env['DAEX_CHAT_MODEL']?.trim() || env['DAEX_CHAT_DSH_MODEL']?.trim();
  return {
    baseUrl,
    deviceToken,
    teamId,
    agentId,
    cwd,
    ...(model ? { model } : {}),
  };
}

/** 从运行库读取配对智能体；手机上不能指定二进制、目录或权限。 */
export function loadCloudBridgeAgent(db: DbHandle, agentId: string): AgentRecord {
  const row = db.sqlite
    .prepare(
      `SELECT id, platform_id AS platformId, adapter_type AS adapterType, adapter_config AS adapterConfig, args,
              command, cwd, device_id AS deviceId, scope, health,
              last_heartbeat_at AS lastHeartbeatAt, team_id AS teamId, env, enabled,
              model_ref AS modelRef
         FROM agents WHERE id = ?`,
    )
    .get(agentId) as AgentRecord | undefined;
  if (!row) throw new Error(`云聊桥找不到本机智能体 ${agentId}`);
  return row;
}

export function cloudBridgeAgentKind(agent: AgentRecord): CloudBridgeAgentKind {
  const kind = agent.adapterType.trim().toLowerCase();
  if (kind === 'desktop') {
    throw new Error('desktop 只用于旧客户端兼容，云聊桥不能把 desktop 当作执行器');
  }
  if (!isCloudBridgeAgentKind(kind)) {
    throw new Error(
      `云聊桥暂不支持 ${agent.adapterType} 适配器（支持 dsh、workbuddy、codex、antigravity、external）`,
    );
  }
  return kind;
}

function assertBridgeCwd(agent: AgentRecord, cwd: string): void {
  let allowed: readonly string[] = [];
  try {
    allowed =
      resolveAgentAccess(agent.adapterType, parseJson(agent.adapterConfig))?.allowedDirs ?? [];
  } catch (error) {
    throw new Error(
      `云聊桥智能体接入配置无效：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    if (agent.cwd) assertCwdAllowed(cwd, [resolve(agent.cwd)]);
    assertCwdAllowed(cwd, allowed);
  } catch (error) {
    throw new Error(
      `云聊桥工作目录未授权：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function parseJson(value: string | null | undefined): unknown {
  if (!value?.trim()) return {};
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return {};
  }
}

/** 云桥子进程/适配器环境：删除仅桥进程使用的云端凭据，其他适配器配置保留。 */
export function cloudBridgeChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const child = { ...env };
  for (const key of Object.keys(child)) {
    if (/^DAEX_CHAT_/i.test(key)) delete child[key];
  }
  return child;
}

export type CloudBridgeProviderFactory = (input: {
  db: DbHandle;
  agent: AgentRecord;
  env: NodeJS.ProcessEnv;
}) => ChatProvider | null;

export interface CloudBridgeRunnerOptions {
  db: DbHandle;
  agent: AgentRecord;
  teamId: string;
  env: NodeJS.ProcessEnv;
  provider: ChatProvider | null;
  onPhoneTurn?: (session: string, turn: string, prompt: string) => void;
  /** 可选固定模型（DAEX_CHAT_MODEL / DAEX_CHAT_DSH_MODEL）。 */
  model?: string;
  /** external 队列回执等待上限；超时回传可读错误。 */
  remoteReplyTimeoutMs?: number;
}

function mapAdapterError(kind: CloudBridgeAgentKind, error: unknown): CloudBridgeRunError {
  if (error instanceof CloudBridgeRunError) return error;
  const label = ADAPTER_LABELS[kind];
  const message = (error instanceof Error ? error.message : String(error)).trim();
  if (/Insufficient Balance|ACCOUNT_QUOTA|quota exceeded|额度不足|余额不足/i.test(message)) {
    return new CloudBridgeRunError(
      'AGENT_QUOTA_EXHAUSTED',
      `${label} 当前模型额度不足，请在电脑端切换模型或补充额度`,
    );
  }
  if (
    /not logged in|unauthenticated|unauthorized|login required|未登录|登录已失效|请登录/i.test(
      message,
    )
  ) {
    return new CloudBridgeRunError(
      'AGENT_NOT_LOGGED_IN',
      `${label} 未登录或登录已失效，请在电脑端重新登录后重试`,
    );
  }
  if (/未找到|not found|ENOENT|不可用|未安装/i.test(message)) {
    return new CloudBridgeRunError(
      'AGENT_NOT_READY',
      `${label} 不可用：请检查电脑端的安装、启用状态与工作目录授权`,
    );
  }
  if (/abort|cancel/i.test(message)) {
    return new CloudBridgeRunError('TURN_CANCELLED', '回合已取消');
  }
  return new CloudBridgeRunError(
    'NATIVE_TURN_FAILED',
    `${label} 执行失败：${message.replace(/\s+/g, ' ').slice(0, 300) || '未知错误'}`,
  );
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error('回合已取消'));
    };
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}

async function waitForRemoteReply(
  db: DbHandle,
  agentId: string,
  sessionId: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    const row = db.sqlite
      .prepare(
        `SELECT status, reply, error FROM remote_chat_outbox
          WHERE agent_id = ? AND session_id = ?
          ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(agentId, sessionId) as
      { status: string; reply: string | null; error: string | null } | undefined;
    if (row?.status === 'done') return (row.reply ?? '').trim();
    if (row?.status === 'failed') {
      throw new CloudBridgeRunError(
        'REMOTE_WORKER_FAILED',
        `远程 DSH 执行失败：${(row.error ?? '未返回原因').replace(/\s+/g, ' ').slice(0, 300)}`,
        true,
      );
    }
    await delay(500, signal);
  }
  throw new CloudBridgeRunError(
    'REMOTE_WORKER_TIMEOUT',
    '远程 DSH 已接收消息，但在等待时限内没有返回结果；请稍后在原会话查看或重试',
    true,
  );
}

/**
 * 把 ChatProvider 包装成云端桥执行器。
 * 测试可注入假的 ChatProvider；生产走 nativeChatProvider。
 */
interface LiveSteer {
  teamId: string;
  threadId: string;
  signal: AbortSignal;
  send: (text: string) => Promise<boolean>;
  attempts: Map<string, { text: string; result: Promise<boolean> }>;
}
const liveSteers = new WeakMap<DbHandle, Map<string, LiveSteer>>();

export async function steerCloudTurn(db: DbHandle, teamId: string, request: {
  threadId: string; turnId: string; clientSteerId: string; text: string;
}) {
  if (typeof request.text !== 'string' || !request.text.trim() || request.text.length > 8000 ||
      typeof request.clientSteerId !== 'string' || !request.clientSteerId) return { inserted: false };
  const turn = liveSteers.get(db)?.get(request.turnId);
  if (turn && turn.teamId === teamId && turn.threadId === request.threadId && !turn.signal.aborted) {
    const prior = turn.attempts.get(request.clientSteerId);
    if (prior) return { inserted: prior.text === request.text && await prior.result, duplicate: true };
    if (turn.attempts.size >= 100) return { inserted: false };
    const result = Promise.resolve().then(() => turn.send(request.text));
    turn.attempts.set(request.clientSteerId, { text: request.text, result });
    return { inserted: await result };
  }
  // Fallback: if the active turn was initiated on desktop (native-routes), find its live steer handle.
  try {
    const row = db.sqlite
      .prepare('SELECT session FROM desktop_chat_live WHERE finished = 0 ORDER BY started DESC LIMIT 1')
      .get() as { session?: string } | undefined;
    const desktop = row?.session ? findDesktopSteer(db, row.session) : undefined;
    if (desktop) {
      if (desktop.adapterType === 'antigravity') {
        const outcome = await submitAntigravitySteer(
          written => desktop.steer(request.text, undefined, written),
          () => undefined,
        );
        return { inserted: outcome === 'submitted' || outcome === true };
      }
      return { inserted: await desktop.steer(request.text) };
    }
  } catch { /* ignore fallback errors */ }
  return { inserted: false };
}

export function createCloudBridgeRunner(options: CloudBridgeRunnerOptions): CloudBridgeRunner {
  const { db, agent, teamId, env, provider } = options;
  const kind = cloudBridgeAgentKind(agent);
  const label = ADAPTER_LABELS[kind];

  const ensureAvailable = (): ChatProvider => {
    if (!provider) {
      throw new CloudBridgeRunError(
        'AGENT_NOT_READY',
        `${label} 未连接或不可用，请先在电脑端启用并登录该智能体`,
      );
    }
    if (kind === 'external' && !chatBridgeReady(db, agent.id)) {
      throw new CloudBridgeRunError(
        'REMOTE_WORKER_OFFLINE',
        '远程 DSH 未在线（未检测到桥接轮询）。请启动远端 DSH 并确认桥接授权后重试，排队消息会保留',
        true,
      );
    }
    if ((kind === 'dsh' || kind === 'antigravity') && !provider.canCreate) {
      throw new CloudBridgeRunError(
        'AGENT_NOT_READY',
        `${label} CLI 不可用或未授权，请检查电脑端的安装、登录和工作目录`,
      );
    }
    return provider;
  };

  const runner: CloudBridgeRunner = {
    teamId,
    canStartWithoutThread: Boolean(provider?.canCreate),
    async run(input) {
      const active = ensureAvailable();
      const initialThreadId = input.nativeThreadId.trim();
      if (!initialThreadId && !active.prepareNewSession && !active.canCreate) {
        throw new CloudBridgeRunError(
          'NATIVE_THREAD_NOT_BOUND',
          `${label} 不支持在手机端新建会话，请先在电脑端建立原会话`,
        );
      }
      const fixedModel =
        options.model?.trim() ||
        env['DAEX_CHAT_MODEL']?.trim() ||
        env['DAEX_CHAT_DSH_MODEL']?.trim();
      let model = fixedModel || input.item.model || undefined;
      if (kind === 'antigravity' && model && !/^[a-z\d][a-z\d._:/-]*$/i.test(model))
        model = undefined;

      let sendPrompt = input.item.prompt;
      let preparedImages: import('@daex/adapters').NativeChatImage[] | undefined;
      let preparedImagePaths: string[] | undefined;
      if (input.item.attachments?.length && input.downloadAttachment) {
        const downloads = await Promise.all(
          input.item.attachments.map(async (att) => {
            const downloaded = await input.downloadAttachment!(att.id);
            // Android/WeChat galleries sometimes save PNG/WebP images with a .jpg extension;
            // align the extension to actual magic bytes so ChatAttachments.prepare accepts them.
            const raw = Buffer.from(downloaded.base64, 'base64');
            let actualExt: string | undefined;
            if (raw.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) actualExt = '.png';
            else if (raw.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) actualExt = '.jpg';
            else if (/^GIF8[79]a$/.test(raw.toString('ascii', 0, 6))) actualExt = '.gif';
            else if (raw.toString('ascii', 0, 4) === 'RIFF' && raw.toString('ascii', 8, 12) === 'WEBP') actualExt = '.webp';
            let safeName = downloaded.name;
            if (actualExt && /\.(png|jpe?g|webp|gif)$/i.test(safeName)) {
              safeName = safeName.replace(/\.(png|jpe?g|webp|gif)$/i, actualExt);
            }
            return { name: safeName, base64: downloaded.base64 };
          }),
        );
        const dbPath = (db as { path?: string }).path;
        const storePath =
          dbPath && dbPath !== ':memory:' && !dbPath.startsWith('file:')
            ? dbPath
            : join(tmpdir(), 'daex-cloud-bridge.db');
        const prepared = await new ChatAttachments(storePath, agent.id).prepare(
          input.item.prompt,
          downloads,
          true,
          false,
          false,
        );
        sendPrompt = prepared.text;
        if (prepared.images.length) preparedImages = prepared.images;
        if (prepared.imagePaths.length) preparedImagePaths = prepared.imagePaths;
      }

      if (initialThreadId) options.onPhoneTurn?.(initialThreadId, input.item.turn.id, input.item.prompt);
      const phoneLive = startPhoneLiveTurn(db, {
        agentId: agent.id,
        sessionId: initialThreadId,
        cloudTurnId: input.item.turn.id,
        userText: sendPrompt,
        startedAt: new Date().toISOString(),
      });
      let content = '';
      let finalText = '';
      let sessionId = initialThreadId;
      let pendingDelta = Promise.resolve();
      let pendingBind = Promise.resolve();
      let deltaError: unknown;
      let bindError: unknown;
      let sendError: unknown;
      const live = liveSteers.get(db) ?? new Map<string, LiveSteer>();
      liveSteers.set(db, live);
      let registration: LiveSteer | undefined;
      let finished = false;
      try {
        await active.send({
          ...(initialThreadId ? { sessionId: initialThreadId } : {}),
          prompt: sendPrompt,
          ...(preparedImages ? { images: preparedImages } : {}),
          ...(preparedImagePaths ? { imagePaths: preparedImagePaths } : {}),
          ...(model ? { model } : {}),
          ...(input.item.effort ? { effort: input.item.effort } : {}),
          ...(input.item.permission ? { permission: input.item.permission } : {}),
          signal: input.signal,
          onSteerReady(steerTurnId, steer) {
            if (finished || input.signal.aborted) return;
            phoneLive.setSteer(steerTurnId, steer);
            registration = {
              teamId,
              threadId: input.item.threadId,
              signal: input.signal,
              send: async (text) => {
                if (kind === 'antigravity') {
                  const outcome = await submitAntigravitySteer(
                    written => steer(text, undefined, written),
                    () => undefined,
                  );
                  return outcome === 'submitted' || outcome === true;
                }
                return steer(text);
              },
              attempts: registration?.attempts ?? new Map(),
            };
            live.set(input.item.turn.id, registration);
          },
          onSession(session) {
            if (initialThreadId && session.id !== initialThreadId) {
              bindError ??= new CloudBridgeRunError(
                'NATIVE_THREAD_MISMATCH',
                '原生会话与云端绑定不一致，拒绝重开线程',
              );
              return;
            }
            sessionId = session.id;
            phoneLive.setSession(session.id);
            if (!initialThreadId) options.onPhoneTurn?.(sessionId, input.item.turn.id, input.item.prompt);
            if (!initialThreadId && input.onNativeThread) {
              pendingBind = pendingBind
                .then(() => input.onNativeThread!(session.id))
                .catch((error: unknown) => {
                  bindError ??= error;
                });
            }
          },
          onDelta(text) {
            content += text;
            phoneLive.appendDelta(text);
            pendingDelta = pendingDelta
              .then(() => input.onDelta(text))
              .catch((error: unknown) => {
                deltaError ??= error;
              });
          },
          onFinalText(text) {
            finalText = text;
          },
          onAccepted() {},
          onQueued() {},
        });
      } catch (error) {
        sendError = error;
      } finally {
        finished = true;
        phoneLive.finish();
        if (registration && live.get(input.item.turn.id) === registration) live.delete(input.item.turn.id);
      }
      await pendingDelta;
      await pendingBind;
      if (sendError) throw mapAdapterError(kind, sendError);
      if (deltaError) throw mapAdapterError(kind, deltaError);
      if (bindError) throw mapAdapterError(kind, bindError);
      if (kind === 'external' && !content.trim() && sessionId) {
        const reply = await waitForRemoteReply(
          db,
          agent.id,
          sessionId,
          input.signal,
          options.remoteReplyTimeoutMs ?? 120_000,
        );
        content = reply;
        if (reply) await input.onDelta(reply);
      }
      const answer = finalText.length > content.length ? finalText : content;
      if (!answer.trim()) {
        throw new CloudBridgeRunError('EMPTY_REPLY', `${label} 没有返回可见内容`);
      }
      return {
        content: answer,
        ...(sessionId && sessionId !== initialThreadId ? { nativeThreadId: sessionId } : {}),
      };
    },
  };

  // Codex creates a durable rollout only after turn/start. A separate empty
  // thread/start followed by teardown cannot reliably be resumed on first send.
  if (provider?.prepareNewSession && !(kind === 'codex' && provider.canCreate)) {
    runner.createThread = async () => {
      const active = ensureAvailable();
      const prepare = active.prepareNewSession;
      if (!prepare) {
        throw new CloudBridgeRunError(
          'NATIVE_THREAD_NOT_BOUND',
          `${label} 当前不能预建会话，请先在电脑端建立原会话`,
        );
      }
      try {
        const { session } = await prepare.call(active);
        if (!session.id) throw new Error('原生适配器没有返回会话 ID');
        return { teamId, nativeThreadId: session.id };
      } catch (error) {
        throw mapAdapterError(kind, error);
      }
    };
  }
  return runner;
}

export interface StartCloudBridgeOptions {
  db: DbHandle;
  env: NodeJS.ProcessEnv;
  warn: (reason: string) => void;
  /**
   * TAN-11183：云端设备智能体 ID。桌面本地库的 agent id 与云端 upsert 后的 ID 不同，
   * 本机执行仍按 env 的 DAEX_CHAT_AGENT_ID 读取，领取/回传必须用云端 ID。
   */
  agentId?: string;
  syncManual?: boolean;
  desktopAccounts?: import('./desktop-chat-provider.ts').DesktopAccountContext;
  onCatalog?: (settings: import('@daex/adapters').NativeChatSettings) => void;
  /** TAN-11183：把 HTTP 错误交给上层判断设备是否已被吊销（不在这里打印 token）。 */
  onError?: (error: unknown) => void;
  providerFactory?: CloudBridgeProviderFactory;
  claimId?: string;
  /** 测试可缩短轮询；生产默认 3 秒。 */
  pollIntervalMs?: number;
  cancelPollMs?: number;
}

/** 启动通用云桥；未配置 DAEX_CHAT_CLOUD_URL 时返回空停止函数。 */
export function startCloudBridge(options: StartCloudBridgeOptions): () => void {
  const config = readCloudBridgeConfig(options.env);
  if (!config) return () => undefined;
  const cloud = config;
  const cloudAgentId = options.agentId?.trim() || config.agentId;
  const agent = loadCloudBridgeAgent(options.db, config.agentId);
  const kind = cloudBridgeAgentKind(agent);
  assertBridgeCwd(agent, config.cwd);

  const childEnv = cloudBridgeChildEnv(options.env);
  if (kind === 'dsh') applyInheritedDshEnv(childEnv);
  const providerFactory: CloudBridgeProviderFactory =
    options.providerFactory ??
    (({ db, agent: record, env }) =>
      nativeChatProvider(db, record, env, { forceDshProbe: true, cwd: config.cwd }));
  const primary = providerFactory({ db: options.db, agent, env: childEnv });
  const provider = primary && options.syncManual && !options.providerFactory
    ? desktopChatProvider(options.db, agent, childEnv, cloud.cwd, primary, options.desktopAccounts) : primary;
  let directory: ManualDirectory | undefined;
  const runner = createCloudBridgeRunner({
    onPhoneTurn: (id, turn, prompt) => directory?.rememberPhone(id, turn, prompt),
    db: options.db,
    agent,
    teamId: config.teamId,
    env: childEnv,
    ...(config.model ? { model: config.model } : {}),
    provider,
    remoteReplyTimeoutMs:
      Number(options.env['DAEX_CHAT_REMOTE_TIMEOUT_MS']?.trim() || '') || undefined,
  });
  const client = new CloudChatBridgeClient({
    baseUrl: config.baseUrl,
    deviceToken: config.deviceToken,
    agentId: cloudAgentId,
    agentKind: kind,
    claimId: options.claimId ?? randomUUID(),
  });
  const controller = new AbortController();
  const { signal } = controller;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const defaultPollMs = options.pollIntervalMs ?? 3_000;
  if (provider && options.syncManual) {
    directory = new ManualDirectory(options.db, agent.id, cloud.teamId, provider, client, signal);
  }

  async function poll(): Promise<void> {
    let next = defaultPollMs;
    try {
      const claimed = await client.claim(10, cloud.teamId);
      if (signal.aborted) return;
      next = Math.max(500, claimed.nextPollMs || defaultPollMs);
      const item = claimed.items.find(
        (row) => !row.resume && row.agentId === cloudAgentId && row.agentKind === kind,
      );
      if (!item) return;
      const keepAlive = setInterval(() => {
        void client.heartbeat().catch(() => options.warn('云桥租约续期失败'));
      }, 15_000);
      try {
        const summary = await runClaimedTurns(client, { ...claimed, items: [item] }, runner, {
          signal,
          ...(options.cancelPollMs !== undefined ? { cancelPollMs: options.cancelPollMs } : {}),
        });
        if (summary.failed) options.warn('云桥回合执行失败，已回传可读错误');
      } finally {
        clearInterval(keepAlive);
      }
    } catch (error) {
      options.onError?.(error);
      if (!signal.aborted) options.warn(error instanceof Error ? error.name : 'CLOUD_BRIDGE_ERROR');
      next = 10_000;
    } finally {
      if (!signal.aborted) timer = setTimeout(() => void poll(), next);
    }
  }

  // Use the same provider and account profile as desktop chat settings. Never start a
  // throwaway conversation to discover models. Refresh independently of long-running turns.
  let catalogTimer: ReturnType<typeof setTimeout> | undefined;
  const refreshCatalog = async () => {
    if (!options.onCatalog || !provider || signal.aborted) return;
    try {
      const settings = provider.modelCatalog ? await provider.modelCatalog() : await provider.settings?.();
      if (settings && !signal.aborted) options.onCatalog(settings);
    } catch { /* a busy native adapter keeps its last verified menu */ }
    if (!signal.aborted) catalogTimer = setTimeout(() => void refreshCatalog(), 60_000);
  };
  const syncDirectory = () => {
    void directory?.tick().catch(() => { if (!signal.aborted) options.warn('人工会话目录同步失败，将重试'); });
  };
  // Directory backfill is independent of claim traffic. A long-running mobile turn on
  // one thread must not starve updates for every other conversation on this agent.
  // Independent of the potentially long daily history import.
  const streamTimer = directory ? setInterval(() => {
    void directory?.flushLive().catch(() => { if (!signal.aborted) options.warn('桌面会话增量同步失败，将重试'); });
  }, 600) : undefined;
  const directoryTimer = directory ? setInterval(syncDirectory, 5_000) : undefined;
  syncDirectory();
  void refreshCatalog();
  void poll();
  return () => {
    clearInterval(directoryTimer);
    clearInterval(streamTimer);
    clearTimeout(catalogTimer);
    clearTimeout(timer);
    controller.abort();
  };
}
