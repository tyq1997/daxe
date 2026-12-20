import assert from 'node:assert/strict';
import test from 'node:test';
import { migrationNumber, planMigrationRenumber } from './migration-numbers.mjs';

test('迁移编号：同号冲突时保留 base 已有的，其余顺延', () => {
  const renames = planMigrationRenumber(
    ['0081_patrol_capacity.sql', '0082_and15_cloud_chat.sql', '0082_patrol_control.sql', '0083_x.sql'],
    { keep: { 82: '0082_and15_cloud_chat.sql' } },
  );
  assert.deepEqual(renames, [{ from: '0082_patrol_control.sql', to: '0084_patrol_control.sql' }]);
});

test('无 base 时保留字典序第一个，其余按顺序顺延', () => {
  const renames = planMigrationRenumber(['0001_a.sql', '0001_b.sql', '0001_c.sql']);
  assert.deepEqual(renames, [
    { from: '0001_b.sql', to: '0002_b.sql' },
    { from: '0001_c.sql', to: '0003_c.sql' },
  ]);
});

test('base 模式：只顺延 base 之外的新候选迁移，历史编号不动', () => {
  const renames = planMigrationRenumber(
    ['0082_and15_cloud_chat.sql', '0083_and8_sync_id_map.sql', '0083_patrol_multi.sql', '0084_other.sql'],
    { base: ['0082_and15_cloud_chat.sql', '0083_and8_sync_id_map.sql'] },
  );
  assert.deepEqual(renames, [{ from: '0083_patrol_multi.sql', to: '0085_patrol_multi.sql' }]);
});

test('base 模式：候选之间撞号时只顺延后出现的那一个', () => {
  assert.deepEqual(planMigrationRenumber(['0083_a.sql', '0083_b.sql'], { base: [] }), [
    { from: '0083_b.sql', to: '0084_b.sql' },
  ]);
});

test('编号不重复时返回空计划；非编号文件被忽略', () => {
  assert.deepEqual(planMigrationRenumber(['0081_a.sql', '0082_b.sql', 'README.md']), []);
  assert.equal(migrationNumber('0082_x.sql'), 82);
  assert.equal(migrationNumber('down'), undefined);
});
