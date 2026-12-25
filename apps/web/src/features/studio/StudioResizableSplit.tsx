import {
  useCallback,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import { clampPercentage, type StudioSplitDirection } from './wizard-model.ts';

export interface HorizontalResizeHandleProps {
  label: string;
  currentPercent: number;
  minPercent: number;
  maxPercent: number;
  onPercentChange: (nextPercent: number) => void;
  onDragStateChange?: (dragging: boolean) => void;
  onReset?: () => void;
  containerRef: { current: HTMLElement | null };
  testId?: string;
}

/**
 * 可拖拽 + 键盘可访问的水平分栏把手：
 * - 基于 `startX` 与 `startPercent` 全程累计计算目标宽度，杜绝单帧增量与 React 闭包陈旧值冲突；
 * - 拖拽期间通知父容器挂载遮罩/禁指针事件，防止跨源 `<iframe>` 吞掉 mousemove；
 * - 双击复位默认比例；支持左右方向键步进微调。
 */
export function HorizontalResizeHandle({
  label,
  currentPercent,
  minPercent,
  maxPercent,
  onPercentChange,
  onDragStateChange,
  onReset,
  containerRef,
  testId,
}: HorizontalResizeHandleProps): ReactElement {
  const [dragging, setDragging] = useState(false);
  const currentPercentRef = useRef(currentPercent);
  currentPercentRef.current = currentPercent;
  const onPercentChangeRef = useRef(onPercentChange);
  onPercentChangeRef.current = onPercentChange;

  const handleMouseDown = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      event.preventDefault();
      const container = containerRef.current;
      const totalWidth = container?.getBoundingClientRect().width || 1000;
      const startX = event.clientX;
      const startPercent = currentPercentRef.current;
      setDragging(true);
      onDragStateChange?.(true);

      const onMove = (moveEvent: MouseEvent): void => {
        if (totalWidth <= 0) return;
        const totalDx = moveEvent.clientX - startX;
        const nextPercent = clampPercentage(
          startPercent + (totalDx / totalWidth) * 100,
          minPercent,
          maxPercent,
        );
        onPercentChangeRef.current(nextPercent);
      };

      const onUp = (upEvent: MouseEvent): void => {
        if (totalWidth > 0) {
          const totalDx = upEvent.clientX - startX;
          const finalPercent = clampPercentage(
            startPercent + (totalDx / totalWidth) * 100,
            minPercent,
            maxPercent,
          );
          onPercentChangeRef.current(finalPercent);
        }
        setDragging(false);
        onDragStateChange?.(false);
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };

      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    },
    [containerRef, maxPercent, minPercent, onDragStateChange],
  );

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        onPercentChangeRef.current(clampPercentage(currentPercentRef.current - 2, minPercent, maxPercent));
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        onPercentChangeRef.current(clampPercentage(currentPercentRef.current + 2, minPercent, maxPercent));
      } else if (event.key === 'Home' && onReset) {
        event.preventDefault();
        onReset();
      }
    },
    [maxPercent, minPercent, onReset],
  );

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={label}
      data-testid={testId}
      className={`st-resizer st-resizer--v${dragging ? ' is-dragging' : ''}`}
      onMouseDown={handleMouseDown}
      onDoubleClick={onReset}
      onKeyDown={handleKeyDown}
      title="拖拽调整分栏宽度（双击复位）"
    />
  );
}

export interface VerticalResizeHandleProps {
  label: string;
  currentPercent: number;
  minPercent: number;
  maxPercent: number;
  onPercentChange: (nextPercent: number) => void;
  onDragStateChange?: (dragging: boolean) => void;
  onReset?: () => void;
  containerRef: { current: HTMLElement | null };
  testId?: string;
}

/**
 * 可拖拽 + 键盘可访问的上下双屏分栏把手（按容器高度比例计算）。
 */
export function VerticalResizeHandle({
  label,
  currentPercent,
  minPercent,
  maxPercent,
  onPercentChange,
  onDragStateChange,
  onReset,
  containerRef,
  testId,
}: VerticalResizeHandleProps): ReactElement {
  const [dragging, setDragging] = useState(false);
  const currentPercentRef = useRef(currentPercent);
  currentPercentRef.current = currentPercent;
  const onPercentChangeRef = useRef(onPercentChange);
  onPercentChangeRef.current = onPercentChange;

  const handleMouseDown = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      event.preventDefault();
      const container = containerRef.current;
      const totalHeight = container?.getBoundingClientRect().height || 800;
      const startY = event.clientY;
      const startPercent = currentPercentRef.current;
      setDragging(true);
      onDragStateChange?.(true);

      const onMove = (moveEvent: MouseEvent): void => {
        if (totalHeight <= 0) return;
        const totalDy = moveEvent.clientY - startY;
        const nextPercent = clampPercentage(
          startPercent + (totalDy / totalHeight) * 100,
          minPercent,
          maxPercent,
        );
        onPercentChangeRef.current(nextPercent);
      };

      const onUp = (upEvent: MouseEvent): void => {
        if (totalHeight > 0) {
          const totalDy = upEvent.clientY - startY;
          const finalPercent = clampPercentage(
            startPercent + (totalDy / totalHeight) * 100,
            minPercent,
            maxPercent,
          );
          onPercentChangeRef.current(finalPercent);
        }
        setDragging(false);
        onDragStateChange?.(false);
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };

      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    },
    [containerRef, maxPercent, minPercent, onDragStateChange],
  );

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        onPercentChangeRef.current(clampPercentage(currentPercentRef.current - 2, minPercent, maxPercent));
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        onPercentChangeRef.current(clampPercentage(currentPercentRef.current + 2, minPercent, maxPercent));
      } else if (event.key === 'Home' && onReset) {
        event.preventDefault();
        onReset();
      }
    },
    [maxPercent, minPercent, onReset],
  );

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation="horizontal"
      aria-label={label}
      data-testid={testId}
      className={`st-resizer st-resizer--h${dragging ? ' is-dragging' : ''}`}
      onMouseDown={handleMouseDown}
      onDoubleClick={onReset}
      onKeyDown={handleKeyDown}
      title="拖拽调整上下双屏高度（双击复位）"
    />
  );
}

export interface StudioSplitLayoutProps {
  mode: 'focus' | 'dev';
  /** 双屏排布方向：horizontal=左右双屏（默认），vertical=上下双屏（上预览 + 下对话）。 */
  direction?: StudioSplitDirection;
  leftTree?: ReactNode;
  treeCollapsed?: boolean;
  treePercent: number;
  onTreePercentChange: (next: number) => void;
  chatPane: ReactNode;
  chatCollapsed?: boolean;
  chatPercent: number;
  onChatPercentChange: (next: number) => void;
  verticalPreviewPercent?: number;
  onVerticalPreviewPercentChange?: (next: number) => void;
  rightPane: ReactNode;
  onDraggingChange?: (dragging: boolean) => void;
}

/**
 * Studio 主工作区可拖拽折叠分栏容器：
 * - 左右双屏（默认）：左 AI 对话 + 右实时预览（开发模式额外包含最左侧文件树）；
 * - 上下双屏：上实时预览 + 下 AI 对话（开发模式左侧保留文件树，右侧上下分栏）；
 * 任一辅助面板均支持一键折叠。
 */
export function StudioSplitLayout({
  mode,
  direction = 'horizontal',
  leftTree,
  treeCollapsed = false,
  treePercent,
  onTreePercentChange,
  chatPane,
  chatCollapsed = false,
  chatPercent,
  onChatPercentChange,
  verticalPreviewPercent = 58,
  onVerticalPreviewPercentChange,
  rightPane,
  onDraggingChange,
}: StudioSplitLayoutProps): ReactElement {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const vColRef = useRef<HTMLDivElement | null>(null);
  const [dragging, setDragging] = useState(false);

  const notifyDrag = useCallback(
    (next: boolean) => {
      setDragging(next);
      onDraggingChange?.(next);
    },
    [onDraggingChange],
  );

  const showTree = mode === 'dev' && !treeCollapsed && Boolean(leftTree);
  const showChat = !chatCollapsed;
  const chatMax = mode === 'dev' ? 52 : 70;
  const isVertical = direction === 'vertical';

  return (
    <div
      ref={containerRef}
      className={`st-split st-split--${mode}${isVertical ? ' st-split--vertical' : ''}${dragging ? ' is-dragging' : ''}`}
      data-testid="studio-split-layout"
      data-layout-mode={mode}
      data-split-direction={direction}
    >
      {showTree && (
        <>
          <aside
            className="st-pane st-pane--tree"
            style={{ width: `${clampPercentage(treePercent, 12, 32)}%` }}
            data-testid="studio-file-tree-pane"
            aria-label="项目文件树"
          >
            {leftTree}
          </aside>
          <HorizontalResizeHandle
            label="调整文件树宽度"
            containerRef={containerRef}
            testId="studio-resizer-tree"
            currentPercent={treePercent}
            minPercent={12}
            maxPercent={32}
            onDragStateChange={notifyDrag}
            onPercentChange={onTreePercentChange}
            onReset={() => onTreePercentChange(18)}
          />
        </>
      )}

      {isVertical ? (
        <div ref={vColRef} className="st-split__vcol">
          <section
            className={`st-pane st-pane--right${showChat ? ' st-pane--top-preview' : ''}`}
            style={showChat ? { height: `${clampPercentage(verticalPreviewPercent, 25, 78)}%` } : undefined}
            data-testid="studio-right-pane"
            aria-label="实时预览与代码区"
          >
            {rightPane}
          </section>
          {showChat && (
            <>
              <VerticalResizeHandle
                label="调整上下双屏高度"
                containerRef={vColRef}
                testId="studio-resizer-vertical"
                currentPercent={verticalPreviewPercent}
                minPercent={25}
                maxPercent={78}
                onDragStateChange={notifyDrag}
                onPercentChange={(next) => onVerticalPreviewPercentChange?.(next)}
                onReset={() => onVerticalPreviewPercentChange?.(58)}
              />
              <section
                className="st-pane st-pane--chat st-pane--bottom-chat"
                data-testid="studio-chat-pane"
                aria-label="AI 协作对话"
              >
                {chatPane}
              </section>
            </>
          )}
        </div>
      ) : (
        <>
          {showChat && (
            <>
              <section
                className="st-pane st-pane--chat"
                style={{ width: `${clampPercentage(chatPercent, 20, chatMax)}%` }}
                data-testid="studio-chat-pane"
                aria-label="AI 协作对话"
              >
                {chatPane}
              </section>
              <HorizontalResizeHandle
                label="调整 AI 对话栏宽度"
                containerRef={containerRef}
                testId="studio-resizer-chat"
                currentPercent={chatPercent}
                minPercent={20}
                maxPercent={chatMax}
                onDragStateChange={notifyDrag}
                onPercentChange={onChatPercentChange}
                onReset={() => onChatPercentChange(mode === 'dev' ? 30 : 36)}
              />
            </>
          )}

          <section
            className="st-pane st-pane--right"
            data-testid="studio-right-pane"
            aria-label="实时预览与代码区"
          >
            {rightPane}
          </section>
        </>
      )}
    </div>
  );
}
