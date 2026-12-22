import { z } from 'zod';
import { PHASES } from './contracts.ts';

const Id = z.string().trim().min(1).max(160);
const Text = (max: number) => z.string().max(max);

/**
 * AND-21：PC → 云端的执行回传。
 *
 * 只携带手机/管理端可见的最终状态：实际角色、会话、事项阶段、阻塞与返修计数，
 * 以及已经脱敏的轮巡日志。工具原始输入输出留在本机，不进入回传。
 */
export const PatrolReportRole = z.object({
  role: z.enum(['dispatch', 'executor', 'reviewer', 'escalation', 'active']),
  agentId: Id,
  agentName: Text(200).optional(),
  model: Text(160).optional(),
  effort: Text(80).optional(),
  permission: Text(40).optional(),
  issueId: Id.optional(),
  sessionId: Id.optional(),
  phase: z.enum(PHASES).optional(),
  startedAt: Text(64).optional(),
  active: z.boolean().optional(),
}).strict();

/**
 * 任务投影沿用 `taskSummary` 的字段；用 passthrough 兼容后续新增的只读字段，
 * 但核心身份、阶段和返修计数必须存在，避免手机收到无法定位的脏任务。
 */
export const PatrolReportTask = z.object({
  issueId: Id,
  identifier: Text(64),
  title: Text(500),
  projectId: Id,
  projectName: Text(200),
  phase: z.enum(PHASES),
  repairs: z.number().int().min(0),
  active: z.boolean().optional(),
  remotePending: z.boolean().optional(),
  agentId: Id.nullable().optional(),
  agentName: Text(200).nullable().optional(),
  model: Text(160).nullable().optional(),
  effort: Text(80).nullable().optional(),
  sessionId: Id.nullable().optional(),
  startedAt: z.string().max(64).nullable().optional(),
  blocker: z.unknown().optional(),
  recovery: z.unknown().optional(),
  trace: z.unknown().optional(),
  lease: z.unknown().optional(),
  queued: z.boolean().optional(),
}).passthrough();

export const PatrolReportLog = z.object({
  id: z.number().int().min(0),
  projectId: Id.nullable().optional(),
  issueId: Id.nullable().optional(),
  action: z.string().trim().min(1).max(200),
  detail: z.string().max(8000),
  createdAt: z.string().min(1).max(64),
}).strict();

export const PatrolReportSchema = z.object({
  patrolId: Id.optional(),
  generatedAt: z.string().min(1).max(64).optional(),
  state: z.enum(['unconfigured', 'paused', 'waiting_computer', 'starting', 'running']).optional(),
  nextAt: z.number().int().nullable().optional(),
  roles: z.array(PatrolReportRole).max(200).default([]),
  tasks: z.array(PatrolReportTask).max(2000).default([]),
  sessions: z.array(z.object({
    issueId: Id,
    identifier: Text(64),
    agentId: Id,
    agentName: Text(200).optional(),
    model: Text(160).optional(),
    effort: Text(80).optional(),
    sessionId: Id,
    phase: z.enum(PHASES),
    startedAt: Text(64).optional(),
    active: z.boolean().optional(),
  }).strict()).max(2000).default([]),
  logs: z.array(PatrolReportLog).max(500).default([]),
  logCursor: z.number().int().min(0).optional(),
}).strict();

export type PatrolReportInput = z.infer<typeof PatrolReportSchema>;
export type PatrolReportRoleView = z.infer<typeof PatrolReportRole>;
export type PatrolReportTaskView = z.infer<typeof PatrolReportTask>;
export type PatrolReportLogView = z.infer<typeof PatrolReportLog>;

/** 回传给云端的报告；`deviceId` 由服务端从配对身份推导，绝不信任请求体。 */
export type PatrolReport = PatrolReportInput & { deviceId: string };
