/**
 * 结果卡片（TAN-9857）：展示一句话操作的多步结果、变更前后 diff、可点击跳转与撤销。
 * 失败时展示原因 + 替代方案（对话不中断）。
 */
import type { OrchestratorResult } from './types.ts';
import { canUndo, diffRows, resultLinks, resultSummary } from './result-card-model.ts';

export interface ResultCardProps {
  result: OrchestratorResult;
  onUndo?: () => void;
  onNavigate?: (url: string) => void;
}

export function ResultCard({ result, onUndo, onNavigate }: ResultCardProps): JSX.Element {
  const links = resultLinks(result);
  const undoable = result.ok && canUndo(result) && onUndo !== undefined;

  return (
    <section
      className={`chat-result ${result.ok ? 'chat-result--ok' : 'chat-result--failed'}`}
      data-testid="chat-result-card"
      data-intent={result.intent}
    >
      <header className="chat-result__head">
        <strong>{resultSummary(result)}</strong>
        <span className="chat-result__message">{result.message}</span>
      </header>

      <ol className="chat-result__steps">
        {result.steps.map((step, index) => {
          const rows = diffRows(step);
          return (
            <li key={`${step.tool}-${index}`} data-ok={step.ok} className="chat-result__step">
              <span className="chat-result__tool">{step.tool}</span>
              {step.ok ? (
                rows.length > 0 ? (
                  <dl className="chat-result__diff">
                    {rows.map((row) => (
                      <div key={row.field} className="chat-result__diff-row">
                        <dt>{row.field}</dt>
                        <dd>
                          <del>{row.before}</del>
                          <span aria-hidden="true"> → </span>
                          <ins>{row.after}</ins>
                        </dd>
                      </div>
                    ))}
                  </dl>
                ) : (
                  <span className="chat-result__noop">无字段变化</span>
                )
              ) : (
                <p className="chat-result__error" role="alert">
                  失败：{step.error ?? '未知错误'}
                </p>
              )}
              {step.link && (
                <a
                  className="chat-result__link"
                  href={step.link}
                  onClick={(event) => {
                    if (!onNavigate) return;
                    event.preventDefault();
                    onNavigate(step.link!);
                  }}
                >
                  查看
                </a>
              )}
            </li>
          );
        })}
      </ol>

      {!result.ok && result.alternatives.length > 0 && (
        <div className="chat-result__alternatives">
          <strong>可以试试：</strong>
          <ul>
            {result.alternatives.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      )}

      {links.length > 0 && (
        <footer className="chat-result__links">
          {links.map((link) => (
            <a key={link} href={link} onClick={() => onNavigate?.(link)}>
              {link}
            </a>
          ))}
        </footer>
      )}

      {undoable && (
        <button type="button" className="chat-result__undo" onClick={() => onUndo?.()}>
          撤销
        </button>
      )}
    </section>
  );
}