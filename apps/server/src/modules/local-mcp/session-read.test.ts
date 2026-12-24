import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { constants, zstdCompressSync } from 'node:zlib';
import { openDatabase, closeDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import type { DispatcherService } from '../dispatcher/service.ts';
import type { McpIdentity } from '../mcp-auth/service.ts';
import { TeamsService } from '../teams/service.ts';
import { McpDelegation, parseSessionRef } from './delegation.ts';

test('parseSessionRef 解析各平台会话链接', () => {
  assert.deepEqual(parseSessionRef('codex://threads/01a22b45-ad2e-74c2-87ad-f3c702d5407f'), {
    adapterType: 'codex',
    sessionId: '01a22b45-ad2e-74c2-87ad-f3c702d5407f',
  });
  assert.deepEqual(parseSessionRef('dsh://sessions/sess-123'), {
    adapterType: 'dsh',
    sessionId: 'sess-123',
  });
  assert.deepEqual(parseSessionRef('workbuddy://sessions/wb-42'), {
    adapterType: 'workbuddy',
    sessionId: 'wb-42',
  });
  assert.deepEqual(parseSessionRef('antigravity://conversations/conv-9'), {
    adapterType: 'antigravity',
    sessionId: 'conv-9',
  });
  assert.equal(parseSessionRef('https://example.com/threads/1'), null);
});

test('list_agent_sessions 与 read_agent_session 支持按需列表、sessionRef 解析与裁剪', async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'daxe-mcp-session-read-')));
  const dshHome = join(dir, 'dsh-home');
  const workspace = join(dir, 'workspace');
  const sessionId = 'session-test-0001';
  const sessionDir = join(dshHome, 'sessions', 'workspace', sessionId);
  mkdirSync(sessionDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  const realWorkspace = realpathSync(workspace);

  const now = Date.UTC(2026, 11, 12, 10, 0, 0);
  const longText = 'A'.repeat(2400);
  const events = [
    { type: 'session', id: sessionId, version: 0, cwd: realWorkspace, createdAt: now },
    { type: 'session/title', seq: 1, time: now + 1000, data: { title: '跨智能体接力测试' } },
    { type: 'user/message', seq: 2, time: now + 2000, data: { content: '第一轮需求：检查接口', source: { kind: 'user' } } },
    { type: 'assistant/message', seq: 3, time: now + 3000, data: { message: { content: longText } } },
    { type: 'user/message', seq: 4, time: now + 4000, data: { content: '继续修复剩余测试', source: { kind: 'user' } } },
    { type: 'assistant/message', seq: 5, time: now + 5000, data: { message: { content: '正在跑 chat-page.test.ts' } } },
  ];
  writeFileSync(
    join(sessionDir, 'session.jsonl.zstd'),
    Buffer.concat(events.map((row) => zstdCompressSync(Buffer.from(JSON.stringify(row) + '\n')))),
  );

  const db = openDatabase(join(dir, 'daxe.db'));
  migrateDatabase(db);
  t.after(() => {
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  });

  db.sqlite.prepare(`INSERT INTO users (id, email, name, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, 'owner', datetime('now'), datetime('now'))`)
    .run('u1', 'u1@example.com', 'Owner', 'hash');
  const team = new TeamsService(db).createTeam('u1', { name: 'Team One', key: 'TAN' });
  const teamId = team.id;
  db.sqlite.prepare(`INSERT INTO agents (id, name, adapter_type, scope, team_id, cwd, env, enabled, args, adapter_config, created_at, updated_at)
    VALUES (?, ?, 'dsh', 'local', ?, ?, ?, 1, '[]', ?, datetime('now'), datetime('now'))`)
    .run(
      'agent-dsh',
      'DSH',
      teamId,
      realWorkspace,
      JSON.stringify({ DSH_HOME: dshHome }),
      JSON.stringify({ runtime: { accessMode: 'installed-cli', mcpChannel: 'none', allowedDirs: [realWorkspace] } }),
    );

  const identity: McpIdentity = {
    kind: 'user',
    id: 'u1',
    displayName: 'Owner',
    authMethod: 'jwt',
    credentialId: null,
    scopes: ['read', 'write'],
    teamIds: [teamId],
    binding: 'local',
  };

  const delegation = new McpDelegation(db, {} as DispatcherService, { ...process.env, DSH_HOME: dshHome });

  const listed = await delegation.sessions(identity, { teamId, agentName: 'DSH', query: '接力', limit: 5 });
  assert.equal(listed.agentId, 'agent-dsh');
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0]?.id, sessionId);
  assert.equal('messages' in (listed.items[0] as Record<string, unknown>), false);

  const readTail = await delegation.readSession(identity, {
    teamId,
    sessionRef: `dsh://sessions/${sessionId}`,
    maxCharsPerMessage: 500,
    limit: 4,
  });
  assert.equal(readTail.agentId, 'agent-dsh');
  assert.equal(readTail.session.id, sessionId);
  assert.equal(readTail.returnedMessages, 4);
  assert.equal(readTail.truncatedCount, 1);
  assert.match(readTail.messages[1]?.content ?? '', /已截断，原长 2400 字符/);

  const readHandoff = await delegation.readSession(identity, {
    teamId,
    sessionRef: `dsh://sessions/${sessionId}`,
    mode: 'handoff',
    limit: 2,
  });
  assert.equal(readHandoff.mode, 'handoff');
  assert.equal(readHandoff.returnedMessages, 2);
  assert.equal(readHandoff.messages[0]?.content, '继续修复剩余测试');
  assert.equal(readHandoff.messages[1]?.content, '正在跑 chat-page.test.ts');

  const damaged = zstdCompressSync(Buffer.from(JSON.stringify({ type: 'user/message', data: { content: '损坏的消息' } })), {
    params: { [constants.ZSTD_c_checksumFlag]: 1 },
  });
  damaged[damaged.length - 1] = damaged[damaged.length - 1]! ^ 1;
  appendFileSync(join(sessionDir, 'session.jsonl.zstd'), Buffer.concat([damaged,
    zstdCompressSync(Buffer.from(JSON.stringify({ type: 'user/message', seq: 99, data: { content: '校验通过的新消息' } }))),
  ]));
  const recovered = await delegation.readSession(identity, {
    teamId, agentId: 'agent-dsh', sessionId, mode: 'handoff', limit: 2,
  });
  assert.match(recovered.historyWarning ?? '', /1 个压缩块校验失败/);
  assert.deepEqual(recovered.messages.map(m => m.content), ['正在跑 chat-page.test.ts', '校验通过的新消息']);
});
