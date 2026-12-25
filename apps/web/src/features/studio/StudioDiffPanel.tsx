import { useEffect, useMemo, useState, type ReactElement } from 'react';
import type { StudioAiTurn, StudioFileDiff, StudioTurnFileChange } from './contracts.ts';
import type { StudioApi } from './studio-api.ts';

export interface StudioDiffPanelProps {
  api: StudioApi;
  projectId: string;
  sessionId: string | null;
  turn: StudioAiTurn | null;
  loading?: boolean;
}

const KIND_LABEL: Record<StudioTurnFileChange['kind'], string> = {
  create: '新增',
  modify: '修改',
  delete: '删除',
};

function diffLineClass(line: string): string {
  if (line.startsWith('#') || line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff --git') || line.startsWith('new file') || line.startsWith('deleted file') || line.startsWith('index ')) {
    return 'is-meta';
  }
  if (line.startsWith('@@')) return 'is-hunk';
  if (line.startsWith('+')) return 'is-add';
  if (line.startsWith('-')) return 'is-del';
  return 'is-context';
}

/**
 * TAN-11270：右侧「差异（Diff）」Tab。
 * 左侧列出本轮 AI 改动文件（新增/修改/删除、行数、用户未提交改动标记），
 * 右侧按需读取单文件 Unified Diff 并着色展示（基于本轮固定快照，不受后续编辑影响）。
 */
export function StudioDiffPanel({
  api,
  projectId,
  sessionId,
  turn,
  loading = false,
}: StudioDiffPanelProps): ReactElement {
  const changes = useMemo(() => turn?.changes ?? [], [turn]);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [diff, setDiff] = useState<StudioFileDiff | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState('');

  useEffect(() => {
    setSelectedPath(null);
    setDiff(null);
    setDiffError('');
  }, [turn?.id]);

  useEffect(() => {
    if (!selectedPath && changes.length > 0) {
      setSelectedPath(changes[0]!.path);
    }
    if (selectedPath && !changes.some((item) => item.path === selectedPath)) {
      setSelectedPath(changes[0]?.path ?? null);
    }
  }, [changes, selectedPath]);

  useEffect(() => {
    if (!selectedPath || !turn) {
      setDiff(null);
      setDiffError('');
      return;
    }
    const controller = new AbortController();
    setDiffLoading(true);
    setDiffError('');
    void api
      .getAiFileDiff(projectId, sessionId, selectedPath, turn.id, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setDiff(result);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setDiff(null);
        setDiffError(cause instanceof Error ? cause.message : '读取 Diff 失败');
      })
      .finally(() => {
        if (!controller.signal.aborted) setDiffLoading(false);
      });
    return () => controller.abort();
  }, [api, projectId, sessionId, selectedPath, turn]);

  const emptyText = !turn
    ? '尚无 AI 修改记录。向左侧发送一条修改指令后，这里会列出本轮改动的全部文件。'
    : turn.status === 'open'
      ? 'AI 正在修改当前项目，完成后将在此展示改动文件与 Unified Diff…'
      : turn.status === 'failed'
        ? `本轮快照未能完成：${turn.error ?? '未知错误'}`
        : '本轮 AI 未改动任何文件。';

  return (
    <div className="st-diff-panel" data-testid="studio-diff-panel">
      <aside className="st-diff-files" data-testid="studio-diff-files">
        <header className="st-diff-files__head">
          <strong>本轮 AI 修改</strong>
          {turn && (
            <span className="st-diff-files__stat mono" data-testid="studio-diff-total-stat">
              {changes.length} 个文件 · <span className="is-add">+{turn.additions ?? 0}</span>{' '}
              <span className="is-del">-{turn.deletions ?? 0}</span>
            </span>
          )}
        </header>
        {loading ? (
          <div className="st-diff-empty">正在加载本轮改动…</div>
        ) : changes.length === 0 ? (
          <div className="st-diff-empty" data-testid="studio-diff-empty">
            {emptyText}
          </div>
        ) : (
          <ul className="st-diff-file-list" data-testid="studio-diff-file-list">
            {changes.map((change) => {
              const active = change.path === selectedPath;
              return (
                <li key={change.path}>
                  <button
                    type="button"
                    className={`st-diff-file${active ? ' is-active' : ''}`}
                    data-testid={`studio-diff-file-${change.path}`}
                    aria-pressed={active}
                    onClick={() => setSelectedPath(change.path)}
                  >
                    <span className={`st-diff-kind is-${change.kind}`}>{KIND_LABEL[change.kind]}</span>
                    <span className="st-diff-file__path mono" title={change.path}>
                      {change.path}
                    </span>
                    <span className="st-diff-file__nums mono">
                      <span className="is-add">+{change.additions ?? 0}</span>{' '}
                      <span className="is-del">-{change.deletions ?? 0}</span>
                    </span>
                    {change.userDirty && (
                      <span
                        className="st-badge st-badge--muted st-diff-file__dirty"
                        title="本轮开始前该文件已有你的未提交改动；撤销将恢复到你在 AI 修改前的版本"
                      >
                        含你的未提交改动
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {turn?.userDirtyFiles && turn.userDirtyFiles.length > 0 && (
          <p className="st-diff-note" data-testid="studio-diff-user-dirty-note">
            本轮开始前已有未提交改动的文件（不会因撤销丢失）：{' '}
            <code className="mono">{turn.userDirtyFiles.join(', ')}</code>
          </p>
        )}
      </aside>

      <section className="st-diff-view" data-testid="studio-diff-view">
        {diffError ? (
          <div className="st-diff-empty st-diff-empty--error" role="alert">
            读取 Diff 失败：{diffError}
          </div>
        ) : diffLoading && !diff ? (
          <div className="st-diff-empty">正在生成 Unified Diff…</div>
        ) : diff ? (
          <>
            <div className="st-diff-view__head">
              <code className="st-diff-view__path mono">{diff.path}</code>
              <span className={`st-diff-kind is-${diff.kind}`}>{KIND_LABEL[diff.kind]}</span>
              <span className="mono st-diff-view__nums">
                <span className="is-add">+{diff.additions}</span> <span className="is-del">-{diff.deletions}</span>
              </span>
              {diff.binary && <span className="st-badge st-badge--muted">二进制文件</span>}
              {diff.truncated && <span className="st-badge st-badge--muted">已截断</span>}
            </div>
            <div className="st-diff-code-wrap">
              <div className="st-diff-code mono" role="code" data-testid="studio-diff-code">
                {diff.diff.split('\n').map((line, index) => (
                  <div key={index} className={`st-diff-line ${diffLineClass(line)}`}>
                    {line || ' '}
                  </div>
                ))}
              </div>
            </div>
          </>
        ) : (
          <div className="st-diff-empty">
            {changes.length > 0 ? '选择左侧文件查看 Unified Diff' : '当前没有可展示的 Diff'}
          </div>
        )}
      </section>
    </div>
  );
}
