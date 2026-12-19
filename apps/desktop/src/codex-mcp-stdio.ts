import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

interface RpcRequest {
  id?: string | number;
  method: string;
  params?: unknown;
}

async function endpoint(path: string): Promise<{ url: string; token: string } | null> {
  try {
    const data = JSON.parse(await readFile(path, 'utf8')) as { url?: string; token?: string };
    if (typeof data.url !== 'string' || !/^http:\/\/127\.0\.0\.1:\d{1,5}\/api\/mcp$/.test(data.url)
        || typeof data.token !== 'string' || !/^daxe_local_[A-Za-z0-9_-]{43}$/.test(data.token)) return null;
    return { url: data.url, token: data.token };
  } catch {
    return null;
  }
}

function reply(value: unknown): void {
  process.stdout.write(JSON.stringify(value) + '\n');
}

const path = process.argv[2] ?? '';
if (!path) throw new Error('缺少 Daxe MCP 接入文件');
let protocol = '';

async function forward(request: RpcRequest): Promise<void> {
  const deadline = Date.now() + 12_000;
  const safeToRepeat = request.method === 'initialize' || request.method === 'ping' || request.method === 'tools/list';
  let lastRejected = '';
  let failure = '正在等待本机 Daxe 服务恢复。服务启动后下次调用会自动重连。';
  do {
    const connection = await endpoint(path);
    if (connection && connection.token !== lastRejected) {
      let response: Response;
      try {
        response = await fetch(connection.url, {
          method: 'POST',
          redirect: 'error',
          headers: {
            Authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json',
            Accept: 'application/json, text/event-stream',
            ...(protocol ? { 'mcp-protocol-version': protocol } : {}),
          },
          body: JSON.stringify(request),
          signal: AbortSignal.timeout(safeToRepeat ? 3_000 : 20_000),
        });
      } catch (error) {
        const code = error instanceof Error ? (error.cause as { code?: string } | undefined)?.code : undefined;
        if (!safeToRepeat && code !== 'ECONNREFUSED') {
          failure = '未收到 Daxe 工具回执。请先核对执行结果，避免重复写入。';
          break;
        }
        await delay(300);
        continue;
      }
      if (response.ok) {
        try {
          if (request.id !== undefined) {
            const result = await response.json() as { result?: { protocolVersion?: string } };
            if (request.method === 'initialize' && result.result?.protocolVersion) protocol = result.result.protocolVersion;
            reply(result);
          }
          return;
        } catch {
          failure = 'Daxe 返回了无法确认的工具回执。请先核对执行结果。';
          break;
        }
      }
      if (response.status !== 401) {
        failure = response.status === 403
          ? 'Daxe 当前未授权这个智能体或团队。'
          : `Daxe MCP 请求失败（HTTP ${response.status}）。`;
        break;
      }
      // Daxe authenticates before executing tools. Wait for the new launch
      // descriptor after a restart without replaying an uncertain write.
      lastRejected = connection.token;
      failure = '本机 Daxe MCP 授权已失效。检查智能体是否启用、所属团队和授权状态。';
    }
    await delay(300);
  } while (Date.now() < deadline);

  if (request.id !== undefined) reply({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: failure } });
}

createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
  let request: RpcRequest;
  try {
    request = JSON.parse(line) as RpcRequest;
    if (typeof request?.method !== 'string') return;
  } catch {
    return;
  }
  void forward(request);
});
