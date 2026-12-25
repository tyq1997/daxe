import { useMemo, useState, type ReactElement } from 'react';
import {
  defaultProjectTypeRegistry,
  PLATFORM_LABELS,
  type ProjectTypeRegistry,
  type StudioDesignPreset,
  type StudioProjectRecord,
  type StudioRuntimeStatus,
  type StudioTemplateItem,
} from './contracts.ts';
import type { CreateStudioProjectInput, DaxeProjectRef, StudioApi } from './studio-api.ts';
import {
  resolveVisualTheme,
  StudioTemplateMockup,
  StudioSwatches,
} from './StudioTemplateVisualPreview.tsx';
import {
  advanceWizardStep,
  createInitialWizardState,
  resolveTargetProjectPath,
  retreatWizardStep,
  sanitizeProjectFolderName,
  selectWizardProjectType,
  selectWizardTemplate,
  slugifyProjectName,
  updateWizardProjectName,
  validateWizardStep,
} from './wizard-model.ts';

export interface StudioCreateWizardProps {
  api: StudioApi;
  registry?: ProjectTypeRegistry;
  templates: readonly StudioTemplateItem[];
  designPresets: readonly StudioDesignPreset[];
  daxeProjects: readonly DaxeProjectRef[];
  initialDaxeProjectId?: string;
  /** 从模板库进入时，选定的模板与配色直接进入配置页。 */
  initialPresetId?: string;
  initialTemplateId?: string;
  defaultBaseDir?: string;
  backLabel?: string;
  onCancel: () => void;
  onCreated: (result: {
    project: StudioProjectRecord;
    session: StudioRuntimeStatus | null;
    autoStartPreview: boolean;
  }) => void;
}

const STEP_TITLES = [
  { step: 1, title: '选择项目类型', subtitle: '数据驱动注册表（Web 首发）' },
  { step: 2, title: '选择模板与视觉风格', subtitle: '平台 + 官方模板 + DESIGN.md' },
  { step: 3, title: '配置目录与初始化', subtitle: '名称、目标路径与自动化选项' },
] as const;

function typeIconGlyph(icon?: string): string {
  switch (icon) {
    case 'globe':
      return '🌐';
    case 'smartphone':
      return '📱';
    case 'gamepad-2':
      return '🎮';
    case 'server':
      return '🖥';
    case 'sparkles':
      return '✦';
    default:
      return '◫';
  }
}

/**
 * 数据驱动新建项目向导：
 * 1. 消费 `ProjectTypeRegistry` 渲染项目类型（Web 启用，App / 游戏 / 后端 / AI 展示扩展占位）；
 * 2. 消费 `GET /api/studio/templates` 与 `GET /api/studio/design-presets` 渲染平台、模板与视觉风格卡片；
 * 3. 配置项目名、目标路径（桌面端复用 `window.daexDesktop.chooseDirectory`）与初始化选项。
 */
export function StudioCreateWizard({
  api,
  registry = defaultProjectTypeRegistry,
  templates,
  designPresets,
  daxeProjects,
  initialDaxeProjectId,
  initialTemplateId,
  initialPresetId,
  defaultBaseDir,
  backLabel = '← 返回开发工作台',
  onCancel,
  onCreated,
}: StudioCreateWizardProps): ReactElement {
  const [state, setState] = useState(() => {
    const preferredTemplate =
      (initialTemplateId ? templates.find((item) => item.id === initialTemplateId) : undefined) ??
      templates[0];
    const initial = createInitialWizardState({
      registry,
      ...(defaultBaseDir ? { defaultBaseDir } : {}),
      ...(initialDaxeProjectId ? { daxeProjectId: initialDaxeProjectId } : {}),
      ...(preferredTemplate ? { initialTemplateId: preferredTemplate.id } : {}),
    });
    if (!preferredTemplate) return initial;
    const type = registry.list().find((type) => type.type === preferredTemplate.projectType);
    const next = selectWizardTemplate(
      type ? { ...initial, projectTypeId: type.id, projectType: type.type } : initial,
      preferredTemplate,
      designPresets,
    );
    return preferredTemplate.supportsDesignPreset && initialPresetId
      ? { ...next, designPresetId: initialPresetId }
      : next;
  });
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [presetPinnedByUser, setPresetPinnedByUser] = useState(Boolean(initialPresetId));
  const [previewViewport, setPreviewViewport] = useState<'desktop' | 'mobile'>('desktop');

  const projectTypes = useMemo(() => registry.list(), [registry]);
  const selectedType = useMemo(
    () => projectTypes.find((item) => item.id === state.projectTypeId),
    [projectTypes, state.projectTypeId],
  );
  const filteredTemplates = useMemo(
    () => templates.filter((item) => item.projectType === state.projectType),
    [templates, state.projectType],
  );
  const selectedTemplate = useMemo(
    () => filteredTemplates.find((item) => item.id === state.templateId) ?? filteredTemplates[0],
    [filteredTemplates, state.templateId],
  );
  const activePreset = useMemo(
    () =>
      state.designPresetId
        ? (designPresets.find((preset) => preset.id === state.designPresetId) ?? null)
        : null,
    [designPresets, state.designPresetId],
  );
  const resolvedPreviewTheme = useMemo(() => resolveVisualTheme(activePreset), [activePreset]);

  const availablePlatforms = useMemo(() => {
    if (initialTemplateId && selectedTemplate) return [...selectedTemplate.platforms];
    const fromTemplates = new Set(filteredTemplates.flatMap((t) => t.platforms));
    if (fromTemplates.size > 0) return [...fromTemplates];
    return [...(selectedType?.defaultPlatforms ?? ['web'])];
  }, [filteredTemplates, selectedType, selectedTemplate, initialTemplateId]);

  const desktopAvailable =
    typeof window !== 'undefined' && typeof window.daexDesktop?.chooseDirectory === 'function';

  const resolvedTargetPath = useMemo(() => {
    const folderName = sanitizeProjectFolderName(state.projectName, state.projectSlug);
    return resolveTargetProjectPath(state.baseDirectory, folderName);
  }, [state.baseDirectory, state.projectName, state.projectSlug]);

  const chooseDirectory = async (): Promise<void> => {
    const picker = window.daexDesktop?.chooseDirectory;
    if (!picker) return;
    try {
      const picked = await picker(state.baseDirectory || undefined);
      if (picked) {
        setState((prev) => ({ ...prev, baseDirectory: picked }));
        setError('');
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法打开系统文件夹选择器');
    }
  };

  const handleNext = (): void => {
    const { state: next, validation } = advanceWizardStep(state, {
      registry,
      templates: filteredTemplates,
    });
    if (!validation.ok) {
      setError(validation.reason ?? '请补全当前步骤必填项');
      return;
    }
    setError('');
    setState(next);
  };

  const handleBack = (): void => {
    setError('');
    setState((prev) => retreatWizardStep(prev));
  };

  const handleSubmit = async (): Promise<void> => {
    if (!selectedTemplate || (initialTemplateId && selectedTemplate.id !== initialTemplateId)) {
      setError('未找到所选模板，请返回模板库重新选择');
      return;
    }
    for (const step of [1, 2, 3] as const) {
      const validation = validateWizardStep(state, step, { registry, templates: filteredTemplates });
      if (!validation.ok) {
        setError(validation.reason ?? '请检查配置项');
        return;
      }
    }
    setSubmitting(true);
    setError('');
    try {
      const payload: CreateStudioProjectInput = {
        name: state.projectName.trim(),
        slug: state.projectSlug.trim() || slugifyProjectName(state.projectName),
        projectType: state.projectType,
        platform: state.platform,
        templateId: selectedTemplate?.id ?? state.templateId,
        designPresetId: state.designPresetId,
        baseDirectory: state.baseDirectory.trim(),
        targetPath: resolvedTargetPath,
        ...(state.daxeProjectId ? { daxeProjectId: state.daxeProjectId } : {}),
        variables: state.variables,
        options: state.options,
      };
      const created = await api.createFromTemplate(payload);
      onCreated({
        project: created.project,
        session: created.session,
        autoStartPreview: state.options.autoStartPreview,
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '创建 Studio 项目失败');
    } finally {
      setSubmitting(false);
    }
  };

  const preview = selectedTemplate && (
    <div className="st-live-stage" data-testid="studio-live-preview-stage">
      <div className="st-live-stage__bar">
        <div className="st-live-stage__dots" aria-hidden="true">
          <span />
          <span />
          <span />
        </div>
        <span className="st-live-stage__meta">
          <strong>{selectedTemplate.name}</strong>
          <span className="st-muted-xs">·</span>
          <span className="st-live-stage__preset-tag" data-testid="studio-live-preview-preset">
            {resolvedPreviewTheme.name}
          </span>
        </span>
        <div className="st-seg" role="group" aria-label="预览视口">
          <button
            type="button"
            aria-pressed={previewViewport === 'desktop'}
            className={previewViewport === 'desktop' ? 'is-active' : ''}
            onClick={() => setPreviewViewport('desktop')}
          >
            桌面
          </button>
          <button
            type="button"
            aria-pressed={previewViewport === 'mobile'}
            className={previewViewport === 'mobile' ? 'is-active' : ''}
            onClick={() => setPreviewViewport('mobile')}
          >
            手机
          </button>
        </div>
      </div>
      <div className="st-live-stage__body">
        <StudioTemplateMockup
          template={selectedTemplate}
          preset={selectedTemplate.supportsDesignPreset === false ? null : activePreset}
          variables={state.variables}
          size="stage"
          viewport={previewViewport}
        />
      </div>
      <div className="st-live-stage__foot">
        <div className="st-live-stage__swatches" aria-hidden="true">
          {resolvedPreviewTheme.swatches.slice(0, 5).map((color, idx) => (
            <span
              key={`stage-sw-${idx}`}
              className="st-swatch st-swatch--sm"
              style={{ backgroundColor: color }}
              title={color}
            />
          ))}
        </div>
        <span className="st-muted-xs mono">
          圆角 {resolvedPreviewTheme.radius} · {resolvedPreviewTheme.isDark ? '深色主题' : '浅色主题'}
        </span>
      </div>
    </div>
  );
  const parameters = selectedTemplate && selectedTemplate.variables.length > 0 && (
    <div className="st-field-group st-vars-panel" data-testid="studio-template-variables">
      <label className="st-label">模板参数（实时同步预览）</label>
      <div className="st-var-grid">
        {selectedTemplate.variables.map((variable) => {
          const value = state.variables[variable.key];
          return (
            <label key={variable.key} className="st-var-field">
              <span>
                {variable.label}
                {variable.required ? ' *' : ''}
              </span>
              {variable.type === 'select' ? (
                <select
                  className="st-select"
                  value={String(value ?? '')}
                  onChange={(e) =>
                    setState((prev) => ({
                      ...prev,
                      variables: { ...prev.variables, [variable.key]: e.target.value },
                    }))
                  }
                >
                  {(variable.options ?? []).map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              ) : variable.type === 'boolean' ? (
                <input
                  type="checkbox"
                  checked={Boolean(value)}
                  onChange={(e) =>
                    setState((prev) => ({
                      ...prev,
                      variables: { ...prev.variables, [variable.key]: e.target.checked },
                    }))
                  }
                />
              ) : (
                <input
                  className="st-input"
                  type={variable.type === 'number' ? 'number' : 'text'}
                  placeholder={variable.placeholder ?? ''}
                  value={String(value ?? '')}
                  onChange={(e) =>
                    setState((prev) => ({
                      ...prev,
                      variables: {
                        ...prev.variables,
                        [variable.key]:
                          variable.type === 'number'
                            ? Number(e.target.value)
                            : e.target.value,
                      },
                    }))
                  }
                />
              )}
            </label>
          );
        })}
      </div>
    </div>
  );
  const stylePicker = selectedTemplate?.supportsDesignPreset && designPresets.length > 0 && (
    <div className="st-field-group">
      <div className="st-field-head">
        <label className="st-label">
          视觉风格
          <span className="st-label-hint">
            {activePreset ? activePreset.name : '模板默认风格'}
          </span>
        </label>
        <button
          type="button"
          className={`st-btn st-btn--ghost st-btn--xs${state.designPresetId === null ? ' is-active' : ''}`}
          data-testid="studio-preset-none"
          onClick={() => {
            setPresetPinnedByUser(true);
            setState((prev) => ({ ...prev, designPresetId: null }));
          }}
        >
          不使用预设
        </button>
      </div>
      <StudioSwatches presets={designPresets} value={state.designPresetId} onChange={(id) => {
        setPresetPinnedByUser(true);
        setState((prev) => ({ ...prev, designPresetId: id }));
      }} />
    </div>
  );
  const platformPicker = (
    <div className="st-pill-row" role="radiogroup" aria-label="目标平台">
      {availablePlatforms.map((platform) => (
        <button
          key={platform}
          type="button"
          role="radio"
          aria-checked={state.platform === platform}
          className={`st-pill-btn${state.platform === platform ? ' is-active' : ''}`}
          onClick={() => setState((prev) => ({ ...prev, platform }))}
        >
          {PLATFORM_LABELS[platform] ?? platform}
        </button>
      ))}
    </div>
  );
  const locationFields = (
    <>
      <div className="st-form-grid">
        <label className="st-form-field">
          <span className="st-label">项目名称 *</span>
          <input
            className="st-input"
            data-testid="studio-wizard-name"
            value={state.projectName}
            placeholder="例如：我的营销官网"
            maxLength={120}
            onChange={(e) => {
              setError('');
              setState((prev) => updateWizardProjectName(prev, e.target.value));
            }}
          />
        </label>
      </div>

      <div className="st-form-field">
        <span className="st-label">保存目录 *</span>
        <div className="st-path-row">
          <input
            className="st-input mono"
            data-testid="studio-wizard-dir"
            value={state.baseDirectory}
            placeholder="例如：C:\work\studio-projects 或 /Users/me/projects"
            onChange={(e) => {
              setError('');
              setState((prev) => ({ ...prev, baseDirectory: e.target.value }));
            }}
          />
          {desktopAvailable && (
            <button
              type="button"
              className="st-btn st-btn--secondary"
              data-testid="studio-wizard-choose-dir"
              onClick={() => void chooseDirectory()}
            >
              选择文件夹…
            </button>
          )}
        </div>
        {resolvedTargetPath ? (
          <p className="st-muted-xs mono" data-testid="studio-wizard-resolved-path">
            将新建目录：{resolvedTargetPath}（所选目录非空或同名目录已存在时将自动新建独立文件夹，不覆盖已有文件）
          </p>
        ) : (
          <p className="st-muted-xs">
            {desktopAvailable
              ? '点击「选择文件夹…」选取父目录，创建时会自动按项目名新建子文件夹。'
              : '浏览器模式下请直接填写本机绝对路径，创建时会自动按项目名新建子文件夹。'}
          </p>
        )}
      </div>

    </>
  );
  const advanced = (
    <>
      <label className="st-form-field">
        <span className="st-label">目录标识 (Slug)</span>
        <input
          className="st-input mono"
          data-testid="studio-wizard-slug"
          value={state.projectSlug}
          placeholder="my-web-app"
          maxLength={64}
          onChange={(e) =>
            setState((prev) => ({
              ...prev,
              projectSlug: e.target.value,
              slugTouched: true,
            }))
          }
        />
      </label>
      {daxeProjects.length > 0 && (
        <label className="st-form-field">
          <span className="st-label">关联已有 Daxe 项目（选填）</span>
          <select
            className="st-select"
            data-testid="studio-wizard-daxe-project"
            value={state.daxeProjectId}
            onChange={(e) => setState((prev) => ({ ...prev, daxeProjectId: e.target.value }))}
          >
            <option value="">暂不关联（独立 Studio 工作区）</option>
            {daxeProjects.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </label>
      )}

      <fieldset className="st-options-fieldset">
        <legend className="st-label">初始化选项</legend>
        <label className="st-check-row">
          <input
            type="checkbox"
            data-testid="studio-opt-git"
            checked={state.options.gitInit}
            onChange={(e) =>
              setState((prev) => ({
                ...prev,
                options: { ...prev.options, gitInit: e.target.checked },
              }))
            }
          />
          <span>
            <strong>初始化 Git 仓库</strong>
            <small>自动执行 git init 并写入首提交，支持后续 AI 修改一键安全回滚</small>
          </span>
        </label>

        <label className="st-check-row">
          <input
            type="checkbox"
            data-testid="studio-opt-install"
            checked={state.options.installDeps}
            onChange={(e) =>
              setState((prev) => ({
                ...prev,
                options: { ...prev.options, installDeps: e.target.checked },
              }))
            }
          />
          <span>
            <strong>自动安装依赖</strong>
            <small>按模板声明自动安装前端依赖，准备即刻运行 Vite 开发服务器</small>
          </span>
        </label>

        <label className="st-check-row">
          <input
            type="checkbox"
            data-testid="studio-opt-autostart"
            checked={state.options.autoStartPreview}
            onChange={(e) =>
              setState((prev) => ({
                ...prev,
                options: { ...prev.options, autoStartPreview: e.target.checked },
              }))
            }
          />
          <span>
            <strong>创建后自动启动壳内实时预览</strong>
            <small>自动分配独立 Studio Preview Proxy 端口并在右侧嵌入沙箱预览</small>
          </span>
        </label>

        <label className="st-check-row">
          <input
            type="checkbox"
            data-testid="studio-opt-memory"
            checked={state.options.writeProjectMemory}
            onChange={(e) =>
              setState((prev) => ({
                ...prev,
                options: { ...prev.options, writeProjectMemory: e.target.checked },
              }))
            }
          />
          <span>
            <strong>写入项目记忆</strong>
            <small>将 .daxe/project.yaml 与 DESIGN.md 约定沉淀至项目记忆，供 AI 持续遵循</small>
          </span>
        </label>
      </fieldset>
    </>
  );
  const submit = (
    <button
      type="button"
      className="st-btn st-btn--primary"
      data-testid="studio-wizard-submit"
      disabled={submitting}
      onClick={() => void handleSubmit()}
    >
      {submitting ? '正在创建项目…' : '创建并进入工作台'}
    </button>
  );

  if (initialTemplateId) {
    return (
      <div className="st-library st-direct" data-testid="studio-create-wizard">
        <div className="st-library-inner">
          <header className="st-collection-head">
            <button className="st-plain" data-testid="studio-wizard-back-home" onClick={onCancel} disabled={submitting}>
              {backLabel}
            </button>
            <h1>新建项目</h1>
          </header>
          <div className="st-direct-layout">
            <section data-testid="studio-selected-template" data-template={selectedTemplate?.id}>
              {preview}
              {selectedTemplate?.sourceType !== 'builtin' && (
                <p className="st-template-warning">第三方模板为示意预览。安装依赖前，请确认模板来源和脚本可信。</p>
              )}
            </section>
            <section className="st-direct-options">
              {locationFields}
              {availablePlatforms.length > 1 && platformPicker}
              {stylePicker}
              {parameters && (
                <details open={selectedTemplate?.variables.some((v) => v.required && v.defaultValue == null)}>
                  <summary>模板参数</summary>
                  {parameters}
                </details>
              )}
              <details>
                <summary>高级选项</summary>
                {advanced}
              </details>
              {error && (
                <p className="st-error-banner" role="alert" data-testid="studio-wizard-error">
                  {error}
                </p>
              )}
              {submit}
            </section>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="st-wizard" data-testid="studio-create-wizard">
      <header className="st-wizard__head">
        <div>
          <button
            type="button"
            className="st-link-back"
            data-testid="studio-wizard-back-home"
            onClick={onCancel}
          >
            {backLabel}
          </button>
          <h1>新建项目</h1>
        </div>
        <ol className="st-stepper" aria-label="创建步骤">
          {STEP_TITLES.map((item) => {
            const active = state.step === item.step;
            const done = state.step > item.step;
            return (
              <li
                key={item.step}
                className={`st-stepper__item${active ? ' is-active' : ''}${done ? ' is-done' : ''}`}
                aria-current={active ? 'step' : undefined}
              >
                <span className="st-stepper__num">{done ? '✓' : item.step}</span>
                <div>
                  <strong>{item.title}</strong>
                  <small>{item.subtitle}</small>
                </div>
              </li>
            );
          })}
        </ol>
      </header>

      <div className="st-wizard__body">
        {/* 第一步：选择项目类型 */}
        {state.step === 1 && (
          <section className="st-wizard-step" data-testid="studio-wizard-step-1">
            <h2>第一步：选择项目类型</h2>
            <p className="st-muted-xs">
              所有项目类型均由 ProjectTypeRegistry 数据驱动；首发开放「网站 / Web 应用」，其余类型已完成协议与扩展口预留。
            </p>
            <div className="st-type-grid">
              {projectTypes.map((descriptor) => {
                const selected = descriptor.id === state.projectTypeId;
                return (
                  <button
                    key={descriptor.id}
                    type="button"
                    disabled={!descriptor.enabled}
                    aria-pressed={selected}
                    data-testid={`studio-type-${descriptor.id}`}
                    data-enabled={String(descriptor.enabled)}
                    className={`st-type-card${selected ? ' is-selected' : ''}${!descriptor.enabled ? ' is-disabled' : ''}`}
                    onClick={() => {
                      setError('');
                      setState((prev) =>
                        selectWizardProjectType(prev, descriptor.id, registry, templates),
                      );
                    }}
                  >
                    <div className="st-type-card__top">
                      <span className="st-type-card__glyph" aria-hidden="true">
                        {typeIconGlyph(descriptor.icon)}
                      </span>
                      <span
                        className={`st-badge ${descriptor.enabled ? 'st-badge--solid' : 'st-badge--muted'}`}
                      >
                        {descriptor.enabled ? '已开放' : '扩展占位'}
                      </span>
                    </div>
                    <strong>{descriptor.name}</strong>
                    <p>{descriptor.description}</p>
                    <div className="st-type-card__meta">
                      <span>预览：{descriptor.defaultPreviewKind}</span>
                      {descriptor.supportedAdapters.length > 0 && (
                        <span>适配器：{descriptor.supportedAdapters.join(' / ')}</span>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {/* 第二步：选择平台、可视化视觉风格与动态模板画廊 */}
        {state.step === 2 && (
          <section className="st-wizard-step st-wizard-step--visual" data-testid="studio-wizard-step-2">
            <div className="st-step2-head">
              <div>
                <h2>第二步：选择模板与视觉风格</h2>
                <p className="st-muted-xs">
                  切换下方视觉风格，当前选中模板与实时预览画布会同步动态呈现对应配色、圆角与排版效果
                </p>
              </div>
              {platformPicker}
            </div>
            {stylePicker}

            {/* 可视化动态模板卡片画廊 */}
            <div className="st-field-group">
              <div className="st-field-head">
                <label className="st-label">选择模板（{filteredTemplates.length}）</label>
                <span className="st-muted-xs">点击卡片切换骨架，切换视觉风格仅作用于当前选中模板</span>
              </div>
              <div className="st-template-grid st-template-grid--visual" data-testid="studio-template-grid">
                {filteredTemplates.map((tpl) => {
                  const active = (selectedTemplate?.id ?? state.templateId) === tpl.id;
                  const cardPreset =
                    tpl.supportsDesignPreset === false
                      ? null
                      : active
                        ? activePreset
                        : (designPresets.find((preset) => preset.id === tpl.defaultDesignPresetId) ??
                          null);
                  return (
                    <button
                      key={tpl.id}
                      type="button"
                      aria-pressed={active}
                      data-testid={`studio-template-${tpl.id}`}
                      className={`st-template-card st-template-card--visual${active ? ' is-selected' : ''}`}
                      onClick={() => {
                        setError('');
                        setState((prev) => {
                          const next = selectWizardTemplate(prev, tpl, designPresets);
                          if (presetPinnedByUser && tpl.supportsDesignPreset !== false) {
                            return { ...next, designPresetId: prev.designPresetId };
                          }
                          return next;
                        });
                      }}
                    >
                      <div className="st-template-card__preview" aria-hidden="true">
                        <StudioTemplateMockup
                          template={tpl}
                          preset={cardPreset}
                          variables={active ? state.variables : undefined}
                          size="card"
                        />
                      </div>
                      <div className="st-template-card__body">
                        <div className="st-template-card__top">
                          <strong>{tpl.name}</strong>
                          <span className="st-badge">{tpl.adapter}</span>
                        </div>
                        <p>{tpl.description}</p>
                        <div className="st-template-card__tags">
                          {tpl.tags.slice(0, 4).map((tag) => (
                            <span key={tag} className="st-tag">{tag}</span>
                          ))}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 选中模板的放大实时动态预览 + 参数联动区 */}
            {selectedTemplate && (
              <div
                className={`st-visual-stage-layout${selectedTemplate.variables.length > 0 ? ' has-vars' : ''}`}
              >
                {preview}
                {parameters}
              </div>
            )}
          </section>
        )}

        {/* 第三步：配置项目名、目标路径与初始化选项 */}
        {state.step === 3 && (
          <section className="st-wizard-step" data-testid="studio-wizard-step-3">
            <h2>第三步：配置项目目录与初始化选项</h2>

            {locationFields}
            {advanced}

            {/* 摘要确认条 */}
            <div className="st-summary-box" data-testid="studio-wizard-summary">
              <div>
                <span>项目类型</span>
                <strong>{selectedType?.name ?? state.projectType}</strong>
              </div>
              <div>
                <span>所选模板</span>
                <strong>{selectedTemplate?.name ?? state.templateId}</strong>
              </div>
              <div>
                <span>视觉风格</span>
                <strong>
                  {state.designPresetId
                    ? (designPresets.find((p) => p.id === state.designPresetId)?.name ?? state.designPresetId)
                    : '默认无预设'}
                </strong>
              </div>
            </div>
          </section>
        )}
      </div>

      {error && (
        <p className="st-error-banner" role="alert" data-testid="studio-wizard-error">
          {error}
        </p>
      )}

      <footer className="st-wizard__foot">
        <button type="button" className="st-btn st-btn--ghost" onClick={onCancel} disabled={submitting}>
          取消
        </button>
        <div className="st-wizard__foot-right">
          {state.step > 1 && (
            <button
              type="button"
              className="st-btn st-btn--secondary"
              data-testid="studio-wizard-prev"
              disabled={submitting}
              onClick={handleBack}
            >
              上一步
            </button>
          )}
          {state.step < 3 ? (
            <button
              type="button"
              className="st-btn st-btn--primary"
              data-testid="studio-wizard-next"
              onClick={handleNext}
            >
              下一步
            </button>
          ) : (
            submit
          )}
        </div>
      </footer>
    </div>
  );
}
