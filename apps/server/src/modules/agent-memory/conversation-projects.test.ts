import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanConversationText, identifyProject, importedSnapshot, projectNotes, type Catalog } from './conversation-projects.ts';
import { conversationRecords } from './conversations.ts';

const project = { id: 'p1', teamId: 't1', name: 'Sample' };
const second = { id: 'p2', teamId: 't1', name: 'Sample Sandbox' };
const catalog: Catalog = { projects: [project, second], issues: new Map([['TEST-19', 'p1']]) };

test('项目归属按范围、事项、全名及目录匹配，歧义不猜测', () => {
  assert.equal(identifyProject(catalog, '请处理 TEST-19'), project);
  assert.equal(identifyProject(catalog, '把sample里的登录修好'), project);
  assert.equal(identifyProject(catalog, '切换到 Sample Sandbox 项目'), second);
  assert.equal(identifyProject(catalog, '修改一下', '', 'D:\\git\\sample'), project);
  assert.equal(identifyProject(catalog, 'samplesite'), undefined);
  assert.equal(identifyProject(catalog, 'TEST-19 与 Sample Sandbox'), undefined);
  assert.equal(identifyProject({ ...catalog, bound: 'p2' }, 'TEST-19'), second);
  assert.equal(identifyProject({ ...catalog, projects: [project, { ...project, id: 'p3' }] }, 'sample'), undefined);
});

test('会话归纳区分需求、结果与待办，去重不依赖历史页、导入方式和消息标题', () => {
  const old = importedSnapshot('old', 'Sample', '用户\n请修复项目登录问题，先别发布。\n\n助手\n已修复登录，验证通过。仍需确认热更新。');
  const current = { ...old, session: { ...old.session, id: 'new' } };
  const notes = projectNotes('codex', old, catalog).get(project)!;
  assert.equal(notes.size, 2);
  assert.deepEqual([...notes.keys()], [...projectNotes('Codex', current, catalog).get(project)!.keys()]);
  assert.match([...notes.values()][0]!.content, /约束：.*先别发布/);
  assert.match([...notes.values()][1]!.content, /验证：.*验证通过\n待跟进：仍需确认热更新/);
  assert.equal(projectNotes('codex', importedSnapshot('x', '普通讨论', '用户\n无关的其他项目内容'), catalog).size, 0);
});

test('附件、运行环境和交接资料不会循环归档或误匹配项目', () => {
  const raw = '你好\n<system-reminder>Sample</system-reminder>\n<project-memory>Sample</project-memory>';
  assert.equal(cleanConversationText(raw), '你好');
  const snapshot = importedSnapshot('chat', '', '用户\n' + raw + '\n\n助手\n正在检查，请稍候');
  snapshot.messages[1]!.status = 'streaming';
  assert.deepEqual(conversationRecords('codex', snapshot).map(x => x.content), ['用户：你好']);
  assert.equal(projectNotes('codex', snapshot, catalog).size, 0);
  assert.doesNotMatch(cleanConversationText('密码：fakePassword\nAPI_KEY=mockValue'), /fakePassword|mockValue/);
});
