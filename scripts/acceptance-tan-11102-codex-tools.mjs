import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { buildApp } from '../apps/server/src/app.ts';
import { closeDatabase, openDatabase } from '../apps/server/src/db/client.ts';
import { migrateDatabase } from '../apps/server/src/db/migrate.ts';
import { ProviderSettingsStore } from '../apps/server/src/modules/providers/settingsStore.ts';
import { SecretVault } from '../apps/server/src/modules/secrets/vault.ts';
import {
  CodexAppServerChannel,
  collectCodexAppServerTurnText,
  isCodexAppServerTurnTerminal,
} from '../packages/adapters/src/codex-app-server.ts';
import {
  codexAppServerThreadStartParams,
  codexAppServerTurnStartParams,
} from '../packages/core/src/agent/codex-cli.ts';

const binary = process.env.CODEX_BINARY;
assert.ok(binary && isAbsolute(binary), 'Set CODEX_BINARY to the absolute path of the native Codex CLI');
const root = resolve('.data/tan-11102');
mkdirSync(root, { recursive: true });
const dir = mkdtempSync(join(root, 'run-'));
const model = 'hy4-flash';
const token = randomUUID();
const upstreamKey = randomUUID();
const callId = 'call_tan11102';
const args = { text: 'TAN11102_FIXTURE_INPUT' };
const output = 'TAN11102_FIXTURE_OUTPUT';
const businessText = 'TAN11102_BUSINESS_TEXT';
const tool = {
  type: 'function',
  name: 'fixture_echo',
  description: 'Return a fixture result for a known input',
  inputSchema: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  },
};
const report = {
  cli: null,
  controlTransport: 'loopback App Server WebSocket',
  upstream: 'controlled loopback Chat Completions SSE',
  lanes: {},
  http: [],
  upstreamRequests: [],
};

function isolatedEnv(home) {
  const osEnv = Object.fromEntries(
    ['SystemRoot', 'WINDIR', 'PATH', 'PATHEXT', 'COMSPEC', 'TMP', 'TEMP']
      .filter((key) => process.env[key] !== undefined)
      .map((key) => [key, process.env[key]]),
  );
  return {
    ...osEnv,
    CODEX_HOME: home,
    HOME: home,
    USERPROFILE: home,
    OPENAI_BASE_URL: 'http://127.0.0.1:1/v1',
    HTTP_PROXY: 'http://127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    ALL_PROXY: 'http://127.0.0.1:1',
    NO_PROXY: '127.0.0.1,localhost',
  };
}

async function waitFor(read, label, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  do {
    const value = read();
    if (value) return value;
    await delay(50);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

function writeChunk(res, delta, finish = null) {
  const chunk = { id: 'cmpl-tan11102', created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }] };
  res.write(`data: ${JSON.stringify(chunk)}\n\n`);
}

const upstream = createServer((req, res) => {
  void (async () => {
    assert.equal(req.url, '/v1/chat/completions');
    assert.ok(req.headers.authorization === `Bearer ${upstreamKey}`);
    const body = JSON.parse(await new Response(req).text());
    const offered = body.tools.find((item) => item.function?.name === tool.name);
    const result = body.messages.find((item) => item.role === 'tool');
    const call = body.messages.flatMap((item) => item.tool_calls ?? []).find((item) => item.id === callId);
    if (offered) {
      assert.deepEqual(offered.function.parameters, tool.inputSchema);
      assert.equal(offered.function.description, tool.description);
    }
    const trace = {
      path: req.url,
      toolTypes: [...new Set(body.tools.map((item) => item.type))],
      builtinFunction: body.tools.some((item) => ['exec_command', 'shell_command'].includes(item.function?.name)),
      schemaPreserved: offered ? true : null,
      nameAndArgumentsPreserved: call?.function.name === tool.name && call.function.arguments === JSON.stringify(args),
      toolResultMatched: result?.tool_call_id === callId && (
        result.content === output ||
        result.content === JSON.stringify([{ type: 'input_text', text: output }])
      ),
    };
    report.upstreamRequests.push(trace);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (offered && !result) {
      writeChunk(res, { tool_calls: [{ index: 0, id: callId, type: 'function', function: {
        name: tool.name, arguments: JSON.stringify(args),
      } }] });
      writeChunk(res, {}, 'tool_calls');
    } else {
      writeChunk(res, { role: 'assistant', content: businessText });
      writeChunk(res, {}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  })().catch(() => res.destroy());
});

async function runCli(label, profile, config, { runTurn = true, dynamic = false, credentials = {} } = {}) {
  const cwd = join(dir, `${label}-cwd`);
  const home = join(dir, `${label}-home`);
  mkdirSync(cwd);
  mkdirSync(home);
  writeFileSync(join(home, 'config.toml'), config, { flag: 'wx' });
  const log = join(dir, `${label}.log`);
  const fd = openSync(log, 'wx');
  let child;
  let launchError;
  let socket;
  let channel;
  const trace = { dynamicCalls: 0, upstreamCount: 0 };
  report.lanes[label] = trace;
  const upstreamBefore = report.upstreamRequests.length;
  const httpBefore = report.http.length;
  try {
    child = spawn(binary, [...profile.launch.args, '--listen', 'ws://127.0.0.1:0'], {
      cwd,
      env: { ...isolatedEnv(home), ...credentials },
      stdio: ['ignore', fd, fd],
      windowsHide: true,
    });
    child.on('error', (error) => { launchError = error.code; });
    const endpoint = await waitFor(() => {
      assert.equal(launchError, undefined, 'App Server spawn failed');
      assert.equal(child.exitCode, null, 'App Server exited before opening its control socket');
      return readFileSync(log, 'utf8').match(/listening on: (ws:\/\/127\.0\.0\.1:\d+)/)?.[1];
    }, 'App Server control socket');
    socket = new WebSocket(endpoint);
    await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
    const notifications = [];
    channel = new CodexAppServerChannel({
      write: (line) => socket.send(line.trimEnd()),
      onNotification: (message) => notifications.push(message),
      onServerRequest: ({ method, params }) => {
        assert.equal(method, 'item/tool/call');
        assert.equal(params.tool, tool.name);
        assert.equal(params.callId, callId);
        assert.deepEqual(params.arguments, args);
        trace.dynamicCalls++;
        return { success: true, contentItems: [{ type: 'inputText', text: output }] };
      },
      requestTimeoutMs: 5000,
    });
    socket.addEventListener('message', ({ data }) => channel.feed(`${data}\n`));
    socket.addEventListener('close', () => channel.close());
    await channel.request('initialize', {
      clientInfo: { name: 'daex-tan-11102', version: '1' },
      capabilities: { experimentalApi: dynamic },
    });
    channel.notify('initialized');
    const { result: started } = await channel.request('thread/start', {
      ...codexAppServerThreadStartParams({ cwd, approval: 'on-request', sandbox: 'read-only' }),
      ...(dynamic ? { dynamicTools: [tool] } : {}),
    });
    trace.modelProvider = started.modelProvider;
    trace.approvalPolicy = started.approvalPolicy;
    assert.equal(trace.approvalPolicy, 'on-request');
    assert.equal(started.sandbox.type, 'readOnly');
    if (!runTurn) return trace;
    const threadId = started.thread.id;
    const { result: turn } = await channel.request('turn/start', codexAppServerTurnStartParams({
      threadId,
      prompt: 'TAN11102_LOOPBACK',
    }));
    const scope = { threadId, turnId: turn.turn.id };
    const done = await waitFor(() => notifications.find((event) => isCodexAppServerTurnTerminal(event, scope)),
      'native turn/completed', 20_000);
    trace.nativeStatus = done.params.turn.status;
    trace.businessTextMatched = collectCodexAppServerTurnText(notifications, scope).includes(businessText);
    return trace;
  } finally {
    trace.upstreamCount = report.upstreamRequests.length - upstreamBefore;
    trace.httpStatus = report.http.slice(httpBefore).map((item) => item.status);
    channel?.close();
    socket?.close();
    if (child?.pid && child.exitCode === null) {
      const exit = once(child, 'exit', { signal: AbortSignal.timeout(5000) });
      child.kill();
      await exit;
    }
    closeSync(fd);
    rmSync(log, { force: true });
  }
}

let app;
let db;
try {
  const versionHome = join(dir, 'version-home');
  mkdirSync(versionHome);
  const versionFile = join(dir, 'version.txt');
  const fd = openSync(versionFile, 'wx');
  try {
    const version = spawnSync(binary, ['--version'], {
      cwd: dir, env: isolatedEnv(versionHome), stdio: ['ignore', fd, 'ignore'], timeout: 5000,
    });
    assert.equal(version.status, 0, version.error?.code);
    report.cli = readFileSync(versionFile, 'utf8').trim();
    assert.equal(report.cli, 'codex-cli 0.172.0');
  } finally {
    closeSync(fd);
  }

  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const dbPath = join(dir, 'fixture.db');
  const keyPath = join(dir, 'fixture.key');
  db = openDatabase(dbPath);
  migrateDatabase(db);
  new SecretVault(db, { masterKeyPath: keyPath }).create({ provider: 'openai', label: 'fixture', secret: upstreamKey });
  new ProviderSettingsStore(db).upsert('openai', {
    baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`,
    model,
    isDefault: true,
  });
  app = buildApp({ env: {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    AUTH_TOKEN: token,
    ELECTRON_RUN_AS_NODE: '1',
    DAEX_DB_PATH: dbPath,
    DAEX_MASTER_KEY_PATH: keyPath,
    DAEX_ROUTING_PATH: join(dir, 'routing.json'),
    DAEX_ATTACHMENTS_DIR: join(dir, 'attachments'),
  } });
  const traces = new WeakMap();
  app.addHook('preHandler', async (request, reply) => {
    if (request.url !== '/v1/responses') return;
    const body = request.body;
    const trace = {
      method: request.method,
      requestFields: Object.keys(body).sort(),
      inputTypes: [...new Set(body.input.map((item) => item.type ?? 'unspecified'))],
      tools: body.tools.map((item) => ({ type: item.type, name: item.name, fields: Object.keys(item).sort() })),
      stream: body.stream,
      store: body.store,
    };
    report.http.push(trace);
    traces.set(request, trace);
    reply.raw.once('finish', () => { trace.status = reply.raw.statusCode; });
  });
  app.addHook('onSend', async (request, reply, payload) => {
    const trace = traces.get(request);
    if (trace && reply.statusCode >= 400 && typeof payload === 'string') {
      const { error } = JSON.parse(payload);
      trace.error = { code: error.code, param: error.param };
    }
  });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const headers = { 'x-daex-token': token, 'content-type': 'application/json' };
  const created = await fetch(`${origin}/api/agents`, {
    method: 'POST', headers, signal: AbortSignal.timeout(5000),
    body: JSON.stringify({ name: 'Codex fixture', platformId: 'codex', modelRef: model,
      adapterConfig: { codex: { transport: 'app-server' } } }),
  });
  assert.equal(created.status, 201);
  const { id } = await created.json();
  const response = await fetch(`${origin}/api/agents/${id}/codex-profile`, { headers, signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  const { appServer: profile } = await response.json();
  assert.equal(profile.defaultProfile.login, 'cli-default');
  assert.deepEqual(profile.launch.args, ['app-server']);
  const gateway = profile.gatewayProfile;
  const credentials = {
    [gateway.credentialEnv.gatewayToken]: token,
    [gateway.credentialEnv.bearer]: randomUUID(),
  };
  const fixtureConfig = (toml) => 'chatgpt_base_url = "http://127.0.0.1:1"\n' + toml +
    'request_max_retries = 0\nstream_max_retries = 0\n';
  const original = gateway.toml.replace(/^web_search = .*\n|^\[features\]\n(?:multi_agent.*\n)+/gm, '');
  const baseline = await runCli('baseline', profile, fixtureConfig(original), { credentials });
  assert.equal(baseline.nativeStatus, 'failed');
  assert.deepEqual(baseline.httpStatus, [400]);
  assert.equal(baseline.upstreamCount, 0);
  assert.deepEqual(new Set(report.http[0].tools.map((item) => item.type)), new Set(['function', 'namespace', 'web_search']));
  assert.equal(report.http[0].tools[4].name, 'multi_agent_v1');
  assert.equal(report.http[0].error.param, 'tools[4].type');

  const text = await runCli('first-turn', profile, fixtureConfig(gateway.toml), { credentials });
  const functionTurn = await runCli('function-turn', profile, fixtureConfig(gateway.toml), { credentials, dynamic: true });
  for (const lane of [text, functionTurn]) {
    assert.equal(lane.modelProvider, 'daex-gateway');
    assert.equal(lane.nativeStatus, 'completed');
    assert.equal(lane.businessTextMatched, true);
  }
  assert.deepEqual(text.httpStatus, [200]);
  assert.deepEqual(functionTurn.httpStatus, [200, 200]);
  assert.equal(functionTurn.dynamicCalls, 1);
  assert.equal(report.upstreamRequests.length, 3);
  assert.ok(report.upstreamRequests.every((item) => item.builtinFunction));
  assert.ok(report.http.slice(1).every((item) => item.tools.every((entry) => entry.type === 'function')));
  assert.ok(report.http.every((item) => item.method === 'POST' && item.stream === true && item.store === false));
  assert.equal(report.upstreamRequests[1].schemaPreserved, true);
  assert.equal(report.upstreamRequests[2].nameAndArgumentsPreserved, true);
  assert.equal(report.upstreamRequests[2].toolResultMatched, true);
  assert.ok(report.http.at(-1).inputTypes.includes('function_call_output'));

  const direct = await runCli('default-login', profile,
    'cli_auth_credentials_store = "file"\nchatgpt_base_url = "http://127.0.0.1:1"\n', { runTurn: false });
  assert.equal(direct.modelProvider, 'openai');
  assert.deepEqual(direct.httpStatus, []);
  console.log('PASS baseline rejection, native first turn, native function round trip, default provider startup');
} catch (error) {
  report.failure = String(error.message).replaceAll(token, '[REDACTED]').replaceAll(upstreamKey, '[REDACTED]');
  console.error(report.failure);
  process.exitCode = 1;
} finally {
  upstream.closeAllConnections();
  upstream.close();
  await app?.close();
  if (db) closeDatabase(db);
  const evidence = join(dir, 'evidence.json');
  writeFileSync(evidence, JSON.stringify(report, null, 2) + '\n');
  console.log(evidence);
}
