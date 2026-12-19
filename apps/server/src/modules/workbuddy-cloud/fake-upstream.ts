import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

/**
 * TAN-11085：仅用于本地隔离回归的可控假上游。
 * 不是 WorkBuddy 服务，不接触真实账号、真实 task 或真实 token。
 */
export type FakeUpstreamMode =
  | 'normal'
  | 'no-permission'
  | 'refresh-expired'
  | 'stream-break'
  | 'missing-connection-id'
  | 'missing-ticket'
  | 'terminal-check';

export interface FakeUpstreamOptions {
  mode?: FakeUpstreamMode;
  expiresIn?: number;
  taskStatuses?: string[];
  /** 手动启动测试服务时可固定端口；0 表示系统分配。 */
  port?: number;
  /** 模拟实际授予的 scope。 */
  scope?: string;
  /** 固定 session/prompt 的 stopReason，用于逐项验证非成功终态。 */
  stopReason?: string;
  /** GET tasks 省略 expire_at（官方查询表标为非必填）。 */
  omitExpireAt?: boolean;
  /** GET tasks 省略 token，但保留有效 link。 */
  omitTaskToken?: boolean;
  /** 第一次 GET tasks 返回该 expire_at，之后正常；用于验证过期票据会重新获取。 */
  firstTicketExpireAt?: number;
  /** 第一次 ACP SSE GET 返回 401，之后正常；用于验证失效票据会重新获取。 */
  acpUnauthorizedOnce?: boolean;
  /** 在 session/load 响应前发送多帧历史。 */
  replayHistory?: boolean;
}

export interface FakeUpstreamCalls {
  authorize: number;
  codeExchange: number;
  refresh: number;
  createTask: number;
  getTask: number;
  acpStream: number;
  acpPost: number;
}

export interface FakeUpstreamControls {
  setStopReason(value: string): void;
  setOmitExpireAt(value: boolean): void;
  setOmitTaskToken(value: boolean): void;
  setFirstTicketExpireAt(value: number | undefined): void;
}

export interface FakeUpstream {
  url: string;
  server: Server;
  calls: FakeUpstreamCalls;
  /** 同一测试进程内复用上游时，可在子用例之间切换响应形态。 */
  controls: FakeUpstreamControls;
  close: () => Promise<void>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

export async function createFakeUpstream(options: FakeUpstreamOptions = {}): Promise<FakeUpstream> {
  const mode = options.mode ?? 'normal';
  const calls: FakeUpstreamCalls = {
    authorize: 0,
    codeExchange: 0,
    refresh: 0,
    createTask: 0,
    getTask: 0,
    acpStream: 0,
    acpPost: 0,
  };
  const streams = new Map<string, ServerResponse>();
  const taskStatuses = options.taskStatuses ?? ['working'];
  let taskCounter = 0;
  const control = {
    stopReason: options.stopReason ?? 'end_turn',
    omitExpireAt: options.omitExpireAt ?? false,
    omitTaskToken: options.omitTaskToken ?? false,
    firstTicketExpireAt: options.firstTicketExpireAt,
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    try {
      if (url.pathname === '/openapi/v2/authorize') {
        calls.authorize += 1;
        res.writeHead(302, { Location: `${url.searchParams.get('redirect_uri') ?? 'http://localhost/callback'}?code=fake-code&state=${encodeURIComponent(url.searchParams.get('state') ?? '')}` });
        res.end();
        return;
      }
      if (url.pathname === '/openapi/v2/token' && req.method === 'POST') {
        const form = new URLSearchParams(await readBody(req));
        const grant = form.get('grant_type');
        if (grant === 'authorization_code') {
          calls.codeExchange += 1;
          sendJson(res, 200, {
            access_token: `sk-fake-access-${calls.codeExchange}-${randomUUID().slice(0, 8)}`,
            token_type: 'Bearer',
            expires_in: options.expiresIn ?? 3600,
            refresh_token: `sk-fake-refresh-${calls.codeExchange}-${randomUUID().slice(0, 8)}`,
            scope: options.scope ?? 'user.task.readable user.task.invokable user.localassistant.readable user.localassistant.invokable',
            open_id: 'op-fake-account',
          });
          return;
        }
        if (grant === 'refresh_token') {
          calls.refresh += 1;
          if (mode === 'refresh-expired') {
            sendJson(res, 400, { code: 'invalid_grant', message: 'test refresh expired' });
            return;
          }
          sendJson(res, 200, {
            access_token: `sk-fake-access-refreshed-${calls.refresh}-${randomUUID().slice(0, 8)}`,
            token_type: 'Bearer',
            expires_in: options.expiresIn ?? 3600,
            refresh_token: `sk-fake-refresh-rotated-${calls.refresh}-${randomUUID().slice(0, 8)}`,
            scope: options.scope ?? 'user.task.readable user.task.invokable user.localassistant.readable user.localassistant.invokable',
            open_id: 'op-fake-account',
          });
          return;
        }
        sendJson(res, 400, { code: 'unsupported_grant_type', message: 'unsupported grant' });
        return;
      }
      if (url.pathname === '/openapi/v2/tasks' && req.method === 'POST') {
        calls.createTask += 1;
        if (mode === 'no-permission') {
          sendJson(res, 403, { code: 'insufficient_scope', message: 'missing user.task.invokable' });
          return;
        }
        taskCounter += 1;
        const taskId = `fake-task-${taskCounter}`;
        sendJson(res, 201, {
          task_id: taskId,
          status: 'working',
          name: 'fake task',
          link: `${fakeUrl}/acp/${taskId}`,
          token: `sk-fake-ticket-${taskId}`,
          expire_at: Math.floor(Date.now() / 1000) + 3600,
        });
        return;
      }
      const taskMatch = url.pathname.match(/^\/openapi\/v2\/tasks\/([^/]+)$/);
      if (taskMatch && req.method === 'GET') {
        calls.getTask += 1;
        if (mode === 'no-permission') {
          sendJson(res, 403, { code: 'insufficient_scope', message: 'missing user.task.readable' });
          return;
        }
        const taskId = decodeURIComponent(taskMatch[1] ?? '');
        if (mode === 'missing-ticket') {
          sendJson(res, 200, { task_id: taskId, status: 'working', link: '' });
          return;
        }
        const status = taskStatuses[Math.min(calls.getTask - 1, taskStatuses.length - 1)] ?? 'working';
        const task: Record<string, unknown> = {
          task_id: taskId,
          status,
          name: 'fake task',
          link: `${fakeUrl}/acp/${taskId}`,
        };
        if (!control.omitTaskToken) task['token'] = `sk-fake-ticket-${taskId}`;
        if (!control.omitExpireAt) {
          task['expire_at'] = control.firstTicketExpireAt !== undefined && calls.getTask === 1
            ? control.firstTicketExpireAt
            : Math.floor(Date.now() / 1000) + 3600;
        }
        sendJson(res, 200, task);
        return;
      }
      const acpMatch = url.pathname.match(/^\/acp\/([^/]+)$/);
      if (acpMatch && req.method === 'GET') {
        calls.acpStream += 1;
        if (options.acpUnauthorizedOnce && calls.acpStream === 1) {
          sendJson(res, 401, { code: 'invalid_token', message: 'fake acp ticket expired' });
          return;
        }
        const connectionId = `conn-${randomUUID()}`;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          ...(mode === 'missing-connection-id' ? {} : { 'Acp-Connection-Id': connectionId }),
        });
        res.write(': connected\n\n');
        streams.set(connectionId, res);
        res.once('close', () => streams.delete(connectionId));
        if (mode === 'stream-break') {
          setTimeout(() => {
            res.end();
            streams.delete(connectionId);
          }, 10);
        }
        return;
      }
      if (acpMatch && req.method === 'POST') {
        calls.acpPost += 1;
        const connectionId = req.headers['acp-connection-id'];
        const frame = JSON.parse(await readBody(req)) as {
          id: number;
          method: string;
          params?: { sessionId?: string; prompt?: Array<{ text: string }> };
        };
        const sse = typeof connectionId === 'string' ? streams.get(connectionId) : undefined;
        if (mode === 'stream-break') {
          sse?.end();
          sendJson(res, 202, {});
          return;
        }
        if (!sse) {
          sendJson(res, 404, { message: 'fake ACP connection not found' });
          return;
        }
        const taskId = decodeURIComponent(acpMatch[1] ?? '');
        const writeFrame = (data: unknown): void => {
          sse.write(`data: ${JSON.stringify(data)}\n\n`);
        };
        const writeUpdate = (sessionUpdate: string, text: string, sessionId = taskId): void => {
          writeFrame({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId, update: { sessionUpdate, content: { type: 'text', text } } },
          });
        };
        if (frame.method !== 'initialize' && frame.params?.sessionId !== taskId) {
          sendJson(res, 400, { message: 'fake ACP sessionId mismatch' });
          return;
        }
        if (frame.method === 'initialize') {
          writeFrame({
            jsonrpc: '2.0', id: frame.id,
            result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          });
        } else if (frame.method === 'session/load') {
          if (options.replayHistory) {
            writeUpdate('user_message_chunk', 'old ');
            writeUpdate('user_message_chunk', 'question');
            writeUpdate('agent_message_chunk', 'old ');
            writeUpdate('agent_message_chunk', 'answer');
          }
          writeFrame({ jsonrpc: '2.0', id: frame.id, result: {} });
        } else if (frame.method === 'session/prompt') {
          // 第一帧答复随 prompt 到达立即写出，先于 POST 确认。
          writeUpdate('agent_message_chunk', 'fake-');
          if (options.replayHistory) {
            writeUpdate('user_message_chunk', frame.params?.prompt?.[0]?.text ?? '');
            writeUpdate('agent_thought_chunk', 'fake thought');
            writeFrame({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: taskId,
                update: { sessionUpdate: 'tool_call', toolCallId: 'fake-tool', title: 'fake tool' },
              },
            });
            writeUpdate('agent_message_chunk', 'other session answer', 'fake-other-session');
          }
          writeUpdate('agent_message_chunk', 'answer');
          writeFrame({ jsonrpc: '2.0', id: frame.id, result: { stopReason: control.stopReason } });
        } else {
          writeFrame({ jsonrpc: '2.0', id: frame.id, error: { code: -32601, message: 'unknown method' } });
        }
        sendJson(res, 202, {});
        return;
      }
      if (url.pathname === '/openapi/v2/localassistant' && req.method === 'GET') {
        sendJson(res, 200, { code: 0, msg: 'success', data: { online: true } });
        return;
      }
      if (url.pathname === '/openapi/v2/localassistant/message' && req.method === 'POST') {
        sendJson(res, 200, { code: 0, msg: 'success', data: { message_id: 'msg-fake-001' } });
        return;
      }
      sendJson(res, 404, { code: 'not_found', message: 'fake route missing' });
    } catch (error) {
      sendJson(res, 500, { code: 'fake_error', message: String(error) });
    }
  });

  await new Promise<void>((resolve) => server.listen(options.port ?? 0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fake upstream did not bind a port');
  const fakeUrl = `http://127.0.0.1:${address.port}`;

  return {
    url: fakeUrl,
    server,
    calls,
    controls: {
      setStopReason: (value) => { control.stopReason = value; },
      setOmitExpireAt: (value) => { control.omitExpireAt = value; },
      setOmitTaskToken: (value) => { control.omitTaskToken = value; },
      setFirstTicketExpireAt: (value) => { control.firstTicketExpireAt = value; },
    },
    close: () => new Promise<void>((resolve, reject) => {
      for (const res of streams.values()) res.end();
      streams.clear();
      server.closeAllConnections?.();
      server.close((error) => (error ? reject(error) : resolve()));
    }),
  };
}

const isCli = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isCli) {
  const portArg = process.argv.indexOf('--port');
  const port = portArg >= 0 ? Number(process.argv[portArg + 1]) : 0;
  createFakeUpstream({ port }).then((fake) => {
    process.stdout.write(`${JSON.stringify({ url: fake.url, mode: 'normal' })}\n`);
  }).catch((error) => {
    process.stderr.write(`${String(error)}\n`);
    process.exitCode = 1;
  });
}
