import assert from 'node:assert/strict';
import type { RunEventInput, RunEventPayloads } from '@daex/protocol';

/**
 * 取指定类型事件的 payload（带断言收窄）。
 *
 * 测试里直接 `event.payload.text` 会命中联合类型（status/text/tool_call…）而报错；
 * 用这个 helper 把「类型断言」集中一处，避免每个用例写 as。
 */
export function payloadOf<T extends RunEventInput['type']>(
  event: RunEventInput | undefined,
  type: T,
): RunEventPayloads[T] {
  assert.ok(event, `期望 ${type} 事件，实际没有事件`);
  assert.equal(event.type, type, `期望 ${type} 事件，实际 ${event.type}`);
  const narrowed = event as Extract<RunEventInput, { type: T }>;
  return narrowed.payload as RunEventPayloads[T];
}

/** 断言事件序列的类型顺序（契约断言用）。 */
export function typesOf(events: RunEventInput[]): string[] {
  return events.map((event) => event.type);
}
