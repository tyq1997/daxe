/**
 * TAN-11195：事项级交付追溯（文件统计 / Git Diff / 测试报告 / 合并记录）、
 * 代码行级评论直发执行智能体，以及安全一键回滚。
 *
 * 设计边界：
 * - 查询只读 Git 对象，不修改工作树；
 * - 行级评论必须先命中该交付的变更文件与真实行号，避免把评论发错位置；
 * - 已合并回滚只在临时 worktree 里 revert，验证通过后普通 push（绝不 force）；
 * - 未合并回滚只允许链接工作树，拒绝重置用户的主工作区。
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { DbHandle } from '../../db/client.ts';
import { writeAudit } from '../../lib/audit.ts';
import {
  PatrolBlock,
  PatrolRevertConflict,
  diffStat,
  diffText,
  fileAtRevision,
  revParse,
  revertMergedDelivery,
  resetIsolatedWorktree,
  safeRepositoryPath,
  type DiffFileStat,
  type DiffStatResult,
} from '../automation-patrol/repository.ts';
import { buildTestReport, reportFromVerification, type TestReportSummary } from '../automation-patrol/test-report.ts';
import {
  ensureDeliverySchema,
  insertCodeReviewComment,
  latestDelivery,
  latestRollback,
  listCodeReviewComments,
  saveDelivery,
  saveRollback,
  updateCodeReviewDispatch,
  type CodeReviewCommentRecord,
  type DeliveryRecord,
} from './delivery-store.ts';

const SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

export const CodeReviewCommentBody = z.object({
  filePath: z.string().trim().min(1).max(1024),
  lineNumber: z.coerce.number().int().min(1).max(1_000_000),
  side: z.enum(['new', 'old']).default('new'),
  body: z.string().trim().min(1).max(8000),
  /** 客户端可携带已渲染的上下文；缺省时由服务端从 Git 对象按行号截取。 */
  codeContext: z.string().max(20_000).optional(),
  dispatchToAgent: z.boolean().default(false),
  authorType: z.enum(['user', 'agent']).default('user'),
  authorId: z.string().trim().min(1).max(128).optional(),
}).strict();
export type CodeReviewCommentBody = z.infer<typeof CodeReviewCommentBody>;

export const RollbackBody = z.object({
  /** 目标分支；缺省 dev。 */
  targetBranch: z.string().trim().min(1).max(200).optional(),
  /** 要回滚的提交；缺省使用合并记录里的 mergedSha。 */
  revertSha: z.string().trim().regex(SHA, '需要完整提交 SHA').optional(),
  /** 仅用于无 JWT 的本机模式；有 JWT 时以服务端身份为准。 */
  actorId: z.string().trim().min(1).max(128).optional(),
}).strict();
export type RollbackBody = z.infer<typeof RollbackBody>;

export const DiffQuery = z.object({
  file: z.string().trim().min(1).max(1024).optional(),
  maxBytes: z.coerce.number().int().min(4096).max(8 * 1024 * 1024).optional(),
  contextLines: z.coerce.number().int().min(0).max(50).optional(),
}).strict();
export type DiffQuery = z.infer<typeof DiffQuery>;

export type DeliveryErrorCode =
  | 'NOT_FOUND'
  | 'NO_DELIVERY'
  | 'VALIDATION_ERROR'
  | 'CONFLICT'
  | 'FORBIDDEN';

export class DeliveryError extends Error {
  readonly code: DeliveryErrorCode;
  readonly details?: unknown;
  constructor(code: DeliveryErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'DeliveryError';
    this.code = code;
    this.details = details;
  }
}

type IssueRow = {
  id: string;
  identifier: string;
  title: string;
  teamId: string;
  projectId: string | null;
};

type PatrolTaskLike = {
  issueId: string;
  patrolId?: string;
  projectId: string;
  phase?: string;
  runner?: { agentId?: string };
  session?: { agentId: string; id: string; directory: string };
  repository?: string;
  worktree?: string;
  base?: string;
  head?: string;
  mergedSha?: string;
  mergedAt?: string;
  mergedBy?: string;
  feedback?: string;
  testReport?: TestReportSummary;
  trace?: {
    verification?: { status: 'running' | 'passed' | 'failed'; startedAt: string; finishedAt?: string; detail?: string };
    delivery?: { head: string; at: string; recovered: boolean };
  };
  mergeDiagnosis?: { command?: string; candidate?: { command?: string; evidence?: string; stage?: string } };
};

export type DeliverySnapshot = {
  issue: IssueRow;
  source: 'patrol' | 'run';
  repository: string | null;
  worktree: string | null;
  branch: string | null;
  base: string;
  head: string;
  mergedSha: string | null;
  targetBranch: string;
  mergedAt: string | null;
  mergedBy: string | null;
  task?: PatrolTaskLike;
  stored?: DeliveryRecord;
  run?: { id: string; agentId: string; cwd: string | null; diffPath: string | null; logPath: string | null; exitCode: number | null; startedAt: string | null; finishedAt: string | null };
};

export type CodeReviewDispatchInput = {
  issueId: string;
  teamId: string;
  commentId: string;
  filePath: string;
  lineNumber: number;
  side: 'new' | 'old';
  codeContext: string;
  body: string;
  instruction: string;
  delivery: DeliverySnapshot;
};

export type CodeReviewDispatchResult = {
  status: 'dispatched' | 'queued' | 'failed';
  channel: 'session' | 'patrol' | 'none';
  target?: string | null;
  receipt?: string | null;
  error?: string;
};

export type DeliveryServiceOptions = {
  dispatcher?: (input: CodeReviewDispatchInput) => Promise<CodeReviewDispatchResult>;
  /** 回滚后的验证；生产默认 pnpm verify，测试可注入轻量检查。 */
  verifyRollback?: (path: string, base: string) => Promise<unknown>;
  /** 回滚验证默认使用的基线与命令说明（只影响报告文案）。 */
  defaultVerificationCommand?: string;
  patrolWorktreeRoot?: (dbPath: string) => string;
  now?: () => Date;
};

function parseTask(value: string): PatrolTaskLike | null {
  try {
    const task = JSON.parse(value) as PatrolTaskLike;
    return task && typeof task === 'object' ? task : null;
  } catch {
    return null;
  }
}

function repoCwd(snapshot: Pick<DeliverySnapshot, 'repository' | 'worktree' | 'run'>): string | null {
  return snapshot.repository ?? snapshot.worktree ?? snapshot.run?.cwd ?? null;
}

function requireSha(value: string | undefined | null, label: string): string {
  if (!value || !SHA.test(value)) {
    throw new DeliveryError('NO_DELIVERY', `交付记录缺少有效的${label} SHA`);
  }
  return value;
}

/** 兜底解析 unified diff，用于提交对象已被清理、只剩 diff 产物的单次运行。 */
export function parseUnifiedDiffFiles(diff: string): DiffFileStat[] {
  const files: DiffFileStat[] = [];
  let current: DiffFileStat | null = null;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      if (current) files.push(current);
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      current = { path: match?.[2] ?? line.slice(11), status: 'M', additions: 0, deletions: 0, binary: false };
      continue;
    }
    if (!current) continue;
    if (line.startsWith('new file mode')) current.status = 'A';
    else if (line.startsWith('deleted file mode')) current.status = 'D';
    else if (line.startsWith('rename from ')) {
      current.oldPath = line.slice('rename from '.length);
      current.status = 'R';
    } else if (line.startsWith('rename to ')) current.path = line.slice('rename to '.length);
    else if (line.startsWith('Binary files ')) current.binary = true;
    else if (line.startsWith('+') && !line.startsWith('+++')) current.additions++;
    else if (line.startsWith('-') && !line.startsWith('---')) current.deletions++;
  }
  if (current) files.push(current);
  return files;
}

function canonicalPath(value: string) {
  return value.trim().replaceAll('\\', '/').replace(/^\.\//, '');
}

function formatInstruction(snapshot: DeliverySnapshot, comment: {
  filePath: string; lineNumber: number; side: 'new' | 'old'; contextLines: Array<{ number: number; text: string }>; body: string;
}) {
  const context = comment.contextLines
    .map((line) => `${line.number === comment.lineNumber ? '>' : ' '}${String(line.number).padStart(5, ' ')} | ${line.text}`)
    .join('\n');
  return [
    `【代码行级评论 · ${snapshot.issue.identifier}】`,
    `文件：${comment.filePath}:${comment.lineNumber}（${comment.side === 'new' ? '新版本' : '原版本'}）`,
    `交付：base ${snapshot.base.slice(0, 12)} → head ${snapshot.head.slice(0, 12)}`,
    '```',
    context,
    '```',
    `评论：${comment.body}`,
    '请只针对上述文件与行号做定向修改，保持其它已通过验收的改动不变；完成后提交并报告完整 SHA、验证命令与结果。',
  ].join('\n');
}

export class IssueDeliveryService {
  private readonly handle: DbHandle;
  private readonly options: DeliveryServiceOptions;
  private readonly now: () => Date;

  constructor(handle: DbHandle, options: DeliveryServiceOptions = {}) {
    this.handle = handle;
    this.options = options;
    this.now = options.now ?? (() => new Date());
    ensureDeliverySchema(handle);
  }

  /** 持久化一次真实交付；RunService / 轮巡收尾都可以调用，重复 head 会更新而不新增。 */
  record(input: Parameters<typeof saveDelivery>[1]): DeliveryRecord {
    return saveDelivery(this.handle, { ...input, now: input.now ?? this.now().toISOString() });
  }

  private issue(issueId: string): IssueRow {
    const row = this.handle.sqlite.prepare(
      'SELECT id, identifier, title, team_id AS teamId, project_id AS projectId FROM issues WHERE id = ?',
    ).get(issueId) as IssueRow | undefined;
    if (!row) throw new DeliveryError('NOT_FOUND', 'issue 不存在');
    return row;
  }

  /** 轮巡任务优先（含最新 head/mergedSha），其次持久化交付记录，最后回退单次运行。 */
  async resolve(issueId: string): Promise<DeliverySnapshot> {
    const issue = this.issue(issueId);
    const stored = latestDelivery(this.handle, issueId);
    const taskRow = this.handle.sqlite.prepare('SELECT data FROM automation_patrol_tasks WHERE issue_id = ?')
      .get(issueId) as { data: string } | undefined;
    const task = taskRow ? parseTask(taskRow.data) : null;
    if (task) {
      const head = task.head ?? task.trace?.delivery?.head;
      if (head && SHA.test(head)) {
        const sameStored = stored?.headSha === head ? stored : undefined;
        const repo = task.repository ?? task.worktree ?? stored?.repository ?? null;
        return {
          issue, source: 'patrol', task, repository: repo, worktree: task.worktree ?? null,
          branch: sameStored?.branch ?? stored?.branch ?? 'dev',
          base: requireSha(task.base ?? sameStored?.baselineSha, '基线'),
          head,
          mergedSha: task.mergedSha ?? sameStored?.mergedSha ?? null,
          targetBranch: sameStored?.targetBranch ?? stored?.targetBranch ?? 'dev',
          mergedAt: task.mergedAt ?? sameStored?.mergedAt ?? this.mergeTime(issueId, task.mergedSha ?? sameStored?.mergedSha ?? undefined, task),
          mergedBy: task.mergedBy ?? sameStored?.mergedBy ?? task.runner?.agentId ?? 'Daxe Automation',
          ...(stored ? { stored } : {}),
        };
      }
    }
    if (stored) {
      return {
        issue, source: stored.source, stored,
        repository: stored.repository, worktree: stored.worktree, branch: stored.branch,
        base: requireSha(stored.baselineSha, '基线'), head: requireSha(stored.headSha, '交付'),
        mergedSha: stored.mergedSha, targetBranch: stored.targetBranch,
        mergedAt: stored.mergedAt, mergedBy: stored.mergedBy,
      };
    }
    const run = this.handle.sqlite.prepare(`
      SELECT r.id AS id, r.agent_id AS agentId, r.exit_code AS exitCode,
             r.started_at AS startedAt, r.finished_at AS finishedAt,
             r.diff_path AS diffPath, r.log_path AS logPath,
             c.cwd AS cwd
        FROM runs r
        LEFT JOIN agent_connections c ON c.last_run_id = r.id
       WHERE r.issue_id = ?
       ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1
    `).get(issueId) as DeliverySnapshot['run'] | undefined;
    if (!run?.cwd) throw new DeliveryError('NO_DELIVERY', '该事项还没有可追溯的代码交付记录');
    const head = await this.rev(run.cwd, 'HEAD').catch(() => null);
    if (!head) throw new DeliveryError('NO_DELIVERY', '该事项还没有可追溯的代码交付记录');
    const base = await this.rev(run.cwd, 'HEAD^').catch(() => null);
    if (!base || base === head) throw new DeliveryError('NO_DELIVERY', '该事项还没有可追溯的代码交付记录');
    return {
      issue, source: 'run', run, repository: run.cwd, worktree: run.cwd, branch: null,
      base, head, mergedSha: null, targetBranch: 'dev', mergedAt: null, mergedBy: null,
    };
  }

  private mergeTime(issueId: string, mergedSha: string | undefined, task?: PatrolTaskLike) {
    if (!mergedSha) return null;
    const row = this.handle.sqlite.prepare(`
      SELECT created_at AS createdAt FROM automation_patrol_log
       WHERE issue_id = ? AND (detail LIKE ? OR action LIKE '%已合并%')
       ORDER BY id DESC LIMIT 1
    `).get(issueId, `%${mergedSha}%`) as { createdAt: string } | undefined;
    // 老任务没有 mergedAt 字段时，用验证完成时间或交付记录时间作为可核对的合并时间。
    return row?.createdAt ?? task?.mergedAt ?? task?.trace?.verification?.finishedAt ?? null;
  }

  private async rev(cwd: string, ref: string): Promise<string> {
    const sha = await revParse(cwd, ref);
    if (!SHA.test(sha)) throw new Error('Git 未返回完整提交 SHA');
    return sha;
  }

  private async stat(snapshot: DeliverySnapshot): Promise<DiffStatResult> {
    const cwd = repoCwd(snapshot);
    if (cwd) {
      try {
        return await diffStat(cwd, snapshot.base, snapshot.head);
      } catch {
        // 提交对象可能已被清理；继续用持久化/ Diff 产物兜底。
      }
    }
    if (snapshot.stored?.files.length) {
      const files = snapshot.stored.files;
      return {
        base: snapshot.base, head: snapshot.head, files,
        totalFiles: files.length,
        additions: files.reduce((sum, file) => sum + file.additions, 0),
        deletions: files.reduce((sum, file) => sum + file.deletions, 0),
      };
    }
    const diff = this.artifact(snapshot);
    if (diff) {
      const files = parseUnifiedDiffFiles(diff);
      return {
        base: snapshot.base, head: snapshot.head, files,
        totalFiles: files.length,
        additions: files.reduce((sum, file) => sum + file.additions, 0),
        deletions: files.reduce((sum, file) => sum + file.deletions, 0),
      };
    }
    throw new DeliveryError('NO_DELIVERY', '交付提交不在仓库且没有可用的 Diff 产物');
  }

  private artifact(snapshot: DeliverySnapshot): string | null {
    const path = snapshot.run?.diffPath;
    if (!path) return null;
    try {
      const text = readFileSync(path, 'utf8');
      return text.length > 8 * 1024 * 1024 ? text.slice(0, 8 * 1024 * 1024) : text;
    } catch {
      return null;
    }
  }

  testReport(snapshot: DeliverySnapshot): TestReportSummary | null {
    if (snapshot.stored?.testReport) return snapshot.stored.testReport;
    if (snapshot.task?.testReport) return snapshot.task.testReport;
    const verification = snapshot.task?.trace?.verification;
    if (verification) {
      const fromTask = reportFromVerification({
        status: verification.status,
        detail: verification.detail,
        startedAt: verification.startedAt,
        finishedAt: verification.finishedAt,
        command: snapshot.task?.mergeDiagnosis?.command ?? snapshot.task?.mergeDiagnosis?.candidate?.command ?? null,
      });
      if (fromTask) return fromTask;
    }
    if (snapshot.task?.mergeDiagnosis?.candidate) {
      const candidate = snapshot.task.mergeDiagnosis.candidate;
      const report = buildTestReport({
        command: candidate.command ?? null,
        exitCode: candidate.stage === 'verify' ? 1 : null,
        text: candidate.evidence ?? '',
      });
      return report;
    }
    if (snapshot.run) {
      let text = '';
      if (snapshot.run.logPath) {
        try {
          const raw = readFileSync(snapshot.run.logPath, 'utf8');
          text = raw.length > 2 * 1024 * 1024 ? raw.slice(-2 * 1024 * 1024) : raw;
        } catch { /* 日志可能已清理 */ }
      }
      return buildTestReport({
        command: 'daex run',
        exitCode: snapshot.run.exitCode,
        durationMs: snapshot.run.startedAt && snapshot.run.finishedAt
          ? Math.max(0, Date.parse(snapshot.run.finishedAt) - Date.parse(snapshot.run.startedAt))
          : null,
        text,
      });
    }
    return null;
  }

  async delivery(issueId: string) {
    const snapshot = await this.resolve(issueId);
    const stat = await this.stat(snapshot);
    // 首次查询时把文件统计缓存回交付记录；即使 Git 对象日后被清理，仍可追溯。
    if (stat.files.length && (!snapshot.stored || snapshot.stored.files.length === 0)) {
      try {
        this.record({
          issueId,
          source: snapshot.source,
          runId: snapshot.run?.id ?? snapshot.stored?.runId ?? null,
          patrolId: snapshot.task?.patrolId ?? snapshot.stored?.patrolId ?? null,
          repository: snapshot.repository,
          worktree: snapshot.worktree,
          branch: snapshot.branch,
          baselineSha: snapshot.base,
          headSha: snapshot.head,
          mergedSha: snapshot.mergedSha,
          targetBranch: snapshot.targetBranch,
          mergedAt: snapshot.mergedAt,
          mergedBy: snapshot.mergedBy,
          files: stat.files,
          testReport: this.testReport(snapshot),
        });
      } catch {
        // 缓存失败不影响本次只读查询。
      }
    }
    const comments = listCodeReviewComments(this.handle, issueId, 500);
    const latest = latestRollback(this.handle, issueId);
    return {
      issueId,
      identifier: snapshot.issue.identifier,
      title: snapshot.issue.title,
      source: snapshot.source,
      repository: snapshot.repository,
      worktree: snapshot.worktree,
      branch: snapshot.branch,
      baseSha: snapshot.base,
      headSha: snapshot.head,
      files: {
        total: stat.totalFiles,
        additions: stat.additions,
        deletions: stat.deletions,
        items: stat.files,
      },
      diff: {
        endpoint: `/api/issues/${issueId}/diff`,
        supportsFileSelection: true,
        defaultMaxBytes: 512 * 1024,
      },
      testReport: this.testReport(snapshot),
      merge: snapshot.mergedSha ? {
        merged: true,
        baselineSha: snapshot.base,
        deliverySha: snapshot.head,
        mergedSha: snapshot.mergedSha,
        targetBranch: snapshot.targetBranch,
        mergedAt: snapshot.mergedAt,
        mergedBy: snapshot.mergedBy,
      } : {
        merged: false,
        baselineSha: snapshot.base,
        deliverySha: snapshot.head,
        mergedSha: null,
        targetBranch: snapshot.targetBranch,
      },
      codeReview: {
        total: comments.length,
        pendingDispatch: comments.filter((comment) => comment.dispatchStatus === 'pending').length,
      },
      ...(latest ? { lastRollback: latest } : {}),
    };
  }

  async diff(issueId: string, query: DiffQuery) {
    const snapshot = await this.resolve(issueId);
    const cwd = repoCwd(snapshot);
    if (cwd && !query.file) {
      try {
        const result = await diffText(cwd, snapshot.base, snapshot.head, {
          maxBytes: query.maxBytes, contextLines: query.contextLines,
        });
        return { issueId, ...result };
      } catch { /* 回退到 diff 产物 */ }
    }
    if (cwd && query.file) {
      try {
        const file = safeRepositoryPath(query.file);
        const result = await diffText(cwd, snapshot.base, snapshot.head, {
          file, maxBytes: query.maxBytes, contextLines: query.contextLines,
        });
        if (!result.diff.trim()) throw new DeliveryError('NOT_FOUND', '该文件不在本次交付的 Diff 中');
        return { issueId, ...result };
      } catch (error) {
        if (error instanceof DeliveryError) throw error;
        if (error instanceof PatrolBlock) {
          throw new DeliveryError('VALIDATION_ERROR', error.message, { suggestion: error.suggestion });
        }
        throw error;
      }
    }
    const artifact = this.artifact(snapshot);
    if (!artifact) throw new DeliveryError('NO_DELIVERY', '交付提交不在仓库且没有可用的 Diff 产物');
    if (query.file) {
      // 产物是整份 diff：按文件边界切出目标段，避免把整个仓库贴回浏览器。
      const file = safeRepositoryPath(query.file);
      const blocks = artifact.split(/^(?=diff --git )/m);
      const matched = blocks.find((block) => block.includes(` b/${file}`) || block.includes(`/${file}`));
      if (!matched) throw new DeliveryError('NOT_FOUND', '该文件不在本次交付的 Diff 中');
      return { issueId, base: snapshot.base, head: snapshot.head, file, diff: matched, bytes: Buffer.byteLength(matched), truncated: false };
    }
    const maxBytes = Math.min(Math.max(query.maxBytes ?? 512 * 1024, 4096), 8 * 1024 * 1024);
    const bytes = Buffer.byteLength(artifact);
    return {
      issueId, base: snapshot.base, head: snapshot.head,
      diff: bytes > maxBytes ? artifact.slice(0, maxBytes) + '\n... [diff 已截断] ...\n' : artifact,
      bytes, truncated: bytes > maxBytes,
    };
  }

  listComments(issueId: string): CodeReviewCommentRecord[] {
    this.issue(issueId);
    return listCodeReviewComments(this.handle, issueId);
  }

  async addCodeReviewComment(issueId: string, input: CodeReviewCommentBody): Promise<{
    comment: CodeReviewCommentRecord;
    instruction: string;
    dispatch: CodeReviewDispatchResult;
  }> {
    const snapshot = await this.resolve(issueId);
    const stat = await this.stat(snapshot);
    const target = canonicalPath(input.filePath);
    const matched = stat.files.find((file) => canonicalPath(file.path) === target || canonicalPath(file.oldPath ?? '') === target);
    if (!matched) {
      throw new DeliveryError('VALIDATION_ERROR', '评论文件不在本次交付的变更列表中', {
        files: stat.files.map((file) => file.path),
      });
    }
    if (matched.status === 'D' && input.side === 'new') {
      throw new DeliveryError('VALIDATION_ERROR', '该文件在交付中被删除，只能对原版本（side=old）评论');
    }
    const cwd = repoCwd(snapshot);
    const ref = input.side === 'old' ? snapshot.base : snapshot.head;
    let content: string;
    try {
      if (!cwd) throw new Error('没有可读仓库');
      content = await fileAtRevision(cwd, ref, matched.path);
    } catch (error) {
      if (input.codeContext) {
        content = input.codeContext;
      } else {
        throw new DeliveryError('VALIDATION_ERROR', '无法读取该文件在交付提交中的内容', {
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const lines = content.split(/\r?\n/);
    if (lines.length && lines.at(-1) === '') lines.pop();
    if (input.lineNumber > lines.length) {
      throw new DeliveryError('VALIDATION_ERROR', `行号超出文件范围（共 ${lines.length} 行）`, { totalLines: lines.length });
    }
    const start = Math.max(1, input.lineNumber - 2);
    const end = Math.min(lines.length, input.lineNumber + 2);
    const contextLines = [] as Array<{ number: number; text: string; highlight: boolean }>;
    for (let line = start; line <= end; line++) {
      contextLines.push({ number: line, text: lines[line - 1] ?? '', highlight: line === input.lineNumber });
    }
    const comment = insertCodeReviewComment(this.handle, {
      issueId,
      filePath: matched.path,
      lineNumber: input.lineNumber,
      side: input.side,
      contextStart: start,
      contextEnd: end,
      contextLines,
      body: input.body,
      authorType: input.authorType,
      authorId: input.authorId ?? 'local-user',
      now: this.now().toISOString(),
    });
    const instruction = formatInstruction(snapshot, { ...input, filePath: matched.path, contextLines });
    let dispatch: CodeReviewDispatchResult = { status: 'failed', channel: 'none', error: '未请求直发执行智能体' };
    if (input.dispatchToAgent) {
      if (!this.options.dispatcher) {
        dispatch = { status: 'failed', channel: 'none', error: '服务端未配置执行智能体直发通道' };
      } else {
        try {
          dispatch = await this.options.dispatcher({
            issueId, teamId: snapshot.issue.teamId, commentId: comment.id,
            filePath: matched.path, lineNumber: input.lineNumber, side: input.side,
            codeContext: contextLines.map((line) => `${line.number}|${line.text}`).join('\n'),
            body: input.body, instruction, delivery: snapshot,
          });
        } catch (error) {
          dispatch = {
            status: 'failed', channel: 'none',
            error: error instanceof Error ? error.message.slice(0, 800) : String(error).slice(0, 800),
          };
        }
      }
      const updated = updateCodeReviewDispatch(this.handle, comment.id, {
        status: dispatch.status,
        channel: dispatch.channel,
        target: dispatch.target ?? null,
        receipt: dispatch.receipt ?? dispatch.error ?? null,
        now: this.now().toISOString(),
      });
      if (updated) comment.dispatchStatus = updated.dispatchStatus;
      if (updated) comment.dispatchChannel = updated.dispatchChannel;
      if (updated) comment.dispatchTarget = updated.dispatchTarget;
      if (updated) comment.dispatchReceipt = updated.dispatchReceipt;
    }
    try {
      writeAudit(this.handle, {
        teamId: snapshot.issue.teamId, actorType: input.authorType, actorId: comment.authorId,
        action: input.dispatchToAgent ? 'issue.code_review.dispatch' : 'issue.code_review.create',
        resourceType: 'issue', resourceId: issueId,
        after: { commentId: comment.id, filePath: comment.filePath, lineNumber: comment.lineNumber, dispatch },
      });
    } catch { /* 审计失败不回滚已落库的评论 */ }
    return { comment, instruction, dispatch };
  }

  async rollback(issueId: string, input: RollbackBody, actor: { type: 'user' | 'agent' | 'system'; id: string }) {
    const snapshot = await this.resolve(issueId);
    if (snapshot.task && ['working', 'reviewing'].includes(snapshot.task.phase ?? '')) {
      throw new DeliveryError('CONFLICT', '该事项正在执行，停止并确认会话空闲后才能回滚');
    }
    const targetBranch = input.targetBranch ?? snapshot.targetBranch ?? 'dev';
    const now = this.now().toISOString();
    const auditBase = {
      teamId: snapshot.issue.teamId,
      actorType: actor.type,
      actorId: actor.id,
      action: 'issue.rollback',
      resourceType: 'issue',
      resourceId: issueId,
    } as const;
    if (snapshot.mergedSha) {
      const cwd = repoCwd(snapshot);
      if (!cwd) throw new DeliveryError('NO_DELIVERY', '交付记录缺少仓库路径，无法执行已合并回滚');
      const revertSha = input.revertSha ?? snapshot.mergedSha;
      const root = this.options.patrolWorktreeRoot
        ? this.options.patrolWorktreeRoot(this.handle.path)
        : join(dirname(this.handle.path), 'patrol-worktrees');
      try {
        const result = await revertMergedDelivery({
          repo: cwd,
          root,
          branch: targetBranch,
          revertSha,
          verify: this.options.verifyRollback
            ? (path) => this.options.verifyRollback!(path, snapshot.mergedSha ?? revertSha)
            : undefined,
        });
        const record = saveRollback(this.handle, {
          issueId, mode: 'merged-revert', status: 'completed', targetBranch,
          baselineSha: snapshot.base, deliverySha: snapshot.head, mergedSha: snapshot.mergedSha,
          previousSha: result.previous, rollbackSha: result.rollbackSha, worktree: snapshot.worktree,
          detail: `已 revert ${result.reverted} 并推送 ${result.rollbackSha} 到 ${targetBranch}`,
          actorType: actor.type, actorId: actor.id, now,
        });
        writeAudit(this.handle, {
          ...auditBase,
          before: { mergedSha: snapshot.mergedSha, targetBranch, previous: result.previous },
          after: { rollbackSha: result.rollbackSha, reverted: result.reverted, rollbackId: record.id },
        });
        this.markTaskRolledBack(issueId, 'merged-revert', result.rollbackSha);
        return {
          mode: 'merged-revert', status: 'completed', issueId,
          targetBranch, baselineSha: snapshot.base, deliverySha: snapshot.head,
          mergedSha: snapshot.mergedSha, previousSha: result.previous,
          rollbackSha: result.rollbackSha, verifiedAt: result.verifiedAt,
          rollbackId: record.id,
        } as const;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        saveRollback(this.handle, {
          issueId, mode: 'merged-revert', status: 'failed', targetBranch,
          baselineSha: snapshot.base, deliverySha: snapshot.head, mergedSha: snapshot.mergedSha,
          previousSha: null, rollbackSha: null, worktree: snapshot.worktree,
          detail: message.slice(0, 2000), actorType: actor.type, actorId: actor.id, now,
        });
        writeAudit(this.handle, { ...auditBase, before: { mergedSha: snapshot.mergedSha }, after: { error: message.slice(0, 1000) } });
        if (error instanceof PatrolRevertConflict) {
          throw new DeliveryError('CONFLICT', error.message, { conflicts: error.message });
        }
        if (error instanceof PatrolBlock) {
          throw new DeliveryError('CONFLICT', error.message, { suggestion: error.suggestion });
        }
        throw new DeliveryError('CONFLICT', `回滚未完成：${message}`, { reason: message.slice(0, 1200) });
      }
    }

    const worktree = snapshot.worktree;
    if (!worktree) throw new DeliveryError('NO_DELIVERY', '该交付没有隔离工作树，无法执行未合并回滚');
    try {
      const result = await resetIsolatedWorktree(worktree, snapshot.base);
      const record = saveRollback(this.handle, {
        issueId, mode: 'worktree-reset', status: 'completed', targetBranch,
        baselineSha: snapshot.base, deliverySha: snapshot.head, mergedSha: null,
        previousSha: snapshot.head, rollbackSha: snapshot.base, worktree,
        detail: `隔离工作树已重置到基线 ${snapshot.base}，清理未跟踪文件 ${result.removedUntracked} 个`,
        actorType: actor.type, actorId: actor.id, now,
      });
      writeAudit(this.handle, {
        ...auditBase,
        before: { head: snapshot.head, worktree },
        after: { head: result.head, clean: result.clean, removedUntracked: result.removedUntracked, rollbackId: record.id },
      });
      this.markTaskRolledBack(issueId, 'worktree-reset', snapshot.base);
      return {
        mode: 'worktree-reset', status: 'completed', issueId, targetBranch,
        baselineSha: snapshot.base, deliverySha: snapshot.head, previousSha: snapshot.head,
        rollbackSha: snapshot.base, head: result.head, clean: result.clean,
        removedUntracked: result.removedUntracked, rollbackId: record.id,
      } as const;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      saveRollback(this.handle, {
        issueId, mode: 'worktree-reset', status: 'failed', targetBranch,
        baselineSha: snapshot.base, deliverySha: snapshot.head, mergedSha: null,
        previousSha: snapshot.head, rollbackSha: null, worktree,
        detail: message.slice(0, 2000), actorType: actor.type, actorId: actor.id, now,
      });
      writeAudit(this.handle, { ...auditBase, before: { head: snapshot.head, worktree }, after: { error: message.slice(0, 1000) } });
      if (error instanceof PatrolBlock) throw new DeliveryError('CONFLICT', error.message, { suggestion: error.suggestion });
      throw new DeliveryError('CONFLICT', `回滚未完成：${message}`, { reason: message.slice(0, 1200) });
    }
  }

  /** 回滚成功后把轮巡任务退回可重新派发的状态；不删除历史对话与日志。 */
  private markTaskRolledBack(issueId: string, mode: 'worktree-reset' | 'merged-revert', sha: string) {
    const row = this.handle.sqlite.prepare('SELECT team_id AS teamId, data FROM automation_patrol_tasks WHERE issue_id = ?')
      .get(issueId) as { teamId: string; data: string } | undefined;
    if (!row) return;
    const task = parseTask(row.data);
    if (!task) return;
    const next = {
      ...task,
      phase: 'ready',
      head: undefined,
      mergedSha: undefined,
      mergedAt: undefined,
      mergedBy: undefined,
      reviewed: undefined,
      activity: undefined,
      feedback: [task.feedback, `已执行${mode === 'merged-revert' ? '已合并回滚' : '未合并回滚'}：${sha}`].filter(Boolean).join('\n'),
    };
    this.handle.sqlite.prepare('UPDATE automation_patrol_tasks SET phase = ?, data = ? WHERE issue_id = ?')
      .run('ready', JSON.stringify(next), issueId);
    try {
      this.handle.sqlite.prepare(
        'INSERT INTO automation_patrol_log(team_id, patrol_id, project_id, issue_id, action, detail, created_at) VALUES (?,?,?,?,?,?,?)',
      ).run(row.teamId, task.patrolId ?? null, task.projectId ?? null, issueId,
        '代码回滚完成', `${mode === 'merged-revert' ? '已合并' : '未合并'} · ${sha}`, this.now().toISOString());
    } catch { /* 日志表不可用时以 audit_log 为准 */ }
  }
}
