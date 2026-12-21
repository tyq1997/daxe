import { open } from 'node:fs/promises';

/** Files larger than this use the bounded tail reader instead of a full scan. */
export const JSONL_TAIL_THRESHOLD_BYTES = 128 * 1024;
/** Amount read per backwards/forwards step. */
export const JSONL_TAIL_CHUNK_BYTES = 64 * 1024;

export interface JsonlLine {
  /** Line text without the trailing newline (and CR). */
  text: string;
  /** Absolute byte offset of the first byte of the line. */
  start: number;
  /** Absolute byte offset just after the line (including its newline). */
  end: number;
}

/** Observable I/O counters: lets tests prove a warm cache performs no content reads. */
export const jsonlReadStats = { opens: 0, reads: 0, bytes: 0 };

export function resetJsonlReadStats(): void {
  jsonlReadStats.opens = 0;
  jsonlReadStats.reads = 0;
  jsonlReadStats.bytes = 0;
}

/** A bounded least-recently-used map. Values are evicted oldest-first. */
export class BoundedLru<K, V> {
  private readonly values = new Map<K, V>();

  readonly max: number;

  constructor(max: number) {
    if (!Number.isInteger(max) || max < 1) throw new RangeError('LRU max must be a positive integer');
    this.max = max;
  }

  get size(): number {
    return this.values.size;
  }

  get(key: K): V | undefined {
    const value = this.values.get(key);
    if (value === undefined) return undefined;
    this.values.delete(key);
    this.values.set(key, value);
    return value;
  }

  peek(key: K): V | undefined {
    return this.values.get(key);
  }

  set(key: K, value: V): void {
    if (this.values.has(key)) this.values.delete(key);
    this.values.set(key, value);
    while (this.values.size > this.max) {
      const oldest = this.values.keys().next().value;
      if (oldest === undefined) break;
      this.values.delete(oldest);
    }
  }

  delete(key: K): boolean {
    return this.values.delete(key);
  }

  clear(): void {
    this.values.clear();
  }
}

/** The cache-validity tuple required by local history snapshots. */
export function fileSignature(file: { mtimeMs: number; size: number }): string {
  return `${file.mtimeMs}:${file.size}`;
}

/**
 * Yield complete JSONL lines from the end of a file towards its start.
 *
 * Only the requested tail window (plus a small carry buffer for a line that
 * crosses a chunk boundary) is read. Byte offsets are absolute so callers can
 * use the start of the oldest yielded message as an opaque pagination cursor.
 */
export async function* iterateJsonlBackwards(
  path: string,
  options: { startOffset?: number; endOffset?: number; chunkBytes?: number } = {},
): AsyncGenerator<JsonlLine> {
  const chunkBytes = Math.max(1024, Math.floor(options.chunkBytes ?? JSONL_TAIL_CHUNK_BYTES));
  const handle = await open(path, 'r');
  jsonlReadStats.opens += 1;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return;
    let readEnd = Math.min(Math.max(0, Math.floor(options.endOffset ?? stat.size)), stat.size);
    let leftover: Buffer = Buffer.alloc(0);
    // Discard the partial first line when the byte budget ends inside a record.
    const floor = Math.max(0, Math.floor(options.startOffset ?? 0));
    while (readEnd > floor) {
      const start = Math.max(floor, readEnd - chunkBytes);
      const length = readEnd - start;
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, start);
      jsonlReadStats.reads += 1;
      jsonlReadStats.bytes += bytesRead;
      if (bytesRead <= 0) return;
      const chunk = buffer.subarray(0, bytesRead);
      const combined = leftover.length ? Buffer.concat([chunk, leftover]) : chunk;
      let lineStart = 0;
      let nextLeftover: Buffer = Buffer.alloc(0);
      if (start > 0) {
        // The first bytes belong to a line whose beginning is in an earlier chunk.
        // Carry it until the chunk boundary reaches the start of that line.
        const newline = combined.indexOf(0x0a);
        if (newline < 0) {
          leftover = combined;
          readEnd = start;
          continue;
        }
        nextLeftover = combined.subarray(0, newline + 1);
        lineStart = newline + 1;
      }
      let end = combined.length;
      while (end > lineStart) {
        const contentEnd = combined[end - 1] === 0x0a ? end - 1 : end;
        const previousNewline = contentEnd > lineStart ? combined.lastIndexOf(0x0a, contentEnd - 1) : -1;
        const lineBytesStart = previousNewline >= lineStart ? previousNewline + 1 : lineStart;
        if (contentEnd > lineBytesStart) {
          let text = combined.subarray(lineBytesStart, contentEnd).toString('utf8');
          if (text.endsWith('\r')) text = text.slice(0, -1);
          yield { text, start: start + lineBytesStart, end: start + end };
        }
        if (previousNewline < lineStart) break;
        end = previousNewline;
      }
      leftover = nextLeftover;
      readEnd = start;
    }
  } finally {
    await handle.close();
  }
}

/**
 * Yield complete JSONL lines from the start of a file. Callers can stop as soon
 * as the metadata they need (for example the first user message/title) is found.
 */
export async function* iterateJsonlForwards(
  path: string,
  options: { chunkBytes?: number } = {},
): AsyncGenerator<JsonlLine> {
  const chunkBytes = Math.max(1024, Math.floor(options.chunkBytes ?? JSONL_TAIL_CHUNK_BYTES));
  const handle = await open(path, 'r');
  jsonlReadStats.opens += 1;
  let consumed = 0;
  let buffered: Buffer = Buffer.alloc(0);
  try {
    while (true) {
      const chunk = Buffer.alloc(chunkBytes);
      const { bytesRead } = await handle.read(chunk, 0, chunkBytes, consumed);
      jsonlReadStats.reads += 1;
      jsonlReadStats.bytes += bytesRead;
      if (bytesRead <= 0) break;
      consumed += bytesRead;
      buffered = buffered.length ? Buffer.concat([buffered, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead);
      let newline = buffered.indexOf(0x0a);
      while (newline >= 0) {
        let text = buffered.subarray(0, newline).toString('utf8');
        if (text.endsWith('\r')) text = text.slice(0, -1);
        const lineStart = consumed - buffered.length;
        yield { text, start: lineStart, end: lineStart + newline + 1 };
        buffered = buffered.subarray(newline + 1);
        newline = buffered.indexOf(0x0a);
      }
    }
    if (buffered.length) {
      let text = buffered.toString('utf8');
      if (text.endsWith('\r')) text = text.slice(0, -1);
      const lineStart = consumed - buffered.length;
      yield { text, start: lineStart, end: consumed };
    }
  } finally {
    await handle.close();
  }
}
