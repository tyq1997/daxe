import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactElement } from 'react';
import {
  STUDIO_ANNOTATION_SEVERITY_LABELS,
  STUDIO_ANNOTATION_STATUS_LABELS,
  type ElementSelectionPayload,
  type StudioAnnotationRecord,
  type StudioAnnotationSeverity,
  type StudioAnnotationStatus,
} from './contracts.ts';
import { StudioMousePointerIcon } from './StudioIcons.tsx';

export interface StudioAnnotationsPanelProps {
  annotations: readonly StudioAnnotationRecord[];
  pendingElement: ElementSelectionPayload | null;
  sessionId?: string | null;
  busy?: boolean;
  onCancelPending: () => void;
  onCreateAnnotation: (input: {
    comment: string;
    severity: StudioAnnotationSeverity;
    element: ElementSelectionPayload;
  }) => Promise<void> | void;
  onUpdateStatus: (annotationId: string, status: StudioAnnotationStatus) => Promise<void> | void;
  onDeleteAnnotation: (annotationId: string) => Promise<void> | void;
  /** 批量删除多条选中的批注（无需二次确认）。 */
  onDeleteBatch?: (annotationIds: readonly string[]) => Promise<void> | void;
  onHighlightElement: (selector: string, annotationId?: string) => void;
  onSendToChat: (annotation: StudioAnnotationRecord) => void;
  /** 批量发送多条选中批注到当前焦点会话。 */
  onSendBatchToChat?: (annotations: readonly StudioAnnotationRecord[]) => void;
  /** 当前焦点会话名称提示（双会话模式下让用户明确知道发往哪个会话）。 */
  focusTargetLabel?: string;
  onClose: () => void;
}

type StatusFilter = 'all' | StudioAnnotationStatus;

interface FloatingRect {
  right: number;
  top: number;
  width: number;
  height: number;
}

const FLOAT_STORAGE_KEY = 'daex.studio.annotations.float';
const DEFAULT_FLOAT_RECT: FloatingRect = { right: 18, top: 132, width: 324, height: 460 };
const MIN_FLOAT_WIDTH = 264;
const MAX_FLOAT_WIDTH = 680;
const MIN_FLOAT_HEIGHT = 240;
const MAX_FLOAT_HEIGHT = 820;

function readSavedFloatRect(): FloatingRect {
  try {
    const raw = globalThis.localStorage?.getItem(FLOAT_STORAGE_KEY);
    if (!raw) return DEFAULT_FLOAT_RECT;
    const parsed = JSON.parse(raw) as Partial<FloatingRect>;
    return {
      right: typeof parsed.right === 'number' && Number.isFinite(parsed.right) ? Math.max(0, parsed.right) : DEFAULT_FLOAT_RECT.right,
      top: typeof parsed.top === 'number' && Number.isFinite(parsed.top) ? Math.max(0, parsed.top) : DEFAULT_FLOAT_RECT.top,
      width:
        typeof parsed.width === 'number' && Number.isFinite(parsed.width)
          ? Math.min(MAX_FLOAT_WIDTH, Math.max(MIN_FLOAT_WIDTH, parsed.width))
          : DEFAULT_FLOAT_RECT.width,
      height:
        typeof parsed.height === 'number' && Number.isFinite(parsed.height)
          ? Math.min(MAX_FLOAT_HEIGHT, Math.max(MIN_FLOAT_HEIGHT, parsed.height))
          : DEFAULT_FLOAT_RECT.height,
    };
  } catch {
    return DEFAULT_FLOAT_RECT;
  }
}

function saveFloatRect(rect: FloatingRect): void {
  try {
    globalThis.localStorage?.setItem(FLOAT_STORAGE_KEY, JSON.stringify(rect));
  } catch {
    /* ignore */
  }
}

function shortFile(filePath: string): string {
  const norm = filePath.replace(/\\/g, '/');
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

function elementLocationSummary(el: ElementSelectionPayload): string {
  const comp = el.componentName || `<${el.tagName}>`;
  if (el.source?.file) {
    return `${comp} · ${shortFile(el.source.file)}:${el.source.line}`;
  }
  return `${comp} · ${el.elementPath}`;
}

/**
 * 多点批注队列悬浮窗（可拖动、可最小化、可调整大小，完全不压缩右侧预览范围）：
 * - 在 `annotate` 模式下点击页面元素后自动展开，支持输入修改意见、选择严重级别并落库；
 * - 展示待修/处理中/已解决批注清单与状态徽章，支持定位高亮、状态流转与一键发给左侧 AI 对话。
 */
export function StudioAnnotationsPanel({
  annotations,
  pendingElement,
  sessionId,
  busy = false,
  onCancelPending,
  onCreateAnnotation,
  onUpdateStatus,
  onDeleteAnnotation,
  onDeleteBatch,
  onHighlightElement,
  onSendToChat,
  onSendBatchToChat,
  focusTargetLabel,
  onClose,
}: StudioAnnotationsPanelProps): ReactElement {
  const [filter, setFilter] = useState<StatusFilter>('all');
  const [comment, setComment] = useState('');
  const [severity, setSeverity] = useState<StudioAnnotationSeverity>('issue');
  const [submitting, setSubmitting] = useState(false);
  const [minimized, setMinimized] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [rect, setRect] = useState<FloatingRect>(() => readSavedFloatRect());
  const [interacting, setInteracting] = useState<'drag' | 'resize' | null>(null);

  const panelRef = useRef<HTMLElement | null>(null);
  const rectRef = useRef<FloatingRect>(rect);
  rectRef.current = rect;

  // 在「批注」模式点击了新元素时，若悬浮窗处于最小化态则自动展开以便填写意见
  useEffect(() => {
    if (pendingElement) setMinimized(false);
  }, [pendingElement]);

  // 删除批注时自动清理已失效的勾选 ID
  useEffect(() => {
    const valid = new Set(annotations.map((a) => a.id));
    setSelectedIds((prev) => {
      const next = prev.filter((id) => valid.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [annotations]);

  const clampRectToViewport = useCallback((candidate: FloatingRect, isMinimized: boolean): FloatingRect => {
    const viewW =
      (typeof window !== 'undefined' && window.innerWidth) ||
      (typeof document !== 'undefined' && document.documentElement?.clientWidth) ||
      1280;
    const viewH =
      (typeof window !== 'undefined' && window.innerHeight) ||
      (typeof document !== 'undefined' && document.documentElement?.clientHeight) ||
      800;
    const maxW = Math.max(MIN_FLOAT_WIDTH, Math.min(MAX_FLOAT_WIDTH, viewW - 16));
    const maxH = Math.max(MIN_FLOAT_HEIGHT, Math.min(MAX_FLOAT_HEIGHT, viewH - 16));
    const width = Math.min(maxW, Math.max(MIN_FLOAT_WIDTH, Math.round(candidate.width)));
    const height = Math.min(maxH, Math.max(MIN_FLOAT_HEIGHT, Math.round(candidate.height)));
    const effW = isMinimized ? Math.min(width, 236) : width;
    const effH = isMinimized ? 40 : height;
    const maxRight = Math.max(8, viewW - effW - 8);
    const maxTop = Math.max(8, viewH - effH - 8);
    return {
      right: Math.min(maxRight, Math.max(8, Math.round(candidate.right))),
      top: Math.min(maxTop, Math.max(8, Math.round(candidate.top))),
      width,
      height,
    };
  }, []);

  // 窗口尺寸变化时自动夹紧到视口内，防止悬浮窗跑出软件边界
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => {
      setRect((prev) => {
        const next = clampRectToViewport(prev, minimized);
        rectRef.current = next;
        return next;
      });
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [clampRectToViewport, minimized]);

  const startDrag = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      if (event.button !== 0) return;
      if ((event.target as HTMLElement).closest('button, input, select, textarea, a')) return;
      event.preventDefault();
      const startX = event.clientX;
      const startY = event.clientY;
      const startRect = rectRef.current;
      setInteracting('drag');

      const onMove = (moveEvent: MouseEvent) => {
        const dx = moveEvent.clientX - startX;
        const dy = moveEvent.clientY - startY;
        const next = clampRectToViewport(
          {
            ...startRect,
            right: startRect.right - dx,
            top: startRect.top + dy,
          },
          minimized,
        );
        rectRef.current = next;
        setRect(next);
      };

      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        setInteracting(null);
        saveFloatRect(rectRef.current);
      };

      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    },
    [clampRectToViewport, minimized],
  );

  const startResize = useCallback(
    (edge: 'se' | 'sw') => (event: ReactMouseEvent<HTMLElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      const startX = event.clientX;
      const startY = event.clientY;
      const startRect = rectRef.current;
      setInteracting('resize');

      const onMove = (moveEvent: MouseEvent) => {
        const dx = moveEvent.clientX - startX;
        const dy = moveEvent.clientY - startY;
        const next =
          edge === 'sw'
            ? clampRectToViewport(
                {
                  ...startRect,
                  width: startRect.width - dx,
                  height: startRect.height + dy,
                },
                false,
              )
            : clampRectToViewport(
                {
                  ...startRect,
                  right: startRect.right - dx,
                  width: startRect.width + dx,
                  height: startRect.height + dy,
                },
                false,
              );
        rectRef.current = next;
        setRect(next);
      };

      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        setInteracting(null);
        saveFloatRect(rectRef.current);
      };

      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    },
    [clampRectToViewport],
  );

  const counts = {
    all: annotations.length,
    pending: annotations.filter((a) => a.status === 'pending').length,
    in_progress: annotations.filter((a) => a.status === 'in_progress').length,
    resolved: annotations.filter((a) => a.status === 'resolved').length,
    dismissed: annotations.filter((a) => a.status === 'dismissed').length,
  };

  const visible =
    filter === 'all' ? annotations : annotations.filter((a) => a.status === filter);
  const selectedSet = new Set(selectedIds);
  const selectedVisible = visible.filter((item) => selectedSet.has(item.id));
  const allVisibleSelected = visible.length > 0 && selectedVisible.length === visible.length;

  const toggleSelectOne = (id: string): void => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const toggleSelectAllVisible = (): void => {
    if (allVisibleSelected) {
      const visibleIds = new Set(visible.map((item) => item.id));
      setSelectedIds((prev) => prev.filter((id) => !visibleIds.has(id)));
    } else {
      const next = new Set(selectedIds);
      for (const item of visible) next.add(item.id);
      setSelectedIds([...next]);
    }
  };

  const handleBatchSend = (): void => {
    const targets = annotations.filter((item) => selectedSet.has(item.id));
    if (targets.length === 0) return;
    if (onSendBatchToChat) {
      onSendBatchToChat(targets);
    } else if (targets[0]) {
      onSendToChat(targets[0]);
    }
    setSelectedIds([]);
  };

  const handleBatchDelete = (): void => {
    if (selectedIds.length === 0) return;
    const ids = [...selectedIds];
    setSelectedIds([]);
    if (onDeleteBatch) {
      void onDeleteBatch(ids);
    } else {
      for (const id of ids) void onDeleteAnnotation(id);
    }
  };

  const handleSubmit = async (): Promise<void> => {
    const trimmed = comment.trim();
    if (!pendingElement || !trimmed || submitting) return;
    setSubmitting(true);
    try {
      await onCreateAnnotation({
        comment: trimmed,
        severity,
        element: pendingElement,
      });
      setComment('');
      setSeverity('issue');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      {/* 拖动或缩放期间盖一层透明捕获遮罩，防止底层跨源 iframe 吞掉 mousemove/mouseup */}
      {interacting && (
        <div
          className={`st-annotations-drag-shield is-${interacting}`}
          data-testid="studio-annotations-drag-shield"
          aria-hidden="true"
        />
      )}
      <aside
        ref={panelRef}
        className={`st-annotations-panel st-annotations-panel--floating${minimized ? ' is-minimized' : ''}${interacting ? ' is-interacting' : ''}`}
        style={{
          right: `${rect.right}px`,
          top: `${rect.top}px`,
          width: minimized ? 'auto' : `${rect.width}px`,
          ...(minimized ? {} : { height: `${rect.height}px` }),
        }}
        data-testid="studio-annotations-panel"
        data-minimized={String(minimized)}
        aria-label="页面批注队列"
      >
        <header
          className="st-annotations-panel__head"
          data-testid="studio-annotations-drag-handle"
          title="按住可在整个软件窗口中自由拖动（双击最小化）"
          onMouseDown={startDrag}
          onDoubleClick={() => setMinimized((v) => !v)}
        >
          <div className="st-annotations-panel__title">
            <span className="st-annotations-panel__grip" aria-hidden="true">⋮⋮</span>
            <span className="st-annotations-panel__dot" aria-hidden="true" />
            <strong>批注队列</strong>
            <span className="st-badge st-badge--warn" data-testid="studio-annotations-pending-count">
              待处理 {counts.pending}
            </span>
          </div>
          <div className="st-annotations-panel__head-actions">
            <button
              type="button"
              className="st-btn st-btn--ghost st-btn--xs"
              data-testid="studio-annotations-minimize"
              onClick={() => setMinimized((v) => !v)}
              title={minimized ? '展开批注队列' : '最小化批注队列'}
              aria-label={minimized ? '展开批注队列' : '最小化批注队列'}
            >
              {minimized ? '▢' : '−'}
            </button>
            <button
              type="button"
              className="st-btn st-btn--ghost st-btn--xs"
              data-testid="studio-annotations-close"
              onClick={onClose}
              title="关闭批注队列"
              aria-label="关闭批注队列"
            >
              ×
            </button>
          </div>
        </header>

        {!minimized && (
          <>
            {/* 待提交批注表单（annotate 模式点击元素后弹出） */}
            {pendingElement && (
              <div className="st-annotation-composer" data-testid="studio-annotation-composer">
                <div className="st-annotation-composer__target">
                  <span className="st-badge st-badge--cursor">
                    <StudioMousePointerIcon size={11} />
                    <span>选中元素</span>
                  </span>
                  <code className="mono" title={elementLocationSummary(pendingElement)}>
                    {elementLocationSummary(pendingElement)}
                  </code>
                </div>
                {pendingElement.screenshotDataUrl && (
                  <img
                    src={pendingElement.screenshotDataUrl}
                    alt="选中元素局部截图"
                    className="st-annotation-thumb"
                    data-testid="studio-annotation-composer-thumb"
                  />
                )}
                <textarea
                  className="st-chat__textarea"
                  data-testid="studio-annotation-comment-input"
                  rows={3}
                  value={comment}
                  placeholder="写下此处需要修改的问题或视觉建议…"
                  onChange={(e) => setComment(e.target.value)}
                />
                <div className="st-annotation-composer__foot">
                  <select
                    className="st-select st-select--xs"
                    data-testid="studio-annotation-severity-select"
                    aria-label="批注级别"
                    value={severity}
                    onChange={(e) => setSeverity(e.target.value as StudioAnnotationSeverity)}
                  >
                    <option value="issue">问题</option>
                    <option value="suggestion">建议</option>
                    <option value="blocker">阻塞</option>
                    <option value="info">提示</option>
                  </select>
                  <div className="st-annotation-composer__btns">
                    <button
                      type="button"
                      className="st-btn st-btn--ghost st-btn--xs"
                      onClick={onCancelPending}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="st-btn st-btn--primary st-btn--xs"
                      data-testid="studio-annotation-submit"
                      disabled={!comment.trim() || submitting || busy}
                      onClick={() => void handleSubmit()}
                    >
                      {submitting ? '保存中…' : '添加批注'}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* 状态筛选条 */}
            <div className="st-annotations-filter" role="tablist" aria-label="批注状态筛选">
              {(['all', 'pending', 'in_progress', 'resolved'] as const).map((status) => (
                <button
                  key={status}
                  type="button"
                  role="tab"
                  aria-selected={filter === status}
                  className={`st-annotations-filter__btn${filter === status ? ' is-active' : ''}`}
                  onClick={() => setFilter(status)}
                >
                  {status === 'all' ? '全部' : STUDIO_ANNOTATION_STATUS_LABELS[status]} ({counts[status]})
                </button>
              ))}
            </div>

            {/* 焦点目标提示 + 多选批量发给 AI 工具条 */}
            {(visible.length > 0 || focusTargetLabel) && (
              <div className="st-annotations-batch-bar" data-testid="studio-annotations-batch-bar">
                {visible.length > 0 && (
                  <label className="st-annotations-select-all">
                    <input
                      type="checkbox"
                      data-testid="studio-annotations-select-all"
                      checked={allVisibleSelected}
                      onChange={toggleSelectAllVisible}
                    />
                    <span>
                      {selectedIds.length > 0 ? `已选 ${selectedIds.length}` : '全选'}
                    </span>
                  </label>
                )}
                {focusTargetLabel && (
                  <span
                    className="st-annotations-target-pill"
                    data-testid="studio-annotations-focus-target"
                    title="点击「发给 AI」将直接插话发送到此焦点会话"
                  >
                    <i className="st-focus-dot" aria-hidden="true" />
                    <span>{focusTargetLabel}</span>
                  </span>
                )}
                {visible.length > 0 && (
                  <button
                    type="button"
                    className="st-btn st-btn--primary st-btn--xs st-annotations-batch-btn"
                    data-testid="studio-annotations-batch-send"
                    disabled={selectedIds.length === 0}
                    title="将选中的多条批注合并并直接插话发送到当前焦点会话"
                    onClick={handleBatchSend}
                  >
                    批量发给 AI{selectedIds.length > 0 ? ` (${selectedIds.length})` : ''}
                  </button>
                )}
              </div>
            )}

            {/* 批注列表 */}
            <div className="st-annotations-list" data-testid="studio-annotations-list">
              {visible.length === 0 ? (
                <div className="st-annotations-empty">
                  <p className="st-muted-xs">
                    {annotations.length === 0
                      ? '切换到顶部「批注」模式，点击右侧预览中的任意元素即可打点记录修改意见。'
                      : '当前筛选状态下暂无批注。'}
                  </p>
                </div>
              ) : (
                visible.map((item, idx) => {
                  const thumbSrc =
                    item.element.screenshotDataUrl ||
                    (item.screenshotAssetId && (item.sessionId || sessionId)
                      ? `/api/studio/sessions/${encodeURIComponent(item.sessionId || sessionId || '')}/screenshots/${encodeURIComponent(item.screenshotAssetId)}`
                      : undefined);
                  const checked = selectedSet.has(item.id);
                  return (
                    <article
                      key={item.id}
                      className={`st-annotation-card is-${item.status}${checked ? ' is-selected' : ''}`}
                      data-testid={`studio-annotation-card-${item.id}`}
                      data-status={item.status}
                    >
                      <div className="st-annotation-card__head">
                        <input
                          type="checkbox"
                          className="st-annotation-card__check"
                          data-testid={`studio-annotation-check-${item.id}`}
                          aria-label={`选择批注 ${idx + 1}`}
                          checked={checked}
                          onChange={() => toggleSelectOne(item.id)}
                        />
                        <span className={`st-annotation-pin-dot is-${item.status}`}>{idx + 1}</span>
                        <span className={`st-badge st-badge--status-${item.status}`}>
                          {STUDIO_ANNOTATION_STATUS_LABELS[item.status]}
                        </span>
                        <span className="st-badge st-badge--muted">
                          {STUDIO_ANNOTATION_SEVERITY_LABELS[item.severity]}
                        </span>
                        <span className="st-muted-xs mono">{item.route}</span>
                      </div>

                      <button
                        type="button"
                        className="st-annotation-card__loc mono"
                        title="在右侧预览中定位并高亮该元素"
                        onClick={() => onHighlightElement(item.element.elementPath, item.id)}
                      >
                        <StudioMousePointerIcon size={11} />
                        <span>{elementLocationSummary(item.element)}</span>
                      </button>

                      <p className="st-annotation-card__comment">{item.comment}</p>

                      {thumbSrc && (
                        <img
                          src={thumbSrc}
                          alt="批注元素局部截图"
                          className="st-annotation-thumb"
                        />
                      )}

                      <div className="st-annotation-card__actions">
                        <button
                          type="button"
                          className="st-btn st-btn--secondary st-btn--xs"
                          data-testid={`studio-annotation-send-${item.id}`}
                          title="直接插话发送到当前焦点会话"
                          onClick={() => onSendToChat(item)}
                        >
                          发给 AI
                        </button>
                        {item.status === 'pending' && (
                          <button
                            type="button"
                            className="st-btn st-btn--ghost st-btn--xs"
                            data-testid={`studio-annotation-progress-${item.id}`}
                            onClick={() => void onUpdateStatus(item.id, 'in_progress')}
                          >
                            开始处理
                          </button>
                        )}
                        {item.status !== 'resolved' ? (
                          <button
                            type="button"
                            className="st-btn st-btn--ghost st-btn--xs"
                            data-testid={`studio-annotation-resolve-${item.id}`}
                            onClick={() => void onUpdateStatus(item.id, 'resolved')}
                          >
                            标为已解决
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="st-btn st-btn--ghost st-btn--xs"
                            onClick={() => void onUpdateStatus(item.id, 'pending')}
                          >
                            重开
                          </button>
                        )}
                        {item.status !== 'dismissed' && (
                          <button
                            type="button"
                            className="st-btn st-btn--ghost st-btn--xs"
                            onClick={() => void onUpdateStatus(item.id, 'dismissed')}
                          >
                            忽略
                          </button>
                        )}
                        <button
                          type="button"
                          className="st-btn st-btn--ghost st-btn--xs"
                          data-testid={`studio-annotation-delete-${item.id}`}
                          aria-label="删除批注"
                          onClick={() => void onDeleteAnnotation(item.id)}
                        >
                          删除
                        </button>
                      </div>
                    </article>
                  );
                })
              )}
            </div>

            {visible.length > 0 && (
              <footer className="st-annotations-footer" data-testid="studio-annotations-footer">
                <button
                  type="button"
                  className="st-btn st-btn--danger-ghost st-btn--xs"
                  data-testid="studio-annotations-batch-delete"
                  disabled={selectedIds.length === 0 || busy}
                  title="直接删除已勾选的批注（无需二次确认）"
                  onClick={handleBatchDelete}
                >
                  删除{selectedIds.length > 0 ? ` (${selectedIds.length})` : ''}
                </button>
              </footer>
            )}

            {/* 左下角 & 右下角缩放手柄（左右靠边停靠时都能顺手缩放） */}
            <div
              className="st-annotations-resize st-annotations-resize--sw"
              data-testid="studio-annotations-resize-sw"
              title="拖动左下角调整大小"
              onMouseDown={startResize('sw')}
            />
            <div
              className="st-annotations-resize st-annotations-resize--se"
              data-testid="studio-annotations-resize-se"
              title="拖动右下角调整大小"
              onMouseDown={startResize('se')}
            />
          </>
        )}
      </aside>
    </>
  );
}
