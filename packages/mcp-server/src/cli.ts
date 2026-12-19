#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { handleMessage, type JsonRpcRequest } from './server.ts';

/**
 * stdio MCP server：逐行读 JSON-RPC，写回一行 JSON。
 *
 * 环境变量：
 * - `DAEX_API_URL`（默认 http://127.0.0.1:5181）
 * - `DAEX_TOKEN` 或 `AUTH_TOKEN`（服务端写接口令牌）
 */
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message: JsonRpcRequest;
  try {
    message = JSON.parse(trimmed) as JsonRpcRequest;
  } catch {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON 解析失败' } })}\n`);
    return;
  }

  void handleMessage(message).then((response) => {
    if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
  });
});

rl.on('close', () => process.exit(0));