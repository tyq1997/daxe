import assert from 'node:assert/strict';
import test from 'node:test';
import { parseChatCommand, consumeTeamFlag } from '@daex/core';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { CHAT_COMMANDS, executeCommand } from './commands.ts';

const actor = { id: 'u1', teamId: 'team-1' };

function setup() {
  const handle = openDatabase(':memory:');
  migrateDatabase(handle);
  handle.sqlite.prepare("insert into teams (id, name, key) values ('team-1','T','DCL')").run();
  handle.sqlite
    .prepare(
      `insert into issues (id, identifier, title, state, priority, creator_type, creator_id, team_id, created_at, updated_at, version)
       values ('issue-1','DCL-1','示例 issue','todo','none','user','u1','team-1','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z',1)`,
    )
    .run();
  return handle;
}

test('解析：/ 指令、--team 值消费、补全注册表来自 core', () => {
  assert.equal(parseChatCommand('hello'), null);
  const parsed = parseChatCommand('/new 修复登录 --team team-1');
  assert.equal(parsed?.name, 'new');
  assert.deepEqual(consumeTeamFlag(parsed!.args), { rest: ['修复登录'], teamId: 'team-1' });
  assert.equal(CHAT_COMMANDS.length, 6);
});

test('写操作需要确认；确认后 /new 用 actor team 建单并返回 identifier 链接', () => {
  const handle = openDatabase(':memory:');
  migrateDatabase(handle);
  handle.sqlite.prepare("insert into teams (id, name, key) values ('team-1','T','DCL')").run();
  try {
    const needs = executeCommand(handle, '/new 新任务', actor);
    assert.equal(needs.needsConfirm, true);
    assert.equal(needs.ok, false);

    const result = executeCommand(handle, '/new 新任务', actor, { confirm: true });
    assert.equal(result.ok, true);
    assert.match(result.card?.links[0]?.href ?? '', /#\/issues\?issue=/);
    assert.equal((handle.sqlite.prepare("select count(*) as n from issues where title='新任务'").get() as { n: number }).n, 1);
  } finally {
    closeDatabase(handle);
  }
});

test('跨团队 --team 被拒绝；未知 issue 给可读错误', () => {
  const handle = setup();
  try {
    const cross = executeCommand(handle, '/new x --team team-2', actor, { confirm: true });
    assert.equal(cross.ok, false);
    assert.match(cross.message, /跨团队/);

    const missing = executeCommand(handle, '/plan DCL-404', actor);
    assert.equal(missing.ok, false);
    assert.match(missing.message, /issue 不存在/);
  } finally {
    closeDatabase(handle);
  }
});

test('identifier 解析：/plan /summarize /split 接受 DCL-1', () => {
  const handle = setup();
  try {
    const plan = executeCommand(handle, '/plan DCL-1', actor);
    assert.equal(plan.ok, true);
    assert.match(plan.card?.links[0]?.href ?? '', /DCL-1/);
    const summary = executeCommand(handle, '/summarize DCL-1', actor);
    assert.equal(summary.ok, true);
    const split = executeCommand(handle, '/split DCL-1 2', actor);
    assert.equal(split.ok, true);
    assert.match(split.card?.summary ?? '', /子任务 2/);
    const standup = executeCommand(handle, '/standup', actor);
    assert.equal(standup.ok, true);
  } finally {
    closeDatabase(handle);
  }
});