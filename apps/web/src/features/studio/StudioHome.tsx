import type { ReactElement } from 'react';
import type { StudioDesignPreset, StudioProjectRecord, StudioTemplateItem } from './contracts.ts';
import { StudioIcon } from './StudioControls.tsx';
import { StudioTemplateMockup } from './StudioTemplateVisualPreview.tsx';

export interface StudioHomeProps {
  projects: readonly StudioProjectRecord[];
  templates: readonly StudioTemplateItem[];
  presets: readonly StudioDesignPreset[];
  onStartCreate: () => void;
  onStartImport: () => void;
  onOpenProjects: () => void;
  onOpenTemplates: () => void;
  onOpenProject: (project: StudioProjectRecord) => void;
}

export function StudioHome({
  projects, templates, presets, onOpenProject, onStartCreate, onStartImport, onOpenProjects, onOpenTemplates,
}: StudioHomeProps): ReactElement {
  const recent = [...projects].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 6);
  return (
    <div className="st-library" data-testid="studio-home">
      <div className="st-library-inner">
        <header className="st-collection-head">
          <h1>我的项目</h1>
          <button className="st-btn st-btn--primary" data-testid="studio-entry-create-btn" onClick={onStartCreate}>
            <StudioIcon name="plus" /> 新建项目
          </button>
        </header>
        <div className="st-shortcuts" data-testid="studio-home-actions">
          <button data-testid="studio-entry-market-btn" onClick={onOpenTemplates}>
            <StudioIcon name="grid" size={20} />
            <span><b>模板库</b>选择模板和视觉风格</span>
            <StudioIcon name="right" />
          </button>
          <button data-testid="studio-home-import" onClick={onStartImport}>
            <StudioIcon name="folder" size={20} />
            <span><b>导入本地项目</b>从已有文件夹继续开发</span>
            <StudioIcon name="right" />
          </button>
        </div>
        <header className="st-recent-head">
          <h2>最近更新</h2>
          <button className="st-plain" data-testid="studio-entry-projects-btn" onClick={onOpenProjects}>
            全部项目 <StudioIcon name="right" size={14} />
          </button>
        </header>
        {recent.length === 0 && <p className="st-empty">创建或导入项目后，就能从这里继续开发。</p>}
        <div className="st-gallery">
          {recent.map((project) => {
            const template = templates.find((item) => item.id === project.templateId);
            const preset = presets.find((item) => item.id === project.designPresetId);
            return (
              <button key={project.id} className="st-gallery-item" title={project.rootPath}
                onClick={() => onOpenProject(project)}>
                {template ? (
                  <div className="st-thumbnail" aria-hidden="true">
                    <StudioTemplateMockup template={template} preset={preset ?? null}
                      variables={{ projectTitle: project.name }} size="card" />
                  </div>
                ) : (
                  <div className="st-folder-cover"><StudioIcon name="folder" size={42} /></div>
                )}
                <div className="st-gallery-info">
                  <h2>{project.name}</h2>
                  <p>{project.adapter} · {new Date(project.updatedAt).toLocaleDateString()}</p>
                </div>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
