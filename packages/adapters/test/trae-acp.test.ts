import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  classifyTraeLogin,
  parseTraeVersion,
  resolveTraeExecutable,
  traeAcpArgs,
  traeAcpMemoryServers,
  traeAcpSession,
  traeModelSettings,
  type TraeAcpOptions,
} from '../src/trae-acp.ts';
import type { NativeChatTurn } from '../src/codex-chat.ts';

const MOCK = [
  "const fs = require('node:fs');",
  "const readline = require('node:readline');",
  "const log = process.env.TRAE_MOCK_LOG || 'requests.jsonl';",
  "const argv = process.env.TRAE_MOCK_ARGV || 'argv.json';",
  "fs.writeFileSync(argv, JSON.stringify(process.argv.slice(2)));",
  "const send = (message) => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));",
  "const record = (message) => fs.appendFileSync(log, JSON.stringify(message) + '\\n');",
  "const models = [",
  "  { modelId: 'Doubao-Seed-2.1-Pro', name: 'Doubao Seed', description: '默认模型' },",
  "  { modelId: 'GLM-5.2', name: 'GLM-5.2', description: '' },",
  "];",
  "let current = 'Doubao-Seed-2.1-Pro';",
  "let effortLevel = 'medium';",
  "let active = 'ses_new';",
  "let promptId = null;",
  "const visible = () => models.map(item => ({ ...item }));",
  "const options = () => [",
  "  { id: 'model', category: 'model', type: 'select', currentValue: current,",
  "    options: models.map(item => ({ name: item.name, value: item.modelId })) },",
  "  { id: 'reasoning', category: 'thought_level', type: 'select', currentValue: effortLevel,",
  "    options: [{ name: '低', value: 'low' }, { name: '中', value: 'medium' }, { name: '高', value: 'high' }] },",
  "];",
  "const update = (value) => send({ method: 'session/update', params: { sessionId: active, update: value } });",
  "const promptFinish = () => send({ id: promptId, result: { stopReason: 'end_turn' } });",
  "readline.createInterface({ input: process.stdin }).on('line', (line) => {",
  "  const request = JSON.parse(line);",
  "  const params = request.params || {};",
  "  record(request);",
  "  if (!request.method) { promptFinish(); return; }",
  "  let result;",
  "  switch (request.method) {",
  "    case 'initialize':",
  "      result = { protocolVersion: 1, agentCapabilities: {",
  "        loadSession: process.env.TRAE_NO_LOAD !== '1',",
  "        mcpCapabilities: { http: true, sse: true },",
  "      }, authMethods: [] }; break;",
  "    case 'session/new':",
  "      active = 'ses_new';",
  "      result = { sessionId: active, models: { availableModels: visible() } };",
  "      if (process.env.TRAE_CONFIG_OPTIONS === '1') result = { sessionId: active, configOptions: options() };",
  "      break;",
  "    case 'session/load':",
  "      active = params.sessionId;",
  "      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'history replay ignored' } });",
  "      result = { sessionId: process.env.TRAE_WRONG_ID === '1' ? 'other' : undefined };",
  "      if (process.env.TRAE_CONFIG_OPTIONS === '1') result = { ...result, configOptions: options() };",
  "      else result = { ...result, models: { availableModels: visible() } };",
  "      break;",
  "    case 'session/set_model':",
  "      if (params.modelId === 'bogus') {",
  "        send({ id: request.id, error: { code: -32602, message: 'model not available' } }); return;",
  "      }",
  "      current = params.modelId;",
  "      result = { models: { availableModels: visible(), currentModelId: current } }; break;",
  "    case 'session/set_config_option':",
  "      if (params.configId === 'model') current = params.value;",
  "      if (params.configId === 'reasoning') effortLevel = params.value;",
  "      result = { configOptions: options() }; break;",
  "    case 'session/prompt':",
  "      promptId = request.id;",
  "      update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } });",
  "      update({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'Shell', status: 'pending' });",
  "      update({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed', title: 'Shell' });",
  "      if (process.env.TRAE_PERMISSION_REQUEST === '1') {",
  "        send({ id: 900, method: 'session/request_permission', params: {",
  "          sessionId: active, toolCall: { toolCallId: 'tc-1' },",
  "          options: [{ optionId: 'allow-once', kind: 'allow_once', name: '允许一次' },",
  "            { optionId: 'reject-once', kind: 'reject_once', name: '拒绝' }],",
  "        } });",
  "        return;",
  "      }",
  "      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'po' } });",
  "      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ng' } });",
  "      promptFinish();",
  "      break;",
  "    default:",
  "      send({ id: request.id, error: { code: -32601, message: 'unexpected method' } }); return;",
  "  }",
  "  send({ id: request.id, result });",
  "});",
].join('\n');

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-trae-acp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const script = join(dir, 'mock-traecli.cjs');
  writeFileSync(script, MOCK);
  let bin: string;
  if (process.platform === 'win32') {
    bin = join(dir, 'traecli.cmd');
    writeFileSync(bin, ['@echo off', `"${process.execPath}" "${script}" %*`, ''].join('\r\n'));
  } else {
    bin = join(dir, 'traecli');
    writeFileSync(bin, ['#!/bin/sh', `exec "${process.execPath}" "${script}" "$@"`, ''].join('\n'), { mode: 0o755 });
  }
  const log = join(dir, 'requests.jsonl');
  const argv = join(dir, 'argv.json');
  const options = (extra: Partial<TraeAcpOptions> = {}): TraeAcpOptions => ({
    command: bin,
    args: ['acp', 'serve'],
    cwd: dir,
    env: { TRAE_MOCK_LOG: log, TRAE_MOCK_ARGV: argv, ...(extra.env ?? {}) },
    ...extra,
  });
  return {
    dir, bin, argv,
    requests: () => readFileSync(log, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as {
      id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown;
    }),
    args: () => JSON.parse(readFileSync(argv, 'utf8')) as string[],
    options,
  };
}

test('traecli 路径解析覆盖 Windows 安装目录、POSIX ~/.local/bin 与 PATH', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'daxe-trae-resolve-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const local = join(root, 'Local');
  const bin = join(local, 'Programs', 'TraeCLI', 'bin');
  mkdirSync(bin, { recursive: true });
  const exe = join(bin, 'traex.exe');
  writeFileSync(exe, '');
  assert.equal(resolveTraeExecutable('traecli', { LOCALAPPDATA: local }, 'win32'), exe);
  const local2 = join(root, 'Local2');
  const bin2 = join(local2, 'Programs', 'TraeCLI', 'bin');
  mkdirSync(bin2, { recursive: true });
  const cmd = join(bin2, 'traecli.cmd');
  writeFileSync(cmd, '');
  assert.equal(resolveTraeExecutable('traecli', { LOCALAPPDATA: local2 }, 'win32'), cmd);
  const home = join(root, 'home');
  const posixBin = join(home, '.local', 'bin');
  mkdirSync(posixBin, { recursive: true });
  const posixExe = join(posixBin, 'traecli');
  writeFileSync(posixExe, '');
  assert.equal(resolveTraeExecutable('traecli', { HOME: home }, 'linux'), posixExe);
  assert.equal(resolveTraeExecutable('traecli', { HOME: home }, 'darwin'), posixExe);
  const missingHome = join(root, 'no-home');
  assert.equal(resolveTraeExecutable('traecli', { HOME: missingHome, PATH: '' }, 'linux'), null);
  const pathDir = join(root, 'path-bin');
  mkdirSync(pathDir, { recursive: true });
  const pathExe = join(pathDir, 'traecli.cmd');
  writeFileSync(pathExe, '');
  assert.equal(resolveTraeExecutable('traecli', { PATH: pathDir }, 'win32'), pathExe);
  assert.equal(resolveTraeExecutable('traecli', { TRAECLI_BIN: exe, PATH: pathDir }, 'win32'), exe);
  assert.equal(resolveTraeExecutable('custom-trae', { PATH: pathDir }, 'win32'), null);
});

test('taecli 版本解析与登录态分类', () => {
  assert.equal(parseTraeVersion('trae-cli version 0.121.3 build date: 2026-10-09T09:00:38Z\nbuild commit: abc'), '0.121.3');
  assert.equal(parseTraeVersion('traecli 0.120.52\n'), '0.120.52');
  assert.equal(parseTraeVersion('traecli 2.0.0-alpha.1'), '2.0.0-alpha.1');
  assert.equal(parseTraeVersion(''), null);
  assert.equal(classifyTraeLogin('Logged in as user@example.com', 0), 'signed-in');
  assert.equal(classifyTraeLogin('Not logged in', 1), 'needs-login');
  assert.equal(classifyTraeLogin('Not logged in', 0), 'needs-login');
  assert.equal(classifyTraeLogin('', 0), 'needs-login');
  assert.equal(classifyTraeLogin('未登录', 0), 'needs-login');
});

test('taecli ACP 参数：仅 danger-full-access 自动注入 --yolo，保留全局参数位置', () => {
  assert.deepEqual(traeAcpArgs(['acp', 'serve'], 'danger-full-access'), ['acp', 'serve', '--yolo']);
  assert.deepEqual(traeAcpArgs(['acp', 'serve'], 'workspace-write'), ['acp', 'serve']);
  assert.deepEqual(traeAcpArgs(['acp', 'serve'], 'read-only'), ['acp', 'serve']);
  assert.deepEqual(traeAcpArgs(['--profile', 'work', 'acp', 'serve'], 'danger-full-access'),
    ['--profile', 'work', 'acp', 'serve', '--yolo']);
  assert.deepEqual(traeAcpArgs(['--profile', 'work'], 'danger-full-access'),
    ['--profile', 'work', 'acp', 'serve', '--yolo']);
  assert.deepEqual(traeAcpArgs(['acp', 'serve', '--yolo'], 'danger-full-access'), ['acp', 'serve', '--yolo']);
  assert.deepEqual(traeAcpArgs(['--permission-mode', 'auto', 'acp', 'serve'], 'danger-full-access'),
    ['--permission-mode', 'auto', 'acp', 'serve']);
});

test('taecli 模型解析兼容 models.availableModels 与 configOptions', () => {
  const fromModels = traeModelSettings({
    models: {
      availableModels: [
        { modelId: 'Doubao-Seed-2.1-Pro', name: 'Doubao Seed', description: '默认' },
        { modelId: 'GLM-5.2', name: 'GLM-5.2', description: '' },
        { modelId: 'GLM-5.2', name: '重复' },
      ],
      currentModelId: 'GLM-5.2',
    },
  });
  assert.deepEqual(fromModels.models.map(({ id, label }) => [id, label]),
    [['Doubao-Seed-2.1-Pro', 'Doubao Seed'], ['GLM-5.2', 'GLM-5.2']]);
  assert.equal(fromModels.currentModel, 'GLM-5.2');
  assert.equal(fromModels.defaultModel, 'GLM-5.2');
  const fromConfig = traeModelSettings({
    configOptions: [{
      id: 'model', category: 'model', type: 'select', currentValue: 'm2',
      options: [{ name: 'One', value: 'm1' }, { name: 'Two', value: 'm2' }],
    }, {
      id: 'reasoning', category: 'thought_level', type: 'select', currentValue: 'high',
      options: [{ name: '高', value: 'high' }],
    }],
  });
  assert.deepEqual(fromConfig.models.map(({ id }) => id), ['m1', 'm2']);
  assert.equal(fromConfig.currentModel, 'm2');
  assert.deepEqual(fromConfig.models.find(({ id }) => id === 'm2')?.efforts.map(({ id }) => id), ['high']);
  assert.equal(fromConfig.currentEffort, 'high');
});

function turnOf(overrides: Partial<NativeChatTurn> = {}): NativeChatTurn {
  return {
    prompt: 'say pong',
    signal: new AbortController().signal,
    onSession() {},
    onDelta() {},
    ...overrides,
  };
}

test('taecli ACP 会话：创建、流式正文、工具事件、模型目录、--yolo 权限映射', async (t) => {
  const cli = fixture(t);
  const deltas: string[] = [];
  const progress: Array<{ kind: string; detail?: string }> = [];
  const sessions: string[] = [];
  const created = await traeAcpSession(cli.options({
    permission: 'danger-full-access',
    turn: turnOf({
      onDelta: (text) => deltas.push(text),
      onProgress: (event) => progress.push(event),
      onSession: (session) => sessions.push(session.id),
    }),
  }));
  assert.equal(created.id, 'ses_new');
  assert.equal(created.settings.currentModel, undefined);
  assert.deepEqual(created.settings.models.map(({ id }) => id), ['Doubao-Seed-2.1-Pro', 'GLM-5.2']);
  assert.equal(created.settings.models[0]?.label, 'Doubao Seed');
  assert.deepEqual(cli.args(), ['acp', 'serve', '--yolo']);
  assert.deepEqual(deltas, ['po', 'ng']);
  assert.deepEqual(sessions, ['ses_new']);
  assert.ok(progress.some((event) => event.kind === 'tool' && /Shell/.test(event.detail ?? '')));
  assert.ok(progress.some((event) => event.kind === 'status' && (event.detail ?? '').startsWith('thinking:')));
  const methods = cli.requests().filter((item) => item.method).map((item) => item.method);
  assert.deepEqual(methods, ['initialize', 'session/new', 'session/prompt']);

  const readonly = fixture(t);
  await traeAcpSession(readonly.options({ permission: 'workspace-write' }));
  assert.deepEqual(readonly.args(), ['acp', 'serve']);
});

test('taecli ACP 模型切换使用 session/set_model，拒绝不存在的模型', async (t) => {
  const cli = fixture(t);
  let acceptedCount = 0;
  const selected = await traeAcpSession(cli.options({
    model: 'GLM-5.2',
    turn: turnOf({ prompt: 'hello', onAccepted: () => { acceptedCount += 1; } }),
  }));
  assert.ok(acceptedCount >= 1);
  assert.equal(selected.settings.currentModel, 'GLM-5.2');
  assert.equal(selected.settings.defaultModel, 'GLM-5.2');
  const setModel = cli.requests().find((item) => item.method === 'session/set_model');
  assert.deepEqual(setModel?.params, { sessionId: 'ses_new', modelId: 'GLM-5.2' });
  const cli2 = fixture(t);
  await assert.rejects(traeAcpSession(cli2.options({ model: 'bogus' })), /未提供所选模型/);
  assert.ok(!cli2.requests().some((item) => item.method === 'session/prompt'));
});

test('taecli ACP 续接走 session/load 且不回放历史为新增正文', async (t) => {
  const cli = fixture(t);
  const deltas: string[] = [];
  const resumed = await traeAcpSession(cli.options({
    sessionId: 'ses_existing',
    turn: turnOf({ prompt: 'continue', onDelta: (text) => deltas.push(text) }),
  }));
  assert.equal(resumed.id, 'ses_existing');
  assert.deepEqual(deltas, ['po', 'ng']);
  const requests = cli.requests();
  assert.ok(!requests.some((item) => item.method === 'session/new'));
  const load = requests.find((item) => item.method === 'session/load');
  assert.equal(load?.params?.['sessionId'], 'ses_existing');
  assert.equal(load?.params?.['cwd'], cli.dir);
  const prompt = requests.find((item) => item.method === 'session/prompt');
  assert.equal(prompt?.params?.['sessionId'], 'ses_existing');
  assert.ok(requests.some((item) => item.method === 'session/load') && requests.some((item) => item.method === 'session/prompt'));

  const noLoad = fixture(t);
  await assert.rejects(traeAcpSession(noLoad.options({
    sessionId: 'ses_existing', env: { TRAE_NO_LOAD: '1' }, turn: turnOf(),
  })), /未提供原会话续接/);
  const wrong = fixture(t);
  await assert.rejects(traeAcpSession(wrong.options({
    sessionId: 'ses_existing', env: { TRAE_WRONG_ID: '1' },
  })), /不一致/);
});

test('taecli ACP configOptions 形态用 session/set_config_option 切换模型与推理档位', async (t) => {
  const cli = fixture(t);
  const result = await traeAcpSession(cli.options({
    env: { TRAE_CONFIG_OPTIONS: '1' },
    model: 'GLM-5.2',
    effort: 'high',
  }));
  assert.equal(result.settings.currentModel, 'GLM-5.2');
  assert.deepEqual(result.settings.models.map(({ id }) => id), ['Doubao-Seed-2.1-Pro', 'GLM-5.2']);
  assert.deepEqual(result.settings.models.find(({ id }) => id === 'GLM-5.2')?.efforts.map(({ id }) => id),
    ['low', 'medium', 'high']);
  assert.equal(result.settings.currentEffort, 'high');
  const methods = cli.requests().filter((item) => item.method).map((item) => item.method);
  assert.deepEqual(methods, ['initialize', 'session/new', 'session/set_config_option', 'session/set_config_option']);
  await assert.rejects(traeAcpSession(cli.options({
    env: { TRAE_CONFIG_OPTIONS: '1' }, effort: 'ultra',
  })), /未提供所选推理档位/);
});

test('taecli ACP 危险模式下自动放行 allow_once 工具审批', async (t) => {
  const cli = fixture(t);
  const result = await traeAcpSession(cli.options({
    permission: 'danger-full-access',
    env: { TRAE_PERMISSION_REQUEST: '1' },
    turn: turnOf(),
  }));
  assert.equal(result.id, 'ses_new');
  const response = cli.requests().find((item) => item.id === 900 && item.method === undefined);
  assert.deepEqual(response?.result, { outcome: { outcome: 'selected', optionId: 'allow-once' } });

  const denied = fixture(t);
  await assert.rejects(traeAcpSession(denied.options({
    permission: 'read-only',
    env: { TRAE_PERMISSION_REQUEST: '1' },
    turn: turnOf(),
  })));
});

test('TAN-11242：Trae ACP 在 session/new 与 session/load 自动注入 daxe MCP，并兼容 SSE 回退', async (t) => {
  const memory = {
    url: 'http://127.0.0.1:5181/api/mcp',
    token: 'native-trae-token',
    tools: ['search_team_memory', 'list_agents'],
    writable: true,
    teamMemory: true,
  };
  const expected = [{
    type: 'http',
    name: 'daxe_memory',
    url: memory.url,
    headers: [{ name: 'Authorization', value: 'Bearer native-trae-token' }],
  }];

  const cli = fixture(t);
  await traeAcpSession(cli.options({ turn: turnOf({ memory }) }));
  const created = cli.requests().find((item) => item.method === 'session/new');
  assert.deepEqual(created?.params?.['mcpServers'], expected);

  const resumedCli = fixture(t);
  await traeAcpSession(resumedCli.options({ sessionId: 'ses_existing', turn: turnOf({ memory }) }));
  const loaded = resumedCli.requests().find((item) => item.method === 'session/load');
  assert.deepEqual(loaded?.params?.['mcpServers'], expected, '续接也必须重新注入本轮 Daxe MCP');

  assert.deepEqual(traeAcpMemoryServers(memory, {
    agentCapabilities: { mcpCapabilities: { sse: true } },
  }), [{
    type: 'sse',
    name: 'daxe_memory',
    url: memory.url,
    headers: [{ name: 'Authorization', value: 'Bearer native-trae-token' }],
  }]);
  assert.throws(() => traeAcpMemoryServers(memory, {
    agentCapabilities: { mcpCapabilities: {} },
  }), /HTTP MCP/);
  assert.deepEqual(traeAcpMemoryServers(undefined, {
    agentCapabilities: { mcpCapabilities: { http: true } },
  }), []);
});
