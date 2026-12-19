import { PatrolBlock } from './repository.ts';

export function linearIdentifier(description: string | null) {
  return description?.match(/^Linear 原事项\s+([A-Z][A-Z0-9]+-\d+)\s*$/im)?.[1]?.toUpperCase();
}

export async function completeLinear(identifier: string, apiKey: string | undefined, signal: AbortSignal) {
  if (!apiKey?.trim()) {
    throw new PatrolBlock('需要授权 Linear 才能同步完成状态', '在 Daxe 启动环境配置 DAEX_LINEAR_API_KEY，使用可更新该事项的账号。');
  }
  async function graphql<T>(query: string, variables: Record<string, string>): Promise<T> {
    const response = await fetch('https://api.linear.app/graphql', {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
      headers: { 'content-type': 'application/json', authorization: apiKey!.trim() },
      body: JSON.stringify({ query, variables }),
    });
    const payload = await response.json() as { data?: T; errors?: unknown[] };
    if (!response.ok || payload.errors?.length || !payload.data) {
      throw new PatrolBlock('Linear 拒绝了状态同步请求', '检查账号权限、事项编号及 Linear 可用性后重试。');
    }
    return payload.data;
  }
  const { issue } = await graphql<{ issue?: { id: string; identifier: string; state: { type: string };
    team: { states: { nodes: Array<{ id: string; name: string; type: string; position: number }> } } } }>(
    'query PatrolIssue($id:String!) { issue(id:$id) { id identifier state { type } team { states(first:100) { nodes { id name type position } } } } }',
    { id: identifier },
  );
  if (!issue || issue.identifier !== identifier) throw new PatrolBlock('Linear 事项身份不匹配', '确认 Daxe 描述末尾的 Linear 原事项编号。');
  if (issue.state.type === 'completed') return false;
  if (issue.state.type === 'canceled') throw new PatrolBlock('Linear 事项已取消', '核对原事项的取消原因和归属。');
  const done = issue.team.states.nodes.filter(({ type }) => type === 'completed')
    .sort((a, b) => Number(!/^done$/i.test(a.name)) - Number(!/^done$/i.test(b.name)) || a.position - b.position)[0];
  if (!done) throw new PatrolBlock('Linear 团队没有可用的完成状态', '在 Linear 中配置完成状态。');
  const result = await graphql<{ issueUpdate?: { success: boolean; issue?: { id: string; state: { type: string } } } }>(
    'mutation PatrolComplete($id:String!,$state:String!) { issueUpdate(id:$id,input:{stateId:$state}) { success issue { id state { type } } } }',
    { id: issue.id, state: done.id },
  );
  if (!result.issueUpdate?.success || result.issueUpdate.issue?.id !== issue.id ||
      result.issueUpdate.issue.state.type !== 'completed') throw new Error('Linear 未确认事项已标记完成');
  return true;
}
