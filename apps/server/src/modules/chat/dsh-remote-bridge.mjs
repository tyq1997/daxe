// Daxe remote DSH bridge. Install next to daxe-remote.json in the user's DSH home.
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

export const name = 'daxe-remote-bridge';
export const inject = ['sessionController', 'sessionQuery'];
const timeout = () => AbortSignal.timeout(15000);
const readConfig = () => JSON.parse(readFileSync(new URL('./daxe-remote.json', import.meta.url), 'utf8'));
const text = value => (typeof value === 'string' ? value : Array.isArray(value)
  ? value.filter(part => part?.type === 'text').map(part => part.text).join('\n') : '').trim();
const clean = value => value.replace(/daxe_agent_[\w-]{24,}|Bearer\s+[\w.-]{20,}/gi, '[已隐藏授权凭据]');
const iso = time => new Date(time || Date.now()).toISOString();

async function post(config, path, body) {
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

export function registerTurnDecisions(ctx) {
  const active = new Map();
  async function ownsCurrentPrompt(request) {
    const sessionId = request?.agent?.session?.id;
    const requestId = active.get(sessionId);
    if (!requestId || request.signal?.aborted) return false;
    try {
      const matches = await observe(ctx, sessionId, events => {
        for (let i = events.length - 1; i >= 0; i--) {
          const event = events[i];
          if (event.type === 'turn/end') return false;
          if (event.type === 'user/message' && ['user', 'retry'].includes(event.data?.source?.kind)) {
            return event.data.source.rpcId === requestId;
          }
        }
        return false;
      });
      return matches && active.get(sessionId) === requestId && !request.signal?.aborted;
    } catch { return false; }
  }
  ctx.on('approval/request', async (request, next) => {
    if (!request.callId || !await ownsCurrentPrompt(request)) return next();
    return 'allowed-once';
  }, { prepend: true });
  ctx.on('user-questions/request', async (request, next) => {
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

export async function runTurn(ctx, message, bind, decisions) {
  const controller = ctx.sessionController;
  let sessionId = message.nativeId || message.sessionId;
  const createsSession = !sessionId || sessionId.startsWith('session-remote-');
  if (createsSession) {
    const created = await controller.create({});
    sessionId = created.sessionId;
    if (!sessionId) throw Error('DSH 未返回新会话 ID');
    if (decisions) {
      const presets = ctx.get?.('permissionPresets');
      if (presets && controller.resolveAgent) {
        const { agent } = await controller.resolveAgent(sessionId);
        if (!agent || agent.session.id !== sessionId) throw Error('无法确认新建 DSH 会话的权限设置');
        presets.set(agent.session, fullAccess);
      }
    }
    if (bind) await bind(sessionId);
  }
  const state = await controller.state({ sessionId }, timeout());
  const requestId = message.id || randomUUID();
  // Register before sending. The answerers also check the persisted RPC ID, so an
  // active desktop turn in the same session cannot inherit this dispatch policy.
  decisions?.set(sessionId, requestId);
  try {
    const accepted = await controller.prompt({ sessionId, requestId, mode: 'queue',
      content: [{ type: 'text', text: message.prompt }, ...(message.images ?? [])] }, timeout());
    if (!accepted?.accepted) throw Error('DSH 未接收消息');
    const result = await controller.wait({ sessionId, afterSeq: state.cursor, timeoutMs: 180000 }, AbortSignal.timeout(195000));
    if (result.reason === 'input-required') {
      const question = result.state?.pendingInput?.includes('question');
      throw Error(question ? '远程 DSH 有需要你决定的问题，请打开对应会话处理。' : '远程 DSH 等待确认，请打开对应会话处理。');
    }
    if (result.reason !== 'idle') throw Error('远程会话尚未返回结果，请在 DSH 查看');
  } finally {
    if (decisions?.get(sessionId) === requestId) decisions.delete(sessionId);
  }
  // Match the exact submitted request, including redelivery after an interrupted HTTP reply.
  return observe(ctx, sessionId, events => {
    let matched = false;
    let answer;
    for (const event of events) {
      if (event.type === 'user/message' && event.data?.source?.kind === 'user') {
        if (matched) break;
        matched = event.data.source.rpcId === requestId;
      }
      if (matched && event.type === 'assistant/message') answer = dialogue(event) || answer;
    }
    if (!answer) throw Error('DSH 未返回本次请求的文本回复');
    return { reply: answer.content, replyId: answer.id };
  });
}

export function apply(ctx) {
  const decisions = registerTurnDecisions(ctx);
  let stopped = false, polling = false, syncing = false, active = false, lastSync = 0;
  let identity, pending, lastError;
  const synced = new Map();
  const relayed = new Set();
  function warn(error) {
    const reason = clean(String(error.message || '桥接错误')).slice(0, 160);
    if (reason !== lastError) console.warn('[Daxe]', reason);
    lastError = reason;
  }
  async function sync(config) {
    const { items } = await ctx.sessionController.list({}, timeout());
    const visible = items.filter(s => s.origin !== 'subagent' && !s.blank).slice(0, 20);
    for (const [index, item] of visible.entries()) {
      if (stopped || identity !== config || item.running || synced.has(item.sessionId) && synced.get(item.sessionId) === item.updatedAt) continue;
      try {
        const session = await readSession(ctx, item);
        if (!session.messages.length) continue;
        // A single unusually long session must not reject the rest of the list.
        for (let i = 0; i < session.messages.length; i += 6) {
          await post(config, 'chat/sync', { sessions: [{ ...session, messages: session.messages.slice(i, i + 6) }] });
        }
        synced.set(item.sessionId, item.updatedAt);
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
  async function execute(config, message, task) {
    const renew = task && setInterval(() => void post(config, 'heartbeat', { runId: task.runId }).catch(warn), 20000);
    try {
      const result = await runTurn(ctx, message, task ? undefined : async nativeId => {
        const bound = await post(config, 'chat/bind', { id: message.id, nativeId });
        if (!bound.ok) throw Error('无法绑定远程原会话');
      }, config.autoDecisions === false ? undefined : decisions);
      pending = task ? ['report', { runId: task.runId, outcome: 'succeeded', summary: result.reply.slice(0, 6000) }]
        : ['chat/reply', { id: message.id, sessionId: message.sessionId, ...result }];
    } catch (error) {
      const detail = clean(String(error.message || 'DSH 执行失败')).slice(0, 1000);
      pending = task ? ['report', { runId: task.runId, outcome: 'failed', summary: detail }]
        : ['chat/reply', { id: message.id, sessionId: message.sessionId, error: detail }];
    } finally {
      if (renew) clearInterval(renew);
      active = false;
    }
  }
  async function tick() {
    if (stopped || polling) return;
    polling = true;
    try {
      const next = readConfig();
      if (identity?.token !== next.token || identity?.origin !== next.origin || identity?.agentId !== next.agentId || identity?.autoDecisions !== next.autoDecisions) {
        const check = await post(next, 'heartbeat?bridge=dsh-3', {});
        if (!next.agentId || check.agentId !== next.agentId) throw Error('桥接凭据与目标智能体不匹配');
        if (active) return;
        if (identity && (identity.agentId !== next.agentId || identity.origin !== next.origin)) pending = undefined;
        identity = next;
        synced.clear();
        relayed.clear();
      }
      const config = identity;
      if (pending) {
        const receipt = await post(config, ...pending);
        if (receipt.ok === false) throw Error('远端回执未被接受');
        pending = undefined;
      }
      const poll = await post(config, 'chat/poll', { bridgeVersion: 2, busy: active, acceptsImages: true });
      if (stopped || active) return;
      if (poll.message) {
        active = true;
        void execute(config, poll.message);
        return;
      }
      if (!syncing && Date.now() - lastSync > 15000) {
        syncing = true;
        lastSync = Date.now();
        void sync(config).catch(warn).finally(() => { syncing = false; });
      }
      const { task } = await post(config, 'claim', {});
      if (task?.runId && !stopped) {
        active = true;
        void execute(config, { prompt: task.issue.promptText || task.issue.goal }, task);
      }
    } catch (error) { warn(error); }
    finally { polling = false; }
  }
  const timer = setInterval(() => void tick(), 5000);
  ctx.effect(() => () => { stopped = true; clearInterval(timer); });
  void tick();
}
