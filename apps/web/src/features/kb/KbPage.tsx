import { MemoryTabs } from './MemoryLibrary.tsx';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, createKbApi, type Collection, type KbApi, type KbDocument, type KbSource } from './api.ts';
import { WorkflowSymbol } from '../../components/icons/WorkflowSymbol.ts';
import { createApiClient } from '../../lib/api.ts';
import { createVisibilityPoller } from '../../lib/visibility-poll.ts';
import { classifyWorkflowAccess, TeamAccessPrompt, type TeamAccessPromptProps } from '../../components/TeamAccessPrompt.tsx';
import { CollectionList, SearchPanel, SourceStatusList, UploadDropzone } from './components.tsx';
import { loadScopedOverrides, saveScopedOverride, visibleCollections, type KbPermissions, type Scope } from './scope.ts';

/**
 * 知识库主页面（K3）。
 *
 * 布局：左侧集合（含范围/新建/删除） · 中间上传与文件状态 · 右侧搜索与引用预览。
 * 轮询 `/api/kb/status` 与 `/api/kb/sources` 展示索引进度；失败文件可重试。
 */
export interface KbPageProps {
  api?: KbApi;
  permissions?: KbPermissions;
  /** 轮询间隔（索引进度）；默认 2s。 */
  pollMs?: number;
  /** TAN-11006：团队资源深链，定位并打开指定文档。 */
  documentId?: string | null;
  /** 深链文档的团队上下文，用于服务端集合 ACL 校验。 */
  teamId?: string | null;
  teams?: TeamAccessPromptProps['teams'];
  onCreateTeam?: () => void;
}

declare global {
  interface Window {
    /** 宿主注入的权限（无 ACL 服务端时的后端对接点）。 */
    __daexKbPermissions?: KbPermissions;
  }
}

export function KbPage(props: KbPageProps): JSX.Element {
  return <div className="lw-page memory-library">
    <MemoryTabs view="documents" />
    <Documents {...props} />
  </div>;
}

function Documents({
  api: injected,
  permissions,
  pollMs = 2000,
  documentId = null,
  teamId = null,
  teams = [],
  onCreateTeam,
}: KbPageProps): JSX.Element {
  const api = useMemo(() => injected ?? createKbApi(createApiClient({ onError: () => {} })), [injected]);
  const perms = permissions ?? (typeof window === 'undefined' ? {} : window.__daexKbPermissions ?? {});
  const [collections, setCollections] = useState<Collection[]>([]);
  const [loading, setLoading] = useState(true);
  const [sourceError, setSourceError] = useState('');
  const [notice, setNotice] = useState('');
  const [createdOutsideList, setCreatedOutsideList] = useState(false);
  const sourceRequest = useRef(0);
  const createInput = useRef<HTMLInputElement>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [sources, setSources] = useState<KbSource[]>([]);
  const [error, setError] = useState('');
  const [requiredAccess, setRequiredAccess] = useState<'team' | 'login' | null>(null);
  const [scopes, setScopes] = useState(() => loadScopedOverrides());
  const [linkedDocument, setLinkedDocument] = useState<KbDocument | null>(null);
  const [documentError, setDocumentError] = useState('');
  const appliedLink = useRef<string | null>(null);

  const scopeOf = (collection: Collection): { scope: Scope; projectId?: string } =>
    collection.teamId ? { scope: 'team' } : scopes[collection.id] ?? { scope: 'personal' };

  // 只保留有权限的集合；active 也必须从这里取（否则无权限集合仍会渲染主区）。
  const visibleFor = (items: Collection[]) =>
    visibleCollections(items.map((item) => ({ ...item, ...scopeOf(item) })), perms);
  const visible = visibleFor(collections);
  const active = visible.find((collection) => collection.id === activeId) ?? null;
  const activeName = active?.name;

  const refreshCollections = useCallback(async () => {
    try {
      const items = await api.listCollections();
      setCollections(items);
      setActiveId((current) => current ?? items[0]?.id ?? null);
      setError('');
      setRequiredAccess(null);
      return items;
    } catch (e) {
      if (e instanceof ApiError && [401, 403].includes(e.status)) {
        setCollections([]);
        setNotice('');
      }
      setRequiredAccess(classifyWorkflowAccess(e));
      setError(e instanceof Error ? e.message : '集合加载失败');
      return null;
    } finally {
      setLoading(false);
    }
  }, [api]);

  const refreshSources = useCallback(async () => {
    if (!activeName) return;
    const request = ++sourceRequest.current;
    try {
      const next = await api.listSources(activeName);
      if (request === sourceRequest.current) { setSources(next); setSourceError(''); }
    } catch (cause) {
      if (request !== sourceRequest.current) return;
      setSourceError(cause instanceof Error ? cause.message : '文件列表加载失败');
      if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) {
        setSources([]);
        await refreshCollections();
      }
    }
  }, [api, activeName, refreshCollections]);

  useEffect(() => {
    void refreshCollections();
  }, [refreshCollections]);

  // 深链目标按真实文档 ID 读取；带团队 ID 让服务端重新核对集合 ACL。
  useEffect(() => {
    appliedLink.current = null;
    if (!documentId) {
      setLinkedDocument(null);
      setDocumentError('');
      return;
    }
    let cancelled = false;
    setLinkedDocument(null);
    setDocumentError('');
    api
      .getDocument(documentId, teamId)
      .then((doc) => {
        if (!cancelled) setLinkedDocument(doc);
      })
      .catch(() => {
        if (!cancelled) setDocumentError('文档不可用或当前团队无权访问');
      });
    return () => {
      cancelled = true;
    };
  }, [api, documentId, teamId]);

  // 集合加载完成后再切到文档所属集合，避免被“首个可见集合”回退覆盖。
  useEffect(() => {
    if (!documentId || !linkedDocument || appliedLink.current === documentId) return;
    if (!visible.some((collection) => collection.id === linkedDocument.collectionId)) return;
    appliedLink.current = documentId;
    setActiveId(linkedDocument.collectionId);
  }, [documentId, linkedDocument, visible]);

  useEffect(() => {
    setSources([]);
    setSourceError('');
    if (!activeName) return;
    const poller = createVisibilityPoller(refreshSources, { intervalMs: pollMs });
    poller.start();
    return () => { sourceRequest.current++; poller.destroy(); };
  }, [activeName, refreshSources, pollMs]);

  // 可见集合变化（权限变化/删除）后，activeId 若已不可见则重置到第一个可见项。
  useEffect(() => {
    if (visible.length === 0) {
      if (activeId !== null) setActiveId(null);
      return;
    }
    if (!visible.some((collection) => collection.id === activeId)) {
      setActiveId(visible[0]?.id ?? null);
    }
  }, [visible, activeId]);

  const changeScope = (collectionId: string, scope: Scope): void => {
    saveScopedOverride(collectionId, { scope });
    setScopes(loadScopedOverrides());
  };

  if (requiredAccess) {
    return <main className="workflow-page" data-testid="kb-page">
      <TeamAccessPrompt access={requiredAccess} feature="文档资料" teams={teams} onCreateTeam={onCreateTeam}/>
    </main>;
  }

  return (
    <div className="kb-page" data-testid="kb-page">
      <CollectionList
        inputRef={createInput}
        collections={visible}
        activeId={activeId}
        permissions={perms}
        scopeOf={scopeOf}
        onSelect={setActiveId}
        onCreate={async (name) => {
          setNotice('');
          setCreatedOutsideList(false);
          const created = await api.createCollection(name);
          const listed = await refreshCollections();
          if (listed && visibleFor(listed).some((item) => item.id === created.id)) {
            setActiveId(created.id);
            setNotice(`已创建集合「${created.name}」`);
          } else {
            setCreatedOutsideList(true);
            setNotice(listed ? `已创建集合「${created.name}」，当前范围尚不可见。` : `已创建集合「${created.name}」，请刷新列表核对。`);
          }
        }}
        onDelete={(id) => {
          void api.deleteCollection(id).then(async () => {
            setActiveId(null);
            await refreshCollections();
          }).catch((cause: unknown) => setError(cause instanceof Error ? cause.message : '删除集合失败'));
        }}
      />

      <main className="kb-main">
        {notice && <p className="workflow-notice" role="status">{notice}</p>}
        {error && (
          <p className="kb-error" role="alert">
            {error} <button type="button" onClick={() => void refreshCollections()}>重新加载</button>
          </p>
        )}
        {documentId && documentError && (
          <p className="kb-error" role="alert" data-testid="kb-document-error">
            {documentError}
          </p>
        )}
        {documentId &&
          linkedDocument &&
          collections.length > 0 &&
          !visible.some((collection) => collection.id === linkedDocument.collectionId) && (
            <p className="kb-error" role="alert" data-testid="kb-document-error">
              文档所属集合不可见或当前团队无权访问
            </p>
          )}
        {documentId && !linkedDocument && !documentError && <p className="muted">正在定位文档…</p>}
        {active ? (
          <>
            <header className="kb-main-head">
              <h1>{active.name}</h1>
              {active.teamId ? <span className="kb-scope">团队集合</span> : <label className="kb-scope-select">
                本机分类
                <select
                  aria-label="集合本机分类"
                  value={scopeOf(active).scope}
                  onChange={(event) => changeScope(active.id, event.target.value as Scope)}
                >
                  <option value="personal">个人</option>
                  <option value="team">团队</option>
                  <option value="project">项目</option>
                </select>
              </label>}
            </header>
            {documentId &&
              linkedDocument &&
              visible.some((collection) => collection.id === linkedDocument.collectionId) && (
                <section
                  className="kb-linked-document"
                  data-testid="kb-linked-document"
                  data-document-id={linkedDocument.id}
                >
                  <header className="kb-linked-document__head">
                    <h2>{linkedDocument.title}</h2>
                    <small>{linkedDocument.sourcePath}</small>
                  </header>
                  <p className="kb-linked-document__body">{linkedDocument.body.slice(0, 2000)}</p>
                </section>
              )}
            <UploadDropzone
              collectionName={active.name}
              onUpload={(file) => api.upload(active.name, file)}
              onUploaded={() => void refreshSources()}
            />
            {sourceError && <p className="kb-error" role="alert">{sourceError}</p>}
            {(!sourceError || sources.length > 0) && <SourceStatusList
              sources={sources}
              onRetry={(sourceId) => {
                void api.retrySource(sourceId).then(() => refreshSources()).catch((cause: unknown) => setSourceError(cause instanceof Error ? cause.message : '重试失败'));
              }}
            />}
          </>
        ) : (
          loading ? <p role="status">正在读取文档资料…</p> : !error && !documentId && !createdOutsideList && <section className="workflow-empty">
            <WorkflowSymbol name="kb" /><h2>{collections.length ? '没有可查看的集合' : '创建第一个知识集合'}</h2>
            <p>{collections.length ? '请查看当前账号可访问的范围，或新建集合。' : '将同一项目的文档放入集合，再按内容检索。'}</p>
            <button type="button" onClick={() => createInput.current?.focus()}>新建集合</button>
          </section>
        )}
      </main>

      <SearchPanel
        key={active?.id ?? 'empty'}
        disabled={!active}
        onSearch={(query) => (active ? api.search(active.name, query) : Promise.resolve([]))}
      />
    </div>
  );
}
