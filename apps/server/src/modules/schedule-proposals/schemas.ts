/** TAN-11077：周期快照变更/派单提案的结构化输入与输出。 */
import { z } from 'zod';
import { DispatchOperationSchema } from '../dispatch-plan/schemas.ts';

export const SCHEDULE_PROPOSAL_REASONS = [
  'timeout',
  'incomplete_output',
  'producer_error',
  'paused',
  'no_changes',
  'blocked',
] as const;
export type ScheduleProposalReason = (typeof SCHEDULE_PROPOSAL_REASONS)[number];

export const SCHEDULE_PROPOSAL_STATES = [
  'pending',
  'applied',
  'partially_applied',
  'rejected',
  'failed',
  'no_op',
] as const;
export type ScheduleProposalState = (typeof SCHEDULE_PROPOSAL_STATES)[number];

/** 调度 Agent 的结构化输出：只允许真实存在的 CRUD/派单操作，不允许自由文本指令。 */
export const ScheduleProposalOutputSchema = z.strictObject({
  operations: z.array(DispatchOperationSchema).max(50).optional(),
  note: z.string().max(2000).optional(),
});
export type ScheduleProposalOutput = z.infer<typeof ScheduleProposalOutputSchema>;

export const GenerateProposalSchema = z.strictObject({
  scope: z.enum(['team', 'project']),
  refId: z.string().trim().min(1),
  /** true = 只试运行并返回预览，不落提案/计划、不写事项。 */
  dryRun: z.boolean().optional(),
});
export type GenerateProposalInput = z.infer<typeof GenerateProposalSchema>;

export const DecideProposalSchema = z.strictObject({
  decision: z.enum(['approve', 'reject']),
  note: z.string().trim().max(500).optional(),
});
export type DecideProposalInput = z.infer<typeof DecideProposalSchema>;
