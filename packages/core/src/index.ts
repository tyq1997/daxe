import { z } from 'zod';
import { PROTOCOL_VERSION, type HealthResponse } from '@daex/protocol';

export * from './domain/common.ts';
export * from './domain/issue.ts';
export * from './domain/issue-template.ts';
export * from './domain/project.ts';
export * from './domain/chat-command.ts';
export * from './domain/comment.ts';
export * from './domain/user.ts';
export * from './domain/account-relay.ts';
export * from './agent/index.ts';
export * from './agent/faults.ts';
export * from './agent/codex-cli.ts';
export * from './agent/dsh-cli.ts';
export * from './agent/antigravity-cli.ts';
export * from './agent/superagent.ts';
export * from './provider/index.ts';
export * from './kb/index.ts';
export * from './sync/index.ts';

import { IssueSchema } from './domain/issue.ts';
import { ProjectSchema, MilestoneSchema, CycleSchema, LabelSchema, TeamSchema } from './domain/project.ts';
import { CommentSchema, ActivitySchema, RelationSchema } from './domain/comment.ts';
import { UserSchema } from './domain/user.ts';
import { AccountProfileSchema, RelayPolicySchema } from './domain/account-relay.ts';
import { AgentSchema, RunSchema, RunEventSchema, ApprovalSchema } from './agent/index.ts';
import { ProviderSchema, ModelSchema, ApiKeySchema } from './provider/index.ts';

export interface HealthOptions {
  service: string;
  version?: string;
}

/** 构造统一的健康检查响应，server/worker 共用，避免各端字段漂移。 */
export function buildHealth(options: HealthOptions): HealthResponse {
  return {
    ok: true,
    service: options.service,
    version: options.version ?? PROTOCOL_VERSION,
  };
}

/** 轻量断言工具：给后续 agent 编排用的"前置条件"校验。 */
export function assertNonEmpty(value: string, field: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`${field} 不能为空`);
  }
  return trimmed;
}

/** 所有对外 schema 的注册表：用于生成 JSON Schema、OpenAPI 与 DB 迁移。 */
export const schemas = {
  issue: IssueSchema,
  project: ProjectSchema,
  milestone: MilestoneSchema,
  cycle: CycleSchema,
  label: LabelSchema,
  team: TeamSchema,
  comment: CommentSchema,
  activity: ActivitySchema,
  relation: RelationSchema,
  user: UserSchema,
  agent: AgentSchema,
  run: RunSchema,
  runEvent: RunEventSchema,
  approval: ApprovalSchema,
  provider: ProviderSchema,
  model: ModelSchema,
  apiKey: ApiKeySchema,
  accountProfile: AccountProfileSchema,
  relayPolicy: RelayPolicySchema,
} as const;

export type SchemaName = keyof typeof schemas;

/** 导出 JSON Schema（draft 2020-12），供 API 文档与前端表单生成使用。 */
export function toJsonSchemas(): Record<SchemaName, Record<string, unknown>> {
  const out = {} as Record<SchemaName, Record<string, unknown>>;
  for (const [name, schema] of Object.entries(schemas) as [SchemaName, z.ZodType][]) {
    out[name] = z.toJSONSchema(schema) as Record<string, unknown>;
  }
  return out;
}

export * from './provider/registry.ts';
