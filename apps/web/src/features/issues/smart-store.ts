import type { IssuePlan, IssueScale } from '@daex/core/issue-planning-pure';
import { defaultToken, type ApiClient } from '../../lib/api.ts';
import { fetchWithSession } from '../../lib/session-fetch.ts';
import { ACCESS_TOKEN_KEY, createSharedTokenStorage, type TokenStorage } from '../../lib/session-storage.ts';

export type Choice = { agentId: string; model: string; label: string };

export type DraftAttachment = {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  base64: string;
  previewUrl?: string;
};

export type ProjectTarget =
  | { mode: 'existing'; projectId: string; projectName: string }
  | { mode: 'new'; name: string; description: string };

export type Batch = {
  requestId: string;
  plan: IssuePlan;
  choices: Choice[];
  milestones: string[];
  target: ProjectTarget;
};

export type Created = { id: string; title: string; identifier: string };

export type CreatedBatch = {
  requestId: string;
  project: { id: string; name: string; created: boolean };
  planner: { agentId: string; model: string };
  items: (Created & { agentId: string; model: string })[];
};

export type SmartPreviewJobStage = 'context' | 'analyze' | 'assemble';
export type SmartPreviewJobStatus = 'idle' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export type SmartStreamBlock = {
  id: string;
  seq: number;
  kind: 'thinking' | 'tool' | 'text';
  text: string;
  toolName?: string;
  toolTarget?: string;
  toolStatus?: 'running' | 'done' | 'error';
  durationMs?: number;
  at: string;
};

export type SmartPreviewJobError = {
  code: string;
  message: string;
  suggestion: string;
  tailOutput?: string;
  sessionId?: string;
  technicalDetail?: string;
};

export type SmartTeamState = {
  teamId: string;
  projectMode: 'existing' | 'new';
  projectId: string;
  newProjectName: string;
  newProjectDescription: string;
  requirement: string;
  attachments: DraftAttachment[];
  size: IssueScale | 'auto';
  strategy: 'standard' | 'fast' | 'economy';
  detailMode: 'detailed' | 'standard';
  agentId: string;
  model: string;
  recommend: boolean;
  pool: Choice[];
  formCollapsed: boolean;
  jobId: string | null;
  jobStatus: SmartPreviewJobStatus;
  stage: SmartPreviewJobStage;
  stageCompleted: Record<SmartPreviewJobStage, boolean>;
  sessionId: string | null;
  plannerLabel: string;
  targetName: string;
  startedAt: number | null;
  completedAt: number | null;
  lastSeq: number;
  blocks: SmartStreamBlock[];
  jobError: SmartPreviewJobError | null;
  streamExpanded: boolean;
  bannerDismissed: boolean;
  unreadCompleted: boolean;
  pendingChoices: Choice[];
  pendingTarget?: ProjectTarget;
  batch?: Batch;
  created?: CreatedBatch;
  error: string;
  confirmBusy: boolean;
};

type ServerStreamEvent = {
  seq: number;
  type: 'stage' | 'session' | 'thinking' | 'tool' | 'delta' | 'done' | 'error' | 'cancelled';
  at: string;
  stage?: SmartPreviewJobStage;
  stageCompleted?: Record<SmartPreviewJobStage, boolean>;
  sessionId?: string;
  text?: string;
  toolName?: string;
  toolTarget?: string;
  toolStatus?: 'running' | 'done' | 'error';
  durationMs?: number;
  result?: { plan: IssuePlan; milestones: string[] };
  error?: SmartPreviewJobError;
};

type ServerJobSnapshot = {
  jobId: string;
  teamId: string;
  agentId: string;
  model: string;
  status: Exclude<SmartPreviewJobStatus, 'idle'>;
  stage: SmartPreviewJobStage;
  stageCompleted: Record<SmartPreviewJobStage, boolean>;
  sessionId?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  events: ServerStreamEvent[];
  lastSeq: number;
  tailOutput?: string;
  result?: { plan: IssuePlan; milestones: string[] };
  error?: SmartPreviewJobError;
};

const STORAGE_PREFIX = 'daex.smartIssues.v1:';
const states = new Map<string, SmartTeamState>();
const listeners = new Set<() => void>();
const activeStreams = new Map<string, AbortController>();
let transportOptions: {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  storage?: TokenStorage | null;
} = {};

export function configureSmartStoreTransport(options: typeof transportOptions) {
  transportOptions = options;
}

function getPersistStorage(): Storage | null {
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch { /* ignore */ }
  try {
    if (typeof sessionStorage !== 'undefined') return sessionStorage;
  } catch { /* ignore */ }
  return null;
}

function createInitialState(teamId: string): SmartTeamState {
  return {
    teamId,
    projectMode: 'existing',
    projectId: '',
    newProjectName: '',
    newProjectDescription: '',
    requirement: '',
    attachments: [],
    size: 'auto',
    strategy: 'standard',
    detailMode: 'detailed',
    agentId: '',
    model: '',
    recommend: false,
    pool: [],
    formCollapsed: false,
    jobId: null,
    jobStatus: 'idle',
    stage: 'context',
    stageCompleted: { context: false, analyze: false, assemble: false },
    sessionId: null,
    plannerLabel: '',
    targetName: '',
    startedAt: null,
    completedAt: null,
    lastSeq: 0,
    blocks: [],
    jobError: null,
    streamExpanded: false,
    bannerDismissed: false,
    unreadCompleted: false,
    pendingChoices: [],
    error: '',
    confirmBusy: false,
  };
}

function loadPersistedState(teamId: string): SmartTeamState | null {
  const storage = getPersistStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(STORAGE_PREFIX + teamId);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SmartTeamState>;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      ...createInitialState(teamId),
      ...parsed,
      detailMode: parsed.detailMode === 'standard' ? 'standard' : 'detailed',
      teamId,
      confirmBusy: false,
      attachments: Array.isArray(parsed.attachments) ? parsed.attachments : [],
      pool: Array.isArray(parsed.pool) ? parsed.pool : [],
      blocks: Array.isArray(parsed.blocks) ? parsed.blocks : [],
      pendingChoices: Array.isArray(parsed.pendingChoices) ? parsed.pendingChoices : [],
      stageCompleted: parsed.stageCompleted ?? { context: false, analyze: false, assemble: false },
    };
  } catch {
    return null;
  }
}

function persistState(state: SmartTeamState) {
  const storage = getPersistStorage();
  if (!storage) return;
  const toSave = { ...state, confirmBusy: false };
  try {
    storage.setItem(STORAGE_PREFIX + state.teamId, JSON.stringify(toSave));
  } catch {
    // 附件 base64 过大超出配额时，剥离 base64 保留其余表单与任务快照
    try {
      const compact = {
        ...toSave,
        attachments: toSave.attachments.map(a => ({ ...a, base64: '', previewUrl: undefined })),
      };
      storage.setItem(STORAGE_PREFIX + state.teamId, JSON.stringify(compact));
    } catch { /* ignore storage errors */ }
  }
}

export function isOnSmartIssuesRoute(): boolean {
  if (typeof location === 'undefined') return false;
  return location.hash.startsWith('#/smart-issues');
}

function scanPersistedIndicators(): { hasRunning: boolean; hasUnread: boolean } {
  let hasRunning = false;
  let hasUnread = false;
  const seen = new Set<string>();
  for (const [teamId, state] of states) {
    seen.add(teamId);
    if (state.jobStatus === 'running') hasRunning = true;
    if (state.unreadCompleted) hasUnread = true;
  }
  const storage = getPersistStorage();
  if (storage) {
    try {
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (!key || !key.startsWith(STORAGE_PREFIX)) continue;
        const teamId = key.slice(STORAGE_PREFIX.length);
        if (seen.has(teamId)) continue;
        const loaded = loadPersistedState(teamId);
        if (!loaded) continue;
        if (loaded.jobStatus === 'running') hasRunning = true;
        if (loaded.unreadCompleted) hasUnread = true;
      }
    } catch { /* ignore */ }
  }
  return { hasRunning, hasUnread };
}

export function syncNavSmartIssuesIndicator(): void {
  if (typeof document === 'undefined') return;
  const nav = document.querySelector<HTMLElement>('[data-nav-scope="workspace"][data-nav-key="smart-issues"]');
  if (!nav) return;
  const { hasRunning, hasUnread } = scanPersistedIndicators();
  const onPage = isOnSmartIssuesRoute();
  const existing = nav.querySelector<HTMLElement>('.si-nav__dot');
  if (!hasRunning && (onPage || !hasUnread)) {
    existing?.remove();
    return;
  }
  const dot = existing ?? document.createElement('span');
  dot.className = `si-nav__dot ${hasRunning ? 'is-running' : 'is-done'}`;
  const label = hasRunning ? '正在后台生成需求草案' : '后台草案已生成';
  dot.setAttribute('aria-label', label);
  dot.title = label;
  if (!existing) nav.appendChild(dot);
}

function notify() {
  syncNavSmartIssuesIndicator();
  for (const listener of listeners) {
    try { listener(); } catch { /* ignore */ }
  }
}

export function subscribeSmartStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getSmartTeamState(teamId: string): SmartTeamState {
  const existing = states.get(teamId);
  if (existing) return existing;
  const loaded = loadPersistedState(teamId) ?? createInitialState(teamId);
  states.set(teamId, loaded);
  return loaded;
}

export function updateSmartTeamState(
  teamId: string,
  updater: Partial<SmartTeamState> | ((prev: SmartTeamState) => SmartTeamState),
): SmartTeamState {
  const prev = getSmartTeamState(teamId);
  const next = typeof updater === 'function' ? updater(prev) : { ...prev, ...updater };
  states.set(teamId, next);
  persistState(next);
  notify();
  return next;
}

export function markSmartIssuesViewed(teamId: string) {
  const state = getSmartTeamState(teamId);
  if (state.unreadCompleted) {
    updateSmartTeamState(teamId, { unreadCompleted: false });
  } else {
    syncNavSmartIssuesIndicator();
  }
}

export function resetSmartTeamForm(teamId: string) {
  const prev = getSmartTeamState(teamId);
  updateSmartTeamState(teamId, {
    ...createInitialState(teamId),
    projectMode: prev.projectMode,
    projectId: prev.projectId,
    agentId: prev.agentId,
    model: prev.model,
  });
}

function applyStreamEvent(teamId: string, event: ServerStreamEvent) {
  const prev = getSmartTeamState(teamId);
  if (event.seq <= prev.lastSeq) return;

  let blocks = prev.blocks;
  let stage = prev.stage;
  let stageCompleted = prev.stageCompleted;
  let sessionId = prev.sessionId;
  let jobStatus = prev.jobStatus;
  let completedAt = prev.completedAt;
  let jobError = prev.jobError;
  let batch = prev.batch;
  let formCollapsed = prev.formCollapsed;
  let unreadCompleted = prev.unreadCompleted;

  if (event.stage) stage = event.stage;
  if (event.stageCompleted) stageCompleted = event.stageCompleted;
  if (event.sessionId) sessionId = event.sessionId;

  if (event.type === 'thinking' && event.text) {
    const last = blocks.at(-1);
    if (last?.kind === 'thinking') {
      blocks = [...blocks.slice(0, -1), { ...last, seq: event.seq, text: last.text + event.text, at: event.at }];
    } else {
      blocks = [...blocks, { id: `b-${event.seq}`, seq: event.seq, kind: 'thinking', text: event.text, at: event.at }];
    }
  } else if (event.type === 'tool' && event.toolName) {
    let idx = -1;
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i]!;
      if (b.kind === 'tool' && b.toolName === event.toolName && b.toolStatus === 'running') {
        idx = i;
        break;
      }
    }
    if (idx >= 0 && event.toolStatus !== 'running') {
      const target = blocks[idx]!;
      blocks = blocks.map((b, i) => i === idx ? {
        ...target,
        seq: event.seq,
        toolStatus: event.toolStatus ?? 'done',
        ...(event.durationMs ? { durationMs: event.durationMs } : {}),
        at: event.at,
      } : b);
    } else {
      blocks = [...blocks, {
        id: `b-${event.seq}`,
        seq: event.seq,
        kind: 'tool',
        text: event.toolTarget || event.toolName,
        toolName: event.toolName,
        toolTarget: event.toolTarget,
        toolStatus: event.toolStatus ?? 'running',
        durationMs: event.durationMs,
        at: event.at,
      }];
    }
  } else if (event.type === 'delta' && event.text) {
    const last = blocks.at(-1);
    if (last?.kind === 'text') {
      blocks = [...blocks.slice(0, -1), { ...last, seq: event.seq, text: last.text + event.text, at: event.at }];
    } else {
      blocks = [...blocks, { id: `b-${event.seq}`, seq: event.seq, kind: 'text', text: event.text, at: event.at }];
    }
  } else if (event.type === 'done' && event.result) {
    jobStatus = 'succeeded';
    completedAt = Date.now();
    stage = 'assemble';
    stageCompleted = { context: true, analyze: true, assemble: true };
    const target: ProjectTarget = prev.pendingTarget ?? (
      prev.projectMode === 'new'
        ? { mode: 'new', name: prev.newProjectName.trim(), description: prev.newProjectDescription.trim() }
        : { mode: 'existing', projectId: prev.projectId, projectName: prev.targetName }
    );
    batch = {
      requestId: typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `req-${Date.now()}`,
      plan: event.result.plan,
      milestones: event.result.milestones,
      choices: prev.pendingChoices,
      target,
    };
    if (!isOnSmartIssuesRoute()) unreadCompleted = true;
  } else if (event.type === 'error' && event.error) {
    jobStatus = 'failed';
    completedAt = Date.now();
    jobError = event.error;
    formCollapsed = false;
    if (!isOnSmartIssuesRoute()) unreadCompleted = true;
  } else if (event.type === 'cancelled') {
    jobStatus = 'cancelled';
    completedAt = Date.now();
    formCollapsed = false;
  }

  updateSmartTeamState(teamId, {
    lastSeq: event.seq,
    blocks: blocks.slice(-400),
    stage,
    stageCompleted,
    sessionId,
    jobStatus,
    completedAt,
    jobError,
    batch,
    formCollapsed,
    unreadCompleted,
  });
}

function buildStreamHeaders(teamId: string): Record<string, string> {
  const storage = transportOptions.storage === undefined ? createSharedTokenStorage() : transportOptions.storage;
  const headers: Record<string, string> = {
    accept: 'text/event-stream',
  };
  const token = defaultToken();
  if (token) headers['x-daex-token'] = token;
  const bearer = storage?.getItem(ACCESS_TOKEN_KEY);
  if (bearer) {
    headers.authorization = `Bearer ${bearer}`;
    headers['x-daex-team'] = teamId;
  }
  return headers;
}

function extractApiError(err: unknown): SmartPreviewJobError {
  const fallback: SmartPreviewJobError = {
    code: 'DRAFT_FAILED',
    message: err instanceof Error ? err.message : '操作失败，请稍后重试',
    suggestion: '你的需求内容与配置已保留，请检查网络或智能体状态后点击重试。',
  };
  if (!err || typeof err !== 'object' || !('body' in err)) return fallback;
  const body = (err as { body?: unknown }).body;
  if (!body || typeof body !== 'object') return fallback;
  const errorObj = (body as { error?: unknown }).error;
  if (!errorObj || typeof errorObj !== 'object') return fallback;
  const rec = errorObj as Record<string, unknown>;
  const details = rec['details'] && typeof rec['details'] === 'object'
    ? (rec['details'] as Record<string, unknown>)
    : undefined;
  return {
    code: String(details?.['code'] ?? rec['code'] ?? fallback.code),
    message: String(details?.['message'] ?? rec['message'] ?? fallback.message),
    suggestion: String(details?.['suggestion'] ?? fallback.suggestion),
    ...(typeof details?.['tailOutput'] === 'string' ? { tailOutput: details['tailOutput'] } : {}),
    ...(typeof details?.['sessionId'] === 'string' ? { sessionId: details['sessionId'] } : {}),
    ...(typeof details?.['technicalDetail'] === 'string' ? { technicalDetail: details['technicalDetail'] } : {}),
  };
}

export async function startPreviewJob(
  teamId: string,
  api: ApiClient,
  input: {
    target: ProjectTarget;
    targetPayload: Record<string, unknown>;
    requirement: string;
    attachments: DraftAttachment[];
    size: IssueScale | 'auto';
    strategy: 'standard' | 'fast' | 'economy';
    detailMode: SmartTeamState['detailMode'];
    agentId: string;
    model: string;
    plannerLabel: string;
    candidates: { agentId: string; model: string }[];
    choices: Choice[];
  },
): Promise<void> {
  const prev = getSmartTeamState(teamId);
  if (prev.jobStatus === 'running' && prev.jobId) {
    activeStreams.get(`${teamId}:${prev.jobId}`)?.abort();
    activeStreams.delete(`${teamId}:${prev.jobId}`);
  }
  const targetName = input.target.mode === 'new' ? input.target.name : input.target.projectName;
  updateSmartTeamState(teamId, {
    jobId: null,
    jobStatus: 'running',
    stage: 'context',
    stageCompleted: { context: false, analyze: false, assemble: false },
    sessionId: null,
    plannerLabel: input.plannerLabel,
    targetName,
    startedAt: Date.now(),
    completedAt: null,
    lastSeq: 0,
    blocks: [],
    jobError: null,
    bannerDismissed: false,
    unreadCompleted: false,
    formCollapsed: true,
    pendingChoices: input.choices,
    pendingTarget: input.target,
    batch: undefined,
    created: undefined,
    error: '',
  });

  const path = '/api/smart-issues/' + encodeURIComponent(teamId) + '/preview-jobs';
  try {
    const res = await api.post<{
      jobId: string;
      status: 'running';
      stage: SmartPreviewJobStage;
      stageCompleted: Record<SmartPreviewJobStage, boolean>;
      createdAt: string;
    }>(path, {
      ...input.targetPayload,
      requirement: input.requirement,
      attachments: input.attachments.map(({ name, mimeType, base64 }) => ({ name, mimeType, base64 })),
      size: input.size,
      strategy: input.strategy,
      detailMode: input.detailMode,
      agentId: input.agentId,
      model: input.model,
      candidates: input.candidates,
    });
    updateSmartTeamState(teamId, {
      jobId: res.jobId,
      stage: res.stage,
      stageCompleted: res.stageCompleted,
    });
    void connectPreviewStream(teamId, res.jobId, api);
  } catch (err) {
    const info = extractApiError(err);
    updateSmartTeamState(teamId, {
      jobStatus: 'failed',
      completedAt: Date.now(),
      formCollapsed: false,
      jobError: info,
    });
  }
}

export async function syncPreviewJob(teamId: string, jobId: string, api: ApiClient): Promise<void> {
  const path = `/api/smart-issues/${encodeURIComponent(teamId)}/preview-jobs/${encodeURIComponent(jobId)}`;
  try {
    const snapshot = await api.get<ServerJobSnapshot>(path);
    for (const ev of snapshot.events) {
      applyStreamEvent(teamId, ev);
    }
    const cur = getSmartTeamState(teamId);
    if (snapshot.status === 'succeeded' && snapshot.result && cur.jobStatus === 'running') {
      applyStreamEvent(teamId, {
        seq: snapshot.lastSeq + 1,
        type: 'done',
        at: snapshot.completedAt ?? snapshot.updatedAt,
        stage: 'assemble',
        stageCompleted: snapshot.stageCompleted,
        result: snapshot.result,
        ...(snapshot.sessionId ? { sessionId: snapshot.sessionId } : {}),
      });
    } else if (snapshot.status === 'failed' && snapshot.error && cur.jobStatus === 'running') {
      applyStreamEvent(teamId, {
        seq: snapshot.lastSeq + 1,
        type: 'error',
        at: snapshot.completedAt ?? snapshot.updatedAt,
        stage: snapshot.stage,
        error: snapshot.error,
        ...(snapshot.sessionId ? { sessionId: snapshot.sessionId } : {}),
      });
    } else if (snapshot.status === 'cancelled' && cur.jobStatus === 'running') {
      applyStreamEvent(teamId, {
        seq: snapshot.lastSeq + 1,
        type: 'cancelled',
        at: snapshot.completedAt ?? snapshot.updatedAt,
        stage: snapshot.stage,
      });
    } else if (snapshot.status === 'running') {
      void connectPreviewStream(teamId, jobId, api);
    }
  } catch (err) {
    const cur = getSmartTeamState(teamId);
    if (cur.jobStatus === 'running') {
      const info = extractApiError(err);
      updateSmartTeamState(teamId, {
        jobStatus: 'failed',
        completedAt: Date.now(),
        formCollapsed: false,
        jobError: info,
      });
    }
  }
}

export async function connectPreviewStream(teamId: string, jobId: string, api?: ApiClient): Promise<void> {
  const key = `${teamId}:${jobId}`;
  if (activeStreams.has(key)) return;
  const controller = new AbortController();
  activeStreams.set(key, controller);

  const storage = transportOptions.storage === undefined ? createSharedTokenStorage() : transportOptions.storage;
  const fetchImpl = transportOptions.fetchImpl ?? fetch;
  const baseUrl = (transportOptions.baseUrl ?? '').replace(/\/+$/, '');

  try {
    let retries = 0;
    while (!controller.signal.aborted) {
      const cur = getSmartTeamState(teamId);
      if (cur.jobId !== jobId || cur.jobStatus !== 'running') break;

      const url = `${baseUrl}/api/smart-issues/${encodeURIComponent(teamId)}/preview-jobs/${encodeURIComponent(jobId)}/stream?afterSeq=${cur.lastSeq}`;
      const response = await fetchWithSession(
        url,
        { method: 'GET', headers: buildStreamHeaders(teamId), signal: controller.signal },
        { fetchImpl, baseUrl, storage },
      );
      if (!response.ok || !response.body) {
        if (api) await syncPreviewJob(teamId, jobId, api);
        break;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (!controller.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newline = buffer.indexOf('\n');
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf('\n');
          if (!line || line.startsWith(':') || !line.startsWith('data:')) continue;
          const raw = line.slice(5).trim();
          if (!raw) continue;
          try {
            const event = JSON.parse(raw) as ServerStreamEvent;
            applyStreamEvent(teamId, event);
          } catch { /* ignore malformed frame */ }
        }
      }

      const after = getSmartTeamState(teamId);
      if (after.jobId !== jobId || after.jobStatus !== 'running' || controller.signal.aborted) break;
      retries += 1;
      if (retries > 3) {
        if (api) await syncPreviewJob(teamId, jobId, api);
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 600));
    }
  } catch {
    if (!controller.signal.aborted && api) {
      await syncPreviewJob(teamId, jobId, api);
    }
  } finally {
    if (activeStreams.get(key) === controller) activeStreams.delete(key);
  }
}

export async function stopPreviewJob(teamId: string, api: ApiClient): Promise<void> {
  const cur = getSmartTeamState(teamId);
  const jobId = cur.jobId;
  if (jobId) {
    activeStreams.get(`${teamId}:${jobId}`)?.abort();
    activeStreams.delete(`${teamId}:${jobId}`);
    await api.post(`/api/smart-issues/${encodeURIComponent(teamId)}/preview-jobs/${encodeURIComponent(jobId)}/cancel`, {})
      .catch(() => undefined);
  }
  updateSmartTeamState(teamId, {
    jobStatus: 'cancelled',
    completedAt: Date.now(),
    formCollapsed: false,
    unreadCompleted: false,
  });
}

export function ensureSmartJobAttached(teamId: string, api: ApiClient): void {
  const state = getSmartTeamState(teamId);
  markSmartIssuesViewed(teamId);
  if (state.jobStatus === 'running' && state.jobId && !activeStreams.has(`${teamId}:${state.jobId}`)) {
    void syncPreviewJob(teamId, state.jobId, api);
  }
}

export function resetSmartStoreForTests(): void {
  for (const ctl of activeStreams.values()) ctl.abort();
  activeStreams.clear();
  states.clear();
  listeners.clear();
  transportOptions = {};
}
