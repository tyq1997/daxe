/**
 * Grok 本机 CLI 未登录时的统一引导。检测结果只来自服务端 detectGrok/probe，
 * 前端不猜测登录态，也不自动打开浏览器。
 */
export function GrokLoginGuide({
  onRedetect,
  busy = false,
  detail,
  compact = false,
}: {
  onRedetect: () => Promise<void> | void;
  busy?: boolean;
  detail?: string | null;
  compact?: boolean;
}): JSX.Element {
  return (
    <div
      className={`agent-field grok-login-guide${compact ? ' is-compact' : ''}`}
      data-testid="grok-login-guide"
      role="note"
    >
      <p><strong>Grok 尚未登录</strong></p>
      <p>{detail || 'Grok Build 已安装，请在终端完成授权后再重新检测。'}</p>
      <p>在终端运行 <code>grok login</code>，按浏览器提示完成授权。</p>
      {!compact && (
        <p className="muted">登录完成后回到这里点击「重新检测」；模型列表将从本机 ACP 实时读取。</p>
      )}
      <button
        type="button"
        className="lw-secondary"
        data-testid="grok-redetect"
        disabled={busy}
        onClick={() => void onRedetect()}
      >
        {busy ? '检测中…' : '重新检测'}
      </button>
    </div>
  );
}
