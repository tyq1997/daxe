// Installed next to the client's profile, outside the application bundle.
// The local capability is rotated at Daxe startup. Never persist prompts or answers here.
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

export const name = 'daxe-honcho-memory';
async function recall(prompt, cwd, sessionId, event = 'prompt', answer = '') {
  if (typeof prompt !== 'string' || typeof cwd !== 'string' || !sessionId || prompt.includes('<project-memory>')) return;
  try {
    const { port, token } = JSON.parse(await readFile(new URL('./daxe-honcho.json', import.meta.url), 'utf8'));
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || !/^[a-f0-9]{64}$/.test(token)) return;
    const response = await fetch('http://127.0.0.1:' + port + '/recall', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5500),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: prompt.slice(0, 48000), cwd, sessionId, event, answer: answer.slice(0, 48000) }),
    });
    if (response.ok) return (await response.json()).context;
  } catch { /* Optional, including when Daxe is closed. */ }
}

export function apply(ctx) {
  const seen = new WeakMap();
  ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
    const session = agent?.session;
    const input = messages?.findLast(m => m.role === 'user' && (!m.source || m.source.kind === 'user'));
    if (!session || session.header?.origin === 'subagent' || !input || seen.get(agent) === input.id) return next();
    const text = Array.isArray(input.content) ? input.content.filter(b => b.type === 'text').map(b => b.text).join('\n') : '';
    seen.set(agent, input.id);
    const memory = await recall(text, session.header?.cwd, session.id);
    const decision = await next();
    if (!memory || decision.kind !== 'enter' || !decision.messages.length) return decision;
    return { ...decision, messages: [...decision.messages, {
      id: randomUUID(), role: 'user', source: { kind: 'daxe-honcho' }, content: [{ type: 'text', text: memory }],
    }] };
  }, { prepend: true });
}

async function run() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const part of process.stdin) {
    raw += part;
    if (raw.length > 1024 * 1024) return;
  }
  const payload = JSON.parse(raw);
  const client = process.argv[2] || 'workbuddy';
  const output = value => process.stdout.write(JSON.stringify(value));
  if (payload.agent_id || payload.agentId || payload.agent_type === 'subagent') return;
  if (client === 'antigravity') {
    const { lastUserInput, conversationId, hookEventName, invocationNum, workspacePaths } = payload;
    const cwd = payload.cwd || (workspacePaths?.length === 1 ? workspacePaths[0] : '');
    if (hookEventName === 'Stop') {
      if (payload.fullyIdle !== false) await recall(lastUserInput, cwd, conversationId, 'finish');
      return output({ decision: 'stop' });
    }
    if (hookEventName !== 'PreInvocation' || invocationNum > 0) return output({});
    const context = await recall(lastUserInput, cwd, conversationId);
    return output(context ? { injectSteps: [{ systemMessage: { systemMessage: context } }] } : {});
  }
  // Grok also loads Claude settings. Never pass its prompts to the Claude registration.
  if (client === 'claude' && (process.env.GROK_SESSION_ID || payload.hookEventName || payload.sessionId)) return;
  const aliases = { user_prompt_submit: 'UserPromptSubmit', pre_tool_use: 'PreToolUse', stop: 'Stop' };
  const event = payload.hook_event_name ?? (client === 'grok' && aliases[payload.hookEventName]);
  const sessionId = payload.session_id ?? (client === 'grok' && payload.sessionId);
  const { cwd } = payload;
  if (event === 'Stop' || event === 'AfterAgent') {
    if (payload.stop_hook_active || payload.stopHookActive) return;
    await recall(payload.prompt ?? '', cwd, sessionId, 'finish', payload.last_assistant_message ?? payload.lastAssistantMessage ?? payload.prompt_response ?? '');
    return output({});
  }
  const deferred = client === 'grok' && event === 'PreToolUse';
  if (!deferred && event !== (client === 'gemini' ? 'BeforeAgent' : 'UserPromptSubmit')) return;
  const context = await recall(deferred ? '' : payload.prompt, cwd, sessionId, deferred ? 'tool' : 'prompt');
  if (context) output({ hookSpecificOutput: { hookEventName: event, additionalContext: context } });
  else if (client === 'gemini') output({});
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await run().catch(() => {});
}
