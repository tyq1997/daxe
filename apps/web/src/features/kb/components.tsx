import { useMemo, useRef, useState } from 'react';
import type { Collection, KbSource, SearchHit } from './api.ts';
import {
  citationLocation,
  citationSnippet,
  indexProgress,
  isRetryable,
  sourceName,
  STATUS_LABEL,
  validateUpload,
} from './logic.ts';
import { SCOPES, permissionHint, type KbPermissions, type Scope } from './scope.ts';

/** 集合列表 + 新建 + 删除 + 范围筛选（个人/团队/项目）。 */
export function CollectionList(props: {
  inputRef?: React.Ref<HTMLInputElement>;
  collections: Collection[];
  activeId: string | null;
  permissions?: KbPermissions;
  scopeOf: (collection: Collection) => { scope: Scope; projectId?: string };
  onSelect(id: string): void;
  onCreate(name: string): Promise<void> | void;
  onDelete(id: string): void;
}): JSX.Element {
  const { collections, activeId, permissions = {}, scopeOf, onSelect, onCreate, onDelete } = props;
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);
  const createPending = useRef(false);
  const hint = permissionHint('team', permissions);

  return (
    <section className="kb-collections" data-testid="kb-collections">
      <header className="kb-collections-head">
        <h2>知识库</h2>
        <span className="muted">{collections.length} 个集合</span>
      </header>

      <form
        className="kb-create"
        onSubmit={async (event) => {
          event.preventDefault();
          const value = name.trim();
          if (!value || createPending.current) return;
          createPending.current = true;
          setCreating(true);
          setError('');
          try {
            await onCreate(value);
            setName('');
          } catch (cause) {
            setError(cause instanceof Error ? cause.message : '创建失败');
          } finally {
            createPending.current = false;
            setCreating(false);
          }
        }}
      >
        <input ref={props.inputRef} aria-label="新集合名称" value={name} readOnly={creating} onChange={(event) => setName(event.target.value)} placeholder="新建集合…" />
        <button type="submit" disabled={creating || !name.trim()}>
          {creating ? '正在创建…' : '新建'}
        </button>
      </form>
      {error && (
        <p className="kb-error" role="alert">
          {error}
        </p>
      )}
      {hint && <p className="kb-hint">{hint}</p>}

      <ul className="kb-collection-list">
        {collections.map((collection) => {
          const { scope } = scopeOf(collection);
          return (
            <li key={collection.id} className={collection.id === activeId ? 'active' : ''}>
              <button type="button" className="kb-collection-name" onClick={() => onSelect(collection.id)}>
                <span className="kb-scope" data-scope={scope}>
                  {SCOPES.find((item) => item.value === scope)?.label ?? scope}
                </span>
                {collection.name}
                <span className="kb-count">{collection.stats.indexed}/{collection.stats.sources}</span>
              </button>
              <button
                type="button"
                className="kb-collection-delete"
                aria-label={`删除集合 ${collection.name}`}
                onClick={() => {
                  if (typeof confirm === 'function' && !confirm(`删除集合「${collection.name}」及其索引？`)) return;
                  onDelete(collection.id);
                }}
              >
                ×
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** 拖拽/选择上传，逐文件校验与结果提示。 */
export function UploadDropzone(props: {
  disabled?: boolean;
  collectionName: string | null;
  onUpload(file: File): Promise<{ enqueued: number }>;
  onUploaded?(): void;
}): JSX.Element {
  const { disabled, collectionName, onUpload, onUploaded } = props;
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const [results, setResults] = useState<Array<{ name: string; ok: boolean; message: string }>>([]);

  const handleFiles = async (files: FileList | File[]): Promise<void> => {
    if (!collectionName) {
      setResults([{ name: '', ok: false, message: '请先选择集合' }]);
      return;
    }
    const next: Array<{ name: string; ok: boolean; message: string }> = [];
    for (const file of Array.from(files)) {
      const invalid = validateUpload(file);
      if (invalid) {
        next.push({ name: file.name, ok: false, message: invalid });
        continue;
      }
      try {
        const result = await onUpload(file);
        next.push({ name: file.name, ok: true, message: `已入队（${result.enqueued} 个）` });
      } catch (error) {
        next.push({ name: file.name, ok: false, message: error instanceof Error ? error.message : '上传失败' });
      }
    }
    setResults(next);
    onUploaded?.();
  };

  return (
    <section
      className={`kb-dropzone${dragging ? ' dragging' : ''}`}
      data-testid="kb-dropzone"
      onDragOver={(event) => {
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        if (!disabled) void handleFiles(event.dataTransfer.files);
      }}
    >
      <p>拖拽文件到这里，或</p>
      <button type="button" disabled={disabled || !collectionName} onClick={() => inputRef.current?.click()}>
        选择文件
      </button>
      <input
        ref={inputRef}
        type="file"
        multiple
        hidden
        aria-label="上传文件"
        onChange={(event) => {
          if (event.target.files) void handleFiles(event.target.files);
          event.target.value = '';
        }}
      />
      <p className="muted">支持 md / txt / pdf / docx / html / csv / json，单文件 ≤ 20 MB</p>
      {results.length > 0 && (
        <ul className="kb-upload-results" data-testid="kb-upload-results">
          {results.map((item, index) => (
            <li key={`${item.name}-${index}`} className={item.ok ? 'ok' : 'failed'}>
              {item.name || '—'}：{item.message}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** 源文件状态 + 进度 + 失败重试。 */
export function SourceStatusList(props: {
  sources: KbSource[];
  onRetry(sourceId: string): void;
}): JSX.Element {
  const { sources, onRetry } = props;
  const progress = useMemo(() => indexProgress(sources), [sources]);

  return (
    <section className="kb-sources" data-testid="kb-sources">
      <header>
        <h3>文件</h3>
        <span className="muted">
          {progress.done}/{progress.total} 已处理 · {progress.percent}%
        </span>
      </header>
      <div className="kb-progress" aria-label={`索引进度 ${progress.percent}%`}>
        <span style={{ width: `${progress.percent}%` }} />
      </div>
      <ul>
        {sources.map((source) => (
          <li key={source.id} className={`kb-source status-${source.status}`}>
            <span className="kb-source-name" title={source.path}>
              {sourceName(source.path)}
            </span>
            <span className={`status-pill status-${source.status}`}>{STATUS_LABEL[source.status]}</span>
            {source.error && (
              <span className="kb-source-error" role="alert">
                {source.error}
              </span>
            )}
            {isRetryable(source) && (
              <button type="button" onClick={() => onRetry(source.id)} aria-label={`重试 ${sourceName(source.path)}`}>
                重试
              </button>
            )}
          </li>
        ))}
        {sources.length === 0 && <li className="muted">这个集合还没有文件。</li>}
      </ul>
    </section>
  );
}

/** 搜索 + 命中列表 + 引用侧栏。 */
export function SearchPanel(props: {
  disabled?: boolean;
  onSearch(query: string): Promise<SearchHit[]>;
}): JSX.Element {
  const { disabled, onSearch } = props;
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [searched, setSearched] = useState(false);
  const [active, setActive] = useState<SearchHit | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const submit = async (): Promise<void> => {
    if (!query.trim()) return;
    setLoading(true);
    setError('');
    try {
      setHits(await onSearch(query.trim()));
      setSearched(true);
    } catch (e) {
      setHits([]);
      setError(e instanceof Error ? e.message : '搜索失败');
    } finally {
      setLoading(false);
    }
  };

  return (
    <section className="kb-search" data-testid="kb-search">
      <form
        className="kb-search-form"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <input
          aria-label="搜索知识库"
          placeholder="搜索知识库…"
          value={query}
          disabled={disabled}
          onChange={(event) => setQuery(event.target.value)}
        />
        <button type="submit" disabled={disabled || loading || !query.trim()}>
          {loading ? '搜索中…' : '搜索'}
        </button>
      </form>
      {error && (
        <p className="kb-error" role="alert">
          {error}
        </p>
      )}
      <div className="kb-search-body">
        <ul className="kb-hits">
          {hits.map((hit) => (
            <li key={hit.chunkId} className={active?.chunkId === hit.chunkId ? 'active' : ''}>
              <button type="button" onClick={() => setActive(hit)}>
                <strong>{hit.title}</strong>
                <span className="kb-hit-snippet">{citationSnippet(hit.body, query)}</span>
              </button>
            </li>
          ))}
          {searched && !error && hits.length === 0 && !loading && <li className="muted">没有匹配的文档。</li>}
        </ul>
        {active && (
          <aside className="kb-citation" data-testid="kb-citation">
            <h3>引用</h3>
            <dl>
              <dt>定位</dt>
              <dd title={active.sourcePath ?? active.title}>
                {citationLocation(active as never)}
              </dd>
              <dt>文件</dt>
              <dd title={active.sourcePath ?? active.title}>{sourceName(active.sourcePath ?? active.title)}</dd>
              <dt>片段</dt>
              <dd>{citationSnippet(active.body, query, 400)}</dd>
              <dt>相关度</dt>
              <dd className="mono">{active.rank.toFixed(4)}</dd>
            </dl>
            <button type="button" onClick={() => setActive(null)}>
              关闭
            </button>
          </aside>
        )}
      </div>
    </section>
  );
}
