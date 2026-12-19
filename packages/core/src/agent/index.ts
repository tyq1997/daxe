import { z } from 'zod';
import { IdSchema, TimestampSchema } from '../domain/common.ts';
import { AssigneeSchema } from '../domain/issue.ts';

export * from './platforms.ts';
export * from './runtime-access.ts';
export * from './coze.ts';
export * from './doubao.ts';
export * from './openclaw-platform.ts';

export const CapabilitySchema = z.object({
  key: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/, 'capability key 用小写点分，如 code.review'),
  name: z.string().min(1).max(120),
  description: z.string().max(1000).optional(),
});
export type Capability = z.infer<typeof CapabilitySchema>;

export const AgentStatusSchema = z.enum(['online', 'busy', 'offline', 'disabled']);
export type AgentStatus = z.infer<typeof AgentStatusSchema>;

export const AgentSchema = z.object({
  id: IdSchema,
  name: z.string().min(1).max(120),
  description: z.string().max(2000).optional(),
  status: AgentStatusSchema.default('offline'),
  capabilities: z.array(CapabilitySchema).default([]),
  /** 该 agent 允许执行的仓库/项目范围，空数组表示未限定（由上层策略决定）。 */
  scopeProjectIds: z.array(IdSchema).default([]),
  maxConcurrentRuns: z.number().int().min(1).max(16).nullable().default(null),
  modelRef: z.string().max(128).optional(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});
export type Agent = z.infer<typeof AgentSchema>;

export const RunStatusSchema = z.enum([
  'queued',
  'running',
  'succeeded',
  'failed',
  'canceled',
  'awaiting_approval',
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const RunSchema = z.object({
  id: IdSchema,
  agentId: IdSchema,
  issueId: IdSchema.nullable().default(null),
  status: RunStatusSchema,
  startedAt: TimestampSchema.nullable().default(null),
  finishedAt: TimestampSchema.nullable().default(null),
  /** 失败原因只存结构化 code + 摘要，完整日志另存。 */
  errorCode: z.string().max(64).nullable().default(null),
  errorMessage: z.string().max(2000).nullable().default(null),
  inputTokens: z.number().int().min(0).default(0),
  outputTokens: z.number().int().min(0).default(0),
  costMicroYuan: z.number().int().min(0).default(0),
  createdAt: TimestampSchema,
});
export type Run = z.infer<typeof RunSchema>;

export const RunEventTypeSchema = z.enum([
  'run.queued',
  'run.started',
  'run.delta',
  'run.tool_call',
  'run.tool_result',
  'run.approval_required',
  'run.finished',
  'run.failed',
]);
export type RunEventType = z.infer<typeof RunEventTypeSchema>;

export const RunEventSchema = z.object({
  id: IdSchema,
  runId: IdSchema,
  seq: z.number().int().min(0),
  type: RunEventTypeSchema,
  payload: z.record(z.string(), z.unknown()).default({}),
  createdAt: TimestampSchema,
});
export type RunEvent = z.infer<typeof RunEventSchema>;

export const ApprovalStatusSchema = z.enum(['pending', 'approved', 'rejected', 'expired']);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const ApprovalSchema = z.object({
  id: IdSchema,
  runId: IdSchema,
  requestedBy: AssigneeSchema,
  status: ApprovalStatusSchema.default('pending'),
  reason: z.string().max(2000),
  decidedBy: AssigneeSchema.nullable().default(null),
  decidedAt: TimestampSchema.nullable().default(null),
  decisionNote: z.string().max(2000).nullable().default(null),
  createdAt: TimestampSchema,
});
export type Approval = z.infer<typeof ApprovalSchema>;
