import assert from 'node:assert/strict';
import test from 'node:test';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { ProjectService } from './service.ts';

/** TAN-11090：项目动态链接与分页的隔离测试数据，不触碰真实团队/账号。 */
function setup(): { handle: DbHandle; service: ProjectService } {
  const handle = openDatabase(':memory:');
  migrateDatabase(handle);
  handle.sqlite
    .prepare("insert into teams (id, name, key) values ('ta', 'Team A', 'TA'), ('tb', 'Team B', 'TB')")
    .run();
  return { handle, service: new ProjectService(handle) };
}

function addIssue(
  handle: DbHandle,
  id: string,
  projectId: string,
  teamId: string,
  state = 'todo',
): void {
  handle.sqlite
    .prepare(
      `insert into issues (id, identifier, title, state, priority, creator_type, creator_id, team_id, project_id, created_at, updated_at, version)
       values (?, ?, ?, ?, 'none', 'user', 'u1', ?, ?, ?, ?, 1)`,
    )
    .run(id, `DCL-${id}`, `事项 ${id}`, state, teamId, projectId,
      '2026-12-05T09:00:00.000Z', '2026-12-05T09:00:00.000Z');
}

const admin = { actorId: 'u-admin', admin: true };

test('TAN-11090：六条更新含同日同名两条，按最新排序且 keyset 翻页不重不漏', () => {
  const { handle, service } = setup();
  try {
    const project = service.createProject({ name: 'UX04', slug: 'ux04' });
    service.createMilestone(project.id, { name: '同名里程碑' });
    service.createMilestone(project.id, { name: '同名里程碑' });
    const longBody = '长文本换行检查 Long English sentence with spaces: ' + '项目动态摘要必须能定位原记录 '.repeat(40);
    const bodies = ['更新一', '更新二', longBody, '更新四', '更新五', '更新六'];
    for (const body of bodies) service.createUpdate(project.id, { body }, admin);
    const rows = service.listUpdates(project.id);
    const manual = rows.filter((item) => item.kind === 'update');
    const milestoneEvents = rows.filter((item) => item.kind === 'milestone_created');
    assert.equal(manual.length, 6);
    assert.equal(milestoneEvents.length, 2);
    // 同日同名：两条里程碑事件同名，两条人工更新同一时间戳但稳定 ID 不同。
    handle.sqlite.prepare("UPDATE project_updates SET created_at = '2026-12-01T10:00:00.000Z' WHERE kind LIKE 'milestone_%'").run();
    manual.forEach((item, index) => {
      const createdAt = index < 2
        ? '2026-12-05T10:00:00.000Z'
        : `2026-12-05T0${9 - index}:00:00.000Z`;
      handle.sqlite.prepare('UPDATE project_updates SET created_at = ? WHERE id = ?').run(createdAt, item.id);
    });
    const latest = service.listUpdates(project.id).filter((item) => item.kind === 'update');
    assert.notEqual(latest[0]?.id, latest[1]?.id);
    assert.equal(latest[0]?.createdAt, latest[1]?.createdAt);
    assert.equal(milestoneEvents[0]?.body, milestoneEvents[1]?.body);
    assert.notEqual(milestoneEvents[0]?.milestoneId, milestoneEvents[1]?.milestoneId);

    const all = service.listUpdates(project.id);
    assert.equal(all.length, 8);
    const collected: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 4; page += 1) {
      const result = service.listUpdatesPage(project.id, {}, { limit: 2, before: cursor });
      collected.push(...result.items.map((item) => item.id));
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    assert.equal(new Set(collected).size, collected.length, '分页之间没有重复 ID');
    assert.deepEqual(collected, all.map((item) => item.id), '分页顺序与完整列表一致');
    assert.throws(
      () => service.listUpdatesPage(project.id, {}, { limit: 2, before: 'bad-cursor' }),
      /分页游标格式无效/,
    );
  } finally {
    closeDatabase(handle);
  }
});

test('TAN-11090：关联目标带稳定 ID；删除、归档、无权均有可返回状态', () => {
  const { handle, service } = setup();
  try {
    const project = service.createProject({ name: 'UX04', slug: 'ux04', teamIds: ['ta', 'tb'] });
    const milestone = service.createMilestone(project.id, { name: '导航与入口' });
    addIssue(handle, 'i1', project.id, 'ta');
    addIssue(handle, 'i2', project.id, 'tb');

    const created = service.createUpdate(
      project.id,
      { body: '完成入口联调', issueId: 'i1', milestoneId: milestone.id },
      admin,
    );
    assert.equal(created.issueId, 'i1');
    assert.equal(created.issueIdentifier, 'DCL-i1');
    assert.equal(created.issueState, 'available');
    assert.equal(created.milestoneId, milestone.id);
    assert.equal(created.milestoneState, 'available');

    const completed = service.updateMilestone(milestone.id, { version: milestone.version, state: 'done' }, 'u-admin');
    assert.equal(completed.state, 'done');
    const milestoneEvent = service.listUpdates(project.id).find((item) => item.kind === 'milestone_completed');
    assert.equal(milestoneEvent?.milestoneId, milestone.id, '里程碑状态变化写入稳定 ID，不靠文案反查');

    handle.sqlite.prepare("UPDATE issues SET archived_at = '2026-12-05T11:00:00.000Z' WHERE id = 'i1'").run();
    const archived = service.listUpdates(project.id).find((item) => item.id === created.id)!;
    assert.equal(archived.issueState, 'archived');
    assert.equal(archived.issueAvailable, false);
    assert.equal(archived.issueId, 'i1', '归档后仍保留稳定 ID');

    service.deleteMilestone(milestone.id);
    const deleted = service.listUpdates(project.id).find((item) => item.id === created.id)!;
    assert.equal(deleted.milestoneState, 'missing');
    assert.equal(deleted.milestoneId, milestone.id, '删除后仍保留稳定 ID，界面可返回项目动态');

    const restricted = { actorId: 'u-viewer', teamId: 'ta', admin: false };
    const crossTeam = service.createUpdate(project.id, { body: '跨团队关联', issueId: 'i2' }, admin);
    assert.equal(crossTeam.issueState, 'available');
    const viewerItems = service.listUpdatesPage(
      project.id,
      { viewer: restricted },
      {},
    ).items;
    const visible = viewerItems.find((item) => item.id === crossTeam.id)!;
    assert.equal(visible.issueState, 'forbidden');
    assert.equal(visible.issueIdentifier, null, '授权范围外不下发事项编号与标题');
    assert.equal(visible.issueId, 'i2', '稳定 ID 保留，供界面给出不可访问状态');
    assert.throws(
      () => service.createUpdate(project.id, { body: '不应关联', issueId: 'i2' }, restricted),
      /无权关联该事项/,
    );
    assert.throws(
      () => service.createUpdate(project.id, { body: '不应关联', milestoneId: 'missing' }, admin),
      /关联里程碑不属于当前项目/,
    );
  } finally {
    closeDatabase(handle);
  }
});

test('TAN-11090：新项目没有动态时返回空页与明确计数', () => {
  const { handle, service } = setup();
  try {
    const project = service.createProject({ name: 'Empty', slug: 'empty' });
    const page = service.listUpdatesPage(project.id, {}, {});
    assert.deepEqual(page.items, []);
    assert.equal(page.nextCursor, null);
  } finally {
    closeDatabase(handle);
  }
});
