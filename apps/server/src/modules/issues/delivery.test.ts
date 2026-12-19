import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test, { type TestContext } from 'node:test';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { buildApp } from '../../app.ts';
import { authorizeTeam } from '../authz/policy.ts';
import { guardWrite } from '../authz/routes.ts';
import { IssueDeliveryService, DeliveryError } from './delivery.ts';
import { registerIssueDeliveryRoutes } from './delivery-routes.ts';
import { resetIsolatedWorktree, revertMergedDelivery } from '../automation-patrol/repository.ts';

const NOW = '2026-12-20T08:00:00.000Z';

function git(cwd: string, ...args: string[]) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} 失败：${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

function commit(cwd: string, message: string) {
  git(cwd, 'add', '-A');
  git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

type Fixture = {
  root: string;
  repo: string;
  remote: string;
  work: string;
  unmergedWork: string;
  base: string;
  head: string;
  merged: string;
  db: DbHandle;
  service: IssueDeliveryService;
  app: FastifyInstance;
  owner: string;
  member: string;
  dispatched: Array<{ filePath: string; lineNumber: number; codeContext: string; instruction: string }>;
};

async function fixture(t: TestContext): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), 'daex-delivery-'));
  t.after(() => {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* Windows 句柄 */ }
  });
  const repo = join(root, 'repo');
  const remote = join(root, 'remote.git');
  git(root, 'init', '--bare', '--initial-branch=dev', remote);
  git(root, 'init', '--initial-branch=dev', repo);
  git(repo, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, 'README.md'), 'baseline\n');
  writeFileSync(join(repo, 'obsolete.txt'), 'remove me\n');
  writeFileSync(join(repo, 'old-name.ts'), 'export const oldName = 1;\n');
  const base = commit(repo, 'baseline');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', 'origin', 'dev');

  const work = join(root, 'work');
  git(repo, 'worktree', 'add', '--detach', work, base);
  writeFileSync(join(work, 'README.md'), 'baseline\ndelivery line\n');
  mkdirSync(join(work, 'src'), { recursive: true });
  writeFileSync(join(work, 'src', 'added.ts'), 'export const added = 1;\nexport const second = 2;\n');
  writeFileSync(join(work, 'big.txt'), Array.from({ length: 900 }, (_, index) => `line-${index}`).join('\n') + '\n');
  rmSync(join(work, 'obsolete.txt'));
  git(work, 'mv', 'old-name.ts', 'renamed.ts');
  const head = commit(work, 'delivery changes');

  const integration = join(root, 'integration');
  git(repo, 'worktree', 'add', '--detach', integration, base);
  git(integration, '-c', 'user.name=Test', '-c', 'user.email=test@example.test',
    'merge', '--no-ff', '--no-edit', head);
  const merged = git(integration, 'rev-parse', 'HEAD');
  git(integration, 'push', 'origin', 'HEAD:dev');

  // 第二个事项保持未合并，用于验证隔离工作树重置。
  const unmergedWork = join(root, 'unmerged');
  git(repo, 'worktree', 'add', '--detach', unmergedWork, base);
  writeFileSync(join(unmergedWork, 'pending.txt'), 'pending delivery\n');
  const pendingHead = commit(unmergedWork, 'pending delivery');
  writeFileSync(join(unmergedWork, 'scratch.tmp'), 'uncommitted\n');

  const db = openDatabase(join(root, 'delivery.db'));
  migrateDatabase(db);
  db.sqlite.prepare(
    "INSERT INTO teams (id,name,key,created_at,updated_at,version) VALUES ('team','交付','DLV',?,?,1)",
  ).run(NOW, NOW);
  db.sqlite.prepare("INSERT INTO projects (id,name,slug,team_id) VALUES ('project','交付项目','delivery','team')").run();
  for (const [id, identifier] of [['issue-merged', 'DLV-1'], ['issue-pending', 'DLV-2']] as const) {
    db.sqlite.prepare(`
      INSERT INTO issues (id, identifier, title, state, priority, creator_type, creator_id,
                          team_id, project_id, created_at, updated_at, version)
      VALUES (?,?,?,'done','high','user','owner','team','project',?,?,1)
    `).run(id, identifier, '交付追溯 ' + identifier, NOW, NOW);
  }
  const task = (issueId: string, data: Record<string, unknown>) => {
    db.sqlite.prepare(
      'INSERT INTO automation_patrol_tasks (issue_id, team_id, project_id, phase, data) VALUES (?,?,?,?,?)',
    ).run(issueId, 'team', 'project', String(data['phase'] ?? 'done'), JSON.stringify({
      issueId, identifier: issueId === 'issue-merged' ? 'DLV-1' : 'DLV-2',
      projectId: 'project', projectName: '交付项目', title: '交付追溯',
      repairs: 0, repository: repo, ...data,
    }));
  };
  task('issue-merged', {
    phase: 'done', worktree: work, base, head, mergedSha: merged,
    runner: { agentId: 'worker' },
    session: { agentId: 'worker', id: 'session-1', directory: work },
    trace: { verification: { status: 'passed', startedAt: '2026-12-20T08:00:00.000Z',
      finishedAt: '2026-12-20T08:00:05.000Z', detail: 'ℹ tests 2\nℹ pass 2\nℹ fail 0' } },
  });
  task('issue-pending', { phase: 'awaiting_review', worktree: unmergedWork, base, head: pendingHead });

  // 直接造最小用户/成员关系，避免在集成测试里为鉴权跑 Argon2（高并发 verify 下会拖慢其它用例）。
  const tokens: Record<string, string> = { owner: 'token-owner', member: 'token-member' };
  for (const [name, role] of [['owner', 'owner'], ['member', 'member']] as const) {
    const userId = `user-${name}`;
    db.sqlite.prepare(`
      INSERT INTO users (id, email, name, password_hash, email_verified, created_at, updated_at)
      VALUES (?, ?, ?, 'test-only', 1, ?, ?)
    `).run(userId, `${name}@example.com`, name, NOW, NOW);
    db.sqlite.prepare(
      'INSERT INTO memberships (team_id,user_id,role,created_at,updated_at) VALUES (?,?,?,?,?)',
    ).run('team', userId, role, NOW, NOW);
  }
  const auth = {
    me(token: string) {
      const name = Object.entries(tokens).find(([, value]) => value === token)?.[0];
      if (!name) throw new Error('invalid token');
      return { user: { id: `user-${name}` }, sessionId: `session-${name}` };
    },
  };

  const dispatched: Fixture['dispatched'] = [];
  const service = new IssueDeliveryService(db, {
    // 回滚验证在单元测试里用轻量断言；生产由 app.ts 注入完整 pnpm verify。
    verifyRollback: async (path) => {
      assert.equal(readFileSync(join(path, 'README.md'), 'utf8'), 'baseline\n');
    },
    dispatcher: async (input) => {
      dispatched.push({
        filePath: input.filePath, lineNumber: input.lineNumber,
        codeContext: input.codeContext, instruction: input.instruction,
      });
      return { status: 'queued', channel: 'patrol', target: 'session-1', receipt: 'queued-for-rework' };
    },
  });
  const guard = (request: FastifyRequest, id: string, action: 'read' | 'write' | 'rollback') => {
    const actorId = guardWrite(db, request, () => auth, {
      resourceType: 'issue', resourceId: id, action: action === 'read' ? 'read' : 'write',
    });
    if (action === 'rollback' && actorId) {
      const permitted = authorizeTeam(db, {
        userId: actorId, teamId: 'team', resourceType: 'agent', action: 'write',
      });
      if (!permitted.allowed) throw new DeliveryError('FORBIDDEN', '一键回滚需要团队管理员权限');
    }
    return actorId;
  };
  const app = Fastify({ logger: false });
  registerIssueDeliveryRoutes(app, { service: () => service, guard });
  await app.ready();
  t.after(async () => { await app.close(); closeDatabase(db); });
  return { root, repo, remote, work, unmergedWork, base, head, merged, db, service, app,
    owner: tokens['owner']!, member: tokens['member']!, dispatched };
}

function headers(token: string) {
  return { authorization: `Bearer ${token}`, 'x-daex-team': 'team', 'content-type': 'application/json' };
}

test('交付追溯：文件统计、按文件 Diff、测试报告、合并记录、行级评论直发与安全回滚', { timeout: 120_000 }, async (t) => {
  const f = await fixture(t);

  const delivery = await f.app.inject({ method: 'GET', url: '/api/issues/issue-merged/delivery', headers: headers(f.owner) });
  assert.equal(delivery.statusCode, 200, delivery.body);
  const body = delivery.json() as {
    files: { total: number; additions: number; deletions: number; items: Array<{ path: string; status: string; additions: number; deletions: number }> };
    testReport: { command: string | null; exitCode: number | null; total: number | null; passed: number | null; failed: number | null; durationMs: number | null; status: string };
    merge: { merged: boolean; baselineSha: string; deliverySha: string; mergedSha: string; targetBranch: string; mergedAt: string | null; mergedBy: string };
  };
  assert.equal(body.files.total, 5);
  assert.equal(body.files.additions, 903);
  assert.equal(body.files.deletions, 1);
  assert.deepEqual(new Set(body.files.items.map((item) => item.status)), new Set(['A', 'M', 'D', 'R']));
  assert.equal(body.files.items.reduce((sum, item) => sum + item.additions, 0), body.files.additions);
  assert.equal(body.files.items.reduce((sum, item) => sum + item.deletions, 0), body.files.deletions);
  assert.equal(body.testReport.status, 'passed');
  assert.equal(body.testReport.total, 2);
  assert.equal(body.testReport.passed, 2);
  assert.equal(body.testReport.failed, 0);
  assert.equal(body.testReport.durationMs, 5000);
  assert.equal(body.merge.merged, true);
  assert.equal(body.merge.baselineSha, f.base);
  assert.equal(body.merge.deliverySha, f.head);
  assert.equal(body.merge.mergedSha, f.merged);
  assert.equal(body.merge.targetBranch, 'dev');
  assert.equal(body.merge.mergedAt, '2026-12-20T08:00:05.000Z');
  assert.equal(body.merge.mergedBy, 'worker');

  const full = await f.app.inject({ method: 'GET', url: '/api/issues/issue-merged/diff', headers: headers(f.owner) });
  assert.equal(full.statusCode, 200, full.body);
  const fullDiff = full.json() as { diff: string; truncated: boolean };
  assert.match(fullDiff.diff, /diff --git a\/src\/added\.ts b\/src\/added\.ts/);
  assert.match(fullDiff.diff, /@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/);
  assert.equal(fullDiff.truncated, false);

  const one = await f.app.inject({
    method: 'GET', url: '/api/issues/issue-merged/diff?file=src/added.ts', headers: headers(f.owner),
  });
  assert.equal(one.statusCode, 200, one.body);
  const oneDiff = one.json() as { diff: string };
  assert.match(oneDiff.diff, /export const added = 1/);
  assert.doesNotMatch(oneDiff.diff, /README\.md/);

  const truncated = await f.app.inject({
    method: 'GET', url: '/api/issues/issue-merged/diff?file=big.txt&maxBytes=4096', headers: headers(f.owner),
  });
  assert.equal(truncated.statusCode, 200, truncated.body);
  const truncatedBody = truncated.json() as { truncated: boolean; bytes: number; diff: string };
  assert.equal(truncatedBody.truncated, true);
  assert.ok(truncatedBody.bytes > 4096);
  assert.match(truncatedBody.diff, /diff 已截断/);

  // 行级评论必须命中真实变更文件与真实行号；派发指令携带文件、行号与代码上下文。
  const created = await f.app.inject({
    method: 'POST', url: '/api/issues/issue-merged/code-review-comments',
    headers: headers(f.owner),
    payload: {
      filePath: 'src/added.ts', lineNumber: 2, side: 'new',
      body: '这里要改成从参数读取，不要硬编码。', dispatchToAgent: true,
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  const createdBody = created.json() as {
    comment: { id: string; filePath: string; lineNumber: number; dispatchStatus: string; contextLines: Array<{ number: number; text: string; highlight: boolean }> };
    instruction: string;
    dispatch: { status: string; channel: string; target: string };
  };
  assert.equal(createdBody.comment.filePath, 'src/added.ts');
  assert.equal(createdBody.comment.lineNumber, 2);
  assert.equal(createdBody.comment.dispatchStatus, 'queued');
  assert.equal(createdBody.dispatch.channel, 'patrol');
  assert.equal(createdBody.dispatch.target, 'session-1');
  assert.equal(createdBody.comment.contextLines.find((line) => line.highlight)?.text, 'export const second = 2;');
  assert.match(createdBody.instruction, /src\/added\.ts:2/);
  assert.match(createdBody.instruction, /这里要改成从参数读取/);
  assert.equal(f.dispatched.length, 1);
  assert.equal(f.dispatched[0]?.filePath, 'src/added.ts');
  assert.equal(f.dispatched[0]?.lineNumber, 2);
  assert.match(f.dispatched[0]?.codeContext ?? '', /2\|export const second = 2;/);
  const stored = f.db.sqlite.prepare(
    'SELECT dispatch_status AS status, dispatch_channel AS channel, dispatch_receipt AS receipt FROM issue_code_review_comments WHERE issue_id = ?',
  ).get('issue-merged') as { status: string; channel: string; receipt: string };
  assert.equal(stored.status, 'queued');
  assert.equal(stored.channel, 'patrol');
  assert.equal(stored.receipt, 'queued-for-rework');

  const badFile = await f.app.inject({
    method: 'POST', url: '/api/issues/issue-merged/code-review-comments', headers: headers(f.owner),
    payload: { filePath: 'not-changed.ts', lineNumber: 1, body: '越界评论' },
  });
  assert.equal(badFile.statusCode, 400, badFile.body);
  const badLine = await f.app.inject({
    method: 'POST', url: '/api/issues/issue-merged/code-review-comments', headers: headers(f.owner),
    payload: { filePath: 'src/added.ts', lineNumber: 999, body: '行号越界' },
  });
  assert.equal(badLine.statusCode, 400, badLine.body);

  // 权限边界：member 有 issue.write 但没有 settings.update，已合并回滚必须 403。
  const denied = await f.app.inject({
    method: 'POST', url: '/api/issues/issue-merged/rollback', headers: headers(f.member), payload: {},
  });
  assert.equal(denied.statusCode, 403, denied.body);
  assert.match(denied.body, /管理员权限/);
  assert.equal(git(f.remote, 'rev-parse', 'dev'), f.merged, '被拒绝时不得改写远端');

  // 已合并回滚：独立 worktree revert + 验证 + 普通 push，远端出现新的回滚提交。
  const rolled = await f.app.inject({
    method: 'POST', url: '/api/issues/issue-merged/rollback', headers: headers(f.owner), payload: {},
  });
  assert.equal(rolled.statusCode, 200, rolled.body);
  const rollback = rolled.json() as { mode: string; status: string; rollbackSha: string; previousSha: string; mergedSha: string };
  assert.equal(rollback.mode, 'merged-revert');
  assert.equal(rollback.status, 'completed');
  assert.equal(rollback.mergedSha, f.merged);
  assert.equal(rollback.previousSha, f.merged);
  const remoteHead = git(f.remote, 'rev-parse', 'dev');
  assert.equal(remoteHead, rollback.rollbackSha);
  assert.notEqual(remoteHead, f.merged);
  assert.match(git(f.remote, 'log', '-1', '--format=%s', 'dev'), /^Revert /);
  assert.equal(git(f.remote, 'show', 'dev:README.md'), 'baseline');
  const audit = f.db.sqlite.prepare("SELECT action, resource_id AS resourceId FROM audit_log WHERE action = 'issue.rollback'").get() as
    { action: string; resourceId: string } | undefined;
  assert.equal(audit?.resourceId, 'issue-merged');
  const auditRow = f.db.sqlite.prepare('SELECT after_json AS after FROM audit_log WHERE action = ? ORDER BY created_at DESC LIMIT 1')
    .get('issue.rollback') as { after: string };
  assert.match(auditRow.after, new RegExp(rollback.rollbackSha));
  // 同一个合并提交不允许再次回滚（会把回滚再取反）。
  await assert.rejects(
    () => revertMergedDelivery({ repo: f.repo, root: join(f.root, 'patrol-worktrees'), revertSha: f.merged }),
    /已有回滚提交/,
  );

  // 未合并回滚：只允许链接工作树，重置到基线并清理未跟踪文件。
  const pending = await f.app.inject({
    method: 'POST', url: '/api/issues/issue-pending/rollback', headers: headers(f.owner), payload: {},
  });
  assert.equal(pending.statusCode, 200, pending.body);
  const pendingBody = pending.json() as { mode: string; head: string; clean: boolean; removedUntracked: number };
  assert.equal(pendingBody.mode, 'worktree-reset');
  assert.equal(pendingBody.head, f.base);
  assert.equal(pendingBody.clean, true);
  assert.ok(pendingBody.removedUntracked >= 1);
  assert.equal(git(f.unmergedWork, 'rev-parse', 'HEAD'), f.base);
  assert.equal(git(f.unmergedWork, 'status', '--porcelain'), '');

  // 主工作区绝不能被未合并回滚重置。
  await assert.rejects(() => resetIsolatedWorktree(f.repo, f.base), /拒绝重置主工作区/);
});

test('app 路由已接线：无交付记录返回 404 NO_DELIVERY（本机 token 模式）', { timeout: 30_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'daex-delivery-app-'));
  const dbPath = join(root, 'app.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  handle.sqlite.prepare(
    "INSERT INTO teams (id,name,key,created_at,updated_at,version) VALUES ('team','交付','DLV',?,?,1)",
  ).run(NOW, NOW);
  handle.sqlite.prepare("INSERT INTO projects (id,name,slug,team_id) VALUES ('project','交付','delivery','team')").run();
  handle.sqlite.prepare(`
    INSERT INTO issues (id, identifier, title, state, priority, creator_type, creator_id,
                        team_id, project_id, created_at, updated_at, version)
    VALUES ('issue-1','DLV-1','无交付','todo','none','user','local-user','team','project',?,?,1)
  `).run(NOW, NOW);
  const app = buildApp({ env: { AUTH_TOKEN: 'app-token', LOG_LEVEL: 'silent', DAEX_DB_PATH: dbPath } });
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* Windows 句柄 */ }
  });
  const response = await app.inject({
    method: 'GET', url: '/api/issues/issue-1/delivery', headers: { 'x-daex-token': 'app-token' },
  });
  assert.equal(response.statusCode, 404, response.body);
  assert.equal((response.json() as { error: { code: string } }).error.code, 'NO_DELIVERY');
  const rollback = await app.inject({
    method: 'POST', url: '/api/issues/issue-1/rollback',
    headers: { 'x-daex-token': 'app-token', 'content-type': 'application/json' }, payload: {},
  });
  assert.equal(rollback.statusCode, 404, rollback.body);
});
