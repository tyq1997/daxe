/** ChatDock 自然语言操作客户端（TAN-9857）。 */
import { createApiClient, type ApiClient } from '../../lib/api.ts';
import type { OrchestratorResult } from './types.ts';

export interface OrchestrateContext {
  issueId?: string;
  projectId?: string;
  actor?: string;
}

export interface ChatControlApi {
  orchestrate(utterance: string, context?: OrchestrateContext): Promise<OrchestratorResult>;
  undo(token: string): Promise<boolean>;
}

/**
 * 从当前 URL 读取上下文。应用用 hash 路由，必须两处都读：
 * - `#/issues?issue=DCL-1` → issueId
 * - `#/project/p1` → projectId
 * - 兼容 `?issue=` / `?projectId=` 的 query 形式
 */
export function chatContextFromLocation(
  search: string = typeof location === 'undefined' ? '' : location.search,
  hash: string = typeof location === 'undefined' ? '' : location.hash,
): OrchestrateContext {
  const parse = (raw: string): URLSearchParams =>
    new URLSearchParams(raw.replace(/^[?]/, ''));

  const fromSearch = parse(search);
  const hashPath = hash.replace(/^#/, '');
  const [hashRoute = '', hashQuery = ''] = hashPath.split('?');
  const fromHash = parse(hashQuery);

  const issue =
    fromHash.get('issue') ??
    fromHash.get('issueId') ??
    fromSearch.get('issue') ??
    fromSearch.get('issueId') ??
    undefined;

  // #/project/:id（详情页）优先于 query 里的 projectId
  const projectFromPath = /^\/project\/([^/?#]+)/.exec(hashRoute)?.[1];
  const project =
    (projectFromPath ? decodeURIComponent(projectFromPath) : undefined) ??
    fromHash.get('projectId') ??
    fromHash.get('project') ??
    fromSearch.get('projectId') ??
    fromSearch.get('project') ??
    undefined;

  return {
    ...(issue ? { issueId: issue } : {}),
    ...(project ? { projectId: project } : {}),
  };
}

/** 只有像「操作指令」的句子才走编排（普通聊天照旧走模型）。 */
export function shouldOrchestrate(text: string): boolean {
  return /(高优|紧急|派给|运行|新建项目|创建项目|未指派|自动处理|暂停)/.test(text);
}

export function createChatControlApi(client: ApiClient = createApiClient()): ChatControlApi {
  return {
    orchestrate(utterance, context = {}) {
      return client.post<OrchestratorResult>('/api/chat/orchestrate', {
        utterance,
        ...(context.issueId ? { issueId: context.issueId } : {}),
        ...(context.projectId ? { projectId: context.projectId } : {}),
        ...(context.actor ? { actor: context.actor } : {}),
      });
    },
    async undo(token) {
      const body = await client.post<{ ok: boolean }>('/api/chat/undo', { token });
      return body.ok === true;
    },
  };
}