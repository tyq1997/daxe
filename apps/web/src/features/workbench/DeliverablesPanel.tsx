import { memo, useEffect, useRef, useState, type ReactElement } from 'react';
import type { DeliverableBundle, DeliverableImage } from './workbench-model.ts';

export interface DeliverablesPanelProps {
  identifier: string;
  bundle: DeliverableBundle;
  loading?: boolean;
  error?: string;
  onRetry?: () => void;
  onSwitchTab?: (tab: 'diff' | 'terminal') => void;
}

function copyText(text: string, onDone: () => void): void {
  if (navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).then(onDone).catch(() => undefined);
    return;
  }
  onDone();
}

export const DeliverablesPanel = memo(function DeliverablesPanel({
  identifier,
  bundle,
  loading = false,
  error = '',
  onRetry,
  onSwitchTab,
}: DeliverablesPanelProps): ReactElement {
  const [embeddedPreviewIds, setEmbeddedPreviewIds] = useState<Record<string, boolean>>({});
  const [lightboxImage, setLightboxImage] = useState<DeliverableImage | null>(null);
  const [copiedId, setCopiedId] = useState<string>('');
  const lightboxTriggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!lightboxImage) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setLightboxImage(null);
        lightboxTriggerRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightboxImage]);

  const closeLightbox = () => {
    setLightboxImage(null);
    lightboxTriggerRef.current?.focus();
  };

  const markCopied = (id: string) => {
    setCopiedId(id);
    window.setTimeout(() => setCopiedId((cur) => (cur === id ? '' : cur)), 1500);
  };

  const isEmpty =
    bundle.previews.length === 0 &&
    bundle.images.length === 0 &&
    bundle.documents.length === 0 &&
    bundle.modifiedFiles.length === 0 &&
    !bundle.testReport;

  if (loading && isEmpty) {
    return (
      <div className="wb-empty" role="status" data-testid="wb-deliv-loading">
        <div className="lw-skeleton w80" style={{ width: '80%' }} />
        <span>正在整理 {identifier} 交付物与预览…</span>
      </div>
    );
  }

  if (error && isEmpty) {
    return (
      <div className="wb-error-box" role="alert" data-testid="wb-deliv-error">
        <strong>无法加载交付物</strong>
        <span>{error}</span>
        {onRetry && (
          <div>
            <button type="button" className="wb-btn wb-btn-sm" onClick={onRetry}>
              重试
            </button>
          </div>
        )}
      </div>
    );
  }

  if (isEmpty) {
    return (
      <div className="wb-empty" data-testid="wb-deliv-empty">
        <strong>暂无可预览的交付物</strong>
        <span style={{ fontSize: 12 }}>
          当执行产生本地 Web 预览地址、截图附件、Markdown 文档或代码变更时，会自动汇聚在此。
        </span>
        {onSwitchTab && (
          <div className="wb-row">
            <button type="button" className="wb-btn wb-btn-sm" onClick={() => onSwitchTab('diff')}>
              查看代码 Diff
            </button>
            <button type="button" className="wb-btn wb-btn-sm" onClick={() => onSwitchTab('terminal')}>
              查看终端日志
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div style={{ display: 'grid', gap: 10 }} data-testid="wb-deliverables-panel">
      {bundle.previews.map((preview) => {
        const embedded = Boolean(embeddedPreviewIds[preview.id]);
        return (
          <section key={preview.id} className="wb-deliv-card" data-testid="wb-deliv-preview">
            <div className="wb-row" style={{ justifyContent: 'space-between' }}>
              <strong>{preview.title}</strong>
              <span className="wb-pill" data-tone="done">
                {preview.kind === 'web' ? '本地预览链接' : '静态 HTML'}
              </span>
            </div>
            <div className="wb-preview-box">
              <div className="wb-preview-bar">
                <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
                  {preview.url}
                </span>
                <button
                  type="button"
                  className="wb-btn wb-btn-sm"
                  onClick={() =>
                    setEmbeddedPreviewIds((prev) => ({ ...prev, [preview.id]: !embedded }))
                  }
                >
                  {embedded ? '收起内嵌' : '内嵌预览'}
                </button>
                <a
                  className="wb-btn wb-btn-sm"
                  href={preview.url}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  新窗口打开 ↗
                </a>
              </div>
              {embedded ? (
                <iframe
                  className="wb-preview-iframe"
                  src={preview.url}
                  title={preview.title}
                  sandbox="allow-scripts allow-same-origin"
                />
              ) : (
                <div style={{ padding: '10px 12px', fontSize: 12, color: 'var(--muted)' }}>
                  点击「内嵌预览」可直接在沙箱框内检查渲染效果，或点击「新窗口打开」全屏核验。
                </div>
              )}
            </div>
          </section>
        );
      })}

      {bundle.images.length > 0 && (
        <section className="wb-deliv-card" data-testid="wb-deliv-images">
          <div className="wb-row" style={{ justifyContent: 'space-between' }}>
            <strong>截图与图片（{bundle.images.length}）</strong>
            <span style={{ fontSize: 11.5, color: 'var(--subtle)' }}>点击缩略图放大预览</span>
          </div>
          <div className="wb-gallery">
            {bundle.images.map((img) => (
              <button
                key={img.id}
                type="button"
                className="wb-thumb-btn"
                onClick={(event) => {
                  lightboxTriggerRef.current = event.currentTarget;
                  setLightboxImage(img);
                }}
              >
                <img src={img.src} alt={img.name} loading="lazy" />
                <span className="mono" style={{ fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {img.name}
                </span>
                {img.caption && <span style={{ fontSize: 10.5, color: 'var(--subtle)' }}>{img.caption}</span>}
              </button>
            ))}
          </div>
        </section>
      )}

      {bundle.testReport && (
        <section className="wb-deliv-card" data-testid="wb-deliv-test-report">
          <div className="wb-row" style={{ justifyContent: 'space-between' }}>
            <strong>验证结论与测试报告</strong>
            <span
              className="wb-pill"
              data-tone={
                bundle.testReport.status === 'passed'
                  ? 'done'
                  : bundle.testReport.status === 'failed'
                    ? 'blocked'
                    : 'wait'
              }
            >
              {bundle.testReport.status === 'passed'
                ? '全部通过'
                : bundle.testReport.status === 'failed'
                  ? '存在失败'
                  : '待核实'}
            </span>
          </div>
          <div className="wb-row" style={{ fontSize: 12, color: 'var(--muted)' }}>
            {bundle.testReport.command && <code className="mono">{bundle.testReport.command}</code>}
            {bundle.testReport.total != null && (
              <span className="mono">
                通过 {bundle.testReport.passed ?? 0} · 失败 {bundle.testReport.failed ?? 0} · 共 {bundle.testReport.total}
              </span>
            )}
            {bundle.testReport.durationMs != null && (
              <span className="mono">{(bundle.testReport.durationMs / 1000).toFixed(2)}s</span>
            )}
          </div>
          {onSwitchTab && (
            <div>
              <button type="button" className="wb-btn wb-btn-sm" onClick={() => onSwitchTab('terminal')}>
                查看完整验证输出 →
              </button>
            </div>
          )}
        </section>
      )}

      {bundle.documents.length > 0 && (
        <section className="wb-deliv-card" data-testid="wb-deliv-docs">
          <strong>文档与构建产物（{bundle.documents.length}）</strong>
          {bundle.documents.map((doc) => (
            <div key={doc.id} className="wb-row" style={{ justifyContent: 'space-between', fontSize: 12 }}>
              <div style={{ minWidth: 0, flex: 1 }}>
                <div className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {doc.path}
                </div>
                {doc.meta && <div style={{ fontSize: 11, color: 'var(--subtle)' }}>{doc.meta}</div>}
              </div>
              <div className="wb-row" style={{ gap: 6, flex: 'none' }}>
                {doc.url && (
                  <a className="wb-btn wb-btn-sm" href={doc.url} target="_blank" rel="noopener noreferrer">
                    打开
                  </a>
                )}
                <button
                  type="button"
                  className="wb-btn wb-btn-sm"
                  onClick={() => copyText(doc.path, () => markCopied(doc.id))}
                >
                  {copiedId === doc.id ? '已复制' : '复制路径'}
                </button>
              </div>
            </div>
          ))}
        </section>
      )}

      {bundle.modifiedFiles.length > 0 && (
        <section className="wb-deliv-card" data-testid="wb-deliv-files">
          <div className="wb-row" style={{ justifyContent: 'space-between' }}>
            <strong>变更文件清单（{bundle.modifiedFiles.length}）</strong>
            {onSwitchTab && (
              <button type="button" className="wb-btn wb-btn-sm" onClick={() => onSwitchTab('diff')}>
                查看 Diff →
              </button>
            )}
          </div>
          {bundle.modifiedFiles.map((file) => (
            <div key={file.path} className="wb-row" style={{ justifyContent: 'space-between', fontSize: 12 }}>
              <div className="wb-row" style={{ gap: 6, minWidth: 0, flex: 1 }}>
                <span className="wb-pill no-dot" data-tone={file.status === 'A' ? 'done' : file.status === 'D' ? 'blocked' : 'active'} style={{ padding: '0 5px', fontSize: 10.5 }}>
                  {file.status}
                </span>
                <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {file.path}
                </span>
              </div>
              <span className="mono" style={{ fontSize: 11.5 }}>
                <span style={{ color: 'var(--diff-add-text)' }}>+{file.additions}</span>{' '}
                <span style={{ color: 'var(--diff-del-text)' }}>-{file.deletions}</span>
              </span>
            </div>
          ))}
        </section>
      )}

      {lightboxImage && (
        <div
          className="wb-modal-mask"
          role="dialog"
          aria-modal="true"
          aria-label={`图片预览 ${lightboxImage.name}`}
          onClick={closeLightbox}
        >
          <div className="wb-modal-box" onClick={(event) => event.stopPropagation()}>
            <div className="wb-row" style={{ justifyContent: 'space-between' }}>
              <strong className="mono">{lightboxImage.name}</strong>
              <button type="button" className="wb-btn wb-btn-sm" onClick={closeLightbox}>
                关闭 (Esc)
              </button>
            </div>
            <img className="wb-lightbox-img" src={lightboxImage.src} alt={lightboxImage.name} />
          </div>
        </div>
      )}
    </div>
  );
});
