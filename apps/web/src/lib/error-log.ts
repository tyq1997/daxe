/** 全局错误本地日志：window.onerror / unhandledrejection → localStorage 环形缓冲。 */

export interface ErrorLogStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface ErrorLogEntry {
  kind: 'error' | 'unhandledrejection';
  message: string;
  stack?: string;
  at: string;
  url?: string;
}

export const ERROR_LOG_KEY = 'daex.error.log';
export const ERROR_LOG_LIMIT = 50;

export function readErrorLog(storage: ErrorLogStorage): ErrorLogEntry[] {
  try {
    const raw = storage.getItem(ERROR_LOG_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as ErrorLogEntry[]) : [];
  } catch {
    return [];
  }
}

export function appendErrorLog(storage: ErrorLogStorage, entry: ErrorLogEntry): ErrorLogEntry[] {
  const next = [...readErrorLog(storage), entry].slice(-ERROR_LOG_LIMIT);
  try {
    storage.setItem(ERROR_LOG_KEY, JSON.stringify(next));
  } catch {
    // 存储满/隐私模式：丢掉日志，不能因为记录错误再抛错。
  }
  return next;
}

export interface ErrorLogTarget {
  addEventListener(type: 'error', handler: (event: ErrorEvent) => void): void;
  addEventListener(type: 'unhandledrejection', handler: (event: PromiseRejectionEvent) => void): void;
}

/** 安装全局错误捕获，返回卸载函数（测试用）。 */
export function installErrorLogging(target: ErrorLogTarget, storage: ErrorLogStorage): () => void {
  const onError = (event: ErrorEvent): void => {
    appendErrorLog(storage, {
      kind: 'error',
      message: event.message || String(event.error ?? 'unknown error'),
      ...(event.error instanceof Error && event.error.stack ? { stack: event.error.stack } : {}),
      at: new Date().toISOString(),
      ...(event.filename ? { url: event.filename } : {}),
    });
  };
  const onRejection = (event: PromiseRejectionEvent): void => {
    const reason = event.reason;
    appendErrorLog(storage, {
      kind: 'unhandledrejection',
      message: reason instanceof Error ? reason.message : String(reason),
      ...(reason instanceof Error && reason.stack ? { stack: reason.stack } : {}),
      at: new Date().toISOString(),
    });
  };

  target.addEventListener('error', onError);
  target.addEventListener('unhandledrejection', onRejection);
  return () => {
    (target as unknown as { removeEventListener: (type: string, handler: unknown) => void }).removeEventListener(
      'error',
      onError,
    );
    (target as unknown as { removeEventListener: (type: string, handler: unknown) => void }).removeEventListener(
      'unhandledrejection',
      onRejection,
    );
  };
}