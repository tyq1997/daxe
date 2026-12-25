import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { StudioIcon, StudioMenu } from './StudioControls.tsx';
import { toast } from '../../lib/api.ts';
import type { ChatStorage } from '../chat/chatStore.ts';
import type { StudioElementContextItem, StudioErrorContextItem } from '../chat/context.ts';
import type { ChatTransport } from '../chat/useChatDock.ts';
import {
  diagnosticFromBridgeMessage,
  type BridgeVerificationRejection,
  type StudioPreviewToHostMessage,
} from './bridge-security.ts';
import {
  RUNTIME_PHASE_LABELS,
  type ElementSelectionPayload,
  type InspectorMode,
  type PreviewViewportPreset,
  type RuntimePhase,
  type StudioAiTurn,
  type StudioAnnotationRecord,
  type StudioAnnotationSeverity,
  type StudioAnnotationStatus,
  type StudioArtifactPreview,
  type StudioBuildState,
  type StudioCustomRoute,
  type StudioDatabaseState,
  type StudioDeployState,
  type StudioDiagnostic,
  type StudioFileContent,
  type StudioFileNode,
  type StudioLogEntry,
  type StudioPreviewDataSourceInfo,
  type StudioProjectRecord,
  type StudioRepoStatus,
  type StudioRollbackResult,
  type StudioRuntimeStatus,
} from './contracts.ts';
import { StudioDeployRepoDialog, type DeployRepoDialogTab } from './StudioDeployRepoDialog.tsx';
import { StudioDataAccessPanel } from './StudioDataAccessPanel.tsx';
import { StudioDiffPanel } from './StudioDiffPanel.tsx';
import {
  PreviewSurface,
  type PreviewIframeHandle,
  type PreviewSurfaceRegistry,
} from './PreviewSurface.tsx';
import { StudioAnnotationsPanel } from './StudioAnnotationsPanel.tsx';
import { StudioBottomPanel } from './StudioBottomPanel.tsx';
import { StudioChatPanel, type StudioDirectDispatch } from './StudioChatPanel.tsx';
import { StudioCodeViewer, StudioFileTree } from './StudioFileTree.tsx';
import { StudioMousePointerIcon } from './StudioIcons.tsx';
import { StudioSplitLayout, VerticalResizeHandle } from './StudioResizableSplit.tsx';
import { SaveAsTemplateDialog } from './templates/index.ts';
import type { StudioApi } from './studio-api.ts';
import {
  clampPercentage,
  extractVisualRoutesFromFilePaths,
  extractVisualRoutesFromSource,
  mergeVisualRoutes,
  normalizeVisualRoutePath,
  readBottomPanelHeight,
  readBottomPanelOpen,
  readChatSplitMode,
  readDevPaneRatios,
  readDualChatRatio,
  readFocusChatRatio,
  readSplitDirection,
  readStudioLayoutMode,
  readVerticalPreviewRatio,
  readViewportPreset,
  writeBottomPanelHeight,
  writeBottomPanelOpen,
  writeChatSplitMode,
  writeDevPaneRatios,
  writeDualChatRatio,
  writeFocusChatRatio,
  writeSplitDirection,
  writeStudioLayoutMode,
  writeVerticalPreviewRatio,
  writeViewportPreset,
  type StorageLike,
  type StudioBottomTab,
  type StudioChatSplitMode,
  type StudioLayoutMode,
  type StudioRightWorkspaceTab,
  type StudioSplitDirection,
} from './wizard-model.ts';

export interface StudioWorkspaceProps {
  api: StudioApi;
  project: StudioProjectRecord;
  initialSession?: StudioRuntimeStatus | null;
  autoStartPreview?: boolean;
  /** 允许注入偏好存储、聊天传输层、预览承载面注册表与宿主 origin（便于组件单测）。 */
  storage?: StorageLike;
  chatStorage?: ChatStorage;
  chatTransport?: ChatTransport;
  previewRegistry?: PreviewSurfaceRegistry;
  hostOrigin?: string;
  onBackHome: () => void;
}

function safeStorage(injected?: StorageLike): StorageLike | null {
  if (injected) return injected;
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function phaseDotTone(phase: RuntimePhase): string {
  if (phase === 'ready') return 'is-ok';
  if (phase === 'error') return 'is-err';
  if (
    phase === 'starting' ||
    phase === 'preparing' ||
    phase === 'installing' ||
    phase === 'reloading' ||
    phase === 'building'
  ) {
    return 'is-busy';
  }
  return 'is-idle';
}

/**
 * 壳内直嵌开发工作台主布局：
 * - 一键切换「专注模式（左 AI 对话 + 右实时预览）」与「开发模式（文件树 + AI 对话 + 预览/代码/日志 + 底部面板）」；
 * - 左侧嵌入式复用 Daxe 现有聊天引擎；
 * - 右侧可扩展 `PreviewSurface`（Web 跨源独立端口沙箱 iframe + 严格 sessionNonce 校验）；
 * - 预览工具栏（路由地址栏 / 刷新 / PC·平板·手机视口切换 / 实时状态条）与底部可折叠日志/诊断面板。
 */
function findFirstEditableFilePath(nodes: readonly StudioFileNode[]): string | null {
  const preferred = new Set([
    'src/main.tsx',
    'src/main.ts',
    'src/App.tsx',
    'index.html',
    'package.json',
  ]);
  const allFiles: string[] = [];
  const walk = (list: readonly StudioFileNode[]) => {
    for (const node of list) {
      if (node.kind === 'file') {
        allFiles.push(node.path);
      } else if (node.children?.length) {
        walk(node.children);
      }
    }
  };
  walk(nodes);
  for (const candidate of allFiles) {
    if (preferred.has(candidate)) return candidate;
  }
  return allFiles[0] ?? null;
}

export function StudioWorkspace({
  api,
  project,
  initialSession = null,
  autoStartPreview = false,
  storage: injectedStorage,
  chatStorage,
  chatTransport,
  previewRegistry,
  hostOrigin,
  onBackHome,
}: StudioWorkspaceProps): ReactElement {
  const prefStorage = useMemo(() => safeStorage(injectedStorage), [injectedStorage]);

  const [layoutMode, setLayoutMode] = useState<StudioLayoutMode>(() =>
    readStudioLayoutMode(prefStorage),
  );
  const [splitDirection, setSplitDirection] = useState<StudioSplitDirection>(() =>
    readSplitDirection(prefStorage),
  );
  const [chatSplitMode, setChatSplitMode] = useState<StudioChatSplitMode>(() =>
    readChatSplitMode(prefStorage),
  );
  const [focusedChatSlot, setFocusedChatSlot] = useState<'primary' | 'secondary'>('primary');
  const [dualChatRatio, setDualChatRatio] = useState<number>(() => readDualChatRatio(prefStorage));
  const [slotAgentLabels, setSlotAgentLabels] = useState<{ primary: string; secondary: string }>({
    primary: 'AI 会话',
    secondary: 'AI 会话',
  });
  const dualChatColRef = useRef<HTMLDivElement | null>(null);
  const [verticalPreviewRatio, setVerticalPreviewRatio] = useState<number>(() =>
    readVerticalPreviewRatio(prefStorage),
  );
  const [focusChatRatio, setFocusChatRatio] = useState<number>(() =>
    readFocusChatRatio(prefStorage),
  );
  const [devRatios, setDevRatios] = useState<{ treeRatio: number; chatRatio: number }>(() =>
    readDevPaneRatios(prefStorage),
  );
  const [treeCollapsed, setTreeCollapsed] = useState(false);
  const [chatCollapsed, setChatCollapsed] = useState(false);
  const [draggingSplit, setDraggingSplit] = useState(false);

  const [rightTab, setRightTab] = useState<StudioRightWorkspaceTab>('preview');
  const [viewport, setViewport] = useState<PreviewViewportPreset>(() =>
    readViewportPreset(prefStorage),
  );

  const [bottomOpen, setBottomOpen] = useState<boolean>(() => readBottomPanelOpen(prefStorage));
  const [bottomHeight, setBottomHeight] = useState<number>(() =>
    readBottomPanelHeight(prefStorage),
  );
  const [bottomTab, setBottomTab] = useState<StudioBottomTab>('runtime');

  // 运行会话、路由、HMR 与实时诊断状态
  const [runtimeStatus, setRuntimeStatus] = useState<StudioRuntimeStatus | null>(
    () => initialSession ?? project.activeSession ?? null,
  );
  useEffect(() => {
    if (!initialSession) return;
    setRuntimeStatus((prev) => prev ?? initialSession);
  }, [initialSession]);
  const [runtimeActionBusy, setRuntimeActionBusy] = useState(false);
  const [runtimeError, setRuntimeError] = useState('');
  const [routeValue, setRouteValue] = useState<string>(
    () => initialSession?.previewTarget?.route ?? project.activeSession?.previewTarget?.route ?? '/',
  );
  const [routeInput, setRouteInput] = useState<string>(
    () => initialSession?.previewTarget?.route ?? project.activeSession?.previewTarget?.route ?? '/',
  );
  const [reloadNonce, setReloadNonce] = useState(0);
  const [hmrDurationMs, setHmrDurationMs] = useState<number | null>(
    () => initialSession?.lastHmrDurationMs ?? null,
  );
  const [changedCount, setChangedCount] = useState<number>(
    () => initialSession?.changedFilesCount ?? 0,
  );
  const [logs, setLogs] = useState<StudioLogEntry[]>([]);
  const [diagnostics, setDiagnostics] = useState<StudioDiagnostic[]>([]);
  const [rejectedBridgeCount, setRejectedBridgeCount] = useState(0);

  // 文件树与代码查看状态（开发模式）
  const [fileNodes, setFileNodes] = useState<StudioFileNode[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState<StudioFileContent | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileSaving, setFileSaving] = useState(false);
  const [fileError, setFileError] = useState('');

  // 从报错面板注入到焦点 AI 对话框的修复提示、一键直发/插话指令与附带上下文 Chips
  const [injectedPrompt, setInjectedPrompt] = useState<{
    slot: 'primary' | 'secondary';
    id: number;
    text: string;
  } | null>(null);
  const [directDispatch, setDirectDispatch] = useState<{
    slot: 'primary' | 'secondary';
    payload: StudioDirectDispatch;
  } | null>(null);
  const [saveTemplateOpen, setSaveTemplateOpen] = useState(false);
  const [deployDialogTab, setDeployDialogTab] = useState<DeployRepoDialogTab | null>(null);
  const [deployState, setDeployState] = useState<StudioDeployState | null>(null);
  const [repoStatus, setRepoStatus] = useState<StudioRepoStatus | null>(null);
  const [quickPushing, setQuickPushing] = useState(false);
  const [attachedElements, setAttachedElements] = useState<StudioElementContextItem[]>([]);
  const [attachedErrors, setAttachedErrors] = useState<StudioErrorContextItem[]>([]);

  // 可视化路由探测与历史记录（点击路由胶囊直接跳转，含自定义空白路由与运行时 DOM 发现路由）
  const [entryRoutes, setEntryRoutes] = useState<string[]>([]);
  const [pageRoutes, setPageRoutes] = useState<string[]>([]);
  const [domRoutes, setDomRoutes] = useState<string[]>([]);
  const [customRoutes, setCustomRoutes] = useState<StudioCustomRoute[]>([]);
  const [visitedRoutes, setVisitedRoutes] = useState<string[]>(() => {
    const initial = initialSession?.previewTarget?.route ?? project.activeSession?.previewTarget?.route ?? '/';
    const norm = normalizeVisualRoutePath(initial);
    return norm ? [norm] : ['/'];
  });
  const [scanningRoutes, setScanningRoutes] = useState(false);
  const [newRouteOpen, setNewRouteOpen] = useState(false);
  const [newRoutePath, setNewRoutePath] = useState('');
  const [newRouteTitle, setNewRouteTitle] = useState('');
  const [creatingRoute, setCreatingRoute] = useState(false);

  // Inspector 点选 / 批注模式与多点批注队列
  const [inspectorMode, setInspectorMode] = useState<InspectorMode>('off');
  const [annotationsOpen, setAnnotationsOpen] = useState(false);
  const [annotations, setAnnotations] = useState<StudioAnnotationRecord[]>([]);
  const [pendingAnnotationElement, setPendingAnnotationElement] =
    useState<ElementSelectionPayload | null>(null);
  const [annotationsBusy, setAnnotationsBusy] = useState(false);

  // TAN-11270：AI 修改轮次 / 视觉对比 / Diff / 一键撤销 / 构建 / 产物预览
  const [aiTurn, setAiTurn] = useState<StudioAiTurn | null>(null);
  const [turnLoading, setTurnLoading] = useState(false);
  const [turnError, setTurnError] = useState('');
  const [rollbackDialogOpen, setRollbackDialogOpen] = useState(false);
  const [rollingBack, setRollingBack] = useState(false);
  const [rollbackResult, setRollbackResult] = useState<StudioRollbackResult | null>(null);
  const [rollbackMessage, setRollbackMessage] = useState('');
  const [buildState, setBuildState] = useState<StudioBuildState | null>(null);
  const [buildBusy, setBuildBusy] = useState(false);
  const [artifactPreview, setArtifactPreview] = useState<StudioArtifactPreview | null>(null);
  const [artifactBusy, setArtifactBusy] = useState(false);
  const [previewSource, setPreviewSource] = useState<'dev' | 'artifact'>('dev');
  const [dbDataSource, setDbDataSource] = useState<StudioPreviewDataSourceInfo | null>(null);
  const currentTurnRef = useRef<{ id: string; sessionId: string | null } | null>(null);
  const inFlightAnnotationIdsRef = useRef<{ primary: string[]; secondary: string[] }>({
    primary: [],
    secondary: [],
  });

  const iframeHandleRef = useRef<PreviewIframeHandle | null>(null);

  const phase: RuntimePhase = runtimeStatus?.phase ?? 'idle';
  const previewTarget = runtimeStatus?.previewTarget ?? null;
  const activeSessionId =
    runtimeStatus?.sessionId && runtimeStatus.sessionId !== 'starting' ? runtimeStatus.sessionId : null;
  const baselineScreenshot = aiTurn?.baselineScreenshot ?? null;
  const baselineScreenshotUrl = baselineScreenshot
    ? `/api/studio/sessions/${encodeURIComponent(baselineScreenshot.sessionId)}/screenshots/${encodeURIComponent(baselineScreenshot.assetId)}`
    : null;
  const canUndoAiTurn =
    Boolean(aiTurn) &&
    (aiTurn!.status === 'completed' || aiTurn!.status === 'rolled-back-partial') &&
    aiTurn!.changes.length > 0;
  const aiDiffCount = aiTurn?.changes.length ?? 0;
  const errorCount = useMemo(
    () => diagnostics.filter((d) => d.severity === 'error').length,
    [diagnostics],
  );
  const pendingAnnotationsCount = useMemo(
    () => annotations.filter((a) => a.status === 'pending' || a.status === 'in_progress').length,
    [annotations],
  );

  // 同步 Inspector 模式与批注标记到预览沙箱 iframe
  const syncAnnotationsToIframe = useCallback(
    (list: readonly StudioAnnotationRecord[]) => {
      const markers = list.map((item, idx) => ({
        id: item.id,
        status: item.status,
        selector: item.element.elementPath,
        comment: item.comment.slice(0, 200),
        index: idx + 1,
      }));
      iframeHandleRef.current?.syncAnnotations(markers);
    },
    [],
  );

  const handleInspectorModeChange = useCallback((nextMode: InspectorMode) => {
    setInspectorMode(nextMode);
    iframeHandleRef.current?.setInspectorMode(nextMode);
    if (nextMode === 'annotate') {
      setAnnotationsOpen(true);
    } else {
      setPendingAnnotationElement(null);
    }
  }, []);

  // 加载当前项目的持久化批注队列
  useEffect(() => {
    if (!api.listAnnotations) return;
    const controller = new AbortController();
    void api
      .listAnnotations(project.id, {}, controller.signal)
      .then((items) => {
        if (!controller.signal.aborted) {
          setAnnotations(items);
          syncAnnotationsToIframe(items);
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, [api, project.id, syncAnnotationsToIframe]);

  // 批注队列变更时自动同步到预览页标记
  useEffect(() => {
    syncAnnotationsToIframe(annotations);
  }, [annotations, syncAnnotationsToIframe]);

  const switchLayoutMode = useCallback(
    (next: StudioLayoutMode) => {
      setLayoutMode(next);
      writeStudioLayoutMode(prefStorage, next);
      if (next === 'focus') {
        setRightTab('preview');
      }
    },
    [prefStorage],
  );

  const switchSplitDirection = useCallback(
    (next: StudioSplitDirection) => {
      setSplitDirection(next);
      writeSplitDirection(prefStorage, next);
    },
    [prefStorage],
  );

  const switchChatSplitMode = useCallback(
    (next: StudioChatSplitMode) => {
      setChatSplitMode(next);
      writeChatSplitMode(prefStorage, next);
      if (next === 'single') {
        setFocusedChatSlot('primary');
      }
    },
    [prefStorage],
  );

  const activeChatSlot: 'primary' | 'secondary' =
    chatSplitMode === 'dual' ? focusedChatSlot : 'primary';

  const focusTargetLabel = useMemo(() => {
    const agentName = slotAgentLabels[activeChatSlot];
    if (chatSplitMode === 'dual') {
      return `会话 ${activeChatSlot === 'primary' ? '1' : '2'} · ${agentName}`;
    }
    return `当前会话 · ${agentName}`;
  }, [activeChatSlot, chatSplitMode, slotAgentLabels]);

  const handleViewportChange = useCallback(
    (next: PreviewViewportPreset) => {
      setViewport(next);
      writeViewportPreset(prefStorage, next);
    },
    [prefStorage],
  );

  const toggleBottomOpen = useCallback(() => {
    setBottomOpen((prev) => {
      const next = !prev;
      writeBottomPanelOpen(prefStorage, next);
      return next;
    });
  }, [prefStorage]);

  const handleBottomHeightChange = useCallback(
    (px: number) => {
      setBottomHeight(px);
      writeBottomPanelHeight(prefStorage, px);
    },
    [prefStorage],
  );

  const appendLog = useCallback((entry: StudioLogEntry) => {
    setLogs((prev) => [...prev.slice(-399), entry]);
  }, []);

  const upsertDiagnostic = useCallback((diag: StudioDiagnostic) => {
    setDiagnostics((prev) => {
      const idx = prev.findIndex(
        (item) =>
          item.source === diag.source &&
          item.message === diag.message &&
          item.file === diag.file &&
          item.line === diag.line,
      );
      if (idx >= 0) {
        const next = [...prev];
        const existing = next[idx]!;
        next[idx] = { ...diag, id: existing.id, count: existing.count + 1 };
        return next;
      }
      return [diag, ...prev].slice(0, 100);
    });
  }, []);

  // 启动实时预览服务
  const handleStartPreview = useCallback(async () => {
    if (runtimeActionBusy) return;
    setRuntimeActionBusy(true);
    setRuntimeError('');
    setRuntimeStatus((prev) => ({
      sessionId: prev?.sessionId ?? 'starting',
      serviceId: prev?.serviceId ?? project.services[0]?.id ?? 'web',
      phase: 'starting',
      previewTarget: prev?.previewTarget ?? null,
      errorCount: prev?.errorCount ?? 0,
      warningCount: prev?.warningCount ?? 0,
    }));
    try {
      const started = await api.startPreview(project.id, project.services[0]?.id ?? 'web');
      setRuntimeStatus(started);
      if (started.previewTarget?.route) {
        setRouteValue(started.previewTarget.route);
        setRouteInput(started.previewTarget.route);
      }
      appendLog({
        id: `sys-start-${Date.now()}`,
        category: 'runtime',
        stream: 'system',
        line: started.previewTarget?.url
          ? `Studio Preview Proxy 已就绪：${started.previewTarget.url}`
          : `预览会话 ${started.sessionId} 已启动（${started.phase}）`,
        timestamp: new Date().toISOString(),
        serviceId: started.serviceId,
      });
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : '启动实时预览失败';
      setRuntimeError(msg);
      setRuntimeStatus((prev) =>
        prev ? { ...prev, phase: 'error', message: msg } : null,
      );
      appendLog({
        id: `sys-err-${Date.now()}`,
        category: 'runtime',
        stream: 'stderr',
        line: `启动预览失败：${msg}`,
        timestamp: new Date().toISOString(),
        serviceId: 'web',
      });
    } finally {
      setRuntimeActionBusy(false);
    }
  }, [api, appendLog, project.id, project.services, runtimeActionBusy]);

  const handleStopPreview = useCallback(async () => {
    if (!runtimeStatus?.sessionId || runtimeActionBusy) return;
    setRuntimeActionBusy(true);
    setRuntimeError('');
    try {
      await api.stopPreview(runtimeStatus.sessionId, project.id);
      setRuntimeStatus((prev) =>
        prev ? { ...prev, phase: 'stopped', previewTarget: null } : null,
      );
      appendLog({
        id: `sys-stop-${Date.now()}`,
        category: 'runtime',
        stream: 'system',
        line: '已停止预览会话并释放代理端口',
        timestamp: new Date().toISOString(),
        serviceId: runtimeStatus.serviceId,
      });
    } catch (cause) {
      setRuntimeError(cause instanceof Error ? cause.message : '停止预览失败');
    } finally {
      setRuntimeActionBusy(false);
    }
  }, [api, appendLog, project.id, runtimeActionBusy, runtimeStatus]);

  const handleRefreshPreview = useCallback(() => {
    if (iframeHandleRef.current) {
      iframeHandleRef.current.reload(false);
    }
    setReloadNonce((n) => n + 1);
    if (
      previewSource !== 'artifact' &&
      runtimeStatus?.sessionId &&
      runtimeStatus.sessionId !== 'starting'
    ) {
      void api.reloadPreview(runtimeStatus.sessionId, 'L2_RELOAD').catch(() => {});
    }
  }, [api, runtimeStatus?.sessionId, previewSource]);

  const handleNavigateRoute = useCallback(
    (nextRouteRaw: string) => {
      const clean = nextRouteRaw.trim() || '/';
      const normalized = clean.startsWith('/') ? clean : `/${clean}`;
      setRouteValue(normalized);
      setRouteInput(normalized);
      const vis = normalizeVisualRoutePath(normalized);
      if (vis) {
        setVisitedRoutes((prev) => (prev.includes(vis) ? prev : [...prev, vis]));
      }
      iframeHandleRef.current?.navigate(normalized);
    },
    [],
  );

  // 扫描项目路由文件，生成可视化可点击路由列表
  const scanVisualRoutes = useCallback(async () => {
    if (typeof api.listFiles !== 'function') return;
    setScanningRoutes(true);
    try {
      const nodes = await api.listFiles(project.id);
      const flatPaths: string[] = [];
      const walk = (list: readonly StudioFileNode[]) => {
        for (const node of list) {
          if (node.kind === 'file') flatPaths.push(node.path);
          if (node.children?.length) walk(node.children);
        }
      };
      walk(nodes);
      setPageRoutes(extractVisualRoutesFromFilePaths(flatPaths));

      const exactEntryNames = new Set([
        'src/app.tsx',
        'src/app.jsx',
        'src/main.tsx',
        'src/main.ts',
        'src/router.tsx',
        'src/router.ts',
        'src/routes.tsx',
        'src/routes.ts',
        'src/routes/index.tsx',
        'src/routes/index.ts',
        'index.html',
      ]);
      const dynamicRouteFileRe =
        /^src\/(?:.*\/)?(?:routes?|router|navigation|shell|layout|auth|app)[^/]*\.(?:tsx?|jsx?|vue|svelte)$/i;
      const candidatePaths: string[] = [];
      const seenCandidate = new Set<string>();
      for (const fp of flatPaths) {
        const lower = fp.replace(/\\/g, '/').toLowerCase();
        if (lower.includes('.test.') || lower.includes('.spec.')) continue;
        if (exactEntryNames.has(lower) || dynamicRouteFileRe.test(lower)) {
          if (!seenCandidate.has(lower)) {
            seenCandidate.add(lower);
            candidatePaths.push(fp);
          }
        }
      }
      if (candidatePaths.length > 0 && typeof api.readFile === 'function') {
        const extracted = new Set<string>();
        await Promise.all(
          candidatePaths.slice(0, 16).map(async (relPath) => {
            try {
              const file = await api.readFile(project.id, relPath);
              if (file?.content) {
                for (const r of extractVisualRoutesFromSource(file.content)) {
                  extracted.add(r);
                }
              }
            } catch {
              /* 忽略单文件读取异常 */
            }
          }),
        );
        setEntryRoutes([...extracted]);
      }
      if (typeof api.listCustomRoutes === 'function') {
        try {
          const custom = await api.listCustomRoutes(project.id);
          setCustomRoutes(custom.routes ?? []);
        } catch {
          /* 忽略自定义路由加载异常 */
        }
      }
    } catch {
      /* 路由扫描失败不影响工作台 */
    } finally {
      setScanningRoutes(false);
    }
  }, [api, project.id]);

  useEffect(() => {
    void scanVisualRoutes();
  }, [scanVisualRoutes]);

  useEffect(() => {
    if (typeof api.getDatabaseState !== 'function') return;
    let cancelled = false;
    void api
      .getDatabaseState(project.id)
      .then((state) => {
        if (!cancelled) setDbDataSource(state.previewDataSource ?? null);
      })
      .catch(() => {
        /* 非关键状态，不阻塞工作台 */
      });
    return () => {
      cancelled = true;
    };
  }, [api, project.id]);

  const handleDatabaseStateChanged = useCallback((state: StudioDatabaseState) => {
    setDbDataSource(state.previewDataSource ?? null);
    if (state.previewReloaded) {
      iframeHandleRef.current?.reload(false);
      setReloadNonce((n) => n + 1);
    }
  }, []);

  const dataSourceBadgeText = useMemo(() => {
    if (dbDataSource?.target === 'production') {
      if (dbDataSource.apiTarget) {
        try {
          return `生产 · ${new URL(dbDataSource.apiTarget).host}`;
        } catch {
          return '生产数据';
        }
      }
      return '生产数据';
    }
    return '本地测试';
  }, [dbDataSource]);

  // 加载当前项目的部署服务器配置（默认本地）与代码仓库状态
  const refreshDeployAndRepo = useCallback(async () => {
    if (typeof api.getDeployState === 'function') {
      void api
        .getDeployState(project.id)
        .then((res) => setDeployState(res))
        .catch(() => {});
    }
    if (typeof api.getRepoStatus === 'function') {
      void api
        .getRepoStatus(project.id)
        .then((res) => setRepoStatus(res))
        .catch(() => {});
    }
  }, [api, project.id]);

  useEffect(() => {
    void refreshDeployAndRepo();
  }, [refreshDeployAndRepo]);

  const handleQuickPushRepo = useCallback(async () => {
    if (quickPushing) return;
    let latestRepo = repoStatus;
    if (!latestRepo && typeof api.getRepoStatus === 'function') {
      try {
        latestRepo = await api.getRepoStatus(project.id);
        setRepoStatus(latestRepo);
      } catch {
        /* ignore */
      }
    }
    if (!latestRepo?.remoteUrl?.trim()) {
      setDeployDialogTab('repo');
      toast('请先填写远程仓库地址，保存后即可一键推送', 'info');
      return;
    }
    if (typeof api.pushRepo !== 'function') {
      setDeployDialogTab('repo');
      return;
    }
    setQuickPushing(true);
    try {
      const res = await api.pushRepo(project.id, { autoCommit: true, setUpstream: true });
      setRepoStatus(res.status);
      toast(res.message, res.ok ? 'info' : 'error');
      if (!res.ok) setDeployDialogTab('repo');
    } catch (cause) {
      toast(cause instanceof Error ? cause.message : '推送仓库失败', 'error');
      setDeployDialogTab('repo');
    } finally {
      setQuickPushing(false);
    }
  }, [api, project.id, quickPushing, repoStatus]);

  useEffect(() => {
    const norm = normalizeVisualRoutePath(routeValue);
    if (!norm) return;
    setVisitedRoutes((prev) => (prev.includes(norm) ? prev : [...prev, norm]));
  }, [routeValue]);

  const visualRoutes = useMemo(
    () =>
      mergeVisualRoutes({
        currentRoute: routeValue,
        customRoutes,
        entryRoutes: [...entryRoutes, ...domRoutes],
        pageRoutes,
        visitedRoutes,
        annotationRoutes: annotations.map((a) => a.route),
      }),
    [annotations, customRoutes, domRoutes, entryRoutes, pageRoutes, routeValue, visitedRoutes],
  );

  // 同步可视化路由（含新建空白页标记）到预览 iframe，供右键「设置路由」菜单与空白页画布使用
  useEffect(() => {
    iframeHandleRef.current?.syncRoutes(
      visualRoutes.map((item) => ({
        path: item.path,
        label: item.label,
        ...(item.isBlank ? { isBlank: true } : {}),
      })),
    );
  }, [visualRoutes]);

  const handleCreateBlankRoute = useCallback(async () => {
    const raw = newRoutePath.trim();
    if (!raw || creatingRoute) return;
    // 若当前项目使用 Hash 路由（如 /#/login）而用户只输入了 /about，则自动对齐为 /#/about
    const usesHashRouting =
      routeValue.includes('#/') || visualRoutes.some((r) => r.path.startsWith('/#/'));
    let normalizedInput = raw;
    if (usesHashRouting && !raw.includes('#/')) {
      const clean = raw.startsWith('/') ? raw : `/${raw}`;
      normalizedInput = `/#${clean}`;
    } else if (!raw.startsWith('/') && !raw.startsWith('#/')) {
      normalizedInput = `/${raw}`;
    }
    const targetPath = normalizeVisualRoutePath(normalizedInput) ?? normalizedInput;
    const title = newRouteTitle.trim() || undefined;
    setCreatingRoute(true);
    try {
      let created: StudioCustomRoute;
      if (typeof api.createCustomRoute === 'function') {
        const res = await api.createCustomRoute(project.id, {
          path: targetPath,
          ...(title ? { title } : {}),
        });
        created = res.route;
        setCustomRoutes(res.routes);
      } else {
        created = {
          path: targetPath,
          title: title || targetPath.replace(/^\/#/, '').replace(/^\/+/, '') || '空白页',
          isBlank: true,
          createdAt: new Date().toISOString(),
        };
        setCustomRoutes((prev) =>
          prev.some((r) => r.path === created.path) ? prev : [...prev, created],
        );
      }
      setNewRoutePath('');
      setNewRouteTitle('');
      setNewRouteOpen(false);
      // 先同步新建的空白路由给 iframe，再立即跳转展示空白页面
      iframeHandleRef.current?.syncRoutes([
        ...visualRoutes.map((r) => ({
          path: r.path,
          label: r.label,
          ...(r.isBlank ? { isBlank: true } : {}),
        })),
        { path: created.path, label: created.title, isBlank: true },
      ]);
      handleNavigateRoute(created.path);
      toast(`已新建空白路由「${created.title}」（${created.path}）`, 'info');
    } catch (cause) {
      toast(cause instanceof Error ? cause.message : '新建路由失败', 'error');
    } finally {
      setCreatingRoute(false);
    }
  }, [api, creatingRoute, handleNavigateRoute, newRoutePath, newRouteTitle, project.id, routeValue, visualRoutes]);

  const pendingAnnotationsByRoute = useMemo(() => {
    const map = new Map<string, number>();
    for (const ann of annotations) {
      if (ann.status !== 'pending' && ann.status !== 'in_progress') continue;
      const norm = normalizeVisualRoutePath(ann.route);
      if (!norm) continue;
      map.set(norm, (map.get(norm) ?? 0) + 1);
    }
    return map;
  }, [annotations]);

  // 自动启动预览（新建/导入/打开项目且尚未有运行中会话时自动开启实时预览）
  const autoStartedProjectRef = useRef<string | null>(null);
  useEffect(() => {
    if (!autoStartPreview || autoStartedProjectRef.current === project.id) return;
    if (
      runtimeStatus?.phase === 'ready' ||
      runtimeStatus?.phase === 'starting' ||
      runtimeStatus?.phase === 'installing' ||
      runtimeStatus?.phase === 'preparing' ||
      runtimeStatus?.phase === 'reloading'
    ) {
      autoStartedProjectRef.current = project.id;
      return;
    }
    autoStartedProjectRef.current = project.id;
    void handleStartPreview();
  }, [autoStartPreview, handleStartPreview, project.id, runtimeStatus?.phase]);

  // 订阅服务端会话 SSE 实时状态、日志与诊断
  useEffect(() => {
    const sessionId = runtimeStatus?.sessionId;
    if (!sessionId || sessionId === 'starting') return;
    const controller = new AbortController();

    void api
      .getDiagnostics(sessionId, project.id, controller.signal)
      .then((items) => {
        if (!controller.signal.aborted && items.length > 0) setDiagnostics(items);
      })
      .catch(() => {});

    void api
      .subscribeSessionEvents(
        sessionId,
        {
          onSnapshot: ({ status, diagnostics: snapDiags, logs: snapLogs }) => {
            if (status) {
              setRuntimeStatus(status);
              if (typeof status.lastHmrDurationMs === 'number') setHmrDurationMs(status.lastHmrDurationMs);
              if (typeof status.changedFilesCount === 'number') setChangedCount(status.changedFilesCount);
            }
            if (snapDiags.length > 0) setDiagnostics(snapDiags);
            if (snapLogs.length > 0) setLogs(snapLogs);
          },
          onStatus: (next) => {
            setRuntimeStatus(next);
            if (typeof next.lastHmrDurationMs === 'number') setHmrDurationMs(next.lastHmrDurationMs);
            if (typeof next.changedFilesCount === 'number') setChangedCount(next.changedFilesCount);
          },
          onLog: appendLog,
          onDiagnostic: upsertDiagnostic,
          onClearDiagnostics: (sources) => {
            if (!sources || sources.length === 0) {
              setDiagnostics([]);
            } else {
              const sourceSet = new Set(sources);
              setDiagnostics((prev) => prev.filter((item) => !sourceSet.has(item.source)));
            }
          },
          onBridgeEvent: ({ type, payload }) => {
            if (type === 'nav:changed' || type === 'bridge:ready') {
              const nextRoute = typeof payload['route'] === 'string' ? payload['route'] : null;
              if (nextRoute) {
                setRouteValue(nextRoute);
                setRouteInput(nextRoute);
              }
            } else if (type === 'hmr:update') {
              const status = payload['status'];
              if (status === 'updating') {
                setRuntimeStatus((prev) => (prev ? { ...prev, phase: 'reloading' } : prev));
              } else if (status === 'updated' || status === 'full-reload') {
                setRuntimeStatus((prev) => (prev ? { ...prev, phase: 'ready' } : prev));
                if (typeof payload['durationMs'] === 'number') {
                  setHmrDurationMs(Math.round(payload['durationMs']));
                }
                const mods = Array.isArray(payload['modules']) ? (payload['modules'] as string[]) : [];
                if (mods.length > 0) {
                  setChangedCount((c) => c + mods.length);
                }
              }
            }
          },
          onBuildLog: (entry) => appendLog(entry),
          onBuildStatus: (build) => {
            setBuildState(build);
            for (const diagnostic of build.result?.diagnostics ?? []) upsertDiagnostic(diagnostic);
            if (build.status === 'success' || build.status === 'error') setBuildBusy(false);
          },
          onTurn: ({ turn }) => {
            setAiTurn(turn);
            if (turn.status === 'open') {
              currentTurnRef.current = {
                id: turn.id,
                sessionId: turn.sessionId ?? runtimeStatus?.sessionId ?? null,
              };
            }
          },
        },
        controller.signal,
      )
      .catch(() => {});

    return () => controller.abort();
  }, [api, appendLog, project.id, runtimeStatus?.sessionId, runtimeStatus?.serviceId, upsertDiagnostic]);

  // 加载项目文件树（仅在进入开发模式或刷新时请求）
  const loadFiles = useCallback(async () => {
    setFilesLoading(true);
    try {
      const nodes = await api.listFiles(project.id);
      setFileNodes(nodes);
    } finally {
      setFilesLoading(false);
    }
  }, [api, project.id]);

  useEffect(() => {
    if ((layoutMode === 'dev' || rightTab === 'code') && fileNodes.length === 0) {
      void loadFiles();
    }
  }, [layoutMode, rightTab, fileNodes.length, loadFiles]);

  // TAN-11270：进入工作台 / 切换会话时恢复最近一轮 AI 修改（基线截图、Diff 与撤销入口）。
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    setTurnLoading(true);
    setAiTurn(null);
    setRollbackResult(null);
    setRollbackMessage('');
    setTurnError('');
    if (typeof api.getAiTurnChanges !== 'function') {
      // 兼容仅实现旧版 StudioApi 的注入实现 / 旧服务端：没有 AI 轮次接口时不影响工作台其余功能。
      setTurnLoading(false);
    } else {
      void api
        .getAiTurnChanges(project.id, activeSessionId, undefined, controller.signal)
        .then((res) => {
          if (cancelled) return;
          setAiTurn(res.turn);
          currentTurnRef.current = res.turn ? { id: res.turn.id, sessionId: activeSessionId } : null;
        })
        .catch(() => {
          /* 最近一轮记录读取失败不影响工作台 */
        })
        .finally(() => {
          if (!cancelled) setTurnLoading(false);
        });
    }
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [api, project.id, activeSessionId]);

  // 会话变化时恢复最近一次构建摘要与产物预览状态（都绑定到当前运行会话）。
  useEffect(() => {
    setBuildState(null);
    setArtifactPreview(null);
    setPreviewSource('dev');
    setBuildBusy(false);
    setArtifactBusy(false);
    if (!activeSessionId) return;
    let cancelled = false;
    if (typeof api.getBuildState === 'function') {
      void api.getBuildState(activeSessionId).then((build) => {
        if (!cancelled && build) setBuildState(build);
      });
    }
    if (typeof api.getArtifactPreview === 'function') {
      void api.getArtifactPreview(activeSessionId).then((preview) => {
        if (!cancelled && preview) setArtifactPreview(preview);
      });
    }
    return () => {
      cancelled = true;
    };
  }, [api, activeSessionId]);

  /** AI 发送前：并行留存工作区基线快照与修改前预览基线截图。 */
  const handleBeforeTurn = useCallback(
    async (prompt: string) => {
      if (typeof api.beginAiTurn !== 'function') return;
      const turn = await api.beginAiTurn(project.id, activeSessionId, {
        route: routeValue,
        prompt,
      });
      currentTurnRef.current = { id: turn.id, sessionId: activeSessionId };
      setAiTurn(turn);
      setRollbackResult(null);
      setRollbackMessage('');
      setTurnError('');
      setRightTab('preview');
    },
    [api, project.id, activeSessionId, routeValue],
  );

  /** AI 本轮结束（成功或失败）：固定结束快照、计算改动集，并在正常完成时自动将发给 AI 的批注标记为已解决。 */
  const handleTurnCompleted = useCallback(
    async (slot: 'primary' | 'secondary' = 'primary', succeeded = true) => {
      if (succeeded) {
        const sentIds = inFlightAnnotationIdsRef.current[slot];
        if (sentIds.length > 0) {
          inFlightAnnotationIdsRef.current[slot] = [];
          await Promise.all(
            sentIds.map(async (annId) => {
              try {
                const updated = api.updateAnnotation
                  ? await api.updateAnnotation(annId, { status: 'resolved' })
                  : null;
                setAnnotations((prev) =>
                  prev.map((item) =>
                    item.id === annId
                      ? updated ?? {
                          ...item,
                          status: 'resolved',
                          updatedAt: new Date().toISOString(),
                          resolvedAt: new Date().toISOString(),
                        }
                      : item,
                  ),
                );
              } catch {
                /* 忽略单条状态回写异常 */
              }
            }),
          );
          toast(`AI 已处理完成，自动将 ${sentIds.length} 条批注标记为已解决`, 'info');
        }
      }

      const pending = currentTurnRef.current;
      if (!pending) {
        if (layoutMode === 'dev' || rightTab === 'code') void loadFiles();
        void scanVisualRoutes();
        void refreshDeployAndRepo();
        return;
      }
      currentTurnRef.current = null;
      try {
        if (typeof api.finishAiTurn !== 'function') {
          return;
        }
        const finished = await api.finishAiTurn(project.id, pending.sessionId, pending.id);
        setAiTurn(finished);
        setTurnError('');
        if (finished.changes.length > 0) {
          appendLog({
            id: `turn-finish-${Date.now()}`,
            category: 'runtime',
            stream: 'system',
            line: `本轮 AI 修改了 ${finished.changes.length} 个文件（+${finished.additions} -${finished.deletions}），可在「差异」Tab 查看或一键撤销`,
            timestamp: new Date().toISOString(),
            serviceId: runtimeStatus?.serviceId ?? 'web',
          });
        }
      } catch (cause) {
        setTurnError(cause instanceof Error ? cause.message : '收尾本轮 AI 修改失败');
      } finally {
        if (layoutMode === 'dev' || rightTab === 'code') void loadFiles();
        void scanVisualRoutes();
        void refreshDeployAndRepo();
      }
    },
    [api, project.id, layoutMode, rightTab, loadFiles, scanVisualRoutes, refreshDeployAndRepo, appendLog, runtimeStatus?.serviceId],
  );

  const handleConfirmRollback = useCallback(async () => {
    if (!aiTurn || rollingBack) return;
    setRollingBack(true);
    setTurnError('');
    try {
      const result = await api.rollbackAiTurn(project.id, activeSessionId, aiTurn.id);
      setRollbackResult(result);
      setRollbackMessage(result.message);
      if (result.turn) setAiTurn(result.turn);
      if (result.ok) {
        setRollbackDialogOpen(false);
        iframeHandleRef.current?.reload(true);
        if (activeSessionId) void api.reloadPreview(activeSessionId, 'L2_RELOAD').catch(() => {});
        if (layoutMode === 'dev' || rightTab === 'code') void loadFiles();
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : '撤销本轮 AI 修改失败';
      setTurnError(message);
      setRollbackMessage(message);
    } finally {
      setRollingBack(false);
    }
  }, [api, project.id, activeSessionId, aiTurn, rollingBack, layoutMode, rightTab, loadFiles]);

  /** 构建：调用适配器 build() 执行 vite build，日志通过 SSE 流入底部构建面板。 */
  const handleBuild = useCallback(async () => {
    if (!activeSessionId || buildBusy) return;
    setBuildBusy(true);
    setBuildState({
      sessionId: activeSessionId,
      status: 'building',
      startedAt: new Date().toISOString(),
      logs: [],
    });
    setBottomTab('build');
    setBottomOpen(true);
    setRuntimeError('');
    try {
      const result = await api.buildSession(activeSessionId);
      setBuildState((prev) => ({
        ...(prev ?? { sessionId: activeSessionId, logs: [] }),
        sessionId: activeSessionId,
        status: result.ok ? 'success' : 'error',
        finishedAt: new Date().toISOString(),
        durationMs: result.durationMs,
        result,
        ...(result.ok
          ? {}
          : {
              error:
                result.diagnostics[0]?.message || '构建失败，请查看构建日志定位报错',
            }),
      }));
      for (const diagnostic of result.diagnostics) upsertDiagnostic(diagnostic);
      if (result.ok) {
        appendLog({
          id: `build-done-${Date.now()}`,
          category: 'build',
          stream: 'system',
          line: `构建成功（${result.durationMs}ms）：${result.outputDir ?? 'dist'}，产物 ${result.artifacts.length} 个`,
          timestamp: new Date().toISOString(),
          serviceId: runtimeStatus?.serviceId ?? 'web',
        });
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : '构建失败';
      setBuildState((prev) => ({
        ...(prev ?? { sessionId: activeSessionId, logs: [] }),
        sessionId: activeSessionId,
        status: 'error',
        finishedAt: new Date().toISOString(),
        error: message,
      }));
      appendLog({
        id: `build-error-${Date.now()}`,
        category: 'build',
        stream: 'stderr',
        line: `构建失败：${message}`,
        timestamp: new Date().toISOString(),
        serviceId: runtimeStatus?.serviceId ?? 'web',
      });
      setRuntimeError(message);
    } finally {
      setBuildBusy(false);
    }
  }, [api, activeSessionId, buildBusy, appendLog, upsertDiagnostic, runtimeStatus?.serviceId]);

  const handleStartArtifactPreview = useCallback(async () => {
    if (!activeSessionId || artifactBusy) return;
    setArtifactBusy(true);
    setRuntimeError('');
    try {
      const preview = await api.startArtifactPreview(activeSessionId);
      setArtifactPreview(preview);
      setPreviewSource('artifact');
      setRightTab('preview');
      appendLog({
        id: `artifact-preview-${Date.now()}`,
        category: 'build',
        stream: 'system',
        line: `产物预览已启动（vite preview）：${preview.url}`,
        timestamp: new Date().toISOString(),
        serviceId: runtimeStatus?.serviceId ?? 'web',
      });
    } catch (cause) {
      setRuntimeError(cause instanceof Error ? cause.message : '启动产物预览失败');
    } finally {
      setArtifactBusy(false);
    }
  }, [api, activeSessionId, artifactBusy, appendLog, runtimeStatus?.serviceId]);

  const handleStopArtifactPreview = useCallback(async () => {
    if (!activeSessionId || artifactBusy) return;
    setArtifactBusy(true);
    try {
      await api.stopArtifactPreview(activeSessionId);
      setArtifactPreview(null);
      if (previewSource === 'artifact') setPreviewSource('dev');
    } catch (cause) {
      setRuntimeError(cause instanceof Error ? cause.message : '停止产物预览失败');
    } finally {
      setArtifactBusy(false);
    }
  }, [api, activeSessionId, artifactBusy, previewSource]);

  const handleRevealArtifacts = useCallback(async () => {
    if (!activeSessionId) return;
    try {
      await api.revealArtifacts(activeSessionId);
    } catch (cause) {
      setRuntimeError(cause instanceof Error ? cause.message : '打开产物目录失败');
    }
  }, [api, activeSessionId]);

  const handleSelectFile = useCallback(
    async (relPath: string) => {
      setSelectedFilePath(relPath);
      setRightTab('code');
      setFileLoading(true);
      setFileError('');
      try {
        const content = await api.readFile(project.id, relPath, project.rootPath);
        setFileContent(content);
      } catch (cause) {
        setFileContent(null);
        setFileError(cause instanceof Error ? cause.message : '读取文件失败');
      } finally {
        setFileLoading(false);
      }
    },
    [api, project.id, project.rootPath],
  );

  useEffect(() => {
    if (rightTab !== 'code' || fileNodes.length === 0 || selectedFilePath || fileLoading) return;
    const firstPath = findFirstEditableFilePath(fileNodes);
    if (firstPath) {
      void handleSelectFile(firstPath);
    }
  }, [rightTab, fileNodes, selectedFilePath, fileLoading, handleSelectFile]);

  const handleSaveFile = useCallback(
    async (relPath: string, nextContent: string): Promise<StudioFileContent | void> => {
      if (typeof api.writeFile !== 'function') return;
      setFileSaving(true);
      try {
        const saved = await api.writeFile(project.id, relPath, nextContent);
        setFileContent(saved);
        toast(`已保存 ${relPath}`, 'info');
        void refreshDeployAndRepo();
        return saved;
      } finally {
        setFileSaving(false);
      }
    },
    [api, project.id, refreshDeployAndRepo],
  );

  // 联动 S5 截图能力自动裁剪选中元素的局部图
  const captureSelectedElementScreenshot = useCallback(
    async (
      el: ElementSelectionPayload,
    ): Promise<{ assetId: string; url: string; dataUrl?: string } | null> => {
      if (!api.captureElementScreenshot || !runtimeStatus?.sessionId) return null;
      const iframeRect = iframeHandleRef.current?.getIframeRect() ?? null;
      const box = el.boundingBox;
      const hostRect =
        iframeRect && box && box.width > 0 && box.height > 0
          ? {
              x: Math.max(iframeRect.left, iframeRect.left + box.x),
              y: Math.max(iframeRect.top, iframeRect.top + box.y),
              width: Math.min(iframeRect.width, Math.max(1, box.width)),
              height: Math.min(iframeRect.height, Math.max(1, box.height)),
            }
          : null;
      return api
        .captureElementScreenshot({
          sessionId: runtimeStatus.sessionId,
          previewUrl: previewTarget?.url,
          hostRect,
          selector: el.elementPath,
          ...(box?.viewportWidth && box?.viewportHeight
            ? { viewport: { width: box.viewportWidth, height: box.viewportHeight } }
            : {}),
        })
        .catch(() => null);
    },
    [api, previewTarget?.url, runtimeStatus?.sessionId],
  );

  // 处理来自跨源沙箱 iframe 且已通过 sessionNonce 校验的合法 Bridge 消息
  const handleBridgeMessage = useCallback(
    (message: StudioPreviewToHostMessage) => {
      if (message.type === 'bridge:ready') {
        setRouteValue(message.payload.route || '/');
        setRouteInput(message.payload.route || '/');
        if (Array.isArray(message.payload.discoveredRoutes) && message.payload.discoveredRoutes.length > 0) {
          setDomRoutes((prev) => {
            const set = new Set(prev);
            let changed = false;
            for (const r of message.payload.discoveredRoutes!) {
              const norm = normalizeVisualRoutePath(r);
              if (norm && !set.has(norm)) {
                set.add(norm);
                changed = true;
              }
            }
            return changed ? [...set] : prev;
          });
        }
        setRuntimeStatus((prev) =>
          prev && prev.phase !== 'ready' ? { ...prev, phase: 'ready' } : prev,
        );
        if (inspectorMode !== 'off') {
          iframeHandleRef.current?.setInspectorMode(inspectorMode);
        }
        syncAnnotationsToIframe(annotations);
        iframeHandleRef.current?.syncRoutes(
          visualRoutes.map((r) => ({
            path: r.path,
            label: r.label,
            ...(r.isBlank ? { isBlank: true } : {}),
          })),
        );
      } else if (message.type === 'nav:changed') {
        setRouteValue(message.payload.route || '/');
        setRouteInput(message.payload.route || '/');
      } else if (message.type === 'inspector:select') {
        const rawEl = message.payload.element as unknown as ElementSelectionPayload;
        if (rawEl && typeof rawEl.elementPath === 'string' && typeof rawEl.tagName === 'string') {
          const selectMode = message.payload.mode;
          if (selectMode === 'annotate') {
            setPendingAnnotationElement(rawEl);
            setAnnotationsOpen(true);
            void captureSelectedElementScreenshot(rawEl).then((shot) => {
              if (!shot) return;
              setPendingAnnotationElement((prev) =>
                prev && prev.elementPath === rawEl.elementPath
                  ? {
                      ...prev,
                      screenshotAssetId: shot.assetId,
                      screenshotDataUrl: shot.dataUrl ?? shot.url,
                    }
                  : prev,
              );
            });
          } else {
            const chipItemId = `el-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
            const newItem: StudioElementContextItem = {
              id: chipItemId,
              ...(rawEl.componentName ? { componentName: rawEl.componentName } : {}),
              tagName: rawEl.tagName,
              ...(rawEl.source?.file ? { file: rawEl.source.file } : {}),
              ...(rawEl.source?.line ? { line: rawEl.source.line } : {}),
              ...(rawEl.source?.column ? { column: rawEl.source.column } : {}),
              elementPath: rawEl.elementPath,
              ...(rawEl.textPreview ? { textPreview: rawEl.textPreview } : {}),
              ...(rawEl.componentStack?.length ? { componentStack: rawEl.componentStack } : {}),
              ...(rawEl.computedStyle && Object.keys(rawEl.computedStyle).length > 0
                ? { computedStyle: rawEl.computedStyle }
                : {}),
              ...(rawEl.route ? { route: rawEl.route } : {}),
              ...(rawEl.screenshotAssetId ? { screenshotAssetId: rawEl.screenshotAssetId } : {}),
              ...(rawEl.screenshotDataUrl ? { screenshotDataUrl: rawEl.screenshotDataUrl } : {}),
            };
            setChatCollapsed(false);
            setAttachedElements((prev) => [...prev.slice(-7), newItem]);
            void captureSelectedElementScreenshot(rawEl).then((shot) => {
              if (!shot) return;
              setAttachedElements((prev) =>
                prev.map((item) =>
                  item.id === chipItemId
                    ? {
                        ...item,
                        screenshotAssetId: shot.assetId,
                        screenshotDataUrl: shot.dataUrl ?? shot.url,
                      }
                    : item,
                ),
              );
            });
          }
        }
      } else if (message.type === 'inspector:edit') {
        const rawEl = message.payload.element as unknown as ElementSelectionPayload;
        const changes = message.payload.changes;
        if (rawEl && typeof rawEl.elementPath === 'string' && typeof rawEl.tagName === 'string' && changes) {
          const lines: string[] = [];
          if ((changes.dx && changes.dx !== 0) || (changes.dy && changes.dy !== 0)) {
            const dx = Math.round(changes.dx ?? 0);
            const dy = Math.round(changes.dy ?? 0);
            lines.push(
              `- 移动位置：水平 ${dx >= 0 ? `+${dx}` : dx}px，垂直 ${dy >= 0 ? `+${dy}` : dy}px`,
            );
          }
          if (typeof changes.scale === 'number' && Math.abs(changes.scale - 1) >= 0.005) {
            lines.push(`- 缩放大小：调整为原来的 ${Math.round(changes.scale * 100)}%`);
          }
          if (typeof changes.newText === 'string' && changes.newText !== changes.originalText) {
            lines.push(
              `- 修改文本内容：由「${changes.originalText ?? ''}」改为「${changes.newText}」`,
            );
          }
          if (typeof changes.targetRoute === 'string' && changes.targetRoute.trim()) {
            lines.push(
              `- 设置点击跳转路由：用户点击该模块后自动跳转到页面「${changes.targetRoute.trim()}」`,
            );
          }
          if (lines.length > 0) {
            const loc = rawEl.source?.file
              ? `${rawEl.source.file}:${rawEl.source.line}`
              : rawEl.elementPath;
            const comp = rawEl.componentName ? `${rawEl.componentName}（${loc}）` : loc;
            const prompt = [
              `请根据我在预览中对元素 ${comp}（路由 ${routeValue || rawEl.route || '/'}）的可视化调整，直接修改对应源码：`,
              ...lines,
              '请使用合理的样式与布局属性持久化该修改，确保热更新后视觉效果与我调整的一致。',
            ].join('\n');
            setChatCollapsed(false);
            setAttachedElements((prev) => [
              ...prev.slice(-7),
              {
                id: `edit-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                ...(rawEl.componentName ? { componentName: rawEl.componentName } : {}),
                tagName: rawEl.tagName,
                ...(rawEl.source?.file ? { file: rawEl.source.file } : {}),
                ...(rawEl.source?.line ? { line: rawEl.source.line } : {}),
                ...(rawEl.source?.column ? { column: rawEl.source.column } : {}),
                elementPath: rawEl.elementPath,
                ...(rawEl.textPreview ? { textPreview: rawEl.textPreview } : {}),
                ...(rawEl.route ? { route: rawEl.route } : {}),
              },
            ]);
            setDirectDispatch({
              slot: activeChatSlot,
              payload: {
                id: Date.now(),
                text: prompt,
                interject: true,
                label: '可视化修改',
              },
            });
            toast('已将可视化调整发给左侧 AI 同步源码', 'info');
          }
        }
      } else if (message.type === 'hmr:update') {
        if (message.payload.status === 'updating') {
          setRuntimeStatus((prev) => (prev ? { ...prev, phase: 'reloading' } : prev));
        } else if (message.payload.status === 'updated' || message.payload.status === 'full-reload') {
          setRuntimeStatus((prev) => (prev ? { ...prev, phase: 'ready' } : prev));
          if (typeof message.payload.durationMs === 'number') {
            setHmrDurationMs(Math.round(message.payload.durationMs));
          }
          if (message.payload.modules?.length) {
            setChangedCount((c) => c + message.payload.modules!.length);
          }
          appendLog({
            id: `hmr-${Date.now()}`,
            category: 'runtime',
            stream: 'system',
            line: `HMR 更新完成${typeof message.payload.durationMs === 'number' ? ` (${Math.round(message.payload.durationMs)}ms)` : ''}${message.payload.modules?.length ? ` · ${message.payload.modules.join(', ')}` : ''}`,
            timestamp: new Date().toISOString(),
            serviceId: previewTarget?.serviceId ?? 'web',
          });
        }
      }

      const diag = diagnosticFromBridgeMessage(message, previewTarget?.serviceId ?? 'web');
      if (diag) {
        upsertDiagnostic(diag);
      }
    },
    [
      activeChatSlot,
      annotations,
      appendLog,
      captureSelectedElementScreenshot,
      inspectorMode,
      previewTarget?.serviceId,
      routeValue,
      syncAnnotationsToIframe,
      upsertDiagnostic,
      visualRoutes,
    ],
  );

  const handleRejectedBridgeMessage = useCallback(
    (_reason: BridgeVerificationRejection, _error: string) => {
      setRejectedBridgeCount((count) => count + 1);
    },
    [],
  );

  const handleSendDiagnosticToChat = useCallback((diag: StudioDiagnostic) => {
    const loc = diag.file ? `${diag.file}${diag.line ? `:${diag.line}` : ''}` : '';
    const prompt = `请帮我修复以下 ${diag.source} 报错${loc ? `（${loc}）` : ''}：\n\`\`\`\n${diag.message}\n\`\`\``;
    setChatCollapsed(false);
    setAttachedErrors((prev) => {
      if (prev.some((item) => item.id === diag.id)) return prev;
      return [
        ...prev.slice(-7),
        {
          id: diag.id,
          source: diag.source,
          severity: diag.severity,
          message: diag.message,
          ...(diag.file ? { file: diag.file } : {}),
          ...(diag.line ? { line: diag.line } : {}),
          ...(diag.column ? { column: diag.column } : {}),
          ...(diag.stack ? { stack: diag.stack } : {}),
        },
      ];
    });
    setInjectedPrompt({ slot: activeChatSlot, id: Date.now(), text: prompt });
  }, [activeChatSlot]);

  const handleCreateAnnotation = useCallback(
    async (input: {
      comment: string;
      severity: StudioAnnotationSeverity;
      element: ElementSelectionPayload;
    }) => {
      setAnnotationsBusy(true);
      try {
        let created: StudioAnnotationRecord;
        if (api.createAnnotation) {
          created = await api.createAnnotation(project.id, {
            ...(runtimeStatus?.sessionId && runtimeStatus.sessionId !== 'starting'
              ? { sessionId: runtimeStatus.sessionId }
              : {}),
            route: routeValue || input.element.route || '/',
            severity: input.severity,
            comment: input.comment,
            element: input.element,
            ...(input.element.screenshotAssetId
              ? { screenshotAssetId: input.element.screenshotAssetId }
              : {}),
          });
        } else {
          const nowIso = new Date().toISOString();
          created = {
            id: `ann-local-${Date.now()}`,
            projectId: project.id,
            ...(runtimeStatus?.sessionId ? { sessionId: runtimeStatus.sessionId } : {}),
            route: routeValue || input.element.route || '/',
            status: 'pending',
            severity: input.severity,
            comment: input.comment,
            element: input.element,
            ...(input.element.screenshotAssetId
              ? { screenshotAssetId: input.element.screenshotAssetId }
              : {}),
            authorType: 'user',
            createdAt: nowIso,
            updatedAt: nowIso,
            resolvedAt: null,
          };
        }
        setAnnotations((prev) => [created, ...prev]);
        setPendingAnnotationElement(null);
        iframeHandleRef.current?.unlockSelection();
      } finally {
        setAnnotationsBusy(false);
      }
    },
    [api, project.id, routeValue, runtimeStatus?.sessionId],
  );

  const handleUpdateAnnotationStatus = useCallback(
    async (annotationId: string, status: StudioAnnotationStatus) => {
      const updated = api.updateAnnotation
        ? await api.updateAnnotation(annotationId, { status })
        : null;
      setAnnotations((prev) =>
        prev.map((item) =>
          item.id === annotationId
            ? updated ?? {
                ...item,
                status,
                updatedAt: new Date().toISOString(),
                resolvedAt:
                  status === 'resolved' || status === 'dismissed'
                    ? new Date().toISOString()
                    : null,
              }
            : item,
        ),
      );
    },
    [api],
  );

  const handleDeleteAnnotation = useCallback(
    async (annotationId: string) => {
      if (api.deleteAnnotation) {
        await api.deleteAnnotation(annotationId);
      }
      setAnnotations((prev) => prev.filter((item) => item.id !== annotationId));
    },
    [api],
  );

  const handleDeleteAnnotationsBatch = useCallback(
    async (annotationIds: readonly string[]) => {
      if (annotationIds.length === 0) return;
      const idSet = new Set(annotationIds);
      setAnnotations((prev) => prev.filter((item) => !idSet.has(item.id)));
      inFlightAnnotationIdsRef.current.primary = inFlightAnnotationIdsRef.current.primary.filter(
        (id) => !idSet.has(id),
      );
      inFlightAnnotationIdsRef.current.secondary = inFlightAnnotationIdsRef.current.secondary.filter(
        (id) => !idSet.has(id),
      );
      if (api.deleteAnnotation) {
        await Promise.all(
          annotationIds.map((id) => api.deleteAnnotation!(id).catch(() => undefined)),
        );
      }
    },
    [api],
  );

  const handlePromptDeployToChat = useCallback(
    (prompt: string) => {
      setChatCollapsed(false);
      setDirectDispatch({
        slot: activeChatSlot,
        payload: {
          id: Date.now(),
          text: prompt,
          interject: true,
          label: '提示词部署',
        },
      });
    },
    [activeChatSlot],
  );

  const handleDataAccessSendToAi = useCallback(
    (prompt: string) => {
      setChatCollapsed(false);
      setDirectDispatch({
        slot: activeChatSlot,
        payload: {
          id: Date.now(),
          text: prompt,
          interject: true,
          label: '数据与权限落地',
        },
      });
      toast('已将数据表、角色与权限配置发给左侧 AI', 'info');
    },
    [activeChatSlot],
  );

  const handleSendAnnotationsBatchToChat = useCallback(
    (list: readonly StudioAnnotationRecord[]) => {
      if (list.length === 0) return;
      setChatCollapsed(false);
      const elements: StudioElementContextItem[] = list.map((ann) => {
        const el = ann.element;
        return {
          id: `ann-${ann.id}`,
          ...(el.componentName ? { componentName: el.componentName } : {}),
          tagName: el.tagName,
          ...(el.source?.file ? { file: el.source.file } : {}),
          ...(el.source?.line ? { line: el.source.line } : {}),
          ...(el.source?.column ? { column: el.source.column } : {}),
          elementPath: el.elementPath,
          ...(el.textPreview ? { textPreview: el.textPreview } : {}),
          ...(el.componentStack?.length ? { componentStack: el.componentStack } : {}),
          ...(el.computedStyle ? { computedStyle: el.computedStyle } : {}),
          ...(ann.screenshotAssetId ? { screenshotAssetId: ann.screenshotAssetId } : {}),
          ...(el.screenshotDataUrl ? { screenshotDataUrl: el.screenshotDataUrl } : {}),
        };
      });

      const text =
        list.length === 1
          ? `请直接修改页面批注（路由 ${list[0]!.route}，位置 ${list[0]!.element.source?.file ? `${list[0]!.element.source.file}:${list[0]!.element.source.line}` : list[0]!.element.elementPath}）：${list[0]!.comment}`
          : [
              `请一并处理以下 ${list.length} 条页面批注修改：`,
              ...list.map((ann, idx) => {
                const loc = ann.element.source?.file
                  ? `${ann.element.source.file}:${ann.element.source.line}`
                  : ann.element.elementPath;
                return `${idx + 1}. [路由 ${ann.route} · ${ann.element.componentName || ann.element.tagName} (${loc})] ${ann.comment}`;
              }),
            ].join('\n');

      setDirectDispatch({
        slot: activeChatSlot,
        payload: {
          id: Date.now(),
          text,
          elements,
          interject: true,
          label: list.length === 1 ? '页面批注' : `${list.length} 条批注`,
        },
      });

      // 记录当前焦点会话正在处理的批注 ID，本轮 AI 正常完成后自动标为「已解决」
      const existingInFlight = new Set(inFlightAnnotationIdsRef.current[activeChatSlot]);
      for (const ann of list) {
        if (ann.status !== 'resolved') existingInFlight.add(ann.id);
      }
      inFlightAnnotationIdsRef.current[activeChatSlot] = [...existingInFlight];

      // 已发给 AI 的待处理批注自动流转为「处理中」
      for (const ann of list) {
        if (ann.status === 'pending') {
          void handleUpdateAnnotationStatus(ann.id, 'in_progress');
        }
      }
    },
    [activeChatSlot, handleUpdateAnnotationStatus],
  );

  const handleSendAnnotationToChat = useCallback(
    (ann: StudioAnnotationRecord) => {
      handleSendAnnotationsBatchToChat([ann]);
    },
    [handleSendAnnotationsBatchToChat],
  );

  const isRunning =
    phase === 'ready' || phase === 'reloading' || phase === 'starting' || phase === 'building';

  const showingArtifact = previewSource === 'artifact' && artifactPreview !== null;
  const activePreviewTarget =
    showingArtifact && artifactPreview
      ? {
          kind: 'web' as const,
          sessionId: activeSessionId ?? 'artifact-preview',
          serviceId: runtimeStatus?.serviceId ?? 'web',
          url: artifactPreview.url,
          proxyPort: artifactPreview.port,
          route: '/',
          capabilities: {
            supportsInspector: false,
            supportsScreenshot: false,
            supportsHmr: false,
            supportsViewportSwitch: true,
            supportsAnnotations: false,
          },
        }
      : previewTarget;
  const activePreviewPhase: RuntimePhase = showingArtifact ? 'ready' : phase;
  const previewSurfaceElement = (
    <PreviewSurface
      target={activePreviewTarget}
      fallbackKind={project.previewKind}
      phase={activePreviewPhase}
      viewport={viewport}
      route={showingArtifact ? '/' : routeValue}
      reloadNonce={reloadNonce}
      isDraggingSplit={draggingSplit}
      registry={previewRegistry}
      hostOrigin={hostOrigin}
      onStartPreview={() => void handleStartPreview()}
      onBridgeMessage={handleBridgeMessage}
      onRejectedMessage={handleRejectedBridgeMessage}
      onRouteChange={(next) => {
        if (showingArtifact) return;
        setRouteValue(next);
        setRouteInput(next);
      }}
      onIframeHandleReady={(handle) => {
        iframeHandleRef.current = handle;
        if (handle) {
          if (inspectorMode !== 'off') handle.setInspectorMode(inspectorMode);
          syncAnnotationsToIframe(annotations);
        }
      }}
    />
  );
  const rightPane = (
    <div className="st-right-shell">
      {/* 预览工具栏 + 实时状态条 */}
      {rightTab === 'preview' && (
      <div className="st-preview-toolbar" data-testid="studio-preview-toolbar">
        {artifactPreview && (
          <div className="st-seg" role="group" aria-label="预览来源" data-testid="studio-preview-source">
            <button
              type="button"
              aria-pressed={previewSource === 'dev'}
              data-testid="studio-preview-source-dev"
              className={previewSource === 'dev' ? 'is-active' : ''}
              onClick={() => setPreviewSource('dev')}
            >
              开发预览
            </button>
            <button
              type="button"
              aria-pressed={previewSource === 'artifact'}
              data-testid="studio-preview-source-artifact"
              className={previewSource === 'artifact' ? 'is-active' : ''}
              onClick={() => setPreviewSource('artifact')}
            >
              产物预览
            </button>
          </div>
        )}

        {!showingArtifact && (
          <StudioMenu label="切换页面" className="st-route-menu" trigger={<><StudioIcon name="grid" /><StudioIcon name="down" size={12} /></>}>
            <nav
              className="st-visual-routes"
              aria-label="可视化页面路由"
              data-testid="studio-visual-routes"
            >
              <div className="st-visual-routes__head">
                <span className="st-visual-routes__label">路由（{visualRoutes.length}）</span>
                <div className="st-visual-routes__head-actions">
                  <button
                    type="button"
                    className="st-btn st-btn--ghost st-btn--xs"
                    data-testid="studio-routes-new-btn"
                    onClick={() => setNewRouteOpen((v) => !v)}
                  >
                    + 新建路由
                  </button>
                  <button
                    type="button"
                    className="st-icon-btn st-visual-routes__rescan"
                    data-testid="studio-routes-rescan"
                    title="重新扫描项目路由"
                    aria-label="重新扫描项目路由"
                    disabled={scanningRoutes}
                    onClick={() => void scanVisualRoutes()}
                  >
                    {scanningRoutes ? '…' : '↻'}
                  </button>
                </div>
              </div>

              {newRouteOpen && (
                <div className="st-visual-routes__creator" data-testid="studio-routes-creator">
                  <input
                    type="text"
                    className="st-input st-input--xs mono"
                    data-testid="studio-routes-new-path"
                    placeholder="路由路径，如 /about 或 /#/demo"
                    value={newRoutePath}
                    onChange={(e) => setNewRoutePath(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleCreateBlankRoute();
                      }
                    }}
                  />
                  <input
                    type="text"
                    className="st-input st-input--xs"
                    data-testid="studio-routes-new-title"
                    placeholder="页面名称（选填，如：关于我们）"
                    value={newRouteTitle}
                    onChange={(e) => setNewRouteTitle(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleCreateBlankRoute();
                      }
                    }}
                  />
                  <div className="st-visual-routes__creator-btns">
                    <button
                      type="button"
                      className="st-btn st-btn--ghost st-btn--xs"
                      onClick={() => setNewRouteOpen(false)}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="st-btn st-btn--primary st-btn--xs"
                      data-testid="studio-routes-create-submit"
                      disabled={creatingRoute || !newRoutePath.trim()}
                      onClick={() => void handleCreateBlankRoute()}
                    >
                      {creatingRoute ? '创建中…' : '创建空白页'}
                    </button>
                  </div>
                </div>
              )}

              <div className="st-visual-routes__list">
                {visualRoutes.map((item) => {
                  const currentNorm = normalizeVisualRoutePath(routeValue) ?? '/';
                  const active = currentNorm === item.path;
                  const annCount = pendingAnnotationsByRoute.get(item.path) ?? 0;
                  return (
                    <button
                      key={item.path}
                      type="button"
                      className={`st-route-chip${active ? ' is-active' : ''}`}
                      data-testid={`studio-route-chip-${item.path}`}
                      aria-current={active ? 'page' : undefined}
                      title={`点击跳转到 ${item.path}${item.isBlank ? '（空白页面）' : ''}`}
                      onClick={() => handleNavigateRoute(item.path)}
                    >
                      <span className="st-route-chip__dot" aria-hidden="true" />
                      <span className="st-route-chip__label">{item.label}</span>
                      {item.isBlank && <span className="st-route-chip__blank">空白</span>}
                      <code className="st-route-chip__path mono">{item.path}</code>
                      {annCount > 0 && (
                        <span
                          className="st-route-chip__ann"
                          title={`该路由有 ${annCount} 条待处理批注`}
                        >
                          {annCount}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </nav>
          </StudioMenu>
        )}
        {/* 路由地址栏 */}
        <form
          className="st-route-bar"
          onSubmit={(e) => {
            e.preventDefault();
            handleNavigateRoute(routeInput);
          }}
        >
          <span className="st-route-bar__origin mono" title="跨源隔离代理端口">
            {previewTarget?.proxyPort ? `:${previewTarget.proxyPort}` : '代理'}
          </span>
          <input
            className="st-route-bar__input mono"
            data-testid="studio-route-input"
            value={routeInput}
            onChange={(e) => setRouteInput(e.target.value)}
            aria-label="预览路由地址"
            placeholder="/"
          />
          <button
            type="button"
            className="st-icon-btn"
            data-testid="studio-preview-refresh"
            title="刷新预览"
            aria-label="刷新预览"
            onClick={handleRefreshPreview}
          >
            <StudioIcon name="refresh" size={14} />
          </button>
        </form>

        {/* Inspector 模式切换：浏览(off) / 点选(pick) / 批注(annotate) */}
        <div
          className="st-seg"
          role="group"
          aria-label="预览交互模式"
          data-testid="studio-inspector-switcher"
        >
          <button
            type="button"
            aria-pressed={inspectorMode === 'off'}
            data-testid="studio-inspector-off"
            className={inspectorMode === 'off' ? 'is-active' : ''}
            onClick={() => handleInspectorModeChange('off')}
            title="正常浏览预览页面"
          >
            浏览
          </button>
          <button
            type="button"
            aria-pressed={inspectorMode === 'pick'}
            data-testid="studio-inspector-pick"
            className={inspectorMode === 'pick' ? 'is-active' : ''}
            onClick={() => handleInspectorModeChange('pick')}
            title="点选页面元素并附带源码行号与局部截图到左侧 AI 对话"
          >
            <StudioMousePointerIcon size={13} />
            <span>点选</span>
          </button>
          <button
            type="button"
            aria-pressed={inspectorMode === 'annotate'}
            data-testid="studio-inspector-annotate"
            className={inspectorMode === 'annotate' ? 'is-active' : ''}
            onClick={() => handleInspectorModeChange('annotate')}
            title="在页面多处打点添加结构化批注"
          >
            ✎ 批注
          </button>
        </div>

        <button
          type="button"
          className={`st-btn st-btn--ghost st-btn--xs${annotationsOpen ? ' is-active' : ''}`}
          data-testid="studio-annotations-toggle"
          aria-pressed={annotationsOpen}
          onClick={() => setAnnotationsOpen((v) => !v)}
          title="展开/收起多点批注队列"
        >
          批注清单{pendingAnnotationsCount > 0 ? ` (${pendingAnnotationsCount})` : ''}
        </button>

        <StudioMenu label="切换预览设备" trigger={<>
          <StudioIcon name={viewport === 'mobile' ? 'phone' : 'monitor'} />
          {viewport === 'tablet' && '平板'}<StudioIcon name="down" size={12} />
        </>}>
          <div className="st-seg" role="group" aria-label="视口切换" data-testid="studio-viewport-switcher">
            <button
              type="button"
              aria-pressed={viewport === 'desktop'}
              data-testid="studio-viewport-desktop"
              className={viewport === 'desktop' ? 'is-active' : ''}
              onClick={() => handleViewportChange('desktop')}
              title="桌面 PC 视口"
            >
              PC
            </button>
            <button
              type="button"
              aria-pressed={viewport === 'tablet'}
              data-testid="studio-viewport-tablet"
              className={viewport === 'tablet' ? 'is-active' : ''}
              onClick={() => handleViewportChange('tablet')}
              title="平板视口 (768px)"
            >
              平板
            </button>
            <button
              type="button"
              aria-pressed={viewport === 'mobile'}
              data-testid="studio-viewport-mobile"
              className={viewport === 'mobile' ? 'is-active' : ''}
              onClick={() => handleViewportChange('mobile')}
              title="手机视口 (390px)"
            >
              手机
            </button>
          </div>
        </StudioMenu>
      </div>
      )}

      {runtimeError && (
        <div className="st-runtime-error" role="alert">
          {runtimeError}
        </div>
      )}
      {turnError && (
        <div className="st-runtime-error" role="alert" data-testid="studio-turn-error-workspace">
          {turnError}
        </div>
      )}
      {rollbackMessage && (
        <div className="st-rollback-banner" role="status" data-testid="studio-rollback-message">
          {rollbackMessage}
        </div>
      )}

      {showingArtifact && artifactPreview && (
        <div className="st-artifact-banner" data-testid="studio-artifact-preview-banner">
          <span className="st-badge">产物预览 · vite preview</span>
          <code className="mono">{artifactPreview.url}</code>
          {artifactPreview.outputDir && (
            <span className="st-muted-xs mono">目录 {artifactPreview.outputDir}</span>
          )}
          <button
            type="button"
            className="st-btn st-btn--ghost st-btn--xs"
            data-testid="studio-artifact-preview-stop"
            disabled={artifactBusy}
            onClick={() => void handleStopArtifactPreview()}
          >
            停止产物预览
          </button>
        </div>
      )}

      {/* 主展示区：实时预览 / 差异 / 代码 / 日志 + 可选批注队列悬浮窗 */}
      <div className={`st-right-canvas${annotationsOpen ? ' has-annotations' : ''}`}>
        <div className="st-right-canvas__main">
          {rightTab === 'preview' ? (
            previewSurfaceElement
          ) : rightTab === 'diff' ? (
            <StudioDiffPanel
              api={api}
              projectId={project.id}
              sessionId={activeSessionId}
              turn={aiTurn}
              loading={turnLoading}
            />
          ) : rightTab === 'data' ? (
            <StudioDataAccessPanel
              api={api}
              project={project}
              routes={visualRoutes.map((r) => ({ path: r.path, label: r.label }))}
              onSendToAi={handleDataAccessSendToAi}
              onDatabaseStateChanged={handleDatabaseStateChanged}
            />
          ) : rightTab === 'code' ? (
            layoutMode === 'dev' ? (
              <StudioCodeViewer
                file={fileContent}
                loading={fileLoading}
                error={fileError}
                saving={fileSaving}
                onSaveFile={api.writeFile ? handleSaveFile : undefined}
              />
            ) : (
              <div className="st-code-workspace" data-testid="studio-code-workspace">
                <aside className="st-code-workspace__tree">
                  <StudioFileTree
                    nodes={fileNodes}
                    loading={filesLoading}
                    selectedPath={selectedFilePath}
                    onSelectFile={(path) => void handleSelectFile(path)}
                    onRefresh={() => void loadFiles()}
                  />
                </aside>
                <div className="st-code-workspace__editor">
                  <StudioCodeViewer
                    file={fileContent}
                    loading={fileLoading}
                    error={fileError}
                    saving={fileSaving}
                    onSaveFile={api.writeFile ? handleSaveFile : undefined}
                  />
                </div>
              </div>
            )
          ) : (
            <div className="st-inline-logs mono" data-testid="studio-right-logs">
              {logs.length === 0 ? (
                <p className="st-muted-xs">暂无日志输出。</p>
              ) : (
                logs.map((entry) => (
                  <div key={entry.id} className={`st-log-line is-${entry.stream}`}>
                    <span className="st-log-line__svc">[{entry.serviceId}]</span>
                    <span className="st-log-line__text">{entry.line}</span>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
        {annotationsOpen && (
          <StudioAnnotationsPanel
            annotations={annotations}
            pendingElement={pendingAnnotationElement}
            sessionId={runtimeStatus?.sessionId}
            busy={annotationsBusy}
            onCancelPending={() => {
              setPendingAnnotationElement(null);
              iframeHandleRef.current?.unlockSelection();
            }}
            onCreateAnnotation={handleCreateAnnotation}
            onUpdateStatus={handleUpdateAnnotationStatus}
            onDeleteAnnotation={handleDeleteAnnotation}
            onDeleteBatch={handleDeleteAnnotationsBatch}
            onHighlightElement={(selector, annId) =>
              iframeHandleRef.current?.highlightElement(selector, annId)
            }
            onSendToChat={handleSendAnnotationToChat}
            onSendBatchToChat={handleSendAnnotationsBatchToChat}
            focusTargetLabel={focusTargetLabel}
            onClose={() => setAnnotationsOpen(false)}
          />
        )}
      </div>
    </div>
  );

  return (
    <div className="st-workspace" data-testid="studio-workspace" data-mode={layoutMode}>
      {/* 工作台顶条 */}
      <header className="st-workspace__topbar">
        <div className="st-workspace__identity">
          <button
            type="button"
            className="st-btn st-btn--ghost st-btn--xs"
            aria-label="返回我的项目"
            data-testid="studio-workspace-back"
            onClick={onBackHome}
          >
            <StudioIcon name="back" />
          </button>
          <strong className="st-workspace__name" title={project.rootPath}>{project.name}</strong>
        </div>
        <div className="st-view-tabs" role="tablist" aria-label="工作区视图">
          <button
            type="button"
            role="tab"
            aria-selected={rightTab === 'preview'}
            data-testid="studio-right-tab-preview"
            className={rightTab === 'preview' ? 'is-active' : ''}
            onClick={() => setRightTab('preview')}
          >
            <StudioIcon name="eye" />预览
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={rightTab === 'code'}
            data-testid="studio-right-tab-code"
            className={rightTab === 'code' ? 'is-active' : ''}
            onClick={() => setRightTab('code')}
          >
            <StudioIcon name="code" />代码
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={rightTab === 'diff'}
            data-testid="studio-right-tab-diff"
            className={rightTab === 'diff' ? 'is-active' : ''}
            onClick={() => setRightTab('diff')}
            title="查看本轮 AI 修改的 Unified Diff"
          >
            <StudioIcon name="diff" />变更{aiDiffCount > 0 ? ` (${aiDiffCount})` : ''}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={rightTab === 'data'}
            data-testid="studio-right-tab-data"
            className={rightTab === 'data' ? 'is-active' : ''}
            onClick={() => setRightTab('data')}
            title="可视化管理数据库表结构、角色与权限矩阵"
          >
            数据与权限
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={rightTab === 'logs'}
            data-testid="studio-right-tab-logs"
            className={rightTab === 'logs' ? 'is-active' : ''}
            onClick={() => setRightTab('logs')}
          >
            日志
          </button>
        </div>
        <div className="st-workspace__controls">
          <button
            type="button"
            className="st-btn st-btn--secondary st-btn--xs"
            aria-label={`撤销本次 AI 修改 (${aiDiffCount})`}
            data-testid="studio-undo-ai"
            disabled={!canUndoAiTurn || rollingBack}
            title={
              canUndoAiTurn
                ? '安全撤销本轮 AI 修改：仅还原 AI 改动文件，保留你的手工改动'
                : '当前没有可撤销的本轮 AI 修改'
            }
            onClick={() => {
              setRollbackResult(null);
              setRollbackDialogOpen(true);
            }}
          >
            <StudioIcon name="undo" />
          </button>
          <StudioMenu label="调整布局" className="st-layout-menu" keepOpen trigger={<StudioIcon name="panel" />}>
            {/* 单会话 / 双会话并行切换 */}
            <div
              className="st-seg"
              role="group"
              aria-label="对话窗口模式"
              data-testid="studio-chat-split-switcher"
            >
              <button
                type="button"
                aria-pressed={chatSplitMode === 'single'}
                data-testid="studio-chat-split-single"
                className={chatSplitMode === 'single' ? 'is-active' : ''}
                onClick={() => switchChatSplitMode('single')}
                title="单一 AI 对话窗口"
              >
                单会话
              </button>
              <button
                type="button"
                aria-pressed={chatSplitMode === 'dual'}
                data-testid="studio-chat-split-dual"
                className={chatSplitMode === 'dual' ? 'is-active' : ''}
                onClick={() => switchChatSplitMode('dual')}
                title="上下双 AI 会话并行（点击任意会话设为焦点，批注将发往当前焦点会话）"
              >
                双会话
              </button>
            </div>
            {/* 专注模式 / 开发模式一键切换 */}
            <div className="st-seg" role="group" aria-label="布局模式" data-testid="studio-mode-switcher">
              <button
                type="button"
                aria-pressed={layoutMode === 'focus'}
                data-testid="studio-mode-focus"
                className={layoutMode === 'focus' ? 'is-active' : ''}
                onClick={() => switchLayoutMode('focus')}
              >
                专注模式
              </button>
              <button
                type="button"
                aria-pressed={layoutMode === 'dev'}
                data-testid="studio-mode-dev"
                className={layoutMode === 'dev' ? 'is-active' : ''}
                onClick={() => switchLayoutMode('dev')}
              >
                开发模式
              </button>
            </div>

            {/* 左右双屏 / 上下双屏一键切换 */}
            <div
              className="st-seg"
              role="group"
              aria-label="分屏方向"
              data-testid="studio-split-direction-switcher"
            >
              <button
                type="button"
                aria-pressed={splitDirection === 'horizontal'}
                data-testid="studio-split-horizontal"
                className={splitDirection === 'horizontal' ? 'is-active' : ''}
                onClick={() => switchSplitDirection('horizontal')}
                title="左右双屏（左 AI 对话 + 右实时预览）"
              >
                左右双屏
              </button>
              <button
                type="button"
                aria-pressed={splitDirection === 'vertical'}
                data-testid="studio-split-vertical"
                className={splitDirection === 'vertical' ? 'is-active' : ''}
                onClick={() => switchSplitDirection('vertical')}
                title="上下双屏（上实时预览 + 下 AI 对话）"
              >
                上下双屏
              </button>
            </div>

            {layoutMode === 'dev' && (
              <button
                type="button"
                className="st-btn st-btn--ghost st-btn--xs"
                data-testid="studio-toggle-tree"
                aria-pressed={!treeCollapsed}
                onClick={() => setTreeCollapsed((v) => !v)}
              >
                {treeCollapsed ? '显示文件树' : '隐藏文件树'}
              </button>
            )}

            <button
              type="button"
              className="st-btn st-btn--ghost st-btn--xs"
              data-testid="studio-toggle-chat"
              aria-pressed={!chatCollapsed}
              onClick={() => setChatCollapsed((v) => !v)}
            >
              {chatCollapsed ? '显示 AI 对话' : '折叠 AI 对话'}
            </button>
          </StudioMenu>
          <StudioMenu label="更多项目操作" trigger={<StudioIcon name="more" />}>
            <button
              type="button"
              className="st-btn st-btn--secondary st-btn--xs"
              data-testid="studio-save-as-template"
              onClick={() => setSaveTemplateOpen(true)}
            >
              另存为模板
            </button>
            {isRunning ? (
              <button
                type="button"
                className="st-btn st-btn--secondary st-btn--xs"
                data-testid="studio-stop-preview"
                disabled={runtimeActionBusy}
                onClick={() => void handleStopPreview()}
              >
                停止预览
              </button>
            ) : (
              <button
                type="button"
                className="st-btn st-btn--primary st-btn--xs"
                data-testid="studio-start-preview"
                disabled={runtimeActionBusy}
                onClick={() => void handleStartPreview()}
              >
                {runtimeActionBusy ? '启动中…' : '启动预览'}
              </button>
            )}
          </StudioMenu>
          <StudioMenu className="st-menu-primary" label="发布" trigger={<>发布 <StudioIcon name="down" size={13} /></>}>
            <button
              type="button"
              className="st-btn st-btn--primary st-btn--xs"
              data-testid="studio-build-button"
              disabled={!activeSessionId || buildBusy || buildState?.status === 'building'}
              title={
                activeSessionId
                  ? '调用适配器 build() 执行 vite build，并在底部构建面板流式展示日志'
                  : '请先启动实时预览（运行会话）再执行构建'
              }
              onClick={() => void handleBuild()}
            >
              {buildBusy || buildState?.status === 'building' ? '构建中…' : '构建 / 预览产物'}
            </button>
            <div className="st-preview-toolbar__ops" data-testid="studio-preview-deploy-repo-ops">
              <button
                type="button"
                className={`st-btn st-btn--secondary st-btn--xs${deployState?.localRuntime?.running ? ' is-live' : ''}`}
                data-testid="studio-deploy-open"
                title="配置部署服务器（默认本地）并一键部署"
                onClick={() => setDeployDialogTab('deploy')}
              >
                {deployState?.localRuntime?.running && (
                  <span className="st-status-dot is-ok" aria-hidden="true" />
                )}
                <span>
                  {deployState?.localRuntime?.running
                    ? `本地已部署 :${deployState.localRuntime.port}`
                    : deployState?.config.mode === 'ssh'
                      ? '部署 · SSH'
                      : deployState?.config.mode === 'custom'
                        ? '部署 · 自定义'
                        : '部署 / 服务器'}
                </span>
              </button>

              <button
                type="button"
                className="st-btn st-btn--ghost st-btn--xs"
                data-testid="studio-repo-open"
                title={
                  repoStatus?.remoteUrl
                    ? `代码仓库：${repoStatus.remoteUrl}（分支 ${repoStatus.branch}）`
                    : '配置 Git 代码仓库地址与分支'
                }
                onClick={() => setDeployDialogTab('repo')}
              >
                代码仓库{repoStatus?.dirtyCount ? ` (${repoStatus.dirtyCount})` : ''}
              </button>

              <button
                type="button"
                className="st-btn st-btn--primary st-btn--xs"
                data-testid="studio-repo-quick-push"
                disabled={quickPushing}
                title={
                  repoStatus?.remoteUrl
                    ? `一键提交并推送至 ${repoStatus.remoteName}/${repoStatus.branch}`
                    : '点击配置并一键推送到代码仓库'
                }
                onClick={() => void handleQuickPushRepo()}
              >
                {quickPushing ? '推送中…' : '一键推送'}
              </button>
            </div>
          </StudioMenu>
        </div>
      </header>

      {/* 主可拖拽折叠分栏 */}
      <div className="st-workspace__main">
        <StudioSplitLayout
          mode={layoutMode}
          direction={splitDirection}
          verticalPreviewPercent={verticalPreviewRatio}
          onVerticalPreviewPercentChange={(next) => {
            setVerticalPreviewRatio(next);
            writeVerticalPreviewRatio(prefStorage, next);
          }}
          leftTree={
            <StudioFileTree
              nodes={fileNodes}
              loading={filesLoading}
              selectedPath={selectedFilePath}
              onSelectFile={(path) => void handleSelectFile(path)}
              onRefresh={() => void loadFiles()}
            />
          }
          treeCollapsed={treeCollapsed}
          treePercent={devRatios.treeRatio}
          onTreePercentChange={(nextTree) => {
            setDevRatios((prev) => {
              const next = { ...prev, treeRatio: nextTree };
              writeDevPaneRatios(prefStorage, next);
              return next;
            });
          }}
          chatPane={
            chatSplitMode === 'dual' ? (
              <div
                ref={dualChatColRef}
                className="st-chat-dual"
                data-testid="studio-chat-dual-container"
              >
                <div
                  className="st-chat-dual__slot st-chat-dual__slot--top"
                  style={{ height: `${clampPercentage(dualChatRatio, 24, 76)}%` }}
                >
                  <StudioChatPanel
                    project={project}
                    currentRoute={routeValue}
                    diagnostics={diagnostics}
                    slotKey="primary"
                    paneLabel="会话 1"
                    isDualMode
                    isFocused={focusedChatSlot === 'primary'}
                    onFocus={() => setFocusedChatSlot('primary')}
                    onAgentLabelChange={(label) =>
                      setSlotAgentLabels((prev) =>
                        prev.primary === label ? prev : { ...prev, primary: label },
                      )
                    }
                    transport={chatTransport}
                    storage={chatStorage}
                    injectedPrompt={
                      injectedPrompt?.slot === 'primary'
                        ? { id: injectedPrompt.id, text: injectedPrompt.text }
                        : null
                    }
                    onPromptConsumed={() => setInjectedPrompt(null)}
                    directDispatch={
                      directDispatch?.slot === 'primary' ? directDispatch.payload : null
                    }
                    onDirectDispatchConsumed={() => setDirectDispatch(null)}
                    onBeforeTurn={handleBeforeTurn}
                    attachedElements={focusedChatSlot === 'primary' ? attachedElements : []}
                    onRemoveAttachedElement={(id) =>
                      setAttachedElements((prev) => prev.filter((item) => item.id !== id))
                    }
                    attachedErrors={focusedChatSlot === 'primary' ? attachedErrors : []}
                    onRemoveAttachedError={(id) =>
                      setAttachedErrors((prev) => prev.filter((item) => item.id !== id))
                    }
                    onClearAttachedContext={() => {
                      setAttachedElements([]);
                      setAttachedErrors([]);
                    }}
                    onTurnCompleted={(ok) => void handleTurnCompleted('primary', ok)}
                  />
                </div>
                <VerticalResizeHandle
                  label="调整双会话高度比例"
                  containerRef={dualChatColRef}
                  testId="studio-resizer-dual-chat"
                  currentPercent={dualChatRatio}
                  minPercent={24}
                  maxPercent={76}
                  onDragStateChange={setDraggingSplit}
                  onPercentChange={(next) => {
                    setDualChatRatio(next);
                    writeDualChatRatio(prefStorage, next);
                  }}
                  onReset={() => {
                    setDualChatRatio(50);
                    writeDualChatRatio(prefStorage, 50);
                  }}
                />
                <div className="st-chat-dual__slot st-chat-dual__slot--bottom">
                  <StudioChatPanel
                    project={project}
                    currentRoute={routeValue}
                    diagnostics={diagnostics}
                    slotKey="secondary"
                    paneLabel="会话 2"
                    isDualMode
                    isFocused={focusedChatSlot === 'secondary'}
                    onFocus={() => setFocusedChatSlot('secondary')}
                    onAgentLabelChange={(label) =>
                      setSlotAgentLabels((prev) =>
                        prev.secondary === label ? prev : { ...prev, secondary: label },
                      )
                    }
                    transport={chatTransport}
                    storage={chatStorage}
                    injectedPrompt={
                      injectedPrompt?.slot === 'secondary'
                        ? { id: injectedPrompt.id, text: injectedPrompt.text }
                        : null
                    }
                    onPromptConsumed={() => setInjectedPrompt(null)}
                    directDispatch={
                      directDispatch?.slot === 'secondary' ? directDispatch.payload : null
                    }
                    onDirectDispatchConsumed={() => setDirectDispatch(null)}
                    onBeforeTurn={handleBeforeTurn}
                    attachedElements={focusedChatSlot === 'secondary' ? attachedElements : []}
                    onRemoveAttachedElement={(id) =>
                      setAttachedElements((prev) => prev.filter((item) => item.id !== id))
                    }
                    attachedErrors={focusedChatSlot === 'secondary' ? attachedErrors : []}
                    onRemoveAttachedError={(id) =>
                      setAttachedErrors((prev) => prev.filter((item) => item.id !== id))
                    }
                    onClearAttachedContext={() => {
                      setAttachedElements([]);
                      setAttachedErrors([]);
                    }}
                    onTurnCompleted={(ok) => void handleTurnCompleted('secondary', ok)}
                  />
                </div>
              </div>
            ) : (
              <StudioChatPanel
                project={project}
                currentRoute={routeValue}
                diagnostics={diagnostics}
                slotKey="primary"
                isFocused
                onAgentLabelChange={(label) =>
                  setSlotAgentLabels((prev) =>
                    prev.primary === label ? prev : { ...prev, primary: label },
                  )
                }
                transport={chatTransport}
                storage={chatStorage}
                injectedPrompt={
                  injectedPrompt
                    ? { id: injectedPrompt.id, text: injectedPrompt.text }
                    : null
                }
                onPromptConsumed={() => setInjectedPrompt(null)}
                directDispatch={directDispatch ? directDispatch.payload : null}
                onDirectDispatchConsumed={() => setDirectDispatch(null)}
                onBeforeTurn={handleBeforeTurn}
                attachedElements={attachedElements}
                onRemoveAttachedElement={(id) =>
                  setAttachedElements((prev) => prev.filter((item) => item.id !== id))
                }
                attachedErrors={attachedErrors}
                onRemoveAttachedError={(id) =>
                  setAttachedErrors((prev) => prev.filter((item) => item.id !== id))
                }
                onClearAttachedContext={() => {
                  setAttachedElements([]);
                  setAttachedErrors([]);
                }}
                onTurnCompleted={(ok) => void handleTurnCompleted('primary', ok)}
              />
            )
          }
          chatCollapsed={chatCollapsed}
          chatPercent={layoutMode === 'dev' ? devRatios.chatRatio : focusChatRatio}
          onChatPercentChange={(nextChat) => {
            if (layoutMode === 'dev') {
              setDevRatios((prev) => {
                const next = { ...prev, chatRatio: nextChat };
                writeDevPaneRatios(prefStorage, next);
                return next;
              });
            } else {
              setFocusChatRatio(nextChat);
              writeFocusChatRatio(prefStorage, nextChat);
            }
          }}
          rightPane={rightPane}
          onDraggingChange={setDraggingSplit}
        />
      </div>

      {/* 实时状态条（同步阶段、HMR 耗时、错误数、改动数） */}
      <div className="st-status-strip" data-testid="studio-status-strip">
        <span className={`st-status-dot ${phaseDotTone(phase)}`} aria-hidden="true" />
        <span className="st-status-strip__item" data-testid="studio-status-phase">
          {RUNTIME_PHASE_LABELS[phase] ?? phase}
        </span>
        <span className="st-status-strip__sep" aria-hidden="true">·</span>
        <span className="st-status-strip__item mono" data-testid="studio-status-hmr">
          HMR {hmrDurationMs !== null ? `${hmrDurationMs}ms` : '—'}
        </span>
        <span className="st-status-strip__sep" aria-hidden="true">·</span>
        <button
          type="button"
          className={`st-status-strip__btn${errorCount > 0 ? ' is-error' : ''}`}
          data-testid="studio-status-errors"
          onClick={() => {
            setBottomTab('problems');
            if (!bottomOpen) toggleBottomOpen();
          }}
        >
          错误 {errorCount}
        </button>
        <span className="st-status-strip__sep" aria-hidden="true">·</span>
        <span className="st-status-strip__item mono" data-testid="studio-status-changes">
          改动 {changedCount}
        </span>
        <span className="st-status-strip__sep" aria-hidden="true">·</span>
        <button
          type="button"
          className={`st-status-strip__btn${dbDataSource?.target === 'production' ? ' is-prod' : ''}`}
          data-testid="studio-status-datasource"
          title={
            dbDataSource?.target === 'production'
              ? `当前预览联动生产环境${dbDataSource.apiTarget ? `（${dbDataSource.apiTarget}）` : ''}，点击前往「数据与权限」切换`
              : '当前预览使用本地测试数据库，点击前往「数据与权限」切换'
          }
          onClick={() => setRightTab('data')}
        >
          {dataSourceBadgeText}
        </button>
        {previewTarget?.proxyPort && (
          <span className="st-status-strip__right mono" data-testid="studio-status-isolation">
            跨源沙箱 :{previewTarget.proxyPort}
          </span>
        )}
        {rejectedBridgeCount > 0 && (
          <span
            className="st-status-strip__shield mono"
            data-testid="studio-bridge-rejected-count"
            title="已拦截并忽略的非法 nonce / 跨源 Bridge 消息数"
          >
            已拦截 {rejectedBridgeCount}
          </span>
        )}
      </div>
      {/* 底部可折叠运行日志 / 构建日志 / 错误问题面板 */}
      <StudioBottomPanel
        open={bottomOpen}
        height={bottomHeight}
        activeTab={bottomTab}
        logs={logs}
        diagnostics={diagnostics}
        onToggleOpen={toggleBottomOpen}
        onTabChange={setBottomTab}
        onHeightChange={handleBottomHeightChange}
        onClearLogs={(category) =>
          setLogs((prev) => prev.filter((item) => item.category !== category))
        }
        onSendDiagnosticToChat={handleSendDiagnosticToChat}
        build={buildState}
        artifactPreview={artifactPreview}
        artifactBusy={artifactBusy}
        onOpenArtifactDir={() => void handleRevealArtifacts()}
        onStartArtifactPreview={() => void handleStartArtifactPreview()}
        onStopArtifactPreview={() => void handleStopArtifactPreview()}
      />

      {rollbackDialogOpen && aiTurn && (
        <div
          className="st-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="确认撤销本次 AI 修改"
          data-testid="studio-rollback-dialog"
        >
          <div className="st-modal">
            <header className="st-modal__head">
              <h3>确认撤销本次 AI 修改？</h3>
              <button
                type="button"
                className="st-btn st-btn--ghost st-btn--xs"
                data-testid="studio-rollback-close"
                onClick={() => setRollbackDialogOpen(false)}
              >
                关闭
              </button>
            </header>
            <p className="st-modal__desc">
              仅还原本轮 AI 改动的文件，本轮开始前你的未提交手工改动不会被删除。
              本轮结束后又被手工修改过的文件会以冲突形式提示，<strong>不会盲目覆盖</strong>。
            </p>
            <ul className="st-rollback-file-list" data-testid="studio-rollback-file-list">
              {aiTurn.changes.map((change) => (
                <li key={change.path} data-testid={`studio-rollback-file-${change.path}`}>
                  <span className={`st-diff-kind is-${change.kind}`}>
                    {change.kind === 'create' ? '新增' : change.kind === 'delete' ? '删除' : '修改'}
                  </span>
                  <code className="mono">{change.path}</code>
                  <span className="mono st-rollback-file__nums">
                    +{change.additions ?? 0} -{change.deletions ?? 0}
                  </span>
                  {change.userDirty && (
                    <span className="st-badge st-badge--muted">含你的未提交改动（将保留）</span>
                  )}
                </li>
              ))}
            </ul>
            {aiTurn.userDirtyFiles.length > 0 && (
              <p className="st-modal__hint">
                本轮开始前已有未提交改动：<code className="mono">{aiTurn.userDirtyFiles.join(', ')}</code>
              </p>
            )}
            {rollbackResult && !rollbackResult.ok && (
              <div className="st-rollback-conflicts" role="alert" data-testid="studio-rollback-conflicts">
                <strong>有 {rollbackResult.conflicts.length} 个文件存在冲突，已跳过未覆盖：</strong>
                <ul>
                  {rollbackResult.conflicts.map((conflict) => (
                    <li key={conflict.path}>
                      <code className="mono">{conflict.path}</code> — {conflict.message}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <footer className="st-modal__foot">
              <button
                type="button"
                className="st-btn st-btn--ghost st-btn--sm"
                data-testid="studio-rollback-cancel"
                onClick={() => setRollbackDialogOpen(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="st-btn st-btn--primary st-btn--sm"
                data-testid="studio-rollback-confirm"
                disabled={rollingBack || aiTurn.status === 'rolled-back'}
                onClick={() => void handleConfirmRollback()}
              >
                {rollingBack ? '正在撤销…' : '确认撤销本轮 AI 修改'}
              </button>
            </footer>
          </div>
        </div>
      )}

      {saveTemplateOpen && (
        <SaveAsTemplateDialog
          api={api}
          project={project}
          onClose={() => setSaveTemplateOpen(false)}
        />
      )}

      {deployDialogTab && (
        <StudioDeployRepoDialog
          api={api}
          project={project}
          initialTab={deployDialogTab}
          deployState={deployState}
          repoStatus={repoStatus}
          onDeployStateChange={setDeployState}
          onRepoStatusChange={setRepoStatus}
          onPromptDeployToChat={handlePromptDeployToChat}
          focusTargetLabel={focusTargetLabel}
          onClose={() => setDeployDialogTab(null)}
        />
      )}
    </div>
  );
}
