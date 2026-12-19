import assert from 'node:assert/strict';
import test from 'node:test';
import { COMMANDS, completeCommands, formatCommandResult, parseCommand } from '../src/features/chat/commands.ts';

test('快捷指令注册表：6 个指令与用法', () => {
  assert.deepEqual(
    COMMANDS.map((command) => command.name),
    ['new', 'plan', 'run', 'summarize', 'split', 'standup'],
  );
  assert.match(COMMANDS[0]?.usage ?? '', /^\/new/);
});

test('parseCommand：别名大小写/参数解析', () => {
  assert.deepEqual(parseCommand('/PLAN issue-1'), { name: 'plan', args: ['issue-1'], raw: '/PLAN issue-1' });
  assert.equal(parseCommand('/'), null);
  assert.equal(parseCommand('hello'), null);
});

test('completeCommands：前缀补全与参数提示', () => {
  assert.deepEqual(
    completeCommands('/s').map((command) => command.name),
    ['summarize', 'split', 'standup'],
  );
  assert.match(completeCommands('/run')[0]?.hint ?? '', /issue agentId/);
  assert.match(completeCommands('/standup')[0]?.hint ?? '', /无需参数/);
});

test('formatCommandResult：成功/失败 + 卡片字段与链接', () => {
  const text = formatCommandResult({
    ok: true,
    command: 'new',
    message: '已创建 DCL-2',
    card: {
      title: '新建 issue DCL-2',
      summary: '标题',
      fields: [{ label: '状态', value: 'todo' }],
      links: [{ label: '打开', href: '#/issues/2' }],
    },
  });
  assert.match(text, /✅ 已创建 DCL-2/);
  assert.match(text, /状态：todo/);
  assert.match(text, /打开：#\/issues\/2/);

  const failed = formatCommandResult({ ok: false, command: 'x', message: '未知指令' });
  assert.match(failed, /⚠️ 未知指令/);
});