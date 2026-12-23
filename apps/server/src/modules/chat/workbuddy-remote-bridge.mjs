// Daxe-Bridge: workbuddy 4
// Daxe remote WorkBuddy bridge — one standalone, dependency-free ESM file.
//
// Run it as a daemon next to workbuddy-remote.json:
//   node workbuddy-remote-bridge.mjs [--config <path>]
// Or use the terminal login fallback when the daemon/relay is unavailable:
//   node workbuddy-remote-bridge.mjs --login [--config <path>]
//
// The bridge speaks the same Daxe Relay v4 wire protocol as
// dsh-remote-bridge.mjs (HKDF-SHA256 directional AES-256-GCM envelopes, LAN
// direct first with HTTPS /relay/exchange fallback) and drives the official
// @tencent-ai/codebuddy-code CLI over ACP stdio. It has no npm dependencies.
//
// Relevant config keys (workbuddy-remote.json):
//   channel, key, agentId, cloud, lan       Relay v4 credentials (preferred)
//   origin, token                           direct worker API (optional, no relay)
//   mcpPort, mcpKey                         loopback /mcp proxy for ACP tools
//   maxConcurrency                          optional limit on concurrent ACP turns (default adaptive)
//   autoDecisions                           false disables all auto-approval
//   permission                              fallback permission for patrol tasks
//   cliEntry, cliNode, configDir, dataDir   CLI/login/runtime overrides
//   loginTimeoutMs, loginPollMs, authProbeMs, modelProbeMs, timeoutMs
//
// Auth directives are read from Daxe responses (heartbeat or chat/poll) as
// `authStart: true`, `auth: { action: 'start' }`, `commands: ['auth/start']`
// (or equivalent objects) and reported back through the encrypted heartbeat
// as `authState`, `authUrl`, `authError`, `models` and `currentModel`.

import { execFile, spawn } from 'node:child_process';
import {
  createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomUUID,
} from 'node:crypto';
import {
  createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync,
} from 'node:fs';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { cpus, freemem, homedir, hostname, tmpdir, totalmem } from 'node:os';
import { delimiter, dirname, join, resolve as resolvePath } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { getHeapStatistics } from 'node:v8';

// BEGIN REMOTE STEER SHARED
/** Shared by the standalone remote bridge bundles. See scripts/sync-bridge-steering.mjs. */
export function createRemoteSteerInbox() {
  const turns = new Map();
  const deliveries = new Map();
  return {
    ready() { return [...turns].map(([id, turn]) => ({ id, token: turn.token })); },
    register(id, steer) {
      const turn = { token: randomUUID(), steer, files: [], active: true };
      turns.set(id, turn);
    },
    async close(id) {
      const turn = turns.get(id);
      if (!turn) return;
      turn.active = false;
      turns.delete(id);
      const fs = await import('node:fs/promises');
      await Promise.allSettled(turn.files.map(dir => fs.rm(dir, { recursive: true, force: true })));
    },
    receive(commands, send, warn = () => {}) {
      const now = Date.now();
      for (const [id, entry] of deliveries) if (entry.outcome && now - entry.at > 10 * 60_000) deliveries.delete(id);
      for (const command of Array.isArray(commands) ? commands : []) {
        if (!command?.id || !command.parentId || !command.token || typeof command.text !== 'string') continue;
        if (deliveries.has(command.id)) continue;
        const entry = { at: now, id: command.id, token: command.token, outcome: null, sending: false, sent: false };
        deliveries.set(command.id, entry);
        void (async () => {
          const turn = turns.get(command.parentId);
          if (!turn || turn.token !== command.token) { entry.outcome = 'rejected'; return; }
          let prepared;
          try {
            prepared = await stageRemoteSteer(command, send, turn);
          } catch (error) {
            warn(error);
            entry.outcome = 'rejected';
            return;
          }
          if (!turn.active) { entry.outcome = 'rejected'; return; }
          try {
            entry.outcome = await turn.steer(prepared) ? 'accepted' : 'rejected';
          } catch (error) {
            warn(error);
            entry.outcome = 'unknown';
          }
        })().finally(() => flush(entry)).catch(warn);
      }
      for (const entry of deliveries.values()) void flush(entry);
      async function flush(entry) {
        if (!entry.outcome || entry.sending || entry.sent) return;
        entry.sending = true;
        try {
          const result = await send('chat/steer-reply', { id: entry.id, token: entry.token, outcome: entry.outcome });
          entry.sent = result?.ok === true;
        } catch (error) { warn(error); }
        finally { entry.sending = false; }
      }
    },
  };
}

async function stageRemoteSteer(command, send, turn) {
  const fs = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join, basename } = await import('node:path');
  const files = Array.isArray(command.files) ? command.files : [];
  const prepared = { id: command.id, text: command.text, images: [], imagePaths: [] };
  if (!files.length) return prepared;
  const dir = await fs.mkdtemp(join(tmpdir(), 'daxe-remote-steer-'));
  turn.files.push(dir);
  try {
    for (const [index, file] of files.entries()) {
      if (!turn.active) throw Error('Original turn ended during attachment transfer');
      if (typeof file.name !== 'string' || !file.name || basename(file.name) !== file.name ||
          /[\\/:*?"<>|]/.test(file.name)) throw Error('Invalid remote attachment name');
      const path = join(dir, index + '-' + file.name);
      const handle = await fs.open(path, 'wx', 0o600);
      try {
        let offset = 0, size;
        while (true) {
          if (!turn.active) throw Error('Original turn ended during attachment transfer');
          const part = await send('chat/steer-file', { id: command.id, token: command.token, fileId: file.id, offset });
          if (!part || part.offset !== offset || typeof part.data !== 'string' ||
              !Number.isSafeInteger(part.size) || part.size <= 0 || part.size > 50 * 1024 * 1024 ||
              (size !== undefined && size !== part.size)) throw Error('Invalid remote attachment chunk');
          size = part.size;
          const bytes = Buffer.from(part.data, 'base64');
          if (!bytes.length || bytes.toString('base64') !== part.data || offset + bytes.length > size) throw Error('Invalid remote attachment bytes');
          await handle.writeFile(bytes);
          offset += bytes.length;
          if (part.eof) {
            if (offset !== size) throw Error('Incomplete remote attachment');
            break;
          }
          if (offset >= size) throw Error('Invalid remote attachment end');
        }
      } finally { await handle.close(); }
      if (file.type.startsWith('image/')) {
        prepared.imagePaths.push(path);
        prepared.images.push({ type: 'image', name: file.name, mediaType: file.type, mimeType: file.type,
          data: (await fs.readFile(path)).toString('base64') });
      }
      const closing = '[/Daxe 附件 ' + file.id + ']';
      const pathNote = '\n远端原文件路径（JSON）：' + JSON.stringify(path) + '\n';
      prepared.text = prepared.text.includes(closing)
        ? prepared.text.replace(closing, pathNote + closing) : prepared.text + pathNote;
    }
    if (!turn.active) throw Error('Original turn ended during attachment transfer');
    return prepared;
  } catch (error) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
// END REMOTE STEER SHARED

// BEGIN REMOTE QUESTIONS
// Source: remote-question-shared.mjs. Regenerate standalone downloads with sync-bridge-steering.mjs.
function questionText(value, max) {
  return typeof value === 'string' ? value.trim()
    .replace(/daxe_agent_[\w-]{24,}|Bearer\s+[\w.-]{20,}|"(?:key|mcpKey|channel)"\s*:\s*"[\w-]{43,}"/gi, '[已隐藏授权凭据]')
    .slice(0, max) || undefined : undefined;
}

// Keep native IDs, enum values and approval tokens on the worker. Only send display text.
export function createQuestionTurn(parent, timeoutMs, send) {
  const stop = new AbortController();
  const signal = parent ? AbortSignal.any([parent, stop.signal]) : stop.signal;
  const pending = new Map();
  const resolved = new Set();
  let timer;
  function resume() {
    if (pending.size || signal.aborted) return;
    timer = setTimeout(() => stop.abort(Error('远程回合执行超时')), timeoutMs);
    timer.unref?.();
  }
  resume();
  async function ask(rpcId, fields) {
    if (!send || signal.aborted || resolved.has(rpcId) || pending.has(rpcId) || !fields.length || fields.length > 12) return;
    const items = fields.map(f => ({
      question: questionText(f.question, 4000), header: questionText(f.header, 500), detail: questionText(f.detail, 12000),
      multiSelect: !!f.multiSelect, allowCustom: !!f.allowCustom,
      ...(f.optional ? { optional: true } : {}),
      ...(f.constraints ? { constraints: f.constraints } : {}),
      options: (f.options ?? []).map(o => ({ label: questionText(o.label, 500), description: questionText(o.description, 1500) })),
    }));
    if (items.some(i => !i.question || (!i.allowCustom && !i.options.length) || i.options.length > 40 ||
      i.options.some(o => !o.label))) return;
    const id = randomUUID();
    const cancel = new AbortController();
    pending.set(rpcId, cancel);
    clearTimeout(timer);
    const active = AbortSignal.any([signal, cancel.signal]);
    let supported = true;
    let lastContact = Date.now();
    let result;
    try {
      while (!active.aborted) {
        const receipt = await send({ question: { id, items } }).catch(error => {
          if (/HTTP (400|401|403|404|409|422)\b/.test(error.message)) throw error;
          return null;
        });
        if (active.aborted) return;
        if (receipt) lastContact = Date.now();
        else if (Date.now() - lastContact > 90_000) {
          stop.abort(Error('等待回答时与 Daxe 失联，已停止当前回合'));
          return;
        }
        if (receipt && (!receipt.ok || receipt.questionId !== id)) { supported = false; return; }
        if (receipt?.answers) {
          const answers = receipt.answers;
          if (!Array.isArray(answers) || answers.length !== items.length) return;
          const values = [];
          for (const [i, item] of items.entries()) {
            const { selected, custom } = answers[i] ?? {};
            if (!Array.isArray(selected) || new Set(selected).size !== selected.length ||
                selected.some(n => !Number.isInteger(n) || !item.options[n]) ||
                (custom != null && (!item.allowCustom || typeof custom !== 'string')) ||
                (!selected.length && !custom?.trim() && !item.optional) ||
                (!item.multiSelect && selected.length + Number(!!custom) > 1)) return;
            values.push([...selected.map(n => fields[i].options[n].value), ...(custom ? [custom] : [])]);
          }
          result = values;
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    } finally {
      if (supported) {
        for (let retry = 0; retry < 3; retry++) {
          try { await send({ closeQuestion: id }); break; }
          catch { if (signal.aborted || retry === 2) break; await new Promise(resolve => setTimeout(resolve, 250)); }
        }
      }
      pending.delete(rpcId);
      resume();
    }
    if (!active.aborted) return result;
  }
  return {
    signal, ask,
    cancel(id) {
      // A cancellation can arrive in the same stdout chunk as the request.
      resolved.add(id);
      pending.get(id)?.abort();
    },
    close() { clearTimeout(timer); stop.abort(); },
  };
}

export async function answerNativeQuestions(turn, id, questions, codex = false) {
  if (!Array.isArray(questions) || questions.some(q => !q?.id || q.isSecret || q.secret) ||
      new Set(questions.map(q => q.id)).size !== questions.length) return;
  const fields = questions.map(q => ({
    header: q.header, question: q.question, detail: q.detail, multiSelect: !!q.multiSelect,
    allowCustom: !q.options?.length || (codex ? !!q.isOther : q.allowCustom !== false),
    options: (q.options ?? []).map(o => ({ label: o.label, description: o.description, value: o.label })),
  }));
  const answers = await turn.ask(id, fields);
  if (answers) return Object.fromEntries(questions.map((q, i) =>
    [q.id, codex ? { answers: answers[i] } : q.multiSelect ? answers[i] : answers[i][0]]));
}

// ACP and MCP elicitation use the same primitive form schemas.
export async function answerElicitation(turn, id, params) {
  const cancel = { action: 'cancel' };
  const schema = params.requestedSchema;
  if ((params.mode && params.mode !== 'form') || !schema?.properties || Array.isArray(schema.properties)) return cancel;
  const fields = [];
  for (const [key, spec] of Object.entries(schema.properties)) {
    if (!spec || spec.writeOnly || spec.isSecret || spec.format === 'password' ||
        /password|secret|token|api[_-]?key|密码|密钥/i.test(key + ' ' + (spec.title || '')) ||
        !['string', 'boolean', 'array', 'integer', 'number'].includes(spec.type)) return cancel;
    const multiSelect = spec.type === 'array';
    const source = multiSelect ? spec.items : spec;
    const choices = source?.oneOf ?? source?.anyOf;
    const options = spec.type === 'boolean' ? [{ label: '是', value: true }, { label: '否', value: false }]
      : choices ? choices.map(o => ({ label: o.title || o.const, value: o.const, description: o.description }))
      : (source?.enum ?? []).map((value, i) => ({ label: source.enumNames?.[i] || value, value }));
    if (multiSelect && !options.length) return cancel;
    const constraints = { type: spec.type };
    for (const k of ['minimum','maximum','minLength','maxLength','minItems','maxItems']) {
      if (Number.isFinite(spec[k])) constraints[k] = spec[k];
    }
    fields.push({ key, question: spec.title || key, header: schema.title, multiSelect, options, constraints,
      detail: [params.message, spec.description].filter(Boolean).join('\n'), allowCustom: !options.length,
      optional: !schema.required?.includes(key) });
  }
  const answers = await turn.ask(id, fields);
  if (!answers) return cancel;
  const content = Object.create(null);
  for (const [i, f] of fields.entries()) {
    if (!answers[i].length && f.optional) continue;
    const value = f.multiSelect ? answers[i] : answers[i][0];
    if (['integer','number'].includes(f.constraints.type)) {
      if (!Number.isFinite(Number(value))) return cancel;
      content[f.key] = Number(value);
    } else content[f.key] = value;
  }
  return { action: 'accept', content };
}

export async function answerAcpPermission(turn, id, params) {
  const tool = params.toolCall ?? {};
  const options = (params.options ?? []).filter(o => ['allow_once','reject_once'].includes(o.kind) && o.optionId)
    .map(o => ({ label: o.kind === 'allow_once' ? '允许本次' : '拒绝本次', description: o.name, value: o.optionId }));
  if (!options.some(o => o.label === '拒绝本次')) options.push({ label: '取消', value: null });
  const detail = tool.rawInput?.command ?? tool.rawInput?.path ?? tool.locations?.map(l => l.path).join('\n');
  if ((!tool.title && !detail) || tool.title?.length > 4000 || String(detail ?? '').length > 12000)
    return { outcome: { outcome: 'cancelled' } };
  const answers = await turn.ask(id, [{ header: '本次操作授权', question: tool.title || '是否允许执行此操作？',
    detail: Array.isArray(detail) ? detail.join(' ') : detail, options }]);
  const optionId = answers?.[0][0];
  return { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } };
}
// END REMOTE QUESTIONS

export const name = 'daxe-workbuddy-remote-bridge';
export const HEARTBEAT_MS = 20_000;
export const AUTH_URL_ORIGIN = 'https://copilot.tencent.com';
export const AUTH_URL_PATHNAME = '/login';
export const AUTH_STATES = ['missing', 'installing', 'signed-out', 'signed-in'];
export const WORKBUDDY_CLI_VERSION = '2.190.0';

const executeFile = promisify(execFile);
const defaultTimeout = () => AbortSignal.timeout(15_000);
const textOf = value => (typeof value === 'string' ? value : '').trim();
const clean = value => String(value ?? '').replace(
  /daxe_agent_[\w-]{24,}|Bearer\s+[\w.~-]{16,}|sk-[A-Za-z0-9_-]{16,}|"(?:key|mcpKey|channel|token|access_token|refresh_token|id_token|api[_-]?key|password)"\s*:\s*"[^"]*"/gi,
  '[已隐藏授权凭据]',
);
const yieldToEventLoop = () => new Promise(resolve => setImmediate(resolve));

function scrubSecrets(text, secrets) {
  let result = text;
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 8) result = result.split(secret).join('[已隐藏]');
  }
  return result;
}

const collectStrings = (value, out) => {
  if (typeof value === 'string') {
    if (value.length >= 8 && value.length <= 512) out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectStrings(item, out);
  }
};

// `~/.workbuddy` holds the official CLI's session tokens. A buggy CLI can echo
// them in stderr/JSON-RPC errors; collect small credential-bearing files so the
// bridge can scrub them before logging or reporting an error summary.
export function workbuddyCredentialSecrets(config = {}, env = process.env) {
  const out = [];
  try {
    const visit = (dir, depth) => {
      if (depth > 2 || out.length >= 300) return;
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        if (out.length >= 300) return;
        const file = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!/^(?:node_modules|cache|logs?|sessions?|plugins?)$/i.test(entry.name)) visit(file, depth + 1);
          continue;
        }
        if (!entry.isFile()) continue;
        let info;
        try { info = statSync(file); } catch { continue; }
        if (info.size < 8 || info.size > 512 * 1024) continue;
        let text;
        try { text = readFileSync(file, 'utf8'); } catch { continue; }
        if (text.includes('\0')) continue;
        const trimmed = text.trim();
        if (trimmed.length <= 4096) out.push(trimmed);
        try { collectStrings(JSON.parse(text), out); } catch { /* plain text credential file */ }
        for (const line of text.split(/\r?\n/)) {
          const value = line.split(/[:=]/).slice(1).join(':').trim().replace(/^["']|["']$/g, '');
          if (value.length >= 8 && value.length <= 512) out.push(value);
        }
      }
    };
    visit(workbuddyConfigDir(config, env), 0);
  } catch { /* best-effort scrubbing */ }
  return [...new Set(out)].slice(0, 300);
}

// ---------------------------------------------------------------------------
// Relay v4 transport (kept wire-compatible with dsh-remote-bridge.mjs)
// ---------------------------------------------------------------------------

function wireKey(key, direction) {
  return hkdfSync('sha256', Buffer.from(key, 'base64url'), 'daxe-worker-v4', direction, 32);
}

export function seal(key, direction, value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', wireKey(key, direction), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
}

export function openPacket(key, direction, packet) {
  const data = Buffer.from(packet, 'base64url');
  const cipher = createDecipheriv('aes-256-gcm', wireKey(key, direction), data.subarray(0, 12));
  cipher.setAuthTag(data.subarray(12, 28));
  return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString('utf8'));
}

const routes = new WeakMap();

export async function forward(config, path, body, fetchImpl = fetch) {
  const { channel, key, agentId, cloud } = config;
  if (!/^[\w-]{43}$/.test(key) || !/^[a-f0-9]{64}$/.test(channel) || !agentId) {
    throw Error('桥接配置无效');
  }
  const state = routes.get(config) ?? { retry: 0 };
  routes.set(config, state);
  // Keep a failed pickup or receipt across poll ticks. Losing the cloud
  // response must not cause a second claim, even when the LAN also failed.
  const repeatable = ['claim', 'chat/poll', 'chat/reply', 'report'].includes(path);
  const previous = repeatable && state.pending?.get(path);
  const fingerprint = repeatable && JSON.stringify(path === 'chat/poll' ? { ...body, resources: undefined } : body);
  const at = Date.now();
  const id = previous && previous.fingerprint === fingerprint && at - previous.at < 50000
    ? previous.id : randomUUID();
  const packet = seal(key, 'request', { id, agentId, at, path, body });
  const payload = JSON.stringify({ channel, packet });
  if (repeatable) {
    state.pending ??= new Map();
    state.pending.set(path, { id, fingerprint, at: previous?.id === id ? previous.at : at });
  }
  const lan = (config.lan ?? []).filter(url =>
    /^http:\/\/(?:10\.\d+|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+:\d+$/.test(url)).slice(0, 4);
  if (state.preferred && lan.includes(state.preferred)) {
    lan.unshift(...lan.splice(lan.indexOf(state.preferred), 1));
  }
  async function send(origin, direct, ms) {
    const endpoint = origin + '/api/agent-worker/relay/' + (direct ? 'direct' : 'exchange');
    const res = await fetchImpl(endpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(ms),
      headers: { 'content-type': 'application/json' }, body: payload,
    });
    if (!res.ok) {
      throw Error((direct ? '局域网' : '云端中继') + ' HTTP ' + res.status +
        (res.status === 503 ? '，请检查 Daxe 是否登录并在线' : ''));
    }
    const response = openPacket(key, 'response', await res.text());
    if (response.id !== id || response.agentId !== agentId) throw Error('返回身份不匹配');
    if (state.pending?.get(path)?.id === id) state.pending.delete(path);
    return response;
  }
  const secure = typeof cloud === 'string' && /^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(cloud);
  const triedLan = Date.now() >= state.retry || !secure;
  if (triedLan) {
    for (const origin of lan) {
      try {
        const result = await send(origin, true, secure ? 1600 : 28000);
        state.preferred = origin;
        state.retry = 0;
        return result;
      } catch { /* Wrong LAN, dropped response or unreachable host. Reuse this exact packet. */ }
    }
    state.retry = Date.now() + 30000;
  }
  if (!secure) throw Error('局域网不可达，未配置 HTTPS 云端中继');
  try {
    return await send(cloud, false, 31000);
  } catch (error) {
    state.retry = 0;
    // A mobile worker can return to the LAN while the cloud is disconnected.
    if (lan.length && !triedLan) {
      for (const origin of lan) {
        try { return await send(origin, true, 1800); } catch { /* try next */ }
      }
    }
    throw error;
  }
}

// The WorkBuddy MCP client uses a stable loopback endpoint. Both MCP and the
// chat loop share the same transport and failover state. No arbitrary proxies.
export function startMcpProxy(config, transport = forward) {
  const { mcpPort, mcpKey } = config;
  if (!Number.isInteger(mcpPort) || mcpPort < 1024 || mcpPort > 65535 || !/^[\w-]{43}$/.test(mcpKey)) {
    throw Error('MCP 本地端口或授权配置无效');
  }
  const server = createServer(async (req, res) => {
    const done = code => { res.writeHead(code); res.end(); };
    if (req.headers.host !== '127.0.0.1:' + mcpPort || req.headers.origin ||
        req.headers.authorization !== 'Bearer ' + mcpKey || req.url !== '/mcp') {
      return done(403);
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return done(405);
    }
    let body;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 1024 * 1024) return done(413);
        chunks.push(chunk);
      }
      body = JSON.parse(Buffer.concat(chunks).toString());
    } catch {
      return done(400);
    }
    try {
      const response = await transport(config, 'mcp', body);
      res.writeHead(response.status, {
        'content-type': response.type || 'application/json', 'cache-control': 'no-store',
      });
      res.end(response.data);
    } catch {
      done(502);
    }
  });
  server.on('error', () => console.warn('[Daxe] WorkBuddy 本地 MCP 端口不可用，请检查端口冲突'));
  server.listen(mcpPort, '127.0.0.1');
  return server;
}

async function post(config, path, body, fetchImpl = fetch) {
  if (config.channel) {
    const result = await forward(config, path, body, fetchImpl);
    if (result.status < 200 || result.status >= 300) throw Error(path + ' HTTP ' + result.status);
    return JSON.parse(result.data);
  }
  const url = path === 'relay' ? config.relayUrl : config.origin + '/api/agent-worker/' + path;
  const res = await fetchImpl(url, {
    method: 'POST', redirect: 'error', signal: defaultTimeout(),
    headers: { Authorization: 'Bearer ' + config.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw Error(path + ' HTTP ' + res.status);
  return res.json();
}

// ---------------------------------------------------------------------------
// Local git worktree delivery (same mechanism/layout as dsh-remote-bridge)
// ---------------------------------------------------------------------------

export function runGit(args, { cwd, input, timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      ...(cwd ? { cwd } : {}),
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
      stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      reject(Error(`git ${args[0]} 超时`));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout.trim());
      else reject(Error((stderr || stdout || `git ${args[0]} 退出码 ${code}`).trim().slice(0, 400)));
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

const syncedGitHosts = new Map();
const repoLocks = new Map();

function withRepoLock(key, fn) {
  const prev = repoLocks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  repoLocks.set(key, next);
  return next.finally(() => { if (repoLocks.get(key) === next) repoLocks.delete(key); });
}

export async function ensureRemoteGitCredential(config, remoteUrl, send = post) {
  if (!remoteUrl || !/^https?:\/\//i.test(remoteUrl)) return;
  let hostKey = remoteUrl;
  try { hostKey = new URL(remoteUrl).origin; } catch { /* fallback */ }
  const cached = syncedGitHosts.get(hostKey);
  if (cached && cached > Date.now()) return;
  const res = await send(config, 'git/credential', { remoteUrl });
  if (res?.available && res.username && res.password) {
    const helper = await runGit(['config', '--global', '--get', 'credential.helper']).catch(() => '');
    if (!helper) await runGit(['config', '--global', 'credential.helper', 'store']).catch(() => {});
    const payload = `protocol=${res.protocol || 'https'}\nhost=${res.host}\n${res.path ? `path=${res.path}\n` : ''}` +
      `username=${res.username}\npassword=${res.password}\n\n`;
    await runGit(['credential', 'approve'], { input: payload, timeoutMs: 15000 }).catch(() => {});
    syncedGitHosts.set(hostKey, Date.now() + 15 * 60_000);
  }
  if (res?.userName) {
    const cur = await runGit(['config', '--global', '--get', 'user.name']).catch(() => '');
    if (!cur) await runGit(['config', '--global', 'user.name', res.userName]).catch(() => {});
  }
  if (res?.userEmail) {
    const cur = await runGit(['config', '--global', '--get', 'user.email']).catch(() => '');
    if (!cur) await runGit(['config', '--global', 'user.email', res.userEmail]).catch(() => {});
  }
}

function patrolRoot(options = {}) {
  return options.root || process.env.DAEX_PATROL_ROOT || join(homedir(), '.dsh', 'daxe-patrol');
}

export async function prepareRemoteWorktree(remoteGit, options = {}) {
  const root = patrolRoot(options);
  const repoKey = createHash('sha256').update(remoteGit.remoteUrl).digest('hex').slice(0, 12);
  const repoDir = join(root, 'repos', repoKey);
  const branchSlug = remoteGit.branch.replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 80);
  const worktreeDir = join(root, 'worktrees', `${repoKey}-${branchSlug}`);
  mkdirSync(join(root, 'repos'), { recursive: true });
  mkdirSync(join(root, 'worktrees'), { recursive: true });
  await withRepoLock(repoKey, async () => {
    if (!existsSync(join(repoDir, '.git'))) {
      await runGit(['clone', '--no-tags', remoteGit.remoteUrl, repoDir], { timeoutMs: 600000 });
    } else {
      await runGit(['remote', 'set-url', 'origin', remoteGit.remoteUrl], { cwd: repoDir }).catch(() => {});
      await runGit(['fetch', '--no-tags', 'origin'], { cwd: repoDir, timeoutMs: 300000 });
    }
    const hasBase = await runGit(['cat-file', '-e', `${remoteGit.base}^{commit}`], { cwd: repoDir })
      .then(() => true, () => false);
    if (!hasBase) {
      await runGit(['fetch', '--no-tags', 'origin', remoteGit.base], { cwd: repoDir, timeoutMs: 300000 }).catch(() => {});
    }
    if (!existsSync(worktreeDir)) {
      await runGit(['worktree', 'prune'], { cwd: repoDir }).catch(() => {});
      const ref = (await runGit(['cat-file', '-e', `${remoteGit.base}^{commit}`], { cwd: repoDir })
        .then(() => true, () => false)) ? remoteGit.base : 'origin/dev';
      await runGit(['worktree', 'add', '-B', remoteGit.branch, worktreeDir, ref], { cwd: repoDir, timeoutMs: 120000 });
    } else {
      await runGit(['checkout', '-B', remoteGit.branch], { cwd: worktreeDir }).catch(() => {});
    }
  });
  return worktreeDir;
}

export async function pushRemoteWorktree(worktreeDir, remoteGit) {
  if (!worktreeDir || !remoteGit?.branch) return;
  const head = await runGit(['rev-parse', 'HEAD'], { cwd: worktreeDir }).catch(() => '');
  if (!head || head === remoteGit.base) return;
  await runGit(['push', '-u', 'origin', `HEAD:refs/heads/${remoteGit.branch}`, '--force'],
    { cwd: worktreeDir, timeoutMs: 180000 });
}

// ---------------------------------------------------------------------------
// Official WorkBuddy CLI discovery, verification and installation
// ---------------------------------------------------------------------------

const CLI_ENTRY_PATH = 'node_modules/@tencent-ai/codebuddy-code/bin/codebuddy';
const CLI_REGISTRY = 'https://registry.npmjs.org';
const CLI_DIGESTS = {
  '2.190.0': 'LwdkbqcHKvNdYO48/PnsodRCNwWLizYAq6HtBQYctQaOIXia926OVCCV9VctZzl6k7gCwYybnvWbqNC7ijXh8Q==',
};
const NPM_VERSION = '11.6.2';
const NPM_DIGEST = '7iKzNfy8lWYs3zq4oFPa8EXZz5xt9gQNKJZau3B1ErLBb6bF7sBJ00x09485DOvRT2l5Gerbl3VlZNT57MxJVA==';

export function workbuddyConfigDir(config = {}, env = process.env) {
  return config.configDir || env.DAEX_WORKBUDDY_CONFIG_DIR || join(homedir(), '.workbuddy');
}

export function withWorkbuddyConfigEnv(env = process.env, configDir = join(homedir(), '.workbuddy')) {
  return { ...env, CODEBUDDY_CONFIG_DIR: configDir, WORKBUDDY_CONFIG_DIR: configDir };
}

function managedCliBase(env) {
  return env.LOCALAPPDATA
    ? join(env.LOCALAPPDATA, 'Daxe', 'bridges', 'workbuddy')
    : join(homedir(), '.daxe', 'bridges', 'workbuddy');
}

export function workbuddyCliCandidates(config = {}, env = process.env) {
  const version = config.cliVersion || WORKBUDDY_CLI_VERSION;
  const home = homedir();
  const base = managedCliBase(env);
  const prefixes = [
    env.APPDATA && join(env.APPDATA, 'npm'),
    join(home, 'AppData', 'Roaming', 'npm'),
    join(home, '.npm-global'),
    join(home, 'Library'),
    '/usr/local',
    '/usr',
  ].filter(Boolean);
  const candidates = [
    config.cliEntry,
    env.DAEX_WORKBUDDY_CLI,
    // Reuse the official CLI already installed by local Daxe / WorkBuddy login.
    join(base, 'official-cli', CLI_ENTRY_PATH),
    join(base, 'cli-' + version, CLI_ENTRY_PATH),
    join(home, '.daxe', 'bridges', 'workbuddy', 'cli-' + version, CLI_ENTRY_PATH),
  ];
  for (const prefix of prefixes) {
    candidates.push(join(prefix, 'node_modules/@tencent-ai/codebuddy-code/bin/codebuddy'));
    candidates.push(join(prefix, 'lib', 'node_modules/@tencent-ai/codebuddy-code/bin/codebuddy'));
  }
  for (const dir of String(env.PATH ?? env.Path ?? '').split(delimiter)) {
    if (!dir) continue;
    candidates.push(join(dir, 'node_modules/@tencent-ai/codebuddy-code/bin/codebuddy'));
  }
  return [...new Set(candidates.filter(value => typeof value === 'string' && value.length > 0))];
}

export function resolveWorkbuddyCli(config = {}, env = process.env, options = {}) {
  const configDir = options.configDir || workbuddyConfigDir(config, env);
  const entry = workbuddyCliCandidates(config, env).find(candidate => {
    try { return statSync(candidate).isFile(); } catch { return false; }
  });
  if (!entry) return undefined;
  return {
    node: config.cliNode || process.execPath,
    entry,
    cwd: options.cwd || config.workDir || tmpdir(),
    env: withWorkbuddyConfigEnv(env, configDir),
    configDir,
  };
}

export async function downloadVerified(url, file, digest, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const response = await fetchImpl(url, { signal: options.signal || AbortSignal.timeout(180_000) });
  if (!response.ok || !response.body) throw Error('WorkBuddy CLI 包下载失败');
  const length = Number(response.headers.get('content-length'));
  const total = length > 0 && !response.headers.get('content-encoding') ? length : undefined;
  const hash = createHash('sha512');
  let received = 0;
  options.onProgress?.(received, total);
  try {
    await pipeline(Readable.fromWeb(response.body), new Transform({
      transform(chunk, _encoding, done) {
        hash.update(chunk);
        received += chunk.length;
        options.onProgress?.(received, total);
        done(null, chunk);
      },
    }), createWriteStream(file));
    if (hash.digest('base64') !== digest) throw Error('WorkBuddy CLI 包完整性校验失败（SHA-512 不匹配）');
  } catch (error) {
    await rm(file, { force: true }).catch(() => {});
    throw error;
  }
}

function tarExecutable(env) {
  if (process.platform === 'win32') {
    const systemRoot = env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows';
    const bundled = join(systemRoot, 'System32', 'tar.exe');
    return existsSync(bundled) ? bundled : 'tar';
  }
  return 'tar';
}

async function ensureNpmCli(node, staging, env, options = {}) {
  const nextToNode = join(dirname(node), 'node_modules/npm/bin/npm-cli.js');
  if (existsSync(nextToNode)) return nextToNode;
  const installed = join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  if (existsSync(installed)) return installed;
  const file = join(staging, 'npm.tgz');
  await downloadVerified(CLI_REGISTRY + '/npm/-/npm-' + NPM_VERSION + '.tgz', file, NPM_DIGEST, options);
  await executeFile(tarExecutable(env), ['-xzf', file, '-C', staging], { windowsHide: true, timeout: 30_000 });
  const cli = join(staging, 'package/bin/npm-cli.js');
  if (!existsSync(cli)) throw Error('无法准备 npm 安装环境');
  return cli;
}

export async function installWorkbuddyCli(options = {}) {
  const env = options.env || process.env;
  const config = options.config || {};
  const version = options.version || config.cliVersion || WORKBUDDY_CLI_VERSION;
  const base = options.baseDir || managedCliBase(env);
  const destination = join(base, 'cli-' + version);
  const entry = join(destination, CLI_ENTRY_PATH);
  if (existsSync(entry)) return entry;
  const digest = options.digest || CLI_DIGESTS[version];
  if (!digest) throw Error('WorkBuddy CLI 版本缺少完整性校验值：' + version);
  const node = config.cliNode || process.execPath;
  await mkdir(base, { recursive: true });
  const staging = await mkdtemp(join(base, '.install-'));
  try {
    const archive = join(staging, 'workbuddy.tgz');
    options.onProgress?.({ stage: 'downloading' });
    await downloadVerified(
      CLI_REGISTRY + '/@tencent-ai/codebuddy-code/-/codebuddy-code-' + version + '.tgz',
      archive, digest, {
        fetchImpl: options.fetchImpl,
        onProgress: (received, total) => options.onProgress?.({
          stage: 'downloading', received, ...(total ? { total } : {}),
        }),
      });
    options.onProgress?.({ stage: 'installing' });
    const npm = await ensureNpmCli(node, staging, env, {
      fetchImpl: options.fetchImpl, onProgress: options.onProgress,
    });
    const prefix = join(staging, 'runtime');
    await mkdir(prefix);
    await executeFile(node, [npm, 'install', '--prefix', prefix, '--registry', CLI_REGISTRY,
      '--no-audit', '--no-fund', '--ignore-scripts', '--no-package-lock', '--prefer-offline',
      '--fetch-retries=1', '--fetch-timeout=90000', archive],
      { env, cwd: staging, windowsHide: true, timeout: 420_000 });
    if (!existsSync(join(prefix, CLI_ENTRY_PATH))) throw Error('WorkBuddy CLI 入口缺失');
    try {
      await rename(prefix, destination);
    } catch (error) {
      if (!existsSync(entry)) throw error;
    }
  } finally {
    await rm(staging, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
  return entry;
}

// ---------------------------------------------------------------------------
// ACP stdio JSON-RPC channel
// ---------------------------------------------------------------------------

function killProcessTree(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        .on('error', () => {});
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }
  } catch { /* best effort */ }
}

function stopChild(child) {
  try { child.stdin?.end(); } catch { /* ignore */ }
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const timer = setTimeout(() => killProcessTree(child), 1000);
  timer.unref?.();
  child.once('exit', () => clearTimeout(timer));
}

function createAcpChannel(child, options = {}) {
  let buffer = '';
  let nextId = 1;
  const pending = new Map();
  let closedError = null;
  let stderrTail = '';

  const write = message => {
    if (closedError) throw closedError;
    child.stdin.write(JSON.stringify(message) + '\n');
  };
  const handle = async message => {
    if (!message || typeof message !== 'object') return;
    if (message.id !== undefined && message.method) {
      try {
        const result = await options.onServerRequest?.(message);
        if (closedError) return;
        write({ jsonrpc: '2.0', id: message.id, result: result ?? {} });
      } catch (error) {
        if (closedError) return;
        write({
          jsonrpc: '2.0', id: message.id,
          error: { code: -32000, message: String(error?.message || error) },
        });
      }
      return;
    }
    if (message.id !== undefined) {
      const entry = pending.get(Number(message.id));
      if (!entry) return;
      clearTimeout(entry.timer);
      pending.delete(Number(message.id));
      if (message.error !== undefined) {
        const detail = typeof message.error === 'string'
          ? message.error : message.error?.message || 'WorkBuddy ACP 返回错误';
        entry.reject(new Error(detail, {
          cause: typeof message.error === 'string' ? undefined : message.error.data,
        }));
      } else {
        entry.resolve(message);
      }
      return;
    }
    if (message.method) {
      try {
        options.onNotification?.(message);
      } catch (error) {
        close(error);
      }
    }
  };
  const feed = chunk => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, '');
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      void handle(message);
    }
  };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', feed);
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => {
    stderrTail = (stderrTail + chunk).slice(-1200);
  });
  const close = error => {
    if (closedError) return;
    closedError = error || Error('WorkBuddy ACP 通道已关闭');
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(closedError);
    }
    pending.clear();
  };
  child.once('error', error => close(error));
  child.stdin.once('error', error => close(error));
  child.once('close', code => {
    close(Error('WorkBuddy ACP 已退出' + (code ? '（退出码 ' + code + '）' : '') +
      (stderrTail ? '：' + stderrTail.trim().slice(-300) : '')));
  });
  return {
    get closed() { return closedError !== null; },
    get stderr() { return stderrTail; },
    request(method, params = {}, timeoutMs = options.requestTimeoutMs ?? 25_000, onId) {
      if (closedError) return Promise.reject(closedError);
      const id = nextId++;
      onId?.(id);
      return new Promise((resolve, reject) => {
        const timer = timeoutMs === null ? undefined : setTimeout(() => {
          pending.delete(id);
          reject(Error('WorkBuddy ACP 请求超时：' + method));
        }, timeoutMs);
        timer?.unref?.();
        pending.set(id, { resolve, reject, timer });
        try {
          write({ jsonrpc: '2.0', id, method, params });
        } catch (error) {
          clearTimeout(timer);
          pending.delete(id);
          reject(error);
        }
      });
    },
    notify(method, params = {}) {
      try { write({ jsonrpc: '2.0', method, params }); } catch { /* ignore */ }
    },
    close,
  };
}

async function startAcp(cli, options = {}) {
  options.signal?.throwIfAborted();
  try { mkdirSync(cli.cwd, { recursive: true }); } catch { /* spawn reports unusable cwd */ }
  const child = spawn(cli.node, [cli.entry, '--acp'], {
    cwd: cli.cwd,
    env: cli.env,
    windowsHide: true,
    stdio: 'pipe',
    detached: process.platform !== 'win32',
  });
  let channel;
  let closed = false;
  const close = (error, kill = false) => {
    if (closed) return;
    closed = true;
    channel?.close(error);
    options.signal?.removeEventListener('abort', onAbort);
    if (kill) killProcessTree(child);
    else stopChild(child);
  };
  const onAbort = () => close(options.signal?.reason instanceof Error ? options.signal.reason : Error('WorkBuddy 操作已取消'), true);
  options.signal?.addEventListener('abort', onAbort, { once: true });
  channel = createAcpChannel(child, {
    onNotification: options.onNotification,
    onServerRequest: options.onServerRequest,
    requestTimeoutMs: options.requestTimeoutMs,
  });
  try {
    const initMessage = await channel.request('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'Daxe WorkBuddy Remote Bridge', version: '1' },
      clientCapabilities: options.questions ? { elicitation: { form: {} }, _meta: { 'codebuddy.ai': { question: true } } } : {},
    }, options.initTimeoutMs ?? 30_000);
    return { child, channel, init: initMessage.result ?? {}, close };
  } catch (error) {
    close(error, true);
    throw error;
  }
}

// ---------------------------------------------------------------------------
// WorkBuddy auth, login URL capture and model probing
// ---------------------------------------------------------------------------

export function validateAuthUrl(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || value.length > 2048) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  // Strict double check: the login state token may only be sent to Tencent's
  // official Chinese-site login page, never to lookalike hosts or paths.
  if (url.origin !== AUTH_URL_ORIGIN || url.pathname !== AUTH_URL_PATHNAME) return null;
  if (url.username || url.password) return null;
  return url.href;
}

async function readSignedIn(channel, requestTimeoutMs = 20_000) {
  try {
    const { result } = await channel.request('_codebuddy.ai/getUserInfo', {}, requestTimeoutMs);
    if (!result || typeof result !== 'object') throw Error('无法检查 WorkBuddy 登录状态');
    return Boolean(result.userInfo?.userId);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error ?? '');
    if (/authentication\s+required|not\s+authenticated|unauthenticated|login\s+required|未登录/i.test(msg)) {
      return false;
    }
    throw error;
  }
}

export async function probeWorkbuddyAuth(cli, options = {}) {
  let handle;
  try {
    handle = await startAcp(cli, {
      signal: options.signal,
      requestTimeoutMs: options.requestTimeoutMs ?? 20_000,
      initTimeoutMs: options.initTimeoutMs ?? 25_000,
    });
    return await readSignedIn(handle.channel, options.requestTimeoutMs ?? 20_000)
      ? 'signed-in' : 'signed-out';
  } finally {
    handle?.close(undefined, true);
  }
}

const sleep = ms => new Promise(resolve => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
});

export async function startWorkbuddyLogin(cli, options = {}) {
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 180_000;
  const pollMs = Math.max(10, Number(options.pollMs) || 1000);
  const signal = options.signal;
  let invalidError;
  let authUrl;
  let handle;
  let authorizing = false;
  const onNotification = message => {
    if (!authorizing) return;
    if (message.method !== '_codebuddy.ai/authUrl' && message.method !== 'auth/url') return;
    const rawUrl = message.params?.authUrl ?? message.params?.url;
    const valid = validateAuthUrl(rawUrl);
    if (!valid) {
      invalidError ||= Error('WorkBuddy CLI 返回了无效的国内站登录地址');
      handle?.channel.close(invalidError);
      return;
    }
    if (authUrl) return;
    authUrl = valid;
    try { void options.onAuthUrl?.(valid); } catch { /* observer errors must not break login */ }
  };
  try {
    handle = await startAcp(cli, {
      signal,
      onNotification,
      requestTimeoutMs: options.requestTimeoutMs ?? 20_000,
      initTimeoutMs: options.initTimeoutMs ?? 25_000,
    });
    const channel = handle.channel;
    if (await readSignedIn(channel)) return 'signed-in';
    const methods = Array.isArray(handle.init.authMethods) ? handle.init.authMethods : [];
    if (!methods.some(method => (method.methodId ?? method.id) === 'internal')) {
      throw Error('WorkBuddy CLI 未提供国内站登录方式（authenticate: internal）');
    }
    authorizing = true;
    const deadline = Date.now() + timeoutMs;
    let authSettled = false;
    let authFailure;
    const authPromise = channel.request('authenticate', { methodId: 'internal' }, timeoutMs + 5000);
    authPromise.then((res) => {
      const returnedUrl = validateAuthUrl(res?.result?.authUrl ?? res?.result?.url);
      if (returnedUrl && !authUrl) {
        authUrl = returnedUrl;
        try { void options.onAuthUrl?.(returnedUrl); } catch { /* observer */ }
      }
      authSettled = true;
    }, error => {
      authFailure = error;
      authSettled = true;
    });
    while (true) {
      if (invalidError) throw invalidError;
      if (signal?.aborted) throw Error('WorkBuddy 登录已取消');
      if (authFailure) {
        const msg = authFailure instanceof Error ? authFailure.message : String(authFailure ?? '');
        if (!authUrl && /authentication\s+required|not\s+authenticated|unauthenticated|unsupported|not\s+found/i.test(msg)) {
          authorizing = false;
          handle?.close(undefined, true);
          handle = undefined;
          return await startWorkbuddyCliLoginFallback(cli, options);
        }
        throw authFailure;
      }
      if (channel.closed) {
        if (invalidError) throw invalidError;
        throw Error('WorkBuddy 登录通道已关闭');
      }
      try {
        if (await readSignedIn(channel, Math.min(20_000, Math.max(1000, deadline - Date.now())))) {
          return 'signed-in';
        }
      } catch (error) {
        if (invalidError) throw invalidError;
        if (authFailure) {
        const msg = authFailure instanceof Error ? authFailure.message : String(authFailure ?? '');
        if (!authUrl && /authentication\s+required|not\s+authenticated|unauthenticated|unsupported|not\s+found/i.test(msg)) {
          authorizing = false;
          handle?.close(undefined, true);
          handle = undefined;
          return await startWorkbuddyCliLoginFallback(cli, options);
        }
        throw authFailure;
      }
        if (channel.closed) throw error;
      }
      if (authSettled) {
        if (authFailure) {
        const msg = authFailure instanceof Error ? authFailure.message : String(authFailure ?? '');
        if (!authUrl && /authentication\s+required|not\s+authenticated|unauthenticated|unsupported|not\s+found/i.test(msg)) {
          authorizing = false;
          handle?.close(undefined, true);
          handle = undefined;
          return await startWorkbuddyCliLoginFallback(cli, options);
        }
        throw authFailure;
      }
        if (!authUrl) throw Error('WorkBuddy CLI 未返回登录地址');
        // The CLI may resolve authenticate slightly before its auth file lands;
        // keep checking until the login deadline instead of failing immediately.
      }
      if (Date.now() >= deadline) throw Error('WorkBuddy 登录超时，请在远端重新发起登录');
      await sleep(Math.min(pollMs, Math.max(10, deadline - Date.now())));
    }
  } finally {
    authorizing = false;
    handle?.close(invalidError, true);
  }
}

async function startWorkbuddyCliLoginFallback(cli, options = {}) {
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 180_000;
  const signal = options.signal;
  return await new Promise((resolve, reject) => {
    let settled = false;
    let emittedUrl = false;
    let output = '';
    const child = spawn(cli.node, [cli.entry, 'login'], {
      cwd: cli.cwd,
      env: cli.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try { if (child.pid && child.exitCode === null) killTree(child); } catch { /* ignore */ }
      if (err) reject(err);
      else resolve(value);
    };
    const onAbort = () => finish(Error('WorkBuddy 登录已取消'));
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => finish(Error('WorkBuddy 登录超时，请在远端重新发起登录')), timeoutMs);
    timer.unref?.();
    const scanChunk = chunk => {
      output += String(chunk);
      if (output.length > 32_768) output = output.slice(-16_384);
      if (!emittedUrl) {
        const match = output.match(/https:\/\/copilot\.tencent\.com\/login[^\s"'<>)]*/i);
        const valid = match ? validateAuthUrl(match[0]) : null;
        if (valid) {
          emittedUrl = true;
          try { void options.onAuthUrl?.(valid); } catch { /* observer */ }
        }
      }
    };
    child.stdout?.on('data', scanChunk);
    child.stderr?.on('data', scanChunk);
    child.on('error', err => finish(err));
    child.once('close', code => {
      if (code === 0) finish(null, 'signed-in');
      else finish(Error(emittedUrl ? 'WorkBuddy 扫码登录未完成，请重新发起' : 'WorkBuddy CLI 登录进程退出（code=' + code + '）'));
    });
  });
}

function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function acpSelect(options, category) {
  const config = (Array.isArray(options) ? options : []).find(item =>
    isRecord(item) && item.type === 'select' && (item.category === category ||
      (!item.category && (category !== 'thought_level' ? item.id === category :
        ['effort', 'reasoning_effort', 'thought_level'].includes(String(item.id))))));
  const id = textOf(config?.id);
  if (!id) return undefined;
  const choices = new Map();
  for (const item of (Array.isArray(config.options) ? config.options : [])) {
    if (!isRecord(item)) continue;
    const nested = Array.isArray(item.options) ? item.options : null;
    const group = nested ? textOf(item.name) || textOf(item.group) : undefined;
    for (const choice of nested ?? [item]) {
      if (!isRecord(choice)) continue;
      const value = textOf(choice.value);
      const description = textOf(choice.description);
      if (value && !choices.has(value)) {
        choices.set(value, {
          id: value,
          label: textOf(choice.name) || value,
          ...(description ? { description } : {}),
          ...(group ? { group } : {}),
        });
      }
    }
  }
  return { id, current: textOf(config.currentValue), choices: [...choices.values()] };
}

export function modelCatalogFromConfigOptions(configOptions) {
  const model = acpSelect(configOptions, 'model');
  const effort = acpSelect(configOptions, 'thought_level');
  const models = (model?.choices ?? []).slice(0, 120).map(choice => {
    const label = choice.id === 'hy4flash' ? 'Hy4 flash 付费版'
      : choice.id === 'hy4flash-free' ? 'Hy4 flash 免费版' : choice.label;
    return {
      ...choice, label,
      ...(choice.id === model?.current && effort?.choices.length ? {
        efforts: effort.choices.map(item => ({ id: item.id, label: item.label })),
        ...(effort.current ? { defaultEffort: effort.current } : {}),
      } : {}),
    };
  });
  const currentModel = model?.current || undefined;
  return { models, ...(currentModel ? { currentModel } : {}) };
}

export async function probeWorkbuddyModels(cli, options = {}) {
  const cwd = options.cwd || cli.cwd;
  try { mkdirSync(cwd, { recursive: true }); } catch { /* reported by spawn if unusable */ }
  const probeCli = { ...cli, cwd };
  let handle;
  try {
    handle = await startAcp(probeCli, {
      signal: options.signal,
      requestTimeoutMs: options.requestTimeoutMs ?? 30_000,
      initTimeoutMs: options.initTimeoutMs ?? 25_000,
    });
    const newResult = (await handle.channel.request('session/new', {
      cwd, mcpServers: [],
    }, options.requestTimeoutMs ?? 30_000)).result;
    const nativeId = newResult?.sessionId;
    if (!nativeId || typeof nativeId !== 'string') throw Error('WorkBuddy 未返回原生会话 ID');
    let configOptions = newResult?.configOptions;
    if (handle.init.agentCapabilities?.loadSession) {
      const loaded = (await handle.channel.request('session/load', {
        sessionId: nativeId, cwd, mcpServers: [],
      }, options.requestTimeoutMs ?? 30_000)).result;
      if (!loaded || (loaded.sessionId !== undefined && loaded.sessionId !== nativeId)) {
        throw Error('WorkBuddy 返回的会话与原会话不一致');
      }
      if (loaded.configOptions !== undefined) configOptions = loaded.configOptions;
    }
    const catalog = modelCatalogFromConfigOptions(configOptions);
    if (!catalog.models.length && !catalog.currentModel) throw Error('WorkBuddy 未返回可用模型');
    return catalog;
  } finally {
    handle?.close(undefined, true);
  }
}

// ---------------------------------------------------------------------------
// ACP turn execution
// ---------------------------------------------------------------------------

export function shouldAutoAllow({ auto, permission, autoDecisions } = {}) {
  return autoDecisions !== false && auto === true && permission === 'danger-full-access';
}

function modeForPermission(permission) {
  if (permission === 'danger-full-access') return 'fullAccess';
  if (permission === 'read-only') return 'plan';
  if (permission === 'workspace-write') return 'acceptEdits';
  return undefined;
}

function promptParts(message) {
  const parts = [{ type: 'text', text: String(message.prompt ?? '') }];
  for (const image of Array.isArray(message.images) ? message.images : []) {
    if (!image || typeof image.data !== 'string' || !image.data) continue;
    const mimeType = textOf(image.mimeType) || textOf(image.mediaType);
    if (!mimeType) continue;
    parts.push({ type: 'image', mimeType, data: image.data });
  }
  return parts;
}

export async function runAcpTurn(cli, message, options = {}) {
  const timeoutMs = Number(message.timeoutMs) > 0 ? Number(message.timeoutMs) : 90 * 60_000;
  let handle;
  let target;
  let prompting = false;
  const questions = createQuestionTurn(options.signal, timeoutMs, options.sendQuestion);
  let promptId;
  let permissionDenied = false;
  let chunks = [];
  const toolEvents = [];
  const onNotification = msg => {
    if (msg.method === '$/cancel_request') { questions.cancel(msg.params?.requestId ?? msg.params?.id); return; }
    if (msg.method !== 'session/update') return;
    const params = msg.params;
    if (target && params?.sessionId && params.sessionId !== target) return;
    if (!prompting) return;
    const update = params?.update;
    if (!update || typeof update !== 'object') return;
    const kind = update.sessionUpdate;
    if (kind === 'agent_message_chunk' && update.content?.type === 'text' &&
        typeof update.content.text === 'string') {
      chunks.push(update.content.text);
      options.onUpdate?.({ kind: 'text', text: update.content.text });
      return;
    }
    if (typeof kind === 'string' && kind.startsWith('tool_call')) {
      const event = {
        kind: 'tool_call',
        phase: kind,
        ...(typeof update.toolCallId === 'string' ? { toolCallId: update.toolCallId } : {}),
        ...(typeof update.title === 'string' ? { title: update.title } : {}),
        ...(typeof update.status === 'string' ? { status: update.status } : {}),
        ...(typeof update.kind === 'string' ? { toolKind: update.kind } : {}),
      };
      toolEvents.push(event);
      options.onUpdate?.(event);
    }
  };
  const onServerRequest = async msg => {
    const p = msg.params ?? {};
    const owned = prompting && (p.sessionId != null ? p.sessionId === target : promptId != null && p.requestId === promptId);
    if (msg.method === 'elicitation/create') return owned ? answerElicitation(questions, msg.id, p) : { action: 'cancel' };
    if (msg.method === '_codebuddy.ai/question') {
      const answers = owned && p.inputType === 'question' && await answerNativeQuestions(questions, msg.id, p.schema?.questions);
      return answers ? { outcome: 'submitted', answers } : { outcome: 'cancelled' };
    }
    if (msg.method !== 'session/request_permission') {
      throw Error('不支持该客户端操作');
    }
    const params = msg.params ?? {};
    if (!owned || params.sessionId !== target) return { outcome: { outcome: 'cancelled' } };
    const optionsList = Array.isArray(params.options) ? params.options : [];
    const allowOnce = optionsList.find(entry =>
      entry && entry.kind === 'allow_once' && typeof entry.optionId === 'string' && entry.optionId);
    if (options.autoApprove === true && allowOnce) {
      options.onUpdate?.({
        kind: 'permission', approved: true,
        ...(params.toolCall?.toolCallId ? { toolCallId: params.toolCall.toolCallId } : {}),
        optionId: allowOnce.optionId,
      });
      return { outcome: { outcome: 'selected', optionId: allowOnce.optionId } };
    }
    if (options.sendQuestion) return answerAcpPermission(questions, msg.id, params);
    permissionDenied = true;
    options.onUpdate?.({
      kind: 'permission', approved: false,
      ...(params.toolCall?.toolCallId ? { toolCallId: params.toolCall.toolCallId } : {}),
    });
    return { outcome: { outcome: 'cancelled' } };
  };
  try {
    handle = await startAcp(cli, {
      signal: questions.signal, questions: !!options.sendQuestion,
      onNotification,
      onServerRequest,
      requestTimeoutMs: options.requestTimeoutMs ?? 25_000,
      initTimeoutMs: options.initTimeoutMs ?? 25_000,
    });
    const channel = handle.channel;
    const mcpServers = Array.isArray(options.mcpServers) ? options.mcpServers : [];
    const requestedSession = textOf(message.nativeId) ||
      (typeof message.sessionId === 'string' &&
        /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(message.sessionId)
        ? message.sessionId : undefined);
    let opened;
    if (requestedSession) {
      if (!handle.init.agentCapabilities?.loadSession) {
        throw Error('WorkBuddy CLI 未提供原会话续接');
      }
      opened = (await channel.request('session/load', {
        cwd: cli.cwd, mcpServers, sessionId: requestedSession,
      }, 30_000)).result;
      if (!opened || (opened.sessionId !== undefined && opened.sessionId !== requestedSession)) {
        throw Error('WorkBuddy 返回的会话与原会话不一致');
      }
      target = requestedSession;
    } else {
      opened = (await channel.request('session/new', {
        cwd: cli.cwd, mcpServers,
      }, 30_000)).result;
      target = textOf(opened?.sessionId);
      if (!target) throw Error('WorkBuddy 未返回原生会话 ID');
      await options.onSession?.(target);
    }
    let config = opened?.configOptions;
    // Only auto-approved patrol turns may enter the CLI's fullAccess mode.
    // A manual session that merely carries the permission name must still hit
    // the interactive permission gate.
    const effectiveMode = options.autoApprove === true
      ? modeForPermission(options.permission)
      : options.permission === 'danger-full-access' ? undefined : modeForPermission(options.permission);
    const selections = [
      ['mode', effectiveMode, false],
      ['model', textOf(message.model), true],
      ['thought_level', textOf(message.effort), true],
    ];
    for (const [category, value, required] of selections) {
      if (!value) continue;
      const option = acpSelect(config, category);
      if (!option?.choices.some(choice => choice.id === value)) {
        if (!required) continue;
        throw Error(category === 'model'
          ? 'WorkBuddy 官方接口未提供所选模型或档位'
          : 'WorkBuddy 官方接口未提供所选推理档位');
      }
      if (option.current === value) continue;
      const changed = (await channel.request('session/set_config_option', {
        sessionId: target, configId: option.id, value,
      }, 30_000)).result;
      config = changed?.configOptions ?? config;
      const confirmed = acpSelect(config, category);
      if (category !== 'mode' && confirmed?.current !== value) {
        throw Error('WorkBuddy 未确认所选模型或档位');
      }
    }
    prompting = true;
    options.onSteerReady?.(async prepared => {
      if (!prompting || options.signal?.aborted) return false;
      const { result } = await channel.request('session/steer', {
        sessionId: target, contentBlocks: promptParts({ prompt: prepared.text, images: prepared.images }),
        clientUserMessageId: prepared.id,
      }, 30_000);
      if (typeof result?.steered !== 'boolean') throw Error('WorkBuddy 插话回执未确认');
      return result.steered;
    });
    const response = await channel.request('session/prompt', {
      sessionId: target,
      prompt: promptParts(message),
    }, null, id => { promptId = id; });
    const reply = response.result;
    if (reply?.sessionId && reply.sessionId !== target) throw Error('WorkBuddy 返回了其他会话的结果');
    if (permissionDenied) {
      throw Error('WorkBuddy 需要在客户端确认此授权，请确认后重试。');
    }
    if (reply?.stopReason !== 'end_turn') {
      throw Error('WorkBuddy 本轮未完成（' +
        String(reply?.stopReason ?? '缺少停止原因').slice(0, 60) + '）');
    }
    const result = chunks.join('').trim();
    if (!result) throw Error('WorkBuddy 未返回本次请求的文本回复');
    const catalog = modelCatalogFromConfigOptions(config);
    return {
      sessionId: target,
      reply: result.slice(0, 32000),
      toolEvents,
      ...(catalog.models.length || catalog.currentModel ? { settings: catalog } : {}),
    };
  } finally {
    prompting = false;
    questions.close();
    handle?.close(undefined, true);
  }
}

// ---------------------------------------------------------------------------
// Daemon loop
// ---------------------------------------------------------------------------

export function extractCommands(value, depth = 0) {
  if (depth > 4 || value == null) return [];
  if (typeof value === 'string') {
    return value.trim() === 'auth/start' ? [{ type: 'auth/start' }] : [];
  }
  if (Array.isArray(value)) return value.flatMap(item => extractCommands(item, depth + 1));
  if (typeof value !== 'object') return [];
  const commands = [];
  const add = item => {
    if (!item || item.type !== 'auth/start') return;
    commands.push(item);
  };
  for (const key of ['type', 'command', 'method', 'action', 'name', 'path', 'kind']) {
    if (value[key] === 'auth/start') {
      add({
        type: 'auth/start',
        ...(typeof value.requestId === 'string' ? { requestId: value.requestId } : {}),
      });
    }
  }
  if (value.authStart === true || value['auth/start'] === true) add({ type: 'auth/start' });
  if (value.auth === 'start' || value.auth === 'auth/start' || value.auth === true) {
    add({ type: 'auth/start' });
  }
  if (isRecord(value.auth) && (value.auth.action === 'start' || value.auth.type === 'auth/start' ||
      value.auth.start === true || value.auth.command === 'auth/start')) {
    add({ type: 'auth/start' });
  }
  for (const key of ['commands', 'directives', 'instructions', 'pendingCommands', 'controls']) {
    if (Array.isArray(value[key])) {
      for (const item of value[key]) commands.push(...extractCommands(item, depth + 1));
    }
  }
  for (const key of ['command', 'directive']) {
    if (isRecord(value[key])) commands.push(...extractCommands(value[key], depth + 1));
  }
  for (const key of ['message', 'messages']) {
    if (value[key] && typeof value[key] === 'object') {
      commands.push(...extractCommands(value[key], depth + 1));
    }
  }
  return commands;
}

function defaultConfigPath(env = process.env) {
  if (env.DAEX_WORKBUDDY_CONFIG) return env.DAEX_WORKBUDDY_CONFIG;
  return fileURLToPath(new URL('./workbuddy-remote.json', import.meta.url));
}

function cleanupLogValue(value, secrets = []) {
  return scrubSecrets(clean(String(value ?? '桥接错误')), secrets)
    .replace(/authUrl[^\s"']*/gi, 'authUrl=[已隐藏]');
}

// BEGIN generated resourceSampler (node apps/server/scripts/sync-bridge-sampler.mjs)
export function resourceSampler() {
  const instance = randomUUID();
  let previous, cooling = false, healthy = 0, lastStart = 0, lastActive = 0;
  return (active, configured, sample, now = Date.now()) => {
    if (active > lastActive) lastStart = now;
    lastActive = active;
    if (!sample) {
      const cores = cpus();
      const ticks = cores.reduce((v, c) => {
        v.idle += c.times.idle;
        v.total += Object.values(c.times).reduce((a, b) => a + b, 0);
        return v;
      }, { idle: 0, total: 0 });
      const cpu = previous && ticks.total > previous.total
        ? Math.max(0, Math.min(100, Math.round(100 * (1 - (ticks.idle - previous.idle) / (ticks.total - previous.total))))) : null;
      previous = ticks;
      const mib = bytes => Math.floor(bytes / 1048576);
      const heap = getHeapStatistics();
      sample = { cpu, totalMiB: mib(totalmem()), availableMiB: mib(freemem()),
        pid: process.pid, rssMiB: mib(process.memoryUsage.rss()), heapLimitMiB: mib(heap.heap_size_limit),
        heapPercent: Math.min(100, Math.ceil(100 * heap.used_heap_size / heap.heap_size_limit)) };
    }
    const { cpu, totalMiB, availableMiB, rssMiB, heapPercent } = sample;
    const reserve = Math.min(totalMiB * 0.35, Math.max(768, totalMiB * 0.15));
    const memory = availableMiB < reserve || heapPercent >= 85;
    const saturated = cpu !== null && cpu >= 90;
    if (memory || saturated) { cooling = true; healthy = 0; }
    else if (cooling) {
      healthy = availableMiB > reserve * 1.2 && heapPercent < 76 && cpu !== null && cpu < 78 ? healthy + 1 : 0;
      if (healthy >= 2) cooling = false;
    }
    const pressure = memory ? 'memory' : saturated ? 'cpu' : cooling ? 'recovering' : 'normal';
    // Ramp up after each launch. A large machine can continue growing; a
    // loaded host still renews every running session and sends its replies.
    const cost = Math.max(384, rssMiB / Math.max(1, active));
    const headroom = Math.max(0, Math.floor((availableMiB - reserve) / cost));
    const cap = Number.isFinite(configured) && configured >= 1 ? Math.max(0, Math.floor(configured) - active) : 100;
    const slots = cooling || (active && now - lastStart < 15000) ? 0
      : Math.min(cap, cpu === null || cpu >= 75 ? 1 : Math.max(1, Math.ceil(headroom / 8)), active ? headroom : 1, active + 1);
    return { instance, ...sample, pressure, active, slots, host: hostname(), platform: process.platform };
  };
}
// END generated resourceSampler

export function createWorkbuddyBridge(options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || fetch;
  const logger = options.logger || console;
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? 5000;
  const authProbeMs = options.authProbeMs ?? 60_000;
  const loginTimeoutMs = options.loginTimeoutMs ?? 180_000;
  const loginPollMs = options.loginPollMs ?? 1000;
  const modelProbeMs = options.modelProbeMs ?? 600_000;
  const presenceHeartbeatMs = options.presenceHeartbeatMs ?? 30_000;
  const workDir = options.workDir || options.dataDir || join(homedir(), '.daxe', 'workbuddy-remote', 'work');
  const dataDir = options.dataDir || join(homedir(), '.daxe', 'workbuddy-remote');
  const probeDir = join(dataDir, 'probe');
  const readConfig = () => {
    let value;
    if (typeof options.config === 'function') value = options.config();
    else if (options.config) value = options.config;
    else {
      const path = options.configPath || defaultConfigPath(env);
      value = JSON.parse(readFileSync(path, 'utf8'));
    }
    if (!value || typeof value !== 'object') throw Error('WorkBuddy 桥接配置无效');
    return value;
  };
  const send = (config, path, body) => post(config, path, body, fetchImpl);
  const state = {
    authState: 'missing',
    authUrl: undefined,
    authError: undefined,
    installProgress: undefined,
    models: [],
    currentModel: undefined,
  };
  let stopped = false;
  let timer;
  let polling = false;
  let identity;
  let proxy;
  let cli;
  let lastError = '';
  let reportedKey = '';
  let lastReportAt = 0;
  let lastProbeAt = 0;
  let lastInstallAttempt = 0;
  let lastModelProbeAt = 0;
  let probing = false;
  let modelProbing = false;
  let installing = false;
  let authBusy = null;
  const shutdown = new AbortController();
  const active = new Map();
  const steerInbox = createRemoteSteerInbox();
  const sampleResources = options.sampleResources ?? resourceSampler();
  const pendingReplies = new Map();

  const signalFor = ms => {
    const timeout = AbortSignal.timeout(ms);
    return options.signal
      ? AbortSignal.any([options.signal, shutdown.signal, timeout])
      : AbortSignal.any([shutdown.signal, timeout]);
  };
  const loginSignal = () => options.signal
    ? AbortSignal.any([options.signal, shutdown.signal]) : shutdown.signal;

  const secretsFor = (config) => {
    const source = config || identity || (options.config && typeof options.config === 'object' ? options.config : {});
    return [source?.key, source?.mcpKey, source?.token, ...workbuddyCredentialSecrets(source, env)];
  };
  const scrub = (value, config) => cleanupLogValue(value, secretsFor(config));

  function warn(error) {
    const reason = scrub(error?.message || error).slice(0, 200);
    if (reason !== lastError) logger.warn?.('[Daxe]', reason);
    lastError = reason;
  }

  function resetIdentityState() {
    state.authState = cli ? 'signed-out' : 'missing';
    state.authUrl = undefined;
    state.authError = undefined;
    state.installProgress = undefined;
    state.models = [];
    state.currentModel = undefined;
    reportedKey = '';
    lastReportAt = 0;
    lastProbeAt = 0;
    lastModelProbeAt = 0;
  }

  function resolveCli(config) {
    return resolveWorkbuddyCli(config, env, {
      configDir: workbuddyConfigDir(config, env),
      workDir,
    });
  }

  function heartbeatBody() {
    const body = {
      bridge: 'workbuddy',
      bridgeVersion: 4,
      authState: state.authState,
    };
    if (state.authUrl) body.authUrl = state.authUrl;
    if (state.authError) body.authError = state.authError;
    if (state.authState === 'installing' && state.installProgress) {
      body.installProgress = state.installProgress;
    }
    if (state.models.length) body.models = state.models;
    if (state.currentModel) body.currentModel = state.currentModel;
    return body;
  }

  async function reportHeartbeat(force = false) {
    if (!identity) return { ok: true };
    const config = identity;
    const body = heartbeatBody();
    const key = JSON.stringify(body);
    const now = Date.now();
    if (!force && key === reportedKey) return { ok: true };
    const check = await send(config, 'heartbeat', body);
    if (config.agentId && check?.agentId !== config.agentId) {
      throw Error('桥接凭据与目标智能体不匹配');
    }
    reportedKey = key;
    lastReportAt = now;
    try { handleDirectives(check); } catch { /* command errors are reported by their flow */ }
    return check ?? {};
  }

  async function ensureCli(config) {
    if (cli) return cli;
    if (installing) return undefined;
    if (config.autoInstall === false) return undefined;
    if (Date.now() - lastInstallAttempt < 30_000) return undefined;
    lastInstallAttempt = Date.now();
    installing = true;
    state.authState = 'installing';
    state.authError = undefined;
    state.installProgress = { stage: 'preparing' };
    try { await reportHeartbeat(true); } catch (error) { warn(error); }
    try {
      const entry = await installWorkbuddyCli({
        env, config,
        fetchImpl,
        onProgress: progress => { state.installProgress = progress; },
      });
      if (stopped || identity !== config) return undefined;
      const installed = resolveCli(config);
      if (!installed && existsSync(entry)) {
        const configDir = workbuddyConfigDir(config, env);
        cli = {
          node: config.cliNode || process.execPath,
          entry,
          cwd: config.workDir || workDir,
          env: withWorkbuddyConfigEnv(env, configDir),
          configDir,
        };
      } else {
        cli = installed;
      }
      if (cli) {
        state.authState = 'signed-out';
        state.authError = undefined;
      }
    } catch (error) {
      if (identity === config) {
        state.authState = 'missing';
        state.authError = scrub(error.message || error, config).slice(0, 240);
      }
      warn(error);
    } finally {
      installing = false;
      state.installProgress = undefined;
      if (identity === config) {
        try { await reportHeartbeat(true); } catch (error) { warn(error); }
      }
    }
    return cli;
  }

  async function refreshModels(config, force = false) {
    if (modelProbing || stopped || !cli) return;
    if (!force && Date.now() - lastModelProbeAt < modelProbeMs) return;
    modelProbing = true;
    lastModelProbeAt = Date.now();
    const modelCli = { ...cli, cwd: probeDir };
    try {
      const catalog = await probeWorkbuddyModels(modelCli, {
        signal: signalFor(60_000), cwd: probeDir,
      });
      if (stopped || identity !== config) return;
      state.models = catalog.models;
      state.currentModel = catalog.currentModel;
      state.authError = undefined;
      await reportHeartbeat(true);
    } catch (error) {
      if (identity === config && !stopped) {
        state.authError = ('模型探测失败：' + scrub(error.message || error, config)).slice(0, 240);
        try { await reportHeartbeat(true); } catch (reportError) { warn(reportError); }
      }
      warn(error);
    } finally {
      modelProbing = false;
    }
  }

  async function probeAuthOnce(forceModels = false) {
    if (probing || stopped || !identity) return;
    const config = identity;
    probing = true;
    lastProbeAt = Date.now();
    try {
      if (!cli) {
        await ensureCli(config);
        if (!cli || stopped || identity !== config) return;
      }
      const result = await probeWorkbuddyAuth(cli, { signal: signalFor(45_000) });
      if (stopped || identity !== config) return;
      if (result === 'signed-in') {
        const changed = state.authState !== 'signed-in';
        state.authState = 'signed-in';
        state.authUrl = undefined;
        state.authError = undefined;
        if (changed || forceModels || !state.models.length) {
          await reportHeartbeat(true);
          await refreshModels(config, true);
        }
      } else {
        const changed = state.authState !== 'signed-out';
        state.authState = 'signed-out';
        if (changed) {
          state.authUrl = undefined;
          state.models = [];
          state.currentModel = undefined;
          await reportHeartbeat(true);
        }
      }
    } catch (error) {
      if (identity === config && !stopped) {
        if (state.authState !== 'installing') state.authState = cli ? 'signed-out' : 'missing';
        state.authError = scrub(error.message || error, config).slice(0, 240);
        try { await reportHeartbeat(true); } catch (reportError) { warn(reportError); }
      }
      warn(error);
    } finally {
      probing = false;
    }
  }

  async function startAuthFlow() {
    if (authBusy) {
      if (state.authUrl) {
        try { await reportHeartbeat(true); } catch (error) { warn(error); }
      }
      return;
    }
    const config = identity;
    if (!config) return;
    if (state.authState === 'signed-in') {
      void refreshModels(config, true);
      return;
    }
    authBusy = (async () => {
      try {
        if (!cli && config.autoInstall !== false) await ensureCli(config);
        if (!cli) throw Error('WorkBuddy CLI 未安装');
        if (stopped || identity !== config) return;
        state.authUrl = undefined;
        state.authError = undefined;
        lastProbeAt = Date.now();
        await reportHeartbeat(true).catch(warn);
        const result = await startWorkbuddyLogin(cli, {
          signal: loginSignal(),
          timeoutMs: config.loginTimeoutMs ?? loginTimeoutMs,
          pollMs: config.loginPollMs ?? loginPollMs,
          onAuthUrl: url => {
            if (stopped || identity !== config) return;
            state.authState = 'signed-out';
            state.authUrl = url;
            state.authError = undefined;
            void reportHeartbeat(true).catch(warn);
            try { options.onAuthUrl?.(url); } catch { /* observer */ }
          },
        });
        if (stopped || identity !== config) return;
        if (result === 'signed-in') {
          state.authState = 'signed-in';
          state.authUrl = undefined;
          state.authError = undefined;
          await reportHeartbeat(true);
          await refreshModels(config, true);
        } else {
          state.authState = 'signed-out';
          state.authUrl = undefined;
          state.authError = 'WorkBuddy 扫码登录未完成，请重新发起';
          await reportHeartbeat(true);
        }
      } catch (error) {
        if (identity === config && !stopped) {
          state.authUrl = undefined;
          state.authError = scrub(error.message || error, config).slice(0, 300);
          if (state.authState !== 'installing' && state.authState !== 'missing') {
            state.authState = 'signed-out';
          }
          try { await reportHeartbeat(true); } catch (reportError) { warn(reportError); }
        }
        warn(error);
      } finally {
        lastProbeAt = Date.now();
        authBusy = null;
      }
    })();
    await authBusy;
  }

  function handleDirectives(response) {
    if (!response || typeof response !== 'object') return;
    const commands = extractCommands(response);
    let start = false;
    for (const command of commands) {
      if (command.type === 'auth/start') start = true;
    }
    if (start) void startAuthFlow();
  }

  async function sendReceipt(config, key, path, body) {
    try {
      const receipt = await send(config, path, body);
      if (receipt?.ok === false) throw Error('远端回执未被接受');
      pendingReplies.delete(key);
      return receipt;
    } catch (error) {
      pendingReplies.set(key, [path, body]);
      warn(error);
      return undefined;
    }
  }

  async function optionalPost(config, path, body) {
    try {
      return await send(config, path, body);
    } catch (error) {
      if (/ HTTP (400|404|405|409|422|501)\b/.test(String(error?.message || ''))) return undefined;
      throw error;
    }
  }

  async function renewLease(config, message, task, extra) {
    const enhanced = extra && Object.keys(extra).length > 0 ? extra : undefined;
    if (task) {
      try {
        await send(config, 'heartbeat', { runId: task.runId, ...(enhanced ?? {}) });
      } catch (error) {
        if (enhanced && / HTTP (400|422)\b/.test(String(error?.message || ''))) {
          await send(config, 'heartbeat', { runId: task.runId });
        } else {
          throw error;
        }
      }
      return;
    }
    if (!message.id) return;
    try {
      await send(config, 'chat/heartbeat', { id: message.id, ...(enhanced ?? {}) });
    } catch (error) {
      if (enhanced && / HTTP (400|422)\b/.test(String(error?.message || ''))) {
        await send(config, 'chat/heartbeat', { id: message.id });
      } else {
        throw error;
      }
    }
  }

  function mcpServersFor(config) {
    if (!Number.isInteger(config.mcpPort) || !/^[\w-]{43}$/.test(config.mcpKey || '')) return [];
    return [{
      type: 'http',
      name: 'daxe',
      url: `http://127.0.0.1:${config.mcpPort}/mcp`,
      headers: [{ name: 'Authorization', value: 'Bearer ' + config.mcpKey }],
    }];
  }

  function permissionFor(message, task, config) {
    const candidate = message.permission ?? task?.permission ?? task?.issue?.permission ?? config.permission;
    return typeof candidate === 'string' ? candidate : undefined;
  }

  function isAutoPatrol(message, task) {
    return Boolean(task) || message.auto === true || message.autoDispatch === true ||
      message.source === 'patrol' || message.origin === 'patrol' || message.patrol === true ||
      message.auto === 'patrol';
  }

  function runWork(config, message, task) {
    const key = task ? `task:${task.runId}` : message.sessionId;
    const receiptKey = task ? `task:${task.runId}` : `msg:${message.id}`;
    const permission = permissionFor(message, task, config);
    const auto = isAutoPatrol(message, task);
    const autoApprove = shouldAutoAllow({ auto, permission, autoDecisions: config.autoDecisions });
    const prompt = task
      ? textOf(task.issue?.promptText) || textOf(task.issue?.goal)
      : String(message.prompt ?? '');
    const controller = new AbortController();
    let remoteWorktreeDir;
    let streamText = '';
    let pendingText = '';
    let pendingTools = [];
    let recentEvents = [];
    let flushing = false;
    let closed = false;
    let heartbeatTimer;

    const buildProgress = (stage) => {
      const latestTool = recentEvents.at(-1);
      const summary = latestTool?.label || (streamText ? '正在生成回复' : undefined);
      if (!streamText && !recentEvents.length && !stage) return undefined;
      return {
        ...(stage ? { stage } : { stage: recentEvents.length ? 'tool' : 'responding' }),
        ...(summary ? { summary } : {}),
        ...(streamText ? { text: streamText.slice(-16000) } : {}),
        ...(recentEvents.length ? { events: recentEvents.slice(-8) } : {}),
      };
    };

    const flushProgress = async (stage) => {
      if (closed || flushing || (!pendingText && !pendingTools.length && !stage)) return;
      flushing = true;
      const extra = { activity: 'tool' };
      if (pendingTools.length) extra.toolCall = pendingTools[pendingTools.length - 1];
      if (pendingText) {
        extra.text = pendingText.slice(-2000);
        pendingText = '';
      }
      if (pendingTools.length) pendingTools = [];
      const progress = buildProgress(stage);
      if (progress) extra.progress = progress;
      try {
        await renewLease(config, message, task, extra);
      } catch (error) {
        warn(error);
      } finally {
        flushing = false;
      }
    };

    active.set(key, { id: message.id, kind: task ? 'task' : 'chat', sessionId: message.sessionId, controller });
    heartbeatTimer = setInterval(() => {
      if (closed) return;
      const extra = { activity: 'tool' };
      if (pendingText) { extra.text = pendingText.slice(-2000); pendingText = ''; }
      if (pendingTools.length) { extra.toolCall = pendingTools[pendingTools.length - 1]; pendingTools = []; }
      const progress = buildProgress();
      if (progress) extra.progress = progress;
      void renewLease(config, message, task, extra).catch(warn);
    }, heartbeatMs);
    heartbeatTimer.unref?.();

    const execution = (async () => {
      try {
        if (!task && message.id) {
          await optionalPost(config, 'chat/accept', {
            id: message.id, sessionId: message.sessionId,
          }).catch(() => undefined);
        }
        let prepared = {
          ...message,
          prompt,
          permission,
          ...((Number(message.timeoutMs) > 0 || Number(config.timeoutMs) > 0)
            ? { timeoutMs: Number(message.timeoutMs) > 0 ? Number(message.timeoutMs) : Number(config.timeoutMs) } : {}),
        };
        const remoteGit = message.remoteGit ?? task?.issue?.remoteGit;
        if (remoteGit?.remoteUrl) {
          await ensureRemoteGitCredential(config, remoteGit.remoteUrl, send).catch(warn);
          remoteWorktreeDir = await prepareRemoteWorktree(remoteGit, {
            root: config.gitRoot || options.gitRoot,
          });
          prepared = { ...prepared, cwd: remoteWorktreeDir };
        }
        const runCli = {
          ...cli,
          cwd: prepared.cwd || config.workDir || workDir,
        };
        if (!task && prepared.cwd && !existsSync(prepared.cwd)) {
          mkdirSync(prepared.cwd, { recursive: true });
        }
        if (!existsSync(runCli.cwd)) mkdirSync(runCli.cwd, { recursive: true });
        controller.signal.throwIfAborted();
        const result = await runAcpTurn(runCli, prepared, {
          signal: controller.signal,
          permission,
          autoApprove,
          sendQuestion: !task && message.liveQuestions ? data => send(config, 'chat/heartbeat', { id: message.id, ...data }) : undefined,
          mcpServers: mcpServersFor(config),
          onSteerReady: !task && message.liveSteer ? steer => steerInbox.register(message.id, steer) : undefined,
          onSession: task ? undefined : async nativeId => {
            const bound = await send(config, 'chat/bind', { id: message.id, nativeId });
            if (!bound?.ok) throw Error('无法绑定远程原会话');
          },
          onUpdate: event => {
            if (event.kind === 'text') {
              pendingText += event.text;
              streamText = (streamText + event.text).slice(-16000);
            } else if (event.kind === 'tool_call') {
              pendingTools.push(event);
              const label = `调用工具 ${event.title || event.name || event.toolName || 'tool'}`.slice(0, 200);
              recentEvents = [...recentEvents.slice(-11), { kind: 'tool', label }];
              void flushProgress('tool');
            }
            try { options.onUpdate?.(event); } catch { /* observer */ }
          },
        });
        if (!task) await steerInbox.close(message.id);
        if (remoteWorktreeDir && remoteGit) {
          await pushRemoteWorktree(remoteWorktreeDir, remoteGit);
        }
        const [path, body] = task
          ? ['report', { runId: task.runId, outcome: 'succeeded', summary: result.reply.slice(0, 6000) }]
          : ['chat/reply', { id: message.id, sessionId: message.sessionId, reply: result.reply }];
        await sendReceipt(config, receiptKey, path, body);
      } catch (error) {
        const detail = scrub(error?.message || 'WorkBuddy 执行失败', config).slice(0, 1000);
        const [path, body] = task
          ? ['report', { runId: task.runId, outcome: 'failed', summary: detail }]
          : ['chat/reply', { id: message.id, sessionId: message.sessionId, error: controller.signal.aborted ? '已手动停止' : detail }];
        await sendReceipt(config, receiptKey, path, body);
      } finally {
        closed = true;
        clearInterval(heartbeatTimer);
        active.delete(key);
        if (!task) await steerInbox.close(message.id);
      }
    })();
    void execution;
    return execution;
  }

  async function handleNewIdentity(config) {
    proxy?.close();
    proxy = undefined;
    pendingReplies.clear();
    cli = resolveCli(config);
    resetIdentityState();
    if (cli) cli = { ...cli, cwd: config.workDir || workDir };
    // Bind the loopback proxy before the first network round trip, holding MCP
    // requests until identity is verified by heartbeat (same as DSH bridge).
    // The first heartbeat is sent explicitly (identity is committed only after
    // it succeeds, so a wrong key/agent can be retried on the next tick).
    const body = heartbeatBody();
    const ready = send(config, 'heartbeat', body).then(check => {
      if (config.agentId && check?.agentId !== config.agentId) {
        throw Error('桥接凭据与目标智能体不匹配');
      }
      reportedKey = JSON.stringify(body);
      lastReportAt = Date.now();
    });
    try {
      const hasMcp = Number.isInteger(config.mcpPort) && /^[\w-]{43}$/.test(config.mcpKey || '');
      proxy = config.channel && hasMcp ? startMcpProxy(config, async (...args) => {
        await ready;
        return forward(...args, fetchImpl);
      }) : undefined;
      await ready;
    } catch (error) {
      void ready.catch(() => {});
      proxy?.close();
      proxy = undefined;
      throw error;
    }
    if (stopped) return;
    identity = config;
    void probeAuthOnce(true);
  }

  async function tick() {
    if (stopped || polling) return;
    polling = true;
    try {
      const next = readConfig();
      if (JSON.stringify(identity) !== JSON.stringify(next)) {
        if (active.size > 0) return;
        await handleNewIdentity(next);
        if (stopped || !identity) return;
      }
      const config = identity;
      for (const [key, [path, body]] of [...pendingReplies.entries()]) {
        await sendReceipt(config, key, path, body);
      }
      const probeEvery = Number(config.authProbeMs) > 0 ? Number(config.authProbeMs) : authProbeMs;
      const modelsEvery = Number(config.modelProbeMs) > 0 ? Number(config.modelProbeMs) : modelProbeMs;
      const presenceEvery = Number(config.presenceHeartbeatMs) > 0
        ? Number(config.presenceHeartbeatMs) : presenceHeartbeatMs;
      if (!probing && !installing && !authBusy && Date.now() - lastProbeAt >= probeEvery) {
        void probeAuthOnce(false);
      }
      if (cli && !probing && !installing && !authBusy && state.authState === 'signed-in' &&
          (!state.models.length || Date.now() - lastModelProbeAt >= modelsEvery)) {
        void refreshModels(config, true);
      }
      // Do not race a stale presence snapshot against authUrl/signed-in
      // transition heartbeats while an install, probe or login is in flight.
      if (!authBusy && !probing && !installing && Date.now() - lastReportAt >= presenceEvery) {
        try { await reportHeartbeat(true); } catch (error) { warn(error); }
      }
      const configuredMax = Number(config.maxConcurrency);
      const resources = sampleResources(active.size, configuredMax);
      const { slots } = resources;
      const poll = await send(config, 'chat/poll', {
        questionReady: true, steerReady: steerInbox.ready(),
        resources,
        bridgeVersion: 2,
        bridge: 'workbuddy',
        busy: options.updates?.trial || slots === 0 || state.authState === 'installing',
        maxMessages: Math.max(1, Math.min(100, slots)),
        activeSessionIds: [...active.values()]
          .filter(entry => entry.kind === 'chat' && entry.sessionId)
          .map(entry => entry.sessionId).slice(0, 200),
        acceptsImages: true,
        authState: state.authState,
        // The server's unified report path also consumes chat/poll. Keep the
        // pending login URL/error in this report too, otherwise the poll that
        // races a heartbeat would look like "signed-out without URL" and erase
        // the QR login address before the user can scan it.
        ...(state.authUrl ? { authUrl: state.authUrl } : {}),
        ...(state.authError ? { authError: state.authError } : {}),
        ...(state.models.length ? { models: state.models } : {}),
        ...(state.currentModel ? { currentModel: state.currentModel } : {}),
      });
      if (stopped) return;
      for (const entry of active.values()) {
        if (entry.kind === 'chat' && Array.isArray(poll?.cancelMessageIds) && poll.cancelMessageIds.includes(entry.id)) {
          entry.controller.abort(new Error('已手动停止'));
        }
      }
      steerInbox.receive(poll?.steers, (path, body) => send(config, path, body), warn);
      handleDirectives(poll);
      const incoming = Array.isArray(poll.messages) ? poll.messages : poll.message ? [poll.message] : [];
      if (options.updates && await options.updates.poll(config, (cfg, path, body) => forward(cfg, path, body, fetchImpl),
          !incoming.length && !active.size && !pendingReplies.size && !probing && !modelProbing && !installing && !authBusy && state.authState !== 'installing')) return;
      let started = 0;
      if (incoming.length && slots > 0) {
        for (const message of incoming) {
          if (!message || typeof message !== 'object') continue;
          if (!message.sessionId || typeof message.prompt !== 'string') continue;
          if (active.has(message.sessionId)) continue;
          if (!cli) {
            await optionalPost(config, 'chat/reply', {
              id: message.id, sessionId: message.sessionId,
              error: 'WorkBuddy CLI 未安装或正在安装，请稍后重试',
            }).catch(() => undefined);
            continue;
          }
          started++;
          void runWork(config, message);
        }
      }
      // Drain available patrol tasks while slots remain; each task owns its own
      // isolated ACP session/worktree and runs concurrently with chat turns.
      let remaining = state.authState === 'installing' ? 0 : slots - started;
      while (!stopped && cli && remaining > 0) {
        const { task } = await send(config, 'claim', {});
        if (!task?.runId) break;
        const taskKey = `task:${task.runId}`;
        if (active.has(taskKey)) break;
        remaining--;
        void runWork(config, { prompt: task.issue?.promptText || task.issue?.goal, sessionId: taskKey }, task);
      }
      if (active.size > 0) return;
      await yieldToEventLoop();
    } catch (error) {
      warn(error);
    } finally {
      polling = false;
    }
  }

  function start() {
    if (timer || stopped) return;
    timer = setInterval(() => void tick(), pollIntervalMs);
    void tick();
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    if (timer) clearInterval(timer);
    timer = undefined;
    shutdown.abort();
    for (const entry of active.values()) entry.controller.abort();
    active.clear();
    proxy?.close();
    proxy = undefined;
  }

  return {
    state,
    start,
    stop,
    tick,
    get polling() { return polling; },
    get activeCount() { return active.size; },
  };
}

// ---------------------------------------------------------------------------
// Standalone --login fallback and CLI entrypoint
// ---------------------------------------------------------------------------

function openExternal(url, env = process.env) {
  if (env.DAEX_WORKBUDDY_NO_BROWSER === '1') return;
  try {
    let child;
    if (process.platform === 'win32') {
      child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url],
        { windowsHide: true, stdio: 'ignore', detached: true });
    } else if (process.platform === 'darwin') {
      child = spawn('open', [url], { stdio: 'ignore', detached: true });
    } else {
      child = spawn('xdg-open', [url], { stdio: 'ignore', detached: true });
    }
    child.on('error', () => {});
    child.unref();
  } catch { /* opening a browser is best effort */ }
}

export async function runLoginCli(options = {}) {
  const env = options.env || process.env;
  const config = options.config || {};
  const log = options.log || (line => console.log(line));
  const error = options.error || (line => console.error(line));
  let cli = resolveWorkbuddyCli(config, env, {
    configDir: workbuddyConfigDir(config, env),
    workDir: config.workDir || options.workDir || tmpdir(),
  });
  try {
    if (!cli) {
      log('WorkBuddy CLI 未安装，正在自动安装（无需 npm 环境）…');
      const entry = await installWorkbuddyCli({
        env, config,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        onProgress: progress => {
          if (progress?.stage === 'downloading' && progress.total) {
            log(`下载 WorkBuddy CLI ${Math.round(progress.received / progress.total * 100)}%`);
          } else if (progress?.stage) {
            log('WorkBuddy CLI：' + progress.stage);
          }
        },
      });
      cli = resolveWorkbuddyCli(config, env, {
        configDir: workbuddyConfigDir(config, env),
        workDir: config.workDir || options.workDir || tmpdir(),
      }) || {
        node: config.cliNode || process.execPath,
        entry,
        cwd: config.workDir || options.workDir || tmpdir(),
        env: withWorkbuddyConfigEnv(env, workbuddyConfigDir(config, env)),
        configDir: workbuddyConfigDir(config, env),
      };
    }
    if (!cli) throw Error('WorkBuddy CLI 不可用');
    const result = await startWorkbuddyLogin(cli, {
      timeoutMs: config.loginTimeoutMs ?? options.loginTimeoutMs ?? 180_000,
      pollMs: config.loginPollMs ?? options.loginPollMs ?? 1000,
      signal: options.signal,
      onAuthUrl: url => {
        log('请在浏览器打开以下 WorkBuddy 国内站登录地址并扫码：\n' + url);
        if (options.open !== false) openExternal(url, env);
      },
    });
    if (result !== 'signed-in') throw Error('WorkBuddy 登录未完成');
    log('WorkBuddy 已登录，授权已保存到 ' + workbuddyConfigDir(config, env));
    return 0;
  } catch (failure) {
    error('[Daxe] ' + cleanupLogValue(failure?.message || failure,
      [config.key, config.mcpKey, config.token, ...workbuddyCredentialSecrets(config, env)]));
    return 1;
  }
}

function parseArgs(argv) {
  const args = { login: false, help: false, config: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--login') args.login = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--config') args.config = argv[++i];
    else if (arg.startsWith('--config=')) args.config = arg.slice('--config='.length);
  }
  return args;
}

const USAGE = [
  '用法：node workbuddy-remote-bridge.mjs [--config <workbuddy-remote.json>]',
  '      node workbuddy-remote-bridge.mjs --login [--config <workbuddy-remote.json>]',
].join('\n');

export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  const configPath = args.config || defaultConfigPath(env);
  let config;
  try {
    config = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch (error) {
    if (!args.login) {
      console.error('[Daxe] 无法读取 WorkBuddy 桥接配置：' + cleanupLogValue(error.message || error));
      return 1;
    }
    config = undefined;
  }
  if (args.login) {
    return runLoginCli({ config: config || {}, env });
  }
  if (!config) {
    console.error('[Daxe] 未找到 WorkBuddy 远程桥接配置：' + configPath);
    return 1;
  }
  const bridge = superviseBridge({ config, configPath, env, ...(config.bridgeOptions || {}) });
  const shutdown = () => {
    bridge.stop();
    setTimeout(() => process.exit(0), 50).unref?.();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  bridge.start();
  console.log('[Daxe] WorkBuddy 远程桥接已启动');
  return 0;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const invoked = realpathSync(resolvePath(process.argv[1])).toLowerCase();
    const self = realpathSync(fileURLToPath(import.meta.url)).toLowerCase();
    return invoked === self;
  } catch {
    return pathToFileURL(resolvePath(process.argv[1])).href === import.meta.url;
  }
}

if (isMainModule()) {
  main().then(code => {
    if (code) process.exitCode = code;
  }).catch(error => {
    console.error('[Daxe] ' + cleanupLogValue(error?.message || error));
    process.exitCode = 1;
  });
}

export function launchBridge(options, updates) {
  return createWorkbuddyBridge({ ...options, updates });
}

// BEGIN generated superviseBridge
import * as bridgeFs from 'node:fs';
import { fileURLToPath as bridgePath, pathToFileURL as bridgeURL } from 'node:url';

// Keep a single owner of the polling loop (including in the DSH plugin host).
// A candidate runs one busy poll before it may replace the installed script.
export function superviseBridge(options, entry = import.meta.url, initial = launchBridge, timeoutMs = 120000) {
  const file = bridgePath(entry);
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const metadata = source => /^\/\/ Daxe-Bridge: ([a-z]+) (\d+)\r?\n/.exec(source);
  const installed = readFileSync(file, 'utf8');
  const [, platform, build] = metadata(installed) || [];
  let current = { factory: initial, revision: Number(build), sha256: hash(installed) };
  let active, staged, timer, checking, closed = false, nextCheck = 0;
  const cleanFile = path => { try { bridgeFs.unlinkSync(path); } catch { /* already removed */ } };
  const paired = (candidate, config) => config.autoUpdate !== false && config.channel &&
    config.channel === candidate.channel && config.agentId === candidate.agentId && config.key === candidate.key;

  async function check(config, send) {
    // forward verifies the encrypted response, including request UUID and agent ID.
    // Use a separate route state so update failures cannot delay normal traffic.
    const result = await send({ ...config }, 'bridge/update', {
      platform, revision: current.revision, sha256: current.sha256,
    });
    if (closed || result.status !== 200) return;
    const { platform: target, revision, sha256, source } = JSON.parse(result.data);
    if (target !== platform || !Number.isSafeInteger(revision) || revision <= current.revision ||
        typeof source !== 'string' || source.length > 1024 * 1024 || hash(source) !== sha256 ||
        !source.startsWith('// Daxe-Bridge: ' + platform + ' ' + revision + '\n')) throw Error('invalid update');
    staged = { source, sha256, revision, channel: config.channel, agentId: config.agentId, key: config.key };
  }

  function commit(candidate) {
    const backup = file + '.' + randomUUID() + '.bak';
    if (hash(readFileSync(file)) !== current.sha256 || hash(readFileSync(candidate.path)) !== candidate.sha256)
      throw Error('bridge changed');
    bridgeFs.copyFileSync(file, backup, bridgeFs.constants.COPYFILE_EXCL);
    try {
      bridgeFs.renameSync(backup, file + '.bak');
      bridgeFs.renameSync(candidate.path, file);
    } finally { cleanFile(backup); }
    current = { factory: candidate.factory, revision: candidate.revision, sha256: candidate.sha256 };
    clearTimeout(timer);
    console.info('[Daxe] 远程桥接已更新', platform, current.revision);
  }

  async function rollback(trial) {
    if (closed || active !== trial || !trial.candidate) return;
    active = undefined;
    clearTimeout(timer);
    cleanFile(trial.candidate.path);
    nextCheck = Date.now() + 30 * 60000;
    console.warn('[Daxe] 桥接更新未通过启动验证，恢复旧版');
    await trial.bridge?.stop();
    if (!closed) await boot();
  }

  async function swap(previous, candidate) {
    const path = file + '.' + randomUUID() + '.mjs';
    try {
      if (hash(readFileSync(file)) !== current.sha256) throw Error('installed file changed');
      bridgeFs.writeFileSync(path, candidate.source, { flag: 'wx', mode: bridgeFs.statSync(file).mode & 0o777 });
      const module = await import(bridgeURL(path).href);
      if (closed || typeof module.launchBridge !== 'function') throw Error('invalid entry');
      await previous.bridge.stop();
      if (closed) { cleanFile(path); return; }
      await boot({ ...candidate, path, factory: module.launchBridge });
    } catch {
      cleanFile(path);
      console.warn('[Daxe] 桥接更新加载失败，保留旧版');
    }
  }

  async function boot(candidate) {
    const owner = { candidate };
    active = owner;
    const updates = {
      get trial() { return !!owner.candidate; },
      poll(config, send, idle) {
        if (closed || owner !== active) return true;
        if (owner.candidate) {
          try {
            if (!paired(owner.candidate, config)) throw Error('pairing changed');
            commit(owner.candidate);
            owner.candidate = undefined;
          } catch { void rollback(owner); }
          return true;
        }
        if (staged && !paired(staged, config)) staged = undefined;
        if (!platform || !config.channel || config.autoUpdate === false) return false;
        if (staged && idle) {
          const candidate = staged;
          staged = undefined;
          return swap(owner, candidate).then(() => true);
        }
        if (!checking && !staged && Date.now() >= nextCheck) {
          nextCheck = Date.now() + 5 * 60000;
          checking = check(config, send).catch(() => {
            console.warn('[Daxe] 暂时无法验证桥接更新，稍后自动重试');
          }).finally(() => { checking = undefined; });
        }
        return false;
      },
    };
    try {
      owner.bridge = (candidate || current).factory(options, updates);
      if (candidate) timer = setTimeout(() => void rollback(owner), timeoutMs);
      await owner.bridge.start();
    } catch (error) {
      if (!candidate) throw error;
      await rollback(owner);
    }
  }
  return {
    start: () => boot(),
    async stop() {
      closed = true;
      clearTimeout(timer);
      if (active?.candidate) cleanFile(active.candidate.path);
      await active?.bridge?.stop();
    },
  };
}
// END generated superviseBridge
