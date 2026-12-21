/**
 * 受信 Markdown → 安全 HTML（M4-7）。
 *
 * 原则：**先转义，再渲染**；只支持白名单子集（标题/段落/列表/粗体/行内代码/链接），
 * 任何原始 HTML（script/iframe/onerror…）都作为文本处理，`javascript:`/`data:` 链接不渲染。
 * 禁止调用方把结果拼进未转义属性。
 */
export declare const ALLOWED_LINK_PROTOCOLS: readonly ["http:", "https:", "mailto:"];
export declare function escapeHtml(value: string): string;
/**
 * 清洗任意 HTML 片段：删除危险块/标签/事件属性/危险协议。
 * 用于「必须接受 HTML」的极端场景；正常渲染请用 `markdownToSafeHtml`。
 */
export declare function sanitizeHtml(dirty: string): string;
/**
 * Markdown 子集 → 安全 HTML。
 *
 * 原始 HTML 一律被转义成文本；`<script>`/`<iframe onerror=…>` 不会成为可执行标签。
 */
export declare function markdownToSafeHtml(markdown: string): string;
/** 提取纯文本（用于通知/摘要），丢弃所有标签。 */
export declare function markdownToPlainText(markdown: string, maxLength?: number): string;
