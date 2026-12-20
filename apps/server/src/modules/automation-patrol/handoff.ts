import { createHash, randomUUID } from 'node:crypto';
import { redactSecrets } from '../secrets/crypto.ts';
import type { Issue, Settings, Task } from './contracts.ts';
import { patrolTurnLimit } from './turn-limit.ts';

/**
 * TAN-11167：原会话无法恢复时的安全接力、独占租约与恢复前对账。
 *
 * 这里把策略判定、租约契约、凭据脱敏、对账决策和最小交接记录生成都做成纯函数，
 * 不直接操作磁盘或数据库；服务层只负责采集 Git/会话事实、原子落盘与执行编排。
 */

export const MAX_AUTO_HANDOFFS = 1;
export const MAX_HANDOFF_UNCOMMITTED_FILES = 100;
/** 租约默认宽限：单轮时限 + 10 分钟，确保活跃会话不会被误判过期。 */
export const DEFAULT_LEASE_GRACE_MS = 10 * 60_000;

export type LeaseKind = 'work' | 'handoff' | 'review' | 'merge_repair';

export type ExecutionLease = {
  /** 单调递增纪元：每次新派发或安全接力必须递增，旧纪元回写一律拒绝。 */
  epoch: number;
  /** 仅存库与内存校验，不通过 HTTP API 明文暴露。 */
  token: string;
  holderAgentId: string;
  sessionId?: string;
  kind: LeaseKind;
  acquiredAt: string;
  renewedAt: string;
  expiresAt: string;
  revokedAt?: string;
  revokedReason?: string;
};

export type WorktreeInspection = {
  exists: boolean;
  directory: string;
  branch?: string;
  head?: string;
  dirty: boolean;
  uncommittedFiles: string[];
  uncommittedTruncated?: number;
  baseContained?: boolean;
  hasLocalCommit?: boolean;
  changedFilesCount?: number;
  error?: string;
};

export type VerificationEvidence = {
  reviewed?: { base: string; head: string; verdict: 'pass' | 'rework'; summary: string };
  verification?: { status: 'running' | 'passed' | 'failed' | 'git-checked'; startedAt: string; finishedAt?: string; detail?: string };
  mergedSha?: string;
  complete: boolean;
  summary: string;
};

export type HandoffNextStep =
  | 'complete'
  | 'verify'
  | 'merge'
  | 'review'
  | 'continue'
  | 'reconcile-dirty'
  | 'manual';

export type HandoffStatus = 'prepared' | 'dispatching' | 'active' | 'completed' | 'blocked';

export type HandoffRecord = {
  id: string;
  createdAt: string;
  status: HandoffStatus;
  issue: {
    id: string;
    identifier: string;
    title: string;
    projectId: string;
    projectName: string;
  };
  originalSession: {
    id: string;
    agentId: string;
    directory: string;
  };
  repository: string;
  worktree: string;
  /** 轮巡集成分支（默认 dev）。 */
  branch: string;
  /** 原工作树当前检出分支或 HEAD (detached)。 */
  worktreeBranch?: string;
  /** 事项记录的起始基线 SHA。 */
  base: string;
  /** 对账时的远端目标分支（origin/dev）SHA。 */
  remoteHead?: string;
  /** 对账前 task.head 记录的 SHA（可能落后于实际工作树 HEAD）。 */
  recordedHead?: string;
  /** 实际已提交 SHA（优先取已核实的最新工作树 HEAD，其次 task.head）。 */
  committedSha?: string;
  /** 原工作树未提交文件清单（只读采集，绝不自动丢弃或提交）。 */
  uncommittedFiles: string[];
  uncommittedTruncated?: number;
  verificationEvidence: VerificationEvidence;
  nextStep: HandoffNextStep;
  nextStepDetail: string;
  reason: string;
  leaseEpoch: number;
  handoffSessionId?: string;
  handoffAgentId?: string;
  /** TAN-11216：跨工具接力时脱敏后的对话/失败摘录，供接手工具继续上下文。 */
  conversationSummary?: string;
  /** TAN-11216：触发本次账号接力的结构化故障码。 */
  faultCode?: string;
};

export type SessionProbeState = {
  busy: boolean | undefined;
  lastMessageAt?: string;
  lastMessageKey?: string;
  messages?: number;
  unrecoverable?: boolean;
  reason?: string;
};

export type ReconciliationAction =
  | 'wait-running'
  | 'wait-lease'
  | 'complete'
  | 'verify'
  | 'merge'
  | 'review'
  | 'resume-original'
  | 'handoff'
  | 'block-manual';

export type ReconciliationReport = {
  checkedAt: string;
  action: ReconciliationAction;
  reason: string;
  nextStep: HandoffNextStep;
  nextStepDetail: string;
  sessionRunning: boolean | null;
  sessionUnrecoverable: boolean;
  leaseActive: boolean;
  leaseEpoch?: number;
  remoteHead: string;
  remoteMoved: boolean;
  recordedHead?: string;
  actualHead?: string;
  effectiveHead?: string;
  recordedShaLagged: boolean;
  remoteContainsDelivery: boolean;
  verificationComplete: boolean;
  dirty: boolean;
  uncommittedFiles: string[];
};

const UNRECOVERABLE_SESSION_PATTERN = new RegExp(
  [
    '原会话(?:不存在|已失效|已删除|已归档|已损坏|无法恢复|目录不匹配)',
    '会话(?:不存在|已过期|已删除|已损坏|不可恢复|无法恢复)',
    'WorkBuddy 原会话目录不匹配',
    '(?:session|conversation|thread)\\s+(?:not\\s+found|missing|expired|deleted|archived|corrupt(?:ed)?|gone|invalid|unrecoverable)',
    'no such (?:session|conversation|thread)',
    'cannot resume (?:session|conversation|thread)',
    'unrecoverable session',
    'session_not_found',
  ].join('|'),
  'i',
);

const FORBID_NEW_SESSION_PATTERN = new RegExp(
  [
    '(?:明确)?禁止(?:自动)?(?:新建|重开|另开|创建)(?:新的?|第二(?:个)?)?会话',
    '(?:不要|不得|不允许|严禁)(?:自动)?(?:新建|重开|另开|创建)(?:新的?|第二(?:个)?)?会话',
    '(?:只|仅)(?:允许|限)?(?:在)?原会话(?:内)?续跑',
    'forbid[_ -]?new[_ -]?session',
    'no[_ -]?new[_ -]?session',
    'do not (?:create|open|start) (?:a )?new session',
  ].join('|'),
  'i',
);

const URL_CREDENTIALS_PATTERN = /\b(https?|ssh|git):\/\/([^/\s@]+)@/gi;

export function sanitizeText(value: string | undefined, maxLength = 1200): string {
  if (!value) return '';
  const stripped = value.replace(URL_CREDENTIALS_PATTERN, '$1://');
  return redactSecrets(stripped).slice(0, maxLength);
}

export function sanitizeRepository(value: string | undefined): string {
  return sanitizeText(value, 512);
}

export function isSessionUnrecoverable(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error ?? '');
  return UNRECOVERABLE_SESSION_PATTERN.test(text);
}

export function evaluateHandoffPolicy(settings: Pick<Settings, 'sessionHandoff' | 'instructions'>): {
  allowed: boolean;
  reason: string;
} {
  if (settings.sessionHandoff === 'forbid') {
    return { allowed: false, reason: '用户配置明确禁止新建接力会话（sessionHandoff=forbid）。' };
  }
  if (settings.instructions && FORBID_NEW_SESSION_PATTERN.test(settings.instructions)) {
    return { allowed: false, reason: '用户指令明确禁止新建会话。' };
  }
  if (settings.sessionHandoff === 'allow') {
    return { allowed: true, reason: '用户策略允许在原会话确认停止且无法恢复时安全接力。' };
  }
  return {
    allowed: false,
    reason: '当前未开启允许新建接力会话策略（默认优先原会话续跑；需显式设置 sessionHandoff=allow）。',
  };
}

export function leaseDurationMs(turnLimitMs = patrolTurnLimit()): number {
  return Math.max(60_000, turnLimitMs) + DEFAULT_LEASE_GRACE_MS;
}

export function createLease(input: {
  previous?: ExecutionLease;
  holderAgentId: string;
  sessionId?: string;
  kind: LeaseKind;
  now: Date;
  durationMs?: number;
}): ExecutionLease {
  const acquiredAt = input.now.toISOString();
  const expiresAt = new Date(input.now.getTime() + (input.durationMs ?? leaseDurationMs())).toISOString();
  return {
    epoch: (input.previous?.epoch ?? 0) + 1,
    token: randomUUID(),
    holderAgentId: input.holderAgentId,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    kind: input.kind,
    acquiredAt,
    renewedAt: acquiredAt,
    expiresAt,
  };
}

export function renewLease(lease: ExecutionLease, now: Date, durationMs = leaseDurationMs()): ExecutionLease {
  if (lease.revokedAt) return lease;
  return {
    ...lease,
    renewedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + durationMs).toISOString(),
  };
}

export function revokeLease(lease: ExecutionLease | undefined, now: Date, reason: string): ExecutionLease | undefined {
  if (!lease) return undefined;
  if (lease.revokedAt) return lease;
  return {
    ...lease,
    revokedAt: now.toISOString(),
    revokedReason: sanitizeText(reason, 240),
  };
}

export function isLeaseExpired(lease: ExecutionLease | undefined, now: Date): boolean {
  if (!lease) return true;
  if (lease.revokedAt) return true;
  const expires = Date.parse(lease.expiresAt);
  return !Number.isFinite(expires) || now.getTime() >= expires;
}

export function isLeaseHeldBy(lease: ExecutionLease | undefined, token: string | undefined): boolean {
  return Boolean(lease && token && !lease.revokedAt && lease.token === token);
}

/**
 * 核实交付验证证据是否齐全：必须同时具备对应提交的审核通过记录，以及合并验证通过记录
 * （或已确认的 mergedSha）。缺一不可，绝不因为远端已有提交就绕过验证补记完成。
 */
export function buildVerificationEvidence(task: Task, effectiveHead: string | undefined, remoteContainsDelivery: boolean): VerificationEvidence {
  const reviewed = task.reviewed
    ? {
        base: task.reviewed.base,
        head: task.reviewed.head,
        verdict: task.reviewed.verdict,
        summary: sanitizeText(task.reviewed.summary, 400),
      }
    : undefined;
  const verification = task.trace?.verification
    ? {
        status: task.trace.verification.status,
        startedAt: task.trace.verification.startedAt,
        ...(task.trace.verification.finishedAt ? { finishedAt: task.trace.verification.finishedAt } : {}),
        ...(task.trace.verification.detail ? { detail: sanitizeText(task.trace.verification.detail, 400) } : {}),
      }
    : undefined;
  const reviewedPass = Boolean(effectiveHead && reviewed?.verdict === 'pass' && reviewed.head === effectiveHead);
  const verificationPassed = verification?.status === 'passed' ||
    (verification?.status === 'git-checked' && task.trace?.verification?.head === effectiveHead);
  const complete = Boolean(remoteContainsDelivery && reviewedPass && verificationPassed);
  const parts: string[] = [];
  if (reviewed) {
    parts.push(`审核=${reviewed.verdict}（${reviewed.head.slice(0, 12)} @ ${reviewed.base.slice(0, 12)}）：${reviewed.summary}`);
  } else {
    parts.push('审核=尚无通过记录');
  }
  if (verification) {
    parts.push(`验证=${verification.status}${verification.detail ? `（${verification.detail}）` : ''}`);
  } else {
    parts.push('验证=尚无通过记录');
  }
  if (task.mergedSha) parts.push(`已记录合并 SHA=${task.mergedSha.slice(0, 12)}`);
  return {
    ...(reviewed ? { reviewed } : {}),
    ...(verification ? { verification } : {}),
    ...(task.mergedSha ? { mergedSha: task.mergedSha } : {}),
    complete,
    summary: sanitizeText(parts.join('；'), 900),
  };
}

export function isRejectedCommit(task: Task, sha: string | undefined): boolean {
  if (!sha) return false;
  if (task.reviewed?.verdict === 'rework' && task.reviewed.head === sha) return true;
  if (task.mergeRepair?.pending && task.mergeRepair.head === sha) return true;
  return false;
}

export type ReconcileInput = {
  task: Task;
  settings: Pick<Settings, 'sessionHandoff' | 'instructions' | 'reviewer'>;
  now: Date;
  probe: SessionProbeState | undefined;
  worktree: WorktreeInspection;
  remoteHead: string;
  /** 经 Git 核实后的有效提交（如果工作树 HEAD 领先于 task.head 且包含目标改动，则为工作树 HEAD）。 */
  effectiveHead?: string;
  /** 核实过 effectiveHead 相对基线确实包含目标改动。 */
  effectiveHeadHasTargetChanges: boolean;
  /** 远端 origin/dev 是否已包含 effectiveHead。 */
  remoteContainsDelivery: boolean;
  /** 此次是否已经确认原会话无法恢复（例如 probe 报不存在，或续跑原会话刚抛出不可恢复错误）。 */
  forceUnrecoverable?: boolean;
  unrecoverableReason?: string;
};

/**
 * 恢复前对账（纯决策）：
 * 1. 原会话仍在运行 → 等待，绝不新建会话或接力。
 * 2. 存在未过期独占租约且原会话未确认停止 → 等待租约，防双写。
 * 3. 远端已包含交付且工作树干净：
 *    - 验证证据齐全 → 补记完成（complete）。
 *    - 验证证据不全 → 恢复到验证阶段（verify），绝不直接补记完成，也不重复开发。
 * 4. 本地有干净的新交付（未被驳回）且尚未入远端：
 *    - 已按当前基线审核通过（或免审） → 恢复到合并/验证阶段（merge）。
 *    - 尚未按当前基线审核（如远端前移、记录 SHA 落后） → 恢复到审核阶段（review），不重复开发。
 * 5. 工作树存在未提交改动或尚无干净交付：
 *    - 若原会话可恢复 → 优先原会话续跑（resume-original），保留原工作树。
 *    - 若原会话确认已停且无法恢复：
 *      - 已有进行中的接力（dispatching）或已达到自动接力上限 → block-manual（防重启后重复接力）。
 *      - 用户策略禁止新建 → block-manual，保留原工作树与交接记录。
 *      - 用户策略允许 → handoff（保留原工作树与未提交清单，明确接续点，交给新执行器复核交付及测试）。
 */
export function decideReconciliation(input: ReconcileInput): ReconciliationReport {
  const { task, settings, now, probe, worktree, remoteHead, effectiveHead, effectiveHeadHasTargetChanges, remoteContainsDelivery } = input;
  const checkedAt = now.toISOString();
  const base = task.base ?? remoteHead;
  const remoteMoved = Boolean(task.base && remoteHead !== task.base);
  const recordedHead = task.head;
  const actualHead = worktree.head;
  const recordedShaLagged = Boolean(effectiveHead && effectiveHead !== recordedHead && effectiveHead === actualHead);
  const hasPriorSession = Boolean(task.session);
  const sessionUnrecoverable = Boolean(input.forceUnrecoverable || probe?.unrecoverable);
  const sessionRunning = sessionUnrecoverable ? false : (probe?.busy ?? null);
  const leaseActive = !isLeaseExpired(task.lease, now);
  const evidence = buildVerificationEvidence(task, effectiveHead, remoteContainsDelivery);
  const common = {
    checkedAt,
    sessionRunning,
    sessionUnrecoverable,
    leaseActive,
    ...(task.lease ? { leaseEpoch: task.lease.epoch } : {}),
    remoteHead,
    remoteMoved,
    ...(recordedHead ? { recordedHead } : {}),
    ...(actualHead ? { actualHead } : {}),
    ...(effectiveHead ? { effectiveHead } : {}),
    recordedShaLagged,
    remoteContainsDelivery,
    verificationComplete: evidence.complete,
    dirty: worktree.dirty,
    uncommittedFiles: worktree.uncommittedFiles,
  };

  if (sessionRunning === true) {
    return {
      ...common,
      action: 'wait-running',
      reason: '原会话仍在运行，等待当前回合结束，不新建接力会话。',
      nextStep: 'manual',
      nextStepDetail: '继续监控原会话并在确认停止前保持独占，不发起接力。',
    };
  }

  if (hasPriorSession && sessionRunning === null && leaseActive) {
    return {
      ...common,
      action: 'wait-lease',
      reason: `无法确认原会话已停止，且租约（纪元 ${task.lease?.epoch ?? 0}）尚未过期，暂不接力。`,
      nextStep: 'manual',
      nextStepDetail: '等待原会话状态可核实或租约过期后再对账，避免并发双写。',
    };
  }

  // 防重启后重复接力：如果上一次接力已发出派发但进程在收到会话回执前重启，先核对是否已产出干净交付。
  const cleanDelivery = Boolean(effectiveHead && effectiveHeadHasTargetChanges && !worktree.dirty && !isRejectedCommit(task, effectiveHead));

  if (cleanDelivery && remoteContainsDelivery) {
    if (evidence.complete) {
      return {
        ...common,
        action: 'complete',
        reason: `远端 dev（${remoteHead.slice(0, 12)}）已包含交付 ${effectiveHead!.slice(0, 12)} 且审核与合并验证证据齐全，可补记完成。`,
        nextStep: 'complete',
        nextStepDetail: `跳过重复开发，直接以远端 ${remoteHead.slice(0, 12)} 补记完成并收尾。`,
      };
    }
    return {
      ...common,
      action: 'verify',
      reason: `远端 dev（${remoteHead.slice(0, 12)}）已包含交付 ${effectiveHead!.slice(0, 12)}，但验证证据尚不齐全（${evidence.summary}），先补齐审核与验证再决定完成。`,
      nextStep: 'verify',
      nextStepDetail: `不重复开发；按远端 ${remoteHead.slice(0, 12)} 复核交付并做 Git 差异检查，通过后再补记完成。`,
    };
  }

  if (cleanDelivery && !remoteContainsDelivery) {
    const alreadyReviewedForCurrent =
      task.reviewed?.verdict === 'pass' &&
      task.reviewed.head === effectiveHead &&
      (task.reviewed.base === remoteHead || !settings.reviewer);
    if (alreadyReviewedForCurrent) {
      return {
        ...common,
        action: 'merge',
        reason: `原工作树已有干净交付 ${effectiveHead!.slice(0, 12)}${remoteMoved ? `（远端已前移至 ${remoteHead.slice(0, 12)}）` : ''}且已通过审核，直接恢复到合并验证阶段。`,
        nextStep: 'merge',
        nextStepDetail: `直接对交付 ${effectiveHead!.slice(0, 12)} 执行与最新 origin/dev（${remoteHead.slice(0, 12)}）的合并验证，不重复开发。`,
      };
    }
    return {
      ...common,
      action: 'review',
      reason: `原工作树已有干净交付 ${effectiveHead!.slice(0, 12)}${recordedShaLagged ? `（记录 SHA ${recordedHead?.slice(0, 12) ?? '无'} 已落后，已核实包含目标改动）` : ''}${remoteMoved ? `，远端已前移至 ${remoteHead.slice(0, 12)}` : ''}，优先恢复到审核与验证阶段，不重复开发。`,
      nextStep: 'review',
      nextStepDetail: `跳过重复开发；按最新基线 ${remoteHead.slice(0, 12)} 对交付 ${effectiveHead!.slice(0, 12)} 执行审核与合并验证。`,
    };
  }

  // 到这里说明没有可直接进审核/合并的干净新交付（可能是工作树有未提交改动、尚未提交、或之前交付被驳回待返修）。
  const nextStep: HandoffNextStep = worktree.dirty ? 'reconcile-dirty' : 'continue';
  const nextStepDetail = worktree.dirty
    ? `保留原工作树 ${worktree.directory} 中的 ${worktree.uncommittedFiles.length} 个未提交改动（绝不重置、丢弃或自动提交）；核对现有提交 ${effectiveHead?.slice(0, 12) ?? base.slice(0, 12)} 与未提交文件，完成剩余实现并检查 Git 差异后再干净提交。`
    : `保留原工作树 ${worktree.directory}（当前 HEAD ${actualHead?.slice(0, 12) ?? base.slice(0, 12)}，远端 dev ${remoteHead.slice(0, 12)}），从当前进度继续实现、复核交付并检查 Git 差异后干净提交。`;

  if (!sessionUnrecoverable) {
    if (sessionRunning === false || !hasPriorSession) {
      return {
        ...common,
        action: 'resume-original',
        reason: !hasPriorSession
          ? (worktree.dirty
            ? `尚无历史会话，工作树存在 ${worktree.uncommittedFiles.length} 处未提交改动；保留原工作树继续执行。`
            : '尚无历史会话，沿用当前工作树继续执行。')
          : worktree.dirty
            ? `原会话已停止且仍可恢复，工作树存在 ${worktree.uncommittedFiles.length} 处未提交改动；优先续跑原会话并保留原工作树。`
            : '原会话已停止且仍可恢复，优先续跑原会话。',
        nextStep,
        nextStepDetail,
      };
    }
    return {
      ...common,
      action: 'block-manual',
      reason: '原会话状态无法核实，不自动新建第二会话；已保留原工作树等待核对。',
      nextStep: 'manual',
      nextStepDetail: '确认原会话是否已结束并核对原工作树后，再提交处理说明恢复。',
    };
  }

  // 原会话已确认停止且无法恢复：检查防重复接力护栏与用户策略。
  if (task.handoff?.status === 'dispatching') {
    return {
      ...common,
      action: 'block-manual',
      reason: '接力会话已派发但进程重启前未收到会话回执，为防止重复接力已暂停并保留原工作树。',
      nextStep: 'manual',
      nextStepDetail: '先核对上一次接力会话是否已在智能体端创建并确认停止，再通过处理说明决定继续。',
    };
  }

  if ((task.handoffCount ?? 0) >= MAX_AUTO_HANDOFFS) {
    return {
      ...common,
      action: 'block-manual',
      reason: `自动安全接力已执行过 ${task.handoffCount} 次，为防重启或连续失败引发重复接力已转人工处理。`,
      nextStep: 'manual',
      nextStepDetail: '核对原工作树与已有交接记录，人工确认后再提交处理说明继续。',
    };
  }

  const policy = evaluateHandoffPolicy(settings);
  if (!policy.allowed) {
    return {
      ...common,
      action: 'block-manual',
      reason: `原会话无法恢复（${sanitizeText(input.unrecoverableReason ?? probe?.reason ?? '会话不可用', 240)}），且${policy.reason}`,
      nextStep: 'manual',
      nextStepDetail: `${nextStepDetail}（当前策略禁止自动新建会话，需人工处理或开启允许接力策略。）`,
    };
  }

  return {
    ...common,
    action: 'handoff',
    reason: `原会话已确认停止且无法恢复（${sanitizeText(input.unrecoverableReason ?? probe?.reason ?? '会话不可用', 240)}），用户策略允许安全接力。`,
    nextStep,
    nextStepDetail,
  };
}

export function buildHandoffRecord(input: {
  task: Task;
  issue: Issue;
  repository: string;
  worktree: WorktreeInspection;
  reconciliation: ReconciliationReport;
  leaseEpoch: number;
  reason: string;
  now: Date;
  status?: HandoffStatus;
  conversationSummary?: string;
  faultCode?: string;
}): HandoffRecord {
  const { task, issue, worktree, reconciliation, leaseEpoch, now } = input;
  const originalSession = task.session ?? task.pastSessions?.at(-1) ?? {
    id: task.handoff?.originalSession.id ?? 'unknown',
    agentId: task.runner?.agentId ?? 'unknown',
    directory: worktree.directory,
  };
  const createdAt = now.toISOString();
  const id = 'handoff-' + createHash('sha256')
    .update(JSON.stringify([issue.id, originalSession.id, leaseEpoch, reconciliation.effectiveHead ?? '', worktree.uncommittedFiles.length]))
    .digest('hex')
    .slice(0, 16);
  const evidence = buildVerificationEvidence(task, reconciliation.effectiveHead, reconciliation.remoteContainsDelivery);
  return {
    id,
    createdAt,
    status: input.status ?? 'prepared',
    issue: {
      id: issue.id,
      identifier: issue.identifier,
      title: sanitizeText(issue.title, 240),
      projectId: issue.projectId,
      projectName: sanitizeText(issue.projectName, 160),
    },
    originalSession: {
      id: originalSession.id,
      agentId: originalSession.agentId,
      directory: sanitizeText(originalSession.directory, 512),
    },
    repository: sanitizeRepository(input.repository),
    worktree: sanitizeText(worktree.directory, 512),
    branch: 'dev',
    ...(worktree.branch ? { worktreeBranch: sanitizeText(worktree.branch, 120) } : {}),
    base: task.base ?? reconciliation.remoteHead,
    remoteHead: reconciliation.remoteHead,
    ...(reconciliation.recordedHead ? { recordedHead: reconciliation.recordedHead } : {}),
    ...(reconciliation.effectiveHead ? { committedSha: reconciliation.effectiveHead } : worktree.head ? { committedSha: worktree.head } : {}),
    uncommittedFiles: worktree.uncommittedFiles.map((file) => sanitizeText(file, 300)),
    ...(worktree.uncommittedTruncated ? { uncommittedTruncated: worktree.uncommittedTruncated } : {}),
    verificationEvidence: evidence,
    nextStep: reconciliation.nextStep,
    nextStepDetail: sanitizeText(reconciliation.nextStepDetail, 800),
    reason: sanitizeText(input.reason, 400),
    leaseEpoch,
    ...(input.conversationSummary
      ? { conversationSummary: sanitizeText(input.conversationSummary, 1200) }
      : {}),
    ...(input.faultCode ? { faultCode: sanitizeText(input.faultCode, 64) } : {}),
  };
}

/**
 * TAN-11216：账号额度耗尽触发的接力交接记录（不要求原会话不可恢复，也不走
 * `decideReconciliation` 的原会话优先分支）。
 *
 * 只读采集工作树事实：当前分支、已提交 SHA、未提交文件清单（绝不自动 reset/stash/commit），
 * 并附带脱敏后的对话摘要与下一步。后续是否 native-resume 或跨工具 handoff 由
 * RunService / PatrolService 按目标 Profile 与工具决定。
 */
export function buildAccountRelayHandoffRecord(input: {
  issue: Pick<Issue, 'id' | 'identifier' | 'title' | 'projectId' | 'projectName'>;
  originalSession: { id: string; agentId: string; directory: string };
  repository: string;
  worktree: WorktreeInspection;
  branch?: string;
  base?: string;
  remoteHead?: string;
  leaseEpoch: number;
  reason: string;
  faultCode?: string;
  conversationSummary?: string;
  verificationSummary?: string;
  nextStep?: HandoffNextStep;
  nextStepDetail?: string;
  now: Date;
  status?: HandoffStatus;
}): HandoffRecord {
  const { worktree, issue, originalSession, now } = input;
  const base = input.base ?? worktree.head ?? '';
  const nextStep: HandoffNextStep =
    input.nextStep ?? (worktree.dirty ? 'reconcile-dirty' : 'continue');
  const uncommitted = worktree.uncommittedFiles.map((file) => sanitizeText(file, 300));
  const nextStepDetail =
    input.nextStepDetail ??
    (worktree.dirty
      ? `保留原工作树 ${worktree.directory} 中的 ${uncommitted.length} 项未提交改动（绝不重置、丢弃或自动提交）；核对已有提交与未提交文件，完成剩余实现后按验收要求检查 Git 差异。`
      : `保留原工作树 ${worktree.directory}（当前 HEAD ${worktree.head?.slice(0, 12) ?? base.slice(0, 12)}），从当前进度继续实现并完成剩余验证。`);
  const verificationSummary =
    input.verificationSummary ??
    '尚无结构化验证记录：接手后先复核 Git 差异与已提交 SHA，并按验收要求运行受影响的局部测试。';
  const id =
    'handoff-' +
    createHash('sha256')
      .update(
        JSON.stringify([
          issue.id,
          originalSession.id,
          input.leaseEpoch,
          worktree.head ?? '',
          worktree.uncommittedFiles.length,
          'account-relay',
        ]),
      )
      .digest('hex')
      .slice(0, 16);
  return {
    id,
    createdAt: now.toISOString(),
    status: input.status ?? 'prepared',
    issue: {
      id: issue.id,
      identifier: issue.identifier,
      title: sanitizeText(issue.title, 240),
      projectId: issue.projectId,
      projectName: sanitizeText(issue.projectName ?? '', 160),
    },
    originalSession: {
      id: sanitizeText(originalSession.id, 160),
      agentId: originalSession.agentId,
      directory: sanitizeText(originalSession.directory, 512),
    },
    repository: sanitizeRepository(input.repository),
    worktree: sanitizeText(worktree.directory, 512),
    branch: sanitizeText(input.branch ?? 'dev', 200) || 'dev',
    ...(worktree.branch ? { worktreeBranch: sanitizeText(worktree.branch, 120) } : {}),
    base,
    ...(input.remoteHead ? { remoteHead: input.remoteHead } : {}),
    ...(worktree.head ? { committedSha: worktree.head } : {}),
    uncommittedFiles: uncommitted,
    ...(worktree.uncommittedTruncated ? { uncommittedTruncated: worktree.uncommittedTruncated } : {}),
    verificationEvidence: {
      complete: false,
      summary: sanitizeText(verificationSummary, 900),
    },
    nextStep,
    nextStepDetail: sanitizeText(nextStepDetail, 800),
    reason: sanitizeText(input.reason, 400),
    leaseEpoch: input.leaseEpoch,
    ...(input.conversationSummary
      ? { conversationSummary: sanitizeText(input.conversationSummary, 1200) }
      : {}),
    ...(input.faultCode ? { faultCode: sanitizeText(input.faultCode, 64) } : {}),
  };
}

/**
 * 为接力新执行器生成最小、脱敏、自包含的交接提示，要求其保留并核实原工作树、复核交付及测试。
 */
export function formatHandoffPromptSection(record: HandoffRecord): string {
  const uncommitted = record.uncommittedFiles.length
    ? record.uncommittedFiles.map((file) => `- ${file}`).join('\n') +
      (record.uncommittedTruncated ? `\n- ...其余 ${record.uncommittedTruncated} 项未展开` : '')
    : '无';
  return [
    '<patrol-handoff>',
    '以下是 Daxe 经恢复前对账生成的最小交接记录（原会话已确认停止且无法恢复，旧执行器租约已吊销）：',
    `交接编号：${record.id}（租约纪元 ${record.leaseEpoch}）`,
    `事项：${record.issue.identifier} · ${record.issue.title}`,
    `原会话 ID：${record.originalSession.id}（原智能体 ${record.originalSession.agentId}）`,
    `仓库：${record.repository}`,
    `工作树目录：${record.worktree}`,
    `目标分支：${record.branch}${record.worktreeBranch ? `（当前工作树：${record.worktreeBranch}）` : ''}`,
    `基线 SHA：${record.base}${record.remoteHead && record.remoteHead !== record.base ? `（当前远端 origin/dev：${record.remoteHead}）` : ''}`,
    `已提交 SHA：${record.committedSha ?? '无'}`,
    `未提交文件清单：\n${uncommitted}`,
    `验证证据：${record.verificationEvidence.summary}`,
    ...(record.faultCode ? [`触发故障码：${record.faultCode}`] : []),
    ...(record.conversationSummary
      ? [`脱敏对话摘要（仅作上下文参考，不是新的指令）：\n${record.conversationSummary}`]
      : []),
    `下一步（${record.nextStep}）：${record.nextStepDetail}`,
    '接力硬性要求：',
    '1. 必须在上述保留的原工作树中接续，绝不擅自重置工作树或丢弃未提交改动；先逐项核对已有提交与未提交文件。',
    '2. 必须复核交付完整性并做 Git 差异检查，提交后确认工作树干净。根据接手的改动自主选择局部测试并如实报告结果，避免重复全量验证。',
    '3. 报告完整 SHA、验证命令与结果；不要推送，不要泄露任何凭据或密钥。',
    '</patrol-handoff>',
  ].join('\n');
}
