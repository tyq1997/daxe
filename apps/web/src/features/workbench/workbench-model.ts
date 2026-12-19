import type { ChatMessage } from '../chat/chatStore.ts';
import type { PatrolCapacityRow, PatrolSnapshot, PatrolTask } from '../automation/patrol-api.ts';
import type { IssueRow } from '../issues/types.ts';
import type { RunEvent, RunView } from '../runs/api.ts';

export type OverviewPatrolItem = {
  id: string;
  teamId: string;
  teamName: string;
  name: string;
  enabled: boolean;
  nextAt: number | null;
  issueCount: number;
  doneCount: number;
  activeCount: number;
  blockedCount: number;
  mergeCount?: number;
  waitCount?: number;
};

export type ScopedPatrolIssue = {
  issueId: string;
  identifier: string;
  title: string;
  projectName: string;
  projectId?: string;
  state: string;
};

export type ActiveAgentChip = {
  agentId: string;
  agentName: string;
  issueId: string;
  identifier: string;
  startedAt?: string;
};

export type ProjectOverviewCard = {
  key: string;
  projectId: string;
  projectName: string;
  teamId: string;
  patrolId: string;
  patrolName: string;
  enabled: boolean;
  total: number;
  done: number;
  active: number;
  merge: number;
  blocked: number;
  wait: number;
  percent: number;
  activeAgents: ActiveAgentChip[];
};

export type GlobalOverviewSummary = {
  runningPatrolCount: number;
  totalPatrolCount: number;
  usedSlots: number;
  totalSlots: number | null;
  mergeCount: number;
  blockedCount: number;
  nextAt: number | null;
  projects: ProjectOverviewCard[];
};

export type WorkbenchUrgencyGroup = 'blocked' | 'active' | 'merge' | 'wait' | 'done';

export const WORKBENCH_GROUP_ORDER: readonly WorkbenchUrgencyGroup[] = [
  'blocked',
  'active',
  'merge',
  'wait',
  'done',
];

export const WORKBENCH_GROUP_LABEL: Record<WorkbenchUrgencyGroup, string> = {
  blocked: '阻塞需处理',
  active: '执行中 / 验证中',
  merge: '待合并',
  wait: '等待中',
  done: '已完成',
};

export type WorkbenchQueueItem = {
  issueId: string;
  identifier: string;
  title: string;
  projectId: string;
  projectName: string;
  teamId: string;
  patrolId: string;
  group: WorkbenchUrgencyGroup;
  phase: string;
  stage?: string;
  statusLabel: string;
  agentId?: string;
  agentName: string;
  model?: string;
  effort?: string;
  sessionId?: string;
  runId?: string;
  startedAt?: string;
  repairs: number;
  worktree?: string;
  blocker: PatrolTask['blocker'];
  queued: boolean;
  automaticRecovery?: boolean;
  resolutionSession?: PatrolTask['resolutionSession'];
  resolutionReceipt?: PatrolTask['resolutionReceipt'];
};

export type WorkbenchRightTab = 'diff' | 'terminal' | 'deliverables';

export type DeliveryFileStat = {
  path: string;
  oldPath?: string;
  status: 'M' | 'A' | 'D' | 'R' | string;
  additions: number;
  deletions: number;
  binary?: boolean;
};

export type DeliveryTestFailure = {
  test: string;
  message: string;
  stack?: string;
};

export type DeliveryTestReport = {
  command: string | null;
  exitCode: number | null;
  durationMs: number | null;
  total: number | null;
  passed: number | null;
  failed: number | null;
  skipped: number | null;
  status: 'passed' | 'failed' | 'unknown';
  failures: DeliveryTestFailure[];
  outputExcerpt?: string;
  startedAt?: string;
  finishedAt?: string;
};

export type IssueDeliveryResponse = {
  issueId: string;
  identifier: string;
  title: string;
  source: 'patrol' | 'run';
  repository: string | null;
  worktree: string | null;
  branch: string | null;
  baseSha: string;
  headSha: string;
  files: {
    total: number;
    additions: number;
    deletions: number;
    items: DeliveryFileStat[];
  };
  diff: {
    endpoint: string;
    supportsFileSelection: boolean;
    defaultMaxBytes: number;
  };
  testReport: DeliveryTestReport | null;
  merge: {
    merged: boolean;
    baselineSha: string;
    deliverySha: string;
    mergedSha: string | null;
    targetBranch: string;
    mergedAt?: string | null;
    mergedBy?: string | null;
  };
  codeReview: {
    total: number;
    pendingDispatch: number;
  };
  lastRollback?: {
    id: string;
    mode: string;
    status: string;
    rollbackSha: string | null;
    detail: string;
    createdAt: string;
  };
};

export type CodeReviewComment = {
  id: string;
  issueId: string;
  filePath: string;
  lineNumber: number;
  side: 'new' | 'old';
  body: string;
  authorType: 'user' | 'agent';
  authorId: string;
  dispatchStatus: 'pending' | 'dispatched' | 'queued' | 'failed';
  dispatchChannel: 'session' | 'patrol' | 'none' | null;
  dispatchTarget: string | null;
  dispatchReceipt: string | null;
  createdAt: string;
};

export type ParsedDiffLine =
  | { type: 'hunk'; text: string }
  | { type: 'ctx' | 'add' | 'del'; oldLine: number | null; newLine: number | null; text: string };

export type ParsedDiffFile = {
  path: string;
  oldPath?: string;
  status: 'M' | 'A' | 'D' | 'R';
  additions: number;
  deletions: number;
  binary: boolean;
  lines: ParsedDiffLine[];
};

export type TerminalLogLine = {
  seq: number;
  level: 'info' | 'warn' | 'error';
  text: string;
  timestamp?: string;
};

export type DeliverablePreview = {
  id: string;
  title: string;
  url: string;
  kind: 'web' | 'html';
};

export type DeliverableImage = {
  id: string;
  name: string;
  src: string;
  caption?: string;
  downloadable: boolean;
};

export type DeliverableDoc = {
  id: string;
  name: string;
  path: string;
  kind: 'markdown' | 'report' | 'artifact';
  meta?: string;
  url?: string;
};

export type DeliverableBundle = {
  previews: DeliverablePreview[];
  images: DeliverableImage[];
  documents: DeliverableDoc[];
  modifiedFiles: DeliveryFileStat[];
  testReport: DeliveryTestReport | null;
};

export const OVERVIEW_COLLAPSED_STORAGE_KEY = 'daex.homeOverview.collapsed';
export const WORKBENCH_RIGHT_WIDTH_KEY = 'daex.workbench.rightWidth';
export const WORKBENCH_LEFT_COLLAPSED_KEY = 'daex.workbench.leftCollapsed';
export const WORKBENCH_RIGHT_WIDTH_MIN = 360;
export const WORKBENCH_RIGHT_WIDTH_MAX = 720;
export const WORKBENCH_RIGHT_WIDTH_DEFAULT = 460;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function readOverviewCollapsed(storage: StorageLike | null | undefined): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(OVERVIEW_COLLAPSED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeOverviewCollapsed(storage: StorageLike | null | undefined, collapsed: boolean): void {
  if (!storage) return;
  try {
    storage.setItem(OVERVIEW_COLLAPSED_STORAGE_KEY, collapsed ? '1' : '0');
  } catch {
    // ignore storage quota / privacy errors
  }
}

export function clampRightPaneWidth(width: number): number {
  if (!Number.isFinite(width)) return WORKBENCH_RIGHT_WIDTH_DEFAULT;
  return Math.min(WORKBENCH_RIGHT_WIDTH_MAX, Math.max(WORKBENCH_RIGHT_WIDTH_MIN, Math.round(width)));
}

export function readRightPaneWidth(storage: StorageLike | null | undefined): number {
  if (!storage) return WORKBENCH_RIGHT_WIDTH_DEFAULT;
  try {
    const raw = storage.getItem(WORKBENCH_RIGHT_WIDTH_KEY);
    if (!raw) return WORKBENCH_RIGHT_WIDTH_DEFAULT;
    return clampRightPaneWidth(Number(raw));
  } catch {
    return WORKBENCH_RIGHT_WIDTH_DEFAULT;
  }
}

export function writeRightPaneWidth(storage: StorageLike | null | undefined, width: number): void {
  if (!storage) return;
  try {
    storage.setItem(WORKBENCH_RIGHT_WIDTH_KEY, String(clampRightPaneWidth(width)));
  } catch {
    // ignore
  }
}

export function readLeftCollapsed(storage: StorageLike | null | undefined): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(WORKBENCH_LEFT_COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeLeftCollapsed(storage: StorageLike | null | undefined, collapsed: boolean): void {
  if (!storage) return;
  try {
    storage.setItem(WORKBENCH_LEFT_COLLAPSED_KEY, collapsed ? '1' : '0');
  } catch {
    // ignore
  }
}

export function classifyTaskUrgency(
  phase: string,
  options: { active?: boolean; stage?: string; capacityWait?: string } = {},
): WorkbenchUrgencyGroup {
  if (phase === 'done') return 'done';
  if (phase === 'blocked') return 'blocked';
  if (options.capacityWait || options.stage === 'retry' || options.stage === 'dependency' || options.stage === 'capacity') {
    return 'wait';
  }
  if (options.active || options.stage || phase === 'working' || phase === 'reviewing' || phase === 'merged') {
    return 'active';
  }
  if (phase === 'approved' || phase === 'in_review') return 'merge';
  return 'wait';
}

export function taskStatusLabel(
  phase: string,
  options: { active?: boolean; stage?: string; repairs?: number; capacityWait?: string } = {},
): string {
  if (phase === 'blocked') return '阻塞';
  if (phase === 'done') return '已完成';
  if (options.stage === 'verifying' || phase === 'reviewing') return '验证中';
  if (options.stage === 'merging' || phase === 'merged') return '合并中';
  if (options.stage === 'repair' || (options.repairs ?? 0) > 0 && phase === 'working') return '返修中';
  if (options.stage === 'retry') return '等待重试';
  if (options.stage === 'dependency') return '等待依赖';
  if (options.stage === 'capacity' || options.capacityWait) return '等待名额';
  if (options.active || phase === 'working') return '执行中';
  if (phase === 'approved') return '待合并';
  return '等待中';
}

export function formatElapsedClock(startedAt?: string, now = Date.now()): string {
  if (!startedAt) return '';
  const parsed = Date.parse(startedAt);
  if (!Number.isFinite(parsed)) return '';
  const totalSec = Math.max(0, Math.floor((now - parsed) / 1000));
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function shortModelLabel(model?: string): string {
  if (!model) return '';
  if (model === 'hy4flash') return 'Hy4 Flash';
  if (model === 'hy4flash-free') return 'Hy4 Flash 免费版';
  try {
    const parsed = JSON.parse(model) as unknown;
    if (Array.isArray(parsed) && typeof parsed[1] === 'string') {
      if (parsed[1] === 'deepseek-flash') return 'DeepSeek-V4.1-Flash';
      return parsed[1];
    }
  } catch {
    // plain string model id
  }
  return model;
}

function summarizeDeviceConcurrency(rows: readonly PatrolCapacityRow[]): { used: number; limit: number | null } {
  if (!rows.length) return { used: 0, limit: null };
  const byDevice = new Map<string, PatrolCapacityRow[]>();
  for (const row of rows) {
    const list = byDevice.get(row.device) ?? [];
    list.push(row);
    byDevice.set(row.device, list);
  }
  let usedTotal = 0;
  let limitTotal = 0;
  let hasKnownLimit = false;
  for (const group of byDevice.values()) {
    const used = Math.max(...group.map((row) => row.deviceUsed ?? row.used));
    usedTotal += used;
    const stale = group.some((row) => row.freshness === 'stale' || (!row.fresh && row.sampledAt !== null));
    const explicitLimits = group
      .map((row) => row.deviceLimit ?? row.effectiveLimit)
      .filter((v): v is number => typeof v === 'number');
    if (!stale && explicitLimits.length > 0) {
      hasKnownLimit = true;
      limitTotal += Math.min(...explicitLimits);
    }
  }
  return { used: usedTotal, limit: hasKnownLimit ? limitTotal : null };
}

/**
 * 聚合首页「全局运行总览」面板数据：
 * - 运行中轮巡数、设备并发汇总、待合并与阻塞计数
 * - 按项目聚合分段进度（已完成 / 待合并 / 执行中 / 阻塞 / 等待中）与活跃智能体
 */
export function aggregateGlobalOverview(
  patrols: readonly OverviewPatrolItem[],
  snapshots: Readonly<Record<string, PatrolSnapshot>>,
  scopedIssuesByPatrol: Readonly<Record<string, readonly ScopedPatrolIssue[]>> = {},
): GlobalOverviewSummary {
  const runningPatrols = patrols.filter((item) => item.enabled);
  const runningPatrolCount = runningPatrols.length;

  let mergeCount = 0;
  let blockedCount = 0;
  let earliestNextAt: number | null = null;
  const capacityRows: PatrolCapacityRow[] = [];
  const seenCapacityKeys = new Set<string>();

  const projectMap = new Map<string, ProjectOverviewCard>();

  for (const patrol of patrols) {
    mergeCount += patrol.mergeCount ?? 0;
    blockedCount += patrol.blockedCount;
    if (patrol.enabled && typeof patrol.nextAt === 'number') {
      earliestNextAt = earliestNextAt === null ? patrol.nextAt : Math.min(earliestNextAt, patrol.nextAt);
    }

    const snap = snapshots[patrol.id];
    if (snap?.capacity) {
      for (const row of snap.capacity) {
        const dedupeKey = `${row.device}:${row.agentId}`;
        if (!seenCapacityKeys.has(dedupeKey)) {
          seenCapacityKeys.add(dedupeKey);
          capacityRows.push(row);
        }
      }
    }

    if (!snap) {
      // 尚未拉取到详细快照时，先以轮巡汇总条展示一条项目/轮巡卡，避免白屏
      const total = Math.max(0, patrol.issueCount);
      const done = Math.min(total, patrol.doneCount);
      const merge = patrol.mergeCount ?? 0;
      const active = patrol.activeCount;
      const blocked = patrol.blockedCount;
      const wait = patrol.waitCount ?? Math.max(0, total - done - active - merge - blocked);
      const key = `${patrol.teamId}:patrol:${patrol.id}`;
      projectMap.set(key, {
        key,
        projectId: '',
        projectName: patrol.name,
        teamId: patrol.teamId,
        patrolId: patrol.id,
        patrolName: patrol.teamName,
        enabled: patrol.enabled,
        total,
        done,
        active,
        merge,
        blocked,
        wait,
        percent: total > 0 ? Math.round((done * 100) / total) : 0,
        activeAgents: [],
      });
      continue;
    }

    const taskByIssue = new Map(snap.tasks.map((task) => [task.issueId, task]));
    const scopedIssues = scopedIssuesByPatrol[patrol.id];

    if (scopedIssues && scopedIssues.length > 0) {
      const byProjectName = new Map<string, ScopedPatrolIssue[]>();
      for (const issue of scopedIssues) {
        if (issue.state === 'canceled') continue;
        const bucketName = issue.projectName || patrol.name;
        const list = byProjectName.get(bucketName) ?? [];
        list.push(issue);
        byProjectName.set(bucketName, list);
      }

      for (const [projName, items] of byProjectName.entries()) {
        const matchedProj = snap.projects.find((p) => p.name === projName);
        const projId = items.find((i) => i.projectId)?.projectId ?? matchedProj?.id ?? '';
        const cardKey = projId ? `proj:${projId}` : `${patrol.id}:${projName}`;
        const existing = projectMap.get(cardKey) ?? {
          key: cardKey,
          projectId: projId,
          projectName: projName,
          teamId: patrol.teamId,
          patrolId: patrol.id,
          patrolName: patrol.name,
          enabled: patrol.enabled,
          total: 0,
          done: 0,
          active: 0,
          merge: 0,
          blocked: 0,
          wait: 0,
          percent: 0,
          activeAgents: [],
        };
        existing.enabled = existing.enabled || patrol.enabled;

        for (const issue of items) {
          const task = taskByIssue.get(issue.issueId);
          const signal = snap.signals?.[issue.issueId];
          const phase = task?.phase ?? (issue.state === 'done' ? 'done' : 'ready');
          const group = classifyTaskUrgency(phase, {
            active: task?.active,
            stage: signal?.stage,
            capacityWait: task?.capacityWait,
          });
          existing.total += 1;
          existing[group] += 1;
          if (group === 'active' && task && (task.active || phase === 'working' || phase === 'reviewing')) {
            if (!existing.activeAgents.some((a) => a.issueId === task.issueId)) {
              existing.activeAgents.push({
                agentId: task.agentId ?? '',
                agentName: task.agentName || '智能体',
                issueId: task.issueId,
                identifier: task.identifier,
                startedAt: task.startedAt,
              });
            }
          }
        }
        existing.percent = existing.total > 0 ? Math.round((existing.done * 100) / existing.total) : 0;
        projectMap.set(cardKey, existing);
      }
    } else {
      // Fallback: 按 snapshot.projects 或 tasks 聚合
      const tasksByProject = new Map<string, PatrolTask[]>();
      for (const task of snap.tasks) {
        const key = task.projectId || task.projectName || patrol.id;
        const list = tasksByProject.get(key) ?? [];
        list.push(task);
        tasksByProject.set(key, list);
      }

      if (tasksByProject.size === 0) {
        const total = Math.max(0, patrol.issueCount);
        const done = Math.min(total, patrol.doneCount);
        const merge = patrol.mergeCount ?? 0;
        const active = patrol.activeCount;
        const blocked = patrol.blockedCount;
        const wait = patrol.waitCount ?? Math.max(0, total - done - active - merge - blocked);
        const proj = snap.projects[0];
        const cardKey = proj ? `proj:${proj.id}` : `${patrol.teamId}:patrol:${patrol.id}`;
        projectMap.set(cardKey, {
          key: cardKey,
          projectId: proj?.id ?? '',
          projectName: proj?.name ?? patrol.name,
          teamId: patrol.teamId,
          patrolId: patrol.id,
          patrolName: patrol.name,
          enabled: patrol.enabled,
          total,
          done,
          active,
          merge,
          blocked,
          wait,
          percent: total > 0 ? Math.round((done * 100) / total) : 0,
          activeAgents: [],
        });
      } else {
        for (const [projKey, tasks] of tasksByProject.entries()) {
          const first = tasks[0]!;
          const projId = first.projectId || '';
          const cardKey = projId ? `proj:${projId}` : `${patrol.id}:${projKey}`;
          const existing = projectMap.get(cardKey) ?? {
            key: cardKey,
            projectId: projId,
            projectName: first.projectName || patrol.name,
            teamId: patrol.teamId,
            patrolId: patrol.id,
            patrolName: patrol.name,
            enabled: patrol.enabled,
            total: 0,
            done: 0,
            active: 0,
            merge: 0,
            blocked: 0,
            wait: 0,
            percent: 0,
            activeAgents: [],
          };
          existing.enabled = existing.enabled || patrol.enabled;
          for (const task of tasks) {
            const signal = snap.signals?.[task.issueId];
            const group = classifyTaskUrgency(task.phase, {
              active: task.active,
              stage: signal?.stage,
              capacityWait: task.capacityWait,
            });
            existing.total += 1;
            existing[group] += 1;
            if (group === 'active' && (task.active || task.phase === 'working' || task.phase === 'reviewing')) {
              existing.activeAgents.push({
                agentId: task.agentId ?? '',
                agentName: task.agentName || '智能体',
                issueId: task.issueId,
                identifier: task.identifier,
                startedAt: task.startedAt,
              });
            }
          }
          // If patrol.issueCount exceeds recorded tasks for single-project patrols, fold remainder into wait
          if (tasksByProject.size === 1 && patrol.issueCount > existing.total) {
            const delta = patrol.issueCount - existing.total;
            existing.total += delta;
            existing.wait += delta;
          }
          existing.percent = existing.total > 0 ? Math.round((existing.done * 100) / existing.total) : 0;
          projectMap.set(cardKey, existing);
        }
      }
    }
  }

  const projects = [...projectMap.values()].sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    if (a.blocked !== b.blocked) return b.blocked - a.blocked;
    if (a.active !== b.active) return b.active - a.active;
    return b.total - a.total;
  });

  const concurrency = summarizeDeviceConcurrency(capacityRows);

  return {
    runningPatrolCount,
    totalPatrolCount: patrols.length,
    usedSlots: concurrency.used,
    totalSlots: concurrency.limit,
    mergeCount,
    blockedCount,
    nextAt: earliestNextAt,
    projects,
  };
}

export function buildWorkbenchQueue(input: {
  patrols: readonly OverviewPatrolItem[];
  snapshots: Readonly<Record<string, PatrolSnapshot>>;
  scopedIssuesByPatrol?: Readonly<Record<string, readonly ScopedPatrolIssue[]>>;
  issues?: readonly IssueRow[];
  projects?: Readonly<Record<string, string>>;
  agents?: Readonly<Record<string, string>>;
  filterProjectId?: string;
  search?: string;
}): {
  groups: Array<{ group: WorkbenchUrgencyGroup; label: string; items: WorkbenchQueueItem[] }>;
  flat: WorkbenchQueueItem[];
} {
  const byIssueId = new Map<string, WorkbenchQueueItem>();
  const scopedMap = input.scopedIssuesByPatrol ?? {};
  const agentNames = input.agents ?? {};
  const projectNames = input.projects ?? {};

  for (const patrol of input.patrols) {
    const snap = input.snapshots[patrol.id];
    if (!snap) continue;
    const scopedById = new Map((scopedMap[patrol.id] ?? []).map((s) => [s.issueId, s]));

    for (const task of snap.tasks) {
      const signal = snap.signals?.[task.issueId];
      const group = classifyTaskUrgency(task.phase, {
        active: task.active,
        stage: signal?.stage,
        capacityWait: task.capacityWait,
      });
      const agentId = task.agentId;
      const agentName = task.agentName || (agentId ? agentNames[agentId] : undefined) || '待分配';
      const item: WorkbenchQueueItem = {
        issueId: task.issueId,
        identifier: task.identifier,
        title: task.title,
        projectId: task.projectId || scopedById.get(task.issueId)?.projectId || '',
        projectName: task.projectName || projectNames[task.projectId] || patrol.name,
        teamId: patrol.teamId,
        patrolId: patrol.id,
        group,
        phase: task.phase,
        stage: signal?.stage,
        statusLabel: taskStatusLabel(task.phase, {
          active: task.active,
          stage: signal?.stage,
          repairs: task.repairs,
          capacityWait: task.capacityWait,
        }),
        agentId,
        agentName,
        model: task.model,
        effort: task.effort,
        sessionId: task.sessionId ?? task.resolutionSession?.id,
        runId: task.runId,
        startedAt: task.startedAt,
        repairs: task.repairs,
        blocker: task.blocker,
        queued: task.queued,
        automaticRecovery: task.automaticRecovery,
        resolutionSession: task.resolutionSession,
        resolutionReceipt: task.resolutionReceipt,
      };
      const existing = byIssueId.get(task.issueId);
      // Prefer active/blocked/latest over stale entries
      if (!existing || WORKBENCH_GROUP_ORDER.indexOf(item.group) < WORKBENCH_GROUP_ORDER.indexOf(existing.group)) {
        byIssueId.set(task.issueId, item);
      }
    }

    for (const scoped of scopedMap[patrol.id] ?? []) {
      if (scoped.state === 'canceled' || byIssueId.has(scoped.issueId)) continue;
      const signal = snap.signals?.[scoped.issueId];
      const phase = scoped.state === 'done' ? 'done' : scoped.state === 'in_review' ? 'approved' : 'ready';
      const group = classifyTaskUrgency(phase, { stage: signal?.stage });
      const matchedProj = snap.projects.find((p) => p.name === scoped.projectName);
      byIssueId.set(scoped.issueId, {
        issueId: scoped.issueId,
        identifier: scoped.identifier,
        title: scoped.title,
        projectId: scoped.projectId ?? matchedProj?.id ?? '',
        projectName: scoped.projectName || patrol.name,
        teamId: patrol.teamId,
        patrolId: patrol.id,
        group,
        phase,
        stage: signal?.stage,
        statusLabel: taskStatusLabel(phase, { stage: signal?.stage }),
        agentName: signal?.agent || '待调度',
        repairs: 0,
        blocker: null,
        queued: false,
      });
    }
  }

  // Fallback: merge workspace issues that have active/in_review/in_progress state when not already present
  for (const issue of input.issues ?? []) {
    if (byIssueId.has(issue.id) || issue.state === 'canceled') continue;
    const phase =
      issue.state === 'done'
        ? 'done'
        : issue.state === 'in_review'
          ? 'approved'
          : issue.state === 'in_progress'
            ? 'working'
            : 'ready';
    const group = classifyTaskUrgency(phase);
    byIssueId.set(issue.id, {
      issueId: issue.id,
      identifier: issue.identifier,
      title: issue.title,
      projectId: issue.projectId ?? '',
      projectName: (issue.projectId ? projectNames[issue.projectId] : undefined) ?? '工作区事项',
      teamId: issue.teamId ?? '',
      patrolId: '',
      group,
      phase,
      statusLabel: taskStatusLabel(phase),
      agentId: issue.assignee?.type === 'agent' ? issue.assignee.id : undefined,
      agentName: issue.assignee?.name ?? (issue.assignee?.id ? agentNames[issue.assignee.id] : undefined) ?? '未指派',
      repairs: 0,
      blocker: null,
      queued: false,
    });
  }

  const needle = input.search?.trim().toLowerCase() ?? '';
  const projectFilter = input.filterProjectId?.trim() ?? '';

  const filtered = [...byIssueId.values()].filter((item) => {
    if (projectFilter && item.projectId !== projectFilter && item.projectName !== projectFilter) return false;
    if (needle) {
      const hay = `${item.identifier} ${item.title} ${item.agentName} ${item.projectName}`.toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });

  const groups = WORKBENCH_GROUP_ORDER.map((group) => {
    const items = filtered.filter((item) => item.group === group);
    return { group, label: WORKBENCH_GROUP_LABEL[group], items };
  });

  const flat = groups.flatMap((g) => g.items);
  return { groups, flat };
}

export function adjacentQueueIssue(
  flat: readonly WorkbenchQueueItem[],
  currentIssueId: string | null,
  direction: -1 | 1,
): WorkbenchQueueItem | null {
  if (!flat.length) return null;
  if (!currentIssueId) return flat[0] ?? null;
  const idx = flat.findIndex((item) => item.issueId === currentIssueId || item.identifier === currentIssueId);
  if (idx < 0) return flat[0] ?? null;
  const nextIdx = (idx + direction + flat.length) % flat.length;
  return flat[nextIdx] ?? null;
}

/** 解析 git unified diff 字符串为文件与行号结构。 */
export function parseUnifiedDiff(rawDiff: string): ParsedDiffFile[] {
  if (!rawDiff.trim()) return [];
  const files: ParsedDiffFile[] = [];
  let current: ParsedDiffFile | null = null;
  let oldLine = 0;
  let newLine = 0;

  for (const rawLine of rawDiff.split(/\r?\n/)) {
    if (rawLine.startsWith('diff --git ')) {
      if (current) files.push(current);
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(rawLine);
      current = {
        path: match?.[2] ?? rawLine.slice(11),
        status: 'M',
        additions: 0,
        deletions: 0,
        binary: false,
        lines: [],
      };
      oldLine = 0;
      newLine = 0;
      continue;
    }
    if (!current) continue;
    if (rawLine.startsWith('new file mode')) {
      current.status = 'A';
      continue;
    }
    if (rawLine.startsWith('deleted file mode')) {
      current.status = 'D';
      continue;
    }
    if (rawLine.startsWith('rename from ')) {
      current.status = 'R';
      current.oldPath = rawLine.slice('rename from '.length);
      continue;
    }
    if (rawLine.startsWith('rename to ')) {
      current.path = rawLine.slice('rename to '.length);
      continue;
    }
    if (rawLine.startsWith('Binary files ')) {
      current.binary = true;
      continue;
    }
    if (rawLine.startsWith('index ') || rawLine.startsWith('--- ') || rawLine.startsWith('+++ ')) {
      continue;
    }
    if (rawLine.startsWith('@@ ')) {
      const hunkMatch = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(rawLine);
      oldLine = hunkMatch?.[1] ? Number(hunkMatch[1]) : 1;
      newLine = hunkMatch?.[2] ? Number(hunkMatch[2]) : 1;
      current.lines.push({ type: 'hunk', text: rawLine });
      continue;
    }
    if (rawLine.startsWith('+')) {
      current.additions += 1;
      current.lines.push({ type: 'add', oldLine: null, newLine, text: rawLine.slice(1) });
      newLine += 1;
      continue;
    }
    if (rawLine.startsWith('-')) {
      current.deletions += 1;
      current.lines.push({ type: 'del', oldLine, newLine: null, text: rawLine.slice(1) });
      oldLine += 1;
      continue;
    }
    if (rawLine.startsWith('\\')) continue;
    const text = rawLine.startsWith(' ') ? rawLine.slice(1) : rawLine;
    if (current.lines.length > 0) {
      current.lines.push({ type: 'ctx', oldLine, newLine, text });
      oldLine += 1;
      newLine += 1;
    }
  }
  if (current) files.push(current);
  return files;
}

const ERROR_LINE_RE = /\b(error|failed|fail|exception|fatal|traceback|enoent|econnrefused)\b|ERR!|✖|✕|×|AssertionError|TypeError|SyntaxError/i;
const WARN_LINE_RE = /\b(warn|warning)\b|▲/i;

export function classifyLogLevel(text: string): 'info' | 'warn' | 'error' {
  if (ERROR_LINE_RE.test(text)) return 'error';
  if (WARN_LINE_RE.test(text)) return 'warn';
  return 'info';
}

export function buildTerminalLines(input: {
  testReport?: DeliveryTestReport | null;
  runEvents?: readonly RunEvent[];
  runLog?: string | null;
  timeline?: ReadonlyArray<{ id: number; action: string; detail: string; createdAt: string }>;
}): TerminalLogLine[] {
  const lines: TerminalLogLine[] = [];
  let seq = 1;

  if (input.testReport?.command) {
    lines.push({ seq: seq++, level: 'info', text: `$ ${input.testReport.command}` });
  }
  if (input.testReport?.outputExcerpt) {
    for (const raw of input.testReport.outputExcerpt.split(/\r?\n/)) {
      if (!raw.trim()) continue;
      lines.push({ seq: seq++, level: classifyLogLevel(raw), text: raw });
    }
  }
  if (input.testReport?.failures?.length) {
    for (const failure of input.testReport.failures) {
      lines.push({ seq: seq++, level: 'error', text: `FAIL ${failure.test}: ${failure.message}` });
      if (failure.stack) {
        for (const stackLine of failure.stack.split(/\r?\n/).slice(0, 6)) {
          lines.push({ seq: seq++, level: 'error', text: `  ${stackLine}` });
        }
      }
    }
  }
  if (input.runLog) {
    for (const raw of input.runLog.split(/\r?\n/)) {
      if (!raw.trim()) continue;
      lines.push({ seq: seq++, level: classifyLogLevel(raw), text: raw });
    }
  }
  if (input.runEvents?.length) {
    for (const evt of input.runEvents) {
      if (evt.type === 'log' || evt.type === 'stderr' || evt.type === 'stdout' || evt.type === 'error') {
        const payload = evt.payload as { text?: string; message?: string; stream?: string } | string | null;
        const text = typeof payload === 'string' ? payload : payload?.text ?? payload?.message ?? JSON.stringify(payload);
        if (text) {
          const level = evt.type === 'stderr' || evt.type === 'error' ? 'error' : classifyLogLevel(text);
          lines.push({ seq: seq++, level, text, timestamp: evt.at });
        }
      }
    }
  }
  if (lines.length === 0 && input.timeline?.length) {
    for (const event of input.timeline) {
      const text = `[${event.action}] ${event.detail}`;
      lines.push({ seq: seq++, level: classifyLogLevel(text), text, timestamp: event.createdAt });
    }
  }
  return lines;
}

export function filterTerminalLogs(
  lines: readonly TerminalLogLine[],
  mode: 'all' | 'err',
  query: string,
): TerminalLogLine[] {
  const needle = query.trim().toLowerCase();
  return lines.filter((line) => {
    if (mode === 'err' && line.level !== 'error') return false;
    if (needle && !line.text.toLowerCase().includes(needle)) return false;
    return true;
  });
}

const LOCAL_URL_RE = /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{2,5})(?:\/[^\s)"'<>]*)?/gi;
const FILE_PATH_RE = /(?:[a-zA-Z0-9_.-]+[\\/])+[a-zA-Z0-9_.-]+\.(?:png|jpe?g|gif|webp|svg|md|html|htm|json|log|exe|msi|zip|tar\.gz|pdf)\b/gi;
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg)$/i;
const DOC_EXT_RE = /\.(md|markdown)$/i;
const HTML_EXT_RE = /\.(html?|htm)$/i;

/**
 * 从交付接口、会话消息附件、变更文件与运行日志中提取结构化交付物：
 * - 本地 Web 预览地址 / HTML 预览
 * - 图片/截图画廊
 * - Markdown 文档、测试报告与构建产物清单
 */
export function extractDeliverables(input: {
  delivery?: IssueDeliveryResponse | null;
  messages?: readonly ChatMessage[];
  attachments?: ReadonlyArray<{ id: string; issueId: string; name: string; ext: string; mime: string; size: number }>;
  run?: RunView | null;
}): DeliverableBundle {
  const previews: DeliverablePreview[] = [];
  const previewSeen = new Set<string>();
  const images: DeliverableImage[] = [];
  const imageSeen = new Set<string>();
  const documents: DeliverableDoc[] = [];
  const docSeen = new Set<string>();

  const addPreview = (url: string, kind: 'web' | 'html', title?: string) => {
    const clean = url.replace(/[.,;:!?)]+$/, '');
    if (previewSeen.has(clean)) return;
    previewSeen.add(clean);
    previews.push({ id: `prev-${previews.length + 1}`, url: clean, kind, title: title ?? (kind === 'web' ? '本地 Web 实时预览' : '静态 HTML 预览') });
  };

  const addImage = (name: string, src: string, caption?: string, downloadable = true) => {
    if (imageSeen.has(src)) return;
    imageSeen.add(src);
    images.push({ id: `img-${images.length + 1}`, name, src, caption, downloadable });
  };

  const addDoc = (name: string, path: string, kind: 'markdown' | 'report' | 'artifact', meta?: string, url?: string) => {
    if (docSeen.has(path)) return;
    docSeen.add(path);
    documents.push({ id: `doc-${documents.length + 1}`, name, path, kind, meta, url });
  };

  // 1. Issue attachments
  for (const att of input.attachments ?? []) {
    const url = `/api/issues/${encodeURIComponent(att.issueId)}/attachments/${encodeURIComponent(att.id)}`;
    if (att.mime.startsWith('image/') || IMAGE_EXT_RE.test(att.name)) {
      addImage(att.name, url, `${Math.max(1, Math.round(att.size / 1024))} KB`);
    } else if (HTML_EXT_RE.test(att.name)) {
      addPreview(url, 'html', att.name);
      addDoc(att.name, att.name, 'artifact', `${Math.max(1, Math.round(att.size / 1024))} KB`, url);
    } else {
      const kind = DOC_EXT_RE.test(att.name) ? 'markdown' : 'artifact';
      addDoc(att.name, att.name, kind, `${Math.max(1, Math.round(att.size / 1024))} KB`, url);
    }
  }

  // 2. Chat messages & tool outputs
  for (const msg of input.messages ?? []) {
    for (const att of msg.attachments ?? []) {
      if (att.type.startsWith('image/') || IMAGE_EXT_RE.test(att.name)) {
        addImage(att.name, att.url);
      } else {
        addDoc(att.name, att.name, DOC_EXT_RE.test(att.name) ? 'markdown' : 'artifact', undefined, att.url);
      }
    }
    const textCorpus = [
      msg.content,
      msg.tool?.arguments ? JSON.stringify(msg.tool.arguments) : '',
      msg.tool?.result ? JSON.stringify(msg.tool.result) : '',
    ].join('\n');

    for (const match of textCorpus.matchAll(LOCAL_URL_RE)) {
      addPreview(match[0], 'web');
    }
    for (const match of textCorpus.matchAll(FILE_PATH_RE)) {
      const filePath = match[0];
      const base = filePath.split(/[\\/]/).at(-1) ?? filePath;
      if (IMAGE_EXT_RE.test(filePath)) {
        // Local image path mentioned in messages; if not already an HTTP URL, keep as doc/artifact unless resolvable
        if (/^https?:\/\//i.test(filePath)) addImage(base, filePath);
        else addDoc(base, filePath, 'artifact', '生成图片路径');
      } else if (HTML_EXT_RE.test(filePath)) {
        addDoc(base, filePath, 'artifact', 'HTML 静态页面');
      } else if (DOC_EXT_RE.test(filePath)) {
        addDoc(base, filePath, 'markdown', '文档');
      } else {
        addDoc(base, filePath, 'artifact', '产物');
      }
    }
  }

  // 3. Delivery files & test report
  const modifiedFiles = input.delivery?.files.items ?? [];
  for (const file of modifiedFiles) {
    const base = file.path.split('/').at(-1) ?? file.path;
    if (DOC_EXT_RE.test(file.path)) {
      addDoc(base, file.path, 'markdown', `+${file.additions} -${file.deletions}`);
    } else if (HTML_EXT_RE.test(file.path)) {
      addDoc(base, file.path, 'artifact', `HTML · +${file.additions} -${file.deletions}`);
    }
  }

  if (input.delivery?.testReport) {
    const tr = input.delivery.testReport;
    const summaryMeta = tr.total != null ? `${tr.passed ?? 0}/${tr.total} 通过` : tr.status === 'passed' ? '通过' : tr.status === 'failed' ? '失败' : '未知';
    addDoc(tr.command || '验证测试报告', `test-report:${input.delivery.identifier}`, 'report', summaryMeta);
  }

  if (input.run?.log) {
    for (const match of input.run.log.matchAll(LOCAL_URL_RE)) {
      addPreview(match[0], 'web');
    }
  }

  return {
    previews,
    images,
    documents,
    modifiedFiles,
    testReport: input.delivery?.testReport ?? null,
  };
}
