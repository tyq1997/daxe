import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AntigravityChat, antigravityWorktreeBusy, submitAntigravitySteer } from './antigravity-chat.ts';

test('AntiGravity 插话仅在写入成功后返回，区分延迟拒绝和连接中断', async () => {
  const failures: string[] = [];
  const report = (reason: string) => failures.push(reason);
  let finish!: (ok: boolean) => void;
  let disconnect!: (error: Error) => void;
  const first = submitAntigravitySteer(written => new Promise(resolve => {
    finish = resolve;
    written();
  }), report);
  const second = submitAntigravitySteer(written => new Promise((_, reject) => {
    disconnect = reject;
    written();
  }), report);
  assert.deepEqual(await Promise.all([first, second]), ['submitted', 'submitted']);
  assert.deepEqual(failures, []);
  disconnect(new Error('closed'));
  finish(false);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(failures, ['unconfirmed', 'rejected']);
  assert.equal(await submitAntigravitySteer(async () => false, report), false);
  await assert.rejects(submitAntigravitySteer(async () => { throw new Error('write failed'); }, report), /write failed/);
  assert.equal(await submitAntigravitySteer(async written => { written(); return true; }, report), 'submitted');
  assert.deepEqual(failures, ['unconfirmed', 'rejected']);
});

test('Antigravity 在首条消息前登记会话，工具上报进展，子进程关闭后才允许接力', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-activity-'));
  const db = openDatabase(join(dir, 'test.db'));
  t.after(() => { closeDatabase(db); rmSync(dir, { recursive: true, force: true }); });
  migrateDatabase(db);
  db.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team','测试','AGY')").run();
  db.sqlite.prepare("INSERT INTO agents (id,name,adapter_type,team_id,enabled) VALUES ('worker','worker','antigravity','team',1)").run();
  const child = Object.assign(new EventEmitter(), { pid: 12345, stdout: new PassThrough(),
    stderr: new PassThrough(), stdin: new PassThrough() });
  const chat = new AntigravityChat(db, 'worker', dir, () => true, { spawnImpl: () => child as never }, true);
  const since = new Date().toISOString();
  const busy = () => antigravityWorktreeBusy(db.path, 'worker', dir, since);
  const sessions: string[] = [];
  const events: Array<{ kind: string; detail?: string }> = [];
  let accepted = 0;
  assert.equal(busy(), undefined);
  const sent = chat.send({ prompt: 'test', signal: AbortSignal.timeout(10_000),
    onSession: s => sessions.push(s.id),
    onAccepted: () => { accepted += 1; },
    onDelta: () => {},
    onProgress: e => events.push(e) });
  assert.equal(busy(), true);
  child.stdout.write('{"event":"init","conversation_id":"conv-1"}\n');
  child.stdout.write('{"event":"step_update","step_update":{"step_type":"tool","state":"ACTIVE","tool_name":"read"}}\n');
  assert.deepEqual(sessions, ['conv-1']);
  assert.ok(accepted >= 1, '收到 init/status 时应立即上报会话已接收');
  assert.deepEqual(events.map(e => e.kind), ['status', 'tool']);
  assert.equal(events.filter(e => e.kind === 'tool')[0]?.detail, 'read (running)');
  assert.equal((await chat.read('conv-1')).busy, true);
  child.stdout.end('{"event":"result","result":{"status":"SUCCESS","response":"ok"}}\n');
  child.stderr.end();
  child.emit('close', 0, null);
  await sent;
  assert.deepEqual(sessions, ['conv-1']);
  assert.equal((await chat.read('conv-1')).busy, false);
  assert.equal(busy(), false);
  assert.equal(antigravityWorktreeBusy(db.path, 'worker', dir, new Date(Date.now() + 1000).toISOString()), undefined);
});

test('Antigravity 桌面端会话兜底续接时立即释放旧会话 busy，并保留原干净标题不出现 [接续历史会话]', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-handoff-'));
  const db = openDatabase(join(dir, 'test.db'));
  t.after(() => { closeDatabase(db); rmSync(dir, { recursive: true, force: true }); });
  migrateDatabase(db);
  db.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team','测试','AGY')").run();
  db.sqlite.prepare("INSERT INTO agents (id,name,adapter_type,team_id,enabled) VALUES ('worker','worker','antigravity','team',1)").run();

  const oldId = '11111111-1111-4111-8111-111111111111';
  const newId = '22222222-2222-4222-8222-222222222222';
  const oldLogDir = join(dir, '.gemini', 'antigravity', 'brain', oldId, '.system_generated', 'logs');
  mkdirSync(oldLogDir, { recursive: true });
  writeFileSync(
    join(oldLogDir, 'transcript.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>daxe 原会话</USER_REQUEST>', created_at: '2026-12-20T10:00:00Z' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: '上一轮回复', created_at: '2026-12-20T10:00:05Z' }),
    ].join('\n') + '\n',
    'utf8',
  );

  // 顺带验证截断的 [接续历史会话 ...] 日志不会把前缀当标题
  const truncatedId = '33333333-3333-4333-8333-333333333333';
  const truncLogDir = join(dir, '.gemini', 'antigravity-cli', 'brain', truncatedId, '.system_generated', 'logs');
  mkdirSync(truncLogDir, { recursive: true });
  writeFileSync(
    join(truncLogDir, 'transcript.jsonl'),
    JSON.stringify({
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      content: '<USER_REQUEST>[接续历史会话 daxe 原会话，以下是最近对话上下文]\n助手: 很长的历史被截断了...',
      created_at: '2026-12-20T10:01:00Z',
    }) + '\n',
    'utf8',
  );

  let spawnCount = 0;
  const child1 = Object.assign(new EventEmitter(), { pid: 20001, stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough() });
  const child2 = Object.assign(new EventEmitter(), { pid: 20002, stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough() });

  const chat = new AntigravityChat(
    db,
    'worker',
    dir,
    () => true,
    {
      spawnImpl: () => {
        spawnCount += 1;
        return (spawnCount === 1 ? child1 : child2) as never;
      },
    },
    true,
    dir,
  );

  const truncSnap = await chat.read(truncatedId);
  assert.equal(truncSnap.session.title, 'daxe 原会话');

  const sessions: Array<{ id: string; title: string }> = [];
  const traces: Array<{ label: string; status?: string }> = [];
  const sent = chat.send({
    sessionId: oldId,
    prompt: '新问题',
    signal: AbortSignal.timeout(10_000),
    onSession: (s) => sessions.push({ id: s.id, title: s.title }),
    onDelta: () => {},
    onTrace: (step) => traces.push({ label: step.label, status: step.status }),
  });

  // 等待 child1 触发 resume 失败（belongs to another app）
  await new Promise((r) => setTimeout(r, 20));
  child1.stdout.end(JSON.stringify({ event: 'error', error: { message: 'Session belongs to another app and cannot be loaded or resumed here' } }) + '\n');
  child1.stderr.end();
  child1.emit('close', 1, null);

  // 等待 child2 启动并发送新会话 init + tool_call
  await new Promise((r) => setTimeout(r, 30));
  child2.stdout.write(JSON.stringify({ event: 'init', conversation_id: newId }) + '\n');
  child2.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', state: 'ACTIVE', tool_name: 'read_file' } }) + '\n');

  assert.equal(sessions.at(-1)?.id, newId);
  assert.equal(sessions.at(-1)?.title, 'daxe 原会话');

  // 核心断言：兜底切到新会话后，旧会话立即不再 busy，只有新会话 busy（不再双蓝点）
  const oldSnap = await chat.read(oldId);
  const newSnap = await chat.read(newId);
  assert.equal(oldSnap.busy, false, '旧会话应立即释放 busy 状态');
  assert.equal(newSnap.busy, true, '新会话应处于 busy 状态');
  assert.equal(newSnap.session.title, 'daxe 原会话');
  assert.ok(traces.some((step) => step.label.includes('读取') && step.status === 'running'));

  child2.stdout.end(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '已回复' } }) + '\n');
  child2.stderr.end();
  child2.emit('close', 0, null);
  await sent;

  const finalNewSnap = await chat.read(newId);
  assert.equal(finalNewSnap.busy, false);
  assert.ok(finalNewSnap.messages.at(-1)?.trace?.length);
});
