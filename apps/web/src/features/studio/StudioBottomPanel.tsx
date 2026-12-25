import { useCallback, useMemo, useState, type MouseEvent as ReactMouseEvent, type ReactElement } from 'react';
import type {
  StudioArtifactPreview,
  StudioBuildState,
  StudioDiagnostic,
  StudioLogEntry,
} from './contracts.ts';
import type { StudioBottomTab } from './wizard-model.ts';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function formatDuration(ms: number | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
}

export interface StudioBottomPanelProps {
  open: boolean;
  height: number;
  activeTab: StudioBottomTab;
  logs: readonly StudioLogEntry[];
  diagnostics: readonly StudioDiagnostic[];
  onToggleOpen: () => void;
  onTabChange: (tab: StudioBottomTab) => void;
  onHeightChange: (nextHeight: number) => void;
  onClearLogs: (category: 'runtime' | 'build') => void;
  onSendDiagnosticToChat?: (diagnostic: StudioDiagnostic) => void;
  /** TAN-11270：最近一次构建状态（状态/耗时/产物目录/主要文件体积）。 */
  build?: StudioBuildState | null;
  artifactPreview?: StudioArtifactPreview | null;
  artifactBusy?: boolean;
  onOpenArtifactDir?: () => void;
  onStartArtifactPreview?: () => void;
  onStopArtifactPreview?: () => void;
}

function formatLogTime(ts: string): string {
  try {
    return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
  } catch {
    return '';
  }
}

/**
 * 底部可折叠运行日志 / 构建日志 / 错误问题面板：
 * - 支持上边缘拖拽调高与一键折叠；
 * - 错误问题列表展示来源（编译 / TypeScript / 打包 / 运行时 / 控制台 / 网络）与行列号，并支持一键填入左侧 AI 对话修复。
 */
export function StudioBottomPanel({
  open,
  height,
  activeTab,
  logs,
  diagnostics,
  onToggleOpen,
  onTabChange,
  onHeightChange,
  onClearLogs,
  onSendDiagnosticToChat,
  build = null,
  artifactPreview = null,
  artifactBusy = false,
  onOpenArtifactDir,
  onStartArtifactPreview,
  onStopArtifactPreview,
}: StudioBottomPanelProps): ReactElement {
  const [filterText, setFilterText] = useState('');

  const runtimeLogs = useMemo(() => logs.filter((item) => item.category === 'runtime'), [logs]);
  const buildLogs = useMemo(() => logs.filter((item) => item.category === 'build'), [logs]);
  const errorCount = useMemo(
    () => diagnostics.filter((item) => item.severity === 'error').length,
    [diagnostics],
  );

  const visibleLogs = useMemo(() => {
    const source = activeTab === 'build' ? buildLogs : runtimeLogs;
    const q = filterText.trim().toLowerCase();
    if (!q) return source;
    return source.filter((item) => item.line.toLowerCase().includes(q));
  }, [activeTab, buildLogs, runtimeLogs, filterText]);

  const startVerticalResize = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      event.preventDefault();
      const startY = event.clientY;
      const startHeight = height;
      const onMove = (moveEvent: MouseEvent): void => {
        const delta = startY - moveEvent.clientY;
        onHeightChange(Math.min(480, Math.max(140, Math.round(startHeight + delta))));
      };
      const onUp = (): void => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    },
    [height, onHeightChange],
  );

  if (!open) {
    return (
      <div className="st-bottom st-bottom--collapsed" data-testid="studio-bottom-panel" data-open="false">
        <div className="st-bottom__bar">
          <div className="st-bottom__tabs" role="tablist" aria-label="底部面板标签">
            <button
              type="button"
              role="tab"
              aria-selected={false}
              className="st-bottom__tab"
              onClick={() => {
                onTabChange('runtime');
                onToggleOpen();
              }}
            >
              运行日志 ({runtimeLogs.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={false}
              className="st-bottom__tab"
              onClick={() => {
                onTabChange('build');
                onToggleOpen();
              }}
            >
              构建日志 ({buildLogs.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={false}
              className={`st-bottom__tab${errorCount > 0 ? ' is-error' : ''}`}
              onClick={() => {
                onTabChange('problems');
                onToggleOpen();
              }}
            >
              错误问题 ({diagnostics.length})
            </button>
          </div>
          <button
            type="button"
            className="st-btn st-btn--ghost st-btn--xs"
            data-testid="studio-bottom-toggle"
            onClick={onToggleOpen}
          >
            展开面板 ▴
          </button>
        </div>
      </div>
    );
  }

  return (
    <section
      className="st-bottom st-bottom--open"
      style={{ height: `${height}px` }}
      data-testid="studio-bottom-panel"
      data-open="true"
      aria-label="运行日志与诊断面板"
    >
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="调整底部面板高度"
        className="st-resizer st-resizer--h"
        onMouseDown={startVerticalResize}
      />
      <div className="st-bottom__bar">
        <div className="st-bottom__tabs" role="tablist" aria-label="底部面板标签">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'runtime'}
            data-testid="studio-bottom-tab-runtime"
            className={`st-bottom__tab${activeTab === 'runtime' ? ' is-active' : ''}`}
            onClick={() => onTabChange('runtime')}
          >
            运行日志 ({runtimeLogs.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'build'}
            data-testid="studio-bottom-tab-build"
            className={`st-bottom__tab${activeTab === 'build' ? ' is-active' : ''}`}
            onClick={() => onTabChange('build')}
          >
            构建日志 ({buildLogs.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'problems'}
            data-testid="studio-bottom-tab-problems"
            className={`st-bottom__tab${activeTab === 'problems' ? ' is-active' : ''}${errorCount > 0 ? ' is-error' : ''}`}
            onClick={() => onTabChange('problems')}
          >
            错误问题 ({diagnostics.length})
          </button>
        </div>

        <div className="st-bottom__actions">
          {activeTab !== 'problems' && (
            <>
              <input
                type="search"
                className="st-input st-input--xs"
                placeholder="过滤日志…"
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
                aria-label="过滤日志"
              />
              <button
                type="button"
                className="st-btn st-btn--ghost st-btn--xs"
                onClick={() => onClearLogs(activeTab)}
              >
                清空
              </button>
            </>
          )}
          <button
            type="button"
            className="st-btn st-btn--ghost st-btn--xs"
            data-testid="studio-bottom-toggle"
            onClick={onToggleOpen}
          >
            折叠 ▾
          </button>
        </div>
      </div>

      <div className="st-bottom__body">
        {activeTab === 'build' && (
          <div
            className="st-build-summary"
            data-testid="studio-build-summary"
            data-status={build?.status ?? 'idle'}
          >
            {!build ? (
              <span className="st-muted-xs">
                尚无构建记录。点击工作台顶部「构建」或「构建 / 预览产物」执行 vite build。
              </span>
            ) : (
              <>
                <div className="st-build-summary__row">
                  <span
                    className={`st-build-status is-${build.status}`}
                    data-testid="studio-build-status"
                  >
                    {build.status === 'building'
                      ? '构建中…'
                      : build.status === 'success'
                        ? '构建成功'
                        : build.status === 'error'
                          ? '构建失败'
                          : '未构建'}
                  </span>
                  <span>
                    耗时{' '}
                    <strong className="mono" data-testid="studio-build-duration">
                      {formatDuration(build.durationMs ?? build.result?.durationMs)}
                    </strong>
                  </span>
                  {build.result?.outputDir && (
                    <span>
                      产物目录{' '}
                      <code className="mono" data-testid="studio-build-output-dir">
                        {build.result.outputDir}
                      </code>
                    </span>
                  )}
                  <span data-testid="studio-build-total">
                    产物 {build.result?.artifacts.length ?? 0} 个 ·{' '}
                    {formatBytes(
                      (build.result?.artifacts ?? []).reduce((sum, item) => sum + item.sizeBytes, 0),
                    )}
                  </span>
                  <span className="st-build-summary__actions">
                    {build.status === 'success' && onOpenArtifactDir && (
                      <button
                        type="button"
                        className="st-btn st-btn--ghost st-btn--xs"
                        data-testid="studio-build-open-dir"
                        onClick={onOpenArtifactDir}
                      >
                        打开产物目录
                      </button>
                    )}
                    {build.status === 'success' &&
                      (artifactPreview ? (
                        <button
                          type="button"
                          className="st-btn st-btn--secondary st-btn--xs"
                          data-testid="studio-build-stop-preview"
                          disabled={artifactBusy}
                          onClick={onStopArtifactPreview}
                        >
                          停止产物预览
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="st-btn st-btn--primary st-btn--xs"
                          data-testid="studio-build-start-preview"
                          disabled={artifactBusy}
                          onClick={onStartArtifactPreview}
                        >
                          启动产物预览
                        </button>
                      ))}
                  </span>
                </div>
                {build.status === 'error' && (
                  <p className="st-build-summary__error" role="alert" data-testid="studio-build-error">
                    构建失败：{build.error || build.result?.diagnostics[0]?.message || '请查看构建日志定位报错'}
                  </p>
                )}
                {artifactPreview && (
                  <p className="st-build-summary__preview" data-testid="studio-build-preview-url">
                    产物预览已启动（vite preview）：<code className="mono">{artifactPreview.url}</code>
                  </p>
                )}
                {build.result && build.result.artifacts.length > 0 && (
                  <ul className="st-build-artifacts" data-testid="studio-build-artifacts">
                    {[...build.result.artifacts]
                      .sort((a, b) => b.sizeBytes - a.sizeBytes)
                      .slice(0, 8)
                      .map((artifact) => (
                        <li key={artifact.path} data-testid={`studio-build-artifact-${artifact.path}`}>
                          <code className="mono st-build-artifact__path" title={artifact.path}>
                            {artifact.path}
                          </code>
                          <span className="mono st-build-artifact__size">
                            {formatBytes(artifact.sizeBytes)}
                          </span>
                        </li>
                      ))}
                  </ul>
                )}
                {build.status === 'error' && build.result?.diagnostics && build.result.diagnostics.length > 0 && (
                  <ul className="st-build-diagnostics" data-testid="studio-build-diagnostics">
                    {build.result.diagnostics.slice(0, 5).map((diag) => (
                      <li key={diag.id} className="mono">
                        {diag.file ? `${diag.file}${diag.line ? `:${diag.line}` : ''} ` : ''}
                        {diag.message}
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </div>
        )}
        {activeTab === 'problems' ? (
          diagnostics.length === 0 ? (
            <div className="st-bottom__empty" data-testid="studio-problems-empty">
              当前未发现编译、TypeScript 或页面运行报错。
            </div>
          ) : (
            <ul className="st-problem-list" data-testid="studio-problems-list">
              {diagnostics.map((diag) => (
                <li
                  key={diag.id}
                  className={`st-problem-item is-${diag.severity}`}
                  data-testid={`studio-problem-${diag.id}`}
                >
                  <div className="st-problem-item__head">
                    <span className={`st-severity-dot is-${diag.severity}`} aria-hidden="true" />
                    <span className="st-badge">{diag.source}</span>
                    {diag.file && (
                      <code className="st-problem-item__loc mono">
                        {diag.file}
                        {diag.line ? `:${diag.line}` : ''}
                        {diag.column ? `:${diag.column}` : ''}
                      </code>
                    )}
                    {diag.count > 1 && <span className="st-badge st-badge--muted">×{diag.count}</span>}
                    <span className="st-problem-item__time mono">{formatLogTime(diag.timestamp)}</span>
                    {onSendDiagnosticToChat && (
                      <button
                        type="button"
                        className="st-btn st-btn--secondary st-btn--xs"
                        data-testid={`studio-problem-fix-${diag.id}`}
                        onClick={() => onSendDiagnosticToChat(diag)}
                      >
                        一键发给 AI 修复
                      </button>
                    )}
                  </div>
                  <p className="st-problem-item__msg mono">{diag.message}</p>
                </li>
              ))}
            </ul>
          )
        ) : visibleLogs.length === 0 ? (
          <div className="st-bottom__empty">
            {activeTab === 'build'
              ? '尚无构建日志，执行项目构建后将在此实时流式输出。'
              : '尚无运行日志，启动预览服务后将在此显示 dev server 与代理输出。'}
          </div>
        ) : (
          <div className="st-log-stream mono" role="log" data-testid={`studio-log-stream-${activeTab}`}>
            {visibleLogs.map((entry) => (
              <div key={entry.id} className={`st-log-line is-${entry.stream}`}>
                <span className="st-log-line__time">{formatLogTime(entry.timestamp)}</span>
                <span className="st-log-line__svc">[{entry.serviceId}]</span>
                <span className="st-log-line__text">{entry.line}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
