import { lstat, open, readFile, readdir } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { createZstdDecompress, zstdDecompressSync } from 'node:zlib';
import { StringDecoder } from 'node:string_decoder';
import type { NativeChatMessage, NativeChatSnapshot, NativeChatSummary, NativeChatTraceStep } from './codex-chat.ts';
import { formatToolTraceStep } from './trace-steps.ts';
import {
  BoundedLru, fileSignature, iterateJsonlBackwards,
} from './session-tail.ts';

const DSH_ID = /^(?:session-[a-z0-9_-]{8,150}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
const PEEK_BYTES = 32 * 1024;
const MAX_BYTES = 32 * 1024 * 1024;
const TAIL_THRESHOLD_BYTES = 128 * 1024;
const TAIL_CHUNK_BYTES = 64 * 1024;
// DSH keeps older generations alongside the current log after migration.
const LOG_NAMES = ['session.v4.jsonl', 'session.v3.jsonl', 'session.v2.jsonl', 'session.v1.jsonl', 'session.jsonl']
  .flatMap((name) => [`${name}.zstd`, name]);
const LIST_EVENTS = new Set(['session/title']);
const DIALOGUE_EVENTS = new Set(['user/message', 'assistant/message']);
const MESSAGE_EVENTS = new Set([...LIST_EVENTS, ...DIALOGUE_EVENTS, 'turn/start', 'step/start', 'turn/end']);
const INJECTED_CONTEXT_SOURCES = new Set([
  'runtime-context', 'time-context', 'agent-instructions', 'skill-catalog',
  'tool-jobs', 'ptc-mode', 'model-selection', 'compact-checkpoint',
]);
// Daxe appends project guidance to the prompt, so DSH may derive a session
// title from it. DSH can also cut the title off inside the opening tag.
const MEMORY_TITLE_TAIL = /\s*<project-memory\b[\s\S]*$/i;
const PARTIAL_MEMORY_TAG_TAIL = /\s*<proj[\w-]*$/i;

function cleanSessionTitle(title: string): string {
  return title.replace(MEMORY_TITLE_TAIL, '').replace(PARTIAL_MEMORY_TAG_TAIL, '').trim();
}

type Row = Record<string, unknown>;
type SessionHeader = Row & { cwd: string };
type SessionFile = { id: string; path: string; size: number; mtimeMs: number; revision: string };
type CachedLog = { revision: string; header: SessionHeader; summary?: NativeChatSummary };
type CachedProjection = { signature: string; value: SessionProjection | null };
type SessionProjection = {
  fields: Pick<NativeChatSummary, 'updatedAt'> & Partial<Pick<NativeChatSummary, 'title'>>;
  blank: boolean;
};
type SidebarWorkspace = { id: string; label: string; authorizedPath: boolean; members: Set<string> };
type SidebarState = { archived: Set<string>; pinned: Set<string>; workspaces: SidebarWorkspace[]; current?: string };
type SessionListEntry = { summary: NativeChatSummary; createdAt: number; section: number; subagentParent?: string };
/** DSH read statistics: lets a warm cache prove it performed no content reads. */
export const dshHistoryReadStats = { headerReads: 0, fullScans: 0, tailScans: 0 };
const logCache = new BoundedLru<string, CachedLog>(128);
const projectionCache = new BoundedLru<string, CachedProjection>(256);

function record(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
}

/** End of a standard Zstandard frame, or null for an incomplete/invalid tail. */
function frameEnd(data: Buffer, start: number): number | null {
  if (start + 5 > data.length || data.readUInt32LE(start) !== 0xfd2fb528) return null;
  const descriptor = data[start + 4]!;
  if (descriptor & 8) return null;
  const singleSegment = Boolean(descriptor & 32);
  const sizeBytes = [(singleSegment ? 1 : 0), 2, 4, 8][descriptor >> 6]!;
  const dictionaryBytes = [0, 1, 2, 4][descriptor & 3]!;
  let offset = start + 5 + (singleSegment ? 0 : 1) + sizeBytes + dictionaryBytes;
  while (offset + 3 <= data.length) {
    const block = data.readUIntLE(offset, 3);
    const type = (block >> 1) & 3;
    if (type === 3) return null;
    offset += 3 + (type === 1 ? 1 : block >> 3);
    if (block & 1) {
      if (descriptor & 4) offset += 4;
      return offset <= data.length ? offset : null;
    }
  }
  return null;
}

// Only discard failures inside an independently delimited frame. Never
// search arbitrary bytes for a replacement header or disable verification.
const FRAME_GAP = Symbol('damaged DSH frame');
function damagedFrame(error: unknown) {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ZSTD_error_checksum_wrong' || code === 'ZSTD_error_corruption_detected' ||
    error.message === "Restored data doesn't match checksum";
}

function* rows(data: Buffer, compressed: boolean): Generator<Row> {
  let budget = MAX_BYTES * 2;
  function* parse(text: string) {
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try { yield record(JSON.parse(line)); } catch { /* A partial JSON line may be in flight. */ }
    }
  }
  if (!compressed) { yield* parse(data.toString('utf8')); return; }
  let start = 0;
  let end: number | null;
  while (budget > 0 && (end = frameEnd(data, start)) !== null) {
    let frame: Buffer;
    try { frame = zstdDecompressSync(data.subarray(start, end), { maxOutputLength: budget }); }
    catch (error) {
      if (!damagedFrame(error)) throw error;
      throw new Error('DSH 会话头校验失败，无法确认会话身份和工作目录。请从备份恢复原文件。', { cause: error });
    }
    budget -= frame.byteLength;
    yield* parse(frame.toString('utf8'));
    start = end;
  }
}

async function readUpTo(file: SessionFile, length: number): Promise<Buffer> {
  const fd = await open(file.path, 'r');
  try {
    const buffer = Buffer.alloc(Math.min(length, file.size));
    const { bytesRead } = await fd.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead);
  } finally { await fd.close(); }
}

// Large permission snapshots and tool output can exceed 64 MiB and contain no dialogue.
// Identify the top-level event before buffering its body. A frame may contain several JSON lines.
async function* largeFrameMessages(
  frame: Buffer,
  types: ReadonlySet<string> = DIALOGUE_EVENTS,
): AsyncGenerator<Row> {
  const decoder = new StringDecoder('utf8');
  const input = createZstdDecompress();
  const prefix = /^\s*\{\s*(?:"(?:time|seq|v|id|timestamp)"\s*:\s*(?:[\d.-]+|"[^"\\]*")\s*,\s*)*"type"\s*:\s*"([\w/-]+)"/;
  let fragments: string[] = [], skip = false;
  function append(piece: string) {
    if (skip) return;
    fragments.push(piece);
    if (fragments.length === 1 || (fragments.length === 2 && fragments[0]!.length < 512)) {
      const type = prefix.exec(fragments.map(s => s.slice(0,512)).join('').slice(0,512))?.[1];
      if (type && !types.has(type)) { skip = true; fragments = []; }
    }
  }
  let parseError: SyntaxError | undefined;
  function finish(): Row | undefined {
    const line = skip ? '' : fragments.join('').trim();
    fragments = []; skip = false;
    if (!line || parseError) return;
    try { return record(JSON.parse(line)); }
    catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      // Corrupt output may break JSON before the decoder reaches the checksum.
      // Let it finish checking the frame before reporting a format error.
      parseError = error;
    }
  }
  input.end(frame);
  for await (const chunk of input) {
    const lines = decoder.write(chunk as Buffer).split('\n');
    for (let i = 0; i < lines.length; i++) {
      append(lines[i]!);
      if (i < lines.length - 1) { const row = finish(); if (row) yield row; }
    }
  }
  append(decoder.end());
  const last = finish();
  if (parseError) throw parseError;
  if (last) yield last;
}

// The stream can emit JSON lines before checking the trailing checksum.
// Commit only the requested rows, and only after the entire frame validates.
async function decodeFrame(frame: Buffer, types?: ReadonlySet<string>): Promise<Row[]> {
  if (frame.length < 256 * 1024) {
    let decoded: Buffer | undefined;
    try { decoded = zstdDecompressSync(frame, { maxOutputLength: MAX_BYTES }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ERR_BUFFER_TOO_LARGE') throw error;
    }
    if (decoded) {
      const rows: Row[] = [];
      for (const line of decoded.toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        const row = record(JSON.parse(line));
        if (!types || types.has(String(row['type']))) rows.push(row);
      }
      return rows;
    }
  }
  const rows: Row[] = [];
  for await (const row of largeFrameMessages(frame, types)) {
    if (!types || types.has(String(row['type']))) rows.push(row);
  }
  return rows;
}

/** Offline imports read the complete dialogue. DSH does not put a newline between frames. */
export async function* readDshCompressedHistory(path: string): AsyncGenerator<Row> {
  let damaged = false, hasDialogue = false;
  for await (const row of compressedHistory(path)) {
    if (row === FRAME_GAP) { damaged = true; continue; }
    if (dialogueRole(row)) hasDialogue = true;
    yield row;
  }
  if (damaged && !hasDialogue) throw new Error('DSH 会话校验失败，未找到可恢复的对话记录。');
}

async function* compressedHistory(
  path: string, types?: ReadonlySet<string>, size?: number,
): AsyncGenerator<Row | typeof FRAME_GAP> {
  let tail: Buffer = Buffer.alloc(0);
  if (size === 0) return;
  for await (const chunk of createReadStream(path, { highWaterMark: 256 * 1024, end: size === undefined ? undefined : size - 1 })) {
    const buffer = tail.length ? Buffer.concat([tail, chunk]) : chunk as Buffer;
    let start = 0;
    let end: number | null;
    while (start < buffer.length && (end = frameEnd(buffer, start)) !== null) {
      const frame = buffer.subarray(start, end);
      let rows: Row[] | undefined;
      try { rows = await decodeFrame(frame, types); }
      catch (error) {
        if (!damagedFrame(error)) throw error;
      }
      if (rows) yield* rows;
      else yield FRAME_GAP;
      start = end;
    }
    tail = buffer.subarray(start);
    if (tail.length > MAX_BYTES) throw new Error('DSH 会话包含无效或过大的压缩帧');
  }
  if (size === undefined && tail.length) throw new Error('DSH 会话末尾的压缩帧尚未写完');
}

async function* historyRows(file: SessionFile, types: ReadonlySet<string>): AsyncGenerator<Row | typeof FRAME_GAP> {
  if (file.path.endsWith('.zstd')) {
    yield* compressedHistory(file.path, types, file.size);
    return;
  }
  if (!file.size) return;
  const input = createReadStream(file.path, { end: file.size - 1 });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      try {
        const row = record(JSON.parse(line));
        if (types.has(String(row['type']))) yield row;
      } catch { /* A partial JSON line may be in flight. */ }
    }
  } finally {
    lines.close();
    input.destroy();
  }
}

function eventTime(value: unknown): number | undefined {
  const time = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(new Date(time).getTime()) ? time : undefined;
}

async function readProjectedSummary(
  root: string,
  file: SessionFile,
  header: SessionHeader,
): Promise<SessionProjection | null> {
  const path = join(root, file.id + '.json');
  try {
    const projection = await lstat(path);
    // DSH checkpoints projections separately. A later append to the log does
    // not invalidate the desktop's projection for the same session identity.
    if (!projection.isFile()) return null;
    const document = record(JSON.parse(await readFile(path, 'utf8')));
    // session-projection-cache/spec.ts admits domain versions 3–6 alongside 7.
    const domainVersion = document['version'];
    if (typeof domainVersion !== 'number' || ![3, 4, 5, 6, 7].includes(domainVersion)) return null;
    const session = record(document['record']);
    const identity = record(session['identity']);
    const createdAt = eventTime(header['createdAt']);
    if (createdAt === undefined || identity['createdAt'] !== createdAt || identity['cwd'] !== header.cwd ||
        (identity['isSeeded'] ?? false) !== (header['isSeeded'] ?? false)) return null;
    const projections = record(session['rows']);
    // The storage domain validates row envelopes before the registered units
    // validate their own values. A malformed envelope invalidates the document.
    if (!Object.values(projections).every(value => {
      const row = record(value);
      const ver = row['ver'], seq = row['seq'];
      return typeof ver === 'number' && Number.isSafeInteger(ver) && ver >= 0 &&
        typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= -1 && Object.hasOwn(row, 'val');
    })) return null;
    const titleRow = record(projections['title']);
    const title = titleRow['val'];
    // dsh-session-title's version-1 state is a nonempty string or null.
    const compatibleTitle = titleRow['ver'] === 1 && (title === null || (typeof title === 'string' && title.length > 0))
      ? cleanSessionTitle(title ?? '').slice(0, 160) || '未命名' : undefined;
    const generation = identity['formatVersion'];
    const current = header['version'] ?? 0;
    if (generation !== current) {
      // The desktop accepts only the compatible title from a predecessor;
      // its activity watermark belongs to the old log generation.
      const predecessor = generation === undefined || (typeof generation === 'number' &&
        Number.isInteger(generation) && generation >= 0 && typeof current === 'number' && generation < current);
      if (!predecessor || !compatibleTitle) return null;
      return { fields: { title: compatibleTitle, updatedAt: new Date(createdAt).toISOString() }, blank: false };
    }
    const metadataRow = record(projections['sessionListMetadata']);
    const metadata = record(metadataRow['val']);
    const lastPromptAt = metadata['lastPromptAt'];
    // sessionListMetadata is one validated unit: a bad field discards both
    // blankness and activity, without invalidating a compatible title unit.
    const validMetadata = metadataRow['ver'] === 1 && typeof metadata['blank'] === 'boolean' &&
      (lastPromptAt === null || (typeof lastPromptAt === 'number' && eventTime(lastPromptAt) !== undefined));
    const activity = validMetadata && typeof lastPromptAt === 'number' ? lastPromptAt : createdAt;
    const blank = validMetadata && metadata['blank'] === true;
    const displayTitle = blank ? '新会话' : compatibleTitle;
    return {
      fields: {
        ...(displayTitle ? { title: displayTitle } : {}),
        updatedAt: new Date(Math.max(createdAt, activity)).toISOString(),
      },
      blank,
    };
  } catch { return null; }
}

async function projectedSummary(
  root: string,
  file: SessionFile,
  header: SessionHeader,
): Promise<SessionProjection | null> {
  const path = join(root, file.id + '.json');
  try {
    const projection = await lstat(path);
    if (!projection.isFile()) return null;
    // Projections are rewritten independently and tests/Desktop may reset the
    // log-style mtime; ctime/ino catch a same-size in-place replacement.
    const signature = `${fileSignature(projection)}:${projection.ctimeMs}:${projection.ino}`;
    const cached = projectionCache.get(path);
    if (cached?.signature === signature) return cached.value;
    const value = await readProjectedSummary(root, file, header);
    projectionCache.set(path, { signature, value });
    return value;
  } catch {
    return null;
  }
}

function dialogueRole(row: Row): 'user' | 'assistant' | null {
  const role = row['type'] === 'user/message' ? 'user' : row['type'] === 'assistant/message' ? 'assistant' : null;
  if (!role) return null;
  const source = record(record(row['data'])['source'])['kind'];
  // DSH records model-facing context as user-role events with separate source metadata.
  if (role === 'user' && typeof source === 'string' && INJECTED_CONTEXT_SOURCES.has(source)) return null;
  return role;
}

function extractDshAssistantTrace(message: Row): NativeChatTraceStep[] {
  const steps: NativeChatTraceStep[] = [];
  const topReasoning = typeof message['reasoning_content'] === 'string'
    ? message['reasoning_content']
    : typeof message['reasoning'] === 'string'
      ? message['reasoning']
      : '';
  if (topReasoning.trim()) {
    steps.push({
      kind: 'thinking',
      label: '思考',
      detail: topReasoning.trim().slice(0, 1200),
      status: 'done',
    });
  }
  if (!Array.isArray(message['content'])) return steps;
  for (const item of message['content']) {
    const part = record(item);
    const partType = typeof part['type'] === 'string' ? part['type'] : '';
    if (partType === 'thinking' || partType === 'reasoning') {
      const text = typeof part['thinking'] === 'string'
        ? part['thinking']
        : typeof part['text'] === 'string'
          ? part['text']
          : '';
      if (text.trim()) {
        steps.push({
          kind: 'thinking',
          label: '思考',
          detail: text.trim().slice(0, 1200),
          status: 'done',
        });
      }
      continue;
    }
    if (partType === 'tool_use' || partType === 'tool_call') {
      const id = typeof part['id'] === 'string' ? part['id'] : typeof part['callId'] === 'string' ? part['callId'] : undefined;
      const name = typeof part['name'] === 'string' ? part['name'] : typeof part['tool'] === 'string' ? part['tool'] : '';
      if (!name) continue;
      steps.push(formatToolTraceStep({
        id,
        toolName: name,
        args: part['input'] ?? part['arguments'],
        status: 'done',
      }));
    }
  }
  return steps;
}

function dialogueEntry(row: Row, role: 'user' | 'assistant', messageIndex: number, createdAt: number): {
  message: NativeChatMessage | null;
  trace: NativeChatTraceStep[];
  timeIso: string;
} {
  const payload = record(row['data']);
  const message = role === 'user' ? payload : record(payload['message']);
  const content = Array.isArray(message['content'])
    ? message['content'].flatMap((item) => {
        const part = record(item);
        return part['type'] === 'text' && typeof part['text'] === 'string' ? [part['text']] : [];
      }).join('\n')
    : typeof message['content'] === 'string' ? message['content'] : '';
  const trace = role === 'assistant' ? extractDshAssistantTrace(message) : [];
  const timeIso = new Date(eventTime(row['time']) ?? createdAt).toISOString();
  if (!content) return { message: null, trace, timeIso };
  return {
    message: {
      id: String(row['seq'] ?? messageIndex), role, content, status: 'done',
      createdAt: timeIso,
      ...(trace.length ? { trace } : {}),
    },
    trace,
    timeIso,
  };
}

function turnEndInterrupted(row: Row): boolean {
  const reason = record(record(row['data'])['reason']);
  const kind = typeof reason['kind'] === 'string' ? reason['kind'].toLowerCase() : '';
  return ['interrupted', 'aborted', 'cancelled', 'canceled', 'error', 'timeout'].includes(kind);
}

async function transcript(file: SessionFile, header: SessionHeader, includeMessages: boolean): Promise<NativeChatSnapshot> {
  dshHistoryReadStats.fullScans += 1;
  const createdAt = eventTime(header['createdAt']) ?? file.mtimeMs;
  const messages: NativeChatMessage[] = [];
  let messageIndex = 0;
  let title = '';
  let interrupted = false;
  let turnOpen = false;
  let pendingTrace: NativeChatTraceStep[] = [];
  let pendingTraceTime = new Date(createdAt).toISOString();
  let pendingTraceSeq = '0';
  let gaps = 0;
  for await (const row of historyRows(file, includeMessages ? MESSAGE_EVENTS : LIST_EVENTS)) {
    if (row === FRAME_GAP) {
      gaps++;
      // The missing event may be a turn boundary. Never attach a pending
      // operation to an unrelated reply on the other side of the gap.
      pendingTrace = [];
      turnOpen = false;
      continue;
    }
    const payload = record(row['data']);
    if (row['type'] === 'session/title' && typeof payload['title'] === 'string') title = cleanSessionTitle(payload['title']);
    if (!includeMessages) continue;
    if (row['type'] === 'turn/start' || row['type'] === 'step/start') {
      turnOpen = true;
      interrupted = false;
      continue;
    }
    if (row['type'] === 'turn/end') {
      turnOpen = false;
      interrupted = turnEndInterrupted(row);
      if (pendingTrace.length > 0) {
        const last = messages.at(-1);
        if (last?.role === 'assistant') {
          last.trace = [...(last.trace ?? []), ...pendingTrace];
        }
        pendingTrace = [];
      }
      continue;
    }
    const role = dialogueRole(row);
    if (!role) continue;
    turnOpen = true;
    interrupted = false;
    const entry = dialogueEntry(row, role, messageIndex, createdAt);
    if (!entry.message) {
      if (role === 'assistant' && entry.trace.length > 0) {
        pendingTrace.push(...entry.trace);
        pendingTraceTime = entry.timeIso;
        pendingTraceSeq = String(row['seq'] ?? messageIndex);
      }
      continue;
    }
    if (role === 'user') {
      pendingTrace = [];
    } else if (pendingTrace.length > 0) {
      entry.message.trace = [...pendingTrace, ...(entry.message.trace ?? [])];
      pendingTrace = [];
    }
    messages.push(entry.message);
    messageIndex += 1;
    if (messages.length > 200) messages.shift();
  }
  if (turnOpen && pendingTrace.length > 0) {
    messages.push({
      id: `live-trace-${pendingTraceSeq}`,
      role: 'assistant',
      content: '',
      status: 'streaming',
      createdAt: pendingTraceTime,
      trace: pendingTrace,
    });
  }
  const finalInterrupted = interrupted || turnOpen;
  return {
    session: { id: file.id, title: cleanSessionTitle(title).slice(0, 160) || '未命名',
      cwd: header.cwd, updatedAt: new Date(createdAt).toISOString() },
    messages,
    busy: false,
    ...(finalInterrupted ? { interrupted: true } : {}),
    ...(gaps ? { historyWarning: 'DSH 会话中有 ' + gaps + ' 个压缩块校验失败，已跳过。其余记录仍可查看，原文件未修改。' } : {}),
  };
}

/** Read-only DSH persistence snapshots. The DSH host keeps exclusive ownership of all writes. */
const DSH_TRANSCRIPT_CACHE_MAX = 128;
const DSH_PAGE_SIZE = 40;
const DSH_MAX_MESSAGES = 200;
const DSH_CURSOR_PREFIX = 'o:';
type CachedTranscript = { signature: string; header: SessionHeader; snapshot: NativeChatSnapshot };
type TailMessage = { message: NativeChatMessage; start: number };
type TailCacheEntry = {
  signature: string;
  header: SessionHeader;
  createdAt: number;
  messages: TailMessage[];
  exhausted: boolean;
  title?: string;
  interrupted?: boolean;
  stateSeen: boolean;
};
type TailScan = {
  messages: TailMessage[];
  title?: string;
  interrupted?: boolean;
  stateSeen: boolean;
  exhausted: boolean;
  earliestLineStart?: number;
  fallback: boolean;
};
const transcriptCache = new BoundedLru<string, CachedTranscript>(DSH_TRANSCRIPT_CACHE_MAX);
const tailCache = new BoundedLru<string, TailCacheEntry>(DSH_TRANSCRIPT_CACHE_MAX);

class TailNeedsFullScan extends Error {}

function byteCursor(start: number): string {
  return `${DSH_CURSOR_PREFIX}${start}`;
}

/** Scan only a bounded tail window, newest row first. */
async function scanTail(path: string, header: SessionHeader, limit: number, endOffset: number | undefined, createdAt: number): Promise<TailScan> {
  const messages: TailMessage[] = [];
  let title: string | undefined;
  let interrupted: boolean | undefined;
  let stateSeen = false;
  let earliestLineStart: number | undefined;
  let reachedStart = false;
  let fallback = false;
  const want = Math.max(1, Math.floor(limit));
  for await (const line of iterateJsonlBackwards(path, { endOffset, chunkBytes: TAIL_CHUNK_BYTES })) {
    earliestLineStart = line.start;
    if (line.start === 0) reachedStart = true;
    if (!line.text.trim()) continue;
    let row: Row;
    try { row = record(JSON.parse(line.text)); } catch { continue; }
    const type = row['type'];
    if (type === 'session/title' && title === undefined) {
      const payload = record(row['data']);
      if (typeof payload['title'] === 'string') title = cleanSessionTitle(payload['title']);
    }
    if (!stateSeen) {
      if (type === 'turn/start' || type === 'step/start') {
        stateSeen = true;
        interrupted = true;
      } else if (type === 'turn/end') {
        stateSeen = true;
        interrupted = turnEndInterrupted(row);
      }
    }
    const role = dialogueRole(row);
    if (!role) continue;
    if (!stateSeen) {
      stateSeen = true;
      // The full scan sets turnOpen=true after any dialogue row, so a tail
      // ending in a message (without a following turn/end) is an open turn.
      interrupted = true;
    }
    const entry = dialogueEntry(row, role, 0, createdAt);
    if (!entry.message) {
      if (role === 'assistant' && entry.trace.length > 0) {
        const target = messages.at(-1)?.message;
        if (target?.role === 'assistant') {
          target.trace = [...entry.trace, ...(target.trace ?? [])];
        } else if (messages.length === 0 && endOffset === undefined && (!stateSeen || interrupted)) {
          messages.push({
            message: {
              id: `live-trace-${String(row['seq'] ?? line.start)}`,
              role: 'assistant',
              content: '',
              status: 'streaming',
              createdAt: entry.timeIso,
              trace: entry.trace,
            },
            start: line.start,
          });
        }
      }
      continue;
    }
    // The legacy fallback ID depends on the number of earlier messages. Rather
    // than scan the whole file just to compute it, use the full-scan path.
    if (row['seq'] === undefined || row['seq'] === null) {
      fallback = true;
      break;
    }
    messages.push({ message: entry.message, start: line.start });
    if (messages.length >= want) break;
  }
  return {
    messages,
    ...(title !== undefined ? { title } : {}),
    ...(interrupted !== undefined ? { interrupted } : {}),
    stateSeen,
    exhausted: reachedStart || messages.length < want,
    ...(earliestLineStart !== undefined ? { earliestLineStart } : {}),
    fallback,
  };
}

function cachedLogTitle(file: SessionFile): string | undefined {
  const cached = logCache.get(file.path);
  if (cached?.revision === fileSignature(file) && cached.summary) return cached.summary.title;
  return undefined;
}

/** Find the newest session/title row strictly before [endOffset]. */
async function findTitleBefore(path: string, endOffset: number): Promise<string | undefined> {
  if (endOffset <= 0) return undefined;
  for await (const line of iterateJsonlBackwards(path, { endOffset, chunkBytes: TAIL_CHUNK_BYTES })) {
    if (!line.text.includes('session/title')) continue;
    try {
      const row = record(JSON.parse(line.text));
      if (row['type'] !== 'session/title') continue;
      const payload = record(row['data']);
      if (typeof payload['title'] === 'string') return cleanSessionTitle(payload['title']);
    } catch { /* ignore a partial trailing row */ }
  }
  return undefined;
}

async function ensureTailMessages(file: SessionFile, entry: TailCacheEntry, want: number): Promise<void> {
  while (entry.messages.length < want && !entry.exhausted) {
    const need = want - entry.messages.length;
    const endOffset = entry.messages.length ? entry.messages[0]!.start : file.size;
    const scan = await scanTail(file.path, entry.header, need, endOffset, entry.createdAt);
    if (scan.fallback) throw new TailNeedsFullScan();
    dshHistoryReadStats.tailScans += 1;
    // scan.messages is newest-first; the window being read is older than the
    // cached messages, so reverse it and prepend.
    const older = scan.messages.slice().reverse();
    if (older.length) entry.messages = [...older, ...entry.messages];
    if (entry.title === undefined && scan.title !== undefined) entry.title = scan.title;
    if (!entry.stateSeen && scan.stateSeen) {
      entry.stateSeen = true;
      entry.interrupted = scan.interrupted;
    }
    if (scan.exhausted || older.length === 0) entry.exhausted = true;
  }
}

function resolveTailTitle(entry: TailCacheEntry, scannedTitle?: string): string {
  if (entry.title === undefined) entry.title = scannedTitle ?? '';
  return cleanSessionTitle(entry.title).slice(0, 160) || '未命名';
}

function tailSession(file: SessionFile, entry: TailCacheEntry): NativeChatSnapshot {
  return {
    session: { id: file.id, title: resolveTailTitle(entry), cwd: entry.header.cwd,
      updatedAt: new Date(entry.createdAt).toISOString() },
    messages: [], busy: false,
    ...(entry.stateSeen && entry.interrupted ? { interrupted: true } : {}),
  };
}

function sliceSnapshot(snapshot: NativeChatSnapshot, cursor?: string, limit = DSH_PAGE_SIZE): NativeChatSnapshot {
  const pageSize = Math.max(1, Math.min(DSH_MAX_MESSAGES, Math.floor(limit) || DSH_PAGE_SIZE));
  const total = snapshot.messages.length;
  if (total <= pageSize && !cursor) return snapshot;
  const parsedEnd = cursor && /^\d+$/.test(cursor) ? Number(cursor) : total;
  const end = Math.max(0, Math.min(total, parsedEnd));
  const start = Math.max(0, end - pageSize);
  return {
    ...snapshot,
    messages: snapshot.messages.slice(start, end),
    ...(start > 0 ? { historyCursor: String(start) } : {}),
  };
}

export class DshChatHistory {
  private readonly root: string;
  private readonly acceptCwd: (cwd: string) => boolean;
  private readonly projections?: string;

  constructor(root: string, acceptCwd: (cwd: string) => boolean, projections?: string) {
    this.root = root;
    this.acceptCwd = acceptCwd;
    this.projections = projections;
  }

  private async files(onlyId?: string): Promise<SessionFile[]> {
    if (onlyId && !DSH_ID.test(onlyId)) return [];
    const folders = await readdir(this.root, { withFileTypes: true }).catch(() => []);
    const results = await Promise.all(folders.filter((entry) => entry.isDirectory()).map(async (folder) => {
      const workspace = join(this.root, folder.name);
      const ids = onlyId ? [onlyId] : (await readdir(workspace, { withFileTypes: true }).catch(() => []))
        .filter((entry) => entry.isDirectory() && DSH_ID.test(entry.name)).map((entry) => entry.name);
      return Promise.all(ids.map(async (id) => {
        const directory = join(workspace, id);
        if (onlyId && !(await lstat(directory).catch(() => null))?.isDirectory()) return null;
        const names = new Set(await readdir(directory).catch(() => []));
        for (const name of LOG_NAMES) {
          if (!names.has(name)) continue;
          const path = join(workspace, id, name);
          const file = await lstat(path).catch(() => null);
          if (file?.isFile()) {
            const { size, mtimeMs } = file;
            return { id, path, size, mtimeMs, revision: fileSignature(file) };
          }
        }
        return null;
      }));
    }));
    return results.flat().filter((file): file is SessionFile => file !== null);
  }

  private async header(file: SessionFile): Promise<SessionHeader | null> {
    dshHistoryReadStats.headerReads += 1;
    const header = rows(await readUpTo(file, PEEK_BYTES), file.path.endsWith('.zstd')).next().value;
    if (!header || header['type'] !== 'session' || header['id'] !== file.id ||
        typeof header['cwd'] !== 'string' || !this.acceptCwd(header['cwd'])) return null;
    // v0 and v1 physical headers encode lineage seeding by the presence of seedLength (even zero).
    const legacySeed = header['version'] === 0 || header['version'] === 1;
    const isSeeded = legacySeed ? header['seedLength'] !== undefined : header['isSeeded'];
    return { ...header, isSeeded, cwd: header['cwd'] };
  }

  private async cachedHeader(file: SessionFile): Promise<SessionHeader | null> {
    const cached = logCache.get(file.path);
    if (cached?.revision === file.revision && this.acceptCwd(cached.header.cwd)) return cached.header;
    return this.header(file);
  }

  private async summary(file: SessionFile, sidebar?: SidebarState): Promise<SessionListEntry | null> {
    let cached = logCache.get(file.path);
    if (cached?.revision !== file.revision) {
      const header = await this.header(file);
      if (!header) return null;
      cached = { revision: file.revision, header };
      logCache.set(file.path, cached);
    } else if (!this.acceptCwd(cached.header.cwd)) {
      return null;
    }
    if (sidebar && (cached.header['origin'] === 'subagent' || sidebar.archived.has(file.id))) return null;
    // The desktop checkpoints projection files independently of the session log.
    const createdAt = eventTime(cached.header['createdAt']) ?? file.mtimeMs;
    const parent = cached.header['parentSession'];
    const lineage = cached.header['origin'] === 'subagent' && typeof parent === 'string'
      ? { subagentParent: parent } : {};
    const projection = this.projections ? await projectedSummary(this.projections, file, cached.header) : null;
    if (sidebar && projection?.blank && file.id !== sidebar.current) return null;
    const fields = projection?.fields;
    const section = projection?.blank ? 0 : sidebar?.pinned.has(file.id) ? 1 : 2;
    if (fields?.title) {
      return { summary: { id: file.id, cwd: cached.header.cwd, title: fields.title, updatedAt: fields.updatedAt },
        section, createdAt, ...lineage };
    }
    cached.summary ??= (await transcript(file, cached.header, false)).session;
    return { summary: { ...cached.summary, ...fields }, section, createdAt, ...lineage };
  }

  private async sidebarState(current?: string): Promise<SidebarState> {
    const path = join(dirname(this.root), 'storages', 'workspace.json');
    const ids = (value: unknown) => new Set(Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []);
    let store: Row = {};
    try {
      store = record(JSON.parse(await readFile(path, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('无法读取 DSH 工作区侧栏状态');
    }
    const global = record(store['global']);
    const table = record(record(store['tables'])['workspaces']);
    const workspaces: SidebarWorkspace[] = [];
    for (const id of ids(global['workspaceIds'])) {
      const row = record(table[id]);
      if (typeof row['path'] !== 'string') continue;
      const authorizedPath = this.acceptCwd(row['path']);
      const title = typeof row['title'] === 'string' && row['title'].trim() || basename(row['path']);
      workspaces.push({ id: 'workspace:' + id, label: authorizedPath ? title : '工作区',
        authorizedPath, members: ids(row['sessionIds']) });
    }
    return { archived: ids(global['archivedSessionIds']), pinned: ids(global['pinnedSessionIds']), workspaces, current };
  }

  private async entries(sidebar?: SidebarState): Promise<SessionListEntry[]> {
    const files = await this.files();
    const counts = new Map<string, number>();
    for (const { id } of files) counts.set(id, (counts.get(id) ?? 0) + 1);
    const candidates = files.filter(({ id }) => counts.get(id) === 1);
    const sessions: SessionListEntry[] = [];
    for (let offset = 0; offset < candidates.length; offset += 8) {
      const summaries = await Promise.all(candidates.slice(offset, offset + 8).map(async (file) => {
        return this.summary(file, sidebar).catch(() => null);
      }));
      for (const session of summaries) if (session) sessions.push(session);
    }
    return sessions;
  }

  async sidebar(current?: string, requestedGroup?: string) {
    const state = await this.sidebarState(current);
    const sessions = await this.entries(state);
    // dsh-client-ui-workspace/tree.ts derives groups from registered sessionIds.
    // Filesystem buckets and shared working directories do not establish membership.
    const ordered = sessions.sort((a, b) => a.section - b.section ||
      b.summary.updatedAt.localeCompare(a.summary.updatedAt) || (a.summary.id < b.summary.id ? -1 : 1))
      .map(({ summary }) => summary);
    const registered = new Set<string>();
    const groups: { id: string; label: string }[] = [];
    const byGroup = new Map<string, NativeChatSummary[]>();
    for (const workspace of state.workspaces) {
      const members = ordered.filter(({ id }) => workspace.members.has(id));
      if (!workspace.authorizedPath && !members.length) continue;
      for (const { id } of members) registered.add(id);
      groups.push({ id: workspace.id, label: workspace.label });
      byGroup.set(workspace.id, members);
    }
    const ungrouped = ordered.filter(({ id }) => !registered.has(id));
    if (ungrouped.length || !groups.length) {
      groups.push({ id: 'ungrouped', label: '未分组' });
      byGroup.set('ungrouped', ungrouped);
    }
    const currentGroup = current ? groups.find(group => byGroup.get(group.id)?.some(item => item.id === current)) : undefined;
    const nonEmptyGroup = groups.find(group => (byGroup.get(group.id)?.length ?? 0) > 0);
    const groupId = requestedGroup && byGroup.has(requestedGroup) ? requestedGroup : currentGroup?.id ?? nonEmptyGroup?.id ?? groups[0]!.id;
    return { groups, groupId, items: byGroup.get(groupId)! };
  }

  async list(all = false, current?: string): Promise<NativeChatSummary[]> {
    if (!all) {
      const state = await this.sidebarState(current);
      const sessions = await this.entries(state);
      return sessions
        .sort((a, b) => a.section - b.section ||
          b.summary.updatedAt.localeCompare(a.summary.updatedAt) || (a.summary.id < b.summary.id ? -1 : 1))
        .map(({ summary }) => summary);
    }
    const sessions = await this.entries();
    sessions.sort((a, b) => b.summary.updatedAt.localeCompare(a.summary.updatedAt) ||
      b.createdAt - a.createdAt || a.summary.id.localeCompare(b.summary.id));
    return flattenSessionLineage(sessions);
  }

  private async tailEntry(file: SessionFile, signature: string): Promise<TailCacheEntry | null> {
    let entry = tailCache.get(file.path);
    if (entry?.signature === signature) {
      // The caches are module-wide, so an entry warmed under one agent's
      // allowed-dir predicate must still be checked for the current caller.
      return this.acceptCwd(entry.header.cwd) ? entry : null;
    }
    const header = await this.cachedHeader(file);
    if (!header) return null;
    const title = cachedLogTitle(file);
    entry = {
      signature, header, createdAt: eventTime(header['createdAt']) ?? file.mtimeMs,
      messages: [], exhausted: false, stateSeen: false,
      ...(title !== undefined ? { title } : {}),
    };
    tailCache.set(file.path, entry);
    return entry;
  }

  private async mergeProjection(file: SessionFile, header: SessionHeader, snapshot: NativeChatSnapshot): Promise<NativeChatSnapshot> {
    const projection = this.projections && await projectedSummary(this.projections, file, header);
    return projection ? { ...snapshot, session: { ...snapshot.session, ...projection.fields } } : snapshot;
  }

  private async readTailCursor(
    file: SessionFile, signature: string, limit: number, cursor: string,
  ): Promise<NativeChatSnapshot | null> {
    const parsed = /^o:(\d+)$/.exec(cursor);
    const offset = parsed ? Number(parsed[1]) : 0;
    if (!Number.isSafeInteger(offset) || offset <= 0) return null;
    const existing = tailCache.get(file.path);
    const entry = existing?.signature === signature && this.acceptCwd(existing.header.cwd) ? existing : undefined;
    const header = entry?.header ?? await this.cachedHeader(file);
    if (!header) return null;
    const createdAt = eventTime(header['createdAt']) ?? file.mtimeMs;
    const scan = await scanTail(file.path, header, limit + 1, offset, createdAt);
    if (scan.fallback) throw new TailNeedsFullScan();
    dshHistoryReadStats.tailScans += 1;
    const page = scan.messages.slice(0, limit).reverse();
    // Pagination returns an older slice of the same transcript snapshot: the
    // title/interrupted flags must still describe the newest state of the file,
    // never a title event that merely appeared near this older cursor.
    let title: string | undefined = entry?.title ?? cachedLogTitle(file);
    if (title === undefined) {
      title = (await findTitleBefore(file.path, file.size)) ?? '';
    }
    if (entry && entry.title === undefined) entry.title = title;
    const interrupted = entry?.stateSeen ? entry.interrupted
      : (await scanTail(file.path, header, 1, undefined, createdAt)).interrupted;
    const snapshot: NativeChatSnapshot = {
      session: { id: file.id, title: cleanSessionTitle(title).slice(0, 160) || '未命名',
        cwd: header.cwd, updatedAt: new Date(createdAt).toISOString() },
      messages: page.map((item) => item.message),
      busy: false,
      ...(interrupted ? { interrupted: true } : {}),
      ...(scan.messages.length > limit && page.length ? { historyCursor: byteCursor(page[0]!.start) } : {}),
    };
    return this.mergeProjection(file, header, snapshot);
  }

  private async readTailRecent(file: SessionFile, signature: string, limit: number): Promise<NativeChatSnapshot | null> {
    const entry = await this.tailEntry(file, signature);
    if (!entry) return null;
    await ensureTailMessages(file, entry, limit + 1);
    if (entry.title === undefined) {
      entry.title = entry.exhausted ? ''
        : (await findTitleBefore(file.path, entry.messages[0]?.start ?? file.size)) ?? '';
    }
    const total = entry.messages.length;
    const page = entry.messages.slice(Math.max(0, total - limit));
    const snapshot = tailSession(file, entry);
    snapshot.messages = page.map((item) => item.message);
    if (total > limit && page.length) snapshot.historyCursor = byteCursor(page[0]!.start);
    return this.mergeProjection(file, entry.header, snapshot);
  }

  async read(id: string, cursor?: string, latestLimit?: number): Promise<NativeChatSnapshot | null> {
    const files = await this.files(id);
    if (files.length !== 1) return null;
    const file = files[0]!;
    const signature = fileSignature(file);
    const limit = Math.max(1, Math.min(DSH_MAX_MESSAGES, Math.floor(latestLimit ?? DSH_PAGE_SIZE) || DSH_PAGE_SIZE));
    const byteCursorValue = cursor?.startsWith(DSH_CURSOR_PREFIX);
    const tail = !file.path.endsWith('.zstd') && file.size > TAIL_THRESHOLD_BYTES && (!cursor || byteCursorValue);
    if (tail) {
      try {
        return byteCursorValue
          ? await this.readTailCursor(file, signature, limit, cursor!)
          : await this.readTailRecent(file, signature, limit);
      } catch (error) {
        if (!(error instanceof TailNeedsFullScan)) throw error;
        tailCache.delete(file.path);
        cursor = undefined;
      }
    }
    let cached = transcriptCache.get(file.path);
    if (cached?.signature !== signature) {
      const header = await this.cachedHeader(file);
      if (!header) return null;
      const snapshot = await transcript(file, header, true);
      cached = { signature, header, snapshot };
      transcriptCache.set(file.path, cached);
    } else if (!this.acceptCwd(cached.header.cwd)) {
      return null;
    }
    const merged = await this.mergeProjection(file, cached.header, cached.snapshot);
    return sliceSnapshot(merged, cursor, limit);
  }
}

// DSH session-controller's flattenLineage preserves the Host order among roots
// and siblings. Only subagents nest; ordinary forks and visible orphans are roots.
function flattenSessionLineage(sessions: SessionListEntry[]): NativeChatSummary[] {
  const visible = new Set(sessions.map(({ summary }) => summary.id));
  const children = new Map<string, SessionListEntry[]>();
  const roots: SessionListEntry[] = [];
  for (const entry of sessions) {
    if (entry.subagentParent && visible.has(entry.subagentParent)) {
      const siblings = children.get(entry.subagentParent);
      if (siblings) siblings.push(entry);
      else children.set(entry.subagentParent, [entry]);
    } else {
      roots.push(entry);
    }
  }
  // After the rooted trees, visit any cycles in Host order. Emit every visible row once.
  const stack = [...sessions].reverse().concat(roots.reverse());
  const visited = new Set<string>();
  const result: NativeChatSummary[] = [];
  while (stack.length) {
    const { summary } = stack.pop()!;
    if (visited.has(summary.id)) continue;
    visited.add(summary.id);
    result.push(summary);
    const kids = children.get(summary.id);
    if (kids) for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
  }
  return result;
}
