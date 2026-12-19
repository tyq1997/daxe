/**
 * 对话副驾的系统提示模板（TAN-9856 / M3-5）。
 *
 * 输入是前端收集的上下文（view/filters/selection/recent），输出：
 * - 字段字典（让模型知道每个字段含义）；
 * - 按 token 预算裁剪后的上下文块（selection > view/filters > recent）；
 * - 隐私开关：`includeBodies=false` 时不发送描述/评论正文。
 *
 * 纯函数，方便单测；由 chat 路由/编排器在调用模型前使用。
 */

export type ContextPrivacy = { includeBodies?: boolean };

export interface PromptSelection {
  type: 'issue' | 'project';
  id: string;
  identifier?: string;
  title?: string;
  /** 描述/评论正文，受隐私开关控制。 */
  body?: string;
}

export interface PromptRecent {
  kind: 'issue' | 'project' | 'run';
  id: string;
  title: string;
  at?: string;
}

export interface ChatPromptContext {
  route?: string;
  params?: Record<string, string>;
  view?: { name?: string; groupBy?: string; sortBy?: string };
  filters?: Record<string, unknown>;
  selection?: PromptSelection;
  recent?: PromptRecent[];
  privacy?: ContextPrivacy;
}

export interface BuildPromptOptions {
  /** 上下文块 token 预算（不含模板正文），默认 600。 */
  maxContextTokens?: number;
  /** 覆盖隐私开关（优先于 context.privacy）。 */
  includeBodies?: boolean;
  /** 额外指令（例如当前页面操作提示）。 */
  instructions?: string;
}

export interface BuiltPrompt {
  system: string;
  /** 上下文是否被裁剪。 */
  truncated: boolean;
  /** 被丢弃的类别（按丢弃顺序）。 */
  dropped: Array<'recent' | 'filters' | 'view' | 'body'>;
  estimatedTokens: number;
}

/** 字段字典：给模型解释上下文里的每个键。 */
export const CONTEXT_FIELD_DICT: Record<string, string> = {
  route: '当前页面路由（issues / projects / runs / agents 等）',
  'view.name': '当前视图名称（如「我的待办」）',
  'view.groupBy': '列表分组维度：status/priority/assignee/label/project/none',
  'view.sortBy': '列表排序：priority/updated/created/manual',
  'filters.state': '状态筛选（todo/in_progress/in_review/done/backlog/canceled）',
  'filters.priority': '优先级筛选（urgent/high/medium/low/none）',
  'filters.assignee': '负责人筛选：me / user:<id> / agent:<id> / unassigned',
  'filters.label': '标签筛选',
  'filters.project': '项目筛选',
  'filters.search': '搜索关键词',
  'selection.type': '当前选中对象类型：issue / project',
  'selection.identifier': 'issue 标识（如 DCL-12）或项目 id',
  'selection.title': '选中对象标题',
  'selection.body': '描述/评论正文（隐私开关关闭时不发送）',
  'recent[]': '最近活动（kind/id/title），最多 8 条',
  'privacy.includeBodies': '是否允许发送正文：true/false',
};

const PROMPT_TEMPLATE = `你是 daxe 的对话副驾，帮助用户操作 issue、项目与运行。
规则：
1) 只依据「上下文」与用户问题回答，不臆造 issue/项目 id。
2) 用户说「这条/这个」时，优先指代 selection 中的对象。
3) 需要写操作时先给方案并等待确认，不直接执行破坏性操作。
4) 上下文可能被裁剪；若信息不足，明确说明缺什么。

字段字典：
{dict}

上下文：
{context}
{instructions}`;

function omit<T extends object, K extends keyof T>(value: T, key: K): Omit<T, K> {
  const copy = { ...value };
  delete copy[key];
  return copy;
}

export function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const char of text) {
    if (/[\u3000-\u9fff\uf900-\ufaff]/.test(char)) cjk += 1;
    else other += 1;
  }
  return Math.ceil(cjk + other / 4);
}

function contextLines(context: ChatPromptContext, includeBodies: boolean): string {
  const lines: string[] = [];
  if (context.route) lines.push(`route: ${context.route}`);
  if (context.view) lines.push(`view: ${JSON.stringify(context.view)}`);
  if (context.filters && Object.keys(context.filters).length > 0) {
    lines.push(`filters: ${JSON.stringify(context.filters)}`);
  }
  if (context.selection) {
    lines.push(
      `selection.type: ${context.selection.type}`,
      `selection.identifier: ${context.selection.identifier ?? context.selection.id}`,
    );
    if (context.selection.title) lines.push(`selection.title: ${context.selection.title}`);
    if (includeBodies && context.selection.body) lines.push(`selection.body: ${context.selection.body}`);
  }
  for (const [index, item] of (context.recent ?? []).entries()) {
    lines.push(`recent[${index}]: ${item.kind}/${item.id}/${item.title}`);
  }
  lines.push(`privacy.includeBodies: ${includeBodies}`);
  return lines.join('\n');
}

function render(context: ChatPromptContext, options: BuildPromptOptions, includeBodies: boolean): string {
  return PROMPT_TEMPLATE.replace('{dict}', Object.entries(CONTEXT_FIELD_DICT).map(([key, value]) => `- ${key}：${value}`).join('\n'))
    .replace('{context}', contextLines(context, includeBodies))
    .replace('{instructions}', options.instructions ? `\n附加指令：${options.instructions}` : '');
}

/**
 * 生成系统提示：超预算时依次丢 recent（尾部）、filters、view，最后截断 selection.body；
 * 隐私关闭时从一开始就不渲染 selection.body。
 */
export function buildSystemPrompt(context: ChatPromptContext, options: BuildPromptOptions = {}): BuiltPrompt {
  const maxTokens = options.maxContextTokens ?? 600;
  const includeBodies = options.includeBodies ?? context.privacy?.includeBodies !== false;
  const dropped: BuiltPrompt['dropped'] = [];

  let current: ChatPromptContext = {
    ...context,
    recent: [...(context.recent ?? [])],
    ...(includeBodies
      ? {}
      : context.selection
        ? { selection: { ...context.selection, body: undefined } }
        : {}),
  };
  if (!includeBodies && context.selection?.body) dropped.push('body');

  // 预算只约束「上下文块」，模板与字段字典不占预算。
  const contextTokens = (): number => estimateTokens(contextLines(current, includeBodies));
  let tokens = contextTokens();

  while (tokens > maxTokens && (current.recent?.length ?? 0) > 0) {
    current = { ...current, recent: current.recent!.slice(0, -1) };
    dropped.push('recent');
    tokens = contextTokens();
  }
  if (tokens > maxTokens && current.filters) {
    current = omit(current, 'filters');
    dropped.push('filters');
    tokens = contextTokens();
  }
  if (tokens > maxTokens && current.view) {
    current = omit(current, 'view');
    dropped.push('view');
    tokens = contextTokens();
  }
  if (tokens > maxTokens && includeBodies && current.selection?.body) {
    const overflow = (tokens - maxTokens) * 4;
    const keep = Math.max(0, current.selection.body.length - overflow);
    current = {
      ...current,
      selection: { ...current.selection, body: `${current.selection.body.slice(0, keep)}…` },
    };
    dropped.push('body');
    tokens = contextTokens();
  }

  return {
    system: render(current, options, includeBodies),
    truncated: dropped.length > 0 || tokens > maxTokens,
    dropped,
    estimatedTokens: tokens,
  };
}
