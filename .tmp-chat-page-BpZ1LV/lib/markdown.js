/**
 * 受信 Markdown → 安全 HTML（M4-7）。
 *
 * 原则：**先转义，再渲染**；只支持白名单子集（标题/段落/列表/粗体/行内代码/链接），
 * 任何原始 HTML（script/iframe/onerror…）都作为文本处理，`javascript:`/`data:` 链接不渲染。
 * 禁止调用方把结果拼进未转义属性。
 */
export const ALLOWED_LINK_PROTOCOLS = ['http:', 'https:', 'mailto:'];
const ESCAPE_MAP = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
};
export function escapeHtml(value) {
    return value.replace(/[&<>"']/g, (char) => ESCAPE_MAP[char] ?? char);
}
/** 危险块：script/style/iframe/object/embed/svg/math 整段删除（含内容）。 */
const DANGEROUS_BLOCK = /<\s*(script|style|iframe|object|embed|svg|math|template|noscript)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi;
/** 自闭合/未闭合危险标签。 */
const DANGEROUS_TAG = /<\s*\/?\s*(script|style|iframe|object|embed|svg|math|template|noscript|form|base|link|meta)\b[^>]*>/gi;
/** 行内事件属性：onerror/onclick/onload… */
const EVENT_ATTR = /\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi;
/** 协议白名单：href/src 指向 javascript:/data:/vbscript: 时删除该属性。 */
const DANGEROUS_URL = /\s(href|src|xlink:href)\s*=\s*("|')?\s*(javascript|data|vbscript)\s*:[^"'>\s]*("|')?/gi;
/**
 * 清洗任意 HTML 片段：删除危险块/标签/事件属性/危险协议。
 * 用于「必须接受 HTML」的极端场景；正常渲染请用 `markdownToSafeHtml`。
 */
export function sanitizeHtml(dirty) {
    let out = dirty;
    // 反复清理直到稳定，避免嵌套构造（如 <scr<script>ipt>）绕过。
    for (let i = 0; i < 3; i += 1) {
        const next = out
            .replace(DANGEROUS_BLOCK, '')
            .replace(DANGEROUS_TAG, '')
            .replace(EVENT_ATTR, '')
            .replace(DANGEROUS_URL, '');
        if (next === out)
            break;
        out = next;
    }
    return out;
}
function safeUrl(raw) {
    const value = raw.trim();
    if (!value)
        return null;
    try {
        const base = 'https://daex.invalid';
        const url = new URL(value, base);
        if (!ALLOWED_LINK_PROTOCOLS.includes(url.protocol))
            return null;
        // 相对链接保留为相对路径；绝对链接要求 http(s)/mailto。
        return value;
    }
    catch {
        return null;
    }
}
function renderInline(text) {
    let out = escapeHtml(text);
    out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
    out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/\*([^*]+)\*/g, '<em>$1</em>');
    out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_match, label, href) => {
        const url = safeUrl(href);
        if (!url)
            return label;
        return `<a href="${escapeHtml(url)}" rel="noopener noreferrer nofollow" target="_blank">${label}</a>`;
    });
    return out;
}
/**
 * Markdown 子集 → 安全 HTML。
 *
 * 原始 HTML 一律被转义成文本；`<script>`/`<iframe onerror=…>` 不会成为可执行标签。
 */
export function markdownToSafeHtml(markdown) {
    const normalized = markdown.replace(/\r\n/g, '\n');
    const lines = normalized.split('\n');
    const html = [];
    let inList = false;
    let inCode = false;
    const codeBuffer = [];
    for (const line of lines) {
        if (/^```/.test(line.trim())) {
            if (inCode) {
                html.push(`<pre><code>${escapeHtml(codeBuffer.join('\n'))}</code></pre>`);
                codeBuffer.length = 0;
                inCode = false;
            }
            else {
                inCode = true;
            }
            continue;
        }
        if (inCode) {
            codeBuffer.push(line);
            continue;
        }
        const listItem = /^\s*[-*]\s+(.*)$/.exec(line);
        if (listItem) {
            if (!inList) {
                html.push('<ul>');
                inList = true;
            }
            html.push(`<li>${renderInline(listItem[1] ?? '')}</li>`);
            continue;
        }
        if (inList) {
            html.push('</ul>');
            inList = false;
        }
        const heading = /^(#{1,6})\s+(.*)$/.exec(line);
        if (heading) {
            const level = Math.min(6, (heading[1] ?? '#').length);
            html.push(`<h${level}>${renderInline(heading[2] ?? '')}</h${level}>`);
            continue;
        }
        if (line.trim() === '')
            continue;
        html.push(`<p>${renderInline(line)}</p>`);
    }
    if (inList)
        html.push('</ul>');
    if (inCode)
        html.push(`<pre><code>${escapeHtml(codeBuffer.join('\n'))}</code></pre>`);
    // 双保险：任何残留的危险标签/属性再过一遍清洗。
    return sanitizeHtml(html.join(''));
}
/** 提取纯文本（用于通知/摘要），丢弃所有标签。 */
export function markdownToPlainText(markdown, maxLength = 200) {
    const html = markdownToSafeHtml(markdown);
    const text = html
        .replace(/<[^>]*>/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/\s+/g, ' ')
        .trim();
    return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}
//# sourceMappingURL=markdown.js.map