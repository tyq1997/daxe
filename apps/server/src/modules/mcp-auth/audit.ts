/**
 * TAN-10998：MCP 调用审计。只记录操作者、团队、工具、结果与最小上下文；
 * 凭据与知识库原文一律不落库（白名单字段 + 二次脱敏）。
 */
import { randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';
import { redactSecrets } from '../secrets/crypto.ts';
import type { McpIdentity } from './service.ts';

export type McpAuditOutcome = 'allowed' | 'denied' | 'error';

export interface McpCallAuditInput {
  identity: McpIdentity | null;
  method: string;
  tool?: string;
  outcome: McpAuditOutcome;
  statusCode: number;
  errorCode?: string;
  requestId?: string;
  detail?: Record<string, unknown>;
}

export interface McpCallAuditView {
  id: string;
  createdAt: string;
  actorType: string;
  actorId: string;
  credentialId: string;
  authMethod: string;
  teamId: string;
  tool: string;
  method: string;
  outcome: McpAuditOutcome;
  statusCode: number;
  errorCode: string;
  requestId: string;
  detail: Record<string, unknown>;
}

const SAFE_DETAIL_KEYS = new Set([
  'teamId', 'projectId', 'agentId', 'issueId', 'tool', 'reason', 'code', 'credentialId', 'identifier', 'id',
  'count', 'result', 'status', 'binding', 'scopes', 'teamIds', 'requestId', 'mode', 'replay',
]);
const TOKEN = /(?:daxe_(?:mcp|agent|local)_[A-Za-z0-9_-]{20,}|lin_api_[A-Za-z0-9_-]{8,})/g;

function safeText(value: string): string {
  return redactSecrets(value).replace(TOKEN, '[REDACTED]').slice(0, 300);
}

/** 白名单之外一律丢弃，避免决策详情夹带知识库原文或请求参数。 */
export function sanitizeAuditDetail(detail: Record<string, unknown> = {}): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(detail)) {
    if (!SAFE_DETAIL_KEYS.has(key)) continue;
    if (typeof value === 'string') clean[key] = safeText(value);
    else if (typeof value === 'number' || typeof value === 'boolean') clean[key] = value;
    else if (Array.isArray(value)) {
      clean[key] = value.filter((item): item is string | number => typeof item === 'string' || typeof item === 'number')
        .slice(0, 50)
        .map((item) => (typeof item === 'string' ? safeText(item) : item));
    }
  }
  return clean;
}

export function writeMcpAudit(handle: DbHandle, input: McpCallAuditInput): McpCallAuditView {
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  const identity = input.identity;
  const detail = sanitizeAuditDetail(input.detail);
  const tool = input.tool ?? '';
  const teamId = typeof detail['teamId'] === 'string' ? detail['teamId'] : '';
  const workerTeamId = identity?.kind === 'agent' && identity.authMethod === 'worker_key'
    && identity.teamIds.length === 1 ? identity.teamIds[0] : null;
  handle.sqlite
    .prepare(
      `INSERT INTO mcp_call_audit
        (id, created_at, actor_type, actor_id, credential_id, auth_method, team_id, tool, method,
         outcome, status_code, error_code, request_id, detail_json, worker_team_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      createdAt,
      identity?.kind ?? 'anonymous',
      identity?.id ?? 'anonymous',
      identity?.credentialId ?? '',
      identity?.authMethod ?? 'none',
      teamId,
      tool,
      input.method,
      input.outcome,
      input.statusCode,
      safeText(input.errorCode ?? ''),
      safeText(input.requestId ?? ''),
      JSON.stringify(detail),
      workerTeamId ?? null,
    );
  return {
    id,
    createdAt,
    actorType: identity?.kind ?? 'anonymous',
    actorId: identity?.id ?? 'anonymous',
    credentialId: identity?.credentialId ?? '',
    authMethod: identity?.authMethod ?? 'none',
    teamId,
    tool,
    method: input.method,
    outcome: input.outcome,
    statusCode: input.statusCode,
    errorCode: safeText(input.errorCode ?? ''),
    requestId: safeText(input.requestId ?? ''),
    detail,
  };
}

export interface McpAuditQuery {
  actorId?: string;
  teamId?: string;
  /** Verified worker identity at call time, independent of the team's ID in the tool arguments. */
  workerTeamId?: string;
  limit?: number;
}

export function listMcpAudit(handle: DbHandle, query: McpAuditQuery = {}): McpCallAuditView[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (query.actorId) {
    where.push('actor_id = ?');
    params.push(query.actorId);
  }
  if (query.teamId) {
    where.push('team_id = ?');
    params.push(query.teamId);
  }
  if (query.workerTeamId) {
    where.push("worker_team_id = ? AND actor_type = 'agent' AND auth_method = 'worker_key'");
    params.push(query.workerTeamId);
  }
  const limit = Math.min(Math.max(query.limit ?? 100, 1), 500);
  const rows = handle.sqlite
    .prepare(`SELECT * FROM mcp_call_audit${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`)
    .all(...params, limit) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    id: String(row['id']),
    createdAt: String(row['created_at']),
    actorType: String(row['actor_type']),
    actorId: String(row['actor_id']),
    credentialId: String(row['credential_id'] ?? ''),
    authMethod: String(row['auth_method']),
    teamId: String(row['team_id'] ?? ''),
    tool: String(row['tool'] ?? ''),
    method: String(row['method']),
    outcome: String(row['outcome']) as McpAuditOutcome,
    statusCode: Number(row['status_code']),
    errorCode: String(row['error_code'] ?? ''),
    requestId: String(row['request_id'] ?? ''),
    detail: JSON.parse(String(row['detail_json'] ?? '{}')) as Record<string, unknown>,
  }));
}
