/**
 * TAN-11028：调度 Agent 的 MCP 工具。
 *
 * 四个动作类工具与计划工具都只调用 DispatchPlanService / IssueService，
 * 不在这里写 SQL 变更，也不接受「假装成功」的返回值：
 * - plan_issue_dispatch / apply_dispatch_plan：按目标分析并应用增删改查；
 * - archive_issue / restore_issue：移除默认走归档，可恢复；
 * - delete_issue_permanently：永久删除，必须显式确认且具备 issue.delete 权限。
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import { UpdateIssueSchema } from '../issues/schemas.ts';
import { IssueService } from '../issues/service.ts';
import type { McpIdentity } from '../mcp-auth/service.ts';
import { DispatchPlanService } from '../dispatch-plan/service.ts';
import { DispatchPlanInputSchema } from '../dispatch-plan/schemas.ts';
import { assertResource, resolveIssue, resolveTeam, type BusinessToolGuard } from './business-tools.ts';

const Id = z.string().trim().min(1).max(128);
const TeamRef = z.string().trim().min(1).max(128);

export interface DispatchPlanToolDeps {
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

/** 解析外部 ID → 资源级授权。dryRun=true 时只做解析与鉴权，不写库。 */
function requireTarget(
  handle: DbHandle,
  identity: McpIdentity,
  input: { id: string; teamId?: string },
  action: 'read' | 'write' | 'delete',
): { id: string; identifier: string; teamId: string } {
  const explicitTeam = input.teamId ? resolveTeam(handle, identity, input.teamId) : undefined;
  const row = resolveIssue(handle, input.id, explicitTeam);
  const teamId = assertResource(handle, identity, input, 'issue', row.id, action, row.teamId);
  return { id: row.id, identifier: row.identifier, teamId };
}

export function registerDispatchPlanTools(server: McpServer, deps: DispatchPlanToolDeps): string[] {
  const names: string[] = [];

  const register = <T>(
    name: string,
    description: string,
    schema: z.ZodType<T>,
    annotations: { readOnlyHint: boolean; destructiveHint: boolean },
    run: (input: T, handle: DbHandle, identity: McpIdentity) => Promise<unknown> | unknown,
    /** 幂等回放时的只读复核：只重新鉴权，绝不触发写入。 */
    recheck: (input: T, handle: DbHandle, identity: McpIdentity) => void,
  ): void => {
    names.push(name);
    server.registerTool(name, { description, inputSchema: schema, annotations }, async (rawArgs) => {
      const result = await deps.guard(name, rawArgs as Record<string, unknown>, async () => {
        const parsed = schema.parse(rawArgs);
        return run(parsed, deps.db(), deps.identity());
      }, () => {
        recheck(schema.parse(rawArgs), deps.db(), deps.identity());
      });
      if (result && typeof result === 'object' && (result as { isError?: unknown }).isError === true) {
        return result as ToolTextResult;
      }
      return text((result ?? {}) as Record<string, unknown>);
    });
  };

  const readPlan = (handle: DbHandle, identity: McpIdentity, planId: string, teamRef?: string) => {
    const plan = new DispatchPlanService(handle).get(planId);
    const teamId = resolveTeam(handle, identity, teamRef ?? plan.teamId);
    if (teamId !== plan.teamId) throw appError('NOT_FOUND', '计划不属于该团队');
    return plan;
  };

  register(
    'plan_issue_dispatch',
    '按目标分析团队事项：筛出可执行项并给出依据（阻塞/重复/已完成/在途），可同时提交创建/修改/归档/恢复/删除意图。同一输入重复调用回放同一计划，不会重复建单。',
    DispatchPlanInputSchema,
    { readOnlyHint: false, destructiveHint: false },
    (input, handle, identity) => {
      const teamId = resolveTeam(handle, identity, input.teamId);
      return new DispatchPlanService(handle).plan({ ...input, teamId }, { type: identity.kind, id: identity.id });
    },
    (input, handle, identity) => {
      resolveTeam(handle, identity, input.teamId);
    },
  );

  register(
    'get_dispatch_plan',
    '读取调度计划：分析依据、预校验结果与应用结果',
    z.strictObject({ planId: Id, teamId: TeamRef.optional() }),
    { readOnlyHint: true, destructiveHint: false },
    (input, handle, identity) => readPlan(handle, identity, input.planId, input.teamId),
    (input, handle, identity) => readPlan(handle, identity, input.planId, input.teamId),
  );

  register(
    'apply_dispatch_plan',
    '应用调度计划：逐项执行创建/修改/归档/恢复/删除并返回结果。版本冲突的操作不写入，重算计划后再应用；永久删除还需 permissions.permanentDelete=true。',
    z.strictObject({
      planId: Id,
      teamId: TeamRef.optional(),
      permissions: z.strictObject({ permanentDelete: z.boolean().optional() }).optional(),
    }),
    { readOnlyHint: false, destructiveHint: true },
    (input, handle, identity) => {
      const plan = readPlan(handle, identity, input.planId, input.teamId);
      return new DispatchPlanService(handle).apply(
        plan.id,
        { type: identity.kind, id: identity.id },
        input.permissions,
      );
    },
    (input, handle, identity) => {
      readPlan(handle, identity, input.planId, input.teamId);
    },
  );

  register(
    'archive_issue',
    '归档事项（可恢复）。这是默认的「移除」方式；不带 version 时按当前版本执行。',
    z.strictObject({ id: Id, teamId: TeamRef.optional(), version: z.number().int().min(1).optional() }),
    { readOnlyHint: false, destructiveHint: false },
    (input, handle, identity) => {
      const target = requireTarget(handle, identity, input, 'write');
      const current = handle.sqlite
        .prepare('SELECT version, archived_at AS archivedAt FROM issues WHERE id = ?')
        .get(target.id) as { version: number; archivedAt: string | null };
      if (current.archivedAt !== null) {
        return { id: target.id, identifier: target.identifier, archived: true, changed: false, version: current.version };
      }
      const updated = new IssueService(handle).update(
        target.id,
        UpdateIssueSchema.parse({ version: input.version ?? current.version, archived: true }),
        { type: identity.kind, id: identity.id },
      );
      return {
        id: updated.id,
        identifier: updated.identifier,
        archived: updated.archivedAt !== null,
        changed: true,
        version: updated.version,
      };
    },
    (input, handle, identity) => {
      requireTarget(handle, identity, input, 'write');
    },
  );

  register(
    'restore_issue',
    '恢复已归档事项（撤销 archive_issue）',
    z.strictObject({ id: Id, teamId: TeamRef.optional(), version: z.number().int().min(1).optional() }),
    { readOnlyHint: false, destructiveHint: false },
    (input, handle, identity) => {
      const target = requireTarget(handle, identity, input, 'write');
      const current = handle.sqlite
        .prepare('SELECT version, archived_at AS archivedAt FROM issues WHERE id = ?')
        .get(target.id) as { version: number; archivedAt: string | null };
      if (current.archivedAt === null) {
        return { id: target.id, identifier: target.identifier, archived: false, changed: false, version: current.version };
      }
      const updated = new IssueService(handle).update(
        target.id,
        UpdateIssueSchema.parse({ version: input.version ?? current.version, archived: false }),
        { type: identity.kind, id: identity.id },
      );
      return {
        id: updated.id,
        identifier: updated.identifier,
        archived: updated.archivedAt !== null,
        changed: true,
        version: updated.version,
      };
    },
    (input, handle, identity) => {
      requireTarget(handle, identity, input, 'write');
    },
  );

  register(
    'delete_issue_permanently',
    '永久删除事项（不可恢复）。必须 confirmPermanentDelete=true 且凭据具备 issue.delete 权限；普通移除请用 archive_issue。',
    z.strictObject({
      id: Id,
      teamId: TeamRef.optional(),
      version: z.number().int().min(1).optional(),
      confirmPermanentDelete: z.literal(true),
    }),
    { readOnlyHint: false, destructiveHint: true },
    (input, handle, identity) => {
      const target = requireTarget(handle, identity, input, 'delete');
      if (input.version !== undefined) {
        const current = handle.sqlite.prepare('SELECT version FROM issues WHERE id = ?').get(target.id) as
          | { version: number }
          | undefined;
        if (!current) throw appError('NOT_FOUND', `事项不存在：${input.id}`);
        if (current.version !== input.version) {
          throw appError('CONFLICT', '版本冲突，请基于最新版本重试', {
            expectedVersion: current.version,
            providedVersion: input.version,
          });
        }
      }
      new IssueService(handle).remove(target.id, { type: identity.kind, id: identity.id });
      return { id: target.id, identifier: target.identifier, deleted: true };
    },
    (input, handle, identity) => {
      requireTarget(handle, identity, input, 'delete');
    },
  );

  return names;
}
