import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { appError, registerErrorHandling } from '../../http/errors.ts';
import { IssueService } from '../issues/service.ts';
import { Settings } from './contracts.ts';
import type { PatrolExecution } from './execution.ts';
import { registerPatrolRoutes } from './routes.ts';
import { PatrolService } from './service.ts';

const path = '/api/automation/patrol/team';

const roles: Record<string, readonly string[]> = {
  owner: ['team.read', 'settings.update', 'run.execute'],
  admin: ['team.read', 'settings.update', 'run.execute'],
  member: ['team.read', 'run.execute'],
  viewer: ['team.read'],
};

const settingsFor = (issueId: string, overrides: Record<string, unknown> = {}) => Settings.parse({
  enabled: false,
  deviceId: 'pc-1',
  intervalMinutes: 15,
  dispatch: { agentId: 'dispatcher' },
  executor: { agentIds: ['worker'] },
  reviewer: 'dispatch',
  projects: ['project-1'],
  milestoneIds: ['milestone-1'],
  issueIds: [issueId],
  syncLinear: false,
  ...overrides,
});

function setup(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'daxe-patrol-control-'));
  const db = openDatabase(join(root, 'control.db'));
  migrateDatabase(db);
  db.sqlite.exec(`
    INSERT INTO teams (id, name, key) VALUES ('team', 'Team', 'T20'), ('other', 'Other', 'O20');
    INSERT INTO projects (id, name, slug, team_id) VALUES
      ('project-1', 'Project 1', 'project-1', 'team'),
      ('project-2', 'Project 2', 'project-2', 'team'),
      ('outside', 'Outside', 'outside', 'other');
    INSERT INTO milestones (id, project_id, name) VALUES
      ('milestone-1', 'project-1', 'M1'),
      ('milestone-2', 'project-2', 'M2'),
      ('milestone-outside', 'outside', 'M3');
    INSERT INTO agents (id, name, adapter_type, team_id, enabled) VALUES
      ('dispatcher', 'Dispatcher', 'external', 'team', 1),
      ('worker', 'Worker', 'external', 'team', 1);
    INSERT INTO devices (id, name, public_key, fingerprint, token_hash, status, owner_id, team_id, paired_at, created_at)
      VALUES ('pc-1', 'PC 1', 'public-key-1', 'fingerprint-1', 'token-1', 'online', 'owner', 'team', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
             ('pc-2', 'PC 2', 'public-key-2', 'fingerprint-2', 'token-2', 'online', 'owner', 'team', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
  `);
  const issues = new IssueService(db);
  const issue1 = issues.create({ teamId: 'team', title: 'Issue 1', projectId: 'project-1', milestoneId: 'milestone-1', state: 'todo' });
  const issue2 = issues.create({ teamId: 'team', title: 'Issue 2', projectId: 'project-2', milestoneId: 'milestone-2', state: 'todo' });
  const otherIssue = issues.create({ teamId: 'other', title: 'Outside', projectId: 'outside', milestoneId: 'milestone-outside', state: 'todo' });
  let now = new Date('2026-01-01T00:00:00.000Z');
  const execution: Pick<PatrolExecution, 'agent' | 'models' | 'list' | 'turn' | 'archive'> = {
    agent: (id) => ['dispatcher', 'worker'].includes(id) ? {
      id, name: id, adapterType: 'external', adapterConfig: '{}', command: null, args: '[]', cwd: null,
      deviceId: 'pc-1', teamId: 'team', env: '{}', enabled: 1, modelRef: null,
    } : undefined,
    models: async () => ({ models: [] }),
    list: async () => [],
    archive: async () => undefined,
    turn: async () => { throw new Error('not used'); },
  };
  const service = new PatrolService({
    db, env: {}, issues: () => issues, eligible: () => true, now: () => now,
    authorizeOwner: () => undefined, workspace: () => root, execution,
  });
  const app = Fastify();
  registerErrorHandling(app);
  registerPatrolRoutes(app, {
    service: () => service,
    dbPath: () => db.path,
    desktop: () => false,
    remote: (request) => Boolean(request.headers['x-test-user']),
    device: (request) => {
      const id = request.headers['x-test-device'];
      return typeof id === 'string' ? { deviceId: id, teamId: 'team' } : null;
    },
    authorize: (request, teamId, permission) => {
      const user = String(request.headers['x-test-user'] ?? '');
      if (!roles[user] || teamId !== 'team' || !roles[user]!.includes(permission)) {
        throw appError('FORBIDDEN', 'missing permission');
      }
      return user;
    },
  });
  t.after(async () => {
    await app.close();
    await service.close();
    closeDatabase(db);
    rmSync(root, { recursive: true, force: true });
  });
  return { db, app, service, issue1, issue2, otherIssue, setNow: (value: Date) => { now = value; } };
}

const inject = (app: ReturnType<typeof setup>['app'], method: string, url: string, user: string,
  payload?: unknown, extraHeaders: Record<string, string> = {}) => app.inject({
  method: method as 'GET', url, payload: payload as never,
  headers: { 'x-test-user': user, ...extraHeaders },
});

const createConfig = async (app: ReturnType<typeof setup>['app'], issueId: string,
  overrides: Record<string, unknown> = {}) => {
  const response = await inject(app, 'PUT', path + '/config', 'owner', {
    expectedVersion: 0,
    settings: settingsFor(issueId, overrides),
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json<{ config: { version: number; enabled: boolean } }>();
};

test('AND-20 config persists scope and interval, rejects cross-team expansion and unprivileged control', async (t) => {
  const { app, issue1, issue2, otherIssue } = setup(t);
  const created = await createConfig(app, issue1.id);
  assert.equal(created.config.version, 1);

  const config = await inject(app, 'PUT', path + '/config', 'owner', {
    expectedVersion: 1,
    settings: settingsFor('__replace__', { issueIds: [] }),
  });
  assert.equal(config.statusCode, 200, config.body);
  assert.deepEqual(config.json().config.scope, {
    projects: ['project-1'], milestoneIds: ['milestone-1'], issueIds: [],
  });
  assert.equal(config.json().config.intervalMinutes, 15);
  assert.equal(config.json().config.version, 2);

  const control = await inject(app, 'GET', path + '/control', 'viewer');
  assert.equal(control.statusCode, 200);
  assert.equal(control.json().scopeIssueCount, 0);
  assert.ok(control.json().milestones.some((item: { id: string }) => item.id === 'milestone-1'));

  for (const user of ['member', 'viewer']) {
    const denied = await inject(app, 'POST', path + '/commands', user, {
      commandId: 'denied-' + user, type: 'start',
    });
    assert.equal(denied.statusCode, 403, denied.body);
    const deniedConfig = await inject(app, 'PUT', path + '/config', user, {
      expectedVersion: 2, settings: settingsFor('__replace__', { issueIds: [] }),
    });
    assert.equal(deniedConfig.statusCode, 403, deniedConfig.body);
  }

  const crossTeam = await inject(app, 'PUT', path + '/config', 'owner', {
    expectedVersion: 2,
    settings: settingsFor('__replace__', { issueIds: [], projects: ['outside'], milestoneIds: [] }),
  });
  assert.equal(crossTeam.statusCode, 400, crossTeam.body);

  const crossProjectMilestone = await inject(app, 'PUT', path + '/config', 'owner', {
    expectedVersion: 2,
    settings: settingsFor('__replace__', { issueIds: [], projects: ['project-1'], milestoneIds: ['milestone-2'] }),
  });
  assert.equal(crossProjectMilestone.statusCode, 400, crossProjectMilestone.body);

  const crossMilestoneIssue = await inject(app, 'PUT', path + '/config', 'owner', {
    expectedVersion: 2,
    settings: settingsFor(issue2.id),
  });
  assert.equal(crossMilestoneIssue.statusCode, 400, crossMilestoneIssue.body);

  const otherIssueDenied = await inject(app, 'PUT', path + '/config', 'owner', {
    expectedVersion: 2,
    settings: settingsFor(otherIssue.id, { projects: null, milestoneIds: null }),
  });
  assert.equal(otherIssueDenied.statusCode, 400, otherIssueDenied.body);

  const stale = await inject(app, 'PUT', path + '/config', 'owner', {
    expectedVersion: 1, settings: settingsFor('__replace__', { issueIds: [] }),
  });
  assert.equal(stale.statusCode, 409, stale.body);
  assert.equal(stale.json().error.details.currentVersion, 2);
});

test('AND-20 repeated start is one command, one lease only, and disconnect waits for a computer', async (t) => {
  const { app, issue1, setNow } = setup(t);
  await createConfig(app, issue1.id);

  const first = await inject(app, 'POST', path + '/commands', 'owner', { commandId: 'start-1', type: 'start', expectedVersion: 1 });
  assert.equal(first.statusCode, 201, first.body);
  assert.equal(first.json().command.status, 'waiting_computer');
  assert.equal(first.json().snapshot.state, 'waiting_computer');
  assert.equal(first.json().snapshot.waitingForComputer, true);

  const replay = await inject(app, 'POST', path + '/commands', 'owner', { commandId: 'start-1', type: 'start', expectedVersion: 1 });
  assert.equal(replay.statusCode, 200, replay.body);
  assert.equal(replay.json().replayed, true);
  assert.equal(replay.json().command.seq, first.json().command.seq);

  const second = await inject(app, 'POST', path + '/commands', 'owner', { commandId: 'start-2', type: 'start', expectedVersion: 2 });
  assert.equal(second.statusCode, 201, second.body);
  assert.equal(second.json().command.noop, true);
  assert.equal(second.json().command.version, first.json().command.version);
  const pending = second.json().snapshot.commands.filter((command: { type: string; status: string; noop: boolean }) =>
    command.type === 'start' && !command.noop && command.status !== 'superseded');
  assert.equal(pending.length, 1);

  const claim = await inject(app, 'POST', path + '/leases/claim', 'owner', {}, { 'x-test-device': 'pc-1' });
  assert.equal(claim.statusCode, 201, claim.body);
  assert.equal(claim.json().lease.deviceId, 'pc-1');
  assert.equal(claim.json().created, true);
  assert.equal(claim.json().state, 'starting');
  assert.deepEqual(claim.json().commands.map((command: { commandId: string }) => command.commandId), ['start-1']);

  const otherPc = await inject(app, 'POST', path + '/leases/claim', 'owner', {}, { 'x-test-device': 'pc-2' });
  assert.equal(otherPc.statusCode, 409, otherPc.body);
  assert.equal(otherPc.json().error.details.code, 'LEASE_HELD');

  const ack = await inject(app, 'POST', path + '/leases/' + claim.json().lease.leaseId + '/commands/start-1/ack',
    'owner', { status: 'applied' }, { 'x-test-device': 'pc-1' });
  assert.equal(ack.statusCode, 200, ack.body);
  assert.equal(ack.json().command.status, 'applied');
  assert.equal(ack.json().snapshot.state, 'running');

  const released = await inject(app, 'POST', path + '/leases/' + claim.json().lease.leaseId + '/release',
    'owner', {}, { 'x-test-device': 'pc-1' });
  assert.equal(released.statusCode, 200, released.body);
  assert.equal(released.json().lease, null);
  assert.equal(released.json().state, 'waiting_computer');

  const pause = await inject(app, 'POST', path + '/commands', 'owner', { commandId: 'pause-1', type: 'pause', expectedVersion: 2 });
  assert.equal(pause.statusCode, 201, pause.body);
  assert.equal(pause.json().snapshot.state, 'paused');
  assert.equal(pause.json().snapshot.config.enabled, false);

  setNow(new Date('2026-01-01T00:02:00.000Z'));
  const disconnected = await inject(app, 'GET', path + '/control', 'viewer');
  assert.equal(disconnected.statusCode, 200);
  assert.equal(disconnected.json().lease, null);
  assert.equal(disconnected.json().state, 'paused');

  const resume = await inject(app, 'POST', path + '/commands', 'owner', { commandId: 'resume-1', type: 'resume', expectedVersion: 3 });
  assert.equal(resume.statusCode, 201, resume.body);
  assert.equal(resume.json().command.status, 'waiting_computer');
  assert.equal(resume.json().snapshot.state, 'waiting_computer');
  assert.equal(resume.json().snapshot.waitingForComputer, true);

  const claimedAgain = await inject(app, 'POST', path + '/leases/claim', 'owner', {}, { 'x-test-device': 'pc-1' });
  assert.equal(claimedAgain.statusCode, 201, claimedAgain.body);
  const resumed = await inject(app, 'POST', path + '/leases/' + claimedAgain.json().lease.leaseId + '/commands/resume-1/ack',
    'owner', { status: 'applied' }, { 'x-test-device': 'pc-1' });
  assert.equal(resumed.statusCode, 200, resumed.body);
  assert.equal(resumed.json().snapshot.state, 'running');

  setNow(new Date('2026-01-01T00:04:00.000Z'));
  const offlineWhileEnabled = await inject(app, 'GET', path + '/control', 'viewer');
  assert.equal(offlineWhileEnabled.statusCode, 200);
  assert.equal(offlineWhileEnabled.json().config.enabled, true);
  assert.equal(offlineWhileEnabled.json().lease, null);
  assert.equal(offlineWhileEnabled.json().state, 'waiting_computer');
  assert.equal(offlineWhileEnabled.json().waitingForComputer, true);
});

test('AND-20 pause supersedes an older start even after a stale PC claims it', async (t) => {
  const { app, issue1, setNow } = setup(t);
  await createConfig(app, issue1.id);

  const start = await inject(app, 'POST', path + '/commands', 'owner', { commandId: 'start-old', type: 'start', expectedVersion: 1 });
  assert.equal(start.statusCode, 201, start.body);
  const pause = await inject(app, 'POST', path + '/commands', 'owner', { commandId: 'pause-new', type: 'pause', expectedVersion: 2 });
  assert.equal(pause.statusCode, 201, pause.body);
  assert.equal(pause.json().snapshot.config.enabled, false);
  const superseded = pause.json().snapshot.commands.find((command: { commandId: string }) => command.commandId === 'start-old');
  assert.equal(superseded.status, 'superseded');

  const claim = await inject(app, 'POST', path + '/leases/claim', 'owner', {}, { 'x-test-device': 'pc-1' });
  assert.equal(claim.statusCode, 201, claim.body);
  assert.equal(claim.json().state, 'paused');
  assert.ok(!claim.json().commands.some((command: { commandId: string }) => command.commandId === 'start-old'));

  const staleAck = await inject(app, 'POST', path + '/leases/' + claim.json().lease.leaseId + '/commands/start-old/ack',
    'owner', { status: 'applied' }, { 'x-test-device': 'pc-1' });
  assert.equal(staleAck.statusCode, 409, staleAck.body);

  const startNew = await inject(app, 'POST', path + '/commands', 'owner', { commandId: 'start-new', type: 'start', expectedVersion: 3 });
  assert.equal(startNew.statusCode, 201, startNew.body);
  const claimed = await inject(app, 'POST', path + '/leases/' + claim.json().lease.leaseId + '/heartbeat',
    'owner', {}, { 'x-test-device': 'pc-1' });
  assert.equal(claimed.statusCode, 200, claimed.body);
  assert.ok(claimed.json().commands.some((command: { commandId: string }) => command.commandId === 'start-new'));

  const pauseAgain = await inject(app, 'POST', path + '/commands', 'owner', { commandId: 'pause-again', type: 'pause', expectedVersion: 4 });
  assert.equal(pauseAgain.statusCode, 201, pauseAgain.body);
  const lateAck = await inject(app, 'POST', path + '/leases/' + claim.json().lease.leaseId + '/commands/start-new/ack',
    'owner', { status: 'applied' }, { 'x-test-device': 'pc-1' });
  assert.equal(lateAck.statusCode, 409, lateAck.body);
  assert.equal(lateAck.json().error.details.code, 'COMMAND_SUPERSEDED');

  setNow(new Date('2026-01-01T00:05:00.000Z'));
  const afterExpiry = await inject(app, 'GET', path + '/control', 'viewer');
  assert.equal(afterExpiry.statusCode, 200);
  assert.equal(afterExpiry.json().config.enabled, false);
  assert.equal(afterExpiry.json().state, 'paused');
});

test('AND-20 audit keeps command actors and expectedVersion conflicts are reported', async (t) => {
  const { app, db, issue1 } = setup(t);
  await createConfig(app, issue1.id);

  const command = await inject(app, 'POST', path + '/commands', 'owner', { commandId: 'audit-start', type: 'start', expectedVersion: 1 });
  assert.equal(command.statusCode, 201, command.body);
  assert.equal(command.json().command.actorId, 'owner');

  const conflict = await inject(app, 'POST', path + '/commands', 'owner', {
    commandId: 'audit-pause', type: 'pause', expectedVersion: 0,
  });
  assert.equal(conflict.statusCode, 409, conflict.body);
  assert.equal(conflict.json().error.details.code, 'VERSION_CONFLICT');

  const logs = db.sqlite.prepare("SELECT action, detail FROM automation_patrol_log WHERE team_id = 'team' ORDER BY id")
    .all() as Array<{ action: string; detail: string }>;
  assert.ok(logs.some(({ action, detail }) => action === '启动轮巡' && detail.includes('actor=owner') && detail.includes('audit-start')));
  const commands = await inject(app, 'GET', path + '/commands', 'viewer');
  assert.equal(commands.statusCode, 200);
  assert.equal(commands.json().items[0].commandId, 'audit-start');
});
