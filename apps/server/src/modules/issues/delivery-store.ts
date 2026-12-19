/**
 * TAN-11195：事项级交付追溯、行级评论与回滚审计的持久化。
 *
 * 采用幂等建表（与 issue_unsubscriptions 同口径），避免为一次后端能力引入
 * 会打乱既有迁移回滚顺序的新迁移；所有写入都只落本模块的三张从属表。
 */
import { randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';
import type { TestReportSummary } from '../automation-patrol/test-report.ts';
import type { DiffFileStat } from '../automation-patrol/repository.ts';

export type DeliverySource = 'run' | 'patrol';

export type DeliveryRecordInput = {
  issueId: string;
  runId?: string | null;
  patrolId?: string | null;
  source: DeliverySource;
  repository?: string | null;
  worktree?: string | null;
  branch?: string | null;
  baselineSha?: string | null;
  headSha: string;
  mergedSha?: string | null;
  targetBranch?: string | null;
  mergedAt?: string | null;
  mergedBy?: string | null;
  files?: DiffFileStat[];
  testReport?: TestReportSummary | null;
  now?: string;
};

export type DeliveryRecord = {
  id: string;
  issueId: string;
  runId: string | null;
  patrolId: string | null;
  source: DeliverySource;
  repository: string | null;
  worktree: string | null;
  branch: string | null;
  baselineSha: string | null;
  headSha: string;
  mergedSha: string | null;
  targetBranch: string;
  mergedAt: string | null;
  mergedBy: string | null;
  files: DiffFileStat[];
  testReport: TestReportSummary | null;
  createdAt: string;
  updatedAt: string;
};

export type CodeReviewCommentInput = {
  issueId: string;
  filePath: string;
  lineNumber: number;
  side: 'new' | 'old';
  contextStart: number;
  contextEnd: number;
  contextLines: Array<{ number: number; text: string; highlight: boolean }>;
  body: string;
  authorType: 'user' | 'agent';
  authorId: string;
  now?: string;
};

export type CodeReviewCommentRecord = CodeReviewCommentInput & {
  id: string;
  dispatchStatus: 'pending' | 'dispatched' | 'queued' | 'failed';
  dispatchChannel: 'session' | 'patrol' | 'none' | null;
  dispatchTarget: string | null;
  dispatchReceipt: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
};

export type RollbackRecordInput = {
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
  now?: string;
};

export type RollbackRecord = RollbackRecordInput & {
  id: string;
  createdAt: string;
  completedAt: string | null;
};

const schemaReady = new WeakSet<DbHandle>();

export function ensureDeliverySchema(handle: DbHandle): void {
  if (schemaReady.has(handle)) return;
  handle.sqlite.exec(`
    CREATE TABLE IF NOT EXISTS issue_deliveries (
      id TEXT PRIMARY KEY,
      issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
      run_id TEXT,
      patrol_id TEXT,
      source TEXT NOT NULL CHECK (source IN ('run', 'patrol')),
      repository TEXT,
      worktree TEXT,
      branch TEXT,
      baseline_sha TEXT,
      head_sha TEXT NOT NULL,
      merged_sha TEXT,
      target_branch TEXT NOT NULL DEFAULT 'dev',
      merged_at TEXT,
      merged_by TEXT,
      files_json TEXT NOT NULL DEFAULT '[]',
      test_report_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS issue_deliveries_issue_head
      ON issue_deliveries(issue_id, head_sha);
    CREATE INDEX IF NOT EXISTS issue_deliveries_issue_time
      ON issue_deliveries(issue_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS issue_code_review_comments (
      id TEXT PRIMARY KEY,
      issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
      file_path TEXT NOT NULL,
      line_number INTEGER NOT NULL CHECK (line_number > 0),
      side TEXT NOT NULL DEFAULT 'new' CHECK (side IN ('new', 'old')),
      context_start INTEGER NOT NULL,
      context_end INTEGER NOT NULL,
      code_context_json TEXT NOT NULL DEFAULT '[]',
      body TEXT NOT NULL,
      author_type TEXT NOT NULL,
      author_id TEXT NOT NULL,
      dispatch_status TEXT NOT NULL DEFAULT 'pending',
      dispatch_channel TEXT,
      dispatch_target TEXT,
      dispatch_receipt TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS issue_code_review_comments_issue
      ON issue_code_review_comments(issue_id, created_at);

    CREATE TABLE IF NOT EXISTS issue_rollbacks (
      id TEXT PRIMARY KEY,
      issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
      mode TEXT NOT NULL CHECK (mode IN ('worktree-reset', 'merged-revert')),
      status TEXT NOT NULL CHECK (status IN ('completed', 'failed')),
      target_branch TEXT NOT NULL,
      baseline_sha TEXT,
      delivery_sha TEXT,
      merged_sha TEXT,
      previous_sha TEXT,
      rollback_sha TEXT,
      worktree TEXT,
      detail TEXT NOT NULL,
      actor_type TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      completed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS issue_rollbacks_issue
      ON issue_rollbacks(issue_id, created_at DESC);
  `);
  schemaReady.add(handle);
}

function rowToDelivery(row: Record<string, unknown>): DeliveryRecord {
  const parse = <T>(value: unknown, fallback: T): T => {
    try { return JSON.parse(String(value ?? '')) as T; } catch { return fallback; }
  };
  return {
    id: String(row['id']),
    issueId: String(row['issue_id']),
    runId: row['run_id'] ? String(row['run_id']) : null,
    patrolId: row['patrol_id'] ? String(row['patrol_id']) : null,
    source: row['source'] === 'patrol' ? 'patrol' : 'run',
    repository: row['repository'] ? String(row['repository']) : null,
    worktree: row['worktree'] ? String(row['worktree']) : null,
    branch: row['branch'] ? String(row['branch']) : null,
    baselineSha: row['baseline_sha'] ? String(row['baseline_sha']) : null,
    headSha: String(row['head_sha']),
    mergedSha: row['merged_sha'] ? String(row['merged_sha']) : null,
    targetBranch: String(row['target_branch'] ?? 'dev'),
    mergedAt: row['merged_at'] ? String(row['merged_at']) : null,
    mergedBy: row['merged_by'] ? String(row['merged_by']) : null,
    files: parse<DiffFileStat[]>(row['files_json'], []),
    testReport: row['test_report_json'] ? parse<TestReportSummary | null>(row['test_report_json'], null) : null,
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
  };
}

export function saveDelivery(handle: DbHandle, input: DeliveryRecordInput): DeliveryRecord {
  ensureDeliverySchema(handle);
  const now = input.now ?? new Date().toISOString();
  const existing = handle.sqlite
    .prepare('SELECT id FROM issue_deliveries WHERE issue_id = ? AND head_sha = ?')
    .get(input.issueId, input.headSha) as { id: string } | undefined;
  const id = existing?.id ?? randomUUID();
  handle.sqlite.prepare(`
    INSERT INTO issue_deliveries
      (id, issue_id, run_id, patrol_id, source, repository, worktree, branch, baseline_sha, head_sha,
       merged_sha, target_branch, merged_at, merged_by, files_json, test_report_json, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(issue_id, head_sha) DO UPDATE SET
      run_id=excluded.run_id,
      patrol_id=excluded.patrol_id,
      source=excluded.source,
      repository=coalesce(excluded.repository, issue_deliveries.repository),
      worktree=coalesce(excluded.worktree, issue_deliveries.worktree),
      branch=coalesce(excluded.branch, issue_deliveries.branch),
      baseline_sha=coalesce(excluded.baseline_sha, issue_deliveries.baseline_sha),
      merged_sha=coalesce(excluded.merged_sha, issue_deliveries.merged_sha),
      target_branch=excluded.target_branch,
      merged_at=coalesce(excluded.merged_at, issue_deliveries.merged_at),
      merged_by=coalesce(excluded.merged_by, issue_deliveries.merged_by),
      files_json=CASE WHEN excluded.files_json = '[]' THEN issue_deliveries.files_json ELSE excluded.files_json END,
      test_report_json=coalesce(excluded.test_report_json, issue_deliveries.test_report_json),
      updated_at=excluded.updated_at
  `).run(
    id, input.issueId, input.runId ?? null, input.patrolId ?? null, input.source,
    input.repository ?? null, input.worktree ?? null, input.branch ?? null,
    input.baselineSha ?? null, input.headSha, input.mergedSha ?? null,
    input.targetBranch ?? 'dev', input.mergedAt ?? null, input.mergedBy ?? null,
    JSON.stringify(input.files ?? []),
    input.testReport ? JSON.stringify(input.testReport) : null,
    now, now,
  );
  return rowToDelivery(handle.sqlite.prepare('SELECT * FROM issue_deliveries WHERE id = ?').get(id) as Record<string, unknown>);
}

export function latestDelivery(handle: DbHandle, issueId: string): DeliveryRecord | undefined {
  ensureDeliverySchema(handle);
  const row = handle.sqlite
    .prepare('SELECT * FROM issue_deliveries WHERE issue_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
    .get(issueId) as Record<string, unknown> | undefined;
  return row ? rowToDelivery(row) : undefined;
}

export function insertCodeReviewComment(handle: DbHandle, input: CodeReviewCommentInput): CodeReviewCommentRecord {
  ensureDeliverySchema(handle);
  const id = randomUUID();
  const now = input.now ?? new Date().toISOString();
  handle.sqlite.prepare(`
    INSERT INTO issue_code_review_comments
      (id, issue_id, file_path, line_number, side, context_start, context_end, code_context_json,
       body, author_type, author_id, dispatch_status, created_at, updated_at, version)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending',?,?,1)
  `).run(id, input.issueId, input.filePath, input.lineNumber, input.side, input.contextStart,
    input.contextEnd, JSON.stringify(input.contextLines), input.body, input.authorType, input.authorId, now, now);
  return getCodeReviewComment(handle, id)!;
}

export function updateCodeReviewDispatch(handle: DbHandle, id: string, input: {
  status: CodeReviewCommentRecord['dispatchStatus'];
  channel: CodeReviewCommentRecord['dispatchChannel'];
  target?: string | null;
  receipt?: string | null;
  now?: string;
}): CodeReviewCommentRecord | undefined {
  ensureDeliverySchema(handle);
  const now = input.now ?? new Date().toISOString();
  handle.sqlite.prepare(`
    UPDATE issue_code_review_comments
       SET dispatch_status = ?, dispatch_channel = ?, dispatch_target = ?, dispatch_receipt = ?,
           updated_at = ?, version = version + 1
     WHERE id = ?
  `).run(input.status, input.channel, input.target ?? null, input.receipt ?? null, now, id);
  return getCodeReviewComment(handle, id);
}

function rowToComment(row: Record<string, unknown>): CodeReviewCommentRecord {
  let lines: CodeReviewCommentRecord['contextLines'] = [];
  try { lines = JSON.parse(String(row['code_context_json'] ?? '[]')) as typeof lines; } catch { /* 保留空上下文 */ }
  return {
    id: String(row['id']),
    issueId: String(row['issue_id']),
    filePath: String(row['file_path']),
    lineNumber: Number(row['line_number']),
    side: row['side'] === 'old' ? 'old' : 'new',
    contextStart: Number(row['context_start']),
    contextEnd: Number(row['context_end']),
    contextLines: lines,
    body: String(row['body']),
    authorType: row['author_type'] === 'agent' ? 'agent' : 'user',
    authorId: String(row['author_id']),
    dispatchStatus: ['dispatched', 'queued', 'failed'].includes(String(row['dispatch_status']))
      ? String(row['dispatch_status']) as CodeReviewCommentRecord['dispatchStatus'] : 'pending',
    dispatchChannel: ['session', 'patrol'].includes(String(row['dispatch_channel']))
      ? String(row['dispatch_channel']) as CodeReviewCommentRecord['dispatchChannel'] : null,
    dispatchTarget: row['dispatch_target'] ? String(row['dispatch_target']) : null,
    dispatchReceipt: row['dispatch_receipt'] ? String(row['dispatch_receipt']) : null,
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
    version: Number(row['version']),
  };
}

export function getCodeReviewComment(handle: DbHandle, id: string): CodeReviewCommentRecord | undefined {
  ensureDeliverySchema(handle);
  const row = handle.sqlite.prepare('SELECT * FROM issue_code_review_comments WHERE id = ?')
    .get(id) as Record<string, unknown> | undefined;
  return row ? rowToComment(row) : undefined;
}

export function listCodeReviewComments(handle: DbHandle, issueId: string, limit = 100): CodeReviewCommentRecord[] {
  ensureDeliverySchema(handle);
  return (handle.sqlite.prepare(
    'SELECT * FROM issue_code_review_comments WHERE issue_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?',
  ).all(issueId, Math.min(Math.max(limit, 1), 500)) as Array<Record<string, unknown>>).map(rowToComment);
}

export function saveRollback(handle: DbHandle, input: RollbackRecordInput): RollbackRecord {
  ensureDeliverySchema(handle);
  const id = randomUUID();
  const now = input.now ?? new Date().toISOString();
  handle.sqlite.prepare(`
    INSERT INTO issue_rollbacks
      (id, issue_id, mode, status, target_branch, baseline_sha, delivery_sha, merged_sha,
       previous_sha, rollback_sha, worktree, detail, actor_type, actor_id, created_at, completed_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(id, input.issueId, input.mode, input.status, input.targetBranch, input.baselineSha,
    input.deliverySha, input.mergedSha, input.previousSha, input.rollbackSha, input.worktree,
    input.detail, input.actorType, input.actorId, now,
    input.status === 'completed' ? now : null);
  return {
    ...input,
    id,
    createdAt: now,
    completedAt: input.status === 'completed' ? now : null,
  };
}

export function latestRollback(handle: DbHandle, issueId: string): RollbackRecord | undefined {
  ensureDeliverySchema(handle);
  const row = handle.sqlite.prepare(
    'SELECT * FROM issue_rollbacks WHERE issue_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
  ).get(issueId) as Record<string, unknown> | undefined;
  if (!row) return undefined;
  return {
    id: String(row['id']),
    issueId: String(row['issue_id']),
    mode: row['mode'] === 'merged-revert' ? 'merged-revert' : 'worktree-reset',
    status: row['status'] === 'completed' ? 'completed' : 'failed',
    targetBranch: String(row['target_branch']),
    baselineSha: row['baseline_sha'] ? String(row['baseline_sha']) : null,
    deliverySha: row['delivery_sha'] ? String(row['delivery_sha']) : null,
    mergedSha: row['merged_sha'] ? String(row['merged_sha']) : null,
    previousSha: row['previous_sha'] ? String(row['previous_sha']) : null,
    rollbackSha: row['rollback_sha'] ? String(row['rollback_sha']) : null,
    worktree: row['worktree'] ? String(row['worktree']) : null,
    detail: String(row['detail']),
    actorType: String(row['actor_type']) as RollbackRecord['actorType'],
    actorId: String(row['actor_id']),
    createdAt: String(row['created_at']),
    completedAt: row['completed_at'] ? String(row['completed_at']) : null,
  };
}
