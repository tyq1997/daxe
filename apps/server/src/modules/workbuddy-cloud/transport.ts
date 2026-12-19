import {
  type CloudHttpRequestInit,
  type CloudHttpResponse,
  type CloudSseEvent,
  type CloudSseStream,
  type CloudTransport,
  cloudError,
  headerValue,
} from './contracts.ts';

function responseHeaders(response: Response): Record<string, string> {
  const result: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    result[key] = value;
  });
  return result;
}

/** 默认 fetch 传输：只做编码/解码，不注入任何凭据、不读取 vault。 */
export class FetchCloudTransport implements CloudTransport {
  async request(method: string, url: string, init: CloudHttpRequestInit): Promise<CloudHttpResponse> {
    const isForm = typeof init.body === 'string';
    const headers: Record<string, string> = {
      ...init.headers,
      ...(init.body === undefined
        ? {}
        : isForm
          ? { 'Content-Type': 'application/x-www-form-urlencoded' }
          : { 'Content-Type': 'application/json' }),
    };
    const response = await fetch(url, {
      method,
      headers,
      body: init.body === undefined
        ? undefined
        : isForm
          ? (init.body as string)
          : JSON.stringify(init.body),
      signal: init.signal,
    });
    const text = await response.text();
    let body: unknown = {};
    if (text) {
      if (/\bapplication\/json\b/i.test(headerValue(responseHeaders(response), 'content-type'))) {
        try {
          body = JSON.parse(text) as unknown;
        } catch {
          body = { message: text.slice(0, 2000) };
        }
      } else {
        body = { message: text.slice(0, 2000) };
      }
    }
    return { status: response.status, headers: responseHeaders(response), body };
  }

  async stream(url: string, init: CloudHttpRequestInit): Promise<CloudSseStream> {
    const response = await fetch(url, {
      headers: { ...init.headers, Accept: 'text/event-stream' },
      signal: init.signal,
    });
    const headers = responseHeaders(response);
    if (response.status === 401) {
      throw cloudError(
        'CLOUD_ACP_TICKET_MISSING',
        'ACP SSE 连接返回 401，票据可能已失效，请按 task_id 重新获取后重试',
        { status: response.status },
      );
    }
    if (!response.ok || !response.body) {
      const text = await response.text().catch(() => '');
      return {
        headers,
        events: (async function* () {
          yield Promise.reject(new Error(`SSE ${response.status}: ${text.slice(0, 300)}`));
        })(),
      };
    }
    const body = response.body;
    const events: AsyncIterable<CloudSseEvent> = {
      async *[Symbol.asyncIterator]() {
        const reader = body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let dataLines: string[] = [];
        let eventId: string | undefined;
        let eventName: string | undefined;

        const reset = (): void => {
          dataLines = [];
          eventId = undefined;
          eventName = undefined;
        };
        const takeLine = (eof: boolean): string | null => {
          for (let i = 0; i < buffer.length; i += 1) {
            const char = buffer[i];
            if (char !== '\r' && char !== '\n') continue;
            // 末尾孤立 CR 可能是下一块 CR 的前半部分，等更多字节再判定。
            if (char === '\r' && i === buffer.length - 1 && !eof) return null;
            const line = buffer.slice(0, i);
            const split = char === '\r' && buffer[i + 1] === '\n' ? 2 : 1;
            buffer = buffer.slice(i + split);
            return line;
          }
          return null;
        };
        const processLine = (line: string): CloudSseEvent | null => {
          if (line === '') {
            if (!dataLines.length) {
              reset();
              return null;
            }
            const event: CloudSseEvent = { data: dataLines.join('\n') };
            if (eventId !== undefined) event.id = eventId;
            if (eventName !== undefined) event.event = eventName;
            reset();
            return event;
          }
          if (line.startsWith(':')) return null; // SSE 注释/心跳
          const colon = line.indexOf(':');
          const field = colon < 0 ? line : line.slice(0, colon);
          let value = colon < 0 ? '' : line.slice(colon + 1);
          if (value.startsWith(' ')) value = value.slice(1);
          if (field === 'data') dataLines.push(value);
          else if (field === 'id' && !value.includes('\0')) eventId = value;
          else if (field === 'event') eventName = value;
          return null;
        };

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            // TextDecoder 的 stream 模式保证 UTF-8 多字节字符跨网络分块也能还原。
            buffer += decoder.decode(value, { stream: true });
            let line: string | null;
            while ((line = takeLine(false)) !== null) {
              const event = processLine(line);
              if (event) yield event;
            }
          }
          buffer += decoder.decode(); // flush 尾部可能残留的字节
          let line: string | null;
          while ((line = takeLine(true)) !== null) {
            const event = processLine(line);
            if (event) yield event;
          }
          // 流结束时把最后一行（可能没有行尾）交给解析器，再补发尚未遇到空行的事件。
          if (buffer.length) {
            const lastLineEvent = processLine(buffer);
            buffer = '';
            if (lastLineEvent) yield lastLineEvent;
          }
          const tail = processLine('');
          if (tail) yield tail;
        } finally {
          reader.releaseLock();
        }
      },
    };
    return { headers, events };
  }
}
