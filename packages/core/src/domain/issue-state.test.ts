import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ISSUE_STATE_TRANSITIONS,
  assertTransition,
  canTransition,
  type IssueState,
} from './issue.ts';

const STATES = Object.keys(ISSUE_STATE_TRANSITIONS) as IssueState[];

test('合法迁移：覆盖迁移表中的每一条', () => {
  for (const from of STATES) {
    for (const to of ISSUE_STATE_TRANSITIONS[from]) {
      assert.equal(canTransition(from, to), true, `${from} -> ${to} 应允许`);
      assert.doesNotThrow(() => assertTransition(from, to));
    }
  }
});

test('反向迁移被拒绝：迁移表之外的组合全部 false', () => {
  for (const from of STATES) {
    for (const to of STATES) {
      const allowed = ISSUE_STATE_TRANSITIONS[from].includes(to);
      if (from === to || !allowed) {
        assert.equal(canTransition(from, to), false, `${from} -> ${to} 应拒绝`);
        assert.throws(() => assertTransition(from, to), /非法 Issue 状态迁移/);
      }
    }
  }
});

test('终态约束：done 只能回到 in_review，canceled 只能回 backlog', () => {
  assert.deepEqual(ISSUE_STATE_TRANSITIONS.done, ['in_review']);
  assert.deepEqual(ISSUE_STATE_TRANSITIONS.canceled, ['backlog']);
  assert.equal(canTransition('done', 'in_progress'), false);
  assert.equal(canTransition('canceled', 'todo'), false);
});

test('不允许原地迁移', () => {
  for (const s of STATES) {
    assert.equal(canTransition(s, s), false);
  }
});
