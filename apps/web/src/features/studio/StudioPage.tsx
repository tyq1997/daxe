import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import { parseRoute, withQueryParam } from '../navigation/routes.ts';
import {
  defaultProjectTypeRegistry,
  FALLBACK_DESIGN_PRESETS,
  FALLBACK_OFFICIAL_TEMPLATES,
  type ProjectTypeRegistry,
  type StudioDesignPreset,
  type StudioEnvReport,
  type StudioProjectRecord,
  type StudioRuntimeStatus,
  type StudioTemplateItem,
} from './contracts.ts';
import { StudioCreateWizard } from './StudioCreateWizard.tsx';
import { StudioHome } from './StudioHome.tsx';
import { StudioImportWizard } from './StudioImportWizard.tsx';
import { StudioProjectsView } from './StudioProjectsView.tsx';
import { StudioTemplateMarket } from './templates/index.ts';
import { StudioWorkspace } from './StudioWorkspace.tsx';
import {
  createStudioApi,
  forgetStudioProjectLocally,
  type DaxeProjectRef,
  type StudioApi,
} from './studio-api.ts';

export type StudioViewMode = 'home' | 'projects' | 'create' | 'import' | 'market' | 'workspace';

export const STUDIO_ROUTE_ACTIVATED_EVENT = 'daex:studio-route-activated';

export interface StudioPageProps {
  api?: StudioApi;
  registry?: ProjectTypeRegistry;
  initialView?: StudioViewMode;
  initialProject?: StudioProjectRecord | null;
}

/**
 * Daxe Studio 开发工作台顶层路由页面（`#/studio`）：
 * 协调首页、数据驱动新建向导、本地目录导入向导与壳内直嵌工作台四大视图。
 */
export function StudioPage({
  api: injectedApi,
  registry = defaultProjectTypeRegistry,
  initialView,
  initialProject = null,
}: StudioPageProps): ReactElement {
  const api = useMemo(() => injectedApi ?? createStudioApi(), [injectedApi]);
  const initialHashQuery = useMemo(
    () => parseRoute(typeof location === 'undefined' ? '' : location.hash).query,
    [],
  );

  const [view, setView] = useState<StudioViewMode>(() => {
    if (initialView) return initialView;
    if (initialProject) return 'workspace';
    const v = initialHashQuery.get('view');
    if (v === 'projects' || v === 'create' || v === 'import' || v === 'market') return v;
    return 'home';
  });
  const [returnView, setReturnView] = useState<'home' | 'projects' | 'market'>('home');

  const [projects, setProjects] = useState<StudioProjectRecord[]>([]);
  const [daxeProjects, setDaxeProjects] = useState<DaxeProjectRef[]>([]);
  const [daxeProjectsLoaded, setDaxeProjectsLoaded] = useState(false);
  const [templates, setTemplates] = useState<StudioTemplateItem[]>([...FALLBACK_OFFICIAL_TEMPLATES]);
  const [designPresets, setDesignPresets] = useState<StudioDesignPreset[]>([...FALLBACK_DESIGN_PRESETS]);
  const [loadingProjects, setLoadingProjects] = useState(true);

  const [envReport, setEnvReport] = useState<StudioEnvReport | null>(null);
  const [envLoading, setEnvLoading] = useState(false);
  const [envError, setEnvError] = useState('');

  const [wizardDaxeProjectId, setWizardDaxeProjectId] = useState<string | undefined>(undefined);
  const [wizardTemplateId, setWizardTemplateId] = useState<string | undefined>(undefined);
  const [wizardPresetId, setWizardPresetId] = useState<string>();
  const [activeProject, setActiveProject] = useState<StudioProjectRecord | null>(initialProject);
  const [activeSession, setActiveSession] = useState<StudioRuntimeStatus | null>(
    initialProject?.activeSession ?? null,
  );
  const [autoStartOnEnter, setAutoStartOnEnter] = useState(false);

  const syncHashProject = useCallback((projectId: string | null) => {
    if (typeof history === 'undefined' || typeof location === 'undefined') return;
    const base = location.hash.startsWith('#/studio') ? location.hash : '#/studio';
    const cleaned = withQueryParam(base, 'view', null);
    const next = withQueryParam(cleaned, 'project', projectId);
    if (next !== location.hash) history.replaceState(null, '', next);
  }, []);

  const refreshEnv = useCallback(async (signal?: AbortSignal) => {
    setEnvLoading(true);
    setEnvError('');
    try {
      const report = await api.checkEnv(signal);
      if (!signal?.aborted) setEnvReport(report);
    } catch (cause) {
      if (!signal?.aborted) {
        setEnvError(cause instanceof Error ? cause.message : '环境检测失败');
      }
    } finally {
      if (!signal?.aborted) setEnvLoading(false);
    }
  }, [api]);

  const refreshProjects = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const studioList = await api.listStudioProjects(signal);
        if (!signal?.aborted) setProjects(studioList);
      } catch {
        /* 保持当前列表快照 */
      }
    },
    [api],
  );

  const loadBootstrap = useCallback(async (signal: AbortSignal) => {
    setLoadingProjects(true);
    // 首页不自动拉取已有 Daxe 项目，避免误导入不准确的项目；仅加载用户在 Studio 新建/手动添加的项目。
    const [studioList, tplRes, presetRes] = await Promise.all([
      api.listStudioProjects(signal).catch(() => [] as StudioProjectRecord[]),
      api.listTemplates(undefined, signal).catch(() => ({
        items: [...FALLBACK_OFFICIAL_TEMPLATES],
        fromFallback: true,
      })),
      api.listDesignPresets(signal).catch(() => ({
        items: [...FALLBACK_DESIGN_PRESETS],
        fromFallback: true,
      })),
    ]);
    if (signal.aborted) return;
    setProjects(studioList);
    setTemplates(tplRes.items);
    setDesignPresets(presetRes.items);
    setLoadingProjects(false);

    // 若深链携带 ?project=<id>，直接恢复对应工作台
    const deepProjectId = initialHashQuery.get('project');
    if (deepProjectId && !activeProject) {
      const found =
        studioList.find((p) => p.id === deepProjectId || p.daxeProjectId === deepProjectId) ??
        (await api.getStudioProject(deepProjectId, signal).catch(() => null));
      if (!signal.aborted && found) {
        setActiveProject(found);
        setActiveSession(found.activeSession ?? null);
        setAutoStartOnEnter(true);
        setView('workspace');
      }
    }
  }, [api, initialHashQuery, activeProject]);

  // 仅当用户主动进入新建/导入向导时，再按需加载可选的 Daxe 项目关联下拉列表
  useEffect(() => {
    if ((view !== 'create' && view !== 'import') || daxeProjectsLoaded) return;
    const controller = new AbortController();
    void api
      .listDaxeProjects(controller.signal)
      .then((items) => {
        if (!controller.signal.aborted) {
          setDaxeProjects(items);
          setDaxeProjectsLoaded(true);
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, [api, view, daxeProjectsLoaded]);

  const reloadTemplates = useCallback(async () => {
    try {
      const res = await api.listTemplates(undefined);
      setTemplates(res.items);
    } catch {
      // 市场列表仍可独立加载；保持已有模板快照
    }
  }, [api]);

  const reloadDesignPresets = useCallback(async () => {
    try {
      const res = await api.listDesignPresets();
      setDesignPresets(res.items);
    } catch {
      // 保留已有视觉风格快照
    }
  }, [api]);

  const openCreateWithTemplate = useCallback((template: StudioTemplateItem, presetId?: string) => {
    setTemplates((prev) =>
      prev.some((item) => item.id === template.id)
        ? prev.map((item) => (item.id === template.id ? template : item))
        : [...prev, template],
    );
    setWizardTemplateId(template.id);
    setWizardPresetId(presetId);
    setWizardDaxeProjectId(undefined);
    setReturnView('market');
    setView('create');
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadBootstrap(controller.signal);
    return () => controller.abort();
  }, [loadBootstrap]);

  // 进入「我的项目」时自动刷新最新项目列表（确保通过 MCP 导入/新建的项目立即显现）
  useEffect(() => {
    if (view !== 'projects') return;
    const controller = new AbortController();
    void refreshProjects(controller.signal);
    const onFocus = () => {
      if (typeof document === 'undefined' || !document.hidden) {
        void refreshProjects();
      }
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      controller.abort();
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [view, refreshProjects]);

  // 仅当进入「我的项目」或「新建项目」时再按需触发一次运行环境检测，保持极简首页零干扰
  useEffect(() => {
    if ((view !== 'projects' && view !== 'create') || envReport || envLoading) return;
    const controller = new AbortController();
    void refreshEnv(controller.signal);
    return () => controller.abort();
  }, [view, envReport, envLoading, refreshEnv]);

  const defaultBaseDir = useMemo(() => {
    try {
      return globalThis.localStorage?.getItem('daex.workspace') ?? '';
    } catch {
      return '';
    }
  }, []);

  const enterWorkspace = useCallback(
    (project: StudioProjectRecord, session: StudioRuntimeStatus | null, autoStart: boolean) => {
      setProjects((prev) => [project, ...prev.filter((item) => item.id !== project.id)]);
      setActiveProject(project);
      setActiveSession(session ?? project.activeSession ?? null);
      setAutoStartOnEnter(autoStart);
      setView('workspace');
      syncHashProject(project.id);
    },
    [syncHashProject],
  );

  const returnHome = useCallback(() => {
    setView('home');
    setAutoStartOnEnter(false);
    syncHashProject(null);
  }, [syncHashProject]);

  // 路由切换回开发工作台（Keep-Alive 复用现场）：
  // - 点击左侧栏 `#/studio`（无 query 参数）时完整保留当前所在界面与输入状态，若处于工作台则同步恢复 URL `?project=`；
  // - 携带明确 `?project=<id>` 或 `?view=create|import|market` 深链时，按深链切换。
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onActivated = (event: Event): void => {
      // 切回开发工作台时静默刷新项目列表，实时同步 MCP 导入或新建的项目
      void refreshProjects();
      const detail = (event as CustomEvent<{ hash?: string }>).detail;
      const hash = detail?.hash ?? (typeof location === 'undefined' ? '' : location.hash);
      const query = parseRoute(hash).query;
      const deepProjectId = query.get('project');
      const deepView = query.get('view');

      if (deepProjectId) {
        if (activeProject && (activeProject.id === deepProjectId || activeProject.daxeProjectId === deepProjectId)) {
          if (view !== 'workspace') setView('workspace');
          return;
        }
        const localHit = projects.find(
          (p) => p.id === deepProjectId || p.daxeProjectId === deepProjectId,
        );
        if (localHit) {
          enterWorkspace(localHit, localHit.activeSession ?? null, true);
          return;
        }
        void api
          .getStudioProject(deepProjectId)
          .then((found) => {
            if (found) enterWorkspace(found, found.activeSession ?? null, true);
          })
          .catch(() => {});
        return;
      }

      if (deepView === 'projects' || deepView === 'create' || deepView === 'import' || deepView === 'market') {
        setView(deepView);
        return;
      }

      if (view === 'workspace' && activeProject) {
        syncHashProject(activeProject.id);
      }
    };
    window.addEventListener(STUDIO_ROUTE_ACTIVATED_EVENT, onActivated);
    return () => window.removeEventListener(STUDIO_ROUTE_ACTIVATED_EVENT, onActivated);
  }, [api, view, activeProject, projects, enterWorkspace, syncHashProject, refreshProjects]);

  const openCreateView = useCallback(
    (from: 'home' | 'projects' | 'market', daxeProjectId?: string) => {
      setWizardDaxeProjectId(daxeProjectId);
      setWizardTemplateId(undefined);
      setWizardPresetId(undefined);
      setReturnView(from);
      setView('create');
    },
    [],
  );

  const openImportView = useCallback(
    (from: 'home' | 'projects', daxeProjectId?: string) => {
      setWizardDaxeProjectId(daxeProjectId);
      setReturnView(from);
      setView('import');
    },
    [],
  );

  const openWorkspaceProject = useCallback(
    (project: StudioProjectRecord) => {
      // 打开项目即自动开启实时预览（若后端已有就绪会话则复用，不再重复启动）
      enterWorkspace(project, project.activeSession ?? null, true);
      void api
        .getStudioProject(project.id)
        .then((detail) => {
          if (detail?.activeSession) {
            setActiveProject(detail);
            setActiveSession(detail.activeSession);
          }
        })
        .catch(() => {});
    },
    [api, enterWorkspace],
  );

  const handleDeleteProject = useCallback(
    async (project: StudioProjectRecord) => {
      if (api.deleteStudioProject) {
        await api.deleteStudioProject(project.id, project.rootPath);
      } else {
        forgetStudioProjectLocally(project.id, project.rootPath);
      }
      setProjects((prev) => prev.filter((item) => item.id !== project.id));
      if (activeProject?.id === project.id) {
        setActiveProject(null);
        setActiveSession(null);
        setAutoStartOnEnter(false);
        syncHashProject(null);
      }
    },
    [api, activeProject?.id, syncHashProject],
  );

  return (
    <div className="st-root" data-testid="studio-page">
      {view === 'home' && (
        <StudioHome
          projects={projects}
          templates={templates}
          presets={designPresets}
          onOpenProject={openWorkspaceProject}
          onStartImport={() => openImportView('home')}
          onStartCreate={() => openCreateView('home')}
          onOpenProjects={() => setView('projects')}
          onOpenTemplates={() => setView('market')}
        />
      )}

      {view === 'projects' && (
        <StudioProjectsView
          projects={projects}
          loading={loadingProjects}
          envReport={envReport}
          envLoading={envLoading}
          envError={envError}
          onRefreshEnv={() => void refreshEnv()}
          onBack={returnHome}
          onStartCreate={() => openCreateView('projects')}
          onStartImport={() => openImportView('projects')}
          onOpenProject={openWorkspaceProject}
          onDeleteProject={handleDeleteProject}
        />
      )}

      {view === 'market' && (
        <StudioTemplateMarket
          api={api}
          templates={templates}
          designPresets={designPresets}
          onBack={returnHome}
          onUseTemplate={openCreateWithTemplate}
          onTemplatesChanged={() => void reloadTemplates()}
          onDesignPresetsChanged={() => void reloadDesignPresets()}
        />
      )}

      {view === 'create' && (
        <StudioCreateWizard
          api={api}
          registry={registry}
          templates={templates}
          designPresets={designPresets}
          daxeProjects={daxeProjects}
          initialDaxeProjectId={wizardDaxeProjectId}
          initialTemplateId={wizardTemplateId}
          initialPresetId={wizardPresetId}
          defaultBaseDir={defaultBaseDir}
          backLabel={
            returnView === 'projects'
              ? '← 返回我的项目'
              : returnView === 'market'
                ? '← 返回模板库'
                : '← 返回开发工作台'
          }
          onCancel={() => setView(returnView)}
          onCreated={({ project, session, autoStartPreview }) =>
            enterWorkspace(project, session, autoStartPreview)
          }
        />
      )}

      {view === 'import' && (
        <StudioImportWizard
          api={api}
          daxeProjects={daxeProjects}
          initialDaxeProjectId={wizardDaxeProjectId}
          backLabel={returnView === 'projects' ? '← 返回我的项目' : '← 返回开发工作台'}
          onCancel={() => setView(returnView)}
          onImported={({ project, session, autoStartPreview }) =>
            enterWorkspace(project, session, autoStartPreview)
          }
        />
      )}

      {view === 'workspace' && activeProject && (
        <StudioWorkspace
          key={activeProject.id}
          api={api}
          project={activeProject}
          initialSession={activeSession}
          autoStartPreview={autoStartOnEnter}
          onBackHome={returnHome}
        />
      )}
    </div>
  );
}
