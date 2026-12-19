/**
 * TAN-11075：事项审批工具（通过/驳回）。
 *
 * 复用 IssueService.update 的状态流转与 activities 记录，不新增审批状态机；
 * 目标状态来自团队 workflow_states 规则，显式 targetState 仍需通过服务校验。
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import { IssueStateKeySchema, UpdateIssueSchema } from '../issues/schemas.ts';
import { IssueService } from '../issues/service.ts';
import type { McpIdentity } from '../mcp-auth/service.ts';
import { createTeamStateRules } from '../workflow-states/resolver.ts';
import { assertResource, resolveIssue, resolveTeam, type BusinessToolGuard } from './business-tools.ts';

const Id = z.string().trim().min(1).max(128);
const TeamRef = z.string().trim().min(1).max(128);

export interface IssueApprovalToolDeps {
  db: () => DbHandle;
  identity: () => McpIdentity;
  guard: BusinessToolGuard;
}

interface ToolTextResult {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

const text = (payload: Record<string, unknown>): ToolTextResult => ({
  structuredContent: payload,
  content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
});

interface ApprovalInput {
  id: string;
  teamId?: string;
  decision: 'approved' | 'rejected';
  targetState?: string;
  version?: number;
}

/** 先解析外部 ID 与团队，再用内部 ID 做资源级授权（dryRun 时不写库）。 */
function requireTarget(handle: DbHandle, identity: McpIdentity, input: ApprovalInput, dryRun: boolean) {
  const explicitTeam = input.teamId ? resolveTeam(handle, identity, input.teamId) : undefined;
  const issue = resolveIssue(handle, input.id, explicitTeam);
  const teamId = assertResource(handle, identity, input, 'issue', issue.id, 'write', issue.teamId);
  if (dryRun) return { id: issue.id, identifier: issue.identifier, teamId, version: 0, state: '' };
  const current = handle.sqlite
    .prepare('SELECT version, state, archived_at AS archivedAt FROM issues WHERE id = ?')
    .get(issue.id) as { version: number; state: string; archivedAt: string | null } | undefined;
  if (!current) throw appError('NOT_FOUND', `事项不存在：${input.id}`);
  if (current.archivedAt !== null) throw appError('CONFLICT', '已归档事项不能审批，请先恢复');
  if (input.version !== undefined && input.version !== current.version) {
    throw appError('CONFLICT', '版本冲突，请基于最新版本审批', {
      expectedVersion: current.version,
      providedVersion: input.version,
    });
  }
  return { id: issue.id, identifier: issue.identifier, teamId, version: current.version, state: current.state };
}

function resolveTargetState(handle: DbHandle, input: ApprovalInput, teamId: string): string {
  if (input.targetState) return input.targetState;
  const rules = createTeamStateRules(handle);
  const state = input.decision === 'approved'
    ? rules.terminalKeys(teamId)[0] ?? 'done'
    : rules.claimKeys(teamId)[0] ?? 'todo';
  if (!state) throw appError('VALIDATION_ERROR', '团队未配置可用的审批目标状态');
  return state;
}

export function registerIssueApprovalTools(server: McpServer, deps: IssueApprovalToolDeps): string[] {
  const schema = z.strictObject({
    id: Id,
    teamId: TeamRef.optional(),
    decision: z.enum(['approved', 'rejected']),
    targetState: IssueStateKeySchema.optional(),
    version: z.number().int().min(1).optional(),
  });
  server.registerTool('approve_issue', {
    title: '审批事项',
    description: '对事项做通过/驳回审批：通过推进到团队终态（默认 done），驳回到可认领状态（默认 todo）。需要 issue:approve 作用域与 issue.triage 权限。',
    inputSchema: schema,
    annotations: { readOnlyHint: false, destructiveHint: false },
  }, async (rawArgs) => {
    const result = await deps.guard('approve_issue', rawArgs as Record<string, unknown>, async () => {
      const input = schema.parse(rawArgs);
      const handle = deps.db();
      const target = requireTarget(handle, deps.identity(), input, false);
      const state = resolveTargetState(handle, input, target.teamId);
      const updated = new IssueService(handle).update(
        target.id,
        UpdateIssueSchema.parse({ version: target.version, state }),
        { type: deps.identity().kind, id: deps.identity().id },
      );
      return {
        id: updated.id,
        identifier: updated.identifier,
        decision: input.decision,
        state: updated.state,
        fromState: target.state,
        version: updated.version,
      };
    }, () => {
      requireTarget(deps.db(), deps.identity(), schema.parse(rawArgs), true);
    });
    if (result && typeof result === 'object' && (result as { isError?: unknown }).isError === true) {
      return result as ToolTextResult;
    }
    return text((result ?? {}) as Record<string, unknown>);
  });
  return ['approve_issue'];
}
