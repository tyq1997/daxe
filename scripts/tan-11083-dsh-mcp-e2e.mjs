/**
 * TAN-11083：三平台首期 · DSH 真实模型调用 Daxe MCP 并回写测试事项。
 *
 * 运行：
 *   DAEX_TAN11083_KEY_PATH=C:/wb_auto/keys/deepseek.txt \
 *   DAEX_TAN11083_EVIDENCE_OUT=docs/acceptance/evidence/TAN-11083-dec05/evidence.json \
 *   node scripts/tan-11083-dsh-mcp-e2e.mjs
 *
 * 本脚本只做验收，不改动业务代码：
 *  1. 临时 SQLite + 回环 Daxe，建独立测试团队/事项/最小权限连接；
 *  2. 用 @daex/core 的 MCP 配置生成器为 DSH / WorkBuddy / Codex 生成配置；
 *  3. 让真实 deepseek-flash（Hy4 flash）从新会话发起 tools/call：
 *     读随机标记事项 -> 写同标记评论；用审计 / 评论 API / DSH 事件三方核对；
 *  4. 同一 --session-id 续接读回评论；协议层重传幂等；过期凭据与跨团队拒绝；
 *  5. 仅读取共享记忆状态，不伪造记忆写读。
 *
 * 模型 Key 只在子进程环境注入；令牌与 Key 不落盘、不进证据、不打印。
 * 若模型没有发起工具调用，脚本如实 FAIL，绝不用 SDK 调用冒充模型。
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp } from '../apps/server/src/app.ts';
import { closeDatabase, openDatabase } from '../apps/server/src/db/client.ts';
import { migrateDatabase } from '../apps/server/src/db/migrate.ts';
import { AuthService } from '../apps/server/src/modules/auth/service.ts';
import { seedDatabase } from '../apps/server/src/scripts/seed.ts';
import { listMcpAudit } from '../apps/server/src/modules/mcp-auth/audit.ts';
import { LOCAL_MCP_PATH } from '../apps/server/src/modules/local-mcp/routes.ts';

const KEY_PATH = process.env['DAEX_TAN11083_KEY_PATH'] ?? '';
const EVIDENCE_OUT = process.env['DAEX_TAN11083_EVIDENCE_OUT'] ?? '';
const DSH_BIN = process.env['DAEX_DSH_BIN'] ?? (process.platform === 'win32' ? 'dsh.cmd' : 'dsh');
const TIMEOUT_MS = Number(process.env['DAEX_TAN11083_TIMEOUT_MS'] ?? 180_000);
// 仅用于失败路径回归：注入合成 canary 模拟第二个平台把明文令牌写进配置。
// 该值不是真实凭据，正常验收不设置。
const INJECT_CANARY = process.env['DAEX_TAN11083_INJECT_CANARY'] ?? '';
const AUTH_SECRET = 'tan-11083-e2e-secret-0123456789';
const DASHBOARD_TOKEN = 'tan-11083-e2e-dashboard-token';
const PASSWORD = 'tan-11083-e2e-password-123';
const OWNER_EMAIL = 'tan-11083-owner@example.test';
const SUFFIX = randomBytes(5).toString('hex');
const TEAM_A = `team-t11083-a-${SUFFIX}`;
const TEAM_B = `team-t11083-b-${SUFFIX}`;
const PROJECT_A = `project-t11083-a-${SUFFIX}`;
const PROJECT_B = `project-t11083-b-${SUFFIX}`;
const ISSUE_A = `issue-t11083-a-${SUFFIX}`;
const ISSUE_B = `issue-t11083-b-${SUFFIX}`;
const TEAM_KEY = `F3${SUFFIX.slice(0, 4).toUpperCase()}`;
const IDENTIFIER_A = `${TEAM_KEY}-1`;
const IDENTIFIER_B = `${TEAM_KEY}-2`;
const MARKER = `TAN11083-${SUFFIX.toUpperCase()}`;
const WORK_DIR = mkdtempSync(join(tmpdir(), 'tan11083-dsh-'));
const DB_DIR = mkdtempSync(join(tmpdir(), 'tan11083-db-'));
const DB_PATH = join(DB_DIR, 'daex.db');

// 证据对象从构造起只有白名单字段：任何令牌、Key、配置正文都不写入。
// 运行期值通过独立局部变量传递（dshPatch / dshToken / ownerToken 等）。
const evidence = {
  task: 'TAN-11083',
  generatedAt: new Date().toISOString(),
  runtime: { node: process.version, platform: process.platform, dshBin: DSH_BIN },
  environment: {},
  isolation: {},
  configGenerator: {},
  real: {},
  simulated: {},
  unverified: [],
  error: null,
  result: 'RUNNING',
};

let app;
let handle;
let dshKey = '';
let dshPatch = '';
const clients = [];

// 只登记运行期真正出现过的机密，按整串替换；再兜底过滤常见明文令牌模式。
const secrets = new Set(INJECT_CANARY ? [INJECT_CANARY] : []);
const rememberSecret = (value) => {
  if (typeof value === 'string' && value.length >= 6) secrets.add(value);
};
const redact = (value) => {
  let text = typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
  for (const secret of secrets) {
    if (secret) text = text.split(secret).join('[REDACTED]');
  }
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk|daxe_mcp|daxe_agent)-[A-Za-z0-9._~+/=-]{8,}/gi, '[REDACTED]');
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const compact = (value, limit = 400) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text && text.length > limit ? `${text.slice(0, limit)}…(truncated)` : text;
};
// 任何进入证据或错误摘要的文本都先过筛，避免把原始响应体里的令牌带到落盘/打印。
const safeDetail = (value, limit = 400) => compact(redact(value), limit);

function createFixture() {
  handle = openDatabase(DB_PATH);
  migrateDatabase(handle);
  seedDatabase(handle);
  const now = new Date().toISOString();
  const sql = handle.sqlite;
  for (const [teamId, name, key] of [
    [TEAM_A, `T11083 A ${SUFFIX}`, TEAM_KEY],
    [TEAM_B, `T11083 B ${SUFFIX}`, `B${SUFFIX.slice(0, 3).toUpperCase()}`],
  ]) {
    sql.prepare(
      'INSERT INTO teams (id, name, key, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, 1)',
    ).run(teamId, name, key, now, now);
  }
  for (const [projectId, teamId, name] of [
    [PROJECT_A, TEAM_A, `T11083 project A ${SUFFIX}`],
    [PROJECT_B, TEAM_B, `T11083 project B ${SUFFIX}`],
  ]) {
    sql.prepare(
      `INSERT INTO projects (id, name, slug, state, created_at, updated_at, version)
       VALUES (?, ?, ?, 'planned', ?, ?, 1)`,
    ).run(projectId, name, projectId, now, now);
    sql.prepare(
      'INSERT INTO project_teams (project_id, team_id, is_primary, created_at) VALUES (?, ?, 1, ?)',
    ).run(projectId, teamId, now);
  }
  for (const [issueId, identifier, teamId, projectId, title] of [
    [ISSUE_A, IDENTIFIER_A, TEAM_A, PROJECT_A, `${MARKER} 模型 MCP 回写验收`],
    [ISSUE_B, IDENTIFIER_B, TEAM_B, PROJECT_B, `T11083 其它团队事项 ${SUFFIX}`],
  ]) {
    sql.prepare(
      `INSERT INTO issues (id, identifier, title, description, state, priority, creator_type, creator_id,
        team_id, project_id, created_at, updated_at, version)
       VALUES (?, ?, ?, ?, 'todo', 'medium', 'user', ?, ?, ?, ?, ?, 1)`,
    ).run(
      issueId, identifier, title, `验收标记 ${MARKER}`, 'user-t11083', teamId, projectId, now, now,
    );
  }
  const auth = new AuthService(handle, { secret: AUTH_SECRET });
  return { auth, now };
}

async function api(method, url, body, token) {
  const response = await fetch(`${evidence.environment.origin}${url}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      'x-daex-token': DASHBOARD_TOKEN,
      'x-daex-team': TEAM_A,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function rawCall(token, rpcId, name, args, idempotencyKey) {
  const params = { name, arguments: args };
  if (idempotencyKey) params['_meta'] = { idempotencyKey };
  const response = await fetch(`${evidence.environment.origin}${LOCAL_MCP_PATH}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method: 'tools/call', params }),
  });
  const text = await response.text();
  let envelope = {};
  try { envelope = JSON.parse(text); } catch { envelope = { raw: text.slice(0, 200) }; }
  const result = envelope.result ?? envelope.error ?? envelope;
  const content = Array.isArray(result?.content)
    ? result.content.map((item) => (item.type === 'text' ? item.text : '')).join('\n')
    : '';
  return { status: response.status, isError: Boolean(result?.isError), content, result };
}

async function connectMcp(token, label) {
  const client = new Client({ name: `tan-11083-${label}`, version: '1.0.0' });
  clients.push(client);
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${evidence.environment.origin}${LOCAL_MCP_PATH}`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
    { timeout: 10_000 },
  );
  return client;
}

async function callTool(client, name, args) {
  const response = await client.callTool({ name, arguments: args });
  const text = Array.isArray(response.content)
    ? response.content.map((item) => (item.type === 'text' ? item.text : '')).join('\n')
    : '';
  return { isError: Boolean(response.isError), text, preview: safeDetail(text, 240) };
}

function parseDshRun(stdout, stderr, exitCode) {
  const events = [];
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    if (!line.trim().startsWith('{')) continue;
    try { events.push(JSON.parse(line)); } catch { /* 非 JSON 行不参与判定 */ }
  }
  const sessionEvent = events.find((event) => event.type === 'session');
  const finalEvent = [...events].reverse().find((event) => event.type === 'final');
  return {
    exitCode,
    eventTypes: events.map((event) => event.type),
    sessionId: sessionEvent?.sessionId ?? null,
    cwd: sessionEvent?.cwd ?? null,
    reasonKind: finalEvent?.reason?.kind ?? null,
    finalText: typeof finalEvent?.text === 'string' ? safeDetail(finalEvent.text, 600) : null,
    toolCalls: events.filter((event) => event.type === 'tool_call').map((event) => ({
      callId: event.callId,
      name: event.tool,
      input: safeDetail(event.input, 1200),
    })),
    toolResults: events.filter((event) => event.type === 'tool_result').map((event) => ({
      callId: event.callId,
      status: event.status,
      result: safeDetail(event.result, 800),
    })),
    errors: events.filter((event) => event.type === 'error').map((event) => safeDetail(event.message, 300)),
    stderr: safeDetail(stderr, 500),
  };
}

/**
 * 必须异步启动：Daxe 回环服务与 harness 同一进程，spawnSync 会阻塞事件循环，
 * 导致 DSH MCP 握手超时（Version negotiation probe timed out）。
 */
function runDsh(prompt, sessionId, token) {
  const providerPatch = join(WORK_DIR, 'provider.yml');
  const mcpPatch = join(WORK_DIR, 'mcp.yml');
  writeFileSync(providerPatch, [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      deepseek-official-t11083:',
    '        apiKeyEnv: DEEPSEEK_API_KEY',
    '        api: openai-completions',
    '        baseURL: https://api.deepseek.com',
    '        models:',
    '          - id: deepseek-flash',
    '- id: agent-default-model',
    '  config:',
    '    provider: deepseek-official-t11083',
    '    model: deepseek-flash',
    '',
  ].join('\n'));
  assert.ok(dshPatch, 'DSH MCP 配置补丁未通过独立局部变量传递');
  writeFileSync(mcpPatch, dshPatch);
  const args = [
    '--patch', providerPatch,
    '--patch', mcpPatch,
    '--profile', 'headless',
    '--json',
    '--permission-mode', 'workspace-write',
    '--approval-policy', 'never',
    ...(sessionId ? ['--session-id', sessionId] : []),
    '-',
  ];
  return new Promise((resolve) => {
    const child = spawn(DSH_BIN, args, {
      cwd: WORK_DIR,
      env: { ...process.env, DEEPSEEK_API_KEY: dshKey, DAEX_MCP_TOKEN: token },
      shell: process.platform === 'win32',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === 'win32' && child.pid) {
        spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      } else {
        child.kill('SIGKILL');
      }
    }, TIMEOUT_MS);
    child.stdout?.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ ...parseDshRun(stdout, `${stderr}\nspawn error: ${error.message}`, null), command: args });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        ...parseDshRun(stdout, `${stderr}${timedOut ? `\n[timeout after ${TIMEOUT_MS}ms]` : ''}`, code),
        command: args,
      });
    });
    child.stdin?.end(`${prompt}\n`, 'utf8');
    child.stdin?.on('error', () => undefined);
  });
}

function assertToolCall(run, suffix, marker) {
  const matched = run.toolCalls.find((call) =>
    String(call.name ?? '').endsWith(suffix) && String(call.input ?? '').includes(marker));
  assert.ok(matched, `模型未发起 ${suffix} 工具调用：${safeDetail(run.toolCalls)}`);
  return matched;
}

async function main() {
  try {
  if (!KEY_PATH) throw new Error('DAEX_TAN11083_KEY_PATH 未设置：需要现有授权的 DSH 测试 Key 路径');
  dshKey = readFileSync(KEY_PATH, 'utf8').trim();
  assert.ok(dshKey, 'DSH 测试 Key 文件为空');
  rememberSecret(dshKey);

  const { auth } = createFixture();
  app = buildApp({
    dbHandle: handle,
    auth: { secret: AUTH_SECRET },
    env: {
      NODE_ENV: 'test', LOG_LEVEL: 'silent', AUTH_TOKEN: DASHBOARD_TOKEN,
      DAEX_DB_PATH: DB_PATH, DAEX_ENABLE_LOCAL_MCP: '1', DAEX_RATE_LIMIT: 'off',
      DAEX_MCP_REMOTE_ENABLED: '1', DAEX_CYCLE_LOOP: '0',
    },
  });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  evidence.environment.origin = origin;
  const dshVersion = spawnSync(DSH_BIN, ['--version'], {
    encoding: 'utf8', shell: process.platform === 'win32', timeout: 15_000,
  }).stdout?.trim() ?? '';
  evidence.environment = {
    ...evidence.environment,
    dshVersion,
    // 脚本实际声明的是 DSH 下游 provider/model；不要把它与交付会话的 WorkBuddy Hy4 flash 等同。
    dshDownstream: {
      provider: 'deepseek-official-t11083',
      baseURL: 'https://api.deepseek.com',
      api: 'openai-completions',
      model: 'deepseek-flash',
    },
    profile: 'headless',
    dshCwd: WORK_DIR,
    keyPath: KEY_PATH,
    note: 'Key 仅读入内存并注入 DSH 子进程；配置只引用环境变量名',
  };
  evidence.isolation = {
    teamA: TEAM_A, teamB: TEAM_B, projectA: PROJECT_A,
    issueA: { id: ISSUE_A, identifier: IDENTIFIER_A, title: `${MARKER} 模型 MCP 回写验收` },
    issueB: { id: ISSUE_B, identifier: IDENTIFIER_B },
    marker: MARKER,
  };

  await auth.syncCentralIdentity({ email: OWNER_EMAIL, password: PASSWORD, name: 'T11083 Owner', emailVerified: true });
  const login = await auth.login({ email: OWNER_EMAIL, password: PASSWORD });
  const ownerToken = login.tokens.accessToken;
  rememberSecret(ownerToken);
  const now = new Date().toISOString();
  handle.sqlite.prepare(
    'INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
  ).run(TEAM_A, login.user.id, 'owner', now, now);
  handle.sqlite.prepare(
    'INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
  ).run(TEAM_B, login.user.id, 'owner', now, now);

  const scopes = ['read', 'write'];
  // 令牌只保存在这个局部变量里；evidence.configGenerator 永远只有白名单字段。
  let dshToken = null;
  for (const platformId of ['deepseek-harness', 'workbuddy', 'codex']) {
    const response = await api('POST', '/api/mcp/connections', {
      name: `t11083-${platformId}`,
      platformId,
      mode: 'native',
      scopes,
      teamIds: [TEAM_A],
      projectIds: [PROJECT_A],
      binding: 'local',
      ttlSeconds: 900,
    }, ownerToken);
    assert.equal(response.status, 201, `${platformId}: ${safeDetail(response.body)}`);
    const client = response.body.connection?.client ?? {};
    const expectedFormat = {
      'deepseek-harness': 'dsh-patch-yaml', workbuddy: 'workbuddy-mcp-json', codex: 'codex-toml',
    }[platformId];
    assert.equal(client.format, expectedFormat, `${platformId} 配置格式不符`);
    assert.equal(response.body.connection?.endpoint, `${origin}/api/mcp`);
    rememberSecret(response.body.token);
    if (INJECT_CANARY && platformId === 'workbuddy') {
      // 合成 canary 回归：模拟第二个平台把明文令牌写进配置，触发断言失败。
      // 这里用的是合成值，不是任何真实凭据；上面失败消息已过 safeDetail 过滤。
      response.body.token = INJECT_CANARY;
      client.content = `token: ${INJECT_CANARY}\n${client.content}`;
    }
    // 白名单：只取以下固定字段，字符串统一经过脱敏筛选。
    evidence.configGenerator[platformId] = {
      endpoint: response.body.connection.endpoint,
      format: client.format,
      configPath: client.configPath,
      scopes: response.body.credential.scopes,
      teamIds: response.body.credential.teamIds,
      tokenInConfig: JSON.stringify(client).includes(response.body.token),
      contentPreview: safeDetail(client.content, 180),
    };
    assert.equal(evidence.configGenerator[platformId].tokenInConfig, false,
      `${platformId} 配置不得含明文令牌（issued token=${safeDetail(response.body.token, 60)}）`);
    if (platformId === 'deepseek-harness') {
      dshPatch = client.content;
      dshToken = response.body.token;
    }
  }
  assert.ok(dshToken, 'DSH 连接令牌未通过独立局部变量传递');

  // 1. 直接 MCP 核对：工具清单、跨团队拒绝、共享记忆 真实状态。
  const mcpClient = await connectMcp(dshToken, 'probe');
  const listed = await mcpClient.listTools();
  const toolNames = listed.tools.map((tool) => tool.name);
  for (const name of ['get_issue', 'add_comment', 'list_comments', 'get_memory_status']) {
    assert.ok(toolNames.includes(name), `缺少 MCP 工具 ${name}`);
  }
  const crossTeamProbe = await callTool(mcpClient, 'get_issue', { id: ISSUE_B });
  assert.equal(crossTeamProbe.isError, true, '跨团队事项必须被拒绝');
  const memoryProbe = await callTool(mcpClient, 'get_memory_status', {});
  evidence.real.toolDiscovery = {
    toolCount: toolNames.length,
    requiredTools: ['get_issue', 'add_comment', 'list_comments', 'get_memory_status'],
    crossTeamDenied: { isError: crossTeamProbe.isError, preview: crossTeamProbe.preview },
    memory: { isError: memoryProbe.isError, preview: memoryProbe.preview },
  };

  // 2. 真实模型首轮：读取标记事项 -> 写同标记评论。
  const firstPrompt = [
    '你必须使用已连接的 Daxe MCP 工具完成以下任务，不要只回答文字，也不要伪造工具结果。',
    `1) 调用 mcp__daxe__get_issue，参数 {"id":"${ISSUE_A}","teamId":"${TEAM_A}"}，读取事项详情。`,
    `2) 调用 mcp__daxe__add_comment，参数 {"issueId":"${ISSUE_A}","teamId":"${TEAM_A}","body":"模型 MCP 回写标记 ${MARKER}"}。`,
    `3) 最后仅回复：已完成 ${MARKER}。`,
    '若任何工具不可用或返回错误，请如实说明失败，不要声称完成。',
  ].join('\n');
  const first = await runDsh(firstPrompt, null, dshToken);
  evidence.real.firstTurn = first;
  assert.equal(first.exitCode, 0, `DSH 首轮退出码 ${first.exitCode}: ${first.stderr}`);
  assert.equal(first.reasonKind, 'completed', `DSH 首轮 reason=${first.reasonKind}`);
  assert.ok(first.sessionId, 'DSH 首轮没有 session 事件');
  // Windows 批处理启动器经 shell 返回 8.3 短路径（ADMINI~1），按目录名 + 绝对路径核对。
  assert.ok(first.cwd && basename(first.cwd) === basename(WORK_DIR),
    `DSH 首轮真实 cwd 与启动目录不一致：${first.cwd} vs ${WORK_DIR}`);
  evidence.environment.dshCwdShortPath = first.cwd;
  const readCall = assertToolCall(first, 'get_issue', ISSUE_A);
  const writeCall = assertToolCall(first, 'add_comment', MARKER);
  const writeResults = first.toolResults.filter((item) => item.callId === writeCall.callId);
  assert.ok(writeResults.length > 0, 'add_comment 缺少 tool_result');
  assert.ok(writeCall.input.includes(ISSUE_A), 'add_comment 没有写回同一事项');

  // 3. 三方交叉核对：Daxe 权限审计 + 评论 API + DSH 工具事件。
  await sleep(200);
  const audits = listMcpAudit(handle, { limit: 200 });
  const relevantAudits = audits.filter((entry) =>
    ['get_issue', 'add_comment'].includes(entry.tool) && entry.teamId === TEAM_A);
  const auditRead = relevantAudits.find((entry) => entry.tool === 'get_issue' && entry.outcome === 'allowed');
  const auditWrite = relevantAudits.find((entry) => entry.tool === 'add_comment' && entry.outcome === 'allowed');
  assert.ok(auditRead, 'Daxe 审计缺少 get_issue allowed');
  assert.ok(auditWrite, 'Daxe 审计缺少 add_comment allowed');
  const commentsApi = await api('GET', `/api/issues/${ISSUE_A}/comments`, undefined, ownerToken);
  assert.equal(commentsApi.status, 200, safeDetail(commentsApi.body));
  const commentItems = commentsApi.body?.items ?? [];
  const modelComments = commentItems.filter((comment) => String(comment.body ?? '').includes(MARKER));
  assert.equal(modelComments.length, 1, '评论 API 应恰好有一条带标记的模型评论');
  evidence.real.crossCheck = {
    sameIssue: {
      dshToolInputId: ISSUE_A,
      auditIdentifier: auditRead.detail?.identifier ?? null,
      commentIssueId: ISSUE_A,
    },
    audit: {
      read: { tool: auditRead.tool, outcome: auditRead.outcome, credentialId: auditRead.credentialId },
      write: { tool: auditWrite.tool, outcome: auditWrite.outcome, credentialId: auditWrite.credentialId },
    },
    commentsApi: {
      count: commentItems.length,
      matched: modelComments.length,
      commentId: modelComments[0]?.id ?? null,
      bodyPreview: safeDetail(modelComments[0]?.body ?? '', 200),
    },
    dshEvents: {
      readCallId: readCall.callId,
      writeCallId: writeCall.callId,
      writeStatus: writeResults[0]?.status ?? null,
    },
  };

  // 4. 协议层重传：同一 _meta.idempotencyKey 重放写入，结果复用且不重复落库。
  const replayBody = `${MARKER} replay-probe`;
  const replayKey = `t11083-replay-${SUFFIX}`;
  const replayArgs = { issueId: ISSUE_A, teamId: TEAM_A, body: replayBody };
  const replayFirst = await rawCall(dshToken, 9101, 'add_comment', replayArgs, replayKey);
  assert.equal(replayFirst.isError, false, safeDetail(replayFirst.content));
  const afterFirst = await api('GET', `/api/issues/${ISSUE_A}/comments`, undefined, ownerToken);
  const afterReplayCount = (afterFirst.body?.items ?? []).filter(
    (comment) => String(comment.body ?? '').includes(replayBody)).length;
  assert.equal(afterReplayCount, 1, '首次重传探针应写入一条评论');
  const replayAgain = await rawCall(dshToken, 9101, 'add_comment', replayArgs, replayKey);
  assert.equal(replayAgain.isError, false, safeDetail(replayAgain.content));
  const afterSecond = await api('GET', `/api/issues/${ISSUE_A}/comments`, undefined, ownerToken);
  const afterReplayAgainCount = (afterSecond.body?.items ?? []).filter(
    (comment) => String(comment.body ?? '').includes(replayBody)).length;
  assert.equal(afterReplayAgainCount, 1, '重传不应重复回写评论');
  const replayAudits = listMcpAudit(handle, { limit: 200 }).filter(
    (entry) => entry.outcome === 'allowed' && entry.detail?.replay === true);
  evidence.real.retransmission = {
    mode: 'SDK 原始 JSON-RPC 重传（带 _meta.idempotencyKey），不冒充模型调用',
    idempotencyKey: replayKey,
    commentCountAfterFirst: afterReplayCount,
    commentCountAfterRetransmit: afterReplayAgainCount,
    replayAuditEntries: replayAudits.length,
    resultIdsEqual: JSON.stringify(replayFirst.result?.content) === JSON.stringify(replayAgain.result?.content),
  };
  assert.ok(replayAudits.length > 0, '审计应记录 replay=true');
  evidence.simulated.retransmission = '协议层用 SDK 模拟重传；模型首轮 add_comment 只发起一次，不伪称模型重传';

  // 5. 过期凭据必须拒绝。
  const expired = await api('POST', '/api/mcp/credentials', {
    name: `t11083-expired-${SUFFIX}`, scopes: ['read'], teamIds: [TEAM_A],
    binding: 'local', ttlSeconds: 60,
  }, ownerToken);
  assert.equal(expired.status, 201, safeDetail(expired.body));
  rememberSecret(expired.body.token);
  handle.sqlite.prepare('UPDATE mcp_credentials SET expires_at = ? WHERE id = ?')
    .run('2000-01-01T00:00:00.000Z', expired.body.credential.id);
  const expiredProbe = await rawCall(expired.body.token, 9201, 'get_issue', { id: ISSUE_A });
  assert.equal(expiredProbe.status, 401, `过期凭据状态 ${expiredProbe.status}`);
  evidence.real.expiredCredential = {
    status: expiredProbe.status,
    code: JSON.parse(expiredProbe.content || '{}')?.code ?? null,
    preview: safeDetail(expiredProbe.content, 200),
  };

  // 6. 同一会话续接读回评论。
  const secondPrompt = [
    '继续使用同一个会话。',
    `请调用 mcp__daxe__list_comments，参数 {"issueId":"${ISSUE_A}","teamId":"${TEAM_A}"}，读取评论。`,
    `然后在最终回复中逐字输出包含 ${MARKER} 的那条评论正文，不要重新写入任何评论。`,
  ].join('\n');
  const second = await runDsh(secondPrompt, first.sessionId, dshToken);
  evidence.real.secondTurn = second;
  assert.equal(second.exitCode, 0, `DSH 续接退出码 ${second.exitCode}: ${second.stderr}`);
  assert.equal(second.reasonKind, 'completed', `DSH 续接 reason=${second.reasonKind}`);
  assert.equal(second.sessionId, first.sessionId, '续接必须保持同一 sessionId');
  const listCall = assertToolCall(second, 'list_comments', ISSUE_A);
  const readBackText = `${second.finalText ?? ''}\n${second.toolResults.map((item) => item.result).join('\n')}`;
  assert.ok(readBackText.includes(MARKER), '续接未读回带标记的评论');
  const oldCallIds = new Set([readCall.callId, writeCall.callId]);
  const resumedCallIds = second.toolCalls.map((call) => call.callId);
  assert.equal(resumedCallIds.some((id) => oldCallIds.has(id)), false, '续接不应重放上一轮 callId');
  evidence.real.readBack = {
    sessionId: second.sessionId,
    listCallId: listCall.callId,
    markerInFinal: String(second.finalText ?? '').includes(MARKER),
    markerInToolResult: second.toolResults.some((item) => String(item.result).includes(MARKER)),
    replayedOldCallIds: resumedCallIds.filter((id) => oldCallIds.has(id)),
  };

  // 7. 只检查记忆状态，不做记忆写读。
  const memoryStatus = JSON.parse(memoryProbe.text || '{}');
  evidence.unverified.push(
    `共享记忆 configured=${Boolean(memoryStatus.configured)}；此步骤未执行 save/search_team_memory`,
  );
  evidence.result = 'PASS';
  process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
} catch (error) {
  evidence.result = 'FAIL';
  evidence.error = safeDetail(error instanceof Error ? `${error.name}: ${error.message}` : String(error), 800);
  process.stderr.write(`TAN-11083 acceptance FAILED: ${evidence.error}\n`);
  process.exitCode = 1;
} finally {
  if (EVIDENCE_OUT) {
    mkdirSync(dirname(EVIDENCE_OUT), { recursive: true });
    writeFileSync(EVIDENCE_OUT, `${JSON.stringify(evidence, null, 2)}\n`);
  }
  for (const client of clients) await client.close().catch(() => undefined);
  if (app) await app.close().catch(() => undefined);
  if (handle) closeDatabase(handle);
  for (const dir of [WORK_DIR, DB_DIR]) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
  }
}

main().catch((error) => {
  process.stderr.write(`TAN-11083 harness crashed: ${safeDetail(error instanceof Error ? error.message : String(error), 800)}\n`);
  process.exitCode = 1;
});
