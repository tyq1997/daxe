import { useMemo, useState, type ReactElement } from 'react';
import {
  RUNTIME_PHASE_LABELS,
  type StudioEnvReport,
  type StudioProjectRecord,
} from './contracts.ts';

export interface StudioProjectsViewProps {
  projects: readonly StudioProjectRecord[];
  loading: boolean;
  envReport: StudioEnvReport | null;
  envLoading: boolean;
  envError: string;
  onRefreshEnv: () => void;
  onBack: () => void;
  onStartCreate: () => void;
  onStartImport: () => void;
  onOpenProject: (project: StudioProjectRecord) => void;
  onDeleteProject?: (project: StudioProjectRecord) => Promise<void> | void;
}

function phaseBadgeTone(phase: string | undefined): string {
  if (phase === 'ready') return 'is-ok';
  if (phase === 'starting' || phase === 'installing' || phase === 'reloading' || phase === 'preparing') {
    return 'is-busy';
  }
  if (phase === 'error') return 'is-err';
  return 'is-idle';
}

/**
 * 「我的项目」独立视图：
 * 仅展示用户在开发工作台新建或手动添加的项目（不自动读取外部/已有 Daxe 项目），
 * 提供手动添加本地项目、新建项目、搜索打开工作台以及按需展开的运行环境自检条。
 */
export function StudioProjectsView({
  projects,
  loading,
  envReport,
  envLoading,
  envError,
  onRefreshEnv,
  onBack,
  onStartCreate,
  onStartImport,
  onOpenProject,
  onDeleteProject,
}: StudioProjectsViewProps): ReactElement {
  const [search, setSearch] = useState('');
  const [envOpen, setEnvOpen] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<StudioProjectRecord | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');

  const handleConfirmDelete = async (): Promise<void> => {
    if (!pendingDelete || !onDeleteProject || deleting) return;
    setDeleting(true);
    setDeleteError('');
    try {
      await onDeleteProject(pendingDelete);
      setPendingDelete(null);
    } catch (cause) {
      setDeleteError(cause instanceof Error ? cause.message : '删除项目失败');
    } finally {
      setDeleting(false);
    }
  };

  const filteredProjects = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter((p) => (
      p.name.toLowerCase().includes(q) ||
      p.rootPath.toLowerCase().includes(q) ||
      p.adapter.toLowerCase().includes(q)
    ));
  }, [projects, search]);

  const envSummary = useMemo(() => {
    if (envLoading && !envReport) return { tone: 'is-busy', text: '环境检测中…' };
    if (envError && !envReport) return { tone: 'is-warn', text: '运行环境' };
    if (!envReport) return { tone: 'is-idle', text: '运行环境' };
    if (envReport.ok) return { tone: 'is-ok', text: '环境就绪' };
    return { tone: 'is-warn', text: '环境待检查' };
  }, [envLoading, envError, envReport]);

  return (
    <div className="st-projects-page" data-testid="studio-projects-view">
      <header className="st-projects-page__head">
        <div>
          <button
            type="button"
            className="st-link-back"
            data-testid="studio-projects-back"
            onClick={onBack}
          >
            ← 返回开发工作台
          </button>
          <h1 className="st-projects-page__title">我的项目</h1>
        </div>

        <div className="st-projects-page__actions">
          <button
            type="button"
            className={`st-status-pill st-env-toggle ${envSummary.tone}`}
            data-testid="studio-env-status"
            aria-expanded={envOpen}
            onClick={() => {
              const next = !envOpen;
              setEnvOpen(next);
              if (next && !envReport && !envLoading) onRefreshEnv();
            }}
          >
            {envSummary.text}
          </button>
          <button
            type="button"
            className="st-btn st-btn--secondary st-btn--sm"
            data-testid="studio-entry-import-btn"
            onClick={onStartImport}
          >
            手动添加项目
          </button>
          <button
            type="button"
            className="st-btn st-btn--primary st-btn--sm"
            data-testid="studio-projects-create-btn"
            onClick={onStartCreate}
          >
            + 新建项目
          </button>
        </div>
      </header>

      {envOpen && (
        <section className="st-env-drawer" data-testid="studio-env-drawer" aria-label="本机运行环境">
          <div className="st-env-drawer__head">
            <strong>本机运行环境</strong>
            <button
              type="button"
              className="st-btn st-btn--ghost st-btn--xs"
              data-testid="studio-env-recheck-btn"
              disabled={envLoading}
              onClick={onRefreshEnv}
            >
              {envLoading ? '检测中…' : '重新检测'}
            </button>
          </div>
          {envReport && envReport.tools.length > 0 ? (
            <div className="st-env-drawer__tools" data-testid="studio-env-tools">
              {envReport.tools.map((tool) => (
                <span key={tool.id} className="st-env-chip">
                  <span>{tool.label}</span>
                  <span className={`st-env-list__ver ${tool.available ? 'is-ok' : 'is-missing'}`}>
                    {tool.available ? (tool.version ?? '已安装') : '未检测到'}
                  </span>
                </span>
              ))}
            </div>
          ) : (
            <p className="st-muted-xs">
              {envError ? `环境检测暂不可用（${envError}）` : '正在检测 Node.js、pnpm、npm 与 Git…'}
            </p>
          )}
        </section>
      )}

      {projects.length > 0 && (
        <div className="st-projects-page__toolbar">
          <input
            type="search"
            className="st-input st-input--search"
            placeholder="搜索项目名、路径或适配器…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            aria-label="搜索我的项目"
          />
          <span className="st-muted-xs">{filteredProjects.length} 个项目</span>
        </div>
      )}

      <section className="st-projects-section" aria-label="我的项目列表" data-testid="studio-projects-section">
        {loading && projects.length === 0 ? (
          <div className="st-empty" role="status">
            正在加载项目…
          </div>
        ) : filteredProjects.length === 0 ? (
          <div className="st-empty" data-testid="studio-projects-empty">
            <p>
              {search.trim()
                ? '未找到匹配的项目。'
                : '还没有项目，可以新建项目或手动添加本机已有项目目录。'}
            </p>
            <div className="st-empty__actions">
              <button
                type="button"
                className="st-btn st-btn--primary st-btn--sm"
                onClick={onStartCreate}
              >
                新建项目
              </button>
              <button
                type="button"
                className="st-btn st-btn--secondary st-btn--sm"
                onClick={onStartImport}
              >
                手动添加项目
              </button>
            </div>
          </div>
        ) : (
          <div className="st-project-list" data-testid="studio-project-list">
            {filteredProjects.map((project) => {
              const phase = project.activeSession?.phase ?? 'idle';
              return (
                <article
                  key={project.id}
                  className="st-project-row"
                  data-testid={`studio-project-row-${project.id}`}
                >
                  <div className="st-project-row__main">
                    <div className="st-project-row__title-line">
                      <strong className="st-project-row__name" title={project.name}>
                        {project.name}
                      </strong>
                      <span className="st-badge">{project.adapter}</span>
                      <span className="st-badge st-badge--muted">{project.packageManager}</span>
                      <span className={`st-status-pill ${phaseBadgeTone(phase)}`}>
                        {RUNTIME_PHASE_LABELS[phase] ?? phase}
                      </span>
                    </div>
                    <p className="st-project-row__path mono" title={project.rootPath}>
                      {project.rootPath || '未记录本地路径'}
                    </p>
                  </div>
                  <div className="st-project-row__actions">
                    <button
                      type="button"
                      className="st-btn st-btn--primary st-btn--sm"
                      data-testid={`studio-open-project-${project.id}`}
                      onClick={() => onOpenProject(project)}
                    >
                      打开工作台
                    </button>
                    {onDeleteProject && (
                      <button
                        type="button"
                        className="st-btn st-btn--ghost st-btn--sm st-btn--danger-ghost"
                        data-testid={`studio-delete-project-${project.id}`}
                        onClick={() => {
                          setDeleteError('');
                          setPendingDelete(project);
                        }}
                      >
                        删除
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      {pendingDelete && (
        <div
          className="st-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="确认删除开发工作台项目"
          data-testid="studio-delete-project-dialog"
        >
          <div className="st-modal st-modal--compact">
            <header className="st-modal__head">
              <h3>删除项目「{pendingDelete.name}」？</h3>
              <button
                type="button"
                className="st-btn st-btn--ghost st-btn--xs"
                disabled={deleting}
                onClick={() => setPendingDelete(null)}
              >
                关闭
              </button>
            </header>
            <div className="st-modal__body">
              <p className="st-muted-xs">
                该操作将停止项目正在运行的预览服务，并从「我的项目」列表中移除此记录。
              </p>
              <p className="st-muted-xs">
                <strong>不会删除</strong>你本机磁盘上的源码目录：
                <code className="mono"> {pendingDelete.rootPath || '未记录路径'}</code>
              </p>
              {deleteError && (
                <p className="st-form-error" role="alert" data-testid="studio-delete-project-error">
                  {deleteError}
                </p>
              )}
              <footer className="st-modal__foot">
                <button
                  type="button"
                  className="st-btn st-btn--ghost st-btn--sm"
                  data-testid="studio-delete-project-cancel"
                  disabled={deleting}
                  onClick={() => setPendingDelete(null)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="st-btn st-btn--danger st-btn--sm"
                  data-testid="studio-delete-project-confirm"
                  disabled={deleting}
                  onClick={() => void handleConfirmDelete()}
                >
                  {deleting ? '正在删除…' : '确认删除'}
                </button>
              </footer>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
