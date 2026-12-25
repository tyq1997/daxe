import { useState, type ReactElement } from 'react';
import type { StudioProjectRecord } from '../contracts.ts';
import type { StudioApi } from '../studio-api.ts';

export interface SaveAsTemplateDialogProps {
  api: StudioApi;
  project: Pick<StudioProjectRecord, 'id' | 'name' | 'rootPath' | 'projectType'>;
  onClose: () => void;
  onSaved?: (templateId: string, templateName: string) => void;
}

/**
 * 工作台项目顶部「另存为模板」弹窗：调用 S9 `POST /api/studio/templates/from-project`。
 * 服务端会自动剥离 node_modules / .git / .env* / 私钥文件，并在返回体里列出过滤结果。
 */
export function SaveAsTemplateDialog({
  api,
  project,
  onClose,
  onSaved,
}: SaveAsTemplateDialogProps): ReactElement {
  const [name, setName] = useState(project.name);
  const [description, setDescription] = useState('');
  const [visibility, setVisibility] = useState<'private' | 'team' | 'public'>('private');
  const [teamId, setTeamId] = useState('');
  const [tags, setTags] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState<{
    id: string;
    name: string;
    filteredFiles: string[];
    warnings: string[];
  } | null>(null);

  const handleSave = async (): Promise<void> => {
    if (!api.createTemplateFromProject) {
      setError('当前服务端尚未挂载模板市场接口');
      return;
    }
    if (!name.trim()) {
      setError('请填写模板名称');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const tagList = tags
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
      const result = await api.createTemplateFromProject({
        sourceProjectId: project.id,
        sourcePath: project.rootPath,
        name: name.trim(),
        description: description.trim() || undefined,
        visibility,
        teamId: teamId.trim() || undefined,
        tags: tagList.length > 0 ? tagList : undefined,
      });
      setSaved({
        id: result.template.id,
        name: result.template.name,
        filteredFiles: result.filteredFiles,
        warnings: result.warnings,
      });
      onSaved?.(result.template.id, result.template.name);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '另存为模板失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="st-modal-backdrop" role="presentation" data-testid="studio-save-template-dialog">
      <div className="st-modal" role="dialog" aria-modal="true" aria-label="另存为模板">
        <header className="st-modal__head">
          <strong>另存为模板</strong>
          <button
            type="button"
            className="st-btn st-btn--ghost st-btn--xs"
            onClick={onClose}
            data-testid="studio-save-template-close"
          >
            关闭
          </button>
        </header>
        {saved ? (
          <div className="st-modal__body" data-testid="studio-save-template-success">
            <p>
              已保存为模板：<strong>{saved.name}</strong>（ID：<code>{saved.id}</code>）
            </p>
            {saved.filteredFiles.length > 0 && (
              <p className="st-muted-xs">
                已自动剥离 {saved.filteredFiles.length} 个敏感/忽略文件：
                {saved.filteredFiles.slice(0, 8).join('、')}
                {saved.filteredFiles.length > 8 ? ' 等' : ''}
              </p>
            )}
            {saved.warnings.map((item) => (
              <p key={item} className="st-muted-xs">
                {item}
              </p>
            ))}
            <div className="st-modal__foot">
              <button type="button" className="st-btn st-btn--primary st-btn--sm" onClick={onClose}>
                完成
              </button>
            </div>
          </div>
        ) : (
          <div className="st-modal__body">
            <label className="st-field">
              <span>模板名称</span>
              <input
                className="st-input"
                value={name}
                data-testid="studio-save-template-name"
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <label className="st-field">
              <span>描述</span>
              <textarea
                className="st-input st-textarea"
                rows={2}
                value={description}
                data-testid="studio-save-template-description"
                onChange={(event) => setDescription(event.target.value)}
              />
            </label>
            <div className="st-field-row">
              <label className="st-field">
                <span>可见性</span>
                <select
                  className="st-input"
                  value={visibility}
                  data-testid="studio-save-template-visibility"
                  onChange={(event) => setVisibility(event.target.value as typeof visibility)}
                >
                  <option value="private">私有（仅自己）</option>
                  <option value="team">团队可见</option>
                  <option value="public">公开到市场</option>
                </select>
              </label>
              <label className="st-field">
                <span>团队 ID（可选）</span>
                <input
                  className="st-input"
                  value={teamId}
                  placeholder="默认使用当前团队"
                  data-testid="studio-save-template-team"
                  onChange={(event) => setTeamId(event.target.value)}
                />
              </label>
            </div>
            <label className="st-field">
              <span>标签（逗号分隔）</span>
              <input
                className="st-input"
                value={tags}
                data-testid="studio-save-template-tags"
                onChange={(event) => setTags(event.target.value)}
              />
            </label>
            <p className="st-muted-xs">
              导出时将自动剥离 node_modules / .git / .env* / 私钥等敏感文件，源项目不会被修改。
            </p>
            {error && (
              <p className="st-form-error" role="alert" data-testid="studio-save-template-error">
                {error}
              </p>
            )}
            <div className="st-modal__foot">
              <button type="button" className="st-btn st-btn--ghost st-btn--sm" onClick={onClose}>
                取消
              </button>
              <button
                type="button"
                className="st-btn st-btn--primary st-btn--sm"
                disabled={busy}
                data-testid="studio-save-template-submit"
                onClick={() => void handleSave()}
              >
                {busy ? '正在导出…' : '另存为模板'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
