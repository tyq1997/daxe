import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import test, { type TestContext } from 'node:test';
import type { CloudSseEvent, CloudSseStream } from './contracts.ts';
import { FetchCloudTransport } from './transport.ts';

/** 全部走 127.0.0.1 的真实 fetch + ReadableStream，不使用 mock transport。 */
async function startSseServer(
  t: TestContext,
  send: (res: ServerResponse, req: IncomingMessage) => unknown | Promise<unknown>,
): Promise<{ url: string; closed: Promise<void> }> {
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const server = createServer((req, res) => {
    req.once('close', () => resolveClosed());
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Acp-Connection-Id': 'conn-transport-test',
    });
    void Promise.resolve(send(res, req)).catch(() => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('SSE test server did not bind a port');
  return { url: `http://127.0.0.1:${address.port}/sse`, closed };
}

async function collect(stream: CloudSseStream): Promise<CloudSseEvent[]> {
  const events: CloudSseEvent[] = [];
  for await (const event of stream.events) events.push(event);
  return events;
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

test('真实传输：LF、CRLF、CR 三种合法 SSE 行尾都恰好解析出一条事件', async (t) => {
  const transport = new FetchCloudTransport();
  const cases = [
    { name: 'LF', payload: 'data: {"id":1}\n\n' },
    { name: 'CRLF', payload: 'data: {"id":1}\r\n\r\n' },
    { name: 'CR', payload: 'data: {"id":1}\r\r' },
  ];
  for (const item of cases) {
    await t.test(item.name, async (sub) => {
      const { url } = await startSseServer(sub, (res) => res.end(item.payload));
      const events = await collect(await transport.stream(url, { headers: {} }));
      assert.equal(events.length, 1, `${item.name} 应读出一条事件`);
      assert.deepEqual(JSON.parse(events[0]?.data ?? '{}'), { id: 1 });
    });
  }
});

test('真实传输：分隔符跨网络分块、多行 data、id/event 字段与尾部无空行事件', async (t) => {
  const transport = new FetchCloudTransport();
  await t.test('CRLF 分隔符跨分块', async (sub) => {
    const { url } = await startSseServer(sub, async (res) => {
      res.write('data: {"id":');
      await pause(5);
      res.write('2}\r');
      await pause(5);
      res.write('\n\r');
      await pause(5);
      res.end('\n');
    });
    const events = await collect(await transport.stream(url, { headers: {} }));
    assert.equal(events.length, 1);
    assert.deepEqual(JSON.parse(events[0]?.data ?? '{}'), { id: 2 });
  });

  await t.test('多行 data 按规范用换行连接', async (sub) => {
    const { url } = await startSseServer(sub, (res) => {
      res.end('id: 7\nevent: message\ndata: {\r\ndata: "id":7}\r\n: heartbeat\n\n');
    });
    const events = await collect(await transport.stream(url, { headers: {} }));
    assert.equal(events.length, 1);
    assert.equal(events[0]?.id, '7');
    assert.equal(events[0]?.event, 'message');
    assert.deepEqual(JSON.parse(events[0]?.data ?? '{}'), { id: 7 });
  });

  await t.test('UTF-8 多字节字符被网络分块截断', async (sub) => {
    const payload = Buffer.from('data: {"text":"你好"}\n\n');
    const cut = payload.indexOf(Buffer.from('你')) + 2;
    const { url } = await startSseServer(sub, async (res) => {
      res.write(payload.subarray(0, cut));
      await pause(5);
      res.end(payload.subarray(cut));
    });
    const events = await collect(await transport.stream(url, { headers: {} }));
    assert.equal(events.length, 1);
    assert.deepEqual(JSON.parse(events[0]?.data ?? '{}'), { text: '你好' });
  });

  await t.test('尾部无空行的完整事件在 EOF 时补发', async (sub) => {
    const { url } = await startSseServer(sub, (res) => res.end('data: {"id":9}'));
    const events = await collect(await transport.stream(url, { headers: {} }));
    assert.equal(events.length, 1);
    assert.deepEqual(JSON.parse(events[0]?.data ?? '{}'), { id: 9 });
  });

  await t.test('尾部不完整 JSON 帧不会被下游当成有效响应', async (sub) => {
    const { url } = await startSseServer(sub, (res) => res.end('data: {"id":'));
    const events = await collect(await transport.stream(url, { headers: {} }));
    assert.equal(events.length, 1);
    assert.throws(() => JSON.parse(events[0]?.data ?? '{}'));
  });
});

test('真实传输：取消后事件迭代终止且 reader 锁已释放', async (t) => {
  const { url, closed } = await startSseServer(t, (res) => {
    res.write('data: {"id":1}\n\n');
    // 故意不 end，验证客户端取消能关闭连接。
  });
  const abort = new AbortController();
  const stream = await new FetchCloudTransport().stream(url, { headers: {}, signal: abort.signal });
  const iterator = stream.events[Symbol.asyncIterator]();
  const first = await iterator.next();
  assert.equal(first.done, false);
  assert.deepEqual(JSON.parse(first.value?.data ?? '{}'), { id: 1 });
  abort.abort();
  await assert.rejects(() => iterator.next(), (error: unknown) =>
    error instanceof Error && (error.name === 'AbortError' || /abort/i.test(error.message)),
  );
  await closed;
  const after = await iterator.next();
  assert.equal(after.done, true, '取消后再次迭代应正常结束，不能抛 reader 锁错误');
});
