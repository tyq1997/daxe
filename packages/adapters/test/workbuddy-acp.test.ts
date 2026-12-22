import type { NativeChatTurn } from '../src/codex-chat.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { workBuddyAcpSession, workBuddyCliAuth } from '../src/workbuddy-acp.ts';

const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'daxe-wb-acp-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const entry = join(cwd, 'agent.cjs');
  writeFileSync(entry, `
const fs = require('node:fs');
const id = '${id}', send = message => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
const values = { model: ['one','two'], thought_level: ['low','high'] };
const current = { model: 'one', thought_level: 'low' };
const options = () => Object.entries(values).map(([category, ids]) => ({ id:category, category, type:'select',
  currentValue:current[category], options:ids.map(value => ({ name:value,value })) }));
const update = text => send({ method:'session/update', params:{ sessionId:id, update:{
  sessionUpdate:'agent_message_chunk', content:{type:'text',text} } } });
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const request=JSON.parse(line), p=request.params;
  fs.appendFileSync('methods',request.method+'\\n');
  let result;
  switch (request.method) {
    case 'initialize': result={agentCapabilities:{loadSession:true},authMethods:process.env.NO_WECHAT ? [] : [{id:'internal'}]};break;
    case '_codebuddy.ai/getUserInfo': result=fs.existsSync('signed-in') ? {userInfo:{userId:'test'}} : {};break;
    case 'authenticate':
      if(p.methodId!=='internal') throw Error('unexpected login method');
      for(const repeat of [1,2]) send({method:'_codebuddy.ai/authUrl', params:{
        authUrl:process.env.BAD_URL?'https://example.com/login':'https://copilot.tencent.com/login?state=test',
      }});
      if(process.env.BAD_URL) return;
      fs.writeFileSync('signed-in','1');result={};break;
    case 'session/new': result={sessionId:id,configOptions:options()};break;
    case 'session/load': update('history'); result={configOptions:options(),...(process.env.WRONG_ID ? {sessionId:'wrong'} : {})};break;
    case 'session/set_config_option': current[p.configId]=p.value;result={configOptions:options()};break;
    case 'session/steer':
      fs.writeFileSync('steer.json',JSON.stringify(p));
      send({id:request.id,result:{steered:true}});
      send({id:global.promptId,result:{stopReason:'end_turn'}});
      return;
    case 'session/prompt':
      if(process.env.STEERING) { global.promptId = request.id; update('running'); return; }
      update('哈'); update('哈'); result={stopReason:'end_turn'};break;
    default: throw Error('unexpected method');
  }
  send({id:request.id,result});
});
`);
  return { node: process.execPath, entry, cwd, env: {}, methods: () => readFileSync(join(cwd,'methods'),'utf8').trim().split(/\r?\n/) };
}

test('WorkBuddy checks without login, selects WeChat once, then verifies login without prompting again', async t => {
  const cli = fixture(t);
  const urls: string[] = [];
  const open = async (url: string) => { urls.push(url); };
  assert.equal(await workBuddyCliAuth(cli), 'signed-out');
  assert.equal(await workBuddyCliAuth({ ...cli, env: { NO_WECHAT: '1' } }, open), 'manual');
  await assert.rejects(workBuddyCliAuth({ ...cli, env: { BAD_URL: '1' } }, open), /无效的国内站/);
  assert.equal(await workBuddyCliAuth(cli, open), 'signed-in');
  assert.equal(await workBuddyCliAuth(cli, open), 'signed-in');
  assert.deepEqual(urls, ['https://copilot.tencent.com/login?state=test']);
  assert.equal(cli.methods().filter(method => method === 'authenticate').length, 2);
  assert.ok(!cli.methods().some(method => method.startsWith('session/')));
});

test('WorkBuddy ACP uses upstream choices and sends once on the original ID, without replaying history', async t => {
  const cli = fixture(t);
  const created = await workBuddyAcpSession(cli);
  assert.equal(created.id,id);
  assert.equal(created.settings.currentModel,'one');
  const chunks: string[] = [];
  const response = await workBuddyAcpSession({ ...cli, sessionId:id, model:'two', effort:'high', turn:{
    prompt:'test', signal:new AbortController().signal, onSession() {}, onDelta: chunk => chunks.push(chunk),
  } });
  assert.deepEqual(chunks,['哈','哈']);
  assert.equal(response.settings.currentEffort,'high');
  assert.equal(response.settings.currentModel,'two');
  assert.deepEqual(cli.methods(), ['initialize','session/new','initialize','session/load','session/set_config_option','session/set_config_option','session/prompt']);
});

test('WorkBuddy ACP rejects mismatched sessions and unsupported options before sending', async t => {
  const cli = fixture(t);
  const turn = { prompt:'test', signal:new AbortController().signal, onSession() {}, onDelta() {} };
  await assert.rejects(workBuddyAcpSession({ ...cli, sessionId:id, env:{WRONG_ID:'1'}, turn }), /不一致/);
  await assert.rejects(workBuddyAcpSession({ ...cli, sessionId:id, effort:'unknown', turn }), /未提供/);
  assert.ok(!cli.methods().includes('session/prompt'));
  assert.ok(!cli.methods().includes('session/new'));
});

test('WorkBuddy steering uses the same ACP connection and preserves image blocks and document text', async t => {
  const cli = fixture(t);
  let delivery: Promise<boolean> | undefined;
  let steer: Parameters<NonNullable<NativeChatTurn['onSteerReady']>>[1] | undefined;
  await workBuddyAcpSession({ ...cli, env: { STEERING: '1' }, sessionId: id, turn: {
    prompt: 'first', signal: new AbortController().signal, onSession() {},
    onSteerReady: (_, handler) => { steer = handler; },
    onDelta: () => { delivery ??= steer!('Read document /tmp/example.pdf', {
      images: [{ id: 'a', name: 'picture.png', mimeType: 'image/png', data: 'YWJjZA==' }],
    }); },
  } });
  assert.equal(await delivery, true);
  const payload = JSON.parse(readFileSync(join(cli.cwd, 'steer.json'), 'utf8'));
  assert.equal(payload.sessionId, id);
  assert.deepEqual(payload.contentBlocks, [
    { type: 'text', text: 'Read document /tmp/example.pdf' },
    { type: 'image', mimeType: 'image/png', data: 'YWJjZA==' },
  ]);
  assert.equal(cli.methods().filter(method => method === 'session/prompt').length, 1);
});
