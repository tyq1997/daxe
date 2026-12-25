import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from 'react';
import {
  STUDIO_PREVIEW_SANDBOX,
  postMessageToPreviewIframe,
  validatePreviewIframeTarget,
  verifyStudioPreviewMessage,
  type BridgeVerificationRejection,
  type StudioPreviewToHostMessage,
} from './bridge-security.ts';
import {
  RUNTIME_PHASE_LABELS,
  type InspectorMode,
  type PreviewKind,
  type PreviewTarget,
  type PreviewViewportPreset,
  type RuntimePhase,
  type StudioAnnotationStatus,
} from './contracts.ts';

export interface PreviewSurfaceRenderProps {
  target: PreviewTarget | null;
  phase: RuntimePhase;
  viewport: PreviewViewportPreset;
  route: string;
  reloadNonce: number;
  isDraggingSplit?: boolean;
  /** 允许测试覆盖宿主 origin 以断言同源拦截。 */
  hostOrigin?: string;
  onStartPreview?: () => void;
  onBridgeMessage?: (message: StudioPreviewToHostMessage) => void;
  onRejectedMessage?: (reason: BridgeVerificationRejection, error: string) => void;
  onRouteChange?: (route: string) => void;
  onIframeHandleReady?: (handle: PreviewIframeHandle | null) => void;
}

export interface PreviewIframeHandle {
  navigate(route: string): void;
  reload(hard?: boolean): void;
  setTheme(theme: 'light' | 'dark' | 'system'): void;
  setInspectorMode(mode: InspectorMode): void;
  unlockSelection(): void;
  highlightElement(selector: string, annotationId?: string): void;
  clearHighlight(): void;
  syncAnnotations(
    markers: readonly {
      id: string;
      status: StudioAnnotationStatus;
      selector: string;
      comment: string;
      index?: number;
    }[],
  ): void;
  syncRoutes(
    routes: readonly {
      path: string;
      label: string;
      isBlank?: boolean;
    }[],
  ): void;
  getIframeRect(): DOMRect | null;
}

export type PreviewSurfaceRenderer = (props: PreviewSurfaceRenderProps) => ReactElement;

/**
 * 可扩展 `PreviewSurfaceRegistry`：
 * 按 `PreviewTarget.kind` 分发不同承载面渲染器（Web 跨源沙箱 iframe / 设备流 / 窗口捕获 / API 控制台）。
 * 后续接入 App / 游戏 / 后端适配器时只需注册自定义渲染器，无需修改工作台主外壳。
 */
export class PreviewSurfaceRegistry {
  private readonly renderers = new Map<PreviewKind, PreviewSurfaceRenderer>();

  register(kind: PreviewKind, renderer: PreviewSurfaceRenderer): void {
    this.renderers.set(kind, renderer);
  }

  get(kind: PreviewKind): PreviewSurfaceRenderer | undefined {
    return this.renderers.get(kind);
  }

  listKinds(): PreviewKind[] {
    return [...this.renderers.keys()];
  }
}

function viewportWidthPx(viewport: PreviewViewportPreset): number | null {
  if (viewport === 'tablet') return 768;
  if (viewport === 'mobile') return 390;
  return null;
}

function combineProxyUrlAndRoute(baseUrl: string, route: string): string {
  try {
    const base = new URL(baseUrl);
    const cleanRoute = route.trim() || '/';
    if (cleanRoute.startsWith('/')) {
      return new URL(cleanRoute, base.origin).toString();
    }
    return new URL(`/${cleanRoute}`, base.origin).toString();
  } catch {
    return baseUrl;
  }
}

/**
 * Web 跨源沙箱直嵌渲染器：
 * - 强制通过 `validatePreviewIframeTarget` 拦截同源 URL 与非 http(s) 协议；
 * - 严格设置 `sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups"`；
 * - 监听 `window.message` 并执行 `source` + `origin` + `channel` + `sessionNonce` 四重校验，
 *   非法 `nonce` 或跨源伪造消息一律静默忽略。
 */
export function WebSandboxPreviewSurface({
  target,
  phase,
  viewport,
  route,
  reloadNonce,
  isDraggingSplit = false,
  hostOrigin,
  onStartPreview,
  onBridgeMessage,
  onRejectedMessage,
  onRouteChange,
  onIframeHandleReady,
}: PreviewSurfaceRenderProps): ReactElement {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [iframeLoaded, setIframeLoaded] = useState(false);

  const effectiveHostOrigin = useMemo(() => {
    if (hostOrigin !== undefined) return hostOrigin;
    return typeof window !== 'undefined' ? window.location.origin : '';
  }, [hostOrigin]);

  const validation = useMemo(() => {
    if (!target?.url) return null;
    return validatePreviewIframeTarget(target.url, effectiveHostOrigin);
  }, [target?.url, effectiveHostOrigin]);

  const iframeSrc = useMemo(() => {
    if (!validation || !validation.ok) return '';
    return combineProxyUrlAndRoute(validation.url, route || target?.route || '/');
  }, [validation, route, target?.route]);

  const onBridgeMessageRef = useRef(onBridgeMessage);
  onBridgeMessageRef.current = onBridgeMessage;
  const onRejectedMessageRef = useRef(onRejectedMessage);
  onRejectedMessageRef.current = onRejectedMessage;
  const onRouteChangeRef = useRef(onRouteChange);
  onRouteChangeRef.current = onRouteChange;
  const onIframeHandleReadyRef = useRef(onIframeHandleReady);
  onIframeHandleReadyRef.current = onIframeHandleReady;

  const expectedOrigin = validation && validation.ok ? validation.origin : '';
  const expectedNonce = target?.sessionNonce ?? '';

  useEffect(() => {
    if (!validation?.ok) {
      onIframeHandleReadyRef.current?.(null);
      return;
    }
    const handle: PreviewIframeHandle = {
      navigate: (nextRoute) => {
        const clean = nextRoute.startsWith('/') ? nextRoute : `/${nextRoute}`;
        const sent = postMessageToPreviewIframe(
          iframeRef.current?.contentWindow,
          expectedOrigin,
          expectedNonce,
          'preview:navigate',
          { route: clean, replace: false },
        );
        if (!sent && iframeRef.current) {
          iframeRef.current.src = combineProxyUrlAndRoute(validation.url, clean);
        }
      },
      reload: (hard = false) => {
        const sent = postMessageToPreviewIframe(
          iframeRef.current?.contentWindow,
          expectedOrigin,
          expectedNonce,
          'preview:reload',
          { hard },
        );
        if (!sent && iframeRef.current) {
          iframeRef.current.src = iframeSrc;
        }
      },
      setTheme: (theme) => {
        postMessageToPreviewIframe(
          iframeRef.current?.contentWindow,
          expectedOrigin,
          expectedNonce,
          'preview:set-theme',
          { theme },
        );
      },
      setInspectorMode: (mode) => {
        postMessageToPreviewIframe(
          iframeRef.current?.contentWindow,
          expectedOrigin,
          expectedNonce,
          'inspector:set-mode',
          { mode },
        );
      },
      unlockSelection: () => {
        postMessageToPreviewIframe(
          iframeRef.current?.contentWindow,
          expectedOrigin,
          expectedNonce,
          'inspector:unlock',
          {},
        );
      },
      highlightElement: (selector, annotationId) => {
        postMessageToPreviewIframe(
          iframeRef.current?.contentWindow,
          expectedOrigin,
          expectedNonce,
          'inspector:highlight',
          { selector, ...(annotationId ? { annotationId } : {}) },
        );
      },
      clearHighlight: () => {
        postMessageToPreviewIframe(
          iframeRef.current?.contentWindow,
          expectedOrigin,
          expectedNonce,
          'inspector:highlight',
          { clear: true },
        );
      },
      syncAnnotations: (markers) => {
        postMessageToPreviewIframe(
          iframeRef.current?.contentWindow,
          expectedOrigin,
          expectedNonce,
          'inspector:sync-annotations',
          { annotations: markers },
        );
      },
      syncRoutes: (routes) => {
        postMessageToPreviewIframe(
          iframeRef.current?.contentWindow,
          expectedOrigin,
          expectedNonce,
          'inspector:sync-routes',
          { routes },
        );
      },
      getIframeRect: () => iframeRef.current?.getBoundingClientRect() ?? null,
    };
    onIframeHandleReadyRef.current?.(handle);
    return () => onIframeHandleReadyRef.current?.(null);
  }, [validation, expectedOrigin, expectedNonce, iframeSrc]);

  // 严格校验来自跨源沙箱 iframe 的 postMessage（校验 source / origin / channel / sessionNonce）
  useEffect(() => {
    if (!expectedOrigin || !expectedNonce) return;
    const handleMessage = (event: MessageEvent): void => {
      const iframeWin = iframeRef.current?.contentWindow;
      const result = verifyStudioPreviewMessage(
        { data: event.data, origin: event.origin, source: event.source },
        {
          expectedOrigin,
          expectedNonce,
          ...(iframeWin ? { expectedSource: iframeWin } : {}),
        },
      );
      if (!result.ok) {
        // 仅当信封宣称是 daxe-studio 或来自同一来源时上报拒绝，避免无关浏览器扩展消息干扰
        const raw = event.data as { channel?: unknown } | null;
        if (raw && typeof raw === 'object' && raw.channel === 'daxe-studio') {
          onRejectedMessageRef.current?.(result.reason, result.error);
        }
        return;
      }
      if (result.message.type === 'nav:changed' || result.message.type === 'bridge:ready') {
        onRouteChangeRef.current?.(result.message.payload.route);
      }
      onBridgeMessageRef.current?.(result.message);
    };

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [expectedOrigin, expectedNonce]);

  const handleLoad = useCallback(() => {
    setIframeLoaded(true);
  }, []);

  // 未启动状态占位
  if (!target || !target.url) {
    const starting =
      phase === 'preparing' || phase === 'installing' || phase === 'starting' || phase === 'reloading';
    return (
      <div className="st-preview-empty" data-testid="studio-preview-placeholder">
        <div className="st-preview-empty__card">
          <span className="st-badge">{RUNTIME_PHASE_LABELS[phase] ?? phase}</span>
          <h3>{starting ? '正在启动隔离预览服务…' : '右侧实时预览尚未启动'}</h3>
          <p>
            {starting
              ? 'Studio Preview Proxy 正在分配独立端口并注入无侵入 Bridge，就绪后自动嵌入此处。'
              : '预览将 100% 嵌入当前 Daxe 窗口右侧（跨源独立端口 + 沙箱隔离），不会新开外部浏览器页面。'}
          </p>
          {!starting && onStartPreview && (
            <button
              type="button"
              className="st-btn st-btn--primary"
              data-testid="studio-preview-start-btn"
              onClick={onStartPreview}
            >
              启动实时预览
            </button>
          )}
        </div>
      </div>
    );
  }

  // 跨源安全阻断：同源或非法协议严禁渲染 iframe
  if (!validation || !validation.ok) {
    return (
      <div
        className="st-preview-blocked"
        role="alert"
        data-testid="studio-preview-security-block"
        data-block-code={validation?.code ?? 'INVALID_URL'}
      >
        <div className="st-preview-empty__card st-preview-empty__card--danger">
          <span className="st-badge st-badge--danger">跨源安全隔离拦截</span>
          <h3>已阻止不安全的预览地址加载</h3>
          <p>{validation?.reason ?? '预览目标地址不满足跨源独立端口安全要求。'}</p>
          <p className="st-muted-xs">
            安全要求：预览页必须运行在独立端口 Studio Preview Proxy，严禁与主壳同源，防止访问 daex.token 或 Electron preload API。
          </p>
        </div>
      </div>
    );
  }

  const widthPx = viewportWidthPx(viewport);

  return (
    <div
      className={`st-preview-stage st-preview-stage--${viewport}`}
      data-testid="studio-preview-stage"
      data-viewport={viewport}
    >
      <div
        className={`st-preview-frame-wrap${widthPx ? ' is-constrained' : ''}`}
        style={widthPx ? { width: `${widthPx}px` } : undefined}
      >
        {widthPx && (
          <div className="st-preview-frame-ruler" aria-hidden="true">
            <span>{viewport === 'mobile' ? '手机视口' : '平板视口'}</span>
            <span className="mono">{widthPx}px</span>
          </div>
        )}
        <iframe
          key={`${target.sessionId}:${reloadNonce}:${validation.origin}`}
          ref={iframeRef}
          title={target.title ?? 'Daxe Studio 实时预览'}
          src={iframeSrc}
          sandbox={STUDIO_PREVIEW_SANDBOX}
          referrerPolicy="no-referrer"
          className="st-preview-iframe"
          data-testid="studio-preview-iframe"
          data-proxy-origin={validation.origin}
          data-proxy-port={validation.port}
          data-loaded={String(iframeLoaded)}
          onLoad={handleLoad}
        />
        {isDraggingSplit && (
          <div className="st-preview-drag-shield" aria-hidden="true" />
        )}
      </div>
    </div>
  );
}

function DeviceStreamPlaceholder({ target }: PreviewSurfaceRenderProps): ReactElement {
  return (
    <div className="st-preview-empty" data-testid="studio-preview-device-stream">
      <div className="st-preview-empty__card">
        <span className="st-badge">device-stream 扩展面</span>
        <h3>移动端 / 真机设备画面流</h3>
        <p>
          已按 PreviewTarget.kind = &quot;device-stream&quot; 自动分发。后续接入 Flutter / React Native / scrcpy
          适配器后，将在此嵌入实时设备画布与触控透传。
        </p>
        {target?.streamUrl && <code className="st-code-chip">{target.streamUrl}</code>}
      </div>
    </div>
  );
}

function WindowCapturePlaceholder({ target }: PreviewSurfaceRenderProps): ReactElement {
  return (
    <div className="st-preview-empty" data-testid="studio-preview-window-capture">
      <div className="st-preview-empty__card">
        <span className="st-badge">window-capture 扩展面</span>
        <h3>桌面应用 / 游戏窗口捕获承载面</h3>
        <p>
          已按 PreviewTarget.kind = &quot;window-capture&quot; 自动分发。后续接入 Electron / Godot 适配器后，将在此直嵌实时渲染画面。
        </p>
        {target?.windowHandle && <code className="st-code-chip">{target.windowHandle}</code>}
      </div>
    </div>
  );
}

function ApiConsolePlaceholder({ target }: PreviewSurfaceRenderProps): ReactElement {
  return (
    <div className="st-preview-empty" data-testid="studio-preview-api-console">
      <div className="st-preview-empty__card">
        <span className="st-badge">api-console 扩展面</span>
        <h3>后端与 API 服务控制台</h3>
        <p>
          已按 PreviewTarget.kind = &quot;api-console&quot; 自动分发。后续接入后端服务适配器后，将在此提供接口请求调试与实时响应追踪。
        </p>
        {target?.url && <code className="st-code-chip">{target.url}</code>}
      </div>
    </div>
  );
}

export function createDefaultPreviewSurfaceRegistry(): PreviewSurfaceRegistry {
  const registry = new PreviewSurfaceRegistry();
  registry.register('web', WebSandboxPreviewSurface);
  registry.register('device-stream', DeviceStreamPlaceholder);
  registry.register('window-capture', WindowCapturePlaceholder);
  registry.register('api-console', ApiConsolePlaceholder);
  return registry;
}

export const defaultPreviewSurfaceRegistry = createDefaultPreviewSurfaceRegistry();

export interface PreviewSurfaceProps extends PreviewSurfaceRenderProps {
  /** 指定默认承载面类型（当 `target` 尚未就绪时决定占位类型）。 */
  fallbackKind?: PreviewKind;
  registry?: PreviewSurfaceRegistry;
}

/**
 * 统一可扩展 `PreviewSurface` 分发入口：
 * 按 `target.kind`（未启动时退回 `fallbackKind`）从 `PreviewSurfaceRegistry` 查找并渲染对应组件。
 */
export function PreviewSurface({
  target,
  fallbackKind = 'web',
  registry = defaultPreviewSurfaceRegistry,
  ...rest
}: PreviewSurfaceProps): ReactElement {
  const kind: PreviewKind = target?.kind ?? fallbackKind;
  const renderer = registry.get(kind) ?? WebSandboxPreviewSurface;
  return (
    <div className="st-preview-surface" data-testid="studio-preview-surface" data-preview-kind={kind}>
      {renderer({ target, ...rest })}
    </div>
  );
}
