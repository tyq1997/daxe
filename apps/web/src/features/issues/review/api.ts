/**
 * TAN-11196：事项交付追溯、Git Diff、行级评论直发与一键回滚 API 客户端。
 */

import { ApiError, type ApiClient } from '../../../lib/api.ts';
import type {
  CodeReviewCommentRecord,
  CreateCodeReviewCommentInput,
  CreateCodeReviewCommentResult,
  IssueDeliverySummary,
  IssueDiffResponse,
  RollbackRequestInput,
  RollbackResponse,
} from './types.ts';

export interface IssueDeliveryApi {
  getDelivery(issueId: string): Promise<IssueDeliverySummary | null>;
  getDiff(
    issueId: string,
    query?: { file?: string; maxBytes?: number; contextLines?: number },
  ): Promise<IssueDiffResponse>;
  listComments(issueId: string): Promise<CodeReviewCommentRecord[]>;
  addComment(
    issueId: string,
    input: CreateCodeReviewCommentInput,
  ): Promise<CreateCodeReviewCommentResult>;
  rollback(issueId: string, input?: RollbackRequestInput): Promise<RollbackResponse>;
  listAgents(teamId?: string): Promise<Array<{ id: string; name: string; status?: string }>>;
}

function isValidDeliverySummary(value: unknown): value is IssueDeliverySummary {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<IssueDeliverySummary>;
  return (
    typeof candidate.issueId === 'string' &&
    typeof candidate.headSha === 'string' &&
    Boolean(candidate.files && Array.isArray(candidate.files.items)) &&
    Boolean(candidate.merge && typeof candidate.merge.merged === 'boolean')
  );
}

export function createIssueDeliveryApi(client: ApiClient): IssueDeliveryApi {
  return {
    async getDelivery(issueId) {
      try {
        const res = await client.get<unknown>(
          `/api/issues/${encodeURIComponent(issueId)}/delivery`,
        );
        return isValidDeliverySummary(res) ? res : null;
      } catch (error) {
        if (
          error instanceof ApiError &&
          (error.status === 404 || error.code === 'NO_DELIVERY' || error.code === 'NOT_FOUND')
        ) {
          return null;
        }
        throw error;
      }
    },

    async getDiff(issueId, query) {
      return client.get<IssueDiffResponse>(`/api/issues/${encodeURIComponent(issueId)}/diff`, {
        query: {
          ...(query?.file ? { file: query.file } : {}),
          ...(query?.maxBytes !== undefined ? { maxBytes: query.maxBytes } : {}),
          ...(query?.contextLines !== undefined ? { contextLines: query.contextLines } : {}),
        },
      });
    },

    async listComments(issueId) {
      const res = await client.get<{ items?: CodeReviewCommentRecord[] }>(
        `/api/issues/${encodeURIComponent(issueId)}/code-review-comments`,
      );
      return Array.isArray(res?.items) ? res.items : [];
    },

    async addComment(issueId, input) {
      const payload: CreateCodeReviewCommentInput = {
        filePath: input.filePath,
        lineNumber: input.lineNumber,
        side: input.side,
        body: input.body,
        dispatchToAgent: input.dispatchToAgent,
        ...(input.codeContext ? { codeContext: input.codeContext } : {}),
      };
      return client.post<CreateCodeReviewCommentResult>(
        `/api/issues/${encodeURIComponent(issueId)}/code-review-comments`,
        payload,
      );
    },

    async rollback(issueId, input = {}) {
      return client.post<RollbackResponse>(
        `/api/issues/${encodeURIComponent(issueId)}/rollback`,
        input,
      );
    },

    async listAgents(teamId) {
      try {
        const res = await client.get<
          Array<{ id: string; name: string; status?: string }> | { items?: Array<{ id: string; name: string; status?: string }> }
        >('/api/agents', {
          ...(teamId ? { query: { teamId } } : {}),
        });
        if (Array.isArray(res)) return res;
        return Array.isArray(res?.items) ? res.items : [];
      } catch {
        return [];
      }
    },
  };
}

const RESOLVED_KEY_PREFIX = 'daex.review.resolved.v1:';

export function readResolvedCommentIds(issueId: string): Set<string> {
  try {
    const raw = globalThis.localStorage?.getItem(`${RESOLVED_KEY_PREFIX}${issueId}`);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? new Set(parsed.filter((item): item is string => typeof item === 'string'))
      : new Set();
  } catch {
    return new Set();
  }
}

export function writeResolvedCommentIds(issueId: string, ids: ReadonlySet<string>): void {
  try {
    const key = `${RESOLVED_KEY_PREFIX}${issueId}`;
    if (ids.size === 0) {
      globalThis.localStorage?.removeItem(key);
    } else {
      globalThis.localStorage?.setItem(key, JSON.stringify([...ids]));
    }
  } catch {
    // 隐私模式或无 DOM 环境忽略持久化
  }
}
