import type { Task } from './contracts.ts';
import { questionBlocker, type RemoteQuestion } from '../chat/remote-questions.ts';
import { canAutoUnblock } from './recovery.ts';
import { blockerView } from './blocker-attribution.ts';

/** Recovery may be in backoff or already admitted. A previous receipt must
 * not mask a fresh retry, or leave a cancelled/unsafe task hidden. */
export function automaticRecovery(task: Task) {
  const recovery = task.recovery;
  if (!task.blocker || task.phase !== 'blocked' || !recovery || recovery.exhausted ||
      task.pendingArchive || (task.trace?.stopRequestedAt && !task.trace.stopConfirmedAt)) return false;
  if (task.resolution) return Boolean(task.resolution.auto && !task.resolutionReceipt?.failure);
  return Boolean(recovery.nextRetryAt && (recovery.mode !== 'manual' ||
    recovery.code === 'quota-exhausted' || canAutoUnblock(recovery.code)));
}

/**
 * AND-21：轮巡任务的对外视图。
 *
 * 本地调度器、HTTP 路由和 PC 回传共用同一份投影，避免手机看到的角色、会话、
 * 阻塞与返修字段和 PC 实际状态出现两套口径。
 */
export function taskSummary(task: Task, processing = false, verifying = processing, remotePending = false, question?: RemoteQuestion) {
  const mergeRepairing = processing && task.mergeRepair?.pending === true && task.activity?.kind === 'merge_repair' &&
    Boolean(task.activity.startedAt);
  const recovery = task.recovery;
  return {
    issueId: task.issueId, identifier: task.identifier, title: task.title, projectId: task.projectId, capacityWait: task.capacityWait,
    projectName: task.projectName, phase: question ? 'blocked' as const : task.phase, repairs: task.repairs,
    ...(question ? { remoteQuestion: question, patrolId: task.patrolId } : {}),
    remoteWait: task.remoteWait, remotePending,
    active: !question && !remotePending && (mergeRepairing || (processing && Boolean(task.activity?.startedAt) && (task.phase === 'working' || task.phase === 'reviewing'))),
    mergeRepairing, mergeRepairPending: task.mergeRepair?.pending === true, mergeRepairAttempts: task.mergeRepair?.attempts,
    mergeDiagnosis: task.mergeDiagnosis ? {
      verdict: task.mergeDiagnosis.verdict, base: task.mergeDiagnosis.base,
      baselineOutcome: task.mergeDiagnosis.baseline.outcome,
      baselineIssues: task.mergeDiagnosis.baselineIssues,
      matchedTests: task.mergeDiagnosis.matchedTests.slice(0, 20),
      candidateOnlyTests: task.mergeDiagnosis.candidateOnlyTests.slice(0, 20),
      errorCount: task.mergeDiagnosis.candidate.errors.length,
      at: task.mergeDiagnosis.at, retryAt: task.mergeDiagnosis.retryAt,
    } : null,
    model: task.activity?.runner.model ?? task.runner?.model,
    effort: task.activity?.runner.effort ?? task.runner?.effort, agentName: task.activity?.agentName ?? task.agentName,
    startedAt: task.activity ? task.activity.startedAt : task.startedAt,
    agentId: task.activity?.runner.agentId ?? task.runner?.agentId,
    sessionId: task.phase === 'reviewing' ? task.activity?.sessionId : task.session?.id,
    blocker: question ? { ...questionBlocker(question), category: 'awaiting-answer', categoryLabel: '待你回答',
      summary: question.items[0]?.question, rootCauseEvidence: [], suggestedActions: [],
      rawLogRef: { patrolId: task.patrolId, issueId: task.issueId, lineCount: 0 } }
      : task.blocker ? blockerView(task.blocker, { patrolId: task.patrolId, issueId: task.issueId }) : null,
    recovery: recovery ? {
      code: recovery.code, mode: recovery.mode, attempts: recovery.attempts,
      nextRetryAt: recovery.nextRetryAt, exhausted: recovery.exhausted === true,
      first: { code: recovery.first.code, at: recovery.first.at, summary: recovery.first.summary },
      last: { code: recovery.last.code, at: recovery.last.at, summary: recovery.last.summary,
        suggestion: recovery.last.suggestion, retryAfterMs: recovery.last.retryAfterMs },
    } : null,
    nextRecoveryAt: recovery?.nextRetryAt,
    queued: Boolean(task.resolution && task.resolutionReceipt?.status !== 'failed' &&
      task.resolutionReceipt?.status !== 'resolved'),
    automaticRecovery: !question && automaticRecovery(task),
    resolutionReceipt: task.resolutionReceipt,
    resolutionSession: task.resolutionSession ? { id: task.resolutionSession.id, agentId: task.resolutionSession.agentId } : undefined,
    trace: task.trace ? {
      acceptedAt: task.trace.acceptedAt, firstResponseAt: task.trace.firstResponseAt,
      lastProgressAt: task.trace.lastProgressAt, lastActivityAt: task.trace.lastActivityAt,
      heartbeatAt: task.trace.heartbeatAt, progressSource: task.trace.progressSource,
      verification: task.trace.verification?.status === 'running' && !verifying
        ? { ...task.trace.verification, status: 'failed' as const, detail: task.trace.verification.detail ?? '未在运行，等待重新验证' }
        : task.trace.verification,
      stall: task.trace.stall,
      stopRequestedAt: task.trace.stopRequestedAt, stopConfirmedAt: task.trace.stopConfirmedAt,
      delivery: task.trace.delivery,
    } : null,
    lease: task.lease ? {
      epoch: task.lease.epoch, holderAgentId: task.lease.holderAgentId,
      sessionId: task.lease.sessionId, kind: task.lease.kind,
      acquiredAt: task.lease.acquiredAt, renewedAt: task.lease.renewedAt,
      expiresAt: task.lease.expiresAt, revokedAt: task.lease.revokedAt,
      revokedReason: task.lease.revokedReason,
    } : null,
    handoff: task.handoff ?? null,
    reconciliation: task.reconciliation ?? null,
  };
}

export type TaskSummary = ReturnType<typeof taskSummary>;
