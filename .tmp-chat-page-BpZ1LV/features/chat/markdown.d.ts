import type { ReactNode } from 'react';
/**
 * 轻量 Markdown 渲染：标题、段落、列表、表格、围栏代码、行内代码、粗体/斜体。
 *
 * 不引三方库（体积/审计成本），只覆盖对话坞需要的子集；所有文本走 React 文本节点，
 * 天然转义，不做 dangerouslySetInnerHTML。
 */
export declare function renderMarkdown(source: string): ReactNode[];
/** 行内：`code`、**bold**、*italic*；其余按纯文本返回。 */
export declare function renderInline(text: string): ReactNode[];
