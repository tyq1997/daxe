import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AntigravityChat, antigravityWorktreeBusy } from './antigravity-chat.ts';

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
