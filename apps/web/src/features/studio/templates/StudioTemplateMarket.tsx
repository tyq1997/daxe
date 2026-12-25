import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import {
  type StudioDesignPreset,
  type StudioTemplateDetail,
  type StudioTemplateFileNode,
  type StudioTemplateItem,
  type StudioTemplateMarketQuery,
  type StudioTemplateRegistryItem,
} from '../contracts.ts';
import type { StudioApi } from '../studio-api.ts';
import { StudioDialog, StudioIcon, StudioMenu } from '../StudioControls.tsx';
import { StudioTemplateMockup, StudioSwatches } from '../StudioTemplateVisualPreview.tsx';

export interface StudioTemplateMarketProps {
  api: StudioApi;
  templates: readonly StudioTemplateItem[];
  designPresets: readonly StudioDesignPreset[];
  onBack: () => void;
  onUseTemplate: (template: StudioTemplateItem, presetId?: string) => void;
  onTemplatesChanged?: () => void;
  onDesignPresetsChanged?: () => void;
}

type MarketTab = 'market' | 'mine' | 'team' | 'registries' | 'styles';
type Visibility = 'private' | 'team' | 'public';

const SOURCE_TYPE_LABELS: Record<string, string> = {
  builtin: '官方内置',
  upload_zip: 'ZIP 上传',
  local_project: '项目导出',
  git_repo: 'Git 仓库',
  registry_remote: '远程市场源',
};

const PROJECT_TYPE_LABELS: Record<string, string> = {
  web: 'Web 应用',
  app: 'App',
  game: '游戏',
  server: '后端服务',
  ai: 'AI 应用',
  custom: '自定义',
};

const VISIBILITY_LABELS: Record<string, string> = {
  private: '私有',
  team: '团队可见',
  public: '公开',
};

function splitTags(raw: string): string[] | undefined {
  const tags = raw
    .split(/[,，]/)
    .map((item) => item.trim())
    .filter(Boolean);
  return tags.length > 0 ? tags : undefined;
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** 浏览器 File → base64（去掉 data URL 前缀）；jsdom 单测同样可用。 */
export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const raw = typeof reader.result === 'string' ? reader.result : '';
      const comma = raw.indexOf(',');
      resolve(comma >= 0 ? raw.slice(comma + 1) : raw);
    };
    reader.onerror = () => reject(new Error(`无法读取文件：${file.name}`));
    reader.readAsDataURL(file);
  });
}

function FileTreeNodeView({ nodes }: { nodes: readonly StudioTemplateFileNode[] }): ReactElement {
  return (
    <ul className="st-file-tree">
      {nodes.map((node) => (
        <li key={node.path} data-path={node.path}>
          {node.type === 'directory' ? (
            <>
              <span className="st-file-tree__dir">📁 {node.name}</span>
              {node.children && node.children.length > 0 && <FileTreeNodeView nodes={node.children} />}
            </>
          ) : (
            <span className="st-file-tree__file">📄 {node.name}</span>
          )}
        </li>
      ))}
    </ul>
  );
}

/**
 * 模板市场视图（TAN-11271）：
 * - 「模板市场」按项目类型 / 来源 / 可见性 / 标签 / 关键词 / 热度筛选，卡片预览 + 详情（目录树、变量、依赖与脚本声明、版本历史）；
 * - 「我的/团队模板」管理可见性、删除与上传 ZIP / Git 登记；
 * - 「市场源」管理外部 registry.json 订阅与同步；
 * - 「视觉风格」上传/粘贴团队共享自定义 DESIGN.md 并管理。
 */
export function StudioTemplateMarket({
  api,
  templates,
  designPresets,
  onBack,
  onUseTemplate,
  onTemplatesChanged,
  onDesignPresetsChanged,
}: StudioTemplateMarketProps): ReactElement {
  const [styleId, setStyleId] = useState<string>();
  const [scope, setScope] = useState('');
  const [tab, setTab] = useState<MarketTab>('market');
  const [q, setQ] = useState('');
  const [projectType, setProjectType] = useState('');
  const [sourceType, setSourceType] = useState('');
  const visibility = tab === 'team' ? 'team' : scope;
  const [tag, setTag] = useState('');
  const [sort, setSort] = useState<'popular' | 'recent' | 'name'>('popular');
  const [items, setItems] = useState<StudioTemplateItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState('');
  const [refreshKey, setRefreshKey] = useState(0);
  const [notice, setNotice] = useState('');

  const [selected, setSelected] = useState<StudioTemplateDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState('');

  const [dialog, setDialog] = useState<'zip' | 'git' | null>(null);

  // ZIP 上传表单
  const [zipFile, setZipFile] = useState<File | null>(null);
  const [zipName, setZipName] = useState('');
  const [zipDescription, setZipDescription] = useState('');
  const [zipVisibility, setZipVisibility] = useState<Visibility>('private');
  const [zipTeamId, setZipTeamId] = useState('');
  const [zipTags, setZipTags] = useState('');
  const [zipCategory, setZipCategory] = useState('');
  const [zipBusy, setZipBusy] = useState(false);
  const [zipError, setZipError] = useState('');
  const [dragActive, setDragActive] = useState(false);

  // Git 登记表单
  const [gitUrl, setGitUrl] = useState('');
  const [gitRef, setGitRef] = useState('');
  const [gitSubdir, setGitSubdir] = useState('');
  const [gitName, setGitName] = useState('');
  const [gitDescription, setGitDescription] = useState('');
  const [gitVisibility, setGitVisibility] = useState<Visibility>('private');
  const [gitTeamId, setGitTeamId] = useState('');
  const [gitTags, setGitTags] = useState('');
  const [gitBusy, setGitBusy] = useState(false);
  const [gitError, setGitError] = useState('');

  // registry 源
  const [registries, setRegistries] = useState<StudioTemplateRegistryItem[]>([]);
  const [registriesLoading, setRegistriesLoading] = useState(false);
  const [registryError, setRegistryError] = useState('');
  const [registryUrl, setRegistryUrl] = useState('');
  const [registryName, setRegistryName] = useState('');
  const [registryVisibility, setRegistryVisibility] = useState<Visibility>('private');
  const [registryBusy, setRegistryBusy] = useState(false);

  // 自定义 DESIGN.md
  const [presetName, setPresetName] = useState('');
  const [presetDescription, setPresetDescription] = useState('');
  const [presetMarkdown, setPresetMarkdown] = useState('');
  const [presetTags, setPresetTags] = useState('');
  const [presetThemeMode, setPresetThemeMode] = useState<'light' | 'dark' | 'both'>('both');
  const [presetVisibility, setPresetVisibility] = useState<Visibility>('team');
  const [presetBusy, setPresetBusy] = useState(false);
  const [presetError, setPresetError] = useState('');

  const bumpRefresh = useCallback(() => setRefreshKey((key) => key + 1), []);

  // 列表加载
  useEffect(() => {
    if (tab !== 'market' && tab !== 'mine' && tab !== 'team') return;
    const controller = new AbortController();
    const run = async (): Promise<void> => {
      setLoading(true);
      setListError('');
      try {
        if (api.listMarketTemplates) {
          const query: StudioTemplateMarketQuery = {
            sort,
            limit: 60,
            ...(q.trim() ? { q: q.trim() } : {}),
            ...(projectType ? { projectType: projectType as StudioTemplateItem['projectType'] } : {}),
            ...(sourceType ? { sourceType: sourceType as StudioTemplateItem['sourceType'] } : {}),
            ...(visibility ? { visibility: visibility as StudioTemplateItem['visibility'] } : {}),
            ...(tag.trim() ? { tag: tag.trim() } : {}),
            ...(tab === 'mine' ? { mine: true as const } : {}),
          };
          const res = await api.listMarketTemplates(query, controller.signal);
          if (!controller.signal.aborted) {
            setItems(res.items);
            setTotal(res.total);
          }
        } else {
          // 服务端尚未提供 S9 接口时的本地兜底（只用已有模板列表做过滤）
          const keyword = q.trim().toLowerCase();
          let local = templates.filter((item) => {
            if (tab === 'mine' && item.sourceType === 'builtin') return false;
            if (projectType && item.projectType !== projectType) return false;
            if (sourceType && item.sourceType !== sourceType) return false;
            if (visibility && item.visibility !== visibility) return false;
            if (tag.trim() && !item.tags.some((t) => t.toLowerCase() === tag.trim().toLowerCase())) return false;
            if (keyword) {
              const hay = [item.id, item.name, item.description, item.category ?? '', ...item.tags]
                .join(' ')
                .toLowerCase();
              if (!hay.includes(keyword)) return false;
            }
            return true;
          });
          local = [...local].sort((a, b) => {
            if (sort === 'name') return a.name.localeCompare(b.name, 'zh-CN');
            if (sort === 'popular') return (b.usageCount ?? 0) - (a.usageCount ?? 0);
            return (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '');
          });
          if (!controller.signal.aborted) {
            setItems(local);
            setTotal(local.length);
          }
        }
      } catch (cause) {
        if (!controller.signal.aborted && !(cause instanceof Error && cause.name === 'AbortError')) {
          setListError(errorMessage(cause));
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    };
    void run();
    return () => controller.abort();
  }, [api, tab, q, projectType, sourceType, visibility, tag, sort, refreshKey, templates]);

  // 市场源列表
  useEffect(() => {
    if (tab !== 'registries') return;
    const controller = new AbortController();
    const run = async (): Promise<void> => {
      setRegistriesLoading(true);
      setRegistryError('');
      try {
        if (!api.listRegistries) return;
        const res = await api.listRegistries(controller.signal);
        if (!controller.signal.aborted) setRegistries(res.items);
      } catch (cause) {
        if (!controller.signal.aborted) setRegistryError(errorMessage(cause));
      } finally {
        if (!controller.signal.aborted) setRegistriesLoading(false);
      }
    };
    void run();
    return () => controller.abort();
  }, [api, tab, refreshKey]);

  const detailRequest = useRef<AbortController | null>(null);
  useEffect(() => () => detailRequest.current?.abort(), []);

  const closeDetail = () => {
    detailRequest.current?.abort();
    setSelected(null);
    setDetailError('');
    setDetailLoading(false);
  };

  const openDetail = async (id: string): Promise<void> => {
    closeDetail();
    const controller = new AbortController();
    detailRequest.current = controller;
    setDetailLoading(true);
    try {
      if (api.getTemplateDetail) {
        const detail = await api.getTemplateDetail(id, controller.signal);
        if (controller.signal.aborted) return;
        setSelected(detail);
      } else {
        const found = items.find((item) => item.id === id) ?? templates.find((item) => item.id === id);
        if (!found) throw new Error('未找到模板');
        setSelected({ ...found, files: [], fileTree: [], versions: [] });
      }
    } catch (cause) {
      if (!controller.signal.aborted) setDetailError(errorMessage(cause));
    } finally {
      if (!controller.signal.aborted) setDetailLoading(false);
    }
  };

  const handleZipFile = (file: File | null): void => {
    setZipFile(file);
    if (file && !zipName.trim()) setZipName(file.name.replace(/\.zip$/i, ''));
  };

  const submitZip = async (): Promise<void> => {
    if (!zipFile) {
      setZipError('请选择或拖入 ZIP 文件');
      return;
    }
    if (!api.uploadTemplateZip) {
      setZipError('当前服务端尚未挂载模板上传接口');
      return;
    }
    setZipBusy(true);
    setZipError('');
    try {
      const contentBase64 = await fileToBase64(zipFile);
      const result = await api.uploadTemplateZip({
        fileName: zipFile.name,
        contentBase64,
        ...(zipName.trim() ? { name: zipName.trim() } : {}),
        ...(zipDescription.trim() ? { description: zipDescription.trim() } : {}),
        visibility: zipVisibility,
        ...(zipTeamId.trim() ? { teamId: zipTeamId.trim() } : {}),
        ...(splitTags(zipTags) ? { tags: splitTags(zipTags) } : {}),
        ...(zipCategory.trim() ? { category: zipCategory.trim() } : {}),
      });
      setDialog(null);
      setZipFile(null);
      setZipName('');
      setZipDescription('');
      setZipTags('');
      setZipCategory('');
      setTab('mine');
      setSelected(result.template);
      setNotice(
        `已上传模板「${result.template.name}」（${VISIBILITY_LABELS[result.template.visibility] ?? result.template.visibility}）` +
          (result.filteredFiles.length > 0 ? `，自动过滤 ${result.filteredFiles.length} 个敏感/忽略文件` : ''),
      );
      bumpRefresh();
      onTemplatesChanged?.();
    } catch (cause) {
      setZipError(errorMessage(cause));
    } finally {
      setZipBusy(false);
    }
  };

  const submitGit = async (): Promise<void> => {
    if (!gitUrl.trim()) {
      setGitError('请填写 Git 仓库地址（https:// / ssh:// / git@host:repo）');
      return;
    }
    if (!api.createTemplateFromGit) {
      setGitError('当前服务端尚未挂载 Git 模板登记接口');
      return;
    }
    setGitBusy(true);
    setGitError('');
    try {
      const result = await api.createTemplateFromGit({
        repoUrl: gitUrl.trim(),
        ...(gitRef.trim() ? { ref: gitRef.trim() } : {}),
        ...(gitSubdir.trim() ? { subdir: gitSubdir.trim() } : {}),
        ...(gitName.trim() ? { name: gitName.trim() } : {}),
        ...(gitDescription.trim() ? { description: gitDescription.trim() } : {}),
        visibility: gitVisibility,
        ...(gitTeamId.trim() ? { teamId: gitTeamId.trim() } : {}),
        ...(splitTags(gitTags) ? { tags: splitTags(gitTags) } : {}),
      });
      setDialog(null);
      setGitUrl('');
      setGitRef('');
      setGitSubdir('');
      setGitName('');
      setGitDescription('');
      setGitTags('');
      setTab('mine');
      setSelected(result.template);
      setNotice(`已登记 Git 模板「${result.template.name}」`);
      bumpRefresh();
      onTemplatesChanged?.();
    } catch (cause) {
      setGitError(errorMessage(cause));
    } finally {
      setGitBusy(false);
    }
  };

  const createAndSyncRegistry = async (): Promise<void> => {
    if (!registryUrl.trim()) {
      setRegistryError('请填写 registry.json 地址');
      return;
    }
    if (!api.createRegistry) {
      setRegistryError('当前服务端尚未挂载模板市场源接口');
      return;
    }
    setRegistryBusy(true);
    setRegistryError('');
    try {
      const created = await api.createRegistry({
        url: registryUrl.trim(),
        ...(registryName.trim() ? { name: registryName.trim() } : {}),
        visibility: registryVisibility,
      });
      setRegistryUrl('');
      setRegistryName('');
      if (api.syncRegistry) {
        const sync = await api.syncRegistry(created.id);
        setNotice(
          `市场源「${created.name}」同步完成：${sync.synced} 个模板` +
            (sync.failed.length > 0 ? `，${sync.failed.length} 个失败` : ''),
        );
      } else {
        setNotice(`已添加市场源「${created.name}」`);
      }
      bumpRefresh();
      onTemplatesChanged?.();
    } catch (cause) {
      setRegistryError(errorMessage(cause));
    } finally {
      setRegistryBusy(false);
    }
  };

  const syncRegistry = async (id: string, name: string): Promise<void> => {
    if (!api.syncRegistry) return;
    setRegistryError('');
    try {
      const sync = await api.syncRegistry(id);
      setNotice(
        `市场源「${name}」同步完成：${sync.synced} 个模板` +
          (sync.failed.length > 0 ? `，${sync.failed.length} 个失败` : ''),
      );
      bumpRefresh();
      onTemplatesChanged?.();
    } catch (cause) {
      setRegistryError(errorMessage(cause));
    }
  };

  const deleteRegistry = async (id: string): Promise<void> => {
    if (!api.deleteRegistry) return;
    setRegistryError('');
    try {
      await api.deleteRegistry(id);
      setNotice('已删除市场源及其同步模板');
      bumpRefresh();
      onTemplatesChanged?.();
    } catch (cause) {
      setRegistryError(errorMessage(cause));
    }
  };

  const submitPreset = async (): Promise<void> => {
    if (!presetMarkdown.trim()) {
      setPresetError('请上传或粘贴 DESIGN.md 内容');
      return;
    }
    if (!api.createDesignPreset) {
      setPresetError('当前服务端尚未挂载自定义视觉风格接口');
      return;
    }
    setPresetBusy(true);
    setPresetError('');
    try {
      const preset = await api.createDesignPreset({
        name: presetName.trim() || '自定义视觉风格',
        ...(presetDescription.trim() ? { description: presetDescription.trim() } : {}),
        designMarkdown: presetMarkdown,
        visibility: presetVisibility,
        themeMode: presetThemeMode,
        ...(splitTags(presetTags) ? { tags: splitTags(presetTags) } : {}),
      });
      setPresetName('');
      setPresetDescription('');
      setPresetMarkdown('');
      setPresetTags('');
      setNotice(`已上传自定义视觉风格「${preset.name}」`);
      onDesignPresetsChanged?.();
    } catch (cause) {
      setPresetError(errorMessage(cause));
    } finally {
      setPresetBusy(false);
    }
  };

  const removePreset = async (id: string): Promise<void> => {
    if (!api.deleteDesignPreset) return;
    setPresetError('');
    try {
      await api.deleteDesignPreset(id);
      setNotice('已删除自定义视觉风格');
      onDesignPresetsChanged?.();
    } catch (cause) {
      setPresetError(errorMessage(cause));
    }
  };

  const updateVisibility = async (id: string, next: Visibility): Promise<void> => {
    if (!api.updateTemplate) return;
    setListError('');
    try {
      await api.updateTemplate(id, { visibility: next });
      setNotice(`已更新模板可见性为「${VISIBILITY_LABELS[next]}」`);
      setSelected((prev) =>
        prev && prev.id === id ? { ...prev, visibility: next } : prev,
      );
      bumpRefresh();
      onTemplatesChanged?.();
    } catch (cause) {
      setListError(errorMessage(cause));
    }
  };

  const removeTemplate = async (item: { id: string; sourceType: string; name: string }): Promise<void> => {
    if (!api.deleteTemplate) return;
    setListError('');
    try {
      const result = await api.deleteTemplate(item.id);
      setNotice(result.disabled ? '已禁用模板' : `已删除模板「${item.name}」`);
      if (selected?.id === item.id) setSelected(null);
      bumpRefresh();
      onTemplatesChanged?.();
    } catch (cause) {
      setListError(errorMessage(cause));
    }
  };

  const browsing = tab !== 'registries' && tab !== 'styles';
  const filters = [projectType, sourceType, tab === 'team' ? '' : scope, tag.trim()].filter(Boolean).length;
  const resetFilters = () => {
    setProjectType('');
    setSourceType('');
    setScope('');
    setTag('');
  };
  const presetFor = (item: StudioTemplateItem) => item.supportsDesignPreset
    ? designPresets.find((preset) => preset.id === (styleId ?? item.defaultDesignPresetId)) ?? null
    : null;
  const changeTab = (next: MarketTab) => {
    setTab(next);
    setNotice('');
    closeDetail();
  };
  const selectedDeclarations = selected?.declarations;
  const dependencyEntries = useMemo(
    () => Object.entries(selectedDeclarations?.dependencies ?? {}),
    [selectedDeclarations],
  );
  const devDependencyEntries = useMemo(
    () => Object.entries(selectedDeclarations?.devDependencies ?? {}),
    [selectedDeclarations],
  );
  const scriptEntries = useMemo(
    () => Object.entries(selectedDeclarations?.scripts ?? {}),
    [selectedDeclarations],
  );

  return (
    <div className="st-market st-library" data-testid="studio-template-market">
      <div className="st-library-inner">
      <header className="st-collection-head">
        <button className="st-plain" data-testid="studio-market-back" onClick={onBack}>
          <StudioIcon name="back" /> 我的项目
        </button>
        <h1>{browsing ? '模板库' : tab === 'styles' ? '视觉风格' : '市场源'}</h1>
        <StudioMenu label="导入模板" className="st-menu-primary"
          trigger={<><StudioIcon name="plus" />导入模板<StudioIcon name="down" size={13} /></>}>
          <button
            type="button"
            className="st-btn st-btn--ghost st-btn--sm"
            data-testid="studio-market-upload-zip"
            onClick={() => {
              setZipError('');
              setDialog('zip');
            }}
          >
            上传 ZIP 模板
          </button>
          <button
            type="button"
            className="st-btn st-btn--secondary st-btn--sm"
            data-testid="studio-market-from-git"
            onClick={() => {
              setGitError('');
              setDialog('git');
            }}
          >
            从 Git 登记
          </button>
        </StudioMenu>
        <StudioMenu label="更多操作" trigger={<StudioIcon name="more" />}>
          <button data-testid="studio-market-tab-registries" onClick={() => changeTab('registries')}>管理市场源</button>
          <button data-testid="studio-market-tab-styles" onClick={() => changeTab('styles')}>管理视觉风格</button>
              <button
                type="button"
                className="st-btn st-btn--ghost st-btn--sm"
                data-testid="studio-market-refresh"
                onClick={bumpRefresh}
              >
                刷新
              </button>
        </StudioMenu>
      </header>
      <div className="st-collection-bar">
        <nav aria-label="模板分区">
          {([['market', '全部模板'], ['mine', '我的模板'], ['team', '团队共享']] as const).map(([id, label]) => (
            <button key={id} aria-pressed={tab === id} data-testid={`studio-market-tab-${id}`}
              onClick={() => changeTab(id)}>
              {label}{tab === id && <small>{total}</small>}
            </button>
          ))}
        </nav>
        {browsing && (
          <section className="st-filter-line" aria-label="模板筛选" data-testid="studio-market-filters">
            <label className="st-search"><StudioIcon name="search" />
              <input
                type="search"
                aria-label="搜索模板或标签"
                placeholder="搜索模板或标签"
                value={q}
                data-testid="studio-market-search"
                onChange={(event) => setQ(event.target.value)}
              />
            </label>
            <StudioMenu label="筛选" keepOpen className="st-menu-filter"
              trigger={<><StudioIcon name="filter" />筛选{filters > 0 && <small>{filters}</small>}</>}>
              <select
                className="st-input"
                value={projectType}
                aria-label="按项目类型筛选"
                data-testid="studio-market-filter-project-type"
                onChange={(event) => setProjectType(event.target.value)}
              >
                <option value="">全部项目类型</option>
                {Object.entries(PROJECT_TYPE_LABELS).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
              <select
                className="st-input"
                value={sourceType}
                aria-label="按来源筛选"
                data-testid="studio-market-filter-source-type"
                onChange={(event) => setSourceType(event.target.value)}
              >
                <option value="">全部来源</option>
                {Object.entries(SOURCE_TYPE_LABELS).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
              {tab !== 'team' && (
              <select
                className="st-input"
                value={visibility}
                aria-label="按可见性筛选"
                data-testid="studio-market-filter-visibility"
                onChange={(event) => setScope(event.target.value)}
              >
                <option value="">全部可见性</option>
                <option value="private">私有</option>
                <option value="team">团队可见</option>
                <option value="public">公开</option>
              </select>
              )}
              <input
                className="st-input"
                placeholder="标签（精确匹配）"
                value={tag}
                aria-label="按标签筛选"
                data-testid="studio-market-filter-tag"
                onChange={(event) => setTag(event.target.value)}
              />
              <button onClick={resetFilters}>重置筛选</button>
            </StudioMenu>
            <label className="st-sort"><StudioIcon name="sort" />
              <select
                value={sort}
                aria-label="排序"
                data-testid="studio-market-sort"
                onChange={(event) => setSort(event.target.value as typeof sort)}
              >
                <option value="popular">最热门</option>
                <option value="recent">最近更新</option>
                <option value="name">按名称</option>
              </select>
            </label>
          </section>
        )}
      </div>
      {notice && (
        <div className="st-market__notice" role="status" data-testid="studio-market-notice">
          {notice}
        </div>
      )}

      {browsing && (
        <>
          {listError && (
            <div className="st-form-error" role="alert" data-testid="studio-market-list-error">
              {listError}
            </div>
          )}
          {loading ? (
            <div className="st-empty" role="status">
              正在加载模板…
            </div>
          ) : items.length === 0 ? (
            <div className="st-empty" data-testid="studio-market-empty">
              <p>{filters || q ? '未找到匹配的模板' : tab === 'team' ? '团队还没有共享模板' : '还没有模板，可以从 ZIP 或 Git 导入'}</p>
              {(filters > 0 || q) && <button className="st-plain" onClick={() => { resetFilters(); setQ(''); }}>清空搜索和筛选</button>}
            </div>
          ) : (
            <div className="st-gallery" data-testid="studio-market-grid">
              {items.map((tpl) => (
                <article key={tpl.id} className="st-gallery-item" data-testid={`studio-market-card-${tpl.id}`}>
                  <button className="st-thumbnail" aria-label={`预览 ${tpl.name}`} onClick={() => void openDetail(tpl.id)}>
                    <StudioTemplateMockup template={tpl} preset={presetFor(tpl)} size="card" />
                  </button>
                  <div className="st-gallery-info">
                    <div className="st-gallery-title">
                      <h2 title={tpl.name}>{tpl.name}</h2>
                      <span>{tpl.sourceType === 'builtin'
                        ? <><StudioIcon name="checkcircle" size={13} /> 官方</>
                        : SOURCE_TYPE_LABELS[tpl.sourceType] ?? tpl.sourceType}</span>
                    </div>
                    <p title={tpl.description}>{tpl.description || tpl.tags.join(' · ')}</p>
                    <div className="st-gallery-buttons">
                      <button className="st-btn st-btn--secondary" data-testid={`studio-market-preview-${tpl.id}`}
                        onClick={() => void openDetail(tpl.id)}><StudioIcon name="eye" />预览</button>
                      <button className="st-btn st-btn--primary"
                        data-testid={`studio-${tab === 'mine' ? 'mine' : 'market'}-use-${tpl.id}`}
                        onClick={() => onUseTemplate(tpl, presetFor(tpl)?.id)}>使用模板</button>
                    </div>
                    {tab === 'mine' && (
                    <div className="st-market-card__actions" onClick={(event) => event.stopPropagation()}>
                      <select
                        className="st-input st-input--xs"
                        aria-label={`调整 ${tpl.name} 可见性`}
                        data-testid={`studio-mine-visibility-${tpl.id}`}
                        value={tpl.visibility}
                        onChange={(event) =>
                          void updateVisibility(tpl.id, event.target.value as Visibility)
                        }
                      >
                        <option value="private">私有</option>
                        <option value="team">团队可见</option>
                        <option value="public">公开</option>
                      </select>
                      <button
                        type="button"
                        className="st-btn st-btn--ghost st-btn--xs"
                        data-testid={`studio-mine-delete-${tpl.id}`}
                        onClick={() => void removeTemplate(tpl)}
                      >
                        删除
                      </button>
                      </div>
                    )}
                  </div>
                </article>
              ))}
            </div>
          )}
          {designPresets.length > 0 && (
            <section className="st-swatches-section">
              <header><h2>视觉风格</h2><span>点击即可预览模板配色</span>
                {styleId && <button className="st-plain" onClick={() => setStyleId(undefined)}>恢复默认</button>}
                <button className="st-plain" onClick={() => changeTab('styles')}>管理风格 <StudioIcon name="right" size={14} /></button>
              </header>
              <StudioSwatches presets={designPresets} value={styleId} onChange={setStyleId} />
            </section>
          )}
          {(selected || detailLoading || detailError) && (
            <StudioDialog label="模板预览" onClose={closeDetail}>
            <div className="st-dialog-content">
            {!selected && <button className="st-plain" onClick={closeDetail}>关闭</button>}
          {detailLoading && (
            <div className="st-empty" role="status" data-testid="studio-template-detail-loading">
              正在加载模板详情…
            </div>
          )}
          {detailError && (
            <div className="st-form-error" role="alert" data-testid="studio-template-detail-error">
              {detailError}
            </div>
          )}
          {selected && (
            <section className="st-template-detail" data-testid="studio-template-detail">
              <header className="st-template-detail__head">
                <div>
                  <h2>{selected.name}</h2>
                  <p className="st-muted-xs">
                    {selected.id} · v{selected.version} ·{' '}
                    {SOURCE_TYPE_LABELS[selected.sourceType] ?? selected.sourceType} ·{' '}
                    {PROJECT_TYPE_LABELS[selected.projectType] ?? selected.projectType} ·{' '}
                    {VISIBILITY_LABELS[selected.visibility] ?? selected.visibility}
                  </p>
                </div>
                <div className="st-template-detail__head-actions">
                  <button
                    type="button"
                    className="st-btn st-btn--primary st-btn--sm"
                    data-testid={`studio-template-use-${selected.id}`}
                    onClick={() => onUseTemplate(selected, presetFor(selected)?.id)}
                  >
                    使用模板
                  </button>
                  <button
                    type="button"
                    className="st-btn st-btn--ghost st-btn--sm"
                    onClick={closeDetail}
                  >
                    关闭详情
                  </button>
                </div>
              </header>
              {selected.sourceType === 'builtin' && (
                <StudioTemplateMockup template={selected} preset={presetFor(selected)} size="stage" />
              )}
              {selected.description && <p>{selected.description}</p>}
              {selected.sourceType !== 'builtin' && (
                <div className="st-template-warning" data-testid="studio-template-third-party-warning">
                  ⚠ 第三方模板：请先确认下方依赖与脚本声明，再决定是否使用此模板新建。
                </div>
              )}
              <details open={selected.sourceType !== 'builtin'}>
                <summary>目录、参数与依赖</summary>
              <div className="st-template-detail__grid">
                <div>
                  <h3>目录树预览</h3>
                  {selected.fileTree.length > 0 ? (
                    <FileTreeNodeView nodes={selected.fileTree} />
                  ) : selected.files.length > 0 ? (
                    <ul className="st-file-tree" data-testid="studio-template-detail-files">
                      {selected.files.map((file) => (
                        <li key={file}>
                          <span className="st-file-tree__file">📄 {file}</span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="st-muted-xs">该模板暂无可预览的目录信息</p>
                  )}

                  <h3>变量清单</h3>
                  {selected.variables.length === 0 ? (
                    <p className="st-muted-xs">该模板未声明自定义变量（使用项目名等内置变量）。</p>
                  ) : (
                    <ul className="st-template-vars" data-testid="studio-template-detail-variables">
                      {selected.variables.map((variable) => (
                        <li key={variable.key}>
                          <code>{variable.key}</code>
                          <span>
                            {' '}
                            {variable.label} · {variable.type}
                            {variable.required ? ' · 必填' : ''}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}

                  <h3>版本历史</h3>
                  {selected.versions.length === 0 ? (
                    <p className="st-muted-xs">
                      {selected.sourceType === 'builtin' ? '官方内置模板由官方统一维护。' : '暂无版本历史'}
                    </p>
                  ) : (
                    <ul className="st-template-versions" data-testid="studio-template-detail-versions">
                      {selected.versions.map((ver) => (
                        <li key={ver.id}>
                          <strong>v{ver.version}</strong>
                          {ver.changelog ? ` — ${ver.changelog}` : ''}
                          <span className="st-muted-xs">
                            {' '}
                            · {new Date(ver.publishedAt).toLocaleString()}
                            {ver.sha256 ? ` · sha256 ${ver.sha256.slice(0, 12)}…` : ''}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
                <div>
                  <h3>依赖与脚本声明</h3>
                  <div className="st-template-declarations" data-testid="studio-template-detail-declarations">
                    <h4>dependencies</h4>
                    {dependencyEntries.length === 0 ? (
                      <p className="st-muted-xs">无</p>
                    ) : (
                      <ul>
                        {dependencyEntries.map(([name, version]) => (
                          <li key={name}>
                            <code>{name}</code> <span>{version}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                    <h4>devDependencies</h4>
                    {devDependencyEntries.length === 0 ? (
                      <p className="st-muted-xs">无</p>
                    ) : (
                      <ul>
                        {devDependencyEntries.map(([name, version]) => (
                          <li key={name}>
                            <code>{name}</code> <span>{version}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                    <h4>scripts</h4>
                    {scriptEntries.length === 0 ? (
                      <p className="st-muted-xs">无</p>
                    ) : (
                      <ul>
                        {scriptEntries.map(([name, command]) => (
                          <li key={name}>
                            <code>{name}</code> <span className="mono">{command}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              </div>
              </details>
            </section>
          )}
            </div>
            </StudioDialog>
          )}
        </>
      )}

      {tab === 'registries' && (
        <section className="st-registry-tab" data-testid="studio-registry-tab">
          <div className="st-registry-create">
            <h3>订阅外部 registry.json 模板源</h3>
            <p className="st-muted-xs">
              兼容 Daxe 原生 <code>templates[]</code> 与 shadcn 风格 <code>items[]</code> 索引；同步后模板会出现在模板市场中。
            </p>
            <div className="st-field-row">
              <label className="st-field">
                <span>registry.json 地址</span>
                <input
                  className="st-input"
                  placeholder="https://example.com/registry.json"
                  value={registryUrl}
                  data-testid="studio-registry-url"
                  onChange={(event) => setRegistryUrl(event.target.value)}
                />
              </label>
              <label className="st-field">
                <span>源名称（可选）</span>
                <input
                  className="st-input"
                  value={registryName}
                  data-testid="studio-registry-name"
                  onChange={(event) => setRegistryName(event.target.value)}
                />
              </label>
              <label className="st-field">
                <span>可见性</span>
                <select
                  className="st-input"
                  value={registryVisibility}
                  data-testid="studio-registry-visibility"
                  onChange={(event) => setRegistryVisibility(event.target.value as Visibility)}
                >
                  <option value="private">私有</option>
                  <option value="team">团队可见</option>
                  <option value="public">公开</option>
                </select>
              </label>
            </div>
            {registryError && (
              <div className="st-form-error" role="alert" data-testid="studio-registry-error">
                {registryError}
              </div>
            )}
            <button
              type="button"
              className="st-btn st-btn--primary st-btn--sm"
              disabled={registryBusy}
              data-testid="studio-registry-create"
              onClick={() => void createAndSyncRegistry()}
            >
              {registryBusy ? '正在添加并同步…' : '添加并同步'}
            </button>
          </div>

          {registriesLoading ? (
            <div className="st-empty" role="status">
              正在加载市场源…
            </div>
          ) : registries.length === 0 ? (
            <div className="st-empty" data-testid="studio-registry-empty">
              还没有订阅任何模板市场源。
            </div>
          ) : (
            <ul className="st-registry-list" data-testid="studio-registry-list">
              {registries.map((reg) => (
                <li key={reg.id} className="st-registry-row" data-testid={`studio-registry-row-${reg.id}`}>
                  <div>
                    <strong>{reg.name}</strong>
                    <div className="st-muted-xs mono">{reg.url}</div>
                    <div className="st-muted-xs">
                      模板 {reg.templateCount} · 状态 {reg.lastSyncStatus ?? '未同步'}
                      {reg.lastSyncedAt ? ` · 上次同步 ${new Date(reg.lastSyncedAt).toLocaleString()}` : ''}
                    </div>
                    {reg.lastSyncError && <div className="st-form-error">{reg.lastSyncError}</div>}
                  </div>
                  <div className="st-registry-row__actions">
                    <button
                      type="button"
                      className="st-btn st-btn--secondary st-btn--xs"
                      data-testid={`studio-registry-sync-${reg.id}`}
                      onClick={() => void syncRegistry(reg.id, reg.name)}
                    >
                      同步
                    </button>
                    <button
                      type="button"
                      className="st-btn st-btn--ghost st-btn--xs"
                      data-testid={`studio-registry-delete-${reg.id}`}
                      onClick={() => void deleteRegistry(reg.id)}
                    >
                      删除
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {tab === 'styles' && (
        <section className="st-styles-tab" data-testid="studio-styles-tab">
          <div className="st-styles-create">
            <h3>上传/粘贴团队共享自定义 DESIGN.md</h3>
            <div className="st-field-row">
              <label className="st-field">
                <span>视觉风格名称</span>
                <input
                  className="st-input"
                  value={presetName}
                  data-testid="studio-design-preset-name"
                  onChange={(event) => setPresetName(event.target.value)}
                />
              </label>
              <label className="st-field">
                <span>从 .md 文件导入</span>
                <input
                  type="file"
                  accept=".md,text/markdown,text/plain"
                  className="st-input"
                  data-testid="studio-design-preset-file"
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    if (!file) return;
                    const reader = new FileReader();
                    reader.onload = () => {
                      setPresetMarkdown(String(reader.result ?? ''));
                      if (!presetName.trim()) setPresetName(file.name.replace(/\.md$/i, ''));
                    };
                    reader.readAsText(file);
                  }}
                />
              </label>
            </div>
            <label className="st-field">
              <span>DESIGN.md 内容（支持直接粘贴）</span>
              <textarea
                className="st-input st-textarea"
                rows={6}
                placeholder={'# 品牌风格\n\n- 主色 #38bdf8\n- 圆角 12px\n- 字体 Inter'}
                value={presetMarkdown}
                data-testid="studio-design-preset-markdown"
                onChange={(event) => setPresetMarkdown(event.target.value)}
              />
            </label>
            <div className="st-field-row">
              <label className="st-field">
                <span>描述</span>
                <input
                  className="st-input"
                  value={presetDescription}
                  onChange={(event) => setPresetDescription(event.target.value)}
                />
              </label>
              <label className="st-field">
                <span>标签（逗号分隔）</span>
                <input
                  className="st-input"
                  value={presetTags}
                  data-testid="studio-design-preset-tags"
                  onChange={(event) => setPresetTags(event.target.value)}
                />
              </label>
              <label className="st-field">
                <span>明暗模式</span>
                <select
                  className="st-input"
                  value={presetThemeMode}
                  onChange={(event) => setPresetThemeMode(event.target.value as typeof presetThemeMode)}
                >
                  <option value="both">明暗通用</option>
                  <option value="light">浅色</option>
                  <option value="dark">深色</option>
                </select>
              </label>
              <label className="st-field">
                <span>可见性</span>
                <select
                  className="st-input"
                  value={presetVisibility}
                  data-testid="studio-design-preset-visibility"
                  onChange={(event) => setPresetVisibility(event.target.value as Visibility)}
                >
                  <option value="private">私有</option>
                  <option value="team">团队可见</option>
                  <option value="public">公开</option>
                </select>
              </label>
            </div>
            {presetError && (
              <div className="st-form-error" role="alert" data-testid="studio-design-preset-error">
                {presetError}
              </div>
            )}
            <button
              type="button"
              className="st-btn st-btn--primary st-btn--sm"
              disabled={presetBusy}
              data-testid="studio-design-preset-submit"
              onClick={() => void submitPreset()}
            >
              {presetBusy ? '正在保存…' : '上传自定义 DESIGN.md'}
            </button>
          </div>

          <div className="st-preset-grid" data-testid="studio-design-preset-list">
            {designPresets.map((preset) => (
              <article key={preset.id} className="st-preset-card" data-testid={`studio-design-preset-${preset.id}`}>
                <div className="st-preset-card__swatches">
                  {preset.previewSwatches.slice(0, 4).map((color, index) => (
                    <span key={`${color}-${index}`} style={{ background: color }} />
                  ))}
                </div>
                <strong>{preset.name}</strong>
                <p className="st-muted-xs">{preset.description || preset.id}</p>
                <div className="st-muted-xs">
                  {preset.sourceType === 'builtin' ? '官方内置' : preset.sourceType === 'custom' ? '自定义上传' : '远程源'}
                  {preset.tags.length > 0 ? ` · ${preset.tags.slice(0, 4).join(' / ')}` : ''}
                </div>
                {preset.sourceType === 'custom' && (
                  <button
                    type="button"
                    className="st-btn st-btn--ghost st-btn--xs"
                    data-testid={`studio-design-preset-delete-${preset.id}`}
                    onClick={() => void removePreset(preset.id)}
                  >
                    删除
                  </button>
                )}
              </article>
            ))}
          </div>
        </section>
      )}

      </div>
      {dialog === 'zip' && (
        <div className="st-modal-backdrop" role="presentation" data-testid="studio-template-zip-dialog">
          <div className="st-modal" role="dialog" aria-modal="true" aria-label="上传 ZIP 模板">
            <header className="st-modal__head">
              <strong>上传 ZIP 模板</strong>
              <button
                type="button"
                className="st-btn st-btn--ghost st-btn--xs"
                onClick={() => setDialog(null)}
              >
                关闭
              </button>
            </header>
            <div className="st-modal__body">
              <label
                className={`st-dropzone ${dragActive ? 'is-active' : ''}`}
                data-testid="studio-template-zip-dropzone"
                onDragOver={(event) => {
                  event.preventDefault();
                  setDragActive(true);
                }}
                onDragLeave={() => setDragActive(false)}
                onDrop={(event) => {
                  event.preventDefault();
                  setDragActive(false);
                  handleZipFile(event.dataTransfer.files?.[0] ?? null);
                }}
              >
                <input
                  type="file"
                  accept=".zip,application/zip,application/x-zip-compressed"
                  data-testid="studio-template-zip-file"
                  onChange={(event) => handleZipFile(event.target.files?.[0] ?? null)}
                />
                <span>
                  {zipFile
                    ? `已选择：${zipFile.name}（${Math.max(1, Math.round(zipFile.size / 1024))} KB）`
                    : '拖拽 ZIP 压缩包到此处，或点击选择文件'}
                </span>
                <span className="st-muted-xs">
                  若缺少 template.json 将自动探测生成；强制过滤 .env* / 私钥 / node_modules / .git
                </span>
              </label>
              <div className="st-field-row">
                <label className="st-field">
                  <span>模板名称</span>
                  <input
                    className="st-input"
                    value={zipName}
                    data-testid="studio-template-zip-name"
                    onChange={(event) => setZipName(event.target.value)}
                  />
                </label>
                <label className="st-field">
                  <span>可见性</span>
                  <select
                    className="st-input"
                    value={zipVisibility}
                    data-testid="studio-template-zip-visibility"
                    onChange={(event) => setZipVisibility(event.target.value as Visibility)}
                  >
                    <option value="private">私有（仅自己）</option>
                    <option value="team">团队可见</option>
                    <option value="public">公开到市场</option>
                  </select>
                </label>
              </div>
              <div className="st-field-row">
                <label className="st-field">
                  <span>团队 ID（可选）</span>
                  <input
                    className="st-input"
                    value={zipTeamId}
                    placeholder="默认使用当前团队"
                    data-testid="studio-template-zip-team"
                    onChange={(event) => setZipTeamId(event.target.value)}
                  />
                </label>
                <label className="st-field">
                  <span>标签（逗号分隔）</span>
                  <input
                    className="st-input"
                    value={zipTags}
                    data-testid="studio-template-zip-tags"
                    onChange={(event) => setZipTags(event.target.value)}
                  />
                </label>
                <label className="st-field">
                  <span>分类（可选）</span>
                  <input
                    className="st-input"
                    value={zipCategory}
                    onChange={(event) => setZipCategory(event.target.value)}
                  />
                </label>
              </div>
              <label className="st-field">
                <span>描述</span>
                <textarea
                  className="st-input st-textarea"
                  rows={2}
                  value={zipDescription}
                  data-testid="studio-template-zip-description"
                  onChange={(event) => setZipDescription(event.target.value)}
                />
              </label>
              {zipError && (
                <div className="st-form-error" role="alert" data-testid="studio-template-zip-error">
                  {zipError}
                </div>
              )}
              <div className="st-modal__foot">
                <button type="button" className="st-btn st-btn--ghost st-btn--sm" onClick={() => setDialog(null)}>
                  取消
                </button>
                <button
                  type="button"
                  className="st-btn st-btn--primary st-btn--sm"
                  disabled={zipBusy}
                  data-testid="studio-template-zip-submit"
                  onClick={() => void submitZip()}
                >
                  {zipBusy ? '正在上传…' : '上传并创建模板'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {dialog === 'git' && (
        <div className="st-modal-backdrop" role="presentation" data-testid="studio-template-git-dialog">
          <div className="st-modal" role="dialog" aria-modal="true" aria-label="从 Git 登记模板">
            <header className="st-modal__head">
              <strong>从 Git 登记模板</strong>
              <button
                type="button"
                className="st-btn st-btn--ghost st-btn--xs"
                onClick={() => setDialog(null)}
              >
                关闭
              </button>
            </header>
            <div className="st-modal__body">
              <label className="st-field">
                <span>Git 仓库地址（GitHub / Gitee / 自建 Git）</span>
                <input
                  className="st-input"
                  placeholder="https://github.com/owner/repo.git 或 git@host:owner/repo.git"
                  value={gitUrl}
                  data-testid="studio-template-git-url"
                  onChange={(event) => setGitUrl(event.target.value)}
                />
              </label>
              <div className="st-field-row">
                <label className="st-field">
                  <span>分支 / Tag（可选，默认主分支）</span>
                  <input
                    className="st-input"
                    value={gitRef}
                    data-testid="studio-template-git-ref"
                    onChange={(event) => setGitRef(event.target.value)}
                  />
                </label>
                <label className="st-field">
                  <span>子目录（可选）</span>
                  <input
                    className="st-input"
                    placeholder="apps/site"
                    value={gitSubdir}
                    data-testid="studio-template-git-subdir"
                    onChange={(event) => setGitSubdir(event.target.value)}
                  />
                </label>
              </div>
              <div className="st-field-row">
                <label className="st-field">
                  <span>模板名称（可选）</span>
                  <input
                    className="st-input"
                    value={gitName}
                    data-testid="studio-template-git-name"
                    onChange={(event) => setGitName(event.target.value)}
                  />
                </label>
                <label className="st-field">
                  <span>可见性</span>
                  <select
                    className="st-input"
                    value={gitVisibility}
                    data-testid="studio-template-git-visibility"
                    onChange={(event) => setGitVisibility(event.target.value as Visibility)}
                  >
                    <option value="private">私有（仅自己）</option>
                    <option value="team">团队可见</option>
                    <option value="public">公开到市场</option>
                  </select>
                </label>
              </div>
              <div className="st-field-row">
                <label className="st-field">
                  <span>团队 ID（可选）</span>
                  <input
                    className="st-input"
                    value={gitTeamId}
                    placeholder="默认使用当前团队"
                    data-testid="studio-template-git-team"
                    onChange={(event) => setGitTeamId(event.target.value)}
                  />
                </label>
                <label className="st-field">
                  <span>标签（逗号分隔）</span>
                  <input
                    className="st-input"
                    value={gitTags}
                    data-testid="studio-template-git-tags"
                    onChange={(event) => setGitTags(event.target.value)}
                  />
                </label>
              </div>
              <label className="st-field">
                <span>描述</span>
                <textarea
                  className="st-input st-textarea"
                  rows={2}
                  value={gitDescription}
                  data-testid="studio-template-git-description"
                  onChange={(event) => setGitDescription(event.target.value)}
                />
              </label>
              {gitError && (
                <div className="st-form-error" role="alert" data-testid="studio-template-git-error">
                  {gitError}
                </div>
              )}
              <div className="st-modal__foot">
                <button type="button" className="st-btn st-btn--ghost st-btn--sm" onClick={() => setDialog(null)}>
                  取消
                </button>
                <button
                  type="button"
                  className="st-btn st-btn--primary st-btn--sm"
                  disabled={gitBusy}
                  data-testid="studio-template-git-submit"
                  onClick={() => void submitGit()}
                >
                  {gitBusy ? '正在拉取仓库…' : '登记模板'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
