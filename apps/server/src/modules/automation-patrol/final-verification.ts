import { redactSecrets } from '../secrets/crypto.ts';
import { contains, fetchDev, PatrolMergeTestFailure, repositoryKey } from './repository.ts';
import type { VerificationCacheTiming } from './verification-cache.ts';

export type Delivery = { project: string; repo: string; head: string };
export type VerificationItem = {
  project: string;
  status: 'pending' | 'fetch' | 'install' | 'verify' | 'passed' | 'failed' | 'stale';
  sha?: string;
  command?: string;
  cached?: boolean;
  suiteHits?: string;
  detail?: string;
};
export type FinalVerification = {
  status: 'running' | 'passed' | 'failed' | 'stale';
  startedAt: string;
  finishedAt?: string;
  items: VerificationItem[];
  error?: string;
};

type Verify = (repo: string, sha: string, item: VerificationItem) =>
  Promise<Pick<VerificationCacheTiming, 'suiteHits'> & { mode: string }>;

export function verificationError(error: unknown) {
  const reason = error instanceof Error ? error.message : String(error);
  const failed = error instanceof PatrolMergeTestFailure && error.failedFiles?.length
    ? '失败文件 ' + error.failedFiles.slice(0, 8).join('、') + '\n' : '';
  return redactSecrets(failed + reason).slice(0, 1600);
}

// 校验所选轮巡实际交付过的仓库。多个项目指向同一远端时只验证一次。
// 结果只属于被测 SHA，不可回写成每个事项各自的测试报告。
export async function verifyDeliveries(deliveries: Delivery[], report: FinalVerification,
  signal: AbortSignal, verify: Verify) {
  const groups = new Map<string, { repo: string; projects: Set<string>; heads: Set<string> }>();
  const paths = new Map<string, string>();
  for (const { repo, project, head } of deliveries) {
    signal.throwIfAborted();
    try {
      const key = paths.get(repo) ?? await repositoryKey(repo);
      paths.set(repo, key);
      const group = groups.get(key) ?? { repo, projects: new Set<string>(), heads: new Set<string>() };
      group.projects.add(project);
      group.heads.add(head);
      groups.set(key, group);
    } catch (error) {
      report.items.push({ project, status: 'failed', detail: verificationError(error) });
    }
  }
  const queue = [...groups.values()].map(group => {
    const item: VerificationItem = { project: [...group.projects].join('、'), status: 'pending' };
    report.items.push(item);
    return { group, item };
  });
  for (const { group, item } of queue) {
    signal.throwIfAborted();
    try {
      item.status = 'fetch';
      const sha = await fetchDev(group.repo);
      item.sha = sha;
      for (const head of group.heads) {
        signal.throwIfAborted();
        if (!await contains(group.repo, head, sha)) {
          throw new Error('远端 dev 未包含本轮交付 ' + head.slice(0, 12) + '，请核对分支。');
        }
      }
      const result = await verify(group.repo, sha, item);
      item.cached = result.mode === 'warm';
      item.suiteHits = result.suiteHits;
      signal.throwIfAborted();
      const latest = await fetchDev(group.repo);
      if (latest !== sha) {
        item.status = 'stale';
        item.detail = '该版本已通过，但 dev 已更新至 ' + latest.slice(0, 12) + '，请再次验证。';
      } else item.status = 'passed';
    } catch (error) {
      item.status = 'failed';
      item.detail = verificationError(error);
    }
  }
  signal.throwIfAborted();
  report.status = !report.items.length || report.items.some(item => item.status === 'failed')
    ? 'failed' : report.items.some(item => item.status === 'stale') ? 'stale' : 'passed';
}
