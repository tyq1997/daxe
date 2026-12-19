import assert from 'node:assert/strict';
import test from 'node:test';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { ChatSessionService } from './sessions.ts';

function setup() {
  const handle = openDatabase(':memory:');
  migrateDatabase(handle);
  return { handle, service: new ChatSessionService(handle) };
}

test('会话：创建/重命名/置顶/归档/列表排序', () => {
  const { handle, service } = setup();
  try {
    const a = service.create('会话 A');
    const b = service.create('会话 B');
    service.update(b.id, { pinned: true });
    service.update(a.id, { title: '会话 A2' });

    const list = service.list();
    assert.equal(list[0]?.id, b.id, '置顶在前');
    assert.equal(list.find((item) => item.id === a.id)?.title, '会话 A2');

    service.update(a.id, { archived: true });
    assert.equal(service.list().some((item) => item.id === a.id), false);
    assert.equal(service.list(true).some((item) => item.id === a.id), true);
  } finally {
    closeDatabase(handle);
  }
});

test('消息与工具调用：写入、读取、删除会话级联', () => {
  const { handle, service } = setup();
  try {
    const session = service.create('排障');
    service.appendMessage(session.id, 'user', '你好');
    service.appendMessage(session.id, 'assistant', '在的');
    service.recordToolCall(session.id, { toolName: 'search_kb', arguments: { q: '部署' }, result: { total: 1 } });

    assert.deepEqual(service.messages(session.id).map((m) => m.role), ['user', 'assistant']);
    assert.equal(service.toolCalls(session.id)[0]?.toolName, 'search_kb');
    assert.equal(service.get(session.id).messageCount, 2);

    service.delete(session.id);
    assert.throws(() => service.get(session.id), /会话不存在/);
    const left = handle.sqlite.prepare('select count(*) as n from chat_session_messages').get() as { n: number };
    assert.equal(left.n, 0);
  } finally {
    closeDatabase(handle);
  }
});

test('导出：Markdown 含消息与工具调用；JSON 可解析', () => {
  const { handle, service } = setup();
  try {
    const session = service.create('导出会话');
    service.appendMessage(session.id, 'user', '帮我总结');
    service.appendMessage(session.id, 'assistant', '好的：……');
    service.recordToolCall(session.id, { toolName: 'get_doc', arguments: { id: 'd1' }, result: { ok: true } });

    const md = service.exportSession(session.id, 'md');
    assert.match(md, /# 导出会话/);
    assert.match(md, /帮我总结/);
    assert.match(md, /工具调用/);
    assert.match(md, /get_doc/);

    const json = JSON.parse(service.exportSession(session.id, 'json')) as {
      session: { id: string };
      messages: unknown[];
      toolCalls: unknown[];
    };
    assert.equal(json.session.id, session.id);
    assert.equal(json.messages.length, 2);
    assert.equal(json.toolCalls.length, 1);
  } finally {
    closeDatabase(handle);
  }
});

test('重启恢复：同一 SQLite 文件重新打开后会话仍在', () => {
  const handle = openDatabase(':memory:');
  migrateDatabase(handle);
  const service = new ChatSessionService(handle);
  const session = service.create('持久化');
  service.appendMessage(session.id, 'user', 'hello');
  // 同库再次实例化（模拟请求间/重启后）
  const again = new ChatSessionService(handle);
  assert.equal(again.list()[0]?.id, session.id);
  assert.equal(again.messages(session.id).length, 1);
  closeDatabase(handle);
});