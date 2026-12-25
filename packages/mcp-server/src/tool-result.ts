/**
 * MCP 工具的结构化结果与多模态内容封装。
 *
 * 普通工具直接返回 JSON 结果；截图等工具需要同时返回机器可读元数据与可直接查看的
 * image content 时，返回带 `__mcpRichResult` 标记的对象，由 server.ts 原样透传。
 */

export interface McpTextContent {
  type: 'text';
  text: string;
}

export interface McpImageContent {
  type: 'image';
  data: string;
  mimeType: string;
}

export type McpContent = McpTextContent | McpImageContent;

export interface McpRichToolResult {
  readonly __mcpRichResult: true;
  structuredContent: unknown;
  content: McpContent[];
}

export function richToolResult(
  structuredContent: unknown,
  content: McpContent[],
): McpRichToolResult {
  return { __mcpRichResult: true, structuredContent, content };
}

export function isMcpRichToolResult(value: unknown): value is McpRichToolResult {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as {
    __mcpRichResult?: unknown;
    content?: unknown;
    structuredContent?: unknown;
  };
  return (
    candidate.__mcpRichResult === true &&
    Array.isArray(candidate.content) &&
    'structuredContent' in candidate
  );
}
