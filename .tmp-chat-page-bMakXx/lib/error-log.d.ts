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
export declare const ERROR_LOG_KEY = "daex.error.log";
export declare const ERROR_LOG_LIMIT = 50;
export declare function readErrorLog(storage: ErrorLogStorage): ErrorLogEntry[];
export declare function appendErrorLog(storage: ErrorLogStorage, entry: ErrorLogEntry): ErrorLogEntry[];
export interface ErrorLogTarget {
    addEventListener(type: 'error', handler: (event: ErrorEvent) => void): void;
    addEventListener(type: 'unhandledrejection', handler: (event: PromiseRejectionEvent) => void): void;
}
/** 安装全局错误捕获，返回卸载函数（测试用）。 */
export declare function installErrorLogging(target: ErrorLogTarget, storage: ErrorLogStorage): () => void;
