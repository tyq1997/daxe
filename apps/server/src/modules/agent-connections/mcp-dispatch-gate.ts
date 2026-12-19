import type { McpPatrolReason, McpPatrolSnapshot } from './mcp-patrol.ts';
import { recoveryCanRepair, recoveryStopReason, type McpRecoveryService, type McpRecoveryState } from './mcp-recovery.ts';

/**
 * TAN-11173（M03）：派单前的 MCP 能力闸门。
 *
 * 自动轮巡、手动派单和 MCP 派单都调用这一份判断：
 * - 只校验任务明确声明的 MCP 工具，不因“这个 Agent 有 MCP”就拦普通任务；
 * - 可恢复故障先进入修复中并暂缓，不创建 run/job，恢复后用同一事项继续；
 * - 超出重试预算、凭据撤销/停用/需重新授权时进入阻塞，并给出下一步。
 */

export type McpDispatchGateStatus = 'allowed' | 'not_required' | 'repairing' | 'blocked';

export interface McpDispatchGateDecision {
  allowed: boolean;
  status: McpDispatchGateStatus;
  reason: McpPatrolReason | 'not_required' | 'tools_not_verified' | 'tool_missing' | 'retry_exhausted';
  message: string;
  nextStep: string;
  requiredTools: string[];
  missingTools: string[];
  nextRetryAt: string | null;
  attempts: number;
  maxAttempts: number;
  snapshot: {
    state: McpPatrolSnapshot['state'];
    reason: McpPatrolReason;
    toolCount: number | null;
    evidenceAt: string | null;
    evidenceSource: McpPatrolSnapshot['evidenceSource'];
    checkedAt: string | null;
  } | null;
}

export interface McpDispatchIssue {
  id: string;
  title: string | null;
  description: string | null;
}

export interface McpDispatchGateOptions {
  loadIssue: (issueId: string) => McpDispatchIssue | undefined;
  patrol: () => { snapshot: (agentId: string) => McpPatrolSnapshot | undefined } | undefined;
  recovery?: () => McpRecoveryService | undefined;
  now?: () => Date;
}

const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,200}$/;
const EXPLICIT_MARKER =
  /(?:<!--\s*daxe:mcp-tools\s*=\s*([^>]*?)\s*-->)|(?:required_mcp_tools\s*[:=]\s*([^\n]+))|(?:MCP\s*(?:工具|tools)\s*[:：]\s*([^\n]+))/gi;
const PREFIXED_TOOL = /\b(?:mcp__daxe__|mcp_daxe_|daxe_)([A-Za-z0-9_.:-]{1,200})/g;

/**
 * 从事项文本提取“本任务必需的 Daxe MCP 工具”。
 * 没有显式标记时返回空数组：普通任务、只提“MCP”但不依赖工具的任务不受影响。
 * 支持：
 * - `<!-- daxe:mcp-tools=search_issues,create_patrol_task -->`
 * - `required_mcp_tools: search_issues, list_agents`
 * - `MCP 工具：search_issues、list_agents`
 * - 正文中的 `mcp__daxe__claim_issue` / `mcp_daxe_claim_issue` / `daxe_claim_issue`
 */
export function requiredMcpToolsForTask(input: Pick<McpDispatchIssue, 'title' | 'description'>): string[] {
  const text = `${input.title ?? ''}\n${input.description ?? ''}`;
  const tools: string[] = [];
  const push = (value: string | undefined) => {
    if (!value) return;
    for (const raw of value.split(/[,，、\s;；]+/)) {
      const name = stripMcpToolPrefix(raw.trim());
      if (name && TOOL_NAME.test(name) && !tools.includes(name)) tools.push(name);
    }
  };
  for (const match of text.matchAll(EXPLICIT_MARKER)) push(match[1] ?? match[2] ?? match[3]);
  for (const match of text.matchAll(PREFIXED_TOOL)) push(match[1]);
  return tools;
}

export function stripMcpToolPrefix(value: string): string {
  return value
    .trim()
    .replace(/^mcp__daxe__/, '')
    .replace(/^mcp_daxe_/, '')
    .replace(/^daxe_/, '');
}

function missingTools(snapshot: McpPatrolSnapshot, required: readonly string[]): string[] {
  if (snapshot.clientTools.length === 0) return [...required];
  const available = new Set(snapshot.clientTools.map(stripMcpToolPrefix));
  return required.filter((tool) => !available.has(stripMcpToolPrefix(tool)));
}

function nextStepFor(reason: McpPatrolReason): string {
  switch (reason) {
    case 'credential_revoked':
    case 'credential_expired':
    case 'auth_failed':
    case 'scope_denied':
      return '请重新授权该智能体的 MCP 连接后再派单；Daxe 不会扩大团队或工具权限。';
    case 'config_disabled':
      return 'Daxe MCP 已被明确停用；请确认是否启用，Daxe 不会擅自覆盖。';
    case 'disabled':
      return '智能体已停用；请先启用或改用其他可用智能体。';
    case 'device_offline':
      return '远程设备离线；请恢复设备连接后再派单，本机不会改写远端配置。';
    case 'client_version_unsupported':
      return '请升级客户端并重新上报工具清单；不要自动安装或强制升级第三方包。';
    default:
      return '请重新加载客户端并回报工具清单，或在连接详情手动复查；普通会话不受影响。';
  }
}

function snapshotView(snapshot: McpPatrolSnapshot | undefined): McpDispatchGateDecision['snapshot'] {
  if (!snapshot) return null;
  return {
    state: snapshot.state,
    reason: snapshot.reason,
    toolCount: snapshot.toolCount,
    evidenceAt: snapshot.evidenceAt,
    evidenceSource: snapshot.evidenceSource,
    checkedAt: snapshot.checkedAt,
  };
}

export class McpDispatchGate {
  private readonly options: McpDispatchGateOptions;

  constructor(options: McpDispatchGateOptions) {
    this.options = options;
  }

  /**
   * 同步判断，适合派单的同步事务路径。修复动作只登记并在后台执行，
   * 本函数永远不等待网络/客户端。
   */
  check(issueId: string, agentId: string): McpDispatchGateDecision {
    const issue = this.options.loadIssue(issueId);
    const required = issue ? requiredMcpToolsForTask(issue) : [];
    if (required.length === 0) {
      return this.decision(true, 'not_required', 'not_required', '任务未声明必需的 Daxe MCP 工具', '', required, []);
    }
    const snapshot = this.options.patrol()?.snapshot(agentId);
    const recovery = this.options.recovery?.();
    const recoveryState = recovery?.state(agentId);
    const nowMs = this.now().getTime();

    // 健康证据优先：恢复过程中客户端已经回报新证据时立即放行，不再等待恢复状态。
    if (snapshot?.state === 'healthy') {
      const missing = missingTools(snapshot, required);
      if (snapshot.clientTools.length === 0) {
        return this.decision(false, 'blocked', 'tools_not_verified', '健康证据缺少工具清单，无法确认本任务必需的能力', '请让客户端回报 tools 清单后重新派单；不会以工具总数推断通过。', required, missing, recoveryState, snapshot);
      }
      if (missing.length > 0) {
        return this.decision(false, 'blocked', 'tool_missing', `客户端缺少本任务必需的 MCP 工具：${missing.join('、')}`, '请重载客户端并确认授权范围包含这些工具；Daxe 不会扩展工具权限。', required, missing, recoveryState, snapshot);
      }
      return this.decision(true, 'allowed', 'ok', `客户端已确认 ${required.length} 个必需工具可用`, '', required, [], recoveryState, snapshot);
    }

    // 撤销/停用/远程断线等终止原因不再交给自动恢复，避免无意义重试。
    if (snapshot && recoveryStopReason(snapshot.reason)) {
      return this.decision(false, 'blocked', snapshot.reason, snapshot.summary, nextStepFor(snapshot.reason), required, missingToolsOr(snapshot, required), recoveryState, snapshot);
    }

    // 修复中/等待客户端证据：先暂缓，不创建 run；到点后由恢复服务继续限次尝试。
    if (recoveryState?.status === 'repairing') {
      const retryAt = recoveryState.nextRetryAt ? Date.parse(recoveryState.nextRetryAt) : 0;
      if ((!retryAt || nowMs < retryAt) && recovery?.canRetry(agentId)) {
        return this.decision(false, 'repairing', 'repairing', recoveryState.message, recoveryState.nextStep, required, [], recoveryState, snapshot);
      }
      if (recovery?.canRetry(agentId)) {
        const next = recovery.request(agentId, 'dispatch');
        return this.decision(false, 'repairing', next.reason as McpPatrolReason, next.message, next.nextStep, required, [], next, snapshot);
      }
      return this.decision(false, 'blocked', 'retry_exhausted', '自动恢复已达重试上限', recoveryState.nextStep, required, missingToolsOr(snapshot, required), recoveryState, snapshot);
    }
    if (recoveryState?.status === 'awaiting_evidence') {
      const retryAt = recoveryState.nextRetryAt ? Date.parse(recoveryState.nextRetryAt) : 0;
      if (!retryAt || nowMs < retryAt) {
        return this.decision(false, 'repairing', recoveryState.reason as McpPatrolReason, recoveryState.message, recoveryState.nextStep, required, missingToolsOr(snapshot, required), recoveryState, snapshot);
      }
      if (recovery?.canRetry(agentId)) {
        const next = recovery.request(agentId, 'dispatch');
        return this.decision(false, 'repairing', next.reason as McpPatrolReason, next.message, next.nextStep, required, missingToolsOr(snapshot, required), next, snapshot);
      }
      return this.decision(false, 'blocked', 'retry_exhausted', '受管配置已修正，但等待客户端新证据超时', nextStepFor(snapshot?.reason ?? 'no_client_evidence'), required, missingToolsOr(snapshot, required), recoveryState, snapshot);
    }
    if (recoveryState?.status === 'blocked') {
      return this.decision(false, 'blocked', recoveryState.reason as McpPatrolReason, recoveryState.message, recoveryState.nextStep, required, missingToolsOr(snapshot, required), recoveryState, snapshot);
    }

    // 可恢复故障与“尚未验证”：先登记修复并暂缓；是否继续由限次预算决定。
    if (!snapshot || recoveryCanRepair(snapshot.reason) || snapshot.state === 'awaiting_reload') {
      const next = recovery?.request(agentId, 'dispatch');
      if (next) {
        return this.decision(
          false,
          next.status === 'blocked' ? 'blocked' : 'repairing',
          next.reason as McpPatrolReason,
          next.message,
          next.nextStep,
          required,
          missingToolsOr(snapshot, required),
          next,
          snapshot,
        );
      }
      return this.decision(false, 'blocked', snapshot?.reason ?? 'no_client_evidence', '缺少可用的自动恢复能力，暂不派发依赖 MCP 的任务', nextStepFor(snapshot?.reason ?? 'no_client_evidence'), required, missingToolsOr(snapshot, required), recoveryState, snapshot);
    }

    return this.decision(false, 'blocked', snapshot.reason, snapshot.summary, nextStepFor(snapshot.reason), required, missingToolsOr(snapshot, required), recoveryState, snapshot);
  }

  private decision(
    allowed: boolean,
    status: McpDispatchGateStatus,
    reason: McpDispatchGateDecision['reason'],
    message: string,
    nextStep: string,
    requiredTools: string[],
    missing: string[],
    recoveryState?: McpRecoveryState,
    snapshot?: McpPatrolSnapshot,
  ): McpDispatchGateDecision {
    return {
      allowed,
      status,
      reason,
      message,
      nextStep,
      requiredTools: [...requiredTools],
      missingTools: [...missing],
      nextRetryAt: recoveryState?.nextRetryAt ?? snapshot?.nextRetryAt ?? null,
      attempts: recoveryState?.attempts ?? 0,
      maxAttempts: recoveryState?.maxAttempts ?? 3,
      snapshot: snapshotView(snapshot),
    };
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }
}

function missingToolsOr(snapshot: McpPatrolSnapshot | undefined, required: readonly string[]): string[] {
  return snapshot ? missingTools(snapshot, required) : [...required];
}
