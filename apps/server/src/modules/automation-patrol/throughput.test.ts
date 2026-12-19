import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyFailure, consumesRepairBudget } from './recovery.ts';
import { parseMergeFailure } from './merge-diagnosis.ts';
import { PatrolMergeTestFailure } from './repository.ts';
import { localAgyStopped } from './local-stop.ts';
import { withMergeSlot } from './merge-queue.ts';
import { orderScanIssues } from './priority.ts';
import { isStorageFull, legacyTestDiskReport, verificationStorageFull } from './storage.ts';

test('验证报告里的成功用例与模拟写满数据不构成磁盘故障', () => {
  const stderr = '✔ 磁盘不足暂停新派单并停止已有 ENOSPC 的自动重试\n✖ unrelated\nAssertionError: SQLITE_FULL';
  const summary = 'pnpm run verify 磁盘空间不足：automation-patrol/stuck.test.ts\nverify FAILED：test';
  assert.ok(legacyTestDiskReport(summary));
  const spawn = "pnpm run verify 磁盘空间不足：scripts/verify.mjs:609:23)\r\n  code: 'UNKNOWN',\r\n  syscall: 'spawn'";
  assert.equal(legacyTestDiskReport(spawn), true);
  assert.equal(legacyTestDiskReport(spawn + ' ENOSPC'), false);
  assert.ok(!legacyTestDiskReport(summary + ' ENOSPC'));
  assert.ok(!legacyTestDiskReport(summary.replace('不足', '不足（已核实）')));
  assert.ok(!isStorageFull(new Error('合并结果测试未通过：' + stderr)));
  const enough = () => 35n * 1024n ** 3n;
  assert.equal(verificationStorageFull({ stderr, code: 1 }, ['C:', 'D:'], enough), false);
  assert.equal(verificationStorageFull({ stderr }, ['C:', 'D:'], path => path === 'D:' ? 0n : enough()), true);
  assert.equal(verificationStorageFull({ code: 'ENOSPC' }, [], enough), true);
  assert.equal(verificationStorageFull({ cause: { code: 'SQLITE_FULL' } }, [], enough), true);
  assert.equal(verificationStorageFull({ stderr }, ['C:'], () => { throw new Error('unavailable'); }), false);
});

test('合并扫描与实际入场都按解锁下游数、关键路径、入队顺序排序，不抢占在途验证', async () => {
  const priority = new Map([['leaf', { downstream: 0, criticalPath: 0 }], ['two', { downstream: 2, criticalPath: 1 }],
    ['long', { downstream: 2, criticalPath: 2 }]]);
  const items = [...priority.keys()].map(id => ({ id }));
  const ids = orderScanIssues(items, new Map(), () => 'approved', priority).map(i => i.id);
  assert.deepEqual(ids, ['long', 'two', 'leaf']);
  const history: string[] = [];
  let admit!: () => void;
  const running = withMergeSlot('test-queue', undefined, undefined, () => new Promise<void>(resolve => {
    history.push('active');
    admit = resolve;
  }));
  const queued = items.map(({ id }) => withMergeSlot('test-queue', priority.get(id), undefined, async () => history.push(id)));
  const controller = new AbortController();
  const canceled = withMergeSlot('test-queue', priority.get('long'), controller.signal, async () => assert.fail('已取消'));
  controller.abort();
  await assert.rejects(canceled, /abort/i);
  assert.deepEqual(history, ['active']);
  admit();
  await Promise.all([running, ...queued]);
  assert.deepEqual(history, ['active', ...ids]);
});

test('旧版无会话 ID 的本机 agy 必须核实进程退出和工作树一致，无法确认时不接力', async () => {
  const idle = async () => ['node.exe'];
  const stamp = async () => ({ key: 'same', changedAt: 1 });
  assert.equal(await localAgyStopped('agy', '.', 'same', idle, stamp), true);
  assert.equal(await localAgyStopped('agy', '.', 'changed', idle, stamp), false);
  assert.equal(await localAgyStopped('agy', '.', 'same', async () => ['AGY.EXE'], stamp), false);
  assert.equal(await localAgyStopped('agy', '.', 'same', async () => undefined, stamp), false);
  assert.equal(await localAgyStopped('wrapper', '.', 'same', idle, stamp), false);
});

test('基线和候选对比使用未裁掉的断言，不把测试摘要当成用例', () => {
  const diagnosticOutput = '✔ passing\n'.repeat(200) +
    '✖ failing tests:\n✖ important (202.3ms)\nAssertionError: expected 42\n' + '✔ next\n'.repeat(300);
  const failure = new PatrolMergeTestFailure('dev', 'shortened', { diagnosticOutput, stage: 'verify' });
  const evidence = parseMergeFailure(failure);
  assert.deepEqual(evidence.testNames, ['important']);
  assert.match(evidence.errors[0]!.text, /expected 42/);
});

test('验证资源不足保留审批并退避，不发回代码返修', () => {
  const failure = classifyFailure('验证进程内存不足（pnpm run verify），已保留交付。');
  assert.equal(failure.code, 'verification-resource');
  assert.equal(failure.mode, 'auto');
  assert.equal(consumesRepairBudget(failure.code), false);
});
