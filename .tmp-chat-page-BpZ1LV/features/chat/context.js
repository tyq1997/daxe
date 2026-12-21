/**
 * 上下文注入（TAN-9856 / M3-5）：收集「用户当前在看什么」并裁剪到 token 预算。
 *
 * - 收集：route / params（hash 或 search）/ filters / selection（issue/project）/ recent；
 * - 裁剪：按优先级 selection > view/filters > recent，超预算时逐项丢弃并标记；
 * - chips：把已附带上下文转成可移除的短标签；
 * - 隐私：是否发送描述/评论正文（关闭时只发标题/标识）。
 *
 * 纯函数 + 一个可选的 React chips 组件；不依赖具体路由实现，便于单测。
 */
function omit(value, key) {
    const copy = { ...value };
    delete copy[key];
    return copy;
}
export const PRIVACY_STORAGE_KEY = 'daex.chat.context.privacy';
export function parseHashParams(hash) {
    if (!hash)
        return {};
    const query = hash.includes('?') ? hash.slice(hash.indexOf('?') + 1) : '';
    const params = {};
    for (const [key, value] of new URLSearchParams(query))
        params[key] = value;
    return params;
}
export function parseSearchParams(search) {
    if (!search)
        return {};
    const params = {};
    for (const [key, value] of new URLSearchParams(search.replace(/^\?/, '')))
        params[key] = value;
    return params;
}
/** 从 hash/search 提取视图与筛选（与 IssueListView 的 URL 约定一致）。 */
function viewFromParams(params) {
    const view = {};
    if (params['view'])
        view.name = params['view'];
    if (params['groupBy'])
        view.groupBy = params['groupBy'];
    if (params['sortBy'])
        view.sortBy = params['sortBy'];
    return Object.keys(view).length > 0 ? view : undefined;
}
function filtersFromParams(params) {
    const filters = {};
    for (const key of ['state', 'priority', 'assignee', 'label', 'project', 'search']) {
        if (params[key])
            filters[key] = params[key];
    }
    return Object.keys(filters).length > 0 ? filters : undefined;
}
/** 打开隐私开关时移除 selection 正文（描述/评论），保留标题与标识。 */
export function applyPrivacy(context, includeBodies) {
    const next = {
        ...context,
        privacy: { includeBodies },
        recent: [...context.recent],
    };
    if (!includeBodies && next.selection) {
        const { body: _body, ...rest } = next.selection;
        void _body;
        next.selection = rest;
    }
    return next;
}
export function collectChatContext(input = {}) {
    const hashParams = parseHashParams(input.hash);
    const searchParams = parseSearchParams(input.search);
    const params = { ...hashParams, ...searchParams, ...(input.params ?? {}) };
    const includeBodies = input.privacy?.includeBodies ?? true;
    const routeTarget = parseRouteTarget(input.hash);
    const routeSelection = routeTarget?.kind === 'issue'
        ? { type: 'issue', id: routeTarget.identifier, identifier: routeTarget.identifier }
        : routeTarget?.kind === 'project'
            ? { type: 'project', id: routeTarget.id }
            : undefined;
    const selection = input.selection
        ? {
            ...input.selection,
            ...(input.selection.identifier ? {} : params['issue'] ? { identifier: params['issue'] } : {}),
        }
        : params['issue']
            ? { type: 'issue', id: params['issue'], identifier: params['issue'] }
            : routeSelection;
    const context = {
        route: input.route ?? 'issues',
        params,
        ...(input.view ?? viewFromParams(params) ? { view: input.view ?? viewFromParams(params) } : {}),
        ...(input.filters ?? filtersFromParams(params) ? { filters: input.filters ?? filtersFromParams(params) } : {}),
        ...(selection ? { selection } : {}),
        recent: (input.recent ?? []).slice(0, 8),
        privacy: { includeBodies },
    };
    return applyPrivacy(context, includeBodies);
}
/** token 估算：CJK 字符 ≈ 1 token，ASCII/空白 ≈ 4 字符 1 token。 */
export function estimateTokens(text) {
    let cjk = 0;
    let other = 0;
    for (const char of text) {
        if (/[\u3000-\u9fff\uf900-\ufaff]/.test(char))
            cjk += 1;
        else
            other += 1;
    }
    return Math.ceil(cjk + other / 4);
}
function contextText(context) {
    return [
        context.route,
        context.selection ? `${context.selection.identifier ?? context.selection.id} ${context.selection.title ?? ''} ${context.selection.body ?? ''}` : '',
        context.view ? JSON.stringify(context.view) : '',
        context.filters ? JSON.stringify(context.filters) : '',
        ...context.recent.map((item) => `${item.kind}:${item.id}:${item.title}`),
    ].join('\n');
}
function dropRecent(context, from) {
    return { ...context, recent: context.recent.slice(0, Math.max(0, from)) };
}
/**
 * 按预算裁剪：selection 保留；filters/view 可被丢弃；recent 从尾部逐条丢弃。
 * 返回的 context.budget 标明是否裁剪、被丢弃的类别与估算 token。
 */
export function trimContext(context, maxTokens = 600) {
    let current = { ...context, recent: [...context.recent] };
    const dropped = new Set();
    let tokens = estimateTokens(contextText(current));
    if (tokens <= maxTokens) {
        return { ...current, budget: { maxTokens, estimatedTokens: tokens, truncated: false, dropped: [] } };
    }
    // 1) recent 从末尾丢
    while (current.recent.length > 0 && tokens > maxTokens) {
        current = dropRecent(current, current.recent.length - 1);
        dropped.add('recent');
        tokens = estimateTokens(contextText(current));
    }
    // 2) filters 丢弃
    if (tokens > maxTokens && current.filters) {
        current = omit(current, 'filters');
        dropped.add('filters');
        tokens = estimateTokens(contextText(current));
    }
    // 3) view 丢弃
    if (tokens > maxTokens && current.view) {
        current = omit(current, 'view');
        dropped.add('view');
        tokens = estimateTokens(contextText(current));
    }
    // 4) 最后仍超：截断 selection.body
    if (tokens > maxTokens && current.selection?.body) {
        const overflow = (tokens - maxTokens) * 4;
        const keep = Math.max(0, current.selection.body.length - overflow);
        current = {
            ...current,
            selection: { ...current.selection, body: `${current.selection.body.slice(0, keep)}…` },
        };
        tokens = estimateTokens(contextText(current));
    }
    return {
        ...current,
        budget: { maxTokens, estimatedTokens: tokens, truncated: tokens > maxTokens || dropped.size > 0, dropped: [...dropped] },
    };
}
const KIND_LABEL = {
    selection: '当前',
    view: '视图',
    filters: '筛选',
    recent: '最近',
};
export function contextChips(context) {
    const chips = [];
    if (context.selection) {
        chips.push({
            id: 'selection',
            kind: 'selection',
            label: `${KIND_LABEL.selection} ${context.selection.identifier ?? context.selection.id}${context.selection.title ? ` · ${context.selection.title}` : ''}`,
        });
    }
    if (context.view?.name || context.view?.groupBy) {
        chips.push({
            id: 'view',
            kind: 'view',
            label: `${KIND_LABEL.view} ${context.view.name ?? context.view.groupBy ?? ''}`.trim(),
        });
    }
    if (context.filters && Object.keys(context.filters).length > 0) {
        const parts = Object.entries(context.filters)
            .slice(0, 3)
            .map(([key, value]) => `${key}=${String(value)}`);
        chips.push({ id: 'filters', kind: 'filters', label: `${KIND_LABEL.filters} ${parts.join(' ')}` });
    }
    if (context.recent.length > 0) {
        chips.push({ id: 'recent', kind: 'recent', label: `${KIND_LABEL.recent} ${context.recent.length} 条` });
    }
    if (context.budget?.truncated) {
        chips.push({ id: 'budget', kind: 'view', label: `已裁剪 ${context.budget.estimatedTokens}/${context.budget.maxTokens} tokens` });
    }
    return chips;
}
/** 移除某个 chip 对应的上下文。 */
export function removeContextItem(context, chipId) {
    switch (chipId) {
        case 'selection': {
            return omit(context, 'selection');
        }
        case 'view': {
            return omit(context, 'view');
        }
        case 'filters': {
            return omit(context, 'filters');
        }
        case 'recent':
            return { ...context, recent: [] };
        case 'budget':
            return context;
        default:
            return context;
    }
}
export function loadPrivacy(storage) {
    if (!storage)
        return { includeBodies: true };
    try {
        const raw = storage.getItem(PRIVACY_STORAGE_KEY);
        if (!raw)
            return { includeBodies: true };
        const parsed = JSON.parse(raw);
        return { includeBodies: parsed.includeBodies !== false };
    }
    catch {
        return { includeBodies: true };
    }
}
export function savePrivacy(storage, includeBodies) {
    try {
        storage?.setItem(PRIVACY_STORAGE_KEY, JSON.stringify({ includeBodies }));
    }
    catch {
        /* 隐私模式忽略 */
    }
}
/** 给模型的文本块：chips 之外的完整上下文（受预算裁剪后）。 */
export function contextToPromptText(context) {
    const lines = [`当前页面：${context.route}`];
    if (context.selection) {
        lines.push(`当前${context.selection.type === 'issue' ? ' 事项' : '项目'}：${context.selection.identifier ?? context.selection.id}${context.selection.title ? `（${context.selection.title}）` : ''}`);
        if (context.selection.body)
            lines.push(`正文：${context.selection.body}`);
    }
    if (context.view)
        lines.push(`视图：${JSON.stringify(context.view)}`);
    if (context.filters)
        lines.push(`筛选：${JSON.stringify(context.filters)}`);
    if (context.recent.length > 0) {
        lines.push(`最近：${context.recent.map((item) => `${item.kind}:${item.title}`).join('；')}`);
    }
    if (context.budget?.truncated)
        lines.push('（上下文超出预算，已按优先级裁剪）');
    return lines.join('\n');
}
export function parseRouteTarget(hash) {
    const value = (hash ?? '').trim();
    if (!value)
        return null;
    // 应用真实详情深链：`#/issues?issue=DCL-1`、首页 `#/?issue=DCL-1` 与旧的 `#/issue/DCL-1` 都支持。
    const query = value.includes('?') ? value.slice(value.indexOf('?') + 1) : '';
    const issueFromQuery = new URLSearchParams(query).get('issue')?.trim();
    if (issueFromQuery)
        return { kind: 'issue', identifier: decodeURIComponent(issueFromQuery) };
    const issue = /^#\/issue\/([^/?#]+)/.exec(value);
    if (issue?.[1])
        return { kind: 'issue', identifier: decodeURIComponent(issue[1]) };
    const project = /^#\/projects?\/([^/?#]+)/.exec(value);
    if (project?.[1])
        return { kind: 'project', id: decodeURIComponent(project[1]) };
    return null;
}
/**
 * 从真实 API 补全当前选中的 issue/项目：标题、描述（隐私开关关闭时不拉正文），
 * 让模型能理解「这条怎么拆」，而不是只拿到 DCL-N。
 */
export async function hydrateRouteContext(client, hash, options = {}) {
    const target = parseRouteTarget(hash);
    if (!target)
        return {};
    const includeBodies = options.includeBodies !== false;
    try {
        if (target.kind === 'project') {
            const project = await client.get(`/api/projects/${encodeURIComponent(target.id)}`);
            return { selection: { type: 'project', id: project.id, title: project.name ?? project.id } };
        }
        // 真实路由可能直接带数据库 id（UUID）：先取详情，避免无谓搜索；否则按 DCL 标识搜索。
        const looksLikeId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/i.test(target.identifier);
        let issue;
        if (looksLikeId) {
            issue = await client
                .get(`/api/issues/${encodeURIComponent(target.identifier)}`)
                .catch(() => undefined);
        }
        if (!issue) {
            const found = await client.get('/api/search', {
                query: { q: target.identifier },
            });
            issue =
                (found.items ?? []).find((item) => item.identifier === target.identifier) ?? found.items?.[0];
        }
        if (!issue)
            return { error: `未找到 ${target.identifier}` };
        const detail = looksLikeId
            ? issue
            : await client.get(`/api/issues/${encodeURIComponent(issue.id)}`);
        let body;
        if (includeBodies) {
            const comments = await client
                .get(`/api/issues/${encodeURIComponent(issue.id)}/comments`)
                .catch(() => ({ items: [] }));
            const parts = [detail.description ?? '', ...(comments.items ?? []).slice(0, options.maxComments ?? 2).map((item) => item.body ?? '')]
                .map((part) => part.trim())
                .filter(Boolean);
            body = parts.join('\n---\n') || undefined;
        }
        return {
            selection: {
                type: 'issue',
                id: detail.id,
                identifier: detail.identifier,
                title: detail.title,
                ...(body ? { body } : {}),
            },
        };
    }
    catch (cause) {
        return { error: cause instanceof Error ? cause.message : '加载上下文失败' };
    }
}
//# sourceMappingURL=context.js.map