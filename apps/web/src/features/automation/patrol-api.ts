export type PatrolPermission = 'read-only' | 'workspace-write' | 'danger-full-access';
export type PatrolRepositoryOptions = { candidates: string[]; preferred: string[]; source: 'project' | 'memory' | 'none'; error?: string };
export type PatrolRunner = { agentId: string; model?: string; effort?: string; permission: PatrolPermission };
export type PatrolExecutorProfile = Omit<PatrolRunner, 'permission'> & { models?: string[]; permission: PatrolPermission | 'auto' };
export type PatrolExecutor = Partial<Pick<PatrolRunner, 'agentId' | 'model' | 'effort'>> & {
  models?: string[];
  agentIds?: string[]; agents?: PatrolExecutorProfile[];
  accountProfileIds?: string[] | null;
};
export type PatrolSettings = {
  capacity?: { automatic: boolean; teamLimit?: number; devices?: Record<string, number> };
  dispatch: PatrolRunner;
  executor: PatrolExecutor;
  reviewer: PatrolRunner | 'dispatch' | null;
  escalation: PatrolRunner | null;
  projects: string[] | null;
  issueIds?: string[] | null;
  issueRoutes?: Array<{ issueId: string; agentId: string; model?: string; address?: string }>;
  repositories: Array<{ projectId: string; address: string }>;
  instructions?: string;
  enabled: boolean;
  syncLinear: boolean;
};
export type PatrolBlockerActionKind = 'recovery' | 'navigate' | 'details' | 'form';
export type PatrolBlockerAction = {
  id: string;
  label: string;
  kind: PatrolBlockerActionKind;
  primary?: boolean;
  description?: string;
};
/** TAN-11199：服务端归因投影；旧 PC 回传可能只有前 8 个旧字段，新字段全部可选。 */
export type PatrolBlockerAttribution = {
  category?: string;
  categoryLabel?: string;
  summary?: string;
  rootCauseEvidence?: string[];
  suggestedActions?: PatrolBlockerAction[];
  rawLogRef?: {
    kind?: string;
    patrolId?: string;
    issueId?: string;
    at?: string;
    action?: string;
    lineCount?: number;
  };
};
export type PatrolTask = {
  remoteQuestion?: import('../chat/RemoteQuestionCard.tsx').RemoteQuestion;
  patrolId?: string;
  remoteWait?: string;
  remotePending?: boolean;
  capacityWait?: string;
  automaticRecovery?: boolean;
  mergeRepairing?: boolean;
  mergeRepairPending?: boolean;
  mergeRepairAttempts?: number;
  active?: boolean; agentId?: string; sessionId?: string; runId?: string;
  issueId: string; projectId: string; identifier: string; title: string; projectName: string;
  phase: string; repairs: number; model?: string; effort?: string; agentName?: string; startedAt?: string;
  blocker: ({ reason: string; suggestion: string; at: string; manualArchive?: boolean; code?: string; mode?: string; attempts?: number; nextRetryAt?: string } & PatrolBlockerAttribution) | null; queued: boolean;
  recovery?: {
    code: string; mode: string; attempts: number; nextRetryAt?: string; exhausted: boolean;
    first?: { code: string; at: string; summary: string };
    last?: { code: string; at: string; summary: string; suggestion?: string; retryAfterMs?: number };
  } | null;
  resolutionReceipt?: { queuedAt: string; receivedAt?: string; completedAt?: string; failure?: string };
  resolutionSession?: { id: string; agentId: string };
};
export type PatrolCapacityRow = {
  device: string;
  deviceName?: string;
  agentId: string;
  agentName: string;
  model?: string;
  automatic: boolean;
  used: number;
  deviceUsed?: number;
  effectiveLimit: number | null;
  deviceLimit?: number | null;
  cpuPercent?: number;
  availableGB?: number;
  adjustedAt: number;
  sampledAt: number | null;
  fresh: boolean;
  freshness?: 'fresh' | 'stale' | 'unknown';
  dispatch: number;
  execute: number;
  reason: string;
  deviceReason?: string;
};
export type PatrolSignalStage = 'dependency' | 'capacity' | 'dispatch' | 'executing' | 'verifying' | 'merging' | 'retry' | 'repair';
export type PatrolSignalSnapshot = {
  stage?: PatrolSignalStage;
  reason?: string;
  downstream?: number;
  eta?: string;
  agent?: string;
  nextRetryAt?: string;
};
export type PatrolLineHealth = {
  state: 'cooling' | 'unavailable';
  fault: 'rate-limited' | 'quota-exhausted' | 'credentials-missing' | 'network-transient';
  code: string;
  mode: string;
  summary: string;
  suggestion: string;
  since: string;
  updatedAt: string;
  until?: string;
  resetAt?: string;
  retryAfterMs?: number;
  failures: number;
  probes: number;
  maxProbes: number;
  label: string;
  maskedLabel?: string;
  agentId: string;
  provider: string;
  account: string;
  model: string;
};
export type PatrolQuotaSwitch = {
  line: string;
  reason: string;
  at?: string;
};
export type PatrolQuotaStatus = {
  allAccountsExhausted: boolean;
  resetAt?: string;
  settingsHref?: string;
  switched?: PatrolQuotaSwitch;
};
export function processingTime(startedAt?: string, now = Date.now()) {
  const seconds = Math.max(0, Math.floor((now - Date.parse(startedAt ?? '')) / 1000));
  if (!Number.isFinite(seconds)) return '待确认';
  if (seconds < 60) return seconds + ' 秒';
  if (seconds < 3600) return Math.floor(seconds / 60) + ' 分钟';
  return Math.floor(seconds / 3600) + ' 小时 ' + Math.floor(seconds % 3600 / 60) + ' 分钟';
}
export type PatrolBaselineRepair = {
  teamId: string;
  repositoryKey: string;
  base: string;
  agentId: string;
  agentName: string;
  attempt: number;
  maxAttempts: number;
  summary: string;
  startedAt: string;
  stage: 'repairing' | 'verifying';
  sessionId?: string;
};
export type PatrolLog = { id: number; projectId: string | null; issueId: string | null; action: string; detail: string; createdAt: string };
export type PatrolLogPage = { logs: PatrolLog[]; hasOlderLogs: boolean };
export type PatrolFinalVerification = {
  status: 'running' | 'passed' | 'failed' | 'stale';
  startedAt: string;
  finishedAt?: string;
  error?: string;
  items: Array<{
    project: string;
    status: 'pending' | 'fetch' | 'install' | 'verify' | 'passed' | 'failed' | 'stale';
    sha?: string;
    command?: string;
    cached?: boolean;
    suiteHits?: string;
    detail?: string;
  }>;
};
export type PatrolSnapshot = PatrolLogPage & {
  finalVerification?: { available: boolean; report?: PatrolFinalVerification };
  capacity?: PatrolCapacityRow[];
  signals?: Readonly<Record<string, PatrolSignalSnapshot>>;
  health?: PatrolLineHealth[];
  quota?: PatrolQuotaStatus;
  baselineRepairs?: PatrolBaselineRepair[];
  settings: PatrolSettings | null;
  name?: string;
  id?: string;
  nextAt: number | null;
  projects: Array<{ id: string; name: string; defaultAgentId?: string | null }>;
  tasks: PatrolTask[];
};
export type PatrolModel = { id: string; label: string; group?: string; efforts: Array<{ id: string; label: string }> };

export function patrolPath(teamId: string) {
  return '/api/automation/patrol/' + encodeURIComponent(teamId);
}

export const formatPatrolDate = (value: string | number) => new Date(value).toLocaleString('zh-CN', { hour12: false });

export type PatrolStateChangeDetail = {
  teamId: string;
  enabled: boolean;
  settings?: PatrolSettings;
  nextAt?: number | null;
};

const PATROL_STATE_EVENT = 'daex:patrol-state-changed';

export function notifyPatrolStateChange(detail: PatrolStateChangeDetail): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new window.CustomEvent(PATROL_STATE_EVENT, { detail }));
}

export function watchPatrolStateChange(handler: (detail: PatrolStateChangeDetail) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<PatrolStateChangeDetail>).detail;
    if (detail?.teamId) handler(detail);
  };
  window.addEventListener(PATROL_STATE_EVENT, listener);
  return () => window.removeEventListener(PATROL_STATE_EVENT, listener);
}
