import { availableParallelism, freemem } from 'node:os';

// A cold ACP process loads the profile, model catalog and MCP plugins before responding.
let lastHandshakeMs = 0;
export function dshHandshakeMs(sample = lastHandshakeMs,
  constrained = availableParallelism() <= 4 || freemem() < 4 * 1024 ** 3) {
  return Math.min(90_000, Math.max(constrained ? 60_000 : 30_000, Math.ceil(sample * 2)));
}
export function recordHandshake(ms: number) {
  lastHandshakeMs = Math.max(ms, lastHandshakeMs * 0.8);
}

// Only meaningful ACP updates extend the idle deadline. The parent still owns the absolute limit.
// 轮巡单轮默认 90 分钟、到点仍有进展就续期；空闲窗口必须与之对齐，否则 90 分钟会被固定 30 分钟提前掐断。
export const DSH_IDLE_MINUTES = Number(process.env['DAXE_PATROL_KEEP_GOING_MINUTES']) > 0
  ? Number(process.env['DAXE_PATROL_KEEP_GOING_MINUTES'])
  : 90;
export function dshActivity(now = Date.now, idleMs = DSH_IDLE_MINUTES * 60_000,
  textBudgetMs = idleMs) {
  const startedAt = now();
  let last = startedAt;
  const seen = new Set<string>();
  // 正文续期只在轮次前一个窗口内有效：模型一直吐字不能把这轮无限续命。
  // 工具调用不受限，因为那才是真正的干活证据。
  const textUntil = startedAt + textBudgetMs;
  return {
    observe(kind?: string, id?: string, status?: string, text?: string) {
      const chunk = text?.trim();
      // 只有正文与“新的工具调用”算证据：心跳/状态不续期；
      // 同一 toolCallId 的 update 是重复回执，只有在该 id 从未出现时才当作首次证据。
      let evidence = '';
      if (kind === 'agent_message_chunk' && chunk) evidence = 'text:' + chunk.slice(-160);
      else if ((kind === 'tool_call' || kind === 'tool_call_update') && id) {
        if (seen.has('tool:' + id)) return;
        evidence = 'tool:' + id;
      }
      if (!evidence || seen.has(evidence)) return;
      seen.add(evidence);
      if (seen.size > 256) seen.delete(seen.values().next().value!);
      const at = now();
      if (kind === 'agent_message_chunk' && at > textUntil) return;
      last = at;
    },
    stale: () => now() - last >= idleMs,
  };
}
