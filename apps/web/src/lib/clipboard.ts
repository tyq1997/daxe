type DesktopClipboardBridge = {
  copyText?: (value: string) => Promise<boolean>;
  copyTextSync?: (value: string) => boolean;
};

function selectAndExecCopy(element: HTMLTextAreaElement | HTMLInputElement): boolean {
  try {
    element.focus({ preventScroll: true });
    element.select();
    element.setSelectionRange(0, element.value.length);
    return typeof document.execCommand === 'function' && document.execCommand('copy');
  } catch {
    return false;
  }
}

function execCommandCopy(
  text: string,
  sourceElement?: HTMLTextAreaElement | HTMLInputElement | null,
): boolean {
  if (typeof document === 'undefined' || !document.body) return false;
  const active = document.activeElement;
  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('aria-hidden', 'true');
  // 保持 2px 在视口内且非 readonly，避免部分 Chromium/Electron 环境下 offscreen 或 readonly 选区复制失败。
  field.style.cssText =
    'position:fixed;left:0;top:0;width:2px;height:2px;padding:0;border:0;opacity:0.001;pointer-events:none;z-index:-1;font-size:12px;';
  const host = active?.closest('dialog[open]') ?? document.body;
  host.appendChild(field);
  try {
    if (selectAndExecCopy(field)) return true;
  } finally {
    field.remove();
    if (active instanceof HTMLElement && active.isConnected) {
      active.focus({ preventScroll: true });
    }
  }
  if (sourceElement && sourceElement.isConnected && sourceElement.value === text) {
    return selectAndExecCopy(sourceElement);
  }
  return false;
}

/**
 * Prefer the native desktop clipboard (sync first to preserve user activation),
 * then retry async desktop IPC, navigator.clipboard, and execCommand fallbacks.
 */
export async function copyToClipboard(
  text: string,
  sourceElement?: HTMLTextAreaElement | HTMLInputElement | null,
): Promise<boolean> {
  const desktop =
    typeof window === 'undefined'
      ? undefined
      : (window as unknown as { daexDesktop?: DesktopClipboardBridge }).daexDesktop;

  // 1. Electron 桌面端同步原生写入（不丢失用户点击手势，即时完成）。
  try {
    if (desktop?.copyTextSync && desktop.copyTextSync(text)) return true;
  } catch { /* Fall through to async desktop IPC and browser fallbacks. */ }

  // 2. 纯浏览器非安全上下文（如局域网 HTTP）直接同步 execCommand，避免 await 后手势失效。
  const canUseAsyncBrowserClipboard =
    typeof navigator !== 'undefined' &&
    typeof navigator.clipboard?.writeText === 'function' &&
    (typeof window === 'undefined' || window.isSecureContext !== false);

  if (!desktop?.copyText && !canUseAsyncBrowserClipboard) {
    if (execCommandCopy(text, sourceElement)) return true;
  }

  // 3. Electron 桌面端异步原生写入（主进程带退避重试，抗 Windows 剪贴板短暂占用）。
  try {
    if (desktop?.copyText && (await desktop.copyText(text))) return true;
  } catch { /* Fall through to browser clipboard. */ }

  // 4. 浏览器标准 Clipboard API。
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* The browser may prohibit clipboard access. */ }

  // 5. 最终兜底：DOM 选区 execCommand('copy')。
  return execCommandCopy(text, sourceElement);
}
