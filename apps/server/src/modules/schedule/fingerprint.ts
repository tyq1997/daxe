import { createHash } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';

export interface IssueContentVersion {
  version: number;
  hash: string;
}

export interface WorkerClaimReceipt extends IssueContentVersion {
  /** 实际发给 Worker 的载荷指纹；领取后不再可变。 */
  payloadHash: string;
}

export interface WorkerClaimPayload {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  projectId: string | null;
  labels: Array<{ id: string; name: string }>;
  scheduleGoal?: string;
}

/**
 * 调度交付使用的内容指纹。
 *
 * 与 schedule_snapshots 的内容哈希算法保持唯一实现：Worker 领取时把当时的
 * version/hash 写进 schedule_dispatches，调度器确认时重新计算并严格比对，
 * 避免领取后发生修改的旧 run 被当成新版本已交付。
 */
export function issueContentVersion(
  sqlite: DbHandle['sqlite'],
  issue: { id: string; state: string; version: number },
): IssueContentVersion {
  const labels = (sqlite.prepare('SELECT label_id FROM issue_labels WHERE issue_id = ? ORDER BY label_id')
    .all(issue.id) as Array<{ label_id: string }>)
    .map((row) => row.label_id).join(',');
  const relations = (sqlite.prepare(
    'SELECT type, related_issue_id FROM issue_relations WHERE issue_id = ? AND deleted_at IS NULL ORDER BY type, related_issue_id',
  ).all(issue.id) as Array<{ type: string; related_issue_id: string }>)
    .map((row) => `${row.type}:${row.related_issue_id}`).join(',');
  const activity = sqlite.prepare(
    'SELECT id, created_at FROM activities WHERE issue_id = ? ORDER BY created_at DESC LIMIT 1',
  ).get(issue.id) as { id: string; created_at: string } | undefined;
  const content = [issue.state, issue.version, labels, relations, activity?.id ?? '', activity?.created_at ?? ''].join('|');
  return {
    version: issue.version,
    hash: createHash('sha256').update(content).digest('hex'),
  };
}

/**
 * 由「实际发给 Worker 的载荷 + 领取事务结束时的版本」生成不可变回执。
 * 必须在自动指派等所有领取副作用之后调用，保证回执版本不会再被领取事务自己改变。
 */
export function workerClaimReceipt(
  sqlite: DbHandle['sqlite'],
  issue: { id: string; state: string; version: number },
  payload: WorkerClaimPayload,
): WorkerClaimReceipt {
  const { version, hash } = issueContentVersion(sqlite, issue);
  const payloadHash = createHash('sha256').update(JSON.stringify({
    issueId: payload.id,
    identifier: payload.identifier,
    title: payload.title,
    description: payload.description ?? null,
    projectId: payload.projectId ?? null,
    labels: payload.labels.map((label) => label.id).sort(),
    ...(payload.scheduleGoal ? { scheduleGoal: payload.scheduleGoal } : {}),
    version,
  })).digest('hex');
  return { version, hash, payloadHash };
}
