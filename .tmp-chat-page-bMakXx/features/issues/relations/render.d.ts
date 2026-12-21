/** 详情面板的纯函数：Markdown 预览与 hash 解析（与 React 解耦，便于单测）。 */
export declare const ALLOWED_ATTACHMENT_EXT: readonly [".png", ".jpg", ".jpeg", ".gif", ".webp", ".pdf", ".txt", ".md", ".zip"];
export declare const MAX_ATTACHMENT_BYTES: number;
/** 极简 Markdown 预览：先转义 HTML，再处理标题/粗体/行内代码/链接/列表。 */
export declare function renderMarkdownPreview(markdown: string): string;
/** 从 hash 解析 `#/issue/DCL-1` → identifier。 */
export declare function issueIdentifierFromHash(hash: string): string | null;
/** 附件前置校验：扩展名白名单 + 20MB；返回可读错误或 null。 */
export declare function validateAttachment(file: {
    name: string;
    size: number;
}): string | null;
