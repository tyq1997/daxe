/**
 * Coze SSE 解析：把 `event:`/`data:` 文本流切成事件帧。
 *
 * 独立成文件便于单测（纯流式、无网络），也避免单个适配器文件过大。
 */

export interface CozeSseEvent {
  event: string;
  data: string;
}

/** Coze SSE 里可能出现的 `[DONE]` 终止帧。 */
export const COZE_DONE_FRAME = '[DONE]';

export function isCozeDoneFrame(event: CozeSseEvent): boolean {
  return event.data.trim() === COZE_DONE_FRAME;
}

/**
 * 解析 SSE 文本流：按空行分块，支持 `event:` / 多行 `data:` 拼接与注释行。
 */
export async function* parseSseStream(
  chunks: AsyncIterable<Uint8Array | string>,
): AsyncGenerator<CozeSseEvent> {
  const decoder = new TextDecoder();
  let buffer = '';

  for await (const chunk of chunks) {
    buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    buffer = buffer.replaceAll('\r\n', '\n');

    let boundary = buffer.indexOf('\n\n');
    while (boundary >= 0) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const parsed = parseBlock(block);
      if (parsed) yield parsed;
      boundary = buffer.indexOf('\n\n');
    }
  }
  const tail = parseBlock(buffer);
  if (tail) yield tail;
}

function parseBlock(block: string): CozeSseEvent | undefined {
  let event = 'message';
  const dataLines: string[] = [];
  for (const rawLine of block.split('\n')) {
    const line = rawLine.trimEnd();
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  }
  if (dataLines.length === 0) return undefined;
  return { event, data: dataLines.join('\n') };
}

/** 安全 JSON 解析：坏帧不抛错，交给调用方按“无内容”跳过。 */
export function safeJson<T>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}
