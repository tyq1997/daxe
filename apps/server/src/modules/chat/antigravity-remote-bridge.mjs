// Daxe-Bridge: antigravity 4
// Daxe remote Antigravity (agy) bridge.
//
// Standalone, zero-dependency ESM daemon. Install next to antigravity-remote.json:
//   node antigravity-remote-bridge.mjs --config /path/to/antigravity-remote.json
//
// The bridge speaks the exact Relay v4 wire protocol (directional HKDF keys,
// AES-256-GCM envelopes, LAN direct preferred, HTTPS /relay/exchange fallback)
// and drives the official `agy` headless stream-json CLI via stdin only.
// TAN-11236.
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID, createCipheriv, createDecipheriv, hkdfSync } from 'node:crypto';
import { accessSync, chmodSync, constants as fsConstants, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir, homedir, hostname, cpus, totalmem, freemem } from 'node:os';
import { getHeapStatistics } from 'node:v8';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

// Line-delimited JSON-RPC channel for native CLI conversations. Keeping the
// actual channel open is essential: sending another CLI invocation would
// create a different writer or wait for the current request to finish.
function createLiveRpc(child, { jsonrpc = false, signal, onNotification, onRequest } = {}) {
  let nextId = 0, buffer = '', closed = false;
  const pending = new Map();
  let end;
  const ended = new Promise(resolve => { end = resolve; });
  const send = message => {
    if (closed) throw Error('Native session channel closed');
    child.stdin.write(JSON.stringify({ ...(jsonrpc ? { jsonrpc: '2.0' } : {}), ...message }) + '\n');
  };
  const close = (error = Error('Native session channel closed')) => {
    if (closed) return;
    closed = true;
    for (const row of pending.values()) { clearTimeout(row.timer); row.reject(error); }
    pending.clear();
    end(error);
    signal?.removeEventListener('abort', abort);
  };
  const abort = () => close(signal.reason instanceof Error ? signal.reason : Error('Native session cancelled'));
  child.stdout.setEncoding('utf8').on('data', chunk => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message.method && message.id !== undefined) {
        Promise.resolve().then(() => onRequest?.(message) ?? {}).then(result => send({ id: message.id, result }),
          () => send({ id: message.id, error: { code: -32603, message: 'Unsupported request' } })).catch(() => {});
      } else if (message.method) {
        try { onNotification?.(message); } catch (error) { close(error); }
      } else if (pending.has(message.id)) {
        const row = pending.get(message.id);
        pending.delete(message.id);
        clearTimeout(row.timer);
        if (message.error) row.reject(Error(message.error.message || 'Native request failed'));
        else row.resolve(message.result);
      }
    }
  });
  child.stderr?.resume();
  child.stdin.on('error', close);
  child.once('error', close);
  child.once('close', () => close());
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  return {
    request(method, params, timeoutMs = 30_000, onId) {
      return new Promise((resolve, reject) => {
        if (closed) { reject(Error('Native session channel closed')); return; }
        const id = ++nextId;
        onId?.(id);
        const timer = timeoutMs === null ? undefined : setTimeout(() => {
          pending.delete(id);
          reject(Error('Native request timed out: ' + method));
        }, timeoutMs);
        timer?.unref?.();
        pending.set(id, { timer, resolve, reject });
        try { send({ id, method, params }); } catch (error) { close(error); }
      });
    },
    notify(method, params = {}) { send({ method, params }); },
    ended,
    close,
  };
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

export const name = 'daxe-antigravity-remote-bridge';
export const BRIDGE_VERSION = 2;
/** chat/heartbeat / task lease cadence while an agy turn is in flight. */
export const ACTIVITY_HEARTBEAT_MS = 20_000;
export const DEFAULT_POLL_INTERVAL_MS = 5_000;
export const DEFAULT_PRESENCE_HEARTBEAT_MS = 60_000;
export const DEFAULT_PROBE_INTERVAL_MS = 60_000;
export const DEFAULT_TURN_TIMEOUT_MS = 90 * 60_000;
export const DEFAULT_PROBE_TIMEOUT_MS = 60_000;
export const DEFAULT_LOGIN_PROBE_MS = 8_000;

export const AGY_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const AGY_EFFORT_OPTIONS = [
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
  { id: 'xhigh', label: 'Extra High' },
  { id: 'max', label: 'Max' },
];
export const AGY_MODES = ['default', 'accept-edits', 'auto', 'plan'];
export const AGY_STREAM_ARGS = ['--input-format', 'stream-json', '--output-format', 'stream-json'];

export const GEMINI_MANAGED_START = '<!-- daxe:antigravity:mcp:start -->';
export const GEMINI_MANAGED_END = '<!-- daxe:antigravity:mcp:end -->';

// ---------------------------------------------------------------------------
// Relay v4 (kept byte-for-byte compatible with dsh-remote-bridge.mjs)
// ---------------------------------------------------------------------------

// One authenticated envelope travels unchanged over LAN and HTTPS. Separate
// keys for the two directions prevent a request being accepted as a response.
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
  if (!/^[\w-]{43}$/.test(key) || !/^[a-f0-9]{64}$/.test(channel) || !agentId)
    throw Error('桥接配置无效');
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
  if (state.preferred && lan.includes(state.preferred))
    lan.unshift(...lan.splice(lan.indexOf(state.preferred), 1));
  async function send(origin, direct, ms) {
    const endpoint = origin + '/api/agent-worker/relay/' + (direct ? 'direct' : 'exchange');
    const res = await fetchImpl(endpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(ms),
      headers: { 'content-type': 'application/json' }, body: payload });
    if (!res.ok) throw Error((direct ? '局域网' : '云端中继') + ' HTTP ' + res.status +
      (res.status === 503 ? '，请检查 Daxe 是否登录并在线' : ''));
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
  try { return await send(cloud, false, 31000); }
  catch (error) {
    state.retry = 0;
    // A mobile worker can return to the LAN while the cloud is disconnected.
    if (lan.length && !triedLan) {
      for (const origin of lan) {
        try { return await send(origin, true, 1800); } catch { /* try next LAN origin */ }
      }
    }
    throw error;
  }
}

// The Antigravity MCP client uses a stable loopback endpoint. Both MCP and the
// chat loop share the same transport and failover state. No arbitrary proxies.
export function startMcpProxy(config, transport = forward, options = {}) {
  const { mcpPort, mcpKey } = config;
  if (!Number.isInteger(mcpPort) || mcpPort < 0 || mcpPort > 65535 || !/^[\w-]{43}$/.test(mcpKey))
    throw Error('MCP 本地端口或授权配置无效');
  const server = createServer(async (req, res) => {
    const address = server.address();
    const boundPort = address && typeof address === 'object' ? address.port : mcpPort;
    const done = code => { res.writeHead(code); res.end(); };
    if (req.headers.host !== '127.0.0.1:' + boundPort || req.headers.origin ||
        req.headers.authorization !== 'Bearer ' + mcpKey || req.url !== '/mcp') return done(403);
    if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return done(405); }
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
    } catch { return done(400); }
    try {
      const response = await transport(config, 'mcp', body);
      res.writeHead(response.status, { 'content-type': response.type || 'application/json', 'cache-control': 'no-store' });
      res.end(response.data);
    } catch { done(502); }
  });
  const onError = error => {
    if (typeof options.onError === 'function') options.onError(error);
    else if (!options.quiet) console.warn('[Daxe] 本地 MCP 端口不可用，请检查端口冲突并重载桥接');
  };
  server.on('error', onError);
  server.listen(mcpPort, '127.0.0.1');
  return server;
}

async function relayRequest(config, path, body, fetchImpl = fetch) {
  if (config.channel) {
    const result = await forward(config, path, body, fetchImpl);
    if (result.status < 200 || result.status >= 300) throw Error(path + ' HTTP ' + result.status);
    return JSON.parse(result.data);
  }
  const url = path === 'relay' ? config.relayUrl : config.origin + '/api/agent-worker/' + path;
  const res = await fetchImpl(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { Authorization: 'Bearer ' + config.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body) });
  if (!res.ok) throw Error(path + ' HTTP ' + res.status);
  return res.json();
}

function redactSecrets(value, config) {
  let result = String(value ?? '');
  for (const secret of [config?.key, config?.mcpKey, config?.token]) {
    if (typeof secret === 'string' && secret.length >= 8) result = result.split(secret).join('[已隐藏]');
  }
  return result
    .replace(/daxe_agent_[\w-]{24,}|Bearer\s+[\w.-]{20,}|"(?:key|mcpKey|channel)"\s*:\s*"[\w-]{43,}"/gi, '[已隐藏授权凭据]')
    .replace(
      /"(?:access_token|refresh_token|id_token|OPENAI_API_KEY|openai_api_key|api_key|password|secret)"\s*:\s*"[^"]*"/gi,
      '"[已隐藏授权凭据]"',
    )
    .replace(/\b(?:sk|ghp|gho|github_pat|xox[baprs])[-_][\w-]{16,}/g, '[已隐藏授权凭据]')
    .replace(
      /\b(?:key|mcpKey|token|access_token|refresh_token|id_token|OPENAI_API_KEY|api_key|password|secret)\b\s*[=:]\s*["']?[^\s"',}]+/gi,
      '[已隐藏授权凭据]',
    );
}

function cleanLog(value, config) {
  return redactSecrets(value, config).replace(/\s+/g, ' ').trim().slice(0, 240);
}

// ---------------------------------------------------------------------------
// agy headless protocol (kept in lockstep with packages/core antigravity-cli)
// ---------------------------------------------------------------------------

export function buildAgyUserMessageLine(prompt) {
  return `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`;
}

/** Map Daxe permission labels (and agy native modes) to official CLI flags. */
export function permissionToAgyArgs(permission) {
  const value = String(permission ?? '').trim().toLowerCase().replace(/_/g, '-');
  if (!value) return {};
  if (value === 'read-only' || value === 'readonly' || value === 'plan') return { mode: 'plan' };
  if (value === 'workspace-write' || value === 'workspacewrite' || value === 'accept-edits' ||
      value === 'acceptedits' || value === 'edit') return { mode: 'accept-edits' };
  if (value === 'danger-full-access' || value === 'dangerfullaccess' || value === 'full-access' ||
      value === 'bypasspermissions' || value === 'bypass-permissions' || value === 'skip-permissions' ||
      value === 'skippermissions' || value === 'full') return { skipPermissions: true };
  if (value === 'auto' || value === 'default') return { mode: value === 'default' ? undefined : 'auto' };
  return {};
}

function normalizeEffort(effort) {
  if (effort === undefined || effort === null || effort === '') return undefined;
  const value = String(effort).trim().toLowerCase();
  if (!AGY_EFFORT_LEVELS.includes(value)) throw Error(`Antigravity 不支持思考档位：${effort}`);
  return value;
}

export function buildAgyArgs(options = {}) {
  const args = [...AGY_STREAM_ARGS];
  const fromPermission = options.permission !== undefined ? permissionToAgyArgs(options.permission) : {};
  const mode = options.mode ?? fromPermission.mode;
  const skipPermissions = options.skipPermissions ?? fromPermission.skipPermissions ?? false;
  if (skipPermissions) args.push('--dangerously-skip-permissions');
  else if (mode && mode !== 'default') {
    if (!AGY_MODES.includes(mode)) throw Error(`Antigravity 不支持权限模式：${mode}`);
    args.push('--mode', mode);
  }
  if (options.model) args.push('--model', String(options.model).trim());
  const effort = normalizeEffort(options.effort);
  if (effort) args.push('--effort', effort);
  if (options.sandbox) args.push('--sandbox');
  if (typeof options.timeoutSeconds === 'number' && Number.isFinite(options.timeoutSeconds) && options.timeoutSeconds > 0)
    args.push('--print-timeout', `${Math.ceil(options.timeoutSeconds)}s`);
  if (options.addDirs) for (const dir of options.addDirs) if (typeof dir === 'string' && dir.trim()) args.push('--add-dir', dir);
  if (options.jsonSchema) args.push('--json-schema', String(options.jsonSchema));
  if (options.conversationId) args.push('--conversation', String(options.conversationId));
  else if (options.continueLatest) args.push('--continue');
  if (Array.isArray(options.extraArgs)) {
    for (const arg of options.extraArgs) if (typeof arg === 'string' && arg) args.push(arg);
  }
  return args;
}

/** Core-adapter compatible aliases. */
export function buildAgyStreamArgs(options = {}) {
  return buildAgyArgs(options);
}

export function buildAgyVersionArgs() {
  return ['--version'];
}

function isFile(path) {
  try { return statSync(path).isFile(); } catch { return false; }
}

function isExecutableFile(path, platform = process.platform) {
  if (!isFile(path)) return false;
  if (platform === 'win32') return true;
  try { accessSync(path, fsConstants.X_OK); return true; } catch { return false; }
}

function pathValueFromEnv(env) {
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'path') return env[key] ?? '';
  return '';
}

/**
 * Locate `agy`. Windows checks %LOCALAPPDATA%\agy\bin\agy.exe before PATH;
 * macOS/Linux use PATH only. A configured absolute binary wins.
 */
export function resolveAgyBinary(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const pathValue = options.pathValue ?? pathValueFromEnv(env);
  const isExecutable = options.isExecutable ?? (path => isExecutableFile(path, platform));
  const configured = typeof options.binary === 'string' ? options.binary.trim() : '';
  if (configured) {
    if (isAbsolute(configured) || /[\\/]/.test(configured)) return isExecutable(configured) ? configured : null;
    const found = searchPath(configured);
    return found;
  }
  function searchPath(command) {
    const exts = platform === 'win32'
      ? String(env.PATHEXT || env.Pathext || '.EXE;.CMD;.BAT;.COM').split(';').map(ext => ext.trim()).filter(Boolean)
      : [''];
    for (const dir of String(pathValue).split(delimiter)) {
      const cleanDir = dir.trim().replace(/^"|"$/g, '');
      if (!cleanDir) continue;
      for (const ext of exts) {
        const suffix = platform === 'win32' && !command.toLowerCase().endsWith(ext.toLowerCase()) ? ext : '';
        const candidate = join(cleanDir, command + suffix);
        if (isExecutable(candidate)) return candidate;
      }
      // Windows installations may expose an extensionless shim; try it last.
      if (platform === 'win32') {
        const bare = join(cleanDir, command);
        if (isExecutable(bare)) return bare;
      }
    }
    return null;
  }
  if (platform === 'win32') {
    const local = options.localAppData ?? env.LOCALAPPDATA ?? env.LocalAppData ??
      (env.USERPROFILE ? join(env.USERPROFILE, 'AppData', 'Local') : undefined);
    if (local) {
      const installed = join(local, 'agy', 'bin', 'agy.exe');
      if (isExecutable(installed)) return installed;
    }
  }
  return searchPath('agy');
}

function titleEffort(id) {
  if (id === 'xhigh') return 'Extra High';
  return id ? id[0].toUpperCase() + id.slice(1) : id;
}

function cloneEffortOptions() {
  return AGY_EFFORT_OPTIONS.map(item => ({ ...item }));
}

function modelEffortsFrom(value) {
  if (!Array.isArray(value) || !value.length) return cloneEffortOptions();
  const out = [];
  for (const item of value) {
    if (typeof item === 'string' && item.trim()) {
      const id = item.trim();
      out.push({ id, label: titleEffort(id) });
    } else if (item && typeof item === 'object' && typeof item.id === 'string' && item.id.trim()) {
      const id = item.id.trim();
      out.push({ id, label: typeof item.label === 'string' && item.label.trim() ? item.label.trim() : titleEffort(id) });
    }
  }
  return out.length ? out.slice(0, 12) : cloneEffortOptions();
}

/** Parse `agy models` output (`id<TAB>label`) into Daxe remote model entries. */
export function parseAgyModels(output) {
  const text = String(output ?? '').trim();
  if (!text) return [];
  const seen = new Map();
  const add = (id, label, efforts) => {
    const cleanId = typeof id === 'string' ? id.trim() : '';
    if (!cleanId || seen.has(cleanId)) return;
    const cleanLabel = typeof label === 'string' && label.trim() ? label.trim() : cleanId;
    seen.set(cleanId, {
      id: cleanId,
      label: cleanLabel,
      efforts: modelEffortsFrom(efforts),
    });
  };
  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed) ? parsed
        : Array.isArray(parsed?.models) ? parsed.models
          : Array.isArray(parsed?.items) ? parsed.items : [];
      for (const item of list) {
        if (typeof item === 'string') add(item, item);
        else if (item && typeof item === 'object') add(item.id ?? item.model ?? item.value, item.label ?? item.name, item.efforts);
      }
      if (seen.size) return [...seen.values()].slice(0, 120);
    } catch { /* fall through to line parsing */ }
  }
  const lines = text.split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    let parts;
    if (line.includes('\t')) parts = line.split('\t').map(part => part.trim());
    else if (/\s{2,}/.test(line)) parts = line.split(/\s{2,}/).map(part => part.trim());
    else parts = [line];
    const id = parts[0];
    if (!id) continue;
    if (/^(?:model|models|id|name|available(?:\s+models)?)$/i.test(id)) continue;
    if (/^[-=]{2,}$/.test(id) || /^[A-Za-z ]+:$/.test(id)) continue;
    if (parts.length === 1 && /\s/.test(id) && !/^[a-z0-9._:/-]+$/i.test(id)) continue;
    add(id, parts[1] ?? id, parts[2] ? parts[2].split(/[,\s]+/).filter(Boolean) : undefined);
    if (seen.size >= 120) break;
  }
  return [...seen.values()];
}

const AUTH_PATTERNS = [
  /authentication (?:required|failed|timed out)/i,
  /not logged in/i,
  /\bplease (?:run )?(?:sign|log)[ -]?in\b/i,
  /login required/i,
  /unauthori[sz]ed/i,
  /\b401\b/,
  /no credentials/i,
  /credential[s]? (?:were )?not found/i,
  /invalid (?:api.?key|token|grant)/i,
  /token (?:expired|invalid)/i,
  /accounts\.google\.com/i,
];
const QUOTA_PATTERNS = [
  /\bquota\b/i,
  /quota[_ ](?:exceeded|exhausted)/i,
  /insufficient[_ ]quota/i,
  /rate[ _-]?limit/i,
  /\b429\b/,
  /resource[_ ]exhausted/i,
  /out of credits/i,
  /credit balance/i,
  /usage limit/i,
  /too many requests/i,
  /额度|配额|限流|用尽/,
];
const NETWORK_PATTERNS = [
  /\bENOTFOUND\b/,
  /\bECONNREFUSED\b/,
  /\bECONNRESET\b/,
  /\bETIMEDOUT\b/,
  /getaddrinfo/i,
  /socket hang up/i,
  /network (?:error|unreachable|is unreachable)/i,
  /proxy connection failed/i,
  /\btimed? ?out\b/i,
  /fetch failed/i,
  /超时/,
];
const SANDBOX_PATTERNS = [
  /sandbox/i,
  /operation not permitted/i,
  /permission denied/i,
  /read-only file system/i,
  /approval required/i,
  /requires? (?:user )?approval/i,
  /not approved/i,
  /tool (?:call )?rejected/i,
  /soft[- ]?refus/i,
];
const FORBIDDEN_PATTERNS = [
  /\b403\b/,
  /\bforbidden\b/i,
  /not authorized/i,
  /access denied/i,
  /insufficient (?:permissions?|scopes?)/i,
];
const MODEL_PATTERNS = [
  /invalid model selection/i,
  /model .* is not recognized/i,
  /model .* not (?:found|available|supported)/i,
];
const ARGS_PATTERNS = [
  /unexpected argument/i,
  /unknown (?:flag|option)/i,
  /invalid (?:value|argument|option|effort|mode)/i,
];

function lastLine(value) {
  return String(value ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean).at(-1) ?? '';
}

/** Classify stderr/result errors for account-relay cooldown and safety gates. */
export function classifyAgyFailure(input = {}) {
  const errorText = input.error instanceof Error ? input.error.message : String(input.error ?? '');
  const stderr = String(input.stderr ?? '');
  const stdout = String(input.stdout ?? '');
  const agyStatus = String(input.agyStatus ?? '').trim().toUpperCase();
  const text = [errorText, stderr, stdout, agyStatus].join('\n');
  const message = (lastLine(errorText) || lastLine(stderr) || lastLine(stdout) || 'agy 执行失败').slice(0, 500);
  if (agyStatus === 'CANCELED' || agyStatus === 'INTERRUPTED')
    return { code: 'CANCELED', message: `运行已取消：${message}`, retryable: false };
  if (AUTH_PATTERNS.some(pattern => pattern.test(text)))
    return { code: 'AUTH', message: `未登录或凭据失效：${message}`, retryable: false };
  if (QUOTA_PATTERNS.some(pattern => pattern.test(text)))
    return { code: 'QUOTA', message: `配额/限流：${message}`, retryable: true };
  if (NETWORK_PATTERNS.some(pattern => pattern.test(text)))
    return { code: 'NETWORK', message: `网络不可达：${message}`, retryable: true };
  if (MODEL_PATTERNS.some(pattern => pattern.test(text)))
    return { code: 'MODEL', message: `模型不可用：${message}`, retryable: false };
  if (ARGS_PATTERNS.some(pattern => pattern.test(text)))
    return { code: 'ARGS', message: `参数被 CLI 拒绝：${message}`, retryable: false };
  if (FORBIDDEN_PATTERNS.some(pattern => pattern.test(text)))
    return { code: 'PERMISSION', message: `访问被拒绝（403）：${message}`, retryable: false };
  if (SANDBOX_PATTERNS.some(pattern => pattern.test(text)))
    return { code: 'SANDBOX', message: `沙箱/权限拒绝：${message}`, retryable: false };
  return {
    code: 'UNKNOWN',
    message: `agy 退出码 ${input.exitCode ?? 'null'}：${message}`,
    retryable: input.exitCode == null,
  };
}

export function conversationIdFromEvent(event) {
  if (!event || typeof event !== 'object') return null;
  const candidates = [
    event.conversation_id,
    event.init?.conversation_id,
    event.step_update?.conversation_id,
    event.result?.conversation_id,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return null;
}

function commandEnv(env) {
  return { ...process.env, ...(env ?? {}) };
}

function shellFor(binary, platform = process.platform) {
  return platform === 'win32' && /\.(?:cmd|bat)$/i.test(binary ?? '');
}

function execFileText(command, args, options = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(command, args, {
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      timeout: options.timeoutMs,
      cwd: options.cwd,
      env: commandEnv(options.env),
      shell: options.shell ?? false,
    }, (error, stdout, stderr) => {
      if (error) {
        try {
          error.stdout = String(stdout ?? '');
          error.stderr = String(stderr ?? '');
        } catch { /* ignore read-only error */ }
        rejectPromise(error);
        return;
      }
      resolvePromise({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

/**
 * Probe binary/version and the existing desktop login state. This reuses the
 * remote machine's own Antigravity credentials and never starts a login flow.
 */
export async function agyAccountUsage(binary, config, run = execFileText) {
  const args = config.binaryArgs ?? [];
  const opts = { env: config.env, cwd: config.cwd, timeoutMs: 8000, shell: shellFor(binary, process.platform) };
  const usage = { checkedAt: new Date().toISOString() };
  try {
    const status = await run(binary, [...args, 'login', '--status'], opts);
    const text = status.stdout + '\n' + status.stderr;
    if (/not (?:logged|signed) in|signed out|未登录/i.test(text)) return null;
    const email = /Signed in as\s+([^\s(]+@[^\s(]+)/i.exec(text)?.[1];
    if (email) usage.accountEmail = email;
  } catch (error) {
    const text = [error?.stdout, error?.stderr].join('\n');
    if (/not (?:logged|signed) in|signed out|未登录/i.test(text) || AUTH_PATTERNS.some((p) => p.test(text))) return null;
    // Older versions may only support the models probe.
  }
  try {
    const usageOpts = { ...opts, timeoutMs: 15000 };
    let result;
    try {
      result = await run(binary, [...args, '--no-server', 'usage', '--json'], usageOpts);
    } catch (error) {
      if (!/unknown (?:option|flag)|unrecognized|unexpected argument/i.test(error?.stderr ?? error?.message)) throw error;
      result = await run(binary, [...args, 'usage', '--json'], usageOpts);
    }
    const parsed = JSON.parse(result.stdout.trim());
    const data = parsed.command?.data ?? parsed.data ?? parsed;
    const groups = data.groups ?? [data];
    const available = groups.filter((g) => g.buckets?.some((b) => b.remaining_fraction != null || b.remainingFraction != null));
    const buckets = (available.find((g) => /gemini/i.test(g.name)) ?? available[0])?.buckets ?? [];
    for (const [key, label, seconds, name] of [['primary', '5h', 18000, /five hour/i], ['secondary', 'weekly', 604800, /weekly/i]]) {
      const row = buckets.find((b) => b.window === label || name.test(b.name) || (key === 'secondary' && b.window === '7d'));
      const fraction = row?.remaining_fraction ?? row?.remainingFraction;
      if (fraction == null || fraction === '' || !Number.isFinite(+fraction)) continue;
      const reset = Date.parse(row.reset_time ?? row.resetTime);
      usage[key] = {
        label, remainingPercent: Math.max(0, Math.min(100, Math.round(fraction * 100))),
        windowSeconds: seconds, resetAt: Number.isFinite(reset) ? new Date(reset).toISOString() : null,
      };
    }
  } catch { /* Missing quota is distinct from signed out. */ }
  return usage;
}

export async function probeAgyRuntime(options = {}) {
  const platform = options.platform ?? process.platform;
  const env = commandEnv(options.env);
  const binary = resolveAgyBinary({
    binary: options.binary,
    env,
    platform,
    pathValue: options.pathValue,
    localAppData: options.localAppData,
    isExecutable: options.isExecutable,
  });
  if (!binary) {
    return {
      present: false,
      binary: null,
      version: null,
      authState: 'missing',
      models: [],
      efforts: [],
      detail: '未找到 agy 可执行文件',
    };
  }
  const binaryArgs = Array.isArray(options.binaryArgs) ? options.binaryArgs : [];
  const shell = shellFor(binary, platform);
  let version = null;
  try {
    const result = await execFileText(binary, [...binaryArgs, '--version'], {
      timeoutMs: options.versionTimeoutMs ?? 8_000,
      env: options.env,
      cwd: options.cwd,
      shell,
    });
    version = (result.stdout || result.stderr || '').split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? null;
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return {
        present: false,
        binary: null,
        version: null,
        authState: 'missing',
        models: [],
        efforts: [],
        detail: '未找到 agy 可执行文件',
      };
    }
    // A non-zero --version still proves the binary exists; keep probing auth.
  }
  const base = {
    present: true,
    binary,
    version,
    models: [],
    efforts: cloneEffortOptions(),
  };
  try {
    const result = await execFileText(binary, [...binaryArgs, 'models'], {
      timeoutMs: options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
      env: options.env,
      cwd: options.cwd,
      shell,
    });
    const combined = `${result.stdout}\n${result.stderr}`;
    const models = parseAgyModels(result.stdout);
    if (AUTH_PATTERNS.some(pattern => pattern.test(combined)) && !models.length) {
      return { ...base, authState: 'signed-out', detail: cleanLog(lastLine(result.stderr) || lastLine(result.stdout), null) };
    }
    return { ...base, authState: 'signed-in', models };
  } catch (error) {
    const combined = `${error?.stderr ?? ''}\n${error?.stdout ?? ''}\n${error?.message ?? ''}`;
    const isAuth = AUTH_PATTERNS.some(pattern => pattern.test(combined));
    if (!isAuth && options.previousAuthState === 'signed-in' &&
        NETWORK_PATTERNS.some(pattern => pattern.test(combined))) {
      return { ...base, authState: 'signed-in', detail: cleanLog(lastLine(error?.message ?? ''), null) };
    }
    return {
      ...base,
      authState: 'signed-out',
      detail: cleanLog(lastLine(error?.stderr ?? '') || lastLine(error?.stdout ?? '') || error?.message || 'agy 未登录', null),
    };
  }
}

export function isAllowedAuthUrl(value) {
  try {
    const url = value instanceof URL ? value : new URL(String(value ?? ''));
    return url.protocol === 'https:' &&
      url.hostname === 'accounts.google.com' &&
      !url.username && !url.password &&
      (!url.port || url.port === '443');
  } catch { return false; }
}

export function extractGoogleAuthUrl(text) {
  const candidates = String(text ?? '').match(/https?:\/\/[^\s<>"']+/g) ?? [];
  for (const raw of candidates) {
    const cleaned = raw.replace(/[)\]},.;]+$/g, '');
    if (isAllowedAuthUrl(cleaned)) {
      try { return new URL(cleaned).href; } catch { /* ignore */ }
    }
  }
  return null;
}

/**
 * `auth/start`: inspect current login state and return guidance. If `agy login`
 * emits an OAuth URL, only https://accounts.google.com is ever surfaced.
 */
export async function handleAuthStart(options = {}) {
  const probe = await probeAgyRuntime({
    ...options,
    previousAuthState: undefined,
  });
  if (probe.authState === 'signed-in') {
    return {
      ok: true,
      authState: 'signed-in',
      started: false,
      url: null,
      message: 'Antigravity 已登录，可直接使用；桥接复用远端本机登录态，无需重复登录。',
    };
  }
  if (probe.authState === 'missing' || !probe.binary) {
    return {
      ok: false,
      authState: 'missing',
      started: false,
      url: null,
      message: '未找到 Antigravity CLI（agy）。请先在远端安装官方 agy，并确认它位于 PATH 或 %LOCALAPPDATA%\\agy\\bin\\agy.exe。',
    };
  }
  const platform = options.platform ?? process.platform;
  const binaryArgs = Array.isArray(options.binaryArgs) ? options.binaryArgs : [];
  const loginArgs = [...binaryArgs, ...(Array.isArray(options.loginArgs) ? options.loginArgs : ['login'])];
  let child;
  try {
    child = (options.spawnImpl ?? spawn)(probe.binary, loginArgs, {
      cwd: options.cwd,
      env: commandEnv(options.env),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: platform !== 'win32',
      shell: shellFor(probe.binary, platform),
    });
  } catch (error) {
    return {
      ok: false,
      authState: 'signed-out',
      started: false,
      url: null,
      message: `无法启动 agy login：${cleanLog(error?.message ?? error, null)}。请在远端本机终端执行 agy login 完成 Google 授权。`,
    };
  }
  const outcome = await new Promise(resolvePromise => {
    let settled = false;
    let output = '';
    let timer;
    const finish = value => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolvePromise(value);
    };
    const inspect = () => {
      const url = extractGoogleAuthUrl(output);
      if (url) {
        try { killProcessTree(child, platform); } catch { /* ignore */ }
        finish({ url, timedOut: false });
      }
      return url;
    };
    child.stdout?.on('data', chunk => {
      output = (output + String(chunk)).slice(-32768);
      inspect();
    });
    child.stderr?.on('data', chunk => {
      output = (output + String(chunk)).slice(-32768);
      inspect();
    });
    child.once('error', error => finish({ url: null, error }));
    child.once('close', (code, signal) => {
      if (settled) return;
      inspect();
      if (!settled) finish({ url: extractGoogleAuthUrl(output), exitCode: code, signal });
    });
    timer = setTimeout(() => {
      try { killProcessTree(child, platform); } catch { /* ignore */ }
      finish({ url: extractGoogleAuthUrl(output), timedOut: true });
    }, options.loginProbeMs ?? DEFAULT_LOGIN_PROBE_MS);
    timer.unref?.();
  });
  if (outcome.exitCode === 0) {
    const after = await probeAgyRuntime({
      ...options,
      previousAuthState: undefined,
    }).catch(() => null);
    if (after?.authState === 'signed-in') {
      return {
        ok: true,
        authState: 'signed-in',
        started: true,
        url: outcome.url ?? null,
        message: 'Antigravity 已登录，可直接使用。',
      };
    }
  }
  const url = outcome.url ?? null;
  return {
    ok: true,
    authState: 'signed-out',
    started: true,
    url,
    ...(outcome.timedOut ? { timedOut: true } : {}),
    ...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}),
    message: url
      ? `当前尚未登录 Antigravity。检测到 Google 官方 OAuth 地址（仅白名单 accounts.google.com）：\n${url}\n请在远端本机终端完成 \`agy login\` 授权；若链接已失效，请重新执行 \`agy login\`。`
      : '当前尚未登录 Antigravity。请在远端本机终端执行 `agy login` 并按提示完成 Google 授权；桥接会复用该登录态，无需在 Daxe 中额外登录。',
  };
}

export function killProcessTree(child, platform = process.platform) {
  if (!child || !child.pid) {
    try { child?.kill?.(); } catch { /* ignore */ }
    return;
  }
  if (platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 5000,
      });
    } catch { /* fall through */ }
    try { child.kill(); } catch { /* ignore */ }
    return;
  }
  try { process.kill(-child.pid, 'SIGKILL'); } catch {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }
}

/** ACP supports steering a running agy session by sending another prompt on its live channel. */
export async function runAgyLiveTurn(options) {
  const permission = permissionToAgyArgs(options.permission);
  const args = [...(options.binaryArgs ?? []), 'acp'];
  if (options.sandbox) args.push('--sandbox');
  if (permission.skipPermissions) args.push('--dangerously-skip-permissions');
  const questions = createQuestionTurn(options.signal, positiveInt(options.timeoutMs, DEFAULT_TURN_TIMEOUT_MS), options.sendQuestion);
  const { signal } = questions;
  const child = (options.spawnImpl ?? spawn)(options.binary, args, {
    cwd: options.cwd, env: commandEnv(options.env), stdio: ['pipe','pipe','pipe'],
    windowsHide: true, detached: process.platform !== 'win32', shell: shellFor(options.binary),
  });
  let sessionId = options.conversationId, running = false, echo;
  const pending = new Set();
  const promptIds = new Set();
  let reply = '';
  const channel = createLiveRpc(child, { jsonrpc: true, signal,
    onNotification(message) {
      const params = message.params ?? {};
      if (message.method === '$/cancel_request') { questions.cancel(params.requestId ?? params.id); return; }
      if (message.method !== 'session/update' || params.sessionId !== sessionId || !running) return;
      const update = params.update ?? {};
      const text = update.content?.type === 'text' ? update.content.text : '';
      if (update.sessionUpdate === 'agent_message_chunk' && typeof text === 'string') {
        reply += text;
        options.onEvent?.({ text });
      } else if (update.sessionUpdate === 'user_message_chunk' && echo && typeof text === 'string') {
        echo.received += text;
        if (echo.received.includes(echo.text)) echo.accept();
      } else if (String(update.sessionUpdate).startsWith('tool_call')) {
        options.onActivity?.({ kind: 'tool', detail: update.title || '调用工具' });
      }
    },
    onRequest(message) {
      const p = message.params ?? {};
      const owned = running && (p.sessionId != null ? p.sessionId === sessionId : promptIds.has(p.requestId));
      if (message.method === 'elicitation/create')
        return owned ? answerElicitation(questions, message.id, p) : { action: 'cancel' };
      if (!owned || message.method !== 'session/request_permission') return { outcome: { outcome: 'cancelled' } };
      const choice = p.options?.find(option => option.kind === 'allow_once');
      if (permission.skipPermissions && choice) return { outcome: { outcome: 'selected', optionId: choice.optionId } };
      return answerAcpPermission(questions, message.id, p);
    },
  });
  try {
    let init;
    try {
      init = await channel.request('initialize', { protocolVersion: 1, clientCapabilities: options.sendQuestion ? { elicitation: { form: {} } } : {},
        clientInfo: { name: 'Daxe', version: '1' } }, options.initTimeoutMs ?? 15_000);
    } catch (error) { throw Object.assign(error, { liveUnavailable: true }); }
    const method = sessionId ? (init?.agentCapabilities?.sessionCapabilities?.resume !== undefined ? 'session/resume' : 'session/load') : 'session/new';
    const opened = await channel.request(method, { cwd: options.cwd, mcpServers: [],
      ...(sessionId ? { sessionId } : {}) });
    if (sessionId && opened?.sessionId && opened.sessionId !== sessionId) throw Error('Antigravity original session mismatch');
    sessionId ??= opened?.sessionId;
    if (!sessionId) throw Error('Antigravity did not identify the session');
    let config = opened?.configOptions ?? [];
    let model = options.model, effort = options.effort;
    const choiceFor = category => config.find(option => option.category === category || option.id === category);
    const choices = option => (option?.options ?? []).flatMap(choice => choice.options ?? [choice]);
    if (model && !choices(choiceFor('model')).some(choice => choice.value === model)) {
      const match = /^(.*)-(xhigh|high|medium|low)$/i.exec(model);
      if (match && choices(choiceFor('model')).some(choice => choice.value === match[1])) {
        model = match[1]; effort ??= match[2].toLowerCase();
      }
    }
    for (const [category, value] of [['model', model], ['thought_level', effort], ['mode', permission.mode]]) {
      const choice = choiceFor(category);
      if (!value || !choice || choice.currentValue === value) continue;
      if (!choices(choice).some(option => option.value === value)) {
        if (category === 'mode' && value === 'auto') continue;
        throw Error('Antigravity model, effort or mode is not available: ' + value);
      }
      const changed = await channel.request('session/set_config_option', { sessionId, configId: choice.id, value });
      config = changed?.configOptions ?? config;
    }
    await options.onSession?.(sessionId);
    const parts = (text, images = []) => [{ type: 'text', text }, ...images.map(image => ({
      type: 'image', mimeType: image.mimeType ?? image.mediaType, data: image.data,
    }))];
    running = true;
    const first = channel.request('session/prompt', { sessionId, prompt: parts(options.prompt, options.images) }, null, id => promptIds.add(id));
    options.onSteerReady?.(async prepared => {
      if (!running || signal.aborted || echo) return false;
      let accept;
      const echoed = new Promise(resolve => { accept = () => resolve(true); });
      echo = { text: prepared.text, received: '', accept };
      const receipt = channel.request('session/prompt', { sessionId, prompt: parts(prepared.text, prepared.images) },
        null, id => promptIds.add(id)).then(result => {
        if (result?.sessionId && result.sessionId !== sessionId) throw Error('Antigravity steer session mismatch');
        if (result?.stopReason !== 'end_turn') throw Error('Antigravity steer acknowledgement unknown');
        return true;
      });
      pending.add(receipt);
      void receipt.finally(() => pending.delete(receipt)).catch(() => {});
      try { return await Promise.race([echoed, receipt]); }
      catch (error) { if (/already in flight|no active|not steerable/i.test(error.message)) return false; throw error; }
      finally { echo = undefined; }
    });
    const result = await first;
    await Promise.allSettled([...pending]);
    if (result?.sessionId && result.sessionId !== sessionId) throw Error('Antigravity turn session mismatch');
    if (result?.stopReason !== 'end_turn') throw Error('Antigravity turn did not complete');
    return { ok: true, reply: reply.trim(), conversationId: sessionId };
  } finally {
    running = false;
    questions.close();
    channel.close();
    child.stdin.end();
    killProcessTree(child, options.platform);
  }
}

/**
 * Run one headless agy turn. The prompt goes to stdin only. The LAST result
 * event's status is authoritative: exit code 0 with ERROR/CANCELED is failure.
 */
export async function runAgyTurn(options = {}) {
  const startedAt = Date.now();
  const platform = options.platform ?? process.platform;
  const env = commandEnv(options.env);
  const binary = options.binary ?? resolveAgyBinary({ env, platform, homeDir: options.homeDir }) ?? 'agy';
  const binaryArgs = Array.isArray(options.binaryArgs) ? options.binaryArgs : [];
  const conversationId = typeof options.conversationId === 'string' && options.conversationId.trim()
    ? options.conversationId.trim() : null;
  let args;
  try {
    args = buildAgyArgs({
      conversationId,
      model: options.model,
      effort: options.effort,
      permission: options.permission,
      mode: options.mode,
      skipPermissions: options.skipPermissions,
      sandbox: options.sandbox,
      timeoutSeconds: options.timeoutSeconds,
      addDirs: options.addDirs,
      jsonSchema: options.jsonSchema,
      extraArgs: options.extraArgs,
      continueLatest: options.continueLatest,
    });
  } catch (error) {
    return {
      ok: false, exitCode: null, signal: null, status: null, normalizedStatus: null,
      reply: '', conversationId, failure: {
        code: 'ARGS',
        message: error instanceof Error ? error.message : String(error),
        retryable: false,
      },
      args: [...binaryArgs], stderr: '', stdoutTail: '', invalidLines: 0, durationMs: Date.now() - startedAt,
    };
  }
  if (options.signal?.aborted) {
    return {
      ok: false, exitCode: null, signal: null, status: null, normalizedStatus: null,
      reply: '', conversationId,
      failure: { code: 'CANCELED', message: '运行已取消：Antigravity 尚未启动', retryable: false },
      args: [...binaryArgs, ...args], stderr: '', stdoutTail: '', invalidLines: 0, durationMs: Date.now() - startedAt,
    };
  }
  let child;
  try {
    child = (options.spawnImpl ?? spawn)(binary, [...binaryArgs, ...args], {
      cwd: options.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: platform !== 'win32',
      shell: shellFor(binary, platform),
    });
  } catch (error) {
    return {
      ok: false, exitCode: null, signal: null, status: null, normalizedStatus: null,
      reply: '', conversationId,
      failure: classifyAgyFailure({ error, exitCode: null }),
      args: [...binaryArgs, ...args], stderr: '', stdoutTail: '', invalidLines: 0, durationMs: Date.now() - startedAt,
    };
  }
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let stdoutTail = '';
  let stderr = '';
  let invalidLines = 0;
  let capturedConversationId = null;
  let terminalStatusRaw = null;
  let terminalError = '';
  let resultResponse = '';
  let resultStructured;
  let accumulatedText = '';
  let timedOut = false;
  let aborted = false;
  let timeoutTimer;
  const onActivity = typeof options.onActivity === 'function' ? options.onActivity : null;
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : null;

  const handleEvent = event => {
    onEvent?.(event);
    const id = conversationIdFromEvent(event);
    if (id) capturedConversationId = id;
    if (event.event === 'init') {
      onActivity?.({ kind: 'status', detail: 'running' });
      return;
    }
    if (event.event === 'step_update') {
      const step = event.step_update && typeof event.step_update === 'object' ? event.step_update : {};
      if (step.step_type === 'agent_response') {
        const text = step.text_delta ??
          (typeof step.text === 'string' ? step.text :
            typeof step.delta === 'string' ? step.delta :
              typeof step.content === 'string' ? step.content : '');
        if (typeof text === 'string' && text) accumulatedText += text;
        return;
      }
      if (step.step_type === 'tool') onActivity?.({ kind: 'tool', name: step.tool_name ?? step.tool_info?.name ?? 'tool' });
      else if (/^(?:thought|thinking|reasoning|planner_thought)$/.test(step.step_type ?? '')) onActivity?.({ kind: 'thinking' });
      return;
    }
    if (event.event === 'result') {
      const result = event.result && typeof event.result === 'object' ? event.result : {};
      terminalStatusRaw = typeof result.status === 'string' ? result.status : null;
      terminalError = typeof result.error === 'string' ? result.error : '';
      resultResponse = typeof result.response === 'string' ? result.response : '';
      resultStructured = result.structured_output;
    }
  };
  const handleLine = rawLine => {
    const line = rawLine.trim();
    if (!line) return;
    let event;
    try { event = JSON.parse(line); } catch { invalidLines += 1; return; }
    if (!event || typeof event !== 'object' || typeof event.event !== 'string') {
      invalidLines += 1;
      return;
    }
    handleEvent(event);
  };
  const flush = () => {
    const pending = buffer + decoder.end();
    buffer = '';
    if (pending.trim()) {
      for (const line of pending.split(/\r?\n/)) handleLine(line);
    }
  };
  try { child.stdin?.on('error', () => undefined); } catch { /* ignore */ }
  try { child.stdin?.end(buildAgyUserMessageLine(options.prompt)); } catch { /* close/error decides */ }
  child.stdout?.on('data', chunk => {
    const text = decoder.write(chunk);
    stdoutTail = (stdoutTail + text).slice(-200_000);
    buffer += text;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      handleLine(line);
    }
  });
  child.stderr?.on('data', chunk => {
    stderr = (stderr + String(chunk)).slice(-100_000);
  });
  const onAbort = () => {
    aborted = true;
    killProcessTree(child, platform);
  };
  if (options.signal) {
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener('abort', onAbort, { once: true });
  }
  const timeoutMs = Number(options.timeoutMs);
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child, platform);
    }, timeoutMs);
    timeoutTimer.unref?.();
  }
  const finished = await new Promise(resolvePromise => {
    let settled = false;
    const finish = (code, signal, spawnError) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      options.signal?.removeEventListener('abort', onAbort);
      flush();
      let reply = accumulatedText.trim();
      if (!reply && resultResponse.trim()) reply = resultResponse.trim();
      if (!reply && resultStructured !== undefined) {
        reply = typeof resultStructured === 'string' ? resultStructured.trim() : JSON.stringify(resultStructured);
      }
      const normalizedStatus = typeof terminalStatusRaw === 'string' ? terminalStatusRaw.trim().toLowerCase() : null;
      const ok = !aborted && !timedOut && !spawnError && code === 0 && normalizedStatus === 'success';
      let failure = null;
      if (!ok) {
        const input = {
          stderr,
          stdout: stdoutTail.slice(-40000),
          exitCode: code,
          ...(terminalStatusRaw ? { agyStatus: terminalStatusRaw.toUpperCase() } : {}),
        };
        if (spawnError) input.error = spawnError;
        else if (timedOut) input.error = new Error('agy 运行超时');
        else if (aborted) input.error = new Error('运行已取消');
        else if (!terminalStatusRaw) input.error = new Error('agy 未返回 result 终态');
        else if (terminalError) input.error = new Error(terminalError);
        else if (normalizedStatus !== 'success') input.error = new Error(`agy 以状态 ${terminalStatusRaw} 结束`);
        else if (code !== 0) input.error = new Error(`agy 退出码 ${code}`);
        failure = classifyAgyFailure(input);
        if (aborted && failure.code !== 'CANCELED') {
          failure = { ...failure, code: 'CANCELED', retryable: false, message: `运行已取消：${failure.message}` };
        }
      }
      resolvePromise({
        ok,
        exitCode: code,
        signal,
        status: terminalStatusRaw,
        normalizedStatus,
        reply,
        conversationId: capturedConversationId ?? conversationId ?? null,
        failure,
        args: [...binaryArgs, ...args],
        stderr: stderr.slice(-4000),
        stdoutTail: stdoutTail.slice(-4000),
        invalidLines,
        durationMs: Date.now() - startedAt,
      });
    };
    child.once('error', error => finish(null, null, error));
    child.once('close', (code, signal) => finish(code, signal, null));
  });
  return finished;
}

// ---------------------------------------------------------------------------
// Local MCP configuration (non-destructive merge + managed GEMINI rules)
// ---------------------------------------------------------------------------

function validObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function mergeMcpConfig(existing, serverEntry, serverName = 'daxe') {
  const base = validObject(existing) ? existing : {};
  const servers = base.mcpServers === undefined ? {} : base.mcpServers;
  if (!validObject(servers)) throw Error('mcp_config.json 的 mcpServers 不是对象，已跳过写入以保护用户配置');
  return {
    ...base,
    mcpServers: {
      ...servers,
      [serverName]: { ...(validObject(serverEntry) ? serverEntry : {}) },
    },
  };
}

function writeFileAtomic(path, content, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(temp, content, { encoding: 'utf8', mode });
  try { chmodSync(temp, mode); } catch { /* Windows ignores POSIX modes */ }
  try {
    renameSync(temp, path);
  } catch (error) {
    try {
      unlinkSync(path);
      renameSync(temp, path);
    } catch {
      try { unlinkSync(temp); } catch { /* ignore */ }
      throw error;
    }
  }
  try { chmodSync(path, mode); } catch { /* Windows ignores POSIX modes */ }
}

function readJsonObject(path) {
  if (!existsSync(path)) return { exists: false, value: {} };
  const raw = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
  if (!raw.trim()) return { exists: true, value: {} };
  try {
    const parsed = JSON.parse(raw);
    if (!validObject(parsed)) return { exists: true, invalid: true };
    return { exists: true, value: parsed };
  } catch {
    return { exists: true, invalid: true };
  }
}

export function buildGeminiManagedBlock(options = {}) {
  const serverName = options.serverName ?? 'daxe';
  const endpoint = options.endpoint ? String(options.endpoint) : '';
  const lines = [
    GEMINI_MANAGED_START,
    '## Daxe MCP 路由规则（由 Daxe 远程桥接自动维护，请勿手工修改此区块）',
    '',
  ];
  if (endpoint) lines.push(`- 本机已通过回环 MCP 代理接入 \`${serverName}\` 服务：\`${endpoint}\`。`);
  lines.push(
    '- 涉及 Daxe 的事项、项目、里程碑、标签、评论、依赖、智能体查询与派单、巡检/阻塞排查、知识库/团队记忆时，优先调用 `daxe` MCP 工具，不要用 shell 扫描本地会话目录或猜测数据。',
    '- 只读查询优先：get_workspace_info / get_daxe_mcp_guide / search_issues / get_issue / list_agents / list_patrol_tasks / search_team_memory / search_common_memory。',
    '- 执行事项时按 Daxe 说明操作（claim_issue → renew_issue_lease → report_issue_result）；写操作前核对参数与权限。',
    '- MCP 不可用时再使用等价的本机命令或接口，并在结果中说明原因。',
    '- 凭据仅保存在本机配置文件中，禁止在回复、日志或命令行打印。',
    GEMINI_MANAGED_END,
  );
  return lines.join('\n');
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function mergeGeminiMarkdown(existing, block) {
  const text = String(existing ?? '').replace(/^\uFEFF/, '');
  const pattern = new RegExp(`${escapeRegExp(GEMINI_MANAGED_START)}[\\s\\S]*?${escapeRegExp(GEMINI_MANAGED_END)}`, 'g');
  const matches = [...text.matchAll(pattern)];
  if (matches.length) {
    let output = '';
    let cursor = 0;
    let inserted = false;
    for (const match of matches) {
      output += text.slice(cursor, match.index);
      if (!inserted) {
        output += block;
        inserted = true;
      }
      cursor = match.index + match[0].length;
    }
    output += text.slice(cursor);
    return output;
  }
  const base = text.trimEnd();
  return `${base ? `${base}\n\n` : ''}${block}\n`;
}

export function writeManagedGemini(options = {}) {
  const target = options.path ?? join(options.homeDir ?? homedir(), '.gemini', 'GEMINI.md');
  const existing = typeof options.existing === 'string'
    ? options.existing
    : existsSync(target) ? readFileSync(target, 'utf8').replace(/^\uFEFF/, '') : '';
  const block = buildGeminiManagedBlock({ endpoint: options.endpoint, serverName: options.serverName });
  const next = mergeGeminiMarkdown(existing, block);
  const changed = next !== existing;
  if (changed) writeFileAtomic(target, next, 0o600);
  return { path: target, changed };
}

/**
 * Atomically merge the managed `daxe` MCP server entry and GEMINI routing rules.
 * Existing unrelated MCP servers, top-level fields and user markdown are kept.
 */
export function configureAntigravityMcp(options = {}) {
  const home = options.homeDir ?? homedir();
  const serverName = options.serverName ?? 'daxe';
  const mcpKey = options.mcpKey;
  if (typeof mcpKey !== 'string' || !mcpKey.trim()) throw Error('MCP 本地授权配置缺失');
  let endpoint = options.endpoint;
  if (!endpoint) {
    if (!Number.isInteger(options.mcpPort) || options.mcpPort < 1 || options.mcpPort > 65535)
      throw Error('MCP 本地端口无效');
    endpoint = `http://127.0.0.1:${options.mcpPort}/mcp`;
  }
  const entry = {
    disabled: false,
    serverUrl: endpoint,
    headers: { Authorization: `Bearer ${mcpKey}` },
  };
  if (Number.isFinite(options.timeoutSeconds) && options.timeoutSeconds > 0) entry.timeoutSeconds = options.timeoutSeconds;
  const paths = options.mcpConfigPath
    ? [resolve(options.mcpConfigPath)]
    : options.mcpConfigPaths?.length
      ? options.mcpConfigPaths.map(path => resolve(path))
      : [
          join(home, '.gemini', 'antigravity', 'mcp_config.json'),
          join(home, '.gemini', 'config', 'mcp_config.json'),
        ];
  const uniquePaths = [...new Set(paths)];
  const configs = [];
  for (const path of uniquePaths) {
    const read = readJsonObject(path);
    const existing = read.value ?? {};
    const servers = existing.mcpServers;
    if (servers !== undefined && !validObject(servers)) {
      configs.push({ path, changed: false, skipped: 'mcpServers 不是对象，已跳过写入以保护用户配置' });
      continue;
    }
    let backedUp;
    if (read.invalid) {
      backedUp = `${path}.bak-${Date.now()}`;
      try { copyFileSync(path, backedUp); } catch { /* backup is best effort */ }
    }
    const next = mergeMcpConfig(read.invalid ? {} : existing, entry, serverName);
    const text = `${JSON.stringify(next, null, 2)}\n`;
    let previousText = '';
    try { previousText = existsSync(path) ? readFileSync(path, 'utf8').replace(/^\uFEFF/, '') : ''; } catch { /* ignore */ }
    const changed = previousText !== text;
    if (changed) writeFileAtomic(path, text, 0o600);
    else { try { chmodSync(path, 0o600); } catch { /* ignore */ } }
    configs.push({
      path,
      changed,
      ...(backedUp ? { backedUp } : {}),
      ...(validObject(existing.mcpServers) ? { preserved: Object.keys(existing.mcpServers).filter(key => key !== serverName) } : {}),
    });
  }
  const geminiMdPath = options.geminiMdPath ?? join(home, '.gemini', 'GEMINI.md');
  const gemini = writeManagedGemini({
    path: geminiMdPath,
    endpoint,
    serverName,
    ...(typeof options.geminiExisting === 'string' ? { existing: options.geminiExisting } : {}),
  });
  return {
    mcpConfigPath: configs[0]?.path,
    mcpConfigPaths: configs.map(item => item.path),
    configs,
    geminiMdPath,
    geminiChanged: gemini.changed,
    changed: configs.some(item => item.changed) || gemini.changed,
  };
}

// ---------------------------------------------------------------------------
// Isolated remoteGit worktrees + encrypted credential sync
// ---------------------------------------------------------------------------

export function runGit(args, { cwd, input, timeoutMs = 120000, env } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('git', args, {
      ...(cwd ? { cwd } : {}),
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', ...(env ?? {}) },
      stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      rejectPromise(Error(`git ${args[0]} 超时`));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', error => { clearTimeout(timer); rejectPromise(error); });
    child.once('close', code => {
      clearTimeout(timer);
      if (code === 0) resolvePromise(stdout.trim());
      else rejectPromise(Error((stderr || stdout || `git ${args[0]} 退出码 ${code}`).trim().slice(0, 400)));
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

export async function ensureRemoteGitCredential(config, remoteUrl, requestImpl) {
  if (!remoteUrl || !/^https?:\/\//i.test(remoteUrl)) return;
  let hostKey = remoteUrl;
  try { hostKey = new URL(remoteUrl).origin; } catch { /* fallback */ }
  const cached = syncedGitHosts.get(hostKey);
  if (cached && cached > Date.now()) return;
  const send = typeof requestImpl === 'function'
    ? requestImpl
    : (path, body) => relayRequest(config, path, body);
  const res = await send('git/credential', { remoteUrl });
  if (res?.available && res.username && res.password) {
    const helper = await runGit(['config', '--global', '--get', 'credential.helper']).catch(() => '');
    if (!helper) await runGit(['config', '--global', 'credential.helper', 'store']).catch(() => {});
    const payload = `protocol=${res.protocol || 'https'}\nhost=${res.host}\n${res.path ? `path=${res.path}\n` : ''}username=${res.username}\npassword=${res.password}\n\n`;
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

export async function prepareRemoteWorktree(remoteGit, options = {}) {
  if (!remoteGit?.remoteUrl || !remoteGit?.base || !remoteGit?.branch)
    throw Error('remoteGit 元数据不完整');
  const home = options.homeDir ?? homedir();
  const root = options.root ?? join(home, '.dsh', 'daxe-patrol');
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
    const hasBase = await runGit(['cat-file', '-e', `${remoteGit.base}^{commit}`], { cwd: repoDir }).then(() => true, () => false);
    if (!hasBase) {
      await runGit(['fetch', '--no-tags', 'origin', remoteGit.base], { cwd: repoDir, timeoutMs: 300000 }).catch(() => {});
    }
    if (!existsSync(worktreeDir)) {
      await runGit(['worktree', 'prune'], { cwd: repoDir }).catch(() => {});
      const ref = (await runGit(['cat-file', '-e', `${remoteGit.base}^{commit}`], { cwd: repoDir }).then(() => true, () => false))
        ? remoteGit.base : 'origin/dev';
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
  await runGit(['push', '-u', 'origin', `HEAD:refs/heads/${remoteGit.branch}`, '--force'], { cwd: worktreeDir, timeoutMs: 180000 });
}

// ---------------------------------------------------------------------------
// Bridge daemon
// ---------------------------------------------------------------------------

function positiveInt(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback;
}

function isAuthStartMessage(message) {
  if (!message || typeof message !== 'object') return false;
  if (message.authStart === true || message.authAction === 'start' || message.auth === 'start') return true;
  for (const value of [message.kind, message.type, message.action, message.event, message.auth]) {
    if (typeof value === 'string' && /^(?:auth[/_.:-]?start|auth\.start|auth_start)$/i.test(value.trim())) return true;
  }
  return false;
}

function failureSummary(error) {
  const failure = error?.failure;
  if (failure?.message) {
    const prefix = failure.code ? `[${failure.code}] ` : '';
    return `${prefix}${failure.message}`;
  }
  return error instanceof Error ? error.message : String(error ?? 'Antigravity 执行失败');
}

function waitForListening(server) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (server.listening) return resolvePromise();
    const cleanup = () => {
      server.off('listening', onListening);
      server.off('error', onError);
    };
    const onListening = () => { cleanup(); resolvePromise(); };
    const onError = error => { cleanup(); rejectPromise(error); };
    server.once('listening', onListening);
    server.once('error', onError);
  });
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

export function createAntigravityBridge(rawConfig, options = {}) {
  if (!rawConfig || typeof rawConfig !== 'object') throw Error('桥接配置无效');
  const config = { ...rawConfig };
  const home = config.homeDir ?? options.homeDir ?? homedir();
  const fetchImpl = options.fetchImpl ?? fetch;
  const logger = options.logger ?? console;
  const channelPort = 32000 + ((Number.parseInt(String(config.channel ?? '').slice(0, 4), 16) || 0) % 20000);
  if (config.mcpPort === undefined) config.mcpPort = channelPort;
  const activityMs = positiveInt(config.activityHeartbeatMs ?? options.activityHeartbeatMs, ACTIVITY_HEARTBEAT_MS);
  const pollMs = positiveInt(config.pollIntervalMs ?? options.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS);
  const presenceMs = positiveInt(config.presenceHeartbeatMs ?? options.presenceHeartbeatMs, DEFAULT_PRESENCE_HEARTBEAT_MS);
  const probeMs = positiveInt(config.probeIntervalMs ?? options.probeIntervalMs, DEFAULT_PROBE_INTERVAL_MS);
  const probeTimeoutMs = positiveInt(config.probeTimeoutMs ?? options.probeTimeoutMs, DEFAULT_PROBE_TIMEOUT_MS);
  const versionTimeoutMs = positiveInt(config.versionTimeoutMs ?? options.versionTimeoutMs, 8_000);
  const loginProbeMs = positiveInt(config.loginProbeMs ?? options.loginProbeMs, DEFAULT_LOGIN_PROBE_MS);
  const turnTimeoutMs = positiveInt(config.timeoutMs ?? options.timeoutMs, DEFAULT_TURN_TIMEOUT_MS);
  const workRoot = config.workRoot ?? options.workRoot ?? join(home, '.dsh', 'daxe-patrol');
  const transport = (cfg, path, body) => forward(cfg, path, body, fetchImpl);
  const request = (cfg, path, body) => relayRequest(cfg, path, body, fetchImpl);
  const state = {
    present: false,
    binary: null,
    version: null,
    authState: 'missing',
    models: [],
    efforts: [],
    detail: '',
  };
  let stopped = false;
  let started = false;
  let timer = null;
  let polling = false;
  let probing = false;
  let proxy = null;
  let proxyPort = null;
  let proxyError = null;
  let verified = false;
  let probeRan = false;
  let lastProbeAt = 0;
  let lastPresenceAt = 0;
  let lastMcpApplyAt = 0;
  let reportedCatalogKey = '';
  let lastAuthGuidance = '';
  let lastError = '';
  const activeSessions = new Map();
  const sampleResources = options.sampleResources ?? resourceSampler();
  const pendingReplies = new Map();
  const conversations = new Map();
  // Legacy agy can wait for EOF instead of responding to ACP initialize.
  // After confirming print mode works, avoid blocking every queued turn on the same probe.
  let retryAcpAt = 0;
  const turnControllers = new Set();
  const chatControllers = new Map();
  const steerInbox = createRemoteSteerInbox();

  function warn(error) {
    if (stopped) return;
    const reason = cleanLog(error?.message ?? error ?? '桥接错误', config) || '桥接错误';
    if (reason !== lastError) logger.warn('[Daxe Antigravity]', reason);
    lastError = reason;
  }

  function catalogPayload() {
    const body = { authState: state.authState, accountUsage: state.accountUsage };
    if (state.version) body.version = state.version;
    if (state.models.length) body.models = state.models;
    if (state.efforts.length) body.efforts = state.efforts;
    if (config.model) body.currentModel = String(config.model);
    return body;
  }

  function presencePayload() {
    const body = { bridgeVersion: BRIDGE_VERSION, platform: 'antigravity', ...catalogPayload() };
    if (lastAuthGuidance) body.authGuidance = lastAuthGuidance.slice(0, 6000);
    return body;
  }

  async function sendPresence() {
    const path = config.channel ? 'heartbeat' : 'heartbeat?bridge=dsh-3';
    const check = await request(config, path, presencePayload());
    if (!config.agentId || check?.agentId !== config.agentId) throw Error('桥接凭据与目标智能体不匹配');
    lastPresenceAt = Date.now();
    reportedCatalogKey = JSON.stringify(catalogPayload());
    return check;
  }

  let accountProbe = 0;
  async function refreshProbe() {
    if (probing) return false;
    probing = true;
    const before = `${state.authState}|${state.version ?? ''}|${JSON.stringify(state.models)}`;
    try {
      const probe = await probeAgyRuntime({
        binary: config.binary,
        binaryArgs: config.binaryArgs,
        env: { ...process.env, ...(config.env ?? {}) },
        platform: process.platform,
        cwd: config.cwd,
        timeoutMs: probeTimeoutMs,
        versionTimeoutMs,
        previousAuthState: state.authState === 'missing' ? undefined : state.authState,
      });
      const generation = ++accountProbe;
      if (probe.authState === 'signed-in' && probe.binary) {
        void agyAccountUsage(probe.binary, config).then((usage) => {
          if (stopped || generation !== accountProbe || state.authState !== 'signed-in') return;
          if (usage === null) state.authState = 'signed-out';
          state.accountUsage = usage ?? undefined;
          if (verified) void sendPresence().catch(warn);
        }).catch(warn);
      }
      Object.assign(state, {
        accountUsage: undefined,
        present: probe.present,
        binary: probe.binary,
        version: probe.version,
        authState: probe.authState,
        models: probe.models,
        efforts: probe.efforts,
        detail: probe.detail ?? '',
      });
    } catch (error) {
      warn(error);
    } finally {
      probing = false;
      lastProbeAt = Date.now();
    }
    return before !== `${state.authState}|${state.version ?? ''}|${JSON.stringify(state.models)}`;
  }

  function applyMcpFiles(port) {
    if (config.autoConfigureMcp === false) return;
    const result = configureAntigravityMcp({
      homeDir: home,
      mcpPort: port,
      mcpKey: config.mcpKey,
      mcpConfigPath: config.mcpConfigPath,
      geminiMdPath: config.geminiMdPath,
      timeoutSeconds: config.mcpTimeoutSeconds,
    });
    lastMcpApplyAt = Date.now();
    for (const item of result.configs ?? []) {
      if (item.skipped) warn(new Error(item.skipped));
      if (item.backedUp) warn(new Error(`已备份无效的 mcp_config.json 到 ${item.backedUp}`));
    }
  }

  async function ensureProxy() {
    if (!config.channel) return;
    if (proxy) return;
    if (!Number.isInteger(config.mcpPort) || config.mcpPort < 0 || config.mcpPort > 65535) {
      warn(Error('MCP 本地端口无效'));
      return;
    }
    if (!/^[\w-]{43}$/.test(config.mcpKey ?? '')) {
      warn(Error('MCP 本地授权配置无效'));
      return;
    }
    proxyError = null;
    const server = startMcpProxy(config, transport, { onError: error => { proxyError = error; } });
    proxy = server;
    try {
      await waitForListening(server);
    } catch (error) {
      try { server.close(); } catch { /* ignore */ }
      proxy = null;
      warn(error);
      return;
    }
    if (proxyError) {
      try { server.close(); } catch { /* ignore */ }
      proxy = null;
      warn(proxyError);
      return;
    }
    const address = server.address();
    proxyPort = address && typeof address === 'object' ? address.port : config.mcpPort;
    try { applyMcpFiles(proxyPort); } catch (error) { warn(error); }
  }

  async function sendReceipt(cfg, key, path, body) {
    try {
      const receipt = await request(cfg, path, body);
      if (receipt?.ok === false) throw Error('远端回执未被接受');
      pendingReplies.delete(key);
    } catch (error) {
      pendingReplies.set(key, [path, body]);
      warn(error);
    }
  }

  async function execute(cfg, message, task) {
    let imageDir;
    function stageImages(images) {
      if (!Array.isArray(images) || !images.length) return [];
      imageDir = bridgeFs.mkdtempSync(join(tmpdir(), 'daxe-images-'));
      return images.map((image, index) => {
        const type = String(image?.mediaType ?? image?.mimeType ?? '').toLowerCase();
        if (!/^image\/(png|jpeg|jpg|webp|gif|bmp|avif)$/.test(type) || !image?.data || typeof image.data !== 'string')
          throw Error('无效或不支持的图片附件');
        const file = join(imageDir, index + '.' + type.slice(6));
        bridgeFs.writeFileSync(file, Buffer.from(image.data, 'base64'), { mode: 0o600 });
        return file;
      });
    }
    const sessionKey = task ? `task:${task.runId}` : message.sessionId;
    const receiptKey = task ? `task:${task.runId}` : `msg:${message.id}`;
    let latestProgress = null;
    let progressUnsupported = false;
    let lastProgressSentAt = 0;
    const sendAgyHeartbeat = async (progressOverride) => {
      if (stopped) return;
      if (task?.runId) {
        await request(cfg, 'heartbeat', { runId: task.runId }).catch(warn);
        return;
      }
      if (!message?.id) return;
      const progress = progressOverride ?? latestProgress;
      if (progress && !progressUnsupported) {
        try {
          await request(cfg, 'chat/heartbeat', { id: message.id, progress });
          return;
        } catch (error) {
          if (/ HTTP (400|422)\b/.test(String(error?.message || ''))) {
            progressUnsupported = true;
          } else {
            warn(error);
            return;
          }
        }
      }
      await request(cfg, 'chat/heartbeat', { id: message.id }).catch(warn);
    };
    const renew = setInterval(() => {
      void sendAgyHeartbeat();
    }, activityMs);
    renew.unref?.();
    let controller = null;
    let worktreeDir = null;
    try {
      if (!task && isAuthStartMessage(message)) {
        const result = await handleAuthStart({
          binary: state.binary ?? cfg.binary,
          binaryArgs: cfg.binaryArgs,
          env: { ...process.env, ...(cfg.env ?? {}) },
          cwd: cfg.cwd,
          platform: process.platform,
          loginArgs: cfg.loginArgs,
          loginProbeMs,
          spawnImpl: options.spawnImpl,
        });
        if (result.message) lastAuthGuidance = result.message;
        if (result.authState === 'signed-in') state.authState = 'signed-in';
        await sendPresence().catch(warn);
        const reply = result.message || '已检查 Antigravity 登录状态。';
        await sendReceipt(cfg, receiptKey, 'chat/reply', {
          id: message.id,
          sessionId: message.sessionId,
          reply: reply.slice(0, 32000),
        });
        return;
      }
      if (!task) {
        const login = await probeAgyRuntime({ binary: state.binary ?? cfg.binary, binaryArgs: cfg.binaryArgs,
          env: cfg.env, cwd: cfg.cwd, timeoutMs: probeTimeoutMs, versionTimeoutMs });
        if (login.authState !== 'signed-in' || state.authState !== 'signed-in') {
          if (login.authState !== 'signed-in') state.authState = login.authState;
          state.accountUsage = undefined;
          await sendPresence().catch(warn);
          throw new Error('请先在远程电脑上登录 Antigravity');
        }
      }
      let preparedMessage = message;
      const remoteGit = message.remoteGit ?? task?.remoteGit ?? task?.issue?.remoteGit;
      if (remoteGit?.remoteUrl) {
        await ensureRemoteGitCredential(cfg, remoteGit.remoteUrl, (path, body) => request(cfg, path, body)).catch(warn);
        worktreeDir = await prepareRemoteWorktree(remoteGit, { root: workRoot });
        preparedMessage = { ...message, cwd: worktreeDir };
      }
      const cwd = (task && worktreeDir) || preparedMessage.cwd || cfg.cwd || process.cwd();
      const imagePaths = stageImages(task ? [] : message.images);
      const prompt = task
        ? (task.issue?.promptText || task.issue?.goal || '')
        : [preparedMessage.prompt, ...imagePaths.map(path => '请读取所附图片：' + JSON.stringify(path))].join('\n');
      if (!prompt.trim()) throw Error('缺少 Antigravity 任务正文');
      const permission = message.permission ?? task?.permission ?? task?.issue?.permission ??
        task?.issue?.permissionMode ?? task?.runner?.permission ?? cfg.permission ?? cfg.permissionMode ??
        (cfg.skipPermissions ? 'danger-full-access' : cfg.mode ?? 'workspace-write');
      const model = (typeof message.model === 'string' && message.model.trim())
        || (typeof task?.issue?.model === 'string' && task.issue.model.trim())
        || (typeof task?.model === 'string' && task.model.trim())
        || (typeof task?.runner?.model === 'string' && task.runner.model.trim())
        || (typeof cfg.model === 'string' && cfg.model.trim()) || undefined;
      const effort = (typeof message.effort === 'string' && message.effort.trim())
        || (typeof task?.issue?.effort === 'string' && task.issue.effort.trim())
        || (typeof task?.effort === 'string' && task.effort.trim())
        || (typeof task?.runner?.effort === 'string' && task.runner.effort.trim())
        || (typeof cfg.effort === 'string' && cfg.effort.trim()) || undefined;
      const chatKey = task ? `task:${task.runId}` : `chat:${message.sessionId}`;
      let conversationId = task ? null : (message.nativeId || conversations.get(chatKey) || null);
      controller = new AbortController();
      turnControllers.add(controller);
      if (!task) chatControllers.set(message.id, controller);
      let agyStreamText = '';
      let agyEvents = [];
      const reportAgyProgress = (progress) => {
        if (task || !message?.id) return;
        latestProgress = progress;
        const now = Date.now();
        if (now - lastProgressSentAt < 2500) return;
        lastProgressSentAt = now;
        void sendAgyHeartbeat(progress);
      };
      const turnOptions = {
        binary: state.binary ?? cfg.binary,
        binaryArgs: cfg.binaryArgs,
        prompt, images: task ? [] : message.images,
        cwd,
        env: cfg.env,
        conversationId,
        model,
        effort,
        permission,
        sandbox: cfg.sandbox,
        timeoutSeconds: cfg.printTimeoutSeconds ?? cfg.timeoutSeconds,
        timeoutMs: turnTimeoutMs,
        addDirs: cfg.addDirs,
        jsonSchema: cfg.jsonSchema,
        extraArgs: cfg.extraArgs,
        signal: controller.signal,
        platform: process.platform,
        homeDir: home,
        spawnImpl: options.spawnImpl,
        onSession: task ? undefined : async nativeId => {
          if (!message.nativeId) {
            const bound = await request(cfg, 'chat/bind', { id: message.id, nativeId });
            if (bound?.ok === false) throw Error('Antigravity session binding failed');
          }
        },
        sendQuestion: !task && message.liveQuestions ? data => request(cfg, 'chat/heartbeat', { id: message.id, ...data }) : undefined,
        onSteerReady: !task && message.liveSteer ? steer => steerInbox.register(message.id, steer) : undefined,
        onActivity: (act) => {
          if (!act?.detail) return;
          const label = String(act.detail).slice(0, 200);
          agyEvents = [...agyEvents.slice(-11), { kind: act.kind === 'text' ? 'text' : 'tool', label }];
          reportAgyProgress({
            stage: act.kind === 'text' ? 'responding' : 'tool',
            summary: label,
            ...(agyStreamText ? { text: agyStreamText } : {}),
            events: agyEvents.slice(-8),
          });
        },
        onEvent: (ev) => {
          const text = typeof ev?.text === 'string'
            ? ev.text
            : typeof ev?.delta === 'string'
              ? ev.delta
              : typeof ev?.step_update?.text === 'string'
                ? ev.step_update.text
                : '';
          if (!text) return;
          agyStreamText = (agyStreamText + text).slice(-16000);
          reportAgyProgress({
            stage: 'responding',
            summary: agyEvents.at(-1)?.label || '正在生成回复',
            text: agyStreamText,
            ...(agyEvents.length ? { events: agyEvents.slice(-8) } : {}),
          });
        },
      };
      const tryLive = !task && (message.liveSteer || message.liveQuestions) && Date.now() >= retryAcpAt;
      const turn = tryLive ? await runAgyLiveTurn(turnOptions).catch(async error => {
        if (!error.liveUnavailable || controller.signal.aborted) throw error;
        const fallback = await runAgyTurn(turnOptions);
        if (fallback.ok && /timed out: initialize|method not found|unsupported/i.test(error.message)) {
          retryAcpAt = Date.now() + 60_000;
        }
        return fallback;
      }) : await runAgyTurn(turnOptions);
      if (!task) await steerInbox.close(message.id);
      if (turn.conversationId) {
        if (conversationId && turn.conversationId !== conversationId)
          throw Error('Antigravity 返回了不同的 conversation_id');
        if (!task) conversations.set(chatKey, turn.conversationId);
      }
      if (!turn.ok) {
        const error = Error(failureSummary({ failure: turn.failure }));
        error.failure = turn.failure;
        throw error;
      }
      if (!task && message.nativeId && turn.conversationId && message.nativeId !== turn.conversationId)
        throw Error('Antigravity 返回了不同的 conversation_id');
      if (!task && turn.conversationId && turn.conversationId !== message.nativeId &&
          /^(?:session-)?[0-9a-f-]{36}$/i.test(turn.conversationId)) {
        const bound = await request(cfg, 'chat/bind', { id: message.id, nativeId: turn.conversationId });
        if (bound?.ok === false) throw Error('无法绑定远程原会话');
      }
      if (worktreeDir && remoteGit) {
        await pushRemoteWorktree(worktreeDir, remoteGit);
      }
      const reply = (turn.reply || '').trim();
      if (task) {
        await sendReceipt(cfg, receiptKey, 'report', {
          runId: task.runId,
          outcome: 'succeeded',
          summary: (reply || 'Antigravity 已完成本轮执行。').slice(0, 6000),
        });
      } else {
        if (!reply) throw Error('Antigravity 未返回文本回复');
        await sendReceipt(cfg, receiptKey, 'chat/reply', {
          id: message.id,
          sessionId: message.sessionId,
          reply: reply.slice(0, 32000),
        });
      }
    } catch (error) {
      const detail = redactSecrets(failureSummary(error), config).slice(0, 2000);
      if (task?.runId) {
        await sendReceipt(cfg, receiptKey, 'report', {
          runId: task.runId,
          outcome: 'failed',
          summary: detail.slice(0, 6000),
        });
      } else if (message?.id) {
        await sendReceipt(cfg, receiptKey, 'chat/reply', {
          id: message.id,
          sessionId: message.sessionId,
          error: controller?.signal.aborted ? '已手动停止' : detail.slice(0, 2000),
        });
      }
    } finally {
      if (imageDir) {
        try { bridgeFs.rmSync(imageDir, { recursive: true, force: true, maxRetries: 3 }); } catch (err) { warn(err); }
      }
      clearInterval(renew);
      if (controller) turnControllers.delete(controller);
      if (!task) { chatControllers.delete(message.id); await steerInbox.close(message.id); }
      activeSessions.delete(sessionKey);
    }
  }

  async function tick() {
    if (stopped || polling) return;
    polling = true;
    try {
      await ensureProxy();
      if (!verified) {
        if (!probeRan) {
          await refreshProbe();
          probeRan = true;
        }
        await sendPresence();
        verified = true;
      } else {
        for (const [key, [path, body]] of [...pendingReplies.entries()]) {
          await sendReceipt(config, key, path, body);
        }
        if (Date.now() - lastPresenceAt >= presenceMs) await sendPresence().catch(warn);
        if (!probing && Date.now() - lastProbeAt >= probeMs) {
          void (async () => {
            const changed = await refreshProbe();
            if (changed) await sendPresence().catch(warn);
            if (proxyPort && Date.now() - lastMcpApplyAt >= probeMs) {
              try { applyMcpFiles(proxyPort); } catch (error) { warn(error); }
            }
          })().catch(warn);
        }
      }
      if (!verified || stopped) return;
      const catalogKey = JSON.stringify(catalogPayload());
      const pollExtras = catalogKey !== reportedCatalogKey ? catalogPayload() : {};
      const configuredMax = Number(config.maxConcurrency);
      const resources = sampleResources(activeSessions.size, configuredMax);
      const { slots } = resources;
      const poll = await request(config, 'chat/poll', {
        questionReady: true, steerReady: steerInbox.ready(),
        resources,
        bridgeVersion: BRIDGE_VERSION,
        busy: options.updates?.trial || slots === 0,
        maxMessages: Math.max(1, Math.min(100, slots)),
        activeSessionIds: [...activeSessions.keys()].slice(0, 200),
        acceptsImages: true,
        ...pollExtras,
      });
      if (stopped) return;
      steerInbox.receive(poll?.steers, (path, body) => request(config, path, body), warn);
      if (Array.isArray(poll?.cancelMessageIds)) {
        for (const id of poll.cancelMessageIds) chatControllers.get(id)?.abort(new Error('已手动停止'));
      }
      if (poll?.refreshQuota && Date.now() - lastProbeAt >= 5000) void refreshProbe().catch(warn);
      if (poll && (poll.authAction === 'start' || poll.auth === 'start' || poll.authStart === true ||
          [poll.control, poll.kind, poll.type, poll.action, poll.event].some(value =>
            typeof value === 'string' && /^(?:auth[/_.:-]?start|auth\.start|auth_start)$/i.test(value.trim())))) {
        const result = await handleAuthStart({
          binary: state.binary ?? config.binary,
          binaryArgs: config.binaryArgs,
          env: { ...process.env, ...(config.env ?? {}) },
          cwd: config.cwd,
          platform: process.platform,
          loginArgs: config.loginArgs,
          loginProbeMs,
          spawnImpl: options.spawnImpl,
        });
        lastAuthGuidance = result.message || lastAuthGuidance;
        if (result.authState === 'signed-in') state.authState = 'signed-in';
        await sendPresence().catch(warn);
      }
      const incoming = Array.isArray(poll?.messages) ? poll.messages : poll?.message ? [poll.message] : [];
      if (options.updates && await options.updates.poll(config, (cfg, path, body) => forward(cfg, path, body, fetchImpl),
          !incoming.length && !activeSessions.size && !pendingReplies.size && !probing)) return;
      if (incoming.length) {
        for (const message of incoming) {
          if (!message?.id || !message?.sessionId) continue;
          if (activeSessions.has(message.sessionId)) continue;
          activeSessions.set(message.sessionId, message.id);
          void execute(config, message).catch(warn);
        }
        return;
      }
      if (!slots || activeSessions.size > 0) return;
      const { task } = await request(config, 'claim', {});
      if (task?.runId && !stopped) {
        const taskKey = `task:${task.runId}`;
        if (!activeSessions.has(taskKey)) {
          activeSessions.set(taskKey, task.runId);
          void execute(config, { prompt: task.issue?.promptText || task.issue?.goal || '' }, task).catch(warn);
        }
      }
    } catch (error) {
      warn(error);
    } finally {
      polling = false;
    }
  }

  async function start() {
    if (started) return api;
    started = true;
    await tick();
    if (!stopped) {
      timer = setInterval(() => void tick(), pollMs);
    }
    return api;
  }

  async function stop() {
    if (stopped) return;
    stopped = true;
    if (timer) clearInterval(timer);
    timer = null;
    for (const controller of turnControllers) {
      try { controller.abort(); } catch { /* ignore */ }
    }
    turnControllers.clear();
    if (proxy) {
      const server = proxy;
      proxy = null;
      await new Promise(resolvePromise => {
        let settled = false;
        const finish = () => { if (!settled) { settled = true; resolvePromise(); } };
        try {
          server.close(finish);
          server.closeAllConnections?.();
        } catch { finish(); }
        const guard = setTimeout(finish, 1000);
        guard.unref?.();
      });
    }
  }

  const api = {
    start,
    stop,
    tick,
    get state() {
      return {
        ...state,
        models: state.models.map(item => ({ ...item })),
        efforts: state.efforts.map(item => ({ ...item })),
        verified,
        active: activeSessions.size,
        proxyPort,
      };
    },
    get config() { return { ...config }; },
  };
  return api;
}

// ---------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------

export function readBridgeConfig(argv = process.argv.slice(2), options = {}) {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const scriptDir = options.scriptDir ?? dirname(fileURLToPath(import.meta.url));
  let explicit = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--config') explicit = argv[index + 1] ?? null;
    else if (typeof arg === 'string' && arg.startsWith('--config=')) explicit = arg.slice('--config='.length);
  }
  explicit ??= env.DAXE_ANTIGRAVITY_CONFIG ?? env.DAXE_ANTIGRAVITY_REMOTE_CONFIG ?? null;
  const candidates = explicit
    ? [resolve(cwd, explicit)]
    : [
        join(scriptDir, 'antigravity-remote.json'),
        join(scriptDir, 'daxe-antigravity-remote.json'),
        join(cwd, 'antigravity-remote.json'),
        join(cwd, 'daxe-antigravity-remote.json'),
        join(homedir(), '.dsh', 'antigravity-remote.json'),
        join(homedir(), '.dsh', 'daxe-antigravity-remote.json'),
        join(homedir(), '.daxe', 'antigravity-remote.json'),
      ];
  for (const path of [...new Set(candidates)]) {
    if (!existsSync(path)) continue;
    const text = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
    const config = JSON.parse(text);
    if (!validObject(config)) throw Error('桥接配置必须是 JSON 对象');
    return { config, path };
  }
  throw Error(`找不到 Antigravity 远程桥接配置，请使用 --config <path>（已查找：${candidates.join(', ')}）`);
}

function isMainModule() {
  try {
    if (!process.argv[1]) return false;
    const entry = pathToFileURL(resolve(process.argv[1])).href;
    return process.platform === 'win32'
      ? entry.toLowerCase() === import.meta.url.toLowerCase()
      : entry === import.meta.url;
  } catch { return false; }
}

async function main(argv = process.argv.slice(2)) {
  const { config, path } = readBridgeConfig(argv);
  const bridge = superviseBridge({ config });
  let finished = false;
  let resolveDone;
  const done = new Promise(resolvePromise => { resolveDone = resolvePromise; });
  const shutdown = async reason => {
    if (finished) return;
    finished = true;
    try { await bridge.stop(); } catch { /* ignore */ }
    console.log(`[Daxe Antigravity] 远程桥接已停止（${reason}）`);
    resolveDone();
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK']) {
    try { process.once(signal, () => { void shutdown(signal); }); } catch { /* unsupported signal */ }
  }
  await bridge.start();
  console.log(`[Daxe Antigravity] 远程桥接已启动：${path}`);
  if (config.channel) console.log('[Daxe Antigravity] Relay v4 轮询与本地 MCP 代理已就绪。');
  await done;
}

if (isMainModule()) {
  main().catch(error => {
    console.error('[Daxe Antigravity] 启动失败：', cleanLog(error?.message ?? error, null));
    process.exitCode = 1;
  });
}

export function launchBridge(options, updates) {
  return createAntigravityBridge(options.config, { updates });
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
