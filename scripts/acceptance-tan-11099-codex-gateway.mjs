import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { buildApp } from '../apps/server/src/app.ts';
import { closeDatabase, openDatabase } from '../apps/server/src/db/client.ts';
import { migrateDatabase } from '../apps/server/src/db/migrate.ts';
import { agents, issues, teams } from '../apps/server/src/db/schema.ts';
import { defaultGitRunner } from '../apps/server/src/lib/git.ts';
import { AgentConnectionService } from '../apps/server/src/modules/agent-connections/service.ts';
import { ProviderSettingsStore } from '../apps/server/src/modules/providers/settingsStore.ts';
import { SecretVault } from '../apps/server/src/modules/secrets/vault.ts';
import {
  CodexAppServerChannel,
  collectCodexAppServerTurnText,
  isCodexAppServerTurnTerminal,
} from '../packages/adapters/src/codex-app-server.ts';
import {
  buildCodexAppServerArgs,
  codexAppServerApprovalResult,
  codexAppServerThreadStartParams,
  codexAppServerTurnStartParams,
} from '../packages/core/src/agent/codex-cli.ts';

const model = 'hy4-flash';
const issueId = 'issue-11099';
const gatewayAgent = 'codex-gateway';
const directAgent = 'codex-direct';
const firstMarker = 'TAN11099_FIRST_OK';
const toolMarker = 'TAN11099_TOOL_OK';
const resumeMarker = 'TAN11099_RESUME_OK';
const mode = process.argv.includes('--http-only') ? 'http-only' : 'with-cli';
const wsProbe = process.argv.includes('--ws-probe');
const binary = process.env.CODEX_BINARY;
const baseDir = resolve('.data', 'tan-11099');
mkdirSync(baseDir, { recursive: true });
const dir = realpathSync(mkdtempSync(join(baseDir, 'run-')));
const databasePath = join(dir, 'isolated.db');
const masterKeyPath = join(dir, 'master.key');
const workspace = join(dir, 'cwd');
const otherWorkspace = join(dir, 'other-cwd');
const codexHome = join(dir, 'gateway-home');
for (const path of [workspace, otherWorkspace, codexHome]) mkdirSync(path);

// All three credentials are generated for this run and only accepted on loopback.
const gatewayToken = randomUUID();
const bearer = `sk-test-${randomUUID()}`;
const upstreamKey = `sk-test-${randomUUID()}`;
process.env.DAEX_RUNS_DIR = join(dir, 'runs');
// The adapter's version probe inherits process.env instead of the agent environment.
process.env.CODEX_HOME = join(dir, 'version-probe-home');
mkdirSync(process.env.CODEX_HOME);

const cliEnv = {
  CODEX_HOME: codexHome,
  OPENAI_API_KEY: '',
  OPENAI_BASE_URL: 'http://127.0.0.1:1/v1',
  HTTP_PROXY: 'http://127.0.0.1:1',
  HTTPS_PROXY: 'http://127.0.0.1:1',
  ALL_PROXY: 'http://127.0.0.1:1',
  NO_PROXY: '127.0.0.1,localhost',
};

const report = {
  mode,
  node: process.version,
  cli: null,
  upstream: 'controlled loopback Chat Completions SSE',
  results: [],
  responsesRequests: [],
  upstreamRequests: [],
};

async function check(name, run) {
  try {
    const detail = await run();
    report.results.push({ name, status: 'pass', detail });
    process.stdout.write(`PASS ${name}\n`);
    return true;
  } catch (error) {
    let detail = error.message;
    for (const secret of [gatewayToken, bearer, upstreamKey])
      detail = detail.replaceAll(secret, '[REDACTED]');
    report.results.push({ name, status: 'fail', detail });
    process.stdout.write(`FAIL ${name}: ${detail}\n`);
    return false;
  }
}

function skip(name, detail) {
  report.results.push({ name, status: 'skip', detail });
  process.stdout.write(`SKIP ${name}: ${detail}\n`);
}

function chatChunk(delta, finish = null) {
  return {
    id: 'cmpl-tan11099',
    created: 1700000000,
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
}

function writeChunk(res, delta, finish) {
  res.write(`data: ${JSON.stringify(chatChunk(delta, finish))}\n\n`);
}

const upstream = createServer((req, res) => {
  void (async () => {
    if (
      req.url !== '/v1/chat/completions' ||
      req.headers.authorization !== `Bearer ${upstreamKey}`
    ) {
      res.writeHead(401).end();
      return;
    }
    const body = JSON.parse(await new Response(req).text());
    const lastUser = body.messages.findLast((message) => message.role === 'user');
    const prompt = lastUser?.content;
    const toolOutput = body.messages.findLast((message) => message.role === 'tool');
    const trace = {
      phase: /^TAN11099_[A-Z_]+$/.test(prompt) ? prompt : 'unexpected-input',
      hasFirstTurn: body.messages.some((message) => message.content === 'TAN11099_TOOL'),
      toolResultMatched:
        toolOutput?.tool_call_id === 'call_tan11099' &&
        String(toolOutput.content).includes(toolMarker),
    };
    report.upstreamRequests.push(trace);
    res.on('close', () => {
      trace.closedBeforeEnd = !res.writableEnded;
    });
    res.writeHead(200, { 'content-type': 'text/event-stream' });

    if (prompt === 'TAN11099_CANCEL' || prompt === 'TAN11099_DROP') {
      writeChunk(res, { role: 'assistant', content: 'TAN11099_PARTIAL' });
      if (prompt === 'TAN11099_DROP') {
        await delay(100);
        res.destroy();
      }
      return;
    }

    const offered = body.tools?.find((tool) =>
      ['shell_command', 'exec_command'].includes(tool.function?.name),
    );
    if (prompt === 'TAN11099_TOOL' && offered && !toolOutput) {
      writeChunk(res, {
        tool_calls: [
          {
            index: 0,
            id: 'call_tan11099',
            type: 'function',
            function: {
              name: offered.function.name,
              arguments: JSON.stringify({
                [offered.function.name === 'exec_command' ? 'cmd' : 'command']:
                  `echo ${toolMarker}`,
              }),
            },
          },
        ],
      });
      writeChunk(res, {}, 'tool_calls');
    } else {
      const marker = prompt === 'TAN11099_RESUME' ? resumeMarker : firstMarker;
      writeChunk(res, { role: 'assistant', content: marker });
      writeChunk(res, {}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  })().catch(() => {
    res.destroy();
  });
});

function parseSse(text) {
  return text
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data: '))
    .map((line) => line.slice(6))
    .map((data) => (data === '[DONE]' ? data : JSON.parse(data)));
}

const env = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  AUTH_TOKEN: gatewayToken,
  ELECTRON_RUN_AS_NODE: '1',
  DAEX_CYCLE_LOOP: '0',
  DAEX_DB_PATH: databasePath,
  DAEX_MASTER_KEY_PATH: masterKeyPath,
  DAEX_ROUTING_PATH: join(dir, 'routing.json'),
  DAEX_ATTACHMENTS_DIR: join(dir, 'attachments'),
};
let handle;
let app;
const liveRuns = new Set();
let api;
let gatewayCredentialEnv;

async function waitFor(read, matches, label, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (matches(value)) return value;
    await delay(75);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function initWorkspace() {
  const commands = [
    ['init', '--template=', '-b', 'fixture'],
    [
      '-c',
      'user.name=TAN-11099 Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '-m',
      'Acceptance fixture',
    ],
  ];
  for (const args of commands) {
    const result = defaultGitRunner(args, workspace);
    assert.equal(result.status, 0, `Temporary Git fixture: ${result.stderr}`);
  }
}

function withLogFiles(label, run) {
  const output = join(dir, `${label}.stdout.log`);
  const stdout = openSync(output, 'wx');
  const stderr = openSync(join(dir, `${label}.stderr.log`), 'wx');
  try {
    return run(['ignore', stdout, stderr], output);
  } finally {
    closeSync(stdout);
    closeSync(stderr);
  }
}

async function probeAppServer({ direct = false } = {}) {
  const args = buildCodexAppServerArgs({ listen: 'ws://127.0.0.1:0' });
  const label = direct ? 'direct-app-server-ws' : 'gateway-app-server-ws';
  const childEnv = { ...process.env, ...cliEnv };
  if (direct) {
    childEnv.CODEX_HOME = process.env.CODEX_HOME;
    delete childEnv[gatewayCredentialEnv.gatewayToken];
    delete childEnv[gatewayCredentialEnv.bearer];
  }
  const { child, output } = withLogFiles(label, (stdio, output) => ({
    child: spawn(binary, args, { stdio, cwd: workspace, env: childEnv, windowsHide: true }),
    output,
  }));
  let launchError;
  child.once('error', (error) => {
    launchError = error;
  });
  let socket;
  let channel;
  try {
    const endpoint = await waitFor(
      () => {
        if (launchError) throw launchError;
        if (child.exitCode !== null)
          throw new Error(`App Server exited ${child.exitCode} before listening`);
        // The CLI prints its listener to stderr on some versions.
        const log =
          readFileSync(output, 'utf8') + readFileSync(join(dir, `${label}.stderr.log`), 'utf8');
        return log.match(/listening on: (ws:\/\/127\.0\.0\.1:\d+)/)?.[1];
      },
      Boolean,
      'Codex WebSocket control listener',
    );
    socket = new WebSocket(endpoint);
    await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
    const notifications = [];
    channel = new CodexAppServerChannel({
      write: (message) => socket.send(message.trimEnd()),
      onNotification: (message) => notifications.push(message),
      onServerRequest: (message) => codexAppServerApprovalResult(message.method, 'reject'),
      requestTimeoutMs: 5000,
    });
    socket.addEventListener('message', ({ data }) => channel.feed(`${data}\n`));
    socket.addEventListener('close', () => channel.close());
    await channel.request('initialize', { clientInfo: { name: 'daex-tan-11099', version: '1' } });
    channel.notify('initialized');
    const before = report.responsesRequests.length;
    const { result: started } = await channel.request(
      'thread/start',
      codexAppServerThreadStartParams({
        cwd: workspace,
        model: direct ? undefined : model,
        approval: 'never',
        sandbox: 'read-only',
      }),
    );
    const threadId = started.thread.id;
    if (direct) {
      assert.equal(started.modelProvider, 'openai');
      assert.equal(report.responsesRequests.length, before);
      return { args, modelProvider: started.modelProvider, threadId, responsesRequests: 0 };
    }
    const { result: turn } = await channel.request(
      'turn/start',
      codexAppServerTurnStartParams({
        threadId,
        prompt: 'TAN11099_WS_PROBE',
      }),
    );
    const turnId = turn.turn.id;
    const done = await waitFor(
      () =>
        notifications.find((message) =>
          isCodexAppServerTurnTerminal(message, { threadId, turnId }),
        ),
      Boolean,
      'Codex turn terminal',
      25_000,
    );
    const detail = {
      args,
      threadId,
      turnId,
      modelProvider: started.modelProvider,
      state: done.params.turn.status,
      responses: report.responsesRequests.slice(before),
      firstMarker: collectCodexAppServerTurnText(notifications, { threadId, turnId }).includes(
        firstMarker,
      ),
    };
    report.wsProbe = detail;
    assert.equal(detail.state, 'completed', JSON.stringify(detail));
    assert.equal(detail.firstMarker, true);
    assert.equal(detail.modelProvider, 'daex-gateway');
    assertCliResponses(detail.responses);
    return detail;
  } finally {
    channel?.close();
    socket?.close();
    child.kill();
  }
}

function assertCliResponses(requests) {
  assert.ok(requests.length > 0, 'CLI did not send a Responses request');
  for (const request of requests) {
    assert.equal(request.method, 'POST');
    assert.equal(request.tokenMatched, true);
    assert.equal(request.bearerMatched, true);
    assert.equal(request.stream, true);
    assert.equal(request.store, false);
    assert.deepEqual(request.toolTypes, ['function']);
  }
}

try {
  await new Promise((ready, reject) => {
    upstream.once('error', reject);
    upstream.listen(0, '127.0.0.1', ready);
  });
  const upstreamPort = upstream.address().port;
  handle = openDatabase(databasePath);
  migrateDatabase(handle);
  const vault = new SecretVault(handle, { masterKeyPath });
  vault.create({ provider: 'openai', label: 'TAN-11099 controlled upstream', secret: upstreamKey });
  new ProviderSettingsStore(handle).upsert('openai', {
    baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
    model,
    isDefault: true,
  });
  handle.db.insert(teams).values({ id: 'team-11099', name: 'TAN-11099', key: 'F01' }).run();
  handle.db
    .insert(issues)
    .values({
      id: issueId,
      identifier: 'F01-1',
      title: 'Codex wire acceptance',
      state: 'todo',
      priority: 'medium',
      creatorId: 'fixture',
      creatorType: 'user',
      teamId: 'team-11099',
    })
    .run();
  const adapterConfig = JSON.stringify({ codex: { transport: 'app-server' } });
  handle.db
    .insert(agents)
    .values([
      {
        id: gatewayAgent,
        name: gatewayAgent,
        adapterType: 'codex',
        platformId: 'codex',
        command: binary || 'codex',
        adapterConfig,
        modelRef: model,
        env: JSON.stringify(cliEnv),
      },
      {
        id: directAgent,
        name: directAgent,
        adapterType: 'codex',
        platformId: 'codex',
        adapterConfig,
      },
    ])
    .run();
  const bindings = new AgentConnectionService(handle);
  const currentThread = () =>
    bindings.list(gatewayAgent).find((binding) => binding.sessionKey === 'gateway')
      ?.upstreamSessionId;

  app = buildApp({ env });
  // Record shape and protocol outcomes. Do not retain raw prompts, headers, or stderr.
  const requestTraces = new WeakMap();
  app.addHook('preHandler', async (request, reply) => {
    if (request.url !== '/v1/responses') return;
    const body = request.body ?? {};
    const trace = {
      method: request.method,
      requestFields: Object.keys(body).sort(),
      inputTypes: Array.isArray(body.input)
        ? [...new Set(body.input.map((item) => item.type ?? 'unspecified'))]
        : typeof body.input,
      toolTypes: [...new Set((body.tools ?? []).map((tool) => tool.type))],
      tokenMatched: request.headers['x-daex-token'] === gatewayToken,
      bearerMatched: request.headers.authorization === `Bearer ${bearer}`,
      stream: body.stream === true,
      store: body.store ?? null,
    };
    report.responsesRequests.push(trace);
    requestTraces.set(request, trace);
    reply.raw.once('finish', () => {
      trace.status = reply.raw.statusCode;
    });
  });
  app.addHook('onSend', async (request, reply, payload) => {
    const trace = requestTraces.get(request);
    if (trace && reply.statusCode >= 400 && typeof payload === 'string') {
      const error = JSON.parse(payload).error;
      trace.error = { code: error?.code, param: error?.param, message: error?.message };
    }
    return payload;
  });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const writeRequest = (body) => ({
    method: 'POST',
    headers: { 'x-daex-token': gatewayToken, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  api = async (path, expected, body) => {
    const response = await fetch(`${origin}${path}`, {
      ...(body === undefined ? { headers: { 'x-daex-token': gatewayToken } } : writeRequest(body)),
      signal: AbortSignal.timeout(10_000),
    });
    const value = await response.json();
    assert.equal(response.status, expected, `${path}: ${value.error?.code ?? response.status}`);
    return value;
  };
  const postResponses = (input, extra = {}, signal = AbortSignal.timeout(10_000)) =>
    fetch(`${origin}/v1/responses`, {
      ...writeRequest({ model, input, stream: true, store: false, ...extra }),
      signal,
    });
  const profile = (id) => api(`/api/agents/${id}/codex-profile`, 200);
  const gatewayAppServer = (await profile(gatewayAgent)).appServer;
  const advertisedGateway = gatewayAppServer.gatewayProfile;
  assert.equal(advertisedGateway.modelProvider, 'daex-gateway');
  assert.deepEqual(advertisedGateway.supportedToolTypes, ['function']);
  assert.equal(advertisedGateway.configPath, '$CODEX_HOME/config.toml');
  const baseUrlLines = advertisedGateway.toml
    .split(/\r?\n/)
    .filter((line) => /^\s*base_url\s*=/.test(line));
  assert.ok(
    baseUrlLines.length === 1 && baseUrlLines[0] === `base_url = "${origin}/v1"`,
    'Advertised model base URL must match the isolated HTTP listener',
  );
  gatewayCredentialEnv = advertisedGateway.credentialEnv;
  assert.deepEqual(gatewayCredentialEnv, {
    gatewayToken: 'DAEX_GATEWAY_TOKEN',
    bearer: 'DAEX_GATEWAY_BEARER',
  });
  process.env[gatewayCredentialEnv.gatewayToken] = gatewayToken;
  process.env[gatewayCredentialEnv.bearer] = bearer;
  const config = 'approval_policy = "never"\nsandbox_mode = "read-only"\n' + advertisedGateway.toml;
  writeFileSync(join(codexHome, 'config.toml'), config, { flag: 'wx' });

  await check('HTTP/SSE first turn', async () => {
    const response = await postResponses('TAN11099_HTTP');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/);
    const contract = response.headers.get('x-daex-responses-contract');
    assert.equal(contract, 'responses-v1-daxe-tan-11043');
    const events = parseSse(await response.text());
    const completed = events.find((event) => event.type === 'response.completed');
    assert.equal(completed?.response.store, false);
    assert.ok(JSON.stringify(completed.response.output).includes(firstMarker));
    assert.equal(events.at(-1), '[DONE]');
    return {
      status: response.status,
      contract,
      events: events.map((event) => event.type ?? event),
    };
  });

  await check('HTTP/SSE function call and tool result replay', async () => {
    const tools = [{ type: 'function', name: 'shell_command', parameters: { type: 'object' } }];
    const input = [{ type: 'message', role: 'user', content: 'TAN11099_TOOL' }];
    const first = await postResponses(input, { tools });
    assert.equal(first.status, 200);
    const events = parseSse(await first.text());
    const completed = events.find((event) => event.type === 'response.completed');
    const call = completed?.response.output.find((item) => item.type === 'function_call');
    assert.equal(call?.call_id, 'call_tan11099');
    assert.ok(events.some((event) => event.type === 'response.function_call_arguments.delta'));
    const second = await postResponses(
      [
        ...input,
        {
          type: 'function_call',
          name: call.name,
          arguments: call.arguments,
          call_id: call.call_id,
        },
        { type: 'function_call_output', call_id: call.call_id, output: toolMarker },
      ],
      { tools },
    );
    assert.equal(second.status, 200);
    const secondEvents = parseSse(await second.text());
    assert.ok(
      secondEvents.some(
        (event) =>
          event.type === 'response.completed' &&
          JSON.stringify(event.response.output).includes(firstMarker),
      ),
    );
    assert.equal(report.upstreamRequests.at(-1)?.toolResultMatched, true);
    return { status: [first.status, second.status], callId: call.call_id, toolResultMatched: true };
  });

  await check('HTTP/SSE broken upstream is diagnostic', async () => {
    const response = await postResponses('TAN11099_DROP');
    assert.equal(response.status, 200);
    const events = parseSse(await response.text());
    const failed = events.find((event) => event.type === 'response.failed');
    assert.ok(failed?.response.error?.message);
    assert.equal(
      events.some((event) => event.type === 'response.completed'),
      false,
    );
    return { status: response.status, error: failed.response.error };
  });

  await check('HTTP/SSE client abort closes upstream', async () => {
    const controller = new AbortController();
    const response = await postResponses(
      'TAN11099_CANCEL',
      {},
      AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
    );
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    assert.equal((await reader.read()).done, false);
    controller.abort();
    await waitFor(
      () => report.upstreamRequests.findLast((request) => request.phase === 'TAN11099_CANCEL'),
      (request) => request?.closedBeforeEnd,
      'upstream close',
    );
    return { upstreamClosedBeforeEnd: true };
  });

  await check('Default profile launch boundary', async () => {
    const before = report.responsesRequests.length;
    const direct = (await profile(directAgent)).appServer;
    assert.equal(direct.enabled, true);
    assert.deepEqual(direct.launch, { command: 'codex', args: buildCodexAppServerArgs() });
    assert.equal(direct.defaultProfile.login, 'cli-default');
    assert.equal(direct.defaultProfile.requiresLogin, true);
    assert.deepEqual(gatewayAppServer.launch.args, direct.launch.args);
    assert.equal(report.responsesRequests.length, before);
    return {
      args: direct.launch.args,
      defaultLogin: direct.defaultProfile.login,
      gatewayConfig: 'gateway-home/config.toml',
      gatewayConfigSource: 'GET /api/agents/:id/codex-profile → appServer.gatewayProfile.toml',
      gatewayToolTypes: advertisedGateway.supportedToolTypes,
    };
  });

  const cliReady =
    mode === 'with-cli' &&
    (await check('Installed Codex CLI', () => {
      assert.ok(
        binary && isAbsolute(binary),
        'Set CODEX_BINARY to the absolute path of a trusted local Codex executable',
      );
      report.cli = withLogFiles('version', (stdio, output) => {
        const version = spawnSync(binary, ['--version'], {
          stdio,
          timeout: 5000,
          windowsHide: true,
        });
        assert.equal(version.status, 0, version.error?.code ?? 'Codex version probe failed');
        const stdout = readFileSync(output, 'utf8').trim();
        assert.match(stdout, /^codex-cli [\w.+-]+$/);
        return stdout;
      });
      return report.cli;
    }));

  const runPath = `/api/issues/${issueId}/run`;
  const runBody = {
    agentId: gatewayAgent,
    repoPath: workspace,
    sessionKey: 'gateway',
    timeoutMs: 25_000,
  };
  const start = async (prompt, extra = {}) => {
    const run = await api(runPath, 202, { ...runBody, sessionMode: 'new', prompt, ...extra });
    liveRuns.add(run.id);
    return run.id;
  };
  const terminal = async (id) => {
    const run = await waitFor(
      () => api(`/api/runs/${id}`, 200),
      (state) => ['succeeded', 'failed', 'canceled'].includes(state.state),
      `run ${id}`,
      30_000,
    );
    liveRuns.delete(id);
    return run;
  };
  const readEvents = async (id) => (await api(`/api/runs/${id}/events`, 200)).events;
  const describeRun = (run, before) =>
    JSON.stringify({
      id: run.id,
      state: run.state,
      errorCode: run.errorCode,
      errorMessage: run.errorMessage,
      responses: report.responsesRequests.slice(before),
    });

  let firstPassed = false;
  const firstCliUpstreamRequest = report.upstreamRequests.length;
  if (cliReady) {
    firstPassed = await check('CLI App Server first turn through Daxe run', async () => {
      initWorkspace();
      const before = report.responsesRequests.length;
      const id = await start('TAN11099_TOOL');
      const run = await terminal(id);
      assert.ok(
        report.responsesRequests.length > before,
        `No Responses request; ${describeRun(run, before)}`,
      );
      assert.equal(run.state, 'succeeded', describeRun(run, before));
      assertCliResponses(report.responsesRequests.slice(before));
      assert.ok(currentThread(), 'C01 binding must store Codex threadId');
      assert.ok(JSON.stringify(await readEvents(id)).includes(firstMarker));
      return {
        id,
        threadId: currentThread(),
        httpRequests: report.responsesRequests.length - before,
      };
    });
  } else {
    skip(
      'CLI App Server first turn through Daxe run',
      'CLI lane disabled or executable unavailable',
    );
  }

  if (wsProbe && cliReady) {
    await check('CLI App Server WebSocket control, Responses HTTP first turn', () =>
      probeAppServer(),
    );
    await check('CLI isolated default provider thread startup', () =>
      probeAppServer({ direct: true }),
    );
  }

  if (firstPassed) {
    await check('CLI tool call and result replay', () => {
      assert.ok(
        report.upstreamRequests
          .slice(firstCliUpstreamRequest)
          .some((request) => request.toolResultMatched),
      );
      return { callId: 'call_tan11099', marker: toolMarker };
    });
    await check('CLI same cwd resumes original thread across processes', async () => {
      const threadId = currentThread();
      const before = report.responsesRequests.length;
      const id = await start('TAN11099_RESUME', { sessionMode: 'resume' });
      const run = await terminal(id);
      assert.equal(run.state, 'succeeded', describeRun(run, before));
      assertCliResponses(report.responsesRequests.slice(before));
      assert.equal(currentThread(), threadId);
      assert.ok(JSON.stringify(await readEvents(id)).includes(resumeMarker));
      assert.ok(
        report.upstreamRequests.findLast((request) => request.phase === 'TAN11099_RESUME')
          ?.hasFirstTurn,
      );
      return { id, threadId, historyReplayed: true };
    });
    await check('CLI run cancellation interrupts upstream', async () => {
      const before = report.upstreamRequests.length;
      const id = await start('TAN11099_CANCEL', { sessionKey: 'cancel' });
      const traces = () => report.upstreamRequests.slice(before);
      await waitFor(
        traces,
        (items) => items.some((request) => request.phase === 'TAN11099_CANCEL'),
        'CLI stream to open',
      );
      await api(`/api/runs/${id}/cancel`, 200, {});
      assert.equal((await terminal(id)).state, 'canceled');
      await waitFor(
        traces,
        (items) => items.some((request) => request.closedBeforeEnd),
        'CLI upstream close',
      );
      return { id, upstreamClosedBeforeEnd: true };
    });
  } else {
    for (const name of [
      'CLI tool call and result replay',
      'CLI same cwd resumes original thread across processes',
      'CLI run cancellation interrupts upstream',
    ]) {
      skip(name, 'Requires a successful first Daxe run over native App Server stdio');
    }
  }

  await check('Daxe blocks cross-cwd resume before model I/O', async () => {
    const before = report.responsesRequests.length;
    const originalThreadId = currentThread();
    const response = await fetch(`${origin}${runPath}`, {
      ...writeRequest({ ...runBody, repoPath: otherWorkspace, sessionMode: 'resume' }),
      signal: AbortSignal.timeout(10_000),
    });
    const value = await response.json();
    assert.ok([400, 404, 409].includes(response.status), `Unexpected HTTP ${response.status}`);
    assert.equal(value.error?.details?.kind, 'rebind-required');
    assert.equal(report.responsesRequests.length, before);
    assert.equal(currentThread(), originalThreadId);
    return {
      status: response.status,
      kind: value.error.details.kind,
      originalThreadObserved: Boolean(originalThreadId),
    };
  });
} catch (error) {
  await check('Fixture setup', () => {
    throw error;
  });
} finally {
  for (const id of liveRuns) {
    try {
      await api(`/api/runs/${id}/cancel`, 200, {});
    } catch {
      /* continue cleanup */
    }
  }
  upstream.closeAllConnections();
  upstream.close();
  await app?.close();
  if (handle) closeDatabase(handle);
  const totals = { pass: 0, fail: 0, skip: 0 };
  for (const entry of report.results) totals[entry.status]++;
  const path = join(dir, 'evidence.json');
  writeFileSync(path, `${JSON.stringify({ ...report, totals }, null, 2)}\n`, { flag: 'wx' });
  process.stdout.write(
    `${totals.pass} pass / ${totals.fail} fail / ${totals.skip} skip\n${path}\n`,
  );
  process.exitCode = totals.fail ? 1 : 0;
}
