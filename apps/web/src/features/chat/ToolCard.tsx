import type { ReactElement } from 'react';
import type { ToolPayload } from './chatStore.ts';

export interface ToolCardProps {
  tool: ToolPayload;
}

/** 工具调用卡片：名称 + 参数 + 结果/错误，默认折叠长内容。 */
export function ToolCard({ tool }: ToolCardProps): ReactElement {
  const ok = tool.ok !== false;
  return (
    <div className={`tool-card ${ok ? 'is-ok' : 'is-error'}`} data-call-id={tool.callId}>
      <div className="tool-card__head">
        <span className="tool-card__name">{tool.name}</span>
        <span className="tool-card__status">{ok ? '完成' : '失败'}</span>
      </div>
      {tool.arguments !== undefined && (
        <pre className="tool-card__args">{stringify(tool.arguments)}</pre>
      )}
      {tool.error ? (
        <p className="tool-card__error">{tool.error}</p>
      ) : tool.result !== undefined ? (
        <pre className="tool-card__result">{stringify(tool.result)}</pre>
      ) : null}
    </div>
  );
}

function stringify(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}