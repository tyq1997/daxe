import { createServer, type Server } from 'node:http';
import type { TestContext } from 'node:test';

/** 1x1 透明 PNG（合法签名 + IHDR）。测试共享，勿当生产资产。 */
export const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';
export const TINY_PNG = Buffer.from(TINY_PNG_BASE64, 'base64');

export const STUDIO_FIXTURE_HTML = [
  '<!doctype html><html><head><meta charset="utf-8"><title>Studio preview fixture</title>',
  '<style>html,body{margin:0}</style></head><body>',
  '<div id="box" style="width:120px;height:60px;background:#ff0000">box</div>',
  '<div id="tall" style="height:1500px;background:#0000ff"></div>',
  '</body></html>',
].join('');

/** 启动一个临时本地预览页（127.0.0.1 随机端口），测试结束自动关闭。 */
export async function startStudioPreviewFixture(t: TestContext): Promise<{ url: string; server: Server }> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(STUDIO_FIXTURE_HTML);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试预览服务器没有端口');
  return { url: `http://127.0.0.1:${address.port}/`, server };
}
