import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement } from 'react';
import type { StudioFileContent, StudioFileNode } from './contracts.ts';

export interface StudioFileTreeProps {
  nodes: readonly StudioFileNode[];
  loading: boolean;
  selectedPath: string | null;
  onSelectFile: (path: string) => void;
  onRefresh: () => void;
}

function filterTreeNodes(nodes: readonly StudioFileNode[], query: string): StudioFileNode[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...nodes];
  const out: StudioFileNode[] = [];
  for (const node of nodes) {
    if (node.kind === 'directory') {
      const children = node.children ? filterTreeNodes(node.children, needle) : [];
      if (children.length > 0 || node.name.toLowerCase().includes(needle)) {
        out.push({ ...node, children });
      }
    } else if (
      node.name.toLowerCase().includes(needle) ||
      node.path.toLowerCase().includes(needle)
    ) {
      out.push(node);
    }
  }
  return out;
}

function FileTreeRow({
  node,
  depth,
  selectedPath,
  expandedDirs,
  forceExpand,
  onToggleDir,
  onSelectFile,
}: {
  node: StudioFileNode;
  depth: number;
  selectedPath: string | null;
  expandedDirs: ReadonlySet<string>;
  forceExpand: boolean;
  onToggleDir: (path: string) => void;
  onSelectFile: (path: string) => void;
}): ReactElement {
  const isDir = node.kind === 'directory';
  const expanded = isDir && (forceExpand || expandedDirs.has(node.path));
  const selected = !isDir && selectedPath === node.path;

  return (
    <li>
      <button
        type="button"
        className={`st-tree-row${selected ? ' is-selected' : ''}`}
        style={{ paddingLeft: `${10 + depth * 14}px` }}
        data-testid={`studio-file-${node.path}`}
        onClick={() => (isDir ? onToggleDir(node.path) : onSelectFile(node.path))}
      >
        <span className="st-tree-row__caret" aria-hidden="true">
          {isDir ? (expanded ? '▾' : '▸') : '·'}
        </span>
        <span className="st-tree-row__name">{node.name}</span>
      </button>
      {isDir && expanded && node.children && node.children.length > 0 && (
        <ul className="st-tree-list">
          {node.children.map((child) => (
            <FileTreeRow
              key={child.path}
              node={child}
              depth={depth + 1}
              selectedPath={selectedPath}
              expandedDirs={expandedDirs}
              forceExpand={forceExpand}
              onToggleDir={onToggleDir}
              onSelectFile={onSelectFile}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

/** 项目文件树（严格受限于服务端项目根目录边界），支持目录展开与关键词筛选。 */
export function StudioFileTree({
  nodes,
  loading,
  selectedPath,
  onSelectFile,
  onRefresh,
}: StudioFileTreeProps): ReactElement {
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set(['src', '.daxe']));
  const [query, setQuery] = useState('');

  const filteredNodes = useMemo(() => filterTreeNodes(nodes, query), [nodes, query]);
  const isSearching = query.trim().length > 0;

  const toggleDir = (path: string): void => {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  return (
    <div className="st-tree" data-testid="studio-file-tree">
      <header className="st-tree__head">
        <strong>项目目录</strong>
        <button
          type="button"
          className="st-btn st-btn--ghost st-btn--xs"
          onClick={onRefresh}
          disabled={loading}
          title="刷新文件树"
        >
          {loading ? '…' : '刷新'}
        </button>
      </header>
      <div className="st-tree__search">
        <input
          type="search"
          className="st-input st-input--xs"
          data-testid="studio-file-search"
          value={query}
          placeholder="搜索项目文件…"
          aria-label="搜索项目文件"
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      <div className="st-tree__body">
        {loading && nodes.length === 0 ? (
          <p className="st-muted-xs st-tree__empty">正在读取项目目录…</p>
        ) : filteredNodes.length === 0 ? (
          <p className="st-muted-xs st-tree__empty">
            {isSearching ? '未找到匹配的文件。' : '暂无可显示的文件列表。'}
          </p>
        ) : (
          <ul className="st-tree-list">
            {filteredNodes.map((node) => (
              <FileTreeRow
                key={node.path}
                node={node}
                depth={0}
                selectedPath={selectedPath}
                expandedDirs={expandedDirs}
                forceExpand={isSearching}
                onToggleDir={toggleDir}
                onSelectFile={onSelectFile}
              />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

export interface StudioCodeViewerProps {
  file: StudioFileContent | null;
  loading: boolean;
  error: string;
  saving?: boolean;
  onSaveFile?: (path: string, content: string) => Promise<StudioFileContent | void>;
}

export function StudioCodeViewer({
  file,
  loading,
  error,
  saving = false,
  onSaveFile,
}: StudioCodeViewerProps): ReactElement {
  const [draft, setDraft] = useState(file?.content ?? '');
  const [saveError, setSaveError] = useState('');
  const gutterRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    setDraft(file?.content ?? '');
    setSaveError('');
  }, [file?.path, file?.content]);

  if (loading) {
    return (
      <div className="st-code-empty" role="status">
        正在读取文件内容…
      </div>
    );
  }
  if (error) {
    return (
      <div className="st-code-empty st-code-empty--err" role="alert">
        {error}
      </div>
    );
  }
  if (!file) {
    return (
      <div className="st-code-empty" data-testid="studio-code-empty">
        从左侧项目目录点击任意文件即可查看和编辑代码。
      </div>
    );
  }
  if (file.binary) {
    return <div className="st-code-empty">当前文件为二进制资产，无法以文本预览或编辑。</div>;
  }

  const editable = Boolean(onSaveFile && !file.truncated);
  const isDirty = editable && draft !== file.content;
  const activeText = editable ? draft : file.content;
  const lines = activeText.split(/\r?\n/);

  const handleSave = async (): Promise<void> => {
    if (!onSaveFile || !editable || !isDirty || saving) return;
    setSaveError('');
    try {
      const saved = await onSaveFile(file.path, draft);
      if (saved && typeof saved.content === 'string') {
        setDraft(saved.content);
      }
    } catch (cause) {
      setSaveError(cause instanceof Error ? cause.message : '保存文件失败');
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      void handleSave();
      return;
    }
    if (event.key === 'Tab') {
      event.preventDefault();
      const target = event.currentTarget;
      const start = target.selectionStart;
      const end = target.selectionEnd;
      const next = `${draft.slice(0, start)}  ${draft.slice(end)}`;
      setDraft(next);
      requestAnimationFrame(() => {
        if (textareaRef.current) {
          textareaRef.current.selectionStart = start + 2;
          textareaRef.current.selectionEnd = start + 2;
        }
      });
    }
  };

  return (
    <div className="st-code-viewer" data-testid="studio-code-viewer">
      <header className="st-code-viewer__head mono">
        <div className="st-code-viewer__file">
          <span>{file.path}</span>
          {isDirty && (
            <span className="st-badge st-badge--warn" data-testid="studio-code-dirty">
              未保存
            </span>
          )}
        </div>
        <div className="st-code-viewer__actions">
          <span>{lines.length} 行</span>
          {editable && (
            <>
              <button
                type="button"
                className="st-btn st-btn--ghost st-btn--xs"
                data-testid="studio-code-revert"
                disabled={!isDirty || saving}
                onClick={() => {
                  setDraft(file.content);
                  setSaveError('');
                }}
              >
                还原
              </button>
              <button
                type="button"
                className="st-btn st-btn--primary st-btn--xs"
                data-testid="studio-code-save"
                disabled={!isDirty || saving}
                title="保存文件 (Ctrl+S / ⌘+S)"
                onClick={() => void handleSave()}
              >
                {saving ? '保存中…' : '保存'}
              </button>
            </>
          )}
        </div>
      </header>
      {saveError && (
        <div className="st-code-viewer__err" role="alert">
          {saveError}
        </div>
      )}
      {editable ? (
        <div className="st-code-editor mono">
          <div ref={gutterRef} className="st-code-editor__gutter" aria-hidden="true">
            {lines.map((_, index) => (
              <div key={index + 1} className="st-code-editor__num">
                {index + 1}
              </div>
            ))}
          </div>
          <textarea
            ref={textareaRef}
            className="st-code-editor__textarea mono"
            data-testid="studio-code-editor"
            aria-label={`编辑 ${file.path}`}
            spellCheck={false}
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              if (saveError) setSaveError('');
            }}
            onKeyDown={handleKeyDown}
            onScroll={(e) => {
              if (gutterRef.current) {
                gutterRef.current.scrollTop = e.currentTarget.scrollTop;
              }
            }}
          />
        </div>
      ) : (
        <div className="st-code-viewer__body mono">
          {lines.map((line, index) => (
            <div key={index + 1} className="st-code-line">
              <span className="st-code-line__num">{index + 1}</span>
              <span className="st-code-line__text">{line || ' '}</span>
            </div>
          ))}
          {file.truncated && (
            <p className="st-muted-xs" style={{ padding: '8px 12px' }}>
              （文件过大，已截断展示，仅支持只读预览）
            </p>
          )}
        </div>
      )}
    </div>
  );
}
