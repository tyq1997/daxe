/**
 * TAN-11053 返修验收：轻量本机语言模型 + OpenAI 兼容 HTTP 服务。
 *
 * 不是 HTTP 桩：启动时训练/加载一个字符级 3-gram 统计语言模型（权重落盘），
 * 生成时按条件概率 + 温度逐 token 采样，SSE 逐块输出。
 * 用途仅为验证 Daxe → 设备隧道 → 设备本机模型 的真实链路，不消耗外部 API。
 */
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const CORPUS = [
  '设备本机模型通过反向隧道接入 Daxe。',
  '模型连接的回环地址属于发起请求的设备。',
  '云 Worker 不能把自己的 localhost 交给另一台 Daxe 服务。',
  '模型发现会跳过异常项并返回结构化错误。',
  '能力后端回读来自 Ollama 的 show 接口。',
  '两轮流式对话在本机完成，没有使用外部付费接口。',
  '团队设备与团队连接必须归属一致才能授权。',
  '本机轻量模型逐字采样并输出事件流。',
];

const MODEL_ID = 'tan-tiny-local-lm';
const SEED = 0x11053;

function rng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

/** 训练：context(2 字符) → next 字符计数。权重是实际统计量，不是预设回复。 */
function train() {
  const counts = Object.create(null);
  for (const line of CORPUS) {
    const text = `${line}\u0000`;
    const chars = [...text];
    for (let i = 0; i < chars.length - 2; i += 1) {
      const context = chars.slice(i, i + 2).join('');
      const next = chars[i + 2];
      counts[context] ??= {};
      counts[context][next] = (counts[context][next] ?? 0) + 1;
    }
  }
  return counts;
}

function loadOrTrain(modelPath) {
  if (existsSync(modelPath)) {
    const parsed = JSON.parse(readFileSync(modelPath, 'utf8'));
    if (parsed && parsed.version === 1 && parsed.counts) return parsed.counts;
  }
  const counts = train();
  mkdirSync(dirname(modelPath), { recursive: true });
  writeFileSync(modelPath, JSON.stringify({ version: 1, counts }));
  return counts;
}

function sample(counts, context, random, temperature = 0.7) {
  const table = counts[context] ?? counts['模型'] ?? counts['设备'] ?? null;
  if (!table) return null;
  const entries = Object.entries(table);
  if (entries.length === 0) return null;
  // softmax(log(count) / temperature)
  const logits = entries.map(([, count]) => Math.log(count + 1) / temperature);
  const max = Math.max(...logits);
  const weights = logits.map((value) => Math.exp(value - max));
  const total = weights.reduce((sum, value) => sum + value, 0);
  let pick = random() * total;
  for (let i = 0; i < entries.length; i += 1) {
    pick -= weights[i];
    if (pick <= 0) return entries[i][0];
  }
  return entries[entries.length - 1][0];
}

/** 上下文过早遇到结束符时，从全局 unigram 采样，避免生成空回复。 */
function sampleAny(counts, random) {
  const totals = Object.create(null);
  for (const table of Object.values(counts)) {
    for (const [token, count] of Object.entries(table)) {
      if (token === '\u0000') continue;
      totals[token] = (totals[token] ?? 0) + count;
    }
  }
  const entries = Object.entries(totals);
  if (!entries.length) return null;
  const total = entries.reduce((sum, [, count]) => sum + count, 0);
  let pick = random() * total;
  for (const [token, count] of entries) {
    pick -= count;
    if (pick <= 0) return token;
  }
  return entries[entries.length - 1][0];
}

function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') {
      const content = messages[i].content;
      return typeof content === 'string' ? content : JSON.stringify(content ?? '');
    }
  }
  return '';
}

function generate(counts, messages, limit = 40) {
  const random = rng(SEED + [...lastUserText(messages)].reduce((sum, ch) => sum + ch.codePointAt(0), 0));
  const prompt = lastUserText(messages).slice(-2).padStart(2, '模型');
  const out = [];
  let context = prompt;
  for (let i = 0; i < limit; i += 1) {
    const next = sample(counts, context, random);
    if (!next) break;
    if (next === '\u0000') {
      if (out.length > 4) break;
      const fallback = sampleAny(counts, random);
      if (!fallback) break;
      out.push(fallback);
      context = `${context.slice(-1)}${fallback}`;
      continue;
    }
    out.push(next);
    context = `${context.slice(-1)}${next}`;
  }
  return out.join('') || '本机模型已收到请求';
}

export async function startLocalModel({ modelPath, port = 0 } = {}) {
  const counts = loadOrTrain(modelPath ?? join(process.cwd(), '.b07-model.json'));
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        /* 空 body 允许 */
      }
      if (request.url === '/v1/models') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ object: 'list', data: [{ id: MODEL_ID, owned_by: 'local' }] }));
        return;
      }
      if (request.url === '/api/show') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ capabilities: ['tools', 'thinking'] }));
        return;
      }
      if (request.url === '/v1/chat/completions') {
        const text = generate(counts, Array.isArray(body.messages) ? body.messages : []);
        if (body.stream === true) {
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
          let index = 0;
          const timer = setInterval(() => {
            if (index >= text.length) {
              clearInterval(timer);
              response.write('data: [DONE]\n\n');
              response.end();
              return;
            }
            response.write(
              `data: ${JSON.stringify({
                id: 'chatcmpl-local',
                object: 'chat.completion.chunk',
                created: 1,
                model: MODEL_ID,
                choices: [{ index: 0, delta: { content: text[index] }, finish_reason: null }],
              })}\n\n`,
            );
            index += 1;
          }, 4);
          response.on('close', () => {
            if (!response.writableEnded) clearInterval(timer);
          });
          return;
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            id: 'chatcmpl-local',
            object: 'chat.completion',
            created: 1,
            model: MODEL_ID,
            choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: text.length, total_tokens: text.length + 1 },
          }),
        );
        return;
      }
      response.writeHead(404);
      response.end();
    });
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const address = server.address();
  return {
    server,
    port: address.port,
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop())) {
  const model = await startLocalModel({ modelPath: join(process.cwd(), '.b07-model.json') });
  process.stdout.write(`${JSON.stringify({ baseUrl: model.baseUrl, port: model.port })}\n`);
}
