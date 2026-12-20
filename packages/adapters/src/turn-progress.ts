/** A turn may run for any duration while it produces real, non-duplicate progress. */
export const TURN_IDLE_MS = 90 * 60_000;

/**
 * TAN-11193：ACP 会话统一的有效进展探针。
 *
 * DSH、WorkBuddy、AntiGravity 都通过 ACP `session/update` 汇报正文与工具调用；
 * 这里只把“新的正文块”和“新的工具调用/状态”算进展，重复回执与心跳不算。
 * 返回本次更新属于哪类进展，供适配器转发 onProgress；轮巡层再决定等待还是回收。
 */
export type AcpProgressKind = 'text' | 'tool';

export function acpProgressKind(value: unknown): AcpProgressKind | undefined {
  const key = acpProgressKey(value);
  if (!key) return undefined;
  return key.startsWith('tool:') ? 'tool' : 'text';
}

export function acpActivity(idleMs?: number, now: () => number = Date.now) {
  const seen = new Set<string>();
  let last = now();
  const bounded = typeof idleMs === 'number' && Number.isFinite(idleMs) && idleMs > 0;
  return {
    observe(value: unknown): AcpProgressKind | undefined {
      const key = acpProgressKey(value);
      if (!key || seen.has(key)) return undefined;
      seen.add(key);
      if (seen.size > 256) seen.delete(seen.values().next().value!);
      last = now();
      return key.startsWith('tool:') ? 'tool' : 'text';
    },
    stale: () => (bounded ? now() - last >= idleMs : false),
    lastAt: () => last,
  };
}

export function turnProgress() {
  const seen = new Set<string>();
  return (key: string) => {
    if (!key || seen.has(key)) return false;
    seen.add(key);
    if (seen.size > 256) seen.delete(seen.values().next().value!);
    return true;
  };
}

export function acpProgressKey(value: unknown) {
  const update = value as { sessionUpdate?: string; toolCallId?: string; status?: string;
    content?: { text?: string } } | undefined;
  const kind = update?.sessionUpdate;
  const valueText = update?.content?.text;
  const text = typeof valueText === 'string' ? valueText.trim().slice(-200) : '';
  if ((kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') && text) return 'text:' + text;
  if ((kind === 'tool_call' || kind === 'tool_call_update') && update?.toolCallId) {
    return ['tool', update.toolCallId, update.status ?? kind, text].join(':');
  }
  return '';
}
