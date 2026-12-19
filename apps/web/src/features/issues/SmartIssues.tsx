import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent, type DragEvent } from 'react';
import { checkIssuePlan, countLabel, issueScales, planGraph, type IssuePlan, type IssueScale } from '@daex/core/issue-planning-pure';
import { LiveElapsed } from '../../components/LiveElapsed.tsx';
import { createSessionApiClient } from '../auth/session.ts';
import { SmartPatrol } from './SmartPatrol.tsx';
import { RecommendModelPicker } from './RecommendModelPicker.tsx';
import { patrolPath, type PatrolModel, type PatrolRepositoryOptions } from '../automation/patrol-api.ts';
import { loadIssueAgents, statusLabel, type AgentOption } from './assignee-model.ts';
import {
  ensureSmartJobAttached,
  getSmartTeamState,
  markSmartIssuesViewed,
  resetSmartTeamForm,
  startPreviewJob,
  stopPreviewJob,
  subscribeSmartStore,
  updateSmartTeamState,
  type Batch,
  type DraftAttachment,
  type ProjectTarget,
  type SmartPreviewJobStage,
} from './smart-store.ts';

type Named = { id: string; name: string };
type Row = IssuePlan['issues'][number];
type Created = { id: string; title: string; identifier: string };
type Catalog = { models: PatrolModel[]; error?: string };

const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const modelLabel = (m: PatrolModel) => m.group ? m.group + ' · ' + m.label : m.label;
const message = (e: unknown) => e instanceof Error ? e.message : '操作失败，请稍后重试';
const formatBytes = (bytes: number) =>
  bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

function formatElapsedMs(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  const mm = String(Math.floor(totalSec / 60)).padStart(2, '0');
  const ss = String(totalSec % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

function formatElapsed(startedAt: number | null, completedAt: number | null, nowMs: number): string {
  if (!startedAt) return '00:00';
  return formatElapsedMs((completedAt ?? nowMs) - startedAt);
}

function readFileAsBase64(file: File): Promise<{ base64: string; dataUrl: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`无法读取文件「${file.name}」`));
    reader.onload = () => {
      const dataUrl = String(reader.result ?? '');
      const comma = dataUrl.indexOf(',');
      resolve({ base64: comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl, dataUrl });
    };
    reader.readAsDataURL(file);
  });
}

const STAGE_ITEMS: Array<{ key: SmartPreviewJobStage; label: string }> = [
  { key: 'context', label: '① 读取仓库上下文' },
  { key: 'analyze', label: '② 分析模块与依赖' },
  { key: 'assemble', label: '③ 组装可编辑草案' },
];

export function SmartIssues({ teams: initial, current }: { teams: Named[]; current: string }) {
  const [teams, setTeams] = useState(initial);
  const [team, setTeam] = useState(initial.find(t => t.id === current)?.id || initial[0]?.id || '');
  const [hint, setHint] = useState('正在读取团队…');
  useEffect(() => {
    if (initial.length) return;
    const controller = new AbortController();
    void createSessionApiClient().get<{ items: Named[] }>('/api/teams', { signal: controller.signal })
      .then(({ items }) => {
        if (controller.signal.aborted) return;
        setTeams(items);
        setTeam(items.find(t => t.id === current)?.id || items[0]?.id || '');
        setHint('请先创建或加入团队。');
      }).catch(e => { if (!controller.signal.aborted) setHint(message(e)); });
    return () => controller.abort();
  }, [initial, current]);
  return <section className="si">
    {team ? <Planner key={team} {...{ teams, team, setTeam }}/> : (
      <>
        <header className="si-page-head">
          <div>
            <h1>智能新建事项</h1>
            <p className="si-subtitle">输入需求并实时观察规划智能体分析过程，切换页面不中断生成、不丢失内容。</p>
          </div>
          <details><summary>拆分标准</summary>
            {issueScales.map(s => <p key={s.id}><b>{s.name} · {countLabel(s)} 项</b> {s.boundary}</p>)}
            <p>尽量合并同一批文件和相同业务逻辑的改动。简单修复包含回归测试，仅按真实前置成果建立依赖。</p>
          </details>
        </header>
        <p>{hint}</p>
      </>
    )}
  </section>;
}

function Planner({ teams, team, setTeam }: { teams: Named[]; team: string; setTeam: (v: string) => void }) {
  const api = useMemo(() => createSessionApiClient(team, { onError() {}, retries: 0, timeoutMs: 90000 }), [team]);
  const path = '/api/smart-issues/' + encodeURIComponent(team);
  const loadPatrolRepositories = useCallback((projectId: string, signal: AbortSignal) =>
    api.get<PatrolRepositoryOptions>('/api/automation/patrol-repositories/' + encodeURIComponent(team) + '/' + encodeURIComponent(projectId), { signal }), [api, team]);

  const state = useSyncExternalStore(
    subscribeSmartStore,
    () => getSmartTeamState(team),
    () => getSmartTeamState(team),
  );

  const [projects, setProjects] = useState<Named[]>([]);
  const [agents, setAgents] = useState<AgentOption[]>([]);
  const [catalogs, setCatalogs] = useState<Record<string, Catalog>>({});
  const [dragging, setDragging] = useState(false);
  const [autoScroll, setAutoScroll] = useState(true);
  const [copiedSession, setCopiedSession] = useState(false);

  const loading = useRef(new Set<string>());
  const top = useRef<HTMLDivElement>(null);
  const streamRef = useRef<HTMLDivElement>(null);
  const streamCardRef = useRef<HTMLElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const modelSelectRef = useRef<HTMLSelectElement>(null);

  const setPatch = (patch: Parameters<typeof updateSmartTeamState>[1]) => updateSmartTeamState(team, patch);

  useEffect(() => {
    ensureSmartJobAttached(team, api);
    markSmartIssuesViewed(team);
  }, [team, api]);

  useEffect(() => {
    const ctl = new AbortController();
    const signal = ctl.signal;
    void Promise.all([api.get<{ projects: Named[] }>(path, { signal }), loadIssueAgents(api, signal, team)])
      .then(([data, items]) => {
        if (signal.aborted) return;
        setProjects(data.projects);
        const cur = getSmartTeamState(team);
        const nextProjectId = cur.projectId && data.projects.some(p => p.id === cur.projectId)
          ? cur.projectId
          : (data.projects[0]?.id ?? '');
        const nextMode = !data.projects.length ? 'new' : cur.projectMode;
        const enabled = items.filter(a => a.enabled);
        setAgents(enabled);
        const nextAgentId = cur.agentId && enabled.some(a => a.id === cur.agentId)
          ? cur.agentId
          : (enabled.find(a => a.source !== 'remote' && a.status !== 'offline')?.id
            ?? enabled.find(a => a.source !== 'remote')?.id ?? '');
        setPatch({
          projectId: nextProjectId,
          projectMode: nextMode,
          agentId: nextAgentId,
          ...(!enabled.some(a => a.source !== 'remote') ? { error: '请先接入可在本机发起会话的智能体。' } : {}),
        });
      }).catch(e => { if (!signal.aborted) setPatch({ error: message(e) }); });
    return () => { ctl.abort(); };
  }, [api, team, path]);

  useEffect(() => {
    for (const id of state.recommend || state.created ? agents.map(a => a.id) : [state.agentId]) {
      if (!id || loading.current.has(id) || catalogs[id]) continue;
      loading.current.add(id);
      void api.get<Catalog>(patrolPath(team) + '/models/' + encodeURIComponent(id))
        .then(({ models }) => setCatalogs(c => ({ ...c, [id]: { models } })))
        .catch(e => setCatalogs(c => ({ ...c, [id]: { models: [], error: message(e) } })))
        .finally(() => loading.current.delete(id));
    }
  }, [team, api, agents, state.agentId, state.recommend, catalogs, state.created]);

  useEffect(() => {
    if (!autoScroll) return;
    const el = streamRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [state.blocks, autoScroll, state.streamExpanded]);

  const catalog = catalogs[state.agentId];
  const selected = state.model || catalog?.models.find(m => m.id === 'hy4flash-free')?.id || catalog?.models[0]?.id || '';
  const selectedAgent = agents.find(a => a.id === state.agentId);
  const selectedModelObj = catalog?.models.find(m => m.id === selected);
  const plannerLabel = state.plannerLabel || (selectedAgent ? `${selectedAgent.name}${selectedModelObj ? ' · ' + modelLabel(selectedModelObj) : selected ? ' · ' + selected : ''}` : '');

  const busy = state.jobStatus === 'running' || state.confirmBusy;
  const chosen = state.recommend ? state.pool : [];
  const hasProject = state.projectMode === 'new' ? Boolean(state.newProjectName.trim()) : Boolean(state.projectId);
  const hasInput = Boolean(state.requirement.trim() || state.attachments.length > 0);
  const ready = Boolean(hasProject && state.agentId && selected && hasInput && (!state.recommend || (state.pool.length && state.pool.length <= 100)));

  async function addFiles(fileList: FileList | File[]) {
    const incoming = Array.from(fileList);
    if (!incoming.length) return;
    setPatch({ error: '' });
    const next: DraftAttachment[] = [];
    const remainingSlots = MAX_ATTACHMENTS - state.attachments.length;
    if (remainingSlots <= 0) {
      setPatch({ error: `最多上传 ${MAX_ATTACHMENTS} 个附件。` });
      return;
    }
    const skipped: string[] = [];
    for (const file of incoming.slice(0, remainingSlots)) {
      if (file.size > MAX_ATTACHMENT_BYTES) {
        skipped.push(`${file.name}（超过 10 MB）`);
        continue;
      }
      try {
        const { base64, dataUrl } = await readFileAsBase64(file);
        const mimeType = file.type || 'application/octet-stream';
        const fallbackName = file.name || `pasted-${Date.now()}.${mimeType.split('/')[1] || 'bin'}`;
        next.push({
          id: crypto.randomUUID(),
          name: fallbackName,
          mimeType,
          size: file.size,
          base64,
          ...(mimeType.startsWith('image/') ? { previewUrl: dataUrl } : {}),
        });
      } catch (e) {
        skipped.push(message(e));
      }
    }
    if (incoming.length > remainingSlots) {
      skipped.push(`超出上限的 ${incoming.length - remainingSlots} 个文件已忽略`);
    }
    setPatch(prev => ({
      ...prev,
      attachments: next.length ? [...prev.attachments, ...next] : prev.attachments,
      ...(skipped.length ? { error: `部分附件未添加：${skipped.join('、')}` } : {}),
    }));
  }

  function handlePaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const files: File[] = [];
    for (const item of Array.from(e.clipboardData?.items ?? [])) {
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (!files.length && e.clipboardData?.files?.length) {
      files.push(...Array.from(e.clipboardData.files));
    }
    if (files.length) {
      e.preventDefault();
      void addFiles(files);
    }
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragging(false);
    if (busy) return;
    const files = e.dataTransfer?.files;
    if (files?.length) void addFiles(files);
  }

  function handleGenerate(overrideModel?: string) {
    if (state.jobStatus === 'running') return;
    const modelToUse = overrideModel || selected;
    if (!modelToUse || !state.agentId) return;
    const target: ProjectTarget = state.projectMode === 'new'
      ? { mode: 'new', name: state.newProjectName.trim(), description: state.newProjectDescription.trim() }
      : { mode: 'existing', projectId: state.projectId, projectName: projects.find(p => p.id === state.projectId)?.name ?? '' };
    const targetPayload = target.mode === 'new'
      ? { newProject: { name: target.name, ...(target.description ? { description: target.description } : {}) } }
      : { projectId: target.projectId };
    const candidates = chosen.map(({ agentId, model }) => ({ agentId, model }));
    const modelMeta = catalog?.models.find(m => m.id === modelToUse);
    const label = selectedAgent
      ? `${selectedAgent.name} · ${modelMeta ? modelLabel(modelMeta) : modelToUse}`
      : modelToUse;
    setAutoScroll(true);
    void startPreviewJob(team, api, {
      target,
      targetPayload,
      requirement: state.requirement,
      attachments: state.attachments,
      size: state.size,
      strategy: state.strategy,
      detailMode: state.detailMode,
      agentId: state.agentId,
      model: modelToUse,
      plannerLabel: label,
      candidates,
      choices: chosen,
    });
  }

  function handleSwitchModelRetry() {
    const models = catalog?.models ?? [];
    const currentIndex = models.findIndex(m => m.id === selected);
    if (models.length > 1 && currentIndex >= 0) {
      const next = models[(currentIndex + 1) % models.length]!;
      setPatch({ model: next.id });
      handleGenerate(next.id);
      return;
    }
    setPatch({ formCollapsed: false });
    modelSelectRef.current?.focus();
  }

  async function handleConfirm() {
    const batch = state.batch;
    if (!batch || state.confirmBusy) return;
    setPatch({ confirmBusy: true, error: '' });
    const candidates = batch.choices.map(({ agentId, model }) => ({ agentId, model }));
    try {
      const targetPayload = batch.target.mode === 'new'
        ? { newProject: { name: batch.target.name, ...(batch.target.description ? { description: batch.target.description } : {}) } }
        : { projectId: batch.target.projectId };
      const result = await api.post<{ project?: { id: string; name: string; created: boolean }; items: Created[] }>(
        path + '/confirm',
        { ...targetPayload, requestId: batch.requestId, candidates, plan: checkIssuePlan(batch.plan) },
      );
      const resolvedProject = result.project ?? (
        batch.target.mode === 'existing'
          ? { id: batch.target.projectId, name: batch.target.projectName, created: false }
          : { id: state.projectId, name: batch.target.name, created: true }
      );
      if (resolvedProject.created) {
        setProjects(prev => prev.some(p => p.id === resolvedProject.id) ? prev : [{ id: resolvedProject.id, name: resolvedProject.name }, ...prev]);
      }
      const planner = { agentId: state.agentId, model: selected };
      const items = result.items.map((item, index) => {
        const candidate = batch.plan.issues[index]?.candidate;
        const choice = candidate ? batch.choices[candidate - 1] : undefined;
        return { ...item, agentId: choice?.agentId ?? planner.agentId, model: choice?.model ?? planner.model };
      });
      setPatch({
        confirmBusy: false,
        created: { items, planner, project: resolvedProject, requestId: batch.requestId },
        batch: undefined,
        requirement: '',
        attachments: [],
        jobStatus: 'idle',
        jobId: null,
        blocks: [],
        jobError: null,
        formCollapsed: false,
        ...(resolvedProject.created ? {
          projectId: resolvedProject.id,
          projectMode: 'existing' as const,
          newProjectName: '',
          newProjectDescription: '',
        } : {}),
      });
    } catch (e) {
      setPatch({ confirmBusy: false, error: message(e) });
    }
  }

  const generating = state.jobStatus === 'running';
  const settledElapsedText = generating
    ? ''
    : formatElapsed(state.startedAt, state.completedAt, state.completedAt ?? Date.now());
  const showBanner = !state.bannerDismissed && (
    state.jobStatus === 'running' ||
    state.jobStatus === 'failed' ||
    (state.jobStatus === 'succeeded' && Boolean(state.batch))
  );
  const showStreamCard = state.jobStatus !== 'idle' && (
    state.jobStatus === 'running' ||
    state.jobStatus === 'failed' ||
    state.jobStatus === 'cancelled' ||
    state.blocks.length > 0 ||
    Boolean(state.sessionId)
  );
  const targetProjectDisplay = state.targetName ||
    (state.projectMode === 'new' ? state.newProjectName : projects.find(p => p.id === state.projectId)?.name) ||
    '未选择项目';

  if (state.created) return <div className="si-card" ref={top}>
    <h2 role="status">
      {state.created.project.created ? `已新建项目「${state.created.project.name}」并创建 ` : '已创建 '}
      {state.created.items.length} 个事项
    </h2>
    {state.created.items.map(c => <a key={c.id} href={'#/issue/' + encodeURIComponent(c.identifier)}>{c.identifier} {c.title} ↗</a>)}
    {state.created.items.length > 0 && <SmartPatrol {...state.created} teamId={team} projectId={state.created.project.id}
      projectName={state.created.project.name || '项目轮巡'}
      agents={agents} catalogs={catalogs} loadRepositories={loadPatrolRepositories} launch={input => api.post('/api/automation/patrols', input)}
      onContinue={() => setPatch({ created: undefined })}/>}
  </div>;

  return <>
    {showBanner && (
      <div className="si-bg-banner" role="status" aria-live="polite">
        <span
          className="si-pill"
          data-tone={state.jobStatus === 'running' ? 'active' : state.jobStatus === 'failed' ? 'blocked' : 'done'}
        >
          {state.jobStatus === 'running'
            ? (
                <>
                  后台生成中 · <LiveElapsed startedAt={state.startedAt} format={formatElapsedMs} />
                </>
              )
            : state.jobStatus === 'failed'
              ? '生成异常（已保留上下文）'
              : '后台草案已就绪'}
        </span>
        <span className="si-bg-banner__text">
          {state.jobStatus === 'running'
            ? `正在后台生成「${targetProjectDisplay}」需求草案${plannerLabel ? ' · ' + plannerLabel : ''} · 切走页面不中断`
            : state.jobStatus === 'failed'
              ? '已保留需求输入、附件与已收到的分析细节，可直接重试或更换模型。'
              : `「${targetProjectDisplay}」草案已就绪（共 ${state.batch?.plan.issues.length ?? 0} 项），切页回来内容完整保留。`}
        </span>
        <div className="si-bg-banner__actions">
          <button
            type="button"
            className="si-btn"
            onClick={() => {
              setPatch({ streamExpanded: !state.streamExpanded });
              streamCardRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
            }}
          >
            {state.streamExpanded ? '收起实时输出' : '展开实时输出'}
          </button>
          {state.jobStatus === 'running' ? (
            <button type="button" className="si-btn si-btn-danger-outline" onClick={() => void stopPreviewJob(team, api)}>
              停止生成
            </button>
          ) : (
            <button type="button" className="si-btn si-btn-ghost" onClick={() => setPatch({ bannerDismissed: true })}>
              关闭提示
            </button>
          )}
        </div>
      </div>
    )}

    <header className="si-page-head">
      <div>
        <h1>智能新建事项</h1>
        <p className="si-subtitle">输入需求并实时观察规划智能体分析过程，切换页面不中断生成、不丢失内容。</p>
      </div>
      <div className="si-head-actions">
        <button
          type="button"
          className="si-btn"
          disabled={state.jobStatus === 'running'}
          onClick={() => resetSmartTeamForm(team)}
        >
          重置表单
        </button>
        <details><summary>拆分标准</summary>
          {issueScales.map(s => <p key={s.id}><b>{s.name} · {countLabel(s)} 项</b> {s.boundary}</p>)}
          <p>尽量合并同一批文件和相同业务逻辑的改动。简单修复包含回归测试，仅按真实前置成果建立依赖。</p>
        </details>
      </div>
    </header>

    {/* 卡片 1：需求配置与输入表单（生成中可折叠为紧凑摘要卡） */}
    {state.formCollapsed && (state.jobStatus === 'running' || state.batch) ? (
      <section className="si-card si-compact-card">
        <div className="si-compact-row">
          <div className="si-compact-meta">
            <strong>{teams.find(t => t.id === team)?.name} / {targetProjectDisplay}</strong>
            <span className="si-muted">
              {{ standard: '标准', fast: '更快速度', economy: '更省 Token' }[state.strategy]}
              {' · '}{state.detailMode === 'standard' ? '标准模式' : '细节模式'}
              {state.attachments.length ? ` · ${state.attachments.length} 个附件` : ''}
              {plannerLabel ? ` · ${plannerLabel}` : ''}
            </span>
          </div>
          <button
            type="button"
            className="si-btn"
            onClick={() => setPatch({ formCollapsed: false })}
          >
            展开配置
          </button>
        </div>
        {state.requirement.trim() && (
          <p className="si-compact-req">{state.requirement.trim().slice(0, 180)}{state.requirement.trim().length > 180 ? '…' : ''}</p>
        )}
      </section>
    ) : !state.batch ? (
      <div className="si-card">
        <fieldset disabled={busy}>
          <div className="si-cols">
            <label>团队<select value={team} onChange={e => setTeam(e.target.value)}>
              {teams.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}</select></label>
            <div className="si-project-field">
              <div className="si-field-head">
                <span>项目</span>
                <div className="si-mode-switch" role="group" aria-label="项目方式">
                  <button type="button" aria-pressed={state.projectMode === 'existing'} disabled={!projects.length}
                    onClick={() => setPatch({ projectMode: 'existing' })}>已有项目</button>
                  <button type="button" aria-pressed={state.projectMode === 'new'}
                    onClick={() => setPatch({ projectMode: 'new' })}>+ 新建项目</button>
                </div>
              </div>
              {state.projectMode === 'existing' ? (
                <select value={state.projectId} onChange={e => setPatch({ projectId: e.target.value })}>
                  {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              ) : (
                <input value={state.newProjectName} maxLength={120} onChange={e => setPatch({ newProjectName: e.target.value })}
                  placeholder="输入新项目名称（确认创建时自动新建）" />
              )}
            </div>
          </div>
          {state.projectMode === 'new' && (
            <label>新项目简介（可选）
              <input value={state.newProjectDescription} maxLength={10000} onChange={e => setPatch({ newProjectDescription: e.target.value })}
                placeholder="补充新项目的目标、技术栈或仓库说明，规划时将作为上下文参考" />
            </label>
          )}
          <div className="si-requirement-field">
            <div className="si-field-head">
              <span>需求描述</span>
              {state.attachments.length > 0 && <span className="si-att-count">已附加 {state.attachments.length} / {MAX_ATTACHMENTS} 个文件</span>}
            </div>
            <div
              className={`si-composer${dragging ? ' si-composer-dragging' : ''}`}
              onDragOver={e => { e.preventDefault(); if (!busy) setDragging(true); }}
              onDragLeave={e => { if (e.currentTarget === e.target) setDragging(false); }}
              onDrop={handleDrop}
            >
              <textarea
                rows={5}
                maxLength={16000}
                value={state.requirement}
                onChange={e => setPatch({ requirement: e.target.value })}
                onPaste={handlePaste}
                placeholder="描述要解决的问题、期望结果和已知限制。可以一次粘贴多条需求，或直接粘贴/拖拽图片、文档和文件。"
              />
              {state.attachments.length > 0 && (
                <div className="si-attachments" aria-label="已添加的附件">
                  {state.attachments.map(att => (
                    <div className="si-att-chip" key={att.id}>
                      {att.previewUrl ? (
                        <img className="si-att-thumb" src={att.previewUrl} alt={att.name} />
                      ) : (
                        <span className="si-att-icon" aria-hidden="true">📄</span>
                      )}
                      <div className="si-att-meta">
                        <span className="si-att-name" title={att.name}>{att.name}</span>
                        <span className="si-att-size">{formatBytes(att.size)}</span>
                      </div>
                      <button
                        type="button"
                        className="si-att-remove"
                        aria-label={`移除 ${att.name}`}
                        onClick={() => setPatch(prev => ({ ...prev, attachments: prev.attachments.filter(x => x.id !== att.id) }))}
                      >×</button>
                    </div>
                  ))}
                </div>
              )}
              <div className="si-composer-bar">
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  hidden
                  accept="image/*,.md,.markdown,.txt,.pdf,.docx,.json,.yaml,.yml,.csv,.ts,.tsx,.js,.jsx,.py,.java,.go,.rs,.html,.css,.sql,.xml,.log"
                  onChange={e => {
                    if (e.target.files?.length) void addFiles(e.target.files);
                    e.target.value = '';
                  }}
                />
                <button type="button" className="si-att-btn" disabled={busy || state.attachments.length >= MAX_ATTACHMENTS}
                  onClick={() => fileInputRef.current?.click()}>
                  📎 添加图片 / 文档 / 文件
                </button>
                <span className="si-composer-hint">支持粘贴截图、拖拽或上传文档/代码（单个 ≤ 10 MB）</span>
              </div>
            </div>
          </div>
          <div className="si-cols">
            <label>需求规模<select value={state.size} onChange={e => setPatch({ size: e.target.value as IssueScale | 'auto' })}>
              <option value="auto">由智能体判断</option>
              {issueScales.map(s => <option key={s.id} value={s.id}>{s.name} · {countLabel(s)} 项</option>)}</select></label>
            <div>拆分策略<div className="si-tabs" role="group" aria-label="拆分策略">
              <button type="button" aria-pressed={state.strategy === 'standard'} onClick={() => setPatch({ strategy: 'standard' })}>
                <span className="si-tab-dot" aria-hidden="true" />标准
              </button>
              <button type="button" aria-pressed={state.strategy === 'fast'} onClick={() => setPatch({ strategy: 'fast' })}>
                <span className="si-tab-dot" aria-hidden="true" />更快速度
              </button>
              <button type="button" aria-pressed={state.strategy === 'economy'} onClick={() => setPatch({ strategy: 'economy' })}>
                <span className="si-tab-dot" aria-hidden="true" />更省 Token
              </button>
            </div></div>
          </div>
          <p className="si-strategy-desc">{{
            standard: '按需求规模和独立验收边界拆分，合并相关改动，独立事项并行。',
            fast: '缩短依赖链，让能独立开发、测试的事项尽量同时开始。',
            economy: '优先取数量下限，合并共享上下文的工作，减少重复阅读和验证。',
          }[state.strategy]}</p>
          <div className="si-cols si-planner-cols">
            <label>规划智能体<select value={state.agentId} onChange={e => setPatch({ agentId: e.target.value, model: '' })}>
              {agents.filter(a => a.source !== 'remote').map(a => <option key={a.id} value={a.id}>{a.name} · {statusLabel(a.status)}</option>)}</select></label>
            <label>规划模型<select ref={modelSelectRef} value={selected} onChange={e => setPatch({ model: e.target.value })}>
              {!selected && <option value="">{catalog ? '没有可用模型' : '读取模型中…'}</option>}
              {catalog?.models.map(m => <option key={m.id} value={m.id}>{modelLabel(m)}</option>)}</select></label>
            <label>草案模式<select value={state.detailMode} onChange={e => setPatch({ detailMode: e.target.value === 'standard' ? 'standard' : 'detailed' })}>
              <option value="detailed">细节模式（默认）</option>
              <option value="standard">标准模式</option>
            </select></label>
          </div>
          <p className="si-strategy-desc">{state.detailMode === 'detailed'
            ? '规划智能体会写明每项的实现步骤、接口约定、异常处理、测试用例和验收条件，供执行智能体直接实施。'
            : '按原有方式概述每项的开发范围、测试方法和验收标准。'}</p>
          {catalog?.error && <p role="alert">{catalog.error}</p>}
          <label className="si-check"><input type="checkbox" checked={state.recommend} onChange={e => setPatch({ recommend: e.target.checked })}/>
            为每个事项推荐执行智能体与模型</label>
          {state.recommend && (
            <RecommendModelPicker
              agents={agents}
              catalogs={catalogs}
              defaultAgentId={state.agentId}
              pool={state.pool}
              disabled={busy}
              onChange={pool => setPatch({ pool })}
            />
          )}
        </fieldset>
        {state.error && <p role="alert">{state.error}</p>}
        <footer><p>{state.jobStatus === 'running' ? '正在生成草案…' : (state.projectMode === 'new' ? '确认前不会新建项目或写入事项' : '确认前不会写入项目')}</p>
          {state.jobStatus === 'running'
            ? <button type="button" onClick={() => void stopPreviewJob(team, api)}>停止生成</button>
            : <button type="button" className="si-primary" disabled={!ready} onClick={() => handleGenerate()}>生成草案 →</button>}</footer>
      </div>
    ) : null}

    {/* 卡片 2：规划实时流面板 */}
    {showStreamCard && (
      <section className="si-card si-stream-card" ref={streamCardRef}>
        <div className="si-stream-head">
          <h2>规划实时流</h2>
          <span className="si-mono si-subtle">
            {state.sessionId ? `会话 #${state.sessionId}` : state.jobId ? `任务 #${state.jobId}` : '准备中'}
            {plannerLabel ? ` · ${plannerLabel}` : ''}
          </span>
        </div>

        <div className="si-stages" aria-label="生成阶段进度">
          {STAGE_ITEMS.map((item, idx) => {
            const done = state.stageCompleted[item.key];
            const active = state.jobStatus === 'running' && state.stage === item.key && !done;
            const failedHere = state.jobStatus === 'failed' && state.stage === item.key && !done;
            const tone = done ? 'done' : failedHere ? 'blocked' : active ? 'active' : 'wait';
            return (
              <div className="si-stage-item" key={item.key}>
                {idx > 0 && <span className="si-muted" aria-hidden="true">→</span>}
                <span className="si-pill" data-tone={tone}>
                  {item.label}{done ? ' ✓' : ''}
                </span>
              </div>
            );
          })}
        </div>

        {state.jobStatus === 'failed' && state.jobError && (
          <div className="si-error-card" role="alert">
            <strong className="si-error-title">{state.jobError.message}</strong>
            <p className="si-error-suggestion">
              {state.jobError.suggestion} 你的需求文案、附件和已收到的分析细节均已保留。
            </p>
            {state.jobError.tailOutput && (
              <div className="si-error-tail-wrap">
                <span className="si-subtle">已收到的原始尾部输出片段：</span>
                <pre className="si-error-tail si-mono">{state.jobError.tailOutput}</pre>
              </div>
            )}
            <div className="si-error-actions">
              <button type="button" className="si-btn si-primary" onClick={() => handleGenerate()}>
                立即重试
              </button>
              <button type="button" className="si-btn" onClick={handleSwitchModelRetry}>
                切换其他规划模型重试
              </button>
              {(state.jobError.sessionId || state.sessionId) && (
                <a className="si-btn" href="#/chat">
                  打开规划原会话排查
                </a>
              )}
            </div>
            <details className="si-error-tech">
              <summary>展开技术详情</summary>
              <pre className="si-error-tail si-mono">
                {[
                  `错误码: ${state.jobError.code}`,
                  state.jobError.sessionId || state.sessionId ? `会话 ID: ${state.jobError.sessionId || state.sessionId}` : null,
                  state.jobError.technicalDetail ? `原始详情: ${state.jobError.technicalDetail}` : null,
                ].filter(Boolean).join('\n')}
              </pre>
            </details>
          </div>
        )}

        {(state.blocks.length > 0 || state.jobStatus === 'running') && (
          <div className="si-stream-wrap">
            <div className="si-stream-toolbar">
              <span className="si-subtle">实时思考、工具调用与输出细节</span>
              <button
                type="button"
                className="si-btn si-btn-sm"
                onClick={() => setPatch({ streamExpanded: !state.streamExpanded })}
              >
                {state.streamExpanded ? '收起高度' : '展开全部'}
              </button>
            </div>
            <div
              ref={streamRef}
              className={`si-stream-box${state.streamExpanded ? ' is-expanded' : ''}`}
              onScroll={e => {
                const el = e.currentTarget;
                const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
                setAutoScroll(nearBottom);
              }}
            >
              {state.blocks.length === 0 ? (
                <div className="si-stream-think">[思考] 已提交规划任务，正在等待智能体建立会话并输出思考过程…</div>
              ) : (
                state.blocks.map(block => {
                  if (block.kind === 'thinking') {
                    return (
                      <div className="si-stream-think" key={block.id}>
                        [思考] {block.text}
                      </div>
                    );
                  }
                  if (block.kind === 'tool') {
                    const tone = block.toolStatus === 'error' ? 'blocked' : block.toolStatus === 'done' ? 'done' : 'active';
                    const mark = block.toolStatus === 'error' ? '✕' : block.toolStatus === 'done' ? '✓' : '●';
                    return (
                      <div className="si-stream-tool" key={block.id}>
                        <span className="si-pill no-dot" data-tone={tone}>{mark} {block.toolName}</span>
                        {block.toolTarget && <span className="si-mono">{block.toolTarget}</span>}
                        {block.durationMs !== undefined && <span className="si-tool-dur si-mono">{block.durationMs}ms</span>}
                      </div>
                    );
                  }
                  return (
                    <div className="si-stream-text" key={block.id}>
                      <strong>[实时输出]</strong>{' '}
                      <span className="si-stream-pre">{block.text}</span>
                    </div>
                  );
                })
              )}
            </div>
            {!autoScroll && (
              <button
                type="button"
                className="si-btn si-btn-sm si-scroll-bottom"
                onClick={() => {
                  setAutoScroll(true);
                  const el = streamRef.current;
                  if (el) el.scrollTop = el.scrollHeight;
                }}
              >
                ↓ 回到底部
              </button>
            )}
          </div>
        )}

        <div className="si-stream-foot">
          <span className="si-subtle si-mono">
            耗时 {generating
              ? <LiveElapsed startedAt={state.startedAt} format={formatElapsedMs} />
              : settledElapsedText} · {state.sessionId ? `会话 #${state.sessionId}` : state.jobId ? `任务 #${state.jobId}` : '未分配会话'} · 可放心切换至其他页面后台继续
          </span>
          <div className="si-stream-foot-actions">
            {state.jobStatus === 'running' && (
              <button type="button" className="si-btn si-btn-danger-outline" onClick={() => void stopPreviewJob(team, api)}>
                停止生成
              </button>
            )}
            {state.sessionId && (
              <button
                type="button"
                className="si-btn"
                onClick={() => {
                  void navigator.clipboard?.writeText(state.sessionId ?? '').catch(() => undefined);
                  setCopiedSession(true);
                  setTimeout(() => setCopiedSession(false), 1800);
                }}
              >
                {copiedSession ? '已复制会话 ID' : '复制会话ID'}
              </button>
            )}
          </div>
        </div>
      </section>
    )}

    {/* 卡片 3：可编辑草案预览 */}
    {state.batch && (
      <div ref={top}>
        <p>
          {teams.find(t => t.id === team)?.name} /{' '}
          {state.batch.target.mode === 'new' ? <><b>新建项目</b> {state.batch.target.name}</> : state.batch.target.projectName}
          {' · '}{{ standard: '标准', fast: '更快速度', economy: '更省 Token' }[state.strategy]}
          {' · '}{state.detailMode === 'standard' ? '标准模式' : '细节模式'}
        </p>
        <fieldset disabled={busy}>
          <Editor batch={state.batch} update={plan => {
            if (!state.batch) return;
            setPatch({ error: '', batch: { ...state.batch, plan } });
          }}/>
          {state.error && <p role="alert">{state.error}</p>}
          <footer className="si-draft-foot">
            <div className="si-draft-foot-left">
              <button type="button" onClick={() => handleGenerate()}>重新生成</button>
              <button type="button" onClick={() => setPatch({ batch: undefined, error: '', formCollapsed: false })}>清空草案</button>
            </div>
            <button type="button" className="si-primary" onClick={() => void handleConfirm()}>
              {state.confirmBusy ? '创建中…' : (state.batch.target.mode === 'new' ? `确认新建项目并创建 ${state.batch.plan.issues.length} 项` : `确认创建 ${state.batch.plan.issues.length} 项`)}
            </button>
          </footer>
        </fieldset>
      </div>
    )}
  </>;
}

function Editor({ batch, update }: { batch: Batch; update: (plan: IssuePlan) => void }) {
  const { plan, choices, milestones } = batch;
  const { issues } = plan;
  const patch = (i: number, fields: Partial<Row>) => update({ ...plan,
    issues: issues.map((r, n) => n === i ? { ...r, ...fields } : r) });
  let waves: number[] = [];
  let warning = '';
  try { waves = planGraph(issues).waves; } catch (e) { warning = message(e); }
  return <>
    <div className="si-card"><h2>{issueScales.find(s => s.id === plan.size)?.name} · {issues.length} 项</h2>
      {warning ? <p role="alert">{warning}</p> : <div className="si-lanes">
        {[...new Set(waves)].sort((a,b) => a-b).map(n => <div key={n}>
          <b>{n === 1 ? '可先开始' : '第 ' + n + ' 批'}</b>
          {waves.map((v, i) => v === n && <button type="button" key={i} title={issues[i]!.title} onClick={() => {
            const target = document.getElementById('si-row-' + i) as HTMLDetailsElement | null;
            if (target) {
              target.open = true;
              target.scrollIntoView({ block: 'center' });
            }
          }}>#{i+1}</button>)}
        </div>)}</div>}
      <p>同一批可并行。展开事项可编辑，确认时会自动去除间接依赖。</p>
    </div>
    <datalist id="si-milestones">{[...new Set([...milestones, ...issues.map(i => i.milestone)])].filter(Boolean)
      .map(m => <option key={m} value={m}/>)}</datalist>
    {issues.map((row, i) => <details id={'si-row-' + i} className="si-card" key={i} open={i === 0}>
      <summary>#{i+1} {row.title}
        <p>{row.milestone && row.milestone + ' · '}{row.dependsOn.length ? '依赖 ' + row.dependsOn.map(v => '#' + v).join('、') : '可先开始'}
          {row.candidate && ' · ' + choices[row.candidate-1]?.label}</p></summary>
      <label>标题<input value={row.title} maxLength={500} onChange={e => patch(i, { title: e.target.value })}/></label>
      {([['development','开发范围'],['tests','测试方法'],['acceptance','验收标准']] as const).map(([key, label]) =>
        <label key={key}>{label}<textarea rows={2} value={row[key]} onChange={e => patch(i, { [key]: e.target.value })}/></label>)}
      <label>里程碑<input list="si-milestones" value={row.milestone} maxLength={120} placeholder="选择已有里程碑或输入新名称"
        onChange={e => patch(i, { milestone: e.target.value })}/></label>
      {row.milestone && !milestones.includes(row.milestone) && <p>确认后新建里程碑「{row.milestone}」</p>}
      {!!choices.length && <><label>推荐执行<select value={row.candidate} onChange={e => patch(i, { candidate: Number(e.target.value), reason: '用户手动选择' })}>
        {choices.map((c,n) => <option key={n} value={n+1}>{c.label}</option>)}</select></label><p>{row.reason}</p></>}
      {issues.length > 1 && <details><summary>设置前置事项 · 已选 {row.dependsOn.length}</summary>
        {issues.map((r,n) => i !== n && <label key={n} className="si-check"><input type="checkbox"
          checked={row.dependsOn.includes(n+1)} onChange={e => patch(i, { dependsOn: e.target.checked
            ? [...row.dependsOn, n+1] : row.dependsOn.filter(v => v !== n+1) })}/>#{n+1} {r.title}</label>)}
      </details>}
    </details>)}
  </>;
}
