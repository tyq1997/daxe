// Daxe-Bridge: codex 4
// Daxe remote Codex bridge (TAN-11235).
//
// A single-file, zero-runtime-dependency daemon that drives the official
// `codex` CLI for a remote Daxe device. Put it next to `codex-remote.json`:
//
//   node codex-remote-bridge.mjs [--config <path>] [--probe]
//   node codex-remote-bridge.mjs --login [--config <path>]
//
// Relay v4 (channel + AES-256-GCM, LAN direct first, HTTPS /relay/exchange
// fallback) is the same wire format as dsh-remote-bridge.mjs. Daxe sends
// `auth/start` either as a field/command on a chat/poll (or heartbeat)
// response, or through the optional `auth/poll` endpoint; this bridge reports
// the pending device-auth URL/code and final `signed-in` state through
// `auth/status` (when the host supports it) AND the presence heartbeat /
// chat/poll extras, so older hosts without the new routes keep working.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID, createCipheriv, createDecipheriv, hkdfSync } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir, homedir, hostname, cpus, totalmem, freemem } from 'node:os';
import { getHeapStatistics } from 'node:v8';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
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

export const name = 'daxe-codex-remote-bridge';
export const BRIDGE_VERSION = 1;
export const HEARTBEAT_INTERVAL_MS = 20_000;
export const DEFAULT_POLL_INTERVAL_MS = 5_000;
export const DEFAULT_PROBE_INTERVAL_MS = 30_000;
export const DEFAULT_PRESENCE_INTERVAL_MS = 30_000;
export const DEFAULT_TURN_TIMEOUT_MS = 90 * 60_000;
export const DEFAULT_MAX_CONCURRENCY = Infinity;
export const MCP_BLOCK_BEGIN = '# BEGIN Daxe MCP (managed)';
export const MCP_BLOCK_END = '# END Daxe MCP (managed)';
export const ROUTING_BLOCK_BEGIN = '<!-- daxe-mcp-routing:start -->';
export const ROUTING_BLOCK_END = '<!-- daxe-mcp-routing:end -->';
export const CODEX_SANDBOXES = ['read-only', 'workspace-write', 'danger-full-access'];
export const CODEX_APPROVALS = ['untrusted', 'on-failure', 'on-request', 'never'];
export const AUTH_HOSTS = ['auth.openai.com', 'chatgpt.com'];
export const DEFAULT_CODEX_MODELS = ['gpt-5-codex', 'gpt-5', 'gpt-4.1', 'o3', 'o4-mini'];

const UNSUPPORTED_HTTP = new Set([403, 404, 405]);

export function clean(value) {
  return String(value ?? '').replace(
    /daxe_agent_[\w-]{24,}|Bearer\s+[\w.~-]{16,}|sk-[A-Za-z0-9_-]{16,}|"(?:key|mcpKey|channel|access_token|refresh_token|id_token|OPENAI_API_KEY|password)"\s*:\s*"[^"]*"/gi,
    '[已隐藏授权凭据]',
  ).replace(
    /\b(?:key|mcpKey|token|access_token|refresh_token|id_token|OPENAI_API_KEY|api_key|password|secret)\b\s*[=:]\s*["']?[^\s"',}]+/gi,
    '[已隐藏授权凭据]',
  );
}

const tail = (text, max) => (text.length > max ? text.slice(-max) : text);
const firstNonEmptyLine = value => String(value ?? '').split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? '';
const positiveInt = (value, fallback) => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback;
};

function stripAnsi(value) {
  return String(value ?? '')
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b[@-_]/g, '');
}

// ---------------------------------------------------------------------------
// Relay v4 envelope: byte-for-byte compatible with dsh-remote-bridge.mjs.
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
  if (!/^[\w-]{43}$/.test(key) || !/^[a-f0-9]{64}$/.test(channel) || !agentId)
    throw Error('桥接配置无效');
  const state = routes.get(config) ?? { retry: 0 };
  routes.set(config, state);
  // Keep a failed pickup or receipt across poll ticks. Losing the response
  // must not cause a second claim even when LAN also failed.
  const repeatable = ['claim', 'chat/poll', 'chat/reply', 'report', 'chat/accept', 'auth/status', 'auth/poll'].includes(path);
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
    const res = await fetchImpl(endpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(ms),
      headers: { 'content-type': 'application/json' }, body: payload,
    });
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
    if (lan.length && !triedLan) {
      for (const origin of lan) {
        try { return await send(origin, true, 1800); } catch { /* fall through */ }
      }
    }
    throw error;
  }
}

async function post(config, path, body, fetchImpl = fetch) {
  if (config.channel) {
    const result = await forward(config, path, body, fetchImpl);
    if (result.status < 200 || result.status >= 300) {
      const error = new Error(path + ' HTTP ' + result.status);
      error.status = result.status;
      error.path = path;
      throw error;
    }
    if (!result.data) return {};
    try { return JSON.parse(result.data); } catch { return result.data; }
  }
  const url = path === 'relay' ? config.relayUrl : String(config.origin ?? '').replace(/\/+$/, '') + '/api/agent-worker/' + path;
  const res = await fetchImpl(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { Authorization: 'Bearer ' + config.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const error = new Error(path + ' HTTP ' + res.status);
    error.status = res.status;
    error.path = path;
    throw error;
  }
  return res.json();
}

function isUnsupported(error) {
  if (!error) return false;
  if (UNSUPPORTED_HTTP.has(error.status)) return true;
  return /\bHTTP (?:403|404|405)\b/.test(String(error.message || ''));
}

// Stable loopback Streamable HTTP endpoint for Codex MCP tools. The same
// encrypted relay transport is used for MCP requests.
export function startMcpProxy(config, transport = forward) {
  const { mcpPort, mcpKey } = config;
  if (!Number.isInteger(mcpPort) || mcpPort < 1024 || mcpPort > 65535 || !/^[\w-]{43}$/.test(mcpKey))
    throw Error('MCP 本地端口或授权配置无效');
  const server = createServer(async (req, res) => {
    const done = code => { res.writeHead(code); res.end(); };
    if (req.headers.host !== '127.0.0.1:' + mcpPort || req.headers.origin ||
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
  server.on('error', () => console.warn('[Daxe Codex] 本地 MCP 端口不可用，请检查端口冲突'));
  server.listen(mcpPort, '127.0.0.1');
  return server;
}

export async function closeServer(server) {
  if (!server) return;
  await new Promise(resolveClose => {
    let finished = false;
    const finish = () => { if (!finished) { finished = true; resolveClose(); } };
    const timer = setTimeout(finish, 800);
    timer.unref?.();
    try {
      server.close(() => { clearTimeout(timer); finish(); });
      server.closeAllConnections?.();
    } catch { clearTimeout(timer); finish(); }
  });
}

// ---------------------------------------------------------------------------
// Managed Codex config / AGENTS.md blocks.
// ---------------------------------------------------------------------------

const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function readTextIfFile(path) {
  if (!existsSync(path)) return '';
  if (!lstatSync(path).isFile()) throw Error('非普通配置文件：' + path);
  return readFileSync(path, 'utf8');
}

function atomicWrite(path, text) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temp, text, { flag: 'wx', mode: 0o600 });
    renameSync(temp, path);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}

/**
 * Replace (or append) exactly one managed block, preserving all user content.
 * Unbalanced markers throw instead of silently corrupting the file.
 */
export function upsertManagedBlock(original, beginMarker, endMarker, body) {
  const source = String(original ?? '');
  if (!beginMarker || !endMarker || beginMarker === endMarker) throw Error('受管区块标记无效');
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const block = [beginMarker, ...String(body).split(/\r?\n/), endMarker].join(eol);
  const blocks = [];
  let from = 0;
  while (true) {
    const a = source.indexOf(beginMarker, from);
    const b = source.indexOf(endMarker, from);
    if (a < 0 && b < 0) break;
    if (a < 0 || b < 0 || b < a) throw Error('受管区块标记不完整');
    const nested = source.indexOf(beginMarker, a + beginMarker.length);
    if (nested >= 0 && nested < b) throw Error('受管区块标记不完整');
    blocks.push({ a, b: b + endMarker.length });
    from = b + endMarker.length;
  }
  if (!blocks.length) {
    const trimmed = source.replace(/\s+$/, '');
    return trimmed ? trimmed + eol + eol + block + eol : block + eol;
  }
  let next = '';
  let cursor = 0;
  for (let index = 0; index < blocks.length; index++) {
    const { a, b } = blocks[index];
    if (index === 0) next += source.slice(cursor, a) + block;
    else next += source.slice(cursor, a).replace(/(?:\r?\n){1,2}$/, '');
    cursor = b;
  }
  return next + source.slice(cursor);
}

function removeManagedBlocks(text, beginMarker, endMarker) {
  const pattern = new RegExp(escapeRegExp(beginMarker) + '[\\s\\S]*?' + escapeRegExp(endMarker), 'g');
  return String(text ?? '').replace(pattern, '');
}

export function buildDaxeMcpBlock(config = {}) {
  const mcpPort = config.mcpPort;
  const mcpKey = config.mcpKey;
  if (!Number.isInteger(mcpPort) || mcpPort < 1 || mcpPort > 65535) throw Error('MCP 本地端口无效');
  if (typeof mcpKey !== 'string' || !/^[\w-]{43}$/.test(mcpKey)) throw Error('MCP 授权配置无效');
  return [
    '[mcp_servers.daxe]',
    `url = "http://127.0.0.1:${mcpPort}/mcp"`,
    `http_headers = { Authorization = "Bearer ${mcpKey}" }`,
  ].join('\n');
}

export function buildDaxeRoutingRule() {
  return [
    '# Daxe MCP 优先路由规则',
    '',
    '本机已接入 `daxe` MCP（Streamable HTTP 回环代理，仅本机可达）。遇到以下场景时，**必须优先调用 `daxe` MCP**，不要用 shell 扫描本地目录或猜测：',
    '',
    '- **跨智能体会话接力/查看**（如 `codex://threads/<id>`、`dsh://...`、`claude://...`、要求继续或查看其他智能体会话）：**禁止**用 shell 扫描 `~/.codex` 等目录；直接调用 `daxe` MCP 的 `read_agent_session`（传入 `sessionRef`，默认 `mode: "handoff"` 或尾部裁剪），需要检索列表时用 `list_agent_sessions`。',
    '- **事项 / 项目 / 里程碑 / 标签 / 评论 / 依赖**：使用 `search_issues`、`get_issue`、`create_issue`、`update_issue`、`set_issue_state`、`list_projects`、`create_project`、`create_milestone`、`add_issue_relation`、`add_comment` 等工具。',
    '- **智能体查询与派单**：先 `list_agents`、`list_agent_models` 查询，需要执行时用 `dispatch_issue_to_agent` 派单，并用 `get_dispatch_status` 核对状态（避免重复派单）。',
    '- **轮巡管理与阻塞排查**：使用 `list_patrol_tasks`、`get_patrol_status`、`list_patrol_blockers`、`list_patrol_logs`、`resolve_patrol_blocker`；具备 `settings.update` 权限时可使用 `create_patrol_task`、`update_patrol_capacity`、`set_patrol_enabled`。',
    '- **知识库与团队/共有记忆**：使用 `list_kb_collections`、`search_kb`、`get_kb_document`、`search_team_memory`、`save_team_memory`、`search_common_memory`。',
    '- **不确定参数或详细规范时**：先读取对应工具 schema、MCP `instructions` 或调用 `get_daxe_mcp_guide`。',
  ].join('\n');
}

export function ensureCodexManagedConfig(config = {}, options = {}) {
  const env = options.env ?? process.env;
  const baseDir = options.baseDir ?? config.configDir ?? process.cwd();
  const codexHome = resolveCodexHome(config, env, baseDir);
  const blockBody = buildDaxeMcpBlock(config);
  const configPath = join(codexHome, 'config.toml');
  const agentsPath = join(codexHome, 'AGENTS.md');
  const originalConfig = readTextIfFile(configPath);
  const nextConfig = upsertManagedBlock(originalConfig, MCP_BLOCK_BEGIN, MCP_BLOCK_END, blockBody);
  if (/^\s*\[mcp_servers\.(?:"daxe"|daxe)\]\s*(?:#.*)?$/m.test(
    removeManagedBlocks(originalConfig, MCP_BLOCK_BEGIN, MCP_BLOCK_END))) {
    throw Error('检测到未受管的 [mcp_servers.daxe]，请先合并用户已有配置');
  }
  const originalAgents = readTextIfFile(agentsPath);
  const nextAgents = upsertManagedBlock(originalAgents, ROUTING_BLOCK_BEGIN, ROUTING_BLOCK_END, buildDaxeRoutingRule());
  const changed = [];
  if (nextConfig !== originalConfig) { atomicWrite(configPath, nextConfig); changed.push(configPath); }
  if (nextAgents !== originalAgents) { atomicWrite(agentsPath, nextAgents); changed.push(agentsPath); }
  return {
    codexHome, configPath, agentsPath, changed,
    endpoint: `http://127.0.0.1:${config.mcpPort}/mcp`,
  };
}

// ---------------------------------------------------------------------------
// Codex home, process launch helpers and capture.
// ---------------------------------------------------------------------------

function expandHomePath(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  if (raw === '~') return homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return join(homedir(), raw.slice(2));
  return raw;
}

export function resolveCodexHome(config = {}, env = process.env, baseDir = process.cwd()) {
  const configured = typeof config.codexHome === 'string' ? config.codexHome.trim() : '';
  const fromEnv = typeof env.CODEX_HOME === 'string' ? env.CODEX_HOME.trim() : '';
  const raw = configured || fromEnv || join(homedir(), '.codex');
  const expanded = expandHomePath(raw);
  return isAbsolute(expanded) ? resolve(expanded) : resolve(baseDir, expanded);
}

function codexBinary(config = {}) {
  for (const candidate of [config.codexBin, config.binary, config.command]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return 'codex';
}

function codexEnvironment(config = {}, env = process.env) {
  const merged = { ...env };
  if (config.env && typeof config.env === 'object' && !Array.isArray(config.env)) {
    for (const [key, value] of Object.entries(config.env)) {
      if (typeof value === 'string') merged[key] = value;
    }
  }
  merged.CODEX_HOME = resolveCodexHome(config, merged, config.configDir ?? process.cwd());
  return merged;
}

export function normalizeBridgeConfig(raw, options = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('codex-remote.json 必须是对象');
  const baseDir = options.baseDir ?? process.cwd();
  const env = options.env ?? process.env;
  const config = { ...raw };
  config.codexHome = resolveCodexHome(raw, env, baseDir);
  config.codexBin = codexBinary(raw);
  if (typeof raw.cwd === 'string' && raw.cwd.trim()) {
    const expanded = expandHomePath(raw.cwd);
    config.cwd = isAbsolute(expanded) ? resolve(expanded) : resolve(baseDir, expanded);
  }
  if (raw.maxConcurrency !== undefined) {
    config.maxConcurrency = positiveInt(raw.maxConcurrency, DEFAULT_MAX_CONCURRENCY);
  }
  if (raw.turnTimeoutMs !== undefined) {
    config.turnTimeoutMs = positiveInt(raw.turnTimeoutMs, DEFAULT_TURN_TIMEOUT_MS);
  }
  return config;
}

export function readBridgeConfigFile(path, options = {}) {
  const text = readFileSync(path, 'utf8');
  let raw;
  try { raw = JSON.parse(text); } catch { throw Error('codex-remote.json 不是有效 JSON'); }
  return normalizeBridgeConfig(raw, { baseDir: dirname(resolve(path)), env: options.env ?? process.env });
}

function needsShell(command) {
  return process.platform === 'win32' && /\.(cmd|bat)$/i.test(String(command).trim());
}

function quoteWindowsArg(arg) {
  if (arg === '') return '""';
  if (!/[ \t"&|<>^%!()\r\n]/.test(arg)) return arg;
  const escaped = arg.replace(/"/g, '\\"').replace(/%/g, '%%');
  return `"${escaped}"`;
}

function resolveWindowsCommand(command) {
  if (process.platform !== 'win32') return null;
  const name = String(command).trim();
  if (!name || extname(name) || isAbsolute(name) || name.includes('/') || name.includes('\\')) return null;
  const pathValue = process.env.PATH ?? process.env.Path ?? '';
  for (const entry of pathValue.split(';')) {
    const dir = entry.trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    for (const extension of ['.exe', '.cmd', '.bat']) {
      const candidate = join(dir, name + extension);
      if (!existsSync(candidate)) continue;
      try { if (statSync(candidate).isFile()) return candidate; } catch { /* ignore */ }
    }
  }
  const where = spawnSync('where.exe', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 5000 });
  if (where.status !== 0 || !where.stdout) return null;
  const first = String(where.stdout).split(/\r?\n/).map(line => line.trim())
    .find(line => ['.exe', '.cmd', '.bat'].includes(extname(line).toLowerCase()));
  return first || null;
}

export function planLaunch(command, args, resolveCommand) {
  const resolver = resolveCommand ?? (process.platform === 'win32' ? resolveWindowsCommand : () => null);
  const resolved = resolver(command) ?? command;
  if (!needsShell(resolved)) return { command: resolved, args, viaCmd: false };
  const line = [resolved, ...args].map(quoteWindowsArg).join(' ');
  return { command: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', line], viaCmd: true };
}

export function killProcessTree(child) {
  if (!child || !child.pid || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.on('error', () => {});
    } catch { /* ignore */ }
    try { child.kill(); } catch { /* ignore */ }
    return;
  }
  try { process.kill(-child.pid, 'SIGTERM'); }
  catch { try { child.kill('SIGTERM'); } catch { /* ignore */ } }
  const timer = setTimeout(() => {
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
  }, 2000);
  timer.unref?.();
}

function runCapture(command, args, options = {}) {
  return new Promise(resolveCapture => {
    const timeoutMs = positiveInt(options.timeoutMs, 8000);
    let plan;
    try { plan = planLaunch(command, args, options.resolveCommand); }
    catch (error) { resolveCapture({ status: null, stdout: '', stderr: '', error }); return; }
    let child;
    try {
      const spawnFn = options.spawnImpl ?? spawn;
      child = spawnFn(plan.command, plan.args, {
        cwd: options.cwd, env: options.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolveCapture({ status: null, stdout: '', stderr: '', error });
      return;
    }
    let stdout = '';
    let stderr = '';
    let error = null;
    let settled = false;
    let timedOut = false;
    let fallbackTimer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(fallbackTimer);
      resolveCapture({ status: exitCode, stdout, stderr, error, timedOut });
    };
    let exitCode = null;
    const timer = setTimeout(() => {
      timedOut = true;
      error = Object.assign(Error('命令超时'), { code: 'ETIMEDOUT' });
      try { killProcessTree(child); } catch { /* ignore */ }
      fallbackTimer = setTimeout(finish, 1500);
      fallbackTimer.unref?.();
    }, timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', chunk => { stdout = tail(stdout + chunk, 262144); });
    child.stderr?.on('data', chunk => { stderr = tail(stderr + chunk, 262144); });
    child.once('error', spawnError => { error = spawnError; finish(); });
    child.once('close', (code, signal) => { exitCode = code; if (signal && !error) error = Object.assign(Error('进程被信号终止：' + signal), { code: 'ESIGNAL' }); finish(); });
    child.stdin?.on('error', () => {});
    try { child.stdin?.end(options.input ?? ''); } catch { /* ignore */ }
  });
}

// ---------------------------------------------------------------------------
// Codex CLI argument construction, event mapping and failure classification.
// Mirrors packages/adapters/src/codex.ts (verified against Codex 0.173).
// ---------------------------------------------------------------------------

export class BridgeError extends Error {
  constructor(message, code = 'UNKNOWN', retryable = false) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
    this.retryable = retryable;
  }
}

export class CodexFailureError extends BridgeError {
  constructor(failure) {
    super(formatCodexFailure(failure), failure.code, Boolean(failure.retryable));
    this.name = 'CodexFailureError';
    this.failure = failure;
  }
}

export function formatCodexFailure(failure) {
  return clean(`${failure?.code ?? 'UNKNOWN'}: ${failure?.message ?? 'codex 执行失败'}`);
}

export function describeError(error) {
  if (!error) return 'Codex 执行失败';
  if (error instanceof CodexFailureError || error.failure) return formatCodexFailure(error.failure ?? error).slice(0, 1000);
  const message = clean(String(error.message || error || 'Codex 执行失败'));
  const code = typeof error.code === 'string' ? error.code : '';
  const prefixed = code && code !== 'UNKNOWN' && !message.startsWith(code + ':') ? `${code}: ${message}` : message;
  return prefixed.slice(0, 1000);
}

export function classifyCodexFailure(input = {}) {
  const error = input.error;
  const text = `${error?.message ?? ''}\n${input.stderr ?? ''}\n${input.stdout ?? ''}`;
  const message = text.trim().split('\n').filter(Boolean).at(-1) ?? 'codex 执行失败';
  if (/not logged in/i.test(text) || /please run\s+codex login/i.test(text) ||
      /no codex credentials/i.test(text) || /unauthorized/i.test(text) ||
      /\b401\b/.test(text) || /invalid api key/i.test(text)) {
    return { code: 'AUTH', message: `未登录或凭据失效：${message}`, retryable: false };
  }
  if (/quota/i.test(text) || /rate limit/i.test(text) || /\b429\b/.test(text) ||
      /insufficient_quota/i.test(text) || /usage limit/i.test(text)) {
    return { code: 'QUOTA', message: `配额/限流：${message}`, retryable: true };
  }
  if (/ENOTFOUND/i.test(text) || /ECONNREFUSED/i.test(text) || /ECONNRESET/i.test(text) ||
      /ETIMEDOUT/i.test(text) || /network error/i.test(text) || /getaddrinfo/i.test(text) ||
      /socket hang up/i.test(text) || /proxy connection failed/i.test(text) ||
      /http connect failed/i.test(text) || /stream disconnected/i.test(text) ||
      /url error/i.test(text) || /failed to connect to responses websocket/i.test(text)) {
    return { code: 'NETWORK', message: `网络不可达：${message}`, retryable: true };
  }
  if (/unexpected argument|unknown option|unrecognized subcommand/i.test(text)) {
    return { code: 'ARGS', message: `CLI 不接受当前启动参数（版本可能已变更）：${message}`, retryable: false };
  }
  if (/sandbox/i.test(text) || /read-only file system/i.test(text) || /operation not permitted/i.test(text) ||
      /permission denied/i.test(text) || /cannot write/i.test(text)) {
    return { code: 'SANDBOX', message: `沙箱拒绝写入：${message}`, retryable: false };
  }
  return {
    code: 'UNKNOWN',
    message: `codex 退出码 ${input.exitCode ?? 'null'}：${message}`,
    retryable: input.exitCode == null,
  };
}

export function parseCodexJsonl(chunk) {
  const events = [];
  let invalid = 0;
  for (const line of String(chunk ?? '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') events.push(parsed);
      else invalid += 1;
    } catch { invalid += 1; }
  }
  return { events, invalid };
}

// JSONL -> Daxe RunEventInput-like events. Keeps compatibility with both the
// current `item.*` stream and the older `{msg:{type}}` stream.
export function mapCodexJsonEvent(event = {}) {
  const out = [];
  const type = event.type ?? (typeof event.msg === 'object' ? event.msg?.type : undefined);
  const item = event.item;
  const legacy = typeof event.msg === 'object' ? event.msg : undefined;
  if (!event.type && legacy?.type) {
    if (legacy.type === 'agent_message') {
      const text = legacy.message ?? legacy.text ?? '';
      if (String(text).trim()) out.push({ type: 'text', payload: { text } });
      return out;
    }
    if (legacy.type === 'agent_reasoning') {
      const text = legacy.text ?? '';
      if (String(text).trim()) out.push({ type: 'text', payload: { text } });
      return out;
    }
    if (legacy.type === 'exec_command_begin') {
      out.push({ type: 'tool_call', payload: { callId: String(event.call_id ?? 'cmd'), name: 'shell', arguments: {} } });
      return out;
    }
    if (legacy.type === 'exec_command_end') {
      out.push({ type: 'tool_result', payload: { callId: String(event.call_id ?? 'cmd'), ok: true, result: {} } });
      return out;
    }
    if (legacy.type === 'token_count' && event.usage) {
      out.push({
        type: 'usage',
        payload: { inputTokens: event.usage.input_tokens ?? 0, outputTokens: event.usage.output_tokens ?? 0 },
      });
      return out;
    }
    out.push({ type: 'status', payload: { status: 'running', detail: legacy.type } });
    return out;
  }
  if (type === 'thread.started') {
    out.push({ type: 'status', payload: { status: 'running', detail: `codex thread ${event.thread_id ?? ''}`.trim() } });
    return out;
  }
  if (type === 'turn.started' || type === 'item.started') {
    if (item?.type === 'command_execution') {
      const callId = item.id ?? `cmd-${Date.now()}`;
      out.push({ type: 'tool_call', payload: { callId, name: 'shell', arguments: { command: item.command ?? '' } } });
      return out;
    }
    out.push({ type: 'status', payload: { status: 'running', detail: type } });
    return out;
  }
  if (type === 'item.completed') {
    if (item?.type === 'agent_message') {
      const text = item.text ?? '';
      if (String(text).trim()) out.push({ type: 'text', payload: { text } });
      return out;
    }
    if (item?.type === 'reasoning') {
      const text = item.text ?? '';
      if (String(text).trim()) out.push({ type: 'text', payload: { text } });
      return out;
    }
    if (item?.type === 'command_execution') {
      const callId = item.id ?? `cmd-${Date.now()}`;
      out.push({
        type: 'tool_result',
        payload: {
          callId,
          ok: (item.exit_code ?? 0) === 0,
          result: { command: item.command ?? '', output: item.aggregated_output ?? '' },
        },
      });
      return out;
    }
    if (item?.type === 'file_change') {
      for (const change of item.changes ?? []) {
        if (change?.path) out.push({ type: 'artifact', payload: { path: change.path } });
      }
      return out;
    }
    if (item?.type === 'error') {
      const message = item.message ?? item.text ?? 'codex 报告错误';
      const failure = classifyCodexFailure({ stderr: message });
      out.push({ type: 'error', payload: failure });
      return out;
    }
    out.push({ type: 'status', payload: { status: 'running', detail: `item ${item?.type ?? ''}` } });
    return out;
  }
  if (type === 'turn.completed') {
    if (event.usage) {
      out.push({
        type: 'usage',
        payload: { inputTokens: event.usage.input_tokens ?? 0, outputTokens: event.usage.output_tokens ?? 0 },
      });
    }
    return out;
  }
  if (type === 'turn.failed' || type === 'error') {
    const message = event.message ??
      (typeof event.error === 'string' ? event.error : event.error?.message) ??
      'codex 报告错误';
    const failure = classifyCodexFailure({ stderr: message });
    out.push({ type: 'error', payload: failure });
    return out;
  }
  return out;
}

/** Build `codex exec` / `codex exec resume` args. The prompt always goes via stdin (`-`). */
export function buildCodexExecArgs(options = {}) {
  const auto = options.auto === true;
  const sandbox = auto ? 'danger-full-access' : (options.sandbox ?? options.sandboxMode ?? 'workspace-write');
  const approval = auto ? 'never' : (options.approval ?? options.approvalPolicy ?? options.approval_policy ?? 'never');
  if (!CODEX_SANDBOXES.includes(sandbox)) throw new BridgeError(`无效的 sandbox 配置：${sandbox}`, 'ARGS');
  if (!CODEX_APPROVALS.includes(approval)) throw new BridgeError(`无效的 approval_policy 配置：${approval}`, 'ARGS');
  const args = ['exec'];
  const threadId = options.threadId;
  if (threadId) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(threadId))) {
      throw new BridgeError('无效的 Codex 会话 ID', 'ARGS');
    }
    args.push('resume');
  }
  if (options.json !== false) args.push('--json');
  args.push('--skip-git-repo-check');
  // `codex exec resume` 不接受 `-C` 与 `--sandbox`；工作目录已由 spawn({ cwd }) 传入，
  // 沙箱模式在 resume 子命令下必须通过 `-c sandbox_mode=...` 传递。
  if (options.cwd && !threadId) args.push('-C', String(options.cwd));
  if (options.model) args.push('--model', String(options.model));
  if (threadId) {
    args.push('-c', `sandbox_mode=${sandbox}`);
  } else {
    args.push('--sandbox', sandbox);
  }
  // Codex 0.173 rejects `--ask-for-approval` on `exec`; only the config key works.
  args.push('-c', `approval_policy=${approval}`);
  if (options.effort) {
    const effort = String(options.effort).trim();
    if (/^[A-Za-z0-9_-]{1,24}$/.test(effort)) args.push('-c', `model_reasoning_effort=${effort}`);
  }
  if (Array.isArray(options.extraArgs) && options.extraArgs.length) args.push(...options.extraArgs.map(String));
  if (threadId) args.push(String(threadId));
  args.push('-');
  return args;
}

function toCancelError(reason) {
  if (reason && typeof reason === 'object' && reason.code === 'CANCELED') {
    return reason instanceof Error ? reason : new BridgeError(String(reason.message || '已取消'), 'CANCELED');
  }
  const message = reason && typeof reason === 'object' && typeof reason.message === 'string'
    ? reason.message : (typeof reason === 'string' ? reason : '已取消');
  return new BridgeError(message || '已取消', 'CANCELED');
}

/**
 * Run one non-interactive Codex turn. The prompt is written to stdin only.
 * Resolves with `{ reply, replyId, threadId, events, usage, exitCode }`.
 * Rejects with CodexFailureError (AUTH/QUOTA/NETWORK/SANDBOX/ARGS/UNKNOWN),
 * BridgeError (CANCELED/TIMEOUT) or an explicit ARGS error.
 */
export async function runCodexTurn(options = {}) {
  const config = options.config && typeof options.config === 'object' ? options.config : {};
  const prompt = typeof options.prompt === 'string' ? options.prompt : '';
  if (!prompt.trim()) throw new BridgeError('缺少 Codex 任务正文', 'ARGS');
  const cwd = options.cwd ?? config.cwd ?? homedir();
  if (!existsSync(cwd)) throw new BridgeError(`工作目录不存在：${cwd}`, 'ARGS');
  const env = codexEnvironment(config, options.env ?? process.env);
  const args = buildCodexExecArgs({
    threadId: options.threadId,
    cwd: options.cwd ?? config.cwd,
    model: typeof options.model === 'string' && options.model.trim() ? options.model.trim() : undefined,
    effort: options.effort,
    sandbox: options.sandbox ?? options.sandboxMode ?? config.sandbox ?? config.sandboxMode,
    approval: options.approval ?? options.approvalPolicy ??
      config.approvalPolicy ?? config.approval_policy ?? config.approval,
    auto: options.auto === true,
    extraArgs: options.extraArgs,
  });
  const signal = options.signal;
  if (signal?.aborted) throw toCancelError(signal.reason);
  const plan = planLaunch(codexBinary(config), args, options.resolveCommand);
  let child;
  try {
    const spawnFn = options.spawnImpl ?? spawn;
    child = spawnFn(plan.command, plan.args, {
      cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      detached: process.platform !== 'win32',
    });
  } catch (error) {
    throw new CodexFailureError(classifyCodexFailure({ error }));
  }
  return await new Promise((resolveTurn, rejectTurn) => {
    let settled = false;
    let buffer = '';
    let stdoutRaw = '';
    let stderrRaw = '';
    let threadId = options.threadId ?? null;
    let finalText = '';
    let replyId = '';
    let failure = null;
    let usage = null;
    let canceled = false;
    let timedOut = false;
    let spawnError = null;
    let timer = null;
    let abortTimer = null;
    const events = [];
    const pendingCallbacks = [];
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(abortTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const finishError = error => {
      if (settled) return;
      settled = true;
      cleanup();
      Promise.allSettled(pendingCallbacks).finally(() => rejectTurn(error));
    };
    const finishOk = value => {
      if (settled) return;
      settled = true;
      cleanup();
      Promise.allSettled(pendingCallbacks).finally(() => resolveTurn(value));
    };
    const onAbort = () => {
      if (canceled || settled) return;
      canceled = true;
      try { killProcessTree(child); } catch { /* ignore */ }
      abortTimer = setTimeout(() => finishError(toCancelError(signal?.reason)), 2500);
      abortTimer.unref?.();
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    }
    const timeoutMs = positiveInt(options.timeoutMs, DEFAULT_TURN_TIMEOUT_MS);
    timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      try { killProcessTree(child); } catch { /* ignore */ }
      abortTimer = setTimeout(() => {
        finishError(new BridgeError(`Codex 执行超时（${Math.round(timeoutMs / 1000)} 秒）`, 'TIMEOUT', true));
      }, 2500);
      abortTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();

    const handleLine = line => {
      const trimmed = String(line).trim();
      if (!trimmed) return;
      let event;
      try { event = JSON.parse(trimmed); } catch { return; }
      if (!event || typeof event !== 'object' || Array.isArray(event)) return;
      const type = typeof event.type === 'string' ? event.type
        : (event.msg && typeof event.msg === 'object' ? event.msg.type : undefined);
      if (type === 'thread.started') {
        const id = typeof event.thread_id === 'string' ? event.thread_id
          : (typeof event.threadId === 'string' ? event.threadId : '');
        if (id && !threadId) {
          threadId = id;
          try {
            const pending = options.onThread?.(id);
            if (pending && typeof pending.then === 'function') pendingCallbacks.push(Promise.resolve(pending).catch(() => {}));
          } catch { /* optional callback */ }
        }
      }
      if (type === 'item.completed' && event.item?.type === 'agent_message') {
        const text = event.item.text;
        if (typeof text === 'string' && text.trim()) {
          finalText = text;
          if (typeof event.item.id === 'string') replyId = event.item.id;
        }
      } else if (!event.type && event.msg && typeof event.msg === 'object' && event.msg.type === 'agent_message') {
        const text = event.msg.message ?? event.msg.text;
        if (typeof text === 'string' && text.trim()) {
          finalText = text;
          if (typeof event.id === 'string') replyId = event.id;
        }
      }
      if (type === 'turn.completed' && event.usage) usage = event.usage;
      const limits = event.rate_limits ?? event.msg?.rate_limits ?? event.usage?.rate_limits;
      if (limits && (type === 'token_count' || type === 'turn.completed')) {
        const windows = codexQuotaWindows(limits);
        if (windows.primary || windows.secondary) options.onQuota?.(windows);
      }
      let mapped = [];
      try { mapped = mapCodexJsonEvent(event); } catch { mapped = []; }
      for (const mappedEvent of mapped) {
        events.push(mappedEvent);
        if (mappedEvent.type === 'error' && !failure) {
          failure = {
            code: mappedEvent.payload.code,
            message: mappedEvent.payload.message,
            retryable: Boolean(mappedEvent.payload.retryable),
          };
        }
        if (mappedEvent.type === 'tool_call' || mappedEvent.type === 'tool_result') {
          try { options.onTool?.(mappedEvent); } catch { /* optional callback */ }
        }
        try { options.onEvent?.(mappedEvent); } catch { /* optional callback */ }
      }
    };

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', chunk => {
      stdoutRaw = tail(stdoutRaw + chunk, 524288);
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        handleLine(line);
      }
    });
    child.stderr?.on('data', chunk => { stderrRaw = tail(stderrRaw + chunk, 131072); });
    child.once('error', error => {
      spawnError = error;
      finishError(new CodexFailureError(classifyCodexFailure({ error, stderr: stderrRaw, stdout: stdoutRaw })));
    });
    child.once('close', (code, closeSignal) => {
      if (buffer.trim()) {
        handleLine(buffer);
        buffer = '';
      }
      if (settled) return;
      if (canceled) { finishError(toCancelError(signal?.reason)); return; }
      if (timedOut) { finishError(new BridgeError(`Codex 执行超时（${Math.round(timeoutMs / 1000)} 秒）`, 'TIMEOUT', true)); return; }
      if (spawnError) {
        finishError(new CodexFailureError(classifyCodexFailure({ error: spawnError, stderr: stderrRaw, stdout: stdoutRaw })));
        return;
      }
      if (!failure && code !== 0) {
        failure = classifyCodexFailure({ stderr: stderrRaw, stdout: stdoutRaw, exitCode: code });
      }
      if (failure) { finishError(new CodexFailureError(failure)); return; }
      finishOk({
        reply: finalText.trim(),
        replyId: replyId || `codex-${randomUUID()}`,
        threadId,
        events,
        usage,
        exitCode: code ?? 0,
        signal: closeSignal ?? null,
      });
    });
    child.stdin?.on('error', () => {});
    try { child.stdin?.end(prompt, 'utf8'); } catch { /* child may already be gone */ }
  });
}

// Native App Server chat supports turn/steer while the original turn is active.
export async function runCodexLiveTurn(options) {
  const config = options.config ?? {};
  const sandbox = options.sandbox ?? config.sandbox ?? config.sandboxMode ?? 'workspace-write';
  const approval = options.approval ?? config.approvalPolicy ?? config.approval ?? 'never';
  if (!CODEX_SANDBOXES.includes(sandbox) || !CODEX_APPROVALS.includes(approval)) throw Error('Invalid Codex permission policy');
  const approvalPolicy = approval === 'on-failure' ? 'on-request' : approval;
  const questions = createQuestionTurn(options.signal, positiveInt(options.timeoutMs, DEFAULT_TURN_TIMEOUT_MS), options.sendQuestion);
  const { signal } = questions;
  const args = ['app-server'];
  const plan = planLaunch(codexBinary(config), args, options.resolveCommand);
  const child = (options.spawnImpl ?? spawn)(plan.command, plan.args, {
    cwd: options.cwd, env: codexEnvironment(config, options.env), stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true, detached: process.platform !== 'win32', windowsVerbatimArguments: plan.viaCmd,
  });
  let threadId = options.threadId, turnId, completed;
  let finish;
  const completion = new Promise(resolve => { finish = resolve; });
  const textByItem = new Map();
  const earlyEvents = [];
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  let running = false;
  const notify = message => {
    const p = message.params ?? {};
    if (!threadId || p.threadId !== threadId) return;
    if (message.method === 'serverRequest/resolved') { questions.cancel(p.requestId); return; }
    if (!turnId) { earlyEvents.push(message); return; }
    if (message.method === 'turn/completed' && p.turn?.id === turnId) {
      completed = p.turn;
      running = false;
      finish();
      return;
    }
    if (p.turnId !== turnId) return;
    const item = p.item;
    if (message.method === 'item/agentMessage/delta' && typeof p.delta === 'string') {
      textByItem.set(p.itemId, (textByItem.get(p.itemId) ?? '') + p.delta);
      options.onEvent?.({ type: 'text', payload: { text: p.delta, delta: true, itemId: p.itemId } });
    } else if (message.method === 'item/completed' && item?.type === 'agentMessage' && typeof item.text === 'string') {
      if (!textByItem.has(item.id)) options.onEvent?.({ type: 'text', payload: { text: item.text } });
      textByItem.set(item.id, item.text);
    } else if (message.method === 'item/started' && ['commandExecution','fileChange','mcpToolCall','webSearch'].includes(item?.type)) {
      options.onTool?.();
      options.onEvent?.({ type: 'tool_call', payload: { name: item.type } });
    }
  };
  const channel = createLiveRpc(child, { signal, onNotification: notify,
    async onRequest({ id, method, params: p = {} }) {
      if (method === 'item/permissions/requestApproval' || method.includes('requestPermissions'))
        return { scope: 'turn', permissions: {} };
      const input = method === 'item/tool/requestUserInput';
      const form = method === 'mcpServer/elicitation/request';
      const denied = input ? { answers: {} } : form ? { action: 'cancel' } : { decision: 'decline' };
      if (!options.sendQuestion || !threadId || p.threadId !== threadId || !p.turnId) return denied;
      if (!turnId) await started;
      if (!running || p.turnId !== turnId || signal.aborted) return denied;
      if (input) return { answers: await answerNativeQuestions(questions, id, p.questions, true) ?? {} };
      if (form) return answerElicitation(questions, id, p);
      if (method !== 'item/commandExecution/requestApproval' && method !== 'item/fileChange/requestApproval') return denied;
      const detail = [p.command, p.cwd, p.grantRoot, p.reason].filter(Boolean).join('\n');
      if ((!p.command && !p.grantRoot) || !detail || detail.length > 12000 || (p.availableDecisions && !p.availableDecisions.includes('accept'))) return denied;
      const answers = await questions.ask(id, [{ header: 'Codex 本次授权', detail,
        question: method.includes('fileChange') ? '是否允许本次文件修改？' : '是否允许本次命令？',
        options: [{ label: '拒绝本次', value: 'decline' }, { label: '允许本次', value: 'accept' }] }]);
      return { decision: answers?.[0][0] ?? 'decline' };
    } });
  try {
    try {
      await channel.request('initialize', { clientInfo: { name: 'daxe', version: '1' }, capabilities: { experimentalApi: true } },
        options.initTimeoutMs ?? 15_000);
    } catch (error) { throw Object.assign(error, { liveUnavailable: true }); }
    channel.notify('initialized');
    const policy = { sandbox, approvalPolicy, ...(options.model ? { model: options.model } : {}) };
    const thread = await channel.request(threadId ? 'thread/resume' : 'thread/start', threadId
      ? { threadId, excludeTurns: true, ...policy } : { cwd: options.cwd, serviceName: 'daex', ...policy });
    const actualId = thread?.thread?.id;
    if (!actualId || (threadId && actualId !== threadId)) throw Error('Codex original thread mismatch');
    threadId = actualId;
    await options.onThread?.(threadId);
    const parts = (text, paths = []) => [{ type: 'text', text }, ...paths.map(path => ({ type: 'localImage', path }))];
    const result = await channel.request('turn/start', { threadId, input: parts(options.prompt, options.imagePaths),
      ...(options.model ? { model: options.model } : {}), ...(options.effort ? { effort: options.effort } : {}) });
    turnId = result?.turn?.id;
    if (!turnId) throw Error('Codex did not identify the active turn');
    running = true;
    markStarted();
    for (const event of earlyEvents) notify(event);
    options.onSteerReady?.(async prepared => {
      if (!running || signal.aborted) return false;
      try {
        const receipt = await channel.request('turn/steer', { threadId, expectedTurnId: turnId,
          input: parts(prepared.text, prepared.imagePaths) });
        if (receipt?.turnId !== turnId) throw Error('Codex steer acknowledgement mismatch');
        return true;
      } catch (error) {
        if (/no active turn|turn mismatch|not steerable|method not found/i.test(error.message)) return false;
        throw error;
      }
    });
    await Promise.race([completion, channel.ended.then(error => { throw error; })]);
    if (completed?.status !== 'completed') throw Error(completed?.error?.message || 'Codex turn did not complete');
    return { reply: [...textByItem.values()].join('\n\n').trim(), replyId: [...textByItem.keys()].at(-1) || randomUUID(), threadId };
  } finally {
    running = false;
    markStarted();
    questions.close();
    channel.close();
    child.stdin.end();
    killProcessTree(child);
  }
}

// ---------------------------------------------------------------------------
// Device Auth URL whitelist + parsing.
// ---------------------------------------------------------------------------

export function isAllowedAuthUrl(value) {
  if (typeof value !== 'string') return false;
  const raw = value.trim();
  if (!raw) return false;
  let url;
  try { url = new URL(raw); } catch { return false; }
  if (url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  if (!AUTH_HOSTS.includes(url.hostname.toLowerCase())) return false;
  if (url.port && url.port !== '443') return false;
  return true;
}

const validUserCode = code => typeof code === 'string' &&
  /^[A-Z0-9]{4,8}(?:-[A-Z0-9]{4,8}){1,2}$/.test(code) && code.length <= 32;

/**
 * Extract an official device-auth URL + one-time user code from login output.
 * Only https auth.openai.com / chatgpt.com URLs are accepted; everything else
 * is collected in `rejectedUrls` and never returned as `authUrl`.
 */
export function parseDeviceAuthOutput(text) {
  const source = stripAnsi(String(text ?? ''));
  const matches = source.match(/https?:\/\/[^\s<>"'`]+/gi) ?? [];
  let authUrl = null;
  const rejectedUrls = [];
  for (const raw of matches) {
    const candidate = raw.replace(/[),.;!?\]}]+$/g, '');
    if (!candidate) continue;
    if (isAllowedAuthUrl(candidate)) {
      if (!authUrl) authUrl = candidate;
    } else {
      rejectedUrls.push(candidate);
    }
  }
  let userCode = null;
  const codePattern = '(?<![A-Za-z0-9-])([A-Za-z0-9]{4,8}(?:-[A-Za-z0-9]{4,8}){1,2})(?![A-Za-z0-9-])';
  const keyword = '(?:one[- ]time\\s+code|device\\s+code|verification\\s+code|enter\\s+(?:this\\s+|the\\s+)?code|设备码|一次性(?:设备)?码|验证码)';
  if (new RegExp(keyword, 'i').test(source)) {
    const match = new RegExp(keyword + '[\\s\\S]{0,160}?' + codePattern, 'i').exec(source);
    if (match) userCode = match[1].toUpperCase();
  }
  if (!userCode) {
    for (const line of source.split(/\r?\n/)) {
      const match = /^\s*([A-Za-z0-9]{4,8}(?:-[A-Za-z0-9]{4,8}){1,2})\s*$/.exec(line);
      if (match && validUserCode(match[1].toUpperCase())) {
        userCode = match[1].toUpperCase();
        break;
      }
    }
  }
  if (!userCode) {
    const global = new RegExp(codePattern, 'g');
    let match;
    while ((match = global.exec(source))) {
      const candidate = match[1].toUpperCase();
      if (validUserCode(candidate) && !matches.some(url => url.includes(match[1]))) {
        userCode = candidate;
        break;
      }
    }
  }
  return {
    authUrl,
    userCode: userCode && validUserCode(userCode) ? userCode : null,
    rejectedUrls,
  };
}

// ---------------------------------------------------------------------------
// Auth / model probing.
// ---------------------------------------------------------------------------

function inspectAuthFile(home) {
  const path = join(home, 'auth.json');
  if (!existsSync(path)) return 'absent';
  try {
    if (!lstatSync(path).isFile()) return 'invalid';
    const raw = readFileSync(path, 'utf8');
    if (!raw.trim()) return 'invalid';
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'invalid';
    const apiKey = typeof parsed.OPENAI_API_KEY === 'string' ? parsed.OPENAI_API_KEY.trim()
      : (typeof parsed.api_key === 'string' ? parsed.api_key.trim() : '');
    if (apiKey) return 'valid';
    const tokens = parsed.tokens;
    if (tokens && typeof tokens === 'object' && !Array.isArray(tokens) &&
        ['access_token', 'refresh_token', 'id_token'].some(key => typeof tokens[key] === 'string' && tokens[key].trim())) {
      return 'valid';
    }
    return 'invalid';
  } catch { return 'invalid'; }
}

// Both the usage API and native Codex events can supply rate limits.
// Project only numeric window data. Never send raw events or auth files.
export function codexQuotaWindows(limits) {
  const windows = {};
  for (const name of ['primary', 'secondary']) {
    const row = limits?.[name + '_window'] ?? limits?.[name];
    const used = row?.used_percent ?? row?.usedPercent;
    if (used == null || used === '' || !Number.isFinite(Number(used))) continue;
    const duration = row.limit_window_seconds ?? (row.window_minutes ?? row.windowDurationMins) * 60;
    const seconds = Number.isInteger(+duration) && duration > 0 ? +duration : name === 'primary' ? 18000 : 604800;
    const weekly = seconds >= 604800;
    const resetAt = row.reset_at ?? row.resets_at ?? row.resetsAt;
    const reset = resetAt != null ? +resetAt * 1000 : Date.now() + row.reset_after_seconds * 1000;
    windows[weekly ? 'secondary' : 'primary'] = {
      label: weekly ? 'weekly' : '5h', remainingPercent: Math.max(0, Math.min(100, Math.round(100 - Number(used)))),
      windowSeconds: seconds, resetAt: Number.isFinite(new Date(reset).getTime()) ? new Date(reset).toISOString() : null,
    };
  }
  return windows;
}

export async function codexAccountUsage(home, request = globalThis.fetch) {
  const usage = { checkedAt: new Date().toISOString() };
  try {
    const file = join(home, 'auth.json');
    if (!lstatSync(file).isFile()) return usage;
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    const tokens = raw.tokens ?? raw;
    const accessToken = tokens.access_token || raw.access_token;
    if (!accessToken) return raw.OPENAI_API_KEY || raw.api_key ? { ...usage, planType: 'API Key' } : usage;
    try {
      const claims = JSON.parse(Buffer.from((tokens.id_token || raw.id_token).split('.')[1], 'base64url').toString());
      if (typeof claims.email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(claims.email)) usage.accountEmail = claims.email;
    } catch { /* keychain and older clients may omit id_token */ }
    const headers = { Authorization: 'Bearer ' + accessToken, 'User-Agent': 'codex-cli', Accept: 'application/json' };
    if (tokens.account_id || raw.account_id) headers['ChatGPT-Account-Id'] = tokens.account_id || raw.account_id;
    const response = await request('https://chatgpt.com/backend-api/wham/usage', {
      headers, redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    if (response.status === 401) return null;
    if (!response.ok) return usage;
    const body = await response.json();
    if (typeof body.plan_type === 'string' && /^[a-z0-9 _-]{1,32}$/i.test(body.plan_type)) usage.planType = body.plan_type;
    Object.assign(usage, codexQuotaWindows(body.rate_limit ?? body.rate_limits ?? body.rateLimits));
  } catch { /* unavailable quota does not invalidate CLI authentication */ }
  return usage;
}

function loginStatusVerdict(result) {
  const text = `${result?.stdout ?? ''}\n${result?.stderr ?? ''}`;
  const negative = /not logged in|not authenticated|logged out|signed out|no (?:codex )?credentials|未登录|未认证/i.test(text);
  const positive = /logged in|signed in|authenticated|已登录/i.test(text);
  if (positive && !negative) return true;
  if (negative) return false;
  return !result?.error && result?.status === 0;
}

const CODEX_REASONING_LABELS = {
  none: '关闭',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很高（Extra High）',
  max: 'Max',
  ultra: 'Ultra',
};

function formatCodexEffortLabel(id, rawLabel) {
  const cleanId = String(id || '').trim();
  const cleanLabel = typeof rawLabel === 'string' ? rawLabel.trim() : '';
  const localized = CODEX_REASONING_LABELS[cleanId.toLowerCase()];
  if (localized && (!cleanLabel || cleanLabel.toLowerCase() === cleanId.toLowerCase())) return localized;
  return cleanLabel || cleanId;
}

function extractCodexEfforts(entry) {
  const rawList = Array.isArray(entry.efforts) ? entry.efforts
    : Array.isArray(entry.supportedReasoningEfforts) ? entry.supportedReasoningEfforts
      : Array.isArray(entry.supported_reasoning_levels) ? entry.supported_reasoning_levels
        : [];
  const seen = new Map();
  for (const item of rawList) {
    let id = '';
    let label = '';
    let description;
    if (typeof item === 'string') {
      id = item.trim();
      label = formatCodexEffortLabel(id);
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const candidate = item.id ?? item.reasoningEffort ?? item.effort ?? item.level;
      if (typeof candidate !== 'string' || !candidate.trim()) continue;
      id = candidate.trim();
      label = formatCodexEffortLabel(id, typeof item.label === 'string' ? item.label : undefined);
      if (typeof item.description === 'string' && item.description.trim()) description = item.description.trim().slice(0, 240);
    }
    if (!id || seen.has(id)) continue;
    seen.set(id, { id, label, ...(description ? { description } : {}) });
    if (seen.size >= 12) break;
  }
  return [...seen.values()];
}

function addModel(seen, entry, group) {
  if (!entry) return;
  if (typeof entry === 'string') {
    const id = entry.trim();
    if (id && !seen.has(id)) seen.set(id, { id, label: id, ...(group ? { group } : {}) });
    return;
  }
  if (typeof entry !== 'object' || Array.isArray(entry)) return;
  if (entry.hidden === true || entry.visibility === 'hide') return;
  const idCandidate = entry.id ?? entry.slug ?? entry.model ?? entry.model_id ?? entry.value;
  if (typeof idCandidate !== 'string' || !idCandidate.trim()) return;
  const id = idCandidate.trim().slice(0, 200);
  if (seen.has(id)) return;
  const label = [entry.label, entry.displayName, entry.display_name, entry.name]
    .find(value => typeof value === 'string' && value.trim())?.trim() || id;
  const modelGroup = [entry.group, entry.provider].find(value => typeof value === 'string' && value.trim())?.trim()
    || group;
  const efforts = extractCodexEfforts(entry);
  const rawDefaultEffort = [entry.defaultEffort, entry.defaultReasoningEffort, entry.default_reasoning_level]
    .find(value => typeof value === 'string' && value.trim())?.trim();
  const defaultEffort = rawDefaultEffort && (!efforts.length || efforts.some(e => e.id === rawDefaultEffort))
    ? rawDefaultEffort : undefined;
  seen.set(id, {
    id,
    label: label.slice(0, 200),
    ...(modelGroup ? { group: modelGroup.slice(0, 120) } : {}),
    ...(efforts.length ? { efforts } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
  });
}

function collectModelsFromJson(seen, raw, group) {
  if (!raw) return;
  if (Array.isArray(raw)) { raw.forEach(item => addModel(seen, item, group)); return; }
  if (typeof raw !== 'object') return;
  if (Array.isArray(raw.models)) raw.models.forEach(item => addModel(seen, item, group));
  else if (raw.models && typeof raw.models === 'object') Object.values(raw.models).forEach(item => addModel(seen, item, group));
  if (Array.isArray(raw.items)) raw.items.forEach(item => addModel(seen, item, group));
  if (Array.isArray(raw.data)) raw.data.forEach(item => addModel(seen, item, group));
  if (raw.catalog && typeof raw.catalog === 'object') collectModelsFromJson(seen, raw.catalog, group);
}

export function collectCodexModels(config = {}, options = {}) {
  const env = options.env ?? process.env;
  const baseDir = options.baseDir ?? config.configDir ?? process.cwd();
  const home = resolveCodexHome(config, env, baseDir);
  const seen = new Map();
  if (Array.isArray(config.models)) config.models.forEach(entry => addModel(seen, entry));
  if (Array.isArray(config.modelCatalog)) config.modelCatalog.forEach(entry => addModel(seen, entry));
  for (const fileName of ['models_cache.json', 'models.json', 'model_catalog.json', 'model-catalog.json']) {
    try {
      const path = join(home, fileName);
      if (!existsSync(path) || !lstatSync(path).isFile()) continue;
      collectModelsFromJson(seen, JSON.parse(readFileSync(path, 'utf8')));
    } catch { /* optional cache */ }
  }
  let tomlModel = '';
  try {
    const tomlPath = join(home, 'config.toml');
    if (existsSync(tomlPath) && lstatSync(tomlPath).isFile()) {
      const toml = readFileSync(tomlPath, 'utf8');
      tomlModel = /^[ \t]*model[ \t]*=[ \t]*"([^"\r\n]+)"/m.exec(toml)?.[1]?.trim() ?? '';
    }
  } catch { /* optional */ }
  let currentModel = [config.currentModel, config.model, tomlModel]
    .find(value => typeof value === 'string' && value.trim())?.trim();
  if (currentModel) addModel(seen, currentModel);
  if (!seen.size) DEFAULT_CODEX_MODELS.forEach(entry => addModel(seen, entry));
  return {
    models: [...seen.values()].slice(0, 120),
    ...(currentModel ? { currentModel: currentModel.slice(0, 200) } : {}),
  };
}

export async function probeCodex(config = {}, options = {}) {
  const env = codexEnvironment(config, options.env ?? process.env);
  const home = env.CODEX_HOME;
  try { mkdirSync(home, { recursive: true, mode: 0o700 }); } catch { /* probe can still report */ }
  const command = codexBinary(config);
  const base = {
    cwd: existsSync(home) ? home : undefined,
    env, spawnImpl: options.spawnImpl, resolveCommand: options.resolveCommand,
  };
  const [versionResult, statusResult] = await Promise.all([
    runCapture(command, ['--version'], { ...base, timeoutMs: options.versionTimeoutMs ?? 5000 }),
    runCapture(command, ['login', 'status'], { ...base, timeoutMs: options.statusTimeoutMs ?? 8000 }),
  ]);
  const version = firstNonEmptyLine(versionResult.stdout) || firstNonEmptyLine(versionResult.stderr);
  const cliAvailable = !versionResult.error && !versionResult.timedOut && versionResult.status === 0;
  const modelInfo = collectCodexModels(config, { env, baseDir: options.baseDir ?? config.configDir });
  if (!cliAvailable) {
    const detail = versionResult.error
      ? (versionResult.error.code === 'ENOENT' ? '未安装 codex CLI' : clean(versionResult.error.message || String(versionResult.error)))
      : `codex --version 退出码 ${versionResult.status}`;
    return {
      cliAvailable: false,
      version: version ? version.slice(0, 120) : null,
      authState: 'missing',
      authDetail: detail.slice(0, 200),
      authFile: inspectAuthFile(home),
      models: [],
      ...(modelInfo.currentModel ? { currentModel: modelInfo.currentModel } : {}),
    };
  }
  const authFile = inspectAuthFile(home);
  const apiKey = typeof env.OPENAI_API_KEY === 'string' && env.OPENAI_API_KEY.trim().length > 0;
  const statusIn = loginStatusVerdict(statusResult);
  const authState = statusIn || apiKey || ((statusResult.error || statusResult.timedOut) && authFile === 'valid') ? 'signed-in' : 'signed-out';
  let authDetail;
  if (authState === 'signed-in') {
    authDetail = apiKey && authFile !== 'valid' && !statusIn ? '已配置 OPENAI_API_KEY' : '已登录';
  } else {
    authDetail = authFile === 'invalid' ? '凭据文件无效或未登录' : '未登录：缺少有效 auth.json 或 OPENAI_API_KEY';
  }
  return {
    cliAvailable: true,
    version: (version || 'codex').slice(0, 120),
    authState,
    authDetail,
    authFile,
    loginStatus: statusResult.status,
    models: modelInfo.models,
    ...(modelInfo.currentModel ? { currentModel: modelInfo.currentModel } : {}),
  };
}

// ---------------------------------------------------------------------------
// Git credential sync + isolated worktree delivery.
// ---------------------------------------------------------------------------

export function runGit(args, { cwd, input, timeoutMs = 120000 } = {}) {
  return new Promise((resolveGit, rejectGit) => {
    const child = spawn('git', args, {
      ...(cwd ? { cwd } : {}),
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
      stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { killProcessTree(child); } catch { /* ignore */ }
      rejectGit(Error(`git ${args[0]} 超时`));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', error => { clearTimeout(timer); rejectGit(error); });
    child.once('close', code => {
      clearTimeout(timer);
      if (code === 0) resolveGit(stdout.trim());
      else rejectGit(Error((stderr || stdout || `git ${args[0]} 退出码 ${code}`).trim().slice(0, 400)));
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

export async function ensureRemoteGitCredential(config, remoteUrl, options = {}) {
  if (!remoteUrl || !/^https?:\/\//i.test(remoteUrl)) return;
  let hostKey = remoteUrl;
  try { hostKey = new URL(remoteUrl).origin; } catch { /* fallback */ }
  const cached = syncedGitHosts.get(hostKey);
  if (cached && cached > Date.now()) return;
  const git = options.runGitImpl ?? runGit;
  const res = await post(config, 'git/credential', { remoteUrl }, options.fetchImpl ?? fetch);
  if (res?.available && res.username && res.password) {
    const helper = await git(['config', '--global', '--get', 'credential.helper']).catch(() => '');
    if (!helper) await git(['config', '--global', 'credential.helper', 'store']).catch(() => {});
    const payload = `protocol=${res.protocol || 'https'}\nhost=${res.host}\n${res.path ? `path=${res.path}\n` : ''}username=${res.username}\npassword=${res.password}\n\n`;
    await git(['credential', 'approve'], { input: payload, timeoutMs: 15000 }).catch(() => {});
    syncedGitHosts.set(hostKey, Date.now() + 15 * 60_000);
  }
  if (res?.userName) {
    const current = await git(['config', '--global', '--get', 'user.name']).catch(() => '');
    if (!current) await git(['config', '--global', 'user.name', res.userName]).catch(() => {});
  }
  if (res?.userEmail) {
    const current = await git(['config', '--global', '--get', 'user.email']).catch(() => '');
    if (!current) await git(['config', '--global', 'user.email', res.userEmail]).catch(() => {});
  }
}

export function assertRemoteGit(remoteGit) {
  if (!remoteGit || typeof remoteGit !== 'object') throw Error('remoteGit 配置无效');
  const { remoteUrl, base, branch } = remoteGit;
  if (typeof remoteUrl !== 'string' || !remoteUrl.trim() || /[\r\n\0]/.test(remoteUrl)) throw Error('remoteGit.remoteUrl 无效');
  if (typeof base !== 'string' || !/^[0-9a-f]{7,64}$/i.test(base)) throw Error('remoteGit.base 无效');
  if (typeof branch !== 'string' || !/^patrol\/[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$/.test(branch) ||
      branch.includes('..') || branch.includes('//') || branch.endsWith('/') || branch.endsWith('.lock')) {
    throw Error('remoteGit.branch 必须是 patrol/* 交付分支');
  }
  return { remoteUrl: remoteUrl.trim(), base, branch };
}

export async function prepareRemoteWorktree(remoteGit, options = {}) {
  const { remoteUrl, base, branch } = assertRemoteGit(remoteGit);
  const git = options.runGitImpl ?? runGit;
  const root = options.root || process.env.DAXE_PATROL_ROOT || join(homedir(), '.dsh', 'daxe-patrol');
  const repoKey = createHash('sha256').update(remoteUrl).digest('hex').slice(0, 12);
  const repoDir = join(root, 'repos', repoKey);
  const branchSlug = branch.replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 80);
  const worktreeDir = join(root, 'worktrees', `${repoKey}-${branchSlug}`);
  mkdirSync(join(root, 'repos'), { recursive: true });
  mkdirSync(join(root, 'worktrees'), { recursive: true });
  await withRepoLock(repoKey, async () => {
    if (!existsSync(join(repoDir, '.git'))) {
      await git(['clone', '--no-tags', remoteUrl, repoDir], { timeoutMs: 600000 });
    } else {
      await git(['remote', 'set-url', 'origin', remoteUrl], { cwd: repoDir }).catch(() => {});
      await git(['fetch', '--no-tags', 'origin'], { cwd: repoDir, timeoutMs: 300000 });
    }
    const hasBase = await git(['cat-file', '-e', `${base}^{commit}`], { cwd: repoDir }).then(() => true, () => false);
    if (!hasBase) {
      await git(['fetch', '--no-tags', 'origin', base], { cwd: repoDir, timeoutMs: 300000 }).catch(() => {});
    }
    if (!existsSync(worktreeDir)) {
      await git(['worktree', 'prune'], { cwd: repoDir }).catch(() => {});
      const hasBaseNow = await git(['cat-file', '-e', `${base}^{commit}`], { cwd: repoDir }).then(() => true, () => false);
      const ref = hasBaseNow ? base : 'origin/dev';
      await git(['worktree', 'add', '-B', branch, worktreeDir, ref], { cwd: repoDir, timeoutMs: 120000 });
    } else {
      const inside = await git(['rev-parse', '--is-inside-work-tree'], { cwd: worktreeDir }).then(() => true, () => false);
      if (!inside) throw Error('远端工作树目录已存在但不是有效 Git 工作树：' + worktreeDir);
      await git(['checkout', '-B', branch], { cwd: worktreeDir }).catch(() => {});
    }
  });
  return worktreeDir;
}

export async function pushRemoteWorktree(worktreeDir, remoteGit, options = {}) {
  const { branch, base } = assertRemoteGit(remoteGit);
  if (!worktreeDir) return { head: null, branch, pushed: false, dirty: false };
  const git = options.runGitImpl ?? runGit;
  const head = await git(['rev-parse', 'HEAD'], { cwd: worktreeDir }).catch(() => '');
  const dirty = Boolean((await git(['status', '--porcelain'], { cwd: worktreeDir }).catch(() => '')).trim());
  if (!head || head === base) return { head: head || null, branch, pushed: false, dirty };
  await git(['push', '-u', 'origin', `HEAD:refs/heads/${branch}`, '--force'], { cwd: worktreeDir, timeoutMs: 180000 });
  return { head, branch, pushed: true, dirty };
}

// ---------------------------------------------------------------------------
// Bridge daemon.
// ---------------------------------------------------------------------------

function authStartDirective(source) {
  if (!source || typeof source !== 'object') return null;
  if (source.authStart === true) {
    return { force: Boolean(source.auth && typeof source.auth === 'object' && source.auth.force === true) };
  }
  if (source.authStart && typeof source.authStart === 'object') {
    return { force: source.authStart.force === true };
  }
  if (source.auth && typeof source.auth === 'object') {
    const auth = source.auth;
    if (auth.start === true || auth.action === 'start' || auth.type === 'auth/start' || auth.path === 'auth/start') {
      return { force: auth.force === true };
    }
  }
  for (const key of ['commands', 'actions', 'directives']) {
    const list = source[key];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item) continue;
      const action = typeof item === 'string' ? item
        : (item.path ?? item.type ?? item.action ?? item.name ?? item.command);
      if (action === 'auth/start' || action === 'auth.start' || action === 'login' || action === 'auth/login') {
        return { force: Boolean(item && typeof item === 'object' && item.force === true) };
      }
    }
  }
  return null;
}

function normalizeThreadId(value) {
  if (typeof value !== 'string') return undefined;
  const match = /^(?:session-)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(value.trim());
  return match ? match[1] : undefined;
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

export function createCodexBridge(rawConfig = {}, options = {}) {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const spawnImpl = options.spawnImpl;
  const resolveCommand = options.resolveCommand;
  const heartbeatIntervalMs = positiveInt(options.heartbeatIntervalMs, HEARTBEAT_INTERVAL_MS);
  const activityMinMs = positiveInt(options.activityHeartbeatMinMs, 1000);
  const pollIntervalMs = positiveInt(options.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS);
  const presenceIntervalMs = positiveInt(options.presenceIntervalMs, DEFAULT_PRESENCE_INTERVAL_MS);
  const probeIntervalMs = positiveInt(options.probeIntervalMs, DEFAULT_PROBE_INTERVAL_MS);
  const loginPollMs = positiveInt(options.loginPollMs, 2000);
  const onWarn = options.onWarn ?? (message => console.warn('[Daxe Codex]', message));
  const baseDir = options.baseDir ?? (options.configPath ? dirname(resolve(options.configPath)) : process.cwd());

  let stopped = false;
  let started = false;
  let polling = false;
  let probing = false;
  let ready = false;
  let identity = null;
  let proxy;
  let pollTimer;
  let lastError = '';
  let lastProbeAt = 0;
  let lastPresenceAt = 0;
  let pendingAuth = null;
  let authLogin = null;
  let authPollSupported = true;
  let authStatusSupported = true;
  let activityUnsupported = false;
  let authInfo = {
    cliAvailable: false, version: null, authState: 'missing',
    authDetail: '尚未探测', models: [], currentModel: undefined,
  };
  const active = new Map();
  const sampleResources = options.sampleResources ?? resourceSampler();
  const pendingReceipts = new Map();
  const controllers = new Set();
  const chatControllers = new Map();
  const steerInbox = createRemoteSteerInbox();

  function warn(error) {
    const reason = clean(String(error?.message || error || '桥接错误')).slice(0, 200);
    if (reason !== lastError) onWarn(reason);
    lastError = reason;
  }

  function rootFor(config) {
    if (options.worktreeRoot) return options.worktreeRoot;
    if (typeof config.worktreeRoot === 'string' && config.worktreeRoot.trim()) return resolve(config.worktreeRoot);
    return process.env.DAXE_PATROL_ROOT || join(homedir(), '.dsh', 'daxe-patrol');
  }

  function currentConfig() {
    if (!options.configPath) return normalizeBridgeConfig(rawConfig, { baseDir, env });
    return readBridgeConfigFile(options.configPath, { env });
  }

  function presenceBody(config) {
    const body = {
      bridge: 'codex',
      bridgeVersion: BRIDGE_VERSION,
      authState: authInfo.authState,
      accountUsage: authInfo.accountUsage,
      models: authInfo.models,
    };
    if (authInfo.version) body.codexVersion = authInfo.version;
    if (authInfo.authDetail) body.authDetail = authInfo.authDetail;
    if (authInfo.currentModel) body.currentModel = authInfo.currentModel;
    if (pendingAuth) {
      body.auth = pendingAuth;
      body.authUrl = pendingAuth.authUrl;
      body.userCode = pendingAuth.userCode;
    }
    return body;
  }

  function pollExtras() {
    const extras = {
      authState: authInfo.authState,
      accountUsage: authInfo.accountUsage,
      models: authInfo.models,
    };
    if (authInfo.version) extras.codexVersion = authInfo.version;
    if (authInfo.currentModel) extras.currentModel = authInfo.currentModel;
    if (pendingAuth) {
      extras.auth = pendingAuth;
      extras.authUrl = pendingAuth.authUrl;
      extras.userCode = pendingAuth.userCode;
    }
    return extras;
  }

  async function sendPresence(config) {
    if (stopped) return false;
    try {
      const response = await post(config, 'heartbeat', presenceBody(config), fetchImpl);
      if (response && typeof response === 'object' && response.agentId && response.agentId !== config.agentId) {
        throw Error('桥接凭据与目标智能体不匹配');
      }
      lastPresenceAt = Date.now();
      const directive = authStartDirective(response);
      if (directive) await handleAuthStart(config, directive);
      return true;
    } catch (error) {
      warn(error);
      return false;
    }
  }

  async function handleAuthStart(config, directive) {
    try {
      await startAuth(config, { force: directive?.force === true });
    } catch (error) {
      warn(error);
    }
  }

  function signedInPayload(info) {
    const payload = { state: 'signed-in', authState: 'signed-in' };
    if (info?.version) payload.codexVersion = info.version;
    if (Array.isArray(info?.models)) payload.models = info.models;
    if (info?.currentModel) payload.currentModel = info.currentModel;
    return payload;
  }

  async function reportAuth(config, payload) {
    const target = payload && payload.state === 'pending' ? payload : null;
    pendingAuth = target;
    await sendPresence(config);
    // A fast login can report signed-in while this pending report is waiting
    // for its heartbeat; never let the stale pending status overwrite it.
    if (target && pendingAuth !== target) return;
    if (!authStatusSupported) return;
    try {
      await post(config, 'auth/status', payload, fetchImpl);
    } catch (error) {
      if (isUnsupported(error)) authStatusSupported = false;
      else warn(error);
    }
  }

  function clearAuthSession(session) {
    if (!session) return;
    clearTimeout(session.timeoutTimer);
    clearInterval(session.pollTimer);
    session.timeoutTimer = null;
    session.pollTimer = null;
  }

  function stopAuthLogin() {
    const session = authLogin;
    authLogin = null;
    if (!session) return;
    session.done = true;
    session.closedByStop = true;
    clearAuthSession(session);
    try { killProcessTree(session.child); } catch { /* ignore */ }
  }

  async function startAuth(config, { force = false } = {}) {
    if (stopped || authLogin) return;
    if (!force && authInfo.authState === 'signed-in') {
      await reportAuth(config, signedInPayload(authInfo));
      return;
    }
    const childEnv = codexEnvironment(config, env);
    const home = childEnv.CODEX_HOME;
    try { mkdirSync(home, { recursive: true, mode: 0o700 }); } catch { /* spawn reports errors */ }
    const plan = planLaunch(codexBinary(config), ['login', '--device-auth'], resolveCommand);
    let child;
    try {
      child = spawn(plan.command, plan.args, {
        cwd: existsSync(home) ? home : dirname(home), env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      });
    } catch (error) {
      await reportAuth(config, { state: 'failed', authState: authInfo.authState, error: `无法启动 codex login：${clean(error.message)}` });
      return;
    }
    const session = {
      child, buffer: '', authUrl: null, userCode: null, reported: false, done: false,
      closedByStop: false, polling: false, rejectedUrl: false, timedOut: false,
      signedInReported: false, timeoutTimer: null, pollTimer: null,
    };
    authLogin = session;
    const onData = chunk => {
      if (session.done || stopped) return;
      session.buffer = tail(session.buffer + chunk.toString(), 65536);
      const parsed = parseDeviceAuthOutput(session.buffer);
      if (!session.authUrl && parsed.authUrl) session.authUrl = parsed.authUrl;
      if (!session.userCode && parsed.userCode) session.userCode = parsed.userCode;
      if (parsed.rejectedUrls.length && !session.authUrl) session.rejectedUrl = true;
      if (session.authUrl && session.userCode && !session.reported) {
        session.reported = true;
        const pending = {
          state: 'pending',
          authUrl: session.authUrl,
          userCode: session.userCode,
          expiresAt: new Date(Date.now() + positiveInt(config.authCodeTtlMs, 15 * 60_000)).toISOString(),
        };
        pendingAuth = pending;
        void reportAuth(config, pending).catch(() => {});
      }
    };
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    session.timeoutTimer = setTimeout(() => {
      if (session.done) return;
      session.timedOut = true;
      try { killProcessTree(child); } catch { /* ignore */ }
    }, positiveInt(config.authLoginTimeoutMs, 15 * 60_000));
    session.timeoutTimer.unref?.();
    session.pollTimer = setInterval(async () => {
      if (session.done || session.polling || stopped) return;
      session.polling = true;
      try {
        const info = await probeCodex(config, { env, spawnImpl, resolveCommand });
        if (info.authState === 'signed-in' && !session.done) {
          authInfo = info;
          lastProbeAt = Date.now();
          if (!session.signedInReported) {
            session.signedInReported = true;
            pendingAuth = null;
            await reportAuth(config, signedInPayload(info));
          }
        }
      } catch { /* next tick probes again */ }
      finally { session.polling = false; }
    }, loginPollMs);
    session.pollTimer.unref?.();
    const finishSession = async (code, closeSignal) => {
      if (session.done) return;
      session.done = true;
      clearAuthSession(session);
      if (authLogin === session) authLogin = null;
      if (stopped || session.closedByStop) return;
      let info = null;
      try { info = await probeCodex(config, { env, spawnImpl, resolveCommand }); } catch { /* keep previous */ }
      if (info) { authInfo = info; lastProbeAt = Date.now(); }
      const state = info?.authState ?? authInfo.authState;
      if (state === 'signed-in') {
        pendingAuth = null;
        if (!session.signedInReported) {
          session.signedInReported = true;
          await reportAuth(config, signedInPayload(info ?? authInfo));
        }
        return;
      }
      pendingAuth = null;
      let message;
      if (session.timedOut) message = '设备码已过期，请重新发起登录';
      else if (session.rejectedUrl && !session.authUrl) message = '登录输出中的验证地址不在官方白名单内';
      else if (code === 0 && !session.authUrl) message = 'codex login 未返回受信任的设备验证地址';
      else if (code !== 0) message = `codex login 退出码 ${code}${closeSignal ? '（' + closeSignal + '）' : ''}`;
      else message = '登录流程已结束，但未检测到有效凭据';
      await reportAuth(config, {
        state: 'failed', authState: state, error: message.slice(0, 500),
        ...(info?.version ? { codexVersion: info.version } : {}),
      });
    };
    child.once('error', error => {
      session.spawnError = error;
      if (!child.pid) void finishSession(null, null);
    });
    child.once('close', (code, closeSignal) => { void finishSession(code, closeSignal); });
  }

  async function refreshProbe(config, force = false) {
    if (probing) return;
    if (!force && Date.now() - lastProbeAt < probeIntervalMs) return;
    probing = true;
    try {
      const next = await probeCodex(config, { env, spawnImpl, resolveCommand, baseDir: config.configDir });
      const before = JSON.stringify({
        authState: authInfo.authState, version: authInfo.version,
        models: authInfo.models, currentModel: authInfo.currentModel,
      });
      authInfo = next;
      if (next.authState === 'signed-in') {
        const home = codexEnvironment(config, env).CODEX_HOME;
        void codexAccountUsage(home, options.usageFetch).then((usage) => {
          if (stopped || authInfo !== next) return;
          if (usage === null) next.authState = 'signed-out';
          else if (!next.accountUsage || next.accountUsage.checkedAt < usage.checkedAt) next.accountUsage = usage;
          if (ready) void sendPresence(config);
        });
      }
      lastProbeAt = Date.now();
      const after = JSON.stringify({
        authState: authInfo.authState, version: authInfo.version,
        models: authInfo.models, currentModel: authInfo.currentModel,
      });
      if (before !== after && ready && !stopped) void sendPresence(config);
    } catch (error) {
      warn(error);
    } finally {
      probing = false;
    }
  }

  async function sendReceipt(config, key, path, body) {
    try {
      const receipt = await post(config, path, body, fetchImpl);
      if (receipt && receipt.ok === false) throw Error('远端回执未被接受');
      pendingReceipts.delete(key);
    } catch (error) {
      pendingReceipts.set(key, [path, body]);
      warn(error);
    }
  }

  function startKeepalive(config, target, controller) {
    const path = target.kind === 'chat' ? 'chat/heartbeat' : 'heartbeat';
    const base = target.kind === 'chat' ? { id: target.id } : { runId: target.runId };
    let stoppedKeepalive = false;
    let lastActivityAt = 0;
    let pendingActivity = false;
    let sending = false;
    let latestProgress = null;
    const deliver = async (activity) => {
      if (stoppedKeepalive) return;
      if (sending) { if (activity) pendingActivity = true; return; }
      if (activity) pendingActivity = false;
      sending = true;
      try {
        const body = target.kind === 'chat' && latestProgress && !activityUnsupported
          ? { ...base, ...(activity ? { activity: 'tool' } : {}), progress: latestProgress }
          : (activity ? { ...base, activity: 'tool' } : base);
        let response;
        try {
          response = await post(config, path, body, fetchImpl);
        } catch (error) {
          if ((activity || latestProgress) && !activityUnsupported && (error.status === 400 || error.status === 422)) {
            activityUnsupported = true;
            response = await post(config, path, base, fetchImpl);
          } else {
            throw error;
          }
        }
        if (response && (response.cancelRequested === true || response.canceled === true)) {
          const error = new BridgeError(typeof response.cancelReason === 'string' ? response.cancelReason : '已取消', 'CANCELED');
          controller.abort(error);
        }
      } catch (error) {
        warn(error);
      } finally {
        sending = false;
        if (pendingActivity && !stoppedKeepalive) {
          pendingActivity = false;
          void deliver(true);
        }
      }
    };
    const timer = setInterval(() => { void deliver(false); }, heartbeatIntervalMs);
    timer.unref?.();
    return {
      activity(progress) {
        if (progress && typeof progress === 'object') latestProgress = progress;
        if (stoppedKeepalive || activityUnsupported) return;
        const now = Date.now();
        if (now - lastActivityAt < activityMinMs) {
          pendingActivity = true;
          return;
        }
        lastActivityAt = now;
        pendingActivity = false;
        void deliver(true);
      },
      stop() {
        stoppedKeepalive = true;
        clearInterval(timer);
      },
    };
  }

  async function bindThread(config, message, threadId) {
    try {
      const response = await post(config, 'chat/bind', { id: message.id, nativeId: threadId }, fetchImpl);
      if (response && response.ok === false) warn(Error('chat/bind 被拒绝'));
    } catch (error) {
      warn(error);
    }
  }

  async function executeChat(config, message) {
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
    const controller = new AbortController();
    controllers.add(controller);
    chatControllers.set(message.id, controller);
    const keepalive = startKeepalive(config, { kind: 'chat', id: message.id }, controller);
    let worktreeDir;
    let remoteGit = null;
    try {
      try {
        await post(config, 'chat/accept', { id: message.id, sessionId: message.sessionId }, fetchImpl);
      } catch { /* optional endpoint; older hosts have no chat/accept */ }
      const login = await probeCodex(config, { env, spawnImpl, resolveCommand, baseDir: config.configDir });
      if (login.authState !== 'signed-in' || authInfo.authState !== 'signed-in') {
        if (login.authState !== 'signed-in') authInfo = login;
        void sendPresence(config);
        throw new Error('请先在远程电脑上登录 Codex');
      }
      let cwd = config.cwd;
      remoteGit = message.remoteGit && message.remoteGit.remoteUrl ? message.remoteGit : null;
      if (remoteGit) {
        await ensureRemoteGitCredential(config, remoteGit.remoteUrl, { fetchImpl }).catch(warn);
        worktreeDir = await prepareRemoteWorktree(remoteGit, { root: rootFor(config) });
        cwd = worktreeDir;
      }
      let codexStreamText = '';
      let codexStreamItem;
      let codexEvents = [];
      const pushCodexProgress = (ev) => {
        if (ev?.type === 'text' && typeof ev.payload?.text === 'string' && (ev.payload.delta || ev.payload.text.trim())) {
          const sameItem = ev.payload.delta && codexStreamItem === ev.payload.itemId;
          codexStreamText = (codexStreamText + (codexStreamText && !sameItem ? '\n\n' : '') + ev.payload.text).slice(-16000);
          codexStreamItem = ev.payload.itemId;
        } else if (ev?.type === 'tool_call') {
          const name = String(ev.payload?.name || ev.payload?.command || ev.payload?.tool || 'tool').slice(0, 180);
          codexEvents = [...codexEvents.slice(-11), { kind: 'tool', label: `调用工具 ${name}`.slice(0, 200) }];
        } else {
          return;
        }
        keepalive.activity({
          stage: ev.type === 'tool_call' ? 'tool' : 'responding',
          summary: codexEvents.at(-1)?.label || '正在生成回复',
          ...(codexStreamText ? { text: codexStreamText } : {}),
          ...(codexEvents.length ? { events: codexEvents.slice(-8) } : {}),
        });
      };
      const turnAccount = authInfo;
      const imagePaths = stageImages(message.images);
      const turnOptions = {
        config,
        prompt: message.prompt || (message.images?.length ? "请查看所附图片" : ""),
        extraArgs: imagePaths.flatMap(path => ["--image", path]), imagePaths,
        cwd,
        threadId: normalizeThreadId(message.nativeId),
        model: typeof message.model === 'string' && message.model.trim() ? message.model.trim() : config.model,
        effort: typeof message.effort === 'string' ? message.effort : undefined,
        sandbox: message.permission ?? message.sandbox,
        approval: message.approvalPolicy ?? message.approval,
        auto: false,
        timeoutMs: Number(message.timeoutMs) > 0 ? Number(message.timeoutMs) : config.turnTimeoutMs,
        signal: controller.signal,
        env,
        spawnImpl,
        resolveCommand,
        onThread: threadId => bindThread(config, message, threadId),
        sendQuestion: message.liveQuestions ? data => post(config, 'chat/heartbeat', { id: message.id, ...data }, fetchImpl) : undefined,
        onSteerReady: message.liveSteer ? steer => steerInbox.register(message.id, steer) : undefined,
        onTool: () => keepalive.activity(),
        onEvent: pushCodexProgress,
        onQuota: (windows) => {
          if (authInfo !== turnAccount || authInfo.authState !== 'signed-in') return;
          authInfo.accountUsage = { ...authInfo.accountUsage, ...windows, checkedAt: new Date().toISOString() };
        },
      };
      const result = (message.liveSteer || message.liveQuestions) ? await runCodexLiveTurn(turnOptions).catch(error => {
        if (!error.liveUnavailable || controller.signal.aborted) throw error;
        return runCodexTurn(turnOptions);
      }) : await runCodexTurn(turnOptions);
      await steerInbox.close(message.id);
      if (!result.reply || !result.reply.trim()) throw new BridgeError('Codex 未返回文本回复', 'EMPTY');
      if (worktreeDir && remoteGit) {
        const delivery = await pushRemoteWorktree(worktreeDir, remoteGit, { root: rootFor(config) });
        if (delivery.dirty && !delivery.pushed) warn(Error('Codex 工作树有未提交改动，没有可交付提交'));
      }
      await sendReceipt(config, `msg:${message.id}`, 'chat/reply', {
        id: message.id,
        sessionId: message.sessionId,
        reply: result.reply.slice(0, 32000),
        replyId: result.replyId,
      });
    } catch (error) {
      await sendReceipt(config, `msg:${message.id}`, 'chat/reply', {
        id: message.id,
        sessionId: message.sessionId,
        error: controller.signal.aborted ? '已手动停止' : describeError(error),
      });
    } finally {
      if (imageDir) {
        try { bridgeFs.rmSync(imageDir, { recursive: true, force: true, maxRetries: 3 }); } catch (err) { warn(err); }
      }
      keepalive.stop();
      controllers.delete(controller);
      chatControllers.delete(message.id);
      await steerInbox.close(message.id);
    }
  }

  async function executeTask(config, task) {
    const runId = task.runId;
    const issue = task.issue && typeof task.issue === 'object' ? task.issue : {};
    const prompt = [issue.promptText, issue.goal, task.prompt]
      .find(value => typeof value === 'string' && value.trim()) ?? '';
    const controller = new AbortController();
    controllers.add(controller);
    const keepalive = startKeepalive(config, { kind: 'task', runId }, controller);
    let worktreeDir;
    try {
      if (!prompt.trim()) throw new BridgeError('缺少任务正文', 'ARGS');
      const remoteGit = task.remoteGit ?? issue.remoteGit ?? null;
      let cwd = config.cwd;
      if (remoteGit && remoteGit.remoteUrl) {
        await ensureRemoteGitCredential(config, remoteGit.remoteUrl, { fetchImpl }).catch(warn);
        worktreeDir = await prepareRemoteWorktree(remoteGit, { root: rootFor(config) });
        cwd = worktreeDir;
      }
      const result = await runCodexTurn({
        config,
        prompt,
        cwd,
        model: typeof issue.model === 'string' && issue.model.trim() ? issue.model.trim() : config.model,
        effort: typeof issue.effort === 'string' ? issue.effort : undefined,
        auto: true,
        timeoutMs: config.turnTimeoutMs,
        signal: controller.signal,
        env,
        spawnImpl,
        resolveCommand,
        onTool: () => keepalive.activity(),
      });
      let summary = result.reply.trim();
      if (worktreeDir && remoteGit) {
        const delivery = await pushRemoteWorktree(worktreeDir, remoteGit, { root: rootFor(config) });
        if (delivery.pushed) {
          summary += `${summary ? '\n\n' : ''}交付分支 ${remoteGit.branch}，提交 ${delivery.head}`;
        } else if (delivery.dirty) {
          summary += `${summary ? '\n\n' : ''}注意：工作树有未提交改动，未推送交付分支。`;
        }
      }
      if (!summary) summary = 'Codex 已完成';
      await sendReceipt(config, `task:${runId}`, 'report', {
        runId, outcome: 'succeeded', summary: summary.slice(0, 6000),
      });
    } catch (error) {
      const canceled = controller.signal.aborted && error?.code === 'CANCELED' || error?.code === 'CANCELED';
      await sendReceipt(config, `task:${runId}`, 'report', {
        runId,
        outcome: canceled ? 'canceled' : 'failed',
        summary: (canceled ? '已取消' : describeError(error)).slice(0, 6000),
      });
    } finally {
      keepalive.stop();
      controllers.delete(controller);
    }
  }

  async function activate(next) {
    stopAuthLogin();
    await closeServer(proxy);
    proxy = undefined;
    pendingReceipts.clear();
    pendingAuth = null;
    activityUnsupported = false;
    authPollSupported = true;
    authStatusSupported = true;
    lastProbeAt = 0;
    lastPresenceAt = 0;
    ready = false;
    identity = next;
    authInfo = {
      cliAvailable: false, version: null, authState: 'missing',
      authDetail: '尚未探测', models: [], currentModel: undefined,
    };
    if (next.channel && next.mcpPort && next.mcpKey) {
      try {
        proxy = startMcpProxy(next, (config, path, body) => forward(config, path, body, fetchImpl));
      } catch (error) { warn(error); }
    }
    if (options.writeManagedConfig !== false && next.mcpPort && next.mcpKey) {
      try { ensureCodexManagedConfig(next, { env }); } catch (error) { warn(error); }
    }
  }

  async function tick() {
    if (stopped || polling) return;
    polling = true;
    try {
      let next;
      try { next = currentConfig(); }
      catch (error) { warn(error); return; }
      const changed = !identity || JSON.stringify(identity) !== JSON.stringify(next);
      if (changed) {
        if (active.size > 0) return;
        await activate(next);
      }
      const config = identity;
      if (!config) return;
      if (!probing && Date.now() - lastProbeAt >= probeIntervalMs) await refreshProbe(config, true);
      if (!ready) {
        try {
          const response = await post(config, 'heartbeat', presenceBody(config), fetchImpl);
          if (response && typeof response === 'object' && response.agentId && response.agentId !== config.agentId) {
            throw Error('桥接凭据与目标智能体不匹配');
          }
          lastPresenceAt = Date.now();
          ready = true;
          const directive = authStartDirective(response);
          if (directive) void handleAuthStart(config, directive);
        } catch (error) { warn(error); return; }
      }
      for (const [key, [path, body]] of [...pendingReceipts.entries()]) {
        await sendReceipt(config, key, path, body);
      }
      if (Date.now() - lastPresenceAt >= presenceIntervalMs) await sendPresence(config);
      if (authPollSupported) {
        try {
          const response = await post(config, 'auth/poll', { authState: authInfo.authState }, fetchImpl);
          const directive = authStartDirective(response);
          if (directive) void handleAuthStart(config, directive);
        } catch (error) {
          if (isUnsupported(error)) authPollSupported = false;
          else warn(error);
        }
      }
      const maxConcurrency = positiveInt(config.maxConcurrency, DEFAULT_MAX_CONCURRENCY);
      const resources = sampleResources(active.size, maxConcurrency);
      const { slots } = resources;
      const poll = await post(config, 'chat/poll', {
        questionReady: true, steerReady: steerInbox.ready(),
        resources,
        bridgeVersion: 2,
        busy: options.updates?.trial || slots <= 0,
        maxMessages: Math.max(1, Math.min(100, slots)),
        activeSessionIds: [...active.keys()].slice(0, 200),
        acceptsImages: true,
        ...pollExtras(),
      }, fetchImpl);
      if (stopped) return;
      steerInbox.receive(poll?.steers, (path, body) => post(config, path, body, fetchImpl), warn);
      if (Array.isArray(poll?.cancelMessageIds)) {
        for (const id of poll.cancelMessageIds) chatControllers.get(id)?.abort(new Error('已手动停止'));
      }
      if (poll?.refreshQuota && Date.now() - lastProbeAt >= 5000) void refreshProbe(config, true);
      const directive = authStartDirective(poll);
      if (directive) void handleAuthStart(config, directive);
      const incoming = Array.isArray(poll?.messages) ? poll.messages : poll?.message ? [poll.message] : [];
      if (options.updates && await options.updates.poll(config, (cfg, path, body) => forward(cfg, path, body, fetchImpl),
          !incoming.length && !active.size && !pendingReceipts.size && !authLogin && !pendingAuth && !probing)) return;
      if (incoming.length) {
        for (const message of incoming) {
          if (!message || typeof message !== 'object' || !message.id || !message.sessionId ||
              typeof message.prompt !== 'string') continue;
          if (active.has(message.sessionId)) continue;
          if (active.size >= maxConcurrency) break;
          active.set(message.sessionId, message.id);
          void executeChat(config, message).catch(warn).finally(() => { active.delete(message.sessionId); });
        }
        return;
      }
      if (!slots || active.size > 0) return;
      const claim = await post(config, 'claim', {}, fetchImpl);
      const task = claim?.task;
      if (task?.runId && !active.has(`task:${task.runId}`) && active.size < maxConcurrency) {
        const key = `task:${task.runId}`;
        active.set(key, task.runId);
        void executeTask(config, task).catch(warn).finally(() => { active.delete(key); });
      }
    } catch (error) {
      warn(error);
    } finally {
      polling = false;
    }
  }

  function start() {
    if (started) return bridge;
    started = true;
    stopped = false;
    pollTimer = setInterval(() => { void tick(); }, pollIntervalMs);
    void tick();
    return bridge;
  }

  async function stop() {
    if (stopped) return;
    stopped = true;
    if (pollTimer) { clearInterval(pollTimer); pollTimer = undefined; }
    for (const controller of [...controllers]) {
      try { controller.abort(new BridgeError('桥接停止', 'CANCELED')); } catch { /* ignore */ }
    }
    stopAuthLogin();
    await closeServer(proxy);
    proxy = undefined;
  }

  const bridge = {
    get config() { return identity; },
    get stopped() { return stopped; },
    get started() { return started; },
    get ready() { return ready; },
    get activeSessions() { return active; },
    get authInfo() { return authInfo; },
    get pendingAuth() { return pendingAuth; },
    get proxy() { return proxy; },
    get heartbeatIntervalMs() { return heartbeatIntervalMs; },
    tick,
    start,
    stop,
    probe(force = true) { return refreshProbe(identity ?? currentConfig(), force); },
    startAuth(force = false) { return startAuth(identity ?? currentConfig(), { force }); },
    ensureManagedConfig() { return ensureCodexManagedConfig(identity ?? currentConfig(), { env }); },
    presence() { return sendPresence(identity ?? currentConfig()); },
  };
  return bridge;
}

// ---------------------------------------------------------------------------
// CLI (daemon, --login terminal fallback, --probe diagnostics).
// ---------------------------------------------------------------------------

const USAGE = [
  'Daxe 远程 Codex 桥接',
  '',
  '用法：',
  '  node codex-remote-bridge.mjs [--config <codex-remote.json>] [--probe]',
  '  node codex-remote-bridge.mjs --login [--config <codex-remote.json>]',
  '',
  '默认读取脚本同目录的 codex-remote.json（也可用 CODEX_REMOTE_CONFIG 指定）。',
  '--login 在远端终端直接运行 codex login --device-auth，把验证地址与设备码显示在当前终端。',
  '',
].join('\n');

function parseCliArgs(argv) {
  const result = { config: '', login: false, probe: false, help: false, version: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--login') result.login = true;
    else if (arg === '--probe') result.probe = true;
    else if (arg === '--help' || arg === '-h') result.help = true;
    else if (arg === '--version' || arg === '-V') result.version = true;
    else if (arg === '--config') {
      const value = argv[++index];
      if (!value) throw Error('--config 缺少路径');
      result.config = value;
    } else if (arg.startsWith('--config=')) result.config = arg.slice('--config='.length);
    else throw Error('未知参数：' + arg);
  }
  return result;
}

export async function runCodexLoginCli(config, options = {}) {
  const env = options.env ?? process.env;
  const childEnv = codexEnvironment(config, env);
  const home = childEnv.CODEX_HOME;
  try { mkdirSync(home, { recursive: true, mode: 0o700 }); } catch { /* ignore */ }
  const plan = planLaunch(codexBinary(config), ['login', '--device-auth'], options.resolveCommand);
  const spawnFn = options.spawnImpl ?? spawn;
  await new Promise((resolveLogin, rejectLogin) => {
    const child = spawnFn(plan.command, plan.args, {
      cwd: existsSync(home) ? home : dirname(home), env: childEnv,
      stdio: 'inherit', windowsHide: false,
    });
    child.once('error', rejectLogin);
    child.once('close', code => {
      if (code === 0) resolveLogin();
      else rejectLogin(Object.assign(Error(`codex login 退出码 ${code}`), { exitCode: code }));
    });
  });
}

async function main(argv = process.argv.slice(2)) {
  const cli = parseCliArgs(argv);
  if (cli.help) { process.stdout.write(USAGE); return; }
  if (cli.version) { process.stdout.write(`daxe-codex-remote-bridge ${BRIDGE_VERSION}\n`); return; }
  const defaultPath = process.env.CODEX_REMOTE_CONFIG || fileURLToPath(new URL('./codex-remote.json', import.meta.url));
  const configPath = cli.config ? resolve(cli.config) : defaultPath;
  if (cli.probe) {
    const config = readBridgeConfigFile(configPath);
    const info = await probeCodex(config, { env: process.env });
    process.stdout.write(JSON.stringify({
      version: info.version,
      cliAvailable: info.cliAvailable,
      authState: info.authState,
      authDetail: info.authDetail,
      models: info.models,
      currentModel: info.currentModel ?? null,
    }, null, 2) + '\n');
    return;
  }
  if (cli.login) {
    const config = existsSync(configPath)
      ? readBridgeConfigFile(configPath)
      : normalizeBridgeConfig({}, { baseDir: dirname(configPath), env: process.env });
    await runCodexLoginCli(config);
    return;
  }
  const config = readBridgeConfigFile(configPath);
  const bridge = superviseBridge({ config, configPath, env: process.env });
  const shutdown = () => {
    bridge.stop().catch(() => {}).finally(() => { process.exitCode = 0; });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  process.stdout.write(`[Daxe] 远程 Codex 桥接已启动 (agent=${config.agentId ?? '未配置'}, CODEX_HOME=${config.codexHome})\n`);
  bridge.start();
}

const selfPath = fileURLToPath(import.meta.url);
const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
const isMain = Boolean(invokedPath) && (process.platform === 'win32'
  ? invokedPath.toLowerCase() === selfPath.toLowerCase()
  : invokedPath === selfPath);
if (isMain) {
  main().catch(error => {
    console.error('[Daxe]', clean(error?.message || error));
    process.exitCode = 1;
  });
}

export function launchBridge(options, updates) {
  return createCodexBridge(options.config, { ...options, updates });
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
