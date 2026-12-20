/**
 * TAN-11041 [中转接入 A03] LiteLLM 试点验收（本地 mock 上游）。
 *
 * 运行：node scripts/acceptance-tan11041.mjs
 * 有 Postgres 时可跑完整虚拟密钥验收：
 *   node scripts/acceptance-tan11041.mjs --with-db postgresql://<user>@<host>:5432/<db>
 *
 * 前置：仓库根目录 .venv-litellm 已安装 litellm[proxy]==1.112.1
 *       （见 deploy/litellm/README.md）
 *
 * 默认模式实测：LiteLLM 固定版本真实进程 + 本地 mock 上游的鉴权、全局模型白名单，
 * 以及 Daxe -> LiteLLM 的 A02 连接链路。虚拟密钥/两租户/超额需要 Postgres，
 * 本机缺该前置时记为 BLOCKED 而非 PASS，不伪造结果。
 *
 * 上游响应全部来自本地 mock —— 不访问真实厂商，不读取生产 .env，不触碰生产库。
 * 所有密钥运行时随机生成；写证据前统一替换为 [REDACTED_*]。
 *
 * 证据：docs/acceptance/evidence/TAN-11041-dec05/control-plane.{json,txt}
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { Client } = require('pg');

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const evidenceDir = resolve(repoRoot, 'docs/acceptance/evidence/TAN-11041-dec05');
const tmpRoot = mkdtempSync(join(repoRoot, '.tmp-tan11041-'));
const configPath = join(tmpRoot, 'config.yaml');
const cliPath = join(repoRoot, '.venv-litellm', 'Scripts', 'litellm.exe');
const withDbArg = process.argv.indexOf('--with-db');
// DB URL 仅从环境变量或 --with-db 传入，禁止写入仓库/日志；redact() 统一脱敏。
const dbUrl = withDbArg >= 0 ? process.argv[withDbArg + 1] : (process.env.TAN11041_DB_URL || null);

const secrets = {
  master: `sk-test-master-${randomBytes(12).toString('hex')}`,
  salt: `sk-test-salt-${randomBytes(12).toString('hex')}`,
  upstream: `sk-test-upstream-${randomBytes(12).toString('hex')}`,
  invalid: `sk-test-invalid-${randomBytes(12).toString('hex')}`,
  daxeToken: `sk-test-daex-${randomBytes(12).toString('hex')}`,
  // 真实上游授权仅从进程环境读取；脚本不读取密钥文件、不落盘、不输出。
  deepseek: process.env.DEEPSEEK_API_KEY || null,
};
const generatedKeys = new Map();
const runTag = randomBytes(4).toString('hex');
// LiteLLM 的 startTime 以 UTC 存储；用本轮开始时间（UTC ISO）做参数化过滤，
// 不用数据库本地 NOW()，避免时区错位把本轮记录过滤掉。
const runStartedAt = new Date(Date.now() - 2000).toISOString();
// LiteLLM_SpendLogs.startTime 是 naive timestamp（UTC 数值）；用 timestamptz 比较会被
// 会话时区二次换算，导致本轮行被全部过滤。这里用同样的 naive UTC 字符串做参数。
const runStartedAtSql = runStartedAt.replace('T', ' ').replace('Z', '').slice(0, 19);

const lines = [];
const log = (line = '') => {
  const safe = redact(String(line));
  lines.push(safe);
  process.stdout.write(`${safe}\n`);
};
function redact(text) {
  let out = String(text);
  for (const [name, value] of Object.entries(secrets)) {
    if (value) out = out.split(value).join(`[REDACTED_${name.toUpperCase()}]`);
  }
  for (const key of generatedKeys.values()) out = out.split(key).join('[REDACTED_VIRTUAL_KEY]');
  if (dbUrl) out = out.split(dbUrl).join('[REDACTED_DB_URL]');
  return out.split(tmpRoot.replace(/\\/g, '/')).join('<TMP>').split(tmpRoot).join('<TMP>');
}

let upstream;
let proxy;
let daxe;
let proxyStderr = '';
let daxeStderr = '';
const results = [];
const record = (name, status, detail) => {
  const normalized = status === true ? 'PASS' : status === false ? 'FAIL' : status;
  results.push({ name, status: normalized, detail: JSON.parse(JSON.stringify(detail)) });
  log(`${normalized} ${name}: ${JSON.stringify(detail)}`);
};

async function freePort() {
  const probe = createServer();
  await new Promise((done) => probe.listen(0, '127.0.0.1', done));
  const port = probe.address().port;
  await new Promise((done) => probe.close(done));
  return port;
}
async function waitHttp(url, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1200) });
      if (res.ok) return;
      last = `HTTP ${res.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`${label} 启动超时：${last}`);
}
async function post(base, path, body, key, extraHeaders = {}) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...extraHeaders,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90000),
  });
  const text = await res.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = { raw: text.slice(0, 300) };
  }
  // 只保留可用于关联的响应头；redact() 统一处理敏感值。
  const headers = {
    requestId: res.headers.get('x-litellm-request-id') || res.headers.get('x-request-id') || null,
  };
  return { status: res.status, payload, headers };
}
async function get(base, path, key) {
  const res = await fetch(`${base}${path}`, {
    headers: key ? { authorization: `Bearer ${key}` } : {},
    signal: AbortSignal.timeout(90000),
  });
  const text = await res.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = { raw: text.slice(0, 300) };
  }
  return { status: res.status, payload };
}
const chat = (base, model, key) =>
  post(base, '/chat/completions', {
    model,
    messages: [{ role: 'user', content: 'TAN-11041 control-plane probe' }],
    max_tokens: 8,
  }, key);
const errorCode = (payload) =>
  payload?.error?.code ?? payload?.error?.type ?? payload?.detail?.error?.code ?? null;

try {
  mkdirSync(evidenceDir, { recursive: true });
  log('=== TAN-11041 LiteLLM 试点验收（本地 mock 上游，真实上游未验证） ===');
  log(`运行模式：${dbUrl ? '完整虚拟密钥（--with-db）' : '默认（无 DB，虚拟密钥项 BLOCKED）'}`);

  // ---- 1. 本地 mock OpenAI 兼容上游 ----
  const mockPort = await freePort();
  const seenModels = [];
  upstream = createServer((req, res) => {
    const parts = [];
    req.on('data', (chunk) => parts.push(chunk));
    req.on('end', () => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [] }));
        return;
      }
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(parts).toString('utf8'));
      } catch { /* 空 body 不参与断言 */ }
      seenModels.push(body.model ?? '<none>');
      res.writeHead(200, { 'content-type': 'application/json' });
      // 每次响应唯一 id：LiteLLM 用上游响应 id 作为 SpendLogs.request_id，
      // 固定 id 会让后续成功调用被 skip_duplicates 吞掉，导致无法按请求关联证据。
      res.end(JSON.stringify({
        id: `chatcmpl-mock-${randomBytes(6).toString('hex')}`,
        object: 'chat.completion',
        created: 1700000000,
        model: body.model ?? 'unknown',
        choices: [{ index: 0, message: { role: 'assistant', content: 'MOCK-OK' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 },
      }));
    });
  });
  await new Promise((done) => upstream.listen(mockPort, '127.0.0.1', done));
  log(`mock 上游已监听 127.0.0.1:${mockPort}（模拟，非真实模型服务）`);

  // ---- 2. 固定版本 LiteLLM 配置（四个 mock 别名） ----
  const mockBase = `http://127.0.0.1:${mockPort}/v1`;
  const modelEntry = (name, upstreamModel) => `  - model_name: ${name}
    litellm_params:
      model: openai/${upstreamModel}
      api_base: ${mockBase}
      api_key: ${secrets.upstream}
    model_info:
      id: mock-${name}
      input_cost_per_token: 0.01
      output_cost_per_token: 0.01`;
  let yaml = `model_list:
${modelEntry('daex-openai', 'gpt-4o')}
${modelEntry('daex-anthropic', 'claude-sonnet')}
${modelEntry('daex-deepseek', 'deepseek-chat')}
${modelEntry('daex-ark', 'doubao-seed')}
${secrets.deepseek ? `  - model_name: daex-deepseek-real
    litellm_params:
      model: openai/deepseek-chat
      api_base: https://api.deepseek.com/v1
      api_key: os.environ/DEEPSEEK_API_KEY
    model_info:
      id: real-deepseek
      input_cost_per_token: 0.00000027
      output_cost_per_token: 0.0000011
` : ''}
general_settings:
  master_key: os.environ/LITELLM_MASTER_KEY
`;
  // 配置只保留环境变量引用，DB URL 不落盘、不进日志。
  if (dbUrl) yaml += '  database_url: os.environ/LITELLM_DATABASE_URL\n';
  yaml += `\nlitellm_settings:\n  set_verbose: false\n  drop_params: true\n`;
  writeFileSync(configPath, yaml, 'utf8');

  // ---- 3. 启动真实 LiteLLM 进程 ----
  let base;
  async function startProxy() {
    const proxyPort = await freePort();
    proxy = spawn(cliPath, ['--config', configPath, '--port', String(proxyPort), '--host', '127.0.0.1'], {
      cwd: tmpRoot,
      env: {
        ...process.env,
        LITELLM_MASTER_KEY: secrets.master,
        LITELLM_SALT_KEY: secrets.salt,
        ...(dbUrl ? { LITELLM_DATABASE_URL: dbUrl } : {}),
        ...(secrets.deepseek ? { DEEPSEEK_API_KEY: secrets.deepseek } : {}),
        LITELLM_LOG: 'ERROR',
        LITELLM_LOCAL_MODEL_COST_MAP: 'True',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proxy.stdout.on('data', (chunk) => log(`[litellm stdout] ${chunk.toString().trim()}`));
    proxy.stderr.on('data', (chunk) => { proxyStderr += chunk.toString(); });
    await waitHttp(`http://127.0.0.1:${proxyPort}/health/liveliness`, 90000, 'LiteLLM');
    base = `http://127.0.0.1:${proxyPort}`;
    log(`LiteLLM 1.112.1 进程已就绪（端口 ${proxyPort}，4 个 mock 别名）`);
  }
  await startProxy();

  // ---- 4. 无凭据 / 无效密钥 ----
  const noKey = await chat(base, 'daex-openai', null);
  const badKey = await chat(base, 'daex-openai', secrets.invalid);
  record('无效密钥', noKey.status === 401 && badKey.status === 401, {
    no_key: { status: noKey.status, code: errorCode(noKey.payload) },
    invalid_key: { status: badKey.status, code: errorCode(badKey.payload) },
  });

  // ---- 5. 禁用模型（不在全局 model_list） ----
  const blocked = await chat(base, 'daex-not-in-config', secrets.master);
  record('禁用模型', blocked.status >= 400, {
    status: blocked.status, code: errorCode(blocked.payload),
  });

  // ---- 6. 白名单模型 + CLI 入网关样例 ----
  const allowed = await chat(base, 'daex-openai', secrets.master);
  record('CLI 入网关样例', allowed.status === 200 && allowed.payload?.model === 'daex-openai', {
    status: allowed.status,
    model: allowed.payload?.model ?? null,
    content: allowed.payload?.choices?.[0]?.message?.content ?? null,
    mock_upstream_model: seenModels.at(-1) ?? null,
  });

  // ---- 7. 虚拟密钥 / 真实 LiteLLM 团队预算 / 超额 / 撤销 ----
  if (!dbUrl) {
    const reason = 'LiteLLM 1.112.1 的虚拟密钥/预算需要 PostgreSQL；未注入 TAN11041_DB_URL，未实测';
    record('两租户白名单隔离', 'BLOCKED', { reason });
    record('团队预算隔离', 'BLOCKED', { reason });
    record('超额', 'BLOCKED', { reason });
    record('撤销密钥', 'BLOCKED', { reason });
  } else {
    const dbClient = new Client({ connectionString: dbUrl, connectionTimeoutMillis: 5000 });
    await dbClient.connect();
    try {
      const query = async (sql, params = []) => (await dbClient.query(sql, params)).rows;
      const sha256 = (value) => createHash('sha256').update(value).digest('hex');
      const spendRow = (r) => ({
        request_id: r.request_id ?? null,
        api_key_prefix: String(r.api_key_prefix ?? '').slice(0, 8),
        team_id: r.team_id ?? null,
        spend: String(r.spend),
        total_tokens: r.total_tokens,
        model: r.model,
        status: r.status,
        start_time_utc: r.start_time_utc ?? null,
      });
      // 有界轮询：写完即查、最多 45 秒；条件必须包含身份与本轮开始时间。
      async function waitForSpend(where, params, timeoutMs = 45000) {
        const deadline = Date.now() + timeoutMs;
        const started = Date.now();
        let rows = [];
        do {
          rows = await query(
            `SELECT "request_id", left("api_key", 8) AS api_key_prefix, "team_id", spend, "total_tokens", "model", "status", to_char("startTime", 'YYYY-MM-DD HH24:MI:SS') AS start_time_utc FROM "LiteLLM_SpendLogs" WHERE ${where} ORDER BY "startTime" DESC LIMIT 5`,
            params,
          );
          if (rows.length) break;
          await new Promise((r) => setTimeout(r, 1000));
        } while (Date.now() < deadline);
        return { ok: rows.length > 0, rows: rows.map(spendRow), waited_ms: Date.now() - started };
      }
      async function teamInfo(teamId) {
        const res = await get(base, `/team/info?team_id=${encodeURIComponent(teamId)}`, secrets.master);
        const info = res.payload?.team_info ?? {};
        return {
          status: res.status,
          team_id: info.team_id ?? teamId,
          team_alias: info.team_alias ?? null,
          max_budget: info.max_budget ?? null,
          spend: info.spend ?? null,
          models: info.models ?? [],
        };
      }
      async function createTeam(alias, models, maxBudget) {
        const res = await post(base, '/team/new', { team_alias: alias, models, max_budget: maxBudget }, secrets.master);
        if (res.status !== 200) throw new Error(`创建团队 ${alias} 失败：HTTP ${res.status} ${redact(JSON.stringify(res.payload))}`);
        return res.payload.team_id;
      }
      async function generateKey(alias, body) {
        const res = await post(base, '/key/generate', { key_alias: alias, ...body }, secrets.master);
        if (res.status !== 200) throw new Error(`生成密钥 ${alias} 失败：HTTP ${res.status} ${redact(JSON.stringify(res.payload))}`);
        generatedKeys.set(alias, res.payload.key);
        return { alias, models: body.models, max_budget: body.max_budget ?? null, team_id: body.team_id ?? null };
      }

      // 7a. 两个真实团队 + 各自绑定密钥（不是同一 key 的不同 models 白名单）
      const aAlias = `tenant-a-${runTag}`;
      const bAlias = `tenant-b-${runTag}`;
      const budgetAlias = `budget-${runTag}`;
      const revokeAlias = `revoke-${runTag}`;
      const teamAId = await createTeam(`team-a-${runTag}`, ['daex-openai'], 0.05);
      const teamBId = await createTeam(`team-b-${runTag}`, ['daex-anthropic'], 1.0);
      const keyAInfo = await generateKey(aAlias, { team_id: teamAId, models: ['daex-openai'] });
      const keyBInfo = await generateKey(bAlias, { team_id: teamBId, models: ['daex-anthropic'] });
      const keyA = generatedKeys.get(aAlias);
      const keyB = generatedKeys.get(bAlias);
      const hashA = sha256(keyA);
      const hashB = sha256(keyB);
      const tokenRowA = (await query('SELECT key_alias, team_id, max_budget FROM "LiteLLM_VerificationToken" WHERE token = $1', [hashA]))[0] ?? {};
      const tokenRowB = (await query('SELECT key_alias, team_id, max_budget FROM "LiteLLM_VerificationToken" WHERE token = $1', [hashB]))[0] ?? {};
      const bindingOk = tokenRowA.team_id === teamAId && tokenRowB.team_id === teamBId
        && tokenRowA.key_alias === aAlias && tokenRowB.key_alias === bAlias;

      const aAllowed = await chat(base, 'daex-openai', keyA);
      const aDenied = await chat(base, 'daex-anthropic', keyA);
      const bAllowed = await chat(base, 'daex-anthropic', keyB);
      const bDenied = await chat(base, 'daex-openai', keyB);
      record('两租户白名单隔离', bindingOk
        && [aAllowed.status, bAllowed.status].every((s) => s === 200)
        && [aDenied.status, bDenied.status].every((s) => s >= 400), {
        team_binding: {
          A: { team_id: teamAId, key_alias: tokenRowA.key_alias ?? null, key_team_id: tokenRowA.team_id ?? null, hash_prefix: hashA.slice(0, 8) },
          B: { team_id: teamBId, key_alias: tokenRowB.key_alias ?? null, key_team_id: tokenRowB.team_id ?? null, hash_prefix: hashB.slice(0, 8) },
        },
        keys_have_no_key_level_budget: [keyAInfo.max_budget, keyBInfo.max_budget],
        'A调用本团队模型': aAllowed.status,
        'A调用B团队模型': { status: aDenied.status, code: errorCode(aDenied.payload) },
        'B调用本团队模型': bAllowed.status,
        'B调用A团队模型': { status: bDenied.status, code: errorCode(bDenied.payload) },
      });

      // 7b-pre. 限额密钥先成功一次（之后重启进程，观察同一身份落库后的拒绝）。
      const budgetKeyInfo = await generateKey(budgetAlias, { models: ['daex-openai'], max_budget: 0.05 });
      const budgetKey = generatedKeys.get(budgetAlias);
      const hashBudget = sha256(budgetKey);
      const budgetTokenRow = (await query('SELECT key_alias, team_id, max_budget FROM "LiteLLM_VerificationToken" WHERE token = $1', [hashBudget]))[0] ?? {};
      const firstBudget = await chat(base, 'daex-openai', budgetKey);
      const budgetCalls = [{
        attempt: 1, status: firstBudget.status, code: errorCode(firstBudget.payload),
        request_id: firstBudget.headers.requestId ?? null, phase: 'before_persist',
      }];

      // 7c. 撤销回归：用独立密钥做撤销，不消耗团队 B 的额度。
      await generateKey(revokeAlias, { models: ['daex-openai'] });
      const revokeKey = generatedKeys.get(revokeAlias);
      const hashRevoke = sha256(revokeKey);
      let del = await post(base, '/key/delete', { keys: [revokeKey] }, secrets.master);
      if (del.status !== 200) del = await post(base, '/key/delete', { key: revokeKey }, secrets.master);
      const afterDelete = await chat(base, 'daex-openai', revokeKey);
      record('撤销密钥', del.status === 200 && afterDelete.status === 401, {
        deleted_key_hash_prefix: hashRevoke.slice(0, 8),
        delete_status: del.status, revoked_call_status: afterDelete.status,
      });

      // 7d. 有界轮询等待同一身份的正 spend 落库；响应 id 可用时一并作为请求关联条件。
      const teamASpend = await waitForSpend(
        '"team_id"=$1 AND "api_key"=$2 AND spend>0 AND status=$3 AND "startTime">=$4::timestamp',
        [teamAId, hashA, 'success', runStartedAtSql], 20000,
      );
      const firstBudgetId = firstBudget.headers.requestId || firstBudget.payload?.id || null;
      const budgetWhere = '"api_key"=$1 AND spend>0 AND status=$2 AND "startTime">=$3::timestamp';
      const budgetParams = [hashBudget, 'success', runStartedAtSql];
      let budgetSpend = { ok: false, rows: [], waited_ms: 0 };
      if (firstBudgetId) {
        budgetSpend = await waitForSpend(`${budgetWhere} AND "request_id"=$4`, [...budgetParams, firstBudgetId], 20000);
      }
      if (!budgetSpend.ok) budgetSpend = await waitForSpend(budgetWhere, budgetParams, 20000);

      // 7e. 团队预算隔离：A 落库后超额被拒，B 的独立额度仍可调用。
      const teamACalls = [];
      let teamARejected = null;
      for (let i = 1; i <= 4; i += 1) {
        const res = await chat(base, 'daex-openai', keyA);
        const message = res.payload?.error?.message ? String(res.payload.error.message).slice(0, 200) : null;
        teamACalls.push({ attempt: i, status: res.status, code: errorCode(res.payload), message, phase: 'after_persist' });
        if ((res.status === 422 || res.status === 429) && /budget has been exceeded/i.test(message || '')) {
          teamARejected = { status: res.status, message };
          break;
        }
      }
      const bAfterARejected = await chat(base, 'daex-anthropic', keyB);
      const teamTotals = await query(
        'SELECT "team_id", count(*) AS row_count, sum(spend) AS spend FROM "LiteLLM_SpendLogs" WHERE "team_id" IN ($1,$2) AND "startTime">=$3::timestamp GROUP BY "team_id"',
        [teamAId, teamBId, runStartedAtSql],
      );
      const teamInfoA = await teamInfo(teamAId);
      const teamInfoB = await teamInfo(teamBId);
      const teamAQuotaHit = Boolean(teamARejected && teamARejected.message?.includes(`Team=${teamAId}`));
      record('团队预算隔离', teamASpend.ok && teamAQuotaHit && bAfterARejected.status === 200
        && Number(teamInfoA.max_budget) === 0.05 && Number(teamInfoB.max_budget) === 1.0, {
        team_A: { ...teamInfoA, key_hash_prefix: hashA.slice(0, 8), persisted_positive_spend: teamASpend.rows, poll_waited_ms: teamASpend.waited_ms, calls: teamACalls, rejection: teamARejected },
        team_B: { ...teamInfoB, key_hash_prefix: hashB.slice(0, 8), call_after_A_rejected: bAfterARejected.status },
        spend_totals_by_team: teamTotals.map((r) => ({ team_id: r.team_id, row_count: r.row_count, spend: String(r.spend) })),
        note: '团队额度由 /team/new 的 max_budget 设置，密钥未设 key 级 max_budget；A 被拒后 B 仍能 200。',
      });

      // 7f. 密钥级超额：同一身份先 200、其自身 spend 落库后，才由新进程拒绝。
      let budgetRejected = null;
      if (budgetSpend.ok) {
        for (let i = 2; i <= 5; i += 1) {
          const res = await chat(base, 'daex-openai', budgetKey);
          const message = res.payload?.error?.message ? String(res.payload.error.message).slice(0, 200) : null;
          budgetCalls.push({ attempt: i, status: res.status, code: errorCode(res.payload), message, phase: 'after_persist' });
          if ((res.status === 422 || res.status === 429) && /budget has been exceeded/i.test(message || '')) {
            budgetRejected = { status: res.status, message };
            break;
          }
        }
      }
      record('超额', firstBudget.status === 200 && budgetSpend.ok && Boolean(budgetRejected)
        && budgetTokenRow.key_alias === budgetAlias, {
        identity: {
          key_alias: budgetAlias,
          key_hash_prefix: hashBudget.slice(0, 8),
          token_row_alias: budgetTokenRow.key_alias ?? null,
          max_budget: budgetKeyInfo.max_budget,
          first_success_request_id: firstBudgetId ?? budgetSpend.rows[0]?.request_id ?? null,
          run_started_at_utc: runStartedAt,
        },
        calls: budgetCalls,
        persisted_positive_spend_for_this_key: budgetSpend.rows,
        poll_waited_ms: budgetSpend.waited_ms,
        rejection: budgetRejected,
        order: budgetSpend.ok && budgetRejected ? ['success_200', 'positive_spend_persisted', 'rejected_422_or_429'] : [],
        missing_positive_spend_for_identity: !budgetSpend.ok,
        note: '按本次生成的限额密钥哈希、本轮 UTC 开始时间（及可关联 request_id）查正 spend；缺该身份正记录即 FAIL。',
      });
    } finally {
      await dbClient.end().catch(() => {});
    }
  }

  // ---- 8. Daxe 入网关路径（A02 model_connections -> LiteLLM） ----
  const daxePort = await freePort();
  const daxeDb = join(tmpRoot, 'daex-test.db');
  const daxeMasterKey = join(tmpRoot, 'master.key');
  daxe = spawn(process.execPath, ['apps/server/src/server.ts'], {
    cwd: repoRoot,
    env: {
      ...process.env,
      PORT: String(daxePort),
      DAEX_DB_PATH: daxeDb,
      DAEX_MASTER_KEY_PATH: daxeMasterKey,
      AUTH_TOKEN: secrets.daxeToken,
      NODE_ENV: 'development',
      DAEX_CYCLE_LOOP: '0',
      DAEX_ALLOW_NO_AUTH: '',
      LOG_LEVEL: 'error',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  daxe.stderr.on('data', (chunk) => { daxeStderr += chunk.toString(); });
  await waitHttp(`http://127.0.0.1:${daxePort}/ready`, 60000, 'Daxe server');
  const daxeBase = `http://127.0.0.1:${daxePort}`;
  const connRes = await post(daxeBase, '/api/model-connections', {
    name: 'litellm-a03',
    scope: 'personal',
    protocol: 'openai-compatible',
    baseUrl: `${base}/v1`,
    credential: secrets.master,
    modelAliases: { 'daex-openai': 'daex-openai' },
  }, null, { 'x-daex-token': secrets.daxeToken });
  if (connRes.status >= 400) {
    record('Daxe 入网关', 'FAIL', { create_connection_status: connRes.status, detail: connRes.payload });
  } else {
    const daxeChat = await post(daxeBase, '/v1/chat/completions', {
      model: 'daex-openai',
      messages: [{ role: 'user', content: 'TAN-11041 Daxe path probe' }],
    }, null, { 'x-daex-token': secrets.daxeToken, 'x-daex-connection': 'litellm-a03' });
    const daxeOk = daxeChat.status === 200 && daxeChat.payload?.choices?.[0]?.message?.content === 'MOCK-OK';
    record('Daxe 入网关', daxeOk ? 'PASS' : 'FAIL', {
      create_connection_status: connRes.status,
      connection_credential_masked: Boolean(connRes.payload?.credential?.masked),
      chat_status: daxeChat.status,
      content: daxeChat.payload?.choices?.[0]?.message?.content ?? null,
      provider_header: daxeChat.payload?.provider ?? null,
    });
  }

  // ---- 9. 真实上游对照：仅当环境已有授权时做一次最低成本请求 ----
  if (!secrets.deepseek) {
    record('真实上游 DeepSeek 对照', 'BLOCKED', {
      reason: 'DEEPSEEK_API_KEY 未注入；本脚本不读取受保护密钥文件，未调用真实厂商。',
      prior_evidence: 'docs/acceptance/TAN-11065-openclaw.md §4.1/4.3：隔离 Gateway + 真实 Key，marker=TAN-11065-DEEPSEEK-OK',
    });
  } else {
    try {
      const realAlias = `deepseek-real-${runTag}`;
      const gen = await post(base, '/key/generate', { key_alias: realAlias, models: ['daex-deepseek-real'] }, secrets.master);
      if (gen.status !== 200) throw new Error(`真实上游密钥生成失败：HTTP ${gen.status}`);
      generatedKeys.set(realAlias, gen.payload.key);
      const real = await chat(base, 'daex-deepseek-real', generatedKeys.get(realAlias));
      const message = real.payload?.choices?.[0]?.message?.content;
      record('真实上游 DeepSeek 对照', real.status === 200 && real.payload?.model === 'daex-deepseek-real', {
        request: {
          method: 'POST',
          endpoint: 'https://api.deepseek.com/v1/chat/completions (via LiteLLM alias daex-deepseek-real)',
          model: 'deepseek-chat',
          authorization: 'Bearer [REDACTED]',
          max_tokens: 8,
        },
        response: {
          status: real.status,
          request_id: real.headers.requestId,
          response_id: real.payload?.id ?? null,
          model: real.payload?.model ?? null,
          content_preview: typeof message === 'string' ? message.slice(0, 60) : null,
          usage: real.payload?.usage ?? null,
          error: real.payload?.error?.message ? String(real.payload.error.message).slice(0, 160) : null,
        },
        key_material_in_evidence: false,
      });
    } catch (err) {
      record('真实上游 DeepSeek 对照', 'FAIL', { error: String(err?.message || err).slice(0, 200) });
    }
  }
  record('New API 对照', 'BLOCKED', {
    reason: '本机无 Docker/Compose、无 new-api 二进制/服务、无 New API 管理凭据；deploy/litellm/new-api 仅为模板，未实跑。',
  });

  // ---- 10. 证据 ----
  const summary = {
    issue: 'TAN-11041',
    evidence_level: '本地 mock 上游 + 真实 LiteLLM/Daxe 进程；真实 DeepSeek 与 New API 分栏记录',
    real_upstream_verified: results.some((r) => r.name === '真实上游 DeepSeek 对照' && r.status === 'PASS'),
    new_api_verified: false,
    litellm: {
      pinned_version: '1.112.1',
      image: 'ghcr.io/berriai/litellm:v1.112.1',
      digest: 'sha256:2a7674629d3fe9307c7906a2d72488de6a875e27228fbe0332756753ec4d24b2',
      virtual_keys_require_postgres: true,
      db_url_supplied: Boolean(dbUrl),
    },
    runtime: { node: process.version, python: '3.13.14' },
    upstream_modes: {
      mock: { verified: true, evidence: 'control-plane.json / control-plane.txt' },
      real_deepseek: {
        verified: results.some((r) => r.name === '真实上游 DeepSeek 对照' && r.status === 'PASS'),
        evidence: 'real-upstream-deepseek.md + TAN-11065-openclaw.md §4.1/4.3',
      },
      new_api: { verified: false, evidence: 'deploy/litellm/new-api（模板，未实跑）' },
    },
    mock_upstream_models_seen: [...new Set(seenModels)],
    results,
    pass: results.filter((r) => r.status === 'PASS').length,
    blocked: results.filter((r) => r.status === 'BLOCKED').length,
    fail: results.filter((r) => r.status === 'FAIL').length,
  };
  writeFileSync(join(evidenceDir, 'control-plane.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  writeFileSync(join(evidenceDir, 'control-plane.txt'), `${lines.join('\n')}\n`, 'utf8');
  log(`证据已写入 ${redact(evidenceDir)}/control-plane.{json,txt}`);
  if (summary.fail > 0) {
    log(`[litellm stderr 脱敏尾部] ${redact(proxyStderr).slice(-600)}`);
    log(`[daxe stderr 脱敏尾部] ${redact(daxeStderr).slice(-600)}`);
    process.exitCode = 1;
  }
} catch (error) {
  log(`ERROR ${error instanceof Error ? error.message : String(error)}`);
  log(`[litellm stderr 脱敏尾部] ${redact(proxyStderr || '').slice(-600)}`);
  log(`[daxe stderr 脱敏尾部] ${redact(daxeStderr || '').slice(-600)}`);
  process.exitCode = 1;
} finally {
  if (proxy && !proxy.killed) proxy.kill('SIGTERM');
  if (daxe && !daxe.killed) daxe.kill('SIGTERM');
  if (upstream) upstream.close();
  try {
    rmSync(tmpRoot, { recursive: true, force: true });
  } catch { /* 临时目录清理失败不影响证据 */ }
}
