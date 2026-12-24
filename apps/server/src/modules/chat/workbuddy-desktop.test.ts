import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { agents } from '../../db/schema.ts';
import { nativeChatProvider } from './native-sessions.ts';
import { WorkBuddyDesktopChat } from './workbuddy-desktop.ts';

test('desktop history follows the bound account and project and only shows visible message text', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wb-history-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db = new Database(join(root, 'workbuddy.db'));
  db.exec('CREATE TABLE sessions(id, cwd, user_id, title, custom_title, status, updated_at, last_activity_at, created_at, deleted_at)');
  const insert = db.prepare('INSERT INTO sessions VALUES(?,?,?,?,?,?,?,?,?,?)');
  const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const foreign = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const cwd = 'C:/WorkBuddy/example';
  insert.run(id, cwd, 'owner', 'Original', 'Desktop title', 'working', 100, 200, 50, null);
  insert.run(foreign, cwd, 'other', 'Private', null, 'completed', 400, 500, 50, null);
  db.close();
  const project = join(root, 'projects', 'c-WorkBuddy-example');
  mkdirSync(project, { recursive: true });
  const user = { type: 'message', role: 'user', id: 'q', cwd, sessionId: id, timestamp: 150,
    content: [{ type: 'input_text', text: '<system-reminder>internal</system-reminder><user_query>Hello\n[Daxe-' + id + ']</user_query>' }] };
  const reply = { ...user, role: 'assistant', id: 'a', content: [{ type: 'output_text', text: 'Hi' }] };
  writeFileSync(join(project, id + '.jsonl'), [user, reply, { ...user, sessionId: foreign }, { ...reply, cwd: 'C:/elsewhere' }]
    .map(row => JSON.stringify(row)).join('\n') + '\n{');
  const source = new WorkBuddyDesktopChat(root, 'owner', dir => dir === cwd, false, { node: process.execPath, entry: '', env: {} });
  assert.deepEqual((await source.list()).map(row => [row.title, row.workBuddySource]), [['Desktop title', 'desktop']]);
  assert.deepEqual(source.desktopTaskIds(), [id]);
  const cliOnly = new WorkBuddyDesktopChat(root, null, () => true, false, { node: process.execPath, entry: '', env: {} });
  assert.deepEqual(await cliOnly.list(), []);
  assert.equal(cliOnly.canOpenDesktopTask, false);
  assert.deepEqual(cliOnly.desktopTaskIds(), []);
  await assert.rejects(cliOnly.read(id), /授权目录/);
  const snapshot = await source.read(id);
  assert.equal(snapshot.busy, true);
  assert.deepEqual(snapshot.messages.map(m => m.content), ['Hello', 'Hi']);
  await assert.rejects(source.read(foreign), /授权目录/);
  await assert.rejects(new WorkBuddyDesktopChat(root, 'owner', () => false, false, { node: process.execPath, entry: '', env: {} }).read(id), /授权目录/);
  await assert.rejects(source.send({ prompt: 'test', signal: new AbortController().signal, onSession() {}, onDelta() {} }), /仅允许续接/);
});

test('WorkBuddy reapplies the acknowledged session model after ACP reconnects', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wb-model-'));
  const db = openDatabase(join(root, 'daxe.db'));
  t.after(() => { closeDatabase(db); rmSync(root, { recursive: true, force: true }); });
  migrateDatabase(db);
  db.db.insert(agents).values({ id: 'agent', name: 'WorkBuddy', adapterType: 'workbuddy' }).run();
  const cwd = join(root, 'workspace');
  mkdirSync(cwd);
  const project = join(root, 'projects', cwd.replace(/^[A-Z]/, c => c.toLowerCase()).replace(/[:\\/]+/g, '-'));
  mkdirSync(project, { recursive: true });
  const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const otherId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const insert = db.sqlite.prepare('INSERT INTO native_agent_chat (id,agent_id,title,cwd,updated_at) VALUES(?,?,?,?,?)');
  for (const sessionId of [id, otherId]) {
    insert.run(sessionId, 'agent', 'Test session', cwd, new Date().toISOString());
    writeFileSync(join(project, sessionId + '.jsonl'), '');
  }
  const patrolId = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
  const worktree = join(root, 'issue-worktree');
  mkdirSync(worktree);
  const entry = join(root, 'workbuddy.cjs');
  writeFileSync(entry, `
let model = 'hy4';
let mode = 'default';
const options = () => [{ id:'model', category:'model', type:'select', currentValue:model,
  options: (process.env.REMOVE_MODEL ? ['hy4'] : ['hy4','deepseek']).map(value => ({ name:value, value })) },
  { id:'mode', category:'mode', type:'select', currentValue:mode, options:[{value:'fullAccess',name:'Full Access'}, {value:'acceptEdits',name:'Accept Edits'}] }];
const send = payload => console.log(JSON.stringify({ jsonrpc:'2.0', ...payload }));
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id, method, params} = JSON.parse(line);
  let result;
  switch (method) {
    case 'initialize': result = { agentCapabilities:{ loadSession:true } }; break;
    case 'session/new':
      if (params.cwd !== process.cwd()) throw Error('CLI started outside the requested directory');
      result = { sessionId:'${patrolId}', configOptions:options() }; break;
    case 'session/load': result = { configOptions:options() }; break;
    case 'session/set_config_option':
      if (params.configId === 'mode') mode = params.value;
      else model = params.value;
      result = { configOptions:options() }; break;
    case 'session/prompt':
      send({method:'session/update', params:{sessionId:params.sessionId, update:{
        sessionUpdate:'agent_message_chunk', content:{type:'text', text:mode === 'acceptEdits' ? 'workspace-write:' + model : mode + ':' + model}
      }}});
      result = {stopReason:'end_turn'}; break;
    default: throw Error('unexpected method');
  }
  send({id,result});
});
`);
  const provider = (env = {}) => new WorkBuddyDesktopChat(root, null, dir => dir === cwd,
    true, { node: process.execPath, entry, env }, { db, agentId: 'agent', cwd });
  assert.equal((await provider().settings(id)).currentModel, 'hy4');
  assert.equal((await provider().read(id)).session.workBuddySource, 'cli');
  assert.deepEqual(provider().desktopTaskIds(), []);
  assert.equal((await provider().settings(id, 'deepseek')).currentModel, 'deepseek');
  await assert.rejects(() => provider().settings(id, 'invalid'), /未提供/);
  assert.equal((await provider().settings(id)).currentModel, 'deepseek');
  assert.equal((await provider().settings(otherId)).modelOverride, null);
  const chunks: string[] = [];
  const turn = { sessionId: id, prompt: 'fixture', signal: new AbortController().signal,
    onSession() {}, onDelta: (text: string) => chunks.push(text) };
  await provider().send(turn);
  assert.deepEqual(chunks, ['fullAccess:deepseek']);
  const reducedCatalog = provider({ REMOVE_MODEL: '1' });
  const unavailable = await reducedCatalog.settings(id);
  assert.equal(unavailable.modelOverride, 'deepseek');
  assert.equal(unavailable.currentModel, 'hy4');
  await assert.rejects(() => reducedCatalog.send(turn), /未提供/);
  assert.deepEqual(chunks, ['fullAccess:deepseek']);
  const patrol = new WorkBuddyDesktopChat(root, null, dir => dir === worktree || dir === cwd,
    true, { node: process.execPath, entry, env: {} }, { db, agentId: 'agent', cwd });
  const prepared = await patrol.preparePatrolSession(worktree, turn.signal);
  assert.equal(prepared.session.cwd, worktree);
  const patrolProject = join(root, 'projects', worktree.replace(/^[A-Z]/, c => c.toLowerCase()).replace(/[:\\/]+/g, '-'));
  mkdirSync(patrolProject, { recursive: true });
  writeFileSync(join(patrolProject, patrolId + '.jsonl'), '');
  chunks.length = 0;
  await patrol.send({ ...turn, sessionId: patrolId, permission: 'workspace-write' });
  assert.deepEqual(chunks, ['workspace-write:hy4']);
  assert.equal((await patrol.read(patrolId)).session.cwd, worktree);
  const otherAccount = new WorkBuddyDesktopChat(root, 'other-account', () => true,
    true, { node: process.execPath, entry, env: {} }, { db, agentId: 'agent', cwd: join(root, 'other-account') });
  await assert.rejects(() => otherAccount.read(patrolId), /授权目录/);
  assert.equal((await reducedCatalog.settings(id, null)).modelOverride, null);
  assert.equal((await provider().settings(id)).currentModel, 'hy4');
});

test('new WorkBuddy session reads models before a session exists and creates it in the configured workspace', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wb-catalog-'));
  const local = join(root, 'localappdata');
  const db = openDatabase(join(root, 'daxe.db'));
  t.after(() => { closeDatabase(db); rmSync(root, { recursive: true, force: true }); });
  migrateDatabase(db);
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  db.db.insert(agents).values({ id: 'agent-catalog', name: 'WorkBuddy', adapterType: 'workbuddy', cwd: workspace }).run();
  writeFileSync(join(root, 'workbuddy-desktop.json'), JSON.stringify({
    agentId: 'agent-catalog',
    userId: '11111111-1111-4111-8111-111111111111',
  }));
  const entry = join(local, 'Daxe', 'bridges', 'workbuddy', 'cli-2.190.0',
    'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy');
  mkdirSync(join(entry, '..'), { recursive: true });
  const log = join(root, 'calls.log');
  writeFileSync(entry, `
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const model = 'gpt-6.3-astra';
const options = () => [
  { id:'model', category:'model', type:'select', currentValue:model,
    options:[{name:'GPT-6.3-Astra',value:model},{name:'deepseek',value:'deepseek'}] },
  { id:'thought_level', category:'thought_level', type:'select', currentValue:'low',
    options:[{name:'低',value:'low'},{name:'高',value:'high'}] },
];
const send = payload => console.log(JSON.stringify({ jsonrpc:'2.0', ...payload }));
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id, method, params} = JSON.parse(line);
  let result;
  switch (method) {
    case 'initialize': result = { agentCapabilities:{ loadSession:true } }; break;
    case 'session/new':
      if (params.cwd !== process.cwd()) throw Error('CLI started outside the requested directory');
      fs.appendFileSync(${JSON.stringify(log)}, 'new ' + process.cwd() + '\\n');
      result = { sessionId:randomUUID(), configOptions:options() }; break;
    case 'session/load':
      fs.appendFileSync(${JSON.stringify(log)}, 'load ' + process.cwd() + '\\n');
      result = { configOptions:options() }; break;
    case 'session/set_config_option': result = { configOptions:options() }; break;
    default: throw Error('unexpected method ' + method);
  }
  send({id, result});
});
`);
  const agent = {
    id: 'agent-catalog', adapterType: 'workbuddy', platformId: 'workbuddy', adapterConfig: '{}',
    args: '[]', command: null, cwd: workspace, deviceId: null, scope: 'local', enabled: 1,
    env: '{}', modelRef: null, health: 'connected', teamId: null,
  };
  const env = { ...process.env, LOCALAPPDATA: local, DAEX_WORKBUDDY_GATEWAY_URL: '', WB_GATEWAY_BASE: '' };
  const provider = nativeChatProvider(db, agent, env);
  assert.ok(provider, 'WorkBuddy provider should be available');
  assert.equal(provider!.canCreate, true);
  const catalog = await provider!.settings!();
  assert.equal(catalog.currentModel, 'gpt-6.3-astra');
  assert.deepEqual(catalog.models.map(model => model.id), ['gpt-6.3-astra', 'deepseek']);
  assert.deepEqual(catalog.models[0]?.efforts.map(effort => effort.id), ['low', 'high']);
  const second = await provider!.settings!();
  assert.equal(second.currentModel, 'gpt-6.3-astra');
  assert.equal((db.sqlite.prepare('SELECT count(*) AS count FROM native_agent_chat').get() as { count: number }).count, 0);
  const calls = readFileSync(log, 'utf8').trim().split(/\r?\n/);
  assert.deepEqual(calls.map(line => line.split(' ')[0]), ['new', 'load']);
  const probeCwd = join(local, 'Daxe', 'bridges', 'workbuddy', 'probe');
  assert.ok(calls.every(line => line.endsWith(probeCwd)), 'probe should use Daxe internal probe directory');
  const prepared = await provider!.prepareNewSession!();
  assert.equal(prepared.session.cwd, workspace);
  assert.equal((db.sqlite.prepare('SELECT cwd FROM native_agent_chat WHERE id=?').get(prepared.session.id) as { cwd: string }).cwd, workspace);
});
