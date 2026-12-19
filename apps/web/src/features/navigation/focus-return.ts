/**
 * 抽屉/弹层的焦点返回（TAN-11007 验收条件：抽屉关闭后焦点回到原位置）。
 *
 * 只做两件事：记住打开前的焦点元素；关闭时把焦点放回去。
 * 目标元素已从 DOM 移除（例如列表重排）时退回列表首行或页面标题，
 * 保证键盘用户不会掉到 body 上丢失焦点位置。
 */

export interface FocusMemory {
  /** 记录触发元素；传 null 表示记下当前 document.activeElement。 */
  remember(target?: Element | null): void;
  /** 归还焦点；返回是否找到了可聚焦目标。 */
  restore(): boolean;
  /** 当前记录的目标（测试与调试用）。 */
  target(): Element | null;
}

function isFocusable(element: Element | null): element is HTMLElement {
  if (!element || !(element as HTMLElement).focus) return false;
  const doc = element.ownerDocument;
  if (!doc || !doc.contains(element)) return false;
  return true;
}

export function createFocusMemory(doc: Document, fallbackSelector = '[data-focus-fallback]'): FocusMemory {
  let remembered: Element | null = null;
  return {
    remember(target?: Element | null) {
      const candidate = target ?? doc.activeElement;
      remembered = candidate && candidate !== doc.body ? candidate : null;
    },
    restore() {
      const first = remembered;
      if (isFocusable(first)) {
        first.focus({ preventScroll: true });
        remembered = null;
        return true;
      }
      const fallback = doc.querySelector<HTMLElement>(fallbackSelector);
      if (isFocusable(fallback)) {
        fallback.focus({ preventScroll: true });
        remembered = null;
        return true;
      }
      remembered = null;
      return false;
    },
    target() {
      return remembered;
    },
  };
}

/** 找到触发某条事项的元素，用于列表重排后仍然把焦点放回同一行。 */
export function focusIssueRow(doc: Document, issueId: string): boolean {
  const escaped = issueId.replace(/["\\]/g, '\\$&');
  // 列表行同时带内部 id 与对外编号；看板卡片只有内部 id。
  const row = doc.querySelector<HTMLElement>(
    `[data-issue-id="${escaped}"], [data-issue-identifier="${escaped}"]`,
  );
  if (!isFocusable(row)) return false;
  row.focus({ preventScroll: true });
  return true;
}

/**
 * 跨路由的焦点意图（TAN-11087 返修）：
 * 项目卡片 → `#/issues?issue=…` 会卸载项目视图，关闭时再重新挂载。
 * 只在 close 的同步时刻聚焦必然落到 BODY，因此把「原卡片/行 + 滚动位置」
 * 留在模块内，等项目视图真正渲染出目标后再恢复。
 */
export interface ScrollSnapshot {
  x: number;
  y: number;
  hosts: Array<{ selector: string; top: number; left: number }>;
}

export interface IssueFocusIntent {
  id: string;
  identifier: string;
  sourceHash: string;
  teamId?: string | null;
  /** 触发元素的 data-testid，便于验收脚本从活跃 DOM 核对。 */
  triggerTestId?: string;
  scroll: ScrollSnapshot;
  token: number;
}

const SCROLL_HOST_SELECTORS = [
  '[data-testid="issue-scroll"]',
  '[data-project-issue-list]',
  '.lw-page--issue-workspace .lw-list',
  '.issue-board__columns',
  '#content',
  '.project-detail',
  'main',
] as const;

let pendingFocus: IssueFocusIntent | null = null;
let focusToken = 0;
let restoreTimer: ReturnType<typeof setInterval> | null = null;
let restoreObserver: MutationObserver | null = null;

function captureScroll(doc: Document, trigger: Element | null): ScrollSnapshot {
  const view = doc.defaultView;
  const snapshot: ScrollSnapshot = {
    x: view?.scrollX ?? 0,
    y: view?.scrollY ?? 0,
    hosts: [],
  };
  const column = trigger?.closest('[data-testid^="board-column-"]')?.getAttribute('data-testid');
  const selectors = column ? [...SCROLL_HOST_SELECTORS, `[data-testid="${escapeAttribute(column)}"]`] : SCROLL_HOST_SELECTORS;
  for (const selector of selectors) {
    const host = doc.querySelector<HTMLElement>(selector);
    if (host && (host.scrollTop || host.scrollLeft)) {
      snapshot.hosts.push({ selector, top: host.scrollTop, left: host.scrollLeft });
    }
  }
  return snapshot;
}

function applyScroll(doc: Document, snapshot: ScrollSnapshot): void {
  if (snapshot.x || snapshot.y) {
    const view = doc.defaultView;
    try {
      view?.scrollTo?.({ left: snapshot.x, top: snapshot.y, behavior: 'instant' });
    } catch {
      // jsdom / 老 WebView 不支持平滑参数时退回数字参数。
      try {
        view?.scrollTo?.(snapshot.x, snapshot.y);
      } catch {
        // 滚动不是焦点恢复的必要条件。
      }
    }
  }
  for (const host of snapshot.hosts) {
    const element = doc.querySelector<HTMLElement>(host.selector);
    if (element) {
      element.scrollTop = host.top;
      element.scrollLeft = host.left;
    }
  }
}

function escapeAttribute(value: string): string {
  return value.replace(/["\\]/g, '\\$&');
}

const ISSUE_FOCUS_TARGET = '[data-issue-focus-target]';

function focusAvailable(element: HTMLElement): boolean {
  if (!isFocusable(element) || element.closest('[hidden], [inert]')) return false;
  const doc = element.ownerDocument;
  if (doc.activeElement !== element) element.focus({ preventScroll: true });
  return doc.activeElement === element;
}

function restoreIssueElement(doc: Document, intent: IssueFocusIntent): boolean {
  const escapedId = escapeAttribute(intent.id);
  const escapedIdentifier = escapeAttribute(intent.identifier);
  const candidates = [
    `[data-issue-id="${escapedId}"]`,
    `[data-issue-identifier="${escapedIdentifier}"]`,
    `[data-issue-id="${escapedIdentifier}"]`,
  ];
  for (const selector of candidates) {
    for (const row of doc.querySelectorAll<HTMLElement>(selector)) {
      const target = row.querySelector<HTMLElement>(ISSUE_FOCUS_TARGET) ?? row;
      if (focusAvailable(target)) return true;
    }
  }
  return false;
}

function clearRestore(): void {
  if (restoreTimer !== null) {
    clearInterval(restoreTimer);
    restoreTimer = null;
  }
  restoreObserver?.disconnect();
  restoreObserver = null;
}

/** 打开事项前记下原卡片/行与滚动位置；只有项目入口需要跨重挂载恢复。 */
export function rememberIssueFocus(
  doc: Document,
  issue: { id: string; identifier: string },
  trigger: Element | null,
  sourceHash: string,
  teamId?: string | null,
): void {
  focusToken += 1;
  pendingFocus = {
    id: trigger?.getAttribute('data-issue-id') || issue.id,
    identifier: trigger?.getAttribute('data-issue-identifier') || issue.identifier,
    sourceHash,
    ...(teamId ? { teamId } : {}),
    ...(trigger?.getAttribute('data-testid')
      ? { triggerTestId: trigger.getAttribute('data-testid') ?? undefined }
      : {}),
    scroll: captureScroll(doc, trigger),
    token: focusToken,
  };
}

export function pendingIssueFocus(): IssueFocusIntent | null {
  return pendingFocus;
}

/**
 * 返回项目后调用：等项目视图挂载且目标行/卡片真的出现再聚焦并恢复滚动。
 * 目标因权限/删除不可用时把焦点留在同页可见控件上，绝不落回 BODY。
 */
export function scheduleIssueFocusRestore(
  doc: Document,
  sourceHash: string,
  timeoutMs = 2500,
): boolean {
  const intent = pendingFocus;
  if (!intent || intent.sourceHash !== sourceHash) return false;
  clearRestore();
  const token = intent.token;
  const started = Date.now();
  let focusedAt = 0;
  const finish = (): void => {
    applyScroll(doc, intent.scroll);
    if (pendingFocus?.token === token) pendingFocus = null;
    clearRestore();
  };
  // 项目面板会异步重绘看板；首次出现目标后再稳定一小段时间才收尾，避免焦点被重绘冲掉。
  const attemptTarget = (): boolean => {
    if (!restoreIssueElement(doc, intent)) return false;
    if (!focusedAt) focusedAt = Date.now();
    return true;
  };
  const attemptFallback = (): boolean => {
    const active = doc.activeElement;
    if (active && active !== doc.body && doc.contains(active) && !active.closest('[hidden], [inert]')) {
      if (!focusedAt) focusedAt = Date.now();
      return true;
    }
    const selectors = [
      `#content [data-tab="issues"]`,
      `#content [data-issue-layout]`,
      `#content [data-issue-id] ${ISSUE_FOCUS_TARGET}`,
      `#content [data-issue-id]`,
      '[data-focus-fallback]',
    ];
    for (const selector of selectors) {
      for (const element of doc.querySelectorAll<HTMLElement>(selector)) {
        if (!focusAvailable(element)) continue;
        if (!focusedAt) focusedAt = Date.now();
        return true;
      }
    }
    return false;
  };

  const host = doc.querySelector<HTMLElement>('#content') ?? doc.body;
  if (typeof MutationObserver !== 'undefined') {
    restoreObserver = new MutationObserver(() => {
      if (pendingFocus?.token !== token) {
        clearRestore();
        return;
      }
      attemptTarget();
    });
    restoreObserver.observe(host, { childList: true, subtree: true });
  }
  restoreTimer = setInterval(() => {
    if (pendingFocus?.token !== token) {
      clearRestore();
      return;
    }
    if (attemptTarget()) {
      if (Date.now() - focusedAt >= 450) finish();
      return;
    }
    if (Date.now() - started >= timeoutMs) {
      if (!attemptFallback()) return;
      if (focusedAt && Date.now() - focusedAt >= 450) finish();
    }
  }, 80);
  return true;
}

export function cancelIssueFocusRestore(): void {
  clearRestore();
  pendingFocus = null;
}
