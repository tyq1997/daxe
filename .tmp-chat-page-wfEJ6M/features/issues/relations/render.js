/** 详情面板的纯函数：Markdown 预览与 hash 解析（与 React 解耦，便于单测）。 */
export const ALLOWED_ATTACHMENT_EXT = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.pdf', '.txt', '.md', '.zip'];
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
function inline(text) {
    return text
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/`([^`]+)`/g, '<code>$1</code>')
        .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
}
/** 极简 Markdown 预览：先转义 HTML，再处理标题/粗体/行内代码/链接/列表。 */
export function renderMarkdownPreview(markdown) {
    const escaped = markdown
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    const html = [];
    let inList = false;
    for (const line of escaped.split(/\r?\n/)) {
        const listMatch = /^[-*]\s+(.*)$/.exec(line);
        if (listMatch) {
            if (!inList) {
                html.push('<ul>');
                inList = true;
            }
            html.push(`<li>${inline(listMatch[1] ?? '')}</li>`);
            continue;
        }
        if (inList) {
            html.push('</ul>');
            inList = false;
        }
        const heading = /^(#{1,3})\s+(.*)$/.exec(line);
        if (heading) {
            const level = heading[1]?.length ?? 1;
            html.push(`<h${level}>${inline(heading[2] ?? '')}</h${level}>`);
            continue;
        }
        if (line.trim() === '') {
            html.push('<p></p>');
            continue;
        }
        html.push(`<p>${inline(line)}</p>`);
    }
    if (inList)
        html.push('</ul>');
    return html.join('');
}
/** 从 hash 解析 `#/issue/DCL-1` → identifier。 */
export function issueIdentifierFromHash(hash) {
    const match = /^#\/issue\/([A-Za-z0-9._-]+)$/.exec(hash);
    return match ? match[1] : null;
}
/** 附件前置校验：扩展名白名单 + 20MB；返回可读错误或 null。 */
export function validateAttachment(file) {
    const dot = file.name.lastIndexOf('.');
    const ext = dot >= 0 ? file.name.slice(dot).toLowerCase() : '';
    if (!ALLOWED_ATTACHMENT_EXT.includes(ext)) {
        return `不支持的文件类型 ${ext || '(无扩展名)'}：仅允许 ${ALLOWED_ATTACHMENT_EXT.join(' / ')}`;
    }
    if (file.size > MAX_ATTACHMENT_BYTES) {
        return `附件超过 20 MB 限制（当前 ${(file.size / 1024 / 1024).toFixed(1)} MB）`;
    }
    return null;
}
//# sourceMappingURL=render.js.map