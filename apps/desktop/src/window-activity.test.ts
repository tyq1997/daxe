import assert from 'node:assert/strict';
import test from 'node:test';
import {
  attachWindowActivity,
  type WindowActivityPayload,
  type WindowActivityState,
} from './window-activity.ts';

/** 模拟 BrowserWindow：hide/minimize → onHide，show/restore → onShow。 */
class FakeHost {
  readonly listeners = new Map<string, Set<() => void>>();
  readonly sent: WindowActivityPayload[] = [];
  alive = true;
  unbound = false;

  bind(handlers: { onHide(): void; onShow(): void }): () => void {
    this.listeners.set('hide', new Set([handlers.onHide]));
    this.listeners.set('minimize', new Set([handlers.onHide]));
    this.listeners.set('show', new Set([handlers.onShow]));
    this.listeners.set('restore', new Set([handlers.onShow]));
    return () => {
      this.unbound = true;
      for (const set of this.listeners.values()) set.clear();
    };
  }

  isAlive(): boolean {
    return this.alive;
  }

  send(payload: WindowActivityPayload): void {
    this.sent.push(payload);
  }

  emit(event: 'hide' | 'minimize' | 'show' | 'restore'): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener();
  }

  states(): WindowActivityState[] {
    return this.sent.map((payload) => payload.state);
  }
}

test('窗口隐藏/最小化发送 background，重复事件不重复通知', () => {
  const host = new FakeHost();
  attachWindowActivity(host);

  host.emit('hide');
  host.emit('minimize');
  assert.deepEqual(host.states(), ['background']);
  assert.deepEqual(host.sent[0], { state: 'background' });
});

test('窗口 show/restore 立即回到 active，且与后台状态互斥', () => {
  const host = new FakeHost();
  attachWindowActivity(host);

  host.emit('minimize');
  host.emit('restore');
  host.emit('show');
  assert.deepEqual(host.states(), ['background', 'active']);

  host.emit('hide');
  host.emit('show');
  assert.deepEqual(host.states(), ['background', 'active', 'background', 'active']);
});

test('窗口销毁后不再发送通知，解绑后不再监听事件', () => {
  const host = new FakeHost();
  const detach = attachWindowActivity(host);

  host.emit('minimize');
  assert.deepEqual(host.states(), ['background']);

  host.alive = false;
  host.emit('restore');
  assert.equal(host.sent.length, 1, 'webContents 已销毁时不发送恢复通知');

  host.alive = true;
  host.emit('show');
  assert.equal(host.sent.length, 1, '状态已是 active 时不重复补发');
  host.emit('minimize');
  assert.deepEqual(host.states(), ['background', 'background']);

  detach();
  assert.equal(host.unbound, true);
  host.emit('show');
  assert.deepEqual(host.states(), ['background', 'background'], '解绑后 show 不再触发通知');
  for (const listeners of host.listeners.values()) {
    assert.equal(listeners.size, 0, '所有窗口事件监听器都已移除');
  }
});
