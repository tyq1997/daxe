import { createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, relative, sep } from 'node:path';
import { BoundedLru, fileSignature, iterateJsonlBackwards, JSONL_TAIL_CHUNK_BYTES } from './session-tail.ts';

const RECENT_ACTIVITY_MS = 15 * 60_000;

export async function rollout(file: string, sessionsDir: string, allowEmpty = false) {
  if (!isAbsolute(file) || !/^rollout-.+\.jsonl$/i.test(basename(file))) return;
  const [root, path] = await Promise.all([realpath(sessionsDir), realpath(file)]);
  const within = relative(root, path);
  if (!within || within === '..' || within.startsWith('..' + sep) || isAbsolute(within)) return;
  const info = await stat(path);
  if (!info.isFile() || (!allowEmpty && !info.size)) return;
  return { path, info };
}

/** Codex instances use separate app servers but write the same turn lifecycle to their rollout. */
export async function hasActiveCodexTurn(file: string, sessionsDir: string, onModified?: (at: number) => void): Promise<boolean> {
  try {
    const source = await rollout(file, sessionsDir);
    if (!source) return false;
    const { info, path } = source;
    // Windows file timestamps have sub-millisecond precision, Date.now() does not.
    const modified = Math.floor(info.mtimeMs);
    if (modified <= Date.now()) onModified?.(modified);
    if (Date.now() - info.mtimeMs > RECENT_ACTIVITY_MS) return false;
    // Read only bounded chunks from the end; expand backwards until the newest
    // turn lifecycle record is found. Complete lines only, so a line split at a
    // chunk boundary is never counted.
    for await (const line of iterateJsonlBackwards(path, { chunkBytes: JSONL_TAIL_CHUNK_BYTES })) {
      if (!/"(?:task_started|task_complete|turn_aborted)"/.test(line.text)) continue;
      try {
        const entry = JSON.parse(line.text) as { type?: string; payload?: { type?: string; turn_id?: string } };
        if (entry.type !== 'event_msg' || !entry.payload?.turn_id) continue;
        if (entry.payload.type === 'task_started') return true;
        if (entry.payload.type === 'task_complete' || entry.payload.type === 'turn_aborted') return false;
      } catch { /* Ignore a partial line at the end of a running append. */ }
    }
  } catch { /* Rollout is inaccessible or was rotated while the list was being refreshed. */ }
  return false;
}

export interface CodexTailTurn {
  id: string;
  startedAt: number;
  messages: TailMessage[];
  active: boolean;
  interrupted?: boolean;
  modifiedAt: number;
}

export interface TailMessage {
  id?: string;
  role: 'user' | 'assistant';
  text: string;
  streaming?: boolean;
}

export type PublicEvent =
  | { kind: 'start'; turn: string; at: number }
  | { kind: 'end'; turn: string; final: string; interrupted?: boolean }
  | { kind: 'barrier'; rollback?: number }
  | { kind: 'message' | 'delta'; turn?: string; message: TailMessage };

// Standalone consumers (without the SQLite index) page by turns, never by
// bytes. Only public UI events contribute to the transcript.
const MAX_TURNS = 30;

// Accept only public Codex UI events. In particular, never interpret response_item
// (model input), reasoning, developer instructions or tool results as chat.
export function publicEvent(line: string, threadId: string): PublicEvent | undefined {
  if (!line.includes('"event_msg"')) return;
  const entry = JSON.parse(line);
  if (entry?.type !== 'event_msg') return;
  const event = entry.payload;
  if (!event || (event.thread_id && event.thread_id !== threadId)) return;
  const turn = typeof event.turn_id === 'string' ? event.turn_id : undefined;
  switch (event.type) {
    case 'thread_rolled_back':
      return { kind: 'barrier', rollback: Number(event.num_turns) };
    case 'turn_aborted':
      // Steering can interrupt a turn after public messages are already visible.
      // End its stream, without erasing that turn or cutting off earlier turns.
      return { kind: 'end', turn: turn ?? '', final: '', interrupted: true };
    case 'task_started': {
      const at = typeof event.started_at === 'number' ? event.started_at * 1000 : Date.parse(entry.timestamp);
      return turn && Number.isFinite(at) && at > 0 && at <= Date.now() + 60_000
        ? { kind: 'start', turn, at } : { kind: 'barrier' };
    }
    case 'task_complete':
      return turn ? { kind: 'end', turn, final: typeof event.last_agent_message === 'string' ? event.last_agent_message : '' }
        : { kind: 'barrier' };
    case 'item_completed': {
      const item = event.item;
      if (!turn || !item || typeof item.id !== 'string' || !item.id || !Array.isArray(item.content)) return;
      const user = item.type === 'UserMessage';
      if (!user && (item.type !== 'AgentMessage' ||
          (item.phase != null && !['commentary', 'final_answer'].includes(item.phase)))) return;
      const text = item.content.flatMap((part: { type?: string; text?: string }) =>
        part?.type === (user ? 'text' : 'Text') && typeof part.text === 'string' ? [part.text] : []
      ).join(user ? '\n' : '');
      if (text.trim()) return { kind: 'message', turn, message: { id: item.id, role: user ? 'user' : 'assistant', text } };
      return;
    }
    case 'user_message':
    case 'agent_message':
      if (typeof event.message === 'string' && event.message.trim()) {
        return { kind: 'message', turn, message: { role: event.type === 'user_message' ? 'user' : 'assistant', text: event.message } };
      }
      return;
    case 'agent_message_delta':
    case 'agent_message_content_delta':
      if (typeof event.delta === 'string' && event.delta) {
        return { kind: 'delta', turn, message: { role: 'assistant', text: event.delta,
          ...(typeof event.item_id === 'string' ? { id: event.item_id } : {}), streaming: true } };
      }
  }
}

function turnMessages(events: PublicEvent[], turn: string, final: string, finished: boolean): TailMessage[] {
  const result: TailMessage[] = [];
  const ids = new Map<string, number>();
  for (const event of events) {
    if (event.kind !== 'message' && event.kind !== 'delta') continue;
    if (event.turn && event.turn !== turn) continue;
    const message = event.message;
    const last = result.at(-1);
    const slot = message.id ? ids.get(message.id) : undefined;
    if (slot !== undefined) {
      const known = result[slot]!;
      if (event.kind === 'message') result[slot] = message;
      else if (known.streaming) result[slot] = { ...known, text: known.text + message.text };
      continue;
    }
    // Some releases emit a legacy event alongside the completed item.
    if (last && last.role === message.role && (!last.id || !message.id) &&
        (last.streaming || (Boolean(last.id) !== Boolean(message.id) && last.text === message.text))) {
      if (event.kind === 'delta') result[result.length - 1] = { ...last, text: last.text + message.text };
      else if (last.streaming || message.id) result[result.length - 1] = message;
      if (message.id) ids.set(message.id, result.length - 1);
      continue;
    }
    if (message.id) ids.set(message.id, result.length);
    result.push(message);
  }
  const last = result.at(-1);
  if (last?.streaming && finished) result[result.length - 1] = { ...last, text: final || last.text, streaming: false };
  else if (final && (last?.role !== 'assistant' || last.text.trim() !== final.trim())) {
    result.push({ role: 'assistant', text: final });
  }
  return result;
}

// Cache only normalized public events. Verify the previous end of file before
// joining an append, so a rewritten rollout cannot inherit a different tail.
interface TailCache {
  start: number;
  size: number;
  signature: string;
  boundary: string;
  events: PublicEvent[];
}
const tails = new BoundedLru<string, TailCache>(16);

async function readEvents(path: string, threadId: string, info: { size: number; mtimeMs: number; ino: number },
  anchor?: string): Promise<PublicEvent[]> {
  const key = JSON.stringify([path, info.ino, threadId, anchor]);
  const cached = tails.get(key);
  const signature = fileSignature(info);
  if (cached?.signature === signature) return cached.events;
  const reversed: PublicEvent[] = [];
  let boundary = '';
  let start = 0;
  let count = 0;
  for await (const line of iterateJsonlBackwards(path, { endOffset: info.size })) {
    if (!line.text.trim()) continue;
    if (cached && line.start === cached.start && info.size > cached.size &&
        createHash('sha256').update(line.text).digest('hex') === cached.boundary) {
      reversed.push(...cached.events);
      break;
    }
    let event;
    try { event = publicEvent(line.text, threadId); }
    catch {
      if (line.end === info.size) continue; // append in progress
      break;
    }
    if (!boundary) {
      boundary = createHash('sha256').update(line.text).digest('hex');
      start = line.start;
    }
    if (!event) continue;
    if (event.kind === 'barrier') break;
    reversed.push(event);
    if (event.kind === 'start' && (event.turn === anchor || ++count >= MAX_TURNS)) break;
  }
  let starts = 0;
  const cut = reversed.findIndex(e => e.kind === 'start' && ++starts === MAX_TURNS);
  if (cut !== -1) reversed.length = cut + 1;
  if (boundary && reversed.length < 4096 && reversed.reduce((n, e) =>
    n + ('message' in e ? e.message.text.length : e.kind === 'end' ? e.final.length : 0), 0) < 1024 * 1024) {
    tails.set(key, { signature, start, size: info.size, boundary, events: reversed });
  } else tails.delete(key);
  return reversed;
}

/** Different Codex versions can see a fresh thread timestamp but omit several
 * consecutive turns. Read through the current API page's last turn, inclusively. */
export async function latestCodexTurns(
  file: string, sessionsDir: string, threadId: string, anchor?: string,
): Promise<CodexTailTurn[]> {
  try {
    const source = await rollout(file, sessionsDir);
    if (!source || !threadId || !basename(source.path).endsWith('-' + threadId + '.jsonl')) return [];
    const { path, info } = source;
    const events = await readEvents(path, threadId, info, anchor);
    const turns: CodexTailTurn[] = [];
    let pending: PublicEvent[] = [];
    let complete: Extract<PublicEvent, { kind: 'end' }> | undefined;
    for (const event of events) {
      if (event.kind === 'end') {
        if (complete?.turn === event.turn) continue;
        if (complete) break;
        complete = event;
      } else if (event.kind === 'start') {
        if (complete?.turn && complete.turn !== event.turn) break;
        const active = !complete && !turns.length && Date.now() - info.mtimeMs <= RECENT_ACTIVITY_MS;
        const messages = turnMessages(pending.reverse(), event.turn, complete?.final ?? '', !active);
        if (messages[0]?.role === 'user') {
          turns.push({ id: event.turn, startedAt: event.at, messages, modifiedAt: Math.floor(info.mtimeMs), active,
            ...(complete?.interrupted ? { interrupted: true } : {}) });
        }
        pending = [];
        complete = undefined;
      } else pending.push(event);
    }
    return turns.reverse();
  } catch { return []; } // Rotated or unavailable. Keep the authorized API page.
}
