/**
 * TAN-11033：扣子平台真实验证（供 POST /api/agents/:id/coze-verify）。
 *
 * 两步，都可单独使用：
 * 1. `probe`：GET /v1/bot/get_online_info，读 Bot 版本 / 插件工具 / 工作流 —— 不消耗对话额度；
 * 2. `smoke`：可选，发一条真实对话并按配置的 stream/async 方式取回结果 —— 会计入扣子用量。
 *
 * 没有令牌时不发请求，直接返回 unauthenticated，方便把「阻塞」原样贴到工单。
 */
import { createCozeAdapter, type CozeVerifyResult } from '@daex/adapters';
import type { CozeAdapterConfig } from '@daex/core';

export interface CozeSmokeEvent {
  type: string;
  payload: unknown;
}

export interface CozeSmokeResult {
  requested: true;
  /** 终态：succeeded / failed / canceled / timeout / requires_action。 */
  status: string;
  exitCode: number | null;
  elapsedMs: number;
  chatId: string | null;
  conversationId: string | null;
  text: string;
  toolCalls: string[];
  eventTypes: string[];
  error: string | null;
}

export interface CozeVerifyView {
  agentId: string;
  platformId: string | null;
  config: CozeAdapterConfig;
  credentials: { provider: 'coze'; configured: boolean; labels: string[] };
  probe: CozeVerifyResult;
  smoke: CozeSmokeResult | null;
  /** 可直接贴进工单的结论行。 */
  evidence: string[];
}

export interface RunCozeVerifyInput {
  agentId: string;
  platformId: string | null;
  config: CozeAdapterConfig;
  token: string | null;
  cozeTokenLabels: string[];
  smoke?: boolean;
  prompt?: string;
  timeoutMs?: number;
  /** 测试注入；缺省用 globalThis.fetch。 */
  fetchImpl?: typeof fetch;
}

function textOf(events: CozeSmokeEvent[]): string {
  return events
    .filter((event) => event.type === 'text')
    .map((event) => String((event.payload as { text?: string } | undefined)?.text ?? ''))
    .join('');
}

export async function runCozeVerify(input: RunCozeVerifyInput): Promise<CozeVerifyView> {
  const adapter = createCozeAdapter({
    botId: input.config.botId,
    userId: input.config.userId,
    apiBase: input.config.apiBase,
    mode: input.config.mode,
    pollIntervalMs: input.config.pollIntervalMs,
    ...(input.token ? { token: input.token } : {}),
    ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  });

  const probe = await adapter.verify();
  const evidence: string[] = [
    `probe: ${probe.status} · HTTP ${probe.httpStatus ?? '-'} · ${probe.latencyMs}ms · ${probe.detail}`,
  ];
  if (probe.logId) evidence.push(`coze logid: ${probe.logId}`);
  if (probe.bot) {
    evidence.push(
      `bot: ${probe.bot.name ?? probe.bot.botId} · version ${probe.bot.version ?? '未知'} · 插件 ${probe.bot.plugins.length} · 工具 ${probe.toolCount} · 工作流 ${probe.bot.workflows.length}`,
    );
    if (probe.bot.plugins.length > 0) {
      evidence.push(
        `plugins: ${probe.bot.plugins.map((plugin) => `${plugin.name}[${plugin.tools.join('|')}]`).join(', ')}`,
      );
    }
  }

  let smoke: CozeSmokeResult | null = null;
  if (input.smoke) {
    const startedAt = Date.now();
    const events: CozeSmokeEvent[] = [];
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error('smoke timeout')),
      input.timeoutMs ?? 120_000,
    );
    try {
      const result = await adapter.start({
        runId: `coze-smoke-${startedAt}`,
        prompt: input.prompt?.trim() || '这是一次连通性测试，请只回复：ok',
        signal: controller.signal,
        emit: (event) => events.push({ type: event.type, payload: event.payload }),
        heartbeat: () => undefined,
      });
      const errorEvent = events.find((event) => event.type === 'error');
      smoke = {
        requested: true,
        status:
          result.signal === 'requires_action'
            ? 'requires_action'
            : result.exitCode === 0
              ? 'succeeded'
              : 'failed',
        exitCode: result.exitCode,
        elapsedMs: Date.now() - startedAt,
        chatId: adapter.chatId() ?? null,
        conversationId: adapter.conversationId() ?? null,
        text: textOf(events),
        toolCalls: events
          .filter((event) => event.type === 'tool_call')
          .map((event) => String((event.payload as { name?: string } | undefined)?.name ?? '')),
        eventTypes: events.map((event) => event.type),
        error: errorEvent
          ? String((errorEvent.payload as { message?: string }).message ?? '')
          : null,
      };
    } finally {
      clearTimeout(timer);
    }
    evidence.push(
      `smoke(${input.config.mode}): ${smoke.status} · exit ${String(smoke.exitCode)} · ${smoke.elapsedMs}ms · chat ${smoke.chatId ?? '-'} · 事件 ${smoke.eventTypes.join('>')}`,
    );
    if (smoke.error) evidence.push(`smoke error: ${smoke.error}`);
  }

  return {
    agentId: input.agentId,
    platformId: input.platformId,
    config: input.config,
    credentials: {
      provider: 'coze',
      configured: Boolean(input.token),
      labels: input.cozeTokenLabels,
    },
    probe,
    smoke,
    evidence,
  };
}
