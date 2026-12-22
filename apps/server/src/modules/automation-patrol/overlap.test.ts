import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { IssueService } from '../issues/service.ts';
import { Settings } from './contracts.ts';
import { fixtureMetrics } from './capacity-fixture.test-support.ts';
import { changeSurface, extractChangePaths, normalizeRepositoryAddress, OverlapCoordinator } from './overlap.ts';
import { PatrolService } from './service.ts';

const repository = 'https://gitee.com/Tanyongquan/daex.git';
const coreFile = 'apps/server/src/modules/automation-patrol/service.ts';
const otherFile = 'apps/server/src/modules/automation-patrol/overlap.ts';

const surface = (issueId: string, overrides: Partial<Parameters<typeof changeSurface>[0]> = {}) => changeSurface({
  teamId: 'team', issueId, identifier: issueId.toUpperCase(), repository,
  description: `目标文件：${coreFile}\n模块划分：automation-patrol`,
  ...overrides,
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const waitFor = async (predicate: () => boolean, message: string, timeoutMs = process.platform === 'win32' ? 30_000 : 10_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(20);
  }
  assert.fail(message);
};

test('仓库地址规范化：HTTPS/SSH/本地路径同一身份，不同仓库不混淆', () => {
  const https = normalizeRepositoryAddress('https://gitee.com/Tanyongquan/daex.git');
  assert.equal(https, 'git:gitee.com/tanyongquan/daex');
  assert.equal(normalizeRepositoryAddress('git@gitee.com:Tanyongquan/daex.git'), https);
  assert.equal(normalizeRepositoryAddress('ssh://git@gitee.com/Tanyongquan/daex'), https);
  assert.equal(normalizeRepositoryAddress('https://gitee.com/Tanyongquan/daex/'), https);
  assert.notEqual(normalizeRepositoryAddress('https://gitee.com/Tanyongquan/other.git'), https);
  assert.equal(normalizeRepositoryAddress('D:\\WorkSpace\\Daex\\'), 'path:d:/workspace/daex');
  assert.equal(normalizeRepositoryAddress('d:/workspace/daex'), 'path:d:/workspace/daex');
  assert.equal(normalizeRepositoryAddress(undefined), null);
  assert.equal(normalizeRepositoryAddress('https://gitee.com/\nTanyongquan/daex'), null);
});

test('从事项正文提取目标文件、目录和模块划分', () => {
  const extracted = extractChangePaths([
    '实现范围',
    '从 `apps/server/src/modules/automation-patrol/` 入手。',
    '已知变更路径：apps/server/src/modules/automation-patrol/overlap.ts',
    '模块划分：automation-patrol、priority',
  ].join('\n'));
  assert.ok(extracted.files.includes('apps/server/src/modules/automation-patrol/overlap.ts'));
  assert.ok(extracted.directories.includes('apps/server/src/modules/automation-patrol'));
  assert.ok(extracted.modules.includes('automation-patrol'));
  assert.ok(extracted.modules.includes('priority'));
  // 跨平台写法归一，Windows 反斜杠路径与正斜杠路径一致。
  const windows = extractChangePaths('目标文件：apps\\server\\src\\modules\\automation-patrol\\service.ts');
  assert.deepEqual(windows.files, [coreFile]);
  // 合并冲突清单等已知变更路径与正文取并集，正文没有路径也能参与重叠评估。
  const known = changeSurface({
    teamId: 'team', issueId: 'known', identifier: 'KNOWN', repository,
    description: '返修意见没有文件清单', knownFiles: [otherFile],
  });
  assert.deepEqual(known.files, [otherFile]);
  assert.deepEqual(known.unknown, []);
});

test('离线原型入口不占用文件或锚点，同一文件明确列为修改目标时仍错峰', () => {
  const prototype = 'ui/mobile-next/index.html';
  const reference = (screen: string) =>
    `**离线原型**\u3000打开 \`${prototype}#${screen}\`，弹层直达 \`#${screen}/detail\`。`;
  const first = changeSurface({
    teamId: 'team', issueId: 'a', identifier: 'A', repository,
    description: `## UI 定稿\n${reference('M8-3')}\n目标文件：${coreFile}`,
  });
  const second = changeSurface({
    teamId: 'team', issueId: 'b', identifier: 'B', repository,
    description: `## UI 定稿\n${reference('M9-3')}`,
  });
  assert.deepEqual(first.files, [coreFile]);
  assert.deepEqual(second.files, []);
  assert.deepEqual(second.directories, []);
  const coordinator = new OverlapCoordinator();
  coordinator.claim(first);
  assert.equal(coordinator.evaluate(second).decision, 'admit');
  coordinator.claim(surface('c', { description: `${reference('M9-3')}\n目标文件：${prototype}` }));
  assert.equal(coordinator.evaluate(surface('d', { description: `目标文件：${prototype}` })).decision, 'stagger');
});

test('同仓同一文件高风险排队，记录冲突路径、让行原因与重评条件', () => {
  const coordinator = new OverlapCoordinator({ waitLimitMs: 30 * 60_000 });
  const first = surface('a');
  const second = surface('b');
  coordinator.claim(first);
  const verdict = coordinator.evaluate(second);
  assert.equal(verdict.decision, 'stagger');
  assert.equal(verdict.risk, 'high');
  assert.deepEqual(verdict.sharedFiles, [coreFile]);
  assert.deepEqual(verdict.holders.map(({ issueId }) => issueId), ['a']);
  assert.match(verdict.reason, /同仓变更文件重叠/);
  assert.match(verdict.reason, /service\.ts/);
  assert.match(verdict.reevaluate, /最长等待 30 分钟/);
  assert.equal(verdict.predictedOnly, true);
  assert.equal(verdict.waitLimitMs, 30 * 60_000);
});

test('同仓不同文件继续并发；同目录不同文件只做低风险提示', () => {
  const coordinator = new OverlapCoordinator();
  coordinator.claim(surface('a'));
  const differentDirectory = coordinator.evaluate(changeSurface({
    teamId: 'team', issueId: 'b', identifier: 'B', repository,
    description: '目标文件：apps/server/src/modules/projects/service.ts',
  }));
  assert.equal(differentDirectory.decision, 'admit');
  assert.equal(differentDirectory.risk, 'none');
  const sameDirectory = coordinator.evaluate(changeSurface({
    teamId: 'team', issueId: 'c', identifier: 'C', repository,
    description: `目标文件：${otherFile}`,
  }));
  assert.equal(sameDirectory.decision, 'admit');
  assert.equal(sameDirectory.risk, 'medium');
  assert.ok(sameDirectory.sharedModules.includes('apps/server/src/modules/automation-patrol'));
});

test('跨仓同名文件互不影响', () => {
  const coordinator = new OverlapCoordinator();
  coordinator.claim(surface('a', { repository: 'https://gitee.com/Tanyongquan/daex.git' }));
  const verdict = coordinator.evaluate(surface('b', { repository: 'https://gitee.com/Tanyongquan/other.git' }));
  assert.equal(verdict.decision, 'admit');
  assert.equal(verdict.risk, 'none');
  assert.deepEqual(verdict.sharedFiles, []);
  assert.deepEqual(verdict.holders, []);
});

test('信息不足（缺仓库或未声明文件）不给整仓加锁', () => {
  const coordinator = new OverlapCoordinator();
  coordinator.claim(surface('a'));
  const noFiles = coordinator.evaluate(changeSurface({
    teamId: 'team', issueId: 'b', identifier: 'B', repository, description: '只有背景描述，没有目标文件',
  }));
  assert.equal(noFiles.decision, 'admit');
  assert.equal(noFiles.risk, 'none');
  assert.deepEqual(noFiles.unknown, ['files']);
  const noRepository = coordinator.evaluate(changeSurface({
    teamId: 'team', issueId: 'c', identifier: 'C', repository: null, description: `目标文件：${coreFile}`,
  }));
  assert.equal(noRepository.decision, 'admit');
  assert.equal(noRepository.risk, 'none');
  assert.deepEqual(noRepository.unknown, ['repository']);
});

test('等待有上限，超限强制放行但保留预测标记', () => {
  let now = 1_000;
  const coordinator = new OverlapCoordinator({ now: () => now, waitLimitMs: 10 * 60_000 });
  coordinator.claim(surface('a'));
  const waiting = surface('b');
  const first = coordinator.evaluate(waiting);
  assert.equal(first.decision, 'stagger');
  assert.equal(first.waitedMs, 0);
  coordinator.markWaiting(waiting, first);
  now += 9 * 60_000;
  const stillWaiting = coordinator.evaluate(waiting);
  assert.equal(stillWaiting.decision, 'stagger');
  assert.equal(stillWaiting.waitedMs, 9 * 60_000);
  now += 60_000;
  const forced = coordinator.evaluate(waiting);
  assert.equal(forced.decision, 'forced');
  assert.equal(forced.risk, 'high');
  assert.equal(forced.predictedOnly, true);
  assert.match(forced.reason, /已达上限，放行/);
  assert.match(forced.reason, /真实 Git 合并、测试与冲突返修/);
});

test('任务结束释放占用后，排队事项立即可以开工', () => {
  const coordinator = new OverlapCoordinator();
  assert.ok(coordinator.claim(surface('a')));
  const second = surface('b');
  const verdict = coordinator.evaluate(second);
  coordinator.markWaiting(second, verdict);
  assert.equal(coordinator.evaluate(second).decision, 'stagger');
  const released = coordinator.release('a');
  assert.equal(released?.issueId, 'a');
  assert.equal(coordinator.evaluate(second).decision, 'admit');
  // 下一次真正开工时会认领并清掉等待记录；释放本身先归还占用。
  coordinator.claim(second);
  assert.deepEqual(coordinator.snapshot('team').claims.map(({ issueId }) => issueId), ['b']);
  assert.deepEqual(coordinator.snapshot('team').waiting, []);
});

test('团队隔离：A 队扫描不会清掉 B 队的等待记录', () => {
  const coordinator = new OverlapCoordinator();
  const teamA = surface('a', { teamId: 'team-a' });
  const teamB = surface('b', { teamId: 'team-b' });
  coordinator.claim(teamA);
  const verdict = coordinator.evaluate(teamB);
  coordinator.markWaiting(teamB, verdict);
  assert.equal(coordinator.snapshot('team-a').waiting.length, 0);
  assert.equal(coordinator.snapshot('team-b').waiting.length, 1);
  assert.equal(coordinator.snapshot('team-b').waiting[0]?.reevaluate.includes('最长等待'), true);
  coordinator.prune(new Set(), 'team-a');
  assert.equal(coordinator.snapshot('team-b').waiting.length, 1);
  coordinator.prune(new Set(), 'team-b');
  assert.equal(coordinator.snapshot('team-b').waiting.length, 0);
});

test('同仓核心文件重叠时只派一个，任务结束自动释放并唤醒排队事项', { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'daxe-patrol-overlap-'));
  const dbDir = join(root, 'data');
  mkdirSync(dbDir);
  const repo = join(root, 'source');
  const remote = join(root, 'remote.git');
  git(root, 'init', '--bare', remote);
  git(root, 'init', '--initial-branch=dev', repo);
  writeFileSync(join(repo, 'README.md'), 'baseline');
  git(repo, 'add', 'README.md');
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=t@example.test', 'commit', '-m', 'init');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', 'origin', 'dev');

  const db = openDatabase(join(dbDir, 'test.db'));
  migrateDatabase(db);
  db.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team','错峰团队','OV')").run();
  db.sqlite.prepare("INSERT INTO projects (id,name,slug,team_id) VALUES ('project','项目','project','team')").run();
  db.sqlite.prepare("INSERT INTO agents (id,name,adapter_type,team_id,enabled) VALUES ('worker','worker','external','team',1)").run();
  const issues = new IssueService(db);
  const first = issues.create({
    teamId: 'team', title: '核心文件 A', projectId: 'project', state: 'todo',
    description: `目标文件：${coreFile}\n模块划分：automation-patrol`,
  });
  const second = issues.create({
    teamId: 'team', title: '核心文件 B', projectId: 'project', state: 'todo',
    description: `目标文件：${coreFile}\n模块划分：automation-patrol`,
  });

  const calls: string[] = [];
  let releaseFirst: () => void = () => {};
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const service = new PatrolService({
    metrics: fixtureMetrics,
    db, env: {}, issues: () => issues, eligible: () => true,
    authorizeOwner: () => undefined, workspace: () => root, overlapWaitMs: 30 * 60_000,
    execution: {
      agent: (id: string) => id === 'worker' ? { id, name: id, adapterType: 'external', adapterConfig: '{}',
        command: null, args: '[]', cwd: null, deviceId: null, teamId: 'team', env: '{}', enabled: 1, modelRef: null } : undefined,
      models: async () => ({ models: [{ id: 'm1', label: 'M1', efforts: [{ id: 'low', label: 'Low' }] }] }),
      list: async () => [],
      turn: async (input: never) => {
        const issue = (input as { issue: { id: string; identifier: string } }).issue;
        calls.push(issue.identifier);
        if (issue.id === first.id) await firstGate;
        // 权限类失败是人工阻塞，确保不会自动恢复干扰第二轮断言。
        throw new Error('权限不足，需要人工处理');
      },
      archive: async () => undefined, sessionBusy: async () => false,
    } as never,
    verifyMerge: async () => undefined,
  });
  try {
    service.save('team', 'owner', Settings.parse({
      dispatch: { agentId: 'worker' }, executor: { agentId: 'worker' },
      reviewer: null, enabled: true, projects: ['project'], syncLinear: false,
      issueIds: [first.id, second.id], repositories: [{ projectId: 'project', address: repo }],
    }));
    await service.tick('team', true);
    await waitFor(() => calls.includes(first.identifier), '首个事项应开始执行');
    assert.deepEqual(calls, [first.identifier], '第二个事项必须让行，不能并发编辑同一核心文件');

    const state = service.queue('team')?.overlap;
    assert.equal(state?.claims.length, 1);
    assert.equal(state?.claims[0]?.issueId, first.id);
    assert.equal(state?.waiting.length, 1);
    assert.equal(state?.waiting[0]?.issueId, second.id);
    assert.deepEqual(state?.waiting[0]?.sharedFiles, [coreFile]);

    const logs = service.logs('team');
    const waitingLog = logs.find(({ action }) => action === '核心文件重叠，错峰等待');
    assert.ok(waitingLog, '应记录让行日志');
    assert.match(waitingLog!.detail, new RegExp(second.identifier));
    assert.match(waitingLog!.detail, /service\.ts/);
    assert.match(waitingLog!.detail, /重新评估/);

    releaseFirst();
    await waitFor(() => service.logs('team').some(({ action }) => action === '错峰资源已释放'),
      '任务结束应自动释放占用');
    assert.equal(service.queue('team')?.overlap.claims.length, 0);

    await service.tick('team', true);
    await waitFor(() => calls.includes(second.identifier), '释放后排队事项应能开工');
  } finally {
    releaseFirst();
    await service.close();
    closeDatabase(db);
    rmSync(root, { recursive: true, force: true });
  }
});

test('同仓不同目录的两个事项可并发执行', { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'daxe-patrol-parallel-'));
  const dbDir = join(root, 'data');
  mkdirSync(dbDir);
  const repo = join(root, 'source');
  const remote = join(root, 'remote.git');
  git(root, 'init', '--bare', remote);
  git(root, 'init', '--initial-branch=dev', repo);
  writeFileSync(join(repo, 'README.md'), 'baseline');
  git(repo, 'add', 'README.md');
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=t@example.test', 'commit', '-m', 'init');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', 'origin', 'dev');

  const db = openDatabase(join(dbDir, 'test.db'));
  migrateDatabase(db);
  db.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team','并发团队','PA')").run();
  db.sqlite.prepare("INSERT INTO projects (id,name,slug,team_id) VALUES ('project','项目','project','team')").run();
  // agents.max_concurrent_runs 默认 1（TAN-11163 容量租约会按它限制同一智能体的路数）。
  // 本用例验证的是「同仓不同目录不应被错峰锁住」，需要智能体本身允许多路。
  db.sqlite.prepare("INSERT INTO agents (id,name,adapter_type,team_id,enabled,max_concurrent_runs) VALUES ('worker','worker','external','team',1,4)").run();
  const issues = new IssueService(db);
  const left = issues.create({
    teamId: 'team', title: '服务端目录', projectId: 'project', state: 'todo',
    description: '目标文件：apps/server/src/modules/projects/service.ts',
  });
  const right = issues.create({
    teamId: 'team', title: '网页目录', projectId: 'project', state: 'todo',
    description: '目标文件：apps/web/src/main.ts',
  });

  const calls = new Set<string>();
  let releaseAll: () => void = () => {};
  // TAN-11163 容量控制在探测不到资源时只开 1 路；本用例验证的是错峰不误锁，需给出充裕资源。
  const gate = new Promise<void>((resolve) => { releaseAll = resolve; });
  const service = new PatrolService({
    metrics: fixtureMetrics,
    db, env: {}, issues: () => issues, eligible: () => true,
    authorizeOwner: () => undefined, workspace: () => root,
    execution: {
      agent: (id: string) => id === 'worker' ? { id, name: id, adapterType: 'external', adapterConfig: '{}',
        command: null, args: '[]', cwd: null, deviceId: null, teamId: 'team', env: '{}', enabled: 1, modelRef: null } : undefined,
      models: async () => ({ models: [{ id: 'm1', label: 'M1', efforts: [{ id: 'low', label: 'Low' }] }] }),
      list: async () => [],
      turn: async (input: never) => {
        calls.add((input as { issue: { identifier: string } }).issue.identifier);
        await gate;
        throw new Error('权限不足，需要人工处理');
      },
      archive: async () => undefined, sessionBusy: async () => false,
    } as never,
    verifyMerge: async () => undefined,
  });
  try {
    service.save('team', 'owner', Settings.parse({
      dispatch: { agentId: 'worker' }, executor: { agentId: 'worker' },
      reviewer: null, enabled: true, projects: ['project'], syncLinear: false,
      capacity: { automatic: false, teamLimit: 2 },
      issueIds: [left.id, right.id], repositories: [{ projectId: 'project', address: repo }],
    }));
    await service.tick('team', true);
    await waitFor(() => calls.size === 2, '不同目录的事项应同时进入执行');
    assert.ok(calls.has(left.identifier) && calls.has(right.identifier));
    assert.ok(!service.logs('team').some(({ action }) => action === '核心文件重叠，错峰等待'));
  } finally {
    releaseAll();
    await service.close();
    closeDatabase(db);
    rmSync(root, { recursive: true, force: true });
  }
});

test('只读设计稿章节与复用引用不触发核心文件重叠，真实修改同一文件仍错峰', () => {
  const uiA = changeSurface({
    teamId: 'team',
    issueId: 'ui-a',
    identifier: 'TAN-11191',
    repository,
    description: [
      '## UI 与交互设计基准（已提前定稿，无需重新设计）',
      '- 设计总纲与真实 CSS Token：`docs/design/workbench-ui/README.md`（复用 `apps/web/src/styles/input.css` 变量，禁止使用不存在的 `--surface`）',
      '- 模块详细规范：`docs/design/workbench-ui/01-updates-and-smart-issues.md`',
      '- 可视化交互原型：`docs/design/workbench-ui/index.html#smart-updates`',
      '',
      '## 开发范围',
      '1. 设置更新界面按钮按状态精确显隐（`apps/web/src/features/settings/updates/UpdatesPage.tsx`）：',
      '   - 严格按 `docs/design/workbench-ui/01-updates-and-smart-issues.md` 的状态矩阵渲染。',
      '',
      '## 验收标准',
      '- 严格符合 `docs/design/workbench-ui/01-updates-and-smart-issues.md`。',
    ].join('\n'),
  });
  const uiB = changeSurface({
    teamId: 'team',
    issueId: 'ui-b',
    identifier: 'TAN-11199',
    repository,
    description: [
      '## UI 与交互设计基准（已提前定稿，无需重新设计）',
      '- 设计总纲与真实 CSS Token：`docs/design/workbench-ui/README.md`（复用 `apps/web/src/styles/input.css` 变量）',
      '- 模块详细规范：`docs/design/workbench-ui/04-workbench-split-blockers.md`',
      '',
      '## 开发范围',
      '- 严格按 `docs/design/workbench-ui/04-workbench-split-blockers.md` 第四节改造 `apps/web/src/features/automation/PatrolBlockers.tsx`（复用 `apps/web/src/styles/input.css` 变量）。',
    ].join('\n'),
  });

  assert.deepEqual(uiA.files, ['apps/web/src/features/settings/updates/updatespage.tsx']);
  assert.deepEqual(uiB.files, ['apps/web/src/features/automation/patrolblockers.tsx']);

  const coordinator = new OverlapCoordinator();
  coordinator.claim(uiA);
  const concurrent = coordinator.evaluate(uiB);
  assert.equal(concurrent.decision, 'admit', '共享只读设计基准和 CSS 变量复用引用不应错峰');
  assert.deepEqual(concurrent.sharedFiles, []);

  // 真实都要修改同一个 CSS 文件或同一个设计文档时，仍必须错峰。
  const editCssA = changeSurface({
    teamId: 'team',
    issueId: 'css-a',
    identifier: 'CSS-1',
    repository,
    description: '## 开发范围\n- 修改 `apps/web/src/styles/input.css` 新增暗色主题 Token。',
  });
  const editCssB = changeSurface({
    teamId: 'team',
    issueId: 'css-b',
    identifier: 'CSS-2',
    repository,
    description: '## 开发范围\n- 更新 `apps/web/src/styles/input.css` 调整边框颜色变量。',
  });
  coordinator.claim(editCssA);
  const cssConflict = coordinator.evaluate(editCssB);
  assert.equal(cssConflict.decision, 'stagger', '两项均真实修改 input.css 时仍应错峰');
  assert.deepEqual(cssConflict.sharedFiles, ['apps/web/src/styles/input.css']);

  const editDocA = changeSurface({
    teamId: 'team',
    issueId: 'doc-a',
    identifier: 'DOC-1',
    repository,
    description: '目标文件：docs/design/workbench-ui/README.md',
  });
  const editDocB = changeSurface({
    teamId: 'team',
    issueId: 'doc-b',
    identifier: 'DOC-2',
    repository,
    description: '在 `docs/design/workbench-ui/README.md` 中补充新章节说明。',
  });
  coordinator.claim(editDocA);
  const docConflict = coordinator.evaluate(editDocB);
  assert.equal(docConflict.decision, 'stagger', '两项均真实写入同一设计文档时仍应错峰');
  assert.deepEqual(docConflict.sharedFiles, ['docs/design/workbench-ui/readme.md']);
});
