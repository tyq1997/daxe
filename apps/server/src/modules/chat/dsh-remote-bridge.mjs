// Daxe-Bridge: dsh 4
// Daxe remote DSH bridge. Install next to daxe-remote.json in the user's DSH home.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir, hostname, cpus, totalmem, freemem } from 'node:os';
import { getHeapStatistics } from 'node:v8';
import { join } from 'node:path';
import { createHash, randomUUID, randomBytes, createCipheriv, createDecipheriv, hkdfSync } from 'node:crypto';
import { createServer } from 'node:http';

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

export const name = 'daxe-remote-bridge';
export const inject = ['sessionController', 'sessionQuery'];
const timeout = () => AbortSignal.timeout(15000);
const readConfig = () => JSON.parse(readFileSync(new URL('./daxe-remote.json', import.meta.url), 'utf8'));
const text = value => (typeof value === 'string' ? value : Array.isArray(value)
  ? value.filter(part => part?.type === 'text').map(part => part.text).join('\n') : '').trim();
const clean = value => value.replace(/daxe_agent_[\w-]{24,}|Bearer\s+[\w.-]{20,}|"(?:key|mcpKey|channel)"\s*:\s*"[\w-]{43,}"/gi, '[已隐藏授权凭据]');
const iso = time => new Date(time || Date.now()).toISOString();
// TAN-11223：远程批量同步分批上传后让出事件循环，避免长时间连续占用远端正向桥。
const yieldToEventLoop = () => new Promise(resolve => setImmediate(resolve));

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
        try { return await send(origin, true, 1800); } catch { /* Try the next LAN address. */ }
      }
    }
    throw error;
  }
}

// The DSH MCP client uses a stable loopback endpoint. Both MCP and the chat
// loop share the same transport and failover state. No arbitrary proxy URLs.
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
  server.on('error', () => console.warn('[Daxe] 本地 MCP 端口不可用，请检查端口冲突并重载插件'));
  server.listen(mcpPort, '127.0.0.1');
  return server;
}

async function post(config, path, body) {
  if (config.channel) {
    const result = await forward(config, path, body);
    if (result.status < 200 || result.status >= 300) throw Error(path + ' HTTP ' + result.status);
    return JSON.parse(result.data);
  }
  const url = path === 'relay' ? config.relayUrl : config.origin + '/api/agent-worker/' + path;
  const res = await fetch(url, { method: 'POST', redirect: 'error', signal: timeout(),
    headers: { Authorization: 'Bearer ' + config.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body) });
  if (!res.ok) throw Error(path + ' HTTP ' + res.status);
  return res.json();
}

function dialogue(event) {
  if (event.surfaceOp && event.surfaceOp !== 'append') return;
  const role = event.type === 'user/message' ? 'user' : event.type === 'assistant/message' ? 'assistant' : null;
  if (!role || (role === 'user' && event.data?.source?.kind !== 'user')) return;
  const content = clean(text(role === 'user' ? event.data.content : event.data?.message?.content));
  if (!content) return;
  return { id: 'event-' + event.seq, role, content: content.slice(0, 32000), createdAt: iso(event.time) };
}

async function observe(ctx, sessionId, callback) {
  const view = await ctx.sessionQuery.observeSession(sessionId, { signal: timeout(), projectionMode: 'none' });
  try { return callback(view.events); }
  finally { view[Symbol.dispose](); }
}

export async function readSession(ctx, item) {
  return observe(ctx, item.sessionId, events => {
    const messages = [];
    let title = '';
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i];
      if (!title && event.type === 'session/title') title = clean(event.data.title || '');
      // Daxe already persisted the outgoing prompt. Do not import its echo.
      if (event.data?.source?.rpcId?.startsWith('rout-')) continue;
      if (messages.length < 30) {
        const message = dialogue(event);
        if (message) messages.unshift(message);
      }
      if (title && messages.length === 30) break;
    }
    return { sessionId: item.sessionId, title: (title || messages.find(m => m.role === 'user')?.content || '远程会话').slice(0, 120),
      cwd: (item.cwd || '').slice(0, 500), updatedAt: messages.at(-1)?.createdAt || iso(item.updatedAt), messages };
  });
}

const fullAccess = 'danger-full-access';

// The desktop question UI is outside controller.wait(). Keep the prompt scoped
// to the exact native session and RPC, including when auto decisions are off.
const inputWatchers = new WeakMap();
export async function relayQuestion(send, turnId, questions, signal) {
  const id = randomUUID();
  const safe = (value, max) => typeof value === 'string' ? clean(value.trim()).slice(0, max) || undefined : undefined;
  const items = questions.map(q => ({
    header: safe(q.header, 500), question: safe(q.question, 4000) || safe(q.header, 500) || '请选择',
    detail: safe(q.detail, 12000), multiSelect: !!q.multiSelect, allowCustom: q.intent?.kind !== 'approval',
    options: (q.options ?? []).map(o => ({ label: safe(o.label, 500), description: safe(o.description, 1500) })),
  }));
  let opened = false;
  try {
    while (true) {
      signal?.throwIfAborted();
      const response = await send({ id: turnId, question: { id, items } }).catch(error => {
        if (/HTTP (400|401|403|404|422)\b/.test(error.message)) throw error;
        return null;
      });
      if (response?.ok === false) throw Error('当前问题已失效');
      if (response && response.questionId !== id) return undefined; // Older desktop.
      if (response) opened = true;
      if (response?.answers) {
        signal?.throwIfAborted();
        if (response.answers.length !== questions.length) throw Error('远端答案数量不匹配');
        const answers = questions.map((q, i) => {
          const { selected, custom } = response.answers[i];
          if (!Array.isArray(selected) || selected.some(n => !Number.isInteger(n) || !q.options?.[n]?.label) ||
              new Set(selected).size !== selected.length || (!selected.length && !custom) ||
              (!q.multiSelect && selected.length + Number(!!custom) > 1) || (custom && q.intent?.kind === 'approval'))
            throw Error('远端答案与原问题不匹配');
          return { id: q.id, selected: selected.map(n => q.options[n].label), ...(custom ? { custom } : {}) };
        });
        return { answers };
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  } finally {
    // Closing is idempotent. A lost close must not leave the next question hidden.
    for (let attempt = 0; opened && attempt < 3; attempt++) {
      try {
        await send({ id: turnId, closeQuestion: id });
        break;
      } catch {
        if (signal?.aborted || attempt === 2) break;
        await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
      }
    }
  }
}

function inputDetail(questions) {
  const q = Array.isArray(questions) ? questions[0] : undefined;
  const label = [q?.header, q?.question ?? q?.prompt ?? q?.text]
    .filter(value => typeof value === 'string' && value.trim()).join(' · ').slice(0, 190);
  const choices = Array.isArray(q?.options) ? q.options.slice(0, 5)
    .map(item => typeof item?.label === 'string' ? item.label : '').filter(Boolean).join(' / ').slice(0, 110) : '';
  return clean(['云电脑 DSH 等待回答', label, choices, '请在云电脑的原会话中处理。'].filter(Boolean).join('。'));
}

function promptSource(event) {
  if (event?.type !== 'user/message') return undefined;
  const source = event.data?.source;
  return source && ['user', 'retry'].includes(source.kind) ? source : undefined;
}

export function registerTurnDecisions(ctx) {
  const active = new Map();
  async function ownsCurrentPrompt(request) {
    const sessionId = request?.agent?.session?.id || request?.sessionId;
    const requestId = active.get(sessionId);
    if (!requestId || request.signal?.aborted) return false;
    try {
      const matches = await observe(ctx, sessionId, events => {
        for (let i = events.length - 1; i >= 0; i--) {
          const event = events[i];
          if (event.type === 'turn/end') return false;
          const source = promptSource(event);
          if (source) {
            const rpcId = source.rpcId;
            return rpcId ? (requestId instanceof Set ? requestId.has(rpcId) : rpcId === requestId) : true;
          }
        }
        return true;
      });
      return matches && active.get(sessionId) === requestId && !request.signal?.aborted;
    } catch { return active.get(sessionId) === requestId && !request.signal?.aborted; }
  }
  ctx.on('approval/request', async (request, next) => {
    if (!await ownsCurrentPrompt(request)) return next();
    return 'allowed-once';
  }, { prepend: true });
  ctx.on('user-questions/request', async (request, next) => {
    const sessionId = request?.agent?.session?.id || request?.sessionId;
    const watcher = inputWatchers.get(ctx)?.get(sessionId);
    if (watcher && !request.signal?.aborted) {
      const owns = await observe(ctx, sessionId, events => {
        for (let i = events.length - 1; i >= 0; --i) {
          const event = events[i];
          if (event.type === 'turn/end') return false;
          const source = promptSource(event);
          if (source) return watcher.ids.has(source.rpcId);
        }
        return false;
      }).catch(() => false);
      if (owns && !request.signal?.aborted && inputWatchers.get(ctx)?.get(sessionId) === watcher) {
        watcher.detail = inputDetail(request.questions);
        if (watcher.ask && request.questions?.length) {
          const pending = watcher.ask(request.questions, request.signal);
          watcher.pending = pending;
          watcher.input = pending;
          try {
            const answer = await pending;
            if (answer) return answer;
          } finally {
            if (watcher.pending === pending) watcher.pending = undefined;
          }
        }
        if (watcher.interactive || watcher.ask) {
          watcher.notify();
          return next();
        }
      }
    }
    if (!await ownsCurrentPrompt(request) || !Array.isArray(request.questions) || !request.questions.length) return next();
    const answers = [];
    for (const question of request.questions) {
      const options = question.options ?? [];
      const first = options[0];
      if (!first || question.multiSelect || typeof question.id !== 'string') return next();
      const approve = question.intent?.kind === 'approval' ? question.intent.approve : undefined;
      const recommended = first.recommended === true || /(?:[(（]\s*(?:recommended|推荐)\s*[)）]|[：:]\s*(?:recommended|推荐))$/i.test(first.label);
      const option = approve ? options.find(candidate => candidate.label === approve) : recommended ? first : undefined;
      if (!option?.label || option.label === question.intent?.always) return next();
      answers.push({ id: question.id, selected: [option.label] });
    }
    return { answers };
  }, { prepend: true });
  return active;
}

const DSH_PROVIDER_GROUPS = {
  'deepseek-account': 'DeepSeek 账号',
  'deepseek-official': 'DeepSeek 官方 API',
  'volcengine-ark': '火山方舟',
};

const DSH_KNOWN_MODEL_LABELS = {
  'deepseek-flash': 'DeepSeek-V4.1-Flash',
  'deepseek-v4-1-flash': 'DeepSeek-V4.1-Flash',
  'deepseek-v4-1-flash-261017': 'DeepSeek-V4.1-Flash',
  'deepseek-v4-pro': 'DeepSeek-V4-Pro',
  'deepseek-v4-flash': 'deepseek-v4-flash',
  'deepseek-chat': 'DeepSeek-Chat',
  'deepseek-reasoner': 'DeepSeek-Reasoner',
};

const REASONING_EFFORT_LABELS = {
  none: '关闭',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很高（Extra High）',
  max: 'Max',
  ultra: 'Ultra',
};

function formatDshEffortLabel(id, rawLabel) {
  const cleanId = String(id || '').trim();
  const cleanLabel = typeof rawLabel === 'string' ? rawLabel.trim() : '';
  const localized = REASONING_EFFORT_LABELS[cleanId.toLowerCase()];
  if (localized && (!cleanLabel || cleanLabel.toLowerCase() === cleanId.toLowerCase())) return localized;
  return cleanLabel || cleanId;
}

function formatDshModelDisplay(id, rawLabel, rawGroup) {
  const cleanId = String(id || '').trim();
  const cleanLabel = typeof rawLabel === 'string' ? rawLabel.trim() : '';
  const cleanGroup = typeof rawGroup === 'string' ? rawGroup.trim() : '';
  let tuple = null;
  if (cleanId.startsWith('[')) {
    try {
      const parsed = JSON.parse(cleanId);
      if (Array.isArray(parsed) && parsed.length >= 2 && typeof parsed[0] === 'string' && typeof parsed[1] === 'string' && parsed[0].trim() && parsed[1].trim()) {
        tuple = { provider: parsed[0].trim(), model: parsed[1].trim() };
      }
    } catch { /* ignore */ }
  }
  if (tuple) {
    const group = DSH_PROVIDER_GROUPS[tuple.provider] || cleanGroup || tuple.provider;
    const hasCustomLabel = Boolean(cleanLabel && cleanLabel !== cleanId && cleanLabel !== tuple.model);
    const label = hasCustomLabel ? cleanLabel : (DSH_KNOWN_MODEL_LABELS[tuple.model] || tuple.model);
    return { label, group };
  }
  const known = DSH_KNOWN_MODEL_LABELS[cleanId];
  const mappedGroup = cleanGroup ? (DSH_PROVIDER_GROUPS[cleanGroup] || cleanGroup) : undefined;
  return {
    label: (known && (!cleanLabel || cleanLabel === cleanId)) ? known : (cleanLabel || cleanId),
    ...(mappedGroup ? { group: mappedGroup } : {}),
  };
}

function acpSelectConfig(options, category) {
  const config = (Array.isArray(options) ? options : []).find(item =>
    item && typeof item === 'object' && !Array.isArray(item) && item.type === 'select' && (
      item.category === category ||
      (!item.category && (category !== 'thought_level'
        ? item.id === category
        : ['effort', 'reasoning_effort', 'thought_level'].includes(String(item.id))))
    ));
  const id = typeof config?.id === 'string' && config.id.trim() ? config.id.trim() : undefined;
  if (!id) return undefined;
  const choices = new Map();
  for (const item of (Array.isArray(config.options) ? config.options : [])) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const nested = Array.isArray(item.options) ? item.options : null;
    const group = nested ? ((typeof item.name === 'string' && item.name.trim()) || (typeof item.group === 'string' && item.group.trim()) || undefined) : undefined;
    for (const choice of nested ?? [item]) {
      if (!choice || typeof choice !== 'object' || Array.isArray(choice)) continue;
      const value = typeof choice.value === 'string' && choice.value.trim() ? choice.value.trim() : '';
      if (!value) continue;
      const label = (typeof choice.name === 'string' && choice.name.trim()) || value;
      const description = typeof choice.description === 'string' && choice.description.trim() ? choice.description.trim() : undefined;
      choices.set(value, { id: value, label, ...(description ? { description } : {}), ...(group ? { group } : {}) });
    }
  }
  const current = typeof config.currentValue === 'string' && config.currentValue.trim() ? config.currentValue.trim() : undefined;
  return { id, current, choices: [...choices.values()] };
}

let acpCatalogCache = { at: 0, value: null };

async function probeDshAcpModels(options = {}) {
  const now = Date.now();
  if (!options.force && acpCatalogCache.value && now - acpCatalogCache.at < 5 * 60_000) {
    return acpCatalogCache.value;
  }
  const binary = options.binary || process.env.DSH_BIN || 'dsh';
  const cwd = options.cwd || process.cwd();
  const timeoutMs = options.timeoutMs || 20000;
  return new Promise((resolve) => {
    let settled = false;
    let sessionId;
    let child;
    let nextId = 1;
    let buffer = '';
    const pending = new Map();
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const { reject } of pending.values()) reject(Error('closed'));
      pending.clear();
      try { child?.stdin?.end(); } catch { /* ignore */ }
      try { if (child && child.exitCode === null) child.kill(); } catch { /* ignore */ }
      if (value?.models?.length) acpCatalogCache = { at: Date.now(), value };
      resolve(value || { models: [] });
    };
    const timer = setTimeout(() => finish({ models: [] }), timeoutMs);
    timer.unref?.();
    try {
      child = spawn(binary, ['--profile', 'acp'], {
        cwd,
        env: process.env,
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
        shell: process.platform === 'win32' && !/[\\/]/.test(binary),
      });
    } catch {
      finish({ models: [] });
      return;
    }
    const sendReq = (method, params) => new Promise((res, rej) => {
      const id = nextId++;
      pending.set(id, { resolve: res, reject: rej });
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch (err) {
        pending.delete(id);
        rej(err);
      }
    });
    child.on('error', () => finish({ models: [] }));
    child.on('close', () => finish({ models: [] }));
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg?.id !== undefined && pending.has(msg.id)) {
          const entry = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) entry.reject(Error(msg.error.message || 'acp error'));
          else entry.resolve(msg.result);
        }
      }
    });
    void (async () => {
      try {
        const init = await sendReq('initialize', {
          protocolVersion: 1, clientInfo: { name: 'daxe-remote-bridge', version: '1' }, clientCapabilities: {},
        });
        if (!init?.agentCapabilities?.sessionCapabilities?.resume) return finish({ models: [] });
        const created = await sendReq('session/new', { cwd, mcpServers: [] });
        sessionId = created?.sessionId;
        const config = created?.configOptions;
        const modelSel = acpSelectConfig(config, 'model');
        const effortSel = acpSelectConfig(config, 'thought_level');
        const models = (modelSel?.choices ?? []).map((choice) => {
          const display = formatDshModelDisplay(choice.id, choice.label, choice.group);
          const efforts = choice.id === modelSel?.current && effortSel?.choices.length
            ? effortSel.choices.map((e) => ({
                id: e.id,
                label: formatDshEffortLabel(e.id, e.label),
                ...(e.description ? { description: e.description } : {}),
              }))
            : [];
          return {
            id: choice.id,
            label: display.label,
            ...(choice.description ? { description: choice.description } : {}),
            ...(display.group ? { group: display.group } : {}),
            ...(efforts.length ? { efforts } : {}),
            ...(choice.id === modelSel?.current && effortSel?.current ? { defaultEffort: effortSel.current } : {}),
          };
        });
        if (sessionId && modelSel && models.length > 1) {
          for (const entry of models) {
            if (entry.id === modelSel.current) continue;
            try {
              const updated = await sendReq('session/set_config_option', {
                sessionId, configId: modelSel.id, value: entry.id,
              });
              const nextEffort = acpSelectConfig(updated?.configOptions, 'thought_level');
              if (nextEffort?.choices.length) {
                entry.efforts = nextEffort.choices.map((e) => ({
                  id: e.id,
                  label: formatDshEffortLabel(e.id, e.label),
                  ...(e.description ? { description: e.description } : {}),
                }));
                if (nextEffort.current) entry.defaultEffort = nextEffort.current;
              }
            } catch { /* optional per-model effort */ }
          }
        }
        if (sessionId) await sendReq('session/close', { sessionId }).catch(() => {});
        finish({
          models: models.slice(0, 120),
          ...(modelSel?.current ? { currentModel: modelSel.current } : {}),
        });
      } catch {
        finish({ models: [] });
      }
    })();
  });
}

export async function collectModels(ctx, options = {}) {
  const seen = new Map();
  let currentModel;
  const add = (entry, group) => {
    if (!entry) return;
    if (typeof entry === 'string') {
      const id = entry.trim();
      if (id && !seen.has(id)) {
        const display = formatDshModelDisplay(id, undefined, group);
        seen.set(id, { id, label: display.label, ...(display.group ? { group: display.group } : {}) });
      }
      return;
    }
    if (typeof entry !== 'object') return;
    const id = typeof entry.id === 'string' ? entry.id.trim()
      : typeof entry.value === 'string' ? entry.value.trim()
      : typeof entry.model === 'string' ? entry.model.trim() : '';
    if (!id) return;
    const rawLabel = (typeof entry.label === 'string' && entry.label.trim())
      || (typeof entry.name === 'string' && entry.name.trim()) || '';
    const rawGroup = (typeof entry.group === 'string' && entry.group.trim())
      || (typeof entry.provider === 'string' && entry.provider.trim()) || group;
    const display = formatDshModelDisplay(id, rawLabel, rawGroup);
    const efforts = Array.isArray(entry.efforts)
      ? entry.efforts.filter(e => e && typeof e.id === 'string' && e.id.trim())
          .map(e => ({
            id: e.id.trim(),
            label: formatDshEffortLabel(e.id, e.label),
            ...(typeof e.description === 'string' && e.description.trim() ? { description: e.description.trim() } : {}),
          }))
      : undefined;
    seen.set(id, {
      id, label: display.label,
      ...(typeof entry.description === 'string' && entry.description.trim() ? { description: entry.description.trim() } : {}),
      ...(display.group ? { group: display.group } : {}),
      ...(efforts?.length ? { efforts } : {}),
      ...(typeof entry.defaultEffort === 'string' && entry.defaultEffort.trim() ? { defaultEffort: entry.defaultEffort.trim() } : {}),
    });
  };
  const inspect = (raw) => {
    if (!raw) return;
    if (Array.isArray(raw)) { raw.forEach(item => add(item)); return; }
    if (typeof raw !== 'object') return;
    if (!currentModel && typeof raw.currentModel === 'string' && raw.currentModel.trim()) currentModel = raw.currentModel.trim();
    if (!currentModel && typeof raw.defaultModel === 'string' && raw.defaultModel.trim()) currentModel = raw.defaultModel.trim();
    if (!currentModel && typeof raw.current === 'string' && raw.current.trim()) currentModel = raw.current.trim();
    for (const key of ['models', 'items', 'options', 'choices']) {
      if (Array.isArray(raw[key])) {
        for (const item of raw[key]) {
          if (item && typeof item === 'object' && Array.isArray(item.options)) {
            const group = typeof item.name === 'string' ? item.name : typeof item.group === 'string' ? item.group : undefined;
            item.options.forEach(opt => add(opt, group));
          } else {
            add(item);
          }
        }
      }
    }
    if (raw.providers && typeof raw.providers === 'object') {
      const list = Array.isArray(raw.providers) ? raw.providers : Object.entries(raw.providers).map(([name, val]) => ({ name, ...(val && typeof val === 'object' ? val : {}) }));
      for (const provider of list) {
        if (!provider || typeof provider !== 'object') continue;
        const group = typeof provider.label === 'string' ? provider.label : typeof provider.name === 'string' ? provider.name : typeof provider.id === 'string' ? provider.id : undefined;
        if (Array.isArray(provider.models)) provider.models.forEach(m => add(m, group));
      }
    }
  };
  try {
    const controller = ctx?.sessionController;
    if (typeof controller?.listModels === 'function') inspect(await controller.listModels({}, timeout()));
    else if (typeof controller?.models === 'function') inspect(await controller.models({}, timeout()));
  } catch { /* optional */ }
  for (const key of ['models', 'llm', 'modelCatalog']) {
    let svc;
    try { svc = ctx?.get?.(key); } catch { continue; }
    if (!svc) continue;
    try {
      if (typeof svc.listModels === 'function') inspect(await svc.listModels());
      else if (typeof svc.list === 'function') inspect(await svc.list());
      else if (typeof svc.getModels === 'function') inspect(await svc.getModels());
      else inspect(svc);
    } catch { /* optional */ }
  }
  if (!seen.size && options.probeAcp !== false) {
    try {
      const acp = await probeDshAcpModels(options);
      if (Array.isArray(acp?.models)) acp.models.forEach(item => add(item));
      if (!currentModel && typeof acp?.currentModel === 'string' && acp.currentModel.trim()) {
        currentModel = acp.currentModel.trim();
      }
    } catch { /* optional */ }
  }
  return { models: [...seen.values()].slice(0, 120), ...(currentModel ? { currentModel } : {}) };
}

function runGit(args, { cwd, input, timeoutMs = 120000 } = {}) {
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
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout = (stdout + chunk).slice(-65536); });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-8192); });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout.trim());
      else reject(Error((stderr || stdout || `git ${args[0]} 退出码 ${code}`).trim().slice(0, 400)));
    });
    if (input !== undefined) {
      child.stdin.once('error', error => { clearTimeout(timer); reject(error); });
      child.stdin.end(input);
    }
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

async function ensureRemoteGitCredential(config, remoteUrl) {
  if (!remoteUrl || !/^https?:\/\//i.test(remoteUrl)) return;
  let hostKey = remoteUrl;
  try { hostKey = new URL(remoteUrl).origin; } catch { /* fallback */ }
  const cached = syncedGitHosts.get(hostKey);
  if (cached && cached > Date.now()) return;
  const res = await post(config, 'git/credential', { remoteUrl });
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

// Retry only transport failures, without changing global Git settings or TLS trust.
export async function transferGit(args, options, git = runGit, wait = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  for (let attempt = 0; ; attempt++) {
    try {
      // A lost push acknowledgement may already have updated the remote.
      const retryArgs = args[0] === 'push' ? args.filter(arg => arg !== '--force') : args;
      return await git(attempt ? ['-c', 'http.version=HTTP/1.1', ...retryArgs] : args, options);
    } catch (error) {
      const message = String(error?.message ?? error);
      if (attempt >= 2 || /certificate|authentication|403|401|permission denied/i.test(message) ||
          !/TLS connect error|unexpected eof|early EOF|connection (?:was )?reset|recv failure|SSL_ERROR_SYSCALL|remote end hung up|curl (?:18|28|35|52|55|56|92)\b|timed out|could not resolve host/i.test(message)) throw error;
      await wait(1000 * 3 ** attempt);
    }
  }
}

export async function prepareRemoteWorktree(remoteGit, { root = join(homedir(), '.dsh', 'daxe-patrol') } = {}) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(remoteGit.base)) throw Error('远端 Git 基线必须是完整提交 ID');
  const repoKey = createHash('sha256').update(remoteGit.remoteUrl).digest('hex').slice(0, 12);
  const repoDir = join(root, 'repos', repoKey);
  const branchSlug = remoteGit.branch.replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 80);
  const worktreeDir = join(root, 'worktrees', `${repoKey}-${branchSlug}`);
  mkdirSync(join(root, 'repos'), { recursive: true });
  mkdirSync(join(root, 'worktrees'), { recursive: true });
  await withRepoLock(repoKey, async () => {
    if (!existsSync(join(repoDir, '.git'))) {
      await transferGit(['clone', '--no-tags', '--', remoteGit.remoteUrl, repoDir], { timeoutMs: 600000 });
    } else {
      await runGit(['remote', 'set-url', 'origin', remoteGit.remoteUrl], { cwd: repoDir });
    }
    const hasBase = () => runGit(['cat-file', '-e', remoteGit.base + '^{commit}'], { cwd: repoDir }).then(() => true, () => false);
    if (!await hasBase()) {
      await transferGit(['fetch', '--no-tags', 'origin'], { cwd: repoDir, timeoutMs: 300000 });
      if (!await hasBase()) {
        await transferGit(['fetch', '--no-tags', 'origin', remoteGit.base], { cwd: repoDir, timeoutMs: 300000 });
        if (!await hasBase()) throw Error('远端 Git 仓库缺少指定基线 ' + remoteGit.base);
      }
    }
    if (!existsSync(worktreeDir)) {
      await runGit(['worktree', 'prune'], { cwd: repoDir }).catch(() => {});
      await runGit(['worktree', 'add', '-B', remoteGit.branch, worktreeDir, remoteGit.base], { cwd: repoDir, timeoutMs: 120000 });
    } else {
      await runGit(['checkout', '-B', remoteGit.branch], { cwd: worktreeDir }).catch(() => {});
    }
  });
  return worktreeDir;
}

async function pushRemoteWorktree(worktreeDir, remoteGit) {
  if (!worktreeDir || !remoteGit?.branch) return;
  const head = await runGit(['rev-parse', 'HEAD'], { cwd: worktreeDir }).catch(() => '');
  if (!head || head === remoteGit.base) return;
  await transferGit(['push', '-u', 'origin', `HEAD:refs/heads/${remoteGit.branch}`, '--force'], { cwd: worktreeDir, timeoutMs: 180000 });
}

function extractDshProgress(events, requestId, steered = new Set()) {
  let matched = false;
  let seq;
  let text = '';
  const toolEvents = [];
  for (const event of events ?? []) {
    if (event?.type === 'user/message' && event.data?.source?.kind === 'user') {
      if (matched && !steered.has(event.data.source.rpcId)) break;
      matched = matched || event.data.source.rpcId === requestId;
      continue;
    }
    if (!matched) continue;
    if (event.type === 'turn/end') break;
    if ((event.type === 'assistant/message' || /tool/i.test(event.type)) && Number.isSafeInteger(event.seq) && event.seq >= 0)
      seq = event.seq;
    if (event.type === 'assistant/message') {
      const msg = dialogue(event);
      if (msg?.content) text = msg.content;
    } else if (typeof event.type === 'string' && /tool/i.test(event.type)) {
      const name = String(event.data?.name || event.data?.toolName || event.data?.tool || event.type).trim();
      if (name) {
        const argPreview = typeof event.data?.command === 'string'
          ? event.data.command.slice(0, 120)
          : typeof event.data?.path === 'string'
            ? event.data.path.slice(0, 120)
            : typeof event.data?.file_path === 'string'
              ? event.data.file_path.slice(0, 120)
              : undefined;
        toolEvents.push({
          kind: 'tool',
          label: `调用工具 ${name}`.slice(0, 200),
          ...(argPreview ? { detail: argPreview } : {}),
        });
      }
    }
  }
  const recentTools = toolEvents.slice(-8);
  const summary = recentTools.at(-1)?.label
    || (text ? '正在生成回复' : undefined);
  return {
    ...(seq !== undefined ? { seq } : {}),
    ...(text ? { text: text.slice(-16000) } : {}),
    ...(recentTools.length ? { events: recentTools } : {}),
    ...(summary ? { summary } : {}),
  };
}

export async function runTurn(ctx, message, bind, decisions, onProgress, signal, onSteerReady, onQuestion) {
  signal?.throwIfAborted();
  const controller = ctx.sessionController;
  let sessionId = message.nativeId || message.sessionId;
  const createsSession = !sessionId || sessionId.startsWith('session-remote-');
  const modelSelection = typeof message.model === 'string' && message.model.trim() ? message.model.trim() : undefined;
  const effortSelection = typeof message.effort === 'string' && message.effort.trim() ? message.effort.trim() : undefined;
  if (createsSession) {
    const createOpts = {
      ...(message.cwd ? { cwd: message.cwd } : {}),
      ...(modelSelection ? { model: modelSelection, ...(effortSelection ? { effort: effortSelection } : {}) } : {}),
    };
    const created = await controller.create(createOpts);
    sessionId = created.sessionId;
    if (!sessionId) throw Error('DSH 未返回新会话 ID');
    if (bind) await bind(sessionId);
  }
  if (decisions) {
    try {
      const presets = ctx.get?.('permissionPresets');
      if (presets && controller.resolveAgent) {
        const { agent } = await controller.resolveAgent(sessionId);
        if (agent && agent.session?.id === sessionId) presets.set(agent.session, fullAccess);
        else if (createsSession) throw Error('无法确认新建 DSH 会话的权限设置');
      }
    } catch (error) {
      if (createsSession) throw error;
    }
  }
  if (modelSelection) {
    try {
      if (typeof controller.setModel === 'function') {
        await controller.setModel({ sessionId, model: modelSelection, ...(effortSelection ? { effort: effortSelection } : {}) }, timeout());
      } else if (typeof controller.configure === 'function') {
        await controller.configure({ sessionId, model: modelSelection, ...(effortSelection ? { effort: effortSelection } : {}) }, timeout());
      }
    } catch { /* fall through to prompt options */ }
  }
  const state = await controller.state({ sessionId }, timeout());
  const requestId = message.id || randomUUID();
  const steered = new Set();
  const ownedRequests = new Set([requestId]);
  // Register before sending. The answerers also check the persisted RPC ID, so an
  // active desktop turn in the same session cannot inherit this dispatch policy.
  decisions?.set(sessionId, ownedRequests);
  let watchers = inputWatchers.get(ctx);
  if (!watchers) inputWatchers.set(ctx, watchers = new Map());
  let notify;
  const promptNeeded = new Promise(resolve => { notify = () => resolve({ reason: 'input-required' }); });
  const watcher = { ids: ownedRequests, interactive: message.interactive, detail: '', ask: onQuestion, notify };
  watchers.set(sessionId, watcher);
  try {
    signal?.throwIfAborted();
    const accepted = await controller.prompt({ sessionId, requestId, mode: 'queue',
      ...(modelSelection ? { model: modelSelection } : {}),
      ...(effortSelection ? { effort: effortSelection } : {}),
      content: [{ type: 'text', text: message.prompt }, ...(message.images ?? [])] }, timeout());
    if (!accepted?.accepted) throw Error('DSH 未接收消息');
    onSteerReady?.(async prepared => {
      signal?.throwIfAborted();
      const current = await controller.state({ sessionId }, timeout());
      if (current?.running === false || current?.status === 'idle') return false;
      const ownsTurn = await observe(ctx, sessionId, events => {
          for (let i = events.length - 1; i >= 0; --i) {
            const event = events[i];
            if (event.type === 'turn/end') return false;
            const source = promptSource(event);
            if (source) return source.rpcId === requestId || steered.has(source.rpcId);
          }
        return false;
      });
      if (!ownsTurn) return false;
      const id = 'rout-steer-' + prepared.id;
      ownedRequests.add(id);
      steered.add(id);
      const receipt = await controller.prompt({ sessionId, requestId: id, mode: 'steer',
        content: [{ type: 'text', text: prepared.text }, ...prepared.images.map(({ name, mediaType, data }) => ({ type: 'image', name, mediaType, data }))] }, timeout());
      if (receipt?.accepted === true) return true;
      ownedRequests.delete(id);
      steered.delete(id);
      return false;
    });

    let deadline = Date.now() + (Number(message.timeoutMs) || 90 * 60_000);
    let progressBusy = false;
    let lastProgressSig = '';
    const progressTimer = onProgress ? setInterval(() => {
      if (progressBusy) return;
      progressBusy = true;
      void observe(ctx, sessionId, events => extractDshProgress(events, requestId, steered))
        .then(snapshot => {
          if (!snapshot || (!snapshot.text && !snapshot.events?.length && !snapshot.summary)) return;
          const sig = JSON.stringify(snapshot);
          if (sig === lastProgressSig) return;
          lastProgressSig = sig;
          // Only a changed snapshot of this RPC can extend a patrol turn.
          if (message.remoteGit && !message.timeoutMs) deadline = Math.max(deadline, Date.now() + 30 * 60_000);
          return onProgress({ stage: snapshot.events?.length ? 'tool' : 'responding', ...snapshot });
        })
        .catch(() => undefined)
        .finally(() => { progressBusy = false; });
    }, 3000) : null;
    progressTimer?.unref?.();
    let cursor = state.cursor;
    let result;
    try {
      while (true) {
        const remaining = Math.max(10000, Math.min(180000, deadline - Date.now()));
        const waitTimeout = AbortSignal.timeout(remaining + 15000);
        try {
          signal?.throwIfAborted();
          // Some native wait implementations ignore the abort signal or return
          // a normal idle result on abort. Always reach the RPC ownership check.
          const waiting = Promise.race([controller.wait({ sessionId, afterSeq: cursor, timeoutMs: remaining },
            signal ? AbortSignal.any([signal, waitTimeout]) : waitTimeout), promptNeeded]);
          if (!signal) result = await waiting;
          else {
            let onStop;
            const stopped = new Promise((_, reject) => {
              onStop = () => reject(signal.reason);
              signal.addEventListener('abort', onStop, { once: true });
              if (signal.aborted) onStop();
            });
            try {
              result = await Promise.race([waiting, stopped]);
              signal.throwIfAborted();
            } finally {
              signal.removeEventListener('abort', onStop);
            }
          }
          // The controller can report input-required before the asynchronous
          // user-questions hook finishes verifying the session's current RPC.
          if (result.reason === 'input-required' && onQuestion) {
            for (let i = 0; i < 20 && !watcher.input; i++) {
              signal?.throwIfAborted();
              await new Promise(resolve => setTimeout(resolve, 50));
            }
            const input = watcher.input;
            watcher.input = undefined;
            if (input && await input) {
              deadline = Math.max(deadline, Date.now() + 30 * 60_000);
              const latest = await controller.state({ sessionId }, timeout()).catch(() => undefined);
              if (Number.isFinite(latest?.cursor) && latest.cursor > cursor) cursor = latest.cursor;
              if (latest?.running === false || latest?.status === 'idle') { result = { reason: 'idle' }; break; }
              continue;
            }
          }
        } catch (error) {
          if (!signal?.aborted) throw error;
          // DSH cancels a session, so verify the latest live RPC before touching it.
          const ours = await observe(ctx, sessionId, events => {
            for (let i = events.length - 1; i >= 0; --i) {
              const event = events[i];
              if (event.type === 'turn/end') return false;
              const source = promptSource(event);
              if (source) return source.rpcId === requestId || steered.has(source.rpcId);
            }
            return false;
          });
          if (!ours || !controller.cancel) throw Error('无法确认当前 DSH 请求，请在远程电脑检查');
          await controller.cancel({ sessionId });
          throw Error('已手动停止');
        }
        if (result.reason === 'idle' || result.reason === 'input-required') break;
        if (result.reason === 'timeout') {
          const latest = await controller.state({ sessionId }, timeout()).catch(() => undefined);
          if (Number.isFinite(latest?.cursor) && latest.cursor > cursor) cursor = latest.cursor;
          const explicitlyIdle = latest?.running === false || latest?.status === 'idle';
          if (explicitlyIdle) { result = { reason: 'idle' }; break; }
          if (Date.now() >= deadline && !watcher.pending) break;
          continue;
        }
        break;
      }
    } finally {
      if (progressTimer) clearInterval(progressTimer);
    }
    if (result.reason === 'input-required') {
      const pending = result.state?.pendingInput;
      const questions = result.state?.questions ?? pending?.questions;
      throw Error(watcher.detail || (questions?.length || pending?.includes?.('question')
        ? inputDetail(questions) : '云电脑 DSH 等待确认，请在云电脑的原会话中处理。'));
    }
    const failure = result.error?.message ?? result.error ?? result.state?.error?.message ?? result.state?.error;
    if (typeof failure === 'string' && failure.trim()) throw Error(clean(failure).slice(0, 400));
    if (result.reason !== 'idle') throw Error('远程会话尚未返回结果，请在 DSH 查看');
  } finally {
    if (watchers.get(sessionId) === watcher) watchers.delete(sessionId);
    if (decisions?.get(sessionId) === ownedRequests) decisions.delete(sessionId);
  }
  // Match the exact submitted request, including redelivery after an interrupted HTTP reply.
  return observe(ctx, sessionId, events => {
    let matched = false;
    let answer;
    for (const event of events) {
      if (event.type === 'user/message' && event.data?.source?.kind === 'user') {
        if (matched && !steered.has(event.data.source.rpcId)) break;
        matched = matched || event.data.source.rpcId === requestId;
      }
      if (matched && event.type === 'assistant/message') answer = dialogue(event) || answer;
    }
    if (!answer) throw Error('DSH 未返回本次请求的文本回复');
    return { reply: answer.content, replyId: answer.id };
  });
}

// CPU is the delta between two polls, not the lifetime average. Memory
// headroom includes the host heap as well as the machine's available RAM.
export function resourceSampler() {
  const instance = randomUUID();
  let previous, cooling = false, healthy = 0, lastStart = 0, lastActive = 0, idleSince;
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
    // Unrelated CPU load can keep an otherwise idle bridge in cooldown forever.
    // Offer one poll per minute, only with ample memory and no turn in flight.
    if (!cooling || active || cpu === null || availableMiB <= reserve * 1.2 || heapPercent >= 76) {
      idleSince = undefined;
    } else {
      idleSince ??= now;
    }
    const probe = idleSince !== undefined && now - idleSince >= 60000;
    if (probe) idleSince = now;
    const slots = probe ? Math.min(1, cap, headroom) : cooling || (active && now - lastStart < 15000) ? 0
      : Math.min(cap, cpu === null || cpu >= 75 ? 1 : Math.max(1, Math.ceil(headroom / 8)), active ? headroom : 1, active + 1);
    return { instance, ...sample, pressure, active, slots, host: hostname(), platform: process.platform };
  };
}

export function apply(ctx) {
  const bridge = superviseBridge({ ctx, decisions: registerTurnDecisions(ctx) });
  ctx.effect(() => () => bridge.stop());
  void bridge.start();
}

export function launchBridge({ ctx, decisions }, updates) {
  const sample = resourceSampler();
  let retryAfter = 0, failures = 0, lastWarningAt = 0;
  let stopped = false, polling = false, syncing = false, lastSync = 0;
  let identity, lastError, proxy, reportedModelsKey = '', lastModels = 0;
  const activeSessions = new Map();
  const chatControllers = new Map();
  const steerInbox = createRemoteSteerInbox();
  const pendingReplies = new Map();
  const synced = new Map();
  const relayed = new Set();
  function warn(error) {
    const reason = clean(String(error?.message || '桥接错误')).slice(0, 160);
    if (Date.now() - lastWarningAt >= 60000 || (!lastError && reason)) {
      console.warn('[Daxe]', reason);
      lastWarningAt = Date.now();
    }
    lastError = reason;
  }
  async function sync(config) {
    const { items } = await ctx.sessionController.list({}, timeout());
    const visible = items.filter(s => s.origin !== 'subagent' && !s.blank).slice(0, 20);
    const current = new Set(visible.map(s => s.sessionId));
    for (const id of synced.keys()) if (!current.has(id)) synced.delete(id);
    if (relayed.size > 2048) for (const id of [...relayed].slice(0, relayed.size - 1024)) relayed.delete(id);
    for (const [index, item] of visible.entries()) {
      if (index > 0) await yieldToEventLoop();
      if (stopped || identity !== config || activeSessions.size) return;
      if (item.running || synced.has(item.sessionId) && synced.get(item.sessionId) === item.updatedAt) continue;
      try {
        const session = await readSession(ctx, item);
        if (!session.messages.length) continue;
        // A single unusually long session must not reject the rest of the list.
        for (let i = 0; i < session.messages.length; i += 6) {
          await post(config, 'chat/sync', { sessions: [{ ...session, messages: session.messages.slice(i, i + 6) }] });
          await yieldToEventLoop();
        }
        synced.set(item.sessionId, item.updatedAt);
        if (index < 5 && config.channel && config.shareMemory === true) {
          const fresh = session.messages.filter(m => !relayed.has(item.sessionId + ':' + m.id));
          if (fresh.length) {
            const content = fresh.map(m => m.role + ': ' + m.content).join('\n').slice(-3900);
            await post(config, 'memory/remember', { content: '[远程会话] ' + content });
            fresh.forEach(m => relayed.add(item.sessionId + ':' + m.id));
          }
        }
        if (index < 5 && config.relayUrl && new URL(config.relayUrl).protocol === 'https:') {
          const fresh = session.messages.filter(m => !relayed.has(item.sessionId + ':' + m.id));
          if (fresh.length) {
            await post(config, 'relay', { agentName: config.name, sessionId: item.sessionId,
              messages: fresh.map(m => ({ role: m.role, content: m.content.slice(0, 16000) })) });
            fresh.forEach(m => relayed.add(item.sessionId + ':' + m.id));
          }
        }
      } catch (error) { warn(error); }
    }
  }
  async function sendReceipt(config, key, path, body) {
    try {
      const receipt = await post(config, path, body);
      if (receipt.ok === false) throw Error('远端回执未被接受');
      pendingReplies.delete(key);
    } catch (error) {
      pendingReplies.set(key, [path, body]);
      warn(error);
    }
  }
  async function execute(config, message, task) {
    const sessionKey = task ? `task:${task.runId}` : message.sessionId;
    const receiptKey = task ? `task:${task.runId}` : `msg:${message.id}`;
    const chatController = task ? undefined : new AbortController();
    if (chatController) chatControllers.set(message.id, chatController);
    let renewing = false;
    let latestProgress = null;
    let progressUnsupported = false;
    const sendHeartbeat = async (progressOverride) => {
      if (stopped || renewing || (!task && !message.id)) return;
      renewing = true;
      const progress = progressOverride ?? latestProgress;
      try {
        if (task) {
          await post(config, 'heartbeat', { runId: task.runId });
        } else if (progress && !progressUnsupported) {
          try {
            await post(config, 'chat/heartbeat', { id: message.id, progress });
          } catch (error) {
            if (/ HTTP (400|422)\b/.test(String(error?.message || ''))) {
              progressUnsupported = true;
              await post(config, 'chat/heartbeat', { id: message.id });
            } else {
              throw error;
            }
          }
        } else {
          await post(config, 'chat/heartbeat', { id: message.id });
        }
      } catch (error) {
        warn(error);
      } finally {
        renewing = false;
      }
    };
    const reportProgress = (progress) => {
      if (!progress || task || !message.id) return;
      latestProgress = progress;
      void sendHeartbeat(progress);
    };
    const renew = setInterval(() => {
      void sendHeartbeat();
    }, 20000);
    let remoteWorktreeDir;
    try {
      let preparedMessage = message;
      if (message.remoteGit?.remoteUrl) {
        reportProgress({ stage: 'preparing_git', summary: '准备远端 Git 工作树', events: [{ kind: 'stage', label: '准备远端 Git 工作树', detail: message.remoteGit.branch }] });
        await ensureRemoteGitCredential(config, message.remoteGit.remoteUrl).catch(warn);
        remoteWorktreeDir = await prepareRemoteWorktree(message.remoteGit);
        preparedMessage = { ...message, cwd: remoteWorktreeDir };
      }
      const result = await runTurn(ctx, { ...preparedMessage, interactive: !task && !message.nonInteractive && !message.remoteGit && !message.auto }, task ? undefined : async nativeId => {
        const bound = await post(config, 'chat/bind', { id: message.id, nativeId });
        if (!bound.ok) throw Error('无法绑定远程原会话');
      }, config.autoDecisions === false ? undefined : decisions, reportProgress, chatController?.signal,
        !task && message.liveSteer ? steer => steerInbox.register(message.id, steer) : undefined,
        !task ? (questions, requestSignal) => relayQuestion(body => post(config, 'chat/heartbeat', body), message.id,
          questions, requestSignal ? AbortSignal.any([requestSignal, chatController.signal]) : chatController.signal) : undefined);
      if (!task) await steerInbox.close(message.id);
      if (remoteWorktreeDir && message.remoteGit) {
        reportProgress({ stage: 'pushing', summary: '推送远端交付分支', events: [{ kind: 'stage', label: '推送远端交付分支', detail: message.remoteGit.branch }] });
        await pushRemoteWorktree(remoteWorktreeDir, message.remoteGit);
      }
      const [path, body] = task
        ? ['report', { runId: task.runId, outcome: 'succeeded', summary: result.reply.slice(0, 6000) }]
        : ['chat/reply', { id: message.id, sessionId: message.sessionId, ...result }];
      await sendReceipt(config, receiptKey, path, body);
    } catch (error) {
      const detail = clean(String(error.message || 'DSH 执行失败')).slice(0, 1000);
      const [path, body] = task
        ? ['report', { runId: task.runId, outcome: 'failed', summary: detail }]
        : ['chat/reply', { id: message.id, sessionId: message.sessionId, error: detail }];
      await sendReceipt(config, receiptKey, path, body);
    } finally {
      clearInterval(renew);
      activeSessions.delete(sessionKey);
      if (chatController) { chatControllers.delete(message.id); await steerInbox.close(message.id); }
    }
  }
  async function tick() {
    if (stopped || polling || Date.now() < retryAfter) return;
    polling = true;
    try {
      const next = readConfig();
      if (JSON.stringify(identity) !== JSON.stringify(next)) {
        if (activeSessions.size > 0) return;
        proxy?.close();
        // Bind before the first network round trip so the MCP client can
        // initialize at plugin startup. Hold requests until identity is verified.
        const catalog = await collectModels(ctx);
        lastModels = Date.now();
        const hbBody = catalog.models.length || catalog.currentModel ? catalog : {};
        const ready = post(next, next.channel ? 'heartbeat' : 'heartbeat?bridge=dsh-3', hbBody).then(check => {
          if (!next.agentId || check.agentId !== next.agentId) throw Error('桥接凭据与目标智能体不匹配');
        });
        reportedModelsKey = JSON.stringify(hbBody);
        try {
          proxy = next.channel ? startMcpProxy(next, async (...args) => {
            await ready;
            return forward(...args);
          }) : undefined;
          await ready;
        } catch (error) {
          void ready.catch(() => {});
          proxy?.close();
          throw error;
        }
        if (stopped) return;
        if (identity && (identity.agentId !== next.agentId || identity.origin !== next.origin ||
            identity.channel !== next.channel)) pendingReplies.clear();
        identity = next;
        synced.clear();
        relayed.clear();
      }
      const config = identity;
      for (const [key, [path, body]] of [...pendingReplies.entries()]) {
        await sendReceipt(config, key, path, body);
      }
      let pollExtras = {};
      if (!activeSessions.size && Date.now() - lastModels > 60000) {
        lastModels = Date.now();
        const catalog = await collectModels(ctx);
        const nextKey = JSON.stringify(catalog.models.length || catalog.currentModel ? catalog : {});
        if (nextKey !== '{}' && nextKey !== reportedModelsKey) {
          pollExtras = catalog;
          reportedModelsKey = nextKey;
        }
      }
      const configuredMax = Number(config.maxConcurrency);
      const resources = sample(activeSessions.size, configuredMax);
      const slots = resources.slots;
      const poll = await post(config, 'chat/poll', {
        steerReady: steerInbox.ready(),
        resources,
        bridgeVersion: 2,
        busy: updates?.trial || slots === 0,
        maxMessages: Math.max(1, Math.min(100, slots)),
        activeSessionIds: [...activeSessions.keys()].slice(0, 200),
        acceptsImages: true,
        ...pollExtras,
      });
      if (stopped) return;
      steerInbox.receive(poll?.steers, (path, body) => post(config, path, body), warn);
      if (Array.isArray(poll?.cancelMessageIds)) {
        for (const id of poll.cancelMessageIds) chatControllers.get(id)?.abort(new Error('已手动停止'));
      }
      failures = 0;
      const incoming = Array.isArray(poll.messages) ? poll.messages : poll.message ? [poll.message] : [];
      if (updates && await updates.poll(config, forward,
          !incoming.length && !activeSessions.size && !pendingReplies.size && !syncing)) return;
      if (incoming.length) {
        for (const msg of incoming) {
          if (activeSessions.has(msg.sessionId)) continue;
          activeSessions.set(msg.sessionId, msg.id);
          void execute(config, msg).catch(warn);
        }
        return;
      }
      if (activeSessions.size > 0 || !slots) return;
      if (!syncing && Date.now() - lastSync > 15000) {
        syncing = true;
        lastSync = Date.now();
        void sync(config).catch(warn).finally(() => { syncing = false; });
      }
      const { task } = await post(config, 'claim', {});
      if (task?.runId && !stopped) {
        const taskKey = `task:${task.runId}`;
        activeSessions.set(taskKey, task.runId);
        void execute(config, { prompt: task.issue.promptText || task.issue.goal }, task).catch(warn);
      }
    } catch (error) {
      retryAfter = Date.now() + Math.min(30000, 2000 * 2 ** Math.min(4, failures++)) + Math.random() * 1000;
      warn(error);
    }
    finally { polling = false; }
  }
  let timer;
  return {
    start() {
      timer = setInterval(() => void tick(), 5000);
      void tick();
    },
    stop() {
      stopped = true;
      clearInterval(timer);
      proxy?.close();
    },
  };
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
