import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AgentSupervisor, type AgentAdapter } from '@daex/adapters';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { issues, teams } from '../../db/schema.ts';
import { AppError } from '../../http/errors.ts';
import { RunService, type RunExecutor } from '../runs/service.ts';
import { RunServiceError } from '../runs/schemas.ts';
import { SecretVault } from '../secrets/vault.ts';
import { AgentConnectionService } from './service.ts';

function tempDb(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-agent-connections-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'daex.db');
}

function seedAgent(
  handle: ReturnType<typeof openDatabase>,
  id: string,
  name = id,
  cwd?: string,
): void {
  const now = '2026-12-05T00:00:00.000Z';
  handle.sqlite
    .prepare(
      `INSERT INTO agents (id, name, adapter_type, platform_id, cwd, created_at, updated_at, version)
       VALUES (?, ?, 'codex', 'codex', ?, ?, ?, 1)`,
    )
    .run(id, name, cwd ?? null, now, now);
}

function mockAdapter(): AgentAdapter {
  return {
    id: 'mock-cli',
    name: 'Mock CLI',
    detect: async () => true,
    capabilities: () => ({ streaming: false, toolCalls: false, resumable: true }),
    start: async (input) => {
      input.emit({
        type: 'status',
        payload: { status: 'running', detail: `session sess-${input.runId.slice(-8)}` },
      });
      input.emit({ type: 'status', payload: { status: 'canceled' } });
      return { exitCode: null };
    },
    cancel: async () => undefined,
    resume: async () => ({ exitCode: 0 }),
  };
}

test('同名会话按完整身份隔离，重复 bind 幂等，冲突上游 ID 不覆盖', (t) => {
  const path = tempDb(t);
  const handle = openDatabase(path);
  try {
    migrateDatabase(handle);
    seedAgent(handle, 'agent-a');
    seedAgent(handle, 'agent-b');
    const service = new AgentConnectionService(handle);

    const base = { sessionKey: '每日复盘', cwd: 'C:/repo/' };
    const a = service.bind({
      ...base,
      agentId: 'agent-a',
      deviceId: 'device-a',
      upstreamSessionId: 'sess-original',
    });
    const b = service.bind({ ...base, agentId: 'agent-b', deviceId: 'device-a' });
    assert.notEqual(a.id, b.id, '同名会话在不同 Agent 下必须分开');
    assert.equal(a.cwd, 'C:/repo', 'cwd 应归一化，重启后仍可精确匹配');

    const again = service.bind({ ...base, agentId: 'agent-a', deviceId: 'device-a' });
    assert.equal(again.id, a.id, '同身份重复 bind 不应新建连接');
    assert.ok(
      service.history(a.id).some((event) => event.kind === 'loaded'),
      '重复 bind 应记 loaded，而不是记成新开',
    );

    assert.throws(
      () =>
        service.bind({
          ...base,
          agentId: 'agent-a',
          deviceId: 'device-a',
          upstreamSessionId: 'sess-other',
        }),
      (error: unknown) => error instanceof AppError && error.code === 'CONFLICT',
      '同名同身份换上游会话 ID 必须报冲突，不能静默改绑',
    );
  } finally {
    closeDatabase(handle);
  }
});

test('重启后按完整身份找回原会话；找不到返回可操作 rebind；显式 rebind 更新绑定', (t) => {
  const path = tempDb(t);
  const masterKey = randomBytes(32);
  let handle = openDatabase(path);
  try {
    migrateDatabase(handle);
    seedAgent(handle, 'agent-a');
    const vault = new SecretVault(handle, { masterKey });
    const account = vault.create({
      provider: 'agent-account',
      label: 'agent:agent-a',
      secret: `placeholder-${randomUUID()}`,
    });
    const identity = {
      agentId: 'agent-a',
      sessionKey: '原会话-A',
      deviceId: 'device-a',
      accountRef: account.id,
      cwd: 'C:/work/project',
    };
    const created = new AgentConnectionService(handle, { vault }).bind({
      ...identity,
      upstreamSessionId: 'sess-original',
    });
    assert.equal(created.state, 'loaded');
    closeDatabase(handle);

    handle = openDatabase(path);
    const service = new AgentConnectionService(handle, {
      vault: new SecretVault(handle, { masterKey }),
    });
    const restored = service.resolve(identity);
    assert.equal(restored.id, created.id);
    assert.equal(restored.upstreamSessionId, 'sess-original', '重启后仍能找回上游会话');

    assert.throws(
      () => service.resolve({ ...identity, sessionKey: '同名但不存在的会话' }),
      (error: unknown) =>
        error instanceof AppError &&
        error.details !== null &&
        typeof error.details === 'object' &&
        'action' in error.details &&
        error.details.action === 'rebind' &&
        error.message.includes('重新绑定'),
      '找不到会话应给出 rebind 动作和中文提示',
    );

    const rebound = service.rebind({ ...identity, upstreamSessionId: 'sess-rebound' });
    assert.equal(rebound.upstreamSessionId, 'sess-rebound');
    assert.ok(service.history(rebound.id).some((event) => event.kind === 'rebind'));
  } finally {
    closeDatabase(handle);
  }
});

test('Supervisor 事件流写入连接历史并提取上游 sessionId', async (t) => {
  const path = tempDb(t);
  const handle = openDatabase(path);
  try {
    migrateDatabase(handle);
    seedAgent(handle, 'agent-a');
    const service = new AgentConnectionService(handle);
    const connection = service.bind({
      agentId: 'agent-a',
      sessionKey: 'Supervisor 会话',
      deviceId: 'device-a',
      cwd: 'C:/repo',
    });
    const runId = `run-${randomUUID()}`;
    service.startRun(connection.id, { runId, jobId: 'job-mock', mode: 'new' });

    const supervisor = new AgentSupervisor({ adapters: [mockAdapter()] });
    try {
      const outcome = await supervisor.submit({ runId, adapterId: 'mock-cli', prompt: 'mock' });
      assert.equal(outcome.runId, runId, 'Supervisor 仍为事件流的权威来源');
      const updated = service.recordRunEvents(runId, supervisor.replay(runId), {
        jobId: 'job-mock',
      });
      assert.ok(updated, 'runId 应精确匹配到一次登记的连接');
      assert.match(updated.upstreamSessionId ?? '', /^sess-/, '上游会话 ID 来自事件，不靠猜测');
      assert.equal(updated.state, 'canceled', '取消事件应单独落状态');
      assert.equal(updated.lastJobId, 'job-mock');

      const kinds = service.history(connection.id).map((event) => event.kind);
      assert.ok(kinds.includes('new'));
      assert.ok(kinds.includes('canceled'));
      assert.ok(kinds.includes('history'));
    } finally {
      await supervisor.close();
    }
  } finally {
    closeDatabase(handle);
  }
});

test('重复消费 replay 不重复写连接事件（TAN-11064 事件去重）', async (t) => {
  const path = tempDb(t);
  const handle = openDatabase(path);
  try {
    migrateDatabase(handle);
    seedAgent(handle, 'agent-a');
    const service = new AgentConnectionService(handle);
    const connection = service.bind({
      agentId: 'agent-a',
      sessionKey: '去重会话',
      deviceId: 'device-a',
      cwd: 'C:/repo',
    });
    const runId = `run-${randomUUID()}`;
    service.startRun(connection.id, { runId, mode: 'new' });

    const supervisor = new AgentSupervisor({ adapters: [mockAdapter()] });
    try {
      await supervisor.submit({ runId, adapterId: 'mock-cli', prompt: 'mock' });
      const events = supervisor.replay(runId);
      service.recordRunEvents(runId, events);
      // 断线重连/侧栏刷新可能再次消费同一段 replay；同一 seq 不应再写一条。
      service.recordRunEvents(runId, events);

      const canceled = service
        .history(connection.id, 100)
        .filter((event) => event.kind === 'canceled');
      assert.equal(canceled.length, 1, '同一 run 的同一事件 seq 只应记一次');
      assert.equal(
        new Set(canceled.map((event) => (event.detail as { seq?: number }).seq)).size,
        1,
      );
    } finally {
      await supervisor.close();
    }
  } finally {
    closeDatabase(handle);
  }
});

test('真实 RunService 路径：自动建连接记录、落上游会话 ID，重开库后仍可 resolve', async (t) => {
  const path = tempDb(t);
  const workdir = mkdtempSync(join(tmpdir(), 'daex-run-path-'));
  t.after(() => rmSync(workdir, { recursive: true, force: true }));
  let handle = openDatabase(path);
  try {
    migrateDatabase(handle);
    seedAgent(handle, 'agent-run', 'agent-run', workdir);
    handle.db.insert(teams).values({ id: 'team-run', name: 'Run Team', key: 'RUN' }).run();
    handle.db
      .insert(issues)
      .values({
        id: 'issue-run',
        identifier: 'RUN-1',
        title: 'Real run path',
        state: 'todo',
        priority: 'medium',
        creatorType: 'user',
        creatorId: 'u1',
        teamId: 'team-run',
      })
      .run();

    const executorInputs: Array<{ sessionMode?: string; upstreamSessionId?: string }> = [];
    const executor: RunExecutor = async (input) => {
      executorInputs.push({
        sessionMode: input.sessionMode,
        upstreamSessionId: input.upstreamSessionId,
      });
      input.emit('status', {
        status: 'running',
        detail: 'session sess-run-path',
        jobId: 'job-run-path',
      });
      return { exitCode: 0, stdout: 'ok' };
    };
    const service = new RunService(handle, {
      executor,
      runsDir: join(workdir, '.runs'),
      defaultTimeoutMs: 5_000,
    });
    const started = service.start('issue-run', {
      agentId: 'agent-run',
      sessionKey: 'RUN-原会话',
      deviceId: 'device-run',
      sessionMode: 'new',
    });
    for (
      let i = 0;
      i < 100 && ['queued', 'running', 'awaiting_approval'].includes(service.get(started.id).state);
      i += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(service.get(started.id).state, 'succeeded', 'run 应走完现有执行路径');

    const row = handle.sqlite
      .prepare(
        'SELECT id, upstream_session_id, last_run_id, last_job_id FROM agent_connections WHERE session_key = ?',
      )
      .get('RUN-原会话') as
      | {
          id: string;
          upstream_session_id: string | null;
          last_run_id: string | null;
          last_job_id: string | null;
        }
      | undefined;
    assert.ok(row, '真实 run 路径应自动建立连接记录');
    assert.equal(row.upstream_session_id, 'sess-run-path', '上游会话 ID 应从 run 事件自动提取');
    assert.equal(row.last_run_id, started.id);
    assert.equal(row.last_job_id, 'job-run-path', '事件里的 jobId 应自动落到 last_job_id');

    // TAN-11064：续接 run 必须把上游 sessionId 传到执行器，不能只更新连接表。
    const resumed = service.start('issue-run', {
      agentId: 'agent-run',
      sessionKey: 'RUN-原会话',
      deviceId: 'device-run',
      sessionMode: 'resume',
    });
    for (
      let i = 0;
      i < 100 && ['queued', 'running', 'awaiting_approval'].includes(service.get(resumed.id).state);
      i += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(service.get(resumed.id).state, 'succeeded');
    assert.deepEqual(executorInputs.at(-1), {
      sessionMode: 'resume',
      upstreamSessionId: 'sess-run-path',
    });

    assert.throws(
      () =>
        service.start('issue-run', {
          agentId: 'agent-run',
          sessionKey: 'RUN-同名但不存在',
          deviceId: 'device-run',
        }),
      (error: unknown) =>
        error instanceof RunServiceError &&
        typeof error.details === 'object' &&
        error.details !== null &&
        'action' in error.details &&
        error.details.action === 'rebind' &&
        /重新绑定/.test(error.message),
      '同名会话找不到时必须保留 rebind-required 详情',
    );
    assert.equal(
      (handle.sqlite.prepare('SELECT COUNT(*) AS n FROM agent_connections').get() as { n: number })
        .n,
      1,
      '续接失败不能静默新建同名会话',
    );

    closeDatabase(handle);
    handle = openDatabase(path);
    migrateDatabase(handle);
    const restored = new AgentConnectionService(handle).resolve({
      agentId: 'agent-run',
      sessionKey: 'RUN-原会话',
      deviceId: 'device-run',
      cwd: workdir,
    });
    assert.equal(restored.id, row.id, '重开库后按完整身份仍能找回原连接');
    assert.equal(restored.upstreamSessionId, 'sess-run-path');
  } finally {
    closeDatabase(handle);
  }
});

test('能力探测写入 model/mcp/memory 三个独立状态', async (t) => {
  const path = tempDb(t);
  const handle = openDatabase(path);
  try {
    migrateDatabase(handle);
    seedAgent(handle, 'agent-a');
    const service = new AgentConnectionService(handle, {
      probe: () => ({
        status: 'configured',
        detail: 'mock probe：仅配置存在，未声明平台连通',
        model: 'configured',
        mcp: 'ready',
        memory: 'unavailable',
      }),
    });
    const connection = service.bind({
      agentId: 'agent-a',
      sessionKey: '能力探测',
      deviceId: 'device-a',
    });
    const probed = await service.probe(connection.id);
    assert.equal(probed.probeStatus, 'configured');
    assert.deepEqual(probed.capabilities, {
      model: 'configured',
      mcp: 'ready',
      memory: 'unavailable',
    });

    const kinds = service.history(connection.id).map((event) => event.kind);
    for (const kind of ['model', 'mcp', 'memory', 'probe'] as const) {
      assert.ok(kinds.includes(kind), `${kind} 应有独立事件`);
    }
  } finally {
    closeDatabase(handle);
  }
});

test('旧库补 0046 迁移：旧 agent/run/run_events 保留，新表与唯一索引可用', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-agent-connections-migrate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const partialDir = join(dir, 'partial');
  mkdirSync(partialDir);
  const fullDir = resolve(import.meta.dirname, '../../../drizzle');
  for (const file of readdirSync(fullDir)) {
    if (file.endsWith('.sql') && file <= '0045_model_connections.sql') {
      copyFileSync(join(fullDir, file), join(partialDir, file));
    }
  }

  const path = join(dir, 'daex.db');
  const before = openDatabase(path);
  migrateDatabase(before, partialDir);
  seedAgent(before, 'legacy-agent');
  before.sqlite
    .prepare(
      `INSERT INTO runs (id, agent_id, status, created_at, updated_at, version)
       VALUES ('legacy-run', 'legacy-agent', 'succeeded', '2026-12-04T00:00:00.000Z', '2026-12-04T00:00:00.000Z', 1)`,
    )
    .run();
  before.sqlite
    .prepare(
      `INSERT INTO run_events (id, run_id, seq, type, payload, created_at)
       VALUES ('legacy-run#1', 'legacy-run', 1, 'status', '{"status":"succeeded"}', '2026-12-04T00:00:00.000Z')`,
    )
    .run();
  closeDatabase(before);

  const handle = openDatabase(path);
  try {
    const applied = migrateDatabase(handle, fullDir);
    assert.ok(applied.includes('0046_agent_connections.sql'));
    assert.equal(
      (
        handle.sqlite
          .prepare('SELECT COUNT(*) AS n FROM agents WHERE id = ?')
          .get('legacy-agent') as { n: number }
      ).n,
      1,
      '旧 agent 不丢',
    );
    assert.equal(
      (
        handle.sqlite.prepare('SELECT COUNT(*) AS n FROM runs WHERE id = ?').get('legacy-run') as {
          n: number;
        }
      ).n,
      1,
      '旧 run 不丢',
    );
    assert.equal(
      (
        handle.sqlite
          .prepare('SELECT COUNT(*) AS n FROM run_events WHERE run_id = ?')
          .get('legacy-run') as { n: number }
      ).n,
      1,
      '旧事件历史不丢',
    );

    const service = new AgentConnectionService(handle);
    service.bind({
      agentId: 'legacy-agent',
      sessionKey: '迁移后会话',
      cwd: 'C:/legacy',
      upstreamSessionId: 'sess-legacy',
    });
    // TAN-11081：补 0046 后会继续应用 0051，派生出一条 legacy-migration 会话；
    // 用户新建的会话与其并存，且旧 agent/run/run_events 均保留。
    const sessionKeys = service.list('legacy-agent').map((row) => row.sessionKey);
    assert.ok(sessionKeys.includes('legacy-migration:legacy-agent'), 'F02 历史连接应派生');
    assert.ok(sessionKeys.includes('迁移后会话'), '迁移后新表可写');
    assert.deepEqual(handle.sqlite.pragma('foreign_key_check'), []);
  } finally {
    closeDatabase(handle);
  }
});
