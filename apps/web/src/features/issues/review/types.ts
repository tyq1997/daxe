/**
 * TAN-11196：事项内代码变更、Git Diff 审查、测试报告与一键回滚的前端领域类型。
 *
 * 与后端 TAN-11195（apps/server/src/modules/issues/delivery*.ts）契约保持一致。
 */

export type DiffFileStatus = 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | 'U' | 'X' | 'B';

export interface DiffFileStat {
  path: string;
  oldPath?: string;
  status: DiffFileStatus;
  additions: number;
  deletions: number;
  binary: boolean;
}

export interface TestFailure {
  test: string;
  message: string;
  stack?: string;
}

export interface TestReportSummary {
  command: string | null;
  exitCode: number | null;
  durationMs: number | null;
  total: number | null;
  passed: number | null;
  failed: number | null;
  skipped: number | null;
  status: 'passed' | 'failed' | 'unknown';
  failures: TestFailure[];
  outputExcerpt?: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface MergeSummary {
  merged: boolean;
  baselineSha: string;
  deliverySha: string;
  mergedSha: string | null;
  targetBranch: string;
  mergedAt?: string | null;
  mergedBy?: string | null;
}

export interface RollbackRecord {
  id: string;
  issueId: string;
  mode: 'worktree-reset' | 'merged-revert';
  status: 'completed' | 'failed';
  targetBranch: string;
  baselineSha: string | null;
  deliverySha: string | null;
  mergedSha: string | null;
  previousSha: string | null;
  rollbackSha: string | null;
  worktree: string | null;
  detail: string;
  actorType: 'user' | 'agent' | 'system';
  actorId: string;
  createdAt: string;
  completedAt: string | null;
}

export interface CodeReviewContextLine {
  number: number;
  text: string;
  highlight: boolean;
}

export interface CodeReviewCommentRecord {
  id: string;
  issueId: string;
  filePath: string;
  lineNumber: number;
  side: 'new' | 'old';
  contextStart: number;
  contextEnd: number;
  contextLines: CodeReviewContextLine[];
  body: string;
  authorType: 'user' | 'agent';
  authorId: string;
  dispatchStatus: 'pending' | 'dispatched' | 'queued' | 'failed';
  dispatchChannel: 'session' | 'patrol' | 'none' | null;
  dispatchTarget: string | null;
  dispatchReceipt: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export interface IssueDeliverySummary {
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
    items: DiffFileStat[];
  };
  diff: {
    endpoint: string;
    supportsFileSelection: boolean;
    defaultMaxBytes: number;
  };
  testReport: TestReportSummary | null;
  merge: MergeSummary;
  codeReview: {
    total: number;
    pendingDispatch: number;
  };
  lastRollback?: RollbackRecord;
}

export interface IssueDiffResponse {
  issueId: string;
  base: string;
  head: string;
  file?: string;
  diff: string;
  bytes: number;
  truncated: boolean;
}

export interface CreateCodeReviewCommentInput {
  filePath: string;
  lineNumber: number;
  side: 'new' | 'old';
  body: string;
  codeContext?: string;
  dispatchToAgent: boolean;
}

export interface CreateCodeReviewCommentResult {
  comment: CodeReviewCommentRecord;
  instruction: string;
  dispatch: {
    status: 'dispatched' | 'queued' | 'failed';
    channel: 'session' | 'patrol' | 'none';
    target?: string | null;
    receipt?: string | null;
    error?: string;
  };
}

export interface RollbackRequestInput {
  targetBranch?: string;
  revertSha?: string;
  actorId?: string;
}

export interface RollbackResponse {
  mode: 'worktree-reset' | 'merged-revert';
  status: 'completed';
  issueId: string;
  targetBranch: string;
  baselineSha: string;
  deliverySha: string;
  mergedSha?: string | null;
  previousSha: string;
  rollbackSha: string;
  verifiedAt?: string;
  head?: string;
  clean?: boolean;
  removedUntracked?: number;
  rollbackId: string;
}

export type ReviewTabKey = 'overview' | 'diff' | 'tests' | 'merges';
export type DiffViewMode = 'unified' | 'split';

export interface DispatchSessionLink {
  label: string;
  href: string;
}

export function shortSha(sha: string | null | undefined, length = 7): string {
  if (!sha) return '—';
  return sha.slice(0, length);
}

export function formatDurationMs(durationMs: number | null | undefined): string {
  if (durationMs === null || durationMs === undefined || !Number.isFinite(durationMs)) return '—';
  if (durationMs < 1000) return `${Math.max(0, Math.round(durationMs))}ms`;
  return `${(durationMs / 1000).toFixed(1)}s`;
}

export function formatReviewTime(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

/**
 * 解析服务端派发回执，生成可点击跳转至原运行或会话的链接。
 */
export function parseDispatchSessionLink(
  comment: Pick<CodeReviewCommentRecord, 'dispatchChannel' | 'dispatchTarget' | 'dispatchReceipt'>,
  agentId?: string | null,
): DispatchSessionLink | null {
  if (!comment.dispatchChannel || comment.dispatchChannel === 'none') return null;

  let parsed: Record<string, unknown> | null = null;
  if (comment.dispatchReceipt) {
    try {
      const candidate = JSON.parse(comment.dispatchReceipt) as unknown;
      if (candidate && typeof candidate === 'object') {
        parsed = candidate as Record<string, unknown>;
      }
    } catch {
      // 纯文本回执保持 fallback
    }
  }

  if (comment.dispatchChannel === 'session') {
    const runId = typeof parsed?.['runId'] === 'string'
      ? parsed['runId']
      : comment.dispatchTarget;
    if (!runId) return null;
    return {
      label: '查看返修会话 ↗',
      href: `#/run/${encodeURIComponent(runId)}`,
    };
  }

  if (comment.dispatchChannel === 'patrol') {
    const sessionId = typeof parsed?.['sessionId'] === 'string'
      ? parsed['sessionId']
      : comment.dispatchTarget;
    if (sessionId && agentId) {
      return {
        label: '查看返修会话 ↗',
        href: `#/chat?agent=${encodeURIComponent(agentId)}&session=${encodeURIComponent(sessionId)}`,
      };
    }
    return {
      label: '查看轮巡队列 ↗',
      href: '#/automation',
    };
  }

  return null;
}
