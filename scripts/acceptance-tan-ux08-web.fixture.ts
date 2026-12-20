import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildApp } from '../apps/server/src/app.ts';
import { closeDatabase, openDatabase } from '../apps/server/src/db/client.ts';
import { migrateDatabase } from '../apps/server/src/db/migrate.ts';
import { IssueService } from '../apps/server/src/modules/issues/service.ts';
import { ProjectService } from '../apps/server/src/modules/projects/service.ts';
import { setProgressClockForTests } from '../apps/server/src/modules/projects/progress-history.ts';

export const root = resolve(import.meta.dirname, '..');
export const team = { id: 'ux08-team', name: '协作验收团队', key: 'UX08' };
export const otherTeam = { id: 'ux08-other', name: '独立验收团队', key: 'UXO' };
export const names = {
  project: '协作工作区超长中文项目名称，用于检查窄屏项目标题与操作入口能否同时阅读',
  milestone: '指定里程碑：跨角色协作验收与关键操作在窄屏中的完整显示',
  empty: '空里程碑：没有关联事项',
  primary: '协作事项甲：标签优先级与讨论读回',
  secondary: '协作事项乙：切换后保留独立评论草稿',
  initialLabel: '原有标签：日常协作',
  addedLabel: '新增标签：浏览器验收',
  update:
    '本轮项目动态包含一段长中文，用于检查侧栏摘要能否定位原记录，以及原记录在窄屏是否能够完整阅读。',
};
export const labels = { initial: 'ux08-label-initial', added: 'ux08-label-added' };

export async function startFixture({
  snapshot,
  projectFlow = false,
}: {
  snapshot?: string;
  projectFlow?: boolean;
} = {}) {
  const web = resolve(root, 'apps/web/dist');
  const dir = mkdtempSync(join(tmpdir(), 'daex-tan11097-'));
  const dbPath = join(dir, 'acceptance.db');
  const secret = randomBytes(32).toString('hex');
  const gate = randomBytes(24).toString('hex');
  const mail = new Map<string, string>();
  const app = buildApp({
    env: {
      NODE_ENV: 'production',
      AUTH_TOKEN: gate,
      DAEX_AUTH_SECRET: secret,
      DAEX_DB_PATH: dbPath,
      DAEX_WEB_DIST: web,
      DAEX_ATTACHMENTS_DIR: join(dir, 'attachments'),
      DAEX_DISPATCH_LOOP: '0',
      DAEX_RATE_LIMIT: 'off',
      LOG_LEVEL: 'warn',
    },
    auth: {
      secret,
      mailer: {
        async sendPasswordReset() {},
        async sendEmailVerification({ to, token }) {
          mail.set(to, token);
        },
      },
    },
  });
  async function close() {
    setProgressClockForTests(null);
    try {
      await app.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  try {
    const handle = openDatabase(dbPath);
    const today = new Date();
    const at = (daysAgo: number) =>
      new Date(
        Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - daysAgo, 12),
      ).toISOString();
    let fixture;
    try {
      migrateDatabase(handle);
      const insertTeam = handle.sqlite.prepare(
        'INSERT INTO teams (id, name, key) VALUES (?, ?, ?)',
      );
      for (const entry of [team, otherTeam]) insertTeam.run(entry.id, entry.name, entry.key);
      const state = handle.sqlite.prepare(
        'INSERT INTO workflow_states (id, team_id, key, name, category, position, is_active, is_default) VALUES (?, ?, ?, ?, ?, ?, 1, ?)',
      );
      for (const [position, [key, name, category]] of [
        ['todo', '待办', 'unstarted'],
        ['in_progress', '进行中', 'started'],
        ['done', '已完成', 'completed'],
      ].entries()) {
        state.run(
          `ux08-state-${key}`,
          team.id,
          key,
          name,
          category,
          position,
          Number(position === 0),
        );
      }
      const label = handle.sqlite.prepare(
        'INSERT INTO labels (id, name, color, team_id) VALUES (?, ?, ?, ?)',
      );
      label.run(labels.initial, names.initialLabel, '#7c65cf', team.id);
      label.run(labels.added, names.addedLabel, '#3275aa', team.id);

      let now = at(3);
      setProgressClockForTests(() => now);
      const projects = new ProjectService(handle);
      const issues = new IssueService(handle);
      const project = projects.createProject({
        name: names.project,
        slug: 'tan-11097-ux08',
        teamId: team.id,
      });
      const milestone = projects.createMilestone(project.id, { name: names.milestone });
      const empty = projects.createMilestone(project.id, { name: names.empty });
      const primary = issues.create({
        teamId: team.id,
        title: names.primary,
        projectId: project.id,
        milestoneId: milestone.id,
        state: 'todo',
        labelIds: [labels.initial],
      });
      const secondary = issues.create({
        teamId: team.id,
        title: names.secondary,
        projectId: project.id,
        state: 'todo',
      });
      for (const [daysAgo, next] of [
        [2, 'in_progress'],
        [1, 'done'],
        [0, 'in_progress'],
      ] as const) {
        now = at(daysAgo);
        issues.update(primary.id, { version: issues.get(primary.id).version, state: next });
      }
      fixture = {
        project,
        milestone,
        empty,
        primary,
        secondary,
        historyDates: [at(2), at(1), at(0)].map((day) => day.slice(0, 10)),
      };
    } finally {
      closeDatabase(handle);
    }

    const base = await app.listen({ host: '127.0.0.1', port: 0 });
    const makeUser = async (role: 'owner' | 'member' | 'outsider' | 'viewer', name: string) => {
      const email = `${role}@ux08.example.com`;
      const password = `Aa9!${randomBytes(20).toString('hex')}`;
      const post = (path: string, body: object) =>
        fetch(`${base}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-daex-token': gate },
          body: JSON.stringify(body),
        });
      const register = await post('/api/auth/register', { email, password, name });
      assert.ok(register.ok, `隔离账号 ${role} 注册 HTTP ${register.status}`);
      const { user } = (await register.json()) as { user: { id: string } };
      const code = mail.get(email);
      assert.ok(code, `隔离账号 ${role} 验证码应由测试 mailer 接收`);
      const verify = await post('/api/auth/email/verify', { email, code });
      assert.ok(verify.ok, `隔离账号 ${role} 验证 HTTP ${verify.status}`);
      mail.delete(email);
      return { id: user.id, role, email, password, name };
    };
    const owner = await makeUser('owner', '验收成员甲');
    const member = await makeUser('member', '验收成员乙');
    const outsider = await makeUser('outsider', '验收非成员');
    const viewer = projectFlow ? await makeUser('viewer', '只读验收成员') : undefined;
    const data = openDatabase(dbPath);
    try {
      const membership = data.sqlite.prepare(
        'INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      );
      for (const user of [owner, member, outsider]) {
        const group = user.role === 'outsider' ? otherTeam : team;
        membership.run(
          group.id,
          user.id,
          user.role === 'member' ? 'member' : 'owner',
          at(0),
          at(0),
        );
      }
      const projects = new ProjectService(data);
      const emptyProject = projectFlow
        ? projects.createProject({
            name: '独立团队空项目',
            slug: 'tan-11094-empty-project',
            teamId: otherTeam.id,
          })
        : undefined;
      if (viewer) {
        membership.run(team.id, viewer.id, 'viewer', at(0), at(0));
        membership.run(otherTeam.id, owner.id, 'owner', at(0), at(0));
      }
      projects.createUpdate(
        fixture.project.id,
        { body: names.update, issueId: fixture.primary.id, milestoneId: fixture.milestone.id },
        { actorId: owner.id, teamId: team.id, admin: true },
      );
      if (snapshot) data.sqlite.prepare('VACUUM INTO ?').run(snapshot);
      return { ...fixture, base, gate, owner, member, outsider, viewer, emptyProject, close };
    } finally {
      closeDatabase(data);
    }
  } catch (error) {
    await close();
    throw error;
  }
}
