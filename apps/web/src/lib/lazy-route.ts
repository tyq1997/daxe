/**
 * 路由级按需加载守卫（TAN-11218）。
 *
 * 路由切换会开启新的 attempt；旧 chunk 的 import() 即使更晚返回，也不能再写入
 * 新路由的容器。DOM 渲染放在这里，方便用 jsdom 做快速切换回归测试。
 */

export interface RouteAttempt {
  readonly token: number;
  isCurrent(): boolean;
}

export interface RouteAttemptController {
  begin(): RouteAttempt;
  invalidate(): void;
}

export function createRouteAttemptController(): RouteAttemptController {
  let latest = 0;
  return {
    begin(): RouteAttempt {
      const token = ++latest;
      return { token, isCurrent: () => token === latest };
    },
    invalidate(): void {
      latest += 1;
    },
  };
}

const STATE_STYLE =
  'display:flex;flex:1;flex-direction:column;align-items:center;justify-content:center;' +
  'gap:8px;padding:32px;min-height:180px;text-align:center;' +
  'color:var(--muted,#667085);font:14px system-ui,sans-serif';

export function renderLazyLoading(host: HTMLElement, label: string): void {
  const doc = host.ownerDocument;
  const status = doc.createElement('div');
  status.className = 'route-lazy-state';
  status.dataset.routeLazyState = 'loading';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  status.style.cssText = STATE_STYLE;
  const title = doc.createElement('strong');
  title.textContent = `正在加载${label}…`;
  status.append(title);
  host.setAttribute('aria-busy', 'true');
  host.replaceChildren(status);
}

export function renderLazyLoadError(
  host: HTMLElement,
  label: string,
  onRetry: () => void,
): void {
  const doc = host.ownerDocument;
  const box = doc.createElement('div');
  box.className = 'route-lazy-state route-lazy-state--error';
  box.dataset.routeLazyState = 'error';
  box.setAttribute('role', 'alert');
  box.style.cssText = STATE_STYLE;
  const title = doc.createElement('strong');
  title.textContent = `${label}加载失败`;
  const hint = doc.createElement('p');
  hint.textContent = '请检查网络连接或应用更新后重试。';
  const retry = doc.createElement('button');
  retry.type = 'button';
  retry.className = 'btn';
  retry.dataset.routeRetry = '1';
  retry.textContent = '重试';
  retry.addEventListener('click', onRetry);
  box.append(title, hint, retry);
  host.removeAttribute('aria-busy');
  host.replaceChildren(box);
}

export interface LazyRouteLoadOptions<T> {
  attempt: RouteAttempt;
  host: HTMLElement;
  label: string;
  load: () => Promise<T>;
  mount: (loaded: T, host: HTMLElement) => void;
  onRetry: () => void;
  onError?: (error: unknown, label: string) => void;
}

/**
 * 渲染 loading 占位 → await import() → 仅当 attempt 仍是最新且容器仍在文档中时挂载。
 * 当前路由加载/挂载失败显示重试提示；过期路由的失败会被静默丢弃。
 */
export async function loadLazyRoute<T>(options: LazyRouteLoadOptions<T>): Promise<boolean> {
  const { attempt, host, label, load, mount, onRetry, onError } = options;
  if (!attempt.isCurrent()) return false;
  renderLazyLoading(host, label);
  let loaded: T;
  try {
    loaded = await load();
  } catch (error) {
    if (!attempt.isCurrent() || !host.isConnected) return false;
    onError?.(error, label);
    renderLazyLoadError(host, label, onRetry);
    return false;
  }
  if (!attempt.isCurrent() || !host.isConnected) return false;
  try {
    host.removeAttribute('aria-busy');
    host.replaceChildren();
    mount(loaded, host);
    return true;
  } catch (error) {
    if (!attempt.isCurrent() || !host.isConnected) return false;
    onError?.(error, label);
    renderLazyLoadError(host, label, onRetry);
    return false;
  }
}
