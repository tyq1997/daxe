#!/usr/bin/env node
/**
 * TAN-11003 验收数据准备。
 *
 * 生成两套互相独立的 SQLite：
 * - fresh：直接用当前 origin/dev 迁移到最新，再写入双团队/双角色基础数据；
 * - upgrade：先迁移到 0028_email_verification.sql，写入旧版项目/里程碑/事项，
 *   再跑完整迁移升级到当前 schema，用于验证升级库不丢数据、归属自动回填。
 *
 * 只写本地临时验收库，不触碰生产/桌面用户数据库。输出 manifest 不含 token。
 */
import { copyFileSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { closeDatabase, openDatabase } from '../apps/server/src/db/client.ts';
import { migrateDatabase } from '../apps/server/src/db/migrate.ts';
import { hashPassword } from '../apps/server/src/modules/auth/password.ts';

const ROOT = resolve(import.meta.dirname, '..');
const DRIZZLE = join(ROOT, 'apps/server', 'drizzle');
const BASELINE_FILE = '0028_email_verification.sql';

export const TEAMS = [
  { id: 't11003-alpha', name: '验收团队 A', key: 'T10A' },
  { id: 't11003-beta', name: '验收团队 B', key: 'T10B' },
];

/** dev 既有 e2e 用例（a/b/c）固定使用 team-e2e，单独补齐以复用现有链路。 */
export const E2E_TEAM = { id: 'team-e2e', name: 'E2E', key: 'E2E' };

export const USERS = [
  {
    id: 't11003-owner',
    email: 'owner@t11003.local',
    name: '验收负责人',
    password: 'T11003!Pass',
    role: 'owner',
  },
  {
    id: 't11003-member',
    email: 'member@t11003.local',
    name: '验收成员',
    password: 'T11003!Pass',
    role: 'member',
  },
];

const WORKFLOW_STATES = [
  ['backlog', 'Backlog', 'backlog', 0, '#8A8F98'],
  ['todo', 'Todo', 'unstarted', 1, '#6B6B72'],
  ['in_progress', 'In Progress', 'started', 2, '#F2C94C'],
  ['in_review', 'In Review', 'started', 3, '#5E6AD2'],
  ['done', 'Done', 'completed', 4, '#27AE60'],
  ['canceled', 'Canceled', 'canceled', 5, '#EB5757'],
];

function now() {
  return new Date().toISOString();
}

function baselineMigrationDir(root) {
  const dir = join(root, 'baseline-migrations');
  mkdirSync(dir, { recursive: true });
  const files = readdirSync(DRIZZLE)
    .filter((file) => file.endsWith('.sql') && file <= BASELINE_FILE)
    .sort();
  for (const file of files) copyFileSync(join(DRIZZLE, file), join(dir, file));
  return dir;
}

async function insertUsers(sqlite, stamp) {
  const hashes = await Promise.all(USERS.map((user) => hashPassword(user.password)));
  const insert = sqlite.prepare(
    `INSERT OR IGNORE INTO users
       (id, email, name, password_hash, email_verified, failed_attempts, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, 0, ?, ?)`,
  );
  sqlite.transaction(() => {
    for (const [index, user] of USERS.entries()) {
      insert.run(user.id, user.email, user.name, hashes[index], stamp, stamp);
    }
  })();
}

function insertTeamsAndMemberships(sqlite, stamp) {
  const team = sqlite.prepare(
    `INSERT OR IGNORE INTO teams (id, name, key, icon, created_at, updated_at, version)
     VALUES (?, ?, ?, ?, ?, ?, 1)`,
  );
  const member = sqlite.prepare(
    `INSERT OR IGNORE INTO memberships (team_id, user_id, role, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
  );
  for (const item of [...TEAMS, E2E_TEAM]) team.run(item.id, item.name, item.key, item.key.slice(-2), stamp, stamp);
  for (const user of USERS) {
    for (const teamItem of TEAMS) {
      member.run(teamItem.id, user.id, user.role, stamp, stamp);
    }
  }
  // dev 既有 a/b/c 用静态 token 的 local-user 身份，需要看到 team-e2e。
  member.run(E2E_TEAM.id, 'local-user', 'owner', stamp, stamp);
}

function seedCurrentTables(sqlite, stamp) {
  insertTeamsAndMemberships(sqlite, stamp);

  const state = sqlite.prepare(
    `INSERT OR IGNORE INTO workflow_states
       (id, team_id, key, name, category, position, color, is_active, is_default, created_at, updated_at, version)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 1)`,
  );
  const label = sqlite.prepare(
    `INSERT OR IGNORE INTO labels (id, name, color, description, team_id, created_at, updated_at, version)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
  );
  const counter = sqlite.prepare(
    `INSERT OR IGNORE INTO issue_counters (team_id, next_value) VALUES (?, ?)`,
  );
  const agent = sqlite.prepare(
    `INSERT OR IGNORE INTO agents
       (id, name, description, status, capabilities, adapter_type, command, team_id, created_at, updated_at, version)
     VALUES (?, ?, ?, 'online', '[]', 'custom', 'node', ?, ?, ?, 1)`,
  );

  for (const team of [...TEAMS, E2E_TEAM]) {
    for (const [key, name, category, position, color] of WORKFLOW_STATES) {
      state.run(
        `${team.id}-state-${key}`,
        team.id,
        key,
        name,
        category,
        position,
        color,
        key === 'backlog' ? 1 : 0,
        stamp,
        stamp,
      );
    }
    label.run(`${team.id}-label-bug`, 'bug', '#EB5757', '缺陷', team.id, stamp, stamp);
    label.run(`${team.id}-label-feature`, 'feature', '#5E6AD2', '功能', team.id, stamp, stamp);
    counter.run(team.id, 1);
    agent.run(`${team.id}-agent`, `验收 Agent ${team.key}`, 'TAN-11003 验收用', team.id, stamp, stamp);
  }

  // TAN-11088：历史遗留关联——标签属于 B 团队，但事项属于 A 团队。
  // 它不应出现在 A 团队的可选标签里，却必须在详情按名称可读。
  const historicalLabelId = `${TEAMS[1].id}-label-historical`;
  const historicalIssueId = 't11003-historical-issue';
  label.run(historicalLabelId, '历史标签', '#8A8F98', '跨团队遗留关联', TEAMS[1].id, stamp, stamp);
  sqlite
    .prepare(
      `INSERT OR IGNORE INTO issues
         (id, identifier, title, description, state, sort_order, priority, assignee_type, assignee_id,
          creator_type, creator_id, team_id, project_id, milestone_id, created_at, updated_at, version)
       VALUES (?, ?, ?, ?, 'todo', 0, 'none', 'user', ?, 'user', ?, ?, ?, ?, ?, ?, 1)`,
    )
    .run(
      historicalIssueId,
      `${TEAMS[0].key}-9001`,
      '历史标签事项',
      'TAN-11088 验收：历史标签按名称可读',
      USERS[0].id,
      USERS[0].id,
      TEAMS[0].id,
      null,
      null,
      stamp,
      stamp,
    );
  sqlite
    .prepare('INSERT OR IGNORE INTO issue_labels (issue_id, label_id) VALUES (?, ?)')
    .run(historicalIssueId, historicalLabelId);
}

function seedLegacyRows(sqlite, stamp) {
  const legacyProject = 't11003-legacy-project';
  const legacyMilestone = 't11003-legacy-milestone';
  const legacyIssue = 't11003-legacy-issue';

  sqlite
    .prepare(
      `INSERT OR IGNORE INTO projects
         (id, name, slug, description, state, priority, health, team_id, lead_id, created_at, updated_at, version)
       VALUES (?, ?, ?, ?, 'in_progress', 'medium', 'on_track', ?, ?, ?, ?, 1)`,
    )
    .run(
      legacyProject,
      '升级前保留项目',
      't11003-legacy-project',
      '升级库迁移前创建，升级后应保持可见且归属回填',
      TEAMS[0].id,
      USERS[0].id,
      stamp,
      stamp,
    );
  sqlite
    .prepare(
      `INSERT OR IGNORE INTO milestones
         (id, project_id, name, description, state, position, created_at, updated_at, version)
       VALUES (?, ?, ?, ?, 'open', 0, ?, ?, 1)`,
    )
    .run(
      legacyMilestone,
      legacyProject,
      '升级前里程碑',
      '迁移前创建，升级后应仍挂在原项目下',
      stamp,
      stamp,
    );
  sqlite
    .prepare(
      `INSERT OR IGNORE INTO issues
         (id, identifier, title, description, state, sort_order, priority, assignee_type, assignee_id,
          creator_type, creator_id, team_id, project_id, milestone_id, created_at, updated_at, version)
       VALUES (?, ?, ?, ?, 'todo', 0, 'medium', 'user', ?, 'user', ?, ?, ?, ?, ?, ?, 1)`,
    )
    .run(
      legacyIssue,
      `${TEAMS[0].key}-1`,
      '升级前事项',
      '迁移前创建，升级后应仍可打开',
      USERS[1].id,
      USERS[0].id,
      TEAMS[0].id,
      legacyProject,
      legacyMilestone,
      stamp,
      stamp,
    );
  sqlite
    .prepare(`INSERT OR IGNORE INTO issue_counters (team_id, next_value) VALUES (?, ?)`)
    .run(TEAMS[0].id, 2);
}

export async function prepareDataset(mode, dbPath, root = ROOT) {
  if (mode !== 'fresh' && mode !== 'upgrade') throw new Error(`未知模式：${mode}`);
  mkdirSync(resolve(dbPath, '..'), { recursive: true });
  const handle = openDatabase(dbPath);
  const stamp = now();
  try {
    if (mode === 'upgrade') {
      const baseline = baselineMigrationDir(root);
      const applied = migrateDatabase(handle, baseline);
      if (applied.length === 0) throw new Error('升级库基线迁移没有执行任何 SQL');
      await insertUsers(handle.sqlite, stamp);
      const legacy = handle.sqlite.transaction(() => {
        insertTeamsAndMemberships(handle.sqlite, stamp);
        seedLegacyRows(handle.sqlite, stamp);
      });
      legacy();
    }
    const applied = migrateDatabase(handle);
    if (mode === 'fresh') await insertUsers(handle.sqlite, stamp);
    const seed = handle.sqlite.transaction(() => {
      seedCurrentTables(handle.sqlite, stamp);
    });
    seed();
    return {
      mode,
      dbPath,
      appliedNow: applied,
      migrationState: handle.sqlite
        .prepare('SELECT COUNT(*) AS count FROM schema_migrations')
        .get(),
    };
  } finally {
    closeDatabase(handle);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const value = (name, fallback) => {
    const index = args.indexOf(`--${name}`);
    return index >= 0 ? args[index + 1] : fallback;
  };
  const mode = value('mode', 'both');
  const root = resolve(value('root', join(ROOT, '.data', 'tan-11003')));
  mkdirSync(root, { recursive: true });
  const modes = mode === 'both' ? ['fresh', 'upgrade'] : [mode];
  const manifest = {
    generatedAt: now(),
    baseline: 'origin/dev 88e18e9',
    schemaBaseline: BASELINE_FILE,
    teams: TEAMS,
    infrastructureTeam: E2E_TEAM,
    users: USERS.map(({ password, ...user }) => ({ ...user, password })),
    databases: {},
  };
  for (const item of modes) {
    const dbPath = join(root, item, 'e2e.db');
    manifest.databases[item] = { dbPath, ...(await prepareDataset(item, dbPath, root)) };
    console.log(`[tan11003] ${item}: ${dbPath}`);
  }
  const manifestPath = join(root, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  console.log(`[tan11003] manifest: ${manifestPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main();
