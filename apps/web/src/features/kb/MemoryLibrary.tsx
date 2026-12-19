import { DAXE_MCP_GUIDE as guide } from '@daex/core/mcp-guide-content';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { encodeFile } from '../../lib/encode-file.ts';
import { createApiClient } from '../../lib/api.ts';
import { agentTeamHeaders } from '../agents/team-auth.ts';
import { createSessionApiClient } from '../auth/session.ts';
import type { TeamOption } from '../teams/team-context.ts';
import { readCurrentTeam } from '../teams/team-context.ts';
import { ImportedMemories } from './ImportedMemories.tsx';
import { MemoryEngineCard } from './MemoryEngineCard.tsx';

const path = '/api/agent-memory/library';
type IndexEntry = { id: string; title: string; createdAt?: string };
type Entry = { id: string; content: string; createdAt?: string };
type View = 'personal' | 'team' | 'project';

export function MemoryTabs({ view, disabled }: { view: View | 'documents'; disabled?: boolean }) {
  const views = [
    ['personal', '个人记忆'], ['team', '团队记忆'], ['project', '项目记忆'], ['documents', '文档资料'],
  ] as const;
  return <>
    <h1>记忆库</h1>
    <nav aria-label="记忆范围" className="memory-library__tabs">
      {views.map(([key, label]) => (
        <button type="button" className="lw-secondary" key={key} aria-pressed={view === key}
          disabled={disabled} onClick={() => {
            if (view !== key) location.hash = key === 'personal' ? '#/kb' : '#/kb?view=' + key;
          }}>{label}</button>
      ))}
    </nav>
  </>;
}
type Visibility = 'shared' | 'personal';
type MemoryProject = { id: string; name: string; archived?: boolean };

function formatDate(value: string) {
  return new Date(value).toLocaleDateString('zh-CN', { year: 'numeric', month: 'short', day: 'numeric' });
}

function ProjectOptions({ items = [] }: { items: MemoryProject[] | undefined }) {
  const archived = items.filter((item) => item.archived);
  return <>
    <option value="">选择项目</option>
    {items.filter((item) => !item.archived).map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}
    {archived.length > 0 && <optgroup label="已归档">
      {archived.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}
    </optgroup>}
  </>;
}

export function MemoryLibrary({ teams, view = 'personal' }: { teams: readonly TeamOption[]; view?: View }) {
  const [teamId, setTeamId] = useState(() => {
    const current = readCurrentTeam(localStorage);
    return teams.find((team) => team.id === current)?.id ?? teams[0]?.id ?? '';
  });
  const [visibility, setVisibility] = useState<Visibility>(view === 'project' ? 'personal' : 'shared');
  const [projectId, setProjectId] = useState('');
  const [projects, setProjects] = useState<{ teamId: string; items: MemoryProject[]; error?: string }>();
  const [projectsRevision, setProjectsRevision] = useState(0);
  const [copyOpen, setCopyOpen] = useState(false);
  const [copyTeam, setCopyTeam] = useState('');
  const [copyProject, setCopyProject] = useState('');
  const [copyPending, setCopyPending] = useState(false);
  const [copyResult, setCopyResult] = useState<{ text: string; error?: boolean }>();
  const [layout, setLayout] = useState<'list' | 'index'>('list');
  const [items, setItems] = useState<IndexEntry[]>([]);
  const [selection, setSelection] = useState<IndexEntry>();
  const [entry, setEntry] = useState<Entry>();
  const [entryPending, setEntryPending] = useState(false);
  const [entryError, setEntryError] = useState('');
  const [page, setPage] = useState(1);
  const [more, setMore] = useState(false);
  const [searchDraft, setSearchDraft] = useState('');
  const [search, setSearch] = useState('');
  const [agentId, setAgentId] = useState('');
  const [agents, setAgents] = useState<Array<{ id: string; name: string; adapterType?: string }>>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState('');
  const [fileName, setFileName] = useState('');
  const [readingFile, setReadingFile] = useState(false);
  const [writing, setWriting] = useState(false);
  const [writeError, setWriteError] = useState('');
  const [revision, setRevision] = useState(0);
  const api = useMemo(() => createApiClient({ onError: () => {} }), []);
  const teamView = view === 'team' || view === 'project';
  const selectedTeam = teamView ? teamId : undefined;
  const projectTeam = view === 'project' ? teamId : copyOpen ? (selectedTeam ?? copyTeam) : '';
  const selectedProjects = projects?.teamId === projectTeam ? projects : undefined;
  const selectedProject = view === 'project' && selectedProjects?.items.some((item) => item.id === projectId)
    ? projectId : undefined;
  const canView = !teamView || Boolean(selectedTeam && (view === 'team' || selectedProject));
  const destination = useMemo(() => ({ destination: view, teamId: selectedTeam, projectId: selectedProject }),
    [selectedTeam, selectedProject, view]);
  const scope = useMemo(() => ({ ...destination, visibility: view === 'personal' ? 'personal' : visibility }),
    [destination, view, visibility]);

  useEffect(() => {
    if (!projectTeam) return;
    const controller = new AbortController();
    const client = createSessionApiClient(projectTeam, { onError: () => {} });
    const load = (archived: boolean) => client.get<MemoryProject[]>('/api/projects', {
      query: { teamId: projectTeam, archived }, signal: controller.signal,
    });
    setProjects(undefined);
    void Promise.all([load(false), load(true)]).then(([active, archived]) => {
      if (controller.signal.aborted) return;
      if (view === 'project' && active.length) setProjectId(current => current || active[0]!.id);
      setProjects({ teamId: projectTeam, items: [...active, ...archived.map((item) => ({ ...item, archived: true }))] });
    }).catch((cause) => {
      if (controller.signal.aborted) return;
      setProjects({ teamId: projectTeam, items: [], error: cause instanceof Error ? cause.message : '无法读取项目' });
    });
    return () => controller.abort();
  }, [projectTeam, projectsRevision, view]);

  useEffect(() => {
    const controller = new AbortController();
    void api.get<{ items: Array<{ id: string; name: string; adapterType?: string; seedSource?: string | null }> }>('/api/agents', {
      signal: controller.signal,
    }).then((result) => {
      if (controller.signal.aborted) return;
      setAgents(result.items.filter((item) => !item.seedSource));
    }).catch(() => undefined);
    return () => controller.abort();
  }, [api]);

  useEffect(() => {
    if (!canView) return;
    const controller = new AbortController();
    setPending(true);
    setError('');
    void api.get<{ items: IndexEntry[]; hasMore: boolean }>(path + '/entries', {
      query: { ...scope, page, query: search || undefined, agentId: agentId || undefined },
      headers: agentTeamHeaders(selectedTeam), signal: controller.signal,
    }).then((result) => {
      if (controller.signal.aborted) return;
      setItems(result.items);
      setMore(result.hasMore);
    }).catch((cause) => {
      if (controller.signal.aborted) return;
      setItems([]);
      setMore(false);
      setError(cause instanceof Error ? cause.message : '无法读取记忆索引');
    }).finally(() => { if (!controller.signal.aborted) setPending(false); });
    return () => controller.abort();
  }, [api, agentId, canView, scope, page, revision, search, selectedTeam]);

  useEffect(() => {
    if (!selection || !canView || selection.id === guide.id) return;
    const controller = new AbortController();
    setEntryPending(true);
    void api.get<Entry>(path + '/entries/' + encodeURIComponent(selection.id), {
      query: scope, headers: agentTeamHeaders(selectedTeam), signal: controller.signal,
    }).then((result) => {
      if (!controller.signal.aborted) setEntry(result);
    }).catch((cause) => {
      if (!controller.signal.aborted) setEntryError(cause instanceof Error ? cause.message : '无法读取这条记忆');
    }).finally(() => { if (!controller.signal.aborted) setEntryPending(false); });
    return () => controller.abort();
  }, [api, canView, scope, selectedTeam, selection]);

  const pick = (item?: IndexEntry) => {
    if (copyPending) return;
    setSelection(item);
    setEntry(undefined);
    setEntryPending(Boolean(item && item.id !== guide.id));
    setEntryError('');
    setCopyOpen(false);
    setCopyProject('');
    setCopyResult(undefined);
  };
  const openEntry = (item: IndexEntry) => {
    setLayout('index');
    if (selection?.id !== item.id) pick(item);
  };
  const resetIndex = () => {
    setPage(1);
    setSearch('');
    setSearchDraft('');
    setItems([]);
    setError('');
    setMore(false);
    pick();
  };
  const changeScope = () => {
    resetIndex();
    setDraft('');
    setFileName('');
    setWriteError('');
  };
  const submitSearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const next = searchDraft.trim();
    if (next === search) return;
    setSearch(next);
    setPage(1);
    pick();
  };
  const upload = async (file: File) => {
    setReadingFile(true);
    setWriteError('');
    try {
      if (file.size > 5 * 1024 * 1024) throw new Error('文件不能超过 5 MB');
      const { content } = await api.post<{ content: string }>(path + '/file-preview', {
        ...destination, ...await encodeFile(file),
      }, { headers: agentTeamHeaders(selectedTeam) });
      setFileName(file.name);
      setDraft(content);
    } catch (cause) {
      setWriteError(cause instanceof Error ? cause.message : '无法读取文件');
    } finally { setReadingFile(false); }
  };

  const save = async () => {
    if (writing || readingFile || copyPending || !draft.trim() || !canView) return;
    setWriting(true);
    setWriteError('');
    try {
      await api.post(path + '/entries', { ...destination, content: draft.trim(), fileName: fileName || undefined },
        { headers: agentTeamHeaders(selectedTeam) });
      setDraft('');
      setFileName('');
      resetIndex();
      setRevision((value) => value + 1);
    } catch (cause) {
      setWriteError(cause instanceof Error ? cause.message : '保存记忆失败');
    } finally { setWriting(false); }
  };

  const visibleGuide = view === 'personal' && (!search ||
    (guide.title + guide.content).toLocaleLowerCase().includes(search.toLocaleLowerCase()));
  const activeEntry = selection?.id === guide.id ? guide : entry;
  const busyEditor = writing || readingFile || copyPending;
  const copyToProject = async () => {
    if (busyEditor || !entry || !selectedProjects?.items.some((item) => item.id === copyProject)) return;
    setCopyPending(true);
    setCopyResult(undefined);
    try {
      await api.post(path + '/entries/' + encodeURIComponent(entry.id) + '/copy-to-project', {
        source: scope, teamId: projectTeam, projectId: copyProject,
      }, { headers: agentTeamHeaders(selectedTeam) });
      setCopyResult({ text: '已归入所选项目的共享记忆。' });
      setCopyOpen(false);
    } catch (cause) {
      setCopyResult({ text: cause instanceof Error ? cause.message : '无法归入项目', error: true });
    } finally { setCopyPending(false); }
  };

  const detail = <>
    {entryPending && <p role="status">正在读取正文…</p>}
    {entryError && <p className="lw-error" role="alert">{entryError}</p>}
    {activeEntry && <p>{activeEntry.content}</p>}
    {selection?.id === guide.id && <a className="memory-library__guide-link" href="#/settings/connection">打开 MCP 连接</a>}
    {view !== 'project' && entry && teams.length > 0 && <div className="memory-library__copy">
      {!copyOpen && <button type="button" className="lw-secondary" disabled={busyEditor} onClick={() => {
        setCopyTeam(teamId); setCopyProject(''); setCopyOpen(true); setCopyResult(undefined);
      }}>归入项目</button>}
      {copyOpen && <div className="memory-library__scope">
        {!teamView && <label>团队<select aria-label="归入的团队" value={copyTeam} disabled={copyPending}
          onChange={(event) => { setCopyTeam(event.target.value); setCopyProject(''); }}>
          <option value="">选择团队</option>
          {teams.map((team) => <option value={team.id} key={team.id}>{team.name}</option>)}
        </select></label>}
        <label>项目<select aria-label="归入的项目" value={copyProject} disabled={copyPending || !selectedProjects?.items.length}
          onChange={(event) => { setCopyProject(event.target.value); setCopyResult(undefined); }}>
          <ProjectOptions items={selectedProjects?.items} />
        </select></label>
        <button type="button" className="lw-secondary" disabled={copyPending}
          onClick={() => { setCopyOpen(false); setCopyResult(undefined); }}>取消</button>
        <button type="button" className="lw-primary" disabled={busyEditor || !copyProject}
          onClick={() => void copyToProject()}>{copyPending ? '正在复制…' : '复制到项目共享'}</button>
        {selectedProjects?.error && <p role="alert" className="lw-error">{selectedProjects.error}</p>}
        {!selectedProjects?.error && selectedProjects?.items.length === 0 && <p className="lw-muted">这个团队还没有项目。</p>}
      </div>}
      {copyResult && <p role={copyResult.error ? 'alert' : 'status'} className={copyResult.error ? 'lw-error' : 'lw-muted'}>{copyResult.text}</p>}
    </div>}
  </>;

  return <div className="lw-page memory-library">
    <MemoryTabs view={view} disabled={busyEditor} />
    <MemoryEngineCard api={api} teams={teams}
      teamId={teamView ? teamId || teams[0]?.id : undefined}
      onMigrated={() => setRevision((value) => value + 1)} />
    {teamView && <div className="memory-library__scope">
      <label>团队<select aria-label="记忆所属团队" value={teamId} disabled={busyEditor} onChange={(event) => {
        setTeamId(event.target.value); setProjectId(''); changeScope();
      }}>
        <option value="">选择团队</option>
        {teams.map((team) => <option value={team.id} key={team.id}>{team.name}</option>)}
      </select></label>
      {view === 'project' && <label>项目<select aria-label="记忆所属项目" value={selectedProject ?? ''}
        disabled={busyEditor || !selectedProjects?.items.length} onChange={(event) => {
          setProjectId(event.target.value); changeScope();
        }}>
        <ProjectOptions items={selectedProjects?.items} />
      </select></label>}
      <label>记录<select aria-label="记录可见范围" value={visibility} disabled={busyEditor} onChange={(event) => {
        setVisibility(event.target.value === 'personal' ? 'personal' : 'shared'); changeScope();
      }}><option value="shared">{view === 'project' ? '项目共享' : '团队共享'}</option>
        <option value="personal">{view === 'project' ? '我的项目记录' : '我的记录'}</option></select></label>
    </div>}
    {view === 'project' && selectedTeam && !selectedProjects && <p role="status">正在读取项目…</p>}
    {!canView ? selectedProjects?.error && view === 'project' ? <div role="alert">
      <p className="lw-error">{selectedProjects.error}</p>
      <button type="button" className="lw-secondary" onClick={() => setProjectsRevision((value) => value + 1)}>重试</button>
    </div> : <p className="lw-muted">{!selectedTeam ? '选择团队后查看记忆索引。'
      : selectedProjects && !selectedProjects.items.length ? '这个团队还没有项目。' : '选择项目后查看记忆索引。'}</p> : <>
      <div className="memory-library__toolbar">
        <form className="memory-library__search" role="search" onSubmit={submitSearch}>
          <input type="search" aria-label="搜索记忆" placeholder="搜索记忆" maxLength={200}
            value={searchDraft} onChange={(event) => setSearchDraft(event.target.value)} />
          <select aria-label="按智能体筛选" value={agentId} disabled={pending || copyPending}
            onChange={(event) => { setAgentId(event.target.value); setPage(1); pick(); }}>
            <option value="">全部智能体</option>
            {agents.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
          <button type="submit" className="lw-secondary" disabled={pending || copyPending}>搜索</button>
          {(search || agentId) && <button type="button" className="lw-secondary" disabled={copyPending} onClick={() => { setAgentId(''); resetIndex(); }}>清除筛选</button>}
        </form>
        <nav aria-label="查看方式" className="memory-library__tabs">
          <button type="button" className="lw-secondary" aria-pressed={layout === 'list'} onClick={() => setLayout('list')}>列表</button>
          <button type="button" className="lw-secondary" aria-pressed={layout === 'index'} onClick={() => setLayout('index')}>索引</button>
        </nav>
      </div>
      <div className={layout === 'index' ? 'memory-library__columns' : undefined}>
        <section className="lw-card memory-library__index" aria-labelledby="memory-index-title">
          <h2 id="memory-index-title">{layout === 'index' ? '记忆索引' : '记忆列表'}</h2>
          {visibleGuide && <div className="memory-library__guide">
            <button type="button" className="memory-library__row"
              aria-current={layout === 'index' && selection?.id === guide.id ? 'true' : undefined}
              onClick={() => openEntry(guide)}>
              <strong>{guide.title}</strong>
            </button>
          </div>}
          {pending && <p role="status">正在读取记忆…</p>}
          {!pending && error && <p className="lw-error" role="alert">{error}</p>}
          {!pending && !error && items.length === 0 && !visibleGuide &&
            <p className="lw-muted">{search ? '没有匹配的记忆。' : '这个范围还没有记忆。'}</p>}
          {view === 'project' && visibility === 'personal' && <p className="lw-muted">自动归纳相关会话，仅自己可见。切换到「项目共享」可查看团队交接。</p>}
          <ul>
            {items.map((item) => {
              const selected = selection?.id === item.id;
              return <li key={item.id}>
                <button type="button" className="memory-library__row"
                  aria-current={layout === 'index' && selected ? 'true' : undefined}
                  onClick={() => openEntry(item)}>
                  <span title={item.title}>{item.title || '记忆条目'}</span>
                  {layout === 'index' && item.createdAt && <time dateTime={item.createdAt}>{formatDate(item.createdAt)}</time>}
                </button>
              </li>;
            })}
          </ul>
          {!pending && !error && (more || page > 1) && <nav className="memory-library__paging" aria-label="记忆分页">
            <button type="button" className="lw-secondary" disabled={page === 1 || copyPending} onClick={() => { setPage(page - 1); pick(); }}>上一页</button>
            <button type="button" className="lw-secondary" disabled={!more || copyPending} onClick={() => { setPage(page + 1); pick(); }}>下一页</button>
          </nav>}
          {(view === 'personal' || (view === 'team' && visibility === 'shared')) && <ImportedMemories key={(selectedTeam ?? 'personal') + '/' + agentId + '/' + search}
            api={api} teamId={selectedTeam} agentId={agentId || undefined} query={search} onOpen={openEntry} />}
        </section>
        {layout === 'index' && <article className="lw-card memory-library__entry" aria-label="记忆详情">
          {selection ? <>
            <h2>{selection.title || '记忆条目'}</h2>
            {selection.createdAt && <time dateTime={selection.createdAt}>{formatDate(selection.createdAt)}</time>}
            {detail}
          </> : <p className="lw-muted">从索引中选择一条记忆。</p>}
        </article>}
      </div>
      {(!teamView || visibility === 'shared') &&
        <form className="lw-card memory-library__entry memory-library__editor" onSubmit={(event) => { event.preventDefault(); void save(); }}>
          <div className="memory-library__upload">
            <label className="lw-secondary">{readingFile ? '正在读取文件…' : '上传文件'}
              <input type="file" aria-label="上传记忆文件" accept=".txt,.md,.markdown,.pdf,.docx,.json,.jsonl,.csv,.html"
                disabled={busyEditor} onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = '';
                  if (file) void upload(file);
                }} />
            </label>
            {fileName ? <>
              <span className="lw-muted">{fileName}</span>
              <button type="button" className="lw-secondary" disabled={busyEditor}
                onClick={() => { setFileName(''); setDraft(''); setWriteError(''); }}>移除文件</button>
            </> : <small className="lw-muted">文本、PDF、Word · 最大 5 MB</small>}
          </div>
          <label>{fileName ? '确认导入的正文' : '添加记忆'}<textarea rows={3} maxLength={fileName ? 24_000 : 4000}
            disabled={busyEditor} value={draft} onChange={(event) => setDraft(event.target.value)} /></label>
          {writeError && <p role="alert" className="lw-error">{writeError}</p>}
          <button className="lw-primary" type="submit" disabled={busyEditor || !draft.trim()}>{writing ? '保存中…' : '保存'}</button>
        </form>}
    </>}
  </div>;
}
