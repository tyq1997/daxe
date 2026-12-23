import { randomUUID } from 'node:crypto';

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
