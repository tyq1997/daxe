/**
 * TAN-11029：执行者选择器。
 *
 * 目标：把「谁来执行这条事项」变成一处可解释的决策，而不是散落在 tick / 登记 / 认领里。
 *
 * 依据只有后端真实存在的事实：
 * - 显式指派：issues.assignee_type='agent' 的 assignee_id；
 * - 项目默认：projects.default_agent_id + auto_assign_new_issues；
 * - 标签：agents.auto_process_mode='labeled' 与 auto_process_labels；
 * - 能力：平台注册表的 connection/adapter 实现 + agent 是否配置了可执行命令；
 * - 可用性：enabled、健康探测、并发占用、最近心跳。
 *
 * 明确不做：结构化「能力标签」匹配 —— agents.capabilities 列既没有写入 API，
 * 事项侧也没有「所需能力」字段，凭空匹配等于造假。这里的能力维度指**执行能力**：
 * 该 Agent 在当前平台上是否真的能跑起来。缺失的平台能力一律给出阻塞原因。
 */
import {
  findAgentPlatform,
  orderRelayCandidates,
  type AccountProvider,
  type RelayCandidateProfile,
  type RelayOrderingStrategy,
} from '@daex/core';
import type { AutoProcessMode } from './schemas.ts';

/** 执行通路：本机起 run / 由外部 Worker 认领 / 当前版本无法执行。 */
export type ExecutorMode = 'local' | 'bridge' | 'unrunnable';

/** 不可派发原因码；与 docs/auto-dispatch.md 保持一致。 */
export type DispatchReasonCode =
  | 'issue-archived'
  | 'issue-not-claimable'
  | 'issue-triage-pending'
  | 'issue-blocked'
  | 'issue-already-running'
  | 'no-agent-matched'
  | 'agent-disabled'
  | 'agent-team-mismatch'
  | 'agent-paused'
  | 'agent-mode-off'
  | 'agent-no-command'
  | 'agent-runtime-missing'
  | 'agent-platform-unsupported'
  | 'agent-scope-unsupported'
  | 'assigned-to-human'
  | 'capacity-full'
  | 'mcp-repairing'
  | 'mcp-blocked'
  | 'project-paused'
  | 'dispatch-paused';

export interface DispatchReason {
  code: DispatchReasonCode;
  message: string;
  agentId?: string;
}

export interface SelectableAgent {
  id: string;
  name: string;
  teamId: string | null;
  additionalTeamIds?: string[];
  platformId: string | null;
  adapterType: string;
  scope: string;
  command: string | null;
  enabled: boolean;
  health: string;
  maxConcurrentRuns: number | null;
  autoProcessMode: AutoProcessMode;
  autoProcessLabels: string;
  lastHeartbeatAt: string | null;
  createdAt: string;
  /** 当前活跃 run 数（调用方统计，避免 N+1）。 */
  running: number;
}

export interface ExecutorEvaluation {
  agent: SelectableAgent;
  eligible: boolean;
  mode: ExecutorMode;
  reasons: DispatchReason[];
  score: ExecutorScore;
}

export interface ExecutorScore {
  /** 越小越优先：connected < unknown < error < unauthenticated。 */
  readiness: number;
  /** 越小越空闲。无并发上限时按活跃运行数递增，保持在 0 到 1 之间。 */
  loadRatio: number;
  /** 最近心跳时间戳；无心跳按 0。 */
  heartbeatAt: number;
  createdAt: string;
}

const READINESS: Record<string, number> = {
  connected: 0,
  unknown: 1,
  error: 2,
  unauthenticated: 3,
  missing: 4,
};

/**
 * 判定执行通路。
 *
 * - external：Worker 从 /api/agent-worker/claim 领取后自行执行；
 * - bridge：平台连接的桥接型 Agent（历史 adapter_type=external 同样走 Worker）；
 * - coze：适配器存在但当前版本没有可执行命令，也没有 Worker 密钥入口 → 暂不支持；
 * - 其余：本机 CLI，需要配置可执行命令。
 */
export function executorMode(
  agent: Pick<SelectableAgent, 'adapterType' | 'platformId' | 'command'>,
): {
  mode: ExecutorMode;
  reason: DispatchReason | null;
} {
  if (agent.adapterType === 'external') return { mode: 'bridge', reason: null };
  if (agent.adapterType === 'coze') {
    return {
      mode: 'unrunnable',
      reason: {
        code: 'agent-platform-unsupported',
        message:
          '扣子（Coze）走 OpenAPI，当前版本既没有本机执行命令，Worker 认领入口也只接受 external 适配器；暂不支持自动执行',
      },
    };
  }
  const platform = findAgentPlatform(agent.platformId);
  if (platform?.connection === 'bridge') return { mode: 'bridge', reason: null };
  if (!agent.command?.trim()) {
    return {
      mode: 'unrunnable',
      reason: {
        code: 'agent-no-command',
        message: '该 Agent 没有配置可执行命令，无法启动运行',
      },
    };
  }
  return { mode: 'local', reason: null };
}

export function hasExecutorCapacity(agent: Pick<SelectableAgent, 'running' | 'maxConcurrentRuns'>): boolean {
  return agent.maxConcurrentRuns === null || agent.running < agent.maxConcurrentRuns;
}

/**
 * 评估单个执行者：能否接这条事项。
 *
 * `allowMode` 由调用方按「显式/标签/全部」语义算好传进来，避免这里再实现一遍标签规则。
 */
export function evaluateExecutor(
  agent: SelectableAgent,
  options: { teamId: string; allowMode: boolean },
): ExecutorEvaluation {
  const reasons: DispatchReason[] = [];
  const { mode, reason } = executorMode(agent);

  if (!agent.enabled) {
    reasons.push({ code: 'agent-disabled', message: 'Agent 已停用', agentId: agent.id });
  }
  if (!executorCanServeTeam(agent, options.teamId)) {
    reasons.push({ code: 'agent-team-mismatch', message: 'Agent 属于其他团队', agentId: agent.id });
  }
  if (!options.allowMode) {
    reasons.push({
      code: 'agent-mode-off',
      message: `自动处理模式 ${agent.autoProcessMode} 不允许领取这条事项`,
      agentId: agent.id,
    });
  }
  if (reason) {
    reasons.push({ ...reason, agentId: agent.id });
  }
  // 命令探测明确返回 missing 表示可执行文件不存在：这是「不能执行」的硬证据。
  if (mode === 'local' && agent.health === 'missing') {
    reasons.push({
      code: 'agent-runtime-missing',
      message: '最近一次命令探测未找到可执行文件（health=missing）',
      agentId: agent.id,
    });
  }
  if (!hasExecutorCapacity(agent)) {
    reasons.push({
      code: 'capacity-full',
      message: `并发已满（${agent.running}/${agent.maxConcurrentRuns}）`,
      agentId: agent.id,
    });
  }

  const unique = dedupeReasons(reasons);
  return {
    agent,
    eligible: unique.length === 0,
    mode,
    reasons: unique,
    score: {
      readiness: READINESS[agent.health] ?? 2,
      loadRatio: agent.running / (agent.maxConcurrentRuns ?? (agent.running + 1)),
      heartbeatAt: agent.lastHeartbeatAt ? Date.parse(agent.lastHeartbeatAt) || 0 : 0,
      createdAt: agent.createdAt,
    },
  };
}

export function executorCanServeTeam(agent: SelectableAgent, teamId: string | null): boolean {
  if (!agent.teamId) return !agent.additionalTeamIds?.length || Boolean(teamId && agent.additionalTeamIds.includes(teamId));
  return agent.teamId === teamId ||
    (executorMode(agent).mode === 'local' && Boolean(teamId && agent.additionalTeamIds?.includes(teamId)));
}

/** 能力可用、但负载/健康更差的执行者排在后面；同分时保持既有的 created_at 稳定顺序。 */
export function rankExecutors(evaluations: ExecutorEvaluation[]): ExecutorEvaluation[] {
  return [...evaluations].sort((a, b) => {
    if (a.score.readiness !== b.score.readiness) return a.score.readiness - b.score.readiness;
    if (a.score.loadRatio !== b.score.loadRatio) return a.score.loadRatio - b.score.loadRatio;
    if (a.score.heartbeatAt !== b.score.heartbeatAt)
      return b.score.heartbeatAt - a.score.heartbeatAt;
    if (a.score.createdAt !== b.score.createdAt)
      return a.score.createdAt.localeCompare(b.score.createdAt);
    return a.agent.id.localeCompare(b.agent.id);
  });
}

export function dedupeReasons(reasons: DispatchReason[]): DispatchReason[] {
  const seen = new Set<string>();
  const out: DispatchReason[] = [];
  for (const reason of reasons) {
    const key = `${reason.code}:${reason.agentId ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(reason);
  }
  return out;
}

export function parseJsonArray(text: string): string[] {
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

/**
 * TAN-11215：账号接力选路与执行者资格协同。
 *
 * `AccountRelayScheduler` 负责 Profile 生命周期、粘性、串行锁与唤醒；
 * 这里只做纯排序前的执行者过滤：dispatcher 已判定不可执行的 Agent（停用、无命令、
 * 容量已满等）对应的账号候选不进入接力顺序。顺序本身沿用 core 的
 * `orderRelayCandidates`（跨工具优先 / 同工具优先 / custom，API Key 最后兜底）。
 */
export interface RelayRouteProfile extends RelayCandidateProfile {
  agentId?: string;
  deviceId?: string;
}

export function planRelayRoute<T extends RelayRouteProfile>(input: {
  policy: { candidates: readonly string[]; orderingStrategy: RelayOrderingStrategy };
  profiles: readonly T[];
  currentProvider?: AccountProvider | null;
  excludeProfileId?: string | null;
  now?: Date | string | number;
  /** 来自 evaluateExecutor/去重后的不可用 Agent；其账号不参与本轮接力。 */
  unavailableAgentIds?: ReadonlySet<string>;
}): { ordered: T[]; skippedByExecutor: T[] } {
  const skippedByExecutor: T[] = [];
  const available: T[] = [];
  for (const profile of input.profiles) {
    if (profile.agentId && input.unavailableAgentIds?.has(profile.agentId)) {
      skippedByExecutor.push(profile);
    } else {
      available.push(profile);
    }
  }
  const orderedBase = orderRelayCandidates({
    policy: input.policy,
    profiles: available,
    currentProvider: input.currentProvider ?? null,
    excludeProfileId: input.excludeProfileId ?? null,
    now: input.now ?? Date.now(),
  });
  const byId = new Map(available.map((profile) => [profile.id, profile] as const));
  return {
    ordered: orderedBase
      .map((profile) => byId.get(profile.id))
      .filter((profile): profile is T => Boolean(profile)),
    skippedByExecutor,
  };
}
