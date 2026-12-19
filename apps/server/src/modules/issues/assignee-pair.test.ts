import assert from 'node:assert/strict';
import test from 'node:test';
import { assertAssignee, AssigneeError } from './assignee.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';

test('assertAssignee：type/id 必须成对（只给 user 不带 id 直接拒绝）', () => {
  const handle = openDatabase(':memory:');
  migrateDatabase(handle);
  try {
    assert.throws(
      () => assertAssignee(handle, { assigneeType: 'user' }),
      (error: unknown) => error instanceof AssigneeError && error.code === 'VALIDATION_ERROR',
    );
    assert.throws(
      () => assertAssignee(handle, { assigneeId: 'u1' }),
      (error: unknown) => error instanceof AssigneeError,
    );
    // 显式清空（两个 null）允许
    assert.doesNotThrow(() => assertAssignee(handle, { assigneeType: null, assigneeId: null }));
    // 普通 user 指派允许
    assert.doesNotThrow(() => assertAssignee(handle, { assigneeType: 'user', assigneeId: 'u1' }));
  } finally {
    closeDatabase(handle);
  }
});