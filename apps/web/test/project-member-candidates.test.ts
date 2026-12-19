import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProjectMemberCandidate } from '../src/features/projects/member-candidates.ts';

const originalFetch = globalThis.fetch;

test('TAN-11014：成员候选按参与团队加载，跨团队去重且只保留真实用户', async (t) => {
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    const items = url.includes('/teams/ta/')
      ? [
          { userId: 'u-a', name: 'A', email: 'a@example.com' },
          { userId: 'u-shared', name: 'Shared' },
        ]
      : [
          { id: 'u-b', name: 'B' },
          { userId: 'u-shared', name: 'Shared' },
          { name: 'No id' },
        ];
    return new Response(JSON.stringify({ items }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const { loadProjectMemberCandidates } = await import('../src/features/projects/member-candidates.ts');
  const candidates = await loadProjectMemberCandidates(['ta', 'tb', 'ta']);
  assert.equal(urls.length, 2, '团队去重后只请求一次每团队');
  assert.deepEqual(candidates.map((item) => item.userId), ['u-a', 'u-b', 'u-shared']);
  assert.equal(candidates.find((item) => item.userId === 'u-shared')?.name, 'Shared');
  assert.deepEqual(await loadProjectMemberCandidates([]), []);
});

test('TAN-11014 返工：快速切换团队时忽略上一轮迟到的候选响应', async () => {
  const { createCandidateRefresher } = await import('../src/features/projects/member-candidates.ts');
  type Pending = {
    resolve: (candidates: ProjectMemberCandidate[]) => void;
    reject: (error: Error) => void;
  };
  const pending = new Map<string, Pending>();
  const load = (teamIds: string[]): Promise<ProjectMemberCandidate[]> =>
    new Promise((resolve, reject) => { pending.set(teamIds.join(','), { resolve, reject }); });
  const flush = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0); });

  let prepared = 0;
  const applied: string[][] = [];
  const failures: string[] = [];
  const refresh = createCandidateRefresher({
    load,
    prepare: () => {
      prepared += 1;
      return { leadId: '', memberIds: [] };
    },
    apply: (candidates) => { applied.push(candidates.map((item) => item.userId)); },
    fail: (error) => { failures.push(error instanceof Error ? error.message : String(error)); },
  });

  refresh(['ta']);
  refresh(['tb']);
  await flush();
  pending.get('tb')!.resolve([{ userId: 'u-b', name: 'B' }]);
  await flush();
  pending.get('ta')!.resolve([{ userId: 'u-a', name: 'A' }]);
  await flush();

  assert.equal(prepared, 2, '每次切换团队都重新清空并重填候选');
  assert.deepEqual(applied, [['u-b']], '旧团队迟到响应不得覆盖新团队候选');
  assert.deepEqual(failures, [], '旧团队迟到失败也不得写入错误提示');

  refresh(['tc']);
  await flush();
  pending.get('tc')!.reject(new Error('网络失败'));
  await flush();
  assert.deepEqual(failures, ['网络失败'], '最新一次请求失败仍应提示');
  assert.deepEqual(applied, [['u-b']]);
});
