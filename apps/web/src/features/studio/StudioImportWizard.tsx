import { useState, type ReactElement } from 'react';
import type {
  StudioImportDetection,
  StudioProjectRecord,
  StudioRuntimeStatus,
} from './contracts.ts';
import type { DaxeProjectRef, StudioApi } from './studio-api.ts';

export interface StudioImportWizardProps {
  api: StudioApi;
  daxeProjects: readonly DaxeProjectRef[];
  initialDaxeProjectId?: string;
  backLabel?: string;
  onCancel: () => void;
  onImported: (result: {
    project: StudioProjectRecord;
    session: StudioRuntimeStatus | null;
    autoStartPreview: boolean;
  }) => void;
}

/**
 * 导入已有本地目录向导：
 * - 桌面端复用 `window.daexDesktop.chooseDirectory` 选取目录；
 * - 调用自动探测展示框架、包管理器、适配器与启动命令；
 * - 一键进入壳内直嵌开发工作台。
 */
export function StudioImportWizard({
  api,
  daxeProjects,
  initialDaxeProjectId,
  backLabel = '← 返回开发工作台',
  onCancel,
  onImported,
}: StudioImportWizardProps): ReactElement {
  const [projectRoot, setProjectRoot] = useState('');
  const [name, setName] = useState('');
  const [daxeProjectId, setDaxeProjectId] = useState(initialDaxeProjectId ?? '');
  const [autoStartPreview, setAutoStartPreview] = useState(true);
  const [detection, setDetection] = useState<StudioImportDetection | null>(null);
  const [detecting, setDetecting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState('');

  const desktopAvailable =
    typeof window !== 'undefined' && typeof window.daexDesktop?.chooseDirectory === 'function';

  const runDetect = async (dirPath: string): Promise<void> => {
    const clean = dirPath.trim();
    if (!clean) {
      setError('请先选择或输入本地项目目录路径');
      return;
    }
    setDetecting(true);
    setError('');
    try {
      const result = await api.detectLocalDirectory(clean);
      setDetection(result);
      if (!name.trim() && result.suggestedName) {
        setName(result.suggestedName);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '自动探测项目结构失败');
    } finally {
      setDetecting(false);
    }
  };

  const chooseDirectory = async (): Promise<void> => {
    const picker = window.daexDesktop?.chooseDirectory;
    if (!picker) return;
    try {
      const picked = await picker(projectRoot || undefined);
      if (picked) {
        setProjectRoot(picked);
        setError('');
        await runDetect(picked);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法打开系统文件夹选择器');
    }
  };

  const handleImport = async (): Promise<void> => {
    const clean = projectRoot.trim();
    if (!clean) {
      setError('请先选择或填写本地项目目录');
      return;
    }
    setImporting(true);
    setError('');
    try {
      const result = await api.importLocalProject({
        projectRoot: clean,
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(daxeProjectId ? { daxeProjectId } : {}),
        autoStartPreview,
      });
      onImported({
        project: result.project,
        session: result.session,
        autoStartPreview,
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '导入本地目录失败');
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="st-wizard" data-testid="studio-import-wizard">
      <header className="st-wizard__head">
        <div>
          <button
            type="button"
            className="st-link-back"
            data-testid="studio-import-back-home"
            onClick={onCancel}
          >
            {backLabel}
          </button>
          <h1>导入已有本地目录</h1>
          <p className="st-muted-xs">
            自动识别前端框架、包管理器与启动命令，不破坏原仓库任何代码文件，一键进入壳内实时预览工作台。
          </p>
        </div>
      </header>

      <div className="st-wizard__body">
        <section className="st-wizard-step">
          <div className="st-form-field">
            <span className="st-label">本地项目目录 *</span>
            <div className="st-path-row">
              <input
                className="st-input mono"
                data-testid="studio-import-path"
                value={projectRoot}
                placeholder="例如：C:\work\my-vite-app 或 /Users/me/site"
                onChange={(e) => {
                  setProjectRoot(e.target.value);
                  setError('');
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void runDetect(projectRoot);
                }}
              />
              {desktopAvailable && (
                <button
                  type="button"
                  className="st-btn st-btn--secondary"
                  data-testid="studio-import-choose-dir"
                  onClick={() => void chooseDirectory()}
                >
                  选择文件夹…
                </button>
              )}
              <button
                type="button"
                className="st-btn st-btn--secondary"
                data-testid="studio-import-detect-btn"
                disabled={detecting || !projectRoot.trim()}
                onClick={() => void runDetect(projectRoot)}
              >
                {detecting ? '探测中…' : '自动探测'}
              </button>
            </div>
          </div>

          {detection && (
            <div className="st-detect-card" data-testid="studio-import-detection">
              <div className="st-detect-card__head">
                <strong>自动探测结果</strong>
                <span className="st-badge st-badge--solid">
                  置信度 {Math.round(detection.confidence * 100)}%
                </span>
              </div>
              <dl className="st-detect-grid">
                <div>
                  <dt>识别框架</dt>
                  <dd data-testid="studio-detect-framework">{detection.framework}</dd>
                </div>
                <div>
                  <dt>运行时适配器</dt>
                  <dd className="mono" data-testid="studio-detect-adapter">{detection.adapter}</dd>
                </div>
                <div>
                  <dt>包管理器</dt>
                  <dd className="mono" data-testid="studio-detect-pm">{detection.packageManager}</dd>
                </div>
                <div>
                  <dt>启动命令</dt>
                  <dd className="mono" data-testid="studio-detect-command">{detection.devCommand}</dd>
                </div>
                {detection.buildCommand && (
                  <div>
                    <dt>构建命令</dt>
                    <dd className="mono">{detection.buildCommand}</dd>
                  </div>
                )}
                <div>
                  <dt>.daxe 配置</dt>
                  <dd>{detection.hasDaxeConfig ? '已存在 .daxe/project.yaml' : '导入时自动生成'}</dd>
                </div>
              </dl>
              {detection.notes.length > 0 && (
                <ul className="st-detect-notes">
                  {detection.notes.map((note) => (
                    <li key={note}>{note}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <div className="st-form-grid">
            <label className="st-form-field">
              <span className="st-label">工作区名称（选填）</span>
              <input
                className="st-input"
                data-testid="studio-import-name"
                value={name}
                placeholder={detection?.suggestedName ?? '默认取目录名称'}
                onChange={(e) => setName(e.target.value)}
              />
            </label>

            {daxeProjects.length > 0 && (
              <label className="st-form-field">
                <span className="st-label">关联已有 Daxe 项目（选填）</span>
                <select
                  className="st-select"
                  value={daxeProjectId}
                  onChange={(e) => setDaxeProjectId(e.target.value)}
                >
                  <option value="">暂不关联</option>
                  {daxeProjects.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>

          <label className="st-check-row">
            <input
              type="checkbox"
              checked={autoStartPreview}
              onChange={(e) => setAutoStartPreview(e.target.checked)}
            />
            <span>
              <strong>导入后立即启动实时预览</strong>
              <small>通过 Studio Preview Proxy 独立端口启动服务并直嵌在右侧工作台</small>
            </span>
          </label>
        </section>
      </div>

      {error && (
        <p className="st-error-banner" role="alert" data-testid="studio-import-error">
          {error}
        </p>
      )}

      <footer className="st-wizard__foot">
        <button type="button" className="st-btn st-btn--ghost" onClick={onCancel} disabled={importing}>
          取消
        </button>
        <button
          type="button"
          className="st-btn st-btn--primary"
          data-testid="studio-import-submit"
          disabled={importing || !projectRoot.trim()}
          onClick={() => void handleImport()}
        >
          {importing ? '正在导入…' : '一键导入并进入工作台'}
        </button>
      </footer>
    </div>
  );
}
