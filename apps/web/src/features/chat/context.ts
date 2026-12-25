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

export type ContextKind =
  | 'selection'
  | 'view'
  | 'filters'
  | 'recent'
  | 'studio_element'
  | 'studio_error';

function omit<T extends object, K extends keyof T>(value: T, key: K): Omit<T, K> {
  const copy = { ...value };
  delete copy[key];
  return copy;
}

export interface ContextSelection {
  type: 'issue' | 'project' | 'studio_element' | 'studio_error';
  id: string;
  identifier?: string;
  title?: string;
  /** 正文（描述/评论）；隐私开关关闭时会被丢弃。 */
  body?: string;
}

export interface StudioElementContextItem {
  id: string;
  componentName?: string;
  tagName: string;
  file?: string;
  line?: number;
  column?: number;
  elementPath: string;
  textPreview?: string;
  componentStack?: readonly string[];
  computedStyle?: Readonly<Record<string, string>>;
  route?: string;
  screenshotAssetId?: string;
  screenshotDataUrl?: string;
}

export interface StudioErrorContextItem {
  id: string;
  source: string;
  severity?: 'error' | 'warning' | 'info';
  message: string;
  file?: string;
  line?: number;
  column?: number;
  stack?: string;
}

export interface RecentItem {
  kind: 'issue' | 'project' | 'run';
  id: string;
  title: string;
  at?: string;
}

export interface ChatContext {
  route: string;
  params: Record<string, string>;
  view?: { name?: string; groupBy?: string; sortBy?: string };
  filters?: Record<string, unknown>;
  selection?: ContextSelection;
  studioElements?: StudioElementContextItem[];
  studioErrors?: StudioErrorContextItem[];
  recent: RecentItem[];
  privacy: { includeBodies: boolean };
  /** 裁剪信息（由 trimContext 填充）。 */
  budget?: { maxTokens: number; estimatedTokens: number; truncated: boolean; dropped: ContextKind[] };
}

export interface CollectInput {
  route?: string;
  hash?: string;
  search?: string;
  params?: Record<string, string>;
  view?: ChatContext['view'];
  filters?: Record<string, unknown>;
  selection?: ContextSelection | null;
  studioElements?: readonly StudioElementContextItem[];
  studioErrors?: readonly StudioErrorContextItem[];
  recent?: RecentItem[];
  privacy?: { includeBodies?: boolean };
}

export interface PrivacyStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const PRIVACY_STORAGE_KEY = 'daex.chat.context.privacy';

export function parseHashParams(hash: string | undefined): Record<string, string> {
  if (!hash) return {};
  const query = hash.includes('?') ? hash.slice(hash.indexOf('?') + 1) : '';
  const params: Record<string, string> = {};
  for (const [key, value] of new URLSearchParams(query)) params[key] = value;
  return params;
}

export function parseSearchParams(search: string | undefined): Record<string, string> {
  if (!search) return {};
  const params: Record<string, string> = {};
  for (const [key, value] of new URLSearchParams(search.replace(/^\?/, ''))) params[key] = value;
  return params;
}

/** 从 hash/search 提取视图与筛选（与 IssueListView 的 URL 约定一致）。 */
function viewFromParams(params: Record<string, string>): ChatContext['view'] | undefined {
  const view: NonNullable<ChatContext['view']> = {};
  if (params['view']) view.name = params['view'];
  if (params['groupBy']) view.groupBy = params['groupBy'];
  if (params['sortBy']) view.sortBy = params['sortBy'];
  return Object.keys(view).length > 0 ? view : undefined;
}

function filtersFromParams(params: Record<string, string>): Record<string, unknown> | undefined {
  const filters: Record<string, unknown> = {};
  for (const key of ['state', 'priority', 'assignee', 'label', 'project', 'search']) {
    if (params[key]) filters[key] = params[key];
  }
  return Object.keys(filters).length > 0 ? filters : undefined;
}

/** 打开隐私开关时移除 selection 正文（描述/评论），保留标题与标识。 */
export function applyPrivacy(context: ChatContext, includeBodies: boolean): ChatContext {
  const next: ChatContext = {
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

export function collectChatContext(input: CollectInput = {}): ChatContext {
  const hashParams = parseHashParams(input.hash);
  const searchParams = parseSearchParams(input.search);
  const params = { ...hashParams, ...searchParams, ...(input.params ?? {}) };
  const includeBodies = input.privacy?.includeBodies ?? true;
  const routeTarget = parseRouteTarget(input.hash);
  const routeSelection: ContextSelection | undefined =
    routeTarget?.kind === 'issue'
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
      ? ({ type: 'issue', id: params['issue'], identifier: params['issue'] } as ContextSelection)
      : routeSelection;

  const context: ChatContext = {
    route: input.route ?? 'issues',
    params,
    ...(input.view ?? viewFromParams(params) ? { view: input.view ?? viewFromParams(params) } : {}),
    ...(input.filters ?? filtersFromParams(params) ? { filters: input.filters ?? filtersFromParams(params) } : {}),
    ...(selection ? { selection } : {}),
    ...(input.studioElements && input.studioElements.length > 0
      ? { studioElements: input.studioElements.slice(0, 12) }
      : {}),
    ...(input.studioErrors && input.studioErrors.length > 0
      ? { studioErrors: input.studioErrors.slice(0, 12) }
      : {}),
    recent: (input.recent ?? []).slice(0, 8),
    privacy: { includeBodies },
  };
  return applyPrivacy(context, includeBodies);
}

/** token 估算：CJK 字符 ≈ 1 token，ASCII/空白 ≈ 4 字符 1 token。 */
export function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const char of text) {
    if (/[\u3000-\u9fff\uf900-\ufaff]/.test(char)) cjk += 1;
    else other += 1;
  }
  return Math.ceil(cjk + other / 4);
}

function shortFileName(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function formatStudioElementForPrompt(el: StudioElementContextItem): string {
  const loc = el.file ? `${el.file}${el.line ? `:${el.line}` : ''}${el.column ? `:${el.column}` : ''}` : '';
  const parts = [
    `[Studio 元素] ${el.componentName ? `${el.componentName} (<${el.tagName}>)` : `<${el.tagName}>`}`,
    loc ? `源码位置：${loc}` : '',
    `DOM 路径：${el.elementPath}`,
    el.componentStack && el.componentStack.length > 0 ? `组件栈：${el.componentStack.join(' > ')}` : '',
    el.textPreview ? `文本片段：${el.textPreview}` : '',
    el.computedStyle && Object.keys(el.computedStyle).length > 0
      ? `计算样式：${JSON.stringify(el.computedStyle)}`
      : '',
    el.screenshotAssetId ? `元素局部截图资产：${el.screenshotAssetId}` : '',
  ].filter(Boolean);
  return parts.join('\n');
}

function formatStudioErrorForPrompt(err: StudioErrorContextItem): string {
  const loc = err.file ? `${err.file}${err.line ? `:${err.line}` : ''}${err.column ? `:${err.column}` : ''}` : '';
  return [
    `[Studio 报错/${err.source}]${loc ? ` (${loc})` : ''} ${err.message}`,
    err.stack ? `堆栈：${err.stack}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

function contextText(context: ChatContext): string {
  return [
    context.route,
    context.selection ? `${context.selection.identifier ?? context.selection.id} ${context.selection.title ?? ''} ${context.selection.body ?? ''}` : '',
    ...(context.studioElements ?? []).map(formatStudioElementForPrompt),
    ...(context.studioErrors ?? []).map(formatStudioErrorForPrompt),
    context.view ? JSON.stringify(context.view) : '',
    context.filters ? JSON.stringify(context.filters) : '',
    ...context.recent.map((item) => `${item.kind}:${item.id}:${item.title}`),
  ].join('\n');
}

function dropRecent(context: ChatContext, from: number): ChatContext {
  return { ...context, recent: context.recent.slice(0, Math.max(0, from)) };
}

/**
 * 按预算裁剪：selection 保留；filters/view 可被丢弃；recent 从尾部逐条丢弃；
 * 若仍超预算，依次裁剪 studio_error 堆栈/尾部项、studio_element 样式详情/尾部项与 selection.body。
 * 返回的 context.budget 标明是否裁剪、被丢弃的类别与估算 token。
 */
export function trimContext(context: ChatContext, maxTokens = 600): ChatContext {
  let current: ChatContext = {
    ...context,
    recent: [...context.recent],
    ...(context.studioElements ? { studioElements: context.studioElements.map((e) => ({ ...e })) } : {}),
    ...(context.studioErrors ? { studioErrors: context.studioErrors.map((e) => ({ ...e })) } : {}),
  };
  const dropped = new Set<ContextKind>();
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
  // 4) studioErrors：先剥离 stack，再从尾部逐条丢弃
  if (tokens > maxTokens && current.studioErrors && current.studioErrors.length > 0) {
    let stripped = false;
    current = {
      ...current,
      studioErrors: current.studioErrors.map((err) => {
        if (err.stack) {
          stripped = true;
          return omit(err, 'stack');
        }
        return err;
      }),
    };
    if (stripped) {
      dropped.add('studio_error');
      tokens = estimateTokens(contextText(current));
    }
    while (tokens > maxTokens && current.studioErrors && current.studioErrors.length > 0) {
      const next = current.studioErrors.slice(0, -1);
      current = next.length > 0 ? { ...current, studioErrors: next } : omit(current, 'studioErrors');
      dropped.add('studio_error');
      tokens = estimateTokens(contextText(current));
    }
  }
  // 5) studioElements：先精简 computedStyle / textPreview，再从尾部逐条丢弃
  if (tokens > maxTokens && current.studioElements && current.studioElements.length > 0) {
    let compacted = false;
    current = {
      ...current,
      studioElements: current.studioElements.map((el) => {
        if (el.computedStyle || el.textPreview) {
          compacted = true;
          const base = omit(omit(el, 'computedStyle'), 'textPreview');
          return base;
        }
        return el;
      }),
    };
    if (compacted) {
      dropped.add('studio_element');
      tokens = estimateTokens(contextText(current));
    }
    while (tokens > maxTokens && current.studioElements && current.studioElements.length > 0) {
      const next = current.studioElements.slice(0, -1);
      current = next.length > 0 ? { ...current, studioElements: next } : omit(current, 'studioElements');
      dropped.add('studio_element');
      tokens = estimateTokens(contextText(current));
    }
  }
  // 6) 最后仍超：截断 selection.body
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

export interface ContextChip {
  id: string;
  kind: ContextKind;
  label: string;
  thumbnailUrl?: string;
}

const KIND_LABEL: Record<ContextKind, string> = {
  selection: '当前',
  view: '视图',
  filters: '筛选',
  recent: '最近',
  studio_element: '元素',
  studio_error: '报错',
};

export function contextChips(context: ChatContext): ContextChip[] {
  const chips: ContextChip[] = [];
  if (context.selection) {
    chips.push({
      id: 'selection',
      kind: 'selection',
      label: `${KIND_LABEL.selection} ${context.selection.identifier ?? context.selection.id}${
        context.selection.title ? ` · ${context.selection.title}` : ''
      }`,
    });
  }
  for (const el of context.studioElements ?? []) {
    const comp = el.componentName || `<${el.tagName}>`;
    const loc = el.file
      ? `${shortFileName(el.file)}${el.line ? `:${el.line}` : ''}`
      : el.elementPath.length > 36
        ? `${el.elementPath.slice(0, 35)}…`
        : el.elementPath;
    chips.push({
      id: `studio_element:${el.id}`,
      kind: 'studio_element',
      label: `${comp} · ${loc}`,
      ...(el.screenshotDataUrl ? { thumbnailUrl: el.screenshotDataUrl } : {}),
    });
  }
  for (const err of context.studioErrors ?? []) {
    const loc = err.file
      ? `${shortFileName(err.file)}${err.line ? `:${err.line}` : ''}`
      : err.message.length > 32
        ? `${err.message.slice(0, 31)}…`
        : err.message;
    chips.push({
      id: `studio_error:${err.id}`,
      kind: 'studio_error',
      label: `⚠ ${err.source} · ${loc}`,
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
export function removeContextItem(context: ChatContext, chipId: string): ChatContext {
  if (chipId === 'studio_element') {
    return omit(context, 'studioElements');
  }
  if (chipId.startsWith('studio_element:')) {
    const targetId = chipId.slice('studio_element:'.length);
    const remaining = (context.studioElements ?? []).filter((item) => item.id !== targetId);
    return remaining.length > 0
      ? { ...context, studioElements: remaining }
      : omit(context, 'studioElements');
  }
  if (chipId === 'studio_error') {
    return omit(context, 'studioErrors');
  }
  if (chipId.startsWith('studio_error:')) {
    const targetId = chipId.slice('studio_error:'.length);
    const remaining = (context.studioErrors ?? []).filter((item) => item.id !== targetId);
    return remaining.length > 0
      ? { ...context, studioErrors: remaining }
      : omit(context, 'studioErrors');
  }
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

export function loadPrivacy(storage: PrivacyStore | null): { includeBodies: boolean } {
  if (!storage) return { includeBodies: true };
  try {
    const raw = storage.getItem(PRIVACY_STORAGE_KEY);
    if (!raw) return { includeBodies: true };
    const parsed = JSON.parse(raw) as { includeBodies?: unknown };
    return { includeBodies: parsed.includeBodies !== false };
  } catch {
    return { includeBodies: true };
  }
}

export function savePrivacy(storage: PrivacyStore | null, includeBodies: boolean): void {
  try {
    storage?.setItem(PRIVACY_STORAGE_KEY, JSON.stringify({ includeBodies }));
  } catch {
    /* 隐私模式忽略 */
  }
}

/** 给模型的文本块：chips 之外的完整上下文（受预算裁剪后）。 */
export function contextToPromptText(context: ChatContext): string {
  const lines: string[] = [`当前页面：${context.route}`];
  if (context.selection) {
    const labelMap: Record<ContextSelection['type'], string> = {
      issue: ' 事项',
      project: '项目',
      studio_element: '页面元素',
      studio_error: '运行报错',
    };
    lines.push(
      `当前${labelMap[context.selection.type]}：${context.selection.identifier ?? context.selection.id}${
        context.selection.title ? `（${context.selection.title}）` : ''
      }`,
    );
    if (context.selection.body) lines.push(`正文：${context.selection.body}`);
  }
  for (const el of context.studioElements ?? []) {
    lines.push(formatStudioElementForPrompt(el));
  }
  for (const err of context.studioErrors ?? []) {
    lines.push(formatStudioErrorForPrompt(err));
  }
  if (context.view) lines.push(`视图：${JSON.stringify(context.view)}`);
  if (context.filters) lines.push(`筛选：${JSON.stringify(context.filters)}`);
  if (context.recent.length > 0) {
    lines.push(`最近：${context.recent.map((item) => `${item.kind}:${item.title}`).join('；')}`);
  }
  if (context.budget?.truncated) lines.push('（上下文超出预算，已按优先级裁剪）');
  return lines.join('\n');
}

/** 路由解析：issue 详情 `#/issue/DCL-1` / 项目 `#/project/<id>`。 */
export type RouteTarget =
  | { kind: 'issue'; identifier: string }
  | { kind: 'project'; id: string }
  | null;

export function parseRouteTarget(hash: string | undefined): RouteTarget {
  const value = (hash ?? '').trim();
  if (!value) return null;
  // 应用真实详情深链：`#/issues?issue=DCL-1`、首页 `#/?issue=DCL-1` 与旧的 `#/issue/DCL-1` 都支持。
  const query = value.includes('?') ? value.slice(value.indexOf('?') + 1) : '';
  const issueFromQuery = new URLSearchParams(query).get('issue')?.trim();
  if (issueFromQuery) return { kind: 'issue', identifier: decodeURIComponent(issueFromQuery) };
  const issue = /^#\/issue\/([^/?#]+)/.exec(value);
  if (issue?.[1]) return { kind: 'issue', identifier: decodeURIComponent(issue[1]) };
  const project = /^#\/projects?\/([^/?#]+)/.exec(value);
  if (project?.[1]) return { kind: 'project', id: decodeURIComponent(project[1]) };
  return null;
}

export interface RouteHydrateClient {
  get<T>(path: string, options?: { query?: Record<string, unknown> }): Promise<T>;
}

export interface HydratedRouteContext {
  selection?: ContextSelection;
  /** 失败原因（用于 UI 提示，不阻塞发送）。 */
  error?: string;
}

/**
 * 从真实 API 补全当前选中的 issue/项目：标题、描述（隐私开关关闭时不拉正文），
 * 让模型能理解「这条怎么拆」，而不是只拿到 DCL-N。
 */
export async function hydrateRouteContext(
  client: RouteHydrateClient,
  hash: string | undefined,
  options: { includeBodies?: boolean; maxComments?: number } = {},
): Promise<HydratedRouteContext> {
  const target = parseRouteTarget(hash);
  if (!target) return {};
  const includeBodies = options.includeBodies !== false;
  try {
    if (target.kind === 'project') {
      const project = await client.get<{ id: string; name?: string; description?: string | null }>(
        `/api/projects/${encodeURIComponent(target.id)}`,
      );
      return { selection: { type: 'project', id: project.id, title: project.name ?? project.id } };
    }
    type LoadedIssue = { id: string; identifier: string; title: string; description?: string | null };
    // 真实路由可能直接带数据库 id（UUID）：先取详情，避免无谓搜索；否则按 DCL 标识搜索。
    const looksLikeId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/i.test(target.identifier);
    let issue: LoadedIssue | undefined;
    if (looksLikeId) {
      issue = await client
        .get<LoadedIssue>(`/api/issues/${encodeURIComponent(target.identifier)}`)
        .catch(() => undefined);
    }
    if (!issue) {
      const found = await client.get<{ items?: LoadedIssue[] }>('/api/search', {
        query: { q: target.identifier },
      });
      issue =
        (found.items ?? []).find((item) => item.identifier === target.identifier) ?? found.items?.[0];
    }
    if (!issue) return { error: `未找到 ${target.identifier}` };
    const detail = looksLikeId
      ? issue
      : await client.get<LoadedIssue>(`/api/issues/${encodeURIComponent(issue.id)}`);
    let body: string | undefined;
    if (includeBodies) {
      const comments = await client
        .get<{ items?: Array<{ body?: string; authorType?: string }> }>(
          `/api/issues/${encodeURIComponent(issue.id)}/comments`,
        )
        .catch(() => ({ items: [] as Array<{ body?: string }> }));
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
  } catch (cause) {
    return { error: cause instanceof Error ? cause.message : '加载上下文失败' };
  }
}
