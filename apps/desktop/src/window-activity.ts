/**
 * 主窗口前后台切换 → 渲染进程通知（TAN-11230）。
 *
 * `backgroundThrottling: true` 让 Chromium 在窗口 hide/minimize 时自动降低定时器、
 * requestAnimationFrame 与动画的调度频率；这里再把 hide/minimize 与 show/restore
 * 映射成稳定的 IPC 状态，供 preload 暴露给页面，在想立即恢复时不用等下一次轮询。
 * 内置 server 与轮巡在独立子进程运行，不随渲染进程节流。
 */

export const WINDOW_ACTIVITY_CHANNEL = 'daex:window-activity';

export type WindowActivityState = 'active' | 'background';

export interface WindowActivityPayload {
  state: WindowActivityState;
}

export interface WindowActivityHandlers {
  onHide(): void;
  onShow(): void;
}

/**
 * 窗口 API 的最小适配层，便于主进程接 Electron 事件并在单测里用假实现。
 * bind 负责把 hide/minimize 接到 onHide、show/restore 接到 onShow，并返回解绑函数。
 */
export interface WindowActivityHost {
  bind(handlers: WindowActivityHandlers): () => void;
  isAlive(): boolean;
  send(payload: WindowActivityPayload): void;
}

/**
 * 绑定窗口生命周期事件，返回解绑函数。
 * hide 与 minimize 都进入 background，show 与 restore 都回到 active；状态不变不重复发送。
 * 窗口已销毁时只更新状态，不再向 webContents 发送消息。
 */
export function attachWindowActivity(host: WindowActivityHost): () => void {
  let state: WindowActivityState = 'active';
  const publish = (next: WindowActivityState): void => {
    if (next === state) return;
    state = next;
    if (!host.isAlive()) return;
    host.send({ state: next });
  };
  return host.bind({
    onHide: () => publish('background'),
    onShow: () => publish('active'),
  });
}
